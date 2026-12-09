'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

if (!isMainThread && require.main === module) {
  const { listBridgeSessionRecords } = require('./bridge-runtime-cleanup');
  const { measureTaskStorage } = require('./task-storage');
  try {
    const records = listBridgeSessionRecords();
    const measurements = workerData.map(task => ({
      taskId: task.taskId, taskCreatedAt: task.taskCreatedAt,
      storage: measureTaskStorage(task.sessionRoot, task.snapshotRoot, task.workspaceRoot),
    }));
    parentPort.postMessage({ records, measurements, scannedAt: new Date().toISOString() });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
} else {
  module.exports = function scanRuntimeStorage(tasks) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(__filename, { workerData: tasks });
      let replied = false;
      let timeoutError;
      const timeout = setTimeout(() => {
        timeoutError = new Error('Runtime storage inventory timed out');
        void worker.terminate().catch(reject);
      }, 2 * 60 * 1000);
      worker.once('message', message => {
        replied = true;
        clearTimeout(timeout);
        if (message.error) reject(new Error(message.error));
        else resolve(message);
      });
      worker.once('error', error => { clearTimeout(timeout); reject(error); });
      worker.once('exit', code => {
        clearTimeout(timeout);
        if (!replied) reject(timeoutError || new Error(`Runtime storage inventory exited (${code})`));
      });
    });
  };
}
