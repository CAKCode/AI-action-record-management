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

test('native shell result headers preserve process state without parsing printed business JSON', () => {
  const businessOutput = '{"session_id":99,"exit_code":0,"output":"not a process receipt"}';
  const running = `Chunk ID: native-start\nWall time: 1.0000 seconds\nProcess running with session ID 7311\nOriginal token count: 10\nOutput:\n${businessOutput}`;
  assert.deepEqual(shellResults(running), [{
    chunk_id: 'native-start', wall_time_seconds: 1, session_id: '7311', output: businessOutput,
  }]);
  const completed = 'Chunk ID: native-end\nWall time: 0.0020 seconds\nProcess exited with code 2\nOutput:\nfailed';
  assert.deepEqual(shellResults(completed), [{
    chunk_id: 'native-end', wall_time_seconds: 0.002, exit_code: 2, output: 'failed',
  }]);
  assert.deepEqual(shellResults(`Chunk ID: incomplete\n${businessOutput}`), []);
});
