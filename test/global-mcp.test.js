const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createGlobalMcpConfiguration, globalCodexHome } = require('../src/global-mcp');

function fixture(context, source = '') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'global-mcp-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'config.toml');
  if (source) fs.writeFileSync(file, source);
  return { home, file };
}

test('a fresh deployment can register a global PAT-based MCP without a second credential store', async context => {
  const root = fixture(context);
  const home = path.join(root.home, 'new-home');
  const file = path.join(home, 'config.toml');
  assert.equal(fs.existsSync(home), false);
  const calls = [];
  const configuration = createGlobalMcpConfiguration({
    environment: { CODEX_SOURCE_HOME: home },
    environmentValues: () => ({ CONNECTION_TOKEN: 'private-fixture-token' }),
    command: async (binary, args) => {
      calls.push([binary, args]);
      if (binary === 'python3') return execFileSync(binary, args, { encoding: 'utf8' });
      assert.equal(binary, 'codex');
      assert.deepEqual(args, ['mcp', 'add', 'connection', '--url', 'https://agent-connector.example.com/mcp', '--bearer-token-env-var', 'CONNECTION_TOKEN']);
      fs.writeFileSync(file, '[mcp_servers.connection]\nurl = "https://agent-connector.example.com/mcp"\nbearer_token_env_var = "CONNECTION_TOKEN"\n');
      return '';
    },
  });
  assert.deepEqual(await configuration.list(), { version: 'missing', servers: [] });
  const saved = await configuration.save({ version: 'missing', name: 'connection', url: 'https://agent-connector.example.com/mcp', tokenEnv: 'CONNECTION_TOKEN' });
  assert.equal(saved.servers[0].credentialConfigured, true);
  assert.equal(saved.servers[0].editable, true);
  assert.equal(JSON.stringify(saved).includes('private-fixture-token'), false);
  assert.equal(JSON.stringify(calls).includes('private-fixture-token'), false);
  assert.equal(fs.readFileSync(file, 'utf8').includes('private-fixture-token'), false);
  assert.equal(globalCodexHome({ HOME: home }), path.join(home, '.codex'));
  assert.equal(globalCodexHome({ CODEX_SOURCE_HOME: home, CODEX_HOME: '/must-not-win' }), home);
});

test('existing global custom authentication and tool restrictions are preserved unchanged', async context => {
  const source = 'model = "keep-model"\n[mcp_servers.connection]\nurl = "https://example.com/mcp"\nhttp_headers_helper = "/existing/helper"\nenabled_tools = ["keep-tool"]\n[mcp_servers.connection.http_headers]\nAuthorization = "private-static-fixture"\n';
  const { home, file } = fixture(context, source);
  let writes = 0;
  const configuration = createGlobalMcpConfiguration({
    environment: { CODEX_SOURCE_HOME: home },
    environmentValues: () => ({ CONNECTION_TOKEN: 'private-new-fixture' }),
    command: async (binary, args) => {
      if (binary === 'python3') return execFileSync(binary, args, { encoding: 'utf8' });
      writes += 1; throw new Error('Must not overwrite existing custom settings');
    },
  });
  const snapshot = await configuration.list();
  assert.equal(snapshot.servers[0].editable, false);
  assert.equal(snapshot.servers[0].credentialMode, 'helper');
  assert.equal(JSON.stringify(snapshot).includes('private-static-fixture'), false);
  await assert.rejects(configuration.save({ version: snapshot.version, name: 'connection', url: 'https://new.example.com/mcp', tokenEnv: 'CONNECTION_TOKEN' }), { statusCode: 409 });
  assert.equal(writes, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
});

test('stale global configuration and missing token variables fail before native writes', async context => {
  const { home, file } = fixture(context, '[mcp_servers.connection]\nurl = "https://example.com/mcp"\nbearer_token_env_var = "CONNECTION_TOKEN"\n');
  let writes = 0;
  const configuration = createGlobalMcpConfiguration({
    environment: { CODEX_SOURCE_HOME: home }, command: async (binary, args) => {
      if (binary === 'python3') return execFileSync(binary, args, { encoding: 'utf8' });
      writes += 1; return '';
    },
  });
  const before = await configuration.list();
  fs.appendFileSync(file, '\n# external configuration update\n');
  await assert.rejects(configuration.save({ version: before.version, name: 'connection', url: 'https://example.com/mcp', tokenEnv: 'CONNECTION_TOKEN' }), { statusCode: 409 });
  const current = await configuration.list();
  await assert.rejects(configuration.save({ version: current.version, name: 'connection', url: 'https://example.com/mcp', tokenEnv: 'CONNECTION_TOKEN' }), { statusCode: 400 });
  assert.equal(writes, 0);
});

test('global MCP validation and process failures cannot echo credentials', async context => {
  const { home } = fixture(context);
  const configuration = createGlobalMcpConfiguration({
    environment: { CODEX_SOURCE_HOME: home }, environmentValues: () => ({ CONNECTION_TOKEN: 'private-fixture' }),
    command: async () => { throw new Error('Bearer private-fixture'); },
  });
  for (const input of [
    { name: '--invalid', url: 'https://example.com/mcp', tokenEnv: 'CONNECTION_TOKEN' },
    { name: 'connection', url: 'https://example.com/mcp?token=private-fixture', tokenEnv: 'CONNECTION_TOKEN' },
    { name: 'connection', url: 'https://example.com/mcp', tokenEnv: 'NOT VALID' },
    { name: 'connection', url: 'https://example.com/mcp', tokenEnv: 'CONNECTION_TOKEN', token: 'private-fixture' },
  ]) await assert.rejects(configuration.save({ version: 'missing', ...input }), error => error.statusCode === 400 && !error.message.includes('private-fixture'));
  await assert.rejects(configuration.save({ version: 'missing', name: 'connection', url: 'https://example.com/mcp', tokenEnv: 'CONNECTION_TOKEN' }),
    error => error.statusCode === 503 && !error.message.includes('private-fixture'));
});
