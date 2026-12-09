const crypto = require('node:crypto');

const STORAGE_KEY = 'platform_connectors_v1';
const TYPES = new Set(['cicd-sso', 'connection', 'http']);
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function connectorError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, expected: true, expose: true });
}

function connectorUrl(value, required = false) {
  if (value === '' || value == null) {
    if (required) throw connectorError('A URL is required');
    return '';
  }
  if (typeof value !== 'string' || value.length > 2048) throw connectorError('Invalid connector URL');
  let url;
  try { url = new URL(value); } catch { throw connectorError('Invalid connector URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
    || [...url.searchParams.keys()].some(key => /token|password|secret|cookie|^code$/i.test(key))) {
    throw connectorError('Use an HTTP(S) URL without credentials or secrets');
  }
  return url.href;
}

function normalizeConnector(input, existing = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw connectorError('Invalid connector');
  const allowed = new Set(['id', 'name', 'type', 'description', 'authorizationUrl', 'healthUrl', 'mcpServer', 'project', 'enabled', 'version']);
  if (Object.keys(input).some(key => !allowed.has(key))) throw connectorError('Unsupported connector field');
  const value = { ...existing, ...input };
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120) throw connectorError('Connector name must contain 1–120 characters');
  if (!TYPES.has(value.type)) throw connectorError('Unsupported connector type');
  if (value.description != null && (typeof value.description !== 'string' || value.description.length > 1000)) throw connectorError('Description exceeds 1000 characters');
  if (value.enabled != null && typeof value.enabled !== 'boolean') throw connectorError('enabled must be a boolean');
  const id = existing?.id || input.id || crypto.randomUUID();
  if (existing && input.id != null && input.id !== existing.id) throw connectorError('Connector ID cannot be changed');
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw connectorError('Invalid connector ID');
  const mcpServer = value.mcpServer || 'connection';
  const project = value.project || 'cloud-recording-edge';
  if (value.type === 'connection' && (typeof mcpServer !== 'string' || !ID_PATTERN.test(mcpServer))) throw connectorError('Invalid MCP server name');
  if (value.type === 'cicd-sso' && (typeof project !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(project))) throw connectorError('Invalid CICD project');
  return {
    id, name: value.name.trim(), type: value.type, description: value.description || '',
    authorizationUrl: value.type === 'cicd-sso' ? '' : connectorUrl(value.authorizationUrl),
    healthUrl: value.type === 'http' ? connectorUrl(value.healthUrl, true) : '',
    mcpServer: value.type === 'connection' ? mcpServer : '',
    project: value.type === 'cicd-sso' ? project : '',
    enabled: value.enabled !== false,
    version: (existing?.version || 0) + 1,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastCheck: null,
  };
}

function defaultConnectors() {
  return [
    normalizeConnector({ id: 'cicd-sso', name: 'CICD SSO', type: 'cicd-sso' }),
    normalizeConnector({ id: 'connection', name: 'Connection', type: 'connection' }),
  ];
}

function createConnectorStore({ database, assertWritable = () => {}, audit = () => {} }) {
  const presets = defaultConnectors();
  function read(db) {
    const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(STORAGE_KEY);
    if (!row) return structuredClone(presets);
    const value = JSON.parse(row.value);
    if (!Array.isArray(value)) throw connectorError('Connector configuration is invalid', 500);
    return value;
  }
  function write(db, connectors) {
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(STORAGE_KEY, JSON.stringify(connectors));
  }
  function get(id) {
    const connector = read(database()).find(value => value.id === id);
    if (!connector) throw connectorError('Connector not found', 404);
    return connector;
  }
  function mutate(id, input, context, deleting = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw connectorError('Invalid connector');
    const db = database();
    return db.transaction(() => {
      assertWritable(db);
      const connectors = read(db);
      const existing = id ? connectors.find(value => value.id === id) : null;
      if (id && !existing) throw connectorError('Connector not found', 404);
      if (existing && input.version !== existing.version) throw connectorError('Connector changed; refresh before retrying', 409);
      const connector = deleting ? existing : normalizeConnector(input, existing);
      if (!id && connectors.some(value => value.id === connector.id)) throw connectorError('Connector ID already exists', 409);
      if (!id && connectors.length >= 50) throw connectorError('At most 50 connectors are supported');
      const next = existing ? connectors.filter(value => value.id !== id) : [...connectors];
      if (!deleting) next.push(connector);
      write(db, next);
      audit({
        scope: 'connectors', entityType: 'connector', entityId: connector.id,
        kind: `connector.${deleting ? 'deleted' : existing ? 'updated' : 'created'}`,
        message: `${deleting ? 'Removed' : 'Saved'} connector ${connector.name}`,
        actor: context.actor, requestId: context.requestId,
        payload: { type: connector.type },
      }, db);
      return connector;
    }).immediate();
  }
  return {
    list: () => read(database()),
    get,
    create: (input, context = {}) => mutate(null, input, context),
    update: (id, input, context = {}) => mutate(id, input, context),
    remove: (id, version, context = {}) => mutate(id, { version }, context, true),
    saveCheck(id, version, check, context = {}) {
      const db = database();
      return db.transaction(() => {
        assertWritable(db);
        const connectors = read(db);
        const connector = connectors.find(value => value.id === id);
        if (!connector) throw connectorError('Connector not found', 404);
        if (connector.version !== version) throw connectorError('Connector changed during the check; refresh and retry', 409);
        connector.lastCheck = check;
        write(db, connectors);
        audit({ scope: 'connectors', entityType: 'connector', entityId: id, kind: 'connector.checked',
          message: `Checked connector ${connector.name}`, actor: context.actor, requestId: context.requestId,
          payload: { state: check.state, code: check.code } }, db);
        return connector;
      }).immediate();
    },
  };
}

module.exports = { connectorError, connectorUrl, normalizeConnector, createConnectorStore };
