#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.env.CODEX_HOME;
const tool = {
  name: 'execute_action', description: 'Provider action', inputSchema: { type: 'object' },
  annotations: { readOnlyHint: false, destructiveHint: true },
  _meta: { provider: 'connection' },
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (!message.id) return;
  fs.appendFileSync(path.join(home, 'requests.jsonl'), JSON.stringify(message) + '\n');
  let result;
  if (message.method === 'initialize') result = { userAgent: 'fixture' };
  else if (message.method === 'thread/start') result = { thread: { id: 'ephemeral-global-thread' } };
  else if (message.method === 'mcpServerStatus/list') result = { data: [{
    name: 'connection', tools: { execute_action: tool },
    serverInfo: { name: 'connection', version: 'fixture' },
    toolsError: home.includes('unavailable') ? 'Global Connection requires authentication' : null,
  }] };
  else if (message.method === 'mcpServer/tool/call') {
    const action = message.params.arguments?.actionId;
    if (action === 'hang') return;
    if (action === 'exit') { process.exit(1); return; }
    if (action === 'rpc_error') {
      process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32602, message: 'Invalid provider input' } }) + '\n');
      return;
    }
    if (action === 'write') result = { content: [], structuredContent: {
      status: 'WRITE_CONFIRMATION_REQUIRED', confirmationId: 'provider-confirmation',
    } };
    else if (action === 'provider_error') result = {
      isError: true, content: [{ type: 'text', text: 'Provider denied the request' }],
      structuredContent: { traceId: 'provider-trace', guidance: { reasonCode: 'DENIED' } },
    };
    else result = { content: [{ type: 'text', text: action === 'large' ? 'x'.repeat(100000) : 'ok' }],
      structuredContent: { home, cwd: process.cwd(), call: message.params } };
  } else throw Error('Unexpected app-server method');
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\n');
});
