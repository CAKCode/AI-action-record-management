const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const http = require('node:http');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { connectorRequest } = require('../src/connector-http');
const { createConnectorRuntime } = require('../src/connector-runtime');

test('the total deadline covers DNS, frees check slots and discards late lookup results', async context => {
  const lookups = [];
  context.mock.method(dns, 'lookup', () => new Promise(resolve => lookups.push(resolve)));
  let requests = 0;
  context.mock.method(http, 'request', () => { requests++; throw new Error('Late DNS must not open a socket'); });
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const runtime = createConnectorRuntime({ request: (url, options) => connectorRequest(url, { ...options, trusted: true, timeoutMs: 30 }) });
  const connector = id => ({ id, version: 1, type: 'http', enabled: true, healthUrl: 'http://fixture.invalid/health' });
  let finished = 0;
  const checks = Array.from({ length: 4 }, (_, index) => runtime.check(connector(String(index))).then(value => { finished++; return value; }));
  try {
    context.mock.timers.tick(31);
    await nextTurn();
    assert.equal(finished, 4, 'DNS 等待必须计入请求总预算，并释放四个检查槽位');
    const results = await Promise.all(checks);
    assert.ok(results.every(result => result.code === 'check_timeout'));
    const fifth = runtime.check(connector('fifth'));
    context.mock.timers.tick(31);
    assert.equal((await fifth).code, 'check_timeout', '后续检查不应被旧 DNS 请求挡成 429');
  } finally {
    lookups.forEach(resolve => resolve([{ address: '127.0.0.1', family: 4 }]));
    await Promise.all(checks);
    await nextTurn();
  }
  assert.equal(requests, 0, '超时后的 DNS 结果不能再建立 HTTP 请求');
});
