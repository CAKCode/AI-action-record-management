'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { cliFrame } = require('./fixtures/codex-terminal-frames');
const {
  DEFAULT_REPLAY_BYTES,
  MAX_REPLAY_BYTES,
  createCodexTerminalManager,
} = require('../src/codex-terminal');

class FakePtyProcess extends EventEmitter {
  constructor() {
    super();
    this.pid = 4812;
    this.writes = [];
    this.resizes = [];
    this.kills = [];
    this.dataListeners = [];
    this.exitListeners = [];
  }

  onData(listener) { this.dataListeners.push(listener); }
  onExit(listener) { this.exitListeners.push(listener); }
  write(value) { this.writes.push(value); this.emit('input', value); }
  resize(cols, rows) { this.resizes.push([cols, rows]); }
  kill(signal) { this.kills.push(signal); }
  emitData(value) { this.dataListeners.forEach((listener) => listener(value)); }
  emitExit(value) { this.exitListeners.forEach((listener) => listener(value)); }
}

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.messages = [];
    this.closeCalls = [];
    this.terminated = false;
  }

  send(value, options, callback) {
    this.messages.push(value);
    const done = typeof options === 'function' ? options : callback;
    done?.();
  }
  close(code, reason) { this.closeCalls.push([code, reason]); this.readyState = 3; this.emit('close'); }
  terminate() { this.terminated = true; this.readyState = 3; this.emit('close'); }
}

test('new terminals read the current global environment while managed context and running terminals remain unchanged', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-global-environment-'));
  const runtime = { sessionId: 'session-global-environment', threadId: 'thread-global-environment',
    cwdDir: path.join(root, 'work'), codexHome: path.join(root, 'home'), chatfileDir: path.join(root, 'chat') };
  for (const directory of [runtime.cwdDir, runtime.codexHome, runtime.chatfileDir]) fs.mkdirSync(directory);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let value = 'first-global-fixture';
  const spawned = [];
  const processes = [];
  const manager = createCodexTerminalManager({
    getTask: id => ({ id, status: 'waiting_review', persistentSessionKey: `single:${id}` }),
    codexBinary: '/usr/bin/codex-test', resolveRuntime: () => runtime,
    executionEnvironment: () => ({ GLOBAL_ENV_FIXTURE: value, CODEX_HOME: '/must-not-win',
      CODEX_DESK_AUTH_PASSWORD: 'must-not-reach-terminal', TERM: 'must-not-win' }),
    pty: { spawn(_command, _args, options) {
      spawned.push(options.env); const processHandle = new FakePtyProcess(); processes.push(processHandle); return processHandle;
    } },
  });
  try {
    manager.attach('first', new FakeSocket());
    value = 'updated-global-fixture';
    manager.attach('second', new FakeSocket());
    assert.equal(spawned[0].GLOBAL_ENV_FIXTURE, 'first-global-fixture');
    assert.equal(spawned[1].GLOBAL_ENV_FIXTURE, 'updated-global-fixture');
    for (const environment of spawned) {
      assert.equal(environment.CODEX_HOME, runtime.codexHome);
      assert.equal(environment.TERM, 'xterm-256color');
      assert.equal(environment.CODEX_DESK_AUTH_PASSWORD, undefined);
    }
  } finally {
    for (const processHandle of processes) processHandle.emitExit({ exitCode: 0 });
    await manager.shutdown();
  }
});

test('unavailable global environment does not reserve an interactive task or launch a CLI', async () => {
  let reserved = 0;
  let spawned = 0;
  const manager = createCodexTerminalManager({
    getTask: id => ({ id, status: 'waiting_review', persistentSessionKey: `single:${id}` }),
    codexBinary: '/usr/bin/codex-test',
    executionEnvironment() { throw Object.assign(new Error('Global environment unavailable'), { statusCode: 503 }); },
    taskState: { reserve() { reserved += 1; } },
    pty: { spawn() { spawned += 1; } },
  });
  assert.throws(() => manager.attach('fixture', new FakeSocket()), { statusCode: 503 });
  assert.equal(reserved, 0);
  assert.equal(spawned, 0);
  await manager.shutdown();
});

function message(socket, payload) {
  socket.emit('message', Buffer.from(JSON.stringify(payload)), false);
}

async function terminalInput(socket, processHandle, data) {
  const written = new Promise(resolve => processHandle.once('input', resolve));
  message(socket, { type: 'input', data });
  await written;
}

function createRollout(runtime) {
  fs.mkdirSync(path.join(runtime.codexHome, 'sessions'), { recursive: true });
  const file = path.join(runtime.codexHome, 'sessions', 'rollout.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: runtime.threadId } }) + '\n');
  return file;
}

function appendTurnEvent(file, type, turnId = 'interactive-turn') {
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type, turn_id: turnId } }) + '\n');
}

test('interactive Codex terminal resumes the isolated task thread and replays output on reconnect', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminal-'));
  const cwdDir = path.join(tempDir, 'workfile');
  const codexHome = path.join(tempDir, 'codex-home');
  const chatfileDir = path.join(tempDir, 'chatfiles');
  for (const directory of [cwdDir, codexHome, chatfileDir]) fs.mkdirSync(directory);
  const processHandle = new FakePtyProcess();
  const spawnCalls = [];
  const auditEvents = [];
  const transcriptChunks = [];
  const transcriptSeals = [];
  const manager = createCodexTerminalManager({
    getTask: () => ({
      id: 'terminal-task', status: 'waiting_review', version: 3,
      persistentSessionKey: 'single:terminal-task-1234',
    }),
    activeStatuses: ['queued', 'running'],
    codexBinary: '/usr/bin/codex-test',
    pty: {
      spawn(command, args, options) {
        spawnCalls.push({ command, args, options });
        return processHandle;
      },
    },
    resolveRuntime: () => ({
      sessionId: 'session-1234567890abcdef',
      threadId: '019f-thread-id',
      cwdDir,
      codexHome,
      chatfileDir,
    }),
    transcripts: {
      start(taskId, metadata) {
        assert.equal(taskId, 'terminal-task');
        assert.equal(metadata.threadId, '019f-thread-id');
        return {
          append(chunk) { transcriptChunks.push(Buffer.from(chunk)); },
          seal(result) { transcriptSeals.push(result); },
        };
      },
    },
    appendWorklog(taskId, event) { auditEvents.push({ taskId, event }); },
  });

  const firstSocket = new FakeSocket();
  manager.attach('terminal-task', firstSocket, { cols: 120, rows: 38 });
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, '/usr/bin/codex-test');
  assert.deepEqual(spawnCalls[0].args, [
    '--dangerously-bypass-approvals-and-sandbox',
    '-c', `projects.${JSON.stringify(cwdDir)}.trust_level="trusted"`,
    '-C', cwdDir,
    'resume', '019f-thread-id',
  ]);
  assert.equal(spawnCalls[0].options.env.CODEX_HOME, codexHome);
  assert.equal(spawnCalls[0].options.env.WECOM_BRIDGE_SESSION_ID, 'session-1234567890abcdef');
  assert.equal(spawnCalls[0].options.env.TERM, 'xterm-256color');
  assert.equal(JSON.parse(firstSocket.messages[0]).state, 'connected');

  message(firstSocket, { type: 'input', data: '/model\r' });
  message(firstSocket, { type: 'resize', cols: 132, rows: 44 });
  message(firstSocket, { type: 'interrupt' });
  assert.deepEqual(processHandle.writes, ['/model\r', '\x03']);
  assert.deepEqual(processHandle.resizes, [[132, 44]]);

  processHandle.emitData('\u001b[32mCodex ready\u001b[0m');
  assert.equal(Buffer.concat(transcriptChunks).toString(), '\u001b[32mCodex ready\u001b[0m');
  assert.ok(Buffer.isBuffer(firstSocket.messages.at(-1)));
  const secondSocket = new FakeSocket();
  manager.attach('terminal-task', secondSocket, { cols: 132, rows: 44 });
  assert.equal(spawnCalls.length, 1);
  assert.equal(Buffer.concat(secondSocket.messages.filter(Buffer.isBuffer)).toString(), '\u001b[32mCodex ready\u001b[0m');
  assert.equal(auditEvents[0].event.kind, 'session.interactive_cli.started');

  message(secondSocket, { type: 'terminate' });
  assert.deepEqual(processHandle.kills, ['SIGTERM']);
  assert.equal(auditEvents.at(-1).event.kind, 'session.interactive_cli.termination_requested');
  assert.equal(auditEvents.at(-1).event.payload.reason, 'operator');
  processHandle.emitExit({ exitCode: 0, signal: 15 });
    assert.deepEqual(transcriptSeals, [{ exitCode: 0, signal: 15, threadId: '019f-thread-id' }]);
  assert.equal(JSON.parse(firstSocket.messages.at(-1)).state, 'ended');
  assert.equal(auditEvents.at(-1).event.kind, 'session.interactive_cli.ended');
  await manager.shutdown();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('interactive viewers receive a current screen and resume the same CLI without replaying redraws', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-screen-'));
  const runtime = { sessionId: 'screen-session', threadId: 'screen-thread',
    cwdDir: path.join(root, 'work'), codexHome: path.join(root, 'home'), chatfileDir: path.join(root, 'chat') };
  for (const directory of [runtime.cwdDir, runtime.codexHome, runtime.chatfileDir]) fs.mkdirSync(directory);
  const processHandle = new FakePtyProcess();
  let spawns = 0;
  const manager = createCodexTerminalManager({
    getTask: id => ({ id, status: 'waiting_review', persistentSessionKey: `single:${id}` }),
    codexBinary: '/usr/bin/codex-test', resolveRuntime: () => runtime,
    pty: { spawn() { spawns++; return processHandle; } },
  });
  t.after(async () => {
    processHandle.emitExit({ exitCode: 0 });
    await manager.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const first = new FakeSocket();
  manager.attach('screen-task', first);
  processHandle.emitData(cliFrame('composer', { draft: 'old progress' }));
  processHandle.emitData(cliFrame('composer', { draft: 'latest progress' }));
  const viewer = new FakeSocket();
  await manager.attachWhenReady('screen-task', viewer, { protocol: 2, preferScreen: true, cols: 100, rows: 30 });
  const start = viewer.messages.filter(value => typeof value === 'string').map(JSON.parse).find(value => value.type === 'view_start');
  assert.ok(start.screen.data.includes('latest progress'));
  assert.ok(!start.screen.data.includes('old progress'));
  assert.equal(viewer.messages.filter(Buffer.isBuffer).length, 0);
  message(viewer, { type: 'ack', viewId: start.viewId, offset: start.offset });
  viewer.close();
  const latest = cliFrame('composer', { draft: 'new live progress' });
  processHandle.emitData(latest);
  const resumed = new FakeSocket();
  await manager.attachWhenReady('screen-task', resumed, { protocol: 2, preferScreen: true,
    resumeStreamId: start.streamId, resumeOffset: start.offset, cols: 100, rows: 30 });
  const next = resumed.messages.filter(value => typeof value === 'string').map(JSON.parse).find(value => value.type === 'view_start');
  assert.equal(next.reset, false);
  assert.equal(Buffer.concat(resumed.messages.filter(Buffer.isBuffer)).toString(), latest);
  assert.equal(spawns, 1, '恢复显示应复用同一个 CLI 进程');
});

test('interactive Codex replay window honors the configured high-water mark', async () => {
  assert.equal(DEFAULT_REPLAY_BYTES, 64 * 1024 * 1024);
  assert.equal(MAX_REPLAY_BYTES, 128 * 1024 * 1024);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminal-replay-window-'));
  const runtime = {
    sessionId: 'session-replay-window',
    threadId: '019f-replay-window-thread',
    cwdDir: path.join(tempDir, 'workfile'),
    codexHome: path.join(tempDir, 'codex-home'),
    chatfileDir: path.join(tempDir, 'chatfiles'),
  };
  for (const directory of [runtime.cwdDir, runtime.codexHome, runtime.chatfileDir]) fs.mkdirSync(directory);
  const processHandle = new FakePtyProcess();
  const manager = createCodexTerminalManager({
    getTask: () => ({
      id: 'replay-window-task', status: 'waiting_review', version: 1,
      persistentSessionKey: 'single:replay-window-task',
    }),
    environment: {
      CODEX_INTERACTIVE_REPLAY_BYTES: String(64 * 1024),
      CODEX_INTERACTIVE_DISCONNECT_TIMEOUT_MS: '0',
    },
    codexBinary: '/usr/bin/codex-test',
    pty: { spawn: () => processHandle },
    resolveRuntime: () => runtime,
    transcripts: { start: () => ({ append() {}, seal() {} }) },
  });
  const firstSocket = new FakeSocket();
  manager.attach('replay-window-task', firstSocket);
  const firstChunk = Buffer.alloc(40 * 1024, 'a');
  const secondChunk = Buffer.alloc(40 * 1024, 'b');
  processHandle.emitData(firstChunk);
  processHandle.emitData(secondChunk);
  const reconnectSocket = new FakeSocket();
  manager.attach('replay-window-task', reconnectSocket);
  const replay = Buffer.concat(reconnectSocket.messages.filter(Buffer.isBuffer));
  assert.equal(replay.length, secondChunk.length);
  assert.equal(replay[0], 'b'.charCodeAt(0));
  processHandle.emitExit({ exitCode: 0, signal: 0 });
  await manager.shutdown();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('interactive Codex terminal explains when its expired home must be recreated', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminal-expired-home-'));
  const runtime = {
    sessionId: 'session-expired-home',
    threadId: '019f-expired-home-thread',
    cwdDir: path.join(tempDir, 'workfile'),
    codexHome: path.join(tempDir, 'codex-home'),
    chatfileDir: path.join(tempDir, 'chatfiles'),
  };
  fs.mkdirSync(runtime.cwdDir, { recursive: true });
  fs.mkdirSync(runtime.chatfileDir, { recursive: true });
  const manager = createCodexTerminalManager({
    getTask: () => ({
      id: 'expired-home-task', status: 'waiting_review', version: 1,
      persistentSessionKey: 'single:expired-home-task',
    }),
    codexBinary: '/usr/bin/codex-test',
    resolveRuntime: () => runtime,
  });

  assert.throws(
    () => manager.attach('expired-home-task', new FakeSocket()),
    /Codex Home has expired; run the task once to recreate its Runtime before reconnecting/,
  );
  await manager.shutdown();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('reconnecting after exit starts a new terminal without stale cleanup removing it', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminal-reconnect-'));
  const runtime = {
    sessionId: 'session-reconnect',
    threadId: '019f-reconnect-thread',
    cwdDir: path.join(tempDir, 'workfile'),
    codexHome: path.join(tempDir, 'codex-home'),
    chatfileDir: path.join(tempDir, 'chatfiles'),
  };
  for (const directory of [runtime.cwdDir, runtime.codexHome, runtime.chatfileDir]) fs.mkdirSync(directory);
  const processes = [];
  const manager = createCodexTerminalManager({
    getTask: () => ({
      id: 'reconnect-task', status: 'waiting_review', version: 1,
      persistentSessionKey: 'single:reconnect-task',
    }),
    codexBinary: '/usr/bin/codex-test',
    pty: {
      spawn() {
        const processHandle = new FakePtyProcess();
        processes.push(processHandle);
        return processHandle;
      },
    },
    resolveRuntime: () => runtime,
  });

  const staleSocket = new FakeSocket();
  manager.attach('reconnect-task', staleSocket);
  processes[0].emitExit({ exitCode: 0, signal: 0 });

  const activeSocket = new FakeSocket();
  await manager.attachWhenReady('reconnect-task', activeSocket);
  assert.equal(processes.length, 2);
  assert.equal(manager.isRunning('reconnect-task'), true);
  assert.equal(JSON.parse(activeSocket.messages[0]).state, 'connected');

  staleSocket.emit('close');
  assert.equal(manager.isRunning('reconnect-task'), true);
  processes[0].emitExit({ exitCode: 0, signal: 0 });
  assert.equal(manager.isRunning('reconnect-task'), true);
  const sharedSocket = new FakeSocket();
  manager.attach('reconnect-task', sharedSocket);
  assert.equal(processes.length, 2);

  const terminated = manager.terminateAndWait('reconnect-task', 'task_completed');
  assert.equal(manager.terminate('reconnect-task', 'task_completed'), true);
  assert.deepEqual(processes[1].kills, ['SIGTERM']);
  processes[1].emitExit({ exitCode: 0, signal: 15 });
  assert.equal(await terminated, true);

  await manager.shutdown();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('a configured disconnect timeout ends the CLI before reconnect resumes the same thread', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminal-disconnect-'));
  const runtime = {
    sessionId: 'session-disconnect',
    threadId: '019f-disconnect-thread',
    cwdDir: path.join(tempDir, 'workfile'),
    codexHome: path.join(tempDir, 'codex-home'),
    chatfileDir: path.join(tempDir, 'chatfiles'),
  };
  for (const directory of [runtime.cwdDir, runtime.codexHome, runtime.chatfileDir]) fs.mkdirSync(directory);
  createRollout(runtime);
  const processHandle = new FakePtyProcess();
  const nextProcess = new FakePtyProcess();
  let spawns = 0;
  const timers = [];
  const manager = createCodexTerminalManager({
    getTask: () => ({
      id: 'disconnect-task', status: 'waiting_review', version: 1,
      persistentSessionKey: 'single:disconnect-task',
    }),
    codexBinary: '/usr/bin/codex-test',
    pty: { spawn(_command, args) {
      assert.equal(args.at(-1), runtime.threadId);
      return spawns++ === 0 ? processHandle : nextProcess;
    } },
    resolveRuntime: () => runtime,
    environment: { CODEX_INTERACTIVE_DISCONNECT_TIMEOUT_MS: '1000' },
    setTimeout(callback, delay) {
      const timer = { callback, delay, cancelled: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { timer.cancelled = true; },
  });

  const disconnectedSocket = new FakeSocket();
  manager.attach('disconnect-task', disconnectedSocket);
  disconnectedSocket.emit('close');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 1000);
  timers[0].callback();
  assert.deepEqual(processHandle.kills, ['SIGTERM']);

  const reconnectingSocket = new FakeSocket();
  const reconnecting = manager.attachWhenReady('disconnect-task', reconnectingSocket);
  assert.equal(spawns, 1);
  processHandle.emitExit({ exitCode: 0, signal: 15 });
  await reconnecting;
  assert.equal(spawns, 2);
  reconnectingSocket.emit('close');
  assert.equal(timers.length, 3);
  const resumedSocket = new FakeSocket();
  manager.attach('disconnect-task', resumedSocket);
  assert.equal(timers[2].cancelled, true);

  nextProcess.emitExit({ exitCode: 0, signal: 15 });
  await manager.shutdown();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('completed tasks replay archived CLI output without spawning Codex', async () => {
  const replayed = Buffer.from('\u001b[32mfull archived transcript\u001b[0m\r\n');
  const manager = createCodexTerminalManager({
    getTask: () => ({ id: 'archived-task', status: 'completed' }),
    codexBinary: '/usr/bin/codex-test',
    pty: { spawn() { throw new Error('must not spawn for completed task'); } },
    transcripts: {
      async replay(taskId, onChunk) {
        assert.equal(taskId, 'archived-task');
        await onChunk(replayed);
      },
    },
  });
  const socket = new FakeSocket();
  manager.attach('archived-task', socket);
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(socket.messages.some((entry) => Buffer.isBuffer(entry) && entry.equals(replayed)));
  assert.equal(JSON.parse(socket.messages.at(-1)).state, 'ended');
  assert.equal(manager.isRunning('archived-task'), false);
  await manager.shutdown();
});

for (const completionFails of [false, true]) {
  test(`reconnect waits for Task completion and follows its result (failed=${completionFails})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-completion-'));
    const runtime = { sessionId: 'session-1234567890abcdef', threadId: 'fixture-thread',
      cwdDir: directory, codexHome: directory, chatfileDir: directory };
    const task = { id: 'completion-task', createdAt: '2026-01-01T00:00:00Z', status: 'waiting_review',
      persistentSessionKey: 'single:completion-task' };
    const processes = [];
    const replayed = Buffer.from('archived terminal output');
    let finishedCompletion = false;
    let runtimeWaits = 0;
    let releaseRuntimeLease;
    const runtimeReleased = new Promise(resolve => { releaseRuntimeLease = resolve; });
    const manager = createCodexTerminalManager({ getTask: () => task, resolveRuntime: () => runtime,
      codexBinary: '/usr/bin/fixture-codex',
      pty: { spawn() { const process = new FakePtyProcess(); processes.push(process); return process; } },
      transcripts: { start() { return { append() {}, seal() {} }; },
        async replay(_id, send) { await send(replayed); } },
      beforeConnect: async () => {
        assert.equal(finishedCompletion, true);
        runtimeWaits++;
        await runtimeReleased;
      },
      releaseRuntime: async () => ({ released: [], errors: [] }),
    });
    t.after(async () => {
      for (const process of processes) process.emitExit({ exitCode: 0, signal: 15 });
      await manager.shutdown();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    manager.attach(task.id, new FakeSocket());
    let continueCompletion;
    const blocked = new Promise(resolve => { continueCompletion = resolve; });
    let verificationStarted;
    const verifying = new Promise(resolve => { verificationStarted = resolve; });
    const completion = manager.withTaskCompletion(task.id, async () => {
      await manager.terminateAndWait(task.id, 'task_completed', task.createdAt);
      verificationStarted();
      await blocked;
      finishedCompletion = true;
      if (completionFails) throw new Error('Fixture transcript verification failed');
      task.status = 'completed';
    });
    const outcome = completion.then(() => null, error => error);
    await new Promise(resolve => setImmediate(resolve));
    processes[0].emitExit({ exitCode: 0, signal: 15 });
    await verifying;
    const socket = new FakeSocket();
    let connected = false;
    const reconnect = manager.attachWhenReady(task.id, socket).then(() => { connected = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(connected, false);
    assert.equal(processes.length, 1);
    assert.equal(runtimeWaits, 0);
    continueCompletion();
    const error = await outcome;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtimeWaits, 1);
    assert.equal(processes.length, 1);
    releaseRuntimeLease();
    await reconnect;
    await new Promise(resolve => setImmediate(resolve));
    if (completionFails) {
      assert.match(error.message, /verification failed/);
      assert.equal(task.status, 'waiting_review');
      assert.equal(processes.length, 2);
      assert.equal(manager.isRunning(task.id), true);
    } else {
      assert.equal(error, null);
      assert.equal(processes.length, 1);
      assert.equal(manager.isRunning(task.id), false);
      assert(socket.messages.some(message => Buffer.isBuffer(message) && message.equals(replayed)));
    }
  });
}

test('interactive terminal refuses to overlap a managed task turn', () => {
  const manager = createCodexTerminalManager({
    getTask: () => ({ id: 'running-task', status: 'running', persistentSessionKey: 'single:running-task' }),
    activeStatuses: ['running'],
    codexBinary: '/usr/bin/codex-test',
    pty: { spawn() { throw new Error('must not spawn'); } },
  });
  assert.throws(
    () => manager.attach('running-task', new FakeSocket()),
    (error) => error.statusCode === 409 && /managed task turn/.test(error.message),
  );
});

function terminalFixture(t, options = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminal-lifecycle-'));
  const runtime = { sessionId: 'session-1234567890abcdef', threadId: 'retained-thread',
    cwdDir: path.join(temp, 'workfile'), codexHome: path.join(temp, 'home'), chatfileDir: path.join(temp, 'chatfiles') };
  for (const directory of [runtime.cwdDir, runtime.codexHome, runtime.chatfileDir]) fs.mkdirSync(directory);
  const rollout = createRollout(runtime);
  const processes = [];
  const manager = createCodexTerminalManager({
    getTask: id => ({ id, status: 'waiting_review', persistentSessionKey: `single:${id}` }),
    codexBinary: '/usr/bin/codex-test', resolveRuntime: () => runtime,
    pty: { spawn() { const processHandle = new FakePtyProcess(); processes.push(processHandle); return processHandle; } },
    ...options,
  });
  t.after(async () => {
    for (const processHandle of processes) processHandle.emitExit({ exitCode: 0, signal: 0 });
    await manager.shutdown().catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true });
  });
  return { manager, processes, runtime, rollout };
}

for (const [alternateComposer, releaseMode, paste = false, empty = false] of [
  [false, 'disconnect'], [false, 'scheduled'], [true, 'disconnect'], [true, 'scheduled'],
  [true, 'disconnect', true], [true, 'scheduled', true],
  [true, 'disconnect', false, true], [true, 'scheduled', true, true],
]) {
  test(`cancelled resume restores ${releaseMode} release (alternate composer=${alternateComposer}, paste=${paste}, empty=${empty})`, async t => {
    const timers = [];
    let due = false;
    let status = 'waiting_review';
    const { manager, processes, rollout } = terminalFixture(t, {
      getTask: id => ({ id, createdAt: 'resume-generation', status, persistentSessionKey: `single:${id}` }),
      setTimeout(callback, delay) { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; },
      clearTimeout() {},
      prepareLifecycle(runtime, context) {
        const journal = path.join(runtime.codexHome, 'picker-events.jsonl');
        fs.writeFileSync(journal, '');
        return { journal, owner: context.owner, args: [] };
      },
      taskState: { reserve() {}, prepared() {}, started() { status = 'waiting_input'; }, ended() {},
        update(_context, next) { status = next; return { hasDueScheduledWork: due }; } },
    });
    appendTurnEvent(rollout, 'task_complete', 'previous-turn');
    const socket = new FakeSocket();
    manager.attach('resume-release', socket);
    await terminalInput(socket, processes[0], '/resume\r');
    processes[0].emitData(cliFrame('resume'));
    // 业务步骤：分片到达的粘贴标记及其多行内容都只属于选择器搜索。
    const searchChunks = paste ? ['\x1b[2', '00~find\r', '\na session', '\x1b[20', '1~'] : ['find a session'];
    for (const chunk of searchChunks) await terminalInput(socket, processes[0], chunk);
    // 业务步骤：第一次 Esc 只清空搜索，尚未离开恢复选择器。
    processes[0].emitData(cliFrame('resume', { draft: 'find a session', selected: !empty }));
    if (empty) {
      // 业务步骤：空列表回车没有选中会话，后续 Esc 仍应正常清搜索和退出。
      await terminalInput(socket, processes[0], '\r');
      processes[0].emitData(cliFrame('resume', { draft: 'find a session', selected: false }));
    }
    await terminalInput(socket, processes[0], '\x1b');
    processes[0].emitData(cliFrame('resume'));
    await terminalInput(socket, processes[0], '');
    socket.close();
    timers.at(-1).callback();
    assert.deepEqual(processes[0].kills, [], '仍在选择器中不能提前解除切换保护');
    const reconnect = new FakeSocket();
    manager.attach('resume-release', reconnect);
    assert.equal(processes.length, 1, '恢复选择器期间重连也复用原 CLI');
    // 业务步骤：再次 Esc 返回原输入框，未执行模型轮次，恢复原有空闲行为。
    await terminalInput(reconnect, processes[0], '\x1b');
    processes[0].emitData((alternateComposer ? '' : '\x1b[?1049l') + cliFrame('composer'));
    await terminalInput(reconnect, processes[0], '');
    assert.equal(status, 'waiting_input', '取消选择器不能误报模型执行或旧轮次完成');
    if (releaseMode === 'disconnect') {
      reconnect.close();
      timers.at(-1).callback();
    } else {
      due = true;
      manager.attach('resume-release', new FakeSocket());
    }
    assert.deepEqual(processes[0].kills, ['SIGTERM'], '取消后应恢复空闲回收和到期移交');
  });
}

for (const resizeTiming of ['none', 'before-confirmation', 'after-confirmation', 'split-redraw', 'coalesced-redraw']) test(`fresh-plan reconnect keeps execution protected and retries binding (resize=${resizeTiming})`, { timeout: 5000 }, async t => {
  // 观察器使用 unref 定时器；测试等待事件时保留事件循环，截止时间由 runner 控制。
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const timers = [];
  let owner;
  let journal;
  let rejectBinding = true;
  let status = 'waiting_input';
  let persistedThread = 'retained-thread';
  let bindingFailed;
  let bindingSaved;
  const failed = new Promise(resolve => { bindingFailed = resolve; });
  const saved = new Promise(resolve => { bindingSaved = resolve; });
  const { manager, processes, runtime, rollout } = terminalFixture(t, {
    getTask: id => ({ id, createdAt: 'plan-generation', status, persistentSessionKey: `single:${id}` }),
    setTimeout(callback, delay) { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimeout() {},
    taskState: {
      reserve() {}, prepared() {}, started() {}, ended() {}, assertInputAllowed() {},
      markThreadSwitch() { return () => {}; }, resolveThreadSwitch() {},
      update(_context, next) { status = next; return { changed: true }; },
      bindThread(_context, binding) {
        if (rejectBinding) { bindingFailed(); throw new Error('binding unavailable'); }
        persistedThread = binding.threadId;
      },
    },
    prepareLifecycle(value, context) {
      owner = context.owner;
      journal = path.join(value.codexHome, 'lifecycle.jsonl');
      fs.writeFileSync(journal, '');
      return { journal, owner, args: [] };
    },
    onError(error) { if (error.message !== 'binding unavailable') throw error; },
  });
  const socket = new FakeSocket();
  manager.attach('plan-reconnect', socket);
  // 业务步骤：原生计划菜单中选择清空上下文并执行，然后离开页面。
  const plan = cliFrame('plan', { choice: 1 });
  const end = plan.lastIndexOf('\x1b[?2026l');
  processes[0].emitData(plan);
  if (['split-redraw', 'coalesced-redraw'].includes(resizeTiming)) {
    await terminalInput(socket, processes[0], '');
    processes[0].emitData(plan.slice(0, end));
  }
  if (resizeTiming === 'before-confirmation') message(socket, { type: 'resize', cols: 120, rows: 40 });
  const confirmed = terminalInput(socket, processes[0], '\r');
  if (resizeTiming === 'after-confirmation') message(socket, { type: 'resize', cols: 120, rows: 40 });
  // 业务步骤：确认还在等待前一帧解析时，CLI 又重绘同一菜单。
  processes[0].emitData(resizeTiming === 'coalesced-redraw' ? plan.slice(end) + plan.slice(0, end)
    : resizeTiming === 'split-redraw' ? plan.slice(end) : plan);
  await confirmed;
  socket.close();
  appendTurnEvent(rollout, 'task_complete', 'old-turn');
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '新线程尚未确认时不能回收');
  const newRollout = path.join(runtime.codexHome, 'sessions', 'new-primary.jsonl');
  fs.writeFileSync(newRollout, JSON.stringify({ type: 'session_meta', payload: { id: 'new-primary' } }) + '\n');
  appendTurnEvent(newRollout, 'task_started', 'new-turn');
  appendTurnEvent(newRollout, 'user_message', 'new-turn');
  for (const kind of ['SessionStart', 'UserPromptSubmit']) fs.appendFileSync(journal,
    JSON.stringify({ owner, kind, threadId: 'new-primary', source: 'clear' }) + '\n');
  await failed;
  // 等待本次同步完成后断言 Task 状态；Promise 在 bindThread 内先触发。
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status, 'running', '投影失败不能让执行中的 Task 显示空闲');
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, []);
  const reconnect = new FakeSocket();
  manager.attach('plan-reconnect', reconnect);
  assert.equal(processes.length, 1, '重新进入必须复用正在执行的 CLI');
  reconnect.close();
  appendTurnEvent(newRollout, 'task_complete', 'new-turn');
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '执行完成但恢复目标未保存时仍不能回收');
  rejectBinding = false;
  // 通过下一个同步轮次保存绑定，再从控制消息观察到最终状态。
  const observer = new FakeSocket();
  const send = observer.send.bind(observer);
  observer.send = (value, ...args) => { send(value, ...args); if (status === 'waiting_review') bindingSaved(); };
  manager.attach('plan-reconnect', observer);
  await saved;
  assert.equal(persistedThread, 'new-primary');
  observer.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '绑定成功且全部执行完成后恢复原有空闲回收');
});

for (const activeTurn of [false, true]) test(`interrupt cancels unsent input while preserving delivered work (active=${activeTurn})`, async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('interrupt-redraw', socket);
  const previousWrites = activeTurn ? ['already submitted\r'] : [];
  if (activeTurn) {
    await terminalInput(socket, processes[0], previousWrites[0]);
    appendTurnEvent(rollout, 'task_started', 'active-turn');
    appendTurnEvent(rollout, 'user_message', 'active-turn');
  }
  // 业务步骤：输入等待未完成重绘，随后点击中断。
  processes[0].emitData('\x1b[?2026h\x1b[2J\x1b[H');
  const interrupted = new Promise(resolve => processes[0].once('input', resolve));
  message(socket, { type: 'input', data: 'cancel ' });
  message(socket, { type: 'input', data: 'this input\r' });
  message(socket, { type: 'interrupt' });
  await interrupted;
  assert.deepEqual(processes[0].writes, [...previousWrites, '\x03'], '中断必须及时发送，未发送输入应取消');
  // 业务步骤：CLI 恢复输入框，取消的输入不能补发，也不能留下永久保护。
  processes[0].emitData(cliFrame('composer'));
  await terminalInput(socket, processes[0], '');
  assert.deepEqual(processes[0].writes, [...previousWrites, '\x03', '']);
  socket.close();
  if (activeTurn) {
    timers.at(-1).callback();
    assert.deepEqual(processes[0].kills, [], '已送达 CLI 的执行仍需原生结束记录，不能随输入队列一起取消');
    appendTurnEvent(rollout, 'turn_aborted', 'active-turn');
  }
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '输入取消且原生执行结束后应正常空闲回收');
});

for (const [prefix, remaining, expectedInterrupt] of [
  ['\x1b[200~partial paste', '\x1b[201~', '\x1b[201~\x03'],
  ['\x1b[200~partial paste\x1b[20', '1~', '1~\x03'],
  ['\x1b[2', '00~cancelled payload\x1b[201~', '00~\x1b[201~\x03'],
]) test(`interrupt closes a split paste before restoring scheduled handoff (${JSON.stringify(prefix)})`, async t => {
  let due = false;
  const { manager, processes } = terminalFixture(t, {
    taskState: { reserve() {}, started() {}, ended() {}, update() { return { hasDueScheduledWork: due }; } },
  });
  const socket = new FakeSocket();
  manager.attach('paste-interrupt', socket);
  await terminalInput(socket, processes[0], prefix);
  // 业务步骤：结束粘贴的字节还在等待重绘，用户中断并取消该输入队列。
  processes[0].emitData('\x1b[?2026h\x1b[2J\x1b[H');
  message(socket, { type: 'input', data: remaining });
  const interrupted = new Promise(resolve => processes[0].once('input', resolve));
  message(socket, { type: 'interrupt' });
  await interrupted;
  assert.deepEqual(processes[0].writes, [prefix, expectedInterrupt], '原生 CLI 必须先退出粘贴，才能收到有效中断');
  // 业务步骤：原生输入框恢复为空，取消的粘贴不能阻塞后续定时续行。
  processes[0].emitData(cliFrame('composer'));
  await terminalInput(socket, processes[0], '');
  due = true;
  manager.attach('paste-interrupt', new FakeSocket());
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '协议及输入跟踪均恢复后应交还所有权');
});

test('a rejected paste interrupt retries its protocol repair without losing state', async t => {
  const { manager, processes } = terminalFixture(t);
  const socket = new FakeSocket();
  manager.attach('retry-paste-interrupt', socket);
  await terminalInput(socket, processes[0], '\x1b[200~partial paste\x1b[20');
  const write = processes[0].write.bind(processes[0]);
  let reject = true;
  processes[0].write = input => {
    if (reject && input.endsWith('\x03')) throw new Error('temporary PTY failure');
    write(input);
  };
  // 业务步骤：第一次中断未送达原生 CLI，不得提前忘掉已经开始的粘贴。
  message(socket, { type: 'interrupt' });
  assert.equal(JSON.parse(socket.messages.at(-1)).type, 'input_rejected');
  reject = false;
  await terminalInput(socket, processes[0], '\x03');
  assert.equal(processes[0].writes.at(-1), '1~\x03', '重试仍需正确补齐部分送达的结束标记');
});

for (const chunks of [
  ['\x1b[I'], ['\x1b[O'], ['\x1b[?1;2c'], ['\x1b[12;34R'],
  ['\x1b[?1;', '2c'], ['\x1b[12;', '34R'], ['\x1b[I\x1b[?1;2c\x1b[12;34R'],
]) test(`terminal responses preserve Plan execution across reconnect (${JSON.stringify(chunks)})`, async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('response-confirmation', socket);
  processes[0].emitData(cliFrame('plan', { choice: 0 }));
  // 业务步骤：自动应答送达后确认执行，立即离开终端并触发空闲回收。
  for (const chunk of chunks) await terminalInput(socket, processes[0], chunk);
  await terminalInput(socket, processes[0], '\r');
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '自动应答不能吞掉真实回车的执行保护');
  const reconnected = new FakeSocket();
  manager.attach('response-confirmation', reconnected);
  assert.equal(processes.length, 1, '重连应复用仍在执行的 CLI');
  // 业务步骤：唯一原生轮次完成后再次离开，恢复正常空闲回收。
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'user_message');
  appendTurnEvent(rollout, 'task_complete');
  reconnected.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '真实轮次完成后不应残留虚假占用');
});

test('a rejected Plan Enter preserves its confirmation for a successful retry', async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('retry-confirmation', socket);
  processes[0].emitData(cliFrame('plan', { choice: 0 }));
  await terminalInput(socket, processes[0], '\x1b[I');
  // 业务步骤：第一次执行确认未送达 PTY，提示和提交保护必须回滚。
  const write = processes[0].write;
  processes[0].write = () => { throw new Error('Temporary PTY failure'); };
  message(socket, { type: 'input', data: '\r' });
  processes[0].write = write;
  assert.equal(JSON.parse(socket.messages.at(-1)).type, 'input_rejected');
  assert.deepEqual(processes[0].writes, ['\x1b[I'], '被拒绝的确认不得冒充已送达输入');
  await terminalInput(socket, processes[0], '\r');
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '重试后的真实执行仍需保护');
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'user_message');
  appendTurnEvent(rollout, 'task_complete');
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '完成唯一真实轮次后不得保留被拒绝提交');
});

for (const failure of ['pty-navigation', 'pty-batch', 'task-state-batch']) test(`rejected Plan navigation leaves native selection unchanged (${failure})`, async t => {
  const timers = [];
  let reject = false;
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
    taskState: { reserve() {}, started() {}, ended() {}, update(_context, status) {
      if (reject && failure === 'task-state-batch') throw new Error('Temporary Task state failure');
      return { state: status };
    } },
  });
  const socket = new FakeSocket();
  manager.attach('retry-navigation', socket);
  const choice = failure === 'pty-navigation' ? 0 : 1;
  const input = failure === 'pty-navigation' ? '\x1b[A' : '\x1b[A\r';
  processes[0].emitData(cliFrame('plan', { choice }));
  await terminalInput(socket, processes[0], '\x1b[I');
  const write = processes[0].write;
  processes[0].write = function(value) {
    if (reject && failure.startsWith('pty-')) throw new Error('Temporary PTY failure');
    write.call(this, value);
  };
  // 业务步骤：方向键或方向键加确认未送达，不能提前改变选项预测。
  reject = true;
  message(socket, { type: 'input', data: input });
  reject = false;
  assert.equal(JSON.parse(socket.messages.at(-1)).type, 'input_rejected');
  assert.deepEqual(processes[0].writes, ['\x1b[I'], '拒绝的输入不应送达原生 CLI');
  processes[0].emitData(cliFrame('plan', { choice }));
  await terminalInput(socket, processes[0], failure === 'pty-navigation' ? '\r' : input);
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '原生实际选中 Yes 时必须保护执行');
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'user_message');
  appendTurnEvent(rollout, 'task_complete');
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '失败批次回滚后，完成一次真实执行即可释放');
});

for (const [cols, rows] of [[20, 5], [20, 8], [20, 30], [30, 30], [40, 30], [80, 24], [120, 40]]) test(`resized Plan redraw creates no duplicate submission (${cols}x${rows})`, async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('resized-plan', socket);
  processes[0].emitData(cliFrame('plan', { choice: 0 }));
  await terminalInput(socket, processes[0], '\r');
  // 业务步骤：已确认后缩放窗口，旧计划的布局重绘不能提供第二次执行确认。
  message(socket, { type: 'resize', cols, rows });
  processes[0].emitData(cliFrame('plan', { choice: 0 }));
  await terminalInput(socket, processes[0], '\r');
  // 业务步骤：极小窗口可能裁掉标题，再放大也不能复活原来的确认。
  message(socket, { type: 'resize', cols: 100, rows: 30 });
  processes[0].emitData(cliFrame('plan', { choice: 0 }));
  await terminalInput(socket, processes[0], '\r');
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'user_message');
  appendTurnEvent(rollout, 'task_complete');
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '完成唯一真实轮次后，不得残留窗口重绘产生的虚假提交');
});

for (const kind of ['menu', 'plan']) test(`reconnect color replies cannot turn local confirmation into model work (${kind})`, async t => {
  const timers = [];
  const { manager, processes } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('color-reply', socket);
  processes[0].emitData(cliFrame(kind, { choice: 2 }));
  // 业务步骤：已解锁的浏览器重连后，回放查询产生前景色和背景色应答。
  for (const chunk of ['\x1b]10;rgb:ffff/', 'ffff/ffff\x1b', '\\', '\x1b]11;rgb:0000/0000/0000\x07']) {
    await terminalInput(socket, processes[0], chunk);
  }
  await terminalInput(socket, processes[0], '\r');
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '本地菜单或留在 Plan 模式的确认都没有执行模型');
});

for (const refresh of [
  '\x1b]0;Working\x07',
  '\x1b[?2026h\x1b]0;Working\x07\x1b[?2026l',
  '\x1b[?2026h\x1b[?2026l',
  cliFrame('plan', { choice: 0 }),
]) test(`unchanged output creates no phantom Plan submission (${JSON.stringify(refresh)})`, async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('title-confirmation', socket);
  // 业务步骤：同一计划画面只确认一次，无变化的输出后又按了一个空回车。
  processes[0].emitData(cliFrame('plan', { choice: 0 }));
  await terminalInput(socket, processes[0], '\r');
  processes[0].emitData(refresh);
  await terminalInput(socket, processes[0], '\r');
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'user_message');
  appendTurnEvent(rollout, 'task_complete');
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '唯一原生轮次完成后不能残留重复确认产生的虚假占用');
});

for (const chunks of [['\x1b', '\x1b'], ['\x1b\x1b']]) test(`rapid picker cancellation restores scheduled handoff (${chunks.length} chunks)`, async t => {
  let due = false;
  const { manager, processes, rollout } = terminalFixture(t, {
    prepareLifecycle(runtime, context) {
      const journal = path.join(runtime.codexHome, 'picker-events.jsonl');
      fs.writeFileSync(journal, '');
      return { journal, owner: context.owner, args: [] };
    },
    taskState: { reserve() {}, prepared() {}, started() {}, ended() {},
      update() { return { hasDueScheduledWork: due }; } },
  });
  appendTurnEvent(rollout, 'task_complete', 'old-turn');
  const socket = new FakeSocket();
  manager.attach('fast-picker-cancel', socket);
  await terminalInput(socket, processes[0], '/resume\r');
  processes[0].emitData(cliFrame('resume', { draft: 'search' }));
  await terminalInput(socket, processes[0], 'search');
  // 业务步骤：快速取消搜索及选择器，不等待中间重绘。
  for (const chunk of chunks) await terminalInput(socket, processes[0], chunk);
  processes[0].emitData(cliFrame('composer'));
  await terminalInput(socket, processes[0], '');
  due = true;
  manager.attach('fast-picker-cancel', new FakeSocket());
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '原生输入框为空时应将所有权交还到期任务');
});

for (const setting of [undefined, '', '0']) {
  test(`submitted CLI work survives leaving and re-entering the terminal (disconnect timeout=${JSON.stringify(setting)})`, async t => {
    const timers = [];
    const events = [];
    const { manager, processes, rollout } = terminalFixture(t, {
      environment: setting === undefined ? {} : { CODEX_INTERACTIVE_DISCONNECT_TIMEOUT_MS: setting },
      setTimeout(callback, delay) {
        const timer = { callback, delay, cancelled: false, unref() {} };
        timers.push(timer);
        return timer;
      },
      clearTimeout(timer) { timer.cancelled = true; },
      appendWorklog(_taskId, event) { events.push(event); },
    });
    const firstSocket = new FakeSocket();
    await manager.attachWhenReady('continuing-task', firstSocket);
    message(firstSocket, { type: 'input', data: 'continue working\r' });
    appendTurnEvent(rollout, 'task_started');
    firstSocket.close(1000, 'Terminal view closed');

    assert.equal(timers.length, setting === '0' ? 0 : 1);
    if (setting !== '0') {
      assert.equal(timers[0].delay, 60000);
      timers[0].callback();
      assert.deepEqual(processes[0].kills, [], 'A running turn must survive the disconnect timeout');
    }
    assert.equal(manager.isRunning('continuing-task'), true);
    processes[0].emitData('Work continued while the browser was closed.\r\n');

    const nextSocket = new FakeSocket();
    await manager.attachWhenReady('continuing-task', nextSocket);
    if (setting !== '0') assert.equal(timers[1].cancelled, true);
    assert.equal(processes.length, 1, 'Re-entering must reuse the running CLI');
    assert.deepEqual(processes[0].kills, []);
    assert.deepEqual(processes[0].writes, ['continue working\r']);
    assert.equal(Buffer.concat(nextSocket.messages.filter(Buffer.isBuffer)).toString(),
      'Work continued while the browser was closed.\r\n');
    assert.equal(events.some(event => event.kind === 'session.interactive_cli.termination_requested'), false);

    await terminalInput(nextSocket, processes[0], 'next instruction\r');
    assert.deepEqual(processes[0].writes, ['continue working\r', 'next instruction\r']);
    message(nextSocket, { type: 'terminate' });
    assert.deepEqual(processes[0].kills, ['SIGTERM'], 'Explicit termination must still stop the CLI');
    assert.equal(events.at(-1).payload.reason, 'operator');
  });
}

test('disconnected idle CLIs release capacity while a submitted turn remains protected', async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    environment: {}, maxTerminals: 1,
    setTimeout(callback, delay) {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('old-task', socket);
  message(socket, { type: 'input', data: 'do the work\r' });
  socket.close();
  timers[0].callback();
  assert.deepEqual(processes[0].kills, [], 'Unacknowledged input must also stay protected');
  appendTurnEvent(rollout, 'task_started');
  timers[1].callback();
  assert.deepEqual(processes[0].kills, []);
  appendTurnEvent(rollout, 'task_complete');
  timers[2].callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM']);
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  await manager.terminateAndWait('old-task');
  manager.attach('next-task', new FakeSocket());
  assert.equal(processes.length, 2, 'The next task must be able to open its CLI');
});

test('closing a CLI without submitting work still reclaims its idle slot', async t => {
  const timers = [];
  const { manager, processes } = terminalFixture(t, {
    environment: {}, maxTerminals: 1,
    setTimeout(callback, delay) { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('idle-task', socket);
  message(socket, { type: 'input', data: '\r' });
  socket.close();
  assert.equal(timers[0].delay, 60000);
  timers[0].callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM']);
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  await manager.terminateAndWait('idle-task');
  manager.attach('next-task', new FakeSocket());
  assert.equal(processes.length, 2);
});

test('pasted newlines and empty Enter do not start a Task until the prompt is submitted', async t => {
  const statuses = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    taskState: {
      reserve() {}, started() {}, ended() {},
      update(_context, status) { statuses.push(status); return { state: status }; },
    },
  });
  const socket = new FakeSocket();
  manager.attach('paste-task', socket);
  message(socket, { type: 'input', data: '\r' });
  message(socket, { type: 'input', data: '\x1b[200~first line\nsecond line\x1b[201~' });
  assert.equal(statuses.includes('running'), false, '粘贴多行不应提前把 Task 标记为工作中');
  message(socket, { type: 'input', data: '\r' });
  assert.equal(statuses.includes('running'), false, '输入尚未被 CLI 接收时不伪报工作中');
  appendTurnEvent(rollout, 'task_started');
  manager.attach('paste-task', new FakeSocket());
  assert.equal(statuses.at(-1), 'running');
  assert.deepEqual(processes[0].writes, ['\r', '\x1b[200~first line\nsecond line\x1b[201~', '\r']);
});

test('local model selection releases an idle slot without a model lifecycle event', async t => {
  const timers = [];
  const { manager, processes } = terminalFixture(t, {
    environment: {}, maxTerminals: 1,
    setTimeout(callback, delay) { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('local-command', socket);
  for (const data of ['/mo', 'del\r']) message(socket, { type: 'input', data });
  processes[0].emitData(cliFrame('menu'));
  await terminalInput(socket, processes[0], '\x1b[B\r');
  assert.deepEqual(processes[0].writes, ['/mo', 'del\r', '\x1b[B\r']);
  socket.close();
  timers[0].callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM']);
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  await manager.terminateAndWait('local-command');
  manager.attach('next-task', new FakeSocket());
  assert.equal(processes.length, 2);
});

test('toolbar interruption clears the draft before a local command and idle cleanup', async t => {
  const timers = [];
  const { manager, processes } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; },
    clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('cancelled-draft', socket);
  message(socket, { type: 'input', data: 'discard this draft' });
  message(socket, { type: 'interrupt' });
  message(socket, { type: 'input', data: '/model\r' });
  socket.close();
  timers[0].callback();
  assert.deepEqual(processes[0].writes, ['discard this draft', '\x03', '/model\r']);
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '页面 Ctrl+C 后本地命令不应造成虚假待执行输入');
});

for (const failure of ['rollout', 'task-state']) test(`rejected ${failure} input can be retried and later reclaimed`, async t => {
  const timers = [];
  let fail = false;
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; },
    clearTimeout() {},
    taskState: { reserve() {}, started() {}, ended() {}, update(_context, status) {
      if (fail && failure === 'task-state') throw new Error('Temporary database failure');
      return { state: status };
    } },
  });
  const socket = new FakeSocket();
  manager.attach('rejected-prompt', socket);
  message(socket, { type: 'input', data: 'continue the task' });
  fail = true;
  if (failure === 'rollout') fs.renameSync(rollout, rollout + '.saved');
  message(socket, { type: 'input', data: '\r' });
  assert.equal(JSON.parse(socket.messages.at(-1)).type, 'input_rejected');
  assert.deepEqual(processes[0].writes, ['continue the task'], '被拒绝的回车不得送入 CLI');
  fail = false;
  if (failure === 'rollout') fs.renameSync(rollout + '.saved', rollout);
  message(socket, { type: 'input', data: '\r' });
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'task_complete');
  socket.close();
  timers[0].callback();
  assert.deepEqual(processes[0].writes, ['continue the task', '\r']);
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '恢复后完成一轮不应留下被拒绝输入的保护');
});

test('multiple prompts in one input frame cannot be reclaimed after only the first completes', async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; },
    clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('queued-prompts', socket);
  message(socket, { type: 'input', data: 'first\rsecond\r' });
  appendTurnEvent(rollout, 'task_started', 'first');
  appendTurnEvent(rollout, 'task_complete', 'first');
  socket.close();
  timers[0].callback();
  assert.deepEqual(processes[0].kills, [], '第二条待执行指令必须保留保护');
  appendTurnEvent(rollout, 'task_started', 'second');
  appendTurnEvent(rollout, 'task_complete', 'second');
  timers[1].callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM']);
});

for (const scenario of ['tab-queue', 'multiline-edit-queue', 'steering', 'multiline', 'completion']) {
  test(`${scenario} synchronizes Task completion and releases capacity without losing pending input`, async t => {
    const timers = [];
    const statuses = [];
    const { manager, processes, rollout } = terminalFixture(t, {
      setTimeout(callback) { const timer = { callback, cancelled: false, unref() {} }; timers.push(timer); return timer; },
      clearTimeout(timer) { timer.cancelled = true; },
      taskState: { reserve() {}, started() {}, ended() {},
        update(_context, status) { statuses.push(status); return { state: status }; } },
    });
    const sockets = [];
    const observe = () => {
      const socket = new FakeSocket(); sockets.push(socket);
      manager.attach('protocol-task', socket);
      return socket;
    };
    const socket = observe();
    message(socket, { type: 'input', data: scenario === 'multiline' ? 'first line\nsecond line\r' : 'first prompt\r' });
    appendTurnEvent(rollout, 'task_started', 'first');
    appendTurnEvent(rollout, 'user_message', 'first');
    observe();
    assert.equal(statuses.at(-1), 'running');
    if (scenario !== 'multiline') {
      const data = scenario === 'tab-queue' ? 'queued prompt\t'
        : scenario === 'multiline-edit-queue' ? 'keep this line\nremove this line\x15\t'
        : scenario === 'steering' ? 'steer current turn\r' : 'inspect @file\t\r';
      message(socket, { type: 'input', data });
      if (!scenario.endsWith('queue')) appendTurnEvent(rollout, 'user_message', 'first');
    }
    appendTurnEvent(rollout, 'task_complete', 'first');
    if (scenario.endsWith('queue')) {
      for (const browser of sockets) browser.close();
      timers.at(-1).callback();
      assert.deepEqual(processes[0].kills, [], 'Tab 排队的下一条指令仍需保护');
      assert.equal(manager.isRunning('protocol-task'), true);
      appendTurnEvent(rollout, 'task_started', 'second');
      appendTurnEvent(rollout, 'user_message', 'second');
      appendTurnEvent(rollout, 'task_complete', 'second');
    }
    observe();
    assert.equal(statuses.at(-1), 'waiting_review', '已确认的同轮追加或多行提示词应正常完成');
    for (const browser of sockets) if (browser.readyState === 1) browser.close();
    timers.at(-1).callback();
    assert.deepEqual(processes[0].kills, ['SIGTERM'], '全部输入完成后应释放空闲名额');
  });
}

test('maintenance rejects input without losing the CLI and allows resubmission afterward', async t => {
  let maintenance = true;
  const { manager, processes, rollout } = terminalFixture(t, {
    taskState: {
      reserve() {}, started() {}, ended() {},
      assertInputAllowed() {
        if (maintenance) throw Object.assign(new Error('Platform maintenance is active'), { statusCode: 503 });
      },
      update(_context, status) { return { state: status }; },
    },
  });
  const socket = new FakeSocket();
  manager.attach('maintenance-input', socket);
  message(socket, { type: 'input', data: 'try this\r' });
  assert.deepEqual(processes[0].writes, []);
  assert.equal(JSON.parse(socket.messages.at(-1)).type, 'input_rejected');
  assert.equal(JSON.parse(socket.messages.at(-1)).code, 'platform_maintenance');
  assert.equal(socket.readyState, 1);
  assert.equal(manager.isRunning('maintenance-input'), true);
  maintenance = false;
  message(socket, { type: 'input', data: 'try this\r' });
  appendTurnEvent(rollout, 'task_started');
  assert.deepEqual(processes[0].writes, ['try this\r']);
  assert.deepEqual(processes[0].kills, []);
});

for (const sequence of ['/di\t\r', '/di\r', '/model\r']) {
  test(`local UI input ${JSON.stringify(sequence)} can release an idle CLI without a model turn`, async t => {
    const timers = [];
    const { manager, processes } = terminalFixture(t, {
      setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; },
      clearTimeout() {},
    });
    const socket = new FakeSocket();
    manager.attach('local-ui-flow', socket);
    for (const chunk of sequence) message(socket, { type: 'input', data: chunk });
    if (sequence.startsWith('/model')) {
      for (let index = 0; index < 3; index++) {
        processes[0].emitData(cliFrame(index ? 'reasoning' : 'menu'));
        await terminalInput(socket, processes[0], '\x1b[B\r');
      }
    }
    socket.close();
    timers.at(-1).callback();
    assert.deepEqual(processes[0].kills, ['SIGTERM'], '没有执行模型的本地操作应允许空闲回收');
  });
}

test('recalling a prompt after nested model selection survives disconnect before CLI acknowledgement', async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('history-after-menu', socket);
  message(socket, { type: 'input', data: '/model\r' });
  for (let index = 0; index < 3; index++) {
    processes[0].emitData(cliFrame(index ? 'reasoning' : 'menu'));
    await terminalInput(socket, processes[0], '\x1b[B\r');
  }
  processes[0].emitData(cliFrame('composer'));
  await terminalInput(socket, processes[0], '\x1b[A\x1b[A\r');
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '历史输入尚未被 CLI 确认时不能空闲回收');
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'user_message');
  appendTurnEvent(rollout, 'task_complete');
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '真正完成后仍应正常释放名额');
});

for (const submit of [false, true]) test(`mention confirmation creates no phantom submission (submit=${submit})`, async t => {
  const timers = [];
  const { manager, processes, rollout } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('mention-confirmation', socket);
  message(socket, { type: 'input', data: 'inspect @src/codex' });
  processes[0].emitData(cliFrame('mention', { draft: 'inspect @src/codex' }));
  await terminalInput(socket, processes[0], '\r');
  if (submit) {
    processes[0].emitData(cliFrame('composer', { draft: 'inspect @src/codex-terminal.js ' }));
    await terminalInput(socket, processes[0], '\r');
  }
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, submit ? [] : ['SIGTERM'], '只确认补全可以回收，真正提交仍受保护');
  if (submit) {
    appendTurnEvent(rollout, 'task_started');
    appendTurnEvent(rollout, 'user_message');
    appendTurnEvent(rollout, 'task_complete');
    timers.at(-1).callback();
    assert.deepEqual(processes[0].kills, ['SIGTERM'], '真正完成后不能残留虚假提交');
  }
});

test('pending terminal parsing protects newly received input before it reaches the PTY', async t => {
  const timers = [];
  const { manager, processes } = terminalFixture(t, {
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {},
  });
  const socket = new FakeSocket();
  manager.attach('parsing-input', socket);
  processes[0].emitData(cliFrame('composer'));
  const writing = terminalInput(socket, processes[0], 'new instruction\r');
  socket.close();
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '等待终端解析的已收到输入也必须受保护');
  await writing;
  timers.at(-1).callback();
  assert.deepEqual(processes[0].kills, [], '发送后继续保留未确认提交保护');
});

test('due scheduled work receives ownership from an idle CLI even with a connected browser', async t => {
  let due = false;
  let finishCleanup;
  let ended = false;
  const { manager, processes, rollout } = terminalFixture(t, {
    environment: { CODEX_INTERACTIVE_DISCONNECT_TIMEOUT_MS: '0' },
    releaseRuntime: () => new Promise(resolve => { finishCleanup = () => resolve({ errors: [], released: [] }); }),
    taskState: { reserve() {}, started() {}, ended() { ended = true; },
      update(_context, status) { return { state: status, hasDueScheduledWork: due }; } },
  });
  const socket = new FakeSocket();
  manager.attach('scheduled-handoff', socket);
  message(socket, { type: 'input', data: 'current work\r' });
  appendTurnEvent(rollout, 'task_started');
  appendTurnEvent(rollout, 'user_message');
  due = true;
  processes[0].emitData(cliFrame('composer'));
  await terminalInput(socket, processes[0], '');
  manager.attach('scheduled-handoff', new FakeSocket());
  assert.deepEqual(processes[0].kills, [], '当前轮次未结束时不能移交');
  appendTurnEvent(rollout, 'task_complete');
  processes[0].emitData(cliFrame('composer'));
  await terminalInput(socket, processes[0], '');
  manager.attach('scheduled-handoff', new FakeSocket());
  assert.deepEqual(processes[0].kills, ['SIGTERM'], '页面保持连接且禁用断开回收也不能阻塞到期续行');
  const inputCount = processes[0].writes.length;
  message(socket, { type: 'input', data: 'late input\r' });
  assert.equal(processes[0].writes.length, inputCount, '移交期间不能再把输入发给退出中的 CLI');
  assert.equal(JSON.parse(socket.messages.at(-1)).code, 'scheduled_handoff', '必须明确告知输入未发送');
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  const cleanup = manager.terminateAndWait('scheduled-handoff');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended, false, '附属进程清理完成前不能释放归属');
  assert.equal(manager.isRunning('scheduled-handoff'), true);
  finishCleanup();
  await cleanup;
  assert.equal(ended, true);
  assert.equal(manager.isRunning('scheduled-handoff'), false);
});

for (const activity of ['editing', 'menu', 'unacknowledged']) {
  test(`scheduled handoff preserves ${activity} input until it is safe to transfer`, async t => {
    let due = false;
    const { manager, processes } = terminalFixture(t, {
      taskState: { reserve() {}, started() {}, ended() {},
        update(_context, status) { return { state: status, hasDueScheduledWork: due }; } },
    });
    const socket = new FakeSocket();
    manager.attach('busy-scheduled-handoff', socket);
    message(socket, { type: 'input', data: activity === 'editing' ? 'unfinished draft'
      : activity === 'menu' ? '/model\r' : 'unacknowledged prompt\r' });
    processes[0].emitData(cliFrame(activity === 'menu' ? 'menu' : 'composer',
      { draft: activity === 'editing' ? 'unfinished draft' : '' }));
    await terminalInput(socket, processes[0], '');
    due = true;
    manager.attach('busy-scheduled-handoff', new FakeSocket());
    assert.deepEqual(processes[0].kills, [], '到期任务不能抢占编辑、菜单或待确认输入');
    assert.equal(manager.isRunning('busy-scheduled-handoff'), true);
  });
}

test('reconnect waits for abandoned ownership cleanup before spawning a replacement', async t => {
  let release;
  const recovering = new Promise(resolve => { release = resolve; });
  const { manager, processes } = terminalFixture(t, {
    taskState: { reserve() {}, started() {}, ended() {}, update(_context, status) { return { state: status }; },
      recover() { return recovering; } },
  });
  const socket = new FakeSocket();
  const connecting = manager.attachWhenReady('orphan-task', socket);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(processes.length, 0);
  release(true);
  await connecting;
  assert.equal(processes.length, 1);
});

test('exited terminals release capacity while their browser connections remain open', async t => {
  const { manager, processes } = terminalFixture(t, { maxTerminals: 1 });
  const historySocket = new FakeSocket();
  manager.attach('old-task', historySocket);
  processes[0].emitData('retained output');
  processes[0].emitExit({ exitCode: 0, signal: 0 });
  await manager.terminateAndWait('old-task');
  assert.equal(manager.isRunning('old-task'), false);
  assert.equal(historySocket.readyState, 1);
  assert.equal(JSON.parse(historySocket.messages.at(-1)).state, 'ended');
  manager.attach('new-task', new FakeSocket());
  assert.equal(processes.length, 2);
  assert.equal(manager.isRunning('new-task'), true);
  assert.throws(() => manager.attach('third-task', new FakeSocket()), /capacity has been reached/);
  historySocket.emit('close');
  assert.equal(manager.isRunning('new-task'), true);
});

test('detached CLI retains process safety while releasing the open terminal slot', async t => {
  const { manager, processes } = terminalFixture(t, {
    maxTerminals: 2,
    maxOpenTerminals: 1,
    disconnectTimeoutMs: 0,
  });
  const firstSocket = new FakeSocket();
  manager.attach('detached-task', firstSocket);
  firstSocket.emit('close');

  const secondSocket = new FakeSocket();
  manager.attach('new-open-task', secondSocket);
  assert.equal(processes.length, 2);
  assert.equal(manager.isRunning('detached-task'), true);
  assert.equal(manager.isRunning('new-open-task'), true);
});

test('shutdown waits for CLI exit and helper release and refuses late reconnects', async t => {
  let finishRelease;
  const { manager, processes, runtime } = terminalFixture(t, { releaseRuntime: target => {
    assert.equal(target, runtime);
    return new Promise(resolve => { finishRelease = resolve; });
  } });
  const socket = new FakeSocket();
  manager.attach('shutdown-task', socket);
  let finished = false;
  const shutdown = manager.shutdown();
  assert.equal(typeof shutdown?.then, 'function');
  shutdown.then(() => { finished = true; });
  assert.equal(manager.shutdown(), shutdown);
  assert.equal(socket.terminated, true);
  assert.deepEqual(processes[0].kills, ['SIGTERM']);
  assert.equal(manager.isRunning('shutdown-task'), true);
  assert.throws(() => manager.attach('late-task', new FakeSocket()), error => error.statusCode === 503);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  finishRelease({ released: [123], errors: [] });
  await shutdown;
  assert.equal(finished, true);
  assert.equal(manager.isRunning('shutdown-task'), false);
  await assert.rejects(manager.attachWhenReady('shutdown-task', new FakeSocket()), error => error.statusCode === 503);
});

test('shutdown keeps the force-kill timer alive until a stubborn CLI confirms exit', async t => {
  const timers = [];
  const { manager, processes } = terminalFixture(t, {
    setTimeout(callback, milliseconds) {
      const timer = { callback, milliseconds, cancelled: false, unref() {} };
      timers.push(timer); return timer;
    },
    clearTimeout(timer) { timer.cancelled = true; },
  });
  manager.attach('stubborn-task', new FakeSocket());
  const shutdown = manager.shutdown();
  assert.deepEqual(processes[0].kills, ['SIGTERM']);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].milliseconds, 2000);
  assert.equal(timers[0].cancelled, false);
  timers[0].callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM', 'SIGKILL']);
  assert.equal(manager.isRunning('stubborn-task'), true);
  processes[0].emitExit({ exitCode: 0, signal: 9 });
  await shutdown;
  assert.equal(manager.isRunning('stubborn-task'), false);
});

test('shutdown reports a failed CLI exit after the other terminals have finished', async t => {
  const released = [];
  const { manager, processes } = terminalFixture(t, { terminationTimeoutMs: 100,
    releaseRuntime: async runtime => { released.push(runtime); return { released: [], errors: [] }; },
  });
  manager.attach('stuck-task', new FakeSocket());
  manager.attach('healthy-task', new FakeSocket());
  const shutdown = manager.shutdown();
  assert.deepEqual(processes.map(handle => handle.kills), [['SIGTERM'], ['SIGTERM']]);
  processes[1].emitExit({ exitCode: 0, signal: 15 });
  await assert.rejects(shutdown, error => error instanceof AggregateError && /Timed out/.test(error.message));
  assert.equal(manager.isRunning('stuck-task'), true);
  assert.equal(manager.isRunning('healthy-task'), false);
  assert.equal(released.length, 1);
});

test('shutdown reports helper release failures instead of returning success', async t => {
  const { manager, processes } = terminalFixture(t, {
    releaseRuntime: async () => ({ released: [], errors: [{ pid: 123, error: 'process is still running' }] }),
  });
  manager.attach('helper-failure-task', new FakeSocket());
  const shutdown = manager.shutdown();
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  await assert.rejects(shutdown, /Codex runtime release failed.*process is still running/);
});

test('a prepared stop cannot terminate a CLI opened for a replacement Task generation', async t => {
  const { manager, processes } = terminalFixture(t, {
    getTask: id => ({ id, createdAt: '2099-01-01T00:00:00.000Z', status: 'waiting_review',
      persistentSessionKey: `single:${id}` }),
  });
  manager.attach('replaced-cli-task', new FakeSocket());
  assert.equal(await manager.terminateAndWait('replaced-cli-task', 'task_stopped', '2026-01-01T00:00:00.000Z'), false);
  assert.deepEqual(processes[0].kills, []);
  assert.equal(manager.isRunning('replaced-cli-task'), true);
});

for (const outcome of ['released', 'wrong-generation', 'failed']) {
  test(`idle runtime ${outcome} cannot forget a CLI while its own runtime cleanup is pending`, async t => {
    const taskCreatedAt = '2099-01-01T00:00:00.000Z';
    let releases = 0;
    const { manager, processes, runtime } = terminalFixture(t, {
      getTask: id => ({ id, createdAt: taskCreatedAt, status: 'waiting_review', persistentSessionKey: `single:${id}` }),
      releaseRuntime: async () => { releases++; return { released: [], errors: [] }; },
    });
    const socket = new FakeSocket();
    manager.attach('idle-record', socket);
    processes[0].emitExit({ exitCode: 0, signal: 0 }); socket.terminate();
    manager.forgetReleasedRuntime({ taskId: 'idle-record', sessionKey: 'single:idle-record',
      taskCreatedAt: outcome === 'wrong-generation' ? '2026-01-01T00:00:00.000Z' : taskCreatedAt },
    { sessionId: runtime.sessionId, released: [], errors: outcome === 'failed' ? [{ error: 'retry needed' }] : [] });
    assert.equal(manager.isRunning('idle-record'), true, '附属进程释放完成前仍需保留归属');
    await manager.shutdown();
    assert.equal(releases, 1);
  });
}

test('runtime release failure retains capacity and ownership until a successful retry', async t => {
  let fail = true;
  let owned = false;
  const errors = [];
  const { manager, processes } = terminalFixture(t, {
    maxTerminals: 1, onError: error => errors.push(error),
    releaseRuntime: async () => ({ released: [], errors: fail ? [{ error: 'Native CLI is still running' }] : [] }),
    taskState: { reserve() {}, started() { owned = true; }, ended() { owned = false; },
      update(_context, state) { return { state }; } },
  });
  manager.attach('cleanup-retry', new FakeSocket());
  const stopped = manager.terminateAndWait('cleanup-retry', 'task_stopped');
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  await assert.rejects(stopped, /Native CLI is still running/);
  assert.equal(owned, true);
  assert.equal(manager.isRunning('cleanup-retry'), true);
  assert.throws(() => manager.attach('overlapping-cli', new FakeSocket()), error => error.statusCode === 503);
  fail = false;
  assert.equal(await manager.terminateAndWait('cleanup-retry', 'task_stopped'), true);
  assert.equal(owned, false);
  assert.equal(manager.isRunning('cleanup-retry'), false);
  assert.equal(errors.length, 1);
  manager.attach('next-cli', new FakeSocket());
  assert.equal(processes.length, 2);
});

test('reconnect and Task ownership wait for runtime cleanup after PTY exit', async t => {
  let finishRelease;
  let releases = 0;
  let owned = false;
  const { manager, processes } = terminalFixture(t, {
    releaseRuntime: () => {
      releases++;
      return new Promise(resolve => { finishRelease = resolve; });
    },
    taskState: { reserve() {}, started() { owned = true; }, ended() { owned = false; },
      update(_context, state) { return { state }; } },
  });
  manager.attach('cleanup-reconnect', new FakeSocket());
  processes[0].emitExit({ exitCode: 0, signal: 0 });
  const reconnecting = manager.attachWhenReady('cleanup-reconnect', new FakeSocket());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(processes.length, 1);
  assert.equal(releases, 1, '退出、停止与重连共享一次清理');
  assert.equal(owned, true);
  finishRelease({ released: [], errors: [] });
  await reconnecting;
  assert.equal(processes.length, 2);
  assert.equal(owned, true, '新 CLI 成功取得归属');
  const stopping = manager.terminateAndWait('cleanup-reconnect');
  processes[1].emitExit({ exitCode: 0, signal: 15 });
  await new Promise(resolve => setImmediate(resolve));
  finishRelease({ released: [], errors: [] });
  await stopping;
  assert.equal(owned, false);
});

test('transcript initialization failure keeps the CLI tracked until shutdown and forced exit finish', async t => {
  const timers = [];
  const { manager, processes } = terminalFixture(t, {
    transcripts: { start() { throw Object.assign(new Error('Transcript storage is full'), { code: 'ENOSPC' }); } },
    setTimeout(callback, milliseconds) {
      const timer = { callback, milliseconds, unref() {} }; timers.push(timer); return timer;
    },
    clearTimeout() {},
  });
  assert.throws(() => manager.attach('failed-start', new FakeSocket()), error => error.statusCode === 507);
  assert.equal(manager.isRunning('failed-start'), true);
  assert.deepEqual(processes[0].kills, ['SIGTERM']);
  let finished = false;
  const shutdown = manager.shutdown().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  timers.find(timer => timer.milliseconds === 2000).callback();
  assert.deepEqual(processes[0].kills, ['SIGTERM', 'SIGKILL']);
  processes[0].emitExit({ exitCode: 0, signal: 9 });
  await shutdown;
  assert.equal(manager.isRunning('failed-start'), false);
});

test('a new CLI can reconnect after failed transcript initialization has been cleaned up', async t => {
  let fail = true;
  const chunks = [];
  const { manager, processes } = terminalFixture(t, {
    transcripts: { start() {
      if (fail) throw new Error('Temporary transcript allocation failure');
      return { append(chunk) { chunks.push(chunk); }, seal() {} };
    } },
  });
  assert.throws(() => manager.attach('retry-start', new FakeSocket()), error => error.statusCode === 507);
  const stopped = manager.terminateAndWait('retry-start');
  processes[0].emitExit({ exitCode: 0, signal: 15 });
  await stopped;
  fail = false;
  await manager.attachWhenReady('retry-start', new FakeSocket());
  assert.equal(processes.length, 2);
  processes[1].emitData('Recovered transcript');
  assert.deepEqual(chunks, ['Recovered transcript']);
  processes[1].emitExit({ exitCode: 0, signal: 0 });
  await manager.shutdown();
});

for (const boundary of ['beforeConnect', 'recover']) test(`terminal reconnect rejects a replacement Task after ${boundary}`, async () => {
  const original = { id: 'reused-task', createdAt: '2026-11-29T00:00:00.000Z', status: 'waiting_review', persistentSessionKey: 'single:original' };
  let task = original, spawnCount = 0;
  const replace = async () => { task = { ...original, createdAt: '2026-11-30T00:00:00.000Z', persistentSessionKey: 'single:replacement' }; };
  const manager = createCodexTerminalManager({ getTask: () => task, codexBinary: '/fixture/codex',
    pty: { spawn() { spawnCount++; throw new Error('Replacement Task must never spawn'); } },
    ...(boundary === 'beforeConnect' ? { beforeConnect: replace } : { taskState: { recover: replace } }),
  });
  try {
    await assert.rejects(manager.attachWhenReady(original.id, new FakeSocket(), { expectedTaskCreatedAt: original.createdAt }),
      error => error.statusCode === 409 && /changed/i.test(error.message));
    assert.equal(spawnCount, 0);
  } finally { await manager.shutdown(); }
});

test('terminal rejects a stale Task before archived replay or runtime preparation', async () => {
  let preparations = 0;
  const manager = createCodexTerminalManager({ getTask: () => ({ id: 'reused-task', createdAt: '2026-11-30T00:00:00.000Z', status: 'completed' }),
    pty: {}, beforeConnect: async () => { preparations++; } });
  try {
    await assert.rejects(manager.attachWhenReady('reused-task', new FakeSocket(), { expectedTaskCreatedAt: '2026-11-29T00:00:00.000Z' }),
      error => error.statusCode === 409 && /changed/i.test(error.message));
    assert.equal(preparations, 0);
  } finally { await manager.shutdown(); }
});
