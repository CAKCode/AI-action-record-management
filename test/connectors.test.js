const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createConnectorStore, normalizeConnector, connectorUrl } = require('../src/connectors');
const { blockedAddress } = require('../src/connector-http');

function fixture(context) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT)');
  context.after(() => db.close());
  const events = [];
  const options = { database: () => db, audit: event => events.push(event) };
  return { options, events, db, store: createConnectorStore(options) };
}

test('connector changes persist and deleted presets do not reappear', context => {
  const { options, store, events } = fixture(context);
  assert.deepEqual(store.list().map(value => value.id), ['cicd-sso', 'connection']);
  assert.deepEqual(store.list(), store.list());
  store.remove('cicd-sso', 1);
  const created = store.create({ id: 'internal', name: '内网服务', type: 'http', healthUrl: 'http://10.90.0.184:8092/health' });
  const updated = store.update(created.id, { name: '新名称', version: created.version });
  assert.equal(updated.version, 2);
  const reloaded = createConnectorStore(options);
  assert.equal(reloaded.get('internal').name, '新名称');
  assert.deepEqual(reloaded.list().map(value => value.id), ['connection', 'internal']);
  assert.deepEqual(events.map(event => event.kind), ['connector.deleted', 'connector.created', 'connector.updated']);
});

test('stale edits, deletes and in-flight checks cannot overwrite changed configurations', context => {
  const { store } = fixture(context);
  const connector = store.get('connection');
  store.update(connector.id, { version: connector.version, name: 'Updated' });
  for (const operation of [
    () => store.update(connector.id, { version: connector.version, name: 'Stale' }),
    () => store.remove(connector.id, connector.version),
    () => store.saveCheck(connector.id, connector.version, { state: 'healthy' }),
  ]) assert.throws(operation, { statusCode: 409 });
  assert.equal(store.get(connector.id).lastCheck, null);
  store.remove(connector.id, 2);
  assert.throws(() => store.saveCheck(connector.id, 2, { state: 'healthy' }), { statusCode: 404 });
  assert.equal(store.list().length, 1);
});

test('check persistence and audit contain normalized outcomes, not credentials', context => {
  const { options, store, events } = fixture(context);
  const check = { state: 'needs_auth', code: 'authentication_required', checkedAt: new Date().toISOString(), durationMs: 10 };
  const updated = store.saveCheck('connection', 1, check, { actor: 'operator', requestId: 'test-check' });
  assert.equal(updated.version, 1);
  assert.deepEqual(createConnectorStore(options).get('connection').lastCheck, check);
  assert.deepEqual(events[0].payload, { state: check.state, code: check.code });
  assert.equal(events[0].requestId, 'test-check');
});

test('invalid input never mutates the registry and maintenance is respected', context => {
  const { store, options } = fixture(context);
  for (const input of [null, [], {}, { type: 'http', name: 'missing URL' },
    { type: 'connection', name: 'command', command: 'touch /tmp/unwanted' }]) {
    assert.throws(() => store.create(input), { statusCode: 400 });
  }
  assert.throws(() => store.update('connection', null), { statusCode: 400 });
  assert.throws(() => store.update('connection', { id: 'renamed', version: 1 }), { statusCode: 400 });
  assert.throws(() => store.create({ id: 'connection', type: 'connection', name: 'duplicate' }), { statusCode: 409 });
  const locked = createConnectorStore({ ...options, assertWritable() { throw Object.assign(new Error('maintenance'), { statusCode: 503 }); } });
  assert.throws(() => locked.remove('connection', 1), { statusCode: 503 });
  assert.equal(store.list().length, 2);
});

test('connector URLs allow ordinary internal services without accepting credentials or executable schemes', () => {
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com',
    'https://example.com/?access_token=secret', 'https://example.com/?Cookie=secret']) {
    assert.throws(() => connectorUrl(url), { statusCode: 400 });
  }
  assert.equal(connectorUrl('http://10.90.0.184:8091/#/overview'), 'http://10.90.0.184:8091/#/overview');
  assert.equal(blockedAddress('10.90.0.184'), false);
  assert.equal(blockedAddress('192.168.1.5'), false);
  for (const address of ['127.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fe80::1']) {
    assert.equal(blockedAddress(address), true, address);
  }
  assert.equal(normalizeConnector({ name: 'MCP', type: 'connection' }).mcpServer, 'connection');
});

test('switching connector types clears obsolete fields and checks', context => {
  const { store } = fixture(context);
  const connector = store.create({ id: 'switchable', name: 'Switchable', type: 'http', healthUrl: 'https://example.com/health' });
  store.saveCheck(connector.id, connector.version, { state: 'reachable', code: 'http_reachable' });
  const changed = store.update(connector.id, { version: 1, type: 'connection', project: 'old project no longer used' });
  assert.equal(changed.healthUrl, '');
  assert.equal(changed.project, '');
  assert.equal(changed.mcpServer, 'connection');
  assert.equal(changed.lastCheck, null);
});

test('Connection card edits store only the global reference and reject shadow credentials', context => {
  const { store, db, events } = fixture(context);
  const updated = store.update('connection', { version: 1, name: 'Global Connection', mcpServer: 'connection-work' });
  assert.equal(updated.mcpServer, 'connection-work');
  assert.equal(updated.version, 2);
  for (const input of [{ pat: 'must-not-be-stored' }, { authMode: 'pat' }]) {
    assert.throws(() => store.update('connection', { version: 2, ...input }), { statusCode: 400 });
  }
  const metadata = db.prepare('SELECT * FROM metadata').all();
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].key, 'platform_connectors_v1');
  assert.equal(JSON.stringify({ metadata, events }).includes('must-not-be-stored'), false);
  assert.equal(store.get('connection').version, 2);
});
