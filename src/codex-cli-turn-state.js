'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createThreadTurnState } = require('./codex-turn-state');
const { createLifecycleJournal } = require('./codex-lifecycle');

// The native hook journal identifies foreground sessions. Rollouts independently
// prove completion for every thread in this CLI's isolated home.
function createCliTurnState(runtime) {
  if (!runtime.lifecycle) return createThreadTurnState(runtime);
  const initialThreadId = runtime.threadId;
  const journal = createLifecycleJournal(runtime.lifecycle);
  const threads = new Map();
  const seenFiles = new Map(runtime.lifecycle.initialFiles || []);
  const confirmedThreads = new Set([runtime.threadId]);
  const unconfirmedThreads = new Set();
  const mainStarts = new Set([runtime.threadId]);
  const knownMainThreads = new Set([runtime.threadId]);
  const unboundMainStarts = new Set();
  const transitions = new Set();
  let primary = runtime.threadId;
  let binding = null;
  let fault = null;
  let journalComplete = true;
  let discoveryComplete = true;
  let journalCaughtUp = true;
  let switchAcknowledged = false;
  let latestMainTurnId = '';
  let lastMainPromptOffset = 0;

  function thread(id) {
    if (!threads.has(id)) threads.set(id, createThreadTurnState({ ...runtime, threadId: id }));
    return threads.get(id);
  }
  thread(primary);

  function discover(initial = false) {
    discoveryComplete = true;
    let count = 0;
    function visit(directory) {
      let entries;
      try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT' && initial) return; throw error; }
      for (const entry of entries) {
        if (++count > 10000) throw new Error('Too many Codex session files to observe safely');
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) { visit(file); continue; }
        if (!entry.isFile() || !file.endsWith('.jsonl')) continue;
        const stat = fs.statSync(file);
        const fingerprint = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
        if (seenFiles.get(file) === fingerprint) continue;
        if (!initial) {
          const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          let record;
          try {
            const buffer = Buffer.alloc(64 * 1024);
            const length = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
            const newline = buffer.subarray(0, length).indexOf(10);
            if (newline !== -1) record = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
          } finally { fs.closeSync(descriptor); }
          if (record?.type !== 'session_meta' || !record.payload?.id) { discoveryComplete = false; continue; }
          thread(record.payload.id);
          const source = record.payload.source;
          if (source && typeof source === 'object' && (source.subagent || source.internal)) {
            confirmedThreads.add(record.payload.id);
            unconfirmedThreads.delete(record.payload.id);
          }
          if (!confirmedThreads.has(record.payload.id)) unconfirmedThreads.add(record.payload.id);
        }
        seenFiles.set(file, fingerprint);
      }
    }
    visit(path.join(runtime.codexHome, 'sessions'));
  }
  if (!runtime.lifecycle.initialFiles) {
    discover(true);
    runtime.lifecycle.initialFiles = [...seenFiles];
  }

  function refresh() {
    if (fault) throw fault;
    try {
      const batch = journal.read();
      journalComplete = batch.complete;
      journalCaughtUp = batch.caughtUp;
      for (const event of batch.events) {
        const observer = thread(event.threadId);
        confirmedThreads.add(event.threadId);
        unconfirmedThreads.delete(event.threadId);
        // A main SessionStart plus actual admission identifies the foreground.
        // Hook processes can append out of order; native v7 turn IDs retain the
        // admission order, so a delayed old hook cannot revert the binding.
        if (event.kind === 'SessionStart' && !event.subagent) {
          if (!['startup', 'resume', 'clear', 'fork', 'compact'].includes(event.source)) {
            throw new Error('Unknown Codex main-session transition');
          }
          mainStarts.add(event.threadId);
          if (!knownMainThreads.has(event.threadId)) unboundMainStarts.add(event.threadId);
        }
        if (event.kind === 'UserPromptSubmit' && !event.subagent && mainStarts.has(event.threadId)) {
          unboundMainStarts.delete(event.threadId);
          const orderedId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9-]+$/i;
          if (orderedId.test(event.turnId || '') && orderedId.test(latestMainTurnId)
            && event.turnId < latestMainTurnId) continue;
          latestMainTurnId = event.turnId || latestMainTurnId;
          lastMainPromptOffset = event.endOffset;
          knownMainThreads.add(event.threadId);
          if (event.threadId !== primary) {
            primary = event.threadId;
            binding = { threadId: primary };
          }
          for (const transition of transitions) {
            if (event.threadId === transition.threadId && event.turnId && event.turnId === transition.priorTurnId) continue;
            switchAcknowledged = true;
            // New threads must replay the turn already written by the time the
            // observer sees the hook; old-thread completion cannot acknowledge it.
            transition.cancel = observer.submitted(transition.count, {
              offset: transition.threadId === primary ? transition.offset : 0,
              turnId: event.turnId,
            });
            transitions.delete(transition);
            if (transition.count) break;
          }
        }
      }
      discover();
    } catch (error) { fault = error; throw error; }
  }

  function snapshot() {
    refresh();
    const snapshots = [...threads.entries()].map(([id, observer]) => {
      const value = observer.snapshot();
      return id !== initialThreadId && value.revision === 0 ? { ...value, state: 'unknown' } : value;
    });
    const main = thread(primary).snapshot();
    const busy = transitions.size || snapshots.some(value => value.state === 'busy');
    const unknown = binding || unconfirmedThreads.size || unboundMainStarts.size || !journalComplete || !discoveryComplete
      || snapshots.some(value => value.state === 'unknown');
    return { ...main, state: busy ? 'busy' : unknown ? 'unknown' : 'idle',
      turnActive: snapshots.some(value => value.turnActive),
      revision: snapshots.reduce((sum, value) => sum + value.revision, 0), binding, switchAcknowledged,
      journalCaughtUp, primaryThreadId: primary, lastMainPromptOffset,
      bindingComplete: journalComplete && discoveryComplete && unconfirmedThreads.size === 0 && unboundMainStarts.size === 0 };
  }

  function submitted(count = 1, flags = []) {
    refresh();
    if (transitions.size || flags.some(flag => flag.maySwitchThread)) {
      const baseline = thread(primary).baseline();
      const priorTurnId = thread(primary).snapshot().lastTurnId;
      const batch = Array.from({ length: count }, (_, index) => ({ count: flags[index]?.switchOnly ? 0 : 1,
        threadId: primary, offset: baseline, priorTurnId, pickerCommand: flags[index]?.pickerCommand }));
      for (const transition of batch) transitions.add(transition);
      return () => { for (const transition of batch) { transitions.delete(transition); transition.cancel?.(); } };
    }
    return thread(primary).submitted(count);
  }

  function pickerAction(action) {
    const transition = [...transitions].findLast(value => value.count === 0 && value.pickerCommand === '/resume');
    if (!transition || action === 'cancel' && transition.selectionPending) return () => {};
    const previous = { selectionPending: transition.selectionPending, cancelRequested: transition.cancelRequested };
    if (action === 'select') { transition.selectionPending = true; transition.cancelRequested = false; }
    else if (action === 'cancel') transition.cancelRequested = true;
    return () => { if (transitions.has(transition)) Object.assign(transition, previous); };
  }

  function observeUi(ui) {
    // Search can finish rendering after Enter. An empty native picker proves
    // that attempt did not select a session; a later Escape can still cancel.
    if (ui?.resumePicker && ui.resumeEmpty) {
      for (const transition of transitions) {
        if (transition.count === 0 && transition.pickerCommand === '/resume') transition.selectionPending = false;
      }
    }
    if (!ui?.composer || ui.resumePicker) return;
    // Escape can merely clear search or close a preview. Release only the
    // local picker token after the native UI returns to its chat composer.
    // The CLI can keep that composer in its alternate screen too.
    for (const transition of transitions) {
      if (transition.count === 0 && transition.cancelRequested && !transition.selectionPending) transitions.delete(transition);
    }
  }

  return { snapshot, submitted, pickerAction, observeUi, isIdle: () => snapshot().state === 'idle',
    hasPendingSwitch: () => transitions.size > 0,
    acknowledgedSwitch() { switchAcknowledged = false; },
    committedBinding(threadId) {
      if (binding?.threadId === threadId) { runtime.threadId = threadId; binding = null; }
    } };
}

module.exports = { createCliTurnState };
