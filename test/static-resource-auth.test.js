require('./fixtures/isolated-platform-env.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');

test('publication keeps the previous workbench usable until every lazy chunk is present', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const build = path.join(root, 'frontend/dist'), target = path.join(root, 'public/frontend');
  for (const relative of ['frontend/dist/assets', 'frontend/dist/.vite', 'bin']) fs.mkdirSync(path.join(root, relative), { recursive: true });
  const script = path.join(root, 'bin/publish-frontend.cjs');
  fs.copyFileSync(path.join(ROOT_DIR, 'bin/publish-frontend.cjs'), script);
  const publish = () => require('node:child_process').spawnSync(process.execPath, [script], { encoding: 'utf8' });
  const file = '.vite/manifest.json';
  const old = { 'index.html': { isEntry: true, file: 'assets/old.js' } };
  fs.writeFileSync(path.join(build, file), JSON.stringify(old));
  fs.writeFileSync(path.join(build, 'index.html'), 'old');
  fs.writeFileSync(path.join(build, 'assets/old.js'), 'old entry');
  assert.equal(publish().status, 0);
  const next = { 'index.html': { isEntry: true, file: 'assets/new.js', dynamicImports: ['detail'] } };
  fs.writeFileSync(path.join(build, 'assets/new.js'), 'new entry');
  fs.writeFileSync(path.join(build, 'index.html'), 'new');
  for (const manifest of [next, { ...next, detail: { file: 'assets/detail.js' } }]) {
    fs.writeFileSync(path.join(build, file), JSON.stringify(manifest));
    assert.equal(publish().status, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, file))), old);
    assert.equal(fs.readFileSync(path.join(target, 'index.html'), 'utf8'), 'old');
  }
  fs.writeFileSync(path.join(build, 'assets/detail.js'), 'new detail');
  assert.equal(publish().status, 0);
  assert.equal(fs.readFileSync(path.join(target, 'index.html'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(target, 'assets/old.js'), 'utf8'), 'old entry');
});

function availablePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const port = listener.address().port;
      listener.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForService(url, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const response = await fetch(url);
      if ([200, 401].includes(response.status)) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for static auth server');
}

async function stop(child) {
  if (child.exitCode != null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000)),
  ]);
}

test('authenticated deployments keep the application page and bundles behind the auth boundary', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-static-auth-'));
  const port = await availablePort();
  for (const name of ['data', 'runtime', 'workspaces', 'source', 'skills']) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
  }
  const environment = {
    ...process.env,
    HOST: '0.0.0.0',
    PORT: String(port),
    CODEX_DESK_DATA_DIR: path.join(root, 'data'),
    CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_TASK_WORKSPACE_ROOTS: path.join(root, 'workspaces'),
    SOURCE_CODEX_HOME: path.join(root, 'source'),
    WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
    CODEX_ALLOW_ROOT_EXECUTION: '1',
    CODEX_DISABLE_WORKER: '1',
    CODEX_DB_BACKUP_INTERVAL_HOURS: '0',
    CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
    CODEX_DESK_AUTH_USER: 'test-user',
    CODEX_DESK_AUTH_PASSWORD: 'test-password',
  };
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: environment,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(async () => {
    await stop(child);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForService(baseUrl, child);
  for (const pathname of ['/', '/index.html', '/boot.js', '/app.js', '/vendor/xterm/xterm.js', '/workbench.html', '/workbench-boot.js', '/frontend/.vite/manifest.json', '/frontend/assets/missing.js']) {
    const response = await fetch(`${baseUrl}${pathname}`);
    assert.equal(response.status, 401, pathname);
    assert.match(response.headers.get('www-authenticate') || '', /Basic/);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
    assert.doesNotMatch(await response.text(), /<html|<script|<body/i);
  }

  const authorization = `Basic ${Buffer.from('test-user:test-password').toString('base64')}`;
  const login = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST', headers: { authorization },
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') || '').split(';', 1)[0];
  assert.ok(cookie);

  const workbench = await fetch(`${baseUrl}/`, { headers: { cookie } });
  assert.equal(workbench.status, 200);
  assert.match(await workbench.text(), /src="\/workbench-boot\.js"/);
  const boot = await fetch(`${baseUrl}/workbench-boot.js`, { headers: { cookie } });
  assert.match(await boot.text(), /\/frontend\/\.vite\/manifest\.json/);
  const missing = await fetch(`${baseUrl}/frontend/assets/missing.js`, { headers: { cookie } });
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('content-type'), /application\/json/);
  assert.doesNotMatch(await missing.text(), /<html/i);
  const manifestFile = path.join(ROOT_DIR, 'public/frontend/.vite/manifest.json');
  if (fs.existsSync(manifestFile)) {
    const manifestResponse = await fetch(`${baseUrl}/frontend/.vite/manifest.json`, { headers: { cookie } });
    assert.equal(manifestResponse.status, 200);
    const manifest = await manifestResponse.json();
    const assetUrl = `${baseUrl}/frontend/${manifest['index.html'].file}`;
    assert.equal((await fetch(assetUrl)).status, 401);
    const asset = await fetch(assetUrl, { headers: { cookie } });
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
    assert.equal(asset.headers.get('cache-control'), 'private, no-store');
  }

  const application = await fetch(`${baseUrl}/index.html`, { headers: { cookie } });
  assert.equal(application.status, 200);
  const bundle = await fetch(`${baseUrl}/app.js`, { headers: { cookie } });
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers.get('cache-control'), 'private, no-store');
  assert.match(bundle.headers.get('vary') || '', /Cookie/);
});

test('a loopback process still rejects externally addressed pages without credentials', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-host-auth-'));
  const port = await availablePort();
  for (const name of ['data', 'runtime', 'workspaces', 'source', 'skills']) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
  }
  const environment = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    CODEX_DESK_DATA_DIR: path.join(root, 'data'),
    CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
    CODEX_TASK_WORKSPACE_ROOTS: path.join(root, 'workspaces'),
    SOURCE_CODEX_HOME: path.join(root, 'source'),
    WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
    CODEX_ALLOW_ROOT_EXECUTION: '1',
    CODEX_DISABLE_WORKER: '1',
    CODEX_DB_BACKUP_INTERVAL_HOURS: '0',
    CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  };
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: environment,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  t.after(async () => {
    await stop(child);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForService(baseUrl, child);
  const local = await fetch(baseUrl);
  assert.equal(local.status, 200);
  const external = await fetch(baseUrl, { headers: { 'x-forwarded-host': 'public.example.test' } });
  assert.equal(external.status, 401);
  assert.match(external.headers.get('content-type') || '', /application\/json/);
  assert.doesNotMatch(await external.text(), /<html|<script|<body/i);
  const spoofedLoopback = await fetch(baseUrl, { headers: { 'x-forwarded-host': 'localhost' } });
  assert.equal(spoofedLoopback.status, 401);
});
