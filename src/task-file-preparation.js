'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const crypto = require('node:crypto');

if (!isMainThread && require.main === module) {
  const cleanup = require('./task-file-cleanup');
  const { method, values, owner } = Array.isArray(workerData) ? { method: 'prepare', values: workerData } : workerData;
  try {
    if (method === 'prepare') parentPort.postMessage({ jobs: values.map(value => cleanup.prepare(value)) });
    else if (method === 'sync') {
      const database = require('./database').getDatabase({ migrate: false });
      for (const value of values) cleanup.syncStaged(database, value);
      parentPort.postMessage({ jobs: [] });
    } else if (method === 'sweep' || method === 'discard') {
      const store = require('./store');
      store.initializeStorageWorker();
      store.processTaskFileCleanups({ owner, ...(method === 'discard' ? { files: values } : {}) });
      parentPort.postMessage({ jobs: [] });
    } else throw new Error('Unknown Task file operation');
  } catch (error) { parentPort.postMessage({ error: error.message, statusCode: error.statusCode, code: error.code }); }
  finally { require('./database').closeDatabase(); }
} else {
  function run(method, values = []) {
    if (method !== 'sweep' && !values.length) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      const owner = crypto.randomUUID();
      const worker = new Worker(__filename, { workerData: { method, values, owner } });
      let reply, failure;
      const timeout = setTimeout(() => {
        failure = new Error('Task file operation timed out; files retained');
        void worker.terminate();
      }, 10 * 60 * 1000);
      worker.once('message', message => { reply = message; });
      worker.once('error', error => { failure = error; });
      worker.once('exit', code => {
        clearTimeout(timeout);
        try { require('./task-file-cleanup').releaseWorker(require('./database').getDatabase(), owner); }
        catch (error) { failure ||= error; }
        if (failure) reject(failure);
        else if (reply?.error) reject(Object.assign(new Error(reply.error), { statusCode: reply.statusCode, code: reply.code }));
        else if (!reply || code !== 0) reject(new Error(`Task file operation exited (${code})`));
        else resolve(reply.jobs);
      });
    });
  }
  module.exports = values => run('prepare', values);
  module.exports.syncStaged = values => run('sync', values);
  module.exports.sweep = () => run('sweep');
  module.exports.discard = values => run('discard', values);
}
