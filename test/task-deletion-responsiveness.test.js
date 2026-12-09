require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const root = fs.mkdtempSync('/tmp/task-deletion-responsive-');
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
  BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
});
const store = require('../src/store');
const cleanup = require('../src/task-file-cleanup');
const { getDatabase, closeDatabase } = require('../src/database');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

function task(id, clone = false) {
  return store.saveSession(id, { name: id, objective: 'Deletion regression', workingDir: workspace, workspaceMode: clone ? 'session-clone' : 'shared' });
}
function outputs(id, count) {
  const owner = task(id), artifacts = [];
  const directory = path.join(workspace, 'task', id);
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < count; index++) {
    const file = path.join(directory, `${index}.log`); fs.writeFileSync(file, 'evidence');
    artifacts.push({ key: `file-${index}`, kind: 'text', path: file });
  }
  getDatabase().prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,
    skill_id,skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,1,?,2,'fixture',1,?,'workflow-progress','succeeded',?,?,?,?)`)
    .run(id, id, id, id, 'a'.repeat(64), id, id, JSON.stringify({ artifacts }), new Date().toISOString());
  return owner;
}

test('shared-file deletion reuses one reference view across its file jobs', () => {
  const owner = outputs('reuse-reference-view', 20), db = getDatabase();
  const prepare = db.prepare; let scans = 0;
  db.prepare = function(sql) {
    if (sql.includes("SELECT e.task_id,json_extract(a.value,'$.path') AS path")) scans++;
    return prepare.call(this, sql);
  };
  try { assert.equal(store.deleteSession(owner.id), true); } finally { db.prepare = prepare; }
  assert.ok(scans <= 4, `20 个文件重复扫描引用 ${scans} 次`);
});

test('physical cleanup and fsync allow concurrent SQLite writers and pause at file boundaries', t => {
  const owner = task('unlocked-file-cleanup', true);
  for (let index = 0; index < 300; index++) fs.writeFileSync(path.join(owner.sessionRoot, `${index}.log`), 'owned');
  store.deleteSession(owner.id);
  const job = store.listTaskFileCleanups(owner.id)[0];
  assert.ok(job);
  const observer = new Database(path.join(root, 'data/codex-tasks.db'), { timeout: 100 });
  t.after(() => observer.close());
  const unlink = fs.unlinkSync, sync = fs.fsyncSync;
  let writes = 0, paused = false;
  t.mock.method(fs, 'unlinkSync', function(file, ...args) {
    if (String(file).includes('.deleting-')) {
      assert.equal(getDatabase().inTransaction, false, '物理删除不得持有 SQLite 写事务');
      observer.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('concurrent-file-cleanup-write','ok')").run();
      writes++;
      if (!paused) { paused = true; store.setTaskFileCleanupPaused(job.id, true); }
    }
    return unlink.call(this, file, ...args);
  });
  t.mock.method(fs, 'fsyncSync', function(fd) {
    assert.equal(getDatabase().inTransaction, false, '持久化目录和进度不得占用数据库写锁');
    observer.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('concurrent-file-cleanup-sync','ok')").run();
    return sync.call(this, fd);
  });
  store.processTaskFileCleanups();
  assert.equal(writes, 1, '暂停应在完成当前文件后生效');
  assert.equal(store.listTaskFileCleanups(owner.id)[0].paused, true);
  assert.equal(store.getPlatformActivityCounts().taskFileCleanups, 0);
  t.mock.restoreAll();
  store.setTaskFileCleanupPaused(job.id, false);
  for (let index = 0; index < 5; index++) store.processTaskFileCleanups();
  assert.equal(store.listTaskFileCleanups(owner.id).length, 0);
});

test('cleanup can remove sealed owned files without leaving their directories writable', t => {
  const owner = task('sealed-owned-cleanup', true);
  const directory = path.join(owner.sessionRoot, 'sealed');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'evidence.log'), 'sealed', { mode: 0o400 });
  fs.chmodSync(directory, 0o500);
  const unlink = fs.unlinkSync;
  let checked = false;
  t.mock.method(fs, 'unlinkSync', function(file, ...args) {
    if (String(file).endsWith('/sealed/evidence.log')) {
      checked = true;
      assert.notEqual(fs.statSync(path.dirname(file)).mode & 0o200, 0, '删除只读归档前临时取得父目录写权限');
    }
    return unlink.call(this, file, ...args);
  });
  assert.equal(store.deleteSession(owner.id), true);
  assert.equal(checked, true);
  assert.equal(store.listTaskFileCleanups(owner.id).length, 0);
});

test('slow physical deletion and fsync leave HTTP and unrelated writes responsive', async () => {
  const owner = task('slow-physical-io', true), other = task('slow-io-other');
  for (let index = 0; index < 140; index++) fs.writeFileSync(path.join(owner.sessionRoot, `${index}.log`), 'owned');
  const unlinkMarker = path.join(root, 'slow-unlink-started'), syncMarker = path.join(root, 'slow-fsync-started');
  const exitMarker = path.join(root, 'file-worker-exited');
  const preload = path.join(root, 'slow-cleanup-io.cjs');
  fs.writeFileSync(preload, `
    const fs=require('node:fs'),{isMainThread}=require('node:worker_threads');
    const unlink=fs.unlinkSync,sync=fs.fsyncSync;
    fs.unlinkSync=function(file,...args){
      if(String(file).includes('.deleting-') && String(file).endsWith('.log') && !fs.existsSync(${JSON.stringify(unlinkMarker)})){
        fs.writeFileSync(${JSON.stringify(unlinkMarker)},JSON.stringify({isMainThread,inTransaction:require(${JSON.stringify(path.resolve(__dirname, '../src/database'))}).getDatabase().inTransaction}));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1600);
        unlink.call(this,file,...args);
        fs.writeFileSync(${JSON.stringify(exitMarker)},'exited after unlink');
        process.exit(71);
      }
      return unlink.call(this,file,...args);
    };
    fs.fsyncSync=function(fd){
      let target='';try{target=fs.readlinkSync('/proc/self/fd/'+fd);}catch{}
      if(target.includes('.deleting-') && !fs.existsSync(${JSON.stringify(syncMarker)})){
        fs.writeFileSync(${JSON.stringify(syncMarker)},JSON.stringify({isMainThread,inTransaction:require(${JSON.stringify(path.resolve(__dirname, '../src/database'))}).getDatabase().inTransaction}));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1600);
      }
      return sync.call(this,fd);
    };
  `);
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--require', preload, path.resolve(__dirname, '../server.js')], {
    stdio: 'ignore', env: { ...process.env, HOST: '127.0.0.1', PORT: String(port),
      CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1', BRIDGE_RUNNER: '/bin/true',
      CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0' },
  });
  const origin = `http://127.0.0.1:${port}`;
  let deleting;
  try {
    for (let attempt = 0; attempt < 150; attempt++) {
      try { if ((await fetch(origin + '/api/auth/session')).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    deleting = fetch(origin + '/api/sessions/' + owner.id, { method: 'DELETE',
      headers: { 'Idempotency-Key': 'slow-physical-io-delete', 'X-Task-Created-At': owner.createdAt } });
    for (const marker of [unlinkMarker, syncMarker]) {
      for (let attempt = 0; attempt < 250 && !fs.existsSync(marker); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(fs.existsSync(marker), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(marker)), { isMainThread: false, inTransaction: false });
      assert.throws(() => store.acquirePlatformMaintenance('database_backup', 'test:slow-file-io'),
        error => error.activityCounts?.taskFileCleanups === 1, '物理删除期间必须阻止维护快照');
      assert.equal((await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(800) })).status, 200);
      assert.equal((await fetch(origin + '/api/sessions/' + other.id, { method: 'PUT', signal: AbortSignal.timeout(800),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Writable during ' + path.basename(marker) }) })).status, 200);
    }
    assert.equal((await deleting).status, 200);
    assert.equal(fs.existsSync(exitMarker), true, '清理线程中断后 Web 应继续服务');
    let remaining;
    for (let attempt = 0; attempt < 250; attempt++) {
      remaining = (await (await fetch(origin + '/api/runtime/file-cleanups')).json()).filter(job => job.taskId === owner.id);
      if (!remaining.length) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(remaining.length, 0, '线程退出后必须释放归属并从原清单恢复完成');
  } finally {
    await deleting?.catch(() => {});
    if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; }
  }
});

test('asynchronous deletion yields while preparing files and freezes only its own Task', async () => {
  const owner = task('async-directory', true), other = task('other-task');
  for (let index = 0; index < 2000; index++) fs.writeFileSync(path.join(owner.sessionRoot, `${index}.log`), 'owned');
  const deletion = store.deleteSessionAsync(owner.id, { expectedTaskCreatedAt: owner.createdAt });
  assert.throws(() => store.acquirePlatformMaintenance('database_backup', 'test:during-deletion'), error => error.activityCounts?.taskFilePreparations === 1);
  assert.throws(() => store.queueSessionRun(owner.id, 'must wait', 'during-delete'), error => error.statusCode === 409);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.saveSession(other.id, { name: 'Other Task stays writable' }).name, 'Other Task stays writable');
  assert.equal(await deletion, true);
  assert.equal(store.getSession(owner.id), null);
});

test('a failed rollback fences the Task across restart until all original files are restored', async t => {
  const owner = task('rollback-needs-recovery', true);
  const history = path.join(root, 'data/sessions', owner.id);
  fs.mkdirSync(history, { recursive: true });
  fs.writeFileSync(path.join(history, 'history.log'), 'original history');
  fs.writeFileSync(path.join(owner.sessionRoot, 'task/evidence.log'), 'original evidence');
  const prepare = require('../src/task-file-preparation');
  t.mock.method(prepare, 'syncStaged', async () => { throw new Error('Injected sync failure'); });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', function(source, destination, ...args) {
    if (String(source).includes('.deleting-')) throw Object.assign(new Error('Injected recovery EACCES'), { code: 'EACCES' });
    return rename.call(this, source, destination, ...args);
  });
  const context = { expectedTaskCreatedAt: owner.createdAt, idempotencyKey: 'rollback-recovery' };
  await assert.rejects(store.deleteSessionAsync(owner.id, context), /Injected sync failure/);
  assert.equal(store.getTaskDeletionStatus(owner.id, context).recovering, true);
  assert.equal(store.getSession(owner.id).deletion.state, 'recovering');
  closeDatabase();
  assert.equal(store.getSession(owner.id).deletion.state, 'recovering', '重启不能解除尚未恢复的文件保护');
  assert.throws(() => store.saveSession(owner.id, { notes: 'Must not recreate an empty workspace' }),
    error => error.code === 'TASK_FILES_RECOVERY_REQUIRED');
  assert.throws(() => store.queueSessionRun(owner.id, '', 'run-during-recovery'),
    error => error.code === 'TASK_FILES_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(owner.sessionRoot), false);
  t.mock.restoreAll();
  for (let index = 0; index < 5 && store.listTaskFileCleanups(owner.id).length; index++) await store.processTaskFileCleanupsAsync();
  assert.equal(store.listTaskFileCleanups(owner.id).length, 0);
  assert.equal(fs.readFileSync(path.join(history, 'history.log'), 'utf8'), 'original history');
  assert.equal(fs.readFileSync(path.join(owner.sessionRoot, 'task/evidence.log'), 'utf8'), 'original evidence');
  assert.equal(store.getSession(owner.id).deletion.state, 'failed', '恢复完成后保留删除失败信息，并允许正常编辑');
  assert.equal(store.saveSession(owner.id, { notes: 'Restored' }).notes, 'Restored');
});

test('a restore conflict retains protection until the conflicting path is removed', async t => {
  const owner = task('rollback-path-conflict', true);
  fs.writeFileSync(path.join(owner.sessionRoot, 'task/evidence.log'), 'original evidence');
  const prepare = require('../src/task-file-preparation');
  t.mock.method(prepare, 'syncStaged', async () => {
    fs.mkdirSync(owner.sessionRoot);
    throw new Error('Injected conflict after staging');
  });
  await assert.rejects(store.deleteSessionAsync(owner.id), /Injected conflict/);
  assert.equal(store.getSession(owner.id).deletion.state, 'recovering');
  assert.throws(() => store.saveSession(owner.id, { notes: 'Blocked by pending recovery' }),
    error => error.code === 'TASK_FILES_RECOVERY_REQUIRED');
  fs.rmdirSync(owner.sessionRoot);
  t.mock.restoreAll();
  await store.processTaskFileCleanupsAsync();
  assert.equal(fs.readFileSync(path.join(owner.sessionRoot, 'task/evidence.log'), 'utf8'), 'original evidence');
  assert.equal(store.getSession(owner.id).deletion.state, 'failed');
});

test('a missing recovery path cannot be mistaken for a successful restoration', async t => {
  const owner = task('rollback-missing-path', true);
  fs.writeFileSync(path.join(owner.sessionRoot, 'task/evidence.log'), 'original evidence');
  let stagedPath;
  t.mock.method(require('../src/task-file-preparation'), 'syncStaged', async () => {
    const row = getDatabase().prepare("SELECT value FROM metadata WHERE key GLOB 'staged-file-cleanup:*'")
      .all().map(row => JSON.parse(row.value)).find(job => job.taskId === owner.id);
    stagedPath = row.tombstone;
    fs.renameSync(stagedPath, stagedPath + '.displaced');
    throw new Error('Injected unavailable recovery path');
  });
  await assert.rejects(store.deleteSessionAsync(owner.id), /Injected unavailable/);
  assert.equal(store.getSession(owner.id).deletion.state, 'recovering');
  assert.throws(() => store.saveSession(owner.id, { notes: 'Must retain protection' }),
    error => error.code === 'TASK_FILES_RECOVERY_REQUIRED');
  fs.renameSync(stagedPath + '.displaced', stagedPath);
  t.mock.restoreAll();
  await store.processTaskFileCleanupsAsync();
  assert.equal(fs.readFileSync(path.join(owner.sessionRoot, 'task/evidence.log'), 'utf8'), 'original evidence');
  assert.equal(store.getSession(owner.id).deletion.state, 'failed');
});

test('automatic retention and forced sweeps preserve explicitly paused cleanup', () => {
  const owner = task('paused-file-cleanup', true);
  for (let index = 0; index < 300; index++) fs.writeFileSync(path.join(owner.sessionRoot, `${index}.log`), 'owned');
  store.deleteSession(owner.id);
  const db = getDatabase();
  const row = db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'staged-file-cleanup:%'").all()
    .find(row => JSON.parse(row.value).taskId === owner.id);
  const job = JSON.parse(row.value); job.paused = true; job.nextAttemptAt = '2099-01-01T00:00:00.000Z';
  fs.writeFileSync(path.join(root, 'data/task-file-cleanups', job.id, 'job.json'), JSON.stringify(job));
  db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(job), row.key);
  cleanup.sweep(db, () => '', { force: true });
  store.performTaskRetentionCleanup({ owner: 'test:paused-file-cleanup' });
  const actual = JSON.parse(fs.readFileSync(path.join(root, 'data/task-file-cleanups', job.id, 'job.json')));
  assert.equal(actual.processedEntries, job.processedEntries);
  store.setTaskFileCleanupPaused(job.id, true);
  closeDatabase();
  assert.equal(store.listTaskFileCleanups(owner.id)[0].paused, true);
  store.setTaskFileCleanupPaused(job.id, false);
  for (let attempt = 0; attempt < 5; attempt++) store.processTaskFileCleanups();
  assert.equal(store.listTaskFileCleanups(owner.id).length, 0);
});

test('shared-file deletion keeps HTTP requests and unrelated writes responsive', async () => {
  const owner = outputs('http-delete', 100), other = task('http-other');
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, [path.resolve(__dirname, '../server.js')], { stdio: 'ignore', env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1',
    BRIDGE_RUNNER: '/bin/true', CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  } });
  const origin = `http://127.0.0.1:${port}`;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      try { if ((await fetch(origin + '/api/auth/session')).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    const deleting = fetch(origin + '/api/sessions/' + owner.id, { method: 'DELETE', headers: { 'Idempotency-Key': 'http-responsive-delete' } });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (getDatabase().prepare('SELECT 1 FROM metadata WHERE key=?').get('task_deletion_preparation:' + owner.id)) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal((await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(1500) })).status, 200);
    const write = await fetch(origin + '/api/sessions/' + other.id, { method: 'PUT', signal: AbortSignal.timeout(1500),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Still writable' }) });
    assert.equal(write.status, 200);
    assert.equal((await deleting).status, 200);
    const asynchronous = task('preferred-async-delete', true);
    for (let index = 0; index < 1000; index++) fs.writeFileSync(path.join(asynchronous.sessionRoot, `${index}.log`), 'owned');
    const headers = { 'Idempotency-Key': 'preferred-async-delete', 'X-Task-Created-At': asynchronous.createdAt, Prefer: 'respond-async' };
    const accepted = await fetch(origin + '/api/sessions/' + asynchronous.id, { method: 'DELETE', headers });
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).accepted, true);
    let status;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await fetch(origin + '/api/sessions/' + asynchronous.id + '/deletion', { headers });
      assert.equal(response.status, 200);
      status = await response.json();
      if (status.deleted) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.equal(status.deleted, true);
  } finally {
    if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; }
  }
});

test('a reference added between staging batches prevents deletion and restores staged files', async () => {
  const owner = outputs('racing-delete', 20);
  const stage = cleanup.stagePrepared; let injected = false;
  cleanup.stagePrepared = function(...args) {
    const value = stage(...args);
    if (!injected) {
      injected = true; outputs('late-reader', 0);
      getDatabase().prepare('UPDATE skill_reports SET payload_json=? WHERE id=?').run(JSON.stringify({ artifacts: [
        { path: path.join(workspace, 'task', owner.id, '19.log') },
      ] }), 'late-reader');
    }
    return value;
  };
  try { await assert.rejects(store.deleteSessionAsync(owner.id), error => error.statusCode === 409 && /referenced/.test(error.message)); }
  finally { cleanup.stagePrepared = stage; }
  assert.ok(store.getSession(owner.id));
  assert.equal(store.getTaskDeletionStatus(owner.id).failed, true);
  assert.equal(store.saveSession(owner.id, { name: 'Preserved after conflict' }).name, 'Preserved after conflict');
  for (let index = 0; index < 20; index++) assert.equal(fs.readFileSync(path.join(workspace, 'task', owner.id, `${index}.log`), 'utf8'), 'evidence');
});

test('a crash after asynchronous staging restores the original Task on restart', () => {
  const owner = outputs('crashed-delete', 10);
  closeDatabase();
  const result = spawnSync(process.execPath, ['-e', `
    const store=require(${JSON.stringify(path.resolve(__dirname, '../src/store'))});
    const cleanup=require(${JSON.stringify(path.resolve(__dirname, '../src/task-file-cleanup'))});
    const stage=cleanup.stagePrepared;
    cleanup.stagePrepared=(...args)=>{stage(...args);process.exit(91)};
    store.deleteSessionAsync('crashed-delete').catch(error=>{console.error(error.message);process.exitCode=1});
  `], { env: process.env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 91, result.stderr);
  assert.ok(store.getSession(owner.id));
  for (let index = 0; index < 10; index++) assert.equal(fs.readFileSync(path.join(workspace, 'task', owner.id, `${index}.log`), 'utf8'), 'evidence');
  assert.equal(store.getSession(owner.id).deletion.state, 'failed', '恢复后应显示删除已中断，并允许重试');
});

test('report deletion looks up its child resources without scanning other Tasks', () => {
  const plan = getDatabase().prepare('EXPLAIN QUERY PLAN SELECT rowid FROM skill_report_artifact_resources WHERE report_id=?').all('missing-report');
  assert.ok(plan.every(step => !/\bSCAN\b/.test(step.detail)), JSON.stringify(plan));
});

test('cycle deletion renews its lease while preparing Task files asynchronously', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const owner = outputs('cycle-lease-task', 1);
  const cycle = store.createReleaseCycle({ id: 'async-cycle-lease', releaseKey: 'lease', taskTemplate: {
    name: 'Cycle', objective: 'Lease continuity', workingDir: workspace,
  } });
  store.linkTaskToReleaseCycle(owner.id, cycle.id);
  const accepted = store.deleteReleaseCycle(cycle.id, { idempotencyKey: 'async-cycle-lease' });
  const job = store.claimReleaseCycleDeletions('lease-owner').find(value => value.id === accepted.deletionId);
  const state = require('../src/task-deletion-state');
  const identity = state.processIdentity;
  state.processIdentity = () => {
    t.mock.timers.tick(40000);
    assert.deepEqual(store.claimReleaseCycleDeletions('must-not-take-over'), []);
    return identity();
  };
  try { assert.equal((await store.processReleaseCycleDeletion(job, 'lease-owner')).deleted, true); }
  finally { state.processIdentity = identity; }
});
