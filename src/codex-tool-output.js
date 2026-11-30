'use strict';

// Decode tool result envelopes without inspecting strings printed by the shell.
// Business output can itself contain JSON with unrelated session_id fields.
function shellResults(output) {
  const results = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Object.hasOwn(value, 'output')
      && (Object.hasOwn(value, 'session_id') || Number.isInteger(value.exit_code))
      && (Object.hasOwn(value, 'chunk_id') || Object.hasOwn(value, 'wall_time_seconds')
        || Object.hasOwn(value, 'exit_code'))) {
      results.push(value);
      return;
    }
    for (const child of Object.values(value)) visit(child);
  }
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < output.length; index += 1) {
    const char = output[index];
    if (start < 0) {
      if (char !== '{' && char !== '[') continue;
      start = index;
      depth = 1;
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        try { visit(JSON.parse(output.slice(start, index + 1))); } catch {}
        start = -1;
      }
    }
  }
  return results;
}

function polledShellSessions(payload) {
  const input = String(payload.input || '');
  const sessions = new Set();
  if (/(?:^|[._])write_stdin$/.test(String(payload.name))) {
    try {
      const id = JSON.parse(input).session_id;
      if (typeof id === 'number' || typeof id === 'string') sessions.add(String(id));
    } catch {}
    return sessions;
  }
  // Only literal arguments are attributable. Never evaluate a tool's JS source.
  const calls = /\btools\.write_stdin\(\s*\{[^{}]*?\b["']?session_id["']?\s*:\s*(?:([0-9]+)|"([0-9]+)"|'([0-9]+)')(?=\s*[,}])/g;
  for (const match of input.matchAll(calls)) sessions.add(match[1] || match[2] || match[3]);
  return sessions;
}

module.exports = { shellResults, polledShellSessions };
