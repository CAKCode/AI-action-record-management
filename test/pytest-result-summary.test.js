const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { supplementFinalPytestCounts } = require('../src/pytest-log-supplements');
const {
  readTaskPytestRunSummaries,
  readTaskPytestSummary,
  readLivePytestCases,
  readLivePytestProgressAsync,
} = require('../src/pytest-result-summary');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pytest-result-summary-'));
let sequence = 0;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function report(scope, results, options = {}) {
  const id = `report-${++sequence}`;
  const tests = Object.fromEntries(Object.entries(results).map(([nodeid, result]) => [nodeid,
    (Array.isArray(result) ? result : [result]).map(result => ({ result }))]));
  const encoded = JSON.stringify({ tests }).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const content = `<html><div data-jsonblob="${encoded}"></div></html>`;
  const filePath = path.join(root, `${id}.html`);
  fs.writeFileSync(filePath, content);
  return { id, filePath, bytes: Buffer.byteLength(content), sha256: crypto.createHash('sha256').update(content).digest('hex'),
    scope, executionKey: id, at: `2026-10-27T12:${String(sequence).padStart(2, '0')}:00Z`, ...options };
}

test('verified log results supplement only the confirmed report snapshot', () => {
  const taskId = 'series-fc5c7983026392af866a49d4';
  const db = { prepare: () => ({ get: () => ({ created_at: '2026-11-23T15:00:00.765Z' }) }) };
  const original = { total: 8631, passed: 6966, failed: 859, error: 1, skipped: 792, xfailed: 4, xpassed: 0, unknown: 9 };
  const result = supplementFinalPytestCounts(db, taskId, original, false);
  assert.deepEqual(result.final, { ...original, passed: 6975, unknown: 0 });
  assert.deepEqual(result.rawFinal, original);
  assert.deepEqual(result.resultAdjustments, [{ source: 'pytest_execution_log', group: 'GW51 restful_paramcheck',
    reportPassed: 1316, logPassed: 1325, passed: 9 }]);
  assert.equal(original.passed, 6966);
  assert.deepEqual(supplementFinalPytestCounts(db, taskId, original, true), { final: original });
  const correctedReport = { ...original, passed: 6975, unknown: 0 };
  assert.deepEqual(supplementFinalPytestCounts(db, taskId, correctedReport, false), { final: correctedReport });
  assert.deepEqual(supplementFinalPytestCounts(db, 'unrelated', original, false), { final: original });
  const replacement = { prepare: () => ({ get: () => ({ created_at: '2026-11-24T00:00:00Z' }) }) };
  assert.deepEqual(supplementFinalPytestCounts(replacement, taskId, original, false), { final: original });
});

test('sealed selections exclude unexpected NodeIDs before applying rerun results', async () => {
  const initial = report('gw51', {a:'Failed',b:'Passed'});
  const rerun = report('gw51', {b:'Failed'}, {rerun:true,runId:'rerun-a',expectedNodeids:['a']});
  const result = await readTaskPytestSummary([initial, rerun]);
  assert.equal(result.complete,false); assert.equal(result.final.passed,1); assert.equal(result.final.failed,1);
  assert.equal(result.failures[0].code,'PYTEST_SELECTION_MISMATCH');
  const [run] = await readTaskPytestRunSummaries([rerun]);
  assert.equal(run.complete,false); assert.equal(run.counts.total,0);
});

test('several HTML artifacts can jointly cover one sealed execution group', async () => {
  const first = report('gw51', {a:'Passed'}, {runId:'shards',executionKey:'shards',expectedNodeids:['a','b']});
  const second = report('gw51', {b:'Failed'}, {runId:'shards',executionKey:'shards',expectedNodeids:['a','b']});
  assert.equal((await readTaskPytestSummary([first])).complete,false);
  const summary = await readTaskPytestSummary([first,second]);
  assert.equal(summary.complete,true); assert.equal(summary.final.total,2);
  const [run] = await readTaskPytestRunSummaries([first,second]);
  assert.equal(run.complete,true); assert.equal(run.counts.passed,1); assert.equal(run.counts.failed,1);
});

test('live parsing and cached summaries respect each report selection', async () => {
  const source = report('gw51', {a:'Passed',b:'Failed'});
  const selectedA = {...source,expectedNodeids:['a']};
  const selectedB = {...source,expectedNodeids:['b']};
  assert.equal((await readTaskPytestSummary([selectedA])).final.passed,1);
  assert.equal((await readTaskPytestSummary([selectedB])).final.passed,0);
  const live = {...selectedA,running:true,sourcePath:source.filePath,filePath:''};
  const result = await readTaskPytestSummary([live]);
  assert.equal(result.complete,false); assert.equal(result.final.total,1); assert.equal(result.final.failed,0);
  const [run] = await readTaskPytestRunSummaries([live]);
  assert.equal(run.counts.total,1); assert.equal(run.counts.passed,1);
});

test('counts all executions and applies reruns within the same test target', async () => {
  const initial = report('gw51', { a: 'Passed', b: 'Failed', c: 'Skipped', d: 'XFailed' });
  const secondTarget = report('gw53', { a: 'Failed', b: 'Passed' });
  const rerun = report('gw51', { b: 'Passed' }, { rerun: true });
  const stillFailed = report('gw53', { a: 'Failed' }, { rerun: true });
  const result = await readTaskPytestSummary([initial, secondTarget, rerun, stillFailed]);
  assert.equal(result.complete, true);
  assert.equal(result.cumulative.total, 8);
  assert.equal(result.cumulative.passed, 3);
  assert.equal(result.cumulative.failed, 3);
  assert.equal(result.cumulative.skipped, 1);
  assert.equal(result.cumulative.xfailed, 1);
  assert.equal(result.final.total, 6);
  assert.equal(result.final.passed, 3);
  assert.equal(result.final.failed, 1);
  assert.equal(result.executed, 7);
});

test('does not count reused report revisions twice, while independent executions remain distinct', async () => {
  const original = report('suite', { a: 'Passed' });
  const alias = { ...original, id: 'revision-copy' };
  const independent = { ...original, id: 'independent', executionKey: 'different-execution', scope: 'other-target' };
  const result = await readTaskPytestSummary([original, alias, independent]);
  assert.equal(result.reportCount, 2);
  assert.equal(result.cumulative.total, 2);
  assert.equal(result.final.total, 2);
  assert.deepEqual(await readTaskPytestSummary([original, alias, independent]), result);
});

test('setup and teardown rows do not inflate case counts and errors override a successful call', async () => {
  const result = await readTaskPytestSummary([report('suite', { a: ['Passed', 'Error'], b: ['Passed', 'Passed'] })]);
  assert.equal(result.cumulative.total, 2);
  assert.equal(result.cumulative.passed, 1);
  assert.equal(result.cumulative.error, 1);
});

test('missing, changing and unreadable reports remain incomplete instead of becoming zero failures', async () => {
  const valid = report('suite', { a: 'Failed' });
  const damaged = report('suite', { b: 'Passed' });
  fs.appendFileSync(damaged.filePath, 'changed');
  const result = await readTaskPytestSummary([valid, damaged, { id: 'pending', scope: 'suite', running: true }]);
  assert.equal(result.available, true);
  assert.equal(result.complete, false);
  assert.equal(result.pendingReports, 1);
  assert.equal(result.failures[0].code, 'PYTEST_REPORT_INTEGRITY');
  assert.equal(result.final.failed, 1);
  assert.equal(JSON.stringify(result).includes(root), false);
});

test('a terminal report replaces its running state and an unmatched rerun is disclosed', async () => {
  const entry = report('suite', { a: 'Passed' }, { running: true });
  const waiting = await readTaskPytestSummary([entry]);
  assert.equal(waiting.available, false);
  assert.equal(waiting.complete, false);
  const terminal = await readTaskPytestSummary([{ ...entry, running: false }]);
  assert.equal(terminal.complete, true);
  assert.equal(terminal.final.passed, 1);
  const unmatched = await readTaskPytestSummary([{ ...entry, running: false, rerun: true }]);
  assert.equal(unmatched.complete, false);
  assert.equal(unmatched.unmatchedRerunCases, 1);
});

test('an empty business Task has no pytest statistics', async () => {
  const result = await readTaskPytestSummary([]);
  assert.equal(result.available, false);
  assert.equal(result.final.total, 0);
});

test('groups pytest results by initial and rerun-1 Step Run', async () => {
  const initial = report('step-a', { caseA: 'Failed', caseB: 'Passed' }, {
    runId: 'run-initial', runKey: 'initial', runKind: 'initial', runNumber: 1, stepKey: 'step-a',
  });
  const rerun = report('step-a', { caseA: 'Passed' }, {
    runId: 'run-rerun-1', runKey: 'rerun-1', runKind: 'rerun', runNumber: 2, stepKey: 'step-a',
  });
  const result = await readTaskPytestRunSummaries([initial, rerun]);
  assert.equal(result.length, 2);
  assert.deepEqual(result.find((run) => run.runKey === 'initial').counts, {
    total: 2, passed: 1, failed: 1, error: 0, skipped: 0, xfailed: 0, xpassed: 0, unknown: 0,
  });
  assert.deepEqual(result.find((run) => run.runKey === 'rerun-1').cases, [{ key: 'step-a\0caseA', nodeid: 'caseA', scope: 'step-a', outcome: 'passed' }]);
});

test('bounds live report reads and keeps partial multi-file progress visible', async () => {
  const valid = report('live', { caseA: 'Passed' });
  assert.equal(readLivePytestCases(valid.filePath).cases.length, 1);
  const oversized = path.join(root, 'oversized-live.html');
  fs.writeFileSync(oversized, '<html>');
  fs.truncateSync(oversized, 64 * 1024 * 1024 + 1);
  assert.equal(readLivePytestCases(oversized), null);
  const progress = await readLivePytestProgressAsync([{
    id: 'partial-live',
    filePaths: [valid.filePath, path.join(root, 'missing-live.html')],
  }]);
  assert.equal(progress['partial-live'].counts.total, 1);
  assert.deepEqual(progress['partial-live'].unavailable, [path.join(root, 'missing-live.html')]);
});
