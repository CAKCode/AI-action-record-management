const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('ten Kubernetes slots keep additional tasks queued and allow a reserved Session to continue', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kube-pool-'));
  process.env.CODEX_DESK_DATA_DIR = path.join(root, 'data');
  process.env.CODEX_DESK_RUNTIME_DIR = path.join(root, 'runtime');
  process.env.CODEX_TASK_WORKSPACE_ROOTS = root;
  process.env.CODEX_SESSION_POD_BACKEND = 'kubernetes';
  process.env.CONNECT2CLI_POOL_SIZE = '10';
  const store = require('../src/store');
  const { getDatabase, closeDatabase } = require('../src/database');
  const db = getDatabase();
  t.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });
  for (let n = 1; n <= 10; n++) {
    db.prepare('INSERT INTO kube_idle_slots(slot,observed_at) VALUES (?,?)').run(n, Date.now());
  }
  for (let n = 1; n <= 11; n++) {
    const id = 'task-' + n;
    store.saveSession(id, { name: id, objective: 'Test queue', workingDir: root });
    store.queueSessionRun(id, 'Run', 'run-' + n);
  }
  // All 11 might already have been claimed by competing worker startups.
  const commands = store.claimPendingCommands('worker', 11);
  function begin(command) {
    assert.equal(store.acquireTaskLease(command.task_id, 'worker'), true);
    return store.beginSessionTurn({ taskId: command.task_id, commandId: command.id, workerId: 'worker',
      persistentSessionKey: 'single:' + command.task_id, createInitialAttempt: true, input: 'Run' });
  }
  for (const c of commands.slice(0, 10)) begin(c);
  const overflow = commands[10];
  assert.throws(() => begin(overflow), { code: 'POD_POOL_FULL' });
  assert.equal(store.getSession(overflow.task_id).status, 'queued');
  assert.equal(db.prepare('SELECT count(*) AS n FROM turns WHERE task_id=?').get(overflow.task_id).n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM kube_session_slots').get().n, 10);
  store.releaseTaskLease(overflow.task_id, 'worker');
  db.prepare("UPDATE commands SET status='pending' WHERE id=?").run(overflow.id);
  assert.deepEqual(store.claimPendingCommands('worker', 1), []);
  db.prepare("UPDATE tasks SET status='completed',persistent_session_key='single:archive',archived_at='archive-time' WHERE id=?").run(overflow.task_id);
  assert.throws(() => store.restoreCompletedSession(overflow.task_id, {connectCli:true,prepareOnly:true}), {code:'POD_POOL_FULL'});
  assert.equal(store.getSession(overflow.task_id).status, 'completed');
  db.prepare("UPDATE tasks SET status='queued',persistent_session_key='',archived_at='' WHERE id=?").run(overflow.task_id);
  const { reserve } = require('../src/kube-slots');
  db.transaction(() => reserve(db, commands[0].task_id, 'single:' + commands[0].task_id)).immediate();
  db.prepare('DELETE FROM kube_session_slots WHERE slot=3').run();
  db.prepare('UPDATE kube_idle_slots SET observed_at=0 WHERE slot=3').run();
  assert.deepEqual(store.claimPendingCommands('worker', 1), []);
  db.prepare('UPDATE kube_idle_slots SET observed_at=? WHERE slot=3').run(Date.now());
  const [next] = store.claimPendingCommands('worker', 1);
  assert.equal(next.id, overflow.id);
  begin(next);
  assert.equal(db.prepare('SELECT slot FROM kube_session_slots WHERE task_id=?').get(next.task_id).slot, 3);
  const first = commands[0].task_id, key = 'single:'+first;
  db.prepare("UPDATE tasks SET status='waiting_input',lease_owner=NULL,current_pid=NULL,last_finished_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(first);
  db.prepare("UPDATE commands SET status='completed' WHERE task_id=?").run(first);
  const release = store.claimIdleTaskRuntime(first);
  assert.ok(release.reservationId);
  db.prepare("UPDATE metadata SET value=json_set(value,'$.expiresAt','2000-01-01T00:00:00.000Z') WHERE key=?").run('task_runtime_release:'+first);
  assert.throws(() => db.transaction(() => reserve(db,first,key)).immediate(), {code:'POD_POOL_FULL'});
  db.prepare('DELETE FROM kube_session_slots WHERE reservation_id=? AND releasing=1').run(release.reservationId);
  db.transaction(() => reserve(db,first,key)).immediate();
  assert.equal(db.prepare('DELETE FROM kube_session_slots WHERE reservation_id=? AND releasing=1').run(release.reservationId).changes,0);
});
