const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { removeIsolatedPlatform } = require('./fixtures/platform-e2e-files.cjs');

test('E2E cleanup removes sealed directories without following an external link', () => {
  const root = fs.mkdtempSync('/tmp/codex-platform-e2e-cleanup-');
  const outside = fs.mkdtempSync('/tmp/platform-e2e-outside-');
  try {
    const file = path.join(outside, 'keep.log');
    fs.writeFileSync(file, 'keep'); fs.chmodSync(file, 0o400);
    const sealed = path.join(root, 'source/sealed'); fs.mkdirSync(sealed, { recursive: true });
    fs.writeFileSync(path.join(sealed, 'case.py'), 'frozen source');
    fs.symlinkSync(outside, path.join(root, 'outside'));
    fs.chmodSync(sealed, 0o500); fs.chmodSync(path.join(root, 'source'), 0o500);
    removeIsolatedPlatform(root);
    assert.equal(fs.existsSync(root), false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
    assert.equal(fs.statSync(file).mode & 0o777, 0o400);
  } finally { removeIsolatedPlatform(root); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('E2E cleanup rejects an unowned directory name before changing files', () => {
  const root = fs.mkdtempSync('/tmp/platform-unowned-');
  try {
    fs.writeFileSync(path.join(root, 'keep.log'), 'keep');
    assert.throws(() => removeIsolatedPlatform(root), /Refusing to remove/);
    assert.equal(fs.readFileSync(path.join(root, 'keep.log'), 'utf8'), 'keep');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
