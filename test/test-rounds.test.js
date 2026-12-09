require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-rounds-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, { CODEX_DESK_DATA_DIR:path.join(root,'data'), CODEX_DESK_RUNTIME_DIR:path.join(root,'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS:workspace, SOURCE_CODEX_HOME:path.join(root,'source'), WORKSPACE_CODEX_SKILLS_DIR:path.join(root,'skills') });
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { createTestRound, listTestRounds } = require('../src/test-rounds');
test.after(() => { closeDatabase(); fs.rmSync(root,{recursive:true,force:true}); });

function task(id) { store.saveSession(id,{name:id,objective:'测试轮次',workingDir:workspace}); return getDatabase(); }

function publishRunResults(taskId, roundId, runId, outcomes, status = 'failed') {
  const db = getDatabase(), reportId = crypto.randomUUID();
  const filePath = path.join(root, `${reportId}.html`);
  const tests = Object.fromEntries(Object.entries(outcomes).map(([nodeid, result]) => [nodeid, [{ result }]]));
  const content = `<div data-jsonblob="${JSON.stringify({ tests }).replace(/"/g, '&quot;')}"></div>`;
  fs.writeFileSync(filePath, content);
  const metrics = ['Passed','Failed','Error','Skipped'].map(result => ({key:result.toLowerCase(), value:Object.values(outcomes).filter(value => value === result).length}));
  metrics.push({key:'total',value:Object.keys(outcomes).length});
  const payload = { metrics, testRoundId: roundId, artifacts: [{ key: 'html', kind: 'pytest-html', path: filePath }] };
  db.prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,
    skill_id,skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at,step_run_id)
    VALUES (?,?,?,1,?,2,'fixture-test',1,?,'test-result',?,'Fixture','Fixture',?,?,?)`)
    .run(reportId, taskId, reportId, reportId, 'a'.repeat(64), status, JSON.stringify(payload), '2026-11-25T01:00:00Z', runId);
  db.prepare(`INSERT INTO skill_report_artifacts(id,task_id,report_id,artifact_key,label,kind,file_name,
    media_type,managed_path,bytes,sha256,created_at) VALUES (?,?,?,'html','HTML','pytest-html',?,'text/html',?,?,?,?)`)
    .run(`artifact-${reportId}`, taskId, reportId, path.basename(filePath), filePath, Buffer.byteLength(content),
      crypto.createHash('sha256').update(content).digest('hex'), '2026-11-25T01:00:00Z');
  db.prepare('UPDATE step_runs SET status=?, finished_at=? WHERE id=?').run(status, '2026-11-25T01:00:00Z', runId);
}

test('one rerun round contains independent groups and preserves the planned total before dispatch', () => {
  const db=task('round-groups');
  const initial=createTestRound(db,'round-groups',{key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:100}]});
  db.prepare("UPDATE step_runs SET status='failed' WHERE test_round_id=?").run(initial.id);
  const plan={key:'rerun-1',kind:'rerun',sourceRoundId:initial.id,groups:[
    {key:'normal',targetCount:2,sourceRunId:initial.groups[0].id,nodeids:['case-a','case-b']},
    {key:'mirror',targetCount:1,sourceRunId:initial.groups[0].id,nodeids:['case-c']},
  ]};
  // 两个 mark 都归第一轮，尚未启动时分母已确定。
  const rerun=createTestRound(db,'round-groups',plan);
  assert.equal(rerun.number,1); assert.equal(rerun.targetCount,3); assert.equal(rerun.groups.length,2);
  assert.equal(rerun.status,'pending'); assert.equal(createTestRound(db,'round-groups',plan).id,rerun.id);
  assert.equal(listTestRounds(db,'round-groups').length,2);
  db.prepare("UPDATE step_runs SET status='failed' WHERE id=?").run(rerun.groups[0].id);
  assert.equal(listTestRounds(db,'round-groups')[1].status,'running');
  db.prepare("UPDATE step_runs SET status='cancelled' WHERE id=?").run(rerun.groups[1].id);
  assert.equal(listTestRounds(db,'round-groups')[1].status,'incomplete');
  // 真正再重跑时才获得编号 2。
  const next=createTestRound(db,'round-groups',{key:'rerun-2',kind:'rerun',sourceRoundId:rerun.id,
    groups:[{key:'normal',targetCount:1,sourceRunId:rerun.groups[0].id,nodeids:['case-a']}]});
  assert.equal(next.number,2);
});

test('invalid sources, duplicate selections and changing an existing plan are rejected', () => {
  const db=task('round-validation');
  const initial=createTestRound(db,'round-validation',{key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:10}]});
  assert.throws(()=>createTestRound(db,'round-validation',{key:'early',kind:'rerun',sourceRoundId:initial.id,
    groups:[{key:'a',targetCount:1,sourceRunId:initial.groups[0].id,nodeids:['case-a']}]}),/must finish/);
  db.prepare("UPDATE step_runs SET status='failed' WHERE test_round_id=?").run(initial.id);
  assert.throws(()=>createTestRound(db,'round-validation',{key:'bad',kind:'rerun',sourceRoundId:'missing',groups:[{key:'a',targetCount:1}]}),/source round/);
  const group={key:'a',targetCount:1,sourceRunId:initial.groups[0].id,nodeids:['same-nodeid']};
  assert.throws(()=>createTestRound(db,'round-validation',{key:'duplicate',kind:'rerun',sourceRoundId:initial.id,groups:[group,{...group,key:'b'}]}),/Overlapping/);
  assert.throws(()=>createTestRound(db,'round-validation',{key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:20}]}),/different plan/);
  assert.equal(listTestRounds(db,'round-validation').length,1);
});

test('zero-case groups remain in the plan without blocking completion or another rerun', async () => {
  const taskId = 'empty-execution-groups', db = task(taskId);
  const initial = store.planTaskTestRound(taskId, { key: 'initial', kind: 'initial', groups: [
    { key: 'normal', targetCount: 1 }, { key: 'mirror', targetCount: 0, nodeids: [] },
  ] });
  const normal = initial.groups.find(group => group.key === 'normal'), empty = initial.groups.find(group => group.key === 'mirror');
  assert.equal(initial.status, 'pending');
  assert.equal(empty.status, 'succeeded'); assert.equal(empty.notNeeded, true);
  publishRunResults(taskId, initial.id, normal.id, { test_a: 'Failed' });
  assert.equal((await store.taskTestResults(taskId)).complete, true);
  const rerun = store.planTaskTestRound(taskId, { key: 'rerun-1', kind: 'rerun', sourceRoundId: initial.id, groups: [
    { key: 'normal', targetCount: 1, nodeids: ['test_a'], sourceRunId: normal.id },
    { key: 'mirror', targetCount: 0, nodeids: [], sourceRunId: empty.id },
  ] });
  const selected = rerun.groups.find(group => group.key === 'normal');
  assert.equal(rerun.status, 'pending');
  publishRunResults(taskId, rerun.id, selected.id, { test_a: 'Passed' }, 'succeeded');
  const result = await store.taskTestResults(taskId);
  assert.equal(result.complete, true); assert.equal(result.final.total, 1); assert.equal(result.final.passed, 1);
  assert.equal(result.rounds[1].groups.find(group => group.key === 'mirror').complete, true);
  assert.equal(listTestRounds(db, taskId)[1].status, 'succeeded');
  assert.equal(store.planTaskTestRound(taskId, { key: 'rerun-2', kind: 'rerun', sourceRoundId: rerun.id,
    groups: [{ key: 'normal', targetCount: 1, nodeids: ['test_a'], sourceRunId: selected.id }] }).number, 2);
  assert.throws(() => store.registerExternalAttempt({ taskId, stepRunId: empty.id,
    logPath: path.join(root, 'empty-group.log') }), /zero|empty|no execution/i);
});

test('historical empty groups are repaired only when they have no execution or report evidence', () => {
  const taskId = 'historical-empty-groups', db = task(taskId);
  const initial = createTestRound(db, taskId, { key: 'initial', kind: 'initial', groups: [
    { key: 'unused', targetCount: 0 }, { key: 'with-report', targetCount: 0 },
  ] });
  db.prepare("UPDATE step_runs SET status='pending',finished_at='' WHERE test_round_id=?").run(initial.id);
  const used = initial.groups.find(group => group.key === 'with-report');
  publishRunResults(taskId, initial.id, used.id, { unexpected: 'Passed' }, 'pending');
  require('../src/test-rounds').initializeTestRounds(db);
  const groups = listTestRounds(db, taskId)[0].groups;
  assert.equal(groups.find(group => group.key === 'unused').status, 'succeeded');
  assert.equal(groups.find(group => group.key === 'with-report').status, 'pending');
});

test('a planned round has a known total before HTML exists but never claims a complete final result', async () => {
  task('round-no-html');
  store.planTaskTestRound('round-no-html',{key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:100},{key:'gw53',targetCount:20}]});
  // 全部组尚未生成 HTML 时，保留已收集总数和未知结果。
  const result=await store.taskTestResults('round-no-html');
  assert.equal(result.final.total,120); assert.equal(result.final.unknown,120); assert.equal(result.complete,false);
  assert.equal(result.rounds[0].targetCount,120); assert.equal(result.rounds[0].groups.length,2);
  assert.equal(result.rounds[0].counts.total,120); assert.equal(result.rounds[0].counts.unknown,120);
  assert.equal(result.rounds[0].groups.find(group => group.key === 'gw51').counts.unknown,100);
});

test('partial or excess HTML results cannot complete a planned round', async () => {
  const taskId = 'partial-round-results';
  task(taskId);
  const round = store.planTaskTestRound(taskId, { key:'initial', kind:'initial', groups:[{key:'gw51', targetCount:100}] });
  // 模拟 pytest 提前结束，只归档一例结果；剩余 99 例必须保留为未知。
  publishRunResults(taskId, round.id, round.groups[0].id, {'test_a':'Passed'});
  const result = await store.taskTestResults(taskId);
  assert.equal(result.final.total,100); assert.equal(result.final.passed,1); assert.equal(result.final.unknown,99);
  assert.equal(result.complete,false); assert.equal(result.rounds[0].complete,false);
  assert.equal(result.rounds[0].counts.total,100); assert.equal(result.rounds[0].groups[0].complete,false);
  assert.equal(store.listSkillReports(taskId)[0].testRoundId,round.id);

  // 实际结果多于计划时也不能报完整，且不能通过截断隐藏额外用例。
  const extraTask = 'excess-round-results'; task(extraTask);
  const extra = store.planTaskTestRound(extraTask, {key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:1}]});
  publishRunResults(extraTask, extra.id, extra.groups[0].id, {'test_a':'Passed','test_b':'Failed'});
  const excess = await store.taskTestResults(extraTask);
  assert.equal(excess.complete,false); assert.equal(excess.rounds[0].counts.total,2);
});

test('completeness requires every execution group to match its own plan and finish normally', async () => {
  const taskId = 'group-result-completeness'; task(taskId);
  const round = store.planTaskTestRound(taskId, {key:'initial',kind:'initial',groups:[
    {key:'gw51',targetCount:2},{key:'gw53',targetCount:2},
  ]});
  const first = round.groups.find(group => group.key === 'gw51'), second = round.groups.find(group => group.key === 'gw53');
  // 总计四例与计划相同，也不能掩盖单组多收、另一组少收。
  publishRunResults(taskId, round.id, first.id, {'test_a':'Passed','test_b':'Failed','test_c':'Passed'});
  publishRunResults(taskId, round.id, second.id, {'test_d':'Passed'});
  const mismatch = await store.taskTestResults(taskId);
  assert.equal(mismatch.final.total,4); assert.equal(mismatch.complete,false);

  const validTask = 'complete-round-results'; const db = task(validTask);
  const valid = store.planTaskTestRound(validTask, {key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:2}]});
  // 正常执行且两例均收齐时，Fail 也是可信业务结果，应允许标记完整。
  publishRunResults(validTask, valid.id, valid.groups[0].id, {'test_a':'Passed','test_b':'Failed'});
  assert.equal((await store.taskTestResults(validTask)).complete,true);
  // 取消、丢失或尚未结束的执行不能借完整 HTML 提前结束整轮。
  for (const status of ['cancelled','lost','pending','running']) {
    db.prepare('UPDATE step_runs SET status=? WHERE id=?').run(status, valid.groups[0].id);
    assert.equal((await store.taskTestResults(validTask)).complete,false, status);
  }
});

test('same-size substituted NodeIDs cannot overwrite cases outside the sealed selection', async () => {
  const taskId = 'wrong-rerun-selection'; task(taskId);
  const initial = store.planTaskTestRound(taskId, {key:'initial',kind:'initial',groups:[
    {key:'gw51',targetCount:2,nodeids:['test_a','test_b']},
  ]});
  publishRunResults(taskId, initial.id, initial.groups[0].id, {test_a:'Failed',test_b:'Passed'});
  const rerun = store.planTaskTestRound(taskId, {key:'rerun-1',kind:'rerun',sourceRoundId:initial.id,groups:[
    {key:'a',targetCount:1,sourceRunId:initial.groups[0].id,nodeids:['test_a']},
  ]});
  // 计划重跑 A，却上传 B 的结果；B 的原始 Pass 必须保留，A 仍未收齐。
  publishRunResults(taskId, rerun.id, rerun.groups[0].id, {test_b:'Failed'});
  const result = await store.taskTestResults(taskId);
  assert.equal(result.complete,false); assert.equal(result.rounds[1].complete,false);
  assert.equal(result.final.total,2); assert.equal(result.final.passed,1); assert.equal(result.final.failed,1);
  assert.equal(result.rounds[1].counts.total,1); assert.equal(result.rounds[1].counts.unknown,1);
  assert.ok(result.failures.some(failure => failure.code === 'PYTEST_SELECTION_MISMATCH'));
});

test('valid selected cases still update results when a rerun also contains an unexpected case', async () => {
  const taskId = 'mixed-rerun-selection'; task(taskId);
  const initial = store.planTaskTestRound(taskId, {key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:3}]});
  publishRunResults(taskId, initial.id, initial.groups[0].id, {test_a:'Failed',test_b:'Passed',test_c:'Failed'});
  const rerun = store.planTaskTestRound(taskId, {key:'rerun-1',kind:'rerun',sourceRoundId:initial.id,groups:[
    {key:'ac',targetCount:2,sourceRunId:initial.groups[0].id,nodeids:['test_a','test_c']},
  ]});
  // A 的有效恢复可以计入；选集外 B 不可覆盖，缺失 C 保持原结果。
  publishRunResults(taskId, rerun.id, rerun.groups[0].id, {test_a:'Passed',test_b:'Failed'});
  const result = await store.taskTestResults(taskId);
  assert.equal(result.complete,false); assert.equal(result.final.passed,2); assert.equal(result.final.failed,1);
  assert.equal(result.rounds[1].counts.passed,1); assert.equal(result.rounds[1].counts.unknown,1);
});

test('round plans, arbitrary report names and parallel rerun groups share one comparison and progress contract', async () => {
  const taskId='round-analysis-contract', db=task(taskId);
  store.createReleaseCycle({id:'round-analysis-cycle',releaseKey:'round-analysis-cycle',taskTemplate:{name:'回归',objective:'轮次统计',workingDir:workspace,workspaceMode:'shared'}});
  store.linkTaskToReleaseCycle(taskId,'round-analysis-cycle');
  const initial=store.planTaskTestRound(taskId,{key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:2},{key:'gw53',targetCount:1}]});
  assert.equal(store.getSession(taskId).testProgress.runs.initial.total,3);
  assert.equal(store.getSession(taskId).testProgress.runs.initial.completed,0);
  const gw51=initial.groups.find(group=>group.key==='gw51'),gw53=initial.groups.find(group=>group.key==='gw53');
  publishRunResults(taskId,initial.id,gw51.id,{a:'Failed',b:'Passed'});
  publishRunResults(taskId,initial.id,gw53.id,{a:'Failed'});
  const rerun=store.planTaskTestRound(taskId,{key:'business-retry',kind:'rerun',sourceRoundId:initial.id,groups:[
    {key:'normal',targetCount:1,sourceRunId:gw51.id,nodeids:['a']},
    {key:'mirror',targetCount:1,sourceRunId:gw53.id,nodeids:['a']},
  ]});
  for(const group of rerun.groups) publishRunResults(taskId,rerun.id,group.id,{a:'Passed'},'succeeded');
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  const summary=await store.taskTestResults(taskId);
  assert.equal(summary.final.passed,3);assert.equal(summary.complete,true);
  const analysis=await store.listReleaseCycleAnalysis('round-analysis-cycle');
  assert.equal(analysis.summary.comparableTaskCount,1);
  assert.equal(analysis.summary.transitions.recovered,2);
  assert.equal(analysis.summary.initial.counts.total,3);
  assert.equal(analysis.summary.rerun.counts.total,2);
  const progress=store.getSession(taskId).testProgress;
  assert.equal(progress.runs.initial.total,3);assert.equal(progress.runs.initial.failed,2);
  assert.equal(progress.runs.rerun1.total,2);assert.equal(progress.runs.rerun1.passed,2);
  const next=store.planTaskTestRound(taskId,{key:'follow-up',kind:'rerun',sourceRoundId:rerun.id,groups:[
    {key:'single',targetCount:1,sourceRunId:rerun.groups[0].id,nodeids:['a']},
  ]});
  publishRunResults(taskId,next.id,next.groups[0].id,{a:'Passed'},'succeeded');
  assert.equal(store.getSession(taskId).testProgress.rounds[2].number,2);
  assert.equal(store.getSession(taskId).testProgress.rounds[2].progress.total,1);
});

test('zero groups do not leave completed cycle analysis partial', async () => {
  const taskId='zero-comparison',db=task(taskId);
  store.createReleaseCycle({id:'zero-cycle',releaseKey:'zero-cycle',taskTemplate:{name:'Regression',objective:'Review',workingDir:workspace,workspaceMode:'shared'}});
  store.linkTaskToReleaseCycle(taskId,'zero-cycle');
  const first=store.planTaskTestRound(taskId,{key:'initial',kind:'initial',groups:[{key:'normal',targetCount:1},{key:'mirror',targetCount:0}]});
  const normal=first.groups.find(g=>g.key==='normal'),empty=first.groups.find(g=>g.key==='mirror');
  publishRunResults(taskId,first.id,normal.id,{test_a:'Failed'});
  const rerun=store.planTaskTestRound(taskId,{key:'rerun-1',kind:'rerun',sourceRoundId:first.id,groups:[{key:'normal',targetCount:1,nodeids:['test_a'],sourceRunId:normal.id},{key:'mirror',targetCount:0,nodeids:[],sourceRunId:empty.id}]});
  publishRunResults(taskId,rerun.id,rerun.groups.find(g=>g.key==='normal').id,{test_a:'Passed'},'succeeded');
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  const result=await store.taskTestResults(taskId),analysis=await store.listReleaseCycleAnalysis('zero-cycle');
  assert.equal(result.complete,true);
  assert.equal(analysis.groups.regression.tasks[0].analysisStatus,'comparable');
  assert.equal(analysis.summary.comparableTaskCount,1);
  assert.equal(analysis.summary.transitions.recovered,1);
  assert.equal(analysis.summary.initial.counts.total,1);
  assert.equal(analysis.summary.rerun.counts.total,1);
});

for (const sharedScope of [false, true]) test(`a zero-target rerun completes comparison without an HTML report (shared scope=${sharedScope})`, async () => {
  const taskId = `zero-rerun-${sharedScope}`, cycleId = `zero-rerun-cycle-${sharedScope}`, db = task(taskId);
  store.createReleaseCycle({ id: cycleId, releaseKey: cycleId,
    taskTemplate: { name: 'Regression', objective: 'Zero-target comparison', workingDir: workspace, workspaceMode: 'shared' } });
  store.linkTaskToReleaseCycle(taskId, cycleId);
  const first = store.planTaskTestRound(taskId, { key: 'initial', kind: 'initial', groups: [
    { key: 'normal', targetCount: 1 },
    { key: 'passed', targetCount: 1, ...(sharedScope ? { scopeKey: 'normal' } : {}) },
    { key: 'unused', targetCount: 0, ...(sharedScope ? { scopeKey: 'normal' } : {}) },
  ] });
  const normal = first.groups.find(group => group.key === 'normal'), passed = first.groups.find(group => group.key === 'passed');
  // 一个分组需要重跑，另一个分组已经全部通过，无需执行。
  publishRunResults(taskId, first.id, normal.id, { test_failure: 'Failed' });
  publishRunResults(taskId, first.id, passed.id, { test_passed: 'Passed' }, 'succeeded');
  const rerun = store.planTaskTestRound(taskId, { key: 'rerun-1', kind: 'rerun', sourceRoundId: first.id, groups: [
    { key: 'normal', targetCount: 1, nodeids: ['test_failure'], sourceRunId: normal.id },
    { key: 'passed', targetCount: 0, nodeids: [], sourceRunId: passed.id },
  ] });
  publishRunResults(taskId, rerun.id, rerun.groups.find(group => group.key === 'normal').id, { test_failure: 'Passed' }, 'succeeded');
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  const analysis = await store.listReleaseCycleAnalysis(cycleId);
  assert.equal(analysis.groups.regression.tasks[0].analysisStatus, 'comparable');
  assert.equal(analysis.summary.initial.counts.total, 2);
  assert.equal(analysis.summary.rerun.counts.total, 1);
  assert.equal(analysis.summary.transitions.recovered, 1);
  assert.equal(analysis.groups.regression.tasks[0].finalComplete, true);
});

test('completed selected-only rerun must not wait for an unplanned group', async () => {
 const taskId='omitted-rerun-group', db=task(taskId);
 store.createReleaseCycle({id:'omitted-cycle',releaseKey:'omitted-cycle',taskTemplate:{name:'Regression',objective:'Review',workingDir:workspace,workspaceMode:'shared'}});
 store.linkTaskToReleaseCycle(taskId,'omitted-cycle');
 const initial=store.planTaskTestRound(taskId,{key:'initial',kind:'initial',groups:[{key:'gw51',targetCount:1},{key:'gw53',targetCount:1}]});
 const fail=initial.groups.find(g=>g.key==='gw51'),pass=initial.groups.find(g=>g.key==='gw53');
 publishRunResults(taskId,initial.id,fail.id,{test_fail:'Failed'});
 publishRunResults(taskId,initial.id,pass.id,{test_pass:'Passed'},'succeeded');
 const rerun=store.planTaskTestRound(taskId,{key:'rerun-1',kind:'rerun',sourceRoundId:initial.id,groups:[{key:'failed',sourceRunId:fail.id,targetCount:1,nodeids:['test_fail']}]});
 publishRunResults(taskId,rerun.id,rerun.groups[0].id,{test_fail:'Passed'},'succeeded');
 db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
 const result=await store.taskTestResults(taskId), analysis=await store.listReleaseCycleAnalysis('omitted-cycle');
 assert.equal(result.complete,true);
 assert.equal(analysis.groups.regression.tasks[0].analysisStatus,'comparable');
 assert.equal(analysis.summary.comparableTaskCount,1);
 assert.equal(analysis.summary.transitions.recovered,1);
 assert.equal(analysis.summary.initial.counts.total,2);
 assert.equal(analysis.summary.rerun.counts.total,1);
});

for (const scenario of ['omitted-failure', 'missing-initial-report', 'pending-rerun']) test(`selected-only comparison preserves ${scenario}`, async () => {
  const taskId = `selected-${scenario}`, cycleId = `cycle-${scenario}`, db = task(taskId);
  store.createReleaseCycle({ id: cycleId, releaseKey: cycleId,
    taskTemplate: { name: 'Regression', objective: 'Compare planned selections', workingDir: workspace, workspaceMode: 'shared' } });
  store.linkTaskToReleaseCycle(taskId, cycleId);
  const initial = store.planTaskTestRound(taskId, { key: 'initial', kind: 'initial', groups: [
    { key: 'selected', targetCount: 1 }, { key: 'omitted', targetCount: 1 },
  ] });
  const selected = initial.groups.find(group => group.key === 'selected'), omitted = initial.groups.find(group => group.key === 'omitted');
  publishRunResults(taskId, initial.id, selected.id, { test_selected: 'Failed' });
  if (scenario === 'missing-initial-report') db.prepare("UPDATE step_runs SET status='succeeded' WHERE id=?").run(omitted.id);
  else publishRunResults(taskId, initial.id, omitted.id, { test_omitted: scenario === 'omitted-failure' ? 'Failed' : 'Passed' });
  const rerun = store.planTaskTestRound(taskId, { key: 'rerun-1', kind: 'rerun', sourceRoundId: initial.id,
    groups: [{ key: 'selected', sourceRunId: selected.id, targetCount: 1, nodeids: ['test_selected'] }] });
  if (scenario !== 'pending-rerun') publishRunResults(taskId, rerun.id, rerun.groups[0].id, { test_selected: 'Passed' }, 'succeeded');
  const analysis = await store.listReleaseCycleAnalysis(cycleId), result = await store.taskTestResults(taskId);
  if (scenario === 'omitted-failure') {
    assert.equal(analysis.summary.comparableTaskCount, 1);
    assert.equal(analysis.summary.initial.counts.failed, 2);
    assert.equal(analysis.summary.rerun.counts.passed, 1);
    assert.equal(analysis.summary.transitions.recovered, 1);
    assert.equal(result.final.failed, 1);
    assert.equal(result.complete, true);
  } else {
    assert.equal(analysis.summary.comparableTaskCount, 0);
    assert.equal(result.complete, false);
  }
});
