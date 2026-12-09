'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

function inspectDatabaseIntegrity(db) {
  const quickCheck = db.pragma('quick_check', { simple: true });
  const foreignKeyViolations = db.pragma('foreign_key_check').length;
  return {
    ok: quickCheck === 'ok' && foreignKeyViolations === 0,
    quickCheck, foreignKeyViolations, checkedAt: new Date().toISOString(), cached: false,
  };
}

if (!isMainThread && require.main === module) {
  const Database = require('better-sqlite3');
  let db;
  try {
    db = new Database(workerData, { readonly: true, fileMustExist: true, timeout: 1000 });
    db.pragma('query_only = ON');
    const result = db.transaction(() => inspectDatabaseIntegrity(db)).deferred();
    parentPort.postMessage({ result });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  } finally { db?.close(); }
} else {
  function checkDatabaseIntegrityInWorker(file) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(__filename, { workerData: file });
      let replied = false;
      let timeoutError;
      const timeout = setTimeout(() => {
        timeoutError = new Error('Database integrity check timed out');
        void worker.terminate().catch(reject);
      }, 2 * 60 * 1000);
      worker.once('message', message => {
        replied = true;
        clearTimeout(timeout);
        if (message.error) reject(new Error(message.error));
        else resolve(message.result);
      });
      worker.once('error', error => { clearTimeout(timeout); reject(error); });
      worker.once('exit', code => {
        clearTimeout(timeout);
        if (!replied) reject(timeoutError || new Error(`Database integrity check exited (${code})`));
      });
    });
  }
  module.exports = { inspectDatabaseIntegrity, checkDatabaseIntegrityInWorker };
}
