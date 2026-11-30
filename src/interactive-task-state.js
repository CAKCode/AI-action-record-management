'use strict';

const fs = require('node:fs');
const { inspectProcess, sameProcess, processGroupStillBelongsTo, signalVerifiedProcessGroup } = require('./process-identity');
const { resolveBridgeSessionRuntime, releaseSessionRuntimeProcessesAndWait } = require('./bridge-runtime-cleanup');
const { projectInteractiveThread } = require('./interactive-thread-binding');
const { createCliTurnState } = require('./codex-cli-turn-state');
const { assertTaskMediaCleanupIdle } = require('./task-media-state');

const INTERACTIVE_CLI_KEY_PREFIX = 'interactive_cli:';
const LEASE_MS = 120000;

function interactiveCliOwnerIsAlive(record) {
  return Boolean(record?.serverIdentity && inspectProcess(record.serverIdentity.pid)?.state !== 'Z'
    && sameProcess(record.serverIdentity));
}

function interactiveCliIsAlive(record) {
  if (record?.phase === 'starting') {
    return Date.parse(record.expiresAt) > Date.now() && sameProcess(record.serverIdentity);
  }
  const identity = record?.processIdentity;
  if (!identity) return false;
  const current = inspectProcess(identity.pid);
  // forkpty may return before setsid; the process birth identity is already
  // stable while its final session and process group are still being assigned.
  return Boolean((current && current.state !== 'Z' && current.startTicks === String(identity.startTicks))
    || processGroupStillBelongsTo(identity));
}

async function releaseAbandonedCli(record, canRelease) {
  const identity = record.processIdentity;
  const live = () => Boolean(identity && interactiveCliIsAlive({ processIdentity: identity }));
  const signal = name => {
    if (!live() || !canRelease()) return;
    if (identity.processGroupId === identity.pid && identity.sessionId === identity.pid) {
      signalVerifiedProcessGroup(identity, name);
    } else {
      const current = inspectProcess(identity.pid);
      if (current?.startTicks === String(identity.startTicks)) {
        try { process.kill(identity.pid, name); } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    }
  };
  for (const [name, graceMs] of [['SIGTERM', 2000], ['SIGKILL', 1000]]) {
    signal(name);
    const deadline = Date.now() + graceMs;
    while (live() && canRelease() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    if (!live() || !canRelease()) break;
  }
  if (!canRelease()) throw new Error('Abandoned CLI ownership changed during cleanup');
  if (live()) throw new Error('Abandoned CLI process group is still running');
  const runtime = record.runtime || resolveBridgeSessionRuntime(record.sessionKey);
  if (runtime) {
    const released = await releaseSessionRuntimeProcessesAndWait(runtime, { includeCliMain: true, canRelease });
    if (released.errors.length || released.skipped) throw new Error('Abandoned CLI runtime could not be fully released');
  }
}

function createInteractiveTaskStateStore({ database, appendWorklog, assertWritable, getMaintenance,
  releaseAbandoned = releaseAbandonedCli, projectThread = projectInteractiveThread, retainHistory = () => {} }) {
  const recovering = new Map();
  function read(db, id) {
    const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(INTERACTIVE_CLI_KEY_PREFIX + id);
    return row ? JSON.parse(row.value) : null;
  }

  function owns(task, record, context) {
    return Boolean(task && record && record.owner === context.owner
      && task.created_at === context.taskCreatedAt && record.taskCreatedAt === task.created_at
      && task.persistent_session_key === context.sessionKey && record.sessionKey === context.sessionKey);
  }

  function write(db, record) {
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(INTERACTIVE_CLI_KEY_PREFIX + record.taskId, JSON.stringify(record));
  }

  function assertInputAllowed(context) {
    const db = database();
    return db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      if (!owns(task, read(db, context.taskId), context) || task.status === 'completed'
        || task.status === 'stopping' || task.cancel_requested) {
        throw Object.assign(new Error('Interactive CLI no longer owns this Task'), { statusCode: 409 });
      }
    }).immediate();
  }

  function taskStatus(db, id, status) {
    if (status === 'running') return status;
    const pending = db.prepare(`SELECT 1 FROM external_attempts WHERE task_id=? AND status='running'
      UNION ALL SELECT 1 FROM scheduled_jobs WHERE task_id=? AND status IN ('pending','leased','dispatched') LIMIT 1`).get(id, id);
    return pending ? 'waiting_scheduled' : status;
  }

  function reserve(context) {
    const db = database();
    return db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      if (task) assertTaskMediaCleanupIdle(db, task);
      if (!task || task.created_at !== context.taskCreatedAt || task.persistent_session_key !== context.sessionKey
        || ['queued', 'running', 'recovering', 'stopping', 'waiting_scheduled', 'completed'].includes(task.status)
        || task.lease_owner || db.prepare("SELECT 1 FROM commands WHERE task_id=? AND status IN ('pending','processing')").get(task.id)) {
        throw Object.assign(new Error('Task changed before the interactive CLI could take ownership'), { statusCode: 409 });
      }
      const previous = read(db, task.id);
      if (previous && previous.owner !== context.owner) {
        throw Object.assign(new Error('The previous interactive CLI must finish cleanup before reconnecting'), { statusCode: 503 });
      }
      const record = { ...context, phase: 'starting', state: 'waiting_input', expiresAt: new Date(Date.now() + LEASE_MS).toISOString() };
      write(db, record);
      return record;
    }).immediate();
  }

  function started(context) {
    const db = database();
    return db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      let record = read(db, context.taskId);
      if (!record) record = reserve(context);
      if (!owns(task, record, context) || record.phase !== 'starting') {
        throw Object.assign(new Error('Interactive CLI startup ownership changed'), { statusCode: 409 });
      }
      record = { ...record, processIdentity: context.processIdentity, runtime: context.runtime, phase: 'ready' };
      write(db, record);
      const now = new Date().toISOString();
      db.prepare(`UPDATE tasks SET status='waiting_input',recovery_state='interactive_cli_waiting_input',
        version=version+1,updated_at=? WHERE id=?`).run(now, task.id);
      appendWorklog(task.id, { kind: 'session.interactive_cli.state', message: 'Interactive CLI is waiting for input.',
        payload: { status: 'waiting_input' } });
      return record;
    }).immediate();
  }

  function prepared(context) {
    const db = database();
    db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context)) throw new Error('Interactive CLI preparation ownership changed');
      write(db, { ...record, runtime: context.runtime });
    }).immediate();
  }

  function bindThread(context, { threadId }) {
    const db = database();
    const previous = read(db, context.taskId)?.threadBinding;
    if (previous?.pending && previous.threadId !== threadId) bindThread(context, previous);
    const intent = db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context)) throw new Error('Interactive thread binding ownership changed');
      if (record.threadBinding?.pending && record.threadBinding.threadId !== threadId) {
        throw new Error('Previous interactive thread binding is still pending');
      }
      if (record.runtime.threadId === threadId && !record.threadBinding?.pending) return null;
      const binding = record.threadBinding?.pending ? record.threadBinding : { threadId,
        previousThreadId: record.runtime.threadId, version: (record.threadBinding?.version || 0) + 1, pending: true };
      write(db, { ...record, threadBinding: binding });
      return binding;
    }).immediate();
    if (!intent) return;
    // A failed projection leaves a durable intent. Restart retries it before
    // releasing ownership, so neither Worker nor reconnect can resume the old ID.
    db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context) || record.threadBinding?.version !== intent.version
        || record.threadBinding.threadId !== threadId) throw new Error('Interactive binding intent changed');
      projectThread({ ...context, runtime: record.runtime }, intent);
      record.runtime = { ...record.runtime, threadId };
      record.threadBinding = { ...intent, pending: false };
      write(db, record);
      db.prepare('UPDATE tasks SET version=version+1,updated_at=? WHERE id=?').run(new Date().toISOString(), task.id);
      appendWorklog(task.id, { kind: 'session.interactive_cli.thread', message: 'Interactive CLI changed its primary thread.',
        payload: { threadId, previousThreadId: intent.previousThreadId, bindingVersion: intent.version } });
    }).immediate();
  }

  function markThreadSwitch(context) {
    const db = database();
    let previous;
    db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context)) throw new Error('Interactive thread switch ownership changed');
      previous = record.threadSwitch;
      if (!previous) record.threadSwitch = { journalOffset: fs.statSync(record.runtime.lifecycle.journal).size };
      write(db, record);
    }).immediate();
    return () => db.transaction(() => {
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context)) return;
      record.threadSwitch = previous;
      write(db, record);
    }).immediate();
  }

  function resolveThreadSwitch(context) {
    const db = database();
    db.transaction(() => {
      assertWritable(db);
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context)) throw new Error('Interactive thread switch ownership changed');
      if (record.threadSwitch) { delete record.threadSwitch; write(db, record); }
    }).immediate();
  }

  function reconcileThread(context) {
    const db = database();
    let record = read(db, context.taskId);
    if (!record || !owns(db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId), record, context)) return;
    if (record.threadBinding?.pending) bindThread(context, record.threadBinding);
    record = read(db, context.taskId);
    if (!record.runtime?.lifecycle) return;
    const observer = createCliTurnState(record.runtime);
    let snapshot;
    do { snapshot = observer.snapshot(); } while (!snapshot.journalCaughtUp);
    if (record.threadSwitch && snapshot.lastMainPromptOffset <= record.threadSwitch.journalOffset) {
      throw new Error('CLI thread switch has not been confirmed; keeping Task ownership');
    }
    if (!snapshot.bindingComplete) throw new Error('CLI history contains an unconfirmed thread; keeping Task ownership');
    if (snapshot.primaryThreadId !== record.runtime.threadId) bindThread(context, { threadId: snapshot.primaryThreadId });
    resolveThreadSwitch(context);
  }

  function update(context, status) {
    if (!['waiting_input', 'running', 'waiting_review', 'interrupted'].includes(status)) throw new Error('Invalid interactive task status');
    const db = database();
    return db.transaction(() => {
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context) || task.status === 'completed' || task.status === 'stopping' || task.cancel_requested
        || (task.lease_owner && task.lease_owner !== context.owner)) return null;
      if (getMaintenance()) return { ...record, deferred: true };
      const nextTaskStatus = taskStatus(db, task.id, status);
      const hasDueScheduledWork = nextTaskStatus === 'waiting_scheduled' && Boolean(db.prepare(`SELECT 1 FROM scheduled_jobs j
        LEFT JOIN external_attempts e ON e.id=j.external_attempt_id
        WHERE j.task_id=? AND j.status='pending' AND j.due_at<=?
          AND (j.kind<>'external_check' OR COALESCE(e.status,'')<>'running') LIMIT 1`)
        .get(task.id, new Date().toISOString()));
      const turnChanged = record.state !== status;
      const changed = turnChanged || task.status !== nextTaskStatus;
      if (!changed && Date.parse(record.expiresAt) > Date.now() + LEASE_MS / 2) return { ...record, hasDueScheduledWork };
      const now = new Date().toISOString();
      record.state = status;
      record.expiresAt = new Date(Date.now() + LEASE_MS).toISOString();
      write(db, record);
      db.prepare(`UPDATE tasks SET status=?,recovery_state=?,lease_owner=?,lease_expires_at=?,
        last_finished_at=CASE WHEN ? THEN ? ELSE last_finished_at END,
        version=version+?,updated_at=CASE WHEN ? THEN ? ELSE updated_at END WHERE id=?`).run(
        nextTaskStatus, `interactive_cli_${status}`, status === 'running' ? context.owner : null,
        status === 'running' ? record.expiresAt : null, turnChanged && status === 'waiting_review' ? 1 : 0, now,
        changed ? 1 : 0, changed ? 1 : 0, now, task.id,
      );
      if (changed) appendWorklog(task.id, { kind: 'session.interactive_cli.state',
        message: `Interactive CLI task state changed to ${nextTaskStatus}.`, payload: { status: nextTaskStatus, cliState: status } });
      return { ...record, changed, hasDueScheduledWork };
    }).immediate();
  }

  function ended(context, { reason, exitCode, signal }) {
    const db = database();
    reconcileThread(context);
    return db.transaction(() => {
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(context.taskId);
      const record = read(db, context.taskId);
      if (!owns(task, record, context)) return;
      if (record.runtime?.lifecycle) retainHistory(context.taskId, context.sessionKey);
      db.prepare('DELETE FROM metadata WHERE key=?').run(INTERACTIVE_CLI_KEY_PREFIX + task.id);
      if (record.phase === 'starting') return;
      if (task.status === 'completed' || (task.lease_owner && task.lease_owner !== context.owner)) return;
      if (task.status === 'stopping' || task.cancel_requested) {
        db.prepare(`UPDATE tasks SET status='stopping',recovery_state='stopping',lease_owner=NULL,lease_expires_at=NULL,
          version=version+1,updated_at=? WHERE id=?`).run(new Date().toISOString(), task.id);
        return;
      }
      const stopped = reason === 'task_stopped' || (reason === 'operator' && record.state === 'running');
      const interrupted = record.state === 'running' || (!reason && (exitCode !== 0 || Boolean(signal)));
      const status = taskStatus(db, task.id, stopped ? 'stopped' : interrupted ? 'interrupted' : record.state);
      const now = new Date().toISOString();
      db.prepare(`UPDATE tasks SET status=?,recovery_state=?,lease_owner=NULL,lease_expires_at=NULL,
        version=version+1,updated_at=? WHERE id=?`).run(status, `interactive_cli_${status}`, now, task.id);
      appendWorklog(task.id, { kind: 'session.interactive_cli.state',
        message: `Interactive CLI ended; task state is ${status}.`, payload: { status, reason: reason || 'exit' } });
    }).immediate();
  }

  function recover(taskId, { expectedCreatedAt = '', reason = 'web_owner_lost' } = {}) {
    const db = database();
    const record = read(db, taskId);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!record || !task || (expectedCreatedAt && task.created_at !== expectedCreatedAt)
      || !owns(task, record, record)) return Promise.resolve(false);
    if (interactiveCliOwnerIsAlive(record)) return Promise.resolve(false);
    if (recovering.get(taskId)?.owner === record.owner) return recovering.get(taskId).operation;
    assertWritable(db);
    const canRelease = () => {
      const current = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
      const ownership = read(db, taskId);
      return owns(current, ownership, record) && !interactiveCliOwnerIsAlive(ownership) && !getMaintenance();
    };
    const operation = Promise.resolve().then(async () => {
      await releaseAbandoned(record, canRelease);
      if (!canRelease()) throw new Error('Abandoned CLI ownership changed before cleanup finished');
      ended(record, { reason, exitCode: record.state === 'running' ? 1 : 0, signal: 0 });
      appendWorklog(taskId, { kind: 'session.interactive_cli.recovered',
        message: 'Released the previous Web process CLI; the original Session can resume.', payload: { reason } });
      return true;
    }).catch(error => {
      if (!error.statusCode) error.statusCode = 503;
      throw error;
    }).finally(() => {
      if (recovering.get(taskId)?.operation === operation) recovering.delete(taskId);
    });
    recovering.set(taskId, { owner: record.owner, operation });
    return operation;
  }

  async function recoverAbandoned() {
    if (getMaintenance()) return;
    const records = database().prepare('SELECT value FROM metadata WHERE key GLOB ?').all(INTERACTIVE_CLI_KEY_PREFIX + '*');
    const errors = [];
    for (const row of records) {
      const record = JSON.parse(row.value);
      if (!interactiveCliOwnerIsAlive(record)) {
        try { await recover(record.taskId); } catch (error) { errors.push(error); }
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Some abandoned CLI runtimes could not be released');
  }

  return { reserve, prepared, started, bindThread, markThreadSwitch, resolveThreadSwitch,
    update, ended, assertInputAllowed, recover, recoverAbandoned };
}

module.exports = { INTERACTIVE_CLI_KEY_PREFIX, LEASE_MS, interactiveCliIsAlive, interactiveCliOwnerIsAlive,
  createInteractiveTaskStateStore };
