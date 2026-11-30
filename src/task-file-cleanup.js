'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, SESSIONS_DIR, SKILL_SNAPSHOTS_DIR, TASK_SESSION_ROOT, TASK_WORKSPACE_ROOTS } = require('./paths');
const { ensureManagedDirectory, pathEntryExists, readManagedFile, syncManagedDirectory } = require('./managed-storage');
const { pathContains } = require('./workspaces');
const manifest = require('./task-cleanup-manifest');

const QUEUE_PREFIX = 'staged-file-cleanup:';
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
  // This journal must survive rollback of the surrounding Task transaction.
  writePrivateJson(jobFile(job.id), job);
  db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(queueKey(job), JSON.stringify(job));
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


function stage(db, value) {
  const id = crypto.randomUUID();
  ensureManagedDirectory(JOURNAL_ROOT, { recursive: true });
  ensureManagedDirectory(jobDirectory(id));
  const job = { format: 1, id, taskId: value.taskId, taskCreatedAt: value.taskCreatedAt,
    target: value.target, tombstone: `${value.target}.deleting-${digest(`${value.taskId}\0${value.taskCreatedAt}`).slice(0, 16)}-${id}`,
    root: stamp(value.target), parentIdentity: stamp(path.dirname(value.target)).identity,
    approvedTasks: value.approvedTasks || [], ...writeManifest(id, value.target),
    phase: 'prepared', processedEntries: 0, deletedFiles: 0, reclaimedBytes: 0,
    queuedAt: new Date().toISOString(), lastError: '' };
  saveJob(db, job);
  const before = stamp(job.target);
  if (before.identity !== job.root.identity || before.kind !== job.root.kind
    || before.kind !== 'directory' && ['size', 'mtime', 'ctime'].some(key => before[key] !== job.root[key])
    || stamp(path.dirname(job.target)).identity !== job.parentIdentity) throw new Error('Task files changed before staging');
  try {
    fs.renameSync(job.target, job.tombstone);
    syncManagedDirectory(path.dirname(job.target));
    const after = stamp(job.tombstone);
    if (after.identity !== job.root.identity || after.kind !== 'directory'
      && ['size', 'mtime'].some(key => after[key] !== job.root[key])) throw new Error('Task file changed while staging');
    // rename changes ctime, but must not bless concurrent content changes.
    job.root.ctime = after.ctime;
    job.phase = 'staged';
    saveJob(db, job);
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
}

function restore(db, files, reader, maintenanceOwner = '') {
  for (const file of [...files].reverse()) {
    const id = file.cleanupProof?.jobId;
    if (!id) continue;
    db.transaction(() => {
      const job = loadJob(id);
      if (!job) return;
      if (maintenanceHeldByOther(db, maintenanceOwner)) { saveJob(db, job); return; }
      if (!pathEntryExists(job.tombstone)) { finish(db, job, 'aborted'); return; }
      if (!validRoot(job) || pathEntryExists(job.target) || reader(job, true)) {
        job.lastError = 'Task cleanup restore is blocked by changed files or references'; saveJob(db, job); return;
      }
      fs.renameSync(job.tombstone, job.target);
      syncManagedDirectory(path.dirname(job.target));
      finish(db, job, 'aborted');
    }).immediate();
  }
}

function run(db, file, reader, limit = BATCH_SIZE, maintenanceOwner = '') {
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
    return;
  }
  try {
    db.transaction(() => {
      job = loadJob(job.id);
      if (['cleaned', 'aborted'].includes(job.phase)) { db.prepare('DELETE FROM metadata WHERE key=?').run(queueKey(job)); return; }
      if (maintenanceHeldByOther(db, maintenanceOwner)) return;
      const current = db.prepare('SELECT created_at FROM tasks WHERE id=?').get(job.taskId);
      if (current?.created_at === job.taskCreatedAt) {
        restore(db, [{ cleanupProof: { jobId: job.id } }], reader, maintenanceOwner);
        return;
      }
      if (!pathEntryExists(job.tombstone)) { finish(db, job, 'cleaned'); return; }
      if (!validRoot(job)) throw new Error('Task cleanup directory identity changed; files retained');
      let referenceVersion = -1;
      const checkReferences = () => {
        const version = db.prepare('SELECT total_changes() n').get().n;
        if (version === referenceVersion) return;
        const reference = reader(job, false);
        if (reference) throw new Error(`Task cleanup is referenced by Task ${reference}; files retained`);
        referenceVersion = version;
      };
      if (!job.manifestIndexHash) {
        const indexed = manifest.createIndex(jobDirectory(job.id), job.manifestHash);
        if (indexed.entries !== job.entries) throw new Error('Cleanup manifest entry count changed');
        job.manifestIndexHash = indexed.manifestIndexHash;
        job.manifestCursor = manifest.cursorAfter(jobDirectory(job.id), job.manifestIndexHash, job.processedEntries);
        saveJob(db, job);
      }
      let processed = 0;
      for (const { entry, nextCursor } of manifest.entriesFrom(jobDirectory(job.id), job)) {
        checkReferences();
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
          if (actual.kind === 'directory') fs.rmdirSync(target);
          else {
            fs.unlinkSync(target);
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
    }).immediate();
  } catch (error) {
    try { syncParents(); } catch (syncError) { error = syncError; }
    db.transaction(() => {
      const latest = loadJob(job.id);
      if (!latest || ['cleaned', 'aborted'].includes(latest.phase)) return;
      if (latest.processedEntries > job.processedEntries) job = latest;
      job.lastError = error.message;
      job.nextAttemptAt = new Date(Date.now() + 30000).toISOString();
      saveJob(db, job);
    }).immediate();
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
    if (['cleaned', 'aborted'].includes(job.phase)) {
      db.prepare('DELETE FROM metadata WHERE key=?').run(queueKey(job));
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
      job = loadJob(directory.name);
      if (['cleaned', 'aborted'].includes(job.phase)) { db.prepare('DELETE FROM metadata WHERE key=?').run(queueKey(job)); return; }
      const current = db.prepare('SELECT created_at FROM tasks WHERE id=?').get(job.taskId);
      if (current?.created_at === job.taskCreatedAt) restore(db, [{ cleanupProof: { jobId: job.id } }], reader);
      else { job.phase = 'committed'; saveJob(db, job); }
    }).immediate();
  }
}

function pending(db) {
  return db.prepare('SELECT key,value FROM metadata WHERE key LIKE ?').all(QUEUE_PREFIX + '%')
    .map(row => {
      try {
        const value = JSON.parse(row.value);
        return { ...value, key: row.key, lastError: value.lastError || (!value.id ? 'Legacy cleanup record has no durable manifest; files retained' : '') };
      } catch { return { key: row.key, lastError: 'Invalid cleanup record; files retained' }; }
    });
}

function sweep(db, reader, options = {}) {
  const due = pending(db).filter(job => job.id && (options.force || !(job.nextAttemptAt > new Date().toISOString())));
  due.sort((left, right) => String(left.nextAttemptAt || left.queuedAt || '').localeCompare(String(right.nextAttemptAt || right.queuedAt || '')));
  for (const job of due.slice(0, options.jobs || 4)) {
    run(db, job, reader, options.entries || BATCH_SIZE, options.maintenanceOwner || '');
  }
}

function assertPathsAvailable(db, values) {
  const candidates = values.filter(value => typeof value === 'string' && value).flatMap(referencePaths);
  for (const job of pending(db)) {
    if (typeof job.tombstone === 'string' && path.isAbsolute(job.tombstone) && job.tombstone.includes('.deleting-')
      && candidates.some(candidate => pathContains(job.tombstone, candidate))) {
      throw Object.assign(new Error('This path belongs to pending Task file cleanup; use an active workspace.'), { statusCode: 409 });
    }
  }
}

module.exports = { stage, restore, run, recover, sweep, pending, assertPathsAvailable, referencePaths, QUEUE_PREFIX };
