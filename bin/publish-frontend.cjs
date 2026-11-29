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
const manifestContents = fs.readFileSync(path.join(source, manifestPath));
const manifest = JSON.parse(manifestContents.toString('utf8'));
const indexContents = fs.readFileSync(path.join(source, 'index.html'));
const requiredAssets = new Set();
if (!manifest['index.html']?.isEntry) throw new Error('Frontend build has no application entry');
// Check every lazy import as well as the initial chunk before updating either entry point.
for (const entry of Object.values(manifest)) {
  for (const key of [...(entry.imports || []), ...(entry.dynamicImports || [])]) {
    if (!Object.hasOwn(manifest, key)) throw new Error(`Missing frontend manifest entry: ${key}`);
  }
  for (const asset of [entry.file, ...(entry.css || []), ...(entry.assets || [])]) {
    if (typeof asset !== 'string' || !asset.startsWith('assets/') || asset.split('/').includes('..')
      || !fs.lstatSync(path.join(source, asset), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing or invalid frontend build asset: ${asset}`);
    }
    requiredAssets.add(asset);
  }
}

function publishFile(relative, contents) {
  const destination = path.join(target, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    if (contents === undefined) fs.copyFileSync(path.join(source, relative), temporary, fs.constants.COPYFILE_EXCL);
    else fs.writeFileSync(temporary, contents, { flag: 'wx' });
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
    else if (child !== manifestPath && child !== 'index.html') {
      publishFile(child);
      requiredAssets.delete(child);
    }
  }
}

publishDirectory();
if (requiredAssets.size) throw new Error(`Build changed during publication: missing ${[...requiredAssets].join(', ')}`);
publishFile('index.html', indexContents);
publishFile(manifestPath, manifestContents);
console.log('Published frontend assets and switched the build manifest.');
