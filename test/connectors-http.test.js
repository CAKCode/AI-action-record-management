require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { connectorRequest } = require('../src/connector-http');

test('connector API uses existing authentication and persists CRUD without changing external grants', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'connectors-api-'));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const authorization = `Basic ${Buffer.from('fixture:fixture-password').toString('base64')}`;
  const environment = {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1',
    CODEX_ALLOW_ROOT_EXECUTION: '1', BRIDGE_RUNNER: '/bin/true',
    CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_TASK_WORKSPACE_ROOTS: root, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
    SOURCE_CODEX_HOME: path.join(root, 'home'), CODEX_SOURCE_HOME: path.join(root, 'home'),
    WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
    BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
    CODEX_DESK_AUTH_USER: 'fixture', CODEX_DESK_AUTH_PASSWORD: 'fixture-password',
    CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  };
  let child;
  async function start() {
    child = spawn(process.execPath, [path.resolve(__dirname, '../server.js')], { stdio: 'ignore', env: environment });
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        if ((await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(1000) })).ok) return;
      } catch {}
      if (child.exitCode !== null) throw new Error('Isolated connector server exited before startup');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Isolated connector server failed to start');
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
  }
  const call = (resource = '', method = 'GET', body) => fetch(origin + '/api/connectors' + resource, {
    method, headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000),
  });
  try {
    await start();
    assert.equal((await fetch(origin + '/api/connectors')).status, 401);
    const foreign = await fetch(origin + '/api/connectors', {
      method: 'POST', headers: { Authorization: authorization, Origin: 'https://foreign.example.com', 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(foreign.status, 403);
    const initial = await call();
    assert.match(initial.headers.get('cache-control'), /no-store/);
    assert.equal((await initial.json()).length, 2);
    const created = await call('', 'POST', { id: 'custom', name: 'Custom', type: 'http',
      healthUrl: 'http://127.0.0.1:1/health', authorizationUrl: 'https://example.com/login' });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).version, 1);
    const opened = await call('/custom/authorize', 'POST');
    assert.deepEqual(await opened.json(), { mode: 'external', url: 'https://example.com/login', code: 'manual_login' });
    const checked = await (await call('/custom/check', 'POST')).json();
    assert.equal(checked.lastCheck.state, 'unavailable');
    assert.equal(JSON.stringify(checked).includes('fixture-password'), false);
    const updated = await call('/custom', 'PUT', { version: 1, name: 'Edited', enabled: false });
    assert.equal((await updated.json()).version, 2);
    assert.equal((await call('/custom/check', 'POST')).status, 409);
    assert.equal((await call('/custom', 'DELETE', { version: 1 })).status, 409);
    assert.equal((await call('/custom', 'PUT', null)).status, 400);
    assert.equal((await call('/connection', 'DELETE', { version: 1 })).status, 200);
    await stop();
    await start();
    const reloaded = await (await call()).json();
    assert.deepEqual(reloaded.map(value => value.id), ['cicd-sso', 'custom']);
    assert.equal(reloaded.find(value => value.id === 'custom').name, 'Edited');
    assert.equal((await call('/custom', 'DELETE', { version: 2 })).status, 200);
    assert.equal((await call('/custom')).status, 404);
    assert.equal((await call('/cicd-sso/check')).status, 405);
  } finally {
    await stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP transport handles JSON, matching SSE responses, limits and deadlines without following redirects', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/json' }); res.end(); }
    else if (req.url === '/sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"method":"notification"}\n\ndata: {"id":2,"result":{"tools":[]}}\n\n');
    } else if (req.url === '/large') res.end('x'.repeat(1024 * 1024 + 1));
    else if (req.url === '/timeout') req.resume();
    else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await connectorRequest(origin + '/json', { trusted: true })).text, '{"ok":true}');
    assert.equal((await connectorRequest(origin + '/redirect', { trusted: true })).status, 302);
    assert.deepEqual(JSON.parse((await connectorRequest(origin + '/sse', { trusted: true, messageId: 2 })).text), { id: 2, result: { tools: [] } });
    await assert.rejects(connectorRequest(origin + '/large', { trusted: true }), /size limit/);
    await assert.rejects(connectorRequest(origin + '/timeout', { trusted: true, timeoutMs: 50 }), /timed out/);
    await assert.rejects(connectorRequest(origin + '/json'), { statusCode: 400 });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
