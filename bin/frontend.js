#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const localNode = path.join(root, '.tools/node/bin/node');
const binary = process.env.FRONTEND_NODE_BINARY || (fs.existsSync(localNode) ? localNode : process.execPath);
const version = spawnSync(binary, ['--version'], { encoding: 'utf8' });
const match = /^v(\d+)\.(\d+)\./.exec(version.stdout || '');
if (version.error || !match || Number(match[1]) >= 27 || Number(match[1]) < 22 || Number(match[1]) === 22 && Number(match[2]) < 22) {
  console.error('Frontend tooling requires Node >=22.22 and <27. Set FRONTEND_NODE_BINARY to its executable path.');
  process.exit(1);
}
const bundledNpm = path.resolve(path.dirname(binary), '../lib/node_modules/npm/bin/npm-cli.js');
const npm = fs.existsSync(bundledNpm) ? bundledNpm : process.env.npm_execpath;
if (!npm || !fs.existsSync(npm)) {
  console.error('Run frontend commands through npm, or use a Node distribution that includes npm.');
  process.exit(1);
}
const command = process.argv[2] || 'build';
if (!['install', 'ci', 'build', 'check', 'test', 'e2e', 'e2e:real', 'dev'].includes(command)) {
  console.error(`Unknown frontend command: ${command}`);
  process.exit(1);
}
const extraArgs = process.argv.slice(3);
const args = ['--prefix', path.join(root, 'frontend'), ...(command === 'install' || command === 'ci'
  ? [command] : ['run', command, ...(extraArgs.length ? ['--'] : [])]), ...extraArgs];
const child = spawn(binary, [npm, ...args], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, PATH: `${path.dirname(binary)}${path.delimiter}${process.env.PATH || ''}` },
});
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
const forwardSignal = signal => child.kill(signal);
const interrupt = () => forwardSignal('SIGINT');
const terminate = () => forwardSignal('SIGTERM');
process.on('SIGINT', interrupt);
process.on('SIGTERM', terminate);
child.on('exit', (code, signal) => {
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', terminate);
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
