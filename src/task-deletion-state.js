'use strict';
const { inspectProcess, sameProcess } = require('./process-identity');
const PREFIX = 'task_deletion_preparation:';
const FILE_CLEANUP_PREFIX = 'staged-file-cleanup:';

function publicState(value) {
  return value ? { state: value.state || 'preparing', error: value.error || '', startedAt: value.startedAt || '' } : null;
}

function setRecovery(db, taskId, createdAt, error, owner = '') {
  const changed = db.prepare(`UPDATE metadata SET value=json_set(value,'$.state','recovering','$.error',?,'$.statusCode',?)
    WHERE key=? AND json_extract(value,'$.taskCreatedAt')=? AND (?='' OR json_extract(value,'$.owner')=?)`)
    .run(error.message, error.statusCode || 500, PREFIX + taskId, createdAt, owner, owner);
  if (changed.changes) db.prepare('UPDATE tasks SET version=version+1,updated_at=? WHERE id=? AND created_at=?')
    .run(new Date().toISOString(), taskId, createdAt);
}

function finishRecovery(db, taskId, createdAt) {
  if (!db.prepare(`SELECT 1 FROM metadata WHERE key=? AND json_extract(value,'$.taskCreatedAt')=?
    AND json_extract(value,'$.state')='recovering'`).get(PREFIX + taskId, createdAt)) return true;
  const pending = db.prepare(`SELECT 1 FROM metadata WHERE key GLOB ?
    AND json_extract(value,'$.taskId')=?
    AND (COALESCE(json_extract(value,'$.taskCreatedAt'),'')='' OR json_extract(value,'$.taskCreatedAt')=?) LIMIT 1`)
    .get(FILE_CLEANUP_PREFIX + '*', taskId, createdAt);
  if (pending) return false;
  const changed = db.prepare(`UPDATE metadata SET value=json_set(value,'$.state','failed')
    WHERE key=? AND json_extract(value,'$.taskCreatedAt')=? AND json_extract(value,'$.state')='recovering'`)
    .run(PREFIX + taskId, createdAt);
  if (changed.changes) db.prepare('UPDATE tasks SET version=version+1,updated_at=? WHERE id=? AND created_at=?')
    .run(new Date().toISOString(), taskId, createdAt);
  return true;
}

function preparation(db, task) {
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(PREFIX + task.id);
  if (!row) return null;
  const value = JSON.parse(row.value);
  return value.taskCreatedAt === task.created_at && value.state !== 'failed' ? value : null;
}

function assertIdle(db, task, owner = '') {
  const current = preparation(db, task);
  if (current && current.owner !== owner) throw Object.assign(new Error(current.state === 'recovering'
    ? 'Task files need recovery after a failed deletion; wait for the original files to be restored.'
    : 'Task deletion is preparing its files; wait for deletion to finish.'), {
    statusCode: 409, code: current.state === 'recovering' ? 'TASK_FILES_RECOVERY_REQUIRED' : 'TASK_DELETION_IN_PROGRESS',
  });
}

function recover(db) {
  for (const row of db.prepare('SELECT key,value FROM metadata WHERE key LIKE ?').all(PREFIX + '%')) {
    let value;
    try { value = JSON.parse(row.value); } catch { continue; }
    if (sameProcess(value.process) || value.state === 'failed') continue;
    const taskId = row.key.slice(PREFIX.length);
    const task = db.prepare('SELECT created_at FROM tasks WHERE id=?').get(taskId);
    if (task?.created_at !== value.taskCreatedAt) { db.prepare('DELETE FROM metadata WHERE key=?').run(row.key); continue; }
    setRecovery(db, taskId, task.created_at, new Error(value.error || 'Deletion was interrupted; restoring the original Task files'));
  }
}

function processIdentity() {
  const identity = inspectProcess(process.pid);
  if (!identity) throw new Error('Cannot establish Task deletion owner identity');
  return identity;
}

module.exports = { PREFIX, FILE_CLEANUP_PREFIX, preparation, assertIdle, recover, processIdentity, publicState, setRecovery, finishRecovery };
