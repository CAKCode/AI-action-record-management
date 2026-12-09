const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createConnectorRuntime } = require('../src/connector-runtime');
const { normalizeConnector } = require('../src/connectors');

const connection = () => normalizeConnector({ id: 'connection', type: 'connection', name: 'Connection' });
const cicd = () => normalizeConnector({ id: 'cicd', type: 'cicd-sso', name: 'CICD' });
const mcpConfig = headers => JSON.stringify({ enabled: true, transport: {
  type: 'streamable_http', url: 'https://agent-connector.example.com/mcp', ...headers,
} });
const reply = (body, status = 200, headers = {}) => ({ status, headers, text: JSON.stringify(body) });

test('Connection checks initialize and list tools with existing private headers, without leaking or invoking tools', async () => {
  const requests = [];
  const commands = [];
  const runtime = createConnectorRuntime({
    environment: { CODEX_SOURCE_HOME: '/existing-home' },
    command: async (binary, args) => {
      commands.push([binary, args]);
      return binary === '/bin/sh' ? '{"Authorization":"Bearer private-fixture"}' : mcpConfig({ http_headers_helper: '/existing/headers.sh' });
    },
    request: async (_url, options) => {
      requests.push(options);
      assert.equal(options.headers.Authorization, 'Bearer private-fixture');
      if (options.method === 'DELETE') return reply({}, 200);
      if (options.body.method === 'initialize') return reply({ result: { protocolVersion: '2025-03-26' } }, 200, { 'mcp-session-id': 'fixture-session' });
      assert.equal(options.headers['Mcp-Session-Id'], 'fixture-session');
      if (options.body.method === 'notifications/initialized') return reply({}, 202);
      return reply({ result: { tools: [{ name: 'read-only-tool' }] } });
    },
  });
  const checked = await runtime.check(connection());
  assert.equal(checked.state, 'healthy');
  assert.equal(checked.toolCount, 1);
  assert.deepEqual(requests.map(options => options.body?.method || options.method), ['initialize', 'notifications/initialized', 'tools/list', 'DELETE']);
  assert.deepEqual(commands[0][1], ['mcp', 'get', 'connection', '--json']);
  assert.equal(JSON.stringify(checked).includes('private-fixture'), false);
});

test('redacted CLI headers resolve from the existing TOML configuration without exposing credentials', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-config-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'config.toml'), [
    '[mcp_servers.connection]',
    'url = "https://agent-connector.example.com/mcp"',
    'http_headers_helper = "/existing/headers.sh"',
    '[mcp_servers.connection.http_headers]',
    'X-Fixture = "private-static-fixture"',
  ].join('\n'));
  const commands = [];
  const runtime = createConnectorRuntime({
    environment: { CODEX_SOURCE_HOME: root },
    command: async (binary, args) => {
      commands.push([binary, args]);
      if (binary === 'codex') return mcpConfig({ http_headers_helper: '<redacted>', http_headers: { 'X-Fixture': '<redacted>' } });
      if (binary === 'python3') return execFileSync(binary, args, { encoding: 'utf8' });
      assert.equal(binary, '/bin/sh');
      assert.deepEqual(args, ['-c', '/existing/headers.sh']);
      return '{"Authorization":"Bearer private-helper-fixture"}';
    },
    request: async (_url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer private-helper-fixture');
      assert.equal(options.headers['X-Fixture'], 'private-static-fixture');
      if (options.body.method === 'initialize') return reply({ result: { protocolVersion: '2025-03-26' } });
      if (options.body.method === 'notifications/initialized') return reply({}, 202);
      return reply({ result: { tools: [] } });
    },
  });
  const checked = await runtime.check(connection());
  assert.equal(checked.state, 'healthy');
  assert.equal(commands.some(([binary]) => binary === 'python3'), true);
  assert.equal(JSON.stringify(checked).includes('private-'), false);
  assert.equal(JSON.stringify(commands).includes('private-static-fixture'), false);
  assert.equal(JSON.stringify(commands).includes('private-helper-fixture'), false);
});

test('redacted headers with mismatched or missing source configuration fail without executing placeholders', async context => {
  for (const configured of [
    { url: 'https://different.example.com/mcp', http_headers_helper: '/wrong/helper' },
    { url: 'https://agent-connector.example.com/mcp' },
  ]) await context.test(JSON.stringify(Object.keys(configured)), async () => {
    let helperCalls = 0;
    let requestCalls = 0;
    const runtime = createConnectorRuntime({
      command: async (binary) => {
        if (binary === 'codex') return mcpConfig({ http_headers_helper: '<redacted>' });
        if (binary === 'python3') return JSON.stringify(configured);
        helperCalls += 1;
        assert.fail('Must not execute a redacted or mismatched helper');
      },
      request: async () => { requestCalls += 1; assert.fail('Must not probe using unresolved credentials'); },
    });
    assert.equal((await runtime.check(connection())).code, 'check_failed');
    assert.equal(helperCalls, 0);
    assert.equal(requestCalls, 0);
  });
});

test('Connection redirects, permission failures, HTML and protocol errors cannot be shown as authorized', async context => {
  for (const [name, response, state] of [
    ['login redirect', reply({}, 302), 'needs_auth'],
    ['expired', reply({}, 401), 'needs_auth'],
    ['forbidden', reply({}, 403), 'forbidden'],
    ['login HTML', { status: 200, headers: {}, text: '<html>login</html>' }, 'unavailable'],
    ['RPC error', reply({ error: { message: 'private raw diagnostic' } }), 'unavailable'],
  ]) await context.test(name, async () => {
    const runtime = createConnectorRuntime({
      command: async () => mcpConfig({ http_headers: { Authorization: 'Bearer fixture' } }),
      request: async () => response,
    });
    const checked = await runtime.check(connection());
    assert.equal(checked.state, state);
    assert.equal(JSON.stringify(checked).includes('private raw diagnostic'), false);
  });
});

test('Codex-managed OAuth remains explicitly unverified and opens the original manual authorization page', async () => {
  const runtime = createConnectorRuntime({
    command: async () => mcpConfig({}),
    request: async () => { throw new Error('Must not read or fabricate OAuth tokens'); },
  });
  const checked = await runtime.check(connection());
  assert.equal(checked.state, 'configured');
  assert.equal(checked.code, 'codex_oauth_managed');
  assert.deepEqual(await runtime.authorize(connection()), {
    mode: 'external', url: 'https://agent-connector.example.com/connection', code: 'connection_manual_login',
  });
});

test('Connection requires a successful initialization notification and a valid tools response', async context => {
  for (const [stage, response, state] of [
    ['notifications/initialized', reply({}, 302), 'needs_auth'],
    ['tools/list', reply({}, 403), 'forbidden'],
    ['tools/list', reply({ error: { message: 'private tool error' } }), 'unavailable'],
  ]) await context.test(`${stage} ${state}`, async () => {
    const methods = [];
    const runtime = createConnectorRuntime({
      command: async () => mcpConfig({ http_headers: { Authorization: 'Bearer fixture' } }),
      request: async (_url, options) => {
        methods.push(options.body?.method || options.method);
        if (options.method === 'DELETE') return reply({});
        if (options.body.method === 'initialize') return reply({ result: { protocolVersion: '2025-03-26' } }, 200, { 'mcp-session-id': 'fixture' });
        return options.body.method === stage ? response : reply({}, 202);
      },
    });
    assert.equal((await runtime.check(connection())).state, state);
    assert.equal(methods.at(-1), 'DELETE');
    if (stage === 'notifications/initialized') assert.equal(methods.includes('tools/list'), false);
  });
});

test('CICD opens the existing manual browser and closes it before real API verification', async () => {
  const actions = [];
  const runtime = createConnectorRuntime({ command: async (_binary, args, options) => {
    const action = args[1]; actions.push(action);
    if (action === 'start') return 'profile_root=/private/profile\nnovnc_url=https://10.90.0.184:7900/vnc.html?autoconnect=1\n';
    if (action === 'password') return 'existing-browser-password\n';
    if (action === 'stop') return '';
    assert.equal(options.env.CICD_PROJECT, 'cloud-recording-edge');
    return JSON.stringify({ api_preflight: { api_ok: true, json_response: true, http_status: 200, code: 200 } });
  } });
  const opened = await runtime.authorize(cicd());
  assert.equal(opened.mode, 'browser');
  assert.equal(opened.password, 'existing-browser-password');
  assert.equal(JSON.stringify(opened).includes('/private/profile'), false);
  const checked = await runtime.complete(cicd());
  assert.equal(checked.state, 'healthy');
  assert.deepEqual(actions, ['start', 'password', 'stop', 'verify']);
  assert.equal(JSON.stringify(checked).includes('password'), false);
});

test('CICD expiring login links do not request or display a desktop password', async () => {
  const actions = [];
  const runtime = createConnectorRuntime({ command: async (_binary, args) => {
    actions.push(args[1]);
    assert.equal(args[1], 'start');
    return 'novnc_url=https://10.90.0.184:7900/vnc.html?path=websockify%3Ftoken%3Dfixture\nlogin_expires_at=2026-12-04T03:30:00Z\n';
  } });
  const opened = await runtime.authorize(cicd());
  assert.equal(opened.mode, 'browser');
  assert.equal(opened.expiresAt, '2026-12-04T03:30:00Z');
  assert.equal('password' in opened, false);
  assert.deepEqual(actions, ['start']);
});

test('CICD business denial, missing login and failed helpers are normalized accurately', async context => {
  for (const [preflight, state] of [
    [{ api_ok: false, json_response: true, http_status: 200, code: 403 }, 'forbidden'],
    [{ api_ok: false, json_response: false, http_status: 200 }, 'needs_auth'],
    [{ api_ok: false, json_response: true, http_status: 500, code: 500 }, 'unavailable'],
  ]) await context.test(state, async () => {
    const runtime = createConnectorRuntime({ command: async () => {
      throw Object.assign(new Error('private diagnostic'), { stdout: JSON.stringify({ api_preflight: preflight }) });
    } });
    assert.equal((await runtime.check(cicd())).state, state);
  });
  const runtime = createConnectorRuntime({ command: async () => { throw new Error('cookie=secret'); } });
  assert.equal((await runtime.check(cicd())).code, 'check_failed');
  await assert.rejects(runtime.authorize(cicd()), error => error.statusCode === 503 && !error.message.includes('secret'));
});

test('CICD reads real helper JSON from stderr or stdout, including failed authorization', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-cicd-helper-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'skills', 'rtsc-cicd-deploy', 'scripts');
  fs.mkdirSync(directory, { recursive: true });
  for (const [stream, exitCode, payload, state] of [
    ['stderr', 0, { api_preflight: { api_ok: true, json_response: true, http_status: 200, code: 200 } }, 'healthy'],
    ['stdout', 0, { api_preflight: { api_ok: true, json_response: true, http_status: 200, code: 200 } }, 'healthy'],
    ['stderr', 2, { auth_error: 'Interactive login required' }, 'needs_auth'],
    ['stderr', 2, { api_preflight: { api_ok: true, json_response: true, http_status: 200, code: 200 },
      profile_refresh: { status: 'failed' } }, 'unavailable'],
  ]) await context.test(`${stream} ${state}`, async () => {
    fs.writeFileSync(path.join(directory, 'cicd_browser_session.sh'),
      `printf '%s\\n' '${JSON.stringify(payload)}'${stream === 'stderr' ? ' >&2' : ''}\nexit ${exitCode}\n`);
    const runtime = createConnectorRuntime({ environment: { ...process.env, SOURCE_CODEX_HOME: root } });
    assert.equal((await runtime.check(cicd())).state, state);
  });
});

test('custom HTTP checks report reachability only and concurrent checks share one operation', async () => {
  let release;
  let calls = 0;
  const response = new Promise(resolve => { release = resolve; });
  const runtime = createConnectorRuntime({ request: async () => { calls += 1; return response; } });
  const connector = normalizeConnector({ id: 'custom', type: 'http', name: 'Custom', healthUrl: 'https://example.com/health' });
  const first = runtime.check(connector);
  const second = runtime.check(connector);
  assert.equal(calls, 1);
  release(reply({}, 204));
  const checked = await first;
  assert.deepEqual(await second, checked);
  assert.equal(checked.state, 'reachable');
  await assert.rejects(runtime.check({ ...connector, enabled: false }), { statusCode: 409 });
  await assert.rejects(runtime.authorize(connector), { statusCode: 400 });
  const opened = await runtime.authorize({ ...connector, authorizationUrl: 'https://example.com/login' });
  assert.equal(opened.url, 'https://example.com/login');
});

test('every Connection check reloads the global configuration and PAT without storing a separate credential', async () => {
  let token = 'first-global-token';
  let endpoint = 'https://agent-connector.example.com/mcp';
  const observed = [];
  const commands = [];
  const runtime = createConnectorRuntime({
    command: async (binary, args) => {
      commands.push([binary, args]);
      if (binary === 'codex') return JSON.stringify({ enabled: true, transport: {
        type: 'streamable_http', url: endpoint, http_headers_helper: '/existing/global-headers.sh',
      } });
      assert.equal(binary, '/bin/sh');
      assert.deepEqual(args, ['-c', '/existing/global-headers.sh']);
      return JSON.stringify({ Authorization: `Bearer ${token}` });
    },
    request: async (url, options) => {
      observed.push({ url, authorization: options.headers.Authorization });
      if (options.body.method === 'initialize') return reply({ result: { protocolVersion: '2025-03-26' } });
      if (options.body.method === 'notifications/initialized') return reply({}, 202);
      return reply({ result: { tools: [] } });
    },
  });
  const first = await runtime.check(connection());
  token = 'updated-global-token';
  endpoint = 'https://updated.example.com/mcp';
  const updated = await runtime.check(connection());
  assert.equal(first.state, 'healthy');
  assert.equal(updated.state, 'healthy');
  assert.deepEqual(observed, [...Array(3).fill({ url: 'https://agent-connector.example.com/mcp', authorization: 'Bearer first-global-token' }),
    ...Array(3).fill({ url: 'https://updated.example.com/mcp', authorization: 'Bearer updated-global-token' })]);
  assert.deepEqual(commands, [...Array(2).fill([
    ['codex', ['mcp', 'get', 'connection', '--json']], ['/bin/sh', ['-c', '/existing/global-headers.sh']],
  ])].flat());
  assert.equal(JSON.stringify([first, updated]).includes('global-token'), false);
});

test('global environment edits are used by Connection token references on the next check', async () => {
  let token = 'global-environment-first-fixture';
  const observed = [];
  const runtime = createConnectorRuntime({
    environment: { CONNECTION_TOKEN: 'inherited-must-not-win' },
    environmentValues: () => ({ CONNECTION_TOKEN: token }),
    command: async () => mcpConfig({ bearer_token_env_var: 'CONNECTION_TOKEN' }),
    request: async (_url, options) => {
      observed.push(options.headers.Authorization);
      if (options.body.method === 'initialize') return reply({ result: { protocolVersion: '2025-03-26' } });
      if (options.body.method === 'notifications/initialized') return reply({}, 202);
      return reply({ result: { tools: [] } });
    },
  });
  assert.equal((await runtime.check(connection())).state, 'healthy');
  token = 'global-environment-updated-fixture';
  assert.equal((await runtime.check(connection())).state, 'healthy');
  assert.deepEqual(observed, [...Array(3).fill('Bearer global-environment-first-fixture'), ...Array(3).fill('Bearer global-environment-updated-fixture')]);
});
