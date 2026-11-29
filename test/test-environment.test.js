const test = require('node:test');
const assert = require('node:assert/strict');
const { clearInheritedDeploymentSettings } = require('./fixtures/isolated-platform-env.cjs');

test('test fixtures isolate host runtime paths, credentials and service ownership', () => {
  const environment = {
    BRIDGE_RUNTIME_ROOT: '/host/bridge', BRIDGE_CHATFILE_ROOT: '/host/chatfiles', BRIDGE_BOT_ID: 'host-bot',
    CODEX_DESK_DATA_DIR: '/host/data', CODEX_DESK_AUTH_PASSWORD: 'host-secret',
    CODEX_TASK_SESSIONS_DIR: '/host/task-sessions', CODEX_REQUIRE_HOST_LAUNCHER: '1',
    CODEX_DISABLE_WORKER: '1', PORT: '8091', PATH: '/tools/bin', HTTPS_PROXY: 'http://proxy',
    CODEX_SESSION_POD_CONFIG: '/host/pods.json', CODEX_SESSION_POD_BACKEND: 'kubernetes',
    CODEX_POD_HOOK: '1', CONNECT2CLI_POOL_SIZE: '10', CODEX_JENKINS_DATA_DIR: '/host/jenkins',
  };
  clearInheritedDeploymentSettings(environment);
  assert.deepEqual(environment, { PATH: '/tools/bin', HTTPS_PROXY: 'http://proxy' });
  // A fixture's explicit configuration remains available to its subprocesses.
  environment.BRIDGE_RUNTIME_ROOT = '/test/scoped/bridge';
  assert.equal(environment.BRIDGE_RUNTIME_ROOT, '/test/scoped/bridge');
});

test('test scratch files stay outside host Bridge trees without replacing an independent temp directory', () => {
  const shared = { BRIDGE_RUNTIME_ROOT: '/host/bridge', BRIDGE_CHATFILE_ROOT: '/host/chatfiles',
    TMPDIR: '/host/bridge/chatfile/current', TMP: '/host/chatfiles/current', TEMP: '/host/bridge' };
  clearInheritedDeploymentSettings(shared);
  assert.deepEqual(shared, {});
  const independent = { BRIDGE_RUNTIME_ROOT: '/host/bridge', TMPDIR: '/fast/test-scratch', TEMP: '/host/bridge-other' };
  clearInheritedDeploymentSettings(independent);
  assert.deepEqual(independent, { TMPDIR: '/fast/test-scratch', TEMP: '/host/bridge-other' });
});
