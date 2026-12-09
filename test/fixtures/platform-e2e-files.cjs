'use strict';
const fs = require('node:fs');
const path = require('node:path');

function removeIsolatedPlatform(root) {
  if (!path.isAbsolute(root) || !path.basename(root).startsWith('codex-platform-e2e-')) {
    throw new Error('Refusing to remove a directory outside the E2E temporary platform');
  }
  function makeDirectoriesWritable(directory) {
    let stat;
    try { stat = fs.lstatSync(directory); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    fs.chmodSync(directory, (stat.mode & 0o777) | 0o700);
    for (const entry of fs.readdirSync(directory)) makeDirectoriesWritable(path.join(directory, entry));
  }
  makeDirectoriesWritable(root);
  fs.rmSync(root, { recursive: true, force: true });
}

module.exports = { removeIsolatedPlatform };
