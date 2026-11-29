'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const readline = require('node:readline');
const { GlobalMcpClient, handleRequest } = require('../src/global-mcp-proxy');

function fixture(t, suffix = '') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `global-mcp-${suffix}`));
  const binary = path.join(home, 'codex-fixture');
  fs.copyFileSync(path.join(__dirname, 'fixtures/global-mcp-codex.js'), binary);
  fs.chmodSync(binary, 0o700);
  const client = new GlobalMcpClient({ sourceHome: home, server: 'connection', codexBinary: binary });
  t.after(async () => { await client.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, binary, client };
}

test('initialization advertises the global server and negotiates MCP version', async t => {
  const { client } = fixture(t);
  await client.start();
  const result = await handleRequest({ method: 'initialize', params: { protocolVersion: '2025-06-18' } }, client);
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.deepEqual(result.serverInfo, { name: 'connection', version: 'fixture' });
  assert.deepEqual(result.capabilities, { tools: {} });
});

test('tool discovery preserves provider schemas, annotations and metadata', async t => {
  const { client } = fixture(t);
  await client.start();
  const { tools } = await handleRequest({ method: 'tools/list' }, client);
  assert.equal(tools[0].name, 'execute_action');
  assert.deepEqual(tools[0].inputSchema, { type: 'object' });
  assert.deepEqual(tools[0].annotations, { readOnlyHint: false, destructiveHint: true });
  assert.deepEqual(tools[0]._meta, { provider: 'connection' });
});

test('calls use the global home and forward arguments and request metadata', async t => {
  const { home, client } = fixture(t);
  await client.start();
  const result = await client.callTool({ name: 'execute_action', arguments: { actionId: 'read' }, _meta: { progressToken: 'progress' } });
  assert.equal(result.structuredContent.home, home);
  assert.equal(result.structuredContent.cwd, home);
  assert.deepEqual(result.structuredContent.call, {
    server: 'connection', threadId: 'ephemeral-global-thread', tool: 'execute_action',
    arguments: { actionId: 'read' }, _meta: { progressToken: 'progress' },
  });
});

test('write confirmation is returned without approving or replaying it', async t => {
  const { home, client } = fixture(t);
  await client.start();
  const result = await client.callTool({ name: 'execute_action', arguments: { actionId: 'write' } });
  assert.deepEqual(result.structuredContent, { status: 'WRITE_CONFIRMATION_REQUIRED', confirmationId: 'provider-confirmation' });
  const calls = fs.readFileSync(path.join(home, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(call => call.method === 'mcpServer/tool/call').length, 1);
});

test('provider denial and recovery guidance remain visible', async t => {
  const { client } = fixture(t);
  await client.start();
  const result = await client.callTool({ name: 'execute_action', arguments: { actionId: 'provider_error' } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.traceId, 'provider-trace');
  assert.equal(result.structuredContent.guidance.reasonCode, 'DENIED');
});

test('backend JSON-RPC errors retain their code and message', async t => {
  const { client } = fixture(t);
  await client.start();
  await assert.rejects(client.callTool({ name: 'execute_action', arguments: { actionId: 'rpc_error' } }),
    { code: -32602, message: 'Invalid provider input' });
});

test('missing global authorization is a discovery error', async t => {
  const { client } = fixture(t, 'unavailable-');
  await assert.rejects(client.start(), /requires authentication/);
});

test('large page responses are transported without truncation', async t => {
  const { client } = fixture(t);
  await client.start();
  const result = await client.callTool({ name: 'execute_action', arguments: { actionId: 'large' } });
  assert.equal(result.content[0].text.length, 100000);
});

test('a dead backend rejects a pending call', async t => {
  const { client } = fixture(t);
  await client.start();
  await assert.rejects(client.callTool({ name: 'execute_action', arguments: { actionId: 'exit' } }), /client exited/);
});

test('timeouts do not retry a possibly submitted operation', async t => {
  const { home, client } = fixture(t);
  await client.start();
  client.timeoutMs = 30;
  await assert.rejects(client.callTool({ name: 'execute_action', arguments: { actionId: 'hang' } }), /not retried/);
  const requests = fs.readFileSync(path.join(home, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(requests.filter(request => request.method === 'mcpServer/tool/call').length, 1);
});

test('closing the proxy terminates its own global client', async t => {
  const { client } = fixture(t);
  await client.start();
  await client.close();
  assert.notEqual(client.child.exitCode, null);
});

test('Task config routes Connection globally while preserving local policies and other MCP servers', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-mcp-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const session = path.join(home, 'session');
  const global = path.join(home, 'global');
  fs.mkdirSync(session); fs.mkdirSync(global);
  const config = 'model="fixture"\n[mcp_servers.connection]\nurl="https://example.invalid/mcp"\nenabled_tools=["execute_action"]\n[mcp_servers.argus]\ncommand="argus-client"\n[projects."/tmp/work"]\ntrust_level="trusted"\n';
  fs.writeFileSync(path.join(session, 'config.toml'), config);
  fs.writeFileSync(path.join(global, 'config.toml'), config);
  const result = spawnSync('python3', [path.join(__dirname, '../bin/task_global_mcp.py'),
    '--codex-home', session, '--source-home', global, '--node-bin', process.execPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const parsed = spawnSync('python3', ['-c', 'import json,tomllib,sys;print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))',
    path.join(session, 'config.toml')], { encoding: 'utf8' });
  const data = JSON.parse(parsed.stdout);
  assert.equal(data.mcp_servers.connection.url, undefined);
  assert.equal(data.mcp_servers.connection.command, process.execPath);
  assert(data.mcp_servers.connection.args.includes(global));
  assert.deepEqual(data.mcp_servers.connection.enabled_tools, ['execute_action']);
  assert.equal(data.mcp_servers.argus.command, 'argus-client');
  assert.equal(data.projects['/tmp/work'].trust_level, 'trusted');
  assert.equal(fs.readFileSync(path.join(global, 'config.toml'), 'utf8'), config);
  const trust = spawnSync('python3', ['-c', [
    'import importlib.util,sys',
    'from pathlib import Path',
    'spec=importlib.util.spec_from_file_location("bridge_runner",sys.argv[1])',
    'module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)',
    'module.ensure_trusted_project(Path(sys.argv[2]),Path(sys.argv[3]))',
  ].join(';'), path.join(__dirname, '../bin/bridge-stream-runner.py'), session, path.join(home, 'new-workspace')],
  { encoding: 'utf8' });
  assert.equal(trust.status, 0, trust.stderr);
});

test('Task proxy starts after MCP filters Task variables and PATH prefers the Task wrapper', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-mcp-binary-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const session = path.join(home, 'session');
  const global = path.join(home, 'global');
  const binary = path.join(home, 'real codex');
  fs.mkdirSync(session); fs.mkdirSync(global);
  fs.copyFileSync(path.join(__dirname, 'fixtures/global-mcp-codex.js'), binary);
  fs.chmodSync(binary, 0o700);
  fs.writeFileSync(path.join(session, 'config.toml'), '[mcp_servers.connection]\nurl="https://example.invalid/mcp"\n');
  const environment = { ...process.env, CODEX_TASK_REAL_CODEX_BIN: binary,
    CODEX_BIN: path.join(__dirname, '../bin/full-access/codex'),
    PATH: path.join(__dirname, '../bin/full-access') + path.delimiter + process.env.PATH };
  const configured = spawnSync('python3', [path.join(__dirname, '../bin/task_global_mcp.py'),
    '--codex-home', session, '--source-home', global, '--node-bin', process.execPath],
  { env: environment, encoding: 'utf8' });
  assert.equal(configured.status, 0, configured.stderr);
  const parsed = spawnSync('python3', ['-c', 'import json,tomllib,sys;print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))',
    path.join(session, 'config.toml')], { encoding: 'utf8' });
  const connection = JSON.parse(parsed.stdout).mcp_servers.connection;
  delete environment.CODEX_TASK_REAL_CODEX_BIN;
  delete environment.CODEX_BIN;
  const child = spawn(connection.command, connection.args, { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = readline.createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const discovered = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP discovery timed out: ' + stderr)), 5000);
    const finish = (error, value) => { clearTimeout(timer); error ? reject(error) : resolve(value); };
    child.on('error', error => finish(error));
    child.on('exit', code => finish(new Error(`MCP exited ${code}: ${stderr}`)));
    lines.on('line', line => {
      const response = JSON.parse(line);
      if (response.error) { finish(new Error(response.error.message + ': ' + stderr)); return; }
      if (response.id === 1) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      } else if (response.id === 2) finish(null, response.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18' } }) + '\n');
  });
  assert.equal(discovered.tools[0].name, 'execute_action');
  child.stdin.end();
});

test('existing global proxy configs gain a pinned binary while custom stdio servers stay unchanged', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-mcp-upgrade-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const session = path.join(home, 'session');
  const global = path.join(home, 'global');
  fs.mkdirSync(session); fs.mkdirSync(global);
  const configPath = path.join(session, 'config.toml');
  const proxy = path.join(__dirname, '../bin/global-mcp-proxy.js');
  const legacy = '[mcp_servers.connection]\ncommand="node"\nargs=' +
    JSON.stringify([proxy, '--source-home', global, '--server', 'connection']) + '\nenabled_tools=["execute_action"]\n';
  fs.writeFileSync(configPath, legacy);
  const configure = () => spawnSync('python3', [path.join(__dirname, '../bin/task_global_mcp.py'),
    '--codex-home', session, '--source-home', global, '--codex-bin', process.execPath], { encoding: 'utf8' });
  const first = configure();
  assert.equal(first.status, 0, first.stderr);
  const upgraded = fs.readFileSync(configPath, 'utf8');
  const parsed = spawnSync('python3', ['-c', 'import json,tomllib,sys;print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))',
    configPath], { encoding: 'utf8' });
  const connection = JSON.parse(parsed.stdout).mcp_servers.connection;
  assert.deepEqual(connection.args.slice(-2), ['--codex-bin', fs.realpathSync(process.execPath)]);
  assert.deepEqual(connection.enabled_tools, ['execute_action']);
  assert.equal(configure().status, 0);
  assert.equal(fs.readFileSync(configPath, 'utf8'), upgraded);
  const custom = '[mcp_servers.connection]\ncommand="custom-client"\nargs=["--custom-mode"]\n';
  fs.writeFileSync(configPath, custom);
  assert.equal(configure().status, 0);
  assert.equal(fs.readFileSync(configPath, 'utf8'), custom);
});
