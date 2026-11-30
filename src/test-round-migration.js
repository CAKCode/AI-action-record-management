'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');

function migrationPlan(db) {
  const latest = db.prepare(`SELECT * FROM skill_reports r WHERE revision=(SELECT MAX(revision) FROM skill_reports x
    WHERE x.task_id=r.task_id AND x.report_key=r.report_key)`).all().map(row => ({ ...row, payload: JSON.parse(row.payload_json) }));
  const plans = [];
  for (const run of db.prepare('SELECT r.*,s.step_key,s.label FROM step_runs r JOIN task_steps s ON s.id=r.step_id WHERE test_round_id IS NULL').all()) {
    const reports = latest.filter(report => report.step_run_id === run.id && report.report_type === 'test-result');
    const pytest = db.prepare('SELECT log_path,artifact_declarations_json FROM external_attempts WHERE step_run_id=?').all(run.id)
      .some(attempt => {
        if (/pytest-html/.test(attempt.artifact_declarations_json)) return true;
        try { return /\bpytest\b/.test(fs.readFileSync(attempt.log_path.replace(/\.log$/, '') + '.cmd','utf8')); }
        catch { return false; }
      });
    if (!reports.length && !pytest) continue;
    const parents = latest.filter(parent => parent.task_id === run.task_id && parent.report_type === 'test-result'
      && reports.some(child => parent.payload.relatedReportKeys?.includes(child.report_key)));
    const numbers = new Set(parents.map(parent => parent.report_key.match(/(?:^|:)stage:rerun-(\d+)$/)?.[1]).filter(Boolean).map(Number));
    if (!numbers.size && run.run_kind === 'rerun') {
      const number = run.run_key.match(/^rerun[-_](\d+)(?:[-_.]|$)/)?.[1];
      if (number) numbers.add(Number(number));
    }
    if (!numbers.size && /^rerun[-_](\d+)(?:[-_.]|$)/.test(run.run_key)) numbers.add(Number(run.run_key.match(/^rerun[-_](\d+)/)[1]));
    if (!numbers.size && run.run_kind === 'initial') numbers.add(0);
    if (numbers.size !== 1) throw Error(`Cannot uniquely determine test round for Run ${run.id}`);
    const number = [...numbers][0];
    const report = reports.at(-1);
    const counts = new Map((report?.payload.metrics || []).map(metric => [metric.key, metric.value]));
    plans.push({ taskId: run.task_id, runId: run.id, sourceRunId: run.source_run_id, number,
      groupKey: `${run.step_key.slice(0,60)}.${crypto.createHash('sha256').update(run.id).digest('hex').slice(0,12)}`,
      groupLabel: (report?.payload.title || run.label).replace(/^rerun[-_ ]?\d+\s*/i, ''),
      scopeKey: run.step_key, originalKind: run.run_kind,
      targetCount: run.target_count ?? counts.get('selected') ?? counts.get('total') ?? null });
  }
  for (const plan of plans.filter(plan => plan.number > 0 && !plan.sourceRunId)) {
    const profile = plan.scopeKey.match(/gw[-_]?\d+/i)?.[0].replace(/[-_]/g,'').toLowerCase();
    const candidates = plans.filter(candidate => candidate.taskId === plan.taskId && candidate.number === 0
      && profile && candidate.scopeKey.replace(/[-_]/g,'').toLowerCase().includes(profile));
    if (candidates.length !== 1) throw Error(`Missing unambiguous initial profile source for Run ${plan.runId}`);
    plan.sourceRunId = candidates[0].runId;
    plan.sourceResolution = `single-initial-profile:${profile}`;
  }
  return plans;
}

function applyMigration(db, plans) {
  const mappings = new Map(plans.map(plan => [plan.runId, plan]));
  const rounds = new Map();
  for (const plan of [...plans].sort((a,b) => a.number-b.number)) {
    const identity = `${plan.taskId}:${plan.number}`;
    if (rounds.has(identity)) continue;
    const existing = db.prepare('SELECT id FROM test_rounds WHERE task_id=? AND number=?').get(plan.taskId, plan.number);
    if (existing) { rounds.set(identity, existing.id); continue; }
    const members = plans.filter(member => member.taskId === plan.taskId && member.number === plan.number);
    const sourceNumbers = new Set(members.map(member => mappings.get(member.sourceRunId)?.number).filter(number => number != null));
    if (plan.number && (sourceNumbers.size !== 1 || [...sourceNumbers][0] >= plan.number)) throw Error(`Invalid source round: ${identity}`);
    const sourceId = plan.number ? rounds.get(`${plan.taskId}:${[...sourceNumbers][0]}`) : null;
    if (plan.number && !sourceId) throw Error(`Missing source round: ${identity}`);
    const roundId = `test-round-${crypto.createHash('sha256').update(identity).digest('hex').slice(0,28)}`;
    db.prepare('INSERT INTO test_rounds VALUES (?,?,?,?,?,?,?,?)').run(roundId, plan.taskId,
      plan.number ? `rerun-${plan.number}` : 'initial', plan.number ? 'rerun' : 'initial', plan.number, sourceId,
      JSON.stringify({ migrated: true, groups: members }), new Date().toISOString());
    rounds.set(identity, roundId);
  }
  for (const plan of plans) db.prepare('UPDATE step_runs SET test_round_id=?,group_key=?,group_label=?,target_count=?,source_run_id=?,run_kind=? WHERE id=? AND test_round_id IS NULL')
    .run(rounds.get(`${plan.taskId}:${plan.number}`), plan.groupKey, plan.groupLabel, plan.targetCount,
      plan.sourceRunId || null, plan.number ? 'rerun' : 'initial', plan.runId);
  return { tasks: new Set(plans.map(plan => plan.taskId)).size, rounds: rounds.size, groups: plans.length };
}

module.exports = { migrationPlan, applyMigration };
