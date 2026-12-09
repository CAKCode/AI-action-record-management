const test = require('node:test');
const assert = require('node:assert/strict');
const { nextCronAt, cronMatchesAt } = require('../src/task-series');

test('Cron returns both repeated local minutes in UTC order across daylight saving folds', () => {
  const examples = [
    ['30 1 * * *', 'America/New_York', '2026-11-01T05:29:59Z', '2026-11-01T05:30:00.000Z'],
    ['30 1 * * *', 'America/New_York', '2026-11-01T05:30:00Z', '2026-11-01T06:30:00.000Z'],
    ['30 1 * * *', 'America/New_York', '2026-11-01T06:30:00Z', '2026-11-02T06:30:00.000Z'],
    ['* * * * *', 'America/New_York', '2026-11-01T05:59:30Z', '2026-11-01T06:00:00.000Z'],
    ['0,30 1 * * *', 'America/New_York', '2026-11-01T05:31:00Z', '2026-11-01T06:00:00.000Z'],
    ['45 1 * * *', 'Australia/Lord_Howe', '2026-04-04T14:46:00Z', '2026-04-04T15:15:00.000Z'],
    ['30 2 * * *', 'America/New_York', '2026-03-08T06:00:00Z', '2026-03-09T06:30:00.000Z'],
    ['0 23 * * *', 'Asia/Shanghai', '2026-11-01T05:31:00Z', '2026-11-01T15:00:00.000Z'],
    ['0 0 29 2 *', 'UTC', '2025-03-01T00:00:00Z', '2028-02-29T00:00:00.000Z'],
  ];
  for (const [cron, zone, after, expected] of examples) {
    const actual = nextCronAt(cron, after, zone);
    assert.equal(actual, expected, `${cron} in ${zone} after ${after}`);
    assert.equal(cronMatchesAt(cron, actual, zone), true);
  }
  assert.equal(nextCronAt('30 1 * * *', '2026-11-01T05:31:00Z', 'America/New_York', { skipCurrentDay: true }), '2026-11-02T06:30:00.000Z');
});

test('Cron preserves literal wildcard semantics for full ranges, enumerations and steps', () => {
  const dayList = Array.from({ length: 31 }, (_, index) => index + 1).join(',');
  const examples = [
    ['0 0 1-31 * 1', '2026-12-08', '2026-12-09'],
    ['0 0 9 * 0-6', '2026-12-09', '2026-12-10'],
    [`0 0 ${dayList} * 1`, '2026-12-08', '2026-12-09'],
    ['0 0 9 * 0,1,2,3,4,5,6', '2026-12-09', '2026-12-10'],
    ['0 0 * * 1', '2026-12-08', '2026-12-14'],
    ['0 0 9 * *', '2026-12-09', '2027-01-09'],
    ['0 0 9 * 1', '2026-12-09', '2026-12-14'],
    ['0 0 */2 * 1', '2026-12-08', '2026-12-21'],
    ['0 0 9 * */2', '2026-12-09', '2027-01-09'],
  ];
  for (const [expression, after, expected] of examples) {
    assert.equal(nextCronAt(expression, new Date(after + 'T00:00:00Z'), 'UTC'), expected + 'T00:00:00.000Z', expression);
  }
});

test('scheduler upgrade repairs persisted dates once and preserves manual-day skips and ordinary plans', context => {
  const fs = require('node:fs'), path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync('/tmp/cron-day-upgrade-');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  const script = `
    const OriginalDate=Date;
    global.Date=class extends OriginalDate {
      constructor(...args){super(...(args.length?args:['2026-12-08T12:00:00Z']));}
      static now(){return new OriginalDate('2026-12-08T12:00:00Z').getTime();}
    };
    const assert=require('node:assert/strict'),store=require('./src/store'),{getDatabase}=require('./src/database');
    function cycle(id){return store.createReleaseCycle({id,name:id,releaseKey:id,project:'fixture',
      taskTemplate:{name:'Fixture',objective:'Cron only',workingDir:'.',testType:'regression'}});}
    cycle('range');cycle('manual');cycle('closed');
    for(const [id,owner,cron] of [['range-old','range','0 0 1-31 * 1'],['manual-old','manual','0 23 1-31 * 1'],['weekly','range','0 0 * * 1']]){
      store.createTaskSeriesSchedule(owner,{id,cron,timezone:'UTC'});
    }
    const db=getDatabase();
    store.createTaskSeriesSchedule('closed',{id:'closed-old',cron:'0 0 1-31 * 1',timezone:'UTC'});
    db.prepare('UPDATE task_series_schedules SET next_run_at=?').run('2026-12-14T00:00:00.000Z');
    db.prepare('UPDATE release_cycles SET last_immediate_run_at=? WHERE id=?').run('2026-12-08T11:00:00.000Z','manual');
    store.closeReleaseCycle('closed');
    store.claimDueTaskSeriesSchedules('upgrade-fixture');
    const next=id=>db.prepare('SELECT next_run_at FROM task_series_schedules WHERE id=?').get(id).next_run_at;
    assert.equal(next('range-old'),'2026-12-09T00:00:00.000Z');
    assert.equal(next('manual-old'),'2026-12-09T23:00:00.000Z');
    assert.equal(next('weekly'),'2026-12-14T00:00:00.000Z');
    store.reopenReleaseCycle('closed',{restoreSchedules:true});
    assert.equal(next('closed-old'),'2026-12-09T00:00:00.000Z');
    const count=()=>db.prepare(\"SELECT COUNT(*) AS n FROM audit_events WHERE kind='task_series_schedule.cron_repaired'\").get().n;
    assert.equal(count(),2);store.claimDueTaskSeriesSchedules('upgrade-fixture');assert.equal(count(),2);
    require('./src/database').closeDatabase();
  `;
  const environment = { ...process.env };
  require('./fixtures/isolated-platform-env.cjs').clearInheritedDeploymentSettings(environment);
  Object.assign(environment, { CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_TASK_WORKSPACE_ROOTS: workspace, SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills') });
  const result = spawnSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), env: environment, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
