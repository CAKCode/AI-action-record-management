const STORAGE_KEY = 'platform_global_environment_v1';
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PLATFORM_ENVIRONMENT = /^(?:CODEX_DESK_|CODEX_TASK_|CODEX_SKILL_|CODEX_HOST_|CODEX_WEB_|WECOM_BRIDGE_|BRIDGE_)/;
const PLATFORM_ENVIRONMENT_NAMES = new Set([
  'SOURCE_CODEX_HOME', 'WORKSPACE_CODEX_SKILLS_DIR', 'CODEX_HOME', 'CODEX_BIN',
  'CODEX_ACTIVE_SKILL_IDS', 'CODEX_ALLOW_ROOT_EXECUTION',
  'CODEX_REQUIRE_HOST_LAUNCHER', 'CODEX_REQUIRE_WEB_SUPERVISOR',
]);
const platformEnvironmentName = name => PLATFORM_ENVIRONMENT.test(name) || PLATFORM_ENVIRONMENT_NAMES.has(name);

function configurationError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, expected: true, expose: true });
}

function validateEnvironmentName(name) {
  if (typeof name !== 'string' || !ENVIRONMENT_NAME.test(name)) throw configurationError('Invalid environment variable name');
  return name;
}

function createGlobalEnvironmentStore({ database, assertWritable = () => {}, audit = () => {} }) {
  function read(db) {
    const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(STORAGE_KEY);
    if (!row) return { version: 0, variables: [] };
    let configuration;
    try { configuration = JSON.parse(row.value); } catch { throw configurationError('Global environment configuration is invalid', 500); }
    if (!configuration || !Number.isSafeInteger(configuration.version) || configuration.version < 0 || !Array.isArray(configuration.variables)) {
      throw configurationError('Global environment configuration is invalid', 500);
    }
    if (configuration.variables.some(variable => !variable || typeof variable.name !== 'string' || !ENVIRONMENT_NAME.test(variable.name)
      || typeof variable.value !== 'string' || variable.value.includes('\0'))) {
      throw configurationError('Global environment configuration is invalid', 500);
    }
    return configuration;
  }
  function present(configuration) {
    return { version: configuration.version, variables: configuration.variables
      .map(({ name, value, updatedAt }) => ({ name, hasValue: Boolean(value), updatedAt }))
      .sort((left, right) => left.name.localeCompare(right.name)) };
  }
  function mutate(name, input, context, operation) {
    validateEnvironmentName(name);
    if (operation !== 'delete' && platformEnvironmentName(name)) {
      throw configurationError('Platform runtime variables cannot be overridden by global business environment');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['version', 'name', 'value'].includes(key))) throw configurationError('Invalid environment configuration');
    if (input.name !== undefined && input.name !== name) throw configurationError('Environment variable names cannot be changed');
    const db = database();
    return db.transaction(() => {
      assertWritable(db);
      const configuration = read(db);
      if (input.version !== configuration.version) throw configurationError('Global configuration changed; refresh before retrying', 409);
      const existing = configuration.variables.find(variable => variable.name === name);
      if (operation === 'create' && existing) throw configurationError('Environment variable already exists', 409);
      if (operation !== 'create' && !existing) throw configurationError('Environment variable not found', 404);
      const value = input.value === undefined ? existing?.value : input.value;
      if (operation !== 'delete' && (typeof value !== 'string' || Buffer.byteLength(value) > 65536 || value.includes('\0'))) {
        throw configurationError('Environment values must be strings of at most 64 KiB without NUL characters');
      }
      const variables = configuration.variables.filter(variable => variable.name !== name);
      if (operation !== 'delete') variables.push({ name, value, updatedAt: new Date().toISOString() });
      if (variables.length > 200 || Buffer.byteLength(JSON.stringify(variables)) > 256 * 1024) {
        throw configurationError('Global environment exceeds the 200-variable or 256 KiB limit');
      }
      const next = { version: configuration.version + 1, variables };
      db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(STORAGE_KEY, JSON.stringify(next));
      audit({ scope: 'configuration', entityType: 'environment', entityId: name,
        kind: `global_environment.${operation === 'delete' ? 'deleted' : 'saved'}`,
        message: `${operation === 'delete' ? 'Removed' : 'Saved'} global environment variable ${name}`,
        actor: context.actor, requestId: context.requestId, payload: { name, operation } }, db);
      return present(next);
    }).immediate();
  }
  return {
    list: () => present(read(database())),
    // Old configurations remain visible and removable, but cannot redirect child helpers.
    values: () => Object.fromEntries(read(database()).variables.filter(variable => !platformEnvironmentName(variable.name))
      .map(variable => [variable.name, variable.value])),
    create: (input, context = {}) => mutate(input?.name, input, context, 'create'),
    update: (name, input, context = {}) => mutate(name, input, context, 'update'),
    remove: (name, input, context = {}) => mutate(name, input, context, 'delete'),
  };
}

function readGlobalEnvironmentValues() {
  const { getDatabase } = require('./database');
  return createGlobalEnvironmentStore({ database: getDatabase }).values();
}

module.exports = { configurationError, validateEnvironmentName, createGlobalEnvironmentStore, readGlobalEnvironmentValues };
