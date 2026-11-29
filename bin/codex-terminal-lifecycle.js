#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

async function readInput(limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw new Error('Lifecycle input exceeds its size limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function toml(value) {
  if (Array.isArray(value)) return '[' + value.map(toml).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .map(([key, item]) => JSON.stringify(key) + '=' + toml(item)).join(',') + '}';
  if (value === null || value === undefined) throw new Error('Unsupported lifecycle configuration');
  return JSON.stringify(value);
}

async function prepare(spec) {
  const child = spawn(spec.binary, [...spec.args, 'app-server', '--stdio'], {
    cwd: spec.cwd, env: { ...process.env, CODEX_HOME: spec.codexHome }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let nextId = 0;
  child.stderr.resume();
  const lines = readline.createInterface({ input: child.stdout });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  const fail = error => { for (const entry of pending.values()) entry.reject(error); pending.clear(); };
  child.on('error', fail);
  child.once('exit', () => fail(new Error('Codex lifecycle configuration process exited')));
  child.stdin.on('error', fail);
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { fail(new Error('Invalid Codex configuration response')); return; }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  const timeout = setTimeout(() => {
    fail(new Error('Codex lifecycle configuration timed out'));
    child.kill('SIGKILL');
  }, 5000);
  try {
    await request('initialize', { clientInfo: { name: 'task-cli-lifecycle', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    const inventory = await request('hooks/list', { cwds: [spec.cwd] });
    const hooks = inventory.data.flatMap(item => item.hooks || []).filter(hook => hook.source === 'sessionFlags'
      && hook.command === spec.command && hook.enabled && hook.currentHash);
    if (hooks.length !== spec.eventCount) throw new Error('Codex cannot provide the required lifecycle hooks');
    const config = await request('config/read', { includeLayers: false });
    const state = { ...(config.config?.hooks?.state || {}) };
    for (const hook of hooks) state[hook.key] = { ...state[hook.key], trusted_hash: hook.currentHash };
    // Trust only our exact definitions; retain every existing user hook setting.
    return [...spec.args, '-c', 'hooks.state=' + toml(state)];
  } finally {
    child.stdin.end();
    const kill = setTimeout(() => child.kill('SIGKILL'), 1000);
    await exited;
    clearTimeout(kill);
    clearTimeout(timeout);
    lines.close();
  }
}

function record(configFile, event) {
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(event.session_id || '')) throw new Error('Invalid lifecycle thread');
  if (!['SessionStart', 'UserPromptSubmit', 'SubagentStart'].includes(event.hook_event_name)) throw new Error('Invalid lifecycle event');
  if (event.hook_event_name === 'UserPromptSubmit'
    && !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(event.turn_id || '')) {
    throw new Error('Codex admission identity does not support ordered lifecycle observation');
  }
  if (event.transcript_path && !path.resolve(event.transcript_path).startsWith(path.resolve(config.codexHome, 'sessions') + path.sep)) {
    throw new Error('Lifecycle transcript is outside this Codex home');
  }
  const descriptor = fs.openSync(config.journal, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Lifecycle journal is unavailable');
    const line = JSON.stringify({ owner: config.owner, kind: event.hook_event_name, threadId: event.session_id,
      turnId: event.turn_id || '', source: event.source || '', subagent: Boolean(event.agent_id)
        || event.hook_event_name === 'SubagentStart', transcript: event.transcript_path || '' }) + '\n';
    const bytes = Buffer.from(line);
    if (fs.writeSync(descriptor, bytes) !== bytes.length) throw new Error('Lifecycle journal write was incomplete');
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
}

async function main() {
  if (process.argv[2] === 'prepare') process.stdout.write(JSON.stringify(await prepare(await readInput(128 * 1024))));
  else if (process.argv[2] === 'event') {
    record(process.argv[3], await readInput());
    process.stdout.write('{"suppressOutput":true}');
  }
  else throw new Error('Unknown lifecycle operation');
}

main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
