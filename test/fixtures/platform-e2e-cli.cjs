#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
if (!require('./codex-lifecycle-server').serveLifecycle()) {
  fs.appendFileSync(path.join(process.env.CODEX_HOME, 'e2e-cli-starts.ndjson'), JSON.stringify({ pid: process.pid }) + '\n');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write('E2E interactive CLI ready\r\n');
  process.stdin.on('data', chunk => {
    if (chunk.includes(3)) process.stdout.write('\r\nE2E interrupted\r\n');
    else process.stdout.write('E2E echo: ' + chunk.toString().replace(/\r/g, '\r\n'));
  });
}
