'use strict';

const { spawn } = require('node:child_process');
const readline = require('node:readline');

class GlobalMcpClient {
  constructor({ sourceHome, server, codexBinary = 'codex', spawnProcess = spawn, timeoutMs = 600000 }) {
    this.server = server;
    this.pending = new Map();
    this.nextId = 0;
    this.timeoutMs = timeoutMs;
    this.child = spawnProcess(codexBinary, ['app-server', '--stdio'], {
      env: { ...process.env, CODEX_HOME: sourceHome },
      cwd: sourceHome,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.pipe(process.stderr);
    this.child.stdin.on('error', error => this.fail(error));
    this.lines = readline.createInterface({ input: this.child.stdout });
    this.lines.on('line', line => this.receive(line));
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', () => this.fail(new Error('Global Codex MCP client exited')));
  }

  fail(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { this.fail(new Error('Global Codex MCP client returned invalid JSON')); return; }
    if (message.method) {
      if (Object.hasOwn(message, 'id')) this.child.stdin.write(JSON.stringify({ id: message.id, error: {
        code: -32601, message: 'Interactive global MCP requests require a supported client',
      } }) + '\n');
      return;
    }
    const entry = this.pending.get(message.id);
    if (entry) {
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else entry.resolve(message.result);
    }
  }

  request(method, params) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Global MCP request timed out: ${method}; the call was not retried`));
      }, this.timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
        if (error && this.pending.delete(id)) { clearTimeout(timer); reject(error); }
      });
    });
  }

  async start() {
    await this.request('initialize', {
      clientInfo: { name: 'task-global-mcp', version: '1.0' },
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    });
    this.child.stdin.write('{"method":"initialized"}\n');
    const result = await this.request('thread/start', { ephemeral: true });
    this.threadId = result.thread.id;
    const inventory = await this.request('mcpServerStatus/list', {
      serverName: this.server, threadId: this.threadId, detail: 'toolsAndAuthOnly',
    });
    const status = inventory.data.find(item => item.name === this.server);
    if (!status || status.toolsError) {
      throw new Error(status?.toolsError || `Global MCP server is unavailable: ${this.server}`);
    }
    this.tools = Object.values(status.tools || {});
    this.serverInfo = status.serverInfo || { name: `global-${this.server}`, version: '1.0' };
    return this;
  }

  callTool(params) {
    return this.request('mcpServer/tool/call', {
      server: this.server, threadId: this.threadId, tool: params.name,
      arguments: params.arguments || {}, ...(params._meta ? { _meta: params._meta } : {}),
    });
  }

  close() {
    if (this.closing) return this.closing;
    this.closing = new Promise(resolve => {
      if (this.child.exitCode !== null || this.child.signalCode) { resolve(); return; }
      const terminate = setTimeout(() => this.child.kill('SIGTERM'), 2000);
      const kill = setTimeout(() => this.child.kill('SIGKILL'), 4000);
      this.child.once('exit', () => {
        clearTimeout(terminate); clearTimeout(kill); this.lines.close(); resolve();
      });
      this.child.stdin.end();
    });
    return this.closing;
  }
}

async function handleRequest(message, client) {
  switch (message.method) {
    case 'initialize':
      return {
        protocolVersion: ['2025-11-25', '2025-06-18', '2024-11-05'].includes(message.params?.protocolVersion)
          ? message.params.protocolVersion : '2025-11-25',
        capabilities: { tools: {} }, serverInfo: client.serverInfo,
      };
    case 'ping': return {};
    case 'tools/list': return { tools: client.tools };
    case 'tools/call': return client.callTool(message.params || {});
    default: throw Object.assign(new Error(`Unsupported MCP method: ${message.method}`), { code: -32601 });
  }
}

async function serve({ sourceHome, server = 'connection', codexBinary } = {}) {
  if (!sourceHome) throw new Error('Global Codex home is required');
  const client = new GlobalMcpClient({ sourceHome, server, codexBinary });
  const ready = client.start();
  const input = readline.createInterface({ input: process.stdin });
  const stop = () => { input.close(); process.stdin.destroy(); return client.close(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  input.on('line', async line => {
    let message;
    try { message = JSON.parse(line); }
    catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }) + '\n');
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request' } }) + '\n');
      return;
    }
    if (!Object.hasOwn(message, 'id')) return;
    try {
      await ready;
      const result = await handleRequest(message, client);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
        error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message } }) + '\n');
    }
  });
  input.on('close', () => { void client.close(); });
  // Keep startup errors available as an MCP response, including authentication errors.
  ready.catch(() => {});
}

module.exports = { GlobalMcpClient, handleRequest, serve };
