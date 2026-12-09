const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createGlobalEnvironmentStore } = require('../src/global-environment');

function fixture(context) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT)');
  context.after(() => db.close());
  const events = [];
  const options = { database: () => db, audit: event => events.push(event) };
  return { db, options, events, store: createGlobalEnvironmentStore(options) };
}

test('global variable CRUD persists once, hides values, preserves blank edits and never modifies the host environment', context => {
  const { store, options, events } = fixture(context);
  const before = process.env.GLOBAL_ENV_FIXTURE;
  assert.deepEqual(store.list(), { version: 0, variables: [] });
  const created = store.create({ name: 'GLOBAL_ENV_FIXTURE', value: 'private-fixture-value', version: 0 });
  assert.equal(created.version, 1);
  assert.equal(created.variables[0].hasValue, true);
  assert.equal(JSON.stringify(created).includes('private-fixture-value'), false);
  assert.equal(store.values().GLOBAL_ENV_FIXTURE, 'private-fixture-value');
  store.update('GLOBAL_ENV_FIXTURE', { version: 1 });
  assert.equal(store.values().GLOBAL_ENV_FIXTURE, 'private-fixture-value');
  store.update('GLOBAL_ENV_FIXTURE', { version: 2, value: 'replacement-fixture-value' });
  assert.equal(createGlobalEnvironmentStore(options).values().GLOBAL_ENV_FIXTURE, 'replacement-fixture-value');
  assert.equal(process.env.GLOBAL_ENV_FIXTURE, before);
  const empty = store.update('GLOBAL_ENV_FIXTURE', { version: 3, value: '' });
  assert.equal(empty.variables[0].hasValue, false);
  assert.equal(store.values().GLOBAL_ENV_FIXTURE, '');
  assert.deepEqual(store.remove('GLOBAL_ENV_FIXTURE', { version: 4 }), { version: 5, variables: [] });
  assert.equal(JSON.stringify(events).includes('private-fixture-value'), false);
  assert.equal(JSON.stringify(events).includes('replacement-fixture-value'), false);
});

test('stale global edits and audit failures cannot overwrite existing variables', context => {
  const { store, options } = fixture(context);
  store.create({ name: 'CONNECTION_TOKEN', value: 'original-fixture', version: 0 });
  assert.throws(() => store.update('CONNECTION_TOKEN', { version: 0, value: 'stale' }), { statusCode: 409 });
  assert.throws(() => store.remove('CONNECTION_TOKEN', { version: 0 }), { statusCode: 409 });
  const failing = createGlobalEnvironmentStore({ ...options, audit() { throw new Error('audit fixture failure'); } });
  assert.throws(() => failing.update('CONNECTION_TOKEN', { version: 1, value: 'must-roll-back' }), /audit fixture failure/);
  assert.equal(store.values().CONNECTION_TOKEN, 'original-fixture');
  assert.equal(store.list().version, 1);
});

test('global values are literal strings with bounded size and conventional names', context => {
  const { store } = fixture(context);
  for (const input of [
    { name: 'INVALID NAME', value: 'private-fixture' }, { name: '1INVALID', value: 'private-fixture' },
    { name: 'VALID', value: 'private\0fixture' }, { name: 'VALID', value: 123 },
    { name: 'VALID', value: 'x'.repeat(65537) }, { name: 'VALID', value: 'private-fixture', command: 'not-supported' },
  ]) assert.throws(() => store.create({ version: 0, ...input }), error => error.statusCode === 400 && !error.message.includes('private-fixture'));
  store.create({ name: 'LITERAL', value: '${HOME}; $(touch never-run)\nsecond-line', version: 0 });
  assert.equal(store.values().LITERAL, '${HOME}; $(touch never-run)\nsecond-line');
  assert.throws(() => store.update('LITERAL', { name: 'OTHER', version: 1 }), { statusCode: 400 });
  assert.throws(() => store.create({ name: 'LITERAL', value: 'duplicate', version: 1 }), { statusCode: 409 });
  assert.throws(() => store.remove('MISSING', { version: 1 }), { statusCode: 404 });
});

test('global environment maintenance gates and corrupted data never expose stored values', context => {
  const { store, db, options } = fixture(context);
  const locked = createGlobalEnvironmentStore({ ...options, assertWritable() { throw Object.assign(new Error('maintenance'), { statusCode: 503 }); } });
  assert.throws(() => locked.create({ version: 0, name: 'TOKEN', value: 'private-fixture' }), { statusCode: 503 });
  store.create({ version: 0, name: 'TOKEN', value: 'private-fixture' });
  db.prepare('UPDATE metadata SET value=?').run('private-fixture invalid JSON');
  assert.throws(() => store.list(), error => error.statusCode === 500 && !error.message.includes('private-fixture'));
});

test('business environment cannot replace platform paths or managed identities, including persisted legacy values', context => {
  const { store, db } = fixture(context);
  const reserved = ['CODEX_DESK_DATA_DIR', 'CODEX_DESK_RUNTIME_DIR', 'CODEX_TASK_SESSIONS_DIR', 'CODEX_TASK_ID',
    'SOURCE_CODEX_HOME', 'WORKSPACE_CODEX_SKILLS_DIR', 'CODEX_HOME', 'CODEX_BIN', 'WECOM_BRIDGE_SOURCE_DIR',
    'CODEX_ACTIVE_SKILL_IDS', 'CODEX_SKILL_SNAPSHOT', 'CODEX_ALLOW_ROOT_EXECUTION', 'BRIDGE_RUNTIME_ROOT',
    'CODEX_REQUIRE_WEB_SUPERVISOR', 'CODEX_HOST_LAUNCHER_PID'];
  for (const name of reserved) {
    assert.throws(() => store.create({ name, value: '/other-runtime', version: 0 }), { statusCode: 400 });
  }
  db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)').run('platform_global_environment_v1', JSON.stringify({
    version: 5, variables: [...reserved.map(name => ({ name, value: '/old-override', updatedAt: '' })),
      { name: 'BUSINESS_TOKEN', value: 'business-fixture', updatedAt: '' }],
  }));
  assert.equal(store.list().variables.length, reserved.length + 1, '旧配置仍可查看和清理');
  assert.deepEqual(store.values(), { BUSINESS_TOKEN: 'business-fixture' }, '所有执行入口只收到业务配置');
  assert.throws(() => store.update('CODEX_DESK_DATA_DIR', { version: 5, value: '/another' }), { statusCode: 400 });
  store.remove('CODEX_DESK_DATA_DIR', { version: 5 });
  assert.equal(store.list().variables.some(variable => variable.name === 'CODEX_DESK_DATA_DIR'), false);
});
