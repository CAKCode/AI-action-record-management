'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);

const HELPER = path.join(__dirname, '..', 'bin', 'codex-terminal-lifecycle.js');
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'SubagentStart'];

function shellQuote(value) { return "'" + String(value).replaceAll("'", "'\\''") + "'"; }

async function prepareCodexLifecycle(runtime, context, binary) {
  const directory = path.join(runtime.codexHome, 'task-cli', context.owner.replaceAll(':', '-'));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const journal = path.join(directory, 'events.jsonl');
  fs.writeFileSync(journal, '', { mode: 0o600, flag: 'wx' });
  const config = path.join(directory, 'run.json');
  fs.writeFileSync(config, JSON.stringify({ owner: context.owner, codexHome: runtime.codexHome, journal }), { mode: 0o600, flag: 'wx' });
  const command = [process.execPath, HELPER, 'event', config].map(shellQuote).join(' ');
  const args = EVENTS.flatMap(event => ['-c', 'hooks.' + event + '=[{hooks=[{type="command",command='
    + JSON.stringify(command) + ',timeout=3}]}]']);
  if (process.env.CODEX_SESSION_POD_BACKEND === 'kubernetes') {
    // The Pod receives a fresh session config, including the same workspace
    // approval the managed Bridge launcher applies. Codex reads this before
    // accepting interactive session flags and lifecycle hooks.
    const runner = path.join(__dirname, '..', 'bin', 'bridge-stream-runner.py');
    await run(process.env.BRIDGE_PYTHON || 'python3',
      [runner, '--prepare-task-workspace', runtime.codexHome, runtime.cwdDir], { timeout: 5000, killSignal: 'SIGKILL' });
  }
  try {
    const prepared = run(process.execPath, [HELPER, 'prepare'], {
      encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    });
    prepared.child.stdin.on('error', () => {}); // execFile reports premature helper exit.
    prepared.child.stdin.end(JSON.stringify({ binary, args, command, cwd: runtime.cwdDir, codexHome: runtime.codexHome, eventCount: EVENTS.length }));
    const { stdout } = await prepared;
    return { args: JSON.parse(stdout), journal, owner: context.owner };
  } catch (error) {
    throw Object.assign(new Error('Codex lifecycle observation could not be initialized: ' + (error.stderr?.trim() || error.message)),
      { statusCode: 503 });
  }
}

function createLifecycleJournal({ journal, owner }) {
  let offset = 0;
  let identity = '';
  let pending = Buffer.alloc(0);
  let fault;
  return {
    read() {
      if (fault) throw fault;
      const descriptor = fs.openSync(journal, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(descriptor);
        const currentIdentity = stat.dev + ':' + stat.ino;
        if (!stat.isFile() || stat.size < offset || identity && identity !== currentIdentity) throw new Error('Lifecycle journal changed identity');
        identity = currentIdentity;
        const bytes = Buffer.alloc(Math.min(stat.size - offset, 512 * 1024));
        if (fs.readSync(descriptor, bytes, 0, bytes.length, offset) !== bytes.length) throw new Error('Lifecycle journal could not be read');
        const startOffset = offset - pending.length;
        const data = Buffer.concat([pending, bytes]);
        offset += bytes.length;
        const events = [];
        let start = 0;
        for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10, start)) {
          const line = data.subarray(start, newline);
          start = newline + 1;
          if (!line.length) continue;
          if (line.length > 512 * 1024) throw new Error('Lifecycle journal record is too large');
          const event = JSON.parse(line.toString('utf8'));
          if (event.owner !== owner || !event.threadId || !EVENTS.includes(event.kind)) throw new Error('Lifecycle event ownership is invalid');
          events.push({ ...event, endOffset: startOffset + start });
        }
        pending = Buffer.from(data.subarray(start));
        if (pending.length > 512 * 1024) throw new Error('Lifecycle journal record is too large');
        return { caughtUp: offset === stat.size, complete: offset === stat.size && pending.length === 0, events };
      } catch (error) { fault = error; throw error; }
      finally { fs.closeSync(descriptor); }
    },
  };
}

module.exports = { prepareCodexLifecycle, createLifecycleJournal };
