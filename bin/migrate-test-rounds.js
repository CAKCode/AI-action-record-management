#!/usr/bin/env node
'use strict';
process.umask(0o077);
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { getDatabase, closeDatabase } = require('../src/database');
const { DATA_DIR, DB_FILE } = require('../src/paths');
const { acquirePlatformMaintenance, renewPlatformMaintenance, releasePlatformMaintenance, getPlatformMaintenance, appendAuditEvent } = require('../src/store');
const { migrationPlan, applyMigration } = require('../src/test-round-migration');
(async () => {
  const apply = process.argv.slice(2).includes('--apply');
  if (process.argv.slice(2).some(arg => arg !== '--apply')) throw Error('Usage: migrate-test-rounds.js [--apply]');
  const db = getDatabase(); let plans = migrationPlan(db);
  if (!apply) { process.stdout.write(JSON.stringify({ groups: plans.length, tasks: new Set(plans.map(plan => plan.taskId)).size, plans })+'\n'); return; }
  const owner = `test-round-migration:${process.pid}:${crypto.randomUUID()}`;
  acquirePlatformMaintenance('test_round_migration', owner, 120000);
  let leaseLost = false;
  const renewal = setInterval(() => { try { if (!renewPlatformMaintenance(owner,120000)) leaseLost=true; } catch { leaseLost=true; } },30000);
  try {
    plans = migrationPlan(db);
    const directory = path.join(DATA_DIR,'test-round-migration');
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const basename = new Date().toISOString().replace(/[:.]/g,'-');
    const backup = path.join(directory,basename+'.db');
    const snapshot = new Database(DB_FILE,{readonly:true});
    try {
      snapshot.exec('BEGIN'); snapshot.prepare('SELECT COUNT(*) FROM tasks').get();
      await snapshot.backup(backup,{progress:()=>262144});
    } finally { if (snapshot.inTransaction) snapshot.exec('ROLLBACK'); snapshot.close(); }
    fs.chmodSync(backup,0o600);
    if (leaseLost || getPlatformMaintenance()?.owner !== owner) throw Error('Migration maintenance lease was lost during backup');
    fs.writeFileSync(path.join(directory,basename+'.plan.json'),JSON.stringify(plans,null,2),{mode:0o600});
    const result = db.transaction(() => {
      const migrated = applyMigration(db,plans);
      if (db.pragma('foreign_key_check').length) throw Error('Foreign key validation failed after round migration');
      return migrated;
    }).immediate();
    appendAuditEvent({ scope:'runtime',entityType:'platform',entityId:'test-rounds',kind:'test.rounds.migrated',
      actor:'operator:migration',message:'Migrated test execution groups to explicit business rounds.',payload:{...result,backup} });
    process.stdout.write(JSON.stringify({ok:true,...result,backup})+'\n');
  } finally { clearInterval(renewal); if (!releasePlatformMaintenance(owner)) throw Error('Could not release migration maintenance lease'); }
})().catch(error=>{process.stderr.write(error.stack+'\n');process.exitCode=1;}).finally(closeDatabase);
