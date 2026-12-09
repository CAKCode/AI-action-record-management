require('./fixtures/isolated-platform-env.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { serviceAccount, removeFixtureTree } = require('./fixtures/service-account.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-session-runtime-'));
const runner = path.resolve(__dirname, '../bin/bridge-stream-runner.py');
test.after(() => removeFixtureTree(root));

function fixture(name) {
  const directory = path.join(root, name);
  const source = path.join(directory, 'project');
  const sourceHome = path.join(directory, 'source-home');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(sourceHome);
  fs.writeFileSync(path.join(source, 'original.txt'), 'source content');
  return { directory, source, sourceHome, runtime: path.join(directory, 'runtime'),
    chatfiles: path.join(directory, 'chatfiles') };
}

function prepare(f, environment = {}, processOptions = {}) {
  return spawnSync('python3', [runner, '--bot-id', 'test-bot', '--bot-name', 'Task runtime test',
    '--runtime-root', f.runtime, '--source-dir', f.source, '--chatfile-root', f.chatfiles,
    '--chat-key', 'single:test-task', '--message', 'Execute the original Task.', '--dry-run'], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', CODEX_SOURCE_HOME: f.sourceHome,
      CODEX_TASK_SKILL_SNAPSHOT: '', CODEX_TASK_BRIDGE_ROOT: path.join(f.directory, 'missing-bridge'),
      ...environment },
    ...processOptions,
  });
}

function successful(f, environment) {
  const result = prepare(f, environment);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function recordFile(f, prepared) { return path.join(f.runtime, 'sessions', `${prepared.sessionId}.json`); }
function home(f, prepared) { return path.join(f.runtime, '.bridge-codex-home/sessions', prepared.sessionId); }

test('a Task prepares successfully with Bridge missing and with incompatible Bridge modules', () => {
  const f = fixture('bridge-isolation');
  const first = successful(f);
  assert.equal(fs.readFileSync(path.join(first.cwd, 'original.txt'), 'utf8'), 'source content');
  assert.match(first.prompt, /^\[TaskContext\]/);
  assert.doesNotMatch(first.prompt, /BridgeContext|localSend|localSchedule|WeCom/);
  const bridge = path.join(f.directory, 'bridge');
  const packageDir = path.join(bridge, 'workspace_bridge');
  const touched = path.join(f.directory, 'bridge-imported');
  fs.mkdirSync(packageDir, { recursive: true });
  const poison = `from pathlib import Path\nPath(${JSON.stringify(touched)}).touch()\nraise RuntimeError('Bridge is incompatible')\n`;
  for (const name of ['__init__', 'runtime', 'runner', 'prompting']) fs.writeFileSync(path.join(packageDir, `${name}.py`), poison);
  const second = successful(f, { CODEX_TASK_BRIDGE_ROOT: bridge, PYTHONPATH: bridge,
    CODEX_COMMAND: 'unavailable-bridge-command', WECOM_BRIDGE_AGENT_COMMAND: 'unavailable-bridge-command' });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.cwd, first.cwd);
  assert.equal(fs.existsSync(touched), false, 'Task must not execute Bridge module code');
});

test('existing Session identity, Codex thread, workspace edits and retained history survive preparation', () => {
  const f = fixture('resume');
  const first = successful(f);
  const record = JSON.parse(fs.readFileSync(recordFile(f, first), 'utf8'));
  record.threadId = 'existing-codex-thread';
  record.recentChat = [{ role: 'user', text: 'Keep previous work' }];
  fs.writeFileSync(recordFile(f, first), JSON.stringify(record));
  fs.writeFileSync(path.join(first.cwd, 'original.txt'), 'Task edits');
  const sessions = path.join(home(f, first), 'sessions');
  fs.mkdirSync(sessions);
  fs.writeFileSync(path.join(sessions, 'retained.jsonl'), 'existing rollout');
  const second = successful(f);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.cwd, first.cwd);
  assert.equal(fs.readFileSync(path.join(second.cwd, 'original.txt'), 'utf8'), 'Task edits');
  const resumed = JSON.parse(fs.readFileSync(recordFile(f, second), 'utf8'));
  assert.equal(resumed.threadId, record.threadId);
  assert.equal(resumed.createdAt, record.createdAt);
  assert.deepEqual(resumed.recentChat, record.recentChat);
  assert.equal(fs.readFileSync(path.join(sessions, 'retained.jsonl'), 'utf8'), 'existing rollout');
});

test('new runtime records remain readable by the platform inventory and cleanup implementation', () => {
  const f = fixture('inventory');
  const prepared = successful(f);
  const { stableBridgeSessionId, resolveBridgeSessionRuntime } = require('../src/bridge-runtime-cleanup');
  assert.equal(prepared.sessionId, stableBridgeSessionId('single:test-task', f.source, 'test-bot'));
  const resolved = resolveBridgeSessionRuntime('single:test-task', {
    runtimeRoot: f.runtime, chatfileRoot: f.chatfiles, botId: 'test-bot',
  });
  assert.equal(resolved.sessionId, prepared.sessionId);
  assert.equal(resolved.cwdDir, prepared.cwd);
  assert.equal(resolved.codexHome, home(f, prepared));
});

test('frozen Task Skills take precedence over mutable host and workspace Skills', () => {
  const f = fixture('frozen-skills');
  const snapshot = path.join(f.directory, 'snapshot');
  const frozenSkill = path.join(snapshot, 'business-test');
  const globalSkill = path.join(f.sourceHome, 'skills/business-test');
  const extraSkill = path.join(f.sourceHome, 'skills/host-only');
  for (const skill of [frozenSkill, globalSkill, extraSkill]) fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(frozenSkill, 'SKILL.md'), 'frozen Skill');
  fs.writeFileSync(path.join(globalSkill, 'SKILL.md'), 'mutable host Skill');
  fs.writeFileSync(path.join(extraSkill, 'SKILL.md'), 'host-only Skill');
  fs.writeFileSync(path.join(snapshot, 'manifest.json'), '{}');
  const prepared = successful(f, { CODEX_TASK_SKILL_SNAPSHOT: snapshot });
  assert.deepEqual(prepared.effectiveSkills, ['business-test']);
  const mounted = path.join(home(f, prepared), 'skills/business-test/SKILL.md');
  assert.equal(fs.readFileSync(mounted, 'utf8'), 'frozen Skill');
  fs.writeFileSync(path.join(globalSkill, 'SKILL.md'), 'host changed later');
  successful(f, { CODEX_TASK_SKILL_SNAPSHOT: snapshot });
  assert.equal(fs.readFileSync(mounted, 'utf8'), 'frozen Skill');
  const rejected = prepare(f, { CODEX_TASK_SKILL_SNAPSHOT: path.join(f.directory, 'missing-snapshot') });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Task Skill snapshot is not available/);
  assert.equal(fs.readFileSync(mounted, 'utf8'), 'frozen Skill', 'failed preparation must preserve the mounted snapshot');
});

test('isolated Codex credentials refresh privately without removing session resume files', () => {
  const f = fixture('credentials');
  fs.writeFileSync(path.join(f.sourceHome, 'auth.json'), 'test-account');
  fs.writeFileSync(path.join(f.sourceHome, '.credentials.json'), 'test-mcp-login');
  fs.writeFileSync(path.join(f.sourceHome, 'config.toml'), 'model = "test-model"\n');
  const prepared = successful(f);
  const target = home(f, prepared);
  for (const name of ['auth.json', '.credentials.json', 'config.toml']) {
    assert.equal(fs.readFileSync(path.join(target, name), 'utf8'), fs.readFileSync(path.join(f.sourceHome, name), 'utf8'));
    assert.equal(fs.statSync(path.join(target, name)).mode & 0o777, 0o600);
  }
  for (const directory of [target, prepared.cwd, prepared.chatfileDir, f.runtime]) {
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  }
  fs.writeFileSync(path.join(f.sourceHome, '.credentials.json'), 'refreshed-test-login');
  successful(f);
  assert.equal(fs.readFileSync(path.join(target, '.credentials.json'), 'utf8'), 'refreshed-test-login');
});

test('malformed or foreign Session records fail without replacing history', () => {
  for (const kind of ['malformed', 'foreign']) {
    const f = fixture(`record-${kind}`);
    const prepared = successful(f);
    const file = recordFile(f, prepared);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const content = kind === 'malformed' ? 'invalid JSON' : JSON.stringify({ ...record, chatKey: 'single:another-task' });
    fs.writeFileSync(file, content);
    assert.notEqual(prepare(f).status, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
});

test('linked runtime paths are rejected without changing the linked target', () => {
  const f = fixture('linked-runtime');
  const outside = path.join(f.directory, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside data');
  fs.symlinkSync(outside, f.runtime);
  assert.notEqual(prepare(f).status, 0);
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside data');
});

test('a non-root service can continue a Task with the actual read-only Skill snapshot permissions', () => {
  const f = fixture('read-only-skills');
  const snapshot = path.join(f.directory, 'snapshot');
  const skill = path.join(snapshot, 'business-test');
  fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), 'frozen Skill', { mode: 0o400 });
  fs.writeFileSync(path.join(skill, 'scripts/run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o500 });
  for (const directory of [path.join(skill, 'scripts'), skill, snapshot]) fs.chmodSync(directory, 0o500);
  fs.chmodSync(root, 0o711);
  const owner = serviceAccount(f.directory);
  const first = prepare(f, { CODEX_TASK_SKILL_SNAPSHOT: snapshot }, owner);
  assert.equal(first.status, 0, first.stderr);
  const second = prepare(f, { CODEX_TASK_SKILL_SNAPSHOT: snapshot }, owner);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).sessionId, JSON.parse(first.stdout).sessionId);
  assert.equal(fs.statSync(path.join(skill, 'SKILL.md')).mode & 0o777, 0o400);
  assert.equal(fs.statSync(path.join(skill, 'scripts')).mode & 0o777, 0o500);
});

test('a Skill copy failure preserves the entire previous mount and Session record', () => {
  const f = fixture('failed-skill-copy');
  const old = path.join(f.sourceHome, 'skills/old-skill');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'SKILL.md'), 'previous Skill');
  fs.chmodSync(root, 0o711);
  let owner = serviceAccount(f.directory);
  const first = prepare(f, {}, owner);
  assert.equal(first.status, 0, first.stderr);
  const prepared = JSON.parse(first.stdout);
  const record = fs.readFileSync(recordFile(f, prepared), 'utf8');
  const snapshot = path.join(f.directory, 'snapshot');
  const broken = path.join(snapshot, 'new-skill');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, 'SKILL.md'), 'new Skill');
  fs.writeFileSync(path.join(broken, 'unreadable.txt'), 'cannot copy this asset', { mode: 0o000 });
  owner = serviceAccount(f.directory);
  const rejected = prepare(f, { CODEX_TASK_SKILL_SNAPSHOT: snapshot }, owner);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Permission denied/);
  assert.equal(fs.readFileSync(path.join(home(f, prepared), 'skills/old-skill/SKILL.md'), 'utf8'), 'previous Skill');
  assert.deepEqual(fs.readdirSync(path.join(home(f, prepared), 'skills')), ['old-skill']);
  assert.equal(fs.readFileSync(recordFile(f, prepared), 'utf8'), record);
  fs.chmodSync(path.join(broken, 'unreadable.txt'), 0o400);
  const recovered = prepare(f, { CODEX_TASK_SKILL_SNAPSHOT: snapshot }, owner);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).sessionId, prepared.sessionId);
  assert.deepEqual(fs.readdirSync(path.join(home(f, prepared), 'skills')), ['new-skill']);
  assert.equal(fs.readFileSync(path.join(home(f, prepared), 'skills/new-skill/SKILL.md'), 'utf8'), 'new Skill');
});

test('interrupted Skill publication restores the previous mount and removes only owned staged entries', () => {
  const f = fixture('interrupted-skills');
  const skill = path.join(f.sourceHome, 'skills/retained');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), 'retained Skill');
  fs.chmodSync(root, 0o711);
  let owner = serviceAccount(f.directory);
  const first = prepare(f, {}, owner);
  assert.equal(first.status, 0, first.stderr);
  const prepared = JSON.parse(first.stdout);
  const codexHome = home(f, prepared);
  fs.renameSync(path.join(codexHome, 'skills'), path.join(codexHome, '.skills-previous'));
  const orphan = path.join(codexHome, '.skills-staging-interrupted');
  const outside = path.join(f.directory, 'outside');
  fs.mkdirSync(orphan);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside data', { mode: 0o400 });
  fs.symlinkSync(outside, path.join(orphan, 'outside-link'));
  fs.symlinkSync(path.join(outside, 'missing'), path.join(orphan, 'broken-link'));
  fs.chmodSync(orphan, 0o500);
  fs.chmodSync(outside, 0o500);
  const snapshot = path.join(f.directory, 'snapshot');
  const broken = path.join(snapshot, 'new-skill');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, 'SKILL.md'), 'inaccessible Skill', { mode: 0o000 });
  owner = serviceAccount(f.directory);
  const rejected = prepare(f, { CODEX_TASK_SKILL_SNAPSHOT: snapshot }, owner);
  assert.notEqual(rejected.status, 0);
  assert.equal(fs.readFileSync(path.join(codexHome, 'skills/retained/SKILL.md'), 'utf8'), 'retained Skill');
  assert.equal(fs.existsSync(path.join(codexHome, '.skills-previous')), false);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside data');
  assert.equal(fs.statSync(outside).mode & 0o777, 0o500);
  assert.equal(fs.statSync(path.join(outside, 'keep.txt')).mode & 0o777, 0o400);
});
