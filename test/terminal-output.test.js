'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createTerminalOutput, ACK_WINDOW_BYTES } = require('../src/terminal-output');
const { WebSocket, WebSocketServer } = require('ws');
const { once } = require('node:events');

class Socket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.messages = []; this.bufferedAmount = 0; }
  send(value, options, callback) { this.messages.push(value); callback?.(); }
  close(code) { this.code = code; this.readyState = 3; this.emit('close'); }
  controls(type) { return this.messages.filter(value => typeof value === 'string').map(value => JSON.parse(value)).filter(value => value.type === type); }
  get bytes() { return Buffer.concat(this.messages.filter(Buffer.isBuffer)); }
}

test('a slow renderer cannot accumulate unlimited output while another viewer progresses', () => {
  const output = createTerminalOutput();
  const slow = new Socket(), fast = new Socket();
  const slowView = output.attach(slow, { protocol: 2 }), fastView = output.attach(fast, { protocol: 2 });
  for (let index = 0; index < 40; index++) {
    output.append(Buffer.alloc(32 * 1024, 'x'));
    output.acknowledge(fast, { viewId: fastView.viewId, offset: fast.bytes.length });
  }
  assert.equal(slow.bytes.length, ACK_WINDOW_BYTES);
  assert.equal(fast.bytes.length, 40 * 32 * 1024);
  output.acknowledge(slow, { viewId: slowView.viewId, offset: slow.bytes.length });
  assert.equal(slow.bytes.length, 2 * ACK_WINDOW_BYTES);
  slow.close(); fast.close();
});

test('ended follows the acknowledgement of the final output and stale view acknowledgements do nothing', () => {
  const output = createTerminalOutput(), socket = new Socket();
  const view = output.attach(socket, { protocol: 2 });
  output.append('final evidence');
  output.control({ type: 'status', state: 'ended' });
  assert.equal(socket.controls('status').length, 0);
  output.acknowledge(socket, { viewId: 'obsolete-view', offset: socket.bytes.length });
  assert.equal(socket.controls('status').length, 0);
  output.acknowledge(socket, { viewId: view.viewId, offset: socket.bytes.length });
  assert.equal(socket.controls('status').at(-1).state, 'ended');
  socket.close();
});

test('a replay window bounds even one oversized output chunk and tells lagging viewers to reconnect', () => {
  const output = createTerminalOutput({ maxReplayBytes: 64 * 1024 });
  const lagging = new Socket(); output.attach(lagging, { protocol: 2 });
  output.append(Buffer.alloc(1024 * 1024, 'a'));
  assert.equal(output.retainedBytes, 64 * 1024);
  assert.equal(lagging.code, 4008);
  const next = new Socket(); output.attach(next);
  assert.equal(next.bytes.length, 64 * 1024);
  next.close();
});

test('a renderer without progress is disconnected with a visible manual recovery reason', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const output = createTerminalOutput(), socket = new Socket();
  output.attach(socket, { protocol: 2 });
  output.append(Buffer.alloc(1024 * 1024, 'x'));
  t.mock.timers.tick(14999); assert.equal(socket.readyState, 1);
  t.mock.timers.tick(1000); assert.equal(socket.code, 4008);
  assert.equal(socket.controls('error').at(-1).retryable, false);
  assert.equal(output.clientCount, 0);
});

test('normal idle time is excluded from the timeout for pending output', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const output = createTerminalOutput(), socket = new Socket();
  const view = output.attach(socket, { protocol: 2 });
  t.mock.timers.tick(60000);
  output.append('output after thinking');
  assert.equal(socket.readyState, 1, '正常空闲后的第一段输出应等待浏览器确认');
  output.acknowledge(socket, { viewId: view.viewId, offset: socket.bytes.length });
  t.mock.timers.tick(60000);
  output.append('next turn');
  assert.equal(socket.readyState, 1);
  socket.close();
});

test('CLI exit during replay remains the final connection state', () => {
  const output = createTerminalOutput(), socket = new Socket();
  output.append('history');
  const view = output.attach(socket, { protocol: 2 });
  output.control({ type: 'status', state: 'ended' });
  output.acknowledge(socket, { viewId: view.viewId, offset: socket.bytes.length });
  const events = socket.messages.filter(value => typeof value === 'string').map(value => JSON.parse(value));
  assert.equal(events.at(-1).state, 'ended', '回放完成不能覆盖终端退出');
  socket.close();
});

test('a paused real TCP consumer keeps the server send queue bounded', async () => {
  const output = createTerminalOutput({ maxReplayBytes: 32 * 1024 * 1024 });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const client = new WebSocket('ws://127.0.0.1:' + server.address().port);
  const [socket] = await connected;
  await once(client, 'open');
  client._socket.pause();
  output.attach(socket);
  try {
    const chunk = Buffer.alloc(32 * 1024, 'x');
    for (let batch = 0; batch < 12; batch++) {
      for (let index = 0; index < 32; index++) output.append(chunk);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(socket.bufferedAmount <= 512 * 1024);
    assert.equal(output.retainedBytes, 12 * 1024 * 1024);
  } finally {
    client.terminate(); socket.terminate();
    await new Promise(resolve => server.close(resolve));
  }
});
