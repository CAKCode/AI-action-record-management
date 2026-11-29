'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { prepareCodexLifecycle, createLifecycleJournal } = require('../src/codex-lifecycle');
const helper = path.join(__dirname, '..', 'bin', 'codex-terminal-lifecycle.js');

function fixture(t) {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-lifecycle-contract-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  const journal = path.join(codexHome, 'events.jsonl');
  fs.writeFileSync(journal, '');
  const config = path.join(codexHome, 'run.json');
  const lifecycle = { owner: 'interactive-cli:contract', codexHome, journal };
  fs.writeFileSync(config, JSON.stringify(lifecycle));
  return { ...lifecycle, config, event: { hook_event_name: 'SessionStart', source: 'clear',
    session_id: '01900000-0000-7000-8000-000000000001' } };
}

test('native hook recording persists identity without copying user prompts', t => {
  const value = fixture(t);
  // 业务步骤：接收原生 Hook，只持久化生命周期信息，不保存提示词。
  const result = spawnSync(process.execPath, [helper, 'event', value.config], {
    input: JSON.stringify({ ...value.event, prompt: 'private prompt' }), encoding: 'utf8', timeout: 2000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { suppressOutput: true });
  const batch = createLifecycleJournal(value).read();
  assert.equal(batch.events[0].threadId, value.event.session_id);
  assert.equal(batch.events[0].source, 'clear');
  assert.equal(fs.readFileSync(value.journal, 'utf8').includes('private prompt'), false);
});

test('hook recording rejects foreign transcripts and symlink journals', t => {
  const value = fixture(t);
  // 业务步骤：伪造外部 transcript 或替换日志链接，均不得写入外部文件。
  const outside = path.join(value.codexHome, 'outside');
  fs.writeFileSync(outside, 'unchanged');
  const invoke = event => spawnSync(process.execPath, [helper, 'event', value.config], {
    input: JSON.stringify(event), encoding: 'utf8', timeout: 2000,
  });
  assert.equal(invoke({ ...value.event, transcript_path: outside }).status, 1);
  fs.unlinkSync(value.journal);
  fs.symlinkSync(outside, value.journal);
  assert.equal(invoke(value.event).status, 1);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
});

test('missing native binary fails preparation promptly without starting a terminal', async t => {
  const value = fixture(t);
  await assert.rejects(() => prepareCodexLifecycle({ codexHome: value.codexHome, cwdDir: value.codexHome },
    { owner: value.owner }, path.join(value.codexHome, 'missing-codex')), /could not be initialized/);
});

test('Pod resume preserves an explicitly untrusted workspace in the session configuration', async t => {
  const runtime = fixture(t);
  const cwdDir = path.join(runtime.codexHome, 'workspace');
  fs.mkdirSync(cwdDir);
  const config = path.join(runtime.codexHome, 'config.toml');
  const source = `[projects.${JSON.stringify(cwdDir)}]\ntrust_level = "untrusted"\n`;
  fs.writeFileSync(config, source);
  const previous = process.env.CODEX_SESSION_POD_BACKEND;
  process.env.CODEX_SESSION_POD_BACKEND = 'kubernetes';
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_SESSION_POD_BACKEND;
    else process.env.CODEX_SESSION_POD_BACKEND = previous;
  });
  await assert.rejects(() => prepareCodexLifecycle({ codexHome: runtime.codexHome, cwdDir },
    { owner: runtime.owner }, '/unused'), /conflicting trust setting/);
  assert.equal(fs.readFileSync(config, 'utf8'), source);
});

const nativeBinary = process.env.CODEX_TERMINAL_NATIVE_BINARY;
test('native Codex trusts only observer hooks and emits main admission identities', { skip: !nativeBinary, timeout: 15000 }, async t => {
  const value = fixture(t);
  const cwdDir = path.join(value.codexHome, 'project');
  fs.mkdirSync(cwdDir);
  fs.writeFileSync(path.join(value.codexHome, 'config.toml'), 'model="gpt-5.5"\nmodel_provider="local-test"\n'
    + '[model_providers.local-test]\nname="Local test"\nbase_url="http://127.0.0.1:9/v1"\n'
    + 'env_key="CLI_CONTRACT_API_KEY"\nwire_api="responses"\n'
    + '[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype="command"\ncommand="printf existing-hook"\n');
  let webTick = false;
  const tick = setTimeout(() => { webTick = true; }, 0);
  t.after(() => clearTimeout(tick));
  const lifecycle = await prepareCodexLifecycle({ codexHome: value.codexHome, cwdDir }, { owner: value.owner }, nativeBinary);
  assert.equal(webTick, true, 'the Web event loop can run while native hooks are prepared');
  const child = spawn(nativeBinary, [...lifecycle.args, 'app-server', '--stdio'], { cwd: cwdDir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: value.codexHome, CLI_CONTRACT_API_KEY: 'placeholder' },
    stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => { child.kill('SIGKILL'); await closed; });
  child.stderr.resume();
  const pending = new Map();
  let nextId = 0;
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', line => {
    const message = JSON.parse(line);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  await request('initialize', { clientInfo: { name: 'task-cli-contract', version: '1' }, capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized"}\n');
  const inventory = await request('hooks/list', { cwds: [cwdDir] });
  const hooks = inventory.data.flatMap(entry => entry.hooks);
  // 业务步骤：仅观察器获得信任；既有用户 Hook 的信任状态保持不变。
  const owned = hooks.filter(hook => hook.source === 'sessionFlags');
  assert.equal(owned.length, 3);
  assert.ok(owned.every(hook => hook.trustStatus === 'trusted'));
  assert.ok(hooks.some(hook => hook.command === 'printf existing-hook' && hook.trustStatus === 'untrusted'));
  const started = await request('thread/start', { cwd: cwdDir, model: 'gpt-5.5', modelProvider: 'local-test',
    approvalPolicy: 'never', sandbox: 'danger-full-access' });
  await request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'isolated lifecycle contract' }] });
  const journal = createLifecycleJournal(lifecycle);
  const events = [];
  const deadline = Date.now() + 4000;
  do {
    events.push(...journal.read().events);
    if (events.some(event => event.kind === 'UserPromptSubmit')) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.ok(events.some(event => event.kind === 'SessionStart' && event.threadId === started.thread.id));
  assert.ok(events.some(event => event.kind === 'UserPromptSubmit' && event.turnId));
});
