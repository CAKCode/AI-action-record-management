'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocket } = require('ws');
const { resolveBridgeSessionRuntime, releaseSessionRuntimeProcessesAndWait } = require('./bridge-runtime-cleanup');
const { inspectProcess, signalVerifiedProcessGroup, processGroupStillBelongsTo } = require('./process-identity');
const { createCliTurnState } = require('./codex-cli-turn-state');
const { createCodexInputTracker } = require('./codex-terminal-input');
const { createCodexTerminalUi } = require('./codex-terminal-ui');

const DEFAULT_MAX_TERMINALS = 6;
const DEFAULT_REPLAY_BYTES = 64 * 1024 * 1024;
const MAX_REPLAY_BYTES = 128 * 1024 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;
const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
const DEFAULT_TERMINATION_TIMEOUT_MS = 5000;
const DEFAULT_DISCONNECT_TIMEOUT_MS = 60 * 1000;

function terminalError(message, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode, expected: true });
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, number));
}

function optionalBoundedInteger(value, minimum, maximum, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  if (value === 0 || String(value).trim() === '0') return 0;
  return boundedInteger(value, minimum, maximum, fallback);
}

function resolveCodexBinary(environment = process.env) {
  const configured = String(environment.CODEX_TASK_REAL_CODEX_BIN || environment.CODEX_BIN || '').trim();
  const candidates = configured
    ? [configured]
    : String(environment.PATH || '').split(path.delimiter).filter(Boolean)
      .map((directory) => path.join(directory, 'codex'));
  for (const candidate of candidates) {
    try {
      const resolved = fs.realpathSync(candidate);
      fs.accessSync(resolved, fs.constants.X_OK);
      return resolved;
    } catch {}
  }
  return '';
}

function sendControl(socket, payload) {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(payload));
}

function sendOutput(socket, chunk) {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      resolve(false);
      return;
    }
    socket.send(Buffer.from(chunk), { binary: true }, (error) => {
      if (error) reject(error);
      else resolve(true);
    });
  });
}

function createCodexTerminalManager(options) {
  if (typeof options?.getTask !== 'function') throw new TypeError('getTask is required');
  const environment = options.environment || process.env;
  const pty = options.pty || require('node-pty');
  const codexBinary = options.codexBinary || resolveCodexBinary(environment);
  const activeStatuses = new Set(options.activeStatuses || []);
  const maxTerminals = boundedInteger(
    options.maxTerminals ?? environment.CODEX_INTERACTIVE_MAX_TERMINALS,
    1,
    32,
    DEFAULT_MAX_TERMINALS,
  );
  const maxOpenTerminals = boundedInteger(
    options.maxOpenTerminals ?? environment.CODEX_INTERACTIVE_MAX_OPEN_TERMINALS,
    1,
    32,
    maxTerminals,
  );
  const maxReplayBytes = boundedInteger(
    options.maxReplayBytes ?? environment.CODEX_INTERACTIVE_REPLAY_BYTES,
    64 * 1024,
    MAX_REPLAY_BYTES,
    DEFAULT_REPLAY_BYTES,
  );
  const terminationTimeoutMs = boundedInteger(
    options.terminationTimeoutMs,
    100,
    30000,
    DEFAULT_TERMINATION_TIMEOUT_MS,
  );
  const disconnectTimeoutMs = optionalBoundedInteger(
    options.disconnectTimeoutMs ?? environment.CODEX_INTERACTIVE_DISCONNECT_TIMEOUT_MS,
    1000,
    24 * 60 * 60 * 1000,
    DEFAULT_DISCONNECT_TIMEOUT_MS,
  );
  const scheduleTimer = options.setTimeout || setTimeout;
  const cancelTimer = options.clearTimeout || clearTimeout;
  const terminals = new Map();
  const starting = new Map();
  // Browser history can be discarded before detached native CLI processes exit.
  // Retain only their ownership context, without keeping replay buffers alive.
  const runtimeRecords = new Map();
  const completionOperations = new Map();
  const transcriptFailures = new Map();
  const releaseRuntime = options.releaseRuntime || releaseSessionRuntimeProcessesAndWait;
  let stopping = false;
  let shutdownPromise = null;

  function terminalProcessGroupIsAlive(entry) {
    if (entry.groupExited) return false;
    const identity = entry.processIdentity;
    const alive = Boolean(identity && identity.processGroupId === identity.pid && identity.sessionId === identity.pid
      && processGroupStillBelongsTo(identity));
    if (entry.exited && !alive) entry.groupExited = true;
    return alive;
  }

  function terminalOwnsRuntime(entry) {
    return Boolean(entry && ((!entry.exited && entry.process) || terminalProcessGroupIsAlive(entry)
      || (entry.exited && !entry.cleanupFinished)));
  }

  function releaseExitedEntry(entry) {
    if (entry.exited && !terminalOwnsRuntime(entry) && entry.clients.size === 0
      && terminals.get(entry.taskId) === entry) terminals.delete(entry.taskId);
  }

  function rememberRuntime(task, runtime) {
    const key = JSON.stringify([task.id, task.createdAt || '', runtime.sessionId, runtime.codexHome]);
    runtimeRecords.set(key, { key, taskId: task.id, taskCreatedAt: task.createdAt || '',
      sessionKey: task.persistentSessionKey, runtime, cleanupPromise: null });
    return key;
  }

  function releaseRecordedRuntime(record, canRelease = () => true) {
    if (record.cleanupPromise) return record.cleanupPromise;
    record.cleanupPromise = Promise.resolve().then(() => {
      if (!canRelease()) throw terminalError('CLI runtime ownership changed before cleanup', 503);
      return releaseRuntime(record.runtime, { includeCliMain: true, canRelease });
    })
      .then(result => {
        if (result.errors.length || result.skipped || !canRelease()) {
          const detail = result.errors.map(item => item.error).join('; ') || 'runtime ownership changed';
          throw terminalError(`Codex runtime release failed for ${record.taskId}: ${detail}`, 503);
        }
        if (runtimeRecords.get(record.key) === record) runtimeRecords.delete(record.key);
        return result;
      }).finally(() => { record.cleanupPromise = null; });
    return record.cleanupPromise;
  }

  function forgetReleasedRuntime(lease, result) {
    if (result.errors.length || result.skipped) return;
    for (const record of runtimeRecords.values()) {
      if (record.taskId !== lease.taskId || record.taskCreatedAt !== lease.taskCreatedAt
        || record.sessionKey !== lease.sessionKey || record.runtime.sessionId !== result.sessionId) continue;
      const entry = terminals.get(record.taskId);
      if (entry?.runtimeRecordKey === record.key && terminalOwnsRuntime(entry)) continue;
      runtimeRecords.delete(record.key);
    }
  }

  function audit(taskId, kind, message, payload = {}) {
    try {
      options.appendWorklog?.(taskId, { kind, message, payload });
    } catch (error) {
      options.onError?.(error);
    }
  }

  function appendReplay(entry, chunk) {
    const bytes = Buffer.from(chunk);
    entry.replayChunks.push(bytes);
    entry.replayBytes += bytes.length;
    while (entry.replayBytes > maxReplayBytes && entry.replayChunks.length > 1) {
      entry.replayBytes -= entry.replayChunks.shift().length;
    }
  }

  function broadcastControl(entry, payload) {
    for (const client of entry.clients) sendControl(client, payload);
  }

  function broadcastOutput(entry, chunk) {
    const output = Buffer.from(chunk);
    for (const client of entry.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(output, { binary: true });
    }
  }

  function publishTaskState(entry) {
    if (!options.taskState) return;
    const task = options.getTask(entry.taskId);
    if (!task || task.createdAt !== entry.taskCreatedAt) return;
    broadcastControl(entry, { type: 'task', task: {
      id: task.id, createdAt: task.createdAt, status: task.status, version: task.version,
      updatedAt: task.updatedAt, executionMode: task.executionMode || '', interactiveCli: task.interactiveCli || null,
    } });
  }

  function synchronizeTaskState(entry) {
    if (!options.taskState) return true;
    if (entry.exited || entry.startupError) return false;
    try {
      let snapshot = entry.turnState.snapshot();
      entry.observedThreadId = snapshot.primaryThreadId || entry.runtime.threadId;
      let bindingError;
      if (snapshot.binding) {
        try {
          if (!options.taskState.bindThread) throw new Error('Interactive thread binding persistence is unavailable');
          options.taskState.bindThread(entry.taskContext, snapshot.binding);
          entry.turnState.committedBinding(snapshot.binding.threadId);
          snapshot = entry.turnState.snapshot();
          publishTaskState(entry);
        } catch (error) { bindingError = error; }
      }
      if (snapshot.switchAcknowledged) {
        options.taskState.resolveThreadSwitch?.(entry.taskContext);
        entry.turnState.acknowledgedSwitch();
      }
      let status = entry.taskStatus;
      if (bindingError) status = 'running';
      if (entry.turnSubmitted || snapshot.revision > entry.initialTurnRevision) {
        if (snapshot.state === 'busy' && snapshot.turnActive) status = 'running';
        else if (snapshot.state === 'idle' && snapshot.terminalEvent) {
          status = snapshot.terminalEvent === 'turn_aborted' ? 'interrupted' : 'waiting_review';
        }
      }
      const record = options.taskState.update(entry.taskContext, status);
      if (!record) {
        terminateEntry(entry, 'task_ownership_lost');
        return false;
      }
      if (record.deferred) return false;
      if (record.changed || entry.taskStatus !== status) {
        entry.taskStatus = status;
        publishTaskState(entry);
      }
      if (bindingError) throw bindingError;
      if (record.hasDueScheduledWork && snapshot.state === 'idle' && !entry.pendingInputs
        && entry.inputTracker.isEmpty() && (entry.clients.size === 0 || entry.ui.peek()?.composerEmpty)) {
        terminateEntry(entry, 'scheduled_handoff');
      }
      return true;
    } catch (error) {
      options.onError?.(error);
      return false;
    }
  }

  function finishTaskState(entry) {
    if (!options.taskState || entry.taskStateEnded) return true;
    try {
      options.taskState.ended(entry.taskContext, { reason: entry.terminationReason, ...entry.exitResult });
      entry.taskStateEnded = true;
      publishTaskState(entry);
      return true;
    } catch (error) { options.onError?.(error); return false; }
  }

  function clearDisconnectTimer(entry) {
    if (!entry.disconnectTimer) return;
    cancelTimer(entry.disconnectTimer);
    entry.disconnectTimer = null;
  }

  function scheduleDisconnectedTermination(entry) {
    if (stopping || disconnectTimeoutMs === 0 || entry.exited || entry.clients.size > 0 || entry.disconnectTimer) return;
    entry.disconnectTimer = scheduleTimer(() => {
      entry.disconnectTimer = null;
      if (entry.exited || entry.clients.size > 0) return;
      let idle = false;
      try { idle = !entry.pendingInputs && entry.turnState.isIdle(); } catch (error) { options.onError?.(error); }
      if (!idle) {
        scheduleDisconnectedTermination(entry);
        return;
      }
      terminateEntry(entry, 'client_disconnect_timeout');
    }, disconnectTimeoutMs);
    entry.disconnectTimer.unref?.();
  }

  function launchContext(task) {
    if (!task.persistentSessionKey) {
      throw terminalError('Start this task once before opening its interactive Codex CLI');
    }
    const runtime = (options.resolveRuntime || resolveBridgeSessionRuntime)(task.persistentSessionKey);
    if (!runtime) throw terminalError('The task Bridge Session runtime is not available');
    if (!runtime.threadId) throw terminalError('The task does not have a resumable Codex thread yet');
    options.prepareRuntime?.(task.id, runtime);
    for (const [target, label] of [[runtime.cwdDir, 'workspace'], [runtime.codexHome, 'Codex home']]) {
      let stat;
      try { stat = fs.statSync(target); } catch {}
      if (!stat?.isDirectory()) {
        if (label === 'Codex home') {
          throw terminalError(
            'The task Codex Home has expired; run the task once to recreate its Runtime before reconnecting',
          );
        }
        throw terminalError(`The task ${label} is not available`);
      }
    }
    return runtime;
  }

  function recordTranscriptFailure(entry, error) {
    if (entry.transcriptError) return;
    entry.transcriptError = error;
    transcriptFailures.set(entry.taskId, error);
    options.onError?.(Object.assign(
      new Error(`Interactive Codex CLI transcript failed for ${entry.taskId}`),
      { cause: error },
    ));
    terminateEntry(entry, 'transcript_failed');
  }

  function spawnTerminal(task, cols, rows, { readyFile = null, socket, cancelled } = {}) {
    if (stopping) throw terminalError('Interactive terminals are shutting down', 503);
    const pending = starting.get(task.id);
    if (pending) {
      if (readyFile || pending.readyFile || pending.createdAt !== task.createdAt || pending.sessionKey !== task.persistentSessionKey) {
        throw terminalError('Another CLI startup is in progress; retry after it finishes', 503);
      }
      pending.clients.add(socket);
      return pending.promise;
    }
    if (!codexBinary) throw terminalError('Codex CLI executable is not available', 503);
    if (activeStatuses.has(task.status)) {
      throw terminalError('Wait for the managed task turn to finish before opening interactive CLI');
    }
    if (starting.size + [...terminals.values()].filter(terminalOwnsRuntime).length >= maxTerminals) {
      throw terminalError('Interactive terminal capacity has been reached', 503);
    }
    const openTerminalCount = [...terminals.values()]
      .filter(entry => terminalOwnsRuntime(entry) && entry.clients.size > 0).length;
    if (openTerminalCount + [...starting.values()].filter(start => !start.readyFile).length >= maxOpenTerminals) {
      throw terminalError('Interactive terminal connection capacity has been reached', 503);
    }
    const taskContext = { taskId: task.id, taskCreatedAt: task.createdAt || '', sessionKey: task.persistentSessionKey,
      restoringArchive: Boolean(readyFile), owner: `interactive-cli:${crypto.randomUUID()}`, serverIdentity: inspectProcess(process.pid), processIdentity: null };
    options.taskState?.reserve(taskContext);
    let runtime;
    let lifecycle;
    try {
      runtime = launchContext(task);
      lifecycle = options.prepareLifecycle?.(runtime, taskContext, codexBinary);
    } catch (error) {
      options.taskState?.ended(taskContext, { reason: 'startup_failed' });
      throw error;
    }
    if (!lifecycle?.then) {
      if (lifecycle) runtime.lifecycle = lifecycle;
      return spawnPreparedTerminal(task, cols, rows, readyFile, taskContext, runtime);
    }

    const start = { createdAt: task.createdAt, sessionKey: task.persistentSessionKey, readyFile,
      clients: new Set(socket ? [socket] : []), cancelled: false };
    async function finishStartup() {
      try {
        runtime.lifecycle = await lifecycle;
        const current = options.getTask(task.id);
        const abandoned = readyFile ? cancelled() : ![...start.clients].some(client => client.readyState === WebSocket.OPEN);
        if (stopping || start.cancelled || abandoned) throw terminalError('Interactive CLI startup was cancelled', 503);
        if (!current || current.createdAt !== task.createdAt || current.persistentSessionKey !== task.persistentSessionKey
          || current.releaseCycleStatus === 'deleting' || activeStatuses.has(current.status)
          || (current.status === 'completed') !== Boolean(readyFile)) {
          throw terminalError('Task changed during interactive CLI startup');
        }
      } catch (error) {
        options.taskState?.ended(taskContext, { reason: 'startup_failed' });
        throw error;
      }
      return spawnPreparedTerminal(task, cols, rows, readyFile, taskContext, runtime);
    }
    start.promise = finishStartup().finally(() => starting.delete(task.id));
    starting.set(task.id, start);
    return start.promise;
  }

  function spawnPreparedTerminal(task, cols, rows, readyFile, taskContext, runtime) {
    taskContext.runtime = runtime;
    let turnState;
    try {
      turnState = createCliTurnState(runtime);
      options.taskState?.prepared?.(taskContext);
    } catch (error) {
      options.taskState?.ended(taskContext, { reason: 'startup_failed' });
      throw error;
    }
    let initialTurnRevision = 0;
    try { initialTurnRevision = turnState.snapshot().revision; } catch (error) { options.onError?.(error); }
    const environment = {
      ...process.env,
      CODEX_HOME: runtime.codexHome,
      WECOM_BRIDGE_SESSION_ID: runtime.sessionId,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TMPDIR: runtime.chatfileDir,
      TMP: runtime.chatfileDir,
      TEMP: runtime.chatfileDir,
    };
    delete environment.NO_COLOR;
    delete environment.CODEX_DESK_AUTH_USER;
    delete environment.CODEX_DESK_AUTH_PASSWORD;
    const args = [
      '--dangerously-bypass-approvals-and-sandbox',
      '-c', `projects.${JSON.stringify(runtime.cwdDir)}.trust_level="trusted"`,
      '-C', runtime.cwdDir,
      ...(runtime.lifecycle?.args || []),
      'resume', runtime.threadId,
    ];
    let processHandle;
    try {
      let program = codexBinary;
      if (environment.CODEX_SESSION_POD_CONFIG) {
        if (environment.CODEX_SESSION_POD_BACKEND === 'kubernetes') {
          const db = require('./database').getDatabase();
          db.transaction(() => require('./kube-slots').reserve(db, task.id, task.persistentSessionKey)).immediate();
        }
        program = require('./pod-runtime').client;
        Object.assign(environment, {
          CODEX_TASK_ID: task.id,
          WECOM_BRIDGE_CHAT_KEY: task.persistentSessionKey,
          CODEX_POD_WORKSPACE: task.workspaceMode === 'session-clone' ? task.sessionRoot : task.workingDir,
          CODEX_TASK_SKILL_SNAPSHOT: path.join(require('./paths').SKILL_SNAPSHOTS_DIR, task.id, task.skillSnapshotId),
        });
      }
      if (readyFile) environment.CONNECT2CLI_READY_FILE = readyFile;
      processHandle = pty.spawn(program, args, {
        name: 'xterm-256color', cols, rows, cwd: runtime.cwdDir, env: environment,
      });
    } catch (error) {
      options.taskState?.ended(taskContext, { reason: 'startup_failed' });
      throw error;
    }
    const identity = inspectProcess(processHandle.pid);
    // forkpty owns a new session/group with this PID, but can return before
    // setsid completes. Keep that group identity even if the launcher exits.
    const processIdentity = identity?.parentPid === process.pid
      ? { ...identity, processGroupId: identity.pid, sessionId: identity.pid } : null;
    taskContext.processIdentity = processIdentity;
    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    const entry = {
      taskId: task.id,
      taskVersion: task.version,
      taskCreatedAt: task.createdAt || '',
      runtimeRecordKey: rememberRuntime(task, runtime),
      runtime,
      observedThreadId: runtime.threadId,
      turnState,
      initialTurnRevision,
      turnSubmitted: false,
      inputTracker: createCodexInputTracker(),
      ui: createCodexTerminalUi({ cols, rows, onError: error => options.onError?.(error),
        onHint(hint) {
          entry.inputTracker.observeUi(hint);
          entry.turnState.observeUi?.(hint);
        } }),
      pendingInputs: 0,
      taskStatus: 'waiting_input',
      taskContext,
      stateTimer: null,
      process: processHandle,
      processIdentity,
      clients: new Set(),
      replayChunks: [],
      replayBytes: 0,
      cols,
      rows,
      exited: false,
      groupExited: false,
      runtimeReleased: false,
      cleanupFinished: false,
      exitWaitPromise: null,
      terminationRequested: false,
      transcript: null,
      transcriptError: null,
      startupError: null,
      preparingRestore: Boolean(readyFile),
      disconnectTimer: null,
      forceKillTimer: null,
      exitPromise,
      resolveExit,
    };
    const startTranscript = () => options.transcripts?.start(task.id, {
      threadId: runtime.threadId, pid: processHandle.pid,
    }) || null;
    function startOwnership() {
      options.taskState?.started(entry.taskContext);
      if (options.taskState) {
        entry.stateTimer = setInterval(() => synchronizeTaskState(entry), 1000);
        entry.stateTimer.unref();
      }
    }
    entry.startOwnership = startOwnership;
    entry.activate = () => {
      entry.transcript = startTranscript();
      for (const chunk of entry.replayChunks) entry.transcript?.append(chunk);
      entry.preparingRestore = false;
    };
    terminals.set(task.id, entry);
    processHandle.onData((chunk) => {
      if (entry.startupError) return;
      if (entry.preparingRestore && entry.replayBytes + Buffer.byteLength(chunk) > maxReplayBytes) {
        entry.startupError = terminalError('CLI startup output exceeded the replay limit', 503);
        terminateEntry(entry, 'startup_failed');
        return;
      }
      try {
        entry.transcript?.append(chunk);
      } catch (error) {
        recordTranscriptFailure(entry, error);
        return;
      }
      appendReplay(entry, chunk);
      entry.ui.write(chunk);
      broadcastOutput(entry, chunk);
    });
    processHandle.onExit(({ exitCode, signal }) => {
      if (entry.exited) return;
      synchronizeTaskState(entry);
      clearInterval(entry.stateTimer);
      clearDisconnectTimer(entry);
      entry.exited = true;
      entry.exitResult = { exitCode, signal };
      entry.process = null;
      entry.ui.dispose();
      // The launcher can exit while its native CLI children still own the PTY
      // process group. Keep escalation until the whole group has exited.
      if (entry.forceKillTimer && !terminalProcessGroupIsAlive(entry)) {
        cancelTimer(entry.forceKillTimer);
        entry.forceKillTimer = null;
      }
      try {
        entry.transcript?.seal({ exitCode, signal, threadId: entry.observedThreadId });
      } catch (error) {
        recordTranscriptFailure(entry, error);
      }
      broadcastControl(entry, { type: 'status', state: 'ended', exitCode, signal, reason: entry.terminationReason || '' });
      audit(task.id, 'session.interactive_cli.ended', `Interactive Codex CLI ended for ${task.id}`, {
        exitCode,
        signal,
        threadId: runtime.threadId,
      });
      entry.resolveExit({ exitCode, signal, transcriptError: entry.transcriptError });
      if (terminalProcessGroupIsAlive(entry)) terminateEntry(entry, 'launcher_exited');
      waitForExit(entry).catch(error => options.onError?.(error));
    });
    let startupStage = 'transcript';
    try {
      if (!readyFile) entry.transcript = startTranscript();
      startupStage = 'ownership';
      if (!readyFile) startOwnership();
    } catch (error) {
      entry.startupError = startupStage === 'transcript'
        ? terminalError(`Interactive Codex CLI transcript could not be started: ${error.message}`, 507)
        : terminalError(`Interactive Codex CLI could not acquire Task ownership: ${error.message}`, error.statusCode || 503);
      audit(task.id, 'session.interactive_cli.start_failed', `Interactive Codex CLI transcript could not be initialized for ${task.id}`, {
        pid: processHandle.pid, threadId: runtime.threadId,
      });
      terminateEntry(entry, 'transcript_initialization_failed');
      waitForExit(entry).catch(cleanupError => options.onError?.(cleanupError));
      throw entry.startupError;
    }
    audit(task.id, 'session.interactive_cli.started', `Interactive Codex CLI started for ${task.id}`, {
      pid: processHandle.pid,
      threadId: runtime.threadId,
      bridgeSessionId: runtime.sessionId,
    });
    return entry;
  }

  async function reconnectArchived(task, commit, cancelled) {
    await options.beforeConnect?.(task.id);
    const dir = fs.mkdtempSync(path.join(require('./paths').RUNTIME_DIR, '.cli-start-'));
    const marker = path.join(dir, 'started');
    let entry;
    try {
      entry = await spawnTerminal(task, 100, 30, { readyFile: marker, cancelled });
      const deadline = Date.now() + 120000;
      while (true) {
        if (entry.startupError) throw entry.startupError;
        if (entry.exited || stopping || cancelled() || Date.now() >= deadline) {
          throw terminalError('Could not connect to the archived CLI; the task remains archived', 503);
        }
        if (entry.replayBytes && fs.existsSync(marker)) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      entry.activate();
      const result = commit(entry.startOwnership);
      scheduleDisconnectedTermination(entry);
      return result;
    } catch (err) {
      if (terminalOwnsRuntime(entry)) await terminateAndWait(task.id, 'restore_failed', task.createdAt);
      throw err;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function currentOrSpawn(task, cols, rows, socket) {
    const taskId = task.id;
    let entry = terminals.get(taskId);
    if (entry?.startupError) throw entry.startupError;
    if (entry?.exited) {
      if (terminalOwnsRuntime(entry)) throw terminalError('Previous CLI runtime is still being released; reconnect again', 503);
      if (terminals.get(taskId) === entry) terminals.delete(taskId);
      entry = null;
    }
    return entry || spawnTerminal(task, cols, rows, { socket });
  }

  function attachArchived(task, socket) {
    let disconnected = false;
    const release = () => { disconnected = true; };
    socket.once('close', release);
    socket.once('error', release);
    sendControl(socket, { type: 'status', state: 'connected', pid: null, threadId: '' });
    Promise.resolve(options.transcripts?.replay(
      task.id,
      (chunk) => sendOutput(socket, chunk),
      { cancelled: () => disconnected },
    ))
      .then(() => {
        if (!disconnected) sendControl(socket, { type: 'status', state: 'ended', exitCode: null, signal: null });
      })
      .catch((error) => {
        if (disconnected) return;
        options.onError?.(error);
        sendControl(socket, { type: 'error', message: 'Archived Codex CLI transcript is unavailable' });
        socket.close(1011, 'Archived transcript unavailable');
      });
  }

  function resize(entry, cols, rows) {
    const nextCols = boundedInteger(cols, MIN_COLS, MAX_COLS, entry.cols);
    const nextRows = boundedInteger(rows, MIN_ROWS, MAX_ROWS, entry.rows);
    if (nextCols === entry.cols && nextRows === entry.rows) return;
    entry.cols = nextCols;
    entry.rows = nextRows;
    entry.ui.resize(nextCols, nextRows);
    entry.process?.resize(nextCols, nextRows);
  }

  function terminateEntry(entry, reason) {
    if (!terminalOwnsRuntime(entry)) return false;
    if (!entry.terminationReason) entry.terminationReason = reason;
    if (entry.exited && !terminalProcessGroupIsAlive(entry)) return true;
    if (entry.terminationRequested && entry.forceKillTimer) return true;
    const signal = name => {
      // Older Codex launchers keep a native CLI child in the PTY's process group.
      // forkpty may return before its child has completed setsid(). Bind the PID
      // at spawn, then inspect its final group when sending the signal.
      const original = entry.processIdentity;
      const current = original ? inspectProcess(original.pid) : null;
      if (original && current && current.startTicks !== original.startTicks) return;
      if (current?.parentPid === process.pid && current.processGroupId === current.pid && current.sessionId === current.pid) {
        entry.processIdentity = current;
      }
      if (terminalProcessGroupIsAlive(entry)) {
        signalVerifiedProcessGroup(entry.processIdentity, name);
      } else if (!entry.exited && entry.process) entry.process.kill(name);
    };
    try {
      signal('SIGTERM');
      entry.terminationRequested = true;
      clearDisconnectTimer(entry);
      entry.forceKillTimer = scheduleTimer(() => {
        entry.forceKillTimer = null;
        if ((entry.exited || !entry.process) && !terminalProcessGroupIsAlive(entry)) return;
        try { signal('SIGKILL'); } catch (error) { options.onError?.(error); }
      }, 2000);
      entry.forceKillTimer.unref?.();
    } catch (error) {
      options.onError?.(Object.assign(
        new Error(`Failed to terminate interactive Codex CLI for ${entry.taskId}`),
        { cause: error },
      ));
      return false;
    }
    audit(
      entry.taskId,
      'session.interactive_cli.termination_requested',
      `Interactive Codex CLI termination requested for ${entry.taskId}`,
      { reason, threadId: entry.runtime.threadId },
    );
    return true;
  }

  function writeTrackedInput(entry, socket, input, inputUi) {
    if (entry.exited || entry.terminationRequested) return;
    try { options.taskState?.assertInputAllowed?.(entry.taskContext); } catch (error) {
      sendControl(socket, { type: 'input_rejected', code: Number(error.statusCode) === 503 ? 'platform_maintenance' : 'task_ownership_lost',
        message: error.message });
      return;
    }
    const restoreInput = entry.inputTracker.checkpoint();
    const previouslySubmitted = entry.turnSubmitted;
    let cancelSubmission;
    let cancelSwitch;
    const undoPickerActions = [];
    try {
      const running = input.includes('\t') ? entry.turnState.snapshot().state !== 'idle' : false;
      const submissions = [];
      const pickerActions = [];
      const hint = inputUi.peek();
      // Navigation is speculative until both Task persistence and PTY write
      // succeed. Failed input must leave the displayed choice unchanged.
      const pendingHint = hint ? { ...hint } : null;
      const onPickerAction = action => pickerActions.push(action);
      let consumeHint = input === '\x03';
      let submittedInputs = 0;
      if (input === '\x03') input = entry.inputTracker.interrupt({ ui: hint, onPickerAction });
      else submittedInputs = entry.inputTracker.accept(input, { running, ui: pendingHint,
        onSubmission: flags => submissions.push(flags), onPickerAction,
        onHintConsumed: () => { consumeHint = true; } });
      if (submittedInputs) {
        cancelSubmission = entry.turnState.submitted(submittedInputs, submissions);
        if (entry.runtime.lifecycle && entry.turnState.hasPendingSwitch?.()
          && submissions.some(flags => !flags.switchOnly)) {
          cancelSwitch = options.taskState?.markThreadSwitch?.(entry.taskContext);
        }
        entry.turnSubmitted ||= submissions.some(flags => !flags.switchOnly);
        if (!synchronizeTaskState(entry)) throw new Error('Task state could not be saved');
      }
      for (const action of pickerActions) undoPickerActions.push(entry.turnState.pickerAction?.(action));
      entry.process.write(input);
      if (hint?.planChoices) hint.selectedChoice = pendingHint.selectedChoice;
      if (consumeHint) inputUi.consumeHint();
    } catch (error) {
      cancelSubmission?.();
      cancelSwitch?.();
      for (let index = undoPickerActions.length - 1; index >= 0; index--) undoPickerActions[index]?.();
      restoreInput();
      entry.turnSubmitted = previouslySubmitted;
      options.onError?.(error);
      sendControl(socket, { type: 'input_rejected', message: 'Input was not sent to the CLI; retry after Task state is available' });
    }
  }

  function attach(taskId, socket, dimensions = {}) {
    if (stopping) throw terminalError('Interactive terminals are shutting down', 503);
    if (completionOperations.has(taskId)) throw terminalError('Task completion is in progress; reconnect after it finishes', 503);
    const task = options.getTask(taskId);
    if (!task) throw terminalError('Task not found', 404);
    if (task.releaseCycleStatus === 'deleting') throw terminalError('Task is being deleted with its release cycle');
    if (task.status === 'completed') {
      attachArchived(task, socket);
      return;
    }
    const cols = boundedInteger(dimensions.cols, MIN_COLS, MAX_COLS, 100);
    const rows = boundedInteger(dimensions.rows, MIN_ROWS, MAX_ROWS, 30);
    const entry = currentOrSpawn(task, cols, rows, socket);
    if (entry?.then) return entry.then(ready => attachClient(ready, socket, cols, rows));
    attachClient(entry, socket, cols, rows);
  }

  function attachClient(entry, socket, cols, rows) {
    if (socket.readyState !== WebSocket.OPEN) {
      scheduleDisconnectedTermination(entry);
      return;
    }
    clearDisconnectTimer(entry);
    entry.clients.add(socket);
    resize(entry, cols, rows);
    sendControl(socket, {
      type: 'status',
      state: entry.exited ? 'ended' : 'connected',
      pid: entry.process?.pid || null,
      threadId: entry.runtime.threadId,
    });
    for (const chunk of entry.replayChunks) {
      if (socket.readyState === WebSocket.OPEN) socket.send(chunk, { binary: true });
    }
    synchronizeTaskState(entry);
    publishTaskState(entry);

    const release = () => {
      entry.clients.delete(socket);
      if (entry.exited) {
        releaseExitedEntry(entry);
        return;
      }
      scheduleDisconnectedTermination(entry);
    };
    socket.once('close', release);
    socket.once('error', release);
    socket.on('message', (raw, isBinary) => {
      if ((entry.exited || entry.terminationRequested) && entry.terminationReason !== 'scheduled_handoff') return;
      if (isBinary || raw.length > MAX_INPUT_BYTES) {
        socket.close(1009, 'Terminal message is too large');
        return;
      }
      let message;
      try { message = JSON.parse(raw.toString('utf8')); } catch {
        socket.close(1007, 'Terminal message must be valid JSON');
        return;
      }
      if (entry.exited || entry.terminationRequested) {
        if (message.type === 'input' || message.type === 'interrupt') {
          sendControl(socket, { type: 'input_rejected', code: 'scheduled_handoff',
            message: 'Scheduled continuation is starting; wait for it to finish before sending more input' });
        }
        return;
      }
      if (message.type === 'input' || message.type === 'interrupt') {
        const input = message.type === 'interrupt' ? '\x03' : String(message.data || '');
        if (Buffer.byteLength(input) > MAX_INPUT_BYTES) {
          socket.close(1009, 'Terminal input is too large');
          return;
        }
        entry.pendingInputs++;
        entry.ui.whenReady(inputUi => {
          try {
            if (inputUi) writeTrackedInput(entry, socket, input, inputUi);
          } finally {
            entry.pendingInputs--;
          }
        }, { completeFrame: true, interrupt: input === '\x03' });
      } else if (message.type === 'resize') {
        resize(entry, message.cols, message.rows);
      } else if (message.type === 'terminate') {
        terminateEntry(entry, 'operator');
      }
    });
  }

  async function attachWhenReady(taskId, socket, dimensions = {}) {
    let runtimeReady = false;
    while (socket.readyState === WebSocket.OPEN) {
      const completion = completionOperations.get(taskId);
      if (completion) {
        // The HTTP caller receives a completion failure. A waiting browser can
        // resume the still-reviewable Task when that operation has finished.
        await completion.catch(() => {});
        runtimeReady = false;
        continue;
      }
      const entry = terminals.get(taskId);
      if (entry && (entry.terminationRequested || entry.exited) && terminalOwnsRuntime(entry)) {
        terminateEntry(entry, 'reconnect');
        await waitForExit(entry);
        runtimeReady = false;
        continue;
      }
      if (!runtimeReady && options.beforeConnect) {
        await options.beforeConnect(taskId);
        runtimeReady = true;
        continue;
      }
      await options.taskState?.recover?.(taskId);
      if (socket.readyState !== WebSocket.OPEN) return;
      return attach(taskId, socket, dimensions);
    }
  }

  function withTaskCompletion(taskId, operation) {
    if (stopping) return Promise.reject(terminalError('Interactive terminals are shutting down', 503));
    const previous = completionOperations.get(taskId) || starting.get(taskId)?.promise || Promise.resolve();
    const completion = previous.catch(() => {}).then(operation).finally(() => {
      if (completionOperations.get(taskId) === completion) completionOperations.delete(taskId);
    });
    completionOperations.set(taskId, completion);
    return completion;
  }

  function terminate(taskId, reason = 'operator') {
    const pending = starting.get(taskId);
    if (pending) { pending.cancelled = true; return true; }
    return terminateEntry(terminals.get(taskId), reason);
  }

  function assertTranscriptHealthy(taskId) {
    const error = transcriptFailures.get(taskId) || terminals.get(taskId)?.transcriptError;
    if (error) throw terminalError(`Interactive Codex CLI transcript is incomplete: ${error.message}`, 507);
  }

  function waitForExit(entry) {
    if (entry.exitWaitPromise) return entry.exitWaitPromise;
    entry.exitWaitPromise = (async () => {
      let timer;
      let cancelled = false;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(terminalError('Timed out waiting for the interactive Codex CLI to end', 504)), terminationTimeoutMs);
      });
      const exited = entry.exitPromise.then(async result => {
        while (!cancelled && terminalProcessGroupIsAlive(entry)) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (cancelled) return;
        const canRelease = () => {
          const task = options.getTask(entry.taskId);
          return !cancelled && terminals.get(entry.taskId) === entry
            && (!task || (task.createdAt || '') === entry.taskCreatedAt
              && task.persistentSessionKey === entry.taskContext.sessionKey);
        };
        if (!entry.runtimeReleased) {
          const record = runtimeRecords.get(entry.runtimeRecordKey);
          if (record) await releaseRecordedRuntime(record, canRelease);
          if (cancelled) return;
          entry.runtimeReleased = true;
        }
        if (!finishTaskState(entry)) throw terminalError('CLI exited but Task ownership could not be released', 503);
        entry.cleanupFinished = true;
        return result;
      });
      try { return await Promise.race([exited, timeout]); }
      finally { cancelled = true; clearTimeout(timer); }
    })().finally(() => {
      entry.exitWaitPromise = null;
      if (entry.exited && !terminalProcessGroupIsAlive(entry) && entry.forceKillTimer) {
        cancelTimer(entry.forceKillTimer);
        entry.forceKillTimer = null;
      }
      releaseExitedEntry(entry);
    });
    return entry.exitWaitPromise;
  }

  async function terminateAndWait(taskId, reason = 'operator', expectedCreatedAt = '') {
    const pending = starting.get(taskId);
    if (pending && (!expectedCreatedAt || pending.createdAt === expectedCreatedAt)) await pending.promise.catch(() => {});
    const entry = terminals.get(taskId);
    if (expectedCreatedAt && entry?.taskCreatedAt && entry.taskCreatedAt !== expectedCreatedAt) return false;
    if (!terminalOwnsRuntime(entry)) {
      const recovered = await options.taskState?.recover?.(taskId, { expectedCreatedAt, reason });
      assertTranscriptHealthy(taskId);
      return Boolean(recovered);
    }
    if (!terminateEntry(entry, reason)) {
      throw terminalError('Interactive Codex CLI could not be terminated', 503);
    }
    const result = await waitForExit(entry);
    if (result.transcriptError) {
      throw terminalError(`Interactive Codex CLI transcript is incomplete: ${result.transcriptError.message}`, 507);
    }
    assertTranscriptHealthy(taskId);
    return true;
  }

  function isRunning(taskId) {
    return terminalOwnsRuntime(terminals.get(taskId));
  }

  async function terminateForDeletion(taskId, expectedCreatedAt = '') {
    const pending = starting.get(taskId);
    if (pending && (!expectedCreatedAt || pending.createdAt === expectedCreatedAt)) {
      pending.cancelled = true;
      await pending.promise.catch(() => {});
    }
    const entry = terminals.get(taskId);
    if (!entry) {
      await options.taskState?.recover?.(taskId, { expectedCreatedAt, reason: 'release_cycle_deleted' });
      const current = options.getTask(taskId);
      if (!expectedCreatedAt || !current || current.createdAt === expectedCreatedAt) transcriptFailures.delete(taskId);
      return;
    }
    if (expectedCreatedAt && entry.taskCreatedAt && entry.taskCreatedAt !== expectedCreatedAt) return;
    if (terminalOwnsRuntime(entry)) {
      if (!terminateEntry(entry, 'release_cycle_deleted')) throw terminalError('Interactive CLI could not be terminated', 503);
      await waitForExit(entry);
    }
    clearDisconnectTimer(entry);
    for (const client of entry.clients) client.terminate();
    if (terminals.get(taskId) === entry) terminals.delete(taskId);
    transcriptFailures.delete(taskId);
  }

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    shutdownPromise = (async () => {
      if (starting.size) await Promise.allSettled([...starting.values()].map(start => start.promise));
      if (completionOperations.size) await Promise.allSettled([...completionOperations.values()]);
      const entries = [...terminals.values()];
      const terminalsStopped = await Promise.allSettled(entries.map(async entry => {
        clearDisconnectTimer(entry);
        for (const client of entry.clients) client.terminate();
        if (terminalOwnsRuntime(entry)) {
          if (!terminateEntry(entry, 'server_shutdown')) {
            throw terminalError(`Interactive Codex CLI could not be terminated for ${entry.taskId}`, 503);
          }
          await waitForExit(entry);
        }
        assertTranscriptHealthy(entry.taskId);
      }));
      const runtimesStopped = await Promise.allSettled([...runtimeRecords.values()]
        .filter(record => !entries.some(entry => entry.runtimeRecordKey === record.key && terminalOwnsRuntime(entry)))
        .map(record => releaseRecordedRuntime(record)));
      const errors = [...terminalsStopped, ...runtimesStopped]
        .filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, `Interactive Codex shutdown failed: ${errors.map(error => error.message).join('; ')}`);
      terminals.clear();
    })();
    return shutdownPromise;
  }

  return { attach, attachWhenReady, reconnectArchived, withTaskCompletion, isTransitioning: id => completionOperations.has(id) || starting.has(id), isRunning, terminate, terminateAndWait, terminateForDeletion,
    forgetReleasedRuntime, assertTranscriptHealthy, shutdown };
}

module.exports = {
  boundedInteger,
  createCodexTerminalManager,
  DEFAULT_REPLAY_BYTES,
  MAX_REPLAY_BYTES,
  resolveCodexBinary,
};
