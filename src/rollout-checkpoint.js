'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function syncPath(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function digest(file, limit = Infinity) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw Error('Invalid Session rollout');
    const bytes = Math.min(before.size, limit);
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, bytes));
    const hash = crypto.createHash('sha256');
    let offset = 0;
    while (offset < bytes) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, bytes - offset), offset);
      if (!n) throw Error('Session rollout changed during verification');
      hash.update(buf.subarray(0, n));
      offset += n;
    }
    const after = fs.fstatSync(fd);
    if (before.ctimeMs !== after.ctimeMs || before.size !== after.size) throw Error('Session rollout changed during verification');
    return { bytes, hash: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

function same(a, b) {
  return !!a && !!b && a.bytes === b.bytes && a.hash === b.hash;
}

function writeReceipt(file, values) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(values), { flag: 'wx', mode: 0o600 });
    syncPath(tmp);
    fs.renameSync(tmp, file);
    syncPath(path.dirname(file));
  } finally { fs.rmSync(tmp, { force: true }); }
}

// Only newline-terminated JSON objects are committed rollout records. Keep
// byte offsets throughout so split UTF-8 characters and CRLF are handled.
function scanRecords(file, start = 0) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    let end = start, offset = start, parts = [], length = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const buf = Buffer.allocUnsafe(256 * 1024);
    reading: while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      if (!n) break;
      let pos = 0;
      while (pos < n) {
        const lf = buf.subarray(pos, n).indexOf(10);
        const next = lf < 0 ? n : pos + lf;
        length += next - pos;
        if (length > 64 * 1024 * 1024) throw Error('Session rollout record exceeds the validation limit');
        parts.push(Buffer.from(buf.subarray(pos, next)));
        if (lf < 0) break;
        try {
          const record = JSON.parse(decoder.decode(Buffer.concat(parts, length)));
          if (!record || typeof record !== 'object' || Array.isArray(record)) break reading;
        } catch { break reading; }
        end = offset + next + 1;
        pos = next + 1;
        parts = [];
        length = 0;
      }
      offset += n;
    }
    const after = fs.fstatSync(fd);
    if (before.ctimeMs !== after.ctimeMs || before.size !== after.size) throw Error('Session rollout changed during validation');
    if (!end) throw Error('Session rollout contains no complete JSON records');
    return end;
  } finally { fs.closeSync(fd); }
}

function validPrefix(file, current, trustedBytes = 0) {
  const bytes = scanRecords(file, trustedBytes);
  return bytes === current.bytes ? current : digest(file, bytes);
}

function preserve(file, directory, fingerprint) {
  const target = path.join(directory, path.basename(file) + '.conflict-' + fingerprint.hash);
  if (!fs.existsSync(target)) copyVerified(file, target, fingerprint);
}

function publish(from, to, saved, current) {
  copyVerified(from, to, current, tmp => {
    if (saved && current.bytes >= saved.bytes && !same(digest(tmp, saved.bytes), saved)) {
      throw Error('Session rollout diverged during checkpoint');
    }
    if (saved) writeReceipt(to + '.sha256', [saved, current]);
  });
  writeReceipt(to + '.sha256', [current]);
}

function checkedBackup(file) {
  const receipt = file + '.sha256';
  const actual = digest(file);
  let accepted;
  try { accepted = JSON.parse(fs.readFileSync(receipt, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Establish a baseline from the retained copy on upgrading older Tasks.
    writeReceipt(receipt, [actual]);
    return actual;
  }
  if (!Array.isArray(accepted) || !accepted.some(value => same(value, actual))) {
    throw Error('Session history backup checksum mismatch');
  }
  return actual;
}

function copyVerified(from, to, expected, beforePublish) {
  const tmp = to + '.' + crypto.randomUUID() + '.tmp';
  try {
    if (fs.statSync(from).size === expected.bytes) {
      fs.copyFileSync(from, tmp, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
    } else {
      const source = fs.openSync(from, fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY);
      try {
        const dest = fs.openSync(tmp, 'wx', 0o600);
        try {
          const buf = Buffer.allocUnsafe(256 * 1024);
          let offset = 0;
          while (offset < expected.bytes) {
            const n = fs.readSync(source, buf, 0, Math.min(buf.length, expected.bytes-offset), offset);
            if (!n) throw Error('Session rollout truncated during checkpoint');
            for (let written = 0; written < n;) written += fs.writeSync(dest, buf, written, n-written);
            offset += n;
          }
        } finally { fs.closeSync(dest); }
      } finally { fs.closeSync(source); }
    }
    fs.chmodSync(tmp, 0o600);
    if (!same(digest(tmp), expected)) throw Error('Session rollout changed during checkpoint');
    syncPath(tmp);
    beforePublish?.(tmp);
    fs.renameSync(tmp, to);
    syncPath(path.dirname(to));
  } finally { fs.rmSync(tmp, { force: true }); }
}

function syncRollout(from, to, restoring, targetStat) {
  const backup = restoring ? from : to;
  let saved = restoring || targetStat ? checkedBackup(backup) : null;
  if (saved) {
    // Upgrade checkpoints accepted by older versions with a torn last record.
    const valid = validPrefix(backup, saved);
    if (!same(valid, saved)) {
      preserve(backup, path.dirname(backup), saved);
      publish(backup, backup, saved, valid);
      saved = valid;
    }
  }
  if (!restoring && !targetStat && fs.existsSync(to + '.sha256')) throw Error('Retained Session rollout is missing');
  if (restoring && !targetStat) return copyVerified(from, to, saved);
  const live = restoring ? to : from;
  const current = digest(live);
  const linked = targetStat && fs.statSync(from).dev === targetStat.dev && fs.statSync(from).ino === targetStat.ino;
  if (same(saved, current) && !linked) return;
  if (saved && !same(digest(live, saved.bytes), saved)) {
    if (!restoring) throw Error('Session history diverged from its verified backup');
    preserve(live, path.dirname(live), current);
    return copyVerified(backup, live, saved);
  }
  const valid = validPrefix(live, current, saved?.bytes || 0);
  if (!same(valid, current)) preserve(live, path.dirname(backup), current);
  if (restoring) {
    if (linked || !same(valid, current)) copyVerified(live, live, valid);
  } else if (!same(valid, saved) || linked) {
    publish(live, backup, saved, valid);
  }
}

module.exports = { syncRollout };
