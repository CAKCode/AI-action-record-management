require('./fixtures/isolated-platform-env.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-analysis-live-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: workspace, SOURCE_CODEX_HOME: path.join(root, 'source'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

test('concurrent cold requests share one cycle analysis snapshot', async () => {
  const cycle = store.createReleaseCycle({ id: 'shared-analysis', releaseKey: 'shared-analysis',
    taskTemplate: { name: 'Shared analysis', objective: 'Share cold work', workingDir: workspace, workspaceMode: 'shared' } });
  store.saveSession('shared-analysis-task', { name: 'Shared Task', objective: 'Cold analysis', workingDir: workspace });
  store.linkTaskToReleaseCycle('shared-analysis-task', cycle.id);
  const [first, second] = await Promise.all([store.listReleaseCycleAnalysis(cycle.id), store.listReleaseCycleAnalysis(cycle.id)]);
  assert.strictEqual(first, second);
  assert.equal(first.groups.regression.tasks.length, 1);
});

function runningCycle() {
  const cycle = store.createReleaseCycle({
    id: 'live-cycle', name: 'Live cycle', releaseKey: 'v1', project: 'cloudRecord',
    taskTemplate: { name: 'Regression', objective: 'Live results', workingDir: workspace,
      workspaceMode: 'shared', sourceMode: 'shared-repo', testType: 'regression' },
  });
  const taskId = 'live-regression';
  store.saveSession(taskId, { name: 'Live regression', objective: 'Live results', workingDir: workspace, testType: 'regression' });
  store.linkTaskToReleaseCycle(taskId, cycle.id);
  const round = store.planTaskTestRound(taskId, { key: 'initial', kind: 'initial', groups: [{ key: 'gw51', targetCount: 2 }] });
  const reportPath = path.join(root, 'live.html');
  const payload = { testRoundId: round.id, artifacts: [{ key: 'html', kind: 'pytest-html', path: reportPath }] };
  const db = getDatabase();
  db.prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,
    skill_id,skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at,step_run_id)
    VALUES ('live-report',?,'live',1,'live',2,'fixture-test',1,?,'test-result','running','Live','Live',?,?,?)`)
    .run(taskId, 'a'.repeat(64), JSON.stringify(payload), '2026-11-25T01:00:00Z', round.groups[0].id);
  db.prepare("UPDATE step_runs SET status='running',started_at=? WHERE id=?")
    .run('2026-11-25T01:00:00Z', round.groups[0].id);
  db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(taskId);
  return { cycleId: cycle.id, taskId, reportPath };
}

function writeResults(reportPath, outcomes, replace = false) {
  const tests = Object.fromEntries(Object.entries(outcomes).map(([nodeid, result]) => [nodeid, [{ result }]]));
  const target = replace ? `${reportPath}.tmp` : reportPath;
  fs.writeFileSync(target, `<div data-jsonblob="${JSON.stringify({ tests }).replace(/"/g, '&quot;')}"></div>`);
  if (replace) fs.renameSync(target, reportPath);
}

test('cycle chart follows live HTML changes without report revisions or managed artifacts', async t => {
  const { cycleId, taskId, reportPath } = runningCycle();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const read = () => store.listReleaseCycleAnalysis(cycleId);
  const nextSnapshot = () => { now += 6000; return read(); };
  const task = analysis => analysis.groups.regression.tasks[0];

  // 尚未生成 HTML 时没有可画结果；相同数据应复用现有缓存。
  const missing = await read();
  assert.equal(task(missing).finalCounts, null);
  assert.strictEqual(await read(), missing);

  // 仅生成源文件，不更新数据库；热缓存过期后必须出现第一例结果。
  writeResults(reportPath, { test_a: 'Passed' });
  const first = await nextSnapshot();
  assert.equal(task(first).finalCounts.passed, 1);
  assert.equal(task(first).finalCounts.unknown, 1);
  assert.equal(task(first).finalComplete, false);
  assert.strictEqual(await nextSnapshot(), first);

  // HTML 增加 Fail，周期图表与任务摘要必须同步，运行中仍不宣称最终完成。
  writeResults(reportPath, { test_a: 'Passed', test_b: 'Failed' });
  const appended = await nextSnapshot();
  const summary = await store.taskTestResults(taskId);
  assert.deepEqual(task(appended).finalCounts, summary.final);
  assert.equal(task(appended).finalCounts.failed, 1);
  assert.equal(task(appended).finalCounts.unknown, 0);
  assert.equal(task(appended).finalComplete, false);

  // 同长度改写也必须生效，不能仅以字节数判断文件未变。
  const before = fs.statSync(reportPath);
  writeResults(reportPath, { test_a: 'Passed', test_b: 'Passed' });
  assert.equal(fs.statSync(reportPath).size, before.size);
  const rewritten = await nextSnapshot();
  assert.equal(task(rewritten).finalCounts.passed, 2);
  assert.equal(task(rewritten).finalCounts.failed, 0);

  // 原子替换后大小与修改时间相同，也需要根据文件身份变化重新统计。
  const prior = fs.statSync(reportPath);
  writeResults(reportPath, { test_a: 'Passed', test_b: 'Failed' }, true);
  fs.utimesSync(reportPath, prior.atime, prior.mtime);
  const replaced = await nextSnapshot();
  assert.equal(task(replaced).finalCounts.failed, 1);
  assert.equal(replaced.trend.length, 0);

  // 文件暂时消失时清除旧计数，重新生成后恢复；运行中一直不纳入折线。
  fs.unlinkSync(reportPath);
  const unavailable = await nextSnapshot();
  assert.equal(task(unavailable).finalCounts, null);
  assert.equal(unavailable.trend.length, 0);
  writeResults(reportPath, { test_a: 'Passed', test_b: 'Failed' });
  const restored = await nextSnapshot();
  assert.equal(task(restored).finalCounts.failed, 1);
  assert.equal(restored.trend.length, 0);

  // 状态切换无需等待热缓存过期，即使 updated_at 没变化也必须更新图表成员。
  const db = getDatabase();
  const updatedAt = db.prepare('SELECT updated_at FROM tasks WHERE id=?').get(taskId).updated_at;
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  const review = await read();
  assert.equal(review.trend.length, 1);
  assert.equal(review.trend[0].status, 'waiting_review');
  assert.equal(review.trend[0].finalCounts.failed, 1);
  for (const status of ['running', 'stopped', 'completed', 'waiting_input', 'failed', 'interrupted', 'queued', 'recovering', 'stopping', 'waiting_scheduled', 'idle']) {
    db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, taskId);
    const excluded = await read();
    assert.equal(excluded.trend.length, 0, status);
    assert.equal(excluded.groups.regression.tasks.length, 1, status);
  }
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  assert.equal((await read()).trend.length, 1);
  assert.equal(db.prepare('SELECT updated_at FROM tasks WHERE id=?').get(taskId).updated_at, updatedAt);
  assert.equal(getDatabase().prepare('SELECT COUNT(*) AS n FROM skill_report_artifacts').get().n, 0);
  assert.equal(getDatabase().prepare('SELECT revision FROM skill_reports WHERE id=?').get('live-report').revision, 1);
});
