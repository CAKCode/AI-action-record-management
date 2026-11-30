'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { syncManagedDirectory } = require('./managed-storage');

const RECORD_BYTES = 80;
const BLOCK_ENTRIES = 128;
const MAX_BLOCK_BYTES = 4 * 1024 * 1024;
const EMPTY_HASH = Buffer.alloc(32);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest();
const indexPath = directory => path.join(directory, 'blocks.idx');

function readExact(fd, length, position) {
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(fd, bytes, offset, length - offset, position + offset);
    if (!read) throw new Error('Cleanup manifest index is incomplete');
    offset += read;
  }
  return bytes;
}

function openRegular(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  if (!fs.fstatSync(fd).isFile()) { fs.closeSync(fd); throw new Error('Cleanup manifest is not a regular file'); }
  return fd;
}

function createIndex(directory, expectedHash) {
  const manifest = openRegular(path.join(directory, 'files.ndjson'));
  const temporary = indexPath(directory) + '.tmp-' + crypto.randomUUID();
  let index;
  try {
    index = fs.openSync(temporary, 'wx+', 0o600);
    const fullHash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let pending = Buffer.alloc(0), block = [], blockBytes = 0, blockCount = 0, start = 0, records = 0, entries = 0;
    const flush = () => {
      if (!blockCount) return;
      const bytes = Buffer.concat(block, blockBytes);
      const record = Buffer.alloc(RECORD_BYTES);
      record.writeBigUInt64BE(BigInt(start), 0);
      record.writeUInt32BE(bytes.length, 8); record.writeUInt32BE(blockCount, 12);
      hash(bytes).copy(record, 16);
      fs.writeFileSync(index, record);
      start += bytes.length; records++; entries += blockCount;
      block = []; blockBytes = 0; blockCount = 0;
    };
    let read;
    while ((read = fs.readSync(manifest, buffer, 0, buffer.length, null))) {
      const bytes = buffer.subarray(0, read); fullHash.update(bytes);
      pending = Buffer.concat([pending, bytes]);
      let newline;
      while ((newline = pending.indexOf(10)) >= 0) {
        const line = Buffer.from(pending.subarray(0, newline + 1));
        pending = pending.subarray(newline + 1);
        if (line.length > MAX_BLOCK_BYTES) throw new Error('Cleanup manifest entry is too large');
        if (blockBytes + line.length > MAX_BLOCK_BYTES) flush();
        block.push(line); blockBytes += line.length; blockCount++;
        if (blockCount === BLOCK_ENTRIES) flush();
      }
      if (pending.length > MAX_BLOCK_BYTES) throw new Error('Cleanup manifest entry is too large');
    }
    if (pending.length || fullHash.digest('hex') !== expectedHash) throw new Error('Task cleanup manifest changed');
    flush();
    let next = EMPTY_HASH;
    // Each authenticated record points to the hash of the following record.
    // A saved cursor can validate its next block without reading prior blocks.
    for (let offset = (records - 1) * RECORD_BYTES; offset >= 0; offset -= RECORD_BYTES) {
      const record = readExact(index, RECORD_BYTES, offset);
      next.copy(record, 48); fs.writeSync(index, record, 0, record.length, offset);
      next = hash(record);
    }
    fs.fsyncSync(index); fs.closeSync(index); index = null;
    fs.renameSync(temporary, indexPath(directory)); syncManagedDirectory(directory);
    return { manifestIndexHash: next.toString('hex'), entries };
  } finally {
    fs.closeSync(manifest); if (index != null) fs.closeSync(index);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function recordAt(fd, cursor) {
  if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset % RECORD_BYTES) throw new Error('Invalid cleanup manifest cursor');
  const record = readExact(fd, RECORD_BYTES, cursor.offset);
  if (hash(record).toString('hex') !== cursor.hash) throw new Error('Cleanup manifest index changed');
  const start = Number(record.readBigUInt64BE(0)), length = record.readUInt32BE(8), count = record.readUInt32BE(12);
  if (!Number.isSafeInteger(start) || !length || length > MAX_BLOCK_BYTES || !count || count > BLOCK_ENTRIES) throw new Error('Invalid cleanup manifest block');
  const nextHash = record.subarray(48);
  return { start, length, count, dataHash: record.subarray(16, 48).toString('hex'),
    next: nextHash.equals(EMPTY_HASH) ? { done: true } : { offset: cursor.offset + RECORD_BYTES, hash: nextHash.toString('hex'), row: 0 } };
}

function cursorAfter(directory, headHash, processed) {
  const fd = openRegular(indexPath(directory));
  let cursor = { offset: 0, hash: headHash, row: 0 };
  try {
    while (true) {
      const record = recordAt(fd, cursor);
      if (processed < record.count) return { ...cursor, row: processed };
      processed -= record.count; cursor = record.next;
      if (cursor.done) {
        if (processed) throw new Error('Cleanup progress exceeds manifest size');
        return cursor;
      }
    }
  } finally { fs.closeSync(fd); }
}

function * entriesFrom(directory, job) {
  const manifest = openRegular(path.join(directory, 'files.ndjson'));
  let index;
  try {
    index = openRegular(indexPath(directory));
    let cursor = job.manifestCursor || { offset: 0, hash: job.manifestIndexHash, row: 0 };
    while (!cursor.done) {
      const record = recordAt(index, cursor);
      const bytes = readExact(manifest, record.length, record.start);
      if (hash(bytes).toString('hex') !== record.dataHash) throw new Error('Task cleanup manifest block changed');
      const lines = bytes.toString('utf8').split('\n');
      if (lines.pop() !== '' || lines.length !== record.count || !Number.isSafeInteger(cursor.row)
        || cursor.row < 0 || cursor.row >= record.count) throw new Error('Invalid cleanup manifest block entries');
      for (let row = cursor.row; row < lines.length; row++) {
        const nextCursor = row + 1 === lines.length ? record.next : { ...cursor, row: row + 1 };
        yield { entry: JSON.parse(lines[row]), nextCursor };
      }
      cursor = record.next;
    }
  } finally { fs.closeSync(manifest); if (index != null) fs.closeSync(index); }
}

module.exports = { createIndex, cursorAfter, entriesFrom };
