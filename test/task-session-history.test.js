const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  fs.writeFileSync(path.join(source, 'config.toml'), 'model="fixture-model"\n');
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
  assert.equal(fs.statSync(path.join(home, '.credentials.json')).mode & 0o777, 0o600);
  fs.appendFileSync(rollout, '{"type":"response_item","payload":{"text":"continued context"}}\n');
  assert(fs.readFileSync(saved, 'utf8').includes('continued context'));
});

test('previously missing history is reported without inventing a new conversation', () => {
  const runtime = { codexHome: path.join(root, 'missing-home'), sessionKey: 'single:missing-task', threadId: 'missing-thread' };
  assert.throws(() => prepareTaskSessionResume('missing-task', runtime), /history was previously removed/);
  assert.equal(fs.existsSync(runtime.codexHome), false);
});

test('Kubernetes history retains independent bytes and restores them after Pod loss', t => {
  const previous = process.env.CODEX_SESSION_POD_BACKEND;
  process.env.CODEX_SESSION_POD_BACKEND = 'kubernetes';
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_SESSION_POD_BACKEND;
    else process.env.CODEX_SESSION_POD_BACKEND = previous;
  });
  const runtime = { codexHome: path.join(root, 'pod-home'), sessionKey: 'pod-key', threadId: 'thread' };
  const live = path.join(runtime.codexHome, 'sessions', 'rollout-thread.jsonl');
  const copy = path.join(historyDirectory('pod-task', runtime.sessionKey), 'rollout-thread.jsonl');
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.writeFileSync(live, '{"text":"first turn"}\n');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.linkSync(live, copy); // Upgrade a retained link written by the old version.
  assert.equal(retainTaskSessionHistory('pod-task', runtime.sessionKey, runtime), 1);
  assert.notEqual(fs.statSync(live).ino, fs.statSync(copy).ino);
  fs.appendFileSync(live, '{"text":"second turn"}\n');
  assert.equal(fs.readFileSync(copy, 'utf8'), '{"text":"first turn"}\n');
  retainTaskSessionHistory('pod-task', runtime.sessionKey, runtime);
  fs.rmSync(runtime.codexHome, { recursive: true });
  prepareTaskSessionResume('pod-task', runtime, {});
  assert.equal(fs.readFileSync(live, 'utf8'), '{"text":"first turn"}\n{"text":"second turn"}\n');
  assert.notEqual(fs.statSync(live).ino, fs.statSync(copy).ino);
});

test('reconnect repairs equal-length forks from the checksum and preserves the conflicting bytes', t => {
  const previous = process.env.CODEX_SESSION_POD_BACKEND;
  process.env.CODEX_SESSION_POD_BACKEND = 'kubernetes';
  t.after(() => { if (previous === undefined) delete process.env.CODEX_SESSION_POD_BACKEND; else process.env.CODEX_SESSION_POD_BACKEND = previous; });
  const runtime = { codexHome: path.join(root, 'fork-home'), sessionKey: 'fork-key', threadId: 'thread' };
  const dir = path.join(runtime.codexHome, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-thread.jsonl');
  fs.writeFileSync(file, '{"text":"original"}\n');
  retainTaskSessionHistory('fork-task', runtime.sessionKey, runtime);
  const backup = path.join(historyDirectory('fork-task', runtime.sessionKey), path.basename(file));
  fs.writeFileSync(file, '{"text":"modified"}\n');
  assert.throws(() => retainTaskSessionHistory('fork-task', runtime.sessionKey, runtime), /diverged/);
  prepareTaskSessionResume('fork-task', runtime, {});
  assert.equal(fs.readFileSync(file, 'utf8'), '{"text":"original"}\n');
  assert.equal(fs.readFileSync(backup, 'utf8'), '{"text":"original"}\n');
  const conflict = fs.readdirSync(dir).find(name => name.includes('.conflict-'));
  assert.equal(fs.readFileSync(path.join(dir, conflict), 'utf8'), '{"text":"modified"}\n');
  fs.writeFileSync(backup, '{"text":"corrupt!"}\n');
  assert.throws(() => prepareTaskSessionResume('fork-task', runtime, {}), /checksum mismatch/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"text":"original"}\n');
});

test('a torn JSONL tail never replaces verified history and complete new records survive resume', t => {
  const previous = process.env.CODEX_SESSION_POD_BACKEND;
  process.env.CODEX_SESSION_POD_BACKEND = 'kubernetes';
  t.after(() => { if (previous === undefined) delete process.env.CODEX_SESSION_POD_BACKEND; else process.env.CODEX_SESSION_POD_BACKEND = previous; });
  const runtime = { codexHome: path.join(root, 'partial-home'), sessionKey: 'partial-key', threadId: 'thread' };
  const dir = path.join(runtime.codexHome, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-thread.jsonl');
  const backup = path.join(historyDirectory('partial-task', runtime.sessionKey), path.basename(file));
  const first = '{"type":"session_meta"}\n';
  const valid = first + JSON.stringify({text:'汉'.repeat(90000)}) + '\r\n';
  const torn = '{"type":"response_';
  fs.writeFileSync(file, first);
  retainTaskSessionHistory('partial-task', runtime.sessionKey, runtime);
  fs.writeFileSync(file, valid+torn);
  retainTaskSessionHistory('partial-task', runtime.sessionKey, runtime);
  assert.equal(fs.readFileSync(backup, 'utf8'), valid);
  assert.equal(fs.readFileSync(file,'utf8'), valid+torn);
  const preserved = fs.readdirSync(path.dirname(backup)).find(n=>n.includes('.conflict-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(backup),preserved),'utf8'),valid+torn);
  prepareTaskSessionResume('partial-task', runtime, {});
  assert.equal(fs.readFileSync(file,'utf8'),valid);
  // Previously checksummed backups written by an older release must also recover.
  fs.writeFileSync(backup,valid+torn);
  const hash=require('node:crypto').createHash('sha256').update(valid+torn).digest('hex');
  fs.writeFileSync(backup+'.sha256',JSON.stringify([{bytes:Buffer.byteLength(valid+torn),hash}]));
  fs.unlinkSync(file);
  prepareTaskSessionResume('partial-task',runtime,{});
  assert.equal(fs.readFileSync(file,'utf8'), valid);
  assert.equal(fs.readFileSync(backup,'utf8'), valid);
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
