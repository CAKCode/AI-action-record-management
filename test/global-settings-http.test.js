require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

test('a new deployment configures shared environment and MCP through authenticated APIs and reloads values without restarting', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'global-settings-api-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const fakeCodex = path.join(root, 'codex');
  fs.writeFileSync(fakeCodex, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),file=path.join(process.env.CODEX_HOME,'config.toml');
if(args[0]!=='mcp')process.exit(2);
if(args[1]==='add'){
 const url=args[args.indexOf('--url')+1],variable=args[args.indexOf('--bearer-token-env-var')+1];
 fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(file,'[mcp_servers.'+args[2]+']\\nurl = '+JSON.stringify(url)+'\\nbearer_token_env_var = '+JSON.stringify(variable)+'\\n',{mode:0o600});
 process.exit(0);
}
if(args[1]==='get'){
 const source=fs.readFileSync(file,'utf8');
 const url=JSON.parse(/^url = (.+)$/m.exec(source)[1]),variable=JSON.parse(/^bearer_token_env_var = (.+)$/m.exec(source)[1]);
 fs.writeFileSync(${JSON.stringify(path.join(root, 'environment-seen'))},String(Boolean(process.env[variable])));
 console.log(JSON.stringify({enabled:true,transport:{type:'streamable_http',url,bearer_token_env_var:variable}}));
 process.exit(0);
}
process.exit(2);
`, { mode: 0o700 });
  let expectedToken = 'first-private-global-fixture';
  const observed = [];
  const upstream = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      observed.push(req.headers.authorization);
      const body = JSON.parse(text);
      res.setHeader('Content-Type', 'application/json');
      if (body.method === 'notifications/initialized') { res.writeHead(202); res.end(); }
      else res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id,
        result: body.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: [] } }));
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const mcpUrl = `http://127.0.0.1:${upstream.address().port}/mcp`;
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const authorization = 'Basic ' + Buffer.from('fixture:fixture-password').toString('base64');
  const environment = {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1', CODEX_ALLOW_ROOT_EXECUTION: '1',
    BRIDGE_RUNNER: '/bin/true', CODEX_TASK_REAL_CODEX_BIN: fakeCodex,
    CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_TASK_WORKSPACE_ROOTS: root, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
    SOURCE_CODEX_HOME: home, CODEX_SOURCE_HOME: home, WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
    BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
    CODEX_DESK_AUTH_USER: 'fixture', CODEX_DESK_AUTH_PASSWORD: 'fixture-password',
    CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  };
  delete environment.CONNECTION_TOKEN;
  let child;
  async function start() {
    child = spawn(process.execPath, [path.resolve(__dirname, '../server.js')], { env: environment, stdio: 'ignore' });
    for (let attempt = 0; attempt < 200; attempt++) {
      try { if ((await fetch(origin + '/api/auth/session', { signal: AbortSignal.timeout(1000) })).ok) return; } catch {}
      if (child.exitCode !== null) throw new Error('Global settings fixture exited during startup');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Global settings fixture did not start');
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM'); await exited;
  }
  const call = (resource, method = 'GET', body) => fetch(origin + resource, {
    method, headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20000),
  });
  try {
    await start();
    assert.equal((await fetch(origin + '/api/global-settings/environment')).status, 401);
    assert.equal((await fetch(origin + '/api/global-settings/environment', { method: 'POST',
      headers: { Authorization: authorization, Origin: 'https://foreign.example.com', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    assert.deepEqual(await (await call('/api/global-settings/environment')).json(), { version: 0, variables: [] });
    assert.equal((await call('/api/global-settings/environment', 'POST', {
      version: 0, name: 'CODEX_DESK_DATA_DIR', value: path.join(root, 'wrong-database'),
    })).status, 400);
    const created = await call('/api/global-settings/environment', 'POST', { version: 0, name: 'CONNECTION_TOKEN', value: expectedToken });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).variables[0].hasValue, true);
    const initial = await (await call('/api/global-settings/mcp')).json();
    assert.equal(initial.version, 'missing');
    const registered = await call('/api/global-settings/mcp', 'POST', {
      version: initial.version, name: 'connection', url: mcpUrl, tokenEnv: 'CONNECTION_TOKEN',
    });
    assert.equal(registered.status, 200);
    const saved = await registered.json();
    assert.equal(saved.servers[0].credentialConfigured, true);
    assert.equal(JSON.stringify(saved).includes(expectedToken), false);
    assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8').includes(expectedToken), false);
    const checked = await (await call('/api/global-settings/mcp/connection/check', 'POST')).json();
    assert.equal(checked.state, 'healthy');
    assert.deepEqual(observed.splice(0), Array(3).fill(`Bearer ${expectedToken}`));
    assert.equal(fs.readFileSync(path.join(root, 'environment-seen'), 'utf8'), 'true');
    expectedToken = 'replacement-private-global-fixture';
    const updated = await (await call('/api/global-settings/environment/CONNECTION_TOKEN', 'PUT', { version: 1, value: expectedToken })).json();
    assert.equal(updated.version, 2);
    assert.equal(JSON.stringify(updated).includes(expectedToken), false);
    assert.equal((await call('/api/global-settings/environment/CONNECTION_TOKEN', 'PUT', { version: 1, value: 'stale' })).status, 409);
    const cardCheck = await (await call('/api/connectors/connection/check', 'POST')).json();
    assert.equal(cardCheck.lastCheck.state, 'healthy');
    assert.deepEqual(observed.splice(0), Array(3).fill(`Bearer ${expectedToken}`));
    await stop(); await start();
    assert.equal((await (await call('/api/global-settings/environment')).json()).variables[0].hasValue, true);
    assert.equal((await (await call('/api/global-settings/mcp/connection/check', 'POST')).json()).state, 'healthy');
    assert.deepEqual(observed.splice(0), Array(3).fill(`Bearer ${expectedToken}`));
    for (const resource of ['/api/global-settings/environment', '/api/global-settings/mcp', '/api/audit', '/api/export']) {
      const text = await (await call(resource)).text();
      assert.equal(text.includes('private-global-fixture'), false, resource);
    }
    assert.equal((await call('/api/global-settings/environment/CONNECTION_TOKEN', 'DELETE', { version: 2 })).status, 200);
    assert.equal((await (await call('/api/global-settings/mcp')).json()).servers[0].credentialConfigured, false);
  } finally {
    await stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
