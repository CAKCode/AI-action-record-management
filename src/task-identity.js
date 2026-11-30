'use strict';

const crypto = require('crypto');

function remember(db, taskId, createdAt, generationId) {
  db.prepare('INSERT OR IGNORE INTO task_generations(task_id,created_at,generation_id) VALUES (?,?,?)')
    .run(taskId, createdAt, generationId);
}

function migrateTaskIdentities(db) {
  if (!db.pragma('table_info(tasks)').some(column => column.name === 'generation_id')) {
    db.exec("ALTER TABLE tasks ADD COLUMN generation_id TEXT NOT NULL DEFAULT ''");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS task_generations (
    task_id TEXT NOT NULL, created_at TEXT NOT NULL, generation_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(task_id,created_at)
  )`);
  // Retain identities after Task deletion, including legacy receipt subjects.
  for (const task of db.prepare('SELECT id,created_at,generation_id FROM tasks').all()) {
    const remembered = db.prepare('SELECT generation_id FROM task_generations WHERE task_id=? AND created_at=?').get(task.id, task.created_at);
    const generationId = task.generation_id || remembered?.generation_id || crypto.randomUUID();
    remember(db, task.id, task.created_at, generationId);
    if (!task.generation_id) db.prepare('UPDATE tasks SET generation_id=? WHERE id=?').run(generationId, task.id);
  }
  if (!db.prepare("SELECT 1 FROM metadata WHERE key='task_identity_receipts_v1'").get()) {
    for (const receipt of db.prepare("SELECT DISTINCT task_id,task_created_at FROM session_operation_receipts WHERE task_created_at<>''").all()) {
      remember(db, receipt.task_id, receipt.task_created_at, crypto.randomUUID());
    }
    db.prepare("INSERT INTO metadata(key,value) VALUES ('task_identity_receipts_v1','true')").run();
  }
}

function allocateTaskIdentity(db, taskId, now = new Date()) {
  const previous = db.prepare('SELECT created_at FROM task_generations WHERE task_id=? ORDER BY created_at DESC LIMIT 1').get(taskId);
  const previousTime = Date.parse(previous?.created_at || '');
  let milliseconds = Math.max(now.getTime(), Number.isFinite(previousTime) ? previousTime + 1 : now.getTime());
  const exists = db.prepare('SELECT 1 FROM task_generations WHERE task_id=? AND created_at=?');
  while (exists.get(taskId, new Date(milliseconds).toISOString())) milliseconds++;
  const createdAt = new Date(milliseconds).toISOString();
  const generationId = crypto.randomUUID();
  remember(db, taskId, createdAt, generationId);
  return { createdAt, generationId };
}

module.exports = { migrateTaskIdentities, allocateTaskIdentity };
