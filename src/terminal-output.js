'use strict';

const crypto = require('crypto');

const FRAME_BYTES = 32 * 1024;
const ACK_WINDOW_BYTES = 256 * 1024;
const SOCKET_BUFFER_BYTES = 512 * 1024;
const STALL_MS = 15000;

function createTerminalOutput(options = {}) {
  const maxReplayBytes = options.maxReplayBytes || 64 * 1024 * 1024;
  const maxClients = options.maxClients || 4;
  const chunks = [];
  const clients = new Map();
  let totalBytes = 0;
  let retainedBytes = 0;
  let ended = null;

  function detach(socket) {
    const client = clients.get(socket);
    if (!client) return;
    clearTimeout(client.timer);
    clients.delete(socket);
    for (const resolve of client.waiters) resolve(false);
    client.waiters.clear();
  }

  function fail(client, message) {
    if (!clients.has(client.socket)) return;
    try {
      if ((client.socket.bufferedAmount || 0) < SOCKET_BUFFER_BYTES) client.socket.send(JSON.stringify({
        type: 'error', code: 'output_backpressure', retryable: false, message,
      }));
      client.socket.close(4008, 'Terminal output paused; reconnect manually');
    } catch { /* A broken socket cannot receive the final explanation. */ }
    finally { detach(client.socket); }
  }

  function schedule(client) {
    if (client.timer || !clients.has(client.socket)) return;
    client.timer = setTimeout(() => { client.timer = null; pump(client); }, 25);
    client.timer.unref?.();
  }

  function pump(client) {
    if (client.pumping || client.socket.readyState !== 1 || !clients.has(client.socket)) return;
    client.pumping = true;
    try {
      const first = chunks[0]?.start ?? totalBytes;
      if (client.cursor < first) {
        fail(client, 'Terminal output exceeded the replay window. Reconnect to restore the current view.');
        return;
      }
      const buffered = () => Number(client.socket.bufferedAmount || 0);
      while (client.cursor < totalBytes && buffered() + FRAME_BYTES <= SOCKET_BUFFER_BYTES
        && (!client.acknowledged || client.cursor - client.ack < ACK_WINDOW_BYTES)) {
        const entry = chunks.find(chunk => chunk.start <= client.cursor && chunk.end > client.cursor);
        if (!entry) break;
        const count = Math.min(FRAME_BYTES, entry.end - client.cursor,
          client.acknowledged ? ACK_WINDOW_BYTES - (client.cursor - client.ack) : FRAME_BYTES);
        const bytes = entry.bytes.subarray(client.cursor - entry.start, client.cursor - entry.start + count);
        client.cursor += count;
        client.socket.send(bytes, { binary: true }, error => {
          if (error) { fail(client, 'Terminal output connection failed. Reconnect to continue viewing.'); return; }
          if (!client.acknowledged) { client.ack = client.cursor; client.lastProgress = Date.now(); }
          if (!client.pumping) pump(client);
        });
      }
      if (buffered() < SOCKET_BUFFER_BYTES) {
        for (const [key, value] of client.controls) {
          if (value.type === 'status' && value.state === 'ended' && (client.cursor < totalBytes || client.ack < totalBytes)) continue;
          client.socket.send(JSON.stringify(value));
          client.controls.delete(key);
        }
      }
      if (client.cursor >= client.replayEnd && client.ack >= client.replayEnd && !client.replayFinished) {
        client.replayFinished = true;
        if (client.acknowledged && !ended) client.socket.send(JSON.stringify({ type: 'view_ready', viewId: client.viewId }));
      }
      if (client.cursor === totalBytes && client.ack >= totalBytes) {
        for (const resolve of client.waiters) resolve(true);
        client.waiters.clear();
      }
      if (client.cursor < totalBytes || client.ack < client.cursor || client.controls.size) {
        if (client.waitingSince === null) client.waitingSince = Date.now();
        if (Date.now() - Math.max(client.waitingSince, client.lastProgress) >= (options.stallMs || STALL_MS)) {
          fail(client, 'Terminal output is paused because this connection is too slow. Reconnect when ready.');
        } else schedule(client);
      } else client.waitingSince = null;
    } catch {
      fail(client, 'Terminal output connection failed. Reconnect to continue viewing.');
    } finally { client.pumping = false; }
  }

  function attach(socket, connection = {}) {
    if (clients.size >= maxClients) throw Object.assign(new Error('Too many viewers for this terminal'), { statusCode: 429 });
    const offset = chunks[0]?.start ?? totalBytes;
    const client = { socket, viewId: crypto.randomUUID(), cursor: offset, ack: offset,
      acknowledged: connection.protocol === 2, replayEnd: totalBytes, replayFinished: false,
      lastProgress: Date.now(), waitingSince: null, pumping: false, timer: null, controls: new Map(), waiters: new Set() };
    clients.set(socket, client);
    socket.once('close', () => detach(socket));
    socket.once('error', () => detach(socket));
    if (client.acknowledged) socket.send(JSON.stringify({ type: 'view_start', version: 2, viewId: client.viewId,
      taskCreatedAt: connection.taskCreatedAt || '', reset: true, offset }));
    if (ended) client.controls.set('status', ended);
    pump(client);
    return client;
  }

  function append(value) {
    const bytes = Buffer.from(value);
    if (!bytes.length) return;
    totalBytes += bytes.length;
    const retained = bytes.length > maxReplayBytes ? Buffer.from(bytes.subarray(-maxReplayBytes)) : bytes;
    chunks.push({ start: totalBytes - retained.length, end: totalBytes, bytes: retained });
    retainedBytes += retained.length;
    while (retainedBytes > maxReplayBytes && chunks.length > 1) retainedBytes -= chunks.shift().bytes.length;
    for (const client of clients.values()) pump(client);
  }

  function acknowledge(socket, message) {
    const client = clients.get(socket);
    if (!client || !client.acknowledged || message.viewId !== client.viewId) return false;
    if (!Number.isSafeInteger(message.offset) || message.offset < client.ack || message.offset > client.cursor) {
      socket.close(1008, 'Invalid terminal output acknowledgement'); detach(socket); return false;
    }
    if (message.offset > client.ack) { client.ack = message.offset; client.lastProgress = Date.now(); }
    pump(client);
    return true;
  }

  function control(value) {
    if (value.type === 'status' && value.state === 'ended') ended = value;
    for (const client of clients.values()) { client.controls.set(value.type, value); pump(client); }
  }

  function drained(socket) {
    const client = clients.get(socket);
    if (!client || client.cursor === totalBytes && client.ack >= totalBytes) return Promise.resolve(Boolean(client));
    return new Promise(resolve => client.waiters.add(resolve));
  }

  return { attach, append, acknowledge, control, drained, detach,
    inputReady(socket) { return clients.get(socket)?.replayFinished === true; },
    get retainedBytes() { return retainedBytes; }, get clientCount() { return clients.size; } };
}

module.exports = { createTerminalOutput, FRAME_BYTES, ACK_WINDOW_BYTES, SOCKET_BUFFER_BYTES };
