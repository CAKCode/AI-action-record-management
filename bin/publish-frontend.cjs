#!/usr/bin/env node
'use strict';

// Publish assets before switching the manifest. Existing tabs may still request
// lazy chunks from their previous build, so those hashed assets remain available.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const source = path.resolve(__dirname, '../frontend/dist');
const target = path.resolve(__dirname, '../public/frontend');
const manifestPath = '.vite/manifest.json';
const manifest = JSON.parse(fs.readFileSync(path.join(source, manifestPath), 'utf8'));
if (!manifest['index.html']?.isEntry) throw new Error('Frontend build has no application entry');

function publishFile(relative) {
  const destination = path.join(target, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    fs.copyFileSync(path.join(source, relative), temporary, fs.constants.COPYFILE_EXCL);
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function publishDirectory(relative = '') {
  for (const entry of fs.readdirSync(path.join(source, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) publishDirectory(child);
    else if (!entry.isFile()) throw new Error(`Unexpected frontend build entry: ${child}`);
    else if (child !== manifestPath && child !== 'index.html') publishFile(child);
  }
}

publishDirectory();
publishFile('index.html');
publishFile(manifestPath);
console.log('Published frontend assets and switched the build manifest.');
