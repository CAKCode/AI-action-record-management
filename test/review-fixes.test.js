require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GlobalMcpClient } = require('../src/global-mcp-proxy');
const { nextCronAt } = require('../src/task-series');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-review-fixes-'));
Object.assign(process.env, { CODEX_DESK_DATA_DIR:path.join(root,'data'), CODEX_DESK_RUNTIME_DIR:path.join(root,'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS:root, CODEX_TASK_SESSIONS_DIR:path.join(root,'sessions'),
  SOURCE_CODEX_HOME:path.join(root,'source'), WORKSPACE_CODEX_SKILLS_DIR:path.join(root,'skills') });
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { resolveWorkingDir, assertTaskWorkspaceLocation } = require('../src/workspaces');
const { ROOT_DIR, DATA_DIR, RUNTIME_DIR, BACKUP_DIR } = require('../src/paths');
test.after(() => { closeDatabase(); fs.rmSync(root,{recursive:true,force:true}); });
function cycle(id) {
  return store.createReleaseCycle({ id, releaseKey:id, taskTemplate:{name:id,objective:'执行隔离回归',workingDir:root,workspaceMode:'shared'} });
}

test('deploy maintenance fences existing Pod reservations and opens pre-Pod databases before migration', async t => {
  const Database = require('better-sqlite3');
  const file = path.join(root, 'pre-pod.db');
  await store.ensureStorage().backup(file);
  const db = new Database(file);
  t.after(() => db.close());
  db.prepare("INSERT INTO kube_session_slots(slot,task_id,session_key,handle) VALUES (1,'task','key','handle')").run();
  const acquire = () => store.acquirePlatformMaintenance('kubernetes_deploy', 'deploy:test', 90000, db);
  assert.throws(acquire, error => error.statusCode === 409 && error.activityCounts.podSlots === 1);
  db.exec('DROP TABLE kube_session_slots');
  acquire();
  assert.ok(store.releasePlatformMaintenance('deploy:test', db));
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='kube_session_slots'").get(), undefined);
});

test('platform source, storage and symlinks cannot become Task workspaces', () => {
  store.ensureStorage();
  fs.mkdirSync(BACKUP_DIR, {recursive:true});
  for (const directory of [ROOT_DIR,DATA_DIR,RUNTIME_DIR,BACKUP_DIR]) {
    assert.throws(() => assertTaskWorkspaceLocation(path.join(directory,'child')), /platform source or storage/);
    assert.throws(() => resolveWorkingDir(directory), /platform source or storage/);
  }
  const link = path.join(root,'data-link'); fs.symlinkSync(DATA_DIR,link);
  assert.throws(() => resolveWorkingDir(link), /platform source or storage/);
  assert.equal(resolveWorkingDir(root),root);
});

test('stale Task generations cannot queue commands, replay receipts or edit replacements', () => {
  const task = store.saveSession('generation-guard',{name:'新任务',objective:'新上下文',workingDir:root});
  const stale = {expectedTaskCreatedAt:'2000-01-01T00:00:00.000Z'};
  assert.throws(() => store.queueSessionRun(task.id,'旧页面输入','old-key',stale), /replaced/);
  assert.throws(() => store.saveSession(task.id,{notes:'旧页面修改'},stale), /replaced/);
  assert.equal(getDatabase().prepare('SELECT COUNT(*) n FROM commands WHERE task_id=?').get(task.id).n,0);
  store.queueSessionRun(task.id,'新输入','new-key',{expectedTaskCreatedAt:task.createdAt});
  assert.throws(() => store.queueSessionRun(task.id,'新输入','new-key',stale), /replaced/);
});

test('pause survives reopening storage and resume skips missed triggers while preserving enabled plans', () => {
  const value=cycle('pause-cycle');
  const task=store.createReleaseCycleTask(value.id,{}, {idempotencyKey:'before-pause'}).session;
  store.createTaskSeriesSchedule(value.id,{id:'pause-enabled',cron:'0 23 * * *',timezone:'Asia/Shanghai'});
  store.createTaskSeriesSchedule(value.id,{id:'pause-disabled',cron:'0 23 * * *',enabled:false});
  const db=getDatabase();
  db.prepare("UPDATE task_series_schedules SET next_run_at='2000-01-01T00:00:00.000Z' WHERE release_cycle_id=?").run(value.id);
  assert.equal(store.pauseReleaseCycle(value.id,{expectedCreatedAt:value.createdAt}).status,'paused');
  assert.equal(store.getSession(task.id).releaseCycleStatus,'paused');
  const audit=db.prepare("SELECT COUNT(*) n FROM audit_events WHERE kind='release_cycle.paused'").get().n;
  store.pauseReleaseCycle(value.id);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_events WHERE kind='release_cycle.paused'").get().n,audit);
  assert.equal(store.listReleaseCycles({status:'paused'}).length,1);
  assert.equal(store.listReleaseCycles({status:'active'}).some(item=>item.id===value.id),false);
  assert.deepEqual(store.claimDueTaskSeriesSchedules('paused-worker'),[]);
  assert.throws(()=>store.createReleaseCycleTask(value.id,{}, {idempotencyKey:'while-paused'}),/paused/);
  assert.equal(store.getSession(task.id).status,'queued');
  closeDatabase();
  assert.equal(store.getReleaseCycle(value.id).status,'paused');
  const before=Date.now();
  const resumed=store.resumeReleaseCycle(value.id,{expectedCreatedAt:value.createdAt});
  assert.equal(resumed.status,'active');
  assert.ok(Date.parse(resumed.schedules.find(item=>item.id==='pause-enabled').nextRunAt)>before);
  assert.equal(resumed.schedules.find(item=>item.id==='pause-disabled').enabled,false);
  assert.deepEqual(store.claimDueTaskSeriesSchedules('resumed-worker'),[]);
  assert.throws(()=>store.pauseReleaseCycle(value.id,{expectedCreatedAt:'stale'}),/replaced/);
  store.pauseReleaseCycle(value.id); store.closeReleaseCycle(value.id);
  assert.throws(()=>store.resumeReleaseCycle(value.id),/open release cycle/);
});

test('manual cycle Task identity rejects cross-cycle and changed-payload reuse', () => {
  cycle('identity-a');cycle('identity-b');
  const body={taskId:'cycle-task-identity',objective:'原始任务'};
  const first=store.createReleaseCycleTask('identity-a',body,{idempotencyKey:'cycle-identity'});
  assert.equal(store.createReleaseCycleTask('identity-a',body,{idempotencyKey:'cycle-identity'}).session.id,first.session.id);
  assert.throws(()=>store.createReleaseCycleTask('identity-b',body,{idempotencyKey:'other-cycle'}),/another release cycle/);
  assert.throws(()=>store.createReleaseCycleTask('identity-a',{...body,objective:'不同指令'},{idempotencyKey:'cycle-identity'}),/different/);
  assert.throws(() => store.createReleaseCycleTask('identity-b', { scheduleId: 'scheduler-owned' }), error => error.statusCode === 400);
  store.requestSessionStop(first.session.id);
  store.deleteSession(first.session.id);
  assert.throws(() => store.createReleaseCycleTask('identity-a', body, {idempotencyKey:'cycle-identity'}),
    error => error.statusCode === 409 && /deleted or replaced/.test(error.message));
  assert.equal(store.getSession(first.session.id), null);
});

test('reopening preserves linked Tasks and restores only previously enabled schedules when requested', () => {
  const value = cycle('reopen-cycle');
  const previousTask = store.createReleaseCycleTask(value.id, {}, { idempotencyKey: 'before-close' }).session;
  const plan = store.createTaskSeriesSchedule(value.id, { id: 'reopen-enabled', cron: '0 23 * * *' });
  store.createTaskSeriesSchedule(value.id, { id: 'reopen-disabled', cron: '0 23 * * *', enabled: false });
  let closed = store.closeReleaseCycle(value.id);
  assert.throws(() => store.reopenReleaseCycle(value.id, { closedAt: '2000-01-01T00:00:00.000Z' }), /changed/);
  const reopened = store.reopenReleaseCycle(value.id, { closedAt: closed.closedAt, restoreSchedules: true }, { expectedCreatedAt: value.createdAt });
  assert.equal(reopened.status, 'active');
  assert.equal(reopened.taskCount, 1);
  assert.equal(store.getSession(previousTask.id).releaseCycleId, value.id);
  assert.equal(reopened.schedules.find(item => item.id === plan.id).enabled, true);
  assert.equal(reopened.schedules.find(item => item.id === plan.id).nextRunAt, plan.nextRunAt);
  assert.equal(reopened.schedules.find(item => item.id === 'reopen-disabled').enabled, false);

  closed = store.closeReleaseCycle(value.id);
  const withoutSchedule = store.reopenReleaseCycle(value.id, { closedAt: closed.closedAt });
  assert.equal(withoutSchedule.status, 'active');
  assert.ok(withoutSchedule.schedules.every(item => !item.enabled));
});

test('server requests sharing a pending client ID never settle the client response', () => {
  const writes=[];let settled=false;
  const context={pending:new Map([[7,{resolve:()=>{settled=true;},reject:()=>{},timer:undefined}]]),child:{stdin:{write:value=>writes.push(JSON.parse(value))}}};
  GlobalMcpClient.prototype.receive.call(context,JSON.stringify({id:7,method:'server/elicitation/request',params:{}}));
  assert.equal(settled,false);assert.equal(context.pending.size,1);assert.equal(writes[0].error.code,-32601);
  GlobalMcpClient.prototype.receive.call(context,JSON.stringify({id:7,result:{ok:true}}));
  assert.equal(settled,true);assert.equal(context.pending.size,0);
});

test('Cron finds leap days and skips nonexistent DST wall times', () => {
  assert.equal(nextCronAt('0 0 29 2 *',new Date('2026-11-26T00:00:00Z'),'Asia/Shanghai'),'2028-02-28T16:00:00.000Z');
  assert.equal(nextCronAt('30 2 * * *',new Date('2026-03-08T06:59:59Z'),'America/New_York'),'2026-03-09T06:30:00.000Z');
  assert.equal(nextCronAt('30 2 * * *',new Date('1969-04-27T06:59:59Z'),'America/New_York'),'1969-04-28T06:30:00.000Z');
});

test('server-side filters find Tasks beyond 500 rows and business counts include all pages', () => {
  const db=getDatabase();
  store.saveSession('old-filtered-task',{name:'较早任务',objective:'分页验证',workingDir:root,project:'older-business',tags:['rare'],testType:'feature'});
  const row=db.prepare('SELECT * FROM tasks WHERE id=?').get('old-filtered-task'), columns=Object.keys(row);
  const insert=db.prepare('INSERT INTO tasks ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
  db.transaction(()=>{for(let i=0;i<510;i++){
    const copy={...row,id:'newer-task-'+i,project:'newer-business',tags_json:'[]',test_type:'regression',created_at:new Date(Date.UTC(2030,0,1,0,i)).toISOString()};
    insert.run(...columns.map(column=>copy[column]));
  }})();
  assert.equal(store.listSessions({limit:100,offset:500,view:'current'}).some(task=>task.id==='old-filtered-task'),true);
  assert.deepEqual(store.listSessions({project:'older-business',tag:'rare',testType:'feature',origin:'standalone',view:'current'}).map(task=>task.id),['old-filtered-task']);
  const catalog=store.taskCatalog();
  assert.equal(catalog.businesses.find(item=>item.project==='newer-business').current,510);
  assert.ok(catalog.projects.includes('older-business'));assert.ok(catalog.tags.includes('custom:rare'));
  assert.equal(store.countSessions({project:'older-business',tag:'rare'}),1);
  assert.throws(()=>store.listSessions({origin:'invalid'}), /Unsupported task origin/);
});
