// Read-only output streaming and Codex JSONL formatting retain the established
// offset, retry, bounded buffer and progressive rendering behavior.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { TERMINAL_THEME } from './theme';

export function createOutputController(context) {
const state = { lang: context.locale || 'zh', fontSize: context.fontSize || 'standard', currentTaskId: context.taskId, attemptOutputLoad: null, expandedAttemptOutputKey: '' };
const tr = key => context.translate(key);
const trf = (key, values = {}) => tr(key).replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => String(values[name] ?? ''));
const FONT_SIZE_PRESETS = Object.freeze({
  small: { scale: 1, labelKey: 'fontSizeSmall' },
  standard: { scale: 1.125, labelKey: 'fontSizeStandard' },
  large: { scale: 1.25, labelKey: 'fontSizeLarge' },
});

const API_REQUEST_TIMEOUT_MS = 30000;

const INLINE_ATTEMPT_OUTPUT_MAX_BYTES = 5 * 1024 * 1024;

const ATTEMPT_OUTPUT_CHUNK_BYTES = 256 * 1024;

const ATTEMPT_OUTPUT_POLL_INTERVAL_MS = 750;

const ATTEMPT_OUTPUT_TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

const attemptTerminalViewers = new Set();



function terminalFontSize(baseSize) {
  return Math.round(baseSize * FONT_SIZE_PRESETS[state.fontSize].scale);
}

function updateOpenTerminalFontSizes() {
  for (const viewer of attemptTerminalViewers) {
    const view = viewer.attemptTerminalView;
    if (!view?.terminal?.options) continue;
    view.terminal.options.fontSize = terminalFontSize(14);
    fitAttemptTerminal(viewer);
  }

}

function attemptOutputUrl(attemptId, stream, taskId = state.currentTaskId) {
  return `/api/sessions/${encodeURIComponent(taskId)}/attempts/${encodeURIComponent(attemptId)}/${stream}`;
}

function attemptOutputWebSocketUrl(attemptId, stream, offset, taskId = state.currentTaskId) {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const path = `${attemptOutputUrl(attemptId, stream, taskId)}/live?offset=${offset}`;
  return `${protocol}//${location.host}${path}`;
}

function externalOutputUrl(attemptId, taskId = state.currentTaskId) {
  return `/api/sessions/${encodeURIComponent(taskId)}/external-attempts/${encodeURIComponent(attemptId)}/log`;
}

function externalOutputWebSocketUrl(attemptId, offset, taskId = state.currentTaskId) {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}${externalOutputUrl(attemptId, taskId)}/live?offset=${offset}`;
}

function abortAttemptOutputLoad() {
  const active = state.attemptOutputLoad;
  if (!active) return;
  state.attemptOutputLoad = null;
  clearTimeout(active.timer);
  active.resumePoll?.();
  active.controller.abort();
  try { active.socket?.close(1000, 'Viewer closed'); } catch {}
  active.finishSocketTail?.();
  if (!active.viewer.isConnected) return;
  active.viewer.classList.add('hidden');
  const fallback = active.viewer.querySelector('[data-terminal-fallback]') || active.viewer.querySelector('pre');
  if (fallback) fallback.textContent = '';
  delete active.viewer.dataset.loaded;
  disposeAttemptTerminal(active.viewer);
  active.button.setAttribute('aria-expanded', 'false');
  active.button.textContent = active.button.dataset.viewLabel;
}

function disposeAttemptTerminal(viewer) {
  const view = viewer?.attemptTerminalView;
  if (!view) return;
  view.disposed = true;
  clearTimeout(view.printTimer);
  view.printTimer = null;
  for (const resolve of view.idleResolvers) resolve();
  view.idleResolvers.clear();
  view.resizeObserver?.disconnect();
  view.terminal.dispose();
  delete viewer.attemptTerminalView;
  attemptTerminalViewers.delete(viewer);
  const host = viewer.querySelector?.('[data-terminal-host]');
  const fallback = viewer.querySelector?.('[data-terminal-fallback]') || viewer.querySelector?.('pre');
  host?.classList.add('hidden');
  fallback?.classList.remove('hidden');
}

function disposeAttemptTerminals() {
  for (const viewer of [...attemptTerminalViewers]) disposeAttemptTerminal(viewer);
}

function fitAttemptTerminal(viewer) {
  try {
    viewer?.attemptTerminalView?.fitAddon?.fit();
  } catch {
    // The plain-text fallback remains available when a hidden host cannot be measured.
  }
}

const ATTEMPT_TERMINAL_PRINT_INTERVAL_MS = 18;

const ATTEMPT_TERMINAL_PRINT_TARGET_FRAMES = 90;

const ATTEMPT_TERMINAL_PRINT_MIN_CHARS = 6;

const ATTEMPT_TERMINAL_PRINT_MAX_CHARS = 32 * 1024;

function resolveAttemptTerminalIdle(view) {
  if (view.disposed || view.printQueue.length || view.printing || view.printTimer) return;
  view.printFrame = 0;
  for (const resolve of view.idleResolvers) resolve();
  view.idleResolvers.clear();
}

function takeAttemptTerminalPrintChunk(view, size) {
  let remaining = size;
  let chunk = '';
  while (remaining > 0 && view.printQueue.length) {
    const current = view.printQueue[0];
    const take = Math.min(remaining, current.length);
    chunk += current.slice(0, take);
    view.pendingPrintChars -= take;
    remaining -= take;
    if (take === current.length) view.printQueue.shift();
    else view.printQueue[0] = current.slice(take);
  }
  return chunk;
}

function pumpAttemptTerminalPrint(viewer) {
  const view = viewer?.attemptTerminalView;
  if (!view || view.disposed || view.printing || view.printTimer || !view.printQueue.length) {
    if (view) resolveAttemptTerminalIdle(view);
    return;
  }

  const remainingFrames = Math.max(1, ATTEMPT_TERMINAL_PRINT_TARGET_FRAMES - view.printFrame);
  const chunkSize = Math.min(
    ATTEMPT_TERMINAL_PRINT_MAX_CHARS,
    Math.max(ATTEMPT_TERMINAL_PRINT_MIN_CHARS, Math.ceil(view.pendingPrintChars / remainingFrames)),
  );
  const chunk = takeAttemptTerminalPrintChunk(view, chunkSize);
  view.printFrame += 1;
  view.printing = true;
  try {
    view.terminal.write(chunk, () => {
      if (view.disposed) return;
      view.printing = false;
      fitAttemptTerminal(viewer);
      view.terminal.scrollToBottom();
      if (!view.printQueue.length) {
        resolveAttemptTerminalIdle(view);
        return;
      }
      view.printTimer = setTimeout(() => {
        view.printTimer = null;
        pumpAttemptTerminalPrint(viewer);
      }, ATTEMPT_TERMINAL_PRINT_INTERVAL_MS);
    });
  } catch {
    view.printing = false;
    disposeAttemptTerminal(viewer);
  }
}

function queueAttemptTerminalPrint(viewer, text) {
  const content = String(text || '');
  const view = viewer?.attemptTerminalView;
  if (!content || !view || view.disposed) return false;
  view.printQueue.push(content);
  view.pendingPrintChars += content.length;
  pumpAttemptTerminalPrint(viewer);
  return Boolean(viewer.attemptTerminalView);
}

function waitForAttemptTerminalIdle(viewer) {
  const view = viewer?.attemptTerminalView;
  if (!view || view.disposed || (!view.printQueue.length && !view.printing && !view.printTimer)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => view.idleResolvers.add(resolve));
}

function terminalTextBlock(value) {
  const text = String(value ?? '');
  return text && !text.endsWith('\n') ? `${text}\n` : text;
}

const TERMINAL_ANSI = Object.freeze({
  reset: '\x1b[0m',
  boldBlue: '\x1b[1;94m',
  blue: '\x1b[94m',
  green: '\x1b[92m',
  yellow: '\x1b[93m',
  red: '\x1b[91m',
  dim: '\x1b[2m',
});

function terminalColor(color, value) {
  return `${TERMINAL_ANSI[color]}${String(value)}${TERMINAL_ANSI.reset}`;
}

function plainTerminalText(value) {
  return String(value || '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function formatCodexRuntimeEvent(event, formatter) {
  if (!event || typeof event !== 'object') return '';
  if (event.type === 'turn.started') {
    formatter.lastErrorMessage = '';
    return '';
  }
  if (['thread.started', 'turn.completed'].includes(event.type)) return '';

  const item = event.item;
  if (item?.type === 'agent_message' && event.type === 'item.completed') {
    const message = terminalTextBlock(item.text);
    return message ? `${terminalColor('boldBlue', 'Codex')}\n${message}\n` : '';
  }
  if (item?.type === 'command_execution') {
    const itemId = String(item.id || '');
    const command = String(item.command || '');
    if (event.type === 'item.started') {
      if (itemId) formatter.startedCommandIds.add(itemId);
      return command ? `${terminalColor('green', '$')} ${terminalTextBlock(command)}` : '';
    }
    if (event.type === 'item.completed') {
      const showCommand = command && (!itemId || !formatter.startedCommandIds.has(itemId));
      if (itemId) formatter.startedCommandIds.delete(itemId);
      const output = terminalTextBlock(item.aggregated_output ?? item.output ?? item.stdout ?? '');
      const exitCode = item.exit_code == null ? null : Number(item.exit_code);
      const exitLine = exitCode == null
        ? ''
        : `${terminalColor(exitCode === 0 ? 'green' : 'red', `[exit ${exitCode}]`)}\n`;
      return `${showCommand ? `${terminalColor('green', '$')} ${terminalTextBlock(command)}` : ''}${output}${exitLine}\n`;
    }
  }

  const errorMessage = event.type === 'turn.failed'
    ? event.error?.message
    : (event.type === 'error' ? event.message : '');
  if (errorMessage) {
    const message = String(errorMessage).trim();
    if (!message || formatter.lastErrorMessage === message) return '';
    formatter.lastErrorMessage = message;
    return `${terminalColor('red', '[Error]')} ${message}\n`;
  }
  if (typeof event.message === 'string' && event.message.trim()) {
    return `${terminalColor('dim', `[${event.type || 'runtime'}]`)} ${event.message.trim()}\n`;
  }
  return '';
}

function createAttemptOutputFormatter(format = 'raw') {
  if (format !== 'codex-jsonl') {
    return { push: (text) => String(text || '') };
  }
  const formatter = {
    buffer: '',
    startedCommandIds: new Set(),
    lastErrorMessage: '',
    push(text, final = false) {
      this.buffer += String(text || '');
      const lines = this.buffer.split('\n');
      this.buffer = final ? '' : (lines.pop() || '');
      let output = '';
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '');
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch {
          output += `${line}\n`;
          continue;
        }
        if (!event || typeof event !== 'object' || !event.type) {
          output += `${line}\n`;
          continue;
        }
        output += formatCodexRuntimeEvent(event, this);
      }
      if (final && this.buffer) {
        output += `${this.buffer}\n`;
        this.buffer = '';
      }
      return output;
    },
  };
  return formatter;
}

function appendFormattedAttemptOutput(load, text, final = false) {
  const content = load.outputFormatter.push(text, final);
  appendAttemptTerminal(load.viewer, content);
}

function resetAttemptOutputFormatting(load) {
  load.decoder = new TextDecoder();
  load.outputFormatter = createAttemptOutputFormatter(load.outputFormat);
}

function renderAttemptTerminal(viewer, text, isError = false) {
  disposeAttemptTerminal(viewer);
  const fallback = viewer.querySelector?.('[data-terminal-fallback]') || viewer.querySelector?.('pre');
  const host = viewer.querySelector?.('[data-terminal-host]');
  const content = String(text || '');
  if (fallback) {
    fallback.textContent = plainTerminalText(content);
    if (isError) fallback.classList.add('error');
    else fallback.classList.remove('error');
    fallback.classList.remove('hidden');
  }
  if (isError || !host || typeof Terminal !== 'function') return false;

  let terminal = null;
  try {
    terminal = new Terminal({
      convertEol: true,
      cursorBlink: true,
      disableStdin: true,
      fontFamily: '"Courier New", "Noto Sans Mono CJK SC", monospace',
      fontSize: terminalFontSize(14),
      lineHeight: 1.3,
      scrollback: 20000,
      theme: TERMINAL_THEME,
    });
    const fitAddon = typeof FitAddon === 'function'
      ? new FitAddon()
      : null;
    if (fitAddon) terminal.loadAddon(fitAddon);
    host.classList.remove('hidden');
    fallback?.classList.add('hidden');
    terminal.open(host);
    const resizeObserver = typeof globalThis.ResizeObserver === 'function'
      ? new globalThis.ResizeObserver(() => fitAttemptTerminal(viewer))
      : null;
    viewer.attemptTerminalView = {
      terminal,
      fitAddon,
      resizeObserver,
      disposed: false,
      printQueue: [],
      pendingPrintChars: 0,
      printFrame: 0,
      printTimer: null,
      printing: false,
      idleResolvers: new Set(),
    };
    attemptTerminalViewers.add(viewer);
    resizeObserver?.observe(host);
    fitAttemptTerminal(viewer);
    return !content || queueAttemptTerminalPrint(viewer, content);
  } catch {
    if (viewer.attemptTerminalView) disposeAttemptTerminal(viewer);
    else {
      terminal?.dispose();
      host.classList.add('hidden');
      fallback?.classList.remove('hidden');
    }
    return false;
  }
}

function appendAttemptTerminal(viewer, text) {
  const content = String(text || '');
  if (!content) return;
  const fallback = viewer.querySelector?.('[data-terminal-fallback]') || viewer.querySelector?.('pre');
  if (fallback) {
    fallback.textContent += plainTerminalText(content);
    fallback.scrollTop = fallback.scrollHeight;
  }
  const terminal = viewer.attemptTerminalView?.terminal;
  if (!terminal) return;
  queueAttemptTerminalPrint(viewer, content);
}

function updateAttemptOutputStatus(viewer, status, mode = '') {
  const statusElement = viewer.querySelector?.('[data-attempt-live-status]');
  if (!statusElement) return;
  statusElement.classList?.toggle?.('live', mode === 'live');
  statusElement.classList?.toggle?.('reconnecting', mode === 'reconnecting');
  const modeLabels = {
    live: 'liveOutput',
    reconnecting: 'reconnectingOutput',
    complete: 'completeOutput',
    inlineLimit: 'inlineOutputLimit',
  };
  statusElement.textContent = mode ? tr(modeLabels[mode]) : (status || '-');
}

function responseHeaderInteger(response, name, fallback) {
  const rawValue = response.headers.get(name);
  if (rawValue == null || rawValue === '') return fallback;
  const value = Number(rawValue);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

async function fetchAttemptOutputChunk(url, offset, signal) {
  const controller = new AbortController();
  let timedOut = false;
  const abortFromSource = () => controller.abort();
  if (signal.aborted) abortFromSource();
  else signal.addEventListener('abort', abortFromSource, { once: true });
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, API_REQUEST_TIMEOUT_MS);
  try {
    const separator = url.includes('?') ? '&' : '?';
    const limit = Math.min(ATTEMPT_OUTPUT_CHUNK_BYTES, INLINE_ATTEMPT_OUTPUT_MAX_BYTES - offset);
    const response = await fetch(`${url}${separator}offset=${offset}&limit=${limit}`, {
      signal: controller.signal,
      headers: { Accept: 'text/plain' },
    });
    if (!response.ok) {
      const contentType = response.headers.get('content-type') || '';
      const payload = contentType.includes('application/json') ? await response.json() : await response.text();
      const error = new Error(payload?.error || payload || String(response.status));
      error.status = response.status;
      throw error;
    }
    const buffer = typeof response.arrayBuffer === 'function'
      ? await response.arrayBuffer()
      : new TextEncoder().encode(await response.text()).buffer;
    const bytes = new Uint8Array(buffer);
    const actualOffset = responseHeaderInteger(response, 'x-log-offset', offset);
    return {
      bytes,
      offset: actualOffset,
      nextOffset: responseHeaderInteger(response, 'x-log-next-offset', actualOffset + bytes.byteLength),
      fileSize: responseHeaderInteger(response, 'x-log-file-size', actualOffset + bytes.byteLength),
      status: response.headers.get('x-attempt-status') || '',
    };
  } catch (error) {
    if (timedOut) throw Object.assign(new Error(tr('requestTimeout')), { name: 'RequestTimeoutError' });
    throw error;
  } finally {
    clearTimeout(timeoutTimer);
    signal.removeEventListener('abort', abortFromSource);
  }
}

function waitForAttemptOutputPoll(load, delay = ATTEMPT_OUTPUT_POLL_INTERVAL_MS) {
  return new Promise((resolve) => {
    if (load.controller.signal.aborted) {
      resolve();
      return;
    }
    load.resumePoll = () => {
      load.resumePoll = null;
      resolve();
    };
    load.timer = setTimeout(load.resumePoll, delay);
  });
}

async function tailAttemptOutput(load) {
  const { viewer, controller } = load;
  let initialized = false;
  let retryCount = 0;
  while (!controller.signal.aborted && viewer.isConnected) {
    try {
      const chunk = await fetchAttemptOutputChunk(load.url, load.offset, controller.signal);
      if (controller.signal.aborted || !viewer.isConnected) return;
      if (chunk.offset < load.offset || chunk.fileSize < load.offset) {
        load.decoder.decode();
        resetAttemptOutputFormatting(load);
        load.offset = 0;
        initialized = false;
        disposeAttemptTerminal(viewer);
        continue;
      }
      if (!initialized) {
        const fallback = viewer.querySelector('[data-terminal-fallback]') || viewer.querySelector('pre');
        if (fallback) fallback.textContent = '';
        renderAttemptTerminal(viewer, '');
        initialized = true;
      }
      appendFormattedAttemptOutput(load, load.decoder.decode(chunk.bytes, { stream: true }));
      load.offset = chunk.nextOffset;
      retryCount = 0;
      const terminalStatus = ATTEMPT_OUTPUT_TERMINAL_STATUSES.has(chunk.status);
      if (terminalStatus && load.offset >= chunk.fileSize) {
        appendFormattedAttemptOutput(load, load.decoder.decode(), true);
        await waitForAttemptTerminalIdle(viewer);
        if (controller.signal.aborted || !viewer.isConnected) return;
        const fallback = viewer.querySelector('[data-terminal-fallback]') || viewer.querySelector('pre');
        if (load.offset === 0 && fallback && !viewer.attemptTerminalView) fallback.textContent = tr('emptyOutput');
        viewer.dataset.loaded = 'true';
        updateAttemptOutputStatus(viewer, tr(chunk.status), 'complete');
        return;
      }
      if (load.offset >= INLINE_ATTEMPT_OUTPUT_MAX_BYTES) {
        appendFormattedAttemptOutput(load, load.decoder.decode(), true);
        await waitForAttemptTerminalIdle(viewer);
        if (controller.signal.aborted || !viewer.isConnected) return;
        viewer.dataset.loaded = 'true';
        updateAttemptOutputStatus(viewer, '', 'inlineLimit');
        return;
      }
      updateAttemptOutputStatus(viewer, chunk.status, 'live');
      if (load.offset < chunk.fileSize) continue;
      await waitForAttemptOutputPoll(load);
    } catch (error) {
      if (error.name === 'AbortError' || controller.signal.aborted || !viewer.isConnected) return;
      if ([400, 404].includes(error.status)) throw error;
      retryCount += 1;
      updateAttemptOutputStatus(viewer, '', 'reconnecting');
      await waitForAttemptOutputPoll(load, Math.min(5000, ATTEMPT_OUTPUT_POLL_INTERVAL_MS * retryCount));
    }
  }
}

function resetAttemptOutputTail(load) {
  resetAttemptOutputFormatting(load);
  load.offset = 0;
  delete load.viewer.dataset.loaded;
  disposeAttemptTerminal(load.viewer);
  const fallback = load.viewer.querySelector('[data-terminal-fallback]') || load.viewer.querySelector('pre');
  if (fallback) fallback.textContent = '';
  renderAttemptTerminal(load.viewer, '');
}

function tailAttemptOutputWebSocket(load) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let ending = false;
    let handshakeFailures = 0;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(load.timer);
      load.finishSocketTail = null;
      if (error) reject(error);
      else resolve();
    };
    load.finishSocketTail = () => finish();

    const fallBackToHttp = () => {
      if (settled || load.controller.signal.aborted) {
        finish();
        return;
      }
      settled = true;
      clearTimeout(load.timer);
      load.finishSocketTail = null;
      load.socket = null;
      resetAttemptOutputTail(load);
      tailAttemptOutput(load).then(resolve, reject);
    };

    const connect = () => {
      if (settled || load.controller.signal.aborted || !load.viewer.isConnected) {
        finish();
        return;
      }
      let opened = false;
      const socket = new globalThis.WebSocket(load.webSocketUrl(load.offset));
      load.socket = socket;
      socket.binaryType = 'arraybuffer';
      const finishAfterPrint = (status, mode, closeReason, showEmptyOutput = false) => {
        if (ending || settled) return;
        ending = true;
        try { socket.close(1000, closeReason); } catch {}
        waitForAttemptTerminalIdle(load.viewer).then(() => {
          if (settled) return;
          if (load.controller.signal.aborted || !load.viewer.isConnected) {
            finish();
            return;
          }
          const fallback = load.viewer.querySelector('[data-terminal-fallback]')
            || load.viewer.querySelector('pre');
          if (showEmptyOutput && load.offset === 0 && fallback && !load.viewer.attemptTerminalView) {
            fallback.textContent = tr('emptyOutput');
          }
          load.viewer.dataset.loaded = 'true';
          updateAttemptOutputStatus(load.viewer, status, mode);
          finish();
        });
      };
      const handshakeTimer = setTimeout(() => {
        if (!opened && socket.readyState < 2) {
          try { socket.close(); } catch {}
        }
      }, 5000);
      socket.onopen = () => {
        opened = true;
        handshakeFailures = 0;
        clearTimeout(handshakeTimer);
      };
      socket.onmessage = (event) => {
        if (settled || load.controller.signal.aborted) return;
        if (typeof event.data !== 'string') {
          const bytes = new Uint8Array(event.data);
          appendFormattedAttemptOutput(load, load.decoder.decode(bytes, { stream: true }));
          load.offset += bytes.byteLength;
          if (load.offset >= INLINE_ATTEMPT_OUTPUT_MAX_BYTES) {
            appendFormattedAttemptOutput(load, load.decoder.decode(), true);
            finishAfterPrint('', 'inlineLimit', 'Inline limit reached');
          }
          return;
        }
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === 'ready' || message.type === 'reset') {
          const serverOffset = Math.max(0, Number(message.offset || 0));
          if (message.type === 'reset' || serverOffset < load.offset) resetAttemptOutputTail(load);
          load.offset = serverOffset;
          updateAttemptOutputStatus(load.viewer, message.status, 'live');
          return;
        }
        if (message.type === 'status') {
          updateAttemptOutputStatus(load.viewer, message.status, 'live');
          return;
        }
        if (message.type === 'end') {
          appendFormattedAttemptOutput(load, load.decoder.decode(), true);
          finishAfterPrint(message.status, 'complete', 'Attempt completed', true);
          return;
        }
        if (message.type === 'error') {
          finish(new Error(message.message || tr('loadFailed')));
          socket.close(1011, 'Output stream failed');
        }
      };
      socket.onerror = () => {};
      socket.onclose = () => {
        clearTimeout(handshakeTimer);
        if (load.socket === socket) load.socket = null;
        if (ending) return;
        if (settled || load.controller.signal.aborted || !load.viewer.isConnected) {
          finish();
          return;
        }
        if (!opened) handshakeFailures += 1;
        if (handshakeFailures >= 3) {
          fallBackToHttp();
          return;
        }
        updateAttemptOutputStatus(load.viewer, '', 'reconnecting');
        load.timer = setTimeout(connect, ATTEMPT_OUTPUT_POLL_INTERVAL_MS);
      };
    };

    resetAttemptOutputTail(load);
    connect();
  });
}

async function toggleAttemptOutput(button) {
  const outputKind = button.dataset.outputKind || 'attempt';
  const stream = button.dataset.stream;
  if (outputKind === 'attempt' && !['stdout', 'stderr'].includes(stream)) return;
  if (outputKind === 'external' && stream !== 'log') return;
  if (!['attempt', 'external'].includes(outputKind)) return;
  const outputKey = `${outputKind}:${button.dataset.id}:${stream}`;
  const viewerSelector = outputKind === 'external'
    ? '[data-external-output="log"]'
    : `[data-attempt-output="${stream}"]`;
  const viewer = button.closest('.execution-item')?.querySelector(viewerSelector);
  if (!viewer) return;
  if (!viewer.classList.contains('hidden')) {
    if (state.expandedAttemptOutputKey === outputKey) state.expandedAttemptOutputKey = '';
    if (state.attemptOutputLoad?.viewer === viewer) abortAttemptOutputLoad();
    else {
      viewer.classList.add('hidden');
      button.setAttribute('aria-expanded', 'false');
      button.textContent = button.dataset.viewLabel;
    }
    return;
  }
  viewer.classList.remove('hidden');
  state.expandedAttemptOutputKey = outputKey;
  button.setAttribute('aria-expanded', 'true');
  button.textContent = button.dataset.hideLabel;
  if (viewer.dataset.loaded === 'true') {
    if (!viewer.attemptTerminalView) {
      const fallback = viewer.querySelector('[data-terminal-fallback]') || viewer.querySelector('pre');
      renderAttemptTerminal(viewer, fallback?.textContent || '', fallback?.classList.contains('error'));
    }
    fitAttemptTerminal(viewer);
    return;
  }

  abortAttemptOutputLoad();
  viewer.classList.remove('hidden');
  button.setAttribute('aria-expanded', 'true');
  button.textContent = button.dataset.hideLabel;
  const output = viewer.querySelector('[data-terminal-fallback]') || viewer.querySelector('pre');
  output.classList.remove('error');
  output.textContent = tr('loadingOutput');
  const controller = new AbortController();
  const load = {
    controller,
    viewer,
    button,
    url: outputKind === 'external'
      ? externalOutputUrl(button.dataset.id)
      : attemptOutputUrl(button.dataset.id, stream),
    webSocketUrl: outputKind === 'external'
      ? (offset) => externalOutputWebSocketUrl(button.dataset.id, offset)
      : (offset) => attemptOutputWebSocketUrl(button.dataset.id, stream, offset),
    offset: 0,
    timer: null,
    resumePoll: null,
    outputFormat: outputKind === 'attempt' && stream === 'stdout' ? 'codex-jsonl' : 'raw',
  };
  resetAttemptOutputFormatting(load);
  state.attemptOutputLoad = load;
  try {
    if (typeof globalThis.WebSocket === 'function') await tailAttemptOutputWebSocket(load);
    else await tailAttemptOutput(load);
  } catch (error) {
    if (error.name !== 'AbortError' && viewer.isConnected) {
      renderAttemptTerminal(viewer, error.message, true);
    }
  } finally {
    if (state.attemptOutputLoad === load) state.attemptOutputLoad = null;
  }
}


return { toggle: toggleAttemptOutput, formatter: createAttemptOutputFormatter, dispose() { abortAttemptOutputLoad(); disposeAttemptTerminals(); }, updateFontSize(value) { state.fontSize = value; updateOpenTerminalFontSizes(); }, get expandedKey() { return state.expandedAttemptOutputKey; } };
}
