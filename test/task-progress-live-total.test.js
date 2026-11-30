'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-live-total-'));
Object.assign(process.env, { CODEX_DESK_DATA_DIR: path.join(root, 'data'),
  CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'), CODEX_TASK_WORKSPACE_ROOTS: path.join(root, 'workspace') });
fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { executionCollectedTotal, refreshTaskTestProgress } = require('../src/task-test-progress');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });

function writeResults(file, count) {
  const tests = Object.fromEntries(Array.from({ length: count }, (_, index) => ['case-' + index, [{ result: 'Passed' }]]));
  fs.writeFileSync(file, '<div data-jsonblob="' + JSON.stringify({ tests }).replaceAll('"', '&quot;') + '">');
}

function fixture(id, metadata, { taskId = id, reportKey = 'stage:initial', single = false, selectionTotal } = {}) {
  if (!store.getSession(taskId)) store.saveSession(taskId, { name: taskId, objective: 'live progress', workingDir: '.' });
  const db = getDatabase();
  const now = new Date().toISOString();
  const normal = selectionTotal == null ? path.join(root, 'workspace', id + '-normal.html')
    : path.join(root, 'workspace', id, 'report', id + '.html');
  const pending = path.join(root, 'workspace', id + '-restful.html');
  fs.mkdirSync(path.dirname(normal), { recursive: true });
  writeResults(normal, 2);
  const selection = path.join(path.dirname(path.dirname(normal)), 'selection-markers.json');
  const writeSelection = count => fs.writeFileSync(selection, JSON.stringify({ selected_count: count, long_count: 0,
    items: Array.from({ length: count }, (_, index) => ({ nodeid: 'case-' + index, markers: [] })) }));
  if (selectionTotal != null) writeSelection(selectionTotal);
  const declarations = [{ key: 'stage-normal', kind: 'pytest-html', path: normal },
    ...(!single ? [{ key: 'stage-restful_paramcheck', kind: 'pytest-html', path: pending }] : [])];
  db.prepare(`INSERT INTO external_attempts(id,task_id,chain_key,generation,label,status,log_path,meta_path,
    artifact_declarations_json,result_json,started_at,created_at,updated_at)
    VALUES (?,?,?,1,?,'running',?,?,?,?,?,?,?)`).run('external-' + id, taskId, id, id, normal + '.log', normal + '.meta',
    JSON.stringify(declarations), JSON.stringify({ meta: metadata ? { ...metadata, normal_report: normal } : {} }), now, now, now);
  db.prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,skill_id,skill_version,
    skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,1,?,2,'fixture',1,'','test-result','running',?,?,?,?)`).run(id, taskId, reportKey, id, id, id,
    JSON.stringify({ metrics: [], executionEvidence: { externalAttemptId: 'external-' + id } }), now);
  return { normal, pending, selection, writeSelection, db, async progress() { return (await refreshTaskTestProgress(db, [taskId])).get(taskId); } };
}

function publishReport(db, taskId, key, metrics, { revision = 1, status = 'running', externalAttemptId, relatedReportKeys = [] } = {}) {
  const payload = { metrics, relatedReportKeys, ...(externalAttemptId ? { executionEvidence: { externalAttemptId } } : {}) };
  db.prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,skill_id,skill_version,
    skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,?,?,2,'fixture',1,'','test-result',?,?,?, ?,?)`).run(taskId + ':' + key + ':' + revision,
    taskId, key, revision, key + revision, status, key, key, JSON.stringify(payload), new Date().toISOString());
}

for (const linked of [true, false]) test(`a final report takes over from live snapshots after a process exits (linked=${linked})`, async () => {
  const id = 'sealed-result-' + linked;
  const value = fixture(id, { selected: 10 }, { reportKey: 'suite:initial', single: true });
  await value.progress();
  // 业务步骤：最终报告已发布，原始 HTML 被归档移走，旧运行修订不能重新接管。
  fs.unlinkSync(value.normal);
  value.db.prepare("UPDATE external_attempts SET status='failed' WHERE task_id=?").run(id);
  publishReport(value.db, id, 'suite:initial', [{ key: 'total', value: 10 }, { key: 'passed', value: 8 }, { key: 'failed', value: 2 }],
    { revision: 2, status: 'failed', externalAttemptId: linked ? 'external-' + id : undefined });
  const progress = await value.progress();
  assert.equal(progress.runs.initial.completed, 10);
  assert.equal(progress.runs.initial.passed, 8);
  assert.equal(progress.runs.initial.failed, 2);
  assert.equal(progress.runs.initial.status, 'failed');
  assert.equal(progress.liveProgress, undefined, '最终结果接管后应停止旧 HTML 的读取和过期诊断');
});

for (const linked of [true, false]) test(`a collected stage total keeps live child results visible (linked=${linked})`, async () => {
  const id = 'collection-parent-' + linked;
  const value = fixture(id, { selected: 20 }, { reportKey: 'suite:initial:gw51', single: true });
  // 业务步骤：阶段先发布采集总数；当前已有 2 个真实结果，分母和结果分别取证。
  publishReport(value.db, id, 'suite:stage:initial', [{ key: 'total', value: 20 }],
    { relatedReportKeys: linked ? ['suite:initial:gw51'] : [] });
  const progress = await value.progress();
  assert.equal(progress.runs.initial.total, 20);
  assert.equal(progress.runs.initial.completed, 2);
  assert.equal(progress.runs.initial.percent, 10);
});

test('an incomplete stage snapshot does not freeze newer child results', async () => {
  const value = fixture('partial-parent', { selected: 20 }, { reportKey: 'suite:initial:gw51', single: true });
  writeResults(value.normal, 6);
  // 业务步骤：父报告仍是较早的部分结果，子 HTML 已继续增长。
  publishReport(value.db, 'partial-parent', 'suite:stage:initial', [{ key: 'total', value: 20 }, { key: 'passed', value: 2 }],
    { status: 'partial', relatedReportKeys: ['suite:initial:gw51'] });
  const progress = await value.progress();
  assert.equal(progress.runs.initial.total, 20);
  assert.equal(progress.runs.initial.completed, 6);
});

test('a peer with an unknown collection total prevents a false overall 100 percent', async () => {
  const taskId = 'peer-total-unknown';
  const known = fixture('known-peer', { selected: 10 }, { taskId, reportKey: 'suite:initial:known', single: true });
  writeResults(known.normal, 10);
  const pending = fixture('pending-peer', undefined, { taskId, reportKey: 'suite:initial:pending', single: true });
  fs.unlinkSync(pending.normal);
  // 业务步骤：一路已完成，另一路还未取得采集总数，不能把已知子集当作整轮。
  let progress = await known.progress();
  assert.equal(progress.runs.initial.completed, 10);
  assert.equal(progress.runs.initial.totalKnown, false);
  assert.equal(progress.runs.initial.percent, 0);
  known.db.prepare('UPDATE external_attempts SET result_json=? WHERE id=?').run(JSON.stringify({ meta: { selected: 10 } }), 'external-pending-peer');
  progress = await known.progress();
  assert.equal(progress.runs.initial.total, 20);
  assert.notEqual(progress.runs.initial.totalKnown, false);
  assert.equal(progress.runs.initial.percent, 50);
});

test('a validated collection total survives a temporary manifest read failure', async () => {
  const value = fixture('collection-kept', undefined, { single: true, selectionTotal: 10 });
  await value.progress();
  // 业务步骤：同一执行的采集清单正在重写；只更新有效的 HTML 结果，不抹除已确认分母。
  fs.writeFileSync(value.selection, '{');
  writeResults(value.normal, 3);
  let progress = await value.progress();
  assert.equal(progress.runs.initial.total, 10);
  assert.equal(progress.runs.initial.completed, 3);
  assert.notEqual(progress.runs.initial.totalKnown, false);
  assert.equal(progress.liveProgress.status, 'error');
  value.writeSelection(10);
  progress = await value.progress();
  assert.equal(progress.runs.initial.percent, 30);
  assert.equal(progress.liveProgress.status, 'ready');
});

test('independent report groups keep their own collection totals and count each child once', async () => {
  const taskId = 'independent-parents';
  const first = fixture('parent-a-child', { selected: 10 }, { taskId, reportKey: 'suite:initial:a', single: true });
  fixture('parent-b-child', { selected: 20 }, { taskId, reportKey: 'suite:initial:b', single: true });
  // 业务步骤：两组有各自采集汇总，根阶段尚未发布结果，不能全局只挑一张 stage 卡。
  publishReport(first.db, taskId, 'group-a:stage:initial', [{ key: 'total', value: 10 }], { relatedReportKeys: ['suite:initial:a'] });
  publishReport(first.db, taskId, 'group-b:stage:initial', [{ key: 'total', value: 20 }], { relatedReportKeys: ['suite:initial:b'] });
  publishReport(first.db, taskId, 'release:stage:initial', [], { relatedReportKeys: ['group-a:stage:initial', 'group-b:stage:initial'] });
  const progress = await first.progress();
  assert.equal(progress.runs.initial.total, 30);
  assert.equal(progress.runs.initial.completed, 4);
});

test('a full-stage collection includes children whose report registration has not arrived yet', async () => {
  const value = fixture('future-report', { selected: 10 }, { reportKey: 'suite:initial:a', single: true });
  // 业务步骤：整轮已采集 30 个，其中一路报告还未登记；当前已知结果仍用整轮分母。
  publishReport(value.db, 'future-report', 'release:stage:initial', [{ key: 'total', value: 30 }],
    { relatedReportKeys: ['suite:initial:a', 'suite:initial:future'] });
  const progress = await value.progress();
  assert.equal(progress.runs.initial.total, 30);
  assert.equal(progress.runs.initial.completed, 2);
  assert.notEqual(progress.runs.initial.totalKnown, false);
});

test('running multi-group progress uses collection totals including groups that have not started', async () => {
  const value = fixture('planned-groups', { normal_selected: '10', restful_selected: '4',
    paramcheck_selected: '6', restful_paramcheck_selected: '10' });
  // 业务步骤：只生成第一组部分结果，第二组尚未启动，采集总数已确定。
  let progress = await value.progress();
  assert.equal(progress.runs.initial.total, 20, '未启动分组仍应计入分母，别名计数不能重复相加');
  assert.equal(progress.runs.initial.completed, 2);
  assert.equal(progress.runs.initial.percent, 10, '已生成结果的数量不能同时充当总数而显示 100%');
  // 业务步骤：第一组继续完成，再启动第二组，进度只增加完成数量。
  writeResults(value.normal, 5);
  progress = await value.progress();
  assert.equal(progress.runs.initial.percent, 25);
  writeResults(value.pending, 3);
  progress = await value.progress();
  assert.equal(progress.runs.initial.total, 20);
  assert.equal(progress.runs.initial.completed, 8);
  assert.equal(progress.runs.initial.percent, 40);
});

test('an HTML write in progress preserves the last validated counts for the same execution', async () => {
  const value = fixture('pending-write', { normal_selected: 10, restful_paramcheck_selected: 10 });
  await value.progress();
  // 业务步骤：pytest 正在重写 HTML，当前文件暂时不完整。
  fs.writeFileSync(value.normal, '<div data-jsonblob="{');
  let progress = await value.progress();
  assert.equal(progress.runs.initial.completed, 2, '刷新失败不能抹掉此前已校验的完成结果');
  assert.equal(progress.runs.initial.percent, 10);
  assert.equal(progress.liveProgress.status, 'error');
  // 业务步骤：HTML 写完后读取新结果。
  writeResults(value.normal, 6);
  progress = await value.progress();
  assert.equal(progress.runs.initial.completed, 6);
  assert.equal(progress.runs.initial.percent, 30);
});

test('missing collection totals remain explicitly unknown instead of showing false completion', async () => {
  const value = fixture('unknown-total');
  // 业务步骤：报告和执行元数据都没有采集总数，只能确认当前已完成的数量。
  const progress = await value.progress();
  assert.equal(progress.runs.initial.completed, 2);
  assert.equal(progress.runs.initial.totalKnown, false);
  assert.equal(progress.runs.initial.percent, 0, '缺失分母时不能显示 100%');
  assert.equal(progress.totalKnown, false);
});

test('collection metadata must match every registered report without ambiguous groups', () => {
  const declarations = [{ key: 'run-normal', kind: 'pytest-html', path: '/normal.html' },
    { key: 'run-restful_paramcheck', kind: 'pytest-html', path: '/restful.html' }];
  // 业务步骤：核对同一执行的报告路径及分组别名。
  assert.equal(executionCollectedTotal({ normal_selected: '10', normal_report: '/normal.html',
    restful_selected: '4', paramcheck_selected: '6', restful_paramcheck_selected: '10' }, declarations), 20);
  assert.equal(executionCollectedTotal({ normal_selected: '10', normal_report: '/other-execution.html',
    restful_paramcheck_selected: '10' }, declarations), null, '外部执行的路径不能混入当前总数');
  assert.equal(executionCollectedTotal({ normal_selected: '10' }, declarations), null, '分组计数不完整时不能猜总数');
});

test('an empty stage summary retains both gateways live results until it publishes actual counts', async () => {
  const value = fixture('empty-parent-gw51', { normal_selected: 10, restful_paramcheck_selected: 10 },
    { taskId: 'empty-parent', reportKey: 'release:initial:gw51' });
  fixture('empty-parent-gw53', undefined, { taskId: 'empty-parent', reportKey: 'release:initial:gw53', single: true, selectionTotal: 10 });
  const payload = { metrics: [], relatedReportKeys: ['release:initial:gw51', 'release:initial:gw53'] };
  const now = new Date().toISOString();
  value.db.prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,skill_id,skill_version,
    skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES ('empty-parent-summary','empty-parent','release:stage:initial',1,'summary',2,'fixture',1,'',
      'test-result','running','Initial','Initial',?,?)`).run(JSON.stringify(payload), now);
  // 业务步骤：阶段卡片只有关联信息，两个网关已分别生成实时结果。
  let progress = await value.progress();
  assert.equal(progress.runs.initial.completed, 4, '空汇总不能屏蔽子报告的已完成结果');
  assert.equal(progress.runs.initial.total, 30, '两路分母必须包括尚未执行的串行分组');
  assert.notEqual(progress.runs.initial.totalKnown, false);
  assert.equal(progress.runs.initial.percent, 13);
  // 业务步骤：一路 PID 已结束，最终报告尚未发布，实时计数和采集分母仍应保留。
  value.db.prepare("UPDATE external_attempts SET status='failed' WHERE id='external-empty-parent-gw53'").run();
  progress = await value.progress();
  assert.equal(progress.runs.initial.total, 30, '进程结束不能在汇总发布前丢掉整路分母');
  assert.equal(progress.runs.initial.completed, 4);
  // 业务步骤：阶段汇总最终发布完整计数后，子报告不应重复累计。
  payload.metrics = [{ key: 'total', value: 30 }, { key: 'passed', value: 29 }, { key: 'failed', value: 1 }];
  value.db.prepare("UPDATE skill_reports SET payload_json=?,revision=2,status='succeeded' WHERE id='empty-parent-summary'").run(JSON.stringify(payload));
  progress = await value.progress();
  assert.equal(progress.runs.initial.completed, 30);
  assert.equal(progress.runs.initial.total, 30);
  assert.equal(progress.runs.initial.failed, 1);
});

test('unstarted reports are pending while a previously parsed report disappearing remains visible as an error', async () => {
  const value = fixture('pending-not-error', { normal_selected: 10, restful_paramcheck_selected: 10 });
  // 业务步骤：第二组尚未生成 HTML，第一组进度应继续显示。
  let progress = await value.progress();
  assert.equal(progress.liveProgress.status, 'pending');
  assert.equal(progress.liveProgress.code, 'LIVE_PROGRESS_WAITING_FOR_REPORTS');
  assert.equal(progress.liveProgress.pendingReports, 1);
  writeResults(value.pending, 3);
  progress = await value.progress();
  assert.equal(progress.liveProgress.status, 'ready');
  // 业务步骤：已成功读取的文件意外消失，应提示不可用并保留已验证结果。
  fs.unlinkSync(value.pending);
  progress = await value.progress();
  assert.equal(progress.liveProgress.status, 'partial');
  assert.equal(progress.liveProgress.code, 'LIVE_PROGRESS_SOURCE_UNAVAILABLE');
  assert.equal(progress.liveProgress.pendingReports, 0);
  assert.equal(progress.runs.initial.completed, 5);
});

test('a registered report can recover its collection total from a matching selection manifest', async () => {
  const value = fixture('selection-total', undefined, { single: true, selectionTotal: 10 });
  // 业务步骤：外层调度器没有转发 selected，报告同目录保存了完整采集清单。
  let progress = await value.progress();
  assert.equal(progress.runs.initial.total, 10);
  assert.equal(progress.runs.initial.percent, 20);
  assert.notEqual(progress.runs.initial.totalKnown, false);
  // 业务步骤：HTML 不变，采集清单单独更新，也必须使缓存失效。
  value.writeSelection(20);
  progress = await value.progress();
  assert.equal(progress.runs.initial.total, 20);
  assert.equal(progress.runs.initial.percent, 10);
});

test('collection establishes a fixed denominator before any HTML has been generated', async () => {
  const value = fixture('selection-before-html', undefined, { single: true, selectionTotal: 10 });
  fs.unlinkSync(value.normal);
  // 业务步骤：先完成采集，pytest 尚未写出首份 HTML。
  let progress = await value.progress();
  assert.equal(progress.runs.initial.available, true);
  assert.equal(progress.runs.initial.total, 10, '分母必须独立于 HTML 是否生成');
  assert.equal(progress.runs.initial.completed, 0);
  assert.equal(progress.runs.initial.resultKnown, false);
  assert.equal(progress.liveProgress.status, 'pending');
  // 业务步骤：后续 HTML 逐步写入，仅分子变化。
  writeResults(value.normal, 3);
  progress = await value.progress();
  assert.equal(progress.runs.initial.total, 10);
  assert.equal(progress.runs.initial.completed, 3);
  assert.equal(progress.runs.initial.percent, 30);
  assert.equal(progress.liveProgress.status, 'ready');
});

test('execution collection metadata remains sufficient when all report files are still absent', async () => {
  const value = fixture('metadata-before-html', { normal_selected: 10, restful_paramcheck_selected: 10 });
  fs.unlinkSync(value.normal);
  // 业务步骤：两组已采集完毕，但都尚未输出 HTML；总数不能等待第一份报告。
  const progress = await value.progress();
  assert.equal(progress.runs.initial.available, true);
  assert.equal(progress.runs.initial.total, 20);
  assert.equal(progress.runs.initial.completed, 0);
  assert.equal(progress.liveProgress.status, 'pending');
  assert.equal(progress.liveProgress.pendingReports, 2);
});

test('a selection manifest does not erase validated counts while HTML is being rewritten', async () => {
  const value = fixture('selection-during-write', undefined, { single: true, selectionTotal: 10 });
  await value.progress();
  // 业务步骤：分母已采集，pytest 重写 HTML 时结果暂不可解析，保留此前进度。
  fs.writeFileSync(value.normal, '<div data-jsonblob="{');
  let progress = await value.progress();
  assert.equal(progress.runs.initial.total, 10);
  assert.equal(progress.runs.initial.completed, 2);
  assert.equal(progress.liveProgress.status, 'error');
  writeResults(value.normal, 6);
  progress = await value.progress();
  assert.equal(progress.runs.initial.total, 10);
  assert.equal(progress.runs.initial.completed, 6);
  assert.equal(progress.liveProgress.status, 'ready');
});

for (const invalid of ['count-mismatch', 'duplicate-nodeid', 'unrelated-nodeids', 'symlink', 'oversized']) {
  test(`invalid selection evidence does not invent a collection total (${invalid})`, async () => {
    const value = fixture('selection-' + invalid, undefined, { single: true, selectionTotal: 10 });
    // 业务步骤：清单计数、唯一性、结果归属、文件类型或大小不可信时，保持分母未知。
    const data = JSON.parse(fs.readFileSync(value.selection, 'utf8'));
    if (invalid === 'count-mismatch') data.selected_count++;
    if (invalid === 'duplicate-nodeid') data.items[1] = data.items[0];
    if (invalid === 'unrelated-nodeids') data.items.forEach(item => { item.nodeid = 'other-' + item.nodeid; });
    if (invalid === 'symlink') {
      const target = value.selection + '.real'; fs.renameSync(value.selection, target); fs.symlinkSync(target, value.selection);
    } else if (invalid === 'oversized') fs.truncateSync(value.selection, 8 * 1024 * 1024 + 1);
    else fs.writeFileSync(value.selection, JSON.stringify(data));
    const progress = await value.progress();
    assert.equal(progress.runs.initial.completed, 2);
    assert.equal(progress.runs.initial.totalKnown, false);
    assert.equal(progress.runs.initial.percent, 0);
  });
}
