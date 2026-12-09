require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-platform-fixes-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'source-home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
  BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge-runtime'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });
function task(id, workingDir = workspace) {
  return store.saveSession(id, { name: id, objective: 'isolated regression', workingDir });
}
function report(taskId, id, key, revision, payload = {}, type = 'workflow-progress') {
  getDatabase().prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,
    skill_id,skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,?,?,2,'fixture',1,?,?,'succeeded',?,?,?,?)`).run(
    id, taskId, key, revision, id, 'a'.repeat(64), type, id, id, JSON.stringify(payload),
    new Date(Date.UTC(2026, 0, 1) + revision * 1000).toISOString());
}

test('reference indexing follows report changes, rollback and Task deletion', () => {
  const owner = task('indexed-report-owner'), db = getDatabase();
  const first = path.join(workspace, 'first-report.html'), next = path.join(workspace, 'next-report.html');
  report(owner.id, 'indexed-report', 'index', 1, { artifacts: [{ path: first }] });
  const paths = () => db.prepare("SELECT path FROM task_file_reference_index WHERE source='skill_reports' AND record_id='indexed-report'").all().map(row => row.path);
  assert.deepEqual(paths(), [first], '登记报告时应写入引用索引');
  assert.throws(() => db.transaction(() => {
    db.prepare("UPDATE skill_reports SET payload_json=? WHERE id='indexed-report'").run(JSON.stringify({ artifacts: [{ path: next }] }));
    throw new Error('rollback reference change');
  })());
  assert.deepEqual(paths(), [first], '业务事务回滚时引用索引也必须回滚');
  db.prepare("UPDATE skill_reports SET payload_json=? WHERE id='indexed-report'").run(JSON.stringify({ artifacts: [{ path: next }] }));
  assert.deepEqual(paths(), [next], '修改引用后不能继续使用旧路径');
  db.prepare("DELETE FROM skill_reports WHERE id='indexed-report'").run();
  assert.deepEqual(paths(), [], '删除源记录后不能遗留引用索引');
});

test('deleting an unrelated Task does not resolve every private media resource path', () => {
  const media = store.saveSession('scale-media', { name: 'Media owner', objective: 'Private resources', workingDir: workspace, workspaceMode: 'session-clone' });
  const victim = task('scale-delete');
  const db = getDatabase();
  report(media.id, 'scale-report', 'scale', 1);
  db.prepare(`INSERT INTO skill_report_artifacts
    (id,task_id,report_id,artifact_key,label,kind,file_name,media_type,managed_path,bytes,sha256,created_at,storage_mode)
    VALUES ('scale-artifact',?,'scale-report','html','Report','pytest-html','report.html','text/html',?,1,? ,?,'in-place')`)
    .run(media.id, path.join(media.sessionRoot, 'task', 'run', 'report.html'), 'a'.repeat(64), new Date().toISOString());
  const insert = db.prepare(`INSERT INTO skill_report_artifact_resources
    (id,task_id,report_id,artifact_id,resource_key,file_name,media_type,managed_path,bytes,sha256,created_at,storage_mode)
    VALUES (?,?,'scale-report','scale-artifact',?,?,'video/mp4',?,1,?,?,'in-place')`);
  db.transaction(() => {
    for (let index = 0; index < 3000; index++) insert.run(`scale-resource-${index}`, media.id, `videos/${index}.mp4`, `${index}.mp4`,
      path.join(media.sessionRoot, 'task', 'run', 'videos', `${index}.mp4`), 'a'.repeat(64), new Date().toISOString());
  })();
  const victimDirectory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', victim.id);
  fs.mkdirSync(victimDirectory, { recursive: true });
  fs.writeFileSync(path.join(victimDirectory, 'evidence.log'), 'owned');
  const realpath = fs.realpathSync;
  let mediaPathReads = 0;
  fs.realpathSync = function(file, ...args) {
    if (String(file).startsWith(media.sessionRoot + path.sep)) mediaPathReads++;
    return realpath.call(this, file, ...args);
  };
  try { assert.equal(store.deleteSession(victim.id), true); } finally { fs.realpathSync = realpath; }
  assert.ok(mediaPathReads < 100, `无关媒体触发了 ${mediaPathReads} 次路径解析`);
  assert.equal(store.getSession(media.id).id, media.id);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM skill_report_artifact_resources WHERE task_id=?").get(media.id).n, 3000);
});

test('deletion synchronizes its journal directory before moving Task files', () => {
  const current = task('journal-sync');
  const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id);
  fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'log.txt'), 'evidence');
  const synced = new Set();
  const sync = fs.fsyncSync, rename = fs.renameSync;
  fs.fsyncSync = function(fd) {
    if (fs.fstatSync(fd).isDirectory()) synced.add(fs.realpathSync(`/proc/self/fd/${fd}`));
    return sync.call(this, fd);
  };
  fs.renameSync = function(source, destination) {
    if (source === directory) assert.ok([...synced].some(value => path.dirname(value) === path.join(process.env.CODEX_DESK_DATA_DIR, 'task-file-cleanups')),
      '移动文件前必须已经同步清理凭据目录');
    return rename.call(this, source, destination);
  };
  try { assert.equal(store.deleteSession(current.id), true); }
  finally { fs.fsyncSync = sync; fs.renameSync = rename; }
});

for (const mode of ['direct', 'nested', 'symlink']) test(`Task deletion preserves another Task's ${mode} working directory and files`, () => {
  const owner = task(`owner-${mode}`);
  const directory = path.join(workspace, 'task', `shared-${mode}`);
  const workingDir = mode === 'nested' ? path.join(directory, 'child') : directory;
  fs.mkdirSync(workingDir, { recursive: true });
  let requested = workingDir;
  if (mode === 'symlink') { requested = path.join(workspace, 'alias'); fs.symlinkSync(workingDir, requested); }
  const artifact = path.join(directory, 'owner.html');
  const evidence = path.join(workingDir, 'other-output.log');
  fs.writeFileSync(artifact, '<html>Owner report</html>');
  fs.writeFileSync(evidence, 'other task evidence');
  report(owner.id, `report-${mode}`, 'report', 1, { artifacts: [{ kind: 'html', key: 'report', path: artifact }] });
  const other = task(`other-${mode}`, requested);
  store.queueSessionRun(other.id, 'Continue', `queued-${mode}`);
  try {
    assert.equal(store.deleteSession(owner.id), true);
    assert.equal(store.getSession(other.id).status, 'queued');
    assert.equal(fs.readFileSync(evidence, 'utf8'), 'other task evidence');
    assert.equal(fs.existsSync(workingDir), true);
  } finally {
    getDatabase().prepare("UPDATE commands SET status='cancelled' WHERE task_id=?").run(other.id);
    getDatabase().prepare("UPDATE tasks SET status='stopped' WHERE id=?").run(other.id);
  }
});

test('transient failure deleting a private Session keeps a verified retry and later releases the directory', () => {
  const owner = store.saveSession('retry-shared', { name: 'Retry', objective: 'Preserve deletion proof', workingDir: workspace, workspaceMode: 'session-clone' });
  const output = owner.sessionRoot;
  const artifact = path.join(output, 'result.html');
  fs.writeFileSync(artifact, '<html>Report</html>');
  report('retry-shared', 'retry-report', 'report', 1, { artifacts: [{ kind: 'html', key: 'report', path: artifact }] });
  const unlink = fs.unlinkSync;
  fs.unlinkSync = function (file, ...args) {
    if (String(file).startsWith(output + '.deleting-')) throw Object.assign(new Error('transient failure'), { code: 'EACCES' });
    return unlink.call(this, file, ...args);
  };
  try { store.deleteSession('retry-shared'); } finally { fs.unlinkSync = unlink; }
  const db = getDatabase();
  const pending = db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'staged-file-cleanup:%'").all();
  assert.equal(pending.length, 1);
  const tombstone = JSON.parse(pending[0].value).tombstone;
  assert.equal(fs.existsSync(tombstone), true);
  const retained = output + '.saved';
  fs.renameSync(tombstone, retained);
  fs.mkdirSync(tombstone);
  fs.writeFileSync(path.join(tombstone, 'other-task.log'), 'replacement directory');
  assert.equal(store.performTaskRetentionCleanup().ok, true);
  assert.equal(fs.readFileSync(path.join(tombstone, 'other-task.log'), 'utf8'), 'replacement directory');
  assert.ok(db.prepare('SELECT 1 FROM metadata WHERE key=?').get(pending[0].key));
  fs.rmSync(tombstone, { recursive: true });
  fs.renameSync(retained, tombstone);
  store.setTaskFileCleanupPaused(JSON.parse(pending[0].value).id, false);
  assert.equal(store.performTaskRetentionCleanup().ok, true);
  assert.equal(fs.existsSync(tombstone), false);
  assert.equal(db.prepare('SELECT 1 FROM metadata WHERE key=?').get(pending[0].key), undefined);
});

test('deleting registered shared evidence leaves unknown sibling files in place', () => {
  const owner = task('shared-unknown');
  const directory = path.join(workspace, 'task', 'shared-unknown');
  fs.mkdirSync(directory, { recursive: true });
  const artifact = path.join(directory, 'result.html');
  const unknown = path.join(directory, 'unregistered-output.log');
  fs.writeFileSync(artifact, '<html>Report</html>'); fs.writeFileSync(unknown, 'unknown owner');
  report(owner.id, 'shared-unknown-report', 'result', 1, { artifacts: [{ kind: 'html', key: 'result', path: artifact }] });
  store.deleteSession(owner.id);
  assert.equal(fs.existsSync(artifact), false);
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'unknown owner');
});

test('timeline projection keeps the first and latest revisions without losing early deployment reports', () => {
  task('trace-window');
  report('trace-window', 'deployment', 'deployment', 1, {}, 'deployment-result');
  const db = getDatabase();
  db.transaction(() => { for (let revision = 2; revision <= 601; revision++) report('trace-window', `progress-${revision}`, 'progress', revision); })();
  const timeline = store.listSkillReports('trace-window', { view: 'timeline', limit: 500 });
  assert.deepEqual(timeline.map(value => value.id).sort(), ['deployment', 'progress-2', 'progress-601']);
  assert.equal(store.listSkillReports('trace-window', { history: true, limit: 500 }).length, 500);
});

test('Task media cleanup covers more than one batch and preserves reports, logs and other Tasks', async () => {
  const current = task('all-media');
  const other = task('other-media');
  const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id, 'skill-report-artifacts', '.playback-cache');
  const otherDirectory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', other.id, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(directory, { recursive: true }); fs.mkdirSync(otherDirectory, { recursive: true });
  const files = Array.from({ length: 205 }, (_, index) => path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`));
  files.forEach(file => fs.writeFileSync(file, 'video'));
  const otherFile = path.join(otherDirectory, `v1-${'f'.repeat(64)}.mp4`);
  fs.writeFileSync(otherFile, 'other task video');
  const log = path.join(directory, 'evidence.log'), html = path.join(directory, 'report.html');
  fs.writeFileSync(log, 'log evidence'); fs.writeFileSync(html, '<html>pytest evidence</html>');
  const context = { expectedTaskCreatedAt: current.createdAt };
  let preview = store.previewTaskMediaCleanup(current.id, context);
  assert.equal(preview.fileCount, 205); assert.equal(preview.canDelete, true);
  store.queueSessionRun(current.id, 'keep media while running', 'media-is-busy');
  assert.equal(store.previewTaskMediaCleanup(current.id, context).canDelete, false);
  await assert.rejects(() => store.deleteAllTaskMediaFiles(current.id, preview.token, context), error => error.statusCode === 409);
  getDatabase().prepare("UPDATE commands SET status='cancelled' WHERE task_id=?").run(current.id);
  getDatabase().prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(current.id);
  fs.writeFileSync(files[0], 'changed video');
  await assert.rejects(() => store.deleteAllTaskMediaFiles(current.id, preview.token, context), error => error.statusCode === 409);
  assert.equal(files.filter(file => fs.existsSync(file)).length, 205);
  preview = store.previewTaskMediaCleanup(current.id, context);
  await assert.rejects(() => store.deleteAllTaskMediaFiles(current.id, preview.token, { expectedTaskCreatedAt: 'stale' }), error => error.statusCode === 409);
  const unlink = fs.unlinkSync;
  fs.unlinkSync = function (file, ...args) {
    if (path.basename(String(file)) === path.basename(files[0])) throw Object.assign(new Error('transient media failure'), { code: 'EACCES' });
    return unlink.call(this, file, ...args);
  };
  let result;
  try { result = await store.deleteAllTaskMediaFiles(current.id, preview.token, context); } finally { fs.unlinkSync = unlink; }
  assert.equal(result.deletedFiles, 204); assert.equal(result.failedFiles, 1);
  const retry = store.previewTaskMediaCleanup(current.id, context);
  assert.equal(retry.fileCount, 1);
  assert.equal((await store.deleteAllTaskMediaFiles(current.id, retry.token, context)).deletedFiles, 1);
  assert.equal(store.previewTaskMediaCleanup(current.id, context).fileCount, 0);
  assert.equal((await store.deleteAllTaskMediaFiles(current.id, retry.token, context)).deletedFiles, 0);
  assert.equal(fs.readFileSync(log, 'utf8'), 'log evidence');
  assert.match(fs.readFileSync(html, 'utf8'), /pytest evidence/);
  assert.equal(fs.readFileSync(otherFile, 'utf8'), 'other task video');
  assert.ok(store.getSession(current.id));
});

test('media cleanup yields between batches, reports progress and excludes concurrent runtime changes', async () => {
  const current = task('async-media');
  const db = getDatabase();
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(current.id);
  const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < 35; index++) fs.writeFileSync(path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`), 'video');
  const context = { expectedTaskCreatedAt: current.createdAt };
  const preview = store.previewTaskMediaCleanup(current.id, context);
  const operation = store.deleteAllTaskMediaFiles(current.id, preview.token, context);
  assert.equal(store.getPlatformActivityCounts().mediaCleanups, 1);
  assert.equal(store.previewTaskMediaCleanup(current.id, context).cleaning, true);
  assert.throws(() => store.queueSessionRun(current.id, 'Do not start', 'during-cleanup'), error => error.statusCode === 409);
  assert.throws(() => store.deleteSession(current.id), error => error.statusCode === 409);
  assert.throws(() => store.resetSession(current.id), error => error.statusCode === 409);
  assert.throws(() => store.prepareSessionCompletion(current.id), error => error.statusCode === 409);
  assert.throws(() => store.importConfigBundle({ format: 'codex-ops-bundle', version: 4, sessions: [], skills: [] }, 'replace'), error => error.statusCode === 409);
  assert.throws(() => store.acquirePlatformMaintenance('test', 'cleanup-overlap', 30000), error => error.activityCounts?.mediaCleanups === 1);
  await assert.rejects(store.deleteAllTaskMediaFiles(current.id, preview.token, context), error => error.statusCode === 409);
  await new Promise(resolve => setImmediate(resolve));
  const progress = store.previewTaskMediaCleanup(current.id, context);
  assert.equal(progress.cleaning, true);
  assert.ok(progress.deletedFiles > 0 && progress.deletedFiles < 35);
  assert.equal(progress.fileCount, 35 - progress.deletedFiles);
  assert.equal((await operation).deletedFiles, 35);
  assert.equal(store.getPlatformActivityCounts().mediaCleanups, 0);
  assert.equal(store.previewTaskMediaCleanup(current.id, context).fileCount, 0);
});

test('an expired cleanup cannot delete the replacement cleanup lease or resume deleting files', async () => {
  const current = task('expired-media-cleanup');
  const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < 35; index++) fs.writeFileSync(path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`), 'video');
  const context = { expectedTaskCreatedAt: current.createdAt };
  const preview = store.previewTaskMediaCleanup(current.id, context);
  const original = store.deleteAllTaskMediaFiles(current.id, preview.token, context);
  const originalFailure = assert.rejects(original, error => error.statusCode === 409);
  getDatabase().prepare("UPDATE metadata SET value=json_set(value,'$.expiresAt','2000-01-01T00:00:00.000Z') WHERE key=?")
    .run('task_media_cleanup:' + current.id);
  const replacement = store.deleteAllTaskMediaFiles(current.id, preview.token, context);
  await originalFailure;
  assert.equal(store.getPlatformActivityCounts().mediaCleanups, 1);
  assert.equal((await replacement).deletedFiles, 35);
  assert.equal(store.getPlatformActivityCounts().mediaCleanups, 0);
});

test('automatic recovery waits until the interrupted Task finishes cleaning its media', async () => {
  const current = task('media-recovery');
  const db = getDatabase();
  db.prepare("UPDATE tasks SET status='interrupted' WHERE id=?").run(current.id);
  const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `v1-${'a'.repeat(64)}.mp4`), 'video');
  const context = { expectedTaskCreatedAt: current.createdAt };
  const preview = store.previewTaskMediaCleanup(current.id, context);
  const cleanup = store.deleteAllTaskMediaFiles(current.id, preview.token, context);
  assert.equal(store.recoverExpiredTasks().some(value => value.id === current.id), false);
  assert.equal(store.getSession(current.id).status, 'interrupted');
  await cleanup;
  assert.equal(store.recoverExpiredTasks().some(value => value.id === current.id && value.resumed), true);
  db.prepare("UPDATE commands SET status='cancelled' WHERE task_id=?").run(current.id);
  db.prepare("UPDATE tasks SET status='stopped' WHERE id=?").run(current.id);
});

test('HTTP cycle execution checks readiness, replays accepted requests and supports cursor paging', async () => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore', env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1',
    CODEX_BIN: '/usr/bin/true', CODEX_TASK_REAL_CODEX_BIN: '/usr/bin/true',
    CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  } });
  const base = `http://127.0.0.1:${port}`;
  const post = (url, key) => fetch(base + url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: '{}' });
  try {
    let started = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await fetch(base + '/api/auth/session'); started = true; break; }
      catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    assert.equal(started, true);
    const cycle = store.createReleaseCycle({ id: 'http-ready-cycle', releaseKey: 'http-ready-cycle', taskTemplate: {
      name: 'HTTP regression', objective: 'No execution', workingDir: workspace, workspaceMode: 'shared',
    } });
    const url = `/api/release-cycles/${cycle.id}/tasks`;
    const before = store.countSessions();
    const rejected = await post(url, 'not-ready');
    assert.equal(rejected.status, 503);
    assert.ok((await rejected.json()).degradedReasons.includes('worker_unavailable'));
    assert.equal(store.countSessions(), before);
    const accepted = store.createReleaseCycleTask(cycle.id, {}, { idempotencyKey: 'accepted-before-response-loss' }).session;
    const db = getDatabase();
    db.prepare("UPDATE commands SET status='completed' WHERE task_id=?").run(accepted.id);
    db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(accepted.id);
    const replay = await post(url, 'accepted-before-response-loss');
    assert.equal(replay.status, 202); assert.equal((await replay.json()).id, accepted.id);
    store.acquirePlatformMaintenance('test', 'cycle-replay', 30000);
    try {
      const maintenanceReplay = await post(url, 'accepted-before-response-loss');
      assert.equal(maintenanceReplay.status, 202); assert.equal((await maintenanceReplay.json()).id, accepted.id);
      assert.equal((await post(url, 'new-during-maintenance')).status, 503);
    } finally { store.releasePlatformMaintenance('cycle-replay'); }
    const second = store.createReleaseCycleTask(cycle.id, {}, { idempotencyKey: 'second-accepted' }).session;
    db.prepare("UPDATE commands SET status='completed' WHERE task_id=?").run(second.id);
    db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(second.id);
    const firstPage = await (await fetch(base + url + '?limit=1')).json();
    const cursor = require('../public/task-order').taskCursor(firstPage[0]);
    const nextPage = await (await fetch(base + url + '?limit=1&cursor=' + encodeURIComponent(cursor))).json();
    assert.equal(nextPage.length, 1); assert.notEqual(firstPage[0].id, nextPage[0].id);
    const timeline = await (await fetch(base + '/api/sessions/trace-window/skill-reports?view=timeline&limit=500')).json();
    assert.deepEqual(timeline.map(value => value.id).sort(), ['deployment', 'progress-2', 'progress-601']);

    const mediaTask = task('http-async-media');
    const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', mediaTask.id, 'skill-report-artifacts', '.playback-cache');
    fs.mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 100; index++) fs.writeFileSync(path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`), 'video');
    const mediaUrl = `${base}/api/sessions/${mediaTask.id}/test-media`;
    const headers = { 'Content-Type': 'application/json', 'X-Task-Created-At': mediaTask.createdAt };
    const preview = await (await fetch(mediaUrl + '?scope=task', { headers })).json();
    const deletion = fetch(mediaUrl, { method: 'DELETE', headers, body: JSON.stringify({ scope: 'task', token: preview.token }) })
      .then(response => response.json());
    let progress;
    for (let attempt = 0; attempt < 20; attempt++) {
      progress = await (await fetch(mediaUrl + '?scope=task', { headers })).json();
      if (progress.cleaning) break;
    }
    assert.equal(progress.cleaning, true);
    assert.equal(progress.canDelete, false);
    assert.ok(progress.fileCount > 0);
    assert.equal((await fetch(base + '/api/auth/session')).status, 200);
    assert.equal((await deletion).deletedFiles, 100);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
  }
});
