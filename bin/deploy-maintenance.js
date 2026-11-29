#!/usr/bin/env node
'use strict';

const { randomUUID } = require('crypto');
const { createInterface } = require('readline');
const Database = require('better-sqlite3');
const { DB_FILE } = require('../src/paths');
// This connection uses the installed schema. Normal application initialization
// runs migrations, which must only happen after admission is fenced.
const db = new Database(DB_FILE, { fileMustExist: true, timeout: 5000 });
const store = require('../src/store');
const owner = 'deploy:' + randomUUID();
let held = false;
let timer;
function close() {
  clearInterval(timer);
  try {
    if (held && !store.releasePlatformMaintenance(owner, db)) throw Error('Deployment lease was lost');
  } finally { db.close(); }
}
function renew() {
  if (!store.renewPlatformMaintenance(owner, 90000, db)) throw Error('Deployment lease was lost');
}
try {
  store.acquirePlatformMaintenance('kubernetes_deploy', owner, 90000, db);
  held = true;
  // The backup lock is on shared storage. PIDs belong to the Web namespace.
  const fs = require('fs');
  const { BACKUP_DIR } = require('../src/paths');
  if (fs.existsSync(require('path').join(BACKUP_DIR, '.backup.lock'))) {
    throw Error('A database backup is in progress');
  }
  timer = setInterval(() => { try { renew(); } catch (err) { console.error(err.message); process.exit(1); } }, 15000);
  const input = createInterface({ input: process.stdin });
  input.on('line', () => { renew(); process.stdout.write('held\n'); });
  input.on('close', () => { close(); });
  process.stdout.write('held\n');
} catch (err) {
  close();
  console.error(err.message);
  process.exitCode = 1;
}
