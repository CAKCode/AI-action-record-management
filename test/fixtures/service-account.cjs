'use strict';

const fs = require('node:fs');
const path = require('node:path');

function serviceAccount(directory) {
  if (process.getuid() !== 0) return {};
  function grant(file) {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) for (const entry of fs.readdirSync(file)) grant(path.join(file, entry));
    fs.lchownSync(file, 65534, 65534);
  }
  grant(directory);
  return { uid: 65534, gid: 65534 };
}

function removeFixtureTree(directory) {
  let stat;
  try { stat = fs.lstatSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    fs.chmodSync(directory, 0o700);
    for (const entry of fs.readdirSync(directory)) removeFixtureTree(path.join(directory, entry));
    fs.rmdirSync(directory);
  } else fs.unlinkSync(directory);
}

module.exports = { serviceAccount, removeFixtureTree };
