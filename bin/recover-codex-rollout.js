#!/usr/bin/env node

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  appendAuditEvent,
  appendRuntimeWorklog,
  appendSessionLatestLog,
  appendSessionWorklog,
  getSession,
  listAttempts,
  listTurns,
} = require('../src/store');
const { closeDatabase, getDatabase } = require('../src/database');
const { shellResults, polledShellSessions } = require('../src/codex-tool-output');

function fail(message, code = 64) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function parseArguments(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    const value = values[index + 1];
    if (!key?.startsWith('--') || value == null) fail(`missing value for ${key || 'argument'}`);
    result[key] = value;
  }
  const required = ['--task', '--turn', '--attempt', '--rollout'];
  for (const key of required) if (!String(result[key] || '').trim()) fail(`${key} is required`);
  return result;
}

function rolloutOffset(value, size) {
  if (value == null || value === '') return 0;
  if (!/^\d+$/.test(String(value))) fail('--offset must be a non-negative integer');
  const offset = Number(value);
  if (!Number.isSafeInteger(offset) || offset > size) fail('--offset exceeds the rollout size');
  return offset;
}

function readRolloutIncrement(descriptor, offset) {
  const stat = fs.fstatSync(descriptor);
  if (!stat.isFile()) fail('rollout must be a regular file');
  if (offset > stat.size) fail('rollout shrank before its increment could be read');
  if (offset > 0) {
    const boundary = Buffer.allocUnsafe(1);
    if (fs.readSync(descriptor, boundary, 0, 1, offset - 1) !== 1 || boundary[0] !== 0x0a) {
      fail('rollout increment does not start at a record boundary');
    }
  }
  const bytes = stat.size - offset;
  if (bytes > 128 * 1024 * 1024) fail('rollout increment exceeds the 128 MiB recovery limit');
  const content = Buffer.allocUnsafe(bytes);
  let position = 0;
  while (position < bytes) {
    const length = fs.readSync(descriptor, content, position, bytes - position, offset + position);
    if (!length) fail('rollout changed while its increment was being read');
    position += length;
  }
  return content;
}

function parseJsonObjectsAfter(source, token) {
  const values = [];
  let searchFrom = 0;
  while (searchFrom < source.length) {
    const tokenAt = source.indexOf(token, searchFrom);
    if (tokenAt === -1) break;
    let start = tokenAt + token.length;
    while (/\s/.test(source[start] || '')) start += 1;
    if (source[start] !== '{') {
      searchFrom = start + 1;
      continue;
    }
    let depth = 0;
    let quote = '';
    let escaped = false;
    let end = -1;
    for (let index = start; index < source.length; index += 1) {
      const char = source[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === '"') {
        quote = char;
        continue;
      }
      if (char === '{') depth += 1;
      if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          end = index + 1;
          break;
        }
      }
    }
    if (end === -1) break;
    try { values.push(JSON.parse(source.slice(start, end))); } catch {}
    searchFrom = end;
  }
  return values;
}

function toolCommands(payload) {
  const source = String(payload.input || '');
  if (/(?:^|[._])exec_command$/.test(String(payload.name))) {
    try {
      const args = JSON.parse(source);
      if (typeof args.cmd === 'string') return [{ command: args.cmd, cwd: String(args.workdir || '') }];
    } catch {}
  }
  const commands = parseJsonObjectsAfter(source, 'tools.exec_command(')
    .filter((value) => value && Object.hasOwn(value, 'cmd'))
    .map((value) => ({
      command: typeof value.cmd === 'string' ? value.cmd : JSON.stringify(value.cmd),
      cwd: String(value.workdir || ''),
    }));
  if (commands.length) return commands;
  return [{
    command: `[Codex tool: ${String(payload.name || 'unknown')}]\n${source}`,
    cwd: '',
  }];
}

function toolOutputText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return value == null ? '' : JSON.stringify(value);
  return value.map((item) => {
    if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
    return typeof item === 'string' ? item : JSON.stringify(item);
  }).join('');
}

function assistantText(payload) {
  if (payload.type !== 'message' || payload.role !== 'assistant' || !Array.isArray(payload.content)) return '';
  return payload.content
    .filter((item) => item && ['output_text', 'text'].includes(item.type))
    .map((item) => String(item.text || ''))
    .join('');
}

function createRolloutAuditReader(options) {
  const taskId = String(options['--task']);
  const turnId = String(options['--turn']);
  const attemptId = String(options['--attempt']);
  const rolloutPath = path.resolve(options['--rollout']);
  const configuredWorkingDirectory = String(options['--working-dir'] || '');

  const task = getSession(taskId);
  if (!task) fail(`task not found: ${taskId}`);
  if (!listTurns(taskId, 500, 0).some((turn) => turn.id === turnId)) {
    fail(`turn does not belong to task: ${turnId}`);
  }
  if (!listAttempts(taskId, { limit: 500 }).some((attempt) => attempt.id === attemptId && attempt.turnId === turnId)) {
    fail(`attempt does not belong to turn: ${attemptId}`);
  }

  let stat;
  try { stat = fs.lstatSync(rolloutPath); } catch { fail(`rollout not found: ${rolloutPath}`); }
  if (!stat.isFile() || stat.isSymbolicLink()) fail('rollout must be a regular file');
  let offset = rolloutOffset(options['--offset'], stat.size);
  const descriptor = fs.openSync(rolloutPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const opened = fs.fstatSync(descriptor);
  if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
    fs.closeSync(descriptor);
    fail('rollout changed before its audit reader could be opened');
  }
  let lineNumber = 0;
  let closed = false;
  const recordKey = crypto.createHash('sha256')
    .update(`${taskId}\0${turnId}\0${attemptId}\0${rolloutPath}`)
    .digest('hex').slice(0, 24);
  const db = getDatabase();
  const pendingTools = new Map();
  const pendingCells = new Map();
  const pendingSessions = new Map();
  let agentMessages = 0;
  let commandStarts = 0;
  let commandCompletions = 0;

  function appendRecovered(record, suffix, event, message, level = 'info') {
    // A record keeps its identity as the file grows and during final recovery.
    const id = `rollout-${recordKey}-${record.offset}-${suffix}`;
    if (db.prepare('SELECT 1 FROM worklog_events WHERE id=?').get(id)) return false;
    appendRuntimeWorklog(taskId, {
      id,
      turnId,
      ts: record.value.timestamp,
      kind: `runtime.${event.type}`,
      level,
      message,
      payload: {
        turnId,
        attemptId,
        recoveredFromRollout: true,
        rolloutLine: record.line,
        event,
      },
    }, event, attemptId, configuredWorkingDirectory);
    appendSessionLatestLog(taskId, `${JSON.stringify(event)}\n`);
    return true;
  }

  function importRecords(records) {
    for (const record of records) {
      const envelope = record.value;
      const payload = envelope.payload || {};
      if (envelope.type === 'response_item') {
        const text = assistantText(payload);
        if (text) {
          const event = {
            type: 'item.completed',
            item: { id: payload.id, type: 'agent_message', text },
            recovered_from_rollout: { timestamp: envelope.timestamp, line: record.line },
          };
          if (appendRecovered(record, 'agent', event, text)) agentMessages += 1;
          continue;
        }
        const nativeShellCall = payload.type === 'function_call'
          && /(?:^|[._])(?:exec_command|write_stdin)$/.test(String(payload.name));
        if (payload.type === 'custom_tool_call' || nativeShellCall) {
          const toolPayload = nativeShellCall ? { ...payload, input: payload.arguments } : payload;
          const commands = toolCommands(toolPayload).map((command, index) => ({
            ...command,
            runtimeItemId: commandsId(payload.call_id || payload.id, index),
          }));
          pendingTools.set(String(payload.call_id || payload.id), {
            record, payload: toolPayload, commands, segments: new Map(), sessions: new Set(), returned: false, exitCode: null,
          });
          for (const command of commands) {
            const event = {
              type: 'item.started',
              item: {
                id: command.runtimeItemId,
                type: 'command_execution',
                command: command.command,
                cwd: command.cwd || undefined,
                status: 'in_progress',
              },
              recovered_from_rollout: { timestamp: envelope.timestamp, line: record.line, tool: payload.name },
            };
            if (appendRecovered(record, `command-${command.runtimeItemId}-started`, event, command.command)) commandStarts += 1;
          }
          continue;
        }
        if (payload.type === 'custom_tool_call_output' || payload.type === 'function_call_output') {
          const callId = String(payload.call_id || '');
          const pending = pendingTools.get(callId);
          if (!pending) continue;
          const output = toolOutputText(payload.output);
          let waitedCell = '';
          if (/(?:^|[._])wait$/.test(String(pending.payload.name))) {
            try { waitedCell = String(JSON.parse(pending.payload.input).cell_id || ''); } catch {}
          }
          if (waitedCell) {
            pending.segments.set(record.offset, output);
            pending.returned = true;
            updateTool(record, pending);
            const original = pendingCells.get(waitedCell);
            if (original) consumeToolOutput(record, original, output);
          } else {
            consumeToolOutput(record, pending, output);
          }
          pendingTools.delete(callId);
        }
      }
    }
  }

  function consumeToolOutput(record, pending, output) {
    pending.segments.set(record.offset, output);
    const runningCell = output.match(/^Script running with cell ID (\S+)/)?.[1];
    if (runningCell) {
      pending.cellId = runningCell;
      pendingCells.set(runningCell, pending);
    } else {
      pending.returned = true;
      if (pending.cellId) pendingCells.delete(pending.cellId);
    }

    const results = shellResults(output);
    const polled = polledShellSessions(pending.payload);
    const runningSessions = new Set(results.filter(result => result.session_id != null && !Number.isInteger(result.exit_code))
      .map(result => String(result.session_id)));
    const terminalResults = results.filter(result => Number.isInteger(result.exit_code));
    const terminalBySession = new Map(terminalResults.filter(result => result.session_id != null)
      .map(result => [String(result.session_id), result]));
    const unlabelled = terminalResults.filter(result => result.session_id == null);
    const remaining = [...polled].filter(id => !runningSessions.has(id) && !terminalBySession.has(id));
    // Unlabelled write_stdin results are attributable only when every requested
    // Session has a result and this cell does not also launch shell commands.
    if (!String(pending.payload.input || '').includes('tools.exec_command(') && remaining.length === unlabelled.length) {
      remaining.forEach((id, index) => terminalBySession.set(id, unlabelled[index]));
    }
    for (const id of polled) {
      const owners = pendingSessions.get(id);
      if (!owners) continue;
      for (const owner of owners) {
        owner.segments.set(record.offset, output);
        if (terminalBySession.has(id)) {
          owner.sessions.delete(id);
          if (owner.commands.length === 1) owner.exitCode ||= terminalBySession.get(id).exit_code;
        }
        updateTool(record, owner);
      }
      if (terminalBySession.has(id)) pendingSessions.delete(id);
    }
    for (const id of runningSessions) {
      if (polled.has(id)) continue;
      pending.sessions.add(id);
      const owners = pendingSessions.get(id) || new Set();
      owners.add(pending);
      pendingSessions.set(id, owners);
    }
    if (!pending.sessions.size && pending.commands.length === 1 && results.length === 1 && !polled.size) {
      pending.exitCode = results[0].exit_code ?? null;
    }
    updateTool(record, pending);
  }

  function updateTool(record, pending, interrupted = false) {
    const terminal = interrupted || (pending.returned && !pending.sessions.size);
    const output = [...pending.segments.values()].join('\n');
    for (const command of pending.commands) {
      const event = {
        type: terminal ? 'item.completed' : 'item.updated',
        item: {
          id: command.runtimeItemId,
          type: 'command_execution',
          command: command.command,
          cwd: command.cwd || undefined,
          aggregated_output: output,
          exit_code: pending.exitCode,
          status: interrupted ? 'interrupted' : (terminal ? (pending.exitCode ? 'failed' : 'completed') : 'in_progress'),
        },
        recovered_from_rollout: { timestamp: record.value.timestamp, line: record.line, tool: pending.payload.name },
      };
      if (appendRecovered(record, `command-${command.runtimeItemId}-${terminal ? (interrupted ? 'interrupted' : 'completed') : 'updated'}`,
        event, command.command, interrupted ? 'warn' : 'info') && terminal) commandCompletions += 1;
    }
  }

  function interruptPendingTools() {
    const pending = new Set([...pendingTools.values(), ...pendingCells.values()]);
    for (const owners of pendingSessions.values()) for (const owner of owners) pending.add(owner);
    for (const tool of pending) {
      tool.segments.set('interrupted', 'No terminal tool or shell result was recorded before the Codex turn was interrupted.');
      updateTool(tool.record, tool, true);
    }
  }

  function read({ final = false } = {}) {
    if (closed) throw new Error('Rollout audit reader is already closed');
    const readOffset = offset;
    let source = readRolloutIncrement(descriptor, readOffset);
    // A JSONL record can be split across writes, including within UTF-8 text.
    if (!final) source = source.subarray(0, source.lastIndexOf(0x0a) + 1);
    const sourceHash = crypto.createHash('sha256')
      .update(`${rolloutPath}\0${readOffset}\0`)
      .update(source)
      .digest('hex');
    const markerId = `rollout-recovery-${sourceHash.slice(0, 24)}`;
    if (final && db.prepare('SELECT 1 FROM worklog_events WHERE id=?').get(markerId)) {
      close();
      return { ok: true, alreadyRecovered: true, taskId, sourceHash };
    }
    const records = [];
    let recordOffset = readOffset;
    const lines = source.length ? source.toString('utf8').split('\n') : [];
    if (source.at(-1) === 0x0a) lines.pop();
    for (const line of lines) {
      const currentOffset = recordOffset;
      recordOffset += Buffer.byteLength(line) + 1;
      lineNumber += 1;
      if (!line.trim()) continue;
      try { records.push({ offset: currentOffset, line: lineNumber, value: JSON.parse(line) }); } catch {}
    }
    if (final) appendSessionLatestLog(taskId, `\nRECOVERED CODEX SESSION EVENTS sha256=${sourceHash}\n`);
    importRecords(records);
    if (final) interruptPendingTools();

    offset = readOffset + source.length;
    const summary = {
      sourceHash,
      rolloutPath,
      rolloutOffset: readOffset,
      agentMessages,
      commandStarts,
      commandCompletions,
    };
    if (!final) return { ok: true, taskId, ...summary };
    appendSessionWorklog(taskId, {
      id: markerId,
      turnId,
      kind: 'runtime.rollout.recovered',
      message: `Recovered ${agentMessages} Agent messages and ${commandCompletions} command outputs from the Codex Session rollout.`,
      payload: summary,
    });
    appendAuditEvent({
      id: `audit-${markerId}`,
      actor: 'recovery-tool',
      scope: 'session',
      kind: 'session.rollout.recovered',
      message: `Recovered original Codex Session events for ${taskId}`,
      taskId,
      entityType: 'turn',
      entityId: turnId,
      payload: summary,
    });
    close();
    return { ok: true, alreadyRecovered: false, taskId, ...summary };
  }
  function close() {
    if (closed) return;
    closed = true;
    fs.closeSync(descriptor);
  }
  return { read, close };
}

function recoverRollout(options) {
  const reader = createRolloutAuditReader(options);
  try { return reader.read({ final: true }); }
  finally { reader.close(); }
}

function commandsId(callId, index) {
  return `${String(callId || 'tool-call')}-${index + 1}`;
}

function main() {
  const result = recoverRollout(parseArguments(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

module.exports = { createRolloutAuditReader, recoverRollout, toolCommands, toolOutputText };

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`recover-codex-rollout: ${error.stack || error.message}\n`);
    process.exitCode = Number(error.exitCode || 1);
  } finally {
    try { closeDatabase(); } catch {}
  }
}
