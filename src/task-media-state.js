'use strict';

const TASK_MEDIA_CLEANUP_KEY_PREFIX = 'task_media_cleanup:';
const deletion = require('./task-deletion-state');
const { sameProcess } = require('./process-identity');
const TASK_MEDIA_PLAYBACK_PREFIX = 'task_media_playback:';

function taskMediaPlaybacks(db, task) {
  return db.prepare('SELECT value FROM metadata WHERE key GLOB ?')
    .all(TASK_MEDIA_PLAYBACK_PREFIX + (task ? task.id + ':' : '') + '*')
    .map(row => JSON.parse(row.value))
    .filter(value => (!task || value.taskCreatedAt === task.created_at) && sameProcess(value.process));
}

function taskMediaCleanupLease(db, task) {
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(TASK_MEDIA_CLEANUP_KEY_PREFIX + task.id);
  if (!row) return null;
  let value;
  try { value = JSON.parse(row.value); } catch { return null; }
  return value?.taskCreatedAt === task.created_at && value.expiresAt > new Date().toISOString() ? value : null;
}

function assertTaskMediaCleanupIdle(db, task, owner = '') {
  deletion.assertIdle(db, task, owner);
  const lease = taskMediaCleanupLease(db, task);
  if (lease && lease.owner !== owner) {
    throw Object.assign(new Error('Wait for this Task’s media cleanup to finish before changing its runtime or deleting the Task.'), { statusCode: 409 });
  }
}

module.exports = { TASK_MEDIA_CLEANUP_KEY_PREFIX, TASK_MEDIA_PLAYBACK_PREFIX, taskMediaCleanupLease, assertTaskMediaCleanupIdle, taskMediaPlaybacks };
