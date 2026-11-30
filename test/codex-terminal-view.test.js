'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const managedFunction = source.slice(source.indexOf('function managedCodexTerminalStream('),
  source.indexOf('\nfunction codexTerminalPage('));
const loadFunction = source.slice(source.indexOf('async function loadTaskConsole('),
  source.indexOf('\nasync function openTaskDetail('));

function fixture({ status = 'waiting_review', selected = '', running = false, getStatus, executionMode } = {}) {
  const task = { id: 'task-a', status, executionMode, version: 1, createdAt: '2026-11-23T00:00:00.000Z' };
  const calls = [];
  const views = [];
  const context = vm.createContext({
    AbortController,
    state: { currentTaskId: task.id, detailTab: 'task-terminal', interactiveCodexTerminalTaskId: selected },
    findTask: () => task,
    $: () => ({}),
    api: async url => {
      calls.push(url);
      if (url.endsWith('/codex-terminal')) return getStatus ? getStatus() : { running };
      if (url.includes('/external-attempts?')) return [];
      return [{ id: 'latest-managed-attempt', status: 'succeeded', stdoutBytes: 50 }];
    },
    isActiveTask: task => ['queued', 'running', 'recovering', 'stopping'].includes(task.status),
    renderHtml() {}, taskContext: () => '',
    renderTaskConsoleHtml: () => true,
    codexTerminalPage: managed => managed ? 'managed' : 'interactive',
    initializeCodexTerminal: (task, stream) => views.push({ taskId: task.id, stream }),
    attemptOutputWebSocketUrl: () => '',
    CODEX_CLI_INITIAL_REPLAY_MAX_BYTES: 1024,
    MANAGED_CODEX_TERMINAL_COLUMNS: 100,
    MANAGED_CODEX_TERMINAL_ROWS: 30,
    escapeHtml: value => value,
  });
  vm.runInContext(managedFunction + '\n' + loadFunction, context);
  return { context, calls, views, load: () => vm.runInContext('loadTaskConsole({ showLoading: false })', context) };
}

for (const selected of ['', 'task-b']) {
  test(`re-entering a task restores its running CLI (previous selection=${JSON.stringify(selected)})`, async () => {
    const { load, calls, views } = fixture({ selected, running: true });
    await load();
    assert.deepEqual(calls, ['/api/sessions/task-a/codex-terminal']);
    assert.equal(views.length, 1);
    assert.equal(views[0].stream, null, '刷新或切换任务后应接回已有的交互 CLI');
  });
}

test('a task without a running CLI continues showing its existing managed output', async () => {
  const { load, views } = fixture();
  await load();
  assert.equal(views[0].stream.id, 'latest-managed-attempt');
});

test('managed running tasks do not probe or open a second interactive CLI', async () => {
  const { load, calls, views } = fixture({ status: 'running', running: true });
  await load();
  assert.equal(calls.some(url => url.endsWith('/codex-terminal')), false);
  assert.equal(views[0].stream.id, 'latest-managed-attempt');
});

test('a running interactive Task always reattaches to its CLI instead of managed attempt output', async () => {
  const { load, calls, views } = fixture({ status: 'running', executionMode: 'interactive' });
  await load();
  assert.deepEqual(calls, []);
  assert.equal(views[0].stream, null);
});

test('CLI state messages update the Task without recreating the terminal view', () => {
  const { context } = fixture();
  const updated = [];
  let refreshes = 0;
  const listeners = new Map();
  Object.assign(context, {
    document: { hidden: false },
    WebSocket: class { addEventListener(name, listener) { listeners.set(name, listener); } },
    codexTerminalSocketUrl: () => 'ws://localhost/fixture',
    upsertDashboardTask: task => updated.push(task),
    renderTaskDetail: () => { refreshes++; },
    scheduleDashboardPoll() {},
  });
  vm.runInContext(source.slice(source.indexOf('function connectCodexTerminalSocket('),
    source.indexOf('\nfunction initializeCodexTerminal(')), context);
  context.view = { ended: false, terminal: {} };
  context.state.codexTerminalView = context.view;
  vm.runInContext("connectCodexTerminalSocket(view, {id:'task-a'})", context);
  listeners.get('message')({ data: JSON.stringify({ type: 'task', task: {
    id: 'task-a', createdAt: '2026-11-23T00:00:00.000Z', status: 'running', version: 2, executionMode: 'interactive',
  } }) });
  assert.equal(updated[0].status, 'running');
  assert.equal(refreshes, 1);
  assert.equal(context.state.codexTerminalView, context.view);
  listeners.get('message')({ data: JSON.stringify({ type: 'task', task: {
    id: 'task-a', createdAt: '1999-01-01T00:00:00.000Z', status: 'stopped',
  } }) });
  assert.equal(updated.length, 1, '旧 Task 代次的状态消息必须忽略');
});

test('manual reconnect still resumes the thread when no CLI is running', async () => {
  const { load, calls, views } = fixture({ selected: 'task-a' });
  await load();
  assert.deepEqual(calls, []);
  assert.equal(views[0].stream, null);
});

test('completed tasks keep the archived transcript flow', async () => {
  const { load, calls, views } = fixture({ status: 'completed', running: true });
  await load();
  assert.deepEqual(calls, []);
  assert.equal(views[0].stream, null);
});

test('a stale status response cannot reopen the terminal after leaving the task', async () => {
  let resolveStatus;
  const { context, load, views } = fixture({ getStatus: () => new Promise(resolve => { resolveStatus = resolve; }) });
  const loading = load();
  context.state.currentTaskId = 'task-b';
  resolveStatus({ running: true });
  await loading;
  assert.equal(views.length, 0);
});

function socketFixture() {
  const { context } = fixture({ selected: 'task-a' });
  const sockets = [];
  const timers = [];
  const statuses = [];
  const notice = { textContent: '', classList: { remove() {} } };
  Object.assign(context, {
    document: { hidden: false }, tr: value => value,
    WebSocket: class {
      constructor() { this.listeners = new Map(); sockets.push(this); }
      addEventListener(name, listener) { this.listeners.set(name, listener); }
    },
    codexTerminalSocketUrl: () => 'ws://localhost/fixture',
    updateCodexTerminalStatus(_view, status) { statuses.push(status); },
    replaceCodexTerminalRenderer(view) { view.inputUnlocked = false; },
    CODEX_TERMINAL_RECONNECT_BASE_MS: 100, CODEX_TERMINAL_RECONNECT_MAX_MS: 1000,
    setTimeout(callback) { timers.push(callback); return timers.length; },
  });
  vm.runInContext(source.slice(source.indexOf('function codexTerminalReconnectDelay('),
    source.indexOf('\nfunction resetManagedCodexTerminalOutput(')) + '\n' +
    source.slice(source.indexOf('function connectCodexTerminalSocket('),
      source.indexOf('\nfunction initializeCodexTerminal(')), context);
  context.view = { ended: false, inputUnlocked: true, reconnectAttempts: 0,
    terminal: { write() {} }, shell: { querySelector: () => notice } };
  context.state.codexTerminalView = context.view;
  vm.runInContext("connectCodexTerminalSocket(view, {id:'task-a'})", context);
  return { context, sockets, timers, statuses, notice,
    message(payload) { sockets.at(-1).listeners.get('message')({ data: JSON.stringify(payload) }); } };
}

test('rejected maintenance input preserves the terminal selection and input controls', () => {
  const { context, message, notice, sockets } = socketFixture();
  const socket = sockets[0];
  message({ type: 'input_rejected', code: 'platform_maintenance', message: 'maintenance' });
  assert.equal(notice.textContent, 'runtimeMaintenance');
  assert.equal(context.view.ended, false);
  assert.equal(context.view.inputUnlocked, true);
  assert.equal(context.view.socket, socket);
  assert.equal(context.state.interactiveCodexTerminalTaskId, 'task-a');
  socket.listeners.get('message')({ data: new ArrayBuffer(1) });
  assert.equal(context.view.inputRejected, false);
});

test('temporary maintenance or cleanup errors reconnect automatically into the same terminal view', () => {
  const { context, message, sockets, timers, statuses } = socketFixture();
  const view = context.view;
  message({ type: 'error', message: 'cleanup in progress', retryable: true });
  sockets[0].listeners.get('close')();
  assert.equal(view.ended, false);
  assert.equal(context.state.interactiveCodexTerminalTaskId, 'task-a');
  assert.equal(timers.length, 1);
  timers[0]();
  assert.equal(sockets.length, 2);
  sockets[1].listeners.get('open')();
  assert.equal(statuses.at(-1), 'connected');
  assert.equal(context.state.codexTerminalView, view);
  assert.equal(view.inputUnlocked, false);
});

test('permanent CLI errors stop automatic reconnect and retain the visible error', () => {
  const { context, message, sockets, timers, notice } = socketFixture();
  message({ type: 'error', message: 'Task no longer exists' });
  sockets[0].listeners.get('close')();
  assert.equal(context.view.ended, true);
  assert.equal(timers.length, 0);
  assert.equal(notice.textContent, 'Task no longer exists');
});

test('scheduled handoff shows its reason and refreshes the Task without reconnecting the old CLI', () => {
  const { context, message, sockets, timers, notice } = socketFixture();
  let refreshes = 0;
  context.scheduleDashboardPoll = () => { refreshes++; };
  message({ type: 'input_rejected', code: 'scheduled_handoff' });
  assert.equal(notice.textContent, 'cliScheduledContinuation');
  message({ type: 'status', state: 'ended', reason: 'scheduled_handoff' });
  sockets[0].listeners.get('close')();
  assert.equal(context.view.ended, true);
  assert.equal(refreshes, 1, '移交后应刷新到后台续行状态');
  assert.equal(timers.length, 0, '不能重新打开正在移交的 CLI');
});

function dashboardFixture(initialTasks) {
  let respond;
  const response = new Promise(resolve => { respond = resolve; });
  const context = vm.createContext({
    AbortController, setTimeout: () => 1, clearTimeout() {}, DASHBOARD_REQUEST_TIMEOUT_MS: 10000,
    state: { dashboard: { sessions: initialTasks }, dashboardSignature: '' }, api: () => response,
    reconcileRunIntents() {}, reconcileTaskOperationIntents() {}, renderRuntime() {}, renderMetrics() {},
    renderOverview() {}, renderBusinessNavigation() {}, renderBusinessView() {}, renderTasks() {},
  });
  const helperStart = source.indexOf('function chooseNewestTask(');
  const helpers = helperStart === -1 ? '' : source.slice(helperStart, source.indexOf('async function loadDashboard('));
  const loadDashboard = source.slice(source.indexOf('async function loadDashboard('), source.indexOf('\nasync function loadSkills('));
  const upsert = source.slice(source.indexOf('function upsertDashboardTask('), source.indexOf('\nfunction openTaskEditor('));
  vm.runInContext(helpers + loadDashboard + upsert, context);
  const loading = vm.runInContext('loadDashboard()', context);
  return { context, loading, respond,
    update(task) { context.taskUpdate = task; vm.runInContext('upsertDashboardTask(taskUpdate)', context); } };
}

test('an older dashboard snapshot cannot roll back the Task state received from the CLI', async () => {
  const original = { id: 'task-a', createdAt: '2026-11-23T00:00:00.000Z', version: 1, status: 'waiting_input' };
  const { context, update, loading, respond } = dashboardFixture([original]);
  update({ ...original, version: 2, status: 'running', executionMode: 'interactive' });
  respond({ sessions: [original] });
  await loading;
  assert.equal(context.state.dashboard.sessions[0].status, 'running');
  assert.equal(context.state.dashboard.sessions[0].executionMode, 'interactive');
  update({ ...original, status: 'waiting_review' });
  assert.equal(context.state.dashboard.sessions[0].version, 2, '其他入口的旧 Task 响应也不能回退状态');
});

test('dashboard merging accepts a replacement generation even when its version is smaller', async () => {
  const original = { id: 'task-a', createdAt: '2026-11-22T00:00:00.000Z', version: 100, status: 'stopped' };
  const replacement = { ...original, createdAt: '2026-11-23T00:00:00.000Z', version: 1, status: 'idle' };
  const { context, update, loading, respond } = dashboardFixture([original]);
  update({ ...original, version: 101 });
  respond({ sessions: [replacement] });
  await loading;
  assert.equal(context.state.dashboard.sessions[0].createdAt, replacement.createdAt);
  update(original);
  assert.equal(context.state.dashboard.sessions[0].version, 1, '旧代次的迟到响应不能覆盖替换后的 Task');
});

test('dashboard merging retains newly observed Tasks and respects deletions during the request', async () => {
  const original = { id: 'task-a', createdAt: '2026-11-23T00:00:00.000Z', version: 1 };
  const { context, update, loading, respond } = dashboardFixture([original]);
  context.state.dashboard.sessions = [];
  update({ ...original, id: 'task-b', version: 2, status: 'running' });
  respond({ sessions: [original] });
  await loading;
  assert.deepEqual(Array.from(context.state.dashboard.sessions, task => task.id), ['task-b']);
});

test('a fresh dashboard can remove an unchanged Task without resurrecting cached rows', async () => {
  const original = { id: 'task-a', createdAt: '2026-11-23T00:00:00.000Z', version: 1 };
  const { context, loading, respond } = dashboardFixture([original]);
  respond({ sessions: [] });
  await loading;
  assert.equal(context.state.dashboard.sessions.length, 0);
});
