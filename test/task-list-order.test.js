require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-list-order-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'source'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { taskCursor } = require('../public/task-order');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

store.saveSession('template', { name: 'Seed', objective: '排序验证', workingDir: workspace, project: 'fixture' });
const db = getDatabase();
const template = db.prepare('SELECT * FROM tasks WHERE id=?').get('template');
const columns = Object.keys(template);
const insert = db.prepare(`INSERT INTO tasks (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
function seed(project, rows) {
  db.transaction(() => {
    for (const row of rows) {
      const value = { ...template, created_at: '2030-01-01T00:00:00.000Z', project, ...row };
      insert.run(...columns.map(column => value[column]));
    }
  })();
}
function link(cycle, taskId, sequence) {
  db.prepare(`INSERT INTO task_series_runs
    (id, release_cycle_id, task_id, scheduled_for, trigger_type, run_sequence, status, created_at)
    VALUES (?, ?, ?, ?, 'manual', ?, 'created', ?)`).run(`run-${taskId}`, cycle.id, taskId, template.created_at, sequence, template.created_at);
}
function cycle(id, project, releaseKey, name = releaseKey) {
  return store.createReleaseCycle({ id, project, releaseKey, name,
    taskTemplate: { name, objective: '排序验证', workingDir: workspace, workspaceMode: 'shared' } });
}

test('semantic version ordering is global before either offset or cursor pagination', () => {
  const project = 'version-boundaries';
  const ids = Array.from({ length: 205 }, (_, index) => `version-${String(index).padStart(3, '0')}`);
  seed(project, ids.map((id, index) => ({ id, tags_json: JSON.stringify([`version:${index}.0.0`]) })));
  const expected = [...ids].reverse();
  const first = store.listSessions({ project, limit: 100 });
  const second = store.listSessions({ project, limit: 100, cursor: taskCursor(first.at(-1)) });
  const third = store.listSessions({ project, limit: 100, cursor: taskCursor(second.at(-1)) });
  assert.deepEqual([...first, ...second, ...third].map(task => task.id), expected);
  assert.deepEqual(store.listSessions({ project, limit: 100, offset: 100 }).map(task => task.id), expected.slice(100, 200));
});

test('version tags, linked cycle metadata and names use the same priority across page boundaries', () => {
  const project = 'version-sources';
  const release = cycle('version-source-cycle', project, 'v8.0.0');
  seed(project, [
    { id: 'tagged-low', name: 'v99.0.0', tags_json: '["version:1.0.0"]' },
    { id: 'linked', name: 'v100.0.0' },
    { id: 'name-high', name: 'v9.0.0' },
    { id: 'unversioned', name: '无版本' },
  ]);
  link(release, 'linked', 1);
  const found = [];
  let cursor = '';
  for (let index = 0; index < 4; index++) {
    const page = store.listSessions({ project, limit: 1, cursor });
    found.push(page[0].id);
    cursor = taskCursor(page[0]);
  }
  assert.deepEqual(found, ['name-high', 'linked', 'tagged-low', 'unversioned']);
});

test('inserts and deletion of the cursor Task do not shift the next page', () => {
  const project = 'moving-list';
  seed(project, ['a', 'b', 'c', 'd'].map(suffix => ({ id: `moving-${suffix}`, name: 'v1.0.0' })));
  const first = store.listSessions({ project, limit: 2 });
  const cursor = taskCursor(first.at(-1));
  seed(project, [{ id: 'moving-new', created_at: '2031-01-01T00:00:00.000Z' },
    { id: 'moving-new-tie', tags_json: '["version:9.0.0"]' }]);
  db.prepare('DELETE FROM tasks WHERE id=?').run(first.at(-1).id);
  assert.deepEqual(store.listSessions({ project, limit: 2, cursor }).map(task => task.id), ['moving-c', 'moving-d']);
  assert.equal(store.listSessions({ project, limit: 1 })[0].id, 'moving-new');
  for (const value of ['invalid', '{}', '[null,0,0,0,"id"]', '["2030-01-01T00:00:00Z",-2,0,0,"id"]']) {
    assert.throws(() => store.listSessions({ project, cursor: value }), error => error.statusCode === 400);
  }
  assert.throws(() => store.listSessions({ project, cursor, offset: 1 }), error => error.statusCode === 400);
});

test('business cycle catalog includes older pages and full current counts in a stable order', () => {
  const project = 'cycle-catalog';
  const recent = cycle('catalog-recent', project, 'v2.0.0', '最近周期');
  const older = cycle('catalog-older', project, 'v1.0.0', '较早周期');
  const ids = Array.from({ length: 101 }, (_, index) => `catalog-task-${index}`);
  seed(project, ids.map(id => ({ id })));
  seed(project, [{ id: 'catalog-old-feature', test_type: 'feature', created_at: '2029-01-01T00:00:00.000Z' },
    { id: 'catalog-completed', test_type: 'feature', status: 'completed' }]);
  ids.forEach((id, index) => link(recent, id, index + 1));
  link(older, 'catalog-old-feature', 1);
  link(older, 'catalog-completed', 2);
  assert.ok(store.listSessions({ project, view: 'current', limit: 100 }).every(task => task.releaseCycleId === recent.id));
  const catalog = store.taskCatalog();
  const cycles = catalog.releaseCycles.filter(item => item.project === project);
  assert.deepEqual(cycles.map(item => [item.id, item.current, item.feature, item.regression]),
    [[recent.id, 101, 0, 101], [older.id, 1, 1, 0]]);
  assert.equal(cycles[1].name, '较早周期');
  assert.equal(catalog.businesses.find(item => item.project === project).cycles, cycles.length);
});

test('business names have a fixed ascending order regardless of server locale', () => {
  const projects = ['qa/callcenter', 'QA/CallCenter', '中文业务', 'CloudRecord', 'cloudRecord'];
  projects.forEach((project, index) => seed(project, [{ id: `business-name-${index}` }]));
  assert.deepEqual(store.taskCatalog().projects.filter(project => projects.includes(project)),
    ['CloudRecord', 'QA/CallCenter', 'cloudRecord', 'qa/callcenter', '中文业务']);
});
