require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync('/tmp/default-task-workspace-');
const project = path.join(root, 'project');
fs.mkdirSync(project);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: `${path.resolve(__dirname, '../..')}${path.delimiter}${root}`,
  CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'), SOURCE_CODEX_HOME: path.join(root, 'home'),
  WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { taskSessionPaths } = require('../src/task-session-workspace');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

test('default creation allocates a small owned directory and preserves create-and-run replay', () => {
  const data = { name: 'Default Task', objective: 'Start without copying the home directory' };
  const first = store.createAndQueueSession('default-created', data, '', 'default-create-confirmation').session;
  assert.equal(first.workspaceMode, 'shared');
  assert.equal(first.workingDir, taskSessionPaths(first.id).agent);
  assert.equal(first.sessionRoot, taskSessionPaths(first.id).root);
  const replay = store.createAndQueueSession(first.id, data, '', 'default-create-confirmation').session;
  assert.equal(replay.persistentSessionKey, first.persistentSessionKey);
  assert.equal(getDatabase().prepare('SELECT COUNT(*) n FROM commands WHERE task_id=?').get(first.id).n, 1);
  const checked = spawnSync('python3', ['-c', [
    'import importlib.util,sys',
    'from pathlib import Path',
    'spec=importlib.util.spec_from_file_location("runner",sys.argv[1])',
    'module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)',
    'module.validate_workspace_source(Path(sys.argv[2]), Path(sys.argv[3]))',
  ].join('\n'), path.resolve(__dirname, '../bin/bridge-stream-runner.py'), first.workingDir, path.join(root, 'runtime/bridge')],
  { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(store.exportConfigBundle().sessions.find(task => task.id === first.id).workingDir, '.');
});

test('owned default workspaces are retained while idle and cleaned when the Task is deleted', async () => {
  const task = store.saveSession('default-deleted', { name: 'Default deletion', objective: 'Keep ownership of the small directory' });
  const updated = store.saveSession(task.id, { notes: 'Updated without changing the working directory' });
  assert.equal(updated.sessionRoot, task.sessionRoot);
  assert.equal(updated.workingDir, task.workingDir);
  assert.equal(await store.deleteSessionAsync(task.id, { expectedTaskCreatedAt: task.createdAt }), true);
  assert.equal(fs.existsSync(task.sessionRoot), false);
});

test('explicit project directories remain shared and unsafe explicit sources fail before queueing', () => {
  const task = store.saveSession('explicit-project', { name: 'Project', objective: 'Use the selected project', workingDir: project });
  assert.equal(task.workingDir, project);
  assert.equal(task.sessionRoot, '');
  assert.throws(() => store.saveSession('unsafe-explicit', { name: 'Unsafe', objective: 'Must reject before accepting',
    workingDir: path.resolve(__dirname, '../..') }), error => error.statusCode === 400 && error.code === 'UNSAFE_TASK_SOURCE');
  assert.equal(store.getSession('unsafe-explicit'), null);
});

test('legacy default workspaces allow metadata edits while unsafe starts remain blocked', () => {
  const task = store.saveSession('legacy-default-edit', { name: 'Legacy', objective: 'Keep existing session metadata editable', workingDir: project });
  getDatabase().prepare("UPDATE tasks SET working_dir='.',persistent_session_key='legacy-session' WHERE id=?").run(task.id);
  const edited = store.saveSession(task.id, { notes: 'Updated notes', tags: ['change:review'], enabled: false });
  assert.equal(edited.notes, 'Updated notes');
  assert.equal(edited.enabled, false);
  assert.deepEqual(edited.tags, ['change:review']);
  assert.equal(edited.workingDir, '.');
  assert.equal(edited.persistentSessionKey, 'legacy-session', '普通编辑不能迁移已有 CLI 会话');
  store.saveSession(task.id, { enabled: true, workingDir: '.' });
  assert.throws(() => store.queueSessionRun(task.id, '', 'legacy-unsafe-run'),
    error => error.code === 'UNSAFE_TASK_SOURCE', '保留历史配置不能允许复制不安全目录');
  assert.throws(() => store.saveSession(task.id, { workingDir: path.resolve(__dirname, '../..') }),
    error => error.code === 'UNSAFE_TASK_SOURCE', '显式切换至不安全目录仍须拒绝');
});

test('changing a default workspace preserves ownership of its earlier directory and later registered outputs', async () => {
  const task = store.saveSession('moved-default', { name: 'Moved default', objective: 'Retain owned files across edits' });
  fs.writeFileSync(path.join(task.sessionRoot, 'task', 'old-evidence.log'), 'old owned evidence');
  const edited = store.saveSession(task.id, { workingDir: project });
  assert.equal(edited.sessionRoot, task.sessionRoot);
  const directory = path.join(project, 'task', task.id);
  fs.mkdirSync(directory, { recursive: true });
  const evidence = path.join(directory, 'registered.log'), unknown = path.join(directory, 'keep.log');
  fs.writeFileSync(evidence, 'registered evidence'); fs.writeFileSync(unknown, 'unknown owner');
  getDatabase().prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,
    skill_id,skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,1,?,2,'fixture',1,?,'workflow-progress','succeeded',?,?,?,?)`)
    .run(task.id, task.id, task.id, task.id, 'a'.repeat(64), task.id, task.id,
      JSON.stringify({ artifacts: [{ key: 'evidence', kind: 'text', path: evidence }] }), new Date().toISOString());
  assert.equal(store.exportConfigBundle().sessions.find(value => value.id === task.id).workingDir, project);
  await store.deleteSessionAsync(task.id, { expectedTaskCreatedAt: task.createdAt });
  assert.equal(fs.existsSync(task.sessionRoot), false);
  assert.equal(fs.existsSync(evidence), false);
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'unknown owner');
});
