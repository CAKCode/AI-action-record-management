'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const crypto = require('node:crypto');
const { inspectProcess } = require('./process-identity');

if (!isMainThread && require.main === module) {
  const store = require('./store');
  const { closeDatabase } = require('./database');
  store.initializeTaskMediaWorker();
  let stopping = false, busy = false, pressure = 0;
  const owner = workerData.owner, processIdentity = inspectProcess(process.pid);
  async function tick() {
    if (busy || stopping) return;
    busy = true;
    try {
      const id = store.taskMediaJobs.claim(owner, processIdentity);
      if (id) await store.taskMediaJobs.run(id, owner, { stopping: () => stopping, pressure: () => pressure });
    } catch (error) { parentPort.postMessage({ type: 'error', message: error.message }); }
    finally {
      busy = false;
      if (stopping) { closeDatabase(); parentPort.close(); }
    }
  }
  parentPort.on('message', message => {
    if (message.type === 'pressure') { pressure = message.delayMs; return; }
    if (message.type === 'stop') {
      stopping = true;
      clearInterval(timer);
      if (!busy) { closeDatabase(); parentPort.close(); }
    } else if (message.type === 'request') {
      try {
        if (Date.now() > message.deadline) throw Object.assign(new Error('Media preview request expired; retry shortly'), { statusCode: 503 });
        const value = message.method === 'selected' ? store.deleteTaskMediaFiles(message.taskId, message.selection, message.context)
          : message.method === 'list' ? store.listTaskMediaFiles(message.taskId, message.context)
          : store.previewTaskMediaCleanup(message.taskId, message.context);
        if (message.method === 'preview') store.taskMediaJobs.rememberPreview(message.taskId, message.context, value);
        parentPort.postMessage({ type: 'reply', id: message.id, value });
      } catch (error) { parentPort.postMessage({ type: 'reply', id: message.id, error: error.message, statusCode: error.statusCode || 500 }); }
    } else void tick();
  });
  const timer = setInterval(tick, 250);
  void tick();
} else {
  function createTaskMediaRunner({ jobs, onError = () => {} }) {
    let worker = null, owner = '', stopping = false, sequence = 0;
    const pending = new Map();
    const timers = new Set();
    function start() {
      if (stopping) throw Object.assign(new Error('Media service is shutting down'), { statusCode: 503 });
      if (worker) return worker;
      owner = crypto.randomUUID();
      const currentOwner = owner;
      const child = worker = new Worker(__filename, { workerData: { owner } });
      child.on('message', message => {
        if (message.type === 'reply') {
          const request = pending.get(message.id);
          if (!request) return;
          clearTimeout(request.timer);
          pending.delete(message.id);
          message.error ? request.reject(Object.assign(new Error(message.error), { statusCode: message.statusCode })) : request.resolve(message.value);
        } else if (message.type === 'error') onError(new Error(message.message));
      });
      child.on('error', onError);
      child.on('exit', () => {
        if (worker !== child) return;
        worker = null;
        try { jobs.releaseWorker(currentOwner); } catch (error) { onError(error); }
        for (const request of pending.values()) { clearTimeout(request.timer); request.reject(Object.assign(new Error('Media worker restarted; retry the preview'), { statusCode: 503 })); }
        pending.clear();
        if (!stopping) {
          const timer = setTimeout(() => { timers.delete(timer); start(); }, 1000);
          timers.add(timer);
        }
      });
      return child;
    }
    function request(method, taskId, context, selection) {
      if (stopping) return Promise.reject(Object.assign(new Error('Media service is shutting down'), { statusCode: 503 }));
      if (method === 'preview') {
        const active = jobs.active(taskId, context);
        if (active) return Promise.resolve({ scope: 'task', token: '', canDelete: false, cleaning: true, job: active,
          fileCount: active.totalFiles - active.deletedFiles, deletedFiles: active.deletedFiles,
          protectedFileCount: active.protectedFileCount, bytes: active.remainingBytes, reclaimableBytes: active.remainingBytes });
      }
      if (pending.size >= 4) return Promise.reject(Object.assign(new Error('Media previews are busy; retry shortly'), { statusCode: 429 }));
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error('Media preview timed out; retry shortly'), { statusCode: 503 })); }, 30000);
        pending.set(id, { resolve, reject, timer });
        try { start().postMessage({ type: 'request', method, id, taskId, context, selection, deadline: Date.now() + 30000 }); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    }
    let lastProbe = Date.now();
    const pressureTimer = setInterval(() => {
      const timestamp = Date.now(), delay = Math.max(0, timestamp - lastProbe - 500);
      lastProbe = timestamp;
      worker?.postMessage({ type: 'pressure', delayMs: delay > 100 ? Math.min(250, delay) : 0 });
    }, 500);
    pressureTimer.unref();
    async function shutdown() {
      stopping = true;
      clearInterval(pressureTimer);
      for (const timer of timers) clearTimeout(timer);
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(Object.assign(new Error('Media service is shutting down'), { statusCode: 503 }));
      }
      pending.clear();
      const current = worker;
      if (!current) return;
      current.postMessage({ type: 'stop' });
      let timer;
      await Promise.race([
        new Promise(resolve => current.once('exit', resolve)),
        new Promise(resolve => { timer = setTimeout(() => { void current.terminate().catch(onError).finally(resolve); }, 3000); }),
      ]);
      clearTimeout(timer);
    }
    return { start, preview: (taskId, context) => request('preview', taskId, context),
      list: (taskId, context) => request('list', taskId, context),
      selected: (taskId, selection, context) => request('selected', taskId, context, selection),
      wake: () => start().postMessage({ type: 'wake' }), shutdown };
  }
  module.exports = { createTaskMediaRunner };
}
