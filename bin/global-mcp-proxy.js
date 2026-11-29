#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { serve } = require('../src/global-mcp-proxy');
const { values } = parseArgs({ options: {
  'source-home': { type: 'string' }, server: { type: 'string', default: 'connection' },
  'codex-bin': { type: 'string', default: process.env.CODEX_TASK_REAL_CODEX_BIN || process.env.CODEX_BIN || 'codex' },
} });
serve({ sourceHome: values['source-home'], server: values.server, codexBinary: values['codex-bin'] })
  .catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
