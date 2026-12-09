const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-session-history-'));
process.env.CODEX_DESK_DATA_DIR = path.join(root, 'data');
process.env.CODEX_DESK_RUNTIME_DIR = path.join(root, 'runtime');
const { historyDirectory, retainTaskSessionHistory, prepareTaskSessionResume } = require('../src/task-session-history');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('retained rollout survives Bridge home removal and reconnect preserves its thread', () => {
  const home = path.join(root, 'old-home');
  const source = path.join(root, 'source-home');
  const rollout = path.join(home, 'sessions/2026/10/26/rollout-thread-id.jsonl');
  const history = '{"type":"session_meta","payload":{"id":"same-thread"}}\n{"type":"response_item","payload":{"text":"prior context"}}\n';
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(rollout, history);
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-private-key' }));
  fs.writeFileSync(path.join(source, '.credentials.json'), JSON.stringify({ connection: { access_token: 'fixture-mcp-token' } }));
  const config = 'model="fixture-model"\n[mcp_servers.connection]\nurl="https://example.invalid/mcp"\nhttp_headers_helper="headers-helper"\n';
  fs.writeFileSync(path.join(source, 'config.toml'), config);
  const runtime = { codexHome: home, sessionKey: 'single:old-task', threadId: 'same-thread' };
  assert.equal(retainTaskSessionHistory('old-task', runtime.sessionKey, runtime), 1);
  const saved = path.join(historyDirectory('old-task', runtime.sessionKey), '2026/10/26/rollout-thread-id.jsonl');
  assert.equal(fs.statSync(saved).ino, fs.statSync(rollout).ino);
  fs.rmSync(home, { recursive: true, force: true });
  prepareTaskSessionResume('old-task', runtime, { CODEX_SOURCE_HOME: source });
  assert.equal(runtime.threadId, 'same-thread');
  assert.equal(fs.readFileSync(rollout, 'utf8'), history);
  assert.equal(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'), fs.readFileSync(path.join(source, 'auth.json'), 'utf8'));
  assert.equal(fs.statSync(path.join(home, 'auth.json')).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(home, '.credentials.json'), 'utf8'), fs.readFileSync(path.join(source, '.credentials.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), config);
  assert.equal(fs.statSync(path.join(home, '.credentials.json')).mode & 0o777, 0o600);
  fs.appendFileSync(rollout, '{"type":"response_item","payload":{"text":"continued context"}}\n');
  assert(fs.readFileSync(saved, 'utf8').includes('continued context'));
});

test('previously missing history is reported without inventing a new conversation', () => {
  const runtime = { codexHome: path.join(root, 'missing-home'), sessionKey: 'single:missing-task', threadId: 'missing-thread' };
  assert.throws(() => prepareTaskSessionResume('missing-task', runtime), /history was previously removed/);
  assert.equal(fs.existsSync(runtime.codexHome), false);
});

test('legacy running servers retain the copied MCP configuration through their compatibility entry point', () => {
  const home = path.join(root, 'legacy-mcp-home');
  fs.mkdirSync(home);
  const configPath = path.join(home, 'config.toml');
  const config = '[mcp_servers.connection]\nurl="https://example.invalid/mcp"\nhttp_headers_helper="helper"\n';
  fs.writeFileSync(configPath, config);
  const invoked = spawnSync('python3', [path.join(__dirname, '../bin/task_global_mcp.py'),
    '--codex-home', home, '--source-home', path.join(root, 'unused-global')], { encoding: 'utf8' });
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.equal(fs.readFileSync(configPath, 'utf8'), config);
});

test('resuming an existing Task picks up a renewed global MCP login', () => {
  const home = path.join(root, 'renewed-home');
  const source = path.join(root, 'renewed-source');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  fs.mkdirSync(source);
  const credentials = path.join(source, '.credentials.json');
  const runtime = { codexHome: home, sessionKey: 'single:renewed-task', threadId: 'retained-thread' };
  fs.writeFileSync(credentials, '{"connection":{"access_token":"first-login"}}');
  prepareTaskSessionResume('renewed-task', runtime, { CODEX_SOURCE_HOME: source });
  fs.writeFileSync(credentials, '{"connection":{"access_token":"renewed-login"}}');
  prepareTaskSessionResume('renewed-task', runtime, { CODEX_SOURCE_HOME: source });
  assert.equal(fs.readFileSync(path.join(home, '.credentials.json'), 'utf8'), fs.readFileSync(credentials, 'utf8'));
  assert.equal(fs.statSync(path.join(home, '.credentials.json')).mode & 0o777, 0o600);
  assert.equal(runtime.threadId, 'retained-thread');
});

test('interactive resume restores Skills after an interrupted managed publication', () => {
  const home = path.join(root, 'interrupted-skills-home');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  const previous = path.join(home, '.skills-previous/business-test');
  fs.mkdirSync(previous, { recursive: true });
  fs.writeFileSync(path.join(previous, 'SKILL.md'), 'retained frozen Skill');
  const runtime = { codexHome: home, sessionKey: 'single:interrupted-skills', threadId: 'same-thread' };
  prepareTaskSessionResume('interrupted-skills', runtime, {});
  assert.equal(fs.readFileSync(path.join(home, 'skills/business-test/SKILL.md'), 'utf8'), 'retained frozen Skill');
  assert.equal(fs.existsSync(path.join(home, '.skills-previous')), false);
  assert.equal(runtime.threadId, 'same-thread');
});

test('interactive resume keeps an already published Skill mount and rejects linked recovery paths', () => {
  const home = path.join(root, 'published-skills-home');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  for (const directory of ['skills', '.skills-previous']) {
    fs.mkdirSync(path.join(home, directory));
    fs.writeFileSync(path.join(home, directory, 'SKILL.md'), directory);
  }
  const runtime = { codexHome: home, sessionKey: 'single:published-skills', threadId: 'same-thread' };
  prepareTaskSessionResume('published-skills', runtime, {});
  assert.equal(fs.readFileSync(path.join(home, 'skills/SKILL.md'), 'utf8'), 'skills');
  const outside = path.join(root, 'outside-skills');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside Skill data');
  fs.rmSync(path.join(home, '.skills-previous'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, '.skills-previous'));
  assert.throws(() => prepareTaskSessionResume('published-skills', runtime, {}), /Skill mount is not a regular directory/);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside Skill data');
});
