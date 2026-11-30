'use strict';

const fs = require('node:fs');
const path = require('node:path');
const MAX_SELECTION_BYTES = 8 * 1024 * 1024;

function selectionManifestPath(reportPath) {
  const directory = path.dirname(reportPath);
  const runDirectory = path.dirname(directory);
  // The runner writes this selection audit beside its own report directory.
  if (path.basename(directory) !== 'report' || path.basename(reportPath, '.html') !== path.basename(runDirectory)) return '';
  return path.join(runDirectory, 'selection-markers.json');
}

function selectionManifestSignature(reportPath) {
  const file = selectionManifestPath(reportPath);
  if (!file) return '';
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_SELECTION_BYTES)) return '';
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch { return ''; }
}

function readSelectionTotal(reportPath, cases) {
  const file = selectionManifestPath(reportPath);
  if (!file) return null;
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_SELECTION_BYTES)) return null;
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const length = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (!length) return null;
      offset += length;
    }
    const after = fs.fstatSync(descriptor, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return null;
    const data = JSON.parse(bytes.toString('utf8'));
    if (!Number.isSafeInteger(data.selected_count) || data.selected_count < 0
      || !Array.isArray(data.items) || data.items.length !== data.selected_count) return null;
    const selected = new Set();
    for (const item of data.items) {
      if (typeof item?.nodeid !== 'string' || !item.nodeid || selected.has(item.nodeid)) return null;
      selected.add(item.nodeid);
    }
    if (cases.some(([nodeid]) => !selected.has(nodeid))) return null;
    return data.selected_count;
  } catch { return null; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

module.exports = { selectionManifestSignature, readSelectionTotal };
