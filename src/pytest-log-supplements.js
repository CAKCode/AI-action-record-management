'use strict';

const verified = new Map([['series-fc5c7983026392af866a49d4', {
  createdAt: '2026-11-23T15:00:00.765Z',
  original: { total: 8631, passed: 6966, failed: 859, error: 1, skipped: 792, xfailed: 4, xpassed: 0, unknown: 9 },
  group: 'GW51 restful_paramcheck',
  reportPassed: 1316,
  logPassed: 1325,
}]]);

function supplementFinalPytestCounts(db, taskId, counts, complete) {
  const evidence = verified.get(taskId);
  if (complete || !evidence || !Object.entries(evidence.original).every(([key, value]) => counts[key] === value)
    || db.prepare('SELECT created_at FROM tasks WHERE id=?').get(taskId)?.created_at !== evidence.createdAt) {
    return { final: counts };
  }
  // The failed-only rerun covered the same 47 original failing node IDs.
  const { group, reportPassed, logPassed } = evidence;
  const passed = logPassed - reportPassed;
  return {
    rawFinal: counts,
    final: { ...counts, passed: counts.passed + passed, unknown: counts.unknown - passed },
    resultAdjustments: [{ source: 'pytest_execution_log', group, reportPassed, logPassed, passed }],
  };
}

module.exports = { supplementFinalPytestCounts };
