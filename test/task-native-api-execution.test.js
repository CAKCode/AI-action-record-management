require('./fixtures/isolated-platform-env.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { serviceAccount, removeFixtureTree } = require('./fixtures/service-account.cjs');

async function waitFor(read, describe) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${describe}`);
}

test('API clients can start and continue a native Task without any Bridge implementation', { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-native-api-'));
  const sourceHome = path.join(root, 'source-home');
  const workspace = path.join(root, 'workspace');
  const bridge = path.join(root, 'bridge');
  const imported = path.join(root, 'bridge-imported');
  const invocations = path.join(root, 'invocations.jsonl');
  const codex = path.join(root, 'codex');
  for (const directory of [sourceHome, workspace, path.join(bridge, 'workspace_bridge')]) fs.mkdirSync(directory, { recursive: true });
  const packageDir = path.join(sourceHome, 'packages/app-server-daemon/current');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'codex-package.json'), JSON.stringify({ version: '0.0.0' }));
  fs.writeFileSync(path.join(packageDir, 'payload.bin'), 'pinned daemon payload');
  fs.symlinkSync(path.join(packageDir, 'payload.bin'), path.join(packageDir, 'absolute-payload'));
  const skill = path.join(sourceHome, 'skills/native-test');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: native-test\ndescription: Native runtime integration fixture.\n---\n# Native test\n');
  fs.writeFileSync(path.join(bridge, 'workspace_bridge/__init__.py'),
    `from pathlib import Path\nPath(${JSON.stringify(imported)}).touch()\nraise RuntimeError('Bridge must not be imported')\n`);
  fs.writeFileSync(codex, [
    '#!/usr/bin/env python3',
    'import datetime, json, os, pathlib, signal, sys, time',
    'if "--version" in sys.argv:',
    '    print("codex-cli 0.0.0")',
    '    raise SystemExit(0)',
    'assert os.isatty(0) and os.isatty(1) and os.isatty(2)',
    'assert "WECOM_BRIDGE_AGENT_COMMAND" not in os.environ',
    'thread = "00000000-0000-4000-8000-000000000001"',
    'with open(os.environ["NATIVE_INVOCATIONS"], "a") as stream:',
    '    stream.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "home": os.environ["CODEX_HOME"]}) + "\\n")',
    'rollout = pathlib.Path(os.environ["CODEX_HOME"]) / "sessions" / "rollout-native-test.jsonl"',
    'rollout.parent.mkdir(exist_ok=True)',
    'signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))',
    'stamp = datetime.datetime.now(datetime.timezone.utc).isoformat()',
    'with rollout.open("a") as stream:',
    '    for kind, payload in [("session_meta", {"session_id": thread}),',
    '            ("response_item", {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Native Task completed through API"}]}),',
    '            ("event_msg", {"type": "task_complete", "last_agent_message": "Native Task completed through API"})]:',
    '        stream.write(json.dumps({"timestamp": stamp, "type": kind, "payload": payload}) + "\\n")',
    'sys.stdout.write("Native Task TUI ready\\r\\n")',
    'sys.stdout.flush()',
    'while True: time.sleep(0.1)',
    '',
  ].join('\n'), { mode: 0o700 });

  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  let output = '';
  const environment = { ...process.env, HOST: '127.0.0.1', PORT: String(port),
    CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_DESK_BACKUP_DIR: path.join(root, 'backup'), CODEX_TASK_WORKSPACE_ROOTS: workspace,
    CODEX_TASK_SESSIONS_DIR: path.join(workspace, 'sessions'),
    CODEX_SOURCE_HOME: sourceHome, SOURCE_CODEX_HOME: sourceHome,
    WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'), CODEX_TASK_REAL_CODEX_BIN: codex,
    CODEX_ALLOW_ROOT_EXECUTION: '0', CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
    CODEX_DESK_AUTH_USER: 'native-test', CODEX_DESK_AUTH_PASSWORD: 'isolated-test-password',
    CODEX_TASK_BRIDGE_ROOT: bridge, PYTHONPATH: bridge, WECOM_BRIDGE_AGENT_COMMAND: 'bridge-command-must-not-run',
    NATIVE_INVOCATIONS: invocations };
  delete environment.CODEX_TASK_SKILL_SNAPSHOT;
  delete environment.CODEX_HOME;
  delete environment.BRIDGE_RUNNER;
  const server = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..'),
    env: environment, stdio: ['ignore', 'pipe', 'pipe'], ...serviceAccount(root) });
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  t.after(async () => {
    if (server.exitCode == null) {
      const stopped = once(server, 'exit');
      const timer = setTimeout(() => server.kill('SIGKILL'), 8000);
      server.kill('SIGTERM');
      try { await stopped; } finally { clearTimeout(timer); }
    }
    removeFixtureTree(root);
  });
  const authorization = 'Basic ' + Buffer.from('native-test:isolated-test-password').toString('base64');
  async function request(route, body) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    assert.ok(response.ok, `${route}: ${response.status} ${JSON.stringify(data)}`);
    return data;
  }
  await waitFor(async () => {
    if (server.exitCode != null) throw new Error(output);
    try { return (await request('/api/ready')).ready; } catch { return false; }
  }, 'native executor readiness');
  const taskId = 'native-api-task';
  const created = await request('/api/sessions/start', { id: taskId, name: 'Native API execution',
    objective: 'Run within the Task platform', workingDir: workspace, maxRetries: 0,
    idempotencyKey: 'native-api-create' });
  assert.equal(created.id, taskId);
  const first = await waitFor(async () => {
    const task = await request(`/api/sessions/${taskId}`);
    assert.notEqual(task.status, 'failed', task.lastError);
    return task.status === 'waiting_review' && task;
  }, 'first native turn');
  assert.equal(fs.existsSync(imported), false);
  // Even removing the client-side Bridge checkout cannot affect continuation.
  fs.rmSync(bridge, { recursive: true });
  await request(`/api/sessions/${taskId}/run`, { input: 'Continue the same Session', idempotencyKey: 'native-api-continue' });
  const second = await waitFor(async () => {
    const task = await request(`/api/sessions/${taskId}`);
    assert.notEqual(task.status, 'failed', task.lastError);
    return task.status === 'waiting_review' && task.runCount === 2 && task;
  }, 'continued native turn');
  assert.equal(second.persistentSessionKey, first.persistentSessionKey);
  const calls = fs.readFileSync(invocations, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].argv.includes('resume'), false);
  assert.ok(calls[1].argv.includes('resume'));
  assert.ok(calls[1].argv.includes('00000000-0000-4000-8000-000000000001'));
  assert.equal(calls[1].cwd, calls[0].cwd);
  assert.equal(calls[1].home, calls[0].home);
  const runtimePackage = path.join(calls[0].home, 'packages/app-server-daemon');
  const runtimeLink = path.join(runtimePackage, 'current/absolute-payload');
  assert.ok(!path.isAbsolute(fs.readlinkSync(runtimeLink)), 'fresh daemon package must not link back to the source Home');
  assert.equal(fs.realpathSync(runtimeLink), path.join(runtimePackage, 'current/payload.bin'));
  for (const call of calls) assert.equal(call.argv.filter(value => value === '-C' || value === '--cd').length, 1);
  const attempts = await request(`/api/sessions/${taskId}/attempts`);
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(attempt => attempt.status === 'completed' && attempt.exitCode === 0));
  const completed = await request(`/api/sessions/${taskId}/complete`, { idempotencyKey: 'native-api-complete' });
  assert.equal(completed.status, 'completed');
  const restored = await request(`/api/sessions/${taskId}/restore`, { idempotencyKey: 'native-api-restore' });
  assert.equal(restored.status, 'waiting_input');
  await request(`/api/sessions/${taskId}/run`, { input: 'Continue restored Task', idempotencyKey: 'native-api-restored-run' });
  await waitFor(async () => {
    const task = await request(`/api/sessions/${taskId}`);
    assert.notEqual(task.status, 'failed', task.lastError);
    return task.status === 'waiting_review' && task.runCount === 3;
  }, 'restored native turn');
  const reset = await request(`/api/sessions/${taskId}/reset`, { idempotencyKey: 'native-api-reset' });
  assert.equal(reset.persistentSessionKey, '');
  await request(`/api/sessions/${taskId}/run`, { input: 'Start a new Session', idempotencyKey: 'native-api-reset-run' });
  await waitFor(async () => {
    const task = await request(`/api/sessions/${taskId}`);
    assert.notEqual(task.status, 'failed', task.lastError);
    return task.status === 'waiting_review' && task.runCount === 4;
  }, 'reset native turn');
  const allCalls = fs.readFileSync(invocations, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(allCalls.length, 4);
  assert.equal(allCalls[2].home, allCalls[0].home, 'restore must reuse the original Session');
  assert.ok(allCalls[2].argv.includes('resume'));
  assert.notEqual(allCalls[3].home, allCalls[0].home, 'reset must allocate a fresh Session');
  assert.equal(allCalls[3].argv.includes('resume'), false);

  const outside = path.join(root, 'outside-package.txt');
  fs.writeFileSync(outside, 'outside the daemon package');
  fs.symlinkSync(outside, path.join(packageDir, 'unsafe-payload'));
  await request('/api/sessions/start', { id: 'unsafe-package-task', name: 'Reject unsafe bootstrap',
    objective: 'Must fail before invoking Codex', workingDir: workspace, maxRetries: 0,
    idempotencyKey: 'native-api-unsafe-package' });
  const failed = await waitFor(async () => {
    const task = await request('/api/sessions/unsafe-package-task');
    return task.status === 'failed' && task;
  }, 'rejection of an unsafe fresh daemon package');
  assert.match(failed.lastError, /symbolic link escapes its source/);
  assert.equal(fs.readFileSync(invocations, 'utf8').trim().split('\n').length, 4, 'unsafe package must never start a CLI turn');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside the daemon package');
});
