require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const root = fs.mkdtempSync('/tmp/feature-workflow-'), project = path.join(root, 'project');
fs.mkdirSync(project);
Object.assign(process.env, { CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: project, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills') });
const store = require('../src/store');
const { closeDatabase, getDatabase } = require('../src/database');
const { plan, archivePlan, legacyWorkflow } = require('./fixtures/feature-workflow.cjs');
const model = require('../public/feature-plan');
const { featureWorkflowInstructions } = require('../src/feature-workflow-instructions');
const workflow = store.featureWorkflows;
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });
function task(id, values = {}) {
  const owner = store.saveSession(id, { name: id, objective: 'Feature flow fixture', workingDir: project, testType: 'feature', ...values });
  if (owner.testType === 'feature') legacyWorkflow(owner.id);
  return owner;
}
function configure(id) { const value = plan(); return workflow.configure(id, value); }
async function analyze(id) {
  workflow.start(id, 'analysis');
  return workflow.complete(id, 'analysis', { summary: '完成需求拆解', requirements: plan().requirements });
}

test('branch naming and plan validation preserve document requirements without unsafe refs', () => {
  assert.equal(model.branchName('3.19.1', 'cloud-recording'), 'temp/3.19.1-cloud-recording');
  for (const value of ['../staging', 'v1..2', 'v1.lock', 'v 1', 'v1;touch', '【3.19.1】']) assert.throws(() => model.branchName(value, 'business'));
  const normalized = model.normalizePlan(plan());
  assert.equal(normalized.requirements[0].points[0].existingCases[0], 'test_config.py::test_update');
  const duplicate = plan(); duplicate.requirements[0].points[1].id = 'P1';
  assert.throws(() => model.normalizePlan(duplicate), /unique/);
  const missing = plan(); missing.requirements[0].points[0].expected = [];
  assert.throws(() => model.normalizePlan(missing), /expected/);
  assert.throws(() => model.configuration({ ...plan(), source: { ...plan().source, location: 'https://user:password@example.invalid/doc' } }), /credentials/);
});

test('Feature stages enforce order, require archived plans and survive reconnects', async () => {
  const owner = task('feature-ordered', { workspaceMode: 'session-clone' }), value = plan();
  require('./fixtures/platform-e2e-data.cjs').freezeSource(owner.id);
  configure(owner.id);
  assert.throws(() => store.saveSession(owner.id, { testType: 'regression' }), /Feature workflow/);
  assert.throws(() => workflow.start(owner.id, 'cases'), /preceding/);
  assert.throws(() => workflow.configure(owner.id, { ...value, business: 'changed' }, { expectedRevision: 0 }), /changed/);
  await analyze(owner.id);
  assert.throws(() => workflow.configure(owner.id, { ...value, version: '4.0.0' }), /frozen/);
  workflow.start(owner.id, 'test-plan');
  await assert.rejects(workflow.complete(owner.id, 'test-plan', { reportId: 'missing', artifactKey: 'test-plan' }), /archive/);
  const { report, source } = await archivePlan(owner.id, path.join(owner.sessionRoot, 'task'));
  assert.equal(report.artifacts[0].kind, 'feature-test-plan');
  assert.match(report.artifacts[0].previewUrl, /^\/#\/test-plan\?/);
  const registered = await workflow.complete(owner.id, 'test-plan', { reportId: report.id, artifactKey: 'test-plan' });
  assert.equal(registered.stages[1].evidence.pointCount, 2);
  fs.writeFileSync(source, 'source changed after archival');
  const opened = await store.openSkillReportArtifactFile(owner.id, report.id, report.artifacts[0].id);
  try { assert.equal(JSON.parse(await opened.fileHandle.readFile('utf8')).title, value.title); }
  finally { await opened.fileHandle.close(); }
  closeDatabase();
  assert.equal(workflow.get(owner.id).stages[1].status, 'succeeded');
  assert.throws(() => workflow.start(owner.id, 'cases'), /temporary branch/);
  const remote = path.join(root, 'ordered-remote.git');
  const git = (...args) => execFileSync('git', ['-C', owner.sourceRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '--bare', '-q', remote]);
  git('remote', 'add', 'origin', remote); git('switch', '-c', registered.configuration.branch);
  const baseline = { repository: remote, branch: registered.configuration.branch,
    baseBranch: 'staging', baseCommit: git('rev-parse', 'HEAD') };
  workflow.baseline(owner.id, baseline);
  workflow.start(owner.id, 'cases');
  await workflow.complete(owner.id, 'cases', { summary: '复用一个并增加一个场景', paths: ['test_config.py'],
    nodeids: ['test_config.py::test_update'], gaps: ['异常场景环境未就绪'], validation: '语法和收集通过，实际执行范围见报告。' });
  workflow.start(owner.id, 'delivery');
  await assert.rejects(workflow.complete(owner.id, 'delivery', { branch: baseline.branch, commit: 'a'.repeat(40),
    remoteCommit: 'b'.repeat(40), verifiedAt: new Date().toISOString() }), /remote commit/);
  await assert.rejects(workflow.complete(owner.id, 'delivery', { branch: baseline.branch, commit: baseline.baseCommit,
    remoteCommit: baseline.baseCommit, verifiedAt: new Date().toISOString() }), /remote.*match/);
  git('push', 'origin', `${baseline.baseCommit}:refs/heads/${baseline.branch}`);
  const delivered = await workflow.complete(owner.id, 'delivery', { branch: baseline.branch, commit: baseline.baseCommit,
    remoteCommit: baseline.baseCommit, verifiedAt: new Date().toISOString() });
  assert.equal(delivered.stages[3].evidence.status, 'pushed');
  assert.throws(() => workflow.get(owner.id, { expectedTaskCreatedAt: 'stale' }), error => error.statusCode === 409);
  assert.equal(getDatabase().prepare('SELECT COUNT(*) n FROM step_runs WHERE task_id=?').get(owner.id).n, 0, '需求阶段不得混入 pytest 轮次');
});

test('another Task cannot bind a plan, and mismatched original requirements remain blocked', async () => {
  const owner = task('feature-owner'), other = task('feature-reader');
  configure(owner.id); await analyze(owner.id); workflow.start(owner.id, 'test-plan');
  const { report } = await archivePlan(owner.id, project);
  configure(other.id); await analyze(other.id); workflow.start(other.id, 'test-plan');
  await assert.rejects(workflow.complete(other.id, 'test-plan', { reportId: report.id, artifactKey: 'test-plan' }), /archive/);
  const wrong = task('feature-wrong');
  configure(wrong.id); workflow.start(wrong.id, 'analysis');
  await workflow.complete(wrong.id, 'analysis', { summary: 'Different requirement', requirements: [{ ...plan().requirements[0], id: 'other' }] });
  workflow.start(wrong.id, 'test-plan');
  const wrongReport = await archivePlan(wrong.id, project);
  await assert.rejects(workflow.complete(wrong.id, 'test-plan', { reportId: wrongReport.report.id, artifactKey: 'test-plan' }), /original requirement/);
});

test('failed stages can resume and deletion removes their workflow state', async () => {
  const owner = task('feature-retry');
  workflow.fail(owner.id, 'analysis', 'Document unavailable');
  assert.throws(() => workflow.start(owner.id, 'test-plan'), /preceding|document/);
  configure(owner.id);
  await analyze(owner.id);
  assert.equal(workflow.get(owner.id).stages[0].status, 'succeeded');
  await store.deleteSessionAsync(owner.id, { expectedTaskCreatedAt: owner.createdAt });
  assert.equal(getDatabase().prepare('SELECT 1 FROM task_feature_workflows WHERE task_id=?').get(owner.id), undefined);
  const regression = task('regression-unchanged', { testType: 'regression' });
  assert.throws(() => workflow.get(regression.id), error => error.statusCode === 400);
  assert.deepEqual(featureWorkflowInstructions(regression), []);
  assert.match(featureWorkflowInstructions({ testType: 'feature' }).join('\n'), /temp\/<version>-<business>/);
});

test('managed Feature CLI prepares its owned branch, pushes and safely replays verified delivery', async () => {
  const owner = task('feature-cli-delivery', { workspaceMode: 'session-clone' });
  require('./fixtures/platform-e2e-data.cjs').freezeSource(owner.id);
  const remote = path.join(root, 'cli-remote.git');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  execFileSync('git', ['-C', owner.sourceRoot, 'remote', 'add', 'origin', remote]);
  configure(owner.id); await analyze(owner.id); workflow.start(owner.id, 'test-plan');
  const archived = await archivePlan(owner.id, path.join(owner.sessionRoot, 'task'));
  await workflow.complete(owner.id, 'test-plan', { reportId: archived.report.id, artifactKey: 'test-plan' });
  const environment = { ...process.env, CODEX_TASK_ID: owner.id, CODEX_TASK_TURN_ID: archived.context.turnId,
    CODEX_TASK_ATTEMPT_ID: archived.context.attemptId, CODEX_TASK_SKILL_SNAPSHOT: archived.snapshotPath };
  const command = (...args) => {
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/full-access/codex-skill-use'),
      'feature-writing', '--', 'codex-feature-workflow', ...args], { env: environment, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  command('prepare-branch', '--repo', owner.sourceRoot);
  command('start', 'cases');
  const evidence = path.join(owner.sessionRoot, 'task/case-evidence.json');
  fs.writeFileSync(evidence, JSON.stringify({ summary: '复用示例 case', paths: ['case.py'], nodeids: ['case.py::test_case'],
    gaps: [], validation: '隔离集成夹具：验证登记和交付，不宣称执行了业务测试。' }));
  command('complete', 'cases', '--file', evidence);
  const delivered = command('deliver', '--repo', owner.sourceRoot);
  assert.equal(delivered.stages[3].evidence.branch, 'temp/3.19.1-cloud-recording');
  const revision = delivered.revision;
  assert.equal(command('deliver', '--repo', owner.sourceRoot).revision, revision, '重复核对交付不得因时间戳变化失败或重推');
  const previous = command('status');
  assert.equal(previous.stages[3].evidence.commit, delivered.stages[3].evidence.remoteCommit);
});
