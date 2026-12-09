require('./fixtures/isolated-platform-env.cjs');
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const root = fs.mkdtempSync('/tmp/feature-validation-');
const project = path.join(root, 'project');
fs.mkdirSync(project);
Object.assign(process.env, { CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: project, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills') });
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const fixture = require('./fixtures/feature-workflow.cjs');
const { createTemplate } = require('../public/report-cards');
const flow = store.featureWorkflows;
const nodeids = ['test_config.py::test_update', 'test_config.py::test_update_reject'];
const git = (repository, ...args) => execFileSync('git', ['-C', repository, '-c', 'user.name=Feature fixture',
  '-c', 'user.email=feature@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

function review(id, revision) {
  return flow.complete(id, 'review', { summary: '隔离夹具的两轮评审', reviews: ['requirements', 'assertions']
    .map(kind => ({ kind, summary: '核对本次夹具源码', revision })) });
}
async function ready(id, plan = fixture.casePlan()) {
  const task = store.saveSession(id, { name: id, objective: 'Feature validation regression fixture', testType: 'feature', workspaceMode: 'session-clone' });
  flow.configure(id, plan);
  flow.start(id, 'analysis');
  await flow.complete(id, 'analysis', { summary: '隔离需求', requirements: plan.requirements });
  require('./fixtures/platform-e2e-data.cjs').freezeSource(id);
  flow.start(id, 'case-design');
  await flow.complete(id, 'case-design', plan);
  flow.start(id, 'test-plan');
  const archived = await fixture.archivePlan(id, path.join(task.sessionRoot, 'task'), plan);
  await flow.complete(id, 'test-plan', { reportId: archived.report.id, artifactKey: 'test-plan' });
  const remote = path.join(root, id + '.git');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  git(task.sourceRoot, 'remote', 'add', 'origin', remote);
  const cli = (...args) => spawnSync(process.execPath, [path.resolve(__dirname, '../bin/full-access/codex-skill-use'),
    'feature-writing', '--', 'codex-feature-workflow', ...args], { encoding: 'utf8', env: { ...process.env,
    CODEX_TASK_ID: id, CODEX_TASK_TURN_ID: archived.context.turnId, CODEX_TASK_ATTEMPT_ID: archived.context.attemptId,
    CODEX_TASK_SKILL_SNAPSHOT: archived.snapshotPath } });
  const prepared = cli('prepare-branch', '--repo', task.sourceRoot);
  assert.equal(prepared.status, 0, prepared.stderr);
  const files = new Map();
  for (const entry of plan.cases) files.set(entry.filePath, (files.get(entry.filePath) || '') + `def ${entry.functionName}():\n    assert True\n\n`);
  for (const [file, content] of files) {
    fs.mkdirSync(path.dirname(path.join(task.sourceRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(task.sourceRoot, file), content);
  }
  fs.appendFileSync(path.join(task.sourceRoot, '.gitignore'), '\n.feature-output/\n');
  git(task.sourceRoot, 'add', ...files.keys(), '.gitignore'); git(task.sourceRoot, 'commit', '-qm', 'Fixture cases');
  const commit = git(task.sourceRoot, 'rev-parse', 'HEAD');
  flow.start(id, 'cases');
  await flow.complete(id, 'cases', { summary: '隔离夹具实现', validation: '两个命名实例', gaps: [],
    caseResults: plan.cases.map(entry => ({ caseId: entry.id, status: 'implemented', nodeids: [require('../public/feature-plan').caseTarget(entry)] })) });
  flow.start(id, 'review'); await review(id, commit);
  flow.start(id, 'validation');
  return { id, task, archived, cli, commit, remote, branch: flow.get(id).configuration.branch };
}
async function publish(scenario, key, result, overrides = {}) {
  const artifactJobOwner = `feature-validation-${process.pid}`;
  const published = store.publishSkillReport(scenario.id, createTemplate({ type: 'test-result', skillId: 'feature-writing', reportKey: key,
    data: { title: '本地隔离 pytest', status: result.status === 0 ? 'succeeded' : 'failed', summary: result.stdout.trim(),
      executionEvidence: { commandExecutionId: result.executionId },
      artifacts: result.reportPath ? [{ key: 'pytest-html', kind: 'pytest-html', path: result.reportPath }] : [],
      ...overrides } }), { ...scenario.archived.context, artifactJobOwner });
  const artifacts = overrides.artifacts ?? (result.reportPath ? [result.reportPath] : []);
  return artifacts.length ? store.archiveSkillReportArtifacts(scenario.id, published.id, { jobOwner: artifactJobOwner }) : published;
}
function execute(scenario, targets = ['test_config.py'], collectionRoot = '') {
  const cwd = path.join(scenario.task.sourceRoot, collectionRoot);
  const output = path.join(scenario.task.sourceRoot, '.feature-output');
  fs.mkdirSync(output, { recursive: true });
  const reportPath = path.join(output, require('node:crypto').randomUUID() + '.html');
  const args = ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', '-p', 'pytest_html.plugin', '-p', 'pytest_metadata.plugin',
    '--self-contained-html', '--html=' + reportPath, '--rootdir=.', ...targets];
  const item = { id: 'actual-pytest-' + require('node:crypto').randomUUID(), type: 'command_execution',
    command: 'python3 ' + args.join(' '), cwd };
  const context = { taskId: scenario.id, ...scenario.archived.context, configuredWorkingDirectory: cwd };
  store.recordCommandExecution({ ...context, event: { type: 'item.started', item: { ...item, status: 'running' } } });
  const result = spawnSync('python3', args, {
    cwd, encoding: 'utf8', env: { ...process.env, PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', PYTHONDONTWRITEBYTECODE: '1', TMPDIR: root },
  });
  assert.ok([0, 1].includes(result.status), result.stderr + result.stdout);
  const command = store.recordCommandExecution({ ...context, event: { type: 'item.completed', item: {
    ...item, status: 'completed', exit_code: result.status,
  } } });
  return { ...result, executionId: command.id, reportPath };
}
const evidence = (scenario, reportKey, extra = {}) => ({ summary: '真实夹具测试证据', commit: scenario.commit,
  collection: '2 items collected', nodeids, reportKeys: [reportKey], gaps: [], ...extra });

test('delivery verifies the real remote before recording success and remains retryable on failure', async () => {
  const scenario = await ready('validation-unpushed-delivery');
  await flow.complete(scenario.id, 'validation', evidence(scenario, '', { nodeids: [], reportKeys: [], gaps: ['隔离夹具未执行业务测试'] }));
  flow.start(scenario.id, 'delivery');
  const claim = { branch: scenario.branch, commit: scenario.commit, remoteCommit: scenario.commit, verifiedAt: new Date().toISOString() };
  await assert.rejects(flow.complete(scenario.id, 'delivery', claim), /remote.*(?:match|branch|verified)/i);
  assert.equal(flow.get(scenario.id).stages.find(stage => stage.key === 'delivery').status, 'running');
  assert.equal(git(scenario.remote, 'ls-remote', '--heads', scenario.remote), '');
  git(scenario.task.sourceRoot, 'push', 'origin', `${flow.get(scenario.id).baseline.baseCommit}:refs/heads/${scenario.branch}`);
  await assert.rejects(flow.complete(scenario.id, 'delivery', claim), /remote.*match/i);
  const pushed = scenario.cli('deliver', '--repo', scenario.task.sourceRoot);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(git(scenario.remote, 'rev-parse', scenario.branch), scenario.commit);
  assert.equal(scenario.cli('deliver', '--repo', scenario.task.sourceRoot).status, 0);
});

test('same-named instances in separate collection roots keep separate verification identities', async () => {
  const plan = fixture.casePlan();
  plan.cases.forEach((entry, index) => Object.assign(entry, { filePath: `${index ? 'second' : 'first'}/test_config.py`,
    collectionRoot: index ? 'second' : 'first', functionName: 'test_update', existingNodeids: [] }));
  const scenario = await ready('validation-distinct-roots', plan);
  const collected = flow.get(scenario.id).stages.find(stage => stage.key === 'cases').evidence;
  assert.deepEqual(collected.nodeids, ['first/test_config.py::test_update', 'second/test_config.py::test_update']);
  const first = await publish(scenario, 'roots:first', execute(scenario, ['test_config.py'], 'first'));
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, first.reportKey, {
    nodeids: collected.nodeids,
  })), /actual results/);
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, first.reportKey, {
    nodeids: ['test_config.py::test_update'], gaps: ['本次聚焦'],
  })), /collected instances/);
  await flow.complete(scenario.id, 'validation', evidence(scenario, first.reportKey, {
    nodeids: ['first/test_config.py::test_update'], gaps: ['second 的 Case 尚未执行'],
  }));
  flow.restart(scenario.id, 'validation');
  const second = await publish(scenario, 'roots:second', execute(scenario, ['test_config.py'], 'second'));
  const complete = await flow.complete(scenario.id, 'validation', evidence(scenario, '', {
    nodeids: collected.nodeids, reportKeys: [first.reportKey, second.reportKey],
  }));
  assert.equal(complete.stages.find(stage => stage.key === 'validation').evidence.nodeids.length, 2);
});

test('validation requires the actual pytest root and never guesses it from execution cwd', async () => {
  const scenario = await ready('validation-explicit-pytest-root');
  const actual = execute(scenario);
  const row = getDatabase().prepare('SELECT command FROM command_executions WHERE id=?').get(actual.executionId);
  getDatabase().prepare('UPDATE command_executions SET command=? WHERE id=?').run(row.command.replace(' --rootdir=.', ''), actual.executionId);
  const report = await publish(scenario, 'roots:unknown', actual);
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey)), /explicit --rootdir/);
  await flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, { nodeids: [], gaps: ['历史启动记录没有明确 pytest 根目录，未核验范围'] }));
});

test('delivery fences its asynchronous remote check against workflow changes', async () => {
  const scenario = await ready('validation-delivery-race');
  await flow.complete(scenario.id, 'validation', evidence(scenario, '', { nodeids: [], reportKeys: [], gaps: ['隔离夹具未执行'] }));
  git(scenario.task.sourceRoot, 'push', 'origin', `HEAD:refs/heads/${scenario.branch}`);
  flow.start(scenario.id, 'delivery');
  const branch = require('../src/feature-branch'), original = branch.verifyRemoteDelivery;
  let entered, release;
  const checking = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  branch.verifyRemoteDelivery = async (...args) => { await original(...args); entered(); await gate; };
  const pending = flow.complete(scenario.id, 'delivery', { branch: scenario.branch, commit: scenario.commit, remoteCommit: scenario.commit, verifiedAt: new Date().toISOString() });
  try {
    await checking; flow.restart(scenario.id, 'validation'); release();
    await assert.rejects(pending, /workflow changed/);
    assert.equal(flow.get(scenario.id).stages.find(stage => stage.key === 'delivery').status, 'pending');
  } finally { release(); branch.verifyRemoteDelivery = original; }
});

test('first push rechecks pinned execution evidence and newer report revisions do not replace it', async () => {
  const scenario = await ready('validation-pinned-delivery');
  const actual = execute(scenario), report = await publish(scenario, 'delivery:pinned', actual);
  await flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey));
  const db = getDatabase(), raw = db.prepare('SELECT source_audit_json FROM command_executions WHERE id=?').get(actual.executionId).source_audit_json;
  const old = JSON.parse(raw); delete old.start.worktreePolicy; delete old.end.worktreePolicy;
  db.prepare('UPDATE command_executions SET source_audit_json=? WHERE id=?').run(JSON.stringify(old), actual.executionId);
  const blocked = scenario.cli('deliver', '--repo', scenario.task.sourceRoot);
  assert.equal(blocked.status, 1); assert.match(blocked.stderr, /no verified execution source/);
  assert.equal(git(scenario.remote, 'ls-remote', '--heads', scenario.remote), '', '旧版本证明不能绕过首次 push 的核验');
  db.prepare('UPDATE command_executions SET source_audit_json=? WHERE id=?').run(raw, actual.executionId);
  await publish(scenario, report.reportKey, actual, { summary: '后来修订不替换已固定的验证证据', artifacts: [] });
  const pushed = scenario.cli('deliver', '--repo', scenario.task.sourceRoot);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(JSON.parse(pushed.stdout).stages.find(stage => stage.key === 'validation').evidence.reports[0].reportId, report.id);
  db.prepare('UPDATE command_executions SET source_audit_json=? WHERE id=?').run(JSON.stringify(old), actual.executionId);
  assert.equal(scenario.cli('deliver', '--repo', scenario.task.sourceRoot).status, 0, '已交付历史只核对原远端，不重写历史验证');
});

test('validation rejects nonexistent, foreign, non-test and unfinished reports and never-collected instances', async () => {
  const owner = await ready('validation-owner'), foreign = await ready('validation-foreign');
  const actual = execute(owner);
  const report = await publish(owner, 'local:result', actual);
  await publish(foreign, 'foreign:result', execute(foreign));
  for (const key of ['missing:result', 'foreign:result', owner.archived.report.reportKey]) {
    await assert.rejects(flow.complete(owner.id, 'validation', evidence(owner, key)), /terminal test-result reports in this Task/);
  }
  await publish(owner, 'local:running', actual, { status: 'running', artifacts: [] });
  await assert.rejects(flow.complete(owner.id, 'validation', evidence(owner, 'local:running')), /terminal test-result/);
  await publish(owner, 'local:unbound', actual, { executionEvidence: null, artifacts: [] });
  await assert.rejects(flow.complete(owner.id, 'validation', evidence(owner, 'local:unbound')), /actual terminal execution/);
  await assert.rejects(flow.complete(owner.id, 'validation', evidence(owner, report.reportKey, {
    nodeids: [nodeids[1] + '[never-collected]'],
  })), /collected instances/);
  const completed = await flow.complete(owner.id, 'validation', evidence(owner, report.reportKey));
  assert.deepEqual(completed.stages.find(stage => stage.key === 'validation').evidence.reports,
    [{ reportKey: report.reportKey, reportId: report.id, revision: report.revision }]);
  assert.equal((await flow.complete(owner.id, 'validation', evidence(owner, report.reportKey))).revision, completed.revision);
});

test('changed source is blocked before push and API completion; restarting reviews permits honest failed results', async () => {
  const scenario = await ready('validation-source-change');
  const passing = execute(scenario); assert.equal(passing.status, 0);
  await publish(scenario, 'local:before', passing);
  await flow.complete(scenario.id, 'validation', evidence(scenario, 'local:before'));
  fs.writeFileSync(path.join(scenario.task.sourceRoot, 'test_config.py'), 'def test_update():\n    assert False\n\ndef test_update_reject():\n    assert True\n');
  git(scenario.task.sourceRoot, 'add', '.'); git(scenario.task.sourceRoot, 'commit', '-qm', 'Changed assertion after validation');
  const changedCommit = git(scenario.task.sourceRoot, 'rev-parse', 'HEAD');
  const rejected = scenario.cli('deliver', '--repo', scenario.task.sourceRoot);
  assert.equal(rejected.status, 1); assert.match(rejected.stderr, /Source changed after review or validation/);
  assert.equal(git(scenario.remote, 'ls-remote', '--heads', scenario.remote), '', '拒绝时不能更新远端');
  await assert.rejects(flow.complete(scenario.id, 'delivery', { branch: scenario.branch, commit: changedCommit,
    remoteCommit: changedCommit, verifiedAt: new Date().toISOString() }), error => error.statusCode === 409 && /Source changed/.test(error.message));
  const staleRevision = flow.get(scenario.id).revision;
  assert.throws(() => flow.restart(scenario.id, 'review', { expectedRevision: staleRevision - 1 }), /changed/);
  const restart = scenario.cli('restart', 'review');
  assert.equal(restart.status, 0, restart.stderr);
  const state = JSON.parse(restart.stdout);
  assert.equal(state.stages.find(stage => stage.key === 'cases').status, 'succeeded');
  assert.equal(state.stages.find(stage => stage.key === 'review').status, 'running');
  assert.equal(state.stages.find(stage => stage.key === 'validation').status, 'pending');
  assert.equal(state.stages.find(stage => stage.key === 'delivery').evidence, undefined);
  assert.ok(getDatabase().prepare("SELECT 1 FROM worklog_events WHERE task_id=? AND kind='feature.workflow.stage.completed'").get(scenario.id), '既有证据保留在历史事件');
  await review(scenario.id, changedCommit);
  flow.start(scenario.id, 'validation');
  const failing = execute(scenario); assert.equal(failing.status, 1);
  await publish(scenario, 'local:after', failing);
  await flow.complete(scenario.id, 'validation', evidence(scenario, 'local:after', { commit: changedCommit }));
  fs.mkdirSync(path.join(scenario.task.sourceRoot, 'docs'));
  fs.writeFileSync(path.join(scenario.task.sourceRoot, 'docs/delivery.md'), '本例实际测试失败，保留业务结果。\n');
  git(scenario.task.sourceRoot, 'add', '.'); git(scenario.task.sourceRoot, 'commit', '-qm', 'Delivery documentation');
  const delivered = scenario.cli('deliver', '--repo', scenario.task.sourceRoot);
  assert.equal(delivered.status, 0, delivered.stderr);
  const delivery = JSON.parse(delivered.stdout).stages.find(stage => stage.key === 'delivery').evidence;
  assert.equal(git(scenario.remote, 'rev-parse', scenario.branch), delivery.commit);
  assert.equal(git(scenario.task.sourceRoot, 'rev-parse', '--abbrev-ref', '@{upstream}'), `origin/${scenario.branch}`);
  assert.equal(scenario.cli('deliver', '--repo', scenario.task.sourceRoot).status, 0);
  assert.throws(() => flow.restart(scenario.id, 'review'), /immutable/);
});

test('reopened validation rejects a real report from older source and accepts a fresh failed execution', async () => {
  const scenario = await ready('validation-stale-source');
  const old = await publish(scenario, 'source:old', execute(scenario));
  await flow.complete(scenario.id, 'validation', evidence(scenario, old.reportKey));
  fs.writeFileSync(path.join(scenario.task.sourceRoot, 'test_config.py'), 'def test_update():\n    assert False\n\ndef test_update_reject():\n    assert True\n');
  git(scenario.task.sourceRoot, 'add', '.'); git(scenario.task.sourceRoot, 'commit', '-qm', 'New source needs new evidence');
  const changed = git(scenario.task.sourceRoot, 'rev-parse', 'HEAD');
  flow.restart(scenario.id, 'review'); await review(scenario.id, changed);
  flow.start(scenario.id, 'validation');
  closeDatabase();
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, old.reportKey, { commit: changed })), /different source version/);
  assert.equal(scenario.cli('deliver', '--repo', scenario.task.sourceRoot).status, 1);
  assert.equal(git(scenario.remote, 'ls-remote', '--heads', scenario.remote), '', '旧报告不能推动新提交交付');
  const fresh = execute(scenario); assert.equal(fresh.status, 1);
  await publish(scenario, 'source:fresh-failure', fresh);
  const completed = await flow.complete(scenario.id, 'validation', evidence(scenario, 'source:fresh-failure', { commit: changed }));
  assert.equal(completed.stages.find(stage => stage.key === 'validation').status, 'succeeded', '保留真实失败结果，不要求产品全部通过');
});

test('source-identical reports remain reusable after review or documentation commits', async () => {
  const scenario = await ready('validation-reuse-source');
  const report = await publish(scenario, 'source:reusable', execute(scenario));
  fs.mkdirSync(path.join(scenario.task.sourceRoot, 'docs'));
  fs.writeFileSync(path.join(scenario.task.sourceRoot, 'docs/analysis.md'), '测试与映射文档');
  git(scenario.task.sourceRoot, 'add', '.'); git(scenario.task.sourceRoot, 'commit', '-qm', 'Documentation only');
  const documented = git(scenario.task.sourceRoot, 'rev-parse', 'HEAD');
  flow.restart(scenario.id, 'review'); await review(scenario.id, documented); flow.start(scenario.id, 'validation');
  const completed = await flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, { commit: documented }));
  assert.equal(completed.stages.find(stage => stage.key === 'validation').evidence.reports[0].reportId, report.id);
});

test('completed-only legacy evidence cannot acquire a current source version retroactively', async () => {
  const scenario = await ready('validation-missing-source');
  const command = store.recordCommandExecution({ taskId: scenario.id, ...scenario.archived.context,
    configuredWorkingDirectory: scenario.task.sourceRoot, event: { type: 'item.completed', item: {
      id: 'legacy-ended-command', type: 'command_execution', command: 'python3 -m pytest test_config.py',
      cwd: scenario.task.sourceRoot, status: 'completed', exit_code: 0,
    } } });
  await publish(scenario, 'source:legacy', { status: 0, stdout: 'Historical result without a start event', executionId: command.id });
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, 'source:legacy')), /no verified execution source/);
  const replayed = { id: 'legacy-replayed-command', type: 'command_execution', command: 'python3 -m pytest test_config.py', cwd: scenario.task.sourceRoot };
  const replayContext = { taskId: scenario.id, ...scenario.archived.context, configuredWorkingDirectory: scenario.task.sourceRoot };
  store.recordCommandExecution({ ...replayContext, event: { type: 'item.started', item: { ...replayed, status: 'running' }, recovered_from_rollout: {} } });
  const recovered = store.recordCommandExecution({ ...replayContext, event: { type: 'item.completed', item: { ...replayed, status: 'completed', exit_code: 0 }, recovered_from_rollout: {} } });
  assert.equal(recovered.sourceAudit, undefined, '历史补录不能读取当前 HEAD 来补造旧执行版本');
  await flow.complete(scenario.id, 'validation', evidence(scenario, '', { reportKeys: [], nodeids: [], gaps: ['旧执行缺少源码版本，尚未重新验证'] }));
});

test('validation checks actual report instances and permits focused runs with explicit gaps', async () => {
  const scenario = await ready('validation-actual-instances');
  const actual = execute(scenario, [nodeids[0]]);
  assert.equal(actual.status, 0);
  const report = await publish(scenario, 'scope:one-case', actual);
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, {
    nodeids: [nodeids[1]], gaps: ['C1 本次未声明验证'],
  })), /actual results in the linked archived pytest HTML/);
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey)), /actual results/);
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, { nodeids: [nodeids[0]] })), /explicit validation gaps/);
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, '', { reportKeys: [], gaps: ['尚未执行'] })), /require linked actual/);
  const completed = await flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, {
    nodeids: [nodeids[0]], gaps: ['C2 未执行：本轮只验证配置更新'],
  }));
  assert.equal(completed.stages.find(stage => stage.key === 'validation').status, 'succeeded');
});

test('counts and command selection cannot replace archived result rows, and corrupt HTML fails closed', async () => {
  const scenario = await ready('validation-result-integrity');
  const actual = execute(scenario);
  await publish(scenario, 'scope:no-html', actual, { artifacts: [], metrics: { total: 2, passed: 2, failed: 0 } });
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, 'scope:no-html')), /actual results/);
  const report = await publish(scenario, 'scope:corrupt', actual);
  const artifact = getDatabase().prepare("SELECT managed_path FROM skill_report_artifacts WHERE report_id=? AND kind='pytest-html'").get(report.id);
  fs.appendFileSync(artifact.managed_path, 'corrupt');
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey)), /actual results/);
  await flow.complete(scenario.id, 'validation', evidence(scenario, 'scope:no-html', { nodeids: [], gaps: ['缺少可核验的 HTML 用例结果，尚未验证'] }));
});

test('validation pins the report revision across asynchronous result parsing', async () => {
  const scenario = await ready('validation-report-race');
  const actual = execute(scenario), key = 'scope:changing';
  await publish(scenario, key, actual);
  const parser = require('../src/pytest-result-summary'), original = parser.readTaskPytestRunSummaries;
  let entered, release;
  const reading = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  parser.readTaskPytestRunSummaries = async descriptors => {
    const result = await original(descriptors);
    entered(); await gate; return result;
  };
  const pending = flow.complete(scenario.id, 'validation', evidence(scenario, key));
  try {
    await reading;
    store.publishSkillReport(scenario.id, createTemplate({ type: 'test-result', skillId: 'feature-writing', reportKey: key,
      data: { title: '替换报告修订', status: 'succeeded', summary: '与解析开始时不同的修订', executionEvidence: { commandExecutionId: actual.executionId } } }), scenario.archived.context);
    release();
    await assert.rejects(pending, /reports changed while reading/);
    assert.equal(flow.get(scenario.id).stages.find(stage => stage.key === 'validation').status, 'running');
  } finally { release(); parser.readTaskPytestRunSummaries = original; }
});

test('historical completed validation evidence remains immutable and exactly replayable', async () => {
  const scenario = await ready('validation-historical-replay');
  const db = getDatabase(), row = db.prepare('SELECT state_json FROM task_feature_workflows WHERE task_id=?').get(scenario.id);
  const history = JSON.parse(row.state_json);
  const oldEvidence = evidence(scenario, '', { reportKeys: [], reports: [], gaps: ['旧版本只登记了收集，未执行业务测试'] });
  Object.assign(history.stages.find(stage => stage.key === 'validation'), { status: 'succeeded', evidence: oldEvidence });
  db.prepare('UPDATE task_feature_workflows SET state_json=? WHERE task_id=?').run(JSON.stringify(history), scenario.id);
  const revision = flow.get(scenario.id).revision;
  assert.equal((await flow.complete(scenario.id, 'validation', oldEvidence)).revision, revision);
  await assert.rejects(flow.complete(scenario.id, 'validation', { ...oldEvidence, nodeids: [] }), /evidence is immutable/);
});

for (const shell of [false, true]) test(`a separate tracker invocation cannot reattribute source (${shell ? 'bash' : 'direct'})`, async () => {
  const scenario = await ready('validation-background-registration-' + (shell ? 'bash' : 'direct'));
  const actual = execute(scenario);
  const base = path.join(scenario.task.sessionRoot, 'task/producer-at-a');
  const producer = getDatabase().prepare('SELECT * FROM command_executions WHERE id=?').get(actual.executionId);
  for (const [extension, value] of Object.entries({ log: actual.stdout, done: String(actual.status), state: 'finished',
    meta: JSON.stringify({ work_dir: scenario.task.sourceRoot }), cmd: producer.command })) fs.writeFileSync(base + '.' + extension, value);
  fs.writeFileSync(path.join(scenario.task.sourceRoot, 'test_config.py'), 'def test_update():\n    assert False\n\ndef test_update_reject():\n    assert True\n');
  git(scenario.task.sourceRoot, 'add', '.'); git(scenario.task.sourceRoot, 'commit', '-qm', 'Different source at registration');
  const changed = git(scenario.task.sourceRoot, 'rev-parse', 'HEAD');
  flow.restart(scenario.id, 'review'); await review(scenario.id, changed); flow.start(scenario.id, 'validation');
  const round = store.planTaskTestRound(scenario.id, { key: 'registration-source', kind: 'initial', groups: [{ key: 'main', targetCount: 2, nodeids }] });
  const register = (...extra) => spawnSync(process.execPath, [path.resolve(__dirname, '../bin/full-access/codex-skill-use'),
    'feature-writing', '--', ...(shell ? ['bash', '-c', 'exec "$@"', 'register-fixture'] : []), path.resolve(__dirname, '../bin/full-access/codex-background-track'), 'register', '--pid', '999999985', '--log', base + '.log',
    '--test-round-id', round.id, '--step-run-id', round.groups[0].id, '--json', ...extra], {
    cwd: scenario.task.sourceRoot, encoding: 'utf8', env: { ...process.env, CODEX_TASK_ID: scenario.id,
      CODEX_TASK_TURN_ID: scenario.archived.context.turnId, CODEX_TASK_ATTEMPT_ID: scenario.archived.context.attemptId,
      CODEX_TASK_SKILL_SNAPSHOT: scenario.archived.snapshotPath, CODEX_TASK_WORKSPACE_MODE: 'session-clone', CODEX_TASK_SESSION_ROOT: scenario.task.sessionRoot },
  });
  const first = register(); assert.equal(first.status, 0, first.stderr);
  const id = JSON.parse(first.stdout).externalAttemptId;
  assert.equal(store.getExternalAttempt(scenario.id, id).sourceAudit?.start, undefined, '登记命令本身不能充当生产者');
  const bound = register('--source-command-execution-id', actual.executionId); assert.equal(bound.status, 0, bound.stderr);
  assert.equal(JSON.parse(bound.stdout).externalAttemptId, id);
  assert.equal(store.getExternalAttempt(scenario.id, id).sourceAudit.start.commit, scenario.commit);
  store.reconcileExternalAttempts(scenario.id);
  const external = store.getExternalAttempt(scenario.id, id);
  assert.equal(external.sourceAudit.status, 'unverified');
  assert.equal(external.sourceAudit.producer.commandExecutionId, actual.executionId);
  const report = await publish(scenario, 'source:old-background', actual, { artifacts: [], executionEvidence: { externalAttemptId: id } });
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, { commit: changed })), /no verified execution source/);
  // Legacy rows may already carry the helper's B snapshot. Validation must
  // resolve the bound producer again instead of trusting that saved status.
  const capturedB = require('../src/feature-execution-source').captureSource(getDatabase().prepare('SELECT * FROM tasks WHERE id=?').get(scenario.id), scenario.task.sourceRoot);
  getDatabase().prepare('UPDATE external_attempts SET source_audit_json=? WHERE id=?')
    .run(JSON.stringify({ start: capturedB, end: capturedB, status: 'verified' }), id);
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, { commit: changed })), /no verified execution source/);
  const competing = store.startSkillInvocation({ taskId: scenario.id, ...scenario.archived.context,
    skillIds: ['feature-writing'], commandName: 'python3', workingDirectory: scenario.task.sourceRoot });
  const atB = execute(scenario); assert.equal(atB.status, 1);
  store.finishSkillInvocation(competing.id, { exitCode: atB.status });
  const conflicted = register('--producer-invocation-id', competing.id, '--source-command-execution-id', actual.executionId);
  assert.equal(conflicted.status, 0, conflicted.stderr);
  const conflict = store.getExternalAttempt(scenario.id, id).sourceAudit;
  assert.equal(conflict.start.status, 'conflict', '真实生产命令 A 与启动器 B 冲突时不能静默选择版本');
  assert.equal(conflict.status, 'unverified');
  assert.equal(conflict.producer.skillInvocationId, competing.id);
  const terminal = register('--source-command-execution-id', actual.executionId); assert.equal(terminal.status, 0, terminal.stderr);
  assert.equal(store.getExternalAttempt(scenario.id, id).sourceAudit.start.commit, scenario.commit);
  assert.equal(scenario.cli('deliver', '--repo', scenario.task.sourceRoot).status, 1);
  assert.equal(git(scenario.remote, 'ls-remote', '--heads', scenario.remote), '');
});

test('background reports inherit producer source evidence and verify it again at completion', async () => {
  const scenario = await ready('validation-background-source');
  const invocation = store.startSkillInvocation({ taskId: scenario.id, ...scenario.archived.context,
    skillIds: ['feature-writing'], commandName: 'python3', workingDirectory: scenario.task.sourceRoot });
  const actual = execute(scenario);
  store.finishSkillInvocation(invocation.id, { exitCode: actual.status });
  const base = path.join(scenario.task.sessionRoot, 'task/pytest-background');
  for (const [extension, value] of Object.entries({ log: actual.stdout, done: String(actual.status), state: 'finished',
    meta: JSON.stringify({ work_dir: scenario.task.sourceRoot }),
    cmd: getDatabase().prepare('SELECT command FROM command_executions WHERE id=?').get(actual.executionId).command })) {
    fs.writeFileSync(base + '.' + extension, value);
  }
  const round = store.planTaskTestRound(scenario.id, { key: 'background-source', kind: 'initial', groups: [{ key: 'main', targetCount: 2, nodeids }] });
  assert.throws(() => store.registerExternalAttempt({ taskId: scenario.id, ...scenario.archived.context, stepRunId: round.groups[0].id,
    producerInvocationId: 'missing-invocation', workingDirectory: scenario.task.sessionRoot, logPath: base + '.log', pid: 999999987 }), /producer invocation does not belong/);
  const tracking = store.startSkillInvocation({ taskId: scenario.id, ...scenario.archived.context,
    skillIds: ['feature-writing'], commandName: 'codex-background-track', workingDirectory: scenario.task.sourceRoot });
  const external = store.registerExternalAttempt({ taskId: scenario.id, ...scenario.archived.context, stepRunId: round.groups[0].id,
    skillInvocationId: tracking.id, workingDirectory: scenario.task.sessionRoot, logPath: base + '.log', pid: 999999987 });
  assert.equal(external.sourceAudit?.start, undefined);
  store.finishSkillInvocation(tracking.id, { exitCode: 0 });
  store.registerExternalAttempt({ taskId: scenario.id, ...scenario.archived.context, stepRunId: round.groups[0].id,
    producerInvocationId: invocation.id, workingDirectory: scenario.task.sessionRoot, logPath: base + '.log', pid: 999999987 });
  store.reconcileExternalAttempts(scenario.id);
  const ended = store.getExternalAttempt(scenario.id, external.id);
  assert.equal(ended.sourceAudit.status, 'verified');
  assert.equal(ended.sourceAudit.producer.skillInvocationId, invocation.id);
  assert.equal(ended.producerInvocationId, invocation.id);
  fs.writeFileSync(base + '.cmd', getDatabase().prepare('SELECT command FROM command_executions WHERE id=?').get(actual.executionId).command.replace('--rootdir=.', '--rootdir=/outside'));
  closeDatabase();
  const report = await publish(scenario, 'source:background', actual, { executionEvidence: { externalAttemptId: external.id } });
  await flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey));
});

test('an invocation created after a finished result cannot become that result producer', async () => {
  const scenario = await ready('validation-late-producer');
  const actual = execute(scenario);
  const base = path.join(scenario.task.sessionRoot, 'task/late-producer');
  for (const [extension, value] of Object.entries({ log: actual.stdout, done: '0', state: 'finished', meta: JSON.stringify({ work_dir: scenario.task.sourceRoot }),
    cmd: getDatabase().prepare('SELECT command FROM command_executions WHERE id=?').get(actual.executionId).command })) fs.writeFileSync(base + '.' + extension, value);
  const actualStart = store.listCommandExecutions(scenario.id).find(row => row.id === actual.executionId).sourceAudit.start.at;
  const finished = new Date(Date.parse(actualStart) + 1);
  fs.utimesSync(base + '.done', finished, finished);
  const registration = store.startSkillInvocation({ taskId: scenario.id, ...scenario.archived.context,
    skillIds: ['feature-writing'], commandName: 'bash', workingDirectory: scenario.task.sourceRoot });
  store.finishSkillInvocation(registration.id, { exitCode: 0 });
  const round = store.planTaskTestRound(scenario.id, { key: 'late-producer', kind: 'initial', groups: [{ key: 'main', targetCount: 2, nodeids }] });
  const external = store.registerExternalAttempt({ taskId: scenario.id, ...scenario.archived.context, stepRunId: round.groups[0].id,
    producerInvocationId: registration.id, workingDirectory: scenario.task.sessionRoot, logPath: base + '.log', pid: 999999986 });
  store.reconcileExternalAttempts(scenario.id);
  const ended = store.getExternalAttempt(scenario.id, external.id);
  assert.equal(ended.sourceAudit.status, 'unverified');
  assert.match(ended.sourceAudit.start.reason, /result predates/);
  const report = await publish(scenario, 'producer:late', actual, { artifacts: [], executionEvidence: { externalAttemptId: external.id } });
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey)), /no verified execution source/);
  fs.unlinkSync(base + '.done'); closeDatabase();
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey)), /no verified execution source/);
});

test('late native rollout recovery uses the real Skill invocation version instead of the current checkout', async () => {
  const scenario = await ready('validation-native-source');
  fs.mkdirSync(path.join(scenario.task.sourceRoot, '.feature-output'), { recursive: true });
  const reportPath = path.join(scenario.task.sourceRoot, '.feature-output', 'native.html');
  const args = ['feature-writing', '--', 'python3', '-m', 'pytest', '-q', '-p', 'no:cacheprovider',
    '-p', 'pytest_html.plugin', '-p', 'pytest_metadata.plugin', '--self-contained-html', '--html=' + reportPath, '--rootdir=.', 'test_config.py'];
  const started = new Date().toISOString();
  const actual = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/full-access/codex-skill-use'), ...args], {
    cwd: scenario.task.sourceRoot, encoding: 'utf8', env: { ...process.env, PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', PYTHONDONTWRITEBYTECODE: '1',
      CODEX_TASK_ID: scenario.id, CODEX_TASK_TURN_ID: scenario.archived.context.turnId,
      CODEX_TASK_ATTEMPT_ID: scenario.archived.context.attemptId, CODEX_TASK_SKILL_SNAPSHOT: scenario.archived.snapshotPath },
  });
  const ended = new Date().toISOString();
  assert.equal(actual.status, 0, actual.stderr + actual.stdout);
  fs.writeFileSync(path.join(scenario.task.sourceRoot, 'test_config.py'), 'def test_update():\n    assert False\n\ndef test_update_reject():\n    assert True\n');
  git(scenario.task.sourceRoot, 'add', '.'); git(scenario.task.sourceRoot, 'commit', '-qm', 'Source moved before rollout ingestion');
  const changed = git(scenario.task.sourceRoot, 'rev-parse', 'HEAD');
  const item = { id: 'native-replayed-source', type: 'command_execution', command: 'codex-skill-use ' + args.join(' '), cwd: scenario.task.sourceRoot };
  const context = { taskId: scenario.id, ...scenario.archived.context, configuredWorkingDirectory: scenario.task.sourceRoot };
  store.recordCommandExecution({ ...context, ts: started,
    event: { type: 'item.started', item: { ...item, status: 'running' }, recovered_from_rollout: { timestamp: started } } });
  const command = store.recordCommandExecution({ ...context, ts: ended,
    event: { type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 }, recovered_from_rollout: { timestamp: ended } } });
  assert.equal(command.sourceAudit.status, 'verified');
  assert.equal(command.sourceAudit.start.commit, scenario.commit, '迟到的历史记录必须保留真实执行源码，不能采样当前新 HEAD');
  const report = await publish(scenario, 'source:native', { ...actual, executionId: command.id, reportPath });
  await flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey));
  flow.restart(scenario.id, 'review'); await review(scenario.id, changed); flow.start(scenario.id, 'validation');
  await assert.rejects(flow.complete(scenario.id, 'validation', evidence(scenario, report.reportKey, { commit: changed })), /different source version/);
});
