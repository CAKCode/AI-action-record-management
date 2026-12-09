'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sameProcess } = require('./process-identity');
const { TASK_MEDIA_CLEANUP_KEY_PREFIX } = require('./task-media-state');

const ACTIVE = ['queued', 'preparing', 'running', 'pausing', 'paused', 'cancelling', 'blocked'];
const TERMINAL = ['completed', 'cancelled', 'failed'];
const failure = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const now = () => new Date().toISOString();
const identity = stat => `${stat.dev}:${stat.ino}`;
const fingerprint = stat => `${identity(stat)}:${stat.size}:${stat.mtimeNs}`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function digestMedia(file, expected) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const version = stat => `${fingerprint(stat)}:${stat.ctimeNs}`;
    if (!before.isFile() || expected && version(before) !== version(expected)) throw failure('The selected media changed; files retained');
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count));
    const after = fs.fstatSync(fd, { bigint: true });
    if (version(before) !== version(after)) throw failure('The selected media changed; files retained');
    return { sha256: hash.digest('hex'), ctime: String(after.ctimeNs) };
  } finally { fs.closeSync(fd); }
}

function pathExists(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}

function requiresRecovery(item) {
  if (!item) return false;
  if (item.phase === 'staged') return true;
  if (!item.journal_json) return false;
  try { return pathExists(JSON.parse(item.journal_json).staged); }
  catch { return true; } // An unreadable or damaged journal cannot authorize cancellation.
}

function publicJob(row) {
  if (!row) return null;
  return { id: row.id, status: row.status, totalFiles: row.total_files, deletedFiles: row.deleted_files,
    failedFiles: row.failed_files, remainingFiles: Math.max(0, row.total_files - row.deleted_files - row.failed_files),
    reclaimedBytes: row.reclaimed_bytes, remainingBytes: row.remaining_bytes, protectedFileCount: row.protected_files,
    prepared: Boolean(row.prepared), error: row.error, errorStatus: row.error_status,
    lastItemMs: row.last_item_ms, createdAt: row.created_at, updatedAt: row.updated_at };
}

function createTaskMediaJobs(options) {
  const database = options.database;
  const rowFor = (db, id) => db.prepare('SELECT * FROM task_media_jobs WHERE id=?').get(id);
  function validate(db, taskId, context) { return options.task(db, taskId, context); }
  function persistGuard(db, row) {
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(TASK_MEDIA_CLEANUP_KEY_PREFIX + row.task_id, JSON.stringify({
        owner: row.id, jobId: row.id, taskCreatedAt: row.task_created_at, token: row.token,
        expiresAt: '9999-12-31T23:59:59.999Z', progress: {
          fileCount: Math.max(0, row.total_files - row.deleted_files), totalFiles: row.total_files,
          deletedFiles: row.deleted_files, failedFiles: row.failed_files,
          protectedFileCount: row.protected_files, bytes: row.remaining_bytes, reclaimableBytes: row.remaining_bytes,
        },
      }));
  }
  function releaseGuard(db, row) {
    db.prepare("DELETE FROM metadata WHERE key=? AND json_extract(value,'$.jobId')=?")
      .run(TASK_MEDIA_CLEANUP_KEY_PREFIX + row.task_id, row.id);
  }
  function owned(db, id, owner) {
    const row = rowFor(db, id);
    if (!row || row.worker_owner !== owner || TERMINAL.includes(row.status)) throw failure('Media cleanup ownership changed');
    return row;
  }
  function finish(db, row, status, error = '', errorStatus = 0) {
    db.prepare("UPDATE task_media_jobs SET status=?,action='',worker_owner='',worker_process='',error=?,error_status=?,updated_at=? WHERE id=?")
      .run(status, error, errorStatus, now(), row.id);
    releaseGuard(db, row);
    return publicJob(rowFor(db, row.id));
  }
  function block(db, row, error) {
    db.prepare("UPDATE task_media_jobs SET status='blocked',worker_owner='',worker_process='',error=?,error_status=?,updated_at=? WHERE id=?")
      .run('A staged media file needs recovery; remaining files retained', error.statusCode || 500, now(), row.id);
  }
  function queue(taskId, token, context = {}) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw failure('Refresh the media preview before deleting.', 400);
    const db = database();
    return db.transaction(() => {
      const task = validate(db, taskId, context);
      options.writable(db);
      const key = context.idempotencyKey || crypto.randomUUID();
      const existing = db.prepare('SELECT * FROM task_media_jobs WHERE task_id=? AND task_created_at=? AND idempotency_key=?')
        .get(task.id, task.created_at, key);
      if (existing) {
        if (existing.token !== token) throw failure('This cleanup operation was already used with another preview');
        return publicJob(existing);
      }
      const running = db.prepare(`SELECT * FROM task_media_jobs WHERE task_id=? AND task_created_at=?
        AND status IN (${ACTIVE.map(() => '?').join(',')})`).get(task.id, task.created_at, ...ACTIVE);
      if (running && running.token === token) return publicJob(running);
      options.task(db, taskId, context, true);
      const id = crypto.randomUUID(), timestamp = now();
      db.prepare(`INSERT INTO task_media_jobs(id,task_id,task_created_at,token,idempotency_key,status,context_json,created_at,updated_at)
        VALUES (?,?,?,?,?,'queued',?,?,?)`).run(id, task.id, task.created_at, token, key,
        JSON.stringify({ expectedTaskCreatedAt: task.created_at, expectedTaskGeneration: context.expectedTaskGeneration,
          actor: context.actor, requestId: context.requestId }), timestamp, timestamp);
      // Keep the confirmed preview visible while the worker freezes its
      // manifest. The worker still validates the token before any deletion.
      const preview = db.prepare('SELECT * FROM task_media_previews WHERE task_id=? AND task_created_at=? AND token=?')
        .get(task.id, task.created_at, token);
      if (preview) db.prepare('UPDATE task_media_jobs SET total_files=?,remaining_bytes=?,protected_files=? WHERE id=?')
        .run(preview.files, preview.bytes, preview.protected_files, id);
      persistGuard(db, rowFor(db, id));
      return publicJob(rowFor(db, id));
    }).immediate();
  }
  function rememberPreview(taskId, context, preview) {
    if (preview.cleaning || !preview.token) return;
    const db = database();
    db.transaction(() => {
      if (options.maintenance(db)) return;
      const task = validate(db, taskId, context);
      db.prepare(`INSERT INTO task_media_previews(task_id,task_created_at,token,files,bytes,protected_files,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET task_created_at=excluded.task_created_at,
        token=excluded.token,files=excluded.files,bytes=excluded.bytes,protected_files=excluded.protected_files,updated_at=excluded.updated_at`)
        .run(task.id, task.created_at, preview.token, preview.fileCount, preview.reclaimableBytes, preview.protectedFileCount || 0, now());
    }).immediate();
  }
  function get(taskId, id, context = {}) {
    const db = database(), task = validate(db, taskId, context), row = rowFor(db, id);
    if (!row || row.task_id !== task.id || row.task_created_at !== task.created_at) throw failure('Media cleanup not found', 404);
    return publicJob(row);
  }
  function active(taskId, context = {}) {
    const db = database(), task = validate(db, taskId, context);
    return publicJob(db.prepare(`SELECT * FROM task_media_jobs WHERE task_id=? AND task_created_at=?
      AND status IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 1`).get(task.id, task.created_at, ...ACTIVE));
  }
  function control(taskId, id, action, context = {}) {
    if (!['pause', 'resume', 'cancel'].includes(action)) throw failure('Unknown media cleanup action', 400);
    const db = database();
    return db.transaction(() => {
      get(taskId, id, context);
      options.writable(db);
      const row = rowFor(db, id);
      if (TERMINAL.includes(row.status)) {
        if (action === 'cancel') return publicJob(row);
        throw failure('Media cleanup has already finished');
      }
      if (action === 'resume') {
        if (!['paused', 'blocked'].includes(row.status)) throw failure('Wait for media cleanup to pause before resuming');
        db.prepare("UPDATE task_media_jobs SET status='queued',action='',error='',error_status=0,updated_at=? WHERE id=?").run(now(), id);
      } else if (action === 'pause') {
        if (row.status === 'paused') return publicJob(row);
        if (row.status === 'cancelling') throw failure('Media cleanup is cancelling');
        db.prepare('UPDATE task_media_jobs SET status=?,action=?,updated_at=? WHERE id=?')
          .run(row.worker_owner ? 'pausing' : 'paused', 'pause', now(), id);
      } else if (!row.worker_owner && !db.prepare("SELECT 1 FROM task_media_items WHERE job_id=? AND phase IN ('prepared','staged') LIMIT 1").get(id)) {
        return finish(db, row, 'cancelled');
      } else {
        db.prepare("UPDATE task_media_jobs SET status='cancelling',action='cancel',updated_at=? WHERE id=?").run(now(), id);
      }
      return publicJob(rowFor(db, id));
    }).immediate();
  }
  function claim(owner, processIdentity) {
    const db = database();
    return db.transaction(() => {
      if (options.maintenance(db)) return null;
      const rows = db.prepare(`SELECT * FROM task_media_jobs WHERE status IN ('queued','preparing','running','pausing','cancelling')
        ORDER BY created_at LIMIT 32`).all();
      for (const row of rows) {
        if (row.worker_owner && row.worker_owner !== owner) {
          let process;
          try { process = JSON.parse(row.worker_process); } catch { continue; }
          if (sameProcess(process)) continue;
        }
        db.prepare(`UPDATE task_media_jobs SET worker_owner=?,worker_process=?,status=?,updated_at=? WHERE id=?`)
          .run(owner, JSON.stringify(processIdentity), row.action ? row.status : row.prepared ? 'running' : 'preparing', now(), row.id);
        return row.id;
      }
      return null;
    }).immediate();
  }
  function releaseWorker(owner) {
    const db = database();
    db.prepare(`UPDATE task_media_jobs SET worker_owner='',worker_process='',updated_at=?
      WHERE worker_owner=?`).run(now(), owner);
  }
  function stopAtBoundary(db, row) {
    if (options.maintenance(db) || row.action === 'pause') {
      db.prepare("UPDATE task_media_jobs SET status='paused',action='',worker_owner='',worker_process='',updated_at=? WHERE id=?").run(now(), row.id);
      return true;
    }
    if (row.action === 'cancel') { finish(db, row, 'cancelled'); return true; }
    return false;
  }
  function prepare(db, row, owner, references, stopping) {
    const context = JSON.parse(row.context_json);
    const task = options.task(db, row.task_id, context, true, row.id);
    const inventory = options.inventory(db, task, references, () => {
      const current = owned(db, row.id, owner);
      if (current.action || stopping() || options.maintenance(db)) {
        throw Object.assign(new Error('Media preparation interrupted at a file boundary'), { mediaControlRequested: true });
      }
    });
    const files = inventory.filter(file => !file.shared);
    if (files.length && options.token(task, files) !== row.token) throw failure('This Task’s media changed. Refresh the preview and confirm again.');
    db.transaction(() => {
      row = owned(db, row.id, owner);
      options.task(db, row.task_id, context, true, row.id);
      const insert = db.prepare('INSERT INTO task_media_items(job_id,position,selection_json) VALUES (?,?,?)');
      for (let index = 0; index < files.length; index++) {
        const { id, kind, token, bytes, reclaimableBytes } = files[index];
        insert.run(row.id, index, JSON.stringify({ id, kind, token, bytes, reclaimableBytes }));
      }
      db.prepare(`UPDATE task_media_jobs SET prepared=1,status=CASE WHEN action='' THEN 'running' ELSE status END,
        total_files=?,remaining_bytes=?,protected_files=?,updated_at=? WHERE id=?`)
        .run(files.length, files.reduce((sum, file) => sum + file.reclaimableBytes, 0), inventory.length - files.length, now(), row.id);
      persistGuard(db, rowFor(db, row.id));
    }).immediate();
  }
  function openParent(journal) {
    const directory = path.dirname(journal.file);
    const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (identity(fs.fstatSync(fd, { bigint: true })) !== journal.parent
        || fs.realpathSync(directory) !== directory) throw failure('The media directory changed; files retained');
      return fd;
    } catch (error) { fs.closeSync(fd); throw error; }
  }
  function relativeFile(fd, file) {
    return process.platform === 'linux' ? path.join(`/proc/self/fd/${fd}`, path.basename(file)) : file;
  }
  function withWritableParent(fd, action) {
    const mode = fs.fstatSync(fd).mode & 0o7777;
    if (!(mode & 0o200)) fs.fchmodSync(fd, mode | 0o200);
    try { return action(); } finally { if (!(mode & 0o200)) fs.fchmodSync(fd, mode); }
  }
  function matches(file, journal, staged = false) {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      const ctime = staged ? journal.stagedCtime : journal.originalCtime;
      return stat.isFile() && fingerprint(stat) === journal.fingerprint
        && (journal.version !== 2 || String(stat.ctimeNs) === ctime);
    }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  function completeItem(db, row, item, selected, reclaimedBytes, milliseconds) {
    db.transaction(() => {
      owned(db, row.id, row.worker_owner);
      options.complete(db, row.task_id, selected, { ...JSON.parse(row.context_json), reclaimedBytes });
      db.prepare("UPDATE task_media_items SET phase='done',error='' WHERE job_id=? AND position=? AND phase<>'done'")
        .run(row.id, item.position);
      db.prepare(`UPDATE task_media_jobs SET deleted_files=deleted_files+1,reclaimed_bytes=reclaimed_bytes+?,
        remaining_bytes=MAX(0,remaining_bytes-?),last_item_ms=?,updated_at=? WHERE id=?`)
        .run(reclaimedBytes, selected.reclaimableBytes || 0, milliseconds, now(), row.id);
      persistGuard(db, rowFor(db, row.id));
    }).immediate();
  }
  function processItem(db, row, item, references) {
    const started = Date.now(), selected = JSON.parse(item.selection_json), context = JSON.parse(row.context_json);
    let journal = item.journal_json ? JSON.parse(item.journal_json) : null;
    if (!journal) {
      const task = options.task(db, row.task_id, context, true, row.id);
      const file = options.describe(db, task, selected, references);
      if (file.missing) {
        db.transaction(() => options.markPending(db, row.task_id, selected)).immediate();
        completeItem(db, row, item, selected, 0, Date.now() - started);
        return;
      }
      const stat = fs.lstatSync(file.path, { bigint: true }), parent = fs.lstatSync(path.dirname(file.path), { bigint: true });
      journal = { version: 2, file: file.path, staged: path.join(path.dirname(file.path), `.media-delete-${row.id}-${item.position}${path.extname(file.path)}`),
        fingerprint: fingerprint(stat), originalCtime: String(stat.ctimeNs),
        sha256: file.sha256 || digestMedia(file.path, stat).sha256,
        parent: identity(parent), reclaimedBytes: file.reclaimableBytes };
      db.transaction(() => {
        owned(db, row.id, row.worker_owner);
        db.prepare("UPDATE task_media_items SET phase='prepared',journal_json=?,staged_path=? WHERE job_id=? AND position=?")
          .run(JSON.stringify(journal), journal.staged, row.id, item.position);
      }).immediate();
      item.phase = 'prepared';
    }
    const task = options.task(db, row.task_id, context, true, row.id);
    if (journal.file !== options.path(db, task, selected)
      || journal.staged !== path.join(path.dirname(journal.file), `.media-delete-${row.id}-${item.position}${path.extname(journal.file)}`)
      || !/^\d+:\d+:\d+:-?\d+$/.test(journal.fingerprint) || !/^\d+:\d+$/.test(journal.parent)
      || journal.version === 2 && (!/^-?\d+$/.test(journal.originalCtime) || !/^[a-f0-9]{64}$/.test(journal.sha256)
        || journal.stagedCtime != null && !/^-?\d+$/.test(journal.stagedCtime))) {
      throw failure('Media cleanup journal failed ownership validation; files retained');
    }
    const fd = openParent(journal);
    let restored = false;
    try {
      if (item.journal_json) {
        try { fs.fsyncSync(fd); }
        catch (error) { throw Object.assign(error, { mediaRecoveryPending: true }); }
      }
      const staged = relativeFile(fd, journal.staged), original = relativeFile(fd, journal.file);
      if (journal.version === 2 && !journal.stagedCtime && pathExists(staged)) {
        // A rename may survive a rolled-back SQLite transaction. Hash only
        // this uncertain recovery, outside the write lock, before adopting it.
        const recovered = digestMedia(staged);
        if (recovered.sha256 !== journal.sha256) {
          if (item.phase === 'prepared' && !pathExists(original)) {
            withWritableParent(fd, () => fs.renameSync(staged, original));
            restored = true;
          }
          throw failure('Staged media content changed; files retained');
        }
        journal.stagedCtime = recovered.ctime;
      }
      if (item.phase !== 'staged') {
        db.transaction(() => {
          const current = owned(db, row.id, row.worker_owner);
          const task = options.task(db, row.task_id, context, true, row.id);
          if (matches(staged, journal, true)) {
            // A crash may have rolled back the row after rename. Recheck
            // references before committing that earlier logical deletion.
            try { options.describe(db, task, selected, references, true); }
            catch (error) {
              if (pathExists(original)) throw failure('Media recovery is blocked by a replacement file');
              withWritableParent(fd, () => fs.renameSync(staged, original));
              restored = true;
              throw error;
            }
          } else {
            if (current.action || options.maintenance(db)) return;
            options.describe(db, task, selected, references);
            if (!matches(original, journal) || pathExists(staged)) throw failure('The selected media changed; files retained');
            withWritableParent(fd, () => fs.renameSync(original, staged));
            journal.stagedCtime = String(fs.lstatSync(staged, { bigint: true }).ctimeNs);
          }
          options.markPending(db, row.task_id, selected);
          db.prepare("UPDATE task_media_items SET phase='staged',journal_json=? WHERE job_id=? AND position=?")
            .run(JSON.stringify(journal), row.id, item.position);
          item.phase = 'staged';
        }).immediate();
      }
      if (item.phase !== 'staged') return;
      // The durable journal and committed rename separate slow disk work from
      // SQLite write transactions. A replacement at the original name survives.
      fs.fsyncSync(fd);
      if (pathExists(staged)) {
        if (!matches(staged, journal, true)) throw failure('Staged media changed; files retained');
        withWritableParent(fd, () => fs.unlinkSync(staged));
      }
      fs.fsyncSync(fd);
      completeItem(db, row, item, selected, journal.reclaimedBytes || 0, Date.now() - started);
    } catch (error) {
      if (restored) {
        try { fs.fsyncSync(fd); }
        catch (syncError) { throw Object.assign(syncError, { mediaRecoveryPending: true }); }
      }
      throw error;
    } finally { fs.closeSync(fd); }
  }
  async function run(id, owner, { stopping = () => false, pressure = () => 0 } = {}) {
    const db = database(), references = options.references(db);
    let row = owned(db, id, owner);
    try {
      if (!row.prepared && stopAtBoundary(db, row)) return;
      if (!row.prepared) prepare(db, row, owner, references, stopping);
      let roundStarted = Date.now();
      while (!stopping()) {
        row = owned(db, id, owner);
        const item = db.prepare("SELECT * FROM task_media_items WHERE job_id=? AND phase IN ('pending','prepared','staged') ORDER BY position LIMIT 1").get(id);
        const recovering = requiresRecovery(item);
        if (!recovering && stopAtBoundary(db, row)) return;
        if (!item) { finish(db, row, 'completed'); return; }
        try { processItem(db, row, item, references); }
        catch (error) {
          const journal = db.prepare('SELECT phase,journal_json FROM task_media_items WHERE job_id=? AND position=?').get(id, item.position);
          if (journal?.phase === 'done') {
            options.onError?.(error);
          } else if (error.mediaRecoveryPending || requiresRecovery(journal)) {
            block(db, row, error);
            return;
          } else db.transaction(() => {
            owned(db, id, owner);
            db.prepare("UPDATE task_media_items SET phase='failed',error=? WHERE job_id=? AND position=?")
              .run(error.statusCode === 409 ? 'MEDIA_CHANGED_OR_BUSY' : 'MEDIA_DELETE_FAILED', id, item.position);
            const selected = JSON.parse(item.selection_json);
            db.prepare('UPDATE task_media_jobs SET failed_files=failed_files+1,remaining_bytes=MAX(0,remaining_bytes-?),updated_at=? WHERE id=?')
              .run(selected.reclaimableBytes || 0, now(), id);
            persistGuard(db, rowFor(db, id));
          }).immediate();
        }
        if (Date.now() - roundStarted >= 40 || pressure()) {
          await wait(Math.max(10, Math.min(250, pressure())));
          roundStarted = Date.now();
        } else await new Promise(resolve => setImmediate(resolve));
      }
    } catch (error) {
      row = rowFor(db, id);
      if (row?.worker_owner === owner) {
        if (error.mediaControlRequested) stopAtBoundary(db, row);
        else {
          const unresolved = db.prepare("SELECT phase,journal_json FROM task_media_items WHERE job_id=? AND phase IN ('prepared','staged') LIMIT 1").get(id);
          if (requiresRecovery(unresolved)) block(db, row, error);
          else finish(db, row, 'failed', error.statusCode === 409 ? error.message : 'Media cleanup failed; files retained', error.statusCode || 500);
        }
      }
    } finally {
      db.prepare("UPDATE task_media_jobs SET worker_owner='',worker_process='' WHERE id=? AND worker_owner=?").run(id, owner);
    }
  }
  return { queue, get, active, control, claim, run, releaseWorker, rememberPreview, publicJob };
}

module.exports = { createTaskMediaJobs, ACTIVE, TERMINAL };
