require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('slow media deletion yields to authentication and unrelated Task writes', async () => {
  const root = fs.mkdtempSync('/tmp/task-media-responsive-');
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
  const task = store.saveSession('slow-media', { name: 'Media fixture', objective: 'Delete cached media', workingDir: workspace });
  const other = store.saveSession('concurrent-media-write', { name: 'Other Task', objective: 'Keep writes available', workingDir: workspace });
  const directory = path.join(root, 'data/sessions', task.id, 'skill-report-artifacts/.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < 6; index++) {
    fs.writeFileSync(path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`), 'video', { mode: 0o600 });
  }
  const preview = store.previewTaskMediaCleanup(task.id, { expectedTaskCreatedAt: task.createdAt });
  const marker = path.join(root, 'deletion-started');
  const preload = path.join(root, 'slow-media.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs'), path = require('node:path');
    const unlink = fs.unlinkSync;
    fs.unlinkSync = function(file, ...args) {
      if (path.basename(String(file)).startsWith('.media-delete-')) {
        fs.writeFileSync(${JSON.stringify(marker)}, 'deleting');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
      return unlink.call(this, file, ...args);
    };
  `);
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--require', preload, path.resolve(__dirname, '../server.js')], {
    stdio: 'ignore', env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1',
      BRIDGE_RUNNER: '/bin/true', CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
    },
  });
  const origin = `http://127.0.0.1:${port}`;
  let deletion;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      try { ready = (await fetch(origin + '/api/auth/session')).ok; } catch {}
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(ready, true, '隔离服务器应先就绪');
    deletion = fetch(origin + `/api/sessions/${task.id}/test-media`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-Task-Created-At': task.createdAt },
      body: JSON.stringify({ scope: 'task', token: preview.token }),
    });
    for (let attempt = 0; attempt < 200 && !fs.existsSync(marker); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(marker), true, '确认删除已进入慢盘操作后检查并发请求');
    assert.equal((await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(800) })).status, 200,
      '媒体删除不能拖住认证及页面请求');
    const updated = await fetch(origin + `/api/sessions/${other.id}`, {
      method: 'PUT', signal: AbortSignal.timeout(800), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Updated during media cleanup' }),
    });
    assert.equal(updated.status, 200, '每个媒体删除后应释放事务并允许其他任务写入');
    const response = await deletion;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).deletedFiles, 6, '独立后台执行后仍应完成旧接口的原清理');
  } finally {
    if (deletion) await deletion.catch(() => {});
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    closeDatabase();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
