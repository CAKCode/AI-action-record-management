import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { Task, TaskPatch } from '../../api/types';
import { createOutputController } from './output-controller.js';
import type { OutputFormatter } from './output-controller';
import { TERMINAL_THEME } from './theme';

export interface ManagedStream { kind: 'attempt' | 'waiting'; id: string; outputFormat: string; initialOffset: number }
export interface TerminalState { connection: string; text: string; error: string }
export interface TerminalOptions {
  task: Task; managed: ManagedStream | null; archived: boolean; fontSize: number;
  translate: (key: string) => string; onState: (state: TerminalState) => void;
  onTask: (patch: TaskPatch) => void;
  onHandoff: () => void;
}

export function streamSocketUrl(taskId: string, attemptId: string, offset: number) {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/api/sessions/${encodeURIComponent(taskId)}/attempts/${encodeURIComponent(attemptId)}/stdout/live?offset=${offset}`;
}

export class TerminalController {
  terminal!: Terminal;
  private fit: FitAddon | null = null;
  private socket: WebSocket | null = null;
  private observer: ResizeObserver;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private disposed = false;
  private ended = false;
  private unlocked = false;
  private inputRejected = false;
  private suspended = false;
  private decoder = new TextDecoder();
  private formatter: OutputFormatter;
  private offset: number;
  private positioned = false;
  private view: { id: string; offset: number; streamId?: string } | null = null;
  private restoringScreen = false;

  private createRenderer(screen?: { cols: number; rows: number }) {
    this.terminal?.dispose();
    const fixed = this.options.managed?.outputFormat === 'raw';
    this.terminal = new Terminal({ theme: TERMINAL_THEME, fontFamily: '"Courier New", "Noto Sans Mono CJK SC", monospace',
      fontSize: this.options.fontSize, lineHeight: fixed ? 1 : 1.2, cursorBlink: !this.options.managed,
      disableStdin: true, convertEol: false, scrollback: 100000,
      ...(fixed ? { cols: 120, rows: 40 } : screen ? { cols: screen.cols, rows: screen.rows } : {}) });
    this.fit = fixed ? null : new FitAddon();
    if (this.fit) this.terminal.loadAddon(this.fit);
    this.terminal.open(this.host);
    if (!screen) this.fit?.fit();
    this.terminal.onData(data => this.send('input', { data }, true));
  }

  constructor(private host: HTMLElement, private options: TerminalOptions) {
    this.createRenderer();
    this.offset = options.managed?.initialOffset || 0;
    this.formatter = createOutputController({ taskId: options.task.id, locale: 'zh', fontSize: 'standard', translate: options.translate })
      .formatter(options.managed?.outputFormat || 'raw');
    this.observer = new ResizeObserver(() => {
      if (this.disposed || this.restoringScreen) return;
      this.fit?.fit();
      if (!this.options.managed) this.send('resize', { cols: this.terminal.cols, rows: this.terminal.rows });
    });
    this.observer.observe(host);
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('pagehide', this.suspend);
    window.addEventListener('pageshow', this.visibility);
    this.connect();
  }

  updateCallbacks(options: Pick<TerminalOptions, 'translate' | 'onState' | 'onTask' | 'onHandoff' | 'task'>) {
    this.options = { ...this.options, ...options };
  }

  setFontSize(size: number) {
    if (this.disposed) return;
    this.options.fontSize = size;
    this.terminal.options.fontSize = size;
    if (this.restoringScreen) return;
    this.fit?.fit();
    if (!this.options.managed) this.send('resize', { cols: this.terminal.cols, rows: this.terminal.rows });
  }
  setUnlocked(unlocked: boolean) {
    this.unlocked = !this.options.managed && !this.options.archived && unlocked;
    this.terminal.options.disableStdin = !this.unlocked;
    if (this.unlocked) this.terminal.focus();
  }
  clear() { this.terminal.clear(); }
  interrupt() { this.send('interrupt', {}, true); }
  terminate() { this.send('terminate', {}, true); }

  private send(type: string, data: Record<string, unknown> = {}, requiresUnlock = false) {
    if (this.disposed || requiresUnlock && !this.unlocked || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({ type, ...data }));
    return true;
  }
  private state(connection: string, key: string, error = '') {
    if (!this.disposed) this.options.onState({ connection, text: this.options.translate(key), error });
  }
  private reconnect() {
    if (this.disposed || this.ended || this.timer || document.hidden || this.suspended) return;
    this.state('connecting', 'cliConnecting');
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, Math.min(5000, 500 * 2 ** Math.min(4, this.attempts++)));
  }
  private resetOutput() {
    this.decoder = new TextDecoder();
    this.formatter = createOutputController({ taskId: this.options.task.id, locale: 'zh', fontSize: 'standard', translate: this.options.translate }).formatter(this.options.managed?.outputFormat || 'raw');
    this.positioned = false; this.terminal.reset();
  }
  private writeManaged(text: string, final = false) {
    const output = this.formatter.push(text, final);
    if (output) this.terminal.write(output, () => { if (!this.disposed && !this.positioned) { this.positioned = true; this.terminal.scrollToBottom(); } });
  }
  private connect() {
    if (this.view && !this.options.managed) {
      // Finish queued writes before advertising the position represented by
      // this renderer to the next connection.
      const terminal = this.terminal;
      terminal.write('', () => {
        if (!this.disposed && this.terminal === terminal) this.openSocket();
      });
    } else this.openSocket();
  }
  private openSocket() {
    if (this.disposed || this.ended || this.socket || document.hidden || this.suspended) return;
    const stream = this.options.managed;
    if (stream?.kind === 'waiting') { this.state('connecting', this.options.task.status); return; }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const resume = this.view?.streamId ? `&resumeStreamId=${encodeURIComponent(this.view.streamId)}&resumeOffset=${this.view.offset}` : '';
    const url = stream ? streamSocketUrl(this.options.task.id, stream.id, this.offset)
      : `${protocol}//${location.host}/api/sessions/${encodeURIComponent(this.options.task.id)}/codex-terminal/live?protocol=2&screen=1&cols=${this.terminal.cols}&rows=${this.terminal.rows}&taskCreatedAt=${encodeURIComponent(this.options.task.createdAt)}${this.options.task.generationId ? `&taskGeneration=${encodeURIComponent(this.options.task.generationId)}` : ''}${resume}`;
    let socket: WebSocket;
    try { socket = new WebSocket(url); } catch { this.reconnect(); return; }
    socket.binaryType = 'arraybuffer'; this.socket = socket;
    let started = false;
    socket.addEventListener('open', () => {
      if (this.disposed || this.socket !== socket) return;
      if (!stream) this.setUnlocked(false);
      this.state('connecting', 'cliConnecting');
    });
    socket.addEventListener('message', event => {
      if (this.disposed || this.socket !== socket) return;
      if (typeof event.data !== 'string') {
        const bytes = new Uint8Array(event.data);
        if (stream) { this.writeManaged(this.decoder.decode(bytes, { stream: true })); this.offset += bytes.byteLength; }
        else {
          // Older servers do not announce a view. Reset once before their first
          // byte, while negotiated resume keeps the existing renderer intact.
          if (!started) { started = true; this.view = null; this.createRenderer(); this.state('connected', 'cliConnected'); }
          if (this.inputRejected) { this.inputRejected = false; this.state('connected', 'cliConnected'); }
          const view = this.view;
          if (view) view.offset += bytes.byteLength;
          const offset = view?.offset;
          this.terminal.write(bytes, () => {
            if (!this.disposed && this.socket === socket && view && this.view === view && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'ack', viewId: view.id, offset }));
            }
          });
        }
        return;
      }
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!stream && message.type === 'view_start') {
        if (message.taskCreatedAt && message.taskCreatedAt !== this.options.task.createdAt) { socket.close(1008, 'Task changed'); return; }
        const offset = Number(message.offset || 0);
        const previous = this.view;
        const resumed = message.reset === false && message.streamId && previous?.streamId === message.streamId && previous?.offset === offset;
        if (message.reset === false && !resumed) { this.view = null; socket.close(1011, 'Terminal resume position changed'); return; }
        started = true;
        const view = this.view = { id: String(message.viewId), offset, streamId: message.streamId };
        this.setUnlocked(false);
        this.state('replaying', 'cliRestoring');
        if (!resumed) {
          this.restoringScreen = Boolean(message.screen);
          this.createRenderer(message.screen);
          if (message.screen) this.terminal.write(message.screen.data, () => {
            if (this.disposed || this.view !== view) return;
            this.restoringScreen = false;
            this.fit?.fit();
            this.terminal.scrollToBottom();
            this.send('resize', { cols: this.terminal.cols, rows: this.terminal.rows });
            if (this.socket === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ack', viewId: view.id, offset }));
          });
        }
        return;
      }
      if (!stream && message.type === 'view_ready') {
        const view = this.view;
        if (!this.ended && message.viewId === view?.id) this.terminal.write('', () => {
          if (this.disposed || this.ended || this.socket !== socket || this.view !== view) return;
          this.attempts = 0; this.terminal.scrollToBottom(); this.state('connected', 'cliConnected');
        });
        return;
      }
      if (stream) {
        if (message.type === 'ready' || message.type === 'reset') {
          const offset = Math.max(0, Number(message.offset || 0));
          if (message.type === 'reset' || offset < this.offset) this.resetOutput();
          this.offset = offset; this.attempts = 0; this.state('connected', 'cliConnected');
        } else if (message.type === 'end') { this.writeManaged(this.decoder.decode(), true); this.ended = true; this.state('ended', 'cliEnded'); }
        else if (message.type === 'status') this.state('connected', 'cliConnected');
        else if (message.type === 'error') socket.close(1011, 'Managed output stream failed');
        return;
      }
      if (message.type === 'input_rejected') {
        this.inputRejected = true;
        const text = message.code === 'platform_maintenance' ? this.options.translate('runtimeMaintenance')
          : message.code === 'scheduled_handoff' ? this.options.translate('cliScheduledContinuation') : String(message.message || '');
        this.options.onState({ connection: 'connected', text: this.options.translate('cliConnected'), error: text });
      } else if (message.type === 'task' && message.task?.id === this.options.task.id && message.task.createdAt === this.options.task.createdAt
        && Number(message.task.version || 0) >= Number(this.options.task.version || 0)) {
        this.options.onTask(message.task);
      } else if (message.type === 'error') {
        this.ended = message.retryable !== true;
        this.state('error', 'cliDisconnected', String(message.message || this.options.translate('cliDisconnected')));
      } else if (message.type === 'status') {
        this.ended = message.state === 'ended';
        this.state(message.state, message.reason === 'scheduled_handoff' ? 'cliScheduledContinuation' : this.ended ? 'cliEnded' : 'cliConnected');
        if (message.reason === 'scheduled_handoff') this.options.onHandoff();
      }
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', event => {
      if (this.socket !== socket) return;
      this.socket = null;
      if ([4008, 1008].includes(event.code) && !this.ended && !stream) {
        this.ended = true; this.state('error', 'cliDisconnected', this.options.translate(event.code === 4008 ? 'cliSlowConnection' : 'cliDisconnected'));
      }
      this.reconnect();
    });
  }
  private suspend = () => {
    if (this.disposed) return;
    this.suspended = true;
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    const socket = this.socket; this.socket = null; socket?.close(1000, 'Terminal view hidden');
  };
  private visibility = () => {
    if (document.hidden) this.suspend();
    else if (this.suspended) { this.suspended = false; this.connect(); }
  };
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null; this.observer.disconnect();
    document.removeEventListener('visibilitychange', this.visibility); window.removeEventListener('pagehide', this.suspend);
    window.removeEventListener('pageshow', this.visibility);
    const socket = this.socket; this.socket = null; socket?.close(1000, 'Terminal view closed');
    this.terminal.dispose();
  }
}
