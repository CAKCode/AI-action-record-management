const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const checker = path.resolve(__dirname, '../bin/check-source.js');

test('source checks reject a syntax error after a valid file, including Python and extensionless tools', t => {
  const root = fs.mkdtempSync('/tmp/source-syntax-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const valid = path.join(root, 'valid.js');
  fs.writeFileSync(valid, 'const value = 1;\n');
  for (const [name, content] of [
    ['invalid.js', 'const = invalid;\n'],
    ['invalid.py', 'def invalid(:\n'],
    ['node-tool', '#!/usr/bin/env node\nconst = invalid;\n'],
  ]) {
    const file = path.join(root, name);
    fs.writeFileSync(file, content);
    const result = spawnSync(process.execPath, [checker, valid, file], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, '后续文件存在语法错误时整体检查必须失败');
    assert.match(result.stderr, /SyntaxError/);
  }
});
