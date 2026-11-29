'use strict';

const crypto = require('node:crypto');

function capacity() {
  if (process.env.CODEX_SESSION_POD_BACKEND !== 'kubernetes') return 0;
  const size = Number(process.env.CONNECT2CLI_POOL_SIZE || 10);
  if (!Number.isInteger(size) || size < 1 || size > 256) throw Error('Invalid Kubernetes pool size');
  return size;
}

// Called in the transaction that starts the Turn. A full pool rolls back the
// Turn, Attempt, and reservation together, leaving the original command queued.
function reserve(db, taskId, sessionKey) {
  const size = capacity();
  if (!size) return;
  if (!sessionKey) throw Error('A Kubernetes slot requires a persistent Session');
  const maintenance = db.prepare("SELECT 1 FROM metadata WHERE key='platform_maintenance' AND json_extract(value,'$.expiresAt')>?").get(new Date().toISOString());
  if (maintenance) throw Object.assign(new Error('Platform maintenance is active'), { statusCode: 503, expose: true, expected: true });
  const existing = db.prepare('SELECT releasing FROM kube_session_slots WHERE session_key=?').get(sessionKey);
  if (existing?.releasing) throw Object.assign(new Error('Session Pod is being released; retry shortly'), { code: 'POD_POOL_FULL', statusCode: 503, expose: true, expected: true });
  if (existing) return;
  const candidate = db.prepare(`SELECT i.slot FROM kube_idle_slots i
    WHERE i.slot<=? AND i.observed_at>=? AND NOT EXISTS(SELECT 1 FROM kube_session_slots s WHERE s.slot=i.slot)
    ORDER BY i.slot LIMIT 1`).get(size, Date.now() - 30000);
  if (candidate) {
    const handle = crypto.createHash('sha256').update(sessionKey).digest('hex').slice(0, 32);
    db.prepare('INSERT INTO kube_session_slots(slot,task_id,session_key,handle,reservation_id) VALUES (?,?,?,?,?)')
      .run(candidate.slot, taskId, sessionKey, handle, crypto.randomUUID());
    return;
  }
  throw Object.assign(new Error('Waiting for a ready Kubernetes execution slot'), { code: 'POD_POOL_FULL', statusCode: 503, expose: true, expected: true });
}

function beginRelease(db, key) {
  if (!capacity()) return null;
  const row = db.prepare('SELECT reservation_id FROM kube_session_slots WHERE session_key=?').get(key);
  if (!row) return null;
  const active = db.prepare(`SELECT 1 FROM tasks WHERE persistent_session_key=?
    AND status IN ('queued','running','recovering','stopping','waiting_scheduled')`).get(key);
  if (active) throw Object.assign(new Error('The Session is still in use'), { statusCode: 409 });
  db.prepare('UPDATE kube_session_slots SET releasing=1,release_started_at=? WHERE reservation_id=? AND releasing=0').run(Date.now(), row.reservation_id);
  return row.reservation_id;
}

module.exports = { capacity, reserve, beginRelease };
