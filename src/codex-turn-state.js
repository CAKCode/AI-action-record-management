'use strict';

const fs = require('fs');
const path = require('path');

const READ_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_RECENT_TURNS = 128;
const MAX_RECENT_MESSAGES = 256;

function openRollout(filePath) {
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(descriptor).isFile()) throw new Error('Codex rollout is not a regular file');
    return descriptor;
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

function findRollout(directory, threadId) {
  const matches = [];
  function visit(target) {
    let entries;
    try { entries = fs.readdirSync(target, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const filePath = path.join(target, entry.name);
      if (entry.isDirectory()) { visit(filePath); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const descriptor = openRollout(filePath);
      try {
        const header = Buffer.allocUnsafe(READ_BYTES);
        const length = fs.readSync(descriptor, header, 0, header.length, 0);
        const newline = header.subarray(0, length).indexOf(0x0a);
        if (newline === -1) continue;
        let record;
        try { record = JSON.parse(header.subarray(0, newline).toString('utf8')); } catch { continue; }
        if (record.type === 'session_meta' && (record.payload?.id || record.payload?.session_id) === threadId) {
          matches.push(filePath);
        }
      } finally { fs.closeSync(descriptor); }
    }
  }
  visit(directory);
  return matches.length === 1 ? matches[0] : '';
}

// Only structured lifecycle events can prove a submitted turn has finished.
// Missing, incomplete or unreadable history must never authorize termination.
function createThreadTurnState(runtime) {
  let rollout = '';
  let identity = '';
  let offset = 0;
  let pending = Buffer.alloc(0);
  let oversizedLine = false;
  let state = 'idle';
  let turnActive = false;
  const submissions = [];
  let turnId = '';
  let lastTurnId = '';
  let turnSubmission = null;
  let terminalEvent = '';
  let revision = 0;
  const recentTurns = new Map();

  function evidenceFor(id) {
    if (!id) return null;
    if (!recentTurns.has(id)) {
      recentTurns.set(id, { startOffset: 0, messages: [], completion: null });
      while (recentTurns.size > MAX_RECENT_TURNS) recentTurns.delete(recentTurns.keys().next().value);
    }
    return recentTurns.get(id);
  }

  function claimObservedAcceptance(submission) {
    const evidence = recentTurns.get(submission.turnId);
    if (!evidence) return false;
    const message = evidence.messages.find(credit => !credit.submission && credit.offset > submission.offset);
    // Completion is a fallback only for a turn without user_message. It must
    // not acknowledge another queued input after its first message was used.
    const completion = !evidence.messages.length && evidence.startOffset > submission.offset
      && evidence.completion?.offset > submission.offset && !evidence.completion.submission
      ? evidence.completion : null;
    const credit = message || completion;
    if (!credit) return false;
    credit.submission = submission;
    submission.credit = credit;
    return true;
  }

  function observe(line, endOffset) {
    let record;
    try { record = JSON.parse(line.toString('utf8')); } catch { state = 'unknown'; return; }
    if (record.type !== 'event_msg') return;
    const event = record.payload || {};
    if (event.type === 'task_started') {
      if (turnId && event.turn_id === turnId) return;
      revision++;
      // A turn can accept several user messages (steering). Keep its initial
      // candidate only as a fallback for command turns without user_message.
      turnSubmission = submissions.find(submission => endOffset > submission.offset
        && (!submission.turnId || submission.turnId === event.turn_id)) || null;
      turnId = event.turn_id || '';
      lastTurnId = turnId;
      const evidence = evidenceFor(turnId);
      if (evidence) evidence.startOffset ||= endOffset;
      state = 'busy';
      turnActive = true;
      terminalEvent = '';
    } else if (event.type === 'user_message') {
      if (turnId && event.turn_id && event.turn_id !== turnId) return;
      const evidence = evidenceFor(event.turn_id || turnId);
      const credit = { offset: endOffset, submission: null };
      if (evidence) {
        evidence.messages.push(credit);
        if (evidence.messages.length > MAX_RECENT_MESSAGES) evidence.messages.shift();
      }
      if (submissions.length && endOffset > submissions[0].offset
        && (!submissions[0].turnId || submissions[0].turnId === (event.turn_id || turnId))) {
        credit.submission = submissions.shift();
        credit.submission.credit = credit;
        revision++;
        // Acceptance without a known start is insufficient proof of idleness.
        if (!turnActive) state = 'unknown';
      }
    } else if (['task_complete', 'turn_aborted'].includes(event.type)) {
      if (turnId && event.turn_id !== turnId) return;
      const evidence = evidenceFor(event.turn_id || turnId);
      if (evidence) evidence.completion ||= { offset: endOffset, submission: null };
      const submissionIndex = submissions.indexOf(turnSubmission);
      if (submissionIndex !== -1) {
        submissions.splice(submissionIndex, 1);
        if (evidence) {
          evidence.completion.submission = turnSubmission;
          turnSubmission.credit = evidence.completion;
        }
      }
      turnSubmission = null;
      revision++;
      state = 'idle';
      turnActive = false;
      terminalEvent = event.type;
      lastTurnId = turnId || event.turn_id || lastTurnId;
      turnId = '';
    }
  }

  function refresh() {
    if (!rollout) rollout = findRollout(path.join(runtime.codexHome, 'sessions'), runtime.threadId);
    if (!rollout) return false;
    const descriptor = openRollout(rollout);
    try {
      const stat = fs.fstatSync(descriptor);
      const nextIdentity = `${stat.dev}:${stat.ino}`;
      if ((identity && identity !== nextIdentity) || stat.size < offset) {
        state = 'unknown';
        return false;
      }
      if (!identity && stat.size > MAX_SCAN_BYTES) {
        // Old tool output need not be replayed just to find the latest lifecycle.
        offset = stat.size - MAX_SCAN_BYTES;
        oversizedLine = true;
        state = 'unknown';
      }
      identity = nextIdentity;
      const limit = Math.min(stat.size, offset + MAX_SCAN_BYTES);
      const buffer = Buffer.allocUnsafe(READ_BYTES);
      while (offset < limit) {
        const length = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, limit - offset), offset);
        if (!length) return false;
        const chunk = buffer.subarray(0, length);
        let start = 0;
        for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, start)) {
          const part = chunk.subarray(start, newline);
          if (!oversizedLine && pending.length + part.length <= MAX_LINE_BYTES) {
            observe(Buffer.concat([pending, part]), offset + newline + 1);
          } else state = 'unknown';
          pending = Buffer.alloc(0);
          oversizedLine = false;
          start = newline + 1;
        }
        const rest = chunk.subarray(start);
        if (!oversizedLine && pending.length + rest.length <= MAX_LINE_BYTES) pending = Buffer.concat([pending, rest]);
        else { pending = Buffer.alloc(0); oversizedLine = true; }
        offset += length;
      }
      return offset === stat.size && pending.length === 0 && !oversizedLine;
    } finally { fs.closeSync(descriptor); }
  }

  function submitted(count = 1, { offset: baseline, turnId: expectedTurnId } = {}) {
    // Snapshot before writing Enter, so a completion from the previous turn
    // cannot clear protection while the new input is still being accepted.
    if (baseline === undefined) refresh();
    if (!rollout) rollout = findRollout(path.join(runtime.codexHome, 'sessions'), runtime.threadId);
    if (!rollout) throw new Error('Codex rollout is not available to track submitted input');
    const submittedOffset = baseline === undefined ? fs.statSync(rollout).size : baseline;
    const batch = new Set(Array.from({ length: count }, () => ({ offset: submittedOffset, turnId: expectedTurnId })));
    for (const submission of batch) {
      if (expectedTurnId && claimObservedAcceptance(submission)) continue;
      submissions.push(submission);
      const evidence = recentTurns.get(expectedTurnId);
      if (turnActive && turnId === expectedTurnId && evidence?.startOffset > submittedOffset
        && !evidence.messages.length && !submissions.includes(turnSubmission)) turnSubmission = submission;
    }
    // Input preparation may fail before PTY write. Cancel only that batch;
    // lifecycle observations and previously delivered prompts stay intact.
    return () => {
      for (let index = submissions.length - 1; index >= 0; index--) {
        if (batch.has(submissions[index])) submissions.splice(index, 1);
      }
      for (const submission of batch) {
        if (submission.credit?.submission === submission) submission.credit.submission = null;
      }
    };
  }

  return {
    submitted,
    baseline() {
      if (!rollout) rollout = findRollout(path.join(runtime.codexHome, 'sessions'), runtime.threadId);
      if (!rollout) throw new Error('Codex rollout is not available to track submitted input');
      return fs.statSync(rollout).size;
    },
    isIdle() { return refresh() && submissions.length === 0 && state === 'idle'; },
    snapshot() {
      const complete = refresh();
      return { state: submissions.length ? 'busy' : complete ? state : 'unknown',
        turnActive, terminalEvent, turnId, lastTurnId, revision };
    },
  };
}

module.exports = { createCodexTurnState: createThreadTurnState, createThreadTurnState, findRollout };
