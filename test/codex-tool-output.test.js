'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { shellResults, polledShellSessions } = require('../src/codex-tool-output');

test('shell result parsing follows structured wrappers and ignores JSON printed inside command output', () => {
  const result = { chunk_id: 'chunk-a', session_id: 71, output: '{"session_id":99,"exit_code":0,"output":"business text"}' };
  const output = 'Script completed\nOutput:\n' + JSON.stringify({ i: 0, status: 'fulfilled', value: result })
    + '\n' + JSON.stringify({ i: 1, value: { exit_code: 2, output: 'actual failure' } });
  assert.deepEqual(shellResults(output), [result, { exit_code: 2, output: 'actual failure' }]);
  assert.deepEqual(shellResults('Script completed\nOutput:\nnot structured'), []);
});

test('poll attribution accepts literal shell Session IDs in direct and composed tool calls', () => {
  assert.deepEqual([...polledShellSessions({ name: 'write_stdin', input: '{"session_id":71,"chars":""}' })], ['71']);
  assert.deepEqual([...polledShellSessions({ name: 'exec', input:
    'text(await tools.write_stdin({session_id:71,chars:""})); text(await tools.write_stdin({"session_id":"72",chars:""}));' })], ['71', '72']);
  assert.deepEqual([...polledShellSessions({ name: 'exec', input: 'text(await tools.write_stdin({session_id:dynamicSession}));' })], []);
});
