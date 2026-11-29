'use strict';

// These commands only inspect or change the local UI. Everything else remains
// protected as possible model input until the rollout acknowledges a turn.
const LOCAL_COMMANDS = new Set(['/model', '/status', '/help', '/theme', '/diff', '/ps', '/permissions', '/approvals']);
const MAX_TRACKED_PROMPT_CHARS = 1024;
const MAX_TRACKED_OSC_CHARS = 4096;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const COLOR_RESPONSE = /^\x1b\](?:(?:10|11|12);|4;\d+;)rgb:[\da-f]{1,4}\/[\da-f]{1,4}\/[\da-f]{1,4}(?:\x07|\x1b\\)$/i;

function createCodexInputTracker() {
  let draft = '';
  let hasText = false;
  let uncertain = false;
  let pasted = false;
  let pasteInResumePicker = false;
  let escape = '';
  let escapeInResumePicker = false;
  let pickerCancelPending = false;

  function resetDraft() {
    draft = '';
    hasText = false;
    uncertain = false;
  }

  function appendDraft(token) {
    hasText ||= Boolean(token.trim());
    if (draft.length < MAX_TRACKED_PROMPT_CHARS) draft += token;
    else uncertain = true;
  }

  function hasCompletionPrefix() {
    return !uncertain && (/^\/\S*$/.test(draft) || /(?:^|\s)[@$]\S*$/.test(draft));
  }

  function completeLocalCommand() {
    if (uncertain || draft.length < 3 || !/^\/\S+$/.test(draft)) return;
    const matches = [...LOCAL_COMMANDS].filter(command => command.startsWith(draft));
    if (matches.length === 1) draft = matches[0] + ' ';
  }

  function clearCurrentLine() {
    // Navigation or a truncated draft leaves the cursor unknown. Preserve
    // protection instead of asserting that Ctrl+U emptied the composer.
    if (uncertain) return;
    draft = draft.slice(0, draft.lastIndexOf('\n') + 1);
    hasText = Boolean(draft.trim());
  }

  function observeUi(ui) {
    if (ui?.composer && !ui.resumePicker) pickerCancelPending = false;
  }

  function interrupt({ ui = null, onPickerAction = () => {} } = {}) {
    let repair = '';
    if (pasted) repair = PASTE_END.startsWith(escape) ? PASTE_END.slice(escape.length) : PASTE_END;
    else if (escape && PASTE_START.startsWith(escape)) repair = PASTE_START.slice(escape.length) + PASTE_END;
    // Only delivered bytes are tracked here. Queued paste content is discarded,
    // but the native reader must leave paste mode before it can receive Ctrl+C.
    const cancelPicker = ui?.resumePicker || pasteInResumePicker || pickerCancelPending || (escape && escapeInResumePicker);
    resetDraft();
    pasted = false;
    pasteInResumePicker = false;
    escape = '';
    escapeInResumePicker = false;
    pickerCancelPending = false;
    if (cancelPicker) onPickerAction('cancel');
    return repair + '\x03';
  }

  function accept(input, { running = false, ui = null, onSubmission = () => {}, onPickerAction = () => {},
    onHintConsumed = () => {} } = {}) {
    observeUi(ui);
    if (/^\x1b+$/.test(input) && (ui?.modal || ui?.resumePicker || pickerCancelPending) && !pasted && !escape) {
      // Repeated Escape can arrive before the native picker redraws. Keep only
      // its cancellation intent, without treating later text as picker search.
      pickerCancelPending ||= Boolean(ui?.resumePicker);
      if (pickerCancelPending) onPickerAction('cancel');
      onHintConsumed();
      resetDraft();
      escape = '';
      return 0;
    }
    if (input) pickerCancelPending = false;
    let submissions = 0;
    const submit = (maySwitchThread, switchOnly = false, pickerCommand = '') => {
      submissions++;
      onSubmission(switchOnly ? { maySwitchThread, switchOnly, ...(pickerCommand ? { pickerCommand } : {}) } : { maySwitchThread });
    };
    const confirmPlanChoice = index => {
      const choice = ui.planChoices[index];
      if (/\byes\b/i.test(choice)) submit(/\bclear\b/i.test(choice));
      resetDraft();
      ui = null;
    };
    for (const token of input) {
      if (pasted && pasteInResumePicker && !escape && token !== '\x1b') continue;
      if (ui?.resumePicker && !escape && token !== '\x1b') {
        if (!pasted && (token === '\r' && !ui.resumeEmpty || token === '\x03')) {
          onPickerAction(token === '\r' ? 'select' : 'cancel');
          onHintConsumed();
          ui = null;
        }
        resetDraft();
        continue;
      }
      if (escape || token === '\x1b') {
        if (!escape) escapeInResumePicker = Boolean(ui?.resumePicker) || (pasted && pasteInResumePicker);
        escape += token;
        if (!pasted && escape.startsWith('\x1b]')) {
          // Browser color reports can span messages. Only complete, recognized
          // replies are ignored; pasted or unknown input keeps its protection.
          const complete = token === '\x07' || escape.endsWith('\x1b\\');
          if (!complete && escape.length < MAX_TRACKED_OSC_CHARS && (token >= ' ' || token === '\x1b')) continue;
          if (complete && COLOR_RESPONSE.test(escape)) { escape = ''; continue; }
        }
        if (escape === '\x1b' || /^\x1b\[[0-?]*[ -/]*$/.test(escape) && escape.length < 64) continue;
        if (['\x1b\r', '\x1b\n', '\x1b[13;2u', '\x1b[13;3u', '\x1b[27;2;13~', '\x1b[27;3;13~'].includes(escape)) {
          if (!escapeInResumePicker) onHintConsumed();
          appendDraft('\n');
          escape = '';
          continue;
        }
        if (escape === PASTE_START) {
          pasted = true;
          pasteInResumePicker = escapeInResumePicker;
          if (!pasteInResumePicker) onHintConsumed();
        } else if (escape === PASTE_END) {
          if (!pasteInResumePicker && !escapeInResumePicker) onHintConsumed();
          if (pasteInResumePicker && !ui?.resumePicker) ui = { resumePicker: true };
          pasted = false;
          pasteInResumePicker = false;
        } else if (ui?.resumePicker) {
          // Selector navigation belongs to the local UI, including Home/End.
          resetDraft();
        } else if (ui?.modal && /^\x1b\[[AB]$/.test(escape)) {
          if (ui.planChoices?.length) {
            ui.selectedChoice = (ui.selectedChoice + (escape.endsWith('A') ? -1 : 1) + ui.planChoices.length) % ui.planChoices.length;
          }
        } else if (!/^\x1b\[(?:[IO]|[?\d;]*[cR])$/.test(escape)) {
          if (!/^\x1b\[[AB]$/.test(escape)) onHintConsumed();
          uncertain = true;
          if (!/^\x1b\[[ABCD]$/.test(escape)) ui = null;
        }
        escape = '';
        if (!['\r', '\n', '\t'].includes(token)) continue;
        ui = null;
      }
      // Automatic terminal replies and menu navigation keep the confirmation
      // available. Ordinary user input consumes it only after a successful write.
      onHintConsumed();
      if (token === '\x03') { resetDraft(); ui = null; continue; }
      if (token === '\x15') { clearCurrentLine(); continue; }
      if (token === '\x7f' || token === '\b') {
        draft = Array.from(draft).slice(0, -1).join('');
        hasText = Boolean(draft.trim());
        continue;
      }
      if (!pasted && token === '\t') {
        if (hasCompletionPrefix()) { completeLocalCommand(); continue; }
        if (ui?.modal) { resetDraft(); ui = null; continue; }
        if (!running) continue;
        if (hasText || uncertain) submit(false);
        resetDraft();
        continue;
      }
      if (!pasted && token === '\r') {
        if (ui?.modal) {
          if (ui.planChoices?.length) { confirmPlanChoice(ui.selectedChoice); continue; }
          if (ui.executesTurn) submit(Boolean(ui.maySwitchThread));
          resetDraft(); ui = null; continue;
        }
        if (ui?.mentionCompletion && /(?:^|\s)[@$]\S*$/.test(draft)) {
          appendDraft(' ');
          ui = null;
          continue;
        }
        completeLocalCommand();
        const command = draft.trim().split(/\s+/, 1)[0];
        const localCommand = !uncertain && !/[\r\n]/.test(draft) && LOCAL_COMMANDS.has(command);
        if (!localCommand && (hasText || uncertain)) {
          const switchesThread = ['/new', '/clear', '/fork', '/resume'].includes(command);
          const switchOnly = switchesThread && draft.trim() === command;
          submit(switchesThread, switchOnly, switchOnly && command === '/resume' ? command : '');
        }
        running ||= submissions > 0;
        ui = null;
        resetDraft();
        continue;
      }
      if (!pasted && ui?.planChoices?.length && /^[1-9]$/.test(token)
        && Number(token) <= ui.planChoices.length) {
        confirmPlanChoice(Number(token) - 1);
        continue;
      }
      if (token >= ' ' || pasted || token === '\n') {
        appendDraft(token);
      } else uncertain = true;
    }
    return submissions;
  }

  function checkpoint() {
    const previous = { draft, hasText, uncertain, pasted, pasteInResumePicker, escape, escapeInResumePicker, pickerCancelPending };
    return () => { ({ draft, hasText, uncertain, pasted, pasteInResumePicker, escape, escapeInResumePicker, pickerCancelPending } = previous); };
  }

  return { accept, interrupt, checkpoint, observeUi, isEmpty: () => !hasText && !uncertain && !pasted && !escape };
}

module.exports = { createCodexInputTracker };
