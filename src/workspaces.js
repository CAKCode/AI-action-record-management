const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  TASK_WORKSPACE_ROOTS,
  TASK_SESSION_ROOT,
  ROOT_DIR, DATA_DIR, BACKUP_DIR, RUNTIME_DIR,
} = require('./paths');
const { ensureDir } = require('./utils');

function pathContains(parentDir, targetDir) {
  const relative = path.relative(path.resolve(parentDir), path.resolve(targetDir));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function workspaceError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function ensureWorkspaceRoots() {
  if (TASK_WORKSPACE_ROOTS[0]) ensureDir(TASK_WORKSPACE_ROOTS[0]);
  return TASK_WORKSPACE_ROOTS.filter((root) => fs.existsSync(root) && fs.statSync(root).isDirectory());
}

function resolvedLocation(target) {
  const missing = [];
  let current = path.resolve(target);
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    missing.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(fs.realpathSync(current), ...missing);
}

function assertTaskWorkspaceLocation(target) {
  const resolved = resolvedLocation(target);
  if ([ROOT_DIR, DATA_DIR, BACKUP_DIR, RUNTIME_DIR].some(directory => pathContains(resolvedLocation(directory), resolved))) {
    throw workspaceError('Task working directory must not point into platform source or storage');
  }
}

function resolveWorkingDir(value) {
  const roots = ensureWorkspaceRoots();
  if (!roots.length) throw workspaceError('No task workspace root is available');
  const requested = String(value || '.').trim() || '.';
  const candidate = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(roots[0], requested);
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    throw workspaceError(`Working directory does not exist: ${candidate}`);
  }
  const resolved = fs.realpathSync(candidate);
  assertTaskWorkspaceLocation(resolved);
  const allowed = [...roots, TASK_SESSION_ROOT].filter(root => fs.existsSync(root)).some((root) => {
    const resolvedRoot = fs.realpathSync(root);
    return pathContains(resolvedRoot, resolved);
  });
  if (!allowed) throw workspaceError('Working directory is outside the configured task workspace roots');

  return resolved;
}

function assertTaskStartupLocation(directory) {
  const source = resolvedLocation(directory);
  const bridgeRuntime = resolvedLocation(process.env.BRIDGE_RUNTIME_ROOT || path.join(RUNTIME_DIR, 'bridge-sessions'));
  if (source === resolvedLocation(os.homedir()) || source === path.parse(source).root
    || pathContains(source, resolvedLocation(ROOT_DIR)) || pathContains(source, bridgeRuntime)) {
    throw Object.assign(workspaceError('Choose a dedicated project directory; Task startup must not copy the home directory, platform source ancestor, or Bridge runtime'),
      { code: 'UNSAFE_TASK_SOURCE' });
  }
  return source;
}

function workspaceStatus() {
  return {
    configured: TASK_WORKSPACE_ROOTS.length,
    available: ensureWorkspaceRoots().length,
  };
}

module.exports = {
  pathContains,
  ensureWorkspaceRoots,
  resolveWorkingDir,
  assertTaskWorkspaceLocation,
  assertTaskStartupLocation,
  workspaceStatus,
};
