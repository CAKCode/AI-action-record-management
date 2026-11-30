const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const threads = require('node:worker_threads');
let parses = 0;
const Worker = threads.Worker;
threads.Worker = class extends Worker {
  constructor(...args) { super(...args); parses++; }
};
const { readTaskPytestSummary, readTaskPytestRunSummaries } = require('../src/pytest-result-summary');
threads.Worker = Worker;

test('a nine-Task cycle shares final and per-run parsing and keeps its small results warm', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pytest-summary-cycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const reports = Array.from({ length: 9 }, (_, index) => {
    const content = Buffer.from(`<div data-jsonblob='${JSON.stringify({ tests: { [`case-${index}`]: [{ result: 'Passed' }] } })}'></div>`);
    const filePath = path.join(root, `${index}.html`); fs.writeFileSync(filePath, content);
    return [{ id: String(index), executionKey: String(index), runId: String(index), scope: String(index), filePath,
      bytes: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') }];
  });
  const observed = await Promise.all(reports.map(async report => {
    const [summary, runs] = await Promise.all([readTaskPytestSummary(report), readTaskPytestRunSummaries(report)]);
    assert.equal(summary.final.passed, 1); assert.equal(runs[0].counts.passed, 1);
    return summary.final;
  }));
  assert.equal(parses, 9, 'each Task must parse its HTML once for both views');
  for (let index = 0; index < reports.length; index++) {
    assert.deepEqual((await readTaskPytestSummary(reports[index])).final, observed[index]);
    assert.equal((await readTaskPytestRunSummaries(reports[index]))[0].counts.passed, 1);
  }
  assert.equal(parses, 9, 'reading nine unchanged Tasks must not evict and reparse the entire cycle');
  const changed = { ...reports[0][0], expectedNodeids: ['not-selected'] };
  assert.equal((await readTaskPytestSummary([changed])).final.total, 0);
  assert.equal((await readTaskPytestRunSummaries([changed]))[0].counts.total, 0);
  assert.equal(parses, 10, 'a changed sealed selection needs a distinct parse');
});
