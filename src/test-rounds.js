'use strict';

const crypto = require('node:crypto');

function error(message) { return Object.assign(new Error(message), { statusCode: 409 }); }
function key(value, label) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(value)) throw error(`${label} must be a stable lowercase key`);
  return value;
}
function id(prefix) { return `${prefix}-${crypto.randomUUID()}`; }

function initializeTestRounds(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS test_rounds (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    round_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('initial','rerun')),
    number INTEGER NOT NULL CHECK(number>=0), source_round_id TEXT REFERENCES test_rounds(id),
    plan_json TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(task_id,round_key), UNIQUE(task_id,number)
  )`);
  const columns = new Set(db.pragma('table_info(step_runs)').map(column => column.name));
  for (const [name, definition] of [
    ['test_round_id', 'TEXT REFERENCES test_rounds(id) ON DELETE SET NULL'],
    ['group_key', "TEXT NOT NULL DEFAULT ''"], ['group_label', "TEXT NOT NULL DEFAULT ''"],
  ]) if (!columns.has(name)) db.exec(`ALTER TABLE step_runs ADD COLUMN ${name} ${definition}`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_round_group ON step_runs(test_round_id,group_key) WHERE test_round_id IS NOT NULL');
}

function createTestRound(db, taskId, input, context = {}) {
  const roundKey = key(input.key, 'round key');
  if (!['initial', 'rerun'].includes(input.kind)) throw error('Round kind must be initial or rerun');
  if (!Array.isArray(input.groups) || !input.groups.length) throw error('Round plan must contain its complete group selection');
  if (input.kind === 'initial' && input.sourceRoundId) throw error('Initial round cannot reference a source round');
  const source = input.sourceRoundId ? db.prepare('SELECT id FROM test_rounds WHERE id=? AND task_id=?').get(input.sourceRoundId, taskId) : null;
  if ((input.kind === 'rerun') !== Boolean(source)) throw error('Rerun requires a source round in this Task; initial has no source');
  if (source && db.prepare("SELECT 1 FROM step_runs WHERE test_round_id=? AND status IN ('pending','running') LIMIT 1").get(source.id)) {
    throw error('Source round must finish before planning its business rerun');
  }
  const seenGroups = new Set(), seenCases = new Set();
  const groups = input.groups.map(group => {
    const groupKey = key(group.key, 'group key');
    if (seenGroups.has(groupKey)) throw error('Duplicate execution group in round');
    seenGroups.add(groupKey);
    if (!Number.isSafeInteger(group.targetCount) || group.targetCount < 0) throw error('Each group requires a collected targetCount');
    if (!source && group.sourceRunId) throw error('Initial group cannot reference a source Run');
    const sourceRun = group.sourceRunId ? db.prepare('SELECT * FROM step_runs WHERE id=? AND task_id=?').get(group.sourceRunId, taskId) : null;
    if (source && sourceRun?.test_round_id !== source.id) throw error('Group source Run must belong to the declared source round');
    if (group.nodeids != null && !Array.isArray(group.nodeids)) throw error('nodeids must be an array');
    const nodeids = group.nodeids == null ? null : [...group.nodeids];
    if (source && (!nodeids || nodeids.length !== group.targetCount)) throw error('Rerun targetCount must match its exact NodeID selection');
    if (nodeids && nodeids.length !== group.targetCount) throw error('Collected targetCount must match the NodeID selection');
    if (nodeids) for (const nodeid of nodeids) {
      if (typeof nodeid !== 'string' || !nodeid) throw error('Selection requires full NodeIDs');
      const identity = `${sourceRun?.step_id || group.scopeKey || groupKey}\0${nodeid}`;
      if (seenCases.has(identity)) throw error('Overlapping case selection within round');
      seenCases.add(identity);
    }
    return { key: groupKey, label: String(group.label || groupKey).slice(0, 200),
      stepKey: sourceRun ? db.prepare('SELECT step_key FROM task_steps WHERE id=?').get(sourceRun.step_id).step_key : key(group.scopeKey || groupKey, 'scope key'),
      targetCount: group.targetCount, sourceRunId: sourceRun?.id || null, nodeids };
  });
  if (source && groups.every(group => group.targetCount === 0)) throw error('Do not create an empty rerun round');
  const plan = JSON.stringify({ kind: input.kind, sourceRoundId: source?.id || null, groups });
  const existing = db.prepare('SELECT * FROM test_rounds WHERE task_id=? AND round_key=?').get(taskId, roundKey);
  if (existing) {
    if (existing.plan_json !== plan) throw error('Round key is already registered with a different plan');
    return listTestRounds(db, taskId).find(round => round.id === existing.id);
  }
  if (input.kind === 'initial' && db.prepare('SELECT 1 FROM test_rounds WHERE task_id=? AND number=0').get(taskId)) throw error('Task already has an initial round');
  const number = input.kind === 'initial' ? 0 : db.prepare('SELECT COALESCE(MAX(number),0)+1 n FROM test_rounds WHERE task_id=?').get(taskId).n;
  const roundId = id('test-round'), now = new Date().toISOString();
  db.prepare('INSERT INTO test_rounds VALUES (?,?,?,?,?,?,?,?)').run(roundId, taskId, roundKey, input.kind, number, source?.id || null, plan, now);
  for (const group of groups) {
    let step = db.prepare('SELECT * FROM task_steps WHERE task_id=? AND step_key=?').get(taskId, group.stepKey);
    if (!step) {
      const ordinal = db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 n FROM task_steps WHERE task_id=?').get(taskId).n;
      const stepId = id('step');
      db.prepare("INSERT INTO task_steps VALUES (?,?,?,?,?,'pending',?,?)").run(stepId, taskId, group.stepKey, group.label, ordinal, now, now);
      step = db.prepare('SELECT * FROM task_steps WHERE id=?').get(stepId);
    }
    const runNumber = db.prepare('SELECT COALESCE(MAX(run_number),-1)+1 n FROM step_runs WHERE step_id=?').get(step.id).n;
    const runKey = `${roundKey}.${crypto.createHash('sha256').update(group.key).digest('hex').slice(0,16)}`;
    db.prepare(`INSERT INTO step_runs (id,task_id,step_id,run_key,run_kind,run_number,source_run_id,selection_mode,target_count,status,
      created_by_turn_id,created_by_attempt_id,created_at,updated_at,test_round_id,group_key,group_label)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`).run(id('step-run'), taskId, step.id, runKey, input.kind, runNumber,
      group.sourceRunId, source ? 'exact-nodeids' : 'collected', group.targetCount, context.turnId || null, context.attemptId || null,
      now, now, roundId, group.key, group.label);
  }
  const round = listTestRounds(db, taskId).find(round => round.id === roundId);
  context.onCreated?.(round);
  return round;
}

function listTestRounds(db, taskId) {
  const rounds = db.prepare('SELECT id,round_key,kind,number,source_round_id FROM test_rounds WHERE task_id=? ORDER BY number').all(taskId);
  if (!rounds.length) return [];
  const byRound = new Map();
  for (const group of db.prepare(`SELECT id,test_round_id,group_key,group_label,status,target_count,source_run_id,started_at,finished_at
    FROM step_runs WHERE test_round_id IN (SELECT id FROM test_rounds WHERE task_id=?) ORDER BY created_at,id`).iterate(taskId)) {
    if (!byRound.has(group.test_round_id)) byRound.set(group.test_round_id, []);
    byRound.get(group.test_round_id).push(group);
  }
  return rounds.map(round => {
    const groups = byRound.get(round.id) || [];
    const active = groups.some(group => ['pending','running'].includes(group.status));
    return { id: round.id, key: round.round_key, kind: round.kind, number: round.number, sourceRoundId: round.source_round_id,
      status: active ? (groups.every(group => group.status === 'pending') ? 'pending' : 'running')
        : groups.every(group => group.status === 'succeeded') ? 'succeeded'
          : groups.some(group => ['lost','cancelled'].includes(group.status)) ? 'incomplete' : 'failed',
      targetCount: groups.every(group => group.target_count != null) ? groups.reduce((sum, group) => sum + group.target_count, 0) : null,
      groups: groups.map(group => ({ id: group.id, key: group.group_key, label: group.group_label, status: group.status,
        targetCount: group.target_count, sourceRunId: group.source_run_id, startedAt: group.started_at, finishedAt: group.finished_at })) };
  });
}

module.exports = { initializeTestRounds, createTestRound, listTestRounds };
