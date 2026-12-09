require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('slow inventory scanning leaves HTTP responsive and shares concurrent scans', async () => {
  const root = fs.mkdtempSync('/tmp/runtime-inventory-responsive-');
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
  const task = store.saveSession('slow-inventory', { name: 'Inventory fixture', objective: 'Read-only scan', workingDir: workspace });
  const directory = path.join(root, 'data/sessions', task.id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'evidence.log'), 'Task evidence');
  store.updateSession({ ...store.getSession(task.id), status: 'waiting_review' });
  const gate = path.join(root, 'scan-enabled');
  const marker = path.join(root, 'scan-started');
  const preload = path.join(root, 'slow-filesystem.cjs');
  // 在测试文件系统边界注入慢盘，避免依赖机器负载和创建百万个文件。
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const original = fs.readdirSync;
    fs.readdirSync = function(target, ...args) {
      if (String(target) === ${JSON.stringify(directory)} && fs.existsSync(${JSON.stringify(gate)})) {
        fs.appendFileSync(${JSON.stringify(marker)}, 'scan\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      }
      return original.call(this, target, ...args);
    };
  `);
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--require', preload, path.resolve(__dirname, '../server.js')], { stdio: 'ignore', env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1',
    BRIDGE_RUNNER: '/bin/true', CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  } });
  const origin = `http://127.0.0.1:${port}`;
  let scanning;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      try { ready = (await fetch(origin + '/api/auth/session')).ok; } catch {}
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(ready, true, '隔离的测试服务器必须先就绪');
    fs.writeFileSync(gate, 'enabled');
    scanning = fetch(origin + '/api/runtime/bridge-sessions');
    for (let attempt = 0; attempt < 200 && !fs.existsSync(marker); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(marker), true, '确认库存扫描已经进入慢盘读取');
    const response = await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(800) });
    assert.equal(response.status, 200, '扫描期间认证和其他页面仍应能够响应');
    const concurrent = fetch(origin + '/api/runtime/bridge-sessions');
    store.completeSession(task.id);
    const [first, second] = await Promise.all([scanning.then(response => response.json()), concurrent.then(response => response.json())]);
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1, '并发库存请求共用一次磁盘扫描');
    for (const inventory of [first, second]) {
      const current = inventory.tasks.find(value => value.taskId === task.id);
      assert.equal(current.taskStatus, 'completed', '返回时重新读取任务状态，不能使用扫描前的状态');
      assert.equal(current.canDelete, true);
      assert.ok(current.files > 0);
      assert.equal(JSON.stringify(inventory).includes(root), false, '响应不泄露主机目录');
    }
    fs.unlinkSync(marker);
    scanning = fetch(origin + '/api/runtime/bridge-sessions');
    for (let attempt = 0; attempt < 200 && !fs.existsSync(marker); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(marker), true);
    await store.deleteSessionAsync(task.id);
    const replacement = store.saveSession(task.id, { name: 'Replacement', objective: 'New generation', workingDir: workspace });
    const stale = await (await scanning).json();
    assert.equal(stale.tasks.some(value => value.taskId === task.id), false, '扫描中重建的同名 Task 不能沿用旧代际占用');
    const fresh = await (await fetch(origin + '/api/runtime/bridge-sessions')).json();
    assert.equal(fresh.tasks.find(value => value.taskId === task.id)?.taskCreatedAt, replacement.createdAt,
      '下一次刷新必须展示新 Task');
  } finally {
    if (scanning) await scanning.catch(() => {});
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM'); await exited;
    }
    closeDatabase();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
