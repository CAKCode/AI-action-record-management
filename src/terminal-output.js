'use strict';

const crypto = require('crypto');

const FRAME_BYTES = 32 * 1024;
const ACK_WINDOW_BYTES = 256 * 1024;
const SOCKET_BUFFER_BYTES = 512 * 1024;
const STALL_MS = 15000;

function createTerminalOutput(options = {}) {
  const maxReplayBytes = options.maxReplayBytes || 64 * 1024 * 1024;
  const maxClients = options.maxClients || 4;
  let chunks = [];
  let chunkBase = 0;
  let chunkHead = 0;
  const clients = new Map();
  const streamId = crypto.randomUUID();
  let totalBytes = 0;
  let retainedBytes = 0;
  let ended = null;

  function chunkAtOffset(offset) {
    let low = chunkHead, high = chunks.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (chunks[middle].end <= offset) low = middle + 1;
      else high = middle;
    }
    return chunkBase + low;
  }

  function readFrame(client, limit) {
    const parts = [];
    let count = 0;
    while (count < limit) {
      const entry = chunks[client.nextChunk - chunkBase];
      if (!entry) break;
      const length = Math.min(limit - count, entry.end - client.cursor);
      parts.push(entry.bytes.subarray(client.cursor - entry.start, client.cursor - entry.start + length));
      count += length;
      client.cursor += length;
      if (client.cursor === entry.end) client.nextChunk++;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, count);
  }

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
      const first = chunks[chunkHead]?.start ?? totalBytes;
      if (client.cursor < first) {
        fail(client, 'Terminal output exceeded the replay window. Reconnect to restore the current view.');
        return;
      }
      const buffered = () => Number(client.socket.bufferedAmount || 0);
      while (!client.snapshotPending && client.cursor < totalBytes && buffered() + FRAME_BYTES <= SOCKET_BUFFER_BYTES
        && (!client.acknowledged || client.cursor - client.ack < ACK_WINDOW_BYTES)) {
        const count = Math.min(FRAME_BYTES,
          client.acknowledged ? ACK_WINDOW_BYTES - (client.cursor - client.ack) : FRAME_BYTES);
        const bytes = readFrame(client, count);
        if (!bytes.length) break;
        client.socket.send(bytes, { binary: true }, error => {
          if (error) { fail(client, 'Terminal output connection failed. Reconnect to continue viewing.'); return; }
          if (!client.acknowledged) { client.ack = client.cursor; client.lastProgress = Date.now(); }
          if (!client.pumping) pump(client);
        });
      }
      if (buffered() < SOCKET_BUFFER_BYTES) {
        for (const [key, value] of client.controls) {
          if (value.type === 'status' && value.state === 'ended' && (client.snapshotPending || client.cursor < totalBytes || client.ack < totalBytes)) continue;
          client.socket.send(JSON.stringify(value));
          client.controls.delete(key);
        }
      }
      if (!client.snapshotPending && client.cursor >= client.replayEnd && client.ack >= client.replayEnd && !client.replayFinished) {
        client.replayFinished = true;
        if (client.acknowledged && !ended) client.socket.send(JSON.stringify({ type: 'view_ready', viewId: client.viewId }));
      }
      if (!client.snapshotPending && client.cursor === totalBytes && client.ack >= totalBytes) {
        for (const resolve of client.waiters) resolve(true);
        client.waiters.clear();
      }
      if (client.snapshotPending || client.cursor < totalBytes || client.ack < client.cursor || client.controls.size) {
        if (client.waitingSince === null) client.waitingSince = Date.now();
        if (Date.now() - Math.max(client.waitingSince, client.lastProgress) >= (options.stallMs || STALL_MS)) {
          fail(client, 'Terminal output is paused because this connection is too slow. Reconnect when ready.');
        } else schedule(client);
      } else client.waitingSince = null;
    } catch {
      fail(client, 'Terminal output connection failed. Reconnect to continue viewing.');
    } finally { client.pumping = false; }
  }

  function canResume(connection) {
    const first = chunks[chunkHead]?.start ?? totalBytes;
    return connection.protocol === 2 && connection.resumeStreamId === streamId
      && Number.isSafeInteger(connection.resumeOffset) && connection.resumeOffset >= first && connection.resumeOffset <= totalBytes;
  }

  function attach(socket, connection = {}) {
    if (clients.size >= maxClients) throw Object.assign(new Error('Too many viewers for this terminal'), { statusCode: 429 });
    const first = chunks[chunkHead]?.start ?? totalBytes;
    const resumable = canResume(connection);
    const candidate = connection.protocol === 2 && !resumable ? connection.screen : null;
    const screen = candidate && Number.isSafeInteger(candidate.offset) && candidate.offset >= first && candidate.offset <= totalBytes
      && Buffer.byteLength(JSON.stringify(candidate)) <= ACK_WINDOW_BYTES ? candidate : null;
    const offset = resumable ? connection.resumeOffset : screen?.offset ?? first;
    const client = { socket, viewId: crypto.randomUUID(), cursor: offset, ack: offset, nextChunk: chunkAtOffset(offset),
      acknowledged: connection.protocol === 2, replayEnd: totalBytes, replayFinished: false,
      snapshotPending: Boolean(screen),
      lastProgress: Date.now(), waitingSince: null, pumping: false, timer: null, controls: new Map(), waiters: new Set() };
    clients.set(socket, client);
    socket.once('close', () => detach(socket));
    socket.once('error', () => detach(socket));
    if (client.acknowledged) socket.send(JSON.stringify({ type: 'view_start', version: 2, viewId: client.viewId,
      taskCreatedAt: connection.taskCreatedAt || '', streamId, reset: !resumable, offset, ...(screen ? { screen } : {}) }));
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
    while (retainedBytes > maxReplayBytes && chunks.length - chunkHead > 1) {
      retainedBytes -= chunks[chunkHead].bytes.length;
      chunks[chunkHead++] = undefined;
    }
    // Absolute chunk positions keep each viewer valid across amortized compaction.
    if (chunkHead >= 4096 && chunkHead * 2 >= chunks.length) {
      chunks = chunks.slice(chunkHead);
      chunkBase += chunkHead;
      chunkHead = 0;
    }
    for (const client of clients.values()) pump(client);
  }

  function acknowledge(socket, message) {
    const client = clients.get(socket);
    if (!client || !client.acknowledged || message.viewId !== client.viewId) return false;
    if (!Number.isSafeInteger(message.offset) || message.offset < client.ack || message.offset > client.cursor) {
      socket.close(1008, 'Invalid terminal output acknowledgement'); detach(socket); return false;
    }
    if (message.offset > client.ack) { client.ack = message.offset; client.lastProgress = Date.now(); }
    client.snapshotPending = false;
    pump(client);
    return true;
  }

  function control(value) {
    if (value.type === 'status' && value.state === 'ended') ended = value;
    for (const client of clients.values()) { client.controls.set(value.type, value); pump(client); }
  }

  function drained(socket) {
    const client = clients.get(socket);
    if (!client || !client.snapshotPending && client.cursor === totalBytes && client.ack >= totalBytes) return Promise.resolve(Boolean(client));
    return new Promise(resolve => client.waiters.add(resolve));
  }

  return { attach, append, acknowledge, control, drained, detach, canResume,
    inputReady(socket) { return clients.get(socket)?.replayFinished === true; },
    get retainedBytes() { return retainedBytes; }, get clientCount() { return clients.size; } };
}

module.exports = { createTerminalOutput, FRAME_BYTES, ACK_WINDOW_BYTES, SOCKET_BUFFER_BYTES };
