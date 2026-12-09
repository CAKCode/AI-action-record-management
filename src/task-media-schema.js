'use strict';

function migrateTaskMediaSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_media_jobs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      task_created_at TEXT NOT NULL,
      token TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL,
      action TEXT NOT NULL DEFAULT '',
      worker_owner TEXT NOT NULL DEFAULT '',
      worker_process TEXT NOT NULL DEFAULT '',
      context_json TEXT NOT NULL,
      total_files INTEGER NOT NULL DEFAULT 0,
      deleted_files INTEGER NOT NULL DEFAULT 0,
      failed_files INTEGER NOT NULL DEFAULT 0,
      reclaimed_bytes INTEGER NOT NULL DEFAULT 0,
      remaining_bytes INTEGER NOT NULL DEFAULT 0,
      protected_files INTEGER NOT NULL DEFAULT 0,
      prepared INTEGER NOT NULL DEFAULT 0,
      last_item_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      error_status INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(task_id,task_created_at,idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS task_media_jobs_pending ON task_media_jobs(status,created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS task_media_jobs_active ON task_media_jobs(task_id,task_created_at)
      WHERE status IN ('queued','preparing','running','pausing','paused','cancelling','blocked');
    CREATE TABLE IF NOT EXISTS task_media_items (
      job_id TEXT NOT NULL REFERENCES task_media_jobs(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      selection_json TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'pending',
      journal_json TEXT NOT NULL DEFAULT '',
      staged_path TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(job_id,position)
    );
    CREATE INDEX IF NOT EXISTS task_media_items_pending ON task_media_items(job_id,phase,position);
    CREATE TABLE IF NOT EXISTS task_media_previews (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      task_created_at TEXT NOT NULL,
      token TEXT NOT NULL,
      files INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      protected_files INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_file_reference_index (
      source TEXT NOT NULL,
      record_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      path TEXT NOT NULL,
      PRIMARY KEY(source,record_id,path)
    );
    CREATE INDEX IF NOT EXISTS task_file_reference_index_owner ON task_file_reference_index(task_id,path);
    CREATE INDEX IF NOT EXISTS task_file_reference_index_path ON task_file_reference_index(path,task_id);
  `);
  const itemColumns = new Set(db.pragma('table_info(task_media_items)').map(column => column.name));
  if (!itemColumns.has('staged_path')) db.exec("ALTER TABLE task_media_items ADD COLUMN staged_path TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE INDEX IF NOT EXISTS task_media_items_staged ON task_media_items(staged_path) WHERE staged_path<>''");

  const sources = [
    {
      table: 'external_attempts', columns: 'task_id,log_path,done_path,state_path,meta_path,artifact_declarations_json',
      select: alias => `SELECT 'external_attempts',${alias}.id,${alias}.task_id,json_extract(a.value,'$.path')
        FROM json_each(${alias}.artifact_declarations_json) a WHERE json_extract(a.value,'$.path') GLOB '/*'
        UNION SELECT 'external_attempts',${alias}.id,${alias}.task_id,${alias}.log_path WHERE ${alias}.log_path GLOB '/*'
        UNION SELECT 'external_attempts',${alias}.id,${alias}.task_id,${alias}.done_path WHERE ${alias}.done_path GLOB '/*'
        UNION SELECT 'external_attempts',${alias}.id,${alias}.task_id,${alias}.state_path WHERE ${alias}.state_path GLOB '/*'
        UNION SELECT 'external_attempts',${alias}.id,${alias}.task_id,${alias}.meta_path WHERE ${alias}.meta_path GLOB '/*'`,
    },
    {
      table: 'skill_reports', columns: 'task_id,payload_json',
      select: alias => `SELECT 'skill_reports',${alias}.id,${alias}.task_id,json_extract(a.value,'$.path')
        FROM json_each(${alias}.payload_json,'$.artifacts') a WHERE json_extract(a.value,'$.path') GLOB '/*'`,
    },
    {
      table: 'skill_report_artifact_resources', columns: 'task_id,managed_path,storage_mode',
      select: alias => `SELECT 'skill_report_artifact_resources',${alias}.id,${alias}.task_id,${alias}.managed_path
        WHERE ${alias}.storage_mode='in-place' AND ${alias}.managed_path GLOB '/*'
        AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=${alias}.task_id AND (t.workspace_mode<>'session-clone' OR t.session_root=''))`,
    },
  ];
  for (const source of sources) {
    for (const [suffix, event] of [['insert', 'INSERT'], ['update', `UPDATE OF ${source.columns}`]]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS media_reference_${source.table}_${suffix} AFTER ${event} ON ${source.table}
        BEGIN
          DELETE FROM task_file_reference_index WHERE source='${source.table}' AND record_id=NEW.id;
          INSERT OR IGNORE INTO task_file_reference_index ${source.select('NEW')};
        END`);
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS media_reference_${source.table}_delete AFTER DELETE ON ${source.table}
      BEGIN DELETE FROM task_file_reference_index WHERE source='${source.table}' AND record_id=OLD.id; END`);
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS media_reference_task_scope AFTER UPDATE OF workspace_mode,session_root ON tasks
    BEGIN
      DELETE FROM task_file_reference_index WHERE source='skill_report_artifact_resources' AND task_id=NEW.id;
      INSERT OR IGNORE INTO task_file_reference_index
        SELECT 'skill_report_artifact_resources',r.id,r.task_id,r.managed_path FROM skill_report_artifact_resources r
        WHERE r.task_id=NEW.id AND r.storage_mode='in-place' AND r.managed_path GLOB '/*'
          AND (NEW.workspace_mode<>'session-clone' OR NEW.session_root='');
    END`);
  if (!db.prepare("SELECT 1 FROM metadata WHERE key='task_file_reference_index_v1'").get()) {
    db.exec(`
      INSERT OR IGNORE INTO task_file_reference_index
        SELECT 'external_attempts',e.id,e.task_id,json_extract(a.value,'$.path')
          FROM external_attempts e,json_each(e.artifact_declarations_json) a WHERE json_extract(a.value,'$.path') GLOB '/*'
        UNION SELECT 'external_attempts',id,task_id,log_path FROM external_attempts WHERE log_path GLOB '/*'
        UNION SELECT 'external_attempts',id,task_id,done_path FROM external_attempts WHERE done_path GLOB '/*'
        UNION SELECT 'external_attempts',id,task_id,state_path FROM external_attempts WHERE state_path GLOB '/*'
        UNION SELECT 'external_attempts',id,task_id,meta_path FROM external_attempts WHERE meta_path GLOB '/*';
      INSERT OR IGNORE INTO task_file_reference_index
        SELECT 'skill_reports',r.id,r.task_id,json_extract(a.value,'$.path')
          FROM skill_reports r,json_each(r.payload_json,'$.artifacts') a WHERE json_extract(a.value,'$.path') GLOB '/*';
      INSERT OR IGNORE INTO task_file_reference_index
        SELECT 'skill_report_artifact_resources',r.id,r.task_id,r.managed_path FROM skill_report_artifact_resources r
          JOIN tasks t ON t.id=r.task_id WHERE r.storage_mode='in-place' AND r.managed_path GLOB '/*'
            AND (t.workspace_mode<>'session-clone' OR t.session_root='');
      INSERT INTO metadata(key,value) VALUES ('task_file_reference_index_v1','1');
    `);
  }
}

module.exports = { migrateTaskMediaSchema };
