'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { inspectBridgeSessionCleanup } = require('./bridge-runtime-cleanup');

// SQLite owns the binding intent. This idempotent projection runs while that
// ownership excludes managed turns, reset and deletion of the Bridge Session.
function projectInteractiveThread(context, binding) {
  const runtime = context.runtime;
  const { targets, recordFound } = inspectBridgeSessionCleanup({ sessionId: runtime.sessionId, sessionKey: context.sessionKey });
  if (!recordFound || path.resolve(runtime.codexHome) !== path.resolve(targets.codexHome)) {
    throw new Error('Interactive thread binding no longer matches its Bridge Session');
  }
  const descriptor = fs.openSync(targets.recordFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let record;
  try { record = JSON.parse(fs.readFileSync(descriptor, 'utf8')); }
  finally { fs.closeSync(descriptor); }
  if (record.threadId === binding.threadId) return;
  if (record.threadId !== binding.previousThreadId) throw new Error('Bridge thread binding changed concurrently');
  const temporary = targets.recordFile + '.cli-' + crypto.randomUUID();
  try {
    const output = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(output, JSON.stringify({ ...record, threadId: binding.threadId }));
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
    fs.renameSync(temporary, targets.recordFile);
    const directory = fs.openSync(path.dirname(targets.recordFile), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } finally { fs.rmSync(temporary, { force: true }); }
}

module.exports = { projectInteractiveThread };
