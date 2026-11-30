'use strict';

const readline = require('node:readline');

// Existing PTY fixtures also serve the small configuration protocol used before
// launch. The opt-in native contract test verifies the actual Codex implementation.
function serveLifecycle() {
  if (!process.argv.includes('app-server') || !process.argv.includes('--stdio')) return false;
  const hooks = ['SessionStart', 'UserPromptSubmit', 'SubagentStart'].map(event => {
    const definition = process.argv.find(argument => argument.startsWith('hooks.' + event + '=['));
    const command = /command=("(?:[^"\\]|\\.)*")/.exec(definition || '');
    if (!command) throw new Error('Fixture observer hook is missing');
    return { source: 'sessionFlags', eventName: event, command: JSON.parse(command[1]),
      key: event, enabled: true, currentHash: 'sha256:fixture-' + event };
  });
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (!message.id) return;
    let result;
    if (message.method === 'initialize') result = {};
    else if (message.method === 'hooks/list') result = { data: [{ hooks }] };
    else if (message.method === 'config/read') result = { config: { hooks: { state: {} } } };
    else throw new Error('Unknown fixture lifecycle method: ' + message.method);
    process.stdout.write(JSON.stringify({ id: message.id, result }) + '\n');
  });
  return true;
}

module.exports = { serveLifecycle };
