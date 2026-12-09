'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = fs.realpathSync(process.env.PLATFORM_E2E_ROOT);
const publicRoot = fs.realpathSync(process.env.PLATFORM_E2E_PUBLIC_ROOT);
if (!path.basename(root).startsWith('codex-platform-e2e-') || path.relative(root, publicRoot) !== 'public') {
  throw new Error('E2E static files must stay in the isolated test root');
}
require('../../src/paths').PUBLIC_DIR = publicRoot;

// Deterministic slow I/O at the real filesystem/SQLite boundary. Gates exist
// only while the corresponding responsiveness test runs in this private root.
const readdir = fs.readdirSync;
fs.readdirSync = function(directory, ...args) {
  if (String(directory) === path.join(root, 'data/sessions/e2e-slow-scan') && fs.existsSync(path.join(root, 'slow-inventory'))) {
    fs.writeFileSync(path.join(root, 'inventory-started'), 'started');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
  return readdir.call(this, directory, ...args);
};
const Database = require('better-sqlite3');
const pragma = Database.prototype.pragma;
Database.prototype.pragma = function(source, ...args) {
  if (source === 'quick_check' && fs.existsSync(path.join(root, 'slow-health'))) {
    fs.writeFileSync(path.join(root, 'health-started'), 'started');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
  return pragma.call(this, source, ...args);
};
