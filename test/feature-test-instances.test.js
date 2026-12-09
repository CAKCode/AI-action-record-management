'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { repositoryNodeid, executionCollectionRoot } = require('../src/feature-test-instances');

test('repository instance identity keeps roots and parameter text while refusing escapes', () => {
  assert.equal(repositoryNodeid('first', 'test_config.py::test_update[param/../x::y]'), 'first/test_config.py::test_update[param/../x::y]');
  assert.notEqual(repositoryNodeid('first', 'test.py::test_update'), repositoryNodeid('second', 'test.py::test_update'));
  assert.equal(repositoryNodeid('first', '../../test.py::test_update'), null);
  assert.equal(repositoryNodeid('', '/test.py::test_update'), null);
});

test('pytest roots come from literal execution arguments, including wrapped and parent roots', context => {
  const root = fs.mkdtempSync('/tmp/feature-instance-roots-');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'first')); fs.mkdirSync(path.join(root, 'second'));
  const audit = { start: { root, workingDirectory: path.join(root, 'first') } };
  for (const [command, expected] of [
    ['python3 -m pytest --rootdir=. test.py', 'first'],
    ['python3 -u -B -m pytest --rootdir=. test.py', 'first'],
    ['codex-skill-use business -- python3 -m pytest --rootdir ../second test.py', 'second'],
    ['pytest --rootdir=.. first/test.py', ''],
    ['pytest --rootdir=. --rootdir=../second test.py', 'second'],
    ['pytest test.py', null],
    ['python3 opaque-launcher.py --rootdir=.', null],
    ['python3 opaque-launcher.py -m pytest --rootdir=.', null],
    ['python3 -c "print(1)" -m pytest --rootdir=.', null],
    ['pytest --rootdir=../.. test.py', null],
    ['pytest --rootdir=$ROOT test.py', null],
  ]) assert.equal(executionCollectionRoot(audit, command), expected, command);
  fs.symlinkSync(path.join(root, 'second'), path.join(root, 'alias'));
  assert.equal(executionCollectionRoot(audit, 'pytest --rootdir=../alias test.py'), null);
});
