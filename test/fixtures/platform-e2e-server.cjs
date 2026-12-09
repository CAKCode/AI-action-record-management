'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { clearInheritedDeploymentSettings } = require('./isolated-platform-env.cjs');
const { removeIsolatedPlatform } = require('./platform-e2e-files.cjs');

const repository = path.resolve(__dirname, '../..');
const contextFile = process.env.PLATFORM_E2E_CONTEXT;
if (!contextFile) throw new Error('Playwright must provide an isolated context file');
const root = path.dirname(contextFile);
if (!path.basename(root).startsWith('codex-platform-e2e-')) throw new Error('Invalid E2E root');
const publicRoot = path.join(root, 'public');
fs.cpSync(path.join(repository, 'public'), publicRoot, {
  recursive: true, filter: source => source !== path.join(repository, 'public/frontend'),
});
const build = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', path.join(publicRoot, 'frontend')], {
  cwd: path.join(repository, 'frontend'), stdio: 'inherit',
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status || 1);

const environment = { ...process.env };
clearInheritedDeploymentSettings(environment);
const workspace = path.join(root, 'workspace');
const home = path.join(root, 'home');
for (const directory of [workspace, path.join(home, 'skills'), path.join(root, 'skills')]) fs.mkdirSync(directory, { recursive: true });
fs.mkdirSync(path.join(home, 'skills/e2e-test'));
fs.writeFileSync(path.join(home, 'skills/e2e-test/SKILL.md'), '---\nname: e2e-test\ndescription: Local E2E result publishing\n---\n# E2E Test\n');
fs.writeFileSync(path.join(workspace, 'README.md'), '# Isolated browser E2E workspace\n');
Object.assign(environment, {
  HOST: '127.0.0.1', PORT: '18184', CODEX_DESK_DATA_DIR: path.join(root, 'data'),
  CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'), CODEX_TASK_WORKSPACE_ROOTS: workspace,
  CODEX_TASK_SESSIONS_DIR: path.join(root, 'task-sessions'), SOURCE_CODEX_HOME: home, CODEX_SOURCE_HOME: home,
  WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'), BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'),
  BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'), BRIDGE_BOT_ID: 'codex-task-sessions',
  BRIDGE_RUNNER: path.join(__dirname, 'platform-e2e-runner.py'), CODEX_ALLOW_ROOT_EXECUTION: '1',
  CODEX_TASK_REAL_CODEX_BIN: path.join(__dirname, 'platform-e2e-cli.cjs'),
  CODEX_DESK_AUTH_USER: '检查员', CODEX_DESK_AUTH_PASSWORD: 'E2E-only-密码',
  CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
  CODEX_TASK_RETENTION_INTERVAL_MS: '0', CODEX_MIN_FREE_BYTES: '0', CODEX_MIN_FREE_PERCENT: '0',
  TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp', PLATFORM_E2E_ROOT: root, PLATFORM_E2E_PUBLIC_ROOT: publicRoot,
});
const backendNode = process.env.PLATFORM_E2E_BACKEND_NODE || '/usr/bin/node';
fs.writeFileSync(contextFile, JSON.stringify({ root, workspace, backendNode, environment }), { mode: 0o600 });
const server = spawn(backendNode, ['--require', path.join(__dirname, 'platform-e2e-preload.cjs'), path.join(repository, 'server.js')], {
  cwd: repository, env: environment, stdio: 'inherit',
});
let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  server.kill(signal);
}
process.once('SIGTERM', () => stop('SIGTERM'));
process.once('SIGINT', () => stop('SIGINT'));
server.once('error', error => { console.error(error.message); process.exitCode = 1; });
server.once('exit', (code, signal) => {
  removeIsolatedPlatform(root);
  if (signal && !stopping) process.exitCode = 1;
  else process.exitCode = code || 0;
});
