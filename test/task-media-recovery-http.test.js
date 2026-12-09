require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('accepted media jobs pause, survive a Web crash and resume without deleting twice', async () => {
  const root = fs.mkdtempSync('/tmp/task-media-http-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  Object.assign(process.env, {
    CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
    SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
    BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
  });
  const store = require('../src/store');
  const { closeDatabase } = require('../src/database');
  const task = store.saveSession('recoverable-media', { name: 'Recoverable media', objective: 'Resume accepted deletion', workingDir: workspace });
  const directory = path.join(root, 'data/sessions', task.id, 'skill-report-artifacts/.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < 8; index++) fs.writeFileSync(path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`), 'media', { mode: 0o600 });
  const token = store.previewTaskMediaCleanup(task.id, { expectedTaskCreatedAt: task.createdAt }).token;
  const gate = path.join(root, 'hold-deletion'), marker = path.join(root, 'staged-file');
  const threadGate = path.join(root, 'crash-worker-once'), threadMarker = path.join(root, 'worker-exited');
  const preload = path.join(root, 'media-crash-gate.cjs');
  fs.writeFileSync(preload, `
    const fs=require('node:fs'),path=require('node:path'),unlink=fs.unlinkSync;
    fs.unlinkSync=function(file,...args){
      if(path.basename(String(file)).startsWith('.media-delete-')){
        if(fs.existsSync(${JSON.stringify(threadGate)})){
          unlink(${JSON.stringify(threadGate)});
          unlink(file);
          fs.writeFileSync(${JSON.stringify(threadMarker)},'exiting worker after unlink');
          process.exit(71);
        }
        if(fs.existsSync(${JSON.stringify(gate)})){
          fs.writeFileSync(${JSON.stringify(marker)},String(file));
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2000);
        }else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
      }
      return unlink.call(this,file,...args);
    };
  `);
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`, endpoint = `${origin}/api/sessions/${task.id}/test-media`;
  const headers = { 'Content-Type': 'application/json', 'X-Task-Created-At': task.createdAt, 'X-Task-Generation': task.generationId };
  let child, logs = '';
  async function start() {
    child = spawn(process.execPath, ['--require', preload, path.resolve(__dirname, '../server.js')], { stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1',
      BRIDGE_RUNNER: '/bin/true', CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
    } });
    child.stderr.on('data', chunk => { logs += chunk; });
    child.stdout.on('data', chunk => { logs += chunk; });
    for (let attempt = 0; attempt < 200; attempt++) {
      try { if ((await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(500) })).ok) return; } catch {}
      if (child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Isolated media server did not start: ' + logs.slice(-2000));
  }
  async function poll(read, predicate) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const value = await read();
      if (predicate(value)) return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Media job did not reach its expected state: ' + logs.slice(-2000));
  }
  async function stop(signal = 'SIGTERM') {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill(signal);
    await exited;
  }
  try {
    await start();
    const response = await fetch(endpoint, { method: 'DELETE', headers: { ...headers, Prefer: 'respond-async', 'Idempotency-Key': 'recoverable-confirmation' },
      body: JSON.stringify({ scope: 'task', token }) });
    assert.equal(response.status, 202, '后台受理应立即返回');
    const { job } = await response.json();
    const status = async () => {
      const response = await fetch(`${endpoint}/jobs/${job.id}`, { headers });
      const payload = await response.json();
      assert.equal(response.status, 200, JSON.stringify(payload));
      return payload.job;
    };
    const duplicate = await fetch(endpoint, { method: 'DELETE', headers: { ...headers, Prefer: 'respond-async', 'Idempotency-Key': 'recoverable-confirmation' },
      body: JSON.stringify({ scope: 'task', token }) });
    assert.equal((await duplicate.json()).job.id, job.id, '重复请求只能关联原作业');
    await fetch(`${endpoint}/jobs/${job.id}/pause`, { method: 'POST', headers });
    await poll(status, value => value.status === 'paused');
    fs.writeFileSync(gate, 'block next unlink');
    await fetch(`${endpoint}/jobs/${job.id}/resume`, { method: 'POST', headers });
    await poll(async () => fs.existsSync(marker), Boolean);
    await stop('SIGKILL');
    fs.unlinkSync(gate);
    // 真实 Web 进程退出会杀死其线程；重启后只处理原清单的未完成项。
    await start();
    const completed = await poll(status, value => value.status === 'completed');
    assert.equal(completed.deletedFiles, 8);
    assert.equal(completed.failedFiles, 0);
    assert.equal(fs.readdirSync(directory).length, 0, '已暂存的文件也应完成恢复清理');
    assert.equal((await fetch(`${endpoint}/jobs/${job.id}`, { headers: { ...headers, 'X-Task-Created-At': '2000-01-01T00:00:00.000Z' } })).status, 409);
    assert.equal((await fetch(origin + '/api/auth/session')).status, 200);
    // 仅清理线程退出时，Web 必须继续服务并自动恢复原作业。
    for (let index = 40; index < 43; index++) fs.writeFileSync(path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`), 'media', { mode: 0o600 });
    const nextPreview = await (await fetch(endpoint + '?scope=task', { headers })).json();
    fs.writeFileSync(threadGate, 'exit only the media worker');
    const mainPid = child.pid;
    const next = await (await fetch(endpoint, { method: 'DELETE',
      headers: { ...headers, Prefer: 'respond-async', 'Idempotency-Key': 'thread-crash-confirmation' },
      body: JSON.stringify({ scope: 'task', token: nextPreview.token }) })).json();
    await poll(async () => fs.existsSync(threadMarker), Boolean);
    assert.equal((await fetch(origin + '/api/auth/session')).status, 200);
    const recovered = await poll(async () => (await (await fetch(`${endpoint}/jobs/${next.job.id}`, { headers })).json()).job,
      value => value.status === 'completed');
    assert.equal(child.pid, mainPid);
    assert.equal(recovered.deletedFiles, 3);
    assert.equal(recovered.failedFiles, 0);
    assert.equal(fs.readdirSync(directory).length, 0);
  } finally {
    await stop();
    closeDatabase();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
