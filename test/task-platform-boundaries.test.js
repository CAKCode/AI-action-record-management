require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-platform-boundaries-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
  BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

function sharedClone(id, reference) {
  const owner = store.saveSession(id, { name: id, objective: 'Preserve shared evidence', workingDir: workspace, workspaceMode: 'session-clone' });
  const directory = path.join(owner.sessionRoot, 'task', 'run', 'videos');
  fs.mkdirSync(directory, { recursive: true });
  const evidence = path.join(directory, 'evidence.log');
  fs.writeFileSync(evidence, 'shared evidence');
  let cwd = directory;
  if (reference === 'alias') {
    cwd = path.join(workspace, id + '-alias');
    fs.symlinkSync(directory, cwd);
  }
  const reader = store.saveSession(id + '-reader', { name: 'Reader', objective: 'Read shared evidence', workingDir: reference === 'log' ? workspace : cwd });
  if (reference === 'log') {
    const execution = store.registerExternalAttempt({ taskId: reader.id, pid: 999999987, workingDirectory: owner.sessionRoot, logPath: evidence });
    const db = getDatabase();
    db.prepare("UPDATE external_attempts SET status='succeeded' WHERE id=?").run(execution.id);
    db.prepare("UPDATE scheduled_jobs SET status='cancelled' WHERE task_id=?").run(reader.id);
  }
  return { owner, reader, directory, evidence };
}

test('an edit bound to a deleted Task cannot create a replacement', () => {
  const task = store.saveSession('edit-deleted', { name: 'Original', objective: 'Edit race', workingDir: workspace });
  store.deleteSession(task.id);
  assert.throws(() => store.saveSession(task.id, { name: 'Stale edit', objective: 'Edit race', workingDir: workspace }, {
    updateOnly: true, expectedTaskCreatedAt: task.createdAt,
  }), error => error.statusCode === 404);
  assert.equal(store.getSession(task.id), null);
});

test('copied creation metadata cannot reuse a deleted Task identity', () => {
  const original = store.saveSession('copied-identity', { name: 'Original', objective: 'Identity', workingDir: workspace });
  store.deleteSession(original.id);
  const replacement = store.saveSession(original.id, { ...original, name: 'Replacement' });
  assert.notEqual(replacement.createdAt, original.createdAt);
  assert.notEqual(replacement.generationId, original.generationId);
  for (const operation of [() => store.saveSession(original.id, { name: 'Stale edit' }, {
    updateOnly: true, expectedTaskCreatedAt: original.createdAt,
  }), () => store.deleteSession(original.id, { expectedTaskCreatedAt: original.createdAt })]) {
    assert.throws(operation, error => error.statusCode === 409);
  }
  assert.equal(store.getSession(original.id).name, 'Replacement');
  assert.throws(() => store.deleteSession(original.id, { expectedTaskCreatedAt: replacement.createdAt,
    expectedTaskGeneration: original.generationId }), error => error.statusCode === 409);
});

test('generation identity survives frozen clocks and reopening the database', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const original = store.saveSession('frozen-clock', { name: 'Original', objective: 'Identity', workingDir: workspace });
  store.deleteSession(original.id); closeDatabase();
  const replacement = store.saveSession(original.id, { ...original, name: 'Replacement' });
  assert.notEqual(replacement.generationId, original.generationId);
  assert.ok(replacement.createdAt > original.createdAt);
  closeDatabase();
  assert.equal(store.getSession(original.id).generationId, replacement.generationId);
});

test('legacy Task migration supplies a stable generation without changing its creation time', () => {
  const task = store.saveSession('legacy-generation', { name: 'Legacy', objective: 'Migration', workingDir: workspace });
  getDatabase().prepare("UPDATE tasks SET generation_id='',created_at='2001-01-01T00:00:00.000Z' WHERE id=?").run(task.id);
  closeDatabase();
  const migrated = store.getSession(task.id);
  assert.match(migrated.generationId, /^[a-f0-9-]{36}$/);
  assert.equal(migrated.createdAt, '2001-01-01T00:00:00.000Z');
  closeDatabase(); assert.equal(store.getSession(task.id).generationId, migrated.generationId);
});

test('cleanup consumes each manifest block once instead of rescanning prior batches', () => {
  const task = store.saveSession('linear-cleanup', { name: 'Linear cleanup', objective: 'Bounded IO', workingDir: workspace, workspaceMode: 'session-clone' });
  for (let index = 0; index < 2000; index++) fs.writeFileSync(path.join(task.sessionRoot, `file-${index}.log`), 'evidence');
  const opened = new Set();
  const original = { open: fs.openSync, read: fs.readSync, close: fs.closeSync };
  let readBytes = 0, manifestBytes = 0;
  fs.openSync = function (file, ...args) {
    const fd = original.open(file, ...args);
    if (String(file).endsWith('/files.ndjson') && args[0] !== 'wx') { opened.add(fd); manifestBytes = Math.max(manifestBytes, Number(fs.fstatSync(fd).size)); }
    return fd;
  };
  fs.readSync = function (fd, ...args) { const count = original.read(fd, ...args); if (opened.has(fd)) readBytes += count; return count; };
  fs.closeSync = function (fd, ...args) { opened.delete(fd); return original.close(fd, ...args); };
  try {
    store.deleteSession(task.id);
    for (let pass = 0; pass < 50 && store.listTaskFileCleanups(task.id).length; pass++) store.processTaskFileCleanups();
    assert.equal(store.listTaskFileCleanups(task.id).length, 0);
    assert.ok(readBytes < manifestBytes * 6, `清单 ${manifestBytes} 字节，实际重复读取 ${readBytes} 字节`);
  } finally { fs.openSync = original.open; fs.readSync = original.read; fs.closeSync = original.close; }
});

function partialCleanup(id) {
  const task = store.saveSession(id, { name: id, objective: 'Manifest recovery', workingDir: workspace, workspaceMode: 'session-clone' });
  for (let index = 0; index < 300; index++) fs.writeFileSync(path.join(task.sessionRoot, `file-${index}.log`), 'evidence');
  store.deleteSession(task.id);
  const job = getDatabase().prepare("SELECT value FROM metadata WHERE key LIKE 'staged-file-cleanup:%'").all()
    .map(row => JSON.parse(row.value)).find(value => value.taskId === task.id);
  assert.ok(job);
  return { task, job, directory: path.join(root, 'data', 'task-file-cleanups', job.id) };
}

test('legacy cleanup upgrades its manifest once and resumes after its saved progress', () => {
  const { task, job, directory } = partialCleanup('legacy-manifest');
  delete job.manifestIndexHash; delete job.manifestCursor;
  fs.writeFileSync(path.join(directory, 'job.json'), JSON.stringify(job));
  fs.unlinkSync(path.join(directory, 'blocks.idx'));
  closeDatabase(); store.listSessions();
  for (let pass = 0; pass < 10; pass++) store.processTaskFileCleanups();
  assert.equal(store.listTaskFileCleanups(task.id).length, 0);
});

for (const target of ['block', 'index']) test(`cleanup retains files when its next manifest ${target} changes`, () => {
  const { task, job, directory } = partialCleanup('changed-manifest-' + target);
  const indexFile = path.join(directory, 'blocks.idx');
  const record = fs.readFileSync(indexFile).subarray(job.manifestCursor.offset, job.manifestCursor.offset + 80);
  const file = target === 'block' ? path.join(directory, 'files.ndjson') : indexFile;
  const position = target === 'block' ? Number(record.readBigUInt64BE(0)) : job.manifestCursor.offset;
  const descriptor = fs.openSync(file, 'r+');
  try { fs.writeSync(descriptor, Buffer.from('!'), 0, 1, position); } finally { fs.closeSync(descriptor); }
  const before = fs.readdirSync(job.tombstone).length;
  store.processTaskFileCleanups();
  assert.equal(fs.readdirSync(job.tombstone).length, before);
  assert.match(store.listTaskFileCleanups(task.id)[0].lastError, /manifest.*changed/);
});

for (const change of ['reader', 'replacement', 'new-file']) test(`cleanup after restart preserves ${change}`, () => {
  const task = store.saveSession('restart-' + change, { name: change, objective: 'Recovery safety', workingDir: workspace, workspaceMode: 'session-clone' });
  fs.mkdirSync(task.sessionRoot, { recursive: true });
  fs.writeFileSync(path.join(task.sessionRoot, 'evidence.log'), 'preserve evidence');
  const unlink = fs.unlinkSync;
  fs.unlinkSync = function (file, ...args) {
    if (String(file).startsWith(task.sessionRoot + '.deleting-')) throw Object.assign(new Error('temporary permission failure'), { code: 'EACCES' });
    return unlink.call(this, file, ...args);
  };
  try { store.deleteSession(task.id); } finally { fs.unlinkSync = unlink; }
  const queued = getDatabase().prepare("SELECT value FROM metadata WHERE key LIKE 'staged-file-cleanup:%'").all()
    .map(row => JSON.parse(row.value)).find(job => job.target === task.sessionRoot);
  assert.ok(queued);
  let preserved = path.join(queued.tombstone, 'evidence.log');
  if (change === 'reader') {
    const reader = store.saveSession('restart-reader-task', { name: 'Reader', objective: 'Existing reference', workingDir: workspace });
    // Model a pre-existing reference from an older platform version.
    getDatabase().prepare('UPDATE tasks SET working_dir=? WHERE id=?').run(queued.tombstone, reader.id);
  } else if (change === 'replacement') {
    fs.renameSync(queued.tombstone, queued.tombstone + '-saved');
    fs.mkdirSync(queued.tombstone);
    fs.writeFileSync(preserved, 'replacement data');
  } else {
    preserved = path.join(queued.tombstone, 'new-output.log');
    fs.writeFileSync(preserved, 'new data');
  }
  closeDatabase();
  store.listSessions();
  store.performTaskRetentionCleanup({ owner: 'test:restart-safety-' + change });
  assert.ok(fs.existsSync(preserved));
  assert.ok(store.listTaskFileCleanups(task.id).some(job => job.lastError));
});

for (const committed of [false, true]) test(`a crash ${committed ? 'after commit' : 'after rename'} recovers from durable cleanup proof`, () => {
  const task = store.saveSession('crash-' + committed, { name: 'Crash recovery', objective: 'Durable proof', workingDir: workspace, workspaceMode: 'session-clone' });
  fs.writeFileSync(path.join(task.sessionRoot, 'evidence.log'), 'original evidence');
  const script = `
    const fs = require('fs');
    const store = require(${JSON.stringify(path.resolve(__dirname, '../src/store'))});
    const target = ${JSON.stringify(task.sessionRoot)};
    const committed = ${committed};
    const rename = fs.renameSync, unlink = fs.unlinkSync;
    fs.renameSync = function(from,to) { const result=rename(from,to); if (!committed && from===target) process.exit(73); return result; };
    fs.unlinkSync = function(file) { if (committed && String(file).startsWith(target+'.deleting-')) process.exit(74); return unlink(file); };
    store.deleteSession(${JSON.stringify(task.id)});
  `;
  const child = spawnSync(process.execPath, ['-e', script], { env: process.env, encoding: 'utf8' });
  assert.equal(child.status, committed ? 74 : 73, child.stderr);
  closeDatabase(); store.listSessions();
  if (!committed) {
    assert.ok(store.getSession(task.id));
    assert.equal(fs.readFileSync(path.join(task.sessionRoot, 'evidence.log'), 'utf8'), 'original evidence');
    store.deleteSession(task.id);
  } else {
    assert.equal(store.getSession(task.id), null);
    store.performTaskRetentionCleanup({ owner: 'test:crash-recovery' });
    assert.equal(store.listTaskFileCleanups(task.id).length, 0);
  }
});

test('large cleanup resumes in bounded batches and rechecks maintenance inside the file transaction', () => {
  const task = store.saveSession('bounded-cleanup', { name: 'Batches', objective: 'Bounded cleanup', workingDir: workspace, workspaceMode: 'session-clone' });
  for (let index = 0; index < 280; index++) fs.writeFileSync(path.join(task.sessionRoot, `file-${index}.log`), 'evidence');
  store.deleteSession(task.id);
  const before = store.listTaskFileCleanups(task.id)[0];
  assert.ok(before.remainingEntries > 0);
  const owner = 'test:file-cleanup-maintenance';
  store.acquirePlatformMaintenance('database_backup', owner);
  try {
    require('../src/task-file-cleanup').sweep(getDatabase(), () => '', { force: true });
    assert.deepEqual(store.listTaskFileCleanups(task.id)[0], before);
  } finally { store.releasePlatformMaintenance(owner); }
  for (let pass = 0; pass < 10; pass++) store.processTaskFileCleanups();
  assert.equal(store.listTaskFileCleanups(task.id).length, 0);
});

for (const reference of ['directory', 'alias', 'log']) test(`whole Task deletion protects a clone's ${reference} reference`, () => {
  const { owner, reader, directory, evidence } = sharedClone('delete-' + reference, reference);
  assert.throws(() => store.deleteSession(owner.id, { expectedTaskCreatedAt: owner.createdAt }), error => error.statusCode === 409 && /referenced/.test(error.message));
  assert.ok(store.getSession(owner.id));
  assert.ok(store.getSession(reader.id));
  assert.ok(fs.existsSync(directory));
  assert.equal(fs.readFileSync(evidence, 'utf8'), 'shared evidence');
  store.deleteSession(reader.id);
  assert.equal(store.deleteSession(owner.id), true);
  assert.equal(fs.existsSync(owner.sessionRoot), false);
});

test('retention defers a shared clone and retries after its last reader releases it', () => {
  const { owner, reader, evidence } = sharedClone('retention-shared', 'directory');
  getDatabase().prepare("UPDATE tasks SET status='completed',archived_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(owner.id);
  const first = store.performTaskRetentionCleanup({ owner: 'test:shared-retention', limit: 100 });
  assert.equal(first.purgedTasks, 0);
  assert.equal(first.failedTasks, 1);
  assert.ok(store.getSession(owner.id));
  assert.ok(fs.existsSync(evidence));
  assert.equal(store.getPlatformMaintenance(), null);
  store.deleteSession(reader.id);
  const retry = store.performTaskRetentionCleanup({ owner: 'test:shared-retention-retry', limit: 100 });
  assert.equal(retry.ok, true);
  assert.equal(retry.purgedTasks, 1);
  assert.equal(fs.existsSync(owner.sessionRoot), false);
});

test('replacement preserves completed readers but can remove references within the replaced scope', () => {
  const fixture = sharedClone('import-shared', 'directory');
  const db = getDatabase(), bundle = { format: 'codex-ops-bundle', version: 4, sessions: [], skills: [] };
  db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(fixture.reader.id);
  assert.throws(() => store.importConfigBundle(bundle, 'replace'), error => error.statusCode === 409);
  assert.ok(fs.existsSync(fixture.evidence));
  db.prepare("UPDATE tasks SET status='idle' WHERE id=?").run(fixture.reader.id);
  assert.equal(store.importConfigBundle(bundle, 'replace').mode, 'replace');
  assert.equal(store.getSession(fixture.owner.id), null);
  assert.equal(store.getSession(fixture.reader.id), null);
  assert.equal(fs.existsSync(fixture.owner.sessionRoot), false);
});

test('old complete and restore requests remain read-only after later lifecycle transitions', () => {
  const task = store.saveSession('receipt-cycle', { name: 'Receipt cycle', objective: 'Verify replay', workingDir: workspace });
  getDatabase().prepare("UPDATE tasks SET status='waiting_review',persistent_session_key='single:receipt-cycle' WHERE id=?").run(task.id);
  const complete = { idempotencyKey: 'complete-original', expectedTaskCreatedAt: task.createdAt };
  const restore = { idempotencyKey: 'restore-original', expectedTaskCreatedAt: task.createdAt };
  const firstComplete = store.completeSession(task.id, complete);
  const firstRestore = store.restoreCompletedSession(task.id, restore);
  assert.deepEqual(store.completeSession(task.id, complete), firstComplete);
  assert.equal(store.getSession(task.id).status, 'waiting_input');
  store.completeSession(task.id, { ...complete, idempotencyKey: 'complete-new' });
  assert.deepEqual(store.restoreCompletedSession(task.id, restore), firstRestore);
  assert.equal(store.getSession(task.id).status, 'completed');
  store.restoreCompletedSession(task.id, { ...restore, idempotencyKey: 'restore-new' });
  assert.equal(store.getSession(task.id).status, 'waiting_input');
  const db = getDatabase();
  for (const kind of ['session.completed', 'session.restored']) assert.equal(db.prepare('SELECT COUNT(*) n FROM worklog_events WHERE task_id=? AND kind=?').get(task.id, kind).n, 2);
});

async function processDeletion(deletionId, owner) {
  getDatabase().prepare("UPDATE release_cycle_deletions SET next_attempt_at='' WHERE id=?").run(deletionId);
  const job = store.claimReleaseCycleDeletions(owner).find(job => job.id === deletionId);
  assert.ok(job);
  return store.processReleaseCycleDeletion(job, owner);
}

test('a cycle peer must stop before its reference can be excluded from directory protection', async () => {
  const { owner, reader, evidence } = sharedClone('cycle-active-peer', 'directory');
  const cycle = store.createReleaseCycle({ id: 'cycle-active-peer', releaseKey: 'scope',
    taskTemplate: { name: 'Cycle', objective: 'Stop all readers', workingDir: workspace } });
  store.linkTaskToReleaseCycle(owner.id, cycle.id); store.linkTaskToReleaseCycle(reader.id, cycle.id);
  const accepted = store.deleteReleaseCycle(cycle.id, { idempotencyKey: 'cycle-active-peer-delete' });
  getDatabase().prepare("UPDATE tasks SET status='running' WHERE id=?").run(reader.id);
  assert.throws(() => store.deleteSession(owner.id), error => error.statusCode === 409 && /release its runtime/.test(error.message));
  assert.ok(fs.existsSync(evidence));
  getDatabase().prepare("UPDATE tasks SET status='idle' WHERE id=?").run(reader.id);
  assert.equal((await processDeletion(accepted.deletionId, 'test:active-peer')).deleted, true);
});

for (const includeReader of [true, false]) test(`cycle deletion protects references outside its approved scope (reader included=${includeReader})`, async () => {
  const { owner, reader, evidence } = sharedClone('cycle-scope-' + includeReader, 'directory');
  const cycle = store.createReleaseCycle({ id: 'delete-scope-' + includeReader, releaseKey: 'scope',
    taskTemplate: { name: 'Cycle', objective: 'Delete approved scope', workingDir: workspace, workspaceMode: 'shared' } });
  store.linkTaskToReleaseCycle(owner.id, cycle.id);
  if (includeReader) store.linkTaskToReleaseCycle(reader.id, cycle.id);
  const accepted = store.deleteReleaseCycle(cycle.id, { idempotencyKey: 'delete-scope-' + includeReader, expectedCreatedAt: cycle.createdAt });
  const first = await processDeletion(accepted.deletionId, 'test:cycle-scope');
  if (!includeReader) {
    assert.equal(first.deleted, false);
    assert.match(first.lastError, /referenced/);
    assert.ok(fs.existsSync(evidence));
    assert.ok(store.getSession(owner.id));
    store.deleteSession(reader.id);
    assert.equal((await processDeletion(accepted.deletionId, 'test:cycle-scope-retry')).deleted, true);
  } else {
    assert.equal(first.deleted, true);
    assert.equal(store.getSession(reader.id), null);
  }
  assert.equal(store.getSession(owner.id), null);
  assert.equal(fs.existsSync(owner.sessionRoot), false);
});
