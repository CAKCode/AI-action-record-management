'use strict';

const path = require('node:path');

// Tests define their own deployment settings after this import. Inheriting a
// host Bridge root can otherwise make test servers scan or chmod live runtimes.
const deploymentSettings = [
  'HOST', 'PORT', 'BRIDGE_BOT_ID', 'BRIDGE_BOT_NAME', 'BRIDGE_RUNTIME_ROOT', 'BRIDGE_CHATFILE_ROOT', 'BRIDGE_RUNNER',
  'CODEX_DESK_DATA_DIR', 'CODEX_DESK_RUNTIME_DIR', 'CODEX_DESK_BACKUP_DIR',
  'CODEX_DESK_AUTH_USER', 'CODEX_DESK_AUTH_PASSWORD', 'CODEX_TASK_SESSIONS_DIR', 'CODEX_TASK_WORKSPACE_ROOTS',
  'CODEX_DISABLE_WORKER', 'CODEX_REQUIRE_WEB_SUPERVISOR', 'CODEX_REQUIRE_HOST_LAUNCHER',
  'CODEX_WEB_SUPERVISOR_PID', 'CODEX_WEB_SUPERVISOR_START_TICKS',
  'CODEX_HOST_LAUNCHER_PID', 'CODEX_HOST_LAUNCHER_START_TICKS', 'CODEX_RELEASE_ID',
  'CODEX_API_IDLE_TIMEOUT_MS', 'CODEX_API_MAX_CONCURRENCY', 'CODEX_LOG_STREAM_IDLE_TIMEOUT_MS', 'CODEX_LOG_STREAM_MAX_CONCURRENCY',
  'CODEX_MIN_FREE_BYTES', 'CODEX_MIN_FREE_PERCENT', 'CODEX_TRUSTED_PROXY_IPS',
  'CODEX_SESSION_POD_BACKEND', 'CODEX_SESSION_POD_CONFIG', 'CONNECT2CLI_POOL_SIZE', 'CODEX_POD_HOOK', 'CODEX_JENKINS_DATA_DIR',
];

function clearInheritedDeploymentSettings(environment) {
  const hostRoots = [environment.BRIDGE_RUNTIME_ROOT, environment.BRIDGE_CHATFILE_ROOT].filter(Boolean).map(root => path.resolve(root));
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) {
    if (!environment[name]) continue;
    const temporary = path.resolve(environment[name]);
    if (hostRoots.some(root => {
      const relative = path.relative(root, temporary);
      return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative);
    })) delete environment[name];
  }
  for (const name of deploymentSettings) delete environment[name];
}

// Preload only in test entry processes. Forked fixtures retain the local
// deployment settings that their parent test deliberately supplied.
if (/\.test\.[cm]?js$/.test(process.argv[1] || '')) clearInheritedDeploymentSettings(process.env);
module.exports = { clearInheritedDeploymentSettings };
