#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { syncSessionDaemonPackage } = require('../src/codex-session-package-sync');

async function main() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 65536) throw new Error('Daemon preparation input exceeds its size limit');
  }
  const spec = JSON.parse(input);
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)
    || typeof spec.sourceHome !== 'string' || !path.isAbsolute(spec.sourceHome)
    || typeof spec.codexHome !== 'string' || !path.isAbsolute(spec.codexHome)
    || typeof spec.sessionId !== 'string' || !/^session-[a-f0-9]{16}$/.test(spec.sessionId)
    || typeof spec.codexBinary !== 'string') throw new Error('Invalid daemon preparation input');
  const result = await syncSessionDaemonPackage({ sourceHome: spec.sourceHome,
    codexBinary: spec.codexBinary, runtime: { sessionId: spec.sessionId, codexHome: spec.codexHome } });
  process.stdout.write(JSON.stringify(result));
}

main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
