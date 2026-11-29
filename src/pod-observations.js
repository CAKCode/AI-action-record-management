'use strict';

// Remote probes run outside SQLite transactions. A failed probe is unknown,
// never evidence that a process exited. Once this exact identity is gone it
// cannot become active again in its Pod generation.
function status(db, attempt) {
  const row = db.prepare('SELECT alive,active FROM pod_process_observations WHERE external_id=?')
    .get(attempt.id || attempt.externalAttemptId);
  return { active: row?.active == null ? true : Boolean(row.active),
    pidAlive: row?.alive == null ? null : Boolean(row.alive), cgroupVerified: false,
    cgroupProcesses: 0, cgroupThreads: 0, processGroupActive: Boolean(row?.active) };
}

function requestStop(db, id) {
  db.prepare(`INSERT INTO pod_process_observations(external_id,stop_requested) VALUES (?,1)
    ON CONFLICT(external_id) DO UPDATE SET stop_requested=1,next_check=0`).run(id);
}

function createPoller({ getDb, request, settled, log, concurrency = 4, now = Date.now }) {
  const inFlight = new Set();
  async function observe(row) {
    const db = getDb();
    const args = { pid: row.pid, startTicks: row.pid_start_ticks };
    let termSent = row.term_sent_at || 0;
    try {
      const group = !!row.pid_start_ticks && row.process_group_id === row.pid;
      if (group && row.stop_requested && (!termSent || now() - termSent >= 2000)) {
        const signal = termSent ? 'SIGKILL' : 'SIGTERM';
        const signalled = await request(row.pod_runtime, 'signal', { ...args, signal });
        if (signalled) {
          if (!termSent) termSent = now();
          log(row.task_id, 'external.attempt.stop.signalled', { externalAttemptId: row.id, signal });
        }
      }
      const alive = group ? await request(row.pod_runtime, 'active', args) :
        !!(await request(row.pod_runtime, 'inspect', { pid: row.pid }));
      db.prepare(`INSERT INTO pod_process_observations(external_id,alive,active,checked_at,next_check,term_sent_at)
        SELECT id,?,?,?,?,? FROM external_attempts WHERE id=? AND pod_runtime=?
        ON CONFLICT(external_id) DO UPDATE SET alive=excluded.alive,active=excluded.active,
          checked_at=excluded.checked_at,next_check=excluded.next_check,failures=0,term_sent_at=excluded.term_sent_at`)
        .run(Number(alive), Number(group && alive), now(), now()+1000, termSent, row.id, row.pod_runtime);
      if (!alive && row.stop_requested) settled(row.task_id);
    } catch (error) {
      const failures = (row.failures || 0) + 1;
      db.prepare(`INSERT INTO pod_process_observations(external_id,failures,next_check)
        SELECT id,?,? FROM external_attempts WHERE id=? AND pod_runtime=?
        ON CONFLICT(external_id) DO UPDATE SET failures=excluded.failures,next_check=excluded.next_check,
          active=NULL,alive=NULL`).run(failures, now()+Math.min(30000, 1000 * 2 ** Math.min(failures-1,5)), row.id, row.pod_runtime);
      if (failures === 1) log(row.task_id, 'external.attempt.probe.unavailable', { externalAttemptId: row.id });
    } finally { inFlight.delete(row.pod_runtime); }
  }
  function tick() {
    const free = concurrency - inFlight.size;
    if (free <= 0) return;
    const db = getDb();
    const busy = Array.from(inFlight);
    const available = busy.length ? `AND e.pod_runtime NOT IN (${busy.map(() => '?').join(',')})` : '';
    const rows = db.prepare(`SELECT * FROM (
      SELECT e.id,e.task_id,e.pid,e.pid_start_ticks,e.process_group_id,e.pod_runtime,
        o.failures,o.stop_requested,o.term_sent_at,coalesce(o.next_check,0) AS due,
        row_number() OVER (PARTITION BY e.pod_runtime ORDER BY coalesce(o.next_check,0), e.id) AS priority
      FROM external_attempts e LEFT JOIN pod_process_observations o ON o.external_id=e.id
      WHERE e.pod_runtime<>'' AND (e.status='running' OR e.pid_start_ticks<>'')
        AND (o.alive IS NULL OR o.alive=1) AND coalesce(o.next_check,0)<=? ${available}
    ) WHERE priority=1 ORDER BY due,id LIMIT ?`).all(now(), ...busy, free);
    for (const row of rows) {
      inFlight.add(row.pod_runtime);
      observe(row).catch(error => console.error('[pod-observation]', error.message));
    }
  }
  return { tick, pending: () => inFlight.size };
}

module.exports = { createPoller, status, requestStop };
