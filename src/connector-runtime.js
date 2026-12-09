const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { connectorError, connectorUrl } = require('./connectors');
const { connectorRequest } = require('./connector-http');
const { globalCodexHome } = require('./global-mcp');

const execute = promisify(execFile);
const MCP_HEADER_CONFIG = `import json, sys, tomllib
with open(sys.argv[1], "rb") as source:
    server = tomllib.load(source).get("mcp_servers", {}).get(sys.argv[2], {})
print(json.dumps({key: server.get(key) for key in ("url", "http_headers", "http_headers_helper")}))
`;

function rpcPayload(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function createConnectorRuntime(options = {}) {
  const environment = options.environment || process.env;
  const environmentValues = options.environmentValues || (() => ({}));
  const sourceHome = globalCodexHome(environment);
  const skillRoots = [environment.SOURCE_CODEX_HOME && path.join(environment.SOURCE_CODEX_HOME, 'skills'),
    environment.WORKSPACE_CODEX_SKILLS_DIR,
    path.join(sourceHome, 'skills'), path.join(os.homedir(), '.codex', 'skills'), '/home/jenkins/.codex/skills'].filter(Boolean);
  const sessionScripts = skillRoots.map(root => path.join(root, 'rtsc-cicd-deploy', 'scripts', 'cicd_browser_session.sh'));
  const sessionScript = sessionScripts.find(file => fs.existsSync(file)) || sessionScripts[0];
  const command = options.command || (async (binary, args, extra = {}) => {
    const result = await execute(binary, args, {
      env: { ...environment, ...environmentValues(), CODEX_HOME: sourceHome, ...extra.env },
      timeout: extra.timeout || 25000, maxBuffer: 128 * 1024,
    });
    return extra.jsonOutput && !rpcPayload(result.stdout) ? result.stderr : result.stdout;
  });
  const request = options.request || connectorRequest;
  const checking = new Map();
  let browserStarting = null;

  function enabled(connector) {
    if (!connector.enabled) throw connectorError('Connector is disabled', 409);
  }

  async function mcpConfiguration(connector) {
    const raw = await command(environment.CODEX_TASK_REAL_CODEX_BIN || environment.CODEX_BIN || 'codex', ['mcp', 'get', connector.mcpServer, '--json']);
    const config = rpcPayload(raw);
    if (!config?.enabled || config.transport?.type !== 'streamable_http' || !config.transport.url) {
      throw connectorError('The MCP server is missing, disabled or is not HTTP', 409);
    }
    connectorUrl(config.transport.url, true);
    return config.transport;
  }

  async function mcpHeaders(transport, connector) {
    const effectiveEnvironment = { ...environment, ...environmentValues() };
    const headers = { ...(transport.http_headers || {}) };
    let helper = transport.http_headers_helper;
    if (helper === '<redacted>' || Object.values(headers).includes('<redacted>')) {
      const raw = await command(environment.BRIDGE_PYTHON || 'python3',
        ['-c', MCP_HEADER_CONFIG, path.join(sourceHome, 'config.toml'), connector.mcpServer], { timeout: 10000 });
      const stored = rpcPayload(raw);
      if (!stored || stored.url !== transport.url) throw new Error('Existing MCP header configuration could not be resolved');
      for (const [header, value] of Object.entries(headers)) {
        if (value !== '<redacted>') continue;
        const configured = stored.http_headers?.[header];
        if (typeof configured !== 'string' || configured === '<redacted>') throw new Error('Existing MCP header is unavailable');
        headers[header] = configured;
      }
      if (helper === '<redacted>') {
        if (typeof stored.http_headers_helper !== 'string' || !stored.http_headers_helper || stored.http_headers_helper === '<redacted>') {
          throw new Error('Existing MCP headers helper is unavailable');
        }
        helper = stored.http_headers_helper;
      }
    }
    for (const [header, variable] of Object.entries(transport.env_http_headers || {})) {
      if (effectiveEnvironment[variable]) headers[header] = effectiveEnvironment[variable];
    }
    if (transport.bearer_token_env_var && effectiveEnvironment[transport.bearer_token_env_var]) {
      headers.Authorization = `Bearer ${effectiveEnvironment[transport.bearer_token_env_var]}`;
    }
    if (helper) {
      const raw = await command('/bin/sh', ['-c', helper], { timeout: 10000 });
      const supplied = rpcPayload(raw);
      if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)
        || Object.values(supplied).some(value => typeof value !== 'string')) throw new Error('Invalid headers helper output');
      Object.assign(headers, supplied);
    }
    return headers;
  }

  function httpState(status) {
    if (status === 401 || status >= 300 && status < 400) return { state: 'needs_auth', code: 'authentication_required' };
    if (status === 403) return { state: 'forbidden', code: 'permission_denied' };
    return { state: 'unavailable', code: 'upstream_error' };
  }

  async function checkConnection(connector) {
    const transport = await mcpConfiguration(connector);
    const headers = await mcpHeaders(transport, connector);
    if (!Object.keys(headers).length) return { state: 'configured', code: 'codex_oauth_managed' };
    const rpc = (id, method, params, sessionId, protocolVersion) => request(transport.url, {
      trusted: true, messageId: id,
      headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
      body: { jsonrpc: '2.0', id, method, params },
    });
    const initialized = await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'task-platform-connector-check', version: '1.0' },
    });
    if (initialized.status !== 200) return { ...httpState(initialized.status), httpStatus: initialized.status };
    const initialization = rpcPayload(initialized.text);
    if (!initialization?.result?.protocolVersion || initialization.error) return { state: 'unavailable', code: 'invalid_mcp_response' };
    const sessionId = initialized.headers['mcp-session-id'];
    const sessionHeaders = { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      'MCP-Protocol-Version': initialization.result.protocolVersion, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) };
    try {
      const notification = await request(transport.url, { trusted: true, headers: sessionHeaders,
        body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
      if (notification.status < 200 || notification.status >= 300) return { ...httpState(notification.status), httpStatus: notification.status };
      const response = await rpc(2, 'tools/list', {}, sessionId, initialization.result.protocolVersion);
      if (response.status !== 200) return { ...httpState(response.status), httpStatus: response.status };
      const payload = rpcPayload(response.text);
      if (!Array.isArray(payload?.result?.tools) || payload.error) return { state: 'unavailable', code: 'invalid_mcp_response' };
      return { state: 'healthy', code: 'mcp_tools_available', toolCount: payload.result.tools.length, httpStatus: 200 };
    } finally {
      if (sessionId) await request(transport.url, { trusted: true, method: 'DELETE', headers: sessionHeaders, timeoutMs: 2000 }).catch(() => {});
    }
  }

  async function checkCicd(connector) {
    let raw;
    try { raw = await command('bash', [sessionScript, 'verify'], { timeout: 65000, jsonOutput: true, env: { CICD_PROJECT: connector.project } }); }
    catch (error) {
      raw = rpcPayload(error.stdout) ? error.stdout : error.stderr;
      if (!raw) throw error;
    }
    const payload = rpcPayload(raw);
    const preflight = payload?.api_preflight;
    if (payload?.profile_refresh?.status === 'failed') return { state: 'unavailable', code: 'cicd_check_failed' };
    if (preflight?.api_ok === true && preflight.json_response === true && preflight.http_status === 200 && preflight.code === 200) {
      return { state: 'healthy', code: 'cicd_preflight_passed', httpStatus: 200 };
    }
    if (preflight?.code === 403 || preflight?.http_status === 403) return { state: 'forbidden', code: 'permission_denied', httpStatus: 403 };
    if (preflight?.json_response === false || preflight?.http_status === 401 || payload?.auth_error) {
      return { state: 'needs_auth', code: 'authentication_required' };
    }
    return { state: 'unavailable', code: 'cicd_check_failed' };
  }

  async function check(connector) {
    enabled(connector);
    const key = `${connector.id}:${connector.version}`;
    if (checking.has(key)) return checking.get(key);
    if (checking.size >= 4) throw connectorError('Connector checks are busy; retry shortly', 429);
    const operation = (async () => {
      const started = Date.now();
      let result;
      try {
        if (connector.type === 'connection') result = await checkConnection(connector);
        else if (connector.type === 'cicd-sso') result = await checkCicd(connector);
        else {
          const response = await request(connector.healthUrl);
          result = response.status >= 200 && response.status < 300
            ? { state: 'reachable', code: 'http_reachable', httpStatus: response.status }
            : { ...httpState(response.status), httpStatus: response.status };
        }
      } catch (error) {
        result = { state: 'unavailable', code: error.killed || /timeout|timed out/i.test(error.message) ? 'check_timeout' : 'check_failed' };
      }
      return { ...result, checkedAt: new Date().toISOString(), durationMs: Date.now() - started };
    })();
    checking.set(key, operation);
    try { return await operation; } finally { checking.delete(key); }
  }

  async function authorize(connector) {
    enabled(connector);
    if (connector.type === 'cicd-sso') {
      if (!browserStarting) {
        browserStarting = command('bash', [sessionScript, 'start'], { timeout: 45000 }).finally(() => { browserStarting = null; });
      }
      let raw;
      try { raw = await browserStarting; } catch { throw connectorError('Unable to start the maintained CICD login browser', 503); }
      const address = /^novnc_url=(https:\/\/[^\s]+)$/m.exec(raw)?.[1];
      if (!address) throw connectorError('The CICD login browser did not return an address', 503);
      const expiresAt = /^login_expires_at=(\S+)$/m.exec(raw)?.[1];
      if (expiresAt) {
        return { mode: 'browser', url: connectorUrl(address, true), expiresAt, code: 'cicd_manual_login' };
      }
      let password;
      try { password = (await command('bash', [sessionScript, 'password'])).trim(); }
      catch { throw connectorError('The CICD browser credential is unavailable', 503); }
      return { mode: 'browser', url: connectorUrl(address, true), password, code: 'cicd_manual_login' };
    }
    if (connector.type === 'connection') {
      let transport;
      try { transport = await mcpConfiguration(connector); }
      catch { throw connectorError('Configure the existing Connection MCP server before authorizing', 409); }
      const url = connector.authorizationUrl || new URL('/connection', transport.url).href;
      return { mode: 'external', url, code: 'connection_manual_login' };
    }
    if (!connector.authorizationUrl) throw connectorError('This connector has no authorization URL');
    return { mode: 'external', url: connector.authorizationUrl, code: 'manual_login' };
  }

  async function complete(connector) {
    enabled(connector);
    if (connector.type === 'cicd-sso') {
      try { await command('bash', [sessionScript, 'stop'], { timeout: 15000 }); }
      catch { throw connectorError('Unable to close the CICD login browser; retry before checking', 503); }
    }
    return check(connector);
  }

  return { check, authorize, complete };
}

module.exports = { createConnectorRuntime };
