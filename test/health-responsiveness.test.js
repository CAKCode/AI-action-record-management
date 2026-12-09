require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('database health checks share a read-only scan while HTTP and writes remain available', async () => {
  const root = fs.mkdtempSync('/tmp/health-responsive-');
  const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  Object.assign(process.env, {
    CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
    SOURCE_CODEX_HOME: path.join(root, 'home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
    BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
  });
  const store = require('../src/store');
  const { closeDatabase } = require('../src/database');
  const task = store.saveSession('health-concurrent-write', { name: 'Health fixture', objective: 'Keep writes available', workingDir: workspace });
  const marker = path.join(root, 'integrity-started');
  const preload = path.join(root, 'slow-sqlite.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))});
    const pragma = Database.prototype.pragma;
    Database.prototype.pragma = function(source, ...args) {
      if (source === 'quick_check') {
        fs.appendFileSync(${JSON.stringify(marker)}, 'check\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
        if (!this.readonly) fs.writeFileSync(${JSON.stringify(path.join(root, 'writable-scan'))}, 'writable');
      }
      return pragma.call(this, source, ...args);
    };
  `);
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--require', preload, path.resolve(__dirname, '../server.js')], { stdio: 'ignore', env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1',
    BRIDGE_RUNNER: '/bin/true', CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  } });
  const origin = `http://127.0.0.1:${port}`;
  let checking;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      try { ready = (await fetch(origin + '/api/auth/session')).ok; } catch {}
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(ready, true);
    checking = fetch(origin + '/api/health');
    for (let attempt = 0; attempt < 200 && !fs.existsSync(marker); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(fs.existsSync(marker), true, '完整性检查已经开始后再发起并发请求');
    assert.equal((await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(800) })).status, 200,
      '健康检查不能让认证和其他页面超时');
    const concurrent = fetch(origin + '/api/ready');
    const write = await fetch(origin + '/api/sessions/' + task.id, { method: 'PUT', signal: AbortSignal.timeout(800),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Updated during health check' }) });
    assert.equal(write.status, 200, '独立读取检查期间 Task 仍可写入');
    for (const response of await Promise.all([checking, concurrent])) {
      const health = await response.json();
      assert.equal(health.storage.ok, true);
      assert.equal(health.storage.quickCheck, 'ok');
      assert.equal(health.storage.foreignKeyViolations, 0);
    }
    const cached = await (await fetch(origin + '/api/health')).json();
    assert.equal(cached.storage.cached, true);
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1, '并发探针共用检查，后续请求复用有效缓存');
    assert.equal(fs.existsSync(path.join(root, 'writable-scan')), false, '完整性检查必须使用独立只读连接');
  } finally {
    if (checking) await checking.catch(() => {});
    if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; }
    closeDatabase(); fs.rmSync(root, { recursive: true, force: true });
  }
});
