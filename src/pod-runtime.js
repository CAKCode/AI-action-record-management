'use strict';

const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const run = promisify(execFile);
const client = path.join(__dirname, '../bin/pod/client.py');
const engine = path.join(__dirname, '../bin/pod/engine.py');

let engineStatus = { available: false, checkedAt: null };
let pendingProbe = false;
let nextProbe = 0;

function podEngineStatus() {
  if (!process.env.CODEX_SESSION_POD_CONFIG) return null;
  if (!pendingProbe && Date.now() >= nextProbe) {
    pendingProbe = true;
    run('python3', [engine, 'check'], { timeout: 5000 })
      .then(({ stdout }) => { engineStatus = { available: true, checkedAt: new Date().toISOString(),
        ...(stdout.trim() ? JSON.parse(stdout) : {}) }; })
      .catch(() => { engineStatus = { available: false, checkedAt: new Date().toISOString() }; })
      .finally(() => {
        pendingProbe = false;
        nextProbe = Date.now() + (engineStatus.available ? 5000 : 2000);
      });
  }
  return engineStatus;
}

function processRequest(runtime, op, values) {
  return new Promise((resolve, reject) => {
    const child = execFile('python3', [client, '--process-rpc'], { timeout: 6000, killSignal: 'SIGKILL' }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ ...values, runtime, op }));
  });
}

async function recoverReleases() {
  await run('python3', [engine, 'recover-releases'], { timeout: 65000 });
}

async function releaseSessionPod(sessionKey, reservationId) {
  if (process.env.CODEX_SESSION_POD_CONFIG && sessionKey) {
    if (process.env.CODEX_SESSION_POD_BACKEND === 'kubernetes') {
      if (reservationId === undefined) {
        const db = require('./database').getDatabase();
        reservationId = db.transaction(() => require('./kube-slots').beginRelease(db, sessionKey)).immediate();
      }
      if (!reservationId) return;
    }
    await run('python3', [engine, 'release', sessionKey, ...(reservationId ? [reservationId] : [])], { timeout: 60000 });
  }
}

function callHook(operation, data) {
  return JSON.parse(execFileSync('python3', [client, '--hook-rpc'], {
    input: JSON.stringify({ operation, data }), encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
  }));
}

module.exports = { client, podEngineStatus, processRequest, recoverReleases, releaseSessionPod, callHook };
