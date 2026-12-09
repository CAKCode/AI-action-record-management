require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const root = fs.mkdtempSync('/tmp/task-media-jobs-');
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
const { inspectProcess } = require('../src/process-identity');
const jobs = store.taskMediaJobs;
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture(id, count = 3) {
  const task = store.saveSession(id, { name: id, objective: 'Media job regression', workingDir: workspace });
  const directory = path.join(root, 'data/sessions', id, 'skill-report-artifacts/.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  const files = Array.from({ length: count }, (_, index) => path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`));
  for (const file of files) fs.writeFileSync(file, 'fixture media');
  const context = { expectedTaskCreatedAt: task.createdAt, expectedTaskGeneration: task.generationId, idempotencyKey: crypto.randomUUID() };
  const preview = store.previewTaskMediaCleanup(id, context);
  return { task, files, context, token: preview.token };
}
async function runNext() {
  const owner = crypto.randomUUID(), id = jobs.claim(owner, inspectProcess(process.pid));
  assert.ok(id, '应有一个可执行的清理作业');
  await jobs.run(id, owner);
  return id;
}

test('preserving mtime after an equal-length rewrite invalidates the confirmed preview', async () => {
  const value = fixture('job-preserved-mtime', 1), file = value.files[0];
  const timestamp = new Date('2026-12-01T00:00:00Z');
  fs.utimesSync(file, timestamp, timestamp);
  const preview = store.previewTaskMediaCleanup(value.task.id, value.context);
  const before = fs.statSync(file, { bigint: true });
  fs.writeFileSync(file, Buffer.alloc(Number(before.size), 88));
  fs.utimesSync(file, timestamp, timestamp);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, before.mtimeNs);
  const queued = jobs.queue(value.task.id, preview.token, value.context);
  await runNext();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).status, 'failed');
  assert.equal(fs.readFileSync(file).every(byte => byte === 88), true, '旧确认不能删除等长改写后的媒体');
});

test('rewriting staged media while preserving mtime blocks physical deletion', async t => {
  const value = fixture('job-staged-rewrite', 1), file = value.files[0];
  const timestamp = new Date('2026-12-01T00:00:00Z');
  fs.utimesSync(file, timestamp, timestamp);
  const preview = store.previewTaskMediaCleanup(value.task.id, value.context);
  const queued = jobs.queue(value.task.id, preview.token, value.context);
  const sync = fs.fsyncSync;
  let changed = '';
  t.mock.method(fs, 'fsyncSync', fd => {
    sync(fd);
    const row = getDatabase().prepare("SELECT journal_json FROM task_media_items WHERE job_id=? AND phase='staged'").get(queued.id);
    if (row && !changed) {
      changed = JSON.parse(row.journal_json).staged;
      fs.writeFileSync(changed, Buffer.alloc(fs.statSync(changed).size, 89));
      fs.utimesSync(changed, timestamp, timestamp);
    }
  });
  await runNext();
  assert.ok(changed);
  assert.equal(jobs.get(value.task.id, queued.id, value.context).status, 'blocked');
  assert.equal(fs.readFileSync(changed).every(byte => byte === 89), true, '暂存后的改写也必须保留');
});

test('queueing is idempotent and reserves only the original Task generation', async () => {
  const value = fixture('job-idempotency');
  const queued = jobs.queue(value.task.id, value.token, value.context);
  assert.equal(jobs.queue(value.task.id, value.token, value.context).id, queued.id);
  assert.equal(jobs.queue(value.task.id, value.token, { ...value.context, idempotencyKey: 'another-request' }).id, queued.id);
  assert.throws(() => jobs.queue(value.task.id, 'f'.repeat(64), value.context), error => error.statusCode === 409);
  assert.throws(() => jobs.get(value.task.id, queued.id, { expectedTaskCreatedAt: 'stale' }), error => error.statusCode === 409);
  assert.throws(() => store.queueSessionRun(value.task.id, 'must wait', 'during-background-cleanup'), error => error.statusCode === 409);
  await runNext();
  const result = jobs.get(value.task.id, queued.id, value.context);
  assert.equal(result.status, 'completed');
  assert.equal(result.deletedFiles, 3);
  assert.equal(jobs.queue(value.task.id, value.token, value.context).id, queued.id, '丢失响应后的重放不能产生第二个作业');
});

test('queued progress retains the confirmed preview while the manifest is preparing', () => {
  const value = fixture('job-confirmed-progress', 4);
  const preview = store.previewTaskMediaCleanup(value.task.id, value.context);
  jobs.rememberPreview(value.task.id, value.context, preview);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  assert.equal(queued.prepared, false);
  assert.equal(queued.totalFiles, 4, '后台清点尚未完成时也应显示已确认的媒体数量');
  assert.equal(queued.remainingBytes, preview.reclaimableBytes);
  jobs.control(value.task.id, queued.id, 'cancel', value.context);
});

test('pause, resume and cancel operate at file boundaries and keep undeleted media', async t => {
  const value = fixture('job-pause', 5);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const unlink = fs.unlinkSync;
  let paused = false;
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (!paused && path.basename(String(file)).startsWith('.media-delete-')) {
      paused = true;
      jobs.control(value.task.id, queued.id, 'pause', value.context);
    }
  });
  await runNext();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).status, 'paused');
  assert.equal(value.files.filter(file => fs.existsSync(file)).length, 4);
  assert.throws(() => store.deleteSession(value.task.id), error => error.statusCode === 409, '暂停时仍须保护清单归属');
  const maintenance = store.acquirePlatformMaintenance('test', 'paused-media-restart', 30000);
  assert.equal(jobs.claim('during-maintenance', inspectProcess(process.pid)), null);
  store.releasePlatformMaintenance(maintenance.owner);
  jobs.control(value.task.id, queued.id, 'resume', value.context);
  jobs.control(value.task.id, queued.id, 'cancel', value.context);
  const cancelled = jobs.get(value.task.id, queued.id, value.context);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(value.files.filter(file => fs.existsSync(file)).length, 4, '取消只能保留剩余文件，不能继续删除');
  assert.equal(store.previewTaskMediaCleanup(value.task.id, value.context).canDelete, true);
});

test('filesystem deletion and fsync do not hold a SQLite write transaction', async t => {
  const value = fixture('job-unlocked-io', 2);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const db = getDatabase(), observer = new Database(path.join(root, 'data/codex-tasks.db'), { timeout: 100 });
  t.after(() => observer.close());
  const unlink = fs.unlinkSync;
  let writes = 0;
  t.mock.method(fs, 'unlinkSync', file => {
    if (path.basename(String(file)).startsWith('.media-delete-')) {
      assert.equal(db.inTransaction, false, '磁盘删除必须在写事务之外');
      observer.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('media-concurrent-write','1')").run();
      writes++;
    }
    return unlink(file);
  });
  await runNext();
  assert.equal(writes, 2);
  assert.equal(jobs.get(value.task.id, queued.id, value.context).deletedFiles, 2);
});

for (const crash of ['after-rename', 'before-unlink', 'after-unlink']) test(`recovery does not lose progress or delete replacement media (${crash})`, async t => {
  const value = fixture(`job-crash-${crash}`, 1);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const rename = fs.renameSync, unlink = fs.unlinkSync;
  let failed = false;
  const renameMock = t.mock.method(fs, 'renameSync', (source, destination) => {
    rename(source, destination);
    if (crash === 'after-rename' && !failed && path.basename(String(destination)).startsWith('.media-delete-')) {
      failed = true; throw new Error('Simulated crash after rename');
    }
  });
  const unlinkMock = t.mock.method(fs, 'unlinkSync', file => {
    if (!failed && path.basename(String(file)).startsWith('.media-delete-')) {
      if (crash === 'after-unlink') { unlink(file); fs.writeFileSync(value.files[0], 'new replacement'); }
      failed = true; throw new Error('Simulated crash during physical deletion');
    }
    return unlink(file);
  });
  await runNext();
  renameMock.mock.restore();
  unlinkMock.mock.restore();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).status, 'blocked');
  jobs.control(value.task.id, queued.id, 'resume', value.context);
  await runNext();
  const result = jobs.get(value.task.id, queued.id, value.context);
  assert.equal(result.status, 'completed');
  assert.equal(result.deletedFiles, 1, '同一清单项只能计数一次');
  if (crash === 'after-unlink') assert.equal(fs.readFileSync(value.files[0], 'utf8'), 'new replacement');
});

test('a failed file can be retried with a new confirmed operation', async t => {
  const value = fixture('job-retry', 1);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const renameMock = t.mock.method(fs, 'renameSync', () => { throw new Error('Temporary rename failure'); });
  await runNext();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).failedFiles, 1);
  assert.ok(fs.existsSync(value.files[0]));
  renameMock.mock.restore();
  const retry = jobs.queue(value.task.id, value.token, { ...value.context, idempotencyKey: 'new-confirmation' });
  assert.notEqual(retry.id, queued.id);
  await runNext();
  assert.equal(jobs.get(value.task.id, retry.id, value.context).deletedFiles, 1);
});

test('preparing an inventory can pause before deleting any file', async t => {
  const value = fixture('job-pause-inventory', 5);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const stat = fs.lstatSync;
  let interrupted = false;
  const mocked = t.mock.method(fs, 'lstatSync', function(file, ...args) {
    if (!interrupted && path.basename(String(file)).startsWith('v1-')) {
      interrupted = true;
      jobs.control(value.task.id, queued.id, 'pause', value.context);
    }
    return stat.call(this, file, ...args);
  });
  await runNext();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).status, 'paused');
  assert.equal(value.files.filter(file => fs.existsSync(file)).length, 5, '清点期间暂停不能先删除一批文件');
  mocked.mock.restore();
  jobs.control(value.task.id, queued.id, 'resume', value.context);
  await runNext();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).deletedFiles, 5);
});

test('damaged journals cannot delete foreign files or release unresolved media ownership', async t => {
  const value = fixture('job-damaged-journal', 1);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const unlinkMock = t.mock.method(fs, 'unlinkSync', () => { throw new Error('Leave a committed staged file'); });
  await runNext();
  unlinkMock.mock.restore();
  const db = getDatabase();
  const original = db.prepare('SELECT journal_json FROM task_media_items WHERE job_id=?').get(queued.id).journal_json;
  const foreign = path.join(workspace, 'foreign.mp4');
  fs.writeFileSync(foreign, 'must survive');
  db.prepare('UPDATE task_media_items SET journal_json=? WHERE job_id=?')
    .run(JSON.stringify({ ...JSON.parse(original), staged: foreign }), queued.id);
  jobs.control(value.task.id, queued.id, 'cancel', value.context);
  await runNext();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).status, 'blocked');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'must survive', '损坏的清单不能授权删除其他文件');
  assert.throws(() => store.deleteSession(value.task.id), error => error.statusCode === 409);
  db.prepare('UPDATE task_media_items SET journal_json=? WHERE job_id=?').run(original, queued.id);
  jobs.control(value.task.id, queued.id, 'resume', value.context);
  await runNext();
  assert.equal(jobs.get(value.task.id, queued.id, value.context).deletedFiles, 1);
});

test('a staged media name cannot be registered as another Task artifact', async t => {
  const value = fixture('job-staged-reference', 1);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const unlinkMock = t.mock.method(fs, 'unlinkSync', () => { throw new Error('Pause staged deletion'); });
  await runNext();
  unlinkMock.mock.restore();
  const item = getDatabase().prepare('SELECT journal_json FROM task_media_items WHERE job_id=?').get(queued.id);
  const staged = JSON.parse(item.journal_json).staged;
  const cleanup = require('../src/task-file-cleanup');
  assert.throws(() => cleanup.assertPathsAvailable(getDatabase(), [staged]), error => error.statusCode === 409,
    '媒体暂存路径必须与普通任务暂存路径一样禁止新增引用');
  assert.equal(path.extname(staged), '.mp4', '暂存文件应继续遵守媒体备份排除规则');
  jobs.control(value.task.id, queued.id, 'resume', value.context);
  await runNext();
});

test('a descriptor close error cannot turn an already committed deletion into a failed item', async t => {
  const value = fixture('job-close-after-commit', 1);
  const queued = jobs.queue(value.task.id, value.token, value.context);
  const close = fs.closeSync;
  let injected = false;
  t.mock.method(fs, 'closeSync', fd => {
    close(fd);
    if (!injected && getDatabase().prepare('SELECT deleted_files FROM task_media_jobs WHERE id=?').get(queued.id)?.deleted_files === 1) {
      injected = true;
      throw new Error('Simulated descriptor close failure after commit');
    }
  });
  t.mock.method(console, 'error', () => {});
  await runNext();
  const result = jobs.get(value.task.id, queued.id, value.context);
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.failedFiles, 0);
  assert.equal(result.status, 'completed');
});

test('a stopped runner rejects new work without touching a closed database', async () => {
  const { createTaskMediaRunner } = require('../src/task-media-runner');
  const runner = createTaskMediaRunner({ jobs: { active() { throw new Error('Database should stay closed'); } } });
  await runner.shutdown();
  await assert.rejects(runner.preview('closed-task', {}), error => error.statusCode === 503);
});
