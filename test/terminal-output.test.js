'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createTerminalOutput, ACK_WINDOW_BYTES, FRAME_BYTES } = require('../src/terminal-output');
const { WebSocket, WebSocketServer } = require('ws');
const { once } = require('node:events');

class Socket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.messages = []; this.bufferedAmount = 0; }
  send(value, options, callback) { this.messages.push(value); callback?.(); }
  close(code) { this.code = code; this.readyState = 3; this.emit('close'); }
  controls(type) { return this.messages.filter(value => typeof value === 'string').map(value => JSON.parse(value)).filter(value => value.type === type); }
  get bytes() { return Buffer.concat(this.messages.filter(Buffer.isBuffer)); }
}

test('tiny retained chunks replay in bounded frames with exact resume and acknowledgement offsets', () => {
  const output = createTerminalOutput(), socket = new Socket();
  const piece = Buffer.from('terminal replay 你好\n');
  const expected = Buffer.concat(Array.from({ length: 80000 }, () => piece));
  for (let index = 0; index < 80000; index++) output.append(piece);
  const view = output.attach(socket, { protocol: 2 });
  const streamId = socket.controls('view_start')[0].streamId;
  let offset = 0;
  while (!output.inputReady(socket)) {
    offset += socket.messages.filter(Buffer.isBuffer).reduce((sum, value) => sum + value.length, 0);
    socket.messages = [];
    assert.ok(output.acknowledge(socket, { viewId: view.viewId, offset }));
  }
  assert.equal(offset, expected.length);
  socket.close();
  const all = new Socket();
  output.attach(all);
  assert.deepEqual(all.bytes, expected);
  assert.equal(all.messages.filter(Buffer.isBuffer).length, Math.ceil(expected.length / FRAME_BYTES));
  all.close();
  const resumeOffset = piece.length * 13579 + 1;
  const tail = new Socket(); output.attach(tail, { protocol: 2, resumeStreamId: streamId, resumeOffset });
  const tailView = tail.controls('view_start')[0];
  let received = tail.bytes.length;
  while (!output.inputReady(tail)) {
    output.acknowledge(tail, { viewId: tailView.viewId, offset: resumeOffset + received });
    received = tail.bytes.length;
  }
  assert.equal(tailView.reset, false);
  assert.deepEqual(tail.bytes, expected.subarray(resumeOffset));
  tail.close();
});

test('live viewers retain their cursor while old tiny chunks are pruned and compacted', () => {
  const output = createTerminalOutput({ maxReplayBytes: 128 }), socket = new Socket();
  const view = output.attach(socket, { protocol: 2 });
  let offset = 0;
  for (let index = 0; index < 18000; index++) {
    const piece = Buffer.from(String(index % 10));
    output.append(piece);
    assert.deepEqual(socket.messages.filter(Buffer.isBuffer).at(-1), piece);
    output.acknowledge(socket, { viewId: view.viewId, offset: ++offset });
    socket.messages = [];
  }
  assert.equal(output.retainedBytes, 128);
  socket.close();
  const latest = new Socket(); output.attach(latest);
  assert.equal(latest.bytes.length, 128);
  assert.equal(latest.bytes.toString(), Array.from({ length: 128 }, (_, index) => String((18000 - 128 + index) % 10)).join(''));
  latest.close();
});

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

test('a current screen bypasses old redraws and waits for rendering before live output', () => {
  const output = createTerminalOutput(), socket = new Socket();
  const history = Buffer.alloc(3 * 1024 * 1024, 'h');
  output.append(history);
  const screen = { offset: history.length, cols: 100, rows: 30, data: 'latest screen' };
  const view = output.attach(socket, { protocol: 2, screen });
  assert.deepEqual(socket.controls('view_start')[0].screen, screen);
  assert.equal(socket.bytes.length, 0, '历史重绘不应挡住当前画面');
  assert.equal(output.inputReady(socket), false, '画面尚未渲染时不能开放输入');
  output.append('new live output');
  assert.equal(socket.bytes.length, 0, '实时输出应在画面恢复之后交付');
  output.acknowledge(socket, { viewId: view.viewId, offset: screen.offset });
  assert.equal(socket.bytes.toString(), 'new live output');
  assert.equal(output.inputReady(socket), true);
  socket.close();
});

test('reconnecting the same stream sends only missing output and preserves the renderer', () => {
  const output = createTerminalOutput(), first = new Socket();
  output.append('already rendered');
  output.attach(first, { protocol: 2 });
  const start = first.controls('view_start')[0];
  const offset = first.bytes.length;
  first.close();
  output.append('missing suffix');
  const next = new Socket();
  output.attach(next, { protocol: 2, resumeStreamId: start.streamId, resumeOffset: offset,
    screen: { offset: offset + 14, data: 'unused screen' } });
  assert.equal(next.controls('view_start')[0].reset, false);
  assert.equal(next.controls('view_start')[0].screen, undefined);
  assert.equal(next.bytes.toString(), 'missing suffix', '断线续传不能重播已显示内容');
  next.close();
});

test('CLI exit waits for the screen acknowledgement and remains the final view state', () => {
  const output = createTerminalOutput(), socket = new Socket();
  output.append('old redraw');
  const view = output.attach(socket, { protocol: 2,
    screen: { offset: 10, cols: 100, rows: 30, data: 'final screen' } });
  output.control({ type: 'status', state: 'ended' });
  assert.equal(socket.controls('status').length, 0, '画面尚未恢复时不能提前显示结束');
  output.acknowledge(socket, { viewId: view.viewId, offset: 10 });
  assert.equal(socket.controls('status').at(-1).state, 'ended');
  assert.equal(socket.controls('view_ready').length, 0, '已退出的终端不能重新进入已连接状态');
  socket.close();
});

test('expired positions and a replaced stream restore a new screen instead of skipping output', () => {
  for (const replaced of [false, true]) {
    const output = createTerminalOutput({ maxReplayBytes: 16 }), first = new Socket();
    output.attach(first, { protocol: 2 });
    const start = first.controls('view_start')[0];
    first.close();
    output.append(Buffer.alloc(32, 'x'));
    const next = new Socket();
    output.attach(next, { protocol: 2, resumeStreamId: replaced ? 'old-terminal' : start.streamId, resumeOffset: 0,
      screen: { offset: 32, cols: 100, rows: 30, data: 'current state' } });
    assert.equal(next.controls('view_start')[0].reset, true);
    assert.equal(next.controls('view_start')[0].screen.data, 'current state');
    assert.equal(next.bytes.length, 0);
    next.close();
  }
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
