'use strict';

const { Terminal } = require('@xterm/xterm');
const { SerializeAddon } = require('@xterm/addon-serialize');

// Interpret the same VT output as the browser. UI hints classify a single key
// confirmation; rollout lifecycle events remain the authority for execution.
function createCodexTerminalUi({ cols, rows, onError, onHint }) {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0,
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error: onError || (() => {}) } });
  const serializer = new SerializeAddon();
  terminal.loadAddon(serializer);
  let receivedBytes = 0;
  let frameSuffix = '';
  let byteSuffix = Buffer.alloc(0);
  let snapshotSafe = true;
  let visible = null;
  let synchronized = false;
  let receivedRevision = 0;
  let parsedRevision = 0;
  let inputUi = null;
  let renderedFrame = null;
  let planInteraction = null;
  let layoutRevision = 0;
  let parsedLayoutRevision = 0;
  let drawnLayoutRevision = 0;
  let drawRevision = 0;
  let disposed = false;
  const waiting = [];
  const pendingWrites = [];
  for (const [final, enabled] of [['h', true], ['l', false]]) {
    terminal.parser.registerCsiHandler({ prefix: '?', final }, params => {
      if (params.includes(25)) visible = enabled;
      if (params.includes(2026)) {
        synchronized = enabled;
        if (!enabled) finishFrame();
      }
      return false;
    });
  }
  // Cursor positioning and erasure prove that the CLI addressed this layout.
  // Sync markers around title updates alone cannot validate a resized screen.
  for (const final of ['H', 'f', 'G', 'd', 'A', 'B', 'C', 'D', 'E', 'F', 'J', 'K']) {
    terminal.parser.registerCsiHandler({ final }, () => {
      drawnLayoutRevision = pendingWrites[0]?.layout ?? drawnLayoutRevision;
      drawRevision++;
      return false;
    });
  }

  function readFrame() {
    if (visible === null || synchronized) return null;
    const buffer = terminal.buffer.active;
    const lines = Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) || '');
    const line = lines[buffer.cursorY] || '';
    const alternateScreen = buffer.type === 'alternate';
    const footer = lines.filter(candidate => candidate.trim()).slice(-3).join(' ');
    const resumePicker = alternateScreen && /\bResume a previous\b/.test(lines.slice(0, 5).join(' '))
      && /\benter\s+(?:resume|restore)\b/i.test(footer);
    const resumeEmpty = resumePicker && (/\b0\s*\/\s*0\s*·/.test(footer)
      || lines.some(candidate => /^\s*(?:No results for your search|No sessions found)\s*$/.test(candidate)));
    const composer = !resumePicker && visible && /^\s*› /.test(line);
    const above = lines.slice(0, composer ? buffer.cursorY : lines.length);
    const selected = above.some(candidate => /^\s*› \S/.test(candidate));
    const mentionStart = above.findLastIndex(candidate => /^\s*Mentions\s*$/.test(candidate));
    const mentionEnd = above.findLastIndex(candidate => /enter\/tab insert/.test(candidate));
    const mentionCompletion = composer && mentionStart !== -1 && mentionEnd > mentionStart
      && above.slice(mentionStart + 1, mentionEnd).some(candidate => /^\s*› \S/.test(candidate));
    const modal = visible === false && selected && /\benter\b.*\besc\b/.test(footer);
    const selectedText = above.findLast(candidate => /^\s*› \S/.test(candidate)) || '';
    const planTitle = above.findLastIndex(candidate => /^\s*Implement\b/.test(candidate));
    const plan = modal && planTitle !== -1
      && /^\s*› \d+\. (?:Yes,|No,)/.test(selectedText);
    const executesTurn = plan && /\byes\b/i.test(selectedText);
    const planChoices = plan ? above.slice(planTitle + 1).filter(candidate => /^\s*(?:› )?\s*\d+\.\s+/.test(candidate)) : null;
    const hint = { composer, composerEmpty: composer && buffer.cursorX === line.indexOf('›') + 2,
      mentionCompletion, modal, executesTurn,
      maySwitchThread: executesTurn && /\bclear\b/i.test(selectedText), planChoices,
      selectedChoice: planChoices?.findIndex(candidate => /^\s*› /.test(candidate)), alternateScreen, resumePicker, resumeEmpty };
    return { hint, signature: JSON.stringify([
      terminal.cols, terminal.rows, buffer.type, buffer.cursorX, buffer.cursorY, visible, lines,
    ]) };
  }

  function inputUiForFrame(hint, interaction = null) {
    // Input keeps the interaction shown before its key, even across a resize.
    // Layout-sensitive consumers separately require the current dimensions.
    const peek = () => !disposed && !interaction?.consumed ? hint : null;
    return {
      peek,
      consumeHint() {
        const current = peek();
        if (current && interaction) interaction.consumed = true;
        hint = null;
        return current;
      },
    };
  }

  function readInputUi(layout, completeFrame = false) {
    const frame = readFrame();
    if (!frame) return inputUiForFrame(null);
    // Layout changes can temporarily hide the Plan title. Only a recognized
    // composer or resume picker proves that the previous interaction exited.
    if (frame.hint.composer || frame.hint.resumePicker) planInteraction = null;
    if (frame.hint.planChoices) planInteraction ||= { consumed: false };
    // Title updates, styling and terminal queries do not create another
    // confirmation or reset navigation already applied to the current view.
    if (renderedFrame?.signature === frame.signature) {
      const hint = renderedFrame.inputUi.peek();
      // A real redraw restores local menus and composers after input. An
      // identical Plan confirmation cannot authorize another model submission.
      const renewLocalUi = completeFrame && drawRevision > renderedFrame.drawRevision && !hint && !frame.hint.planChoices;
      if (!renewLocalUi) {
        if (completeFrame && drawnLayoutRevision === layout && renderedFrame.layout !== layout) {
          if (hint) hint.composerEmpty = frame.hint.composerEmpty;
          renderedFrame.layout = layout;
        }
        renderedFrame.drawRevision = drawRevision;
        return renderedFrame.inputUi;
      }
    }
    // All views of one Plan share consumption, while later interactions keep
    // their own state even if an earlier queued key is still being processed.
    const nextInputUi = inputUiForFrame(frame.hint, frame.hint.planChoices ? planInteraction : null);
    renderedFrame = { signature: frame.signature, layout, drawRevision, inputUi: nextInputUi };
    return nextInputUi;
  }

  function write(chunk) {
    if (disposed) return;
    receivedBytes += Buffer.byteLength(chunk);
    const bytes = Buffer.from(chunk);
    byteSuffix = Buffer.concat([byteSuffix, bytes.subarray(-4)]).subarray(-4);
    const text = String(chunk);
    frameSuffix = (frameSuffix + text).slice(-8);
    // Synchronized frames provide a VT boundary. UTF-8 decoding has its own
    // boundary: a PTY chunk can end halfway through a code point.
    snapshotSafe = frameSuffix === '\x1b[?2026l'
      || snapshotSafe && !/[\x1b\x80-\x9f]/.test(text);
    const context = { revision: ++receivedRevision, layout: layoutRevision, frameUi: null };
    pendingWrites.push(context);
    terminal.write(chunk, () => {
      pendingWrites.shift();
      if (disposed) return;
      parsedRevision = context.revision;
      const previousInputUi = inputUi;
      inputUi = context.frameUi && !synchronized ? context.frameUi : readInputUi(context.layout);
      parsedLayoutRevision = renderedFrame?.inputUi === inputUi ? renderedFrame.layout : context.layout;
      if (!context.frameUi && inputUi !== previousInputUi && currentInputUi()) onHint?.(inputUi.peek());
      releaseWaiting(inputUi, parsedRevision, !synchronized);
    });
  }

  function finishFrame() {
    const context = pendingWrites[0];
    if (!context || disposed) return;
    const frameUi = readInputUi(context.layout, true);
    context.frameUi = frameUi;
    if (context.layout === layoutRevision) onHint?.(frameUi.peek());
    // A key following this chunk still needs its remaining bytes parsed. Keys
    // following earlier chunks can use this boundary before the next redraw.
    releaseWaiting(frameUi, context.revision - 1, true);
  }

  function releaseWaiting(frameUi, revision, frameComplete) {
    for (let index = 0; index < waiting.length;) {
      const pending = waiting[index];
      if (pending.revision > revision) break;
      if (pending.completeFrame && !frameComplete) { index++; continue; }
      waiting.splice(index, 1);
      pending.action(frameUi);
    }
  }

  function whenReady(action, { completeFrame = false, interrupt = false } = {}) {
    if (interrupt) {
      // Ctrl+C cancels unsent keys instead of letting them execute after the
      // interrupt. Parsing barriers remain available for output and cleanup.
      const cancelled = [];
      for (let index = 0; index < waiting.length;) {
        if (!waiting[index].completeFrame) { index++; continue; }
        cancelled.push(...waiting.splice(index, 1));
      }
      for (const pending of cancelled) pending.action(null);
    }
    const waitForFrame = completeFrame && !interrupt;
    if (!disposed && (parsedRevision < receivedRevision || waitForFrame && synchronized)) {
      waiting.push({ revision: receivedRevision, action, completeFrame: waitForFrame });
    } else action(inputUi || inputUiForFrame(null));
  }

  function currentInputUi() {
    return parsedRevision === receivedRevision && parsedLayoutRevision === layoutRevision ? inputUi : null;
  }

  function consumeHint() {
    return currentInputUi()?.consumeHint() || null;
  }

  function dispose() {
    disposed = true;
    terminal.dispose();
    while (waiting.length) waiting.shift().action(inputUiForFrame(null));
  }

  function screen() {
    const offset = receivedBytes;
    let lead = byteSuffix.length - 1;
    while (lead >= 0 && (byteSuffix[lead] & 0xc0) === 0x80) lead--;
    const first = byteSuffix[lead];
    const characterBytes = first >= 0xc2 && first <= 0xdf ? 2
      : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 1;
    const unfinishedUtf8 = lead >= 0 && byteSuffix.length - lead < characterBytes;
    if (!snapshotSafe || unfinishedUtf8 || disposed) return Promise.resolve(null);
    return new Promise(resolve => whenReady(() => {
      if (disposed || synchronized) { resolve(null); return; }
      try {
        resolve({ offset, cols: terminal.cols, rows: terminal.rows,
          data: serializer.serialize({ scrollback: 0 }) + (visible === false ? '\x1b[?25l' : '\x1b[?25h') });
      } catch (error) {
        onError?.(error);
        resolve(null);
      }
    }));
  }

  return { write, whenReady, consumeHint, screen,
    peek: () => currentInputUi()?.peek() || null,
    resize(cols, rows) {
      if (disposed) return;
      layoutRevision++;
      // Parse preceding bytes at their original dimensions, then resize before
      // parsing output produced for the new dimensions.
      terminal.write('', () => {
        if (disposed) return;
        terminal.resize(cols, rows);
        const frame = readFrame();
        // Local reflow preserves consumption and the original native layout
        // until the CLI draws again.
        if (frame && renderedFrame) renderedFrame.signature = frame.signature;
      });
    }, dispose };
}

module.exports = { createCodexTerminalUi };
