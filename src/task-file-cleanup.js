'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, SESSIONS_DIR, SKILL_SNAPSHOTS_DIR, TASK_SESSION_ROOT, TASK_WORKSPACE_ROOTS } = require('./paths');
const { ensureManagedDirectory, pathEntryExists, readManagedFile, syncManagedDirectory } = require('./managed-storage');
const { pathContains } = require('./workspaces');
const manifest = require('./task-cleanup-manifest');
const deletion = require('./task-deletion-state');
const { inspectProcess, sameProcess } = require('./process-identity');

const QUEUE_PREFIX = deletion.FILE_CLEANUP_PREFIX;
const ACTIVITY_PREFIX = 'task-file-cleanup-activity:';
const CONTROL_PREFIX = 'task-file-cleanup-control:';
const JOURNAL_ROOT = path.join(DATA_DIR, 'task-file-cleanups');
const BATCH_SIZE = 128;
const uuidPattern = /^[a-f0-9-]{36}$/;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const queueKey = job => QUEUE_PREFIX + digest(job.tombstone);
const jobDirectory = id => path.join(JOURNAL_ROOT, id);
const jobFile = id => path.join(jobDirectory(id), 'job.json');
const manifestFile = id => path.join(jobDirectory(id), 'files.ndjson');
const identity = stat => `${stat.dev}:${stat.ino}`;

function maintenanceHeldByOther(db, owner = '') {
  const row = db.prepare("SELECT value FROM metadata WHERE key='platform_maintenance'").get();
  if (!row) return false;
  try { const value = JSON.parse(row.value); return value.expiresAt > new Date().toISOString() && value.owner !== owner; }
  catch { return true; }
}

function referencePaths(value) {
  const resolved = path.resolve(TASK_WORKSPACE_ROOTS[0] || '.', value);
  let parent = resolved;
  while (true) {
    try { return [resolved, path.join(fs.realpathSync(parent), path.relative(parent, resolved))]; }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
      const next = path.dirname(parent);
      if (next === parent) return [resolved];
      parent = next;
    }
  }
}

function stamp(target) {
  const stat = fs.lstatSync(target, { bigint: true });
  return { identity: identity(stat), kind: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file',
    size: String(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs) };
}

function removeEntry(target, entry, actual) {
  const parent = path.dirname(target);
  const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const mode = fs.fstatSync(fd).mode & 0o7777;
  try {
    if (identity(fs.fstatSync(fd, { bigint: true })) !== entry.parentIdentity || fs.realpathSync(parent) !== parent) {
      throw new Error('Task cleanup parent changed; files retained');
    }
    if (!(mode & 0o200)) fs.fchmodSync(fd, mode | 0o200);
    if (actual.kind === 'directory') fs.rmdirSync(target);
    else fs.unlinkSync(target);
  } finally {
    try { if (!(mode & 0o200)) fs.fchmodSync(fd, mode); }
    finally { fs.closeSync(fd); }
  }
}

function writePrivateJson(file, value) {
  const temporary = file + '.tmp-' + crypto.randomUUID();
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temporary, file);
    syncManagedDirectory(path.dirname(file));
  } finally {
    if (fd != null) fs.closeSync(fd);
    if (pathEntryExists(temporary)) fs.unlinkSync(temporary);
  }
}

function saveJob(db, job) {
  applyControl(db, job);
  // This journal must survive rollback of the surrounding Task transaction.
  writePrivateJson(jobFile(job.id), job);
  db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(queueKey(job), JSON.stringify(job));
}

function applyControl(db, job) {
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(CONTROL_PREFIX + job.id);
  if (row) job.paused = Boolean(JSON.parse(row.value).paused);
  return job;
}

function activity(db, id) {
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(ACTIVITY_PREFIX + id);
  if (!row) return null;
  const value = JSON.parse(row.value);
  return sameProcess(value.process) ? value : null;
}

function releaseWorker(db, owner) {
  db.prepare("DELETE FROM metadata WHERE key LIKE ? AND json_extract(value,'$.owner')=?")
    .run(ACTIVITY_PREFIX + '%', owner);
}

function activeCount(db) {
  return db.prepare('SELECT value FROM metadata WHERE key LIKE ?').all(ACTIVITY_PREFIX + '%')
    .filter(row => { try { return sameProcess(JSON.parse(row.value).process); } catch { return true; } }).length;
}

function allowedTarget(target) {
  const managed = [SESSIONS_DIR, SKILL_SNAPSHOTS_DIR, TASK_SESSION_ROOT];
  return path.isAbsolute(target) && managed.some(root => path.dirname(target) === root)
    || path.isAbsolute(target) && !pathContains('/data/jenkins', target)
      && TASK_WORKSPACE_ROOTS.some(root => pathContains(root, target) && root !== target);
}

function loadJob(id) {
  if (!uuidPattern.test(String(id || ''))) return null;
  const content = readManagedFile(jobFile(id), { encoding: 'utf8', label: 'Task cleanup journal' });
  if (!content) return null;
  const job = JSON.parse(content);
  const generation = digest(`${job.taskId}\0${job.taskCreatedAt}`).slice(0, 16);
  if (job.id !== id || job.format !== 1 || !allowedTarget(job.target)
    || job.tombstone !== `${job.target}.deleting-${generation}-${id}`
    || !/^\d+:\d+$/.test(job.root?.identity || '') || !/^\d+:\d+$/.test(job.parentIdentity || '')
    || !/^[a-f0-9]{64}$/.test(job.manifestHash || '')) throw new Error('Task cleanup journal failed ownership validation');
  return job;
}

function writeManifest(id, target) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(manifestFile(id), 'wx', 0o600);
  let entries = 0;
  const visit = current => {
    const value = stamp(current);
    if (value.kind === 'directory') for (const entry of fs.readdirSync(current)) visit(path.join(current, entry));
    const line = Buffer.from(JSON.stringify({ relative: path.relative(target, current), ...value,
      parentIdentity: stamp(path.dirname(current)).identity }) + '\n');
    fs.writeFileSync(fd, line);
    hash.update(line);
    entries++;
  };
  try { visit(target); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const manifestHash = hash.digest('hex');
  return { manifestHash, entries, ...manifest.createIndex(jobDirectory(id), manifestHash) };
}


function prepare(value) {
  const id = crypto.randomUUID();
  ensureManagedDirectory(JOURNAL_ROOT, { recursive: true });
  ensureManagedDirectory(jobDirectory(id));
  const job = { format: 1, id, taskId: value.taskId, taskCreatedAt: value.taskCreatedAt,
    target: value.target, tombstone: `${value.target}.deleting-${digest(`${value.taskId}\0${value.taskCreatedAt}`).slice(0, 16)}-${id}`,
    root: stamp(value.target), parentIdentity: stamp(path.dirname(value.target)).identity,
    approvedTasks: value.approvedTasks || [], ...writeManifest(id, value.target),
    phase: 'prepared', processedEntries: 0, deletedFiles: 0, reclaimedBytes: 0,
    queuedAt: new Date().toISOString(), lastError: '' };
  writePrivateJson(jobFile(id), job);
  return job;
}

function stage(db, value) {
  return stagePrepared(db, prepare(value));
}

function stagePrepared(db, prepared, approvedTasks = prepared.approvedTasks, { deferSync = false } = {}) {
  const job = loadJob(prepared.id);
  job.approvedTasks = approvedTasks;
  const id = job.id;
  const save = () => {
    if (!deferSync) saveJob(db, job);
    else db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(queueKey(job), JSON.stringify(job));
  };
  save();
  const before = stamp(job.target);
  if (before.identity !== job.root.identity || before.kind !== job.root.kind
    || before.kind !== 'directory' && ['size', 'mtime', 'ctime'].some(key => before[key] !== job.root[key])
    || stamp(path.dirname(job.target)).identity !== job.parentIdentity) throw new Error('Task files changed before staging');
  try {
    fs.renameSync(job.target, job.tombstone);
    if (!deferSync) syncManagedDirectory(path.dirname(job.target));
    const after = stamp(job.tombstone);
    if (after.identity !== job.root.identity || after.kind !== 'directory'
      && ['size', 'mtime'].some(key => after[key] !== job.root[key])) throw new Error('Task file changed while staging');
    // rename changes ctime, but must not bless concurrent content changes.
    job.root.ctime = after.ctime;
    job.phase = 'staged';
    save();
  } catch (error) {
    try {
      if (pathEntryExists(job.tombstone) && !pathEntryExists(job.target) && validRoot(job)) fs.renameSync(job.tombstone, job.target);
      if (!pathEntryExists(job.tombstone)) finish(db, job, 'aborted');
    } catch { /* The durable journal will recover an interrupted rollback. */ }
    throw error;
  }
  return { target: job.target, tombstone: job.tombstone,
    cleanupProof: { jobId: id, taskCreatedAt: job.taskCreatedAt, parentIdentity: job.parentIdentity, fileIdentity: job.root.identity } };
}

function syncStaged(db, file) {
  const prepared = loadJob(file.cleanupProof?.jobId);
  if (!prepared) throw new Error('Prepared Task file journal is missing');
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(queueKey(prepared));
  const job = row && JSON.parse(row.value);
  if (!job || job.phase !== 'staged' || ['id', 'taskId', 'taskCreatedAt', 'target', 'tombstone', 'manifestHash', 'parentIdentity']
    .some(key => job[key] !== prepared[key]) || job.root.identity !== prepared.root.identity || !validRoot(job)) {
    throw new Error('Prepared Task files changed before synchronization');
  }
  syncManagedDirectory(path.dirname(job.target));
  writePrivateJson(jobFile(job.id), job);
}

function validRoot(job) {
  return stamp(path.dirname(job.tombstone)).identity === job.parentIdentity
    && fs.realpathSync(path.dirname(job.tombstone)) === path.dirname(job.tombstone)
    && stamp(job.tombstone).identity === job.root.identity;
}

function finish(db, job, phase) {
  job.phase = phase;
  job.completedAt = new Date().toISOString();
  job.lastError = '';
  writePrivateJson(jobFile(job.id), job);
  db.prepare('DELETE FROM metadata WHERE key=?').run(queueKey(job));
  db.prepare('DELETE FROM metadata WHERE key=?').run(CONTROL_PREFIX + job.id);
  deletion.finishRecovery(db, job.taskId, job.taskCreatedAt);
}

function queueRestoration(db, files, task) {
  for (const file of files) {
    const id = file.cleanupProof?.jobId;
    if (!id) continue;
    let job;
    try { job = loadJob(id); } catch {}
    if (job && ['cleaned', 'aborted'].includes(job.phase)) continue;
    job ||= { id, taskId: task.id, taskCreatedAt: task.created_at, target: file.target, tombstone: file.tombstone,
      phase: 'staged', queuedAt: new Date().toISOString(), lastError: 'Recovery journal is unavailable; files retained' };
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(queueKey(job), JSON.stringify(job));
  }
}

function restore(db, files, reader, maintenanceOwner = '') {
  for (const file of [...files].reverse()) {
    const id = file.cleanupProof?.jobId;
    if (!id) continue;
    try {
      db.transaction(() => {
        const job = loadJob(id);
        if (!job) return;
        if (maintenanceHeldByOther(db, maintenanceOwner)) { saveJob(db, job); return; }
        if (!pathEntryExists(job.tombstone)) {
          if (pathEntryExists(job.target) && stamp(job.target).identity === job.root.identity) finish(db, job, 'aborted');
          else { job.lastError = 'Original Task files could not be verified during recovery; files retained'; saveJob(db, job); }
          return;
        }
        if (!validRoot(job) || pathEntryExists(job.target) || reader(job, true)) {
          job.lastError = 'Task cleanup restore is blocked by changed files or references'; saveJob(db, job); return;
        }
        fs.renameSync(job.tombstone, job.target);
        syncManagedDirectory(path.dirname(job.target));
        finish(db, job, 'aborted');
      }).immediate();
    } catch (error) {
      const job = loadJob(id);
      if (job && !['cleaned', 'aborted'].includes(job.phase)) {
        // The surrounding rename transaction may have rolled back its queue
        // record. Keep recovery discoverable even when disk sync is failing.
        job.lastError = error.message;
        db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(queueKey(job), JSON.stringify(job));
      }
      throw error;
    }
  }
}

function run(db, file, reader, limit = BATCH_SIZE, maintenanceOwner = '', workerOwner = crypto.randomUUID()) {
  if (db.inTransaction) throw new Error('Physical Task file cleanup must run outside a database transaction');
  let job;
  const deletedParents = new Set();
  const syncParents = () => {
    for (const parent of deletedParents) if (pathEntryExists(parent)) syncManagedDirectory(parent);
    deletedParents.clear();
  };
  try { job = loadJob(file.cleanupProof?.jobId || file.id); }
  catch (error) {
    if (file.key) db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify({ ...file,
      lastError: error.message, nextAttemptAt: new Date(Date.now() + 30000).toISOString() }), file.key);
    return;
  }
  if (!job) {
    if (file.key) db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify({ ...file,
      lastError: 'Cleanup journal is missing; files retained', nextAttemptAt: new Date(Date.now() + 30000).toISOString() }), file.key);
    return;
  }
  if (['cleaned', 'aborted'].includes(job.phase)) {
    db.prepare('DELETE FROM metadata WHERE key=?').run(queueKey(job));
    deletion.finishRecovery(db, job.taskId, job.taskCreatedAt);
    return;
  }
  applyControl(db, job);
  if (job.paused) return;
  const claimed = db.transaction(() => {
    if (maintenanceHeldByOther(db, maintenanceOwner) || activity(db, job.id)) return false;
    const processIdentity = inspectProcess(process.pid);
    if (!processIdentity) throw new Error('Task file cleanup cannot establish process ownership');
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(ACTIVITY_PREFIX + job.id, JSON.stringify({ owner: workerOwner, process: processIdentity }));
    return true;
  }).immediate();
  if (!claimed) return;
  try {
    job = applyControl(db, loadJob(job.id));
    if (job.paused || maintenanceHeldByOther(db, maintenanceOwner)) return;
    const current = db.prepare('SELECT created_at FROM tasks WHERE id=?').get(job.taskId);
    if (current?.created_at === job.taskCreatedAt) {
      const preparation = deletion.preparation(db, { id: job.taskId, created_at: job.taskCreatedAt });
      if (!preparation || preparation.state === 'recovering') {
        restore(db, [{ cleanupProof: { jobId: job.id } }], reader, maintenanceOwner);
      }
      return;
    }
    if (!pathEntryExists(job.tombstone)) { finish(db, job, 'cleaned'); return; }
    if (!validRoot(job)) throw new Error('Task cleanup directory identity changed; files retained');
    let referenceVersion = null;
    const canDelete = db.transaction(() => {
      if (activity(db, job.id)?.owner !== workerOwner) throw new Error('Task file cleanup ownership changed');
      if (applyControl(db, job).paused || maintenanceHeldByOther(db, maintenanceOwner)) return false;
      const version = db.prepare("SELECT value FROM metadata WHERE key='task_file_reference_revision'").get()?.value || '0';
      if (version !== referenceVersion) {
        const reference = reader(job, false);
        if (reference) throw new Error(`Task cleanup is referenced by Task ${reference}; files retained`);
        referenceVersion = version;
      }
      return true;
    });
    if (!job.manifestIndexHash) {
      const indexed = manifest.createIndex(jobDirectory(job.id), job.manifestHash);
      if (indexed.entries !== job.entries) throw new Error('Cleanup manifest entry count changed');
      job.manifestIndexHash = indexed.manifestIndexHash;
      job.manifestCursor = manifest.cursorAfter(jobDirectory(job.id), job.manifestIndexHash, job.processedEntries);
      saveJob(db, job);
    }
    let processed = 0;
    for (const { entry, nextCursor } of manifest.entriesFrom(jobDirectory(job.id), job)) {
      if (!canDelete.immediate()) break;
      const target = path.resolve(job.tombstone, entry.relative);
      if (!pathContains(job.tombstone, target)) throw new Error('Task cleanup manifest path escaped its root');
      if (pathEntryExists(target)) {
        if (!validRoot(job)) throw new Error('Task cleanup root changed during cleanup');
        const actual = stamp(target);
        const expected = entry.relative ? entry : job.root;
        if (actual.identity !== expected.identity || actual.kind !== expected.kind
          || stamp(path.dirname(target)).identity !== entry.parentIdentity
          || fs.realpathSync(path.dirname(target)) !== path.dirname(target)
          || actual.kind !== 'directory' && ['size', 'mtime', 'ctime'].some(key => actual[key] !== expected[key])) {
          throw new Error('Task cleanup file changed; files retained');
        }
        // The durable tombstone is fenced against new references. The live
        // activity record excludes maintenance while disk I/O runs unlocked.
        removeEntry(target, entry, actual);
        if (actual.kind !== 'directory') {
          job.deletedFiles++;
          job.reclaimedBytes += Number(actual.size);
        }
        deletedParents.add(path.dirname(target));
      }
      job.processedEntries++;
      job.manifestCursor = nextCursor;
      if (++processed >= limit) break;
    }
    if (Boolean(job.manifestCursor?.done) !== (job.processedEntries === job.entries)) {
      throw new Error('Cleanup manifest progress does not match its entry count');
    }
    syncParents();
    if (job.processedEntries === job.entries) finish(db, job, 'cleaned');
    else { job.phase = 'committed'; job.lastError = ''; job.nextAttemptAt = new Date().toISOString(); saveJob(db, job); }
  } catch (error) {
    try { syncParents(); } catch (syncError) { error = syncError; }
    const latest = loadJob(job.id);
    if (!latest || ['cleaned', 'aborted'].includes(latest.phase)) return;
    if (latest.processedEntries > job.processedEntries) job = latest;
    job.lastError = error.message;
    job.nextAttemptAt = new Date(Date.now() + 30000).toISOString();
    saveJob(db, job);
  } finally {
    db.prepare("DELETE FROM metadata WHERE key=? AND json_extract(value,'$.owner')=?")
      .run(ACTIVITY_PREFIX + job.id, workerOwner);
  }
}

function recover(db, reader) {
  if (!pathEntryExists(JOURNAL_ROOT)) return;
  ensureManagedDirectory(JOURNAL_ROOT);
  for (const directory of fs.readdirSync(JOURNAL_ROOT, { withFileTypes: true })) {
    if (!directory.isDirectory() || !uuidPattern.test(directory.name)) continue;
    let job;
    try { job = loadJob(directory.name); }
    catch (error) {
      db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(QUEUE_PREFIX + directory.name,
        JSON.stringify({ lastError: error.message, queuedAt: new Date().toISOString() }));
      continue;
    }
    if (!job) continue;
    if (activity(db, job.id)) continue;
    if (['cleaned', 'aborted'].includes(job.phase)) {
      db.prepare('DELETE FROM metadata WHERE key=?').run(queueKey(job));
      deletion.finishRecovery(db, job.taskId, job.taskCreatedAt);
      const expired = Date.parse(job.completedAt) < Date.now() - 30 * 24 * 60 * 60 * 1000;
      const directoryPath = jobDirectory(job.id);
      if (expired && !reader({ ...job, tombstone: directoryPath, target: directoryPath }, false)
        && fs.readdirSync(directoryPath).every(name => ['job.json', 'files.ndjson', 'blocks.idx'].includes(name))) {
        for (const name of ['job.json', 'files.ndjson', 'blocks.idx']) {
          const file = path.join(directoryPath, name);
          if (!pathEntryExists(file)) continue;
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Cleanup journal is not a regular file');
        }
        try {
          for (const file of [manifestFile(job.id), path.join(directoryPath, 'blocks.idx'), jobFile(job.id)]) if (pathEntryExists(file)) fs.unlinkSync(file);
          fs.rmdirSync(directoryPath);
        } catch { /* Retry bookkeeping removal on a later startup. */ }
      }
      continue;
    }
    db.transaction(() => {
      if (activity(db, directory.name)) return;
      db.prepare('DELETE FROM metadata WHERE key=?').run(ACTIVITY_PREFIX + directory.name);
      job = loadJob(directory.name);
      if (['cleaned', 'aborted'].includes(job.phase)) { db.prepare('DELETE FROM metadata WHERE key=?').run(queueKey(job)); return; }
      const current = db.prepare('SELECT created_at FROM tasks WHERE id=?').get(job.taskId);
      if (current?.created_at === job.taskCreatedAt) {
        const preparation = deletion.preparation(db, { id: job.taskId, created_at: job.taskCreatedAt });
        if (!preparation || preparation.state === 'recovering') {
          try { restore(db, [{ cleanupProof: { jobId: job.id } }], reader); }
          catch (error) { job.lastError = error.message; saveJob(db, job); }
        }
      }
      else { job.phase = 'committed'; saveJob(db, job); }
    }).immediate();
  }
}

function pending(db) {
  return db.prepare('SELECT key,value FROM metadata WHERE key LIKE ?').all(QUEUE_PREFIX + '%')
    .map(row => {
      try {
        const value = JSON.parse(row.value);
        return { ...applyControl(db, value), key: row.key, lastError: value.lastError || (!value.id ? 'Legacy cleanup record has no durable manifest; files retained' : '') };
      } catch { return { key: row.key, lastError: 'Invalid cleanup record; files retained' }; }
    });
}

function sweep(db, reader, options = {}) {
  const due = pending(db).filter(job => job.id && !job.paused && (options.force || !(job.nextAttemptAt > new Date().toISOString())));
  due.sort((left, right) => String(left.nextAttemptAt || left.queuedAt || '').localeCompare(String(right.nextAttemptAt || right.queuedAt || '')));
  for (const job of due.slice(0, options.jobs || 4)) {
    run(db, job, reader, options.entries || BATCH_SIZE, options.maintenanceOwner || '', options.owner);
  }
}

function assertPathsAvailable(db, values) {
  const candidates = values.filter(value => typeof value === 'string' && value).flatMap(referencePaths);
  const stagedMedia = db.prepare(`SELECT 1 FROM task_media_items i JOIN task_media_jobs j ON j.id=i.job_id
    WHERE i.staged_path=? AND i.staged_path<>'' AND j.status NOT IN ('completed','cancelled','failed') LIMIT 1`);
  for (const candidate of candidates) {
    for (let current = candidate; current !== path.dirname(current); current = path.dirname(current)) {
      if (path.basename(current).startsWith('.media-delete-') && stagedMedia.get(current)) {
        throw Object.assign(new Error('This media path belongs to pending cleanup; remaining files are protected.'), { statusCode: 409 });
      }
    }
  }
  for (const job of pending(db)) {
    if (typeof job.tombstone === 'string' && path.isAbsolute(job.tombstone) && job.tombstone.includes('.deleting-')
      && candidates.some(candidate => pathContains(job.tombstone, candidate))) {
      throw Object.assign(new Error('This path belongs to pending Task file cleanup; use an active workspace.'), { statusCode: 409 });
    }
  }
}

function setPaused(db, id, paused) {
  return db.transaction(() => {
    const job = loadJob(id);
    if (!job) throw Object.assign(new Error('File cleanup not found'), { statusCode: 404 });
    if (['cleaned', 'aborted'].includes(job.phase)) throw Object.assign(new Error('File cleanup already finished'), { statusCode: 409 });
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(CONTROL_PREFIX + id, JSON.stringify({ paused: Boolean(paused) }));
    job.paused = Boolean(paused);
    job.nextAttemptAt = new Date().toISOString();
    job.lastError = paused ? 'File cleanup paused; remaining files retained' : '';
    db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(job), queueKey(job));
    return job;
  }).immediate();
}

function assertStaged(file, taskId, taskCreatedAt) {
  const job = loadJob(file.cleanupProof?.jobId);
  if (!job || job.taskId !== taskId || job.taskCreatedAt !== taskCreatedAt || job.phase !== 'staged'
    || job.tombstone !== file.tombstone || !validRoot(job)) throw new Error('Prepared Task files changed; deletion retained');
}

module.exports = { prepare, stagePrepared, syncStaged, assertStaged, stage, restore, run, recover, sweep, pending, setPaused,
  assertPathsAvailable, referencePaths, releaseWorker, activeCount, queueRestoration, QUEUE_PREFIX };
