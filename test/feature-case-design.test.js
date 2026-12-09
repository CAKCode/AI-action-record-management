require('./fixtures/isolated-platform-env.cjs');
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const root = fs.mkdtempSync('/tmp/feature-case-design-');
const project = path.join(root, 'project');
fs.mkdirSync(project);
Object.assign(process.env, { CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: project, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills') });
const store = require('../src/store');
const { closeDatabase } = require('../src/database');
const model = require('../public/feature-plan');
const fixture = require('./fixtures/feature-workflow.cjs');
const flow = store.featureWorkflows;
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });
async function analyzed(id) {
  const owner = store.saveSession(id, { name: id, objective: 'Isolated Case design test', testType: 'feature', workspaceMode: 'session-clone' });
  flow.configure(id, fixture.casePlan());
  flow.start(id, 'analysis');
  await flow.complete(id, 'analysis', { summary: '按需求拆解', requirements: fixture.casePlan().requirements });
  return owner;
}
function freeze(owner) { return require('./fixtures/platform-e2e-data.cjs').freezeSource(owner.id); }

test('named Case designs validate references, pytest targets and manual coverage without changing legacy files', () => {
  const plan = model.normalizePlan(fixture.casePlan());
  assert.equal(plan.cases.length, 2);
  assert.equal(model.normalizePlan(fixture.plan()).schemaVersion, 1);
  for (const change of [
    p => { p.cases[0].functionName = ''; },
    p => { p.cases[0].filePath = '../test_config.py'; },
    p => { p.cases[0].filePath = '/tmp/test_config.py'; },
    p => { p.cases[0].pointIds = ['unknown']; },
    p => { p.cases.pop(); },
    p => { p.cases[1].functionName = p.cases[0].functionName; },
    p => { p.cases[0].strategy = 'reuse'; p.cases[0].existingNodeids = []; },
  ]) {
    const invalid = fixture.casePlan(); change(invalid);
    assert.throws(() => model.normalizePlan(invalid));
  }
  const manual = fixture.casePlan();
  Object.assign(manual.cases[1], { strategy: 'manual', functionName: '', filePath: '', gapReason: '依赖人工故障注入' });
  assert.equal(model.normalizePlan(manual).cases[1].strategy, 'manual');
  const shared = fixture.casePlan();
  shared.cases[0].pointIds.push('P2');
  assert.equal(model.normalizePlan(shared).cases.length, 2, '多个测试点可复用一个已命名Case');
  const scoped = fixture.casePlan();
  scoped.cases[0].filePath = 'cloud_recording/restful_api/test_config.py';
  scoped.cases[0].collectionRoot = 'cloud_recording/restful_api';
  const scopedCase = model.normalizePlan(scoped).cases[0];
  assert.equal(model.caseTarget(scopedCase), 'test_config.py::test_update', '源码位置和收集NodeID按显式工作目录对应');
  scoped.cases[0].collectionRoot = 'other';
  assert.throws(() => model.normalizePlan(scoped), /collection root/);
});

test('new Feature Tasks freeze named Cases before artifact registration, authoring, reviews and delivery', async () => {
  const owner = await analyzed('feature-designed'), plan = fixture.casePlan();
  assert.deepEqual(flow.get(owner.id).stages.map(stage => stage.key), model.STAGES);
  assert.throws(() => flow.start(owner.id, 'test-plan'), /preceding/);
  assert.throws(() => flow.start(owner.id, 'case-design'), /Freeze/);
  freeze(owner);
  flow.start(owner.id, 'case-design');
  await assert.rejects(flow.complete(owner.id, 'case-design', fixture.plan()), /schemaVersion 2/);
  await flow.complete(owner.id, 'case-design', plan);
  assert.throws(() => flow.start(owner.id, 'cases'), /preceding/);
  flow.start(owner.id, 'test-plan');
  const changed = fixture.casePlan(); changed.cases[1].functionName = 'test_other';
  const wrong = await fixture.archivePlan(owner.id, path.join(owner.sessionRoot, 'task'), changed);
  await assert.rejects(flow.complete(owner.id, 'test-plan', { reportId: wrong.report.id, artifactKey: 'test-plan' }), /exact registered Case design/);
  const other = await analyzed('feature-designed-valid');
  freeze(other);
  flow.start(other.id, 'case-design');
  await flow.complete(other.id, 'case-design', plan);
  flow.start(other.id, 'test-plan');
  const archived = await fixture.archivePlan(other.id, path.join(other.sessionRoot, 'task'), plan);
  await flow.complete(other.id, 'test-plan', { reportId: archived.report.id, artifactKey: 'test-plan' });
  const remote = path.join(root, 'case-design-remote.git');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  execFileSync('git', ['-C', other.sourceRoot, 'remote', 'add', 'origin', remote]);
  const cli = (...args) => spawnSync(process.execPath, [path.resolve(__dirname, '../bin/full-access/codex-skill-use'),
    'feature-writing', '--', 'codex-feature-workflow', ...args], { encoding: 'utf8', env: { ...process.env,
    CODEX_TASK_ID: other.id, CODEX_TASK_TURN_ID: archived.context.turnId, CODEX_TASK_ATTEMPT_ID: archived.context.attemptId,
    CODEX_TASK_SKILL_SNAPSHOT: archived.snapshotPath } });
  const prepared = cli('prepare-branch', '--repo', other.sourceRoot, '--base-branch', 'test/3.19.0-cloudrecord');
  assert.equal(prepared.status, 0, prepared.stderr);
  const baseline = flow.get(other.id).baseline;
  flow.start(other.id, 'cases');
  const result = { summary: '完成命名用例', validation: '语法通过，聚焦收集2项；夹具不宣称业务通过', gaps: [], caseResults: [
    { caseId: 'C1', status: 'implemented', nodeids: ['test_config.py::test_update'] },
    { caseId: 'C2', status: 'implemented', nodeids: ['test_config.py::test_update_reject[invalid]'] },
  ] };
  await assert.rejects(flow.complete(other.id, 'cases', { ...result, caseResults: result.caseResults.slice(0, 1) }), /every designed/);
  const wrongName = structuredClone(result); wrongName.caseResults[1].nodeids = ['test_config.py::test_different'];
  await assert.rejects(flow.complete(other.id, 'cases', wrongName), /designed file/);
  const authored = await flow.complete(other.id, 'cases', result);
  assert.deepEqual(authored.stages.find(stage => stage.key === 'cases').evidence.paths, ['test_config.py']);
  assert.throws(() => flow.start(other.id, 'delivery'), /preceding/);
  const prematurePush = cli('deliver', '--repo', other.sourceRoot);
  assert.equal(prematurePush.status, 1);
  assert.match(prematurePush.stderr, /reviews and validation/);
  assert.equal(execFileSync('git', ['ls-remote', '--heads', remote], { encoding: 'utf8' }), '');
  assert.throws(() => flow.start(other.id, 'validation'), /preceding/);
  flow.start(other.id, 'review');
  await assert.rejects(flow.complete(other.id, 'review', { summary: '只做一轮', reviews: [] }), /requirements review/);
  await flow.complete(other.id, 'review', { summary: '两轮顺序评审完成', reviews: ['requirements', 'assertions'].map(kind => ({
    kind, summary: kind === 'requirements' ? '需求范围已核对' : '已重读修正后的断言和清理', revision: baseline.baseCommit,
  })) });
  flow.start(other.id, 'validation');
  await assert.rejects(flow.complete(other.id, 'validation', { summary: '未执行', commit: baseline.baseCommit, collection: '2 items collected' }), /actual test reports/);
  await assert.rejects(flow.complete(other.id, 'validation', { summary: '未登记的函数', commit: baseline.baseCommit, collection: 'collected',
    nodeids: ['test_config.py::test_unplanned'], gaps: ['夹具'] }), /registered Case design/);
  await flow.complete(other.id, 'validation', { summary: '夹具验证，不冒充业务执行', commit: baseline.baseCommit,
    collection: '2 items collected', nodeids: [], gaps: ['无真实业务资源，未执行E2E'] });
  const pushed = cli('deliver', '--repo', other.sourceRoot);
  assert.equal(pushed.status, 0, pushed.stderr);
  const delivered = JSON.parse(pushed.stdout);
  assert.equal(delivered.stages.every(stage => stage.status === 'succeeded'), true);
  assert.match(execFileSync('git', ['ls-remote', '--heads', remote, baseline.branch], { encoding: 'utf8' }), new RegExp(baseline.baseCommit));
  closeDatabase();
  assert.equal(flow.get(other.id).workflowVersion, 2);
  assert.equal(flow.get(other.id).stages.find(stage => stage.key === 'case-design').evidence.cases[0].functionName, 'test_update');
});
