#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function sourceFiles() {
  const files = ['server.js', 'worker.js'].map(file => path.join(root, file));
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (directory === path.join(root, 'public') && ['frontend', 'vendor'].includes(entry.name)) continue;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && (/\.(?:[cm]?js|py)$/.test(entry.name)
        || directory === path.join(root, 'bin', 'full-access')
          && /^#!.*\bnode\b/.test(fs.readFileSync(file, 'utf8').split('\n', 1)[0]))) files.push(file);
    }
  }
  for (const directory of ['src', 'bin', 'public', 'frontend/src']) visit(path.join(root, directory));
  return files.sort();
}

function check(files) {
  let failed = false;
  for (const file of files) {
    const python = path.extname(file) === '.py';
    const result = spawnSync(python ? 'python3' : process.execPath, python
      ? ['-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), filename=sys.argv[1])', file]
      : ['--check', file], { stdio: 'inherit' });
    if (result.error) console.error(`${file}: ${result.error.message}`);
    if (result.error || result.status !== 0) failed = true;
  }
  return !failed;
}

if (require.main === module) {
  const files = process.argv.length > 2 ? process.argv.slice(2).map(file => path.resolve(file)) : sourceFiles();
  process.exitCode = check(files) ? 0 : 1;
  if (!process.exitCode) console.log(`Syntax checked ${files.length} application source files.`);
}

module.exports = { sourceFiles, check };
