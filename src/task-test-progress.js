'use strict';

const fs = require('node:fs');
const { readLivePytestProgressAsync } = require('./pytest-result-summary');
const { selectionManifestSignature } = require('./pytest-selection-manifest');

const TASK_TEST_PROGRESS_CACHE_MAX = 1000;
const LIVE_PROGRESS_DIAGNOSTIC_MAX = 1000;
const LIVE_PROGRESS_FAILURE_MAX = 1000;
const LIVE_PROGRESS_FAILURE_BACKOFF_MS = [5000, 15000, 60000];
const taskTestProgressCache = new Map();
const liveProgressCache = new Map();
const liveProgressFailures = new Map();
const liveProgressRefreshes = new Map();
const liveProgressRefreshTaskIds = new Map();
const liveProgressDiagnostics = new Map();

function setBoundedMapValue(map, key, value, maximum) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maximum) map.delete(map.keys().next().value);
}

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function emptyTaskTestRunProgress() {
  return {
    available: false,
    resultKnown: false,
    total: 0,
    completed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    percent: 0,
    status: 'unavailable',
  };
}

function emptyTaskTestProgress() {
  return {
    ...emptyTaskTestRunProgress(),
    runs: {
      initial: emptyTaskTestRunProgress(),
      rerun1: emptyTaskTestRunProgress(),
    },
  };
}

function finiteMetricValue(metrics, keys) {
  for (const key of keys) {
    const value = Number(metrics.get(key));
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function executionCollectedTotal(metadata, declarations) {
  const count = value => value !== '' && value != null && Number.isSafeInteger(Number(value)) && Number(value) >= 0
    ? Number(value) : null;
  const direct = count(metadata?.selected) ?? count(metadata?.collected);
  if (direct != null) return direct;
  const reports = [...new Map((declarations || []).filter(item => item?.kind === 'pytest-html' && item.path)
    .map(item => [String(item.path), item])).values()];
  if (!reports.length || !metadata || typeof metadata !== 'object') return null;
  // Legacy group runners persist <group>_selected, including groups that have
  // not started. Match registered artifacts, excluding aggregate/subset aliases.
  const groups = Object.keys(metadata).filter(key => key.endsWith('_selected'))
    .map(key => key.slice(0, -'_selected'.length));
  const used = new Set();
  let total = 0;
  for (const report of reports) {
    const candidates = groups.filter(group => {
      const reportPath = metadata[group + '_report'];
      if (reportPath) return reportPath === report.path;
      const key = String(report.key || '');
      return key === group || key.endsWith('-' + group) || key.endsWith(':' + group);
    });
    if (candidates.length !== 1 || used.has(candidates[0])) return null;
    const group = candidates[0];
    const selected = count(metadata[group + '_selected']);
    if (selected == null) return null;
    used.add(group);
    total += selected;
  }
  return Number.isSafeInteger(total) ? total : null;
}

function liveReportRows(db, taskIds) {
  if (!taskIds.length) return [];
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db.prepare(`
    WITH revisions AS (
      SELECT task_id, report_key, revision, payload_json, status, published_at,
        ROW_NUMBER() OVER (PARTITION BY task_id, report_key ORDER BY revision DESC, published_at DESC) AS logical_rank
      FROM skill_reports WHERE task_id IN (${placeholders}) AND report_type='test-result'
    )
    SELECT task_id, report_key, revision, payload_json, artifact_declarations_json,
           external_attempt_id, result_json, latest_status, latest_payload_json
    FROM (
      SELECT report.task_id, report.report_key, report.revision, report.payload_json,
             report.status AS report_status,
             external.id AS external_attempt_id,
             external.status AS external_status,
             external.artifact_declarations_json,
             external.result_json,
             latest.status AS latest_status,
             latest.payload_json AS latest_payload_json,
             ROW_NUMBER() OVER (
               PARTITION BY report.task_id, report.report_key, external.id
               ORDER BY report.revision DESC, report.published_at DESC
             ) AS report_rank
      FROM revisions report
      JOIN revisions latest ON latest.task_id=report.task_id AND latest.report_key=report.report_key AND latest.logical_rank=1
      JOIN external_attempts external
        ON external.id=json_extract(report.payload_json, '$.executionEvidence.externalAttemptId')
        AND external.task_id=report.task_id
    ) live_reports
    WHERE report_rank=1
      AND (external_status='running' OR report_status IN ('pending', 'running'))
      AND report_status IN ('pending', 'running', 'partial')
  `).all(...taskIds);
  return rows.filter(row => !reportIsFinalResult({ status: row.latest_status, payload_json: row.latest_payload_json }));
}

function liveFileSignature(filePath) {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return '';
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    return '';
  }
}

function reportFileIsMissing(filePath) {
  try { fs.lstatSync(filePath); return false; }
  catch (error) { return error.code === 'ENOENT'; }
}

function isUnresolvedArtifactPath(value) {
  return /(?:<[^>\r\n]+>|\$\{[^}\r\n]+\}|\$CODEX_[A-Z0-9_]+)/.test(String(value || ''));
}

function liveReportGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const declarations = parseJson(row.artifact_declarations_json, []);
    const filePaths = [...new Set(declarations
      .filter(declaration => declaration?.kind === 'pytest-html' && declaration.path)
      .map(declaration => String(declaration.path))
      .filter(filePath => !isUnresolvedArtifactPath(filePath)))];
    if (!filePaths.length) continue;
    for (const filePath of filePaths) {
      const id = `${row.task_id}\0${row.report_key}\0${row.external_attempt_id}\0${filePath}`;
      const signature = liveFileSignature(filePath);
      const selectionSignature = selectionManifestSignature(filePath);
      groups.set(id, {
        id,
        taskId: row.task_id,
        reportKey: row.report_key,
        externalAttemptId: row.external_attempt_id,
        filePath,
        filePaths: [filePath],
        sourceSignature: signature || selectionSignature ? signature + '\0' + selectionSignature : '',
        pending: !signature && reportFileIsMissing(filePath) && !liveProgressCache.get(id)?.countsAvailable
          && !liveProgressFailures.has(id),
      });
    }
  }
  return [...groups.values()];
}

function liveProgressFailureCanRetry(group, now = Date.now()) {
  const failure = liveProgressFailures.get(group.id);
  return !failure
    || failure.signature !== group.sourceSignature
    || Number(failure.retryAt || 0) <= now;
}

function rememberLiveProgressFailure(group) {
  const previous = liveProgressFailures.get(group.id);
  const attempts = previous?.signature === group.sourceSignature
    ? Number(previous.attempts || 0) + 1
    : 1;
  const backoffIndex = Math.min(attempts - 1, LIVE_PROGRESS_FAILURE_BACKOFF_MS.length - 1);
  setBoundedMapValue(liveProgressFailures, group.id, {
    signature: group.sourceSignature,
    attempts,
    retryAt: Date.now() + LIVE_PROGRESS_FAILURE_BACKOFF_MS[backoffIndex],
  }, LIVE_PROGRESS_FAILURE_MAX);
}

function refreshLiveTaskProgress(db, taskIds) {
  const rows = liveReportRows(db, taskIds);
  const groups = liveReportGroups(rows);
  const pendingGroups = groups.filter(group => group.sourceSignature
    && (liveProgressCache.get(group.id)?.sourceSignature !== group.sourceSignature
      || liveProgressFailures.get(group.id)?.signature === group.sourceSignature)
    && liveProgressFailureCanRetry(group));
  const unavailableTaskIds = new Set(groups.filter(group => !group.sourceSignature || group.pending).map(group => group.taskId));
  if (!pendingGroups.length) {
    for (const taskId of unavailableTaskIds) updateLiveProgressDiagnostic(taskId, groups);
    return Promise.resolve(false);
  }
  const refreshingAt = new Date().toISOString();
  for (const group of pendingGroups) {
    setBoundedMapValue(liveProgressDiagnostics, group.taskId,
      { status: 'refreshing', code: '', updatedAt: refreshingAt }, LIVE_PROGRESS_DIAGNOSTIC_MAX);
  }
  for (const taskId of unavailableTaskIds) updateLiveProgressDiagnostic(taskId, groups);
  const refreshes = pendingGroups.map((group) => {
    const existing = liveProgressRefreshes.get(group.id);
    if (existing) return existing;
    const refresh = readLivePytestProgressAsync([group])
      .then(results => {
        const value = results[group.id];
        if (value) {
          const previous = liveProgressCache.get(group.id);
          const collectionUnavailable = value.collectedTotal == null && previous?.collectedTotal != null;
          liveProgressCache.set(group.id, { ...value,
            ...(!value.countsAvailable && previous?.countsAvailable ? { counts: previous.counts, countsAvailable: true } : {}),
            collectedTotal: value.collectedTotal ?? previous?.collectedTotal ?? null,
            sourceSignature: group.sourceSignature });
          if (collectionUnavailable || value.unavailable?.length && !group.pending) rememberLiveProgressFailure(group);
          else liveProgressFailures.delete(group.id);
          updateLiveProgressDiagnostic(group.taskId, groups, group.id);
        } else {
          rememberLiveProgressFailure(group);
          updateLiveProgressDiagnostic(group.taskId, groups, group.id);
        }
        while (liveProgressCache.size > 2048) liveProgressCache.delete(liveProgressCache.keys().next().value);
        return true;
      })
      .catch((error) => {
        console.error(`[task-test-progress] live pytest progress refresh failed: ${error.message}`);
        rememberLiveProgressFailure(group);
        updateLiveProgressDiagnostic(group.taskId, groups, group.id);
        return false;
      })
      .finally(() => {
        liveProgressRefreshes.delete(group.id);
        liveProgressRefreshTaskIds.delete(group.id);
      });
    liveProgressRefreshTaskIds.set(group.id, group.taskId);
    liveProgressRefreshes.set(group.id, refresh);
    return refresh;
  });
  return Promise.all(refreshes).then(() => true);
}

function hasPendingTaskRefresh(taskId, exceptGroupId = '') {
  for (const [groupId, groupTaskId] of liveProgressRefreshTaskIds) {
    if (groupId !== exceptGroupId && groupTaskId === taskId) return true;
  }
  return false;
}

function updateLiveProgressDiagnostic(taskId, groups, exceptGroupId = '') {
  const taskGroups = groups.filter(group => group.taskId === taskId);
  const hasFailure = taskGroups.some(group => {
    const failure = liveProgressFailures.get(group.id);
    return failure?.signature === group.sourceSignature;
  });
  const hasPartial = taskGroups.some((group) => {
    const cached = liveProgressCache.get(group.id);
    return !group.pending && (!group.sourceSignature
      || (cached?.sourceSignature === group.sourceSignature && Boolean(cached?.unavailable?.length)));
  });
  const pendingReports = taskGroups.filter(group => group.pending).length;
  const status = hasFailure ? 'error'
    : hasPartial ? 'partial' : hasPendingTaskRefresh(taskId, exceptGroupId) ? 'refreshing' : pendingReports ? 'pending' : 'ready';
  const code = hasFailure
    ? 'LIVE_PROGRESS_REFRESH_FAILED'
    : hasPartial ? 'LIVE_PROGRESS_SOURCE_UNAVAILABLE' : pendingReports ? 'LIVE_PROGRESS_WAITING_FOR_REPORTS' : '';
  setBoundedMapValue(liveProgressDiagnostics, taskId, {
    status, code, pendingReports, updatedAt: new Date().toISOString(),
  }, LIVE_PROGRESS_DIAGNOSTIC_MAX);
}

function taskTestProgressByTask(db, taskIds) {
  if (!taskIds.length) return new Map();
  refreshLiveTaskProgress(db, taskIds).catch(() => {});
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT task_id, report_key, report_type, status, revision, published_at, metrics_json, payload_json, step_run_id
    FROM (
      SELECT task_id, report_key, report_type, status, revision, published_at,
             COALESCE(step_run_id, (SELECT step_run_id FROM external_attempts external
               WHERE external.id=json_extract(skill_reports.payload_json, '$.executionEvidence.externalAttemptId')
                 AND external.task_id=skill_reports.task_id)) AS step_run_id,
             json_extract(payload_json, '$.metrics') AS metrics_json, payload_json,
             ROW_NUMBER() OVER (PARTITION BY task_id, report_key ORDER BY revision DESC, published_at DESC) AS report_rank
      FROM skill_reports
      WHERE task_id IN (${placeholders}) AND report_type IN ('test-result', 'workflow-progress')
    ) latest_reports
    WHERE (report_type='workflow-progress' AND report_rank<=3) OR (report_type<>'workflow-progress' AND report_rank=1)
    ORDER BY task_id, report_key, revision DESC
  `).all(...taskIds);
  const plannedRuns = db.prepare(`SELECT runs.id, runs.task_id, runs.test_round_id, runs.target_count, runs.status,
      rounds.round_key, rounds.kind, rounds.number
    FROM step_runs runs JOIN test_rounds rounds ON rounds.id=runs.test_round_id
    WHERE runs.task_id IN (${placeholders}) ORDER BY rounds.number, runs.id`).all(...taskIds);
  const latestByTask = new Map();
  for (const row of rows) {
    if (!latestByTask.has(row.task_id)) latestByTask.set(row.task_id, new Map());
    const reports = latestByTask.get(row.task_id);
    const reportKey = row.report_type === 'workflow-progress'
      ? `${row.report_key}\0${row.revision}` : row.report_key;
    reports.set(reportKey, row);
  }
  const liveRows = liveReportRows(db, taskIds);
  const liveGroupsByExecution = new Map();
  for (const group of liveReportGroups(liveRows)) {
    const key = `${group.taskId}\0${group.reportKey}\0${group.externalAttemptId}`;
    const groups = liveGroupsByExecution.get(key) || [];
    groups.push(group);
    liveGroupsByExecution.set(key, groups);
  }
  const liveAggregates = new Map();
  for (const row of liveRows) {
    const current = latestByTask.get(row.task_id)?.get(row.report_key);
    if (current && reportIsFinalResult(current)) continue;
    const payload = parseJson(row.payload_json, {});
    const fallbackMetrics = new Map((Array.isArray(payload.metrics) ? payload.metrics : [])
      .filter(metric => metric && typeof metric.key === 'string')
      .map(metric => [metric.key.trim().toLowerCase(), Number(metric.value)]));
    const executionKey = `${row.task_id}\0${row.report_key}\0${row.external_attempt_id}`;
    const groups = liveGroupsByExecution.get(executionKey) || [];
    const liveCounts = { total: 0, passed: 0, failed: 0, error: 0, skipped: 0, xfailed: 0, xpassed: 0 };
    const liveSignaturesForExecution = [];
    for (const group of groups) {
      const live = liveProgressCache.get(group.id);
      // Keep the last validated counts while a newer HTML write is being
      // parsed. All cache keys include the execution identity.
      if (!live) continue;
      for (const key of Object.keys(liveCounts)) liveCounts[key] += Number(live.counts?.[key] || 0);
      liveSignaturesForExecution.push(`${group.filePath}\0${live.signature}`);
    }
    const declaredTotal = finiteMetricValue(fallbackMetrics, ['total', 'selected', 'collected']);
    const declarations = parseJson(row.artifact_declarations_json, []);
    const declaredReportCount = new Set(declarations.filter(item => item?.kind === 'pytest-html' && item.path).map(item => item.path)).size;
    const selectionTotals = groups.map(group => liveProgressCache.get(group.id)?.collectedTotal);
    const selectedFromManifests = selectionTotals.length && selectionTotals.length === declaredReportCount
      && selectionTotals.every(value => Number.isSafeInteger(value) && value >= 0)
      ? selectionTotals.reduce((sum, value) => sum + value, 0) : null;
    const collectedTotal = declaredTotal ?? executionCollectedTotal(parseJson(row.result_json, {})?.meta,
      declarations) ?? selectedFromManifests;
    const aggregateKey = `${row.task_id}\0${row.report_key}`;
    const aggregate = liveAggregates.get(aggregateKey) || {
      taskId: row.task_id,
      reportKey: row.report_key,
      row,
      counts: { total: 0, passed: 0, failed: 0, error: 0, skipped: 0, xfailed: 0, xpassed: 0 },
      fallbackTotal: 0,
      totalKnown: true,
      signatures: [],
    };
    for (const key of Object.keys(aggregate.counts)) aggregate.counts[key] += liveCounts[key];
    // Report metrics describe one logical run. A task can expose the same
    // selected/total denominator through several PIDs or HTML artifacts, so
    // use the largest declared denominator unless the producer explicitly
    // declares execution-scoped counts.
    const fallbackTotal = collectedTotal || 0;
    aggregate.totalKnown &&= collectedTotal != null;
    const countScope = String(payload.countScope || '').trim().toLowerCase();
    if (countScope === 'execution') aggregate.fallbackTotal += fallbackTotal;
    else aggregate.fallbackTotal = Math.max(aggregate.fallbackTotal, fallbackTotal);
    aggregate.signatures.push(...liveSignaturesForExecution);
    aggregate.signatures.push(`${row.external_attempt_id}:selected:${collectedTotal ?? 'unknown'}`);
    liveAggregates.set(aggregateKey, aggregate);
  }
  for (const aggregate of liveAggregates.values()) {
    const metrics = [
      { key: 'total', value: Math.max(aggregate.counts.total, aggregate.fallbackTotal) },
      { key: 'passed', value: aggregate.counts.passed },
      { key: 'failed', value: aggregate.counts.failed },
      { key: 'error', value: aggregate.counts.error },
      { key: 'skipped', value: aggregate.counts.skipped },
      { key: 'xfailed', value: aggregate.counts.xfailed },
      { key: 'xpassed', value: aggregate.counts.xpassed },
      { key: 'executed', value: aggregate.counts.total - aggregate.counts.skipped },
    ];
    if (!latestByTask.has(aggregate.taskId)) latestByTask.set(aggregate.taskId, new Map());
    const existing = latestByTask.get(aggregate.taskId).get(aggregate.reportKey) || aggregate.row;
    latestByTask.get(aggregate.taskId).set(aggregate.reportKey, {
      ...existing,
      metrics_json: JSON.stringify(metrics),
      status: 'running',
      liveSignature: aggregate.signatures.sort().join('\0'),
      liveTotalKnown: aggregate.totalKnown,
    });
  }
  const result = new Map();
  for (const taskId of taskIds) {
    const reports = latestByTask.get(taskId) || new Map();
    const taskRuns = plannedRuns.filter(run => run.task_id === taskId);
    const signature = [...reports.values()]
      .map((row) => `${row.report_type}\0${row.report_key}\0${row.revision}\0${row.published_at || ''}\0${row.status}\0${row.liveSignature || ''}`)
      .join('\x01') + JSON.stringify(taskRuns);
    const cached = taskTestProgressCache.get(taskId);
    if (cached?.signature === signature) {
      if (liveRows.some(row => row.task_id === taskId)) cached.value.liveProgress = {
        ...(liveProgressDiagnostics.get(taskId) || { status: 'idle', code: '', updatedAt: '' }),
      };
      result.set(taskId, cached.value);
      continue;
    }
    const value = calculateTaskTestProgress([...reports.values()], taskRuns);
    if (liveRows.some(row => row.task_id === taskId)) value.liveProgress = {
      ...(liveProgressDiagnostics.get(taskId) || { status: 'idle', code: '', updatedAt: '' }),
    };
    taskTestProgressCache.set(taskId, { signature, value });
    result.set(taskId, value);
  }
  while (taskTestProgressCache.size > TASK_TEST_PROGRESS_CACHE_MAX) {
    taskTestProgressCache.delete(taskTestProgressCache.keys().next().value);
  }
  return result;
}

async function refreshTaskTestProgress(db, taskIds) {
  const normalizedTaskIds = [...new Set((taskIds || []).map(String).filter(Boolean))];
  if (!normalizedTaskIds.length) return new Map();
  await refreshLiveTaskProgress(db, normalizedTaskIds);

  // Re-read after the worker finishes so callers receive this refresh's counts.
  return taskTestProgressByTask(db, normalizedTaskIds);
}

function calculateTaskTestProgress(reports, plannedRuns = []) {
  const parsedReports = reports.map(report => ({ ...report, values: reportMetricValues(report) }));
  const workflowSummaries = parsedReports.filter((report) => report.report_type === 'workflow-progress');
  const finalSummary = workflowSummaries
    .filter((report) => finiteMetricValue(report.values, ['final_total']) != null)
    .sort((left, right) => Number(right.revision || 0) - Number(left.revision || 0))[0];
  const testReports = parsedReports.filter((report) => report.report_type !== 'workflow-progress');
  if (plannedRuns.length) {
    const rounds = new Map();
    for (const run of plannedRuns) {
      let round = rounds.get(run.test_round_id);
      if (!round) {
        round = { id: run.test_round_id, key: run.round_key, kind: run.kind, number: run.number, progress: emptyTaskTestRunProgress() };
        rounds.set(run.test_round_id, round);
      }
      const progress = calculateTaskTestRunProgress(testReports.filter(report => report.step_run_id === run.id), run.target_count);
      if (run.status === 'running') progress.status = 'running';
      if (['lost', 'cancelled'].includes(run.status)) progress.complete = false;
      round.progress = combineTaskTestRunProgress(round.progress, progress);
    }
    const values = [...rounds.values()];
    const initial = values.find(round => round.kind === 'initial')?.progress || emptyTaskTestRunProgress();
    const rerun1 = values.find(round => round.number === 1)?.progress || emptyTaskTestRunProgress();
    const overall = finalSummary ? summaryTaskTestProgress(finalSummary.values, reportCompleteness(finalSummary))
      : values.reduce((total, round) => combineTaskTestRunProgress(total, round.progress), emptyTaskTestRunProgress());
    return { ...overall, runs: { initial, rerun1 }, rounds: values };
  }
  const runs = {
    initial: calculateTaskTestRunProgress(
      testReports.filter((report) => taskReportRun(report) === 'initial'),
      latestWorkflowMetric(workflowSummaries, 'initial_total'),
    ),
    rerun1: calculateTaskTestRunProgress(
      testReports.filter((report) => taskReportRun(report) === 'rerun1'),
      latestWorkflowMetric(workflowSummaries, 'rerun1_selected'),
    ),
  };
  const overall = finalSummary
    ? summaryTaskTestProgress(finalSummary.values, reportCompleteness(finalSummary))
    : combineTaskTestRunProgress(runs.initial, runs.rerun1);
  return { ...overall, runs };
}

function latestWorkflowMetric(reports, key) {
  return reports
    .map((report) => ({ report, value: finiteMetricValue(report.values, [key]) }))
    .filter((item) => item.value != null)
    .sort((left, right) => Number(right.report.revision || 0) - Number(left.report.revision || 0))[0]?.value ?? null;
}

function taskReportRun(report) {
  const key = String(report.report_key || '').toLowerCase();
  if (/(?:manual[-_. ]?rerun|recovery|targeted|retry)/.test(key)) return '';
  const rerun = /(?:^|[:._ -])rerun[-_. ]?(\d+)(?=$|[:._ -])/.exec(key);
  if (rerun) return rerun[1] === '1' ? 'rerun1' : '';
  return 'initial';
}

function reportRelatedKeys(report) {
  const payload = parseJson(report.payload_json, {});
  return Array.isArray(payload.relatedReportKeys)
    ? payload.relatedReportKeys.map(String)
    : [];
}

function reportMetricValues(report) {
  if (report.values instanceof Map) return report.values;
  const metrics = report.metrics_json != null ? parseJson(report.metrics_json, []) : parseJson(report.payload_json, {})?.metrics;
  return new Map((Array.isArray(metrics) ? metrics : []).filter(metric => metric && typeof metric.key === 'string')
    .map(metric => [metric.key.trim().toLowerCase(), metric.value]));
}

function reportHasResultMetrics(values) {
  return [
    'passed', 'pass', 'failed', 'fail', 'error', 'errors', 'completed', 'flaky_pass', 'recovered',
    'skipped', 'skip', 'xfailed', 'xpassed', 'executed', 'business_executed', 'persistent',
    'bug', 'environment', 'env_issue', 'case_issue',
  ].some(key => finiteMetricValue(values, [key]) != null);
}

function reportCompleteness(report) {
  const payload = parseJson(report.payload_json, {});
  if (typeof payload.complete === 'boolean') return payload.complete;
  const source = Array.isArray(payload.sections)
    ? payload.sections.find((section) => section?.id === 'count-source')
    : null;
  const field = source?.fields?.find((item) => ['统计完整', 'Complete'].includes(String(item?.label || '')));
  return typeof field?.value === 'boolean' ? field.value : null;
}

function calculateTaskTestRunProgress(reports, fallbackTotal = null) {
  const byKey = new Map(reports.map(report => [report.report_key, report]));
  const referenced = new Set(reports.flatMap(report => reportRelatedKeys(report)));
  const roots = reports.filter(report => !referenced.has(report.report_key));
  function resolve(report, ancestors = new Set()) {
    const related = reportRelatedKeys(report);
    if (!related.length || reportIsFinalResult(report)) return report;
    if (ancestors.has(report.report_key)) return { ...report, liveTotalKnown: false };
    const next = new Set([...ancestors, report.report_key]);
    const children = related.map(key => byKey.has(key) ? resolve(byKey.get(key), next)
      : { report_key: key, values: new Map(), liveTotalKnown: false, status: 'pending' });
    const childProgress = calculateFlatTestRunProgress(children);
    const ownProgress = calculateFlatTestRunProgress([report]);
    const ownTotal = report.liveTotalKnown === false ? null : finiteMetricValue(report.values, ['total', 'selected', 'collected']);
    if (!childProgress.available && !ownProgress.available) return { ...report, liveTotalKnown: false };
    // A partial aggregate can lag its children. Use one result snapshot while
    // allowing the parent's collection to establish the whole group's total.
    const results = ownProgress.completed > childProgress.completed ? ownProgress : childProgress;
    return { ...report, values: new Map(Object.entries({
      total: Math.max(ownTotal ?? childProgress.total, results.completed), completed: results.completed,
      passed: results.passed, failed: results.failed, skipped: results.skipped,
    })), liveTotalKnown: ownTotal != null || childProgress.totalKnown !== false,
    status: childProgress.status === 'running' ? 'running' : report.status };
  }
  const resolved = (roots.length ? roots : reports).map(report => resolve(report));
  return calculateFlatTestRunProgress(resolved, fallbackTotal);
}

function reportIsFinalResult(report) {
  const values = reportMetricValues(report);
  if (!reportHasResultMetrics(values) || reportCompleteness(report) === false) return false;
  if (reportCompleteness(report) === true) return true;
  const status = String(report.status || '').toLowerCase();
  if (['pending', 'running'].includes(status)) return false;
  if (['succeeded', 'failed', 'skipped'].includes(status)) return true;
  const total = finiteMetricValue(values, ['total', 'selected', 'collected']);
  return status === 'partial' && total != null && report.liveTotalKnown !== false
    && calculateFlatTestRunProgress([{ ...report, values }]).completed >= total;
}

function calculateFlatTestRunProgress(reports, fallbackTotal = null) {
  const progress = emptyTaskTestRunProgress();
  const collectionStages = reports.filter(report => /(?:^|:)stage:[^:]+$/i.test(report.report_key || '')
    && !reportHasResultMetrics(report.values) && report.liveTotalKnown !== false
    && finiteMetricValue(report.values, ['total', 'selected', 'collected']) != null);
  const collectionTotal = collectionStages.reduce((sum, report) => sum + finiteMetricValue(report.values, ['total', 'selected', 'collected']), 0);
  const totalHint = collectionStages.length ? Math.max(fallbackTotal || 0, collectionTotal) : fallbackTotal;
  const sources = reports.filter(report => !collectionStages.includes(report));
  const backfillReports = sources.filter((report) => /^backfill:pytest-progress:(?:initial|rerun-1):/i.test(report.report_key || '')
    && reportHasResultMetrics(report.values));
  const stageReports = sources.filter((report) => /(?:^|:)stage:[^:]+$/i.test(report.report_key || '')
    && reportHasResultMetrics(report.values));
  const selectedReports = backfillReports.length ? backfillReports
    : stageReports.length && !sources.some(report => reportRelatedKeys(report).length) ? stageReports : sources;
  let hasMetric = false;
  let active = false;
  let totalKnown = true;
  for (const report of selectedReports) {
    const { values } = report;
    totalKnown &&= report.liveTotalKnown !== false;
    const total = finiteMetricValue(values, ['total', 'selected', 'collected']);
    const passedDirect = finiteMetricValue(values, ['passed', 'pass']);
    const passed = passedDirect ?? (finiteMetricValue(values, ['flaky_pass', 'recovered']) || 0);
    const failedDirect = (finiteMetricValue(values, ['failed', 'fail']) || 0)
      + (finiteMetricValue(values, ['error', 'errors']) || 0);
    const failed = failedDirect || (finiteMetricValue(values, ['persistent', 'bug', 'environment', 'env_issue', 'case_issue']) || 0);
    const skipped = finiteMetricValue(values, ['skipped', 'skip']) || 0;
    const xfailed = finiteMetricValue(values, ['xfailed']) || 0;
    const xpassed = finiteMetricValue(values, ['xpassed']) || 0;
    const outcomeCount = passed + failed + skipped + xfailed + xpassed;
    const executed = finiteMetricValue(values, ['executed', 'business_executed']);
    if (total == null && executed == null && outcomeCount === 0) continue;
    hasMetric = true;
    progress.total += total == null ? outcomeCount : total;
    progress.completed += Math.max(outcomeCount, finiteMetricValue(values, ['completed']) ?? executed ?? 0);
    progress.passed += passed;
    progress.failed += failed;
    progress.skipped += skipped;
    active ||= ['pending', 'running'].includes(String(report.status || '').toLowerCase());
  }
  if (totalHint != null) totalKnown = true;
  if (!totalKnown) progress.totalKnown = false;
  if (!hasMetric && totalHint == null) return progress;
  progress.available = true;
  progress.total = Math.max(progress.total, Number(totalHint || 0), progress.completed);
  progress.completed = Math.min(progress.completed, progress.total);
  progress.resultKnown = progress.completed > 0 || progress.passed > 0 || progress.failed > 0 || progress.skipped > 0;
  if (!progress.resultKnown) {
    progress.percent = 0;
    progress.status = 'unknown';
    return progress;
  }
  progress.percent = totalKnown && progress.total ? Math.round((progress.completed / progress.total) * 100) : 0;
  progress.status = active ? 'running'
    : (progress.failed > 0 ? 'failed'
      : (progress.total > 0 && progress.completed >= progress.total ? 'completed' : 'partial'));
  return progress;
}

function summaryTaskTestProgress(values, complete = null) {
  const total = finiteMetricValue(values, ['final_total']) || 0;
  const passed = finiteMetricValue(values, ['final_passed']) || 0;
  const failed = (finiteMetricValue(values, ['final_failed']) || 0)
    + (finiteMetricValue(values, ['final_error', 'final_errors']) || 0);
  const skipped = finiteMetricValue(values, ['final_skipped', 'final_skip']) || 0;
  const completeReport = complete !== false;
  const observed = Math.min(total, passed + failed + skipped);
  return {
    available: true,
    resultKnown: true,
    total,
    completed: completeReport ? total : observed,
    passed,
    failed,
    skipped,
    percent: completeReport && total ? 100 : 0,
    complete: completeReport,
    status: completeReport ? (failed > 0 ? 'failed' : 'completed') : 'partial',
  };
}

function combineTaskTestRunProgress(initial, rerun1) {
  const progress = emptyTaskTestRunProgress();
  if (!initial.available && !rerun1.available) return progress;
  progress.available = true;
  progress.resultKnown = initial.resultKnown || rerun1.resultKnown;
  if (initial.complete === false || rerun1.complete === false) progress.complete = false;
  progress.total = initial.total + rerun1.total;
  progress.completed = initial.completed + rerun1.completed;
  progress.passed = initial.passed + rerun1.passed;
  progress.failed = initial.failed + rerun1.failed;
  progress.skipped = initial.skipped + rerun1.skipped;
  if (initial.totalKnown === false || rerun1.totalKnown === false) progress.totalKnown = false;
  progress.percent = progress.totalKnown !== false && progress.total ? Math.round((progress.completed / progress.total) * 100) : 0;
  progress.status = initial.status === 'running' || rerun1.status === 'running' ? 'running'
    : (initial.status === 'failed' || rerun1.status === 'failed' ? 'failed'
      : (progress.completed >= progress.total ? 'completed' : 'partial'));
  return progress;
}

module.exports = {
  executionCollectedTotal,
  emptyTaskTestProgress,
  taskTestProgressByTask,
  refreshTaskTestProgress,
  refreshLiveTaskProgress,
};
