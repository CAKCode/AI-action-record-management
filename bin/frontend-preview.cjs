#!/usr/bin/env node
'use strict';

// Isolated static server for frontend browser tests. API requests deliberately
// have no production upstream; each test must provide its own responses.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const publicRoot = path.resolve(__dirname, '../public');
const frontendRoot = path.resolve(__dirname, '../frontend');
const buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-workbench-e2e-'));
process.once('exit', () => fs.rmSync(buildRoot, { recursive: true, force: true }));
const build = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', buildRoot], {
  cwd: frontendRoot, stdio: 'inherit',
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status || 1);
const port = Number(process.env.FRONTEND_PREVIEW_PORT || 18183);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.ttc': 'font/collection', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/')) { res.writeHead(501, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: `No test response for ${url.pathname}` })); return; }
  res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'");
  let requested;
  try { requested = decodeURIComponent(url.pathname); } catch { res.writeHead(400); res.end(); return; }
  const previewAsset = requested.startsWith('/frontend/');
  const root = previewAsset ? buildRoot : publicRoot;
  const resource = previewAsset ? requested.slice('/frontend'.length) : requested === '/' ? '/workbench.html' : requested;
  const target = path.resolve(root, `.${resource}`);
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative) || (!previewAsset && relative.split(path.sep)[0] === 'frontend')) {
    res.writeHead(403); res.end(); return;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end(); return; }
  const real = path.relative(fs.realpathSync(root), fs.realpathSync(target));
  if (real.startsWith('..') || path.isAbsolute(real) || (!previewAsset && real.split(path.sep)[0] === 'frontend')) {
    res.writeHead(403); res.end(); return;
  }
  res.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') res.end(); else fs.createReadStream(target).pipe(res);
});
server.listen(port, '127.0.0.1', () => console.log(`Isolated frontend preview: http://127.0.0.1:${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close(() => process.exit(0)));
