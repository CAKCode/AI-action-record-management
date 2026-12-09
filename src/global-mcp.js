const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { connectorUrl } = require('./connectors');
const { configurationError, validateEnvironmentName } = require('./global-environment');

const execute = promisify(execFile);
const MCP_METADATA = `import json, sys, tomllib
with open(sys.argv[1], "rb") as source:
    servers = tomllib.load(source).get("mcp_servers", {})
result = []
for name, server in servers.items():
    http = isinstance(server.get("url"), str)
    result.append({"name": name, "type": "http" if http else "stdio",
        "url": server.get("url", ""), "tokenEnv": server.get("bearer_token_env_var", ""),
        "enabled": server.get("enabled", True),
        "editable": http and server.get("enabled", True) and
            set(server).issubset({"url", "bearer_token_env_var", "enabled"}),
        "usesHelper": bool(server.get("http_headers_helper")),
        "usesHeaders": bool(server.get("http_headers") or server.get("env_http_headers"))})
print(json.dumps(result))
`;

function globalCodexHome(environment = process.env) {
  return path.resolve(environment.CODEX_SOURCE_HOME || environment.SOURCE_CODEX_HOME || environment.CODEX_HOME
    || path.join(environment.HOME || os.homedir(), '.codex'));
}

function createGlobalMcpConfiguration(options = {}) {
  const environment = options.environment || process.env;
  const home = globalCodexHome(environment);
  const file = path.join(home, 'config.toml');
  const values = options.environmentValues || (() => ({}));
  const command = options.command || (async (binary, args) => {
    const result = await execute(binary, args, {
      env: { ...environment, ...values(), CODEX_HOME: home }, timeout: 20000, maxBuffer: 256 * 1024,
    });
    return result.stdout;
  });
  let saving = false;
  function revision() {
    try {
      const stat = fs.statSync(file, { bigint: true });
      if (!stat.isFile() || stat.size > 1024n * 1024n) throw configurationError('Global MCP configuration is unavailable', 503);
      return crypto.createHash('sha256').update([stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':')).digest('hex');
    } catch (error) {
      if (error.code === 'ENOENT') return 'missing';
      throw configurationError('Global MCP configuration is unavailable', 503);
    }
  }
  async function list() {
    const version = revision();
    if (version === 'missing') return { version, servers: [] };
    let servers;
    try { servers = JSON.parse(await command(environment.BRIDGE_PYTHON || 'python3', ['-c', MCP_METADATA, file])); }
    catch { throw configurationError('Unable to read the global MCP configuration', 503); }
    if (!Array.isArray(servers)) throw configurationError('Invalid global MCP configuration', 503);
    if (revision() !== version) throw configurationError('Global MCP configuration changed; refresh before retrying', 409);
    const effectiveEnvironment = { ...environment, ...values() };
    return { version, servers: servers.map(server => {
      let url = '';
      let editable = server.editable === true;
      const tokenEnv = typeof server.tokenEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(server.tokenEnv) ? server.tokenEnv : '';
      if (server.tokenEnv && !tokenEnv) editable = false;
      if (server.url) {
        try { url = connectorUrl(server.url); }
        catch { editable = false; }
      }
      return { name: server.name, type: server.type, url, tokenEnv,
        enabled: server.enabled !== false, editable,
        credentialMode: server.usesHelper ? 'helper' : server.usesHeaders ? 'headers' : server.tokenEnv ? 'environment' : 'none',
        credentialConfigured: server.usesHelper || server.usesHeaders || Boolean(effectiveEnvironment[tokenEnv]) };
    }).sort((left, right) => left.name.localeCompare(right.name)) };
  }
  async function save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['version', 'name', 'url', 'tokenEnv'].includes(key))) throw configurationError('Invalid MCP configuration');
    if (typeof input.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.name)) throw configurationError('Invalid MCP server name');
    const url = connectorUrl(input.url, true);
    const tokenEnv = validateEnvironmentName(input.tokenEnv);
    if (saving) throw configurationError('A global MCP update is in progress; retry shortly', 409);
    saving = true;
    try {
      const current = await list();
      if (current.version !== input.version) throw configurationError('Global MCP configuration changed; refresh before retrying', 409);
      const existing = current.servers.find(server => server.name === input.name);
      if (existing && !existing.editable) throw configurationError('Existing custom authentication or MCP options are preserved; choose a new server name', 409);
      const effectiveEnvironment = { ...environment, ...values() };
      if (!effectiveEnvironment[tokenEnv]) throw configurationError('Configure the referenced global environment variable before saving MCP');
      options.beforeSave?.();
      try {
        fs.mkdirSync(home, { recursive: true, mode: 0o700 });
        await command(environment.CODEX_TASK_REAL_CODEX_BIN || environment.CODEX_BIN || 'codex',
          ['mcp', 'add', input.name, '--url', url, '--bearer-token-env-var', tokenEnv]);
      } catch { throw configurationError('Unable to save global MCP configuration; refresh to check its current state', 503); }
      const saved = await list();
      const server = saved.servers.find(server => server.name === input.name);
      if (!server || server.url !== url || server.tokenEnv !== tokenEnv) throw configurationError('Global MCP configuration could not be verified; refresh its current state', 503);
      return saved;
    } finally { saving = false; }
  }
  return { list, save };
}

module.exports = { globalCodexHome, createGlobalMcpConfiguration };
