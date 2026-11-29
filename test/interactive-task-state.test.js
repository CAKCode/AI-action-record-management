'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'interactive-task-state-'));
fs.mkdirSync(path.join(root, 'project'));
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: path.join(root, 'project'), CODEX_TASK_SESSIONS_DIR: path.join(root, 'task-sessions'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { inspectProcess, signalVerifiedProcessGroup } = require('../src/process-identity');
const { createInteractiveTaskStateStore, INTERACTIVE_CLI_KEY_PREFIX } = require('../src/interactive-task-state');
const states = createInteractiveTaskStateStore({ database: store.ensureStorage, appendWorklog: store.appendSessionWorklog,
  assertWritable: store.assertNoPlatformMaintenance, getMaintenance: store.getPlatformMaintenance });
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture(id) {
  store.saveSession(id, { name: id, objective: 'interactive lifecycle fixture', workingDir: '.' });
  getDatabase().prepare("UPDATE tasks SET status='waiting_review',persistent_session_key=? WHERE id=?").run(`single:${id}`, id);
  const task = store.getSession(id);
  return { taskId: id, taskCreatedAt: task.createdAt, sessionKey: task.persistentSessionKey,
    owner: `interactive-cli:${id}`, serverIdentity: inspectProcess(process.pid), processIdentity: inspectProcess(process.pid) };
}

test('failed thread projection preserves ownership and restart completes the binding before managed resume', async () => {
  const context = fixture('state-thread-binding');
  const codexHome = path.join(root, 'binding-home');
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const journal = path.join(codexHome, 'events.jsonl');
  fs.writeFileSync(journal, '');
  context.runtime = { threadId: 'old-main', codexHome, lifecycle: { owner: context.owner, journal } };
  let projected = 'old-main';
  let rejectProjection = true;
  const bindingStates = createInteractiveTaskStateStore({ database: store.ensureStorage, appendWorklog: store.appendSessionWorklog,
    assertWritable: store.assertNoPlatformMaintenance, getMaintenance: store.getPlatformMaintenance,
    releaseAbandoned: async () => {}, projectThread(_context, binding) {
      if (rejectProjection) throw new Error('projection unavailable');
      assert.ok(projected === binding.previousThreadId || projected === binding.threadId);
      projected = binding.threadId;
    } });
  bindingStates.started(context);
  // 业务步骤：主线程已切换，但第一次写 Bridge 记录失败。
  fs.writeFileSync(journal, JSON.stringify({ owner: context.owner, kind: 'SessionStart', threadId: 'new-main', source: 'clear' }) + '\n');
  fs.appendFileSync(journal, JSON.stringify({ owner: context.owner, kind: 'UserPromptSubmit', threadId: 'new-main', turnId: 'new-turn' }) + '\n');
  assert.throws(() => bindingStates.bindThread(context, { threadId: 'new-main' }), /projection unavailable/);
  const key = INTERACTIVE_CLI_KEY_PREFIX + context.taskId;
  let record = JSON.parse(getDatabase().prepare('SELECT value FROM metadata WHERE key=?').get(key).value);
  assert.equal(record.threadBinding.pending, true, '失败后必须保留可恢复的绑定意图');
  assert.throws(() => store.queueSessionRun(context.taskId, 'must wait'), /End the interactive/);
  // 业务步骤：模拟服务崩溃，再由新服务恢复并完成投影。
  record.serverIdentity.startTicks = '0';
  getDatabase().prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(record), key);
  rejectProjection = false;
  assert.equal(await bindingStates.recover(context.taskId), true);
  assert.equal(projected, 'new-main', '释放占用之前必须更新为新主线程');
  assert.equal(getDatabase().prepare('SELECT value FROM metadata WHERE key=?').get(key), undefined);
  assert.equal(store.queueSessionRun(context.taskId, 'resume new main').status, 'queued');
  store.requestSessionStop(context.taskId);
});

test('a stale Task generation cannot project a thread binding', () => {
  const context = fixture('state-thread-fence');
  context.runtime = { threadId: 'old-main' };
  states.started(context);
  // 业务步骤：模拟相同 Task ID 对应的新一代任务，旧 owner 的绑定写入必须失败。
  getDatabase().prepare('UPDATE tasks SET created_at=? WHERE id=?').run('replacement-generation', context.taskId);
  assert.throws(() => states.bindThread(context, { threadId: 'new-main' }), /ownership changed/);
  getDatabase().prepare('UPDATE tasks SET created_at=? WHERE id=?').run(context.taskCreatedAt, context.taskId);
  states.ended(context, { reason: 'operator', exitCode: 0 });
});

test('a later switch completes an earlier pending projection before saving its own binding', () => {
  const context = fixture('state-thread-chain');
  context.runtime = { threadId: 'main-a' };
  let unavailable = true;
  const projected = [];
  const bindingStates = createInteractiveTaskStateStore({ database: store.ensureStorage, appendWorklog: store.appendSessionWorklog,
    assertWritable: store.assertNoPlatformMaintenance, getMaintenance: store.getPlatformMaintenance,
    projectThread(_context, binding) {
      if (unavailable) throw new Error('projection unavailable');
      projected.push([binding.previousThreadId, binding.threadId, binding.version]);
    } });
  bindingStates.started(context);
  // 业务步骤：第一次切换尚未完成投影，CLI 又确认了下一次主线程切换。
  assert.throws(() => bindingStates.bindThread(context, { threadId: 'main-b' }), /projection unavailable/);
  unavailable = false;
  bindingStates.bindThread(context, { threadId: 'main-c' });
  assert.deepEqual(projected, [['main-a', 'main-b', 1], ['main-b', 'main-c', 2]],
    '连续切换应按已保存的意图向前完成，不能永久卡在第一份意图');
  bindingStates.ended(context, { reason: 'operator', exitCode: 0 });
});

test('an unconfirmed switch cannot silently release ownership and resume the old thread', () => {
  const context = fixture('state-thread-unconfirmed');
  const codexHome = path.join(root, 'unconfirmed-home');
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const journal = path.join(codexHome, 'events.jsonl');
  fs.writeFileSync(journal, '');
  context.runtime = { threadId: 'old-main', codexHome, lifecycle: { owner: context.owner, journal } };
  states.started(context);
  // 业务步骤：切换输入已经送出，原生事件还未确认时服务结束。
  const cancel = states.markThreadSwitch(context);
  assert.throws(() => states.ended(context, { reason: 'web_owner_lost', exitCode: 1 }), /not been confirmed/);
  assert.equal(store.getSession(context.taskId).executionMode, 'interactive', '恢复目标未确认时保留占用');
  cancel();
  states.ended(context, { reason: 'operator', exitCode: 0 });
});

test('maintenance and CLI reservation exclude each other atomically', t => {
  const context = fixture('state-maintenance');
  const owner = 'interactive-maintenance-test';
  t.after(() => {
    store.releasePlatformMaintenance(owner);
    states.ended(context, { reason: 'operator', exitCode: 0 });
  });
  store.acquirePlatformMaintenance('recovery_checkpoint', owner);
  assert.throws(() => states.reserve(context), error => error.statusCode === 503);
  assert.throws(() => states.started(context), error => error.statusCode === 503);
  assert.equal(store.getSession(context.taskId).status, 'waiting_review');
  assert.equal(store.getPlatformActivityCounts().interactiveClis, 0);
  store.releasePlatformMaintenance(owner);
  states.reserve(context);
  assert.throws(() => store.acquirePlatformMaintenance('recovery_checkpoint', owner),
    error => error.statusCode === 409 && error.activityCounts.interactiveClis === 1);
  states.started(context);
  const before = store.getSession(context.taskId);
  // 模拟旧版本服务或外部维护租约：已有 CLI 也必须遵守维护窗口。
  getDatabase().prepare('INSERT INTO metadata(key,value) VALUES (?,?)').run('platform_maintenance', JSON.stringify({
    owner, kind: 'recovery_checkpoint', expiresAt: new Date(Date.now() + 60000).toISOString(),
  }));
  assert.throws(() => states.assertInputAllowed(context), error => error.statusCode === 503);
  assert.equal(states.update(context, 'running').deferred, true);
  assert.equal(store.getSession(context.taskId).status, 'waiting_input');
  assert.equal(store.getSession(context.taskId).version, before.version);
  store.releasePlatformMaintenance(owner);
  states.assertInputAllowed(context);
  states.update(context, 'running');
  assert.equal(store.getSession(context.taskId).status, 'running');
});

test('reconnect, submit, complete and idle exit synchronize the canonical Task and its statistics', () => {
  const context = fixture('state-flow');
  states.started(context);
  assert.equal(store.getSession(context.taskId).status, 'waiting_input');
  assert.equal(store.getSession(context.taskId).executionMode, 'interactive');
  states.update(context, 'running');
  assert.equal(store.getSession(context.taskId).status, 'running');
  assert.equal(store.sessionStats().activeSessions, 1);
  assert.equal(store.checkStateInvariants().ok, true);
  states.update(context, 'waiting_review');
  assert.equal(store.getSession(context.taskId).status, 'waiting_review');
  assert.equal(store.getSession(context.taskId).leaseOwner, '');
  assert.equal(store.checkStateInvariants().ok, true);
  states.ended(context, { reason: 'client_disconnect_timeout', exitCode: 0, signal: 15 });
  assert.equal(store.getSession(context.taskId).status, 'waiting_review');
  assert.equal(store.getSession(context.taskId).executionMode, undefined);
});

test('managed commands cannot take over an interactive CLI, even while it waits for input', () => {
  const context = fixture('state-exclusive');
  states.started(context);
  assert.throws(() => store.queueSessionRun(context.taskId, 'managed input'), /End the interactive/);
  assert.equal(store.claimPendingCommands('other-worker').length, 0);
  states.ended(context, { reason: 'client_disconnect_timeout', exitCode: 0, signal: 15 });
  assert.equal(store.queueSessionRun(context.taskId, 'managed input').status, 'queued');
  assert.equal(store.claimPendingCommands('other-worker').length, 1);
  store.requestSessionStop(context.taskId);
});

test('startup reserves the Task before spawning and a failed launch leaves its previous state intact', () => {
  const context = { ...fixture('state-reservation'), serverIdentity: inspectProcess(process.pid) };
  states.reserve(context);
  assert.equal(store.getSession(context.taskId).status, 'waiting_review');
  assert.throws(() => store.queueSessionRun(context.taskId, 'concurrent managed input'), /End the interactive/);
  assert.deepEqual(store.recoverExpiredTasks(), []);
  states.ended(context, { reason: 'startup_failed' });
  assert.equal(store.getSession(context.taskId).status, 'waiting_review');
  assert.equal(store.getSession(context.taskId).executionMode, undefined);
});

for (const phase of ['starting', 'idle', 'orphaned']) {
  for (const operation of ['reset', 'delete']) test(`${operation} waits for ${phase} CLI ownership to be released`, () => {
    const context = fixture(`state-${operation}-${phase}`);
    if (phase === 'starting') states.reserve(context);
    else states.started(context);
    if (phase === 'orphaned') {
      states.update(context, 'running');
      const db = getDatabase();
      const key = INTERACTIVE_CLI_KEY_PREFIX + context.taskId;
      const record = JSON.parse(db.prepare('SELECT value FROM metadata WHERE key=?').get(key).value);
      record.serverIdentity.startTicks = '0';
      db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(record), key);
      store.recoverExpiredTasks();
    }
    const mutate = () => operation === 'reset' ? store.resetSession(context.taskId) : store.deleteSession(context.taskId);
    const before = store.getSession(context.taskId);
    assert.throws(mutate, error => error.statusCode === 409 && /interactive/i.test(error.message));
    assert.equal(store.getSession(context.taskId).persistentSessionKey, before.persistentSessionKey);
    states.ended(context, { reason: 'task_stopped', exitCode: 0 });
    const result = mutate();
    assert.equal(operation === 'reset' ? result.status : result, operation === 'reset' ? 'idle' : true);
  });
}

test('a reset receipt can replay while the current CLI keeps its ownership', () => {
  const context = fixture('state-reset-replay');
  const operation = { idempotencyKey: 'interactive-reset-replay' };
  const previous = store.resetSession(context.taskId, operation);
  getDatabase().prepare("UPDATE tasks SET status='waiting_review',persistent_session_key=? WHERE id=?")
    .run(context.sessionKey, context.taskId);
  states.started(context);
  assert.equal(store.resetSession(context.taskId, operation).status, previous.status);
  assert.equal(store.getSession(context.taskId).status, 'waiting_input');
  assert.equal(store.getSession(context.taskId).executionMode, 'interactive');
  states.ended(context, { reason: 'operator', exitCode: 0 });
});

test('a live CLI lease is retained without creating a duplicate automatic recovery', () => {
  const context = fixture('state-live-recovery');
  states.started(context);
  states.update(context, 'running');
  getDatabase().prepare('UPDATE tasks SET lease_expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', context.taskId);
  assert.deepEqual(store.recoverExpiredTasks(), []);
  assert.equal(store.getSession(context.taskId).status, 'running');
  assert.equal(store.claimPendingCommands('recovery-worker').length, 0);
  states.ended(context, { reason: 'task_stopped', exitCode: 0, signal: 15 });
});

test('background follow-ups wait for the CLI to release ownership and retain their existing schedule', () => {
  const context = fixture('state-background');
  states.started(context);
  states.update(context, 'running');
  const now = new Date().toISOString();
  getDatabase().prepare(`INSERT INTO scheduled_jobs(id,task_id,due_at,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,?,?,?)`).run('interactive-background-check', context.taskId, now, 'interactive-background-check', now, now);
  states.update(context, 'waiting_review');
  assert.equal(store.getSession(context.taskId).status, 'waiting_scheduled');
  assert.equal(states.update(context, 'waiting_review').hasDueScheduledWork, true,
    '到期续行必须通知仍连接的空闲 CLI 移交执行权');
  const [ownedJob] = store.claimDueScheduledJobs('background-worker');
  assert.equal(store.dispatchClaimedScheduledJob(ownedJob.id, 'background-worker'), null,
    '交互 CLI 未移交执行权时不能创建第二个 Codex 轮次');
  assert.equal(store.listScheduledJobs(context.taskId)[0].status, 'pending');
  assert.equal(store.claimPendingCommands('background-worker').length, 0);
  states.ended(context, { reason: 'client_disconnect_timeout', exitCode: 0, signal: 15 });
  assert.equal(store.getSession(context.taskId).status, 'waiting_scheduled');
  const [job] = store.claimDueScheduledJobs('background-worker');
  assert.equal(job.id, 'interactive-background-check');
  store.dispatchClaimedScheduledJob(job.id, 'background-worker');
  assert.equal(store.getSession(context.taskId).status, 'queued');
  store.requestSessionStop(context.taskId);
});

test('future schedules do not ask an idle CLI to hand off before their due time', () => {
  const context = fixture('state-future-background');
  states.started(context);
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 60000).toISOString();
  getDatabase().prepare(`INSERT INTO scheduled_jobs(id,task_id,due_at,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,?,?,?)`).run('interactive-future-check', context.taskId, future, 'interactive-future-check', now, now);
  assert.equal(states.update(context, 'waiting_review').hasDueScheduledWork, false, '未到期时保持当前 CLI 体验');
  getDatabase().prepare("UPDATE scheduled_jobs SET status='cancelled' WHERE id=?").run('interactive-future-check');
  states.ended(context, { reason: 'operator', exitCode: 0 });
});

test('an active background process can be checked without ending its connected CLI', () => {
  const context = fixture('state-live-background-check');
  states.started(context);
  const db = getDatabase();
  const now = new Date().toISOString();
  const identity = inspectProcess(process.pid);
  const log = path.join(root, 'live-background.log');
  fs.writeFileSync(log, 'background work is running\n');
  db.prepare(`INSERT INTO external_attempts(id,task_id,chain_key,generation,pid,pid_start_ticks,process_group_id,
    log_path,started_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run('interactive-live-background', context.taskId, 'live-background', 1, identity.pid,
      identity.startTicks, identity.processGroupId, log, now, now, now);
  db.prepare(`INSERT INTO scheduled_jobs(id,task_id,external_attempt_id,due_at,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?)`).run('interactive-live-poll', context.taskId, 'interactive-live-background',
    now, 'interactive-live-poll', now, now);
  assert.equal(states.update(context, 'waiting_review').hasDueScheduledWork, false,
    '只需观察运行中后台进程时不应结束 CLI');
  const [job] = store.claimDueScheduledJobs('live-background-worker');
  assert.equal(store.dispatchClaimedScheduledJob(job.id, 'live-background-worker'), null);
  assert.equal(store.getSession(context.taskId).executionMode, 'interactive');
  assert.equal(store.listScheduledJobs(context.taskId)[0].status, 'pending');
  assert.equal(store.claimPendingCommands('live-background-worker').length, 0, '后台进程未结束时不创建模型轮次');
  db.prepare("UPDATE external_attempts SET status='succeeded' WHERE id=?").run('interactive-live-background');
  db.prepare('UPDATE scheduled_jobs SET due_at=? WHERE id=?').run(now, job.id);
  assert.equal(states.update(context, 'waiting_review').hasDueScheduledWork, true,
    '后台结果已就绪时才请求空闲 CLI 移交执行权');
  db.prepare("UPDATE scheduled_jobs SET status='cancelled' WHERE id=?").run(job.id);
  states.ended(context, { reason: 'operator', exitCode: 0 });
});

test('background completion refreshes Task status even when the CLI stays idle', () => {
  const context = fixture('state-background-complete');
  states.started(context);
  const now = new Date().toISOString();
  getDatabase().prepare(`INSERT INTO scheduled_jobs(id,task_id,due_at,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,?,?,?)`).run('interactive-finished-check', context.taskId, now, 'interactive-finished-check', now, now);
  states.update(context, 'waiting_review');
  getDatabase().prepare("UPDATE scheduled_jobs SET status='completed' WHERE id=?").run('interactive-finished-check');
  assert.equal(states.update(context, 'waiting_review').changed, true);
  assert.equal(store.getSession(context.taskId).status, 'waiting_review');
  states.ended(context, { reason: 'operator', exitCode: 0, signal: 15 });
});

test('Worker retains ownership after PTY exit until the owning Web finishes runtime cleanup', () => {
  const context = { ...fixture('state-dead-recovery'), processIdentity: null };
  states.started(context);
  states.update(context, 'running');
  getDatabase().prepare('UPDATE tasks SET lease_expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', context.taskId);
  assert.deepEqual(store.recoverExpiredTasks(), []);
  assert.equal(store.getSession(context.taskId).executionMode, 'interactive');
  assert.equal(store.getSession(context.taskId).status, 'running');
  assert.throws(() => store.queueSessionRun(context.taskId, 'overlap'), /active run command/);
  states.ended(context, { reason: 'launcher_exited', exitCode: 1 });
  assert.equal(store.getSession(context.taskId).status, 'interrupted');
  assert.equal(store.getSession(context.taskId).executionMode, undefined);
  assert.deepEqual(store.recoverExpiredTasks(), []);
  assert.equal(store.claimPendingCommands('recovery-worker').length, 0);
});

test('stale CLI events cannot change a replacement Task generation', () => {
  const context = fixture('state-generation');
  states.started(context);
  getDatabase().prepare('UPDATE tasks SET created_at=?,persistent_session_key=? WHERE id=?')
    .run('2099-01-01T00:00:00.000Z', 'single:replacement', context.taskId);
  assert.equal(states.update(context, 'running'), null);
  states.ended(context, { reason: 'task_stopped', exitCode: 0 });
  assert.equal(store.getSession(context.taskId).status, 'waiting_input');
  store.recoverExpiredTasks();
  assert.equal(getDatabase().prepare('SELECT 1 FROM metadata WHERE key=?').get(INTERACTIVE_CLI_KEY_PREFIX + context.taskId), undefined);
});

test('stopping an interactive CLI preserves a successful idempotent stop receipt', () => {
  const context = fixture('state-stop');
  states.started(context);
  states.update(context, 'running');
  states.ended(context, { reason: 'task_stopped', exitCode: 0, signal: 15 });
  const operation = { idempotencyKey: 'interactive-stop', interactiveTerminated: true };
  assert.equal(store.requestSessionStop(context.taskId, operation), true);
  assert.equal(store.getSession(context.taskId).status, 'stopped');
  assert.equal(store.requestSessionStop(context.taskId, { idempotencyKey: 'interactive-stop' }), true);
});

test('a concurrent stop keeps priority over late interactive lifecycle events', () => {
  const context = fixture('state-stop-priority');
  states.started(context);
  states.update(context, 'running');
  getDatabase().prepare("UPDATE tasks SET status='stopping',cancel_requested=1 WHERE id=?").run(context.taskId);
  assert.equal(states.update(context, 'waiting_review'), null);
  states.ended(context, { reason: 'task_ownership_lost', exitCode: 0, signal: 15 });
  assert.equal(store.getSession(context.taskId).status, 'stopping');
  store.recoverExpiredTasks();
  assert.equal(store.getSession(context.taskId).status, 'stopped');
});

function recoveryStore(releaseAbandoned) {
  return createInteractiveTaskStateStore({ database: store.ensureStorage, appendWorklog: store.appendSessionWorklog,
    assertWritable: store.assertNoPlatformMaintenance, getMaintenance: store.getPlatformMaintenance, releaseAbandoned });
}

function abandonedContext(id) {
  const context = fixture(id);
  context.serverIdentity = { ...context.serverIdentity, startTicks: '0' };
  return context;
}

test('a dead Web owner cannot renew a live CLI lease and reconnect drains it only once', async () => {
  const context = abandonedContext('state-abandoned');
  states.started(context);
  states.update(context, 'running');
  assert.deepEqual(store.recoverExpiredTasks(), []);
  assert.equal(store.getSession(context.taskId).status, 'interrupted');
  assert.equal(store.getSession(context.taskId).leaseOwner, '');
  assert.equal(store.checkStateInvariants().ok, true);
  assert.throws(() => store.queueSessionRun(context.taskId, 'overlap'), /End the interactive/);
  assert.throws(() => states.reserve({ ...context, owner: 'replacement-cli' }), error => error.statusCode === 503);
  let finish;
  let releases = 0;
  const recovering = recoveryStore(async (record, canRelease) => {
    releases++;
    assert.equal(record.owner, context.owner);
    assert.equal(canRelease(), true);
    await new Promise(resolve => { finish = resolve; });
  });
  const first = recovering.recover(context.taskId);
  const second = recovering.recover(context.taskId);
  assert.equal(first, second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases, 1);
  assert.equal(store.getSession(context.taskId).executionMode, 'interactive');
  finish();
  assert.equal(await first, true);
  assert.equal(store.getSession(context.taskId).status, 'interrupted');
  assert.equal(store.getSession(context.taskId).executionMode, undefined);
  assert.equal(store.queueSessionRun(context.taskId, 'resume explicitly').status, 'queued');
  store.requestSessionStop(context.taskId);
});

test('failed orphan cleanup keeps ownership and can be retried safely', async () => {
  const context = abandonedContext('state-abandoned-retry');
  states.started(context);
  let fail = true;
  const recovering = recoveryStore(async () => {
    if (fail) throw new Error('Fixture runtime is still running');
  });
  await assert.rejects(recovering.recover(context.taskId), error => error.statusCode === 503);
  assert.throws(() => store.queueSessionRun(context.taskId, 'overlap'), /End the interactive/);
  fail = false;
  assert.equal(await recovering.recover(context.taskId, { reason: 'task_stopped' }), true);
  assert.equal(store.getSession(context.taskId).status, 'stopped');
});

test('orphan recovery cannot release a replacement Task or ownership record', async () => {
  const context = abandonedContext('state-abandoned-generation');
  states.started(context);
  let finish;
  let canRelease;
  const recovering = recoveryStore(async (_record, guard) => {
    canRelease = guard;
    await new Promise(resolve => { finish = resolve; });
  });
  const cleanup = recovering.recover(context.taskId);
  await new Promise(resolve => setImmediate(resolve));
  const replacement = { ...context, owner: 'replacement-owner', taskCreatedAt: '2099-01-01T00:00:00.000Z',
    phase: 'ready', state: 'waiting_input' };
  getDatabase().prepare('UPDATE tasks SET created_at=? WHERE id=?').run(replacement.taskCreatedAt, context.taskId);
  getDatabase().prepare('UPDATE metadata SET value=? WHERE key=?')
    .run(JSON.stringify(replacement), INTERACTIVE_CLI_KEY_PREFIX + context.taskId);
  assert.equal(canRelease(), false);
  finish();
  await assert.rejects(cleanup, /ownership changed/);
  assert.equal(JSON.parse(getDatabase().prepare('SELECT value FROM metadata WHERE key=?')
    .get(INTERACTIVE_CLI_KEY_PREFIX + context.taskId).value).owner, replacement.owner);
  states.ended(replacement, { reason: 'operator', exitCode: 0 });
});

test('abandoned startup cleanup preserves the previous Task state', async () => {
  const context = abandonedContext('state-abandoned-startup');
  states.reserve(context);
  store.recoverExpiredTasks();
  const recovering = recoveryStore(async () => {});
  await recovering.recover(context.taskId);
  assert.equal(store.getSession(context.taskId).status, 'waiting_review');
  assert.equal(store.getSession(context.taskId).executionMode, undefined);
});

for (const leaderExited of [false, true]) test(`orphan recovery drains real CLI groups and detached helpers (leader exited=${leaderExited})`,
  { timeout: 15000 }, async t => {
    const context = abandonedContext(`state-abandoned-process-${leaderExited}`);
    const runtimeRoot = path.join(root, context.taskId);
    fs.mkdirSync(runtimeRoot);
    const native = path.join(runtimeRoot, 'codex');
    fs.symlinkSync(process.execPath, native);
    context.runtime = { sessionId: leaderExited ? 'session-1111111111111111' : 'session-2222222222222222',
      codexHome: runtimeRoot };
    const executable = `
      const { spawn } = require('node:child_process');
      const { once } = require('node:events');
      process.on('SIGTERM', () => process.exit(0));
      const children = {};
      Promise.all(['native', 'opaque', 'independent'].map(async role => {
        const child = spawn(role === 'native' ? ${JSON.stringify(native)} : process.execPath,
          ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);process.send("ready");',
            ...(role === 'native' ? ['resume', 'fixture-thread'] : [])],
          { detached: role !== 'opaque', stdio: ['ignore','ignore','ignore','ipc'] });
        children[role] = child.pid;
        await once(child, 'message');
      })).then(() => process.send({ pid: process.pid, ...children }));
      setInterval(()=>{},1000);
    `;
    const leader = spawn(process.execPath, ['-e', executable], { detached: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, CODEX_HOME: runtimeRoot, WECOM_BRIDGE_SESSION_ID: context.runtime.sessionId } });
    const leaderExit = once(leader, 'exit');
    let identities = [];
    const alive = identity => {
      const current = inspectProcess(identity?.pid);
      return Boolean(current && current.state !== 'Z' && current.startTicks === identity.startTicks);
    };
    t.after(async () => {
      if (context.processIdentity) signalVerifiedProcessGroup(context.processIdentity, 'SIGKILL');
      for (const identity of identities) if (alive(identity)) process.kill(identity.pid, 'SIGKILL');
      if (leader.exitCode === null && !leader.signalCode) leader.kill('SIGKILL');
      await leaderExit;
      states.ended(context, { reason: 'task_stopped', exitCode: 0 });
    });
    const [pids] = await once(leader, 'message');
    identities = Object.values(pids).map(inspectProcess);
    assert(identities.every(Boolean));
    context.processIdentity = identities[0];
    states.started(context);
    states.update(context, 'running');
    if (leaderExited) {
      leader.kill('SIGKILL');
      await leaderExit;
    }
    store.recoverExpiredTasks();
    assert.equal(await states.recover(context.taskId), true);
    assert.equal(alive(identities[0]), false);
    assert.equal(alive(identities[1]), false, '同一 Session 的 detached 原生 CLI 必须释放');
    assert.equal(alive(identities[2]), false, 'PTY 组中残留进程必须先退出');
    assert.equal(alive(identities[3]), true, '独立业务进程必须保留');
    assert.equal(store.getSession(context.taskId).status, 'interrupted');
    assert.equal(store.getSession(context.taskId).executionMode, undefined);
  });
