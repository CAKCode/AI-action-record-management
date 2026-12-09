const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  ROOT_DIR,
  DATA_DIR,
  BACKUP_DIR,
  RUNTIME_DIR,
  SKILLS_DIR,
  SESSIONS_DIR,
  AUDIT_FILE,
  CODEX_SOURCE_SKILLS_DIR,
  WORKSPACE_CODEX_SKILLS_DIR,
  SKILL_SNAPSHOTS_DIR,
  TASK_SESSION_ROOT,
  TASK_WORKSPACE_ROOTS,
} = require('./paths');
const {
  normalizeWorkspaceMode,
  normalizeArchiveMode,
  normalizeArchiveState,
  taskSessionPaths,
  prepareTaskSessionWorkspace,
  taskSessionRoot,
  readSourceManifest,
  inventorySessionWorkspace,
  sealSessionWorkspace,
  reopenSessionSource,
  taskAgentDirectory,
  ownsTaskSessionWorkspace,
  usesTaskControlWorkspace,
  prepareSharedTaskWorkingDir,
} = require('./task-session-workspace');
const { getDatabase } = require('./database');
const { compareNames, compareTasks } = require('../public/task-order');
const { INTERACTIVE_CLI_KEY_PREFIX, LEASE_MS: INTERACTIVE_CLI_LEASE_MS,
  interactiveCliOwnerIsAlive } = require('./interactive-task-state');
const { pathContains, resolveWorkingDir, assertTaskStartupLocation } = require('./workspaces');
const { TASK_TEST_TYPES, validateTaskBody, validateSkillBody } = require('./validation');
const { normalizeArtifactDeclarations, normalizeSkillReport } = require('./skill-report');
const featurePlan = require('../public/feature-plan');
const { measureTaskStorage } = require('./task-storage');
const scanRuntimeStorage = require('./runtime-storage-inventory');
const { hasTaskPlaybackMaterialization } = require('./report-media-playback');
const { TASK_MEDIA_CLEANUP_KEY_PREFIX, TASK_MEDIA_PLAYBACK_PREFIX, taskMediaCleanupLease, assertTaskMediaCleanupIdle, taskMediaPlaybacks } = require('./task-media-state');
const taskDeletionState = require('./task-deletion-state');
const prepareTaskFiles = require('./task-file-preparation');
const { retainTaskSessionHistory } = require('./task-session-history');
const {
  readVideoCheckReport,
  rewriteVideoCheckReport,
  mapVideoCheckDetails,
  readVideoCheckSummaryScript,
  videoCheckSummaryScript,
} = require('./pytest-video-check');
const {
  nowIso,
  readJson,
  safeId,
  unique,
  toArray,
} = require('./utils');
const {
  nextCronAt,
  cronDaySemanticsChanged,
  normalizeSeriesId,
  parseCron,
  validateTimeZone,
} = require('./task-series');
const {
  pathEntryExists,
  ensureManagedDirectory,
  writeManagedFile,
  readManagedFile,
  readManagedTextTail,
  secureManagedTree,
} = require('./managed-storage');
const {
  cleanupBridgeSessionResources,
  listBridgeSessionRecords,
  releaseOrphanTaskProcesses,
  releaseBridgeSessionProcessAndWait,
  resolveBridgeSessionRuntime,
} = require('./bridge-runtime-cleanup');
const {
  archiveFileAtomically,
  digestRegularFile,
  fsyncDirectory,
  openDigestedRegularFile,
  openRegularFileForRead,
} = require('./external-attempt-archive');
const {
  inspectProcess,
  processGroupStillBelongsTo,
  signalVerifiedProcessGroup,
} = require('./process-identity');
const {
  placeExternalAttemptInTaskCgroup,
  killVerifiedTaskCgroup,
  inspectVerifiedTaskCgroup,
} = require('./task-cgroup');
const { readTaskPytestRunSummaries } = require('./pytest-result-summary');
const taskFileCleanup = require('./task-file-cleanup');
const { migrateTaskIdentities, allocateTaskIdentity } = require('./task-identity');
const STAGED_FILE_CLEANUP_KEY_PREFIX = taskFileCleanup.QUEUE_PREFIX;
const {
  emptyTaskTestProgress,
  taskTestProgressByTask,
  refreshTaskTestProgress,
} = require('./task-test-progress');

const SKILL_CACHE_TTL_MS = 15000;
const MAX_QUERY_LIMIT = 500;
const SESSION_ENRICH_BATCH_SIZE = 400;
const MAX_SESSION_PAGE_SIZE = 500;
const MAX_LATEST_LOG_BYTES = 1024 * 1024;
const LATEST_LOG_TRIM_THRESHOLD = MAX_LATEST_LOG_BYTES + (256 * 1024);
const COMMAND_CLAIM_TTL_MS = 15000;
const TASK_LEASE_TTL_MS = Number(process.env.CODEX_TASK_LEASE_TTL_MS ?? 60000);
const MAX_TASK_RETRIES = 20;
const MAX_SKILL_FILES = 256;
const MAX_SKILL_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SKILL_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_ATTRIBUTION_REASON_LENGTH = 2000;
const MAX_SKILL_REPORT_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_PYTEST_MEDIA_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_PYTEST_MEDIA_RESOURCES = 10000;
const MAX_PYTEST_ARTIFACT_ALIAS_ENTRIES = 20000;
const MAX_PYTEST_MEDIA_KEY_LENGTH = 512;
const IN_PLACE_TEXT_EXTENSIONS = new Set(['.html', '.htm', '.txt', '.log', '.md', '.js', '.json', '.css', '.xml', '.m3u8', '.mpd']);
const SCHEDULE_CLAIM_TTL_MS = 15000;
const DEFAULT_EXTERNAL_CHECK_SECONDS = 300;
const MIN_EXTERNAL_CHECK_SECONDS = 5;
const MAX_EXTERNAL_CHECK_SECONDS = 7 * 24 * 60 * 60;
const ACTIVE_EXTERNAL_STATUSES = ['running'];
const ACTIVE_SCHEDULE_STATUSES = ['pending', 'leased', 'dispatched'];
const ACTIVE_STATUSES = ['queued', 'running', 'recovering', 'stopping', 'waiting_scheduled'];
const TASK_CYCLE_DELETION_SQL = `EXISTS (
  SELECT 1 FROM release_cycle_deletion_tasks target
  JOIN release_cycle_deletions deletion ON deletion.id=target.deletion_id
  WHERE target.task_id=tasks.id AND target.task_created_at=tasks.created_at
    AND deletion.status<>'completed')`;
const PLATFORM_MAINTENANCE_KEY = 'platform_maintenance';
const RUNTIME_RELEASE_KEY_PREFIX = 'task_runtime_release:';
const SERIES_QUEUE_BLOCKED_SQL = `EXISTS (
  SELECT 1 FROM task_series_runs current_run
  JOIN task_series_runs previous_run ON previous_run.release_cycle_id=current_run.release_cycle_id
    AND previous_run.run_sequence<current_run.run_sequence
  JOIN tasks previous_task ON previous_task.id=previous_run.task_id
  WHERE current_run.task_id=tasks.id AND current_run.overlap_policy='queue'
    AND previous_task.status IN ('queued','running','recovering','stopping','waiting_scheduled')
)`;
const TASK_MEDIA_CLEANUP_SQL = `EXISTS (
  SELECT 1 FROM metadata media_cleanup
  WHERE (media_cleanup.key='${TASK_MEDIA_CLEANUP_KEY_PREFIX}' || tasks.id
      OR media_cleanup.key='${taskDeletionState.PREFIX}' || tasks.id)
    AND json_extract(media_cleanup.value,'$.taskCreatedAt')=tasks.created_at
    AND COALESCE(json_extract(media_cleanup.value,'$.state'),'preparing')<>'failed'
    AND (media_cleanup.key LIKE '${taskDeletionState.PREFIX}%' OR json_extract(media_cleanup.value,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
)`;

if (!Number.isInteger(TASK_LEASE_TTL_MS)
  || TASK_LEASE_TTL_MS < 15000 || TASK_LEASE_TTL_MS > 600000) {
  throw new Error('CODEX_TASK_LEASE_TTL_MS must be an integer between 15000 and 600000');
}

const skillReportResourceVerificationCache = new Map();
const releaseCycleAnalysisCache = new Map();
const releaseCycleAnalysisPending = new Map();
const RELEASE_CYCLE_ANALYSIS_CACHE_MAX = 24;
const releaseCycleAnalysisHotCache = new Map();
const RELEASE_CYCLE_ANALYSIS_HOT_TTL_MS = 5000;
const RELEASE_CYCLE_ANALYSIS_HOT_CACHE_MAX = 24;

function rememberReleaseCycleAnalysisHotCache(key, response, taskStatuses) {
  releaseCycleAnalysisHotCache.delete(key);
  releaseCycleAnalysisHotCache.set(key, { checkedAt: Date.now(), response, taskStatuses });
  while (releaseCycleAnalysisHotCache.size > RELEASE_CYCLE_ANALYSIS_HOT_CACHE_MAX) {
    releaseCycleAnalysisHotCache.delete(releaseCycleAnalysisHotCache.keys().next().value);
  }
}
const TASK_RETENTION_STATUS_KEY = 'task_retention_status';
const TASK_RETENTION_DAYS = 30;
const TASK_RETENTION_BATCH_SIZE = 50;
const TASK_RETENTION_MAINTENANCE_TTL_MS = 120000;
const BRIDGE_CLEANUP_LEASE_MS = 30000;
const BRIDGE_CLEANUP_MAX_RETRY_MS = 60 * 60 * 1000;
const EXTERNAL_ARCHIVE_LEASE_MS = 30000;
const EXTERNAL_ARCHIVE_MAX_CLAIM = 4;
const EXTERNAL_ARCHIVE_MAX_RETRY_MS = 24 * 60 * 60 * 1000;
const EXTERNAL_ARCHIVE_VERIFY_LEASE_MS = 30000;
const EXTERNAL_ARCHIVE_VERIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REPORT_ARTIFACT_JOB_LEASE_MS = 30000;
const REPORT_ARTIFACT_JOB_MAX_ATTEMPTS = 20;
const REPORT_ARTIFACT_JOB_MAX_RETRY_MS = 60 * 60 * 1000;
const EXTERNAL_STOP_GRACE_MS = 2000;
const PLATFORM_REPORT_SKILL_IDS = new Set([
  'cloud-recording-test',
  'cloud-recording-gw-deploy',
  'rtsc-cicd-deploy',
]);
const SESSION_STATUSES = [
  'idle', 'queued', 'running', 'recovering', 'stopping', 'waiting_scheduled', 'waiting_review',
  'waiting_input', 'failed', 'interrupted', 'stopped', 'completed',
];
let skillsCacheExpiresAt = 0;
let initializedDatabase = null;

function fileExists(filePath) {
  return fs.existsSync(filePath);
}

function isRegularDirectory(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function removeTree(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fs.unlinkSync(filePath);
    return;
  }
  fs.chmodSync(filePath, 0o700);
  for (const entry of fs.readdirSync(filePath)) removeTree(path.join(filePath, entry));
  fs.rmdirSync(filePath);
}

function eventId(prefix = 'evt') {
  return `${prefix}-${crypto.randomUUID()}`;
}

function hashContent(content) {
  return crypto.createHash('sha256').update(String(content || '')).digest('hex');
}

function hashBuffer(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function normalizeSkillFilePath(input) {
  const value = String(input || '');
  if (!value || value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw statusError(`Unsafe Skill file path: ${value || '(empty)'}`, 400);
  }
  const segments = value.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw statusError(`Unsafe Skill file path: ${value}`, 400);
  }
  return segments.join('/');
}

function normalizeSkillFiles(input, content = undefined) {
  const source = input == null
    ? [{ path: 'SKILL.md', content: Buffer.from(String(content ?? ''), 'utf8'), mode: 0o644 }]
    : input;
  if (!Array.isArray(source) || !source.length) throw statusError('Skill files must be a non-empty array', 400);
  if (source.length > MAX_SKILL_FILES) throw statusError(`Skill exceeds the ${MAX_SKILL_FILES}-file limit`, 400);
  const paths = new Set();
  let totalSize = 0;
  const files = source.map((file) => {
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      throw statusError('Every Skill file must be an object', 400);
    }
    const filePath = normalizeSkillFilePath(file.path);
    if (paths.has(filePath)) throw statusError(`Duplicate Skill file path: ${filePath}`, 400);
    paths.add(filePath);
    const fileContent = Buffer.isBuffer(file.content)
      ? Buffer.from(file.content)
      : Buffer.from(String(file.content ?? ''), 'utf8');
    if (fileContent.length > MAX_SKILL_FILE_BYTES) {
      throw statusError(`Skill file exceeds the 4 MiB limit: ${filePath}`, 400);
    }
    totalSize += fileContent.length;
    if (totalSize > MAX_SKILL_TOTAL_BYTES) throw statusError('Skill exceeds the 16 MiB total-size limit', 400);
    return {
      path: filePath,
      content: fileContent,
      mode: Number(file.mode) & 0o111 ? 0o755 : 0o644,
      contentHash: hashBuffer(fileContent),
    };
  }).sort((left, right) => left.path.localeCompare(right.path));
  const markdown = files.find((file) => file.path === 'SKILL.md');
  if (!markdown) throw statusError('Skill files must contain SKILL.md', 400);
  if (content !== undefined && !markdown.content.equals(Buffer.from(String(content), 'utf8'))) {
    throw statusError('Skill content does not match files entry SKILL.md', 400);
  }
  return files;
}

function hashSkillFiles(files) {
  return hashContent(JSON.stringify(files.map((file) => [file.path, file.mode, file.contentHash])));
}

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function boundedLimit(value, fallback) {
  const parsed = Number(value);
  const normalized = Number.isFinite(parsed) ? Math.floor(parsed) : Number(fallback);
  return Math.min(MAX_QUERY_LIMIT, Math.max(1, normalized));
}

function boundedOffset(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function boundedExternalCheckSeconds(value, fallback = DEFAULT_EXTERNAL_CHECK_SECONDS) {
  const parsed = Number(value);
  const normalized = Number.isFinite(parsed) ? Math.floor(parsed) : Number(fallback);
  return Math.min(MAX_EXTERNAL_CHECK_SECONDS, Math.max(MIN_EXTERNAL_CHECK_SECONDS, normalized));
}

function statusError(message, statusCode = 409) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function assertNoPlatformMaintenance(db) {
  const maintenance = platformMaintenanceFromDatabase(db);
  if (!maintenance) return;
  const error = statusError(`Platform maintenance is active: ${maintenance.kind}`, 503);
  error.expose = true;
  error.expected = true;
  error.retryAfterSeconds = Math.max(
    1,
    Math.ceil((Date.parse(maintenance.expiresAt) - Date.now()) / 1000),
  );
  error.maintenance = maintenance;
  throw error;
}

function sessionOperationIdentity(operation, taskId, context = {}) {
  const idempotencyKey = String(context.idempotencyKey || '').trim();
  const expectedTaskCreatedAt = String(context.expectedTaskCreatedAt || '').trim();
  if (idempotencyKey.length > 256) throw statusError('Idempotency key exceeds the 256-character limit', 400);
  if (expectedTaskCreatedAt.length > 128) throw statusError('Expected task creation time is too long', 400);
  return {
    operation,
    taskId,
    idempotencyKey,
    expectedTaskCreatedAt,
    expectedTaskGeneration: context.expectedTaskGeneration || '',
  };
}

function readSessionOperationReceipt(db, identity) {
  if (!identity.idempotencyKey) return null;
  const row = db.prepare(`
    SELECT operation, task_id, expected_task_created_at, response_json
    FROM session_operation_receipts WHERE idempotency_key=?
  `).get(identity.idempotencyKey);
  if (!row) return null;
  if (row.operation !== identity.operation || row.task_id !== identity.taskId
    || row.expected_task_created_at !== identity.expectedTaskCreatedAt) {
    throw statusError('Idempotency key is already bound to a different task operation', 409);
  }
  const response = parseJson(row.response_json, null);
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw statusError('Stored task operation receipt is invalid', 500);
  }
  return response;
}

function assertExpectedTaskGeneration(task, identity) {
  if (identity.expectedTaskGeneration && task.generation_id !== identity.expectedTaskGeneration) {
    throw statusError('Task was replaced after this operation was prepared', 409);
  }
  if (identity.expectedTaskCreatedAt && task.created_at !== identity.expectedTaskCreatedAt) {
    throw statusError('Task was replaced after this operation was prepared', 409);
  }
}

function writeSessionOperationReceipt(db, identity, taskCreatedAt, response, context = {}) {
  if (!identity.idempotencyKey) return;
  db.prepare(`
    INSERT INTO session_operation_receipts(
      idempotency_key, operation, task_id, task_created_at, expected_task_created_at,
      response_json, actor, request_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    identity.idempotencyKey,
    identity.operation,
    identity.taskId,
    String(taskCreatedAt || ''),
    identity.expectedTaskCreatedAt,
    JSON.stringify(response),
    context.actor || 'operator',
    context.requestId || '',
    nowIso(),
  );
}

function canonicalTaskId(input) {
  const value = String(input || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) {
    throw statusError('Task id must match ^[a-z0-9][a-z0-9_-]{0,63}$', 400);
  }
  return value;
}

function canonicalManagedSkillId(input) {
  const value = String(input || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) {
    throw statusError('Managed skill id must match ^[a-z0-9][a-z0-9_-]{0,63}$', 400);
  }
  return value;
}

function boundedSourceSkillId(candidate, sourceKey, forceHash, occupiedIds) {
  const normalized = safeId(candidate);
  if (!forceHash && normalized.length <= 64 && !occupiedIds.has(normalized)) return normalized;
  for (let salt = 0; ; salt += 1) {
    const suffix = `-${hashContent(`${sourceKey}:${salt}`).slice(0, 8)}`;
    const prefix = normalized.slice(0, 64 - suffix.length).replace(/-+$/g, '') || 'codex';
    const id = `${prefix}${suffix}`;
    if (!occupiedIds.has(id)) return id;
  }
}

function preserveString(value) {
  return String(value || '');
}

function preserveValue(value) {
  return value;
}

function normalizeLegacyStatus(status) {
  if (status === 'finished') return 'completed';
  if (status === 'running') return 'interrupted';
  return status || 'idle';
}

function readLegacyJson(filePath, fallback = null) {
  try {
    const content = readManagedFile(filePath, {
      encoding: 'utf8',
      label: 'Legacy JSON source',
    });
    return content == null ? fallback : JSON.parse(content);
  } catch {
    return fallback;
  }
}

function readLegacyNdjson(filePath) {
  let content;
  try {
    content = readManagedFile(filePath, {
      encoding: 'utf8',
      label: 'Legacy NDJSON source',
    });
  } catch {
    return [];
  }
  if (!content?.trim()) return [];
  return content.split('\n').map((line) => {
    try {
      return line ? JSON.parse(line) : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function sessionDir(id) {
  return path.join(SESSIONS_DIR, safeId(id));
}

function sessionLatestLogFile(id) {
  return path.join(sessionDir(id), 'latest.log');
}

function sessionAttemptOutputDir(id) {
  return path.join(sessionDir(id), 'attempt-output');
}

function sessionExternalAttemptOutputDir(id) {
  return path.join(sessionDir(id), 'external-attempt-output');
}

function sessionSkillReportArtifactDir(id, reportId = '') {
  const root = path.join(sessionDir(id), 'skill-report-artifacts');
  return reportId ? path.join(root, safeId(reportId)) : root;
}

function skillReportArtifactExtension(kind) {
  return kind === 'feature-test-plan' ? '.json' : kind === 'failure-analysis-markdown' ? '.md' : '.html';
}

function skillReportArtifactFile(taskId, reportId, artifactId, kind = 'pytest-html') {
  return path.join(
    sessionSkillReportArtifactDir(taskId, reportId),
    `${safeId(artifactId)}${skillReportArtifactExtension(kind)}`,
  );
}

function skillReportArtifactResourceDir(taskId, reportId, artifactId) {
  return path.join(
    sessionSkillReportArtifactDir(taskId, reportId),
    `${safeId(artifactId)}.resources`,
  );
}

function skillReportArtifactResourceFile(taskId, reportId, artifactId, resourceId, extension = '') {
  return path.join(
    skillReportArtifactResourceDir(taskId, reportId, artifactId),
    `${safeId(resourceId)}${extension}`,
  );
}

function externalAttemptArchiveFile(taskId, attemptId) {
  return path.join(sessionExternalAttemptOutputDir(taskId), `${safeId(attemptId)}.log`);
}

function sessionAttemptOutputFile(id, attemptId, stream) {
  if (!['stdout', 'stderr'].includes(stream)) throw statusError('Attempt output stream must be stdout or stderr', 400);
  return path.join(sessionAttemptOutputDir(id), `${safeId(attemptId)}.${stream}.log`);
}

function ensureSessionStorage(id) {
  ensureManagedDirectory(SESSIONS_DIR, {
    label: 'Session storage root',
  });
  ensureManagedDirectory(sessionDir(id), {
    label: 'Session storage directory',
  });
}

function attemptOutputEvidence(taskId, attemptId) {
  const evidence = {};
  for (const stream of ['stdout', 'stderr']) {
    const filePath = sessionAttemptOutputFile(taskId, attemptId, stream);
    try {
      const stat = fs.lstatSync(filePath);
      evidence[`${stream}Available`] = stat.isFile() && !stat.isSymbolicLink();
      evidence[`${stream}Bytes`] = evidence[`${stream}Available`] ? stat.size : 0;
    } catch {
      evidence[`${stream}Available`] = false;
      evidence[`${stream}Bytes`] = 0;
    }
  }
  evidence.stdoutFormat = detectAttemptStdoutFormat(
    sessionAttemptOutputFile(taskId, attemptId, 'stdout'),
    evidence.stdoutAvailable,
  );
  return evidence;
}

function detectAttemptStdoutFormat(filePath, available) {
  if (!available) return 'raw';
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.isSymbolicLink() || !stat.size) return 'raw';
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, 4096));
    const length = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, length).toString('utf8').split(/\r?\n/, 1)[0].trim();
    if (!firstLine) return 'raw';
    const event = JSON.parse(firstLine);
    return event && typeof event === 'object' && [
      'thread.started',
      'turn.started',
      'item.started',
      'item.completed',
      'turn.completed',
      'turn.failed',
      'error',
    ].includes(event.type) ? 'codex-jsonl' : 'raw';
  } catch {
    return 'raw';
  } finally {
    if (descriptor != null) fs.closeSync(descriptor);
  }
}

function prepareAttemptOutputFiles(taskId, attemptId) {
  const normalizedTaskId = safeId(taskId);
  const normalizedAttemptId = String(attemptId || '');
  const attempt = ensureStorage().prepare('SELECT id FROM attempts WHERE id=? AND task_id=?')
    .get(normalizedAttemptId, normalizedTaskId);
  if (!attempt) throw statusError(`Attempt ${normalizedAttemptId} does not belong to session ${normalizedTaskId}`, 404);
  ensureSessionStorage(normalizedTaskId);
  ensureManagedDirectory(sessionAttemptOutputDir(normalizedTaskId), {
    label: 'Attempt output directory',
  });
  const result = {};
  for (const stream of ['stdout', 'stderr']) {
    const filePath = sessionAttemptOutputFile(normalizedTaskId, normalizedAttemptId, stream);
    writeManagedFile(filePath, '', {
      mode: 0o600,
      label: `Attempt ${stream} output file`,
    });
    result[stream] = filePath;
  }
  return result;
}

function prepareSessionBridgeOutputFile(taskId) {
  const normalizedTaskId = safeId(taskId);
  ensureSessionStorage(normalizedTaskId);
  ensureManagedDirectory(sessionAttemptOutputDir(normalizedTaskId), {
    label: 'Attempt output directory',
  });
  const filePath = path.join(sessionDir(normalizedTaskId), 'bridge-output.txt');
  writeManagedFile(filePath, '', {
    mode: 0o600,
    label: 'Bridge result file',
  });
  return filePath;
}

function getAttemptOutput(taskId, attemptId, stream) {
  const normalizedTaskId = safeId(taskId);
  const normalizedAttemptId = String(attemptId || '');
  const attempt = ensureStorage().prepare('SELECT id, status FROM attempts WHERE id=? AND task_id=?')
    .get(normalizedAttemptId, normalizedTaskId);
  if (!attempt) return null;
  const filePath = sessionAttemptOutputFile(normalizedTaskId, normalizedAttemptId, stream);
  const evidence = attemptOutputEvidence(normalizedTaskId, normalizedAttemptId);
  return evidence[`${stream}Available`] ? { filePath, status: attempt.status } : null;
}

function getAttemptOutputFile(taskId, attemptId, stream) {
  return getAttemptOutput(taskId, attemptId, stream)?.filePath || '';
}

function parseFrontmatter(content) {
  const match = String(content || '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { frontmatter: {}, body: String(content || '') };
  const frontmatter = {};
  for (const line of match[1].split(/\r?\n/)) {
    const part = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!part) continue;
    frontmatter[part[1]] = part[2].replace(/^"(.*)"$/, '$1').trim();
  }
  return { frontmatter, body: String(content || '').slice(match[0].length) };
}

function summarizeSkillContent(body) {
  return String(body || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#')) || '';
}

function readSkillMarkdownFile(baseDir) {
  const fileName = ['SKILL.md', 'skill.md'].find((name) => fileExists(path.join(baseDir, name)));
  if (!fileName) return null;
  const filePath = path.join(baseDir, fileName);
  let raw;
  let stat;
  try {
    stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const { frontmatter, body } = parseFrontmatter(raw);
  const title = body.match(/^#\s+(.+)$/m);
  return {
    filePath,
    stat,
    raw,
    frontmatter,
    inferredName: title ? title[1].trim() : '',
    inferredDescription: summarizeSkillContent(body),
  };
}

function rowToSession(row) {
  if (!row) return null;
  const workspaceMode = normalizeWorkspaceMode(row.workspace_mode);
  return {
    id: row.id,
    generationId: row.generation_id || '',
    name: row.name,
    objective: row.objective,
    workingDir: row.working_dir,
    workspaceMode,
    sessionRoot: row.session_root || '',
    sourceRoot: row.source_root || '',
    sourceMode: row.source_mode || (workspaceMode === 'session-clone' ? 'session-clone' : 'shared-repo'),
    sourceCommit: row.source_commit || '',
    sourceManifestHash: row.source_manifest_hash || '',
    archiveMode: normalizeArchiveMode(row.archive_mode, workspaceMode),
    archiveState: normalizeArchiveState(row.archive_state, workspaceMode),
    notes: row.notes,
    project: normalizeTaskProject(row.project),
    tags: normalizeTaskTags(parseJson(row.tags_json, [])),
    testType: normalizeTaskTestType(row.test_type),
    taskOrigin: 'standalone',
    enabled: Boolean(row.enabled),
    status: row.status,
    summary: row.summary,
    lastRunAt: row.last_run_at,
    lastFinishedAt: row.last_finished_at,
    archivedAt: row.archived_at,
    runCount: Number(row.run_count),
    currentPid: row.current_pid,
    currentPidStartTicks: row.current_pid_start_ticks || '',
    currentProcessGroupId: row.current_process_group_id,
    persistentSessionKey: row.persistent_session_key,
    bridgeSessionKey: row.persistent_session_key,
    autoResume: Boolean(row.auto_resume),
    maxRetries: Number(row.max_retries),
    retryCount: Number(row.retry_count),
    recoveryCount: Number(row.recovery_count || 0),
    lastBrief: row.last_brief,
    lastError: row.last_error,
    recoveryState: row.recovery_state,
    skillSnapshotId: row.skill_snapshot_id || '',
    version: Number(row.version),
    leaseOwner: row.lease_owner || '',
    leaseExpiresAt: row.lease_expires_at || '',
    cancelRequested: Boolean(row.cancel_requested),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeTaskProject(value) {
  return String(value ?? 'cloudRecord').trim() || 'cloudRecord';
}

function normalizeTaskTestType(value) {
  const normalized = String(value ?? 'regression').trim().toLowerCase();
  return TASK_TEST_TYPES.includes(normalized) ? normalized : 'regression';
}

const TASK_TAG_ALIASES = Object.freeze({
  'cloud-recording': '', 'cloud-recording-release': '', release: 'mode:release', regression: '',
  'regression-only': 'mode:single', 'single-submission': 'mode:single',
  'skip-deployment': 'mode:deploy-only', 'no-deploy': 'mode:deploy-only', 'deploy-only': 'mode:deploy-only',
  'daily-regression': 'mode:nightly', 'full-regression': 'mode:release', 'full-release-regression': 'mode:release',
  'version-coverage': '', 'session-clone': '', 'video-check': 'mode:video-check', videocheck: 'mode:video-check',
  staging: 'env:staging', private: 'env:private', gw51: 'scope:gw51', gw53: 'scope:gw53',
  'exclude-uha': 'exclude:uha', 'exclude-mirror': 'exclude:mirror',
  'credential-parser-fix': 'change:credential-parser-fix', 'credential-recovered': 'change:credential-recovered',
  'legacy-worker': 'change:legacy-worker', 'screenshot-release': 'change:screenshot-release',
});

function normalizeTaskTag(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (Object.prototype.hasOwnProperty.call(TASK_TAG_ALIASES, raw)) return TASK_TAG_ALIASES[raw];
  if (/^release:/.test(raw) || /^(feature|regression)$/.test(raw)) return '';
  if (/^confluence-[0-9]+$/.test(raw)) return `source:${raw}`;
  if (/^\d+\.\d+\.\d+(?:[-.][a-z0-9]+)*$/.test(raw)) return `version:${raw}`;
  const prefixed = raw.match(/^(scope|mode|env|source|exclude|change|version|custom):(.+)$/);
  const normalized = (prefixed ? prefixed[2] : raw)
    .replace(/[_\s]+/g, '-').replace(/[^a-z0-9.-]/g, '').replace(/^-+|-+$/g, '');
  if (!normalized) return '';
  return `${prefixed ? prefixed[1] : 'custom'}:${normalized}`;
}

function normalizeTaskTags(value) {
  return unique(toArray(value).map(normalizeTaskTag).filter(Boolean)).slice(0, 6);
}

function enrichSessionsWithScheduling(db, sessions) {
  if (sessions.length <= SESSION_ENRICH_BATCH_SIZE) return enrichSessionsWithSchedulingBatch(db, sessions);
  const enriched = [];
  for (let offset = 0; offset < sessions.length; offset += SESSION_ENRICH_BATCH_SIZE) {
    enriched.push(...enrichSessionsWithSchedulingBatch(
      db,
      sessions.slice(offset, offset + SESSION_ENRICH_BATCH_SIZE),
    ));
  }
  return enriched;
}

function enrichSessionsWithSchedulingBatch(db, sessions) {
  if (!sessions.length) return sessions;
  const ids = sessions.map((session) => session.id);
  const placeholders = ids.map(() => '?').join(',');
  const externalCounts = new Map(db.prepare(`
    SELECT task_id, COUNT(*) AS count
    FROM external_attempts
    WHERE status IN (${ACTIVE_EXTERNAL_STATUSES.map(() => '?').join(',')})
      AND task_id IN (${placeholders})
    GROUP BY task_id
  `).all(...ACTIVE_EXTERNAL_STATUSES, ...ids).map((row) => [row.task_id, Number(row.count)]));
  const schedules = new Map(db.prepare(`
    SELECT task_id, COUNT(*) AS count, MIN(due_at) AS next_due_at
    FROM scheduled_jobs
    WHERE status IN (${ACTIVE_SCHEDULE_STATUSES.map(() => '?').join(',')})
      AND task_id IN (${placeholders})
    GROUP BY task_id
  `).all(...ACTIVE_SCHEDULE_STATUSES, ...ids)
    .map((row) => [row.task_id, { count: Number(row.count), nextDueAt: row.next_due_at || '' }]));
  const seriesRuns = new Map(db.prepare(`
    SELECT r.task_id, r.id AS series_run_id, r.release_cycle_id, r.schedule_id,
           r.scheduled_for, r.trigger_type, r.run_sequence,
           c.name AS release_cycle_name, c.release_key,
           CASE WHEN EXISTS(SELECT 1 FROM release_cycle_deletions deletion
             WHERE deletion.cycle_id=c.id AND deletion.cycle_created_at=c.created_at AND deletion.status<>'completed')
             THEN 'deleting' WHEN c.status='active' AND c.paused_at<>'' THEN 'paused' ELSE c.status END AS release_cycle_status
    FROM task_series_runs r
    JOIN release_cycles c ON c.id=r.release_cycle_id
    WHERE r.task_id IN (${placeholders})
    ORDER BY r.scheduled_for DESC, r.run_sequence DESC
  `).all(...ids).reduce((map, row) => {
    if (!map.has(row.task_id)) map.set(row.task_id, row);
    return map;
  }, new Map()));
  const testProgress = taskTestProgressByTask(db, ids);
  const interactive = new Map(db.prepare(`SELECT value FROM metadata WHERE key IN (${placeholders})`)
    .all(...ids.map(id => INTERACTIVE_CLI_KEY_PREFIX + id)).map(row => {
      const record = parseJson(row.value, {});
      return [record.taskId, record];
    }));
  const deletions = new Map(db.prepare(`SELECT key,value FROM metadata WHERE key IN (${placeholders})`)
    .all(...ids.map(id => taskDeletionState.PREFIX + id))
    .map(row => [row.key.slice(taskDeletionState.PREFIX.length), parseJson(row.value, {})]));
  return sessions.map((session) => ({
    ...session,
    deletion: deletions.get(session.id)?.taskCreatedAt === session.createdAt
      ? taskDeletionState.publicState(deletions.get(session.id)) : null,
    ...(interactive.get(session.id)?.taskCreatedAt === session.createdAt
      && interactive.get(session.id)?.sessionKey === session.persistentSessionKey ? {
      executionMode: 'interactive',
      interactiveCli: { running: true, state: interactive.get(session.id).state,
        pid: interactive.get(session.id).processIdentity?.pid || null },
    } : {}),
    testProgress: testProgress.get(session.id) || emptyTaskTestProgress(),
    activeExternalAttempts: externalCounts.get(session.id) || 0,
    activeScheduledJobs: schedules.get(session.id)?.count || 0,
    taskOrigin: seriesRuns.has(session.id) ? 'release-cycle' : 'standalone',
    nextScheduledAt: schedules.get(session.id)?.nextDueAt || '',
    ...(seriesRuns.has(session.id) ? {
      releaseCycleId: seriesRuns.get(session.id).release_cycle_id,
      releaseCycleName: seriesRuns.get(session.id).release_cycle_name,
      releaseKey: seriesRuns.get(session.id).release_key,
      releaseCycleStatus: seriesRuns.get(session.id).release_cycle_status,
      scheduleId: seriesRuns.get(session.id).schedule_id || '',
      scheduledFor: seriesRuns.get(session.id).scheduled_for,
      seriesRunId: seriesRuns.get(session.id).series_run_id,
      seriesTriggerType: seriesRuns.get(session.id).trigger_type,
      seriesRunSequence: Number(seriesRuns.get(session.id).run_sequence),
    } : {}),
  }));
}

function rowToSkill(row, content = undefined) {
  if (!row) return null;
  const skill = {
    id: row.id,
    sourceKey: row.source_key,
    name: row.name,
    category: row.category,
    description: row.description,
    tags: parseJson(row.tags_json, []),
    enabled: Boolean(row.enabled),
    origin: row.origin,
    readOnly: Boolean(row.read_only),
    version: Number(row.current_version),
    fileCount: Number(row.file_count || 1),
    contentHash: row.content_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (content !== undefined) skill.content = content;
  return skill;
}

function skillVersionFiles(db, skillId, version) {
  const rows = db.prepare(`
    SELECT file_path, content, mode, content_hash
    FROM skill_version_files
    WHERE skill_id=? AND version=?
    ORDER BY file_path
  `).all(skillId, Number(version));
  return rows.map((row) => ({
    path: row.file_path,
    content: Buffer.from(row.content),
    mode: Number(row.mode),
    contentHash: row.content_hash,
  }));
}

function insertSkillVersionFiles(db, skillId, version, files) {
  const insert = db.prepare(`
    INSERT INTO skill_version_files(skill_id, version, file_path, content, mode, content_hash)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const file of files) {
    insert.run(skillId, Number(version), file.path, file.content, file.mode, file.contentHash);
  }
}

function isLegacyExecutionEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.agentId || event.runId || event.phaseId || event.stepId) return true;
  if (['agent', 'orchestration', 'run', 'phase', 'step'].includes(event.scope)) return true;
  if (['agent', 'orchestration', 'run', 'phase', 'step'].includes(event.entityType)) return true;
  if (/^(agent|orchestration|run|phase|step|codex)\./.test(String(event.kind || ''))) return true;
  if (/^session\.codex\./.test(String(event.kind || ''))) return true;
  return Boolean(event.payload?.session && (
    event.payload.session.agentId
    || event.payload.session.lastThreadId
    || Object.prototype.hasOwnProperty.call(event.payload.session, 'model')
  ));
}

function migrateLegacyData(db) {
  const migrated = db.prepare("SELECT value FROM metadata WHERE key = 'legacy_migration_v3'").get();
  if (migrated) return;

  const insertTask = db.prepare(`
    INSERT OR IGNORE INTO tasks (
      id, name, objective, working_dir, notes, enabled, status, summary,
      last_run_at, last_finished_at, archived_at, run_count, current_pid,
      persistent_session_key, auto_resume, max_retries, retry_count,
      last_brief, last_error, recovery_state, created_at, updated_at
    ) VALUES (
      @id, @name, @objective, @working_dir, @notes, @enabled, @status, @summary,
      @last_run_at, @last_finished_at, @archived_at, @run_count, NULL,
      @persistent_session_key, @auto_resume, @max_retries, @retry_count,
      @last_brief, @last_error, @recovery_state, @created_at, @updated_at
    )
  `);
  const insertWorklog = db.prepare(`
    INSERT OR IGNORE INTO worklog_events
      (id, task_id, turn_id, sequence, ts, level, kind, message, payload_json)
    VALUES (@id, @task_id, NULL, @sequence, @ts, @level, @kind, @message, @payload_json)
  `);
  const insertAudit = db.prepare(`
    INSERT OR IGNORE INTO audit_events
      (id, ts, actor, request_id, level, scope, kind, message, task_id, entity_type, entity_id, payload_json)
    VALUES (@id, @ts, 'migration', '', @level, @scope, @kind, @message, @task_id, @entity_type, @entity_id, @payload_json)
  `);

  db.transaction(() => {
    if (fileExists(SESSIONS_DIR)) {
      for (const entry of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const legacy = readLegacyJson(path.join(SESSIONS_DIR, entry.name, 'session.json'), null);
        if (!legacy?.id) continue;
        const now = nowIso();
        const status = normalizeLegacyStatus(legacy.status);
        insertTask.run({
          id: safeId(legacy.id),
          name: String(legacy.name || legacy.id),
          objective: String(legacy.objective || ''),
          working_dir: String(legacy.workingDir || '.'),
          notes: String(legacy.notes || ''),
          enabled: legacy.enabled === false ? 0 : 1,
          status,
          summary: String(legacy.summary || ''),
          last_run_at: String(legacy.lastRunAt || ''),
          last_finished_at: String(legacy.lastFinishedAt || ''),
          archived_at: status === 'completed' ? String(legacy.archivedAt || legacy.lastFinishedAt || now) : '',
          run_count: Number(legacy.runCount || 0),
          persistent_session_key: String(legacy.persistentSessionKey || legacy.bridgeSessionKey || ''),
          auto_resume: legacy.autoResume === false ? 0 : 1,
          max_retries: Number(legacy.maxRetries ?? 2),
          retry_count: Number(legacy.retryCount || 0),
          last_brief: String(legacy.lastBrief || ''),
          last_error: String(legacy.lastError || ''),
          recovery_state: status === 'completed' ? 'archived' : String(legacy.recoveryState || status),
          created_at: String(legacy.createdAt || now),
          updated_at: String(legacy.updatedAt || now),
        });
        const events = readLegacyNdjson(path.join(SESSIONS_DIR, entry.name, 'worklog.ndjson'))
          .filter((event) => !isLegacyExecutionEvent(event));
        events.forEach((event, index) => insertWorklog.run({
          id: String(event.id || eventId('migrated-worklog')),
          task_id: safeId(legacy.id),
          sequence: index + 1,
          ts: String(event.ts || now),
          level: String(event.level || 'info'),
          kind: String(event.kind || 'event'),
          message: preserveString(event.message || ''),
          payload_json: event.payload ? JSON.stringify(preserveValue(event.payload)) : null,
        }));
      }
    }

    if (fileExists(AUDIT_FILE)) {
      for (const event of readLegacyNdjson(AUDIT_FILE).filter((item) => !isLegacyExecutionEvent(item))) {
        insertAudit.run({
          id: String(event.id || eventId('migrated-audit')),
          ts: String(event.ts || nowIso()),
          level: String(event.level || 'info'),
          scope: String(event.scope || 'session'),
          kind: String(event.kind || 'event'),
          message: preserveString(event.message || ''),
          task_id: String(event.sessionId || ''),
          entity_type: String(event.entityType || ''),
          entity_id: String(event.entityId || ''),
          payload_json: event.payload ? JSON.stringify(preserveValue(event.payload)) : null,
        });
      }
    }

    if (isRegularDirectory(SKILLS_DIR)) {
      for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const meta = readLegacyJson(path.join(SKILLS_DIR, entry.name, 'meta.json'), null);
        if (!meta) continue;
        const contentPath = path.join(SKILLS_DIR, entry.name, 'SKILL.md');
        let content = '';
        try {
          content = readManagedFile(contentPath, {
            encoding: 'utf8',
            label: 'Legacy Skill source',
          }) || '';
        } catch {}
        const id = safeId(meta.id || entry.name);
        const now = String(meta.updatedAt || meta.createdAt || nowIso());
        const hash = hashContent(content);
        db.prepare(`
          INSERT OR IGNORE INTO skills
            (id, source_key, origin, name, category, description, tags_json, enabled, read_only,
             current_version, source_path, content_hash, created_at, updated_at)
          VALUES (?, ?, 'managed', ?, ?, ?, ?, ?, 0, 1, '', ?, ?, ?)
        `).run(
          id, `managed:${id}`, String(meta.name || id), String(meta.category || 'General'),
          String(meta.description || ''), JSON.stringify(unique(toArray(meta.tags))), meta.enabled === false ? 0 : 1,
          hash, String(meta.createdAt || now), now,
        );
        db.prepare(`
          INSERT OR IGNORE INTO skill_versions(skill_id, version, content, content_hash, created_at)
          VALUES (?, 1, ?, ?, ?)
        `).run(id, content, hash, now);
      }
    }

    db.prepare("INSERT INTO metadata(key, value) VALUES ('legacy_migration_v3', ?)").run(nowIso());
  }).immediate();
}

function cleanupDirectoryReader(db, job, restoring = false, referenceView) {
  const ignored = (job.approvedTasks || []).filter(task =>
    db.prepare('SELECT 1 FROM tasks WHERE id=? AND created_at=?').get(task.id, task.createdAt)).map(task => task.id);
  const stagedReader = taskReferencingDirectory(db, job.tombstone, ignored, referenceView);
  if (stagedReader) return stagedReader;
  if (!restoring && !pathEntryExists(job.target)) return taskReferencingDirectory(db, job.target, ignored, referenceView);
  return '';
}

function reconcileStagedTaskFiles(db) {
  taskDeletionState.recover(db);
  const referenceView = taskReferenceView(db);
  taskFileCleanup.recover(db, (job, restoring) => cleanupDirectoryReader(db, job, restoring, referenceView));
  const known = new Set(taskFileCleanup.pending(db).map(job => job.tombstone));
  for (const parent of [SESSIONS_DIR, SKILL_SNAPSHOTS_DIR, TASK_SESSION_ROOT]) {
    if (!fs.existsSync(parent)) continue;
    ensureManagedDirectory(parent, { label: 'Staged task storage root' });
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const match = entry.name.match(/^([a-z0-9][a-z0-9_-]{0,63})\.deleting-(?:([0-9a-f]{16})-)?[0-9a-f-]+$/i);
      const tombstone = path.join(parent, entry.name);
      if (!match || known.has(tombstone)) continue;
      db.prepare('INSERT OR IGNORE INTO metadata(key,value) VALUES (?,?)').run(
        taskFileCleanup.QUEUE_PREFIX + hashContent(tombstone), JSON.stringify({ taskId: match[1], tombstone,
          target: path.join(parent, match[1]), queuedAt: nowIso(), lastError: 'Legacy staged files have no durable manifest; retained for inspection' }));
    }
  }
  for (const row of db.prepare("SELECT key,value FROM metadata WHERE key GLOB ? AND json_extract(value,'$.state')='recovering'").all(taskDeletionState.PREFIX + '*')) {
    const value = JSON.parse(row.value);
    taskDeletionState.finishRecovery(db, row.key.slice(taskDeletionState.PREFIX.length), value.taskCreatedAt);
  }
}

function ensureStorage() {
  ensureManagedDirectory(DATA_DIR, {
    recursive: true,
    label: 'Platform data directory',
  });
  ensureManagedDirectory(SESSIONS_DIR, {
    label: 'Session storage root',
  });
  ensureManagedDirectory(RUNTIME_DIR, {
    recursive: true,
    label: 'Platform runtime directory',
  });
  ensureManagedDirectory(SKILL_SNAPSHOTS_DIR, {
    label: 'Skill snapshot storage root',
  });
  const db = getDatabase();
  if (initializedDatabase !== db) {
    migrateLegacyData(db);
    db.transaction(() => migrateTaskIdentities(db)).immediate();
    reconcileStagedTaskFiles(db);
    // Permission rewrites would change the ctime of frozen cleanup evidence.
    // Their parent storage remains private while the journal owns those paths.
    secureManagedTree(DATA_DIR, { preservePaths: new Set(taskFileCleanup.pending(db).map(job => job.tombstone)) });
    repairPlaceholderExternalAttemptDetections(db);
    initializedDatabase = db;
  }
  return db;
}

function discoverSourceSkillFiles() {
  const found = [];
  const seenRoots = new Set();
  const roots = [
    { directory: CODEX_SOURCE_SKILLS_DIR, sourcePrefix: 'codex', qualifiedPrefix: 'codex', category: 'Codex' },
    {
      directory: WORKSPACE_CODEX_SKILLS_DIR,
      sourcePrefix: 'workspace',
      qualifiedPrefix: 'workspace',
      category: 'Workspace Codex',
    },
  ].filter(({ directory }) => {
    const root = path.resolve(directory);
    if (!fileExists(root) || seenRoots.has(root)) return false;
    seenRoots.add(root);
    return true;
  });
  const visit = (rootConfig, root, dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const markdown = readSkillMarkdownFile(dir);
    if (markdown && dir !== root) {
      found.push({
        ...rootConfig,
        relativeDir: path.relative(root, dir),
        directory: dir,
        markdown,
      });
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink?.()) continue;
      const child = path.resolve(dir, entry.name);
      if (child.startsWith(`${root}${path.sep}`)) visit(rootConfig, root, child);
    }
  };
  for (const rootConfig of roots) {
    const root = path.resolve(rootConfig.directory);
    visit(rootConfig, root, root);
  }
  return found.sort((left, right) => {
    const leftKey = `${left.sourcePrefix}:${left.relativeDir}`;
    const rightKey = `${right.sourcePrefix}:${right.relativeDir}`;
    return leftKey.localeCompare(rightKey);
  });
}

function readSourceSkillDirectory(directory, markdownPath, skillRoots) {
  const files = [];
  const visit = (current) => {
    if (current !== directory && skillRoots.has(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(absolutePath);
      } else if (entry.isFile()) {
        const relativePath = absolutePath === markdownPath
          ? 'SKILL.md'
          : path.relative(directory, absolutePath).split(path.sep).join('/');
        files.push({ path: relativePath, content: fs.readFileSync(absolutePath), mode: fs.statSync(absolutePath).mode });
      }
    }
  };
  visit(directory);
  return normalizeSkillFiles(files);
}

function refreshSourceSkills(force = false) {
  const db = ensureStorage();
  if (!force && Date.now() < skillsCacheExpiresAt) return;
  if (platformMaintenanceFromDatabase(db)) return;
  const discovered = discoverSourceSkillFiles();
  const baseCounts = new Map();
  for (const item of discovered) {
    const base = safeId(path.basename(item.relativeDir));
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  const managedIds = new Set(db.prepare("SELECT id FROM skills WHERE origin = 'managed'").all().map((row) => row.id));
  const existingSources = new Map(db.prepare("SELECT id, source_key FROM skills WHERE origin = 'codex'").all()
    .map((row) => [row.source_key, row.id]));
  const skillRoots = new Set(discovered.map((item) => item.directory));
  const drafts = discovered.map(({
    relativeDir, directory, markdown, sourcePrefix, qualifiedPrefix, category,
  }) => {
    const base = safeId(path.basename(relativeDir));
    const qualified = `${qualifiedPrefix}-${safeId(relativeDir.replace(/[\\/]+/g, '-'))}`;
    const candidateId = baseCounts.get(base) === 1 && !managedIds.has(base) ? base : qualified;
    const { frontmatter, raw, inferredName, inferredDescription, stat } = markdown;
    const files = readSourceSkillDirectory(directory, markdown.filePath, skillRoots);
    return {
      candidateId,
      sourceKey: `${sourcePrefix}:${relativeDir.split(path.sep).join('/')}`,
      name: frontmatter.name || inferredName || candidateId,
      category: frontmatter.category || category,
      description: frontmatter.description || inferredDescription || '',
      tags: unique(toArray(frontmatter.tags)),
      content: raw,
      files,
      contentHash: hashSkillFiles(files),
      sourcePath: markdown.filePath,
      createdAt: stat.birthtime?.toISOString?.() || stat.mtime.toISOString(),
      updatedAt: stat.mtime.toISOString(),
    };
  });
  const candidateCounts = new Map();
  for (const draft of drafts) {
    candidateCounts.set(draft.candidateId, (candidateCounts.get(draft.candidateId) || 0) + 1);
  }
  const occupiedIds = new Set(managedIds);
  const records = drafts.map(({ candidateId, ...record }) => {
    const forceHash = candidateCounts.get(candidateId) !== 1
      || managedIds.has(candidateId)
      || candidateId.length > 64;
    const existingId = existingSources.get(record.sourceKey);
    const id = existingId && !occupiedIds.has(existingId)
      ? existingId
      : boundedSourceSkillId(candidateId, record.sourceKey, forceHash, occupiedIds);
    occupiedIds.add(id);
    return { ...record, id };
  });

  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const sourceKeys = new Set(records.map((record) => record.sourceKey));
    const deleteSource = db.prepare("DELETE FROM skills WHERE origin='codex' AND source_key=?");
    for (const sourceKey of existingSources.keys()) {
      if (!sourceKeys.has(sourceKey)) deleteSource.run(sourceKey);
    }
    const insertSkill = db.prepare(`
      INSERT INTO skills
        (id, source_key, origin, name, category, description, tags_json, enabled, read_only,
         current_version, source_path, content_hash, created_at, updated_at)
      VALUES (@id, @sourceKey, 'codex', @name, @category, @description, @tags, 1, 1,
              1, @sourcePath, @contentHash, @createdAt, @updatedAt)
      ON CONFLICT(source_key) DO UPDATE SET
        name=excluded.name, category=excluded.category, description=excluded.description,
        tags_json=excluded.tags_json, read_only=1, current_version=1,
        source_path=excluded.source_path, content_hash=excluded.content_hash,
        created_at=excluded.created_at, updated_at=excluded.updated_at
    `);
    const insertVersion = db.prepare(`
      INSERT INTO skill_versions(skill_id, version, content, content_hash, created_at)
      VALUES (?, 1, ?, ?, ?)
    `);
    for (const record of records) {
      const previous = db.prepare('SELECT id, content_hash FROM skills WHERE source_key=?').get(record.sourceKey);
      insertSkill.run({ ...record, tags: JSON.stringify(record.tags) });
      const skillId = previous?.id || record.id;
      if (!previous || previous.content_hash !== record.contentHash) {
        db.prepare('DELETE FROM skill_versions WHERE skill_id=?').run(skillId);
        insertVersion.run(skillId, record.content, record.contentHash, record.updatedAt);
        insertSkillVersionFiles(db, skillId, 1, record.files);
      }
    }
  }).immediate();
  skillsCacheExpiresAt = Date.now() + SKILL_CACHE_TTL_MS;
}

function skillContent(id, version = null) {
  const db = ensureStorage();
  const skillId = String(id || '').trim();
  if (version == null) {
    return db.prepare(`
      SELECT v.content FROM skills s
      JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.current_version
      WHERE s.id = ?
    `).get(skillId)?.content ?? '';
  }
  return db.prepare('SELECT content FROM skill_versions WHERE skill_id = ? AND version = ?')
    .get(skillId, Number(version))?.content ?? '';
}

function listSkills() {
  refreshSourceSkills();
  const db = ensureStorage();
  return db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM skill_version_files f
      WHERE f.skill_id=s.id AND f.version=s.current_version) AS file_count
    FROM skills s ORDER BY updated_at DESC, id ASC
  `).all()
    .map((row) => rowToSkill(row, skillContent(row.id)));
}

function listSkillSummaries() {
  refreshSourceSkills();
  return ensureStorage().prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM skill_version_files f
      WHERE f.skill_id=s.id AND f.version=s.current_version) AS file_count
    FROM skills s ORDER BY updated_at DESC, id ASC
  `).all()
    .map((row) => rowToSkill(row));
}

function listManagedSkills() {
  return ensureStorage().prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM skill_version_files f
      WHERE f.skill_id=s.id AND f.version=s.current_version) AS file_count
    FROM skills s WHERE origin = 'managed' ORDER BY updated_at DESC
  `).all()
    .map((row) => rowToSkill(row, skillContent(row.id)));
}

function countSkills() {
  refreshSourceSkills();
  return Number(ensureStorage().prepare('SELECT COUNT(*) AS count FROM skills').get().count);
}

function getSkill(id) {
  refreshSourceSkills();
  const row = ensureStorage().prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM skill_version_files f
      WHERE f.skill_id=s.id AND f.version=s.current_version) AS file_count
    FROM skills s WHERE id = ?
  `).get(String(id || '').trim());
  return rowToSkill(row, row ? skillContent(row.id) : undefined);
}

function saveSkill(id, data, context = {}) {
  const db = ensureStorage();
  assertNoPlatformMaintenance(db);
  refreshSourceSkills();
  const normalizedId = canonicalManagedSkillId(id);
  let saved;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const existing = db.prepare('SELECT * FROM skills WHERE id = ?').get(normalizedId);
    if (existing && context.createOnly) throw statusError(`Skill ${normalizedId} already exists`, 409);
    if (existing?.origin === 'codex') throw statusError(`Codex skill ${normalizedId} is read-only`, 409);
    validateSkillBody({ ...data, id: normalizedId }, { creating: !existing, requireId: true });
    const now = nowIso();
    let files;
    if (data.files != null) {
      files = normalizeSkillFiles(data.files, data.content);
    } else if (existing) {
      const currentFiles = skillVersionFiles(db, normalizedId, existing.current_version);
      const existingFiles = currentFiles.length
        ? currentFiles
        : normalizeSkillFiles(null, skillContent(normalizedId, existing.current_version));
      files = data.content === undefined
        ? existingFiles
        : normalizeSkillFiles(existingFiles.map((file) => (
          file.path === 'SKILL.md' ? { ...file, content: Buffer.from(String(data.content), 'utf8') } : file
        )));
    } else {
      files = normalizeSkillFiles(null, data.content);
    }
    const content = files.find((file) => file.path === 'SKILL.md').content.toString('utf8');
    const contentHash = hashSkillFiles(files);
    const version = existing && existing.content_hash === contentHash
      ? Number(existing.current_version)
      : Number(existing?.current_version || 0) + 1;
    const payload = {
      id: normalizedId,
      sourceKey: `managed:${normalizedId}`,
      name: String(data.name ?? existing?.name ?? normalizedId).trim(),
      category: String(data.category ?? existing?.category ?? 'General').trim(),
      description: String(data.description ?? existing?.description ?? '').trim(),
      tags: JSON.stringify(unique(toArray(data.tags ?? parseJson(existing?.tags_json, [])))),
      enabled: (data.enabled ?? (existing ? Boolean(existing.enabled) : true)) ? 1 : 0,
      version,
      contentHash,
      createdAt: existing?.created_at || now,
      updatedAt: now,
    };
    db.prepare(`
      INSERT INTO skills
        (id, source_key, origin, name, category, description, tags_json, enabled, read_only,
         current_version, source_path, content_hash, created_at, updated_at)
      VALUES (@id, @sourceKey, 'managed', @name, @category, @description, @tags, @enabled, 0,
              @version, '', @contentHash, @createdAt, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, category = excluded.category, description = excluded.description,
        tags_json = excluded.tags_json, enabled = excluded.enabled,
        current_version = excluded.current_version, content_hash = excluded.content_hash,
        updated_at = excluded.updated_at
    `).run(payload);
    if (!existing || existing.content_hash !== contentHash) {
      db.prepare(`
        INSERT INTO skill_versions(skill_id, version, content, content_hash, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(normalizedId, version, content, contentHash, now);
      insertSkillVersionFiles(db, normalizedId, version, files);
    }
    appendAuditEvent({
      scope: 'config', entityType: 'skill', entityId: normalizedId,
      kind: existing ? 'skill.updated' : 'skill.created',
      message: `${existing ? 'Updated' : 'Created'} skill ${normalizedId}`,
      payload: { version, contentHash, fileCount: files.length },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
    saved = rowToSkill({ ...db.prepare('SELECT * FROM skills WHERE id=?').get(normalizedId), file_count: files.length }, content);
  }).immediate();
  skillsCacheExpiresAt = 0;
  return saved;
}

function deleteSkill(id, context = {}) {
  const db = ensureStorage();
  const normalizedId = String(id || '').trim();
  let deleted = false;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const existing = db.prepare('SELECT origin FROM skills WHERE id = ?').get(normalizedId);
    if (!existing) return;
    if (existing.origin === 'codex') throw statusError(`Codex skill ${normalizedId} is read-only`, 409);
    db.prepare('DELETE FROM skills WHERE id = ?').run(normalizedId);
    appendAuditEvent({
      scope: 'config', entityType: 'skill', entityId: normalizedId,
      kind: 'skill.deleted', level: 'warn', message: `Deleted skill ${normalizedId}`,
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
    deleted = true;
  }).immediate();
  skillsCacheExpiresAt = 0;
  return deleted;
}

function setSkillEnabled(id, enabled, context = {}) {
  if (typeof enabled !== 'boolean') throw statusError('enabled must be a boolean', 400);
  refreshSourceSkills();
  const db = ensureStorage();
  const normalizedId = String(id || '').trim();
  let updated;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const existing = db.prepare('SELECT * FROM skills WHERE id=?').get(normalizedId);
    if (!existing) throw statusError(`Skill ${normalizedId} not found`, 404);
    const now = nowIso();
    db.prepare('UPDATE skills SET enabled=?, updated_at=? WHERE id=?').run(enabled ? 1 : 0, now, normalizedId);
    appendAuditEvent({
      scope: 'config', entityType: 'skill', entityId: normalizedId,
      kind: enabled ? 'skill.enabled' : 'skill.disabled',
      message: `${enabled ? 'Enabled' : 'Disabled'} skill ${normalizedId}`,
      payload: { origin: existing.origin, enabled },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
    updated = rowToSkill({ ...existing, enabled: enabled ? 1 : 0, updated_at: now });
  }).immediate();
  return updated;
}

function importSkillArchive(skills, options = {}, context = {}) {
  if (!Array.isArray(skills) || !skills.length) throw statusError('Skill archive contains no Skills', 400);
  const overwrite = options.overwrite === true;
  const ids = new Set();
  const prepared = skills.map((skill) => {
    validateSkillBody(skill, { creating: true, requireId: true });
    const id = canonicalManagedSkillId(skill.id);
    if (ids.has(id)) throw statusError(`Duplicate imported skill id: ${id}`, 400);
    ids.add(id);
    return { ...skill, id, files: normalizeSkillFiles(skill.files, skill.content) };
  });
  refreshSourceSkills();
  const db = ensureStorage();
  let imported;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    for (const skill of prepared) {
      const existing = db.prepare('SELECT origin FROM skills WHERE id=?').get(skill.id);
      if (existing?.origin === 'codex') throw statusError(`Codex skill ${skill.id} is read-only`, 409);
      if (existing && !overwrite) throw statusError(`Skill ${skill.id} already exists`, 409);
    }
    imported = prepared.map((skill) => saveSkill(skill.id, skill, {
      ...context,
      createOnly: !overwrite,
    }));
    appendAuditEvent({
      scope: 'config', entityType: 'skill_archive', entityId: 'zip',
      kind: 'skill.archive.imported',
      message: `Imported ${imported.length} Skill${imported.length === 1 ? '' : 's'} from ZIP`,
      payload: { overwrite, skills: imported.map((skill) => ({ id: skill.id, version: skill.version, fileCount: skill.fileCount })) },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
  }).immediate();
  skillsCacheExpiresAt = 0;
  return imported;
}

function taskListConditions(options) {
  for (const [field, allowed] of [['view', ['current', 'running', 'history']], ['testType', TASK_TEST_TYPES], ['origin', ['standalone', 'release-cycle']]]) {
    if (options?.[field] && !allowed.includes(options[field])) throw statusError(`Unsupported task ${field}`, 400);
  }
  const clauses = [];
  const params = [];
  const statuses = Array.isArray(options?.statuses)
    ? options.statuses.filter(Boolean)
    : String(options?.status || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (statuses.length) {
    clauses.push(`tasks.status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (options?.view === 'current') clauses.push("tasks.status<>'completed'");
  if (options?.view === 'history') clauses.push("tasks.status='completed'");
  if (options?.view === 'running') {
    clauses.push(`tasks.status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`);
    params.push(...ACTIVE_STATUSES);
  }
  if (options?.project) { clauses.push('tasks.project=?'); params.push(normalizeTaskProject(options.project)); }
  if (options?.testType) { clauses.push('tasks.test_type=?'); params.push(normalizeTaskTestType(options.testType)); }
  if (options?.tag) {
    clauses.push('EXISTS (SELECT 1 FROM json_each(tasks.tags_json) tag WHERE tag.value=?)');
    params.push(normalizeTaskTag(options.tag));
  }
  if (options?.origin) clauses.push(`${options.origin === 'standalone' ? 'NOT ' : ''}EXISTS (SELECT 1 FROM task_series_runs series WHERE series.task_id=tasks.id)`);
  if (options?.releaseCycleId) {
    clauses.push(`EXISTS (
      SELECT 1 FROM task_series_runs sr
      WHERE sr.task_id=tasks.id AND sr.release_cycle_id=?
    )`);
    params.push(String(options.releaseCycleId));
  }
  if (options?.releaseKey) {
    clauses.push(`EXISTS (
      SELECT 1 FROM task_series_runs sr
      JOIN release_cycles rc ON rc.id=sr.release_cycle_id
      WHERE sr.task_id=tasks.id AND rc.release_key=?
    )`);
    params.push(String(options.releaseKey));
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function countSessions(options = null) {
  const { where, params } = taskListConditions(options);
  return Number(ensureStorage().prepare(`SELECT COUNT(*) n FROM tasks ${where}`).get(...params).n);
}

function listSessions(options = null) {
  const db = ensureStorage();
  const { where, params } = taskListConditions(options);
  const maxPageSize = options?.internal ? MAX_QUERY_LIMIT : MAX_SESSION_PAGE_SIZE;
  const limit = Math.min(maxPageSize, boundedLimit(options?.limit, 100));
  const offset = boundedOffset(options?.offset);
  const cursor = parseTaskCursor(options?.cursor);
  if (cursor && offset) throw statusError('cursor and offset cannot be combined', 400);
  const pagination = options ? ' LIMIT ? OFFSET ?' : '';
  const cursorWhere = cursor ? `WHERE (created_at, major, minor, patch) < (?, ?, ?, ?)
    OR ((created_at, major, minor, patch) = (?, ?, ?, ?) AND id > ? COLLATE BINARY)` : '';
  const cursorParams = cursor ? [...cursor.slice(0, 4), ...cursor.slice(0, 4), cursor[4]] : [];
  const queryParams = [...params, ...cursorParams, ...(options ? [limit, offset] : [])];
  const sessions = enrichSessionsWithScheduling(
    db,
    db.prepare(`WITH versions AS MATERIALIZED (
      SELECT tasks.id, tasks.created_at,
        task_version(tasks.tags_json, cycle.release_key, cycle.name, tasks.name, tasks.id) AS version
      FROM tasks LEFT JOIN task_series_runs series ON series.task_id=tasks.id
      LEFT JOIN release_cycles cycle ON cycle.id=series.release_cycle_id ${where}
    ), ordered AS (
      SELECT id, created_at, json_extract(version, '$[0]') AS major,
        json_extract(version, '$[1]') AS minor, json_extract(version, '$[2]') AS patch FROM versions
    ), page AS (
      SELECT id FROM ordered ${cursorWhere}
      ORDER BY created_at DESC, major DESC, minor DESC, patch DESC, id COLLATE BINARY ASC${pagination}
    ) SELECT tasks.* FROM page JOIN tasks ON tasks.id=page.id`)
      .all(...queryParams)
      .map(rowToSession),
  );
  sessions.sort(compareTasks);
  return sessions;
}

function parseTaskCursor(value) {
  if (value == null || value === '') return null;
  let cursor;
  try { cursor = typeof value === 'string' && value.length <= 1024 ? JSON.parse(value) : null; } catch {}
  if (!Array.isArray(cursor) || cursor.length !== 5
    || typeof cursor[0] !== 'string' || !Number.isFinite(Date.parse(cursor[0]))
    || !cursor.slice(1, 4).every(part => typeof part === 'number' && Number.isFinite(part) && Number.isInteger(part) && part >= -1)
    || typeof cursor[4] !== 'string' || !cursor[4] || cursor[4].length > 128) {
    throw statusError('Invalid task cursor', 400);
  }
  return cursor;
}

function taskCatalog() {
  const db = ensureStorage();
  const businesses = db.prepare(`SELECT t.project,
    SUM(t.status<>'completed') AS current, SUM(t.status IN ('waiting_review','waiting_input')) AS waiting,
    SUM(t.status<>'completed' AND (t.status IN ('failed','interrupted','stopped') OR t.recovery_state='recoverable')) AS failed,
    SUM(t.status IN ('queued','running','recovering','stopping','waiting_scheduled')) AS active,
    COUNT(DISTINCT CASE WHEN t.status<>'completed' THEN series.release_cycle_id END) AS cycles
    FROM tasks t LEFT JOIN task_series_runs series ON series.task_id=t.id GROUP BY t.project`).all()
    .sort((left, right) => compareNames(left.project, right.project));
  const releaseCycles = db.prepare(`SELECT series.release_cycle_id AS id, t.project,
    COALESCE(c.name, series.release_cycle_id) AS name, COALESCE(c.release_key, '') AS releaseKey,
    COUNT(*) AS current, SUM(t.test_type='feature') AS feature, SUM(t.test_type<>'feature') AS regression,
    MAX(t.created_at) AS latestTaskAt
    FROM tasks t JOIN task_series_runs series ON series.task_id=t.id
    LEFT JOIN release_cycles c ON c.id=series.release_cycle_id WHERE t.status<>'completed'
    GROUP BY t.project, series.release_cycle_id
    ORDER BY latestTaskAt DESC, series.release_cycle_id COLLATE BINARY ASC`).all();
  return { businesses, projects: businesses.map(value => value.project),
    releaseCycles,
    tags: db.prepare('SELECT DISTINCT tag.value AS tag FROM tasks, json_each(tasks.tags_json) tag ORDER BY tag.value').all().map(row => row.tag) };
}

function rowToReleaseCycle(row, schedules = []) {
  if (!row) return null;
  const config = parseJson(row.config_json, {});
  const rawTemplate = config.taskTemplate && typeof config.taskTemplate === 'object' ? config.taskTemplate : {};
  return {
    id: row.id,
    name: row.name,
    project: normalizeTaskProject(row.project),
    releaseKey: row.release_key,
    workflow: row.workflow,
    status: row.status === 'active' && row.paused_at ? 'paused' : row.status,
    pausedAt: row.paused_at || '',
    taskTemplate: { ...rawTemplate, tags: normalizeTaskTags(rawTemplate.tags || []), testType: normalizeTaskTestType(rawTemplate.testType) },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at || '',
    schedules,
  };
}

function rowToTaskSeriesSchedule(row) {
  if (!row) return null;
  return {
    id: row.id,
    releaseCycleId: row.release_cycle_id,
    cron: row.cron_expr,
    timezone: row.timezone,
    enabled: Boolean(row.enabled),
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at || '',
    misfirePolicy: row.misfire_policy,
    overlapPolicy: row.overlap_policy,
    lastError: row.last_error || '',
    failureCount: Number(row.failure_count || 0),
    nextAttemptAt: row.next_attempt_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function releaseCycleTaskTemplate(data, project) {
  const template = data?.taskTemplate && typeof data.taskTemplate === 'object'
    ? data.taskTemplate
    : data || {};
  const task = {
    name: String(template.name || `${data?.name || data?.releaseKey || 'release'} regression`).trim(),
    objective: String(template.objective || data?.objective || '').trim(),
    workingDir: String(template.workingDir || '.').trim() || '.',
    notes: String(template.notes || '').trim(),
    project: normalizeTaskProject(template.project || project),
    tags: normalizeTaskTags(template.tags || []),
    testType: normalizeTaskTestType(template.testType),
    enabled: template.enabled !== false,
    autoResume: template.autoResume !== false,
    maxRetries: template.maxRetries == null ? 2 : Number(template.maxRetries),
    workspaceMode: template.workspaceMode || 'session-clone',
    sourceMode: template.sourceMode || ((template.workspaceMode || 'session-clone') === 'session-clone' ? 'session-clone' : 'shared-repo'),
  };
  validateTaskBody({ id: 'series-template', ...task }, { creating: true, requireId: true });
  return task;
}

function listReleaseCycles(options = {}) {
  const db = ensureStorage();
  const clauses = [];
  const params = [];
  if (options.project) {
    clauses.push('c.project=?');
    params.push(normalizeTaskProject(options.project));
  }
  const statuses = String(options.status || '').split(',').map(item => item.trim()).filter(Boolean);
  if (statuses.length) {
    const deleting = `EXISTS(SELECT 1 FROM release_cycle_deletions deletion
      WHERE deletion.cycle_id=c.id AND deletion.cycle_created_at=c.created_at AND deletion.status<>'completed')`;
    const regular = statuses.filter(status => status !== 'deleting');
    const filters = [];
    if (regular.length) {
      filters.push(`((CASE WHEN c.status='active' AND c.paused_at<>'' THEN 'paused' ELSE c.status END) IN (${regular.map(() => '?').join(',')}) AND NOT ${deleting})`);
      params.push(...regular);
    }
    if (statuses.includes('deleting')) filters.push(deleting);
    clauses.push(`(${filters.join(' OR ')})`);
  } else {
    clauses.push("c.status<>'archived'");
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT c.*, COUNT(DISTINCT r.task_id) AS task_count,
      MAX(r.scheduled_for) AS last_task_at
    FROM release_cycles c
    LEFT JOIN task_series_runs r ON r.release_cycle_id=c.id
    ${where}
    GROUP BY c.id ORDER BY c.created_at DESC, c.id`).all(...params);
  const scheduleRows = db.prepare(`SELECT * FROM task_series_schedules
    WHERE release_cycle_id IN (${rows.length ? rows.map(() => '?').join(',') : "''"})
    ORDER BY created_at`).all(...rows.map((row) => row.id));
  const byCycle = new Map();
  for (const row of scheduleRows) {
    if (!byCycle.has(row.release_cycle_id)) byCycle.set(row.release_cycle_id, []);
    byCycle.get(row.release_cycle_id).push(rowToTaskSeriesSchedule(row));
  }
  return rows.map((row) => ({
    ...rowToReleaseCycle(row, byCycle.get(row.id) || []),
    ...releaseCycleDeletionFields(db, row),
    taskCount: Number(row.task_count || 0),
    lastTaskAt: row.last_task_at || '',
  }));
}

function getReleaseCycle(id) {
  const db = ensureStorage();
  const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(normalizeSeriesId(id));
  return cycle ? listReleaseCycles().find((item) => item.id === cycle.id) || null : null;
}

function createReleaseCycle(data = {}, context = {}) {
  const id = normalizeSeriesId(data.id);
  const releaseKey = String(data.releaseKey || id).trim();
  if (!releaseKey || releaseKey.length > 200) throw statusError('releaseKey must be a non-empty string of at most 200 characters', 400);
  const workflow = String(data.workflow || 'full-release-regression').trim();
  const taskTemplate = releaseCycleTaskTemplate(data, data.project);
  const project = normalizeTaskProject(data.project);
  const name = String(data.name || releaseKey).trim();
  if (data.schedule != null && (typeof data.schedule !== 'object' || Array.isArray(data.schedule))) {
    throw statusError('schedule must be an object', 400);
  }
  const schedule = data.schedule == null ? null : {
    id: String(data.schedule.id || ''), cron: String(data.schedule.cron || data.schedule.cronExpr || '').trim(),
    timezone: data.schedule.timezone || 'Asia/Shanghai', enabled: data.schedule.enabled !== false,
    misfirePolicy: data.schedule.misfirePolicy || 'once', overlapPolicy: data.schedule.overlapPolicy || 'queue',
  };
  const key = String(context.idempotencyKey || '').trim();
  if (key.length > 256) throw statusError('Idempotency key exceeds the 256-character limit', 400);
  const receiptKey = key ? `release-cycle-create:${crypto.createHash('sha256').update(key).digest('hex')}` : '';
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ id, name, project, releaseKey, workflow, taskTemplate, schedule })).digest('hex');
  const now = nowIso();
  const db = ensureStorage();
  return db.transaction(() => {
    if (receiptKey) {
      const stored = db.prepare('SELECT value FROM metadata WHERE key=?').get(receiptKey);
      if (stored) {
        const receipt = parseJson(stored.value, null);
        if (!receipt?.response || typeof receipt.response !== 'object' || Array.isArray(receipt.response)) {
          throw statusError('Stored release cycle creation receipt is invalid', 500);
        }
        if (receipt.fingerprint !== fingerprint) throw statusError('Idempotency key is already bound to a different release cycle creation', 409);
        return receipt.response;
      }
    }
    assertNoPlatformMaintenance(db);
    if (db.prepare('SELECT 1 FROM release_cycles WHERE id=? OR release_key=?').get(id, releaseKey)) {
      throw statusError(`Release cycle ${id} or release key ${releaseKey} already exists`, 409);
    }
    db.prepare(`INSERT INTO release_cycles
      (id, name, project, release_key, workflow, status, config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`)
      .run(id, name, project, releaseKey,
        workflow, JSON.stringify({ taskTemplate }), now, now);
    appendAuditEvent({
      scope: 'config', entityType: 'release_cycle', entityId: id,
      kind: 'release_cycle.created', message: `Created release cycle ${id}`,
      payload: { id, releaseKey, project: normalizeTaskProject(data.project), workflow },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
    if (schedule) createTaskSeriesSchedule(id, { ...schedule, id: schedule.id || `schedule-${crypto.randomUUID()}` }, context);
    const result = getReleaseCycle(id);
    if (receiptKey) db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)').run(receiptKey,
      JSON.stringify({ fingerprint, response: result, createdAt: now }));
    return result;
  }).immediate();
}

function createTaskSeriesSchedule(cycleId, data = {}, context = {}) {
  const normalizedCycleId = normalizeSeriesId(cycleId);
  const id = normalizeSeriesId(data.id);
  const cron = String(data.cron || data.cronExpr || '').trim();
  const timezone = validateTimeZone(data.timezone || 'Asia/Shanghai');
  parseCron(cron);
  if (!['once', 'skip'].includes(String(data.misfirePolicy || 'once'))) {
    throw statusError('misfirePolicy must be once or skip', 400);
  }
  if (!['queue', 'skip', 'parallel'].includes(String(data.overlapPolicy || 'queue'))) {
    throw statusError('overlapPolicy must be queue, skip, or parallel', 400);
  }
  const now = nowIso();
  const db = ensureStorage();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(normalizedCycleId);
    if (!cycle) throw statusError(`Release cycle ${normalizedCycleId} not found`, 404);
    if (cycle.status !== 'active') throw statusError('Closed release cycles cannot receive new schedules', 409);
    if (db.prepare('SELECT 1 FROM task_series_schedules WHERE id=?').get(id)) {
      throw statusError(`Schedule ${id} already exists`, 409);
    }
    const nextRunAt = nextReleaseCycleScheduleAt(cycle, { cron_expr: cron, timezone }, now);
    db.prepare(`INSERT INTO task_series_schedules
      (id, release_cycle_id, cron_expr, timezone, enabled, next_run_at,
       misfire_policy, overlap_policy, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, normalizedCycleId, cron, timezone,
        data.enabled === false ? 0 : 1, nextRunAt,
        data.misfirePolicy || 'once', data.overlapPolicy || 'queue', now, now);
    appendAuditEvent({
      scope: 'config', entityType: 'task_series_schedule', entityId: id,
      kind: 'task_series_schedule.created', message: `Created schedule ${id}`,
      payload: { id, releaseCycleId: normalizedCycleId, cron, timezone, nextRunAt },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
    return rowToTaskSeriesSchedule(db.prepare('SELECT * FROM task_series_schedules WHERE id=?').get(id));
  }).immediate();
}

function assertReleaseCycleGeneration(cycle, context) {
  if (context.expectedCreatedAt && cycle.created_at !== context.expectedCreatedAt) {
    throw statusError('Release cycle was replaced after this operation was prepared', 409);
  }
}

function sameScheduleDay(first, second, timezone) {
  if (!first || !second) return false;
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, dateStyle: 'short' });
  return calendar.format(new Date(first)) === calendar.format(new Date(second));
}

function nextReleaseCycleScheduleAt(cycle, schedule, now) {
  return nextCronAt(schedule.cron_expr, now, schedule.timezone, {
    skipCurrentDay: sameScheduleDay(cycle.last_immediate_run_at, now, schedule.timezone),
  });
}

function setReleaseCyclePaused(cycleId, paused, context = {}) {
  const id = normalizeSeriesId(cycleId);
  const db = ensureStorage();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(id);
    if (!cycle) throw statusError(`Release cycle ${id} not found`, 404);
    assertReleaseCycleGeneration(cycle, context);
    if (releaseCycleDeletionFields(db, cycle).deletion) throw statusError('Release cycle is being deleted', 409);
    if (cycle.status !== 'active') throw statusError('Only an open release cycle can be paused or resumed', 409);
    if (Boolean(cycle.paused_at) === paused) return getReleaseCycle(id);
    const now = nowIso();
    if (!paused) {
      const schedules = db.prepare('SELECT * FROM task_series_schedules WHERE release_cycle_id=? AND enabled=1').all(id);
      const update = db.prepare("UPDATE task_series_schedules SET next_run_at=?, last_error='', failure_count=0, next_attempt_at='', updated_at=? WHERE id=?");
      for (const schedule of schedules) {
        // A future cursor can already include an explicitly skipped occurrence.
        const nextRunAt = schedule.next_run_at > now && !cronDaySemanticsChanged(schedule.cron_expr)
          ? schedule.next_run_at : nextReleaseCycleScheduleAt(cycle, schedule, now);
        update.run(nextRunAt, now, schedule.id);
      }
    }
    db.prepare('UPDATE release_cycles SET paused_at=?, updated_at=? WHERE id=?').run(paused ? now : '', now, id);
    appendAuditEvent({ scope: 'config', entityType: 'release_cycle', entityId: id,
      kind: paused ? 'release_cycle.paused' : 'release_cycle.resumed', message: `${paused ? 'Paused' : 'Resumed'} release cycle ${id}`,
      payload: { id, paused }, actor: context.actor || 'operator', requestId: context.requestId || '' }, db);
    return getReleaseCycle(id);
  }).immediate();
}

function pauseReleaseCycle(cycleId, context = {}) { return setReleaseCyclePaused(cycleId, true, context); }
function resumeReleaseCycle(cycleId, context = {}) { return setReleaseCyclePaused(cycleId, false, context); }

function closeReleaseCycle(cycleId, context = {}) {
  const id = normalizeSeriesId(cycleId);
  const now = nowIso();
  const db = ensureStorage();
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(id);
    if (!cycle) throw statusError(`Release cycle ${id} not found`, 404);
    assertReleaseCycleGeneration(cycle, context);
    if (releaseCycleDeletionFields(db, cycle).deletion) throw statusError('Release cycle is being deleted', 409);
    if (cycle.status === 'closed') return;
    if (cycle.status === 'archived') throw statusError('Archived release cycles cannot be closed', 409);
    db.prepare(`UPDATE release_cycles SET status='closed', paused_at='', closed_at=?, updated_at=? WHERE id=?`)
      .run(now, now, id);
    db.prepare(`UPDATE task_series_schedules SET enabled_before_close=enabled,
      updated_at=CASE WHEN enabled=1 THEN ? ELSE updated_at END, enabled=0 WHERE release_cycle_id=?`).run(now, id);
    appendAuditEvent({
      scope: 'config', entityType: 'release_cycle', entityId: id,
      kind: 'release_cycle.closed', message: `Closed release cycle ${id}`,
      payload: { id, closedAt: now }, actor: context.actor || 'operator',
      requestId: context.requestId || '',
    }, db);
  }).immediate();
  return getReleaseCycle(id);
}

function reopenReleaseCycle(cycleId, options = {}, context = {}) {
  const id = normalizeSeriesId(cycleId);
  if (options.restoreSchedules != null && typeof options.restoreSchedules !== 'boolean') {
    throw statusError('restoreSchedules must be a boolean', 400);
  }
  const db = ensureStorage();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(id);
    if (!cycle) throw statusError(`Release cycle ${id} not found`, 404);
    assertReleaseCycleGeneration(cycle, context);
    if (releaseCycleDeletionFields(db, cycle).deletion) throw statusError('Release cycle is being deleted', 409);
    if (cycle.status === 'active' && !cycle.paused_at) return getReleaseCycle(id);
    if (cycle.status !== 'closed' || (options.closedAt && cycle.closed_at !== options.closedAt)) {
      throw statusError('The ended cycle changed before it could be reopened', 409);
    }

    const now = nowIso();
    const restoredScheduleIds = [];
    if (options.restoreSchedules) {
      const schedules = db.prepare(`SELECT * FROM task_series_schedules WHERE release_cycle_id=? AND enabled=0
        AND (enabled_before_close=1 OR (enabled_before_close IS NULL AND updated_at=?))`).all(id, cycle.closed_at);
      const restore = db.prepare(`UPDATE task_series_schedules SET enabled=1, next_run_at=?,
        last_error='', failure_count=0, next_attempt_at='', updated_at=? WHERE id=?`);
      for (const schedule of schedules) {
        const nextRunAt = schedule.next_run_at > now && !cronDaySemanticsChanged(schedule.cron_expr)
          ? schedule.next_run_at : nextReleaseCycleScheduleAt(cycle, schedule, now);
        restore.run(nextRunAt, now, schedule.id);
        restoredScheduleIds.push(schedule.id);
      }
    }
    db.prepare("UPDATE release_cycles SET status='active', closed_at='', paused_at='', updated_at=? WHERE id=?").run(now, id);
    appendAuditEvent({
      scope: 'config', entityType: 'release_cycle', entityId: id, kind: 'release_cycle.reopened',
      message: `Reopened release cycle ${id}`,
      payload: { id, previousClosedAt: cycle.closed_at, restoredScheduleIds },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
    return getReleaseCycle(id);
  }).immediate();
}

function normalizeRetainedReleaseCycles() {
  const db = ensureStorage();
  return db.transaction(() => {
    const rows = db.prepare("SELECT id FROM release_cycles WHERE status='archived'").all();
    for (const row of rows) {
      db.prepare("UPDATE release_cycles SET status='closed',closed_at=CASE WHEN closed_at='' THEN updated_at ELSE closed_at END WHERE id=?").run(row.id);
      db.prepare('UPDATE task_series_schedules SET enabled=0 WHERE release_cycle_id=?').run(row.id);
      appendAuditEvent({ scope: 'config', entityType: 'release_cycle', entityId: row.id,
        kind: 'release_cycle.retained_history.normalized', message: 'Legacy retained cycle is now an ended cycle; Tasks and artifacts preserved.',
        actor: 'system' }, db);
    }
    return rows.length;
  }).immediate();
}

function deleteReleaseCycle(cycleId, context = {}) {
  const id = normalizeSeriesId(cycleId);
  const idempotencyKey = String(context.idempotencyKey || '').trim();
  const expectedCreatedAt = String(context.expectedCreatedAt || '').trim();
  if (idempotencyKey.length > 256 || expectedCreatedAt.length > 128) {
    throw statusError('Release cycle deletion identity is too long', 400);
  }
  const receiptKey = idempotencyKey
    ? `release-cycle-delete:${crypto.createHash('sha256').update(idempotencyKey).digest('hex')}` : '';
  const db = ensureStorage();
  return db.transaction(() => {
    if (receiptKey) {
      const stored = db.prepare('SELECT value FROM metadata WHERE key=?').get(receiptKey);
      if (stored) {
        const receipt = parseJson(stored.value, null);
        if (!receipt?.response || typeof receipt.response !== 'object' || Array.isArray(receipt.response)) {
          throw statusError('Stored release cycle deletion receipt is invalid', 500);
        }
        if (receipt.id !== id || receipt.expectedCreatedAt !== expectedCreatedAt) {
          throw statusError('Idempotency key is already bound to a different release cycle deletion', 409);
        }
        if (receipt.response.deletionId) return getReleaseCycleDeletion(receipt.response.deletionId);
        return receipt.response;
      }
    }
    assertNoPlatformMaintenance(db);
    const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(id);
    if (cycle && expectedCreatedAt && cycle.created_at !== expectedCreatedAt) {
      throw statusError('Release cycle was replaced after this deletion was prepared', 409);
    }
    const targets = cycle ? db.prepare(`SELECT tasks.id,tasks.created_at FROM tasks
      JOIN task_series_runs run ON run.task_id=tasks.id WHERE run.release_cycle_id=?`).all(id) : [];
    let response = { ok: true, id, deleted: true, status: 'completed', totalTasks: 0,
      deletedTasks: 0, remainingTasks: 0, retainedTasks: 0, historyRetained: false };
    const now = nowIso();
    if (cycle) {
      const existing = db.prepare('SELECT id FROM release_cycle_deletions WHERE cycle_id=? AND cycle_created_at=?')
        .get(id, cycle.created_at);
      if (existing) {
        response = getReleaseCycleDeletion(existing.id);
      } else if (targets.length) {
        const deletionId = eventId('cycle-deletion');
        db.prepare(`INSERT INTO release_cycle_deletions
          (id,cycle_id,cycle_created_at,context_json,next_attempt_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?)`).run(deletionId, id, cycle.created_at,
          JSON.stringify({ actor: context.actor || 'operator', requestId: context.requestId || '' }), now, now, now);
        const insert = db.prepare(`INSERT INTO release_cycle_deletion_tasks(deletion_id,task_id,task_created_at) VALUES (?,?,?)`);
        for (const task of targets) insert.run(deletionId, task.id, task.created_at);
        db.prepare(`UPDATE release_cycles SET status='closed',
          closed_at=CASE WHEN closed_at='' THEN ? ELSE closed_at END, updated_at=? WHERE id=?`).run(now, now, id);
        db.prepare(`UPDATE task_series_schedules SET enabled=0,next_run_at='',next_attempt_at='',updated_at=?
          WHERE release_cycle_id=?`).run(now, id);
        appendAuditEvent({ scope: 'config', entityType: 'release_cycle', entityId: id,
          kind: 'release_cycle.deletion.requested', message: `Deleting release cycle ${id} and its Tasks and artifacts`,
          payload: { deletionId, totalTasks: targets.length }, actor: context.actor || 'operator', requestId: context.requestId || '',
        }, db);
        response = getReleaseCycleDeletion(deletionId);
      } else {
        db.prepare('DELETE FROM release_cycles WHERE id=?').run(id);
        appendAuditEvent({ scope: 'config', entityType: 'release_cycle', entityId: id,
          kind: 'release_cycle.deleted', message: `Deleted release cycle ${id}`,
          payload: response, actor: context.actor || 'operator', requestId: context.requestId || '',
        }, db);
      }
    }
    if (receiptKey) db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)').run(receiptKey,
      JSON.stringify({ id, expectedCreatedAt, response, createdAt: now }));
    return response;
  }).immediate();
}

function getReleaseCycleDeletion(deletionId) {
  const db = ensureStorage();
  const row = db.prepare('SELECT * FROM release_cycle_deletions WHERE id=?').get(deletionId);
  if (!row) return null;
  const counts = db.prepare(`SELECT COUNT(*) AS total,
    SUM(state='pending') AS remaining, SUM(state='deleted') AS deleted, SUM(state='skipped') AS skipped,
    COALESCE(SUM(json_array_length(staged_files_json)),0) AS files
    FROM release_cycle_deletion_tasks WHERE deletion_id=?`).get(row.id);
  const runtime = db.prepare(`SELECT COUNT(*) AS count FROM bridge_cleanup_jobs cleanup
    JOIN release_cycle_deletion_tasks target ON target.task_id=cleanup.task_id AND target.task_created_at=cleanup.task_created_at
    WHERE target.deletion_id=? AND cleanup.status<>'completed'`).get(row.id).count;
  return { ok: true, id: row.cycle_id, deletionId: row.id, status: row.status === 'completed' ? 'completed' : 'deleting',
    state: row.status, deleted: row.status === 'completed', totalTasks: counts.total,
    remainingTasks: Number(counts.remaining || 0), deletedTasks: Number(counts.deleted || 0), skippedTasks: Number(counts.skipped || 0),
    pendingFileCleanup: counts.files, pendingRuntimeCleanup: runtime, lastError: row.last_error,
    nextAttemptAt: row.next_attempt_at, createdAt: row.created_at, completedAt: row.completed_at,
    retainedTasks: 0, historyRetained: false };
}

function releaseCycleDeletionFields(db, cycle) {
  const row = db.prepare(`SELECT id FROM release_cycle_deletions
    WHERE cycle_id=? AND cycle_created_at=? AND status<>'completed'`).get(cycle.id, cycle.created_at);
  return row ? { status: 'deleting', deletion: getReleaseCycleDeletion(row.id) } : {};
}

function assertTaskNotInCycleDeletion(db, taskId) {
  if (db.prepare(`SELECT 1 FROM tasks WHERE id=? AND ${TASK_CYCLE_DELETION_SQL}`).get(taskId)) {
    throw statusError('Task is being deleted with its release cycle', 409);
  }
}

function claimReleaseCycleDeletions(owner) {
  const db = ensureStorage();
  return db.transaction(() => {
    if (platformMaintenanceFromDatabase(db)) return [];
    const now = nowIso();
    const row = db.prepare(`SELECT * FROM release_cycle_deletions WHERE status<>'completed'
      AND next_attempt_at<=? AND (lease_owner='' OR lease_expires_at<?) ORDER BY created_at LIMIT 1`).get(now, now);
    if (!row) return [];
    db.prepare(`UPDATE release_cycle_deletions SET status='processing',lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=?`)
      .run(owner, new Date(Date.now() + 30000).toISOString(), now, row.id);
    return [db.prepare('SELECT * FROM release_cycle_deletions WHERE id=?').get(row.id)];
  }).immediate();
}

async function processReleaseCycleDeletion(job, owner, options = {}) {
  const db = ensureStorage();
  const context = parseJson(job.context_json, {});
  let renewalError = null;
  const renew = () => {
    if (renewalError) throw renewalError;
    const changed = db.prepare(`UPDATE release_cycle_deletions SET lease_expires_at=?,updated_at=?
      WHERE id=? AND status='processing' AND lease_owner=?`)
      .run(new Date(Date.now() + 30000).toISOString(), nowIso(), job.id, owner).changes;
    if (!changed) throw new Error('Release cycle deletion ownership changed');
  };
  const targets = db.prepare('SELECT * FROM release_cycle_deletion_tasks WHERE deletion_id=?').all(job.id);
  const errors = [];
  const renewal = setInterval(() => { try { renew(); } catch (error) { renewalError = error; } }, 5000);
  renewal.unref();
  try {
    renew();
    // Stop all owned work before waiting for any one CLI or archive to finish.
    for (const target of targets) {
      renew();
      const task = db.prepare('SELECT * FROM tasks WHERE id=? AND created_at=?').get(target.task_id, target.task_created_at);
      if (task && task.status !== 'stopping' && (ACTIVE_STATUSES.includes(task.status) || taskRuntimeActivity(db, task.id).active)) {
        requestSessionStop(task.id, { ...context, idempotencyKey: `${job.id}:${task.id}:stop`, expectedTaskCreatedAt: target.task_created_at });
      }
    }
    for (const target of targets) {
      try {
        renew();
        if (target.state === 'pending') {
          const task = getSession(target.task_id);
          if (!task || task.createdAt !== target.task_created_at) {
            db.prepare("UPDATE release_cycle_deletion_tasks SET state=? WHERE deletion_id=? AND task_id=?")
              .run(task ? 'skipped' : 'deleted', job.id, target.task_id);
          } else {
            await options.terminateInteractive?.(target.task_id, target.task_created_at);
            renew();
            const current = getSession(target.task_id);
            if (current && current.createdAt === target.task_created_at && !ACTIVE_STATUSES.includes(current.status)) {
              try {
                const raw = db.prepare('SELECT * FROM tasks WHERE id=?').get(current.id);
                db.transaction(() => {
                  const original = db.prepare('SELECT * FROM tasks WHERE id=? AND created_at=?').get(current.id, target.task_created_at);
                  if (original) recoverTaskDeletionStaging(db, original);
                }).immediate();
                const plans = new Map(db.prepare(`SELECT session_key,source_dir,session_id FROM bridge_cleanup_jobs
                  WHERE task_id=? AND task_created_at=?`).all(current.id, target.task_created_at)
                  .map(row => [row.session_key, { sourceDir: row.source_dir, sessionId: row.session_id }]));
                if (current.persistentSessionKey) plans.set(current.persistentSessionKey, taskBridgeCleanupIdentity(db, raw));
                for (const key of plans.keys()) {
                  if (db.prepare(`SELECT 1 FROM tasks owner WHERE owner.persistent_session_key=? AND NOT EXISTS
                    (SELECT 1 FROM release_cycle_deletion_tasks member WHERE member.deletion_id=?
                     AND member.task_id=owner.id AND member.task_created_at=owner.created_at)`).get(key, job.id)) {
                    throw new Error('Task runtime is still referenced outside this cycle deletion');
                  }
                }
                const taskContext = { taskId: current.id,
                  attemptIds: db.prepare('SELECT id FROM attempts WHERE task_id=?').all(current.id).map(row => row.id) };
                for (const [key, plan] of plans) {
                  const released = await releaseBridgeSessionProcessAndWait(key, {
                    ...plan, includeCliMain: true, includeTaskProcesses: true, taskContext,
                  });
                  if (released.errors.length) throw new Error('Task runtime processes are still stopping');
                  renew();
                }
                await deleteSessionAsync(current.id, { ...context, idempotencyKey: `${job.id}:${current.id}:delete`,
                  expectedTaskCreatedAt: target.task_created_at, checkOwnership: renew });
              } catch (error) { if (error.statusCode !== 409 || ['TASK_SESSION_REFERENCED', 'TASK_FILES_RECOVERY_REQUIRED'].includes(error.code)) throw error; }
            }
          }
        }
        const pending = db.prepare('SELECT staged_files_json FROM release_cycle_deletion_tasks WHERE deletion_id=? AND task_id=?')
          .get(job.id, target.task_id);
        const staged = parseJson(pending.staged_files_json, []);
        await prepareTaskFiles.discard(staged);
        const remaining = staged.filter(file => pathEntryExists(file.tombstone));
        db.prepare('UPDATE release_cycle_deletion_tasks SET staged_files_json=? WHERE deletion_id=? AND task_id=?')
          .run(JSON.stringify(remaining), job.id, target.task_id);
        if (remaining.length) errors.push('Task file cleanup needs retry');
        const cleanup = claimBridgeCleanupJobs(owner, 1, { taskId: target.task_id, taskCreatedAt: target.task_created_at });
        for (const item of cleanup) {
          const result = await processBridgeCleanupJob(item, owner);
          if (!result.ok) errors.push(result.error);
        }
      } catch (error) { errors.push(error.message); }
    }
    renew();
    const progress = getReleaseCycleDeletion(job.id);
    if (!progress.remainingTasks && !progress.pendingFileCleanup && !progress.pendingRuntimeCleanup) {
      db.transaction(() => {
        renew();
        db.prepare('DELETE FROM release_cycles WHERE id=? AND created_at=?').run(job.cycle_id, job.cycle_created_at);
        const now = nowIso();
        appendAuditEvent({ scope: 'config', entityType: 'release_cycle', entityId: job.cycle_id,
          kind: 'release_cycle.deleted', message: `Deleted release cycle ${job.cycle_id}, its Tasks and artifacts`,
          payload: { deletionId: job.id, deletedTasks: progress.deletedTasks, skippedTasks: progress.skippedTasks }, ...context }, db);
        db.prepare(`UPDATE release_cycle_deletions SET status='completed',lease_owner='',lease_expires_at='',
          last_error='',next_attempt_at='',completed_at=?,updated_at=? WHERE id=?`).run(now, now, job.id);
      }).immediate();
    } else {
      db.prepare(`UPDATE release_cycle_deletions SET status=?,lease_owner='',lease_expires_at='',last_error=?,
        next_attempt_at=?,updated_at=? WHERE id=? AND lease_owner=?`)
        .run(errors.length ? 'retry' : 'pending', errors.join('; ').slice(0, 2000),
          new Date(Date.now() + (errors.length ? 5000 : 1000)).toISOString(), nowIso(), job.id, owner);
    }
  } catch (error) {
    db.prepare(`UPDATE release_cycle_deletions SET status='retry',lease_owner='',lease_expires_at='',last_error=?,
      next_attempt_at=?,updated_at=? WHERE id=? AND lease_owner=?`)
      .run(error.message.slice(0, 2000), new Date(Date.now() + 5000).toISOString(), nowIso(), job.id, owner);
  } finally { clearInterval(renewal); }
  return getReleaseCycleDeletion(job.id);
}

function releaseCycleTaskId(scheduleId, scheduledFor) {
  const digest = crypto.createHash('sha256').update(`${scheduleId}:${scheduledFor}`).digest('hex').slice(0, 24);
  return `series-${digest}`;
}

function createReleaseCycleTaskInTransaction(db, cycle, options = {}, context = {}) {
  assertReleaseCycleGeneration(cycle, context);
  const config = parseJson(cycle.config_json, {});
  const template = releaseCycleTaskTemplate({ ...config, project: cycle.project }, cycle.project);
  const scheduledFor = String(options.scheduledFor || nowIso());
  const triggerType = options.triggerType === 'cron' ? 'cron' : 'manual';
  const scheduleId = options.scheduleId ? normalizeSeriesId(options.scheduleId) : null;
  if (scheduleId && db.prepare('SELECT 1 FROM task_series_runs WHERE schedule_id=? AND scheduled_for=?')
    .get(scheduleId, scheduledFor)) {
    const existing = db.prepare(`SELECT t.* FROM task_series_runs r JOIN tasks t ON t.id=r.task_id
      WHERE r.schedule_id=? AND r.scheduled_for=?`).get(scheduleId, scheduledFor);
    return { session: enrichSessionsWithScheduling(db, [rowToSession(existing)])[0], created: false };
  }
  const identity = scheduleId
    ? `${scheduleId}:${scheduledFor}`
    : (context.idempotencyKey || scheduledFor);
  const taskId = canonicalTaskId(options.taskId || releaseCycleTaskId(cycle.id, identity));
  const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify(Object.fromEntries(
    Object.entries(options.taskBody || {}).sort(([left], [right]) => left.localeCompare(right)),
  ))).digest('hex');
  const existingRun = db.prepare('SELECT task_id, release_cycle_id, request_fingerprint FROM task_series_runs WHERE task_id=?').get(taskId);
  if (existingRun) {
    if (existingRun.release_cycle_id !== cycle.id) throw statusError('Task ID already belongs to another release cycle', 409);
    if (existingRun.request_fingerprint && existingRun.request_fingerprint !== requestFingerprint) {
      throw statusError('Task ID is already bound to a different release cycle task request', 409);
    }
    const existingTask = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    const overrides = options.taskBody || {};
    for (const [field, column] of (existingRun.request_fingerprint ? [] : [['name', 'name'], ['objective', 'objective'], ['workingDir', 'working_dir'], ['testType', 'test_type']])) {
      if (overrides[field] != null && String(overrides[field]).trim() !== existingTask[column]) {
        throw statusError('Task ID is already bound to a different release cycle task request', 409);
      }
    }
    return { session: enrichSessionsWithScheduling(db, [rowToSession(existingTask)])[0], created: false };
  }
  if (cycle.status !== 'active') throw statusError('Closed release cycles cannot create new tasks', 409);
  if (cycle.paused_at) throw statusError('Resume the paused release cycle before creating tasks', 409);
  if (options.allowEnqueue === false) return null;
  assertNoPlatformMaintenance(db);
  const dateLabel = scheduledFor.slice(0, 10);
  const taskBody = {
    ...template,
    ...options.taskBody,
    id: taskId,
    name: String(options.taskBody?.name || `${template.name} · ${dateLabel}`).trim(),
    objective: String(options.taskBody?.objective || template.objective).trim(),
    project: cycle.project,
    tags: normalizeTaskTags([...(template.tags || []), `release:${cycle.release_key}`]),
    releaseCycleId: undefined,
  };
  let overlapPolicy = options.overlapPolicy || 'parallel';
  if (triggerType === 'manual' && db.prepare(`SELECT 1 FROM task_series_runs r JOIN tasks t ON t.id=r.task_id
    WHERE r.release_cycle_id=? AND t.test_type=?
      AND (r.trigger_type='cron' OR EXISTS (SELECT 1 FROM task_series_schedules s
        WHERE s.release_cycle_id=r.release_cycle_id AND s.enabled=1 AND s.overlap_policy='queue'))
      AND t.status IN ('queued','running','recovering','stopping','waiting_scheduled') LIMIT 1`)
    .get(cycle.id, normalizeTaskTestType(taskBody.testType))) {
    overlapPolicy = 'queue';
  }
  saveSessionInTransaction(db, taskId, { ...taskBody, status: 'idle' }, { ...context, createOnly: true });
  const session = queueSessionRunInTransaction(
    db, taskId, taskBody.objective,
    options.idempotencyKey || context.idempotencyKey || `series:${scheduleId || cycle.id}:${scheduledFor}`,
    context, 'run', true,
  );
  const runId = eventId('series-run');
  const sequence = Number(db.prepare('SELECT COALESCE(MAX(run_sequence), 0) AS value FROM task_series_runs WHERE release_cycle_id=?')
    .get(cycle.id).value) + 1;
  db.prepare(`INSERT INTO task_series_runs
      (id, release_cycle_id, schedule_id, task_id, scheduled_for, trigger_type, run_sequence, overlap_policy, status, created_at, request_fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?)`)
    .run(runId, cycle.id, scheduleId, taskId, scheduledFor, triggerType, sequence,
      overlapPolicy, nowIso(), requestFingerprint);
  return { session: enrichSessionsWithScheduling(db, [session])[0], created: true, runId };
}

function createReleaseCycleTask(cycleId, data = {}, context = {}, options = {}) {
  const id = normalizeSeriesId(cycleId);
  if (data.scheduleId != null) throw statusError('Only the scheduler can attach a Task to a Cron occurrence', 400);
  const db = ensureStorage();
  return db.transaction(() => {
    const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(id);
    if (!cycle) throw statusError(`Release cycle ${id} not found`, 404);
    const now = nowIso();
    const run = createReleaseCycleTaskInTransaction(db, cycle, {
      ...data, taskBody: data, triggerType: 'manual', scheduledFor: data.scheduledFor || now,
      allowEnqueue: options.allowEnqueue !== false,
    }, context);
    if (!run) return null;
    if (run.created && run.session.testType === normalizeTaskTestType(parseJson(cycle.config_json, {})?.taskTemplate?.testType)) {
      db.prepare('UPDATE release_cycles SET last_immediate_run_at=? WHERE id=?').run(now, id);
      skipSameDayReleaseCycleSchedules(db, id, run.session.id, now, context);
    }
    return run;
  }).immediate();
}

function skipSameDayReleaseCycleSchedules(db, cycleId, taskId, now, context) {
  const schedules = db.prepare('SELECT * FROM task_series_schedules WHERE release_cycle_id=? AND enabled=1').all(cycleId);
  for (const schedule of schedules) {
    if (schedule.next_run_at > now && !sameScheduleDay(schedule.next_run_at, now, schedule.timezone)) continue;
    const nextRunAt = nextCronAt(schedule.cron_expr, now, schedule.timezone, { skipCurrentDay: true });
    db.prepare(`UPDATE task_series_schedules SET next_run_at=?, last_error='', failure_count=0, next_attempt_at='', updated_at=?
      WHERE id=?`).run(nextRunAt, now, schedule.id);
    appendAuditEvent({
      scope: 'runtime', taskId, entityType: 'task_series_schedule', entityId: schedule.id,
      kind: 'task_series_schedule.skipped', message: `Skipped remaining occurrences today after the manual run of ${cycleId}`,
      payload: { releaseCycleId: cycleId, taskId, reason: 'manual_run_same_day', scheduledFor: schedule.next_run_at, nextRunAt },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    }, db);
  }
}

function listReleaseCycleTasks(cycleId, options = {}) {
  return listSessions({ ...options, releaseCycleId: normalizeSeriesId(cycleId), internal: true });
}

function linkTaskToReleaseCycle(taskId, cycleId, options = {}, context = {}) {
  const normalizedTaskId = canonicalTaskId(taskId);
  const normalizedCycleId = normalizeSeriesId(cycleId);
  const db = ensureStorage();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    return linkTaskToReleaseCycleInTransaction(db, normalizedTaskId, normalizedCycleId, options, context);
  }).immediate();
}

function linkTaskToReleaseCycleInTransaction(db, taskId, cycleId, options = {}, context = {}) {
  const normalizedTaskId = canonicalTaskId(taskId);
  const normalizedCycleId = normalizeSeriesId(cycleId);
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(normalizedTaskId);
  const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(normalizedCycleId);
  if (!task) throw statusError(`Session ${normalizedTaskId} not found`, 404);
  if (!cycle) throw statusError(`Release cycle ${normalizedCycleId} not found`, 404);
  const existing = db.prepare('SELECT * FROM task_series_runs WHERE task_id=?').get(normalizedTaskId);
  if (existing) {
    if (existing.release_cycle_id !== normalizedCycleId) throw statusError('Task belongs to a different release cycle', 409);
    return enrichSessionsWithScheduling(db, [rowToSession(task)])[0];
  }
  if (cycle.status !== 'active') throw statusError('Closed release cycles cannot receive new Tasks', 409);
  const sequence = Number(db.prepare('SELECT COALESCE(MAX(run_sequence), 0) AS value FROM task_series_runs WHERE release_cycle_id=?')
    .get(normalizedCycleId).value) + 1;
  db.prepare(`INSERT INTO task_series_runs
    (id, release_cycle_id, task_id, scheduled_for, trigger_type, run_sequence, status, created_at)
    VALUES (?, ?, ?, ?, 'manual', ?, 'created', ?)`)
    .run(eventId('series-run'), normalizedCycleId, normalizedTaskId,
      String(options.scheduledFor || nowIso()), sequence, nowIso());
  appendAuditEvent({
    scope: 'config', taskId: normalizedTaskId, entityType: 'release_cycle', entityId: normalizedCycleId,
    kind: 'release_cycle.task_linked', message: `Linked Task ${normalizedTaskId} to release cycle ${normalizedCycleId}`,
    payload: { taskId: normalizedTaskId, releaseCycleId: normalizedCycleId },
    actor: context.actor || 'operator', requestId: context.requestId || '',
  }, db);
  return enrichSessionsWithScheduling(db, [rowToSession(task)])[0];
}

function dispatchTaskSeriesSchedule(db, scheduleId, now, workerId) {
  if (platformMaintenanceFromDatabase(db)) return null;
  const schedule = db.prepare(`SELECT s.* FROM task_series_schedules s
    JOIN release_cycles c ON c.id=s.release_cycle_id
    WHERE s.id=? AND s.enabled=1 AND c.status='active' AND c.paused_at='' AND s.next_run_at<=?
      AND (s.next_attempt_at='' OR s.next_attempt_at<=?)`).get(scheduleId, now, now);
  if (!schedule) return null;
  const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(schedule.release_cycle_id);
  const scheduledFor = schedule.next_run_at;
  const nextRunAt = nextCronAt(schedule.cron_expr, new Date(now), schedule.timezone);
  const missed = nextCronAt(schedule.cron_expr, new Date(scheduledFor), schedule.timezone) <= now;
  const active = db.prepare(`SELECT 1 FROM task_series_runs r JOIN tasks t ON t.id=r.task_id
    WHERE r.release_cycle_id=? AND t.status IN ('queued','running','recovering','stopping','waiting_scheduled') LIMIT 1`)
    .get(cycle.id);
  const skipReason = missed && schedule.misfire_policy === 'skip'
    ? 'missed_schedule' : (active && schedule.overlap_policy === 'skip' ? 'previous_run_active' : '');
  const run = skipReason ? { created: false, skipped: skipReason } : createReleaseCycleTaskInTransaction(db, cycle, {
    scheduleId: schedule.id,
    scheduledFor,
    triggerType: 'cron',
    overlapPolicy: schedule.overlap_policy,
  }, { actor: `series-scheduler:${workerId}` });
  db.prepare(`UPDATE task_series_schedules SET next_run_at=?, last_run_at=?, updated_at=?,
    last_error='', failure_count=0, next_attempt_at='' WHERE id=?`)
    .run(nextRunAt, skipReason ? schedule.last_run_at : scheduledFor, now, schedule.id);
  if (skipReason) appendAuditEvent({
    scope: 'runtime', entityType: 'task_series_schedule', entityId: schedule.id,
    kind: 'task_series_schedule.skipped', message: `Skipped schedule ${schedule.id}: ${skipReason}`,
    payload: { scheduledFor, reason: skipReason, nextRunAt }, actor: `series-scheduler:${workerId}`,
  }, db);
  return { scheduleId: schedule.id, ...run };
}

function repairCronDaySchedules(db) {
  const key = 'cron_day_semantics_v2';
  if (db.prepare('SELECT 1 FROM metadata WHERE key=?').get(key)) return;
  const now = nowIso(), { cronMatchesAt } = require('./task-series');
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM metadata WHERE key=?').get(key) || platformMaintenanceFromDatabase(db)) return;
    const rows = db.prepare(`SELECT s.*,c.last_immediate_run_at FROM task_series_schedules s
      JOIN release_cycles c ON c.id=s.release_cycle_id WHERE s.enabled=1 AND c.status='active'`).all();
    for (const schedule of rows) {
      try {
        if (!cronDaySemanticsChanged(schedule.cron_expr)) continue;
        if (schedule.next_run_at <= now && cronMatchesAt(schedule.cron_expr, schedule.next_run_at, schedule.timezone)) continue;
        const nextRunAt = nextReleaseCycleScheduleAt(schedule, schedule, now);
        if (nextRunAt === schedule.next_run_at) continue;
        db.prepare('UPDATE task_series_schedules SET next_run_at=?,updated_at=? WHERE id=?').run(nextRunAt, now, schedule.id);
        appendAuditEvent({ scope: 'runtime', entityType: 'task_series_schedule', entityId: schedule.id,
          kind: 'task_series_schedule.cron_repaired', message: 'Recalculated schedule after correcting Cron day semantics',
          actor: 'migration', payload: { previous: schedule.next_run_at, nextRunAt } }, db);
      } catch (error) {
        appendAuditEvent({ scope: 'runtime', entityType: 'task_series_schedule', entityId: schedule.id,
          kind: 'task_series_schedule.cron_repair_failed', level: 'error', message: error.message, actor: 'migration' }, db);
      }
    }
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)').run(key, now);
  }).immediate();
}

function claimDueTaskSeriesSchedules(workerId, limit = 10) {
  const db = ensureStorage();
  if (platformMaintenanceFromDatabase(db)) return [];
  repairCronDaySchedules(db);
  const now = nowIso();
  const due = db.prepare(`SELECT s.id FROM task_series_schedules s
      JOIN release_cycles c ON c.id=s.release_cycle_id
      WHERE s.enabled=1 AND s.next_run_at<=? AND c.status='active' AND c.paused_at=''
        AND (s.next_attempt_at='' OR s.next_attempt_at<=?)
      ORDER BY s.next_run_at LIMIT ?`).all(now, now, Math.max(1, Math.min(50, Number(limit || 10))));
  const result = [];
  for (const candidate of due) {
    try {
      const dispatched = db.transaction(() => dispatchTaskSeriesSchedule(db, candidate.id, now, workerId)).immediate();
      if (dispatched) result.push(dispatched);
    } catch (error) {
      // One invalid plan must not roll back other plans or restart active Turns.
      db.transaction(() => {
        const schedule = db.prepare('SELECT * FROM task_series_schedules WHERE id=?').get(candidate.id);
        if (!schedule) return;
        const failures = Number(schedule.failure_count || 0) + 1;
        const retryAt = new Date(Date.now() + Math.min(300000, 30000 * 2 ** Math.min(failures - 1, 4))).toISOString();
        db.prepare(`UPDATE task_series_schedules SET last_error=?, failure_count=?, next_attempt_at=?, updated_at=? WHERE id=?`)
          .run(String(error.message), failures, retryAt, nowIso(), candidate.id);
        appendAuditEvent({ scope: 'runtime', entityType: 'task_series_schedule', entityId: candidate.id,
          kind: 'task_series_schedule.failed', level: 'error', message: `Schedule ${candidate.id} failed: ${error.message}`,
          payload: { retryAt, failures }, actor: `series-scheduler:${workerId}` }, db);
      }).immediate();
      result.push({ scheduleId: candidate.id, created: false, error: error.message });
    }
  }
  return result;
}

function sessionStats() {
  const counts = Object.fromEntries(ensureStorage().prepare('SELECT status, COUNT(*) AS count FROM tasks GROUP BY status')
    .all().map((row) => [row.status, Number(row.count)]));
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const count = (...statuses) => statuses.reduce((sum, status) => sum + Number(counts[status] || 0), 0);
  return {
    sessions: total,
    currentSessions: total - count('completed'),
    activeSessions: count(...ACTIVE_STATUSES),
    completedSessions: count('completed'),
    recoverableSessions: count('failed', 'interrupted', 'stopped'),
    reviewSessions: count('waiting_review', 'waiting_input'),
  };
}

function countExecutingSessions() {
  return Number(ensureStorage().prepare(`
    SELECT COUNT(*) AS count FROM tasks WHERE status IN ('running','recovering','stopping')
  `).get().count);
}

function checkStateInvariants() {
  const db = ensureStorage();
  const scalar = (sql) => Number(db.prepare(sql).get().count);
  const violations = {
    activeTasksWithoutSingleRunningAttempt: scalar(`
      SELECT COUNT(*) AS count FROM tasks t
      WHERE (
        t.status IN ('running','recovering')
        OR (t.status='stopping' AND t.lease_owner IS NOT NULL AND t.lease_owner<>'')
      )
        AND (SELECT COUNT(*) FROM attempts a WHERE a.task_id=t.id AND a.status='running') <> 1
        AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='${INTERACTIVE_CLI_KEY_PREFIX}' || t.id
          AND json_extract(m.value,'$.owner')=t.lease_owner
          AND json_extract(m.value,'$.taskCreatedAt')=t.created_at
          AND json_extract(m.value,'$.sessionKey')=t.persistent_session_key
          AND json_extract(m.value,'$.state')='running')
    `),
    activeTasksWithoutLease: scalar(`
      SELECT COUNT(*) AS count FROM tasks
      WHERE status IN ('running','recovering')
        AND (lease_owner IS NULL OR lease_owner='' OR lease_expires_at IS NULL OR lease_expires_at='')
    `),
    orphanRunningAttempts: scalar(`
      SELECT COUNT(*) AS count FROM attempts a
      JOIN tasks t ON t.id=a.task_id
      WHERE a.status='running'
        AND (t.status NOT IN ('running','recovering','stopping') OR t.lease_owner<>a.worker_id)
    `),
    activeProcessIdentityMismatches: scalar(`
      SELECT COUNT(*) AS count FROM tasks t
      WHERE t.current_pid IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM attempts a
          WHERE a.task_id=t.id AND a.status='running'
            AND a.pid=t.current_pid
            AND a.pid_start_ticks=t.current_pid_start_ticks
            AND a.process_group_id=t.current_process_group_id
            AND a.pid_start_ticks<>''
        )
    `),
    unexpectedTaskLeases: scalar(`
      SELECT COUNT(*) AS count FROM tasks t
      WHERE t.status NOT IN ('running','recovering','stopping')
        AND (
          (t.lease_owner IS NOT NULL AND t.lease_owner<>'')
          OR (t.lease_expires_at IS NOT NULL AND t.lease_expires_at<>'')
        )
        AND NOT (
          t.status='queued'
          AND EXISTS (
            SELECT 1 FROM commands c
            WHERE c.task_id=t.id AND c.status='processing' AND c.worker_id=t.lease_owner
          )
        )
    `),
    completedTasksWithActiveCommands: scalar(`
      SELECT COUNT(*) AS count FROM tasks t
      WHERE t.status='completed'
        AND EXISTS (
          SELECT 1 FROM commands c
          WHERE c.task_id=t.id AND c.status IN ('pending','processing')
        )
    `),
    completedTasksWithActiveSchedules: scalar(`
      SELECT COUNT(*) AS count FROM tasks t
      WHERE t.status='completed'
        AND EXISTS (
          SELECT 1 FROM scheduled_jobs j
          WHERE j.task_id=t.id AND j.status IN ('pending','leased','dispatched')
        )
    `),
    completedTasksWithActiveExternalAttempts: scalar(`
      SELECT COUNT(*) AS count FROM tasks t
      WHERE t.status='completed'
        AND EXISTS (
          SELECT 1 FROM external_attempts e
          WHERE e.task_id=t.id AND e.status='running'
        )
    `),
    waitingExternalWithoutSchedule: scalar(`
      SELECT COUNT(*) AS count FROM external_attempts e
      JOIN tasks t ON t.id=e.task_id
      WHERE t.status='waiting_scheduled' AND e.status='running'
        AND NOT EXISTS (
          SELECT 1 FROM scheduled_jobs j
          WHERE j.external_attempt_id=e.id AND j.generation=e.generation
            AND j.status IN ('pending','leased','dispatched')
        )
    `),
    emptyWaitingScheduledTasks: scalar(`
      SELECT COUNT(*) AS count FROM tasks t
      WHERE t.status='waiting_scheduled'
        AND NOT EXISTS (SELECT 1 FROM external_attempts e WHERE e.task_id=t.id AND e.status='running')
        AND NOT EXISTS (
          SELECT 1 FROM scheduled_jobs j
          WHERE j.task_id=t.id AND j.status IN ('pending','leased','dispatched')
        )
    `),
    archivedExternalAttemptsWithoutEvidence: scalar(`
      SELECT COUNT(*) AS count FROM external_attempts
      WHERE archive_status='archived'
        AND (archived_log_path='' OR archived_log_bytes IS NULL
          OR archived_log_sha256 NOT GLOB '[0-9a-f][0-9a-f]*'
          OR archived_log_sha256 GLOB '*[^0-9a-f]*'
          OR LENGTH(archived_log_sha256)<>64 OR archived_at='')
    `),
    unexpectedExternalArchiveLeases: scalar(`
      SELECT COUNT(*) AS count FROM external_attempts
      WHERE archive_status<>'archiving'
        AND (archive_lease_owner<>'' OR archive_lease_expires_at<>'')
    `),
    verifiedExternalArchivesWithoutVerificationEvidence: scalar(`
      SELECT COUNT(*) AS count FROM external_attempts
      WHERE archive_verify_status='verified'
        AND (archive_status<>'archived' OR archive_verified_at='' OR archive_verify_next_at='')
    `),
    unexpectedExternalArchiveVerificationLeases: scalar(`
      SELECT COUNT(*) AS count FROM external_attempts
      WHERE archive_verify_status<>'verifying'
        AND (archive_verify_lease_owner<>'' OR archive_verify_lease_expires_at<>'')
    `),
  };
  return {
    ok: Object.values(violations).every((count) => count === 0),
    violations,
    checkedAt: nowIso(),
  };
}

function listActiveProcessIdentities() {
  return ensureStorage().prepare(`
    SELECT
      t.id AS task_id,
      t.current_pid,
      t.current_pid_start_ticks,
      t.current_process_group_id,
      t.lease_owner,
      t.updated_at,
      a.id AS attempt_id
    FROM tasks t
    LEFT JOIN attempts a
      ON a.task_id=t.id AND a.status='running' AND a.pid=t.current_pid
    WHERE t.status IN ('running','recovering','stopping')
      AND t.current_pid IS NOT NULL
    ORDER BY t.updated_at, t.id
  `).all().map((row) => ({
    taskId: row.task_id,
    attemptId: row.attempt_id || '',
    workerId: row.lease_owner || '',
    pid: row.current_pid,
    pidStartTicks: row.current_pid_start_ticks || '',
    processGroupId: row.current_process_group_id,
    updatedAt: row.updated_at,
  }));
}

function getSession(id) {
  const db = ensureStorage();
  const session = rowToSession(db.prepare('SELECT * FROM tasks WHERE id = ?').get(safeId(id)));
  return session ? enrichSessionsWithScheduling(db, [session])[0] : null;
}

async function getTaskTestProgress(id, options = {}) {
  const progress = await getTasksTestProgress([id], options);
  return progress[safeId(id)] || null;
}

async function getTasksTestProgress(ids, { timeoutMs = 0 } = {}) {
  const taskIds = [...new Set((ids || []).map(value => safeId(value)))];
  if (!taskIds.length) return {};
  const db = ensureStorage();
  const placeholders = taskIds.map(() => '?').join(',');
  const existingTaskIds = db.prepare(`SELECT id FROM tasks WHERE id IN (${placeholders})`)
    .all(...taskIds).map(row => row.id);
  if (!existingTaskIds.length) return {};
  const refresh = refreshTaskTestProgress(db, existingTaskIds);
  let progress;
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
    let timeout;
    try {
      progress = await Promise.race([
        refresh,
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(null), Number(timeoutMs));
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  } else {
    progress = await refresh;
  }
  if (!progress) progress = taskTestProgressByTask(db, existingTaskIds);
  return Object.fromEntries(existingTaskIds.map(taskId => [
    taskId,
    progress.get(taskId) || emptyTaskTestProgress(),
  ]));
}

function saveSessionInTransaction(db, id, data, context = {}) {
  const normalizedId = canonicalTaskId(id);
  const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(normalizedId);
  if (!existing && context.updateOnly) throw statusError(`Session ${normalizedId} not found`, 404);
  if (existing) taskDeletionState.assertIdle(db, existing);
  taskFileCleanup.assertPathsAvailable(db, [data.workingDir]);
  if (existing) assertExpectedTaskGeneration(existing, context);
  if (existing && context.createOnly) throw statusError(`Session ${normalizedId} already exists`, 409);
  if (existing) assertTaskNotInCycleDeletion(db, normalizedId);
  const workspaceMode = normalizeWorkspaceMode(data.workspaceMode ?? existing?.workspace_mode);
  validateTaskBody({ ...data, id: normalizedId }, { creating: !existing, requireId: true });
  if (existing && data.testType != null
    && normalizeTaskTestType(data.testType) !== normalizeTaskTestType(existing.test_type)
    && db.prepare('SELECT 1 FROM step_runs WHERE task_id=? LIMIT 1').get(normalizedId)) {
    throw statusError('testType cannot change after the Task has test results', 409);
  }
  if (existing && data.testType != null && normalizeTaskTestType(data.testType) !== normalizeTaskTestType(existing.test_type)
    && db.prepare('SELECT 1 FROM task_feature_workflows WHERE task_id=?').get(normalizedId)) {
    throw statusError('testType cannot change after the Feature workflow is registered', 409);
  }
  if (existing?.status === 'completed') throw statusError('Completed sessions are immutable history records', 409);
  if (existing && ACTIVE_STATUSES.includes(existing.status)) throw statusError('Active sessions cannot be edited', 409);
  if (existing && workspaceMode !== existing.workspace_mode) {
    throw statusError('Create a new Task to change its workspace mode', 409);
  }
  if (!existing && data.releaseCycleId) {
    const cycle = db.prepare('SELECT status, paused_at FROM release_cycles WHERE id=?').get(normalizeSeriesId(data.releaseCycleId));
    if (!cycle) throw statusError('Release cycle not found', 404);
    if (cycle.status !== 'active') throw statusError('Closed release cycles cannot receive new Tasks', 409);
    if (cycle.paused_at) throw statusError('Resume the paused release cycle before creating tasks', 409);
  }
  const sessionPaths = workspaceMode === 'session-clone'
    ? prepareTaskSessionWorkspace(normalizedId)
    : null;
  const sharedWorkspace = workspaceMode === 'shared'
    ? prepareSharedTaskWorkingDir(normalizedId, data.workingDir ?? existing?.working_dir ?? '.', existing) : null;
  const effectiveWorkingDir = workspaceMode === 'session-clone'
    ? sessionPaths.root
    : sharedWorkspace.workingDir;
  validateTaskBody({ ...data, id: normalizedId, workingDir: effectiveWorkingDir, workspaceMode }, { creating: !existing, requireId: true });
  const now = nowIso();
  const sourceRoot = workspaceMode === 'session-clone'
    ? (existing?.source_root || sessionPaths.source)
    : '';
  const sessionRoot = workspaceMode === 'session-clone'
    ? (existing?.session_root || sessionPaths.root)
    : sharedWorkspace.sessionRoot;
  const archiveMode = normalizeArchiveMode(undefined, workspaceMode);
  const archiveState = normalizeArchiveState(existing?.archive_state, workspaceMode);
  if (existing) {
    resolveWorkingDir(effectiveWorkingDir);
    db.prepare(`
      UPDATE tasks SET
        name = ?, objective = ?, working_dir = ?, notes = ?, project = ?, tags_json = ?, test_type = ?, enabled = ?,
        auto_resume = ?, max_retries = ?, workspace_mode = ?, session_root = ?, source_root = ?,
        source_mode = ?, source_commit = ?, source_manifest_hash = ?, archive_mode = ?, archive_state = ?,
        version = version + 1, updated_at = ?
      WHERE id = ?
    `).run(
      String(data.name ?? existing.name).trim(),
      String(data.objective ?? existing.objective).trim(),
      effectiveWorkingDir,
      String(data.notes ?? existing.notes).trim(),
      normalizeTaskProject(data.project ?? existing.project),
      JSON.stringify(normalizeTaskTags(data.tags ?? parseJson(existing.tags_json, []))),
      normalizeTaskTestType(data.testType ?? existing.test_type),
      (data.enabled ?? Boolean(existing.enabled)) ? 1 : 0,
      (data.autoResume ?? Boolean(existing.auto_resume)) ? 1 : 0,
      Math.min(MAX_TASK_RETRIES, Math.max(0, Number(data.maxRetries ?? existing.max_retries ?? 2))),
      workspaceMode, sessionRoot, sourceRoot,
      String(data.sourceMode ?? existing.source_mode ?? (workspaceMode === 'session-clone' ? 'session-clone' : 'shared-repo')),
      String(data.sourceCommit ?? existing.source_commit ?? ''),
      String(data.sourceManifestHash ?? existing.source_manifest_hash ?? ''),
      archiveMode, archiveState,
      now,
      normalizedId,
    );
  } else {
    const status = normalizeLegacyStatus(data.status || 'idle');
    if (!['idle', 'completed'].includes(status)) throw statusError('New sessions must start in idle state', 400);
    resolveWorkingDir(effectiveWorkingDir);
    const identity = allocateTaskIdentity(db, normalizedId);
    db.prepare(`
      INSERT INTO tasks (
        id, name, objective, working_dir, notes, project, tags_json, test_type, enabled, status, summary,
        last_run_at, last_finished_at, archived_at, run_count, current_pid,
        persistent_session_key, auto_resume, max_retries, retry_count, recovery_count,
        last_brief, last_error, recovery_state, workspace_mode, session_root, source_root,
        source_mode, source_commit, source_manifest_hash, archive_mode, archive_state,
        created_at, updated_at, generation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      normalizedId, String(data.name || normalizedId).trim(), String(data.objective || '').trim(),
      effectiveWorkingDir, String(data.notes || '').trim(),
      normalizeTaskProject(data.project), JSON.stringify(normalizeTaskTags(data.tags)),
      normalizeTaskTestType(data.testType),
      data.enabled === false ? 0 : 1,
      status, String(data.summary || ''), String(data.lastRunAt || ''), String(data.lastFinishedAt || ''),
      status === 'completed' ? String(data.archivedAt || data.lastFinishedAt || now) : '', Number(data.runCount || 0),
      String(data.persistentSessionKey || data.bridgeSessionKey || ''), data.autoResume === false ? 0 : 1,
      Math.min(MAX_TASK_RETRIES, Math.max(0, Number(data.maxRetries ?? 2))), Number(data.retryCount || 0),
      Number(data.recoveryCount || 0), String(data.lastBrief || ''),
      String(data.lastError || ''), status === 'completed' ? 'archived' : String(data.recoveryState || status),
      workspaceMode, sessionRoot, sourceRoot,
      String(data.sourceMode || (workspaceMode === 'session-clone' ? 'session-clone' : 'shared-repo')),
      String(data.sourceCommit || ''), String(data.sourceManifestHash || ''), archiveMode, archiveState,
      identity.createdAt, now, identity.generationId,
    );
  }
  appendAuditEvent({
    scope: 'config', taskId: normalizedId, entityType: 'session', entityId: normalizedId,
    kind: existing ? 'session.updated' : 'session.created',
    message: `${existing ? 'Updated' : 'Created'} session ${normalizedId}`,
    payload: {
      id: normalizedId,
      ...(data.name != null ? { name: data.name } : {}),
      ...(data.objective != null ? { objective: data.objective } : {}),
      ...(data.workingDir != null ? { workingDir: data.workingDir } : {}),
      ...(data.workspaceMode != null ? { workspaceMode } : {}),
      ...(data.sourceMode != null ? { sourceMode: data.sourceMode } : {}),
      ...(data.notes != null ? { notes: data.notes } : {}),
      ...(data.project != null ? { project: normalizeTaskProject(data.project) } : {}),
      ...(data.tags != null ? { tags: normalizeTaskTags(data.tags) } : {}),
      ...(data.testType != null ? { testType: normalizeTaskTestType(data.testType) } : {}),
      ...(data.enabled != null ? { enabled: data.enabled } : {}),
      ...(data.autoResume != null ? { autoResume: data.autoResume } : {}),
      ...(data.maxRetries != null ? { maxRetries: data.maxRetries } : {}),
    },
    actor: context.actor || 'operator', requestId: context.requestId || '',
  }, db);
  if (data.releaseCycleId) {
    return linkTaskToReleaseCycleInTransaction(db, normalizedId, data.releaseCycleId, {}, context);
  }
  return rowToSession(db.prepare('SELECT * FROM tasks WHERE id=?').get(normalizedId));
}

function saveSession(id, data, context = {}) {
  const db = ensureStorage();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    return saveSessionInTransaction(db, id, data, context);
  }).immediate();
}

function updateTaskSourceMetadata(taskId, data = {}, context = {}) {
  const db = ensureStorage();
  const normalizedId = canonicalTaskId(taskId);
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(normalizedId);
    if (!task) throw statusError(`Session ${normalizedId} not found`, 404);
    taskDeletionState.assertIdle(db, task);
    if (task.status === 'completed') throw statusError('Completed sessions are immutable history records', 409);
    if (task.workspace_mode !== 'session-clone') {
      throw statusError('Source metadata is only available for session-clone tasks', 409);
    }
    const paths = taskSessionPaths(normalizedId);
    const sourceRoot = path.resolve(String(data.sourceRoot || paths.source));
    if (sourceRoot !== path.resolve(paths.source)) {
      throw statusError('Source root must be the Task session source directory', 409);
    }
    const source = readSourceManifest(normalizedId);
    const sourceCommit = String(data.sourceCommit || source.manifest.commit).trim();
    const sourceManifestHash = String(data.sourceManifestHash || source.hash).trim();
    if (sourceCommit !== source.manifest.commit || sourceManifestHash !== source.hash) {
      throw statusError('Source metadata does not match the Session source manifest', 409);
    }
    if (task.source_commit && task.source_commit !== sourceCommit) {
      throw statusError('The frozen Task source commit cannot change', 409);
    }
    if (sourceCommit && !/^[0-9a-f]{40,64}$/i.test(sourceCommit)) {
      throw statusError('Source commit must be a Git SHA', 400);
    }
    if (sourceManifestHash && !/^[0-9a-f]{64}$/i.test(sourceManifestHash)) {
      throw statusError('Source manifest hash must be SHA-256', 400);
    }
    const sourceMode = String(data.sourceMode || 'session-clone').trim() || 'session-clone';
    if (sourceMode !== 'session-clone') throw statusError('Source mode must be session-clone', 400);
    const archiveState = normalizeArchiveState(data.archiveState || 'active', 'session-clone');
    if (!['active', 'pending'].includes(archiveState)) throw statusError('Archive state is set by platform verification', 409);
    db.prepare(`
      UPDATE tasks SET source_root=?, source_mode=?, source_commit=?, source_manifest_hash=?,
        archive_state=?, version=version+1, updated_at=? WHERE id=?
    `).run(sourceRoot, sourceMode, sourceCommit, sourceManifestHash, archiveState, nowIso(), normalizedId);
    insertSessionWorklog(db, normalizedId, {
      kind: 'task.source.updated',
      message: `Updated frozen source metadata for ${normalizedId}`,
      payload: { sourceRoot, sourceMode, sourceCommit, sourceManifestHash, archiveState },
      actor: context.actor || 'release-pipeline', requestId: context.requestId || '',
    });
    appendAuditEvent({
      scope: 'execution', taskId: normalizedId, entityType: 'task-source', entityId: normalizedId,
      kind: 'task.source.updated', message: `Updated source metadata for ${normalizedId}`,
      payload: { sourceRoot, sourceMode, sourceCommit, sourceManifestHash, archiveState },
      actor: context.actor || 'release-pipeline', requestId: context.requestId || '',
    }, db);
    return rowToSession(db.prepare('SELECT * FROM tasks WHERE id=?').get(normalizedId));
  }).immediate();
}

async function sealPendingSessionWorkspace(taskId = '', context = {}) {
  const db = ensureStorage();
  if (platformMaintenanceFromDatabase(db)) return;
  const task = db.prepare(`SELECT * FROM tasks WHERE workspace_mode='session-clone'
    AND archive_state='pending' AND status='waiting_review' AND source_commit<>''
    AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='${INTERACTIVE_CLI_KEY_PREFIX}' || tasks.id)
    AND NOT EXISTS (SELECT 1 FROM skill_report_artifact_jobs j WHERE j.task_id=tasks.id
    AND j.status IN ('pending','processing','retry')) AND (?='' OR id=?)
    AND (?='' OR created_at=?) LIMIT 1`).get(taskId, taskId,
    context.expectedTaskCreatedAt || '', context.expectedTaskCreatedAt || '');
  if (!task || trackingCounts(db, task.id).external || taskRuntimeActivity(db, task.id).active) return;
  try {
    const inventory = await inventorySessionWorkspace(task.id);
    if (inventory.sourceCommit !== task.source_commit || inventory.sourceManifestHash !== task.source_manifest_hash) {
      throw new Error('Source archive differs from the frozen Task source');
    }
    db.transaction(() => {
      const current = db.prepare('SELECT * FROM tasks WHERE id=? AND created_at=?').get(task.id, task.created_at);
      if (!current || current.version !== task.version || current.status !== 'waiting_review' || trackingCounts(db, task.id).scheduled
        || trackingCounts(db, task.id).external || taskRuntimeActivity(db, task.id).active
        || db.prepare('SELECT 1 FROM metadata WHERE key=?').get(INTERACTIVE_CLI_KEY_PREFIX + task.id)
        || platformMaintenanceFromDatabase(db)) return;
      const inventoryHash = sealSessionWorkspace(task.id, inventory);
      db.prepare("UPDATE tasks SET archive_state='archived', version=version+1, updated_at=? WHERE id=?")
        .run(nowIso(), task.id);
      insertSessionWorklog(db, task.id, { kind: 'task.workspace.archived', message: 'Session files sealed in place',
        payload: { files: inventory.entries.filter(e => e.kind === 'file').length, inventoryHash, copiedBytes: 0 } });
    }).immediate();
  } catch (error) {
    db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM tasks WHERE id=? AND created_at=?').get(task.id, task.created_at)) return;
      db.prepare("UPDATE tasks SET archive_state='failed', version=version+1 WHERE id=? AND created_at=? AND archive_state='pending'")
        .run(task.id, task.created_at);
      insertSessionWorklog(db, task.id, {
        kind: 'task.workspace.archive_failed', level: 'warn', message: `Session archive: ${error.message}` });
    }).immediate();
  }
}

function listTaskSourceFiles(taskId) {
  const task = getSession(taskId);
  if (!task) return null;
  const manifestPath = path.join(task.sessionRoot, 'archive-manifest.json');
  if (task.workspaceMode !== 'session-clone' || !fs.existsSync(manifestPath)) return { files: [], archiveState: task.archiveState };
  const raw = fs.readFileSync(manifestPath);
  const evidence = ensureStorage().prepare(`SELECT payload_json FROM worklog_events
    WHERE task_id=? AND kind='task.workspace.archived' ORDER BY sequence DESC LIMIT 1`).get(task.id);
  if (hashBuffer(raw) !== parseJson(evidence?.payload_json, {})?.inventoryHash) {
    throw statusError('Session archive inventory failed integrity verification', 409);
  }
  const inventory = JSON.parse(raw);
  return { taskId: task.id, commit: inventory.sourceCommit, archiveState: task.archiveState,
    files: inventory.entries.filter(e => e.kind === 'file' && e.path.startsWith('source/premium_robot/')
      && !e.path.startsWith('source/premium_robot/.git/')).map(e => ({ path: e.path.slice('source/premium_robot/'.length),
      bytes: e.bytes, sha256: e.sha256 })) };
}

async function openTaskSourceFile(taskId, relativePath) {
  const files = listTaskSourceFiles(taskId);
  const entry = files?.files.find(e => e.path === relativePath);
  if (!entry) return null;
  const source = inPlaceArtifactPath(ensureStorage(), taskId, path.join(taskSessionPaths(taskId).source, relativePath));
  const opened = await openDigestedRegularFile(source);
  if (opened.bytes !== entry.bytes || opened.sha256 !== entry.sha256) {
    await opened.handle.close();
    throw statusError('Source file failed archive integrity verification', 409);
  }
  return { fileHandle: opened.handle, fileName: path.basename(relativePath), bytes: opened.bytes, mediaType: 'text/plain; charset=utf-8' };
}

function updateSession(session, expectedWorkerId = '') {
  const db = ensureStorage();
  const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(safeId(session.id));
  if (!existing) throw statusError(`Session ${session.id} not found`, 404);
  const merged = { ...rowToSession(existing), ...session };
  const now = nowIso();
  const changed = db.prepare(`
    UPDATE tasks SET
      name=@name, objective=@objective, working_dir=@workingDir, notes=@notes,
      project=@project, tags_json=@tagsJson, test_type=@testType, enabled=@enabled,
      status=@status, summary=@summary, last_run_at=@lastRunAt, last_finished_at=@lastFinishedAt,
      archived_at=@archivedAt, run_count=@runCount, current_pid=@currentPid,
      current_pid_start_ticks=@currentPidStartTicks, current_process_group_id=@currentProcessGroupId,
      persistent_session_key=@persistentSessionKey, auto_resume=@autoResume, max_retries=@maxRetries,
      retry_count=@retryCount, recovery_count=@recoveryCount, last_brief=@lastBrief, last_error=@lastError,
      recovery_state=@recoveryState, skill_snapshot_id=@skillSnapshotId,
      workspace_mode=@workspaceMode, session_root=@sessionRoot, source_root=@sourceRoot,
      source_mode=@sourceMode, source_commit=@sourceCommit, source_manifest_hash=@sourceManifestHash,
      archive_mode=@archiveMode, archive_state=@archiveState,
      lease_owner=@leaseOwner, lease_expires_at=@leaseExpiresAt,
      cancel_requested=@cancelRequested, version=version+1, updated_at=@updatedAt
    WHERE id=@id
      AND (@expectedWorkerId = '' OR (
        lease_owner=@expectedWorkerId
        AND status IN ('running','recovering')
        AND cancel_requested=0
      ))
  `).run({
    ...merged,
    id: safeId(merged.id),
    enabled: merged.enabled === false ? 0 : 1,
    autoResume: merged.autoResume === false ? 0 : 1,
    cancelRequested: merged.cancelRequested ? 1 : 0,
    currentPid: merged.currentPid || null,
    currentPidStartTicks: merged.currentPid ? String(merged.currentPidStartTicks || '') : '',
    currentProcessGroupId: merged.currentPid ? (merged.currentProcessGroupId || null) : null,
    project: normalizeTaskProject(merged.project),
    tagsJson: JSON.stringify(normalizeTaskTags(merged.tags)),
    testType: normalizeTaskTestType(merged.testType),
    leaseOwner: merged.leaseOwner || null,
    leaseExpiresAt: merged.leaseExpiresAt || null,
    persistentSessionKey: merged.persistentSessionKey || merged.bridgeSessionKey || '',
    maxRetries: Math.min(MAX_TASK_RETRIES, Math.max(0, Number(merged.maxRetries || 0))),
    recoveryCount: Math.max(0, Number(merged.recoveryCount || 0)),
    skillSnapshotId: merged.skillSnapshotId || null,
    workspaceMode: normalizeWorkspaceMode(merged.workspaceMode),
    sessionRoot: merged.sessionRoot || '',
    sourceRoot: merged.sourceRoot || '',
    sourceMode: merged.sourceMode || '',
    sourceCommit: merged.sourceCommit || '',
    sourceManifestHash: merged.sourceManifestHash || '',
    archiveMode: normalizeArchiveMode(merged.archiveMode, merged.workspaceMode),
    archiveState: normalizeArchiveState(merged.archiveState, merged.workspaceMode),
    expectedWorkerId: String(expectedWorkerId || ''),
    updatedAt: now,
  });
  if (changed.changes !== 1) {
    throw statusError(`Session ${merged.id} lease or state changed before the worker update`, 409);
  }
  return getSession(merged.id);
}

function assertInteractiveCliReleased(db, taskId) {
  if (db.prepare('SELECT 1 FROM metadata WHERE key=?').get(INTERACTIVE_CLI_KEY_PREFIX + taskId)) {
    throw statusError('End the interactive Codex CLI and wait for runtime cleanup before changing this Task', 409);
  }
}

const taskDeletionsInFlight = new Map();

function deleteSessionAsync(id, context = {}) {
  const taskId = safeId(id), key = context.idempotencyKey || '';
  const previous = taskDeletionsInFlight.get(taskId);
  if (previous) {
    if (previous.key === key && previous.createdAt === (context.expectedTaskCreatedAt || '')) return previous.promise;
    return Promise.reject(statusError('Task deletion is already in progress', 409));
  }
  const promise = prepareAndDeleteSession(taskId, context).finally(() => {
    if (taskDeletionsInFlight.get(taskId)?.promise === promise) taskDeletionsInFlight.delete(taskId);
  });
  taskDeletionsInFlight.set(taskId, { key, createdAt: context.expectedTaskCreatedAt || '', promise });
  return promise;
}

async function prepareAndDeleteSession(taskId, context) {
  const db = ensureStorage(), identity = sessionOperationIdentity('delete', taskId, context);
  const receipt = readSessionOperationReceipt(db, identity);
  if (receipt) return Boolean(receipt.ok);
  const owner = crypto.randomUUID(), leaseKey = taskDeletionState.PREFIX + taskId;
  const task = db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const current = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!current) return null;
    assertExpectedTaskGeneration(current, identity);
    assertTaskMediaCleanupIdle(db, current);
    assertInteractiveCliReleased(db, taskId);
    if (ACTIVE_STATUSES.includes(current.status) || taskRuntimeActivity(db, taskId).active) throw statusError('Stop the active Task before deleting it', 409);
    if (db.prepare("SELECT 1 FROM external_attempts WHERE task_id=? AND (archive_status='archiving' OR archive_verify_status='verifying')").get(taskId)
      || db.prepare("SELECT 1 FROM skill_report_artifact_jobs WHERE task_id=? AND status='processing'").get(taskId)) throw statusError('Task artifact archival is in progress', 409);
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(leaseKey, JSON.stringify({ owner, taskCreatedAt: current.created_at,
      process: taskDeletionState.processIdentity(), state: 'preparing', idempotencyKey: context.idempotencyKey || '', startedAt: nowIso() }));
    db.prepare('UPDATE tasks SET version=version+1,updated_at=? WHERE id=?').run(nowIso(), taskId);
    return current;
  }).immediate();
  if (!task) return false;
  const staged = [];
  let prepared = [];
  let failed = false;
  try {
    const together = db.prepare(`SELECT peer.task_id FROM release_cycle_deletion_tasks current
      JOIN release_cycle_deletions deletion ON deletion.id=current.deletion_id AND deletion.status<>'completed'
      JOIN release_cycle_deletion_tasks peer ON peer.deletion_id=current.deletion_id
      JOIN tasks live ON live.id=peer.task_id AND live.created_at=peer.task_created_at
      WHERE current.task_id=? AND current.task_created_at=?`).all(taskId, task.created_at).map(row => row.task_id);
    const approvedTasks = approvedTaskDeletionScope(db, taskId, together);
    const targets = [sessionDir(taskId), path.join(SKILL_SNAPSHOTS_DIR, taskId), ...taskOwnedSharedOutputs(db, task)];
    if (ownsTaskSessionWorkspace(task)) targets.push(taskSessionRoot(taskId));
    prepared = await prepareTaskFiles([...new Set(targets)].filter(pathEntryExists)
      .map(target => ({ taskId, taskCreatedAt: task.created_at, target, approvedTasks })));
    const referenceView = taskReferenceView(db);
    let index = 0;
    while (index < prepared.length) {
      await new Promise(resolve => setImmediate(resolve));
      referenceView.refreshPaths();
      const firstStaged = staged.length;
      db.transaction(() => {
        context.checkOwnership?.();
        assertNoPlatformMaintenance(db);
        const current = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
        if (!current || current.created_at !== task.created_at || taskDeletionState.preparation(db, current)?.owner !== owner) throw statusError('Task deletion ownership changed', 409);
        approvedTaskDeletionScope(db, taskId, together);
        const deadline = Date.now() + 20;
        for (let count = 0; index < prepared.length && count < 4; count++) {
          const job = prepared[index];
          const reader = taskReferencingDirectory(db, job.target, approvedTasks.map(task => task.id), referenceView);
          if (reader) throw Object.assign(statusError(`Task Session is referenced by Task ${reader}; release that reference before deleting.`, 409), { code: 'TASK_SESSION_REFERENCED' });
          staged.push(taskFileCleanup.stagePrepared(db, job, approvedTasks, { deferSync: true }));
          index++;
          if (Date.now() >= deadline) break;
        }
      }).immediate();
      await prepareTaskFiles.syncStaged(staged.slice(firstStaged));
    }
    context.checkOwnership?.();
    const deleted = deleteSession(taskId, { ...context, expectedTaskCreatedAt: task.created_at, deletionOwner: owner,
      preparedFiles: staged, deferFileCleanup: true });
    try { await processTaskFileCleanupsAsync(); }
    catch (error) { console.error(`[task-file-cleanup] Task deleted; file cleanup remains queued: ${error.message}`); }
    return deleted;
  } catch (error) {
    failed = true;
    const recoveryFiles = prepared.map(job => ({ target: job.target, tombstone: job.tombstone, cleanupProof: { jobId: job.id } }));
    db.transaction(() => {
      taskFileCleanup.queueRestoration(db, recoveryFiles, task);
      taskDeletionState.setRecovery(db, taskId, task.created_at, error, owner);
    }).immediate();
    const rollbackErrors = [];
    for (let index = recoveryFiles.length; index > 0; index -= 8) {
      await new Promise(resolve => setImmediate(resolve));
      try { restoreStagedTaskFiles(recoveryFiles.slice(Math.max(0, index - 8), index)); }
      catch (restoreError) { rollbackErrors.push(restoreError.message); }
    }
    if (rollbackErrors.length) taskDeletionState.setRecovery(db, taskId, task.created_at,
      Object.assign(new Error(`${error.message}; file recovery: ${rollbackErrors.join('; ')}`), { statusCode: error.statusCode }), owner);
    taskDeletionState.finishRecovery(db, taskId, task.created_at);
    throw error;
  } finally {
    if (!failed) db.prepare("DELETE FROM metadata WHERE key=? AND json_extract(value,'$.owner')=?").run(leaseKey, owner);
  }
}

function getTaskDeletionStatus(id, context = {}) {
  const db = ensureStorage(), taskId = safeId(id);
  const identity = sessionOperationIdentity('delete', taskId, context);
  const receipt = readSessionOperationReceipt(db, identity);
  if (receipt?.ok) return { ok: true, deleted: true };
  const task = db.prepare('SELECT created_at FROM tasks WHERE id=?').get(taskId);
  if (!task || identity.expectedTaskCreatedAt && task.created_at !== identity.expectedTaskCreatedAt) return { ok: true, deleted: true };
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(taskDeletionState.PREFIX + taskId);
  const value = row ? JSON.parse(row.value) : null;
  if (value?.idempotencyKey !== (context.idempotencyKey || '')) throw statusError('Deletion request does not match this Task operation', 409);
  if (['failed', 'recovering'].includes(value.state)) return { ok: false, deleted: false, failed: true,
    recovering: value.state === 'recovering', error: value.error, statusCode: value.statusCode, task: getSession(taskId) };
  return { ok: true, accepted: true, deleted: false, task: getSession(taskId) };
}

function deleteSession(id, context = {}) {
  const db = ensureStorage();
  const normalizedId = safeId(id);
  const identity = sessionOperationIdentity('delete', normalizedId, context);
  const existingReceipt = readSessionOperationReceipt(db, identity);
  if (existingReceipt) return Boolean(existingReceipt.ok);
  assertNoPlatformMaintenance(db);
  const existing = getSession(normalizedId);
  if (!existing) return false;
  if (identity.expectedTaskCreatedAt && existing.createdAt !== identity.expectedTaskCreatedAt) {
    throw statusError('Task was replaced after this operation was prepared', 409);
  }
  if (ACTIVE_STATUSES.includes(existing.status)) throw statusError('Stop the active session before deleting it', 409);
  let stagedFiles = [];
  let replayedReceipt = null;
  try {
    db.transaction(() => {
      replayedReceipt = readSessionOperationReceipt(db, identity);
      if (replayedReceipt) return;
      assertNoPlatformMaintenance(db);
      const latest = db.prepare('SELECT * FROM tasks WHERE id = ?').get(normalizedId);
      if (!latest) throw statusError(`Session ${normalizedId} not found`, 404);
      assertExpectedTaskGeneration(latest, identity);
      assertTaskMediaCleanupIdle(db, latest, context.deletionOwner);
      assertInteractiveCliReleased(db, normalizedId);
      if (ACTIVE_STATUSES.includes(latest.status)) {
        throw statusError('Session state changed before deletion', 409);
      }
      if (taskRuntimeActivity(db, normalizedId).active) {
        throw statusError('Session background processes are still stopping', 409);
      }
      if (db.prepare(`
        SELECT 1 FROM external_attempts
        WHERE task_id=? AND (archive_status='archiving' OR archive_verify_status='verifying') LIMIT 1
      `).get(normalizedId)) {
        throw statusError('Session background log archival or verification is still in progress', 409);
      }
      if (db.prepare("SELECT 1 FROM skill_report_artifact_jobs WHERE task_id=? AND status='processing' LIMIT 1")
        .get(normalizedId)) {
        throw statusError('Session report artifact archival is still in progress', 409);
      }
      const recovered = context.preparedFiles ? [] : recoverTaskDeletionStaging(db, latest);
      const cleanupIdentity = latest.persistent_session_key ? taskBridgeCleanupIdentity(db, latest) : { sourceDir: '' };
      const deletingTogether = db.prepare(`SELECT peer.task_id FROM release_cycle_deletion_tasks current
        JOIN release_cycle_deletions deletion ON deletion.id=current.deletion_id AND deletion.status<>'completed'
        JOIN release_cycle_deletion_tasks peer ON peer.deletion_id=current.deletion_id
        JOIN tasks live ON live.id=peer.task_id AND live.created_at=peer.task_created_at
        WHERE current.task_id=? AND current.task_created_at=?`).all(normalizedId, latest.created_at).map(row => row.task_id);
      if (context.preparedFiles) {
        if (taskDeletionState.preparation(db, latest)?.owner !== context.deletionOwner) throw statusError('Task deletion ownership changed', 409);
        const approved = approvedTaskDeletionScope(db, normalizedId, deletingTogether).map(task => task.id);
        const referenceView = taskReferenceView(db);
        for (const file of context.preparedFiles) {
          taskFileCleanup.assertStaged(file, normalizedId, latest.created_at);
          const reader = taskReferencingDirectory(db, file.target, approved, referenceView)
            || taskReferencingDirectory(db, file.tombstone, approved, referenceView);
          if (reader) throw Object.assign(statusError(`Task Session is referenced by Task ${reader}; release that reference before deleting.`, 409), { code: 'TASK_SESSION_REFERENCED' });
        }
        stagedFiles = context.preparedFiles;
      } else stagedFiles = [...recovered, ...stageTaskFilesForDeletion(db, normalizedId, latest.created_at, latest.workspace_mode,
        taskOwnedSharedOutputs(db, latest), deletingTogether)];
      enqueueBridgeCleanupJob(db, latest, 'deleted', context, cleanupIdentity);
      db.prepare(`
        UPDATE bridge_cleanup_jobs SET reason='deleted', updated_at=?,
          session_id=CASE WHEN ?<>'' THEN ? ELSE session_id END,
          source_dir=CASE WHEN ?<>'' THEN '' ELSE source_dir END
        WHERE task_id=? AND task_created_at=? AND session_key=? AND status IN ('pending','retry','processing')
      `).run(nowIso(), cleanupIdentity.sessionId || '', cleanupIdentity.sessionId || '', cleanupIdentity.sessionId || '',
        latest.id, latest.created_at, latest.persistent_session_key);
      // Keep exact tombstones after the Task and its foreign-key rows disappear.
      db.prepare(`UPDATE release_cycle_deletion_tasks SET state='deleted',staged_files_json=?
        WHERE task_id=? AND task_created_at=? AND deletion_id IN
          (SELECT id FROM release_cycle_deletions WHERE status<>'completed')`)
        .run(JSON.stringify(stagedFiles), latest.id, latest.created_at);
      db.prepare('DELETE FROM tasks WHERE id = ?').run(normalizedId);
      appendAuditEvent({
        scope: 'config', taskId: normalizedId, entityType: 'session', entityId: normalizedId,
        kind: 'session.deleted', level: 'warn', message: `Deleted session ${normalizedId}`,
        actor: context.actor || 'operator', requestId: context.requestId || '',
      }, db);
      writeSessionOperationReceipt(db, identity, latest.created_at, { ok: true }, context);
    }).immediate();
  } catch (error) {
    if (!context.preparedFiles) restoreStagedTaskFiles(stagedFiles);
    throw error;
  }
  if (replayedReceipt) {
    restoreStagedTaskFiles(stagedFiles);
    return Boolean(replayedReceipt.ok);
  }
  if (!context.deferFileCleanup) discardStagedTaskFiles(stagedFiles, normalizedId);
  return true;
}

function retentionReferenceTime(value = new Date()) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw statusError('Invalid task retention reference time', 400);
  return date;
}

function retentionCutoff(value = new Date()) {
  const reference = retentionReferenceTime(value);
  return new Date(reference.getTime() - (TASK_RETENTION_DAYS * 24 * 60 * 60 * 1000)).toISOString();
}

function retentionStateFromDatabase(db) {
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(TASK_RETENTION_STATUS_KEY);
  const state = row ? parseJson(row.value, {}) : {};
  return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
}

function writeRetentionState(db, state) {
  db.prepare(`
    INSERT INTO metadata(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).run(TASK_RETENTION_STATUS_KEY, JSON.stringify(state));
}

function dueRetentionTaskCount(db, cutoff) {
  return Number(db.prepare(`
    SELECT COUNT(*) AS count FROM tasks
    WHERE status='completed' AND archived_at<>'' AND archived_at<=?
      AND NOT ${TASK_CYCLE_DELETION_SQL}
  `).get(cutoff).count);
}

function taskRetentionStatus(now = new Date()) {
  const db = ensureStorage();
  const reference = retentionReferenceTime(now);
  const cutoff = retentionCutoff(reference);
  const state = retentionStateFromDatabase(db);
  const maintenance = platformMaintenanceFromDatabase(db);
  return {
    enabled: true,
    retentionDays: TASK_RETENTION_DAYS,
    batchSize: TASK_RETENTION_BATCH_SIZE,
    cutoff,
    dueTasks: dueRetentionTaskCount(db, cutoff),
    inProgress: maintenance?.kind === 'retention_cleanup',
    lastRunAt: String(state.lastRunAt || ''),
    lastSuccessAt: String(state.lastSuccessAt || ''),
    lastDeferredAt: String(state.lastDeferredAt || ''),
    lastDeferredReason: String(state.lastDeferredReason || ''),
    lastFailureAt: String(state.lastFailureAt || ''),
    lastFailureCode: String(state.lastFailureCode || ''),
    lastPurgedTasks: Number(state.lastPurgedTasks || 0),
    totalPurgedTasks: Number(state.totalPurgedTasks || 0),
    lastDeletedAuditEvents: Number(state.lastDeletedAuditEvents || 0),
    lastDeletedOperationReceipts: Number(state.lastDeletedOperationReceipts || 0),
    lastDeletedCleanupJobs: Number(state.lastDeletedCleanupJobs || 0),
    lastDeletedReleaseCycleReceipts: Number(state.lastDeletedReleaseCycleReceipts || 0),
  };
}

function recordRetentionDeferral(db, reference, reason) {
  const previous = retentionStateFromDatabase(db);
  writeRetentionState(db, {
    ...previous,
    lastDeferredAt: reference.toISOString(),
    lastDeferredReason: reason,
  });
}

function purgeCompletedTaskGeneration(db, candidate, cutoff, maintenanceOwner) {
  let stagedFiles = [];
  let purged = false;
  try {
    db.transaction(() => {
      const maintenance = platformMaintenanceFromDatabase(db);
      if (!maintenance || maintenance.kind !== 'retention_cleanup' || maintenance.owner !== maintenanceOwner) {
        throw statusError('Task retention maintenance lease was lost', 409);
      }
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(candidate.id);
      if (!task || task.created_at !== candidate.created_at
        || task.status !== 'completed' || !task.archived_at || task.archived_at > cutoff) return;
      if (taskRuntimeActivity(db, task.id).active) {
        throw statusError('Completed task still has owned runtime activity', 409);
      }
      if (db.prepare(`
        SELECT 1 FROM external_attempts
        WHERE task_id=? AND (archive_status='archiving' OR archive_verify_status='verifying') LIMIT 1
      `).get(task.id)) {
        throw statusError('Completed task log archival or verification is still in progress', 409);
      }
      if (db.prepare(`
        SELECT 1 FROM bridge_cleanup_jobs
        WHERE task_id=? AND task_created_at=? AND status='processing' LIMIT 1
      `).get(task.id, task.created_at)) {
        throw statusError('Completed task Runtime cleanup is still in progress', 409);
      }

      stagedFiles = stageTaskFilesForDeletion(db, task.id, task.created_at, task.workspace_mode);
      const cleanupJobId = enqueueBridgeCleanupJob(db, task, 'deleted', { actor: 'system' });
      if (cleanupJobId) {
        db.prepare(`
          UPDATE bridge_cleanup_jobs SET reason='deleted', updated_at=?
          WHERE task_id=? AND task_created_at=? AND session_key=?
            AND status IN ('pending','retry')
        `).run(nowIso(), task.id, task.created_at, task.persistent_session_key);
      }
      db.prepare(`
        DELETE FROM session_operation_receipts WHERE task_id=? AND task_created_at=?
      `).run(task.id, task.created_at);
      db.prepare('DELETE FROM audit_events WHERE task_id=?').run(task.id);
      db.prepare('DELETE FROM tasks WHERE id=? AND created_at=?').run(task.id, task.created_at);
      appendAuditEvent({
        scope: 'storage', entityType: 'task_retention', entityId: 'completed_task',
        kind: 'retention.task_data.deleted',
        message: `Deleted one completed task generation after the ${TASK_RETENTION_DAYS}-day retention window.`,
        payload: { retentionDays: TASK_RETENTION_DAYS, archivedAt: task.archived_at },
      }, db);
      purged = true;
    }).immediate();
  } catch (error) {
    restoreStagedTaskFiles(stagedFiles, maintenanceOwner);
    throw error;
  }
  if (purged) discardStagedTaskFiles(stagedFiles, candidate.id, maintenanceOwner);
  else restoreStagedTaskFiles(stagedFiles, maintenanceOwner);
  return purged;
}

function cleanupExpiredDetachedRecords(db, cutoff) {
  const releaseReceiptRows = db.prepare(`
    SELECT key, value FROM metadata
    WHERE key LIKE 'release-cycle-create:%' OR key LIKE 'release-cycle-delete:%'
  `).all();
  const releaseReceiptKeys = releaseReceiptRows.filter((row) => {
    const value = parseJson(row.value, null);
    const createdAt = Date.parse(String(value?.createdAt || ''));
    return Number.isFinite(createdAt) && createdAt <= Date.parse(cutoff);
  }).map((row) => row.key);
  const deleteReleaseReceipt = db.prepare('DELETE FROM metadata WHERE key=?');
  for (const key of releaseReceiptKeys) deleteReleaseReceipt.run(key);
  const deletedOperationReceipts = db.prepare(`
    DELETE FROM session_operation_receipts
    WHERE created_at<=? AND NOT EXISTS (
      SELECT 1 FROM tasks
      WHERE tasks.id=session_operation_receipts.task_id
        AND tasks.created_at=session_operation_receipts.task_created_at
    )
  `).run(cutoff).changes;
  const deletedAuditEvents = db.prepare(`
    DELETE FROM audit_events
    WHERE ts<=? AND (
      task_id='' OR NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id=audit_events.task_id)
    )
  `).run(cutoff).changes;
  const deletedCleanupJobs = db.prepare(`
    DELETE FROM bridge_cleanup_jobs
    WHERE status='completed' AND completed_at<>'' AND completed_at<=?
  `).run(cutoff).changes;
  return {
    deletedAuditEvents,
    deletedOperationReceipts,
    deletedCleanupJobs,
    deletedReleaseCycleReceipts: releaseReceiptKeys.length,
  };
}

function retentionWorkCounts(db, cutoff) {
  const scalar = (sql) => Number(db.prepare(sql).get(cutoff).count);
  return {
    tasks: scalar(`
      SELECT COUNT(*) AS count FROM tasks
      WHERE status='completed' AND archived_at<>'' AND archived_at<=?
        AND NOT ${TASK_CYCLE_DELETION_SQL}
    `),
    detachedOperationReceipts: scalar(`
      SELECT COUNT(*) AS count FROM session_operation_receipts
      WHERE created_at<=? AND NOT EXISTS (
        SELECT 1 FROM tasks
        WHERE tasks.id=session_operation_receipts.task_id
          AND tasks.created_at=session_operation_receipts.task_created_at
      )
    `),
    detachedAuditEvents: scalar(`
      SELECT COUNT(*) AS count FROM audit_events
      WHERE ts<=? AND (
        task_id='' OR NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id=audit_events.task_id)
      )
    `),
    completedCleanupJobs: scalar(`
      SELECT COUNT(*) AS count FROM bridge_cleanup_jobs
      WHERE status='completed' AND completed_at<>'' AND completed_at<=?
    `),
    stagedFileCleanup: Number(db.prepare(`
      SELECT COUNT(*) AS count FROM metadata
      WHERE key LIKE '${STAGED_FILE_CLEANUP_KEY_PREFIX}%'
    `).get().count),
    releaseCycleReceipts: scalar(`
      SELECT COUNT(*) AS count FROM metadata
      WHERE (key LIKE 'release-cycle-create:%' OR key LIKE 'release-cycle-delete:%')
        AND json_valid(value)=1
        AND json_extract(value, '$.createdAt') <= ?
    `),
  };
}

function performTaskRetentionCleanup(options = {}) {
  const db = ensureStorage();
  const reference = retentionReferenceTime(options.now || new Date());
  const cutoff = retentionCutoff(reference);
  const owner = String(options.owner || `retention:${process.pid}`).trim();
  const limit = Math.min(TASK_RETENTION_BATCH_SIZE, boundedLimit(options.limit, TASK_RETENTION_BATCH_SIZE));
  const currentMaintenance = platformMaintenanceFromDatabase(db);
  if (currentMaintenance) {
    return {
      ok: true,
      deferred: true,
      reason: 'platform_maintenance',
      cutoff,
      purgedTasks: 0,
    };
  }

  const workCounts = retentionWorkCounts(db, cutoff);
  if (Object.values(workCounts).every((count) => count === 0)) {
    db.transaction(() => {
      if (platformMaintenanceFromDatabase(db)) return;
      const previous = retentionStateFromDatabase(db);
      const runAt = reference.toISOString();
      writeRetentionState(db, {
        ...previous,
        lastRunAt: runAt,
        lastSuccessAt: runAt,
        lastFailureCode: '',
        lastDeferredReason: '',
        lastPurgedTasks: 0,
        lastDeletedAuditEvents: 0,
        lastDeletedOperationReceipts: 0,
        lastDeletedCleanupJobs: 0,
        lastDeletedReleaseCycleReceipts: 0,
      });
    }).immediate();
    return {
      ok: true,
      deferred: false,
      skipped: true,
      cutoff,
      purgedTasks: 0,
      failedTasks: 0,
      releaseConfirmed: true,
      deletedAuditEvents: 0,
      deletedOperationReceipts: 0,
      deletedCleanupJobs: 0,
      deletedReleaseCycleReceipts: 0,
    };
  }

  try {
    acquirePlatformMaintenance('retention_cleanup', owner, TASK_RETENTION_MAINTENANCE_TTL_MS);
  } catch (error) {
    if (!error.activityCounts) throw error;
    db.transaction(() => recordRetentionDeferral(db, reference, 'platform_activity')).immediate();
    return {
      ok: true,
      deferred: true,
      reason: 'platform_activity',
      activityCounts: error.activityCounts,
      cutoff,
      purgedTasks: 0,
    };
  }

  let purgedTasks = 0;
  let failedTasks = 0;
  let lastFailureCode = '';
  let detached = {
    deletedAuditEvents: 0,
    deletedOperationReceipts: 0,
    deletedCleanupJobs: 0,
    deletedReleaseCycleReceipts: 0,
  };
  let releaseConfirmed = false;
  try {
    const candidates = db.prepare(`
      SELECT id, created_at, archived_at FROM tasks
      WHERE status='completed' AND archived_at<>'' AND archived_at<=?
        AND NOT ${TASK_CYCLE_DELETION_SQL}
      ORDER BY archived_at, id LIMIT ?
    `).all(cutoff, limit);
    for (const candidate of candidates) {
      if (!renewPlatformMaintenance(owner, TASK_RETENTION_MAINTENANCE_TTL_MS)) {
        throw statusError('Task retention maintenance lease was lost', 409);
      }
      try {
        if (purgeCompletedTaskGeneration(db, candidate, cutoff, owner)) purgedTasks += 1;
      } catch (error) {
        failedTasks += 1;
        lastFailureCode = String(error.code || 'TASK_PURGE_FAILED').slice(0, 128);
      }
    }

    retryStagedFileCleanup(db, owner);
    db.transaction(() => {
      const maintenance = platformMaintenanceFromDatabase(db);
      if (!maintenance || maintenance.owner !== owner || maintenance.kind !== 'retention_cleanup') {
        throw statusError('Task retention maintenance lease was lost', 409);
      }
      detached = cleanupExpiredDetachedRecords(db, cutoff);
      const previous = retentionStateFromDatabase(db);
      const runAt = reference.toISOString();
      writeRetentionState(db, {
        ...previous,
        lastRunAt: runAt,
        ...(failedTasks === 0
          ? { lastSuccessAt: runAt, lastFailureCode: '' }
          : { lastFailureAt: runAt, lastFailureCode }),
        lastDeferredReason: '',
        lastPurgedTasks: purgedTasks,
        totalPurgedTasks: Number(previous.totalPurgedTasks || 0) + purgedTasks,
        lastDeletedAuditEvents: detached.deletedAuditEvents,
        lastDeletedOperationReceipts: detached.deletedOperationReceipts,
        lastDeletedCleanupJobs: detached.deletedCleanupJobs,
        lastDeletedReleaseCycleReceipts: detached.deletedReleaseCycleReceipts,
      });
    }).immediate();
  } finally {
    releaseConfirmed = releasePlatformMaintenance(owner);
  }

  return {
    ok: failedTasks === 0 && releaseConfirmed,
    deferred: false,
    cutoff,
    purgedTasks,
    failedTasks,
    releaseConfirmed,
    ...detached,
  };
}

function taskBridgeCleanupIdentity(db, task) {
  let runtime;
  try { runtime = resolveBridgeSessionRuntime(task.persistent_session_key); }
  catch (error) { if (error.code !== 'UNSAFE_BRIDGE_CLEANUP') throw error; }
  if (runtime) return { sessionId: runtime.sessionId, sourceDir: '' };
  const known = db.prepare('SELECT session_id,source_dir FROM bridge_cleanup_jobs WHERE task_id=? AND task_created_at=? AND session_key=?')
    .get(task.id, task.created_at, task.persistent_session_key);
  if (known?.session_id) return { sessionId: known.session_id, sourceDir: known.source_dir };
  return { sourceDir: bridgeCleanupSourceDir(db, task) };
}

function bridgeCleanupSourceDir(db, task) {
  const execution = db.prepare(`
    SELECT configured_working_directory FROM command_executions
    WHERE task_id=? AND configured_working_directory<>''
    ORDER BY started_at DESC, id DESC LIMIT 1
  `).get(task.id);
  if (execution?.configured_working_directory) {
    return path.resolve(execution.configured_working_directory);
  }
  try {
    return resolveWorkingDir(taskAgentDirectory(task));
  } catch {
    return '';
  }
}

function bridgeCleanupJobId(taskId, taskCreatedAt, sessionKey) {
  return `bridge-cleanup-${crypto.createHash('sha256')
    .update(`${taskId}\0${taskCreatedAt}\0${sessionKey}`)
    .digest('hex')
    .slice(0, 24)}`;
}

function enqueueBridgeCleanupJob(db, task, reason, context = {}, options = {}) {
  const sessionKey = String(options.sessionKey ?? task.persistent_session_key ?? '').trim();
  if (!sessionKey) return null;
  const now = nowIso();
  const job = {
    id: bridgeCleanupJobId(options.taskId || task.id, options.taskCreatedAt || task.created_at, sessionKey),
    taskId: options.taskId || task.id,
    taskCreatedAt: options.taskCreatedAt || task.created_at,
    reason,
    sessionKey,
    sourceDir: Object.prototype.hasOwnProperty.call(options, 'sourceDir')
      ? String(options.sourceDir || '')
      : bridgeCleanupSourceDir(db, task),
    sessionId: String(options.sessionId || ''),
    now,
  };
  const inserted = db.prepare(`
    INSERT OR IGNORE INTO bridge_cleanup_jobs(
      id, task_id, task_created_at, reason, session_key, source_dir, session_id,
      status, next_attempt_at, created_at, updated_at
    ) VALUES (
      @id, @taskId, @taskCreatedAt, @reason, @sessionKey, @sourceDir, @sessionId,
      'pending', @now, @now, @now
    )
  `).run(job);
  if (inserted.changes) {
    appendAuditEvent({
      scope: 'runtime', taskId: job.taskId, entityType: 'bridge_cleanup', entityId: job.id,
      kind: 'bridge.session.cleanup.queued', message: `Queued Bridge Session cleanup after task ${reason}`,
      actor: context.actor || 'system', requestId: context.requestId || '',
      payload: {
        reason,
        sessionKey,
        taskCreatedAt: job.taskCreatedAt,
        ...(options.manual ? { manual: true, inventoryCategory: options.inventoryCategory || '' } : {}),
      },
    }, db);
  }
  return job.id;
}

function rowToBridgeCleanupJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    taskId: row.task_id,
    taskCreatedAt: row.task_created_at,
    reason: row.reason,
    sessionKey: row.session_key,
    sourceDir: row.source_dir,
    sessionId: row.session_id,
    status: row.status,
    attemptCount: Number(row.attempt_count || 0),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    result: parseJson(row.result_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function claimBridgeCleanupJobs(workerId, limit = 2, taskGeneration = null) {
  const owner = String(workerId || '').trim();
  if (!owner) throw new Error('Bridge cleanup worker id is required');
  const db = ensureStorage();
  return db.transaction(() => {
    const now = nowIso();
    if (platformMaintenanceFromDatabase(db, now)) return [];
    db.prepare(`
      UPDATE bridge_cleanup_jobs
      SET status='retry', lease_owner='', lease_expires_at='', next_attempt_at=?,
        last_error=CASE WHEN last_error='' THEN 'Recovered an expired cleanup lease' ELSE last_error END,
        updated_at=?
      WHERE status='processing' AND (lease_expires_at='' OR lease_expires_at<?)
    `).run(now, now, now);
    const filter = taskGeneration ? 'AND task_id=? AND task_created_at=?' : '';
    const rows = db.prepare(`
      SELECT * FROM bridge_cleanup_jobs
      WHERE status IN ('pending','retry') AND (next_attempt_at='' OR next_attempt_at<=?)
        ${filter}
      ORDER BY created_at, id LIMIT ?
    `).all(now, ...(taskGeneration ? [taskGeneration.taskId, taskGeneration.taskCreatedAt] : []),
      Math.min(20, Math.max(1, Number(limit || 2))));
    const claimed = [];
    const expiresAt = new Date(Date.now() + BRIDGE_CLEANUP_LEASE_MS).toISOString();
    const claim = db.prepare(`
      UPDATE bridge_cleanup_jobs
      SET status='processing', attempt_count=attempt_count+1,
        lease_owner=?, lease_expires_at=?, updated_at=?
      WHERE id=? AND status IN ('pending','retry')
    `);
    for (const row of rows) {
      if (!claim.run(owner, expiresAt, now, row.id).changes) continue;
      claimed.push(rowToBridgeCleanupJob(db.prepare('SELECT * FROM bridge_cleanup_jobs WHERE id=?').get(row.id)));
    }
    return claimed;
  }).immediate();
}

function assertBridgeCleanupOwnership(db, jobId, workerId) {
  const row = db.prepare(`
    SELECT * FROM bridge_cleanup_jobs
    WHERE id=? AND status='processing' AND lease_owner=?
  `).get(jobId, workerId);
  if (!row) throw new Error(`Bridge cleanup job ${jobId} is no longer owned by ${workerId}`);
  return row;
}

function assertBridgeCleanupReferences(db, current) {
  const references = db.prepare(`
    SELECT id, created_at, status FROM tasks WHERE persistent_session_key=?
  `).all(current.session_key);
  if (current.reason === 'deleted') {
    if (references.length) throw new Error('Bridge Session key is still referenced by a platform task');
  } else {
    const matching = references.filter((task) => task.id === current.task_id
      && task.created_at === current.task_created_at && task.status === 'completed');
    if (references.length !== 1 || matching.length !== 1) {
      throw new Error('Completed task generation no longer exclusively owns the Bridge Session key');
    }
  }
}

async function processBridgeCleanupJob(job, workerId) {
  const db = ensureStorage();
  try {
    const current = assertBridgeCleanupOwnership(db, job.id, workerId);
    assertBridgeCleanupReferences(db, current);
    const result = await cleanupBridgeSessionResources({
      sessionKey: current.session_key,
      sourceDir: current.source_dir,
      sessionId: current.session_id,
    }, {
      onResolved(sessionId) {
        assertBridgeCleanupOwnership(db, current.id, workerId);
        assertBridgeCleanupReferences(db, current);
        const changed = db.prepare(`
          UPDATE bridge_cleanup_jobs SET session_id=?, updated_at=?
          WHERE id=? AND status='processing' AND lease_owner=?
        `).run(sessionId, nowIso(), current.id, workerId);
        if (!changed.changes) throw new Error('Bridge cleanup ownership changed before resource deletion');
      },
    });
    db.transaction(() => {
      assertBridgeCleanupOwnership(db, current.id, workerId);
      const completedAt = nowIso();
      db.prepare(`
        UPDATE bridge_cleanup_jobs
        SET status='completed', lease_owner='', lease_expires_at='', next_attempt_at='',
          last_error='', result_json=?, completed_at=?, updated_at=?
        WHERE id=? AND status='processing' AND lease_owner=?
      `).run(JSON.stringify(result), completedAt, completedAt, current.id, workerId);
      appendAuditEvent({
        scope: 'runtime', taskId: current.task_id, entityType: 'bridge_cleanup', entityId: current.id,
        kind: 'bridge.session.cleanup.completed',
        message: `Released Bridge Session runtime for ${current.task_id}`,
        payload: { reason: current.reason, ...result, attemptCount: Number(current.attempt_count) },
      }, db);
    }).immediate();
    return { ok: true, ...result };
  } catch (error) {
    const message = preserveString(error?.message || error || 'Bridge Session cleanup failed').slice(0, 4000);
    db.transaction(() => {
      const current = db.prepare(`
        SELECT * FROM bridge_cleanup_jobs
        WHERE id=? AND status='processing' AND lease_owner=?
      `).get(job.id, workerId);
      if (!current) return;
      const exponent = Math.min(10, Math.max(0, Number(current.attempt_count || 1) - 1));
      const delayMs = Math.min(BRIDGE_CLEANUP_MAX_RETRY_MS, 5000 * (2 ** exponent));
      const now = nowIso();
      const retryAt = new Date(Date.now() + delayMs).toISOString();
      db.prepare(`
        UPDATE bridge_cleanup_jobs
        SET status='retry', lease_owner='', lease_expires_at='', next_attempt_at=?,
          last_error=?, updated_at=?
        WHERE id=? AND status='processing' AND lease_owner=?
      `).run(retryAt, message, now, current.id, workerId);
      appendAuditEvent({
        scope: 'runtime', taskId: current.task_id, entityType: 'bridge_cleanup', entityId: current.id,
        kind: 'bridge.session.cleanup.retry', level: 'error',
        message: `Bridge Session cleanup will retry: ${message}`,
        payload: {
          reason: current.reason,
          sessionId: current.session_id,
          attemptCount: Number(current.attempt_count),
          retryAt,
        },
      }, db);
    }).immediate();
    return { ok: false, error: message };
  }
}

function bridgeCleanupStatus() {
  const db = ensureStorage();
  const counts = Object.fromEntries(db.prepare(`
    SELECT status, COUNT(*) AS count FROM bridge_cleanup_jobs GROUP BY status
  `).all().map((row) => [row.status, Number(row.count)]));
  const latestFailure = db.prepare(`
    SELECT id, task_id, last_error, next_attempt_at, updated_at
    FROM bridge_cleanup_jobs WHERE status='retry'
    ORDER BY updated_at DESC LIMIT 1
  `).get();
  return {
    queued: Number(counts.pending || 0) + Number(counts.processing || 0) + Number(counts.retry || 0),
    pending: Number(counts.pending || 0),
    processing: Number(counts.processing || 0),
    retrying: Number(counts.retry || 0),
    completed: Number(counts.completed || 0),
    latestFailure: latestFailure ? {
      jobId: latestFailure.id,
      taskId: latestFailure.task_id,
      error: latestFailure.last_error,
      nextAttemptAt: latestFailure.next_attempt_at,
      updatedAt: latestFailure.updated_at,
    } : null,
  };
}

function epochMsToIso(value) {
  const timestamp = Number(value || 0);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  try {
    return new Date(timestamp).toISOString();
  } catch {
    return '';
  }
}

function bridgeRuntimeInventoryRows(db, records = listBridgeSessionRecords()) {
  const taskRows = db.prepare(`
    SELECT id, status, created_at, persistent_session_key
    FROM tasks WHERE persistent_session_key<>''
  `).all();
  const tasksByKey = new Map();
  for (const task of taskRows) {
    const items = tasksByKey.get(task.persistent_session_key) || [];
    items.push(task);
    tasksByKey.set(task.persistent_session_key, items);
  }
  const cleanupRows = db.prepare(`
    SELECT * FROM bridge_cleanup_jobs ORDER BY updated_at DESC, id DESC
  `).all();
  const cleanupByKey = new Map();
  for (const row of cleanupRows) {
    if (!cleanupByKey.has(row.session_key)) cleanupByKey.set(row.session_key, row);
  }
  return records.map((record) => {
    const tasks = record.sessionKey ? (tasksByKey.get(record.sessionKey) || []) : [];
    const cleanup = record.sessionKey ? cleanupByKey.get(record.sessionKey) : null;
    let category = 'unsafe';
    let error = record.error || '';
    let reclaimable = false;
    let task = null;
    if (record.safe && tasks.length > 1) {
      error = 'Multiple platform tasks reference the same Bridge Session key';
    } else if (record.safe && cleanup && ['pending', 'processing', 'retry'].includes(cleanup.status)) {
      category = 'cleanup_queued';
      task = tasks[0] || null;
    } else if (record.safe && cleanup?.status === 'completed') {
      category = 'cleanup_inconsistent';
      task = tasks[0] || null;
      error = 'A completed cleanup job still has a Bridge Session record';
    } else if (record.safe && tasks.length === 1) {
      [task] = tasks;
      category = task.status === 'completed' ? 'completed_retained' : 'task_owned';
      reclaimable = task.status === 'completed';
    } else if (record.safe && tasks.length === 0) {
      category = 'orphan';
      reclaimable = true;
    }
    return {
      ...record,
      category,
      error,
      reclaimable,
      task,
      cleanup,
    };
  });
}

function publicBridgeCleanupJob(row) {
  const job = rowToBridgeCleanupJob(row);
  const lastError = String(job?.lastError || '');
  return job ? {
    id: job.id,
    taskId: job.taskId,
    taskCreatedAt: job.taskCreatedAt,
    reason: job.reason,
    sessionId: job.sessionId,
    status: job.status,
    attemptCount: job.attemptCount,
    nextAttemptAt: job.nextAttemptAt,
    lastError: /[/\\]/.test(lastError)
      ? 'Bridge Session cleanup failed; inspect the runtime audit for details'
      : lastError,
    result: job.result,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
  } : null;
}

let runtimeInventoryScan = null;

async function listBridgeRuntimeInventoryAsync() {
  if (!runtimeInventoryScan) {
    const tasks = taskStorageInventoryRows(ensureStorage()).map(task => ({
      taskId: task.id, taskCreatedAt: task.created_at,
      sessionRoot: sessionDir(task.id),
      snapshotRoot: path.join(SKILL_SNAPSHOTS_DIR, safeId(task.id)),
      workspaceRoot: ownsTaskSessionWorkspace(task) ? taskSessionRoot(task.id) : '',
    }));
    // A shared read-only scan keeps million-file inventories off the HTTP loop.
    runtimeInventoryScan = scanRuntimeStorage(tasks).finally(() => { runtimeInventoryScan = null; });
  }
  return listBridgeRuntimeInventory(await runtimeInventoryScan);
}

function listBridgeRuntimeInventory(snapshot) {
  const db = ensureStorage();
  const rows = bridgeRuntimeInventoryRows(db, snapshot?.records);
  const tasks = taskStorageInventory(db, rows, snapshot?.measurements);
  const taskBytes = tasks.reduce((sum, task) => sum + task.taskBytes, 0);
  const archiveBytes = tasks.reduce((sum, task) => sum + task.archiveBytes, 0);
  const counts = {};
  let totalBytes = 0;
  let reclaimableBytes = 0;
  for (const row of rows) {
    counts[row.category] = Number(counts[row.category] || 0) + 1;
    totalBytes += Number(row.bytes || 0);
    if (row.reclaimable) reclaimableBytes += Number(row.bytes || 0);
  }
  return {
    summary: {
      total: rows.length,
      reclaimable: rows.filter((row) => row.reclaimable).length,
      totalBytes,
      reclaimableBytes,
      taskBytes,
      archiveBytes,
      combinedBytes: totalBytes + taskBytes,
      taskCount: tasks.length,
      deletableTaskBytes: tasks.filter(task => task.canDelete).reduce((sum, task) => sum + task.totalBytes, 0),
      categories: counts,
      scannedAt: snapshot?.scannedAt || nowIso(),
    },
    tasks,
    sessions: rows.map((row) => ({
      sessionId: row.sessionId,
      category: row.category,
      safe: row.safe,
      reclaimable: row.reclaimable,
      bytes: Number(row.bytes || 0),
      resources: row.resources,
      createdAt: epochMsToIso(row.createdAtMs),
      updatedAt: epochMsToIso(row.updatedAtMs),
      lastRunAt: epochMsToIso(row.lastRunAtMs),
      taskId: row.task?.id || '',
      taskStatus: row.task?.status || '',
      cleanupJob: row.cleanup ? publicBridgeCleanupJob(row.cleanup) : null,
      error: row.error,
    })),
  };
}

function taskStorageInventoryRows(db) {
  return db.prepare(`
    SELECT task.id, task.name, task.status, task.created_at, task.workspace_mode, task.session_root, task.working_dir,
      EXISTS(SELECT 1 FROM external_attempts external WHERE external.task_id=task.id
        AND (external.archive_status='archiving' OR external.archive_verify_status='verifying'))
      OR EXISTS(SELECT 1 FROM skill_report_artifact_jobs job WHERE job.task_id=task.id AND job.status='processing') AS archiving
    FROM tasks task ORDER BY task.created_at DESC, task.id
  `).all();
}

function taskStorageInventory(db, runtimes, measurements) {
  const runtimeBytes = new Map();
  for (const runtime of runtimes) {
    if (runtime.task) runtimeBytes.set(runtime.task.id, (runtimeBytes.get(runtime.task.id) || 0) + Number(runtime.bytes || 0));
  }
  const scannedTasks = measurements && new Map(measurements.map(value => [value.taskId, value]));
  return taskStorageInventoryRows(db).flatMap(task => {
    const measured = scannedTasks?.get(task.id);
    // Tasks created or replaced during a scan belong to the next snapshot.
    if (scannedTasks && measured?.taskCreatedAt !== task.created_at) return [];
    const storage = measured ? measured.storage : measureTaskStorage(
      sessionDir(task.id),
      path.join(SKILL_SNAPSHOTS_DIR, safeId(task.id)),
      ownsTaskSessionWorkspace(task) ? taskSessionRoot(task.id) : '',
    );
    const nativeBytes = runtimeBytes.get(task.id) || 0;
    return {
      taskId: task.id, name: task.name, taskStatus: task.status, taskCreatedAt: task.created_at,
      runtimeBytes: nativeBytes, taskBytes: storage.totalBytes, archiveBytes: storage.archiveBytes,
      otherBytes: storage.platformBytes + storage.snapshotBytes, totalBytes: nativeBytes + storage.totalBytes,
      files: storage.files, unreadableEntries: storage.unreadableEntries,
      canDelete: !ACTIVE_STATUSES.includes(task.status) && !task.archiving,
      deletionBlockedReason: ACTIVE_STATUSES.includes(task.status) ? 'active' : task.archiving ? 'archiving' : '',
    };
  });
}

function requestBridgeSessionReclaim(sessionId, confirmation, context = {}) {
  const normalizedSessionId = String(sessionId || '').trim();
  if (!/^session-[a-f0-9]{16}$/.test(normalizedSessionId)) {
    throw statusError('Invalid Bridge Session id', 400);
  }
  if (String(confirmation || '') !== normalizedSessionId) {
    throw statusError('Bridge Session reclaim requires an exact confirmationSessionId', 400);
  }
  const db = ensureStorage();
  const existing = db.prepare(`
    SELECT * FROM bridge_cleanup_jobs WHERE session_id=? ORDER BY created_at DESC
  `).all(normalizedSessionId);
  if (existing.length > 1) throw statusError('Multiple cleanup jobs reference this Bridge Session id', 409);
  if (existing.length === 1) return publicBridgeCleanupJob(existing[0]);

  const inventory = bridgeRuntimeInventoryRows(db, listBridgeSessionRecords({ sessionId: normalizedSessionId, measureBytes: false }));
  const matches = inventory.filter((row) => row.sessionId === normalizedSessionId);
  if (!matches.length) throw statusError(`Bridge Session ${normalizedSessionId} not found`, 404);
  if (matches.length > 1) throw statusError('Bridge Session inventory is ambiguous', 409);
  const [record] = matches;
  if (!record.safe) throw statusError(`Bridge Session is unsafe to reclaim: ${record.error}`, 409);
  if (!record.reclaimable) {
    if (record.cleanup) return publicBridgeCleanupJob(record.cleanup);
    throw statusError(`Bridge Session cannot be reclaimed while classified as ${record.category}`, 409);
  }

  let jobId;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const references = db.prepare(`
      SELECT * FROM tasks WHERE persistent_session_key=?
    `).all(record.sessionKey);
    if (record.category === 'orphan') {
      if (references.length) throw statusError('Bridge Session gained a platform task reference', 409);
      const syntheticTask = {
        id: `bridge-orphan-${normalizedSessionId.slice('session-'.length)}`,
        created_at: epochMsToIso(record.createdAtMs) || '1970-01-01T00:00:00.000Z',
        persistent_session_key: record.sessionKey,
        working_dir: '',
      };
      jobId = enqueueBridgeCleanupJob(db, syntheticTask, 'deleted', context, {
        sessionId: normalizedSessionId,
        sourceDir: '',
        manual: true,
        inventoryCategory: record.category,
      });
    } else {
      if (references.length !== 1
        || references[0].id !== record.task.id
        || references[0].created_at !== record.task.created_at
        || references[0].status !== 'completed') {
        throw statusError('Completed task ownership changed before Bridge Session reclaim', 409);
      }
      jobId = enqueueBridgeCleanupJob(db, references[0], 'completed', context, {
        sessionId: normalizedSessionId,
        sourceDir: '',
        manual: true,
        inventoryCategory: record.category,
      });
    }
  }).immediate();
  const queued = db.prepare('SELECT * FROM bridge_cleanup_jobs WHERE id=?').get(jobId);
  if (!queued) throw new Error('Bridge Session cleanup job was not persisted');
  return publicBridgeCleanupJob(queued);
}

function recoverTaskDeletionStaging(db, task) {
  taskFileCleanup.recover(db, (job, restoring) => cleanupDirectoryReader(db, job, restoring));
  const generations = [hashContent(`${task.id}\0${task.created_at}`).slice(0, 16), hashContent(task.created_at).slice(0, 16)];
  const unresolved = taskFileCleanup.pending(db).find(job => job.taskId === task.id
    && (job.taskCreatedAt === task.created_at || generations.some(generation => job.tombstone?.includes(`.deleting-${generation}-`))));
  if (unresolved) throw Object.assign(statusError(`Task files need recovery before deletion: ${unresolved.lastError || 'pending cleanup'}`, 409), {
    code: 'TASK_FILES_RECOVERY_REQUIRED',
  });
  return [];
}

function otherTaskWorkingDirectories(db, taskId) {
  const directories = new Set();
  for (const row of db.prepare('SELECT working_dir FROM tasks WHERE id<>?').all(taskId)) {
    const directory = path.resolve(TASK_WORKSPACE_ROOTS[0] || '.', row.working_dir || '.');
    directories.add(directory);
    try { directories.add(fs.realpathSync(directory)); }
    catch (error) { if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error; }
  }
  return [...directories];
}

function taskFileReferences(db) {
  const declared = db.prepare('SELECT DISTINCT task_id,path FROM task_file_reference_index').all();
  return [...declared, ...taskResourceRoots(db)].filter(row => typeof row.path === 'string' && path.isAbsolute(row.path));
}

function taskResourceRoots(db) {
  // In-place registration requires canonical paths inside the owner's Session.
  // Protect that whole tree instead of resolving every report's media again.
  return db.prepare(`SELECT id AS task_id,session_root AS path,1 AS ownsTree FROM tasks
    WHERE session_root<>''`).all();
}

function taskOwnedSharedOutputs(db, task) {
  if (task.workspace_mode === 'session-clone') return [];
  const executions = db.prepare('SELECT log_path,done_path,state_path,meta_path FROM external_attempts WHERE task_id=?').all(task.id);
  const roots = new Set();
  try { roots.add(resolveWorkingDir(task.working_dir || '.')); }
  catch (error) { if (!error.statusCode && !['ENOENT', 'EACCES'].includes(error.code)) throw error; }
  for (const execution of executions) {
    let meta = {};
    try { meta = parseTrackedMeta(readSmallTrackedArtifact(execution.meta_path).content); }
    catch (error) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
    const directory = meta.work_dir || meta.working_directory || meta.workingDirectory;
    if (directory && path.isAbsolute(directory) && isRegularDirectory(directory)) roots.add(fs.realpathSync(directory));
  }
  for (const row of db.prepare("SELECT json_extract(payload_json,'$.primaryExecution.workingDirectory') AS directory FROM skill_reports WHERE task_id=?").all(task.id)) {
    if (row.directory && path.isAbsolute(row.directory) && isRegularDirectory(row.directory)) roots.add(fs.realpathSync(row.directory));
  }
  const references = taskFileReferences(db);
  const own = references.filter(row => row.task_id === task.id).map(row => row.path);
  const otherPaths = references.filter(row => row.task_id !== task.id).map(row => row.path);
  const others = [...new Set(otherPaths.flatMap(file => {
    try { return [file, fs.realpathSync(file)]; }
    catch (error) { if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error; return [file]; }
  }))];
  const candidates = new Set();
  const protectedDirectories = otherTaskWorkingDirectories(db, task.id);
  for (const directory of roots) {
    const outputRoot = path.join(directory, 'task');
    for (const file of own) {
      if (!pathContains(outputRoot, file) || file === outputRoot) continue;
      const parts = path.relative(outputRoot, file).split(path.sep);
      const candidate = parts.length > 1 ? path.join(outputRoot, parts[0]) : file;
      if (!fileExists(candidate)) continue;
      try { assertArtifactWorkingDirectory(candidate); }
      catch (error) { if (error.statusCode === 409) continue; throw error; }
      if (fileExists(path.join(candidate, '.git'))) continue;
      const stat = fs.lstatSync(candidate);
      const real = stat.isSymbolicLink() ? candidate : fs.realpathSync(candidate);
      // Original /data media and directories referenced by another Task stay shared.
      if (!pathContains(directory, real) || pathContains('/data/jenkins', real)
        || protectedDirectories.some(other => pathContains(candidate, other) || pathContains(real, other))
        || others.some(other => pathContains(candidate, other) || pathContains(other, candidate)
          || pathContains(real, other) || pathContains(other, real))) continue;
      candidates.add(candidate);
    }
    for (const execution of executions) {
      if (!execution.log_path.endsWith('.log') || !pathContains(outputRoot, execution.log_path)) continue;
      const base = execution.log_path.slice(0, -4);
      for (const suffix of ['.cmd', '.pid']) {
        const file = base + suffix;
        if (fileExists(file) && !others.includes(file)) {
          try { assertArtifactWorkingDirectory(file); }
          catch (error) { if (error.statusCode === 409) continue; throw error; }
          const real = fs.realpathSync(file);
          if (pathContains(directory, real) && !pathContains('/data/jenkins', real) && !others.includes(real)) candidates.add(file);
        }
      }
    }
  }
  // A registered report does not establish ownership of every sibling file.
  // Shared workspaces retain unknown files and only stage recorded evidence.
  const files = new Set();
  for (const candidate of candidates) {
    if (!isRegularDirectory(candidate)) { files.add(candidate); continue; }
    for (const file of own) {
      if (pathContains(candidate, file) && fileExists(file) && !isRegularDirectory(file)) files.add(file);
    }
  }
  return [...files].filter(file => !ownsTaskSessionWorkspace(task) || !pathContains(taskSessionRoot(task.id), file));
}

function taskReferenceView(db) {
  let revision = null, declared = [], references = null;
  const view = () => {
    const current = db.prepare("SELECT value FROM metadata WHERE key='task_file_reference_revision'").get()?.value || '0';
    if (current !== revision) {
      declared = [
        ...db.prepare('SELECT id AS task_id,working_dir AS path FROM tasks').all().map(row => ({
          ...row, path: path.resolve(TASK_WORKSPACE_ROOTS[0] || '.', row.path || '.'),
        })),
        ...taskFileReferences(db),
        ...db.prepare(`SELECT task_id,working_directory AS path FROM command_executions
          UNION SELECT task_id,json_extract(payload_json,'$.primaryExecution.workingDirectory') FROM skill_reports`)
          .all().filter(row => typeof row.path === 'string' && path.isAbsolute(row.path)),
      ];
      revision = current;
      references = null;
    }
    references ||= declared.map(reference => ({ ...reference, paths: taskFileCleanup.referencePaths(reference.path) }));
    return references;
  };
  view.refreshPaths = () => { references = null; };
  return view;
}

function taskReferencingDirectory(db, directory, ignoredTaskIds = [], referenceView = taskReferenceView(db)) {
  const ignored = new Set(ignoredTaskIds);
  const references = referenceView();
  for (const reference of references) {
    if (ignored.has(reference.task_id)) continue;
    if (reference.paths.some(file => pathContains(directory, file) || reference.ownsTree && pathContains(file, directory))) return reference.task_id;
  }
  return '';
}

function approvedTaskDeletionScope(db, normalizedId, deletingTogether = []) {
  const approvedTasks = db.prepare('SELECT id,created_at AS createdAt FROM tasks').all()
    .filter(task => [normalizedId, ...deletingTogether].includes(task.id));
  for (const peer of approvedTasks) {
    if (peer.id === normalizedId) continue;
    const state = db.prepare('SELECT status FROM tasks WHERE id=?').get(peer.id);
    if (ACTIVE_STATUSES.includes(state.status) || taskRuntimeActivity(db, peer.id).active
      || db.prepare("SELECT 1 FROM external_attempts WHERE task_id=? AND (archive_status='archiving' OR archive_verify_status='verifying')").get(peer.id)
      || db.prepare("SELECT 1 FROM skill_report_artifact_jobs WHERE task_id=? AND status='processing'").get(peer.id)) {
      throw Object.assign(statusError(`Task ${peer.id} must release its runtime before shared Session deletion`, 409), { code: 'TASK_SESSION_REFERENCED' });
    }
  }
  return approvedTasks;
}

function stageTaskFilesForDeletion(db, taskId, taskCreatedAt = '', workspaceMode = 'shared', extraTargets = [], deletingTogether = []) {
  const normalizedId = safeId(taskId);
  const approvedTasks = approvedTaskDeletionScope(db, normalizedId, deletingTogether);
  const staged = [];
  const referenceView = taskReferenceView(db);
  try {
    const targets = [sessionDir(normalizedId), path.join(SKILL_SNAPSHOTS_DIR, normalizedId), ...extraTargets];
    if (workspaceMode === 'session-clone' || ownsTaskSessionWorkspace(db.prepare('SELECT * FROM tasks WHERE id=?').get(normalizedId))) {
      targets.push(taskSessionRoot(normalizedId));
    }
    for (const target of targets) {
      if (!pathEntryExists(target)) continue;
      const reader = taskReferencingDirectory(db, target, approvedTasks.map(task => task.id), referenceView);
      if (reader) throw Object.assign(statusError(`Task Session is referenced by Task ${reader}; release that reference before deleting.`, 409), {
        code: 'TASK_SESSION_REFERENCED',
      });
      staged.push(taskFileCleanup.stage(db, { taskId: normalizedId, taskCreatedAt, target, approvedTasks }));
    }
    return staged;
  } catch (error) {
    restoreStagedTaskFiles(staged);
    if (error.statusCode) throw error;
    throw statusError(`Could not stage session files for deletion: ${error.message}`, 500);
  }
}

function restoreStagedTaskFiles(staged, maintenanceOwner = '') {
  const db = getDatabase();
  const referenceView = taskReferenceView(db);
  taskFileCleanup.restore(db, staged, (job, restoring) => cleanupDirectoryReader(db, job, restoring, referenceView), maintenanceOwner);
}

function retryStagedFileCleanup(db, maintenanceOwner = '') {
  const referenceView = taskReferenceView(db);
  taskFileCleanup.sweep(db, (job, restoring) => cleanupDirectoryReader(db, job, restoring, referenceView), { maintenanceOwner });
}

function cleanupPathIdentity(target) {
  const stat = fs.lstatSync(target, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

function discardStagedTaskFiles(staged, taskId, maintenanceOwner = '') {
  const db = getDatabase();
  if (db.inTransaction) return;
  const referenceView = taskReferenceView(db);
  for (const file of staged) {
    if (file.cleanupProof?.jobId) taskFileCleanup.run(db, file, (job, restoring) => cleanupDirectoryReader(db, job, restoring, referenceView), undefined, maintenanceOwner);
    else if (file.tombstone && pathEntryExists(file.tombstone)) db.prepare('INSERT OR IGNORE INTO metadata(key,value) VALUES (?,?)')
      .run(STAGED_FILE_CLEANUP_KEY_PREFIX + hashContent(file.tombstone), JSON.stringify({ ...file, taskId,
        queuedAt: nowIso(), lastError: 'Legacy staged files have no durable manifest; retained for inspection' }));
  }
}

function listTaskFileCleanups(taskId = '') {
  return taskFileCleanup.pending(ensureStorage()).filter(job => !taskId || job.taskId === taskId).map(job => ({
    id: job.id || job.key, taskId: job.taskId || '', taskCreatedAt: job.taskCreatedAt || '',
    phase: job.phase || 'blocked', paused: Boolean(job.paused), deletedFiles: job.deletedFiles || 0, reclaimedBytes: job.reclaimedBytes || 0,
    remainingEntries: Math.max(0, Number(job.entries || 0) - Number(job.processedEntries || 0)),
    lastError: job.lastError || '', queuedAt: job.queuedAt || '',
  }));
}

function processTaskFileCleanups(options = {}) {
  const db = ensureStorage();
  if (platformMaintenanceFromDatabase(db)) return;
  const referenceView = taskReferenceView(db);
  const reader = (job, restoring) => cleanupDirectoryReader(db, job, restoring, referenceView);
  if (options.files) {
    for (const file of options.files) {
      referenceView.refreshPaths();
      taskFileCleanup.run(db, file, reader, undefined, '', options.owner);
    }
  } else taskFileCleanup.sweep(db, reader, options);
}

let fileCleanupSweep = null;
function processTaskFileCleanupsAsync() {
  if (fileCleanupSweep) return fileCleanupSweep;
  const db = ensureStorage();
  if (platformMaintenanceFromDatabase(db) || !taskFileCleanup.pending(db)
    .some(job => job.id && !job.paused && !(job.nextAttemptAt > nowIso()))) return Promise.resolve();
  fileCleanupSweep = prepareTaskFiles.sweep().finally(() => { fileCleanupSweep = null; });
  return fileCleanupSweep;
}

function waitForTaskFileOperations() {
  return Promise.allSettled([fileCleanupSweep, ...[...taskDeletionsInFlight.values()].map(value => value.promise)].filter(Boolean));
}

function setTaskFileCleanupPaused(id, paused, context = {}) {
  const db = ensureStorage();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const job = taskFileCleanup.setPaused(db, id, paused);
    appendAuditEvent({ scope: 'storage', taskId: job.taskId, kind: paused ? 'task.file_cleanup.paused' : 'task.file_cleanup.resumed',
      entityType: 'file_cleanup', entityId: id, message: paused ? 'Paused file cleanup' : 'Resumed file cleanup',
      actor: context.actor || 'operator', requestId: context.requestId || '' }, db);
    return listTaskFileCleanups(job.taskId).find(value => value.id === id);
  }).immediate();
}

function normalizeAuditEvent(event) {
  const payload = preserveValue(event.payload || null);
  const record = {
    id: event.id || eventId('audit'),
    ts: event.ts || nowIso(),
    actor: String(event.actor || 'system'),
    requestId: String(event.requestId || ''),
    level: String(event.level || 'info'),
    scope: String(event.scope || 'session'),
    kind: String(event.kind || 'event'),
    message: preserveString(event.message || ''),
    taskId: safeId(event.taskId || event.sessionId || '', ''),
    entityType: String(event.entityType || ''),
    entityId: String(event.entityId || ''),
    payloadJson: payload ? JSON.stringify(payload) : null,
  };
  return { record, payload };
}

function insertAuditRecord(db, record) {
  db.prepare(`
    INSERT INTO audit_events
      (id, ts, actor, request_id, level, scope, kind, message, task_id, entity_type, entity_id, payload_json)
    VALUES (@id, @ts, @actor, @requestId, @level, @scope, @kind, @message, @taskId, @entityType, @entityId, @payloadJson)
  `).run(record);
}

function publicAuditRecord(record, payload) {
  return {
    id: record.id, ts: record.ts, actor: record.actor, requestId: record.requestId,
    level: record.level, scope: record.scope, kind: record.kind, message: record.message,
    sessionId: record.taskId, entityType: record.entityType, entityId: record.entityId, payload,
  };
}

function appendAuditEvent(event, dbOverride = null) {
  const db = dbOverride || ensureStorage();
  const { record, payload } = normalizeAuditEvent(event);
  insertAuditRecord(db, record);
  return publicAuditRecord(record, payload);
}

function appendAuditEventUnlessMaintenance(event) {
  const db = ensureStorage();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    return appendAuditEvent(event, db);
  }).immediate();
}

function appendAuditEvents(events, dbOverride = null) {
  if (!Array.isArray(events) || events.length === 0) throw statusError('Audit events must be a non-empty array', 400);
  const db = dbOverride || ensureStorage();
  return db.transaction(() => events.map((event) => appendAuditEvent(event, db))).immediate();
}

function appendAuditEventsIdempotent(events, dbOverride = null) {
  if (!Array.isArray(events) || events.length === 0) throw statusError('Audit events must be a non-empty array', 400);
  const db = dbOverride || ensureStorage();
  const normalized = events.map(normalizeAuditEvent);
  const projection = `
    id, ts, actor, request_id AS requestId, level, scope, kind, message,
    task_id AS taskId, entity_type AS entityType, entity_id AS entityId,
    payload_json AS payloadJson
  `;
  return db.transaction(() => normalized.map(({ record, payload }) => {
    const existing = db.prepare(`SELECT ${projection} FROM audit_events WHERE id=?`).get(record.id);
    if (existing) {
      const matches = Object.keys(record).every((key) => existing[key] === record[key]);
      if (!matches) throw statusError(`Audit event id ${record.id} conflicts with existing content`, 409);
      return publicAuditRecord(record, payload);
    }
    insertAuditRecord(db, record);
    return publicAuditRecord(record, payload);
  })).immediate();
}

function appendSessionWorklog(sessionId, event) {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  let record;
  db.transaction(() => {
    record = insertSessionWorklog(db, taskId, event);
  }).immediate();
  return record;
}

function insertSessionWorklog(db, taskId, event) {
  const payload = preserveValue(event.payload || null);
  const record = {
    id: event.id || eventId('worklog'),
    taskId,
    turnId: event.turnId || null,
    ts: event.ts || nowIso(),
    level: String(event.level || 'info'),
    kind: String(event.kind || 'event'),
    message: preserveString(event.message || ''),
    payloadJson: payload ? JSON.stringify(payload) : null,
  };
  const sequence = Number(db.prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS value FROM worklog_events WHERE task_id = ?').get(taskId).value);
  db.prepare(`
    INSERT INTO worklog_events
      (id, task_id, turn_id, sequence, ts, level, kind, message, payload_json)
    VALUES (@id, @taskId, @turnId, @sequence, @ts, @level, @kind, @message, @payloadJson)
  `).run({ ...record, sequence });
  appendAuditEvent({
    scope: 'session', taskId, entityType: 'session', entityId: taskId,
    level: record.level, kind: record.kind, message: record.message, payload,
    actor: event.actor || 'worker', requestId: event.requestId || '', ts: record.ts,
  }, db);
  record.sequence = sequence;
  return {
    id: record.id, ts: record.ts, sessionId: taskId, turnId: record.turnId,
    sequence: record.sequence, level: record.level, kind: record.kind,
    message: record.message, payload,
  };
}

function listSessionWorklogs(sessionId, options = {}) {
  const db = ensureStorage();
  const limit = boundedLimit(options.limit, 500);
  const offset = boundedOffset(options.offset);
  const q = String(options.q || '').trim().toLowerCase();
  const rows = q
    ? db.prepare(`
        SELECT * FROM worklog_events
        WHERE task_id = ? AND lower(kind || ' ' || message || ' ' || COALESCE(payload_json, '')) LIKE ?
        ORDER BY sequence DESC LIMIT ? OFFSET ?
      `).all(safeId(sessionId), `%${q}%`, limit, offset)
    : db.prepare('SELECT * FROM worklog_events WHERE task_id = ? ORDER BY sequence DESC LIMIT ? OFFSET ?')
      .all(safeId(sessionId), limit, offset);
  return rows.reverse().map((row) => ({
    id: row.id, ts: row.ts, sessionId: row.task_id, turnId: row.turn_id || '',
    sequence: Number(row.sequence), level: row.level, kind: row.kind,
    message: row.message, payload: parseJson(row.payload_json, null),
  }));
}

function pytestArtifactDisplayFileName(sourcePath, fallback = 'pytest-report.html') {
  const resolvedPath = path.resolve(String(sourcePath || fallback));
  const fileName = path.basename(resolvedPath);
  const reportDirectory = path.dirname(resolvedPath);
  if (/^result\.html?$/i.test(fileName) && path.basename(reportDirectory) === 'report') {
    const runName = path.basename(path.dirname(reportDirectory));
    if (runName) return `${runName}${path.extname(fileName).toLowerCase()}`;
  }
  return /^[A-Za-z0-9._-]+$/.test(fileName) ? fileName : fallback;
}

function skillReportArtifactFileName(row) {
  if (row.kind !== 'pytest-html') return row.file_name;
  const report = parseJson(row.report_payload_json, {});
  const declaration = (Array.isArray(report.artifacts) ? report.artifacts : []).find((artifact) => (
    artifact?.kind === row.kind && artifact.key === row.artifact_key
  ));
  return pytestArtifactDisplayFileName(declaration?.path || row.file_name, row.file_name);
}

function rowToSkillReportArtifact(row) {
  return {
    id: row.id,
    key: row.artifact_key,
    label: row.label,
    kind: row.kind,
    fileName: skillReportArtifactFileName(row),
    mediaType: row.media_type,
    bytes: Number(row.bytes),
    sha256: row.sha256,
    storageMode: row.storage_mode || 'managed-copy',
    url: `/api/sessions/${encodeURIComponent(row.task_id)}/skill-reports/${encodeURIComponent(row.report_id)}/artifacts/${encodeURIComponent(row.id)}`,
    ...(row.kind === 'feature-test-plan' ? { previewUrl: `/#/test-plan?artifact=${encodeURIComponent(
      `/api/sessions/${row.task_id}/skill-reports/${row.report_id}/artifacts/${row.id}`)}` } : {}),
    createdAt: row.created_at,
  };
}

function directSkillReportArtifacts(db, taskId, reportId) {
  return db.prepare(`
    SELECT artifact.*, report.payload_json AS report_payload_json
    FROM skill_report_artifacts artifact
    JOIN skill_reports report ON report.id=artifact.report_id AND report.task_id=artifact.task_id
    WHERE artifact.task_id=? AND artifact.report_id=? ORDER BY artifact.created_at, artifact.id
  `).all(taskId, reportId);
}

function skillReportArtifactDeclarationIdentity(artifact) {
  return JSON.stringify({
    key: String(artifact?.key || ''),
    kind: String(artifact?.kind || ''),
    path: path.normalize(String(artifact?.path || '')),
  });
}

function reusableSkillReportArtifacts(
  db,
  row,
  report = parseJson(row?.payload_json, {}),
  options = {},
) {
  const declarations = Array.isArray(report?.artifacts) ? report.artifacts : [];
  if (!row || !declarations.length) return { artifactsByKey: new Map(), sourceReportIds: [] };
  const currentJob = db.prepare('SELECT status FROM skill_report_artifact_jobs WHERE report_id=?').get(row.id);
  if (!options.allowCurrentJob && currentJob && currentJob.status !== 'completed') {
    return { artifactsByKey: new Map(), sourceReportIds: [] };
  }
  const directKeys = new Set(
    directSkillReportArtifacts(db, row.task_id, row.id).map((artifact) => artifact.artifact_key),
  );
  const missingDeclarations = new Map(declarations
    .filter((declaration) => !directKeys.has(declaration.key))
    .map((declaration) => [declaration.key, declaration]));
  if (!missingDeclarations.size) return { artifactsByKey: new Map(), sourceReportIds: [] };
  const artifactsByKey = new Map();
  const sourceReportIds = new Set();
  const candidates = db.prepare(`
    SELECT previous.*
    FROM skill_reports previous
    LEFT JOIN skill_report_artifact_jobs job ON job.report_id=previous.id
    WHERE previous.task_id=? AND previous.report_key=? AND previous.revision<?
      AND COALESCE(previous.step_run_id, '')=COALESCE(?, '')
      AND (job.report_id IS NULL OR job.status='completed')
    ORDER BY previous.revision DESC
  `).all(row.task_id, row.report_key, Number(row.revision), row.step_run_id || null);
  for (const candidate of candidates) {
    const candidateReport = parseJson(candidate.payload_json, {});
    const candidateDeclarations = new Map(
      (Array.isArray(candidateReport.artifacts) ? candidateReport.artifacts : [])
        .map((declaration) => [declaration.key, declaration]),
    );
    const candidateArtifacts = new Map(
      directSkillReportArtifacts(db, row.task_id, candidate.id)
        .map((artifact) => [artifact.artifact_key, artifact]),
    );
    for (const [key, declaration] of missingDeclarations) {
      const candidateDeclaration = candidateDeclarations.get(key);
      const artifact = candidateArtifacts.get(key);
      if (!artifact || skillReportArtifactDeclarationIdentity(candidateDeclaration)
        !== skillReportArtifactDeclarationIdentity(declaration)) continue;
      artifactsByKey.set(key, artifact);
      sourceReportIds.add(candidate.id);
      missingDeclarations.delete(key);
    }
    if (!missingDeclarations.size) break;
  }
  return { artifactsByKey, sourceReportIds: [...sourceReportIds] };
}

async function verifiedReusableSkillReportArtifacts(db, row, report, evidence, context = {}) {
  const reusable = reusableSkillReportArtifacts(db, row, report, { allowCurrentJob: true });
  const verifiedArtifactsByKey = new Map();
  const sourceReportIds = new Set();
  for (const declaration of report.artifacts) {
    const artifact = reusable.artifactsByKey.get(declaration.key);
    if (!artifact?.source_sha256) continue;
    const candidate = declaredArtifactCandidate(declaration, evidence, report.artifacts.length);
    const source = await readStablePytestArtifactFile(candidate.sourcePath, {
      label: `${candidate.label} source`,
    });
    if (hashBuffer(source) !== artifact.source_sha256) continue;
    if (artifact.kind === 'pytest-html' && artifact.storage_mode === 'in-place') {
      const repaired = await repairInPlaceSkillReportArtifactResources(row.task_id, artifact.id, {
        onProgress: context.renewLease,
      });
      if (repaired.unresolvedReferences) continue;
    }
    verifiedArtifactsByKey.set(declaration.key, artifact);
    sourceReportIds.add(artifact.report_id);
  }
  return { artifactsByKey: verifiedArtifactsByKey, sourceReportIds: [...sourceReportIds] };
}

function skillReportArtifacts(db, taskId, reportId) {
  const direct = directSkillReportArtifacts(db, taskId, reportId);
  const row = db.prepare('SELECT * FROM skill_reports WHERE task_id=? AND id=?').get(taskId, reportId);
  if (!row) return [];
  const report = parseJson(row.payload_json, {});
  const reusable = reusableSkillReportArtifacts(db, row, report);
  const directByKey = new Map(direct.map((artifact) => [artifact.artifact_key, artifact]));
  const resolved = (Array.isArray(report.artifacts) ? report.artifacts : []).map((declaration) => (
    directByKey.get(declaration.key) || reusable.artifactsByKey.get(declaration.key)
  )).filter(Boolean);
  const resolvedKeys = new Set(resolved.map((artifact) => artifact.artifact_key));
  for (const artifact of direct) {
    if (!resolvedKeys.has(artifact.artifact_key)) resolved.push(artifact);
  }
  return resolved.map(rowToSkillReportArtifact);
}

function registeredSkillReportArtifacts(db, row, report) {
  const externalAttemptId = String(report.executionEvidence?.externalAttemptId || '');
  if (!externalAttemptId) return [];
  const external = db.prepare(`
    SELECT *
    FROM external_attempts WHERE id=? AND task_id=?
  `).get(externalAttemptId, row.task_id);
  if (!external || (row.step_run_id && external.step_run_id !== row.step_run_id)) return [];
  const declarations = parseJson(external.artifact_declarations_json, []);
  return (['pending', 'running'].includes(report.status)
    ? declarations : retainedTerminalArtifacts(db, external, declarations))
    .filter((artifact) => artifact && typeof artifact === 'object'
      && ['pytest-html', 'failure-analysis-html', 'failure-analysis-markdown'].includes(artifact.kind))
    .map((artifact) => {
      const registered = {
        key: String(artifact.key || ''),
        kind: artifact.kind,
        fileName: artifact.kind === 'pytest-html'
          ? pytestArtifactDisplayFileName(artifact.path)
          : path.basename(String(artifact.path || '')),
        executionStatus: external.status,
        url: `/api/sessions/${encodeURIComponent(row.task_id)}`
          + `/external-attempts/${encodeURIComponent(externalAttemptId)}`
          + `/artifacts/${encodeURIComponent(String(artifact.key || ''))}`,
      };
      if (external.status === 'running' || artifact.kind !== 'pytest-html'
        || publishedExternalAttemptArtifact(db, row.task_id, externalAttemptId, artifact)) return registered;
      try {
        const preview = readTrackedArtifactPreview(String(artifact.path || ''), 64 * 1024);
        if (!preview || preview.size === 0) {
          return { ...registered, available: false, availabilityReason: 'empty_or_missing' };
        }
        if (!pytestHtmlHasReportDocument(preview.content)) {
          return { ...registered, available: false, availabilityReason: 'empty_or_placeholder' };
        }
      } catch {
        return { ...registered, available: false, availabilityReason: 'missing_or_unreadable' };
      }
      return registered;
    })
    .filter((artifact) => artifact.key && artifact.fileName);
}

function rowToSkillReport(row, db = null) {
  if (!row) return null;
  const report = parseJson(row.payload_json, {});
  return {
    id: row.id,
    sessionId: row.task_id,
    stepRunId: row.step_run_id || '',
    testRoundId: report.testRoundId || '',
    turnId: row.turn_id || '',
    attemptId: row.attempt_id || '',
    reportKey: row.report_key,
    revision: Number(row.revision),
    reportHash: row.report_hash,
    schemaVersion: Number(row.schema_version),
    skillId: row.skill_id,
    skillVersion: Number(row.skill_version),
    skillContentHash: row.skill_content_hash,
    reportType: row.report_type,
    status: row.status,
    title: row.title,
    summary: row.summary,
    observedAt: report.observedAt || '',
    countScope: report.countScope === 'execution' ? 'execution' : 'task',
    executionEvidence: report.executionEvidence || null,
    primaryExecution: report.primaryExecution || null,
    relatedReportKeys: Array.isArray(report.relatedReportKeys) ? report.relatedReportKeys : [],
    artifactDeclarations: Array.isArray(report.artifacts) ? report.artifacts : [],
    metrics: Array.isArray(report.metrics) ? report.metrics : [],
    sections: Array.isArray(report.sections) ? report.sections : [],
    artifacts: db ? skillReportArtifacts(db, row.task_id, row.id) : [],
    registeredArtifacts: db ? registeredSkillReportArtifacts(db, row, report) : [],
    publishedAt: row.published_at,
  };
}

function isPytestCommand(command) {
  return /(^|[^A-Za-z0-9_])pytest([^A-Za-z0-9_]|$)/i.test(String(command || ''));
}

function isUnresolvedArtifactPath(value) {
  return /(?:<[^>\r\n]+>|\$\{[^}\r\n]+\}|\$CODEX_[A-Z0-9_]+)/.test(String(value || ''));
}

function pytestHtmlCommandPaths(command) {
  if (!isPytestCommand(command)) return [];
  const option = /(?:^|\s)--html(?:\s*=\s*|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))/gi;
  const result = [];
  for (const match of String(command).matchAll(option)) {
    const value = String(match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (value && !/[\0\r\n$`]/.test(value) && !isUnresolvedArtifactPath(value)) result.push(value);
  }
  return result;
}

function pytestHtmlArtifact(declaration, sourcePath, artifactCount) {
  return {
    key: declaration.key,
    label: artifactCount > 1
      ? `Pytest HTML report: ${path.basename(sourcePath)}`
      : 'Pytest HTML report',
    kind: 'pytest-html',
    fileName: pytestArtifactDisplayFileName(sourcePath),
    mediaType: 'text/html; charset=utf-8',
    sourcePath: path.normalize(sourcePath),
  };
}

function failureAnalysisArtifact(declaration, sourcePath) {
  if (declaration.kind === 'feature-test-plan') return {
    key: declaration.key, label: 'Feature test plan', kind: declaration.kind,
    fileName: path.basename(sourcePath), mediaType: 'application/json; charset=utf-8', sourcePath: path.normalize(sourcePath),
  };
  const html = declaration.kind === 'failure-analysis-html';
  return {
    key: declaration.key,
    label: 'Failure analysis report',
    kind: declaration.kind,
    fileName: /^[A-Za-z0-9._-]+$/.test(path.basename(sourcePath))
      ? path.basename(sourcePath)
      : `failure-analysis.${html ? 'html' : 'md'}`,
    mediaType: html ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
    sourcePath: path.normalize(sourcePath),
  };
}

function resolvedRegularDirectory(directory, label) {
  const requested = path.resolve(String(directory || ''));
  let stat;
  try {
    stat = fs.lstatSync(requested);
  } catch (error) {
    if (error.code === 'ENOENT') throw statusError(`${label} does not exist`, 409);
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw statusError(`${label} must be a regular directory`, 409);
  }
  return fs.realpathSync(requested);
}

function assertArtifactWorkingDirectory(workingDirectory) {
  const forbiddenDirectories = [ROOT_DIR, DATA_DIR, BACKUP_DIR, RUNTIME_DIR].map((directory) => {
    try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
  });
  if (forbiddenDirectories.some((directory) => (
    pathContains(directory, workingDirectory) || pathContains(workingDirectory, directory)
  ))) {
    throw statusError('Artifact execution working directory overlaps platform storage', 409);
  }
}

function assertExternalTrackedPathSafe(targetPath, label = 'Tracked path') {
  const target = path.resolve(String(targetPath || ''));
  const forbiddenDirectories = [ROOT_DIR, DATA_DIR, BACKUP_DIR, RUNTIME_DIR].map((directory) => {
    try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
  });
  if (forbiddenDirectories.some((directory) => pathContains(directory, target))) {
    throw statusError(`${label} must not point into platform storage`, 409);
  }
  // A legacy caller may omit workingDirectory, so the path itself can be
  // outside the declared task root. Resolve existing ancestors as well to
  // reject a symlink that redirects a missing evidence file into storage.
  let probe = target;
  while (true) {
    try {
      const resolved = fs.realpathSync(probe);
      if (forbiddenDirectories.some((directory) => pathContains(directory, resolved))) {
        throw statusError(`${label} must not point into platform storage`, 409);
      }
      break;
    } catch (error) {
      if (error.statusCode) throw error;
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return target;
}

function skillReportExternalAttempt(db, taskId, report) {
  const externalAttemptId = String(report.executionEvidence?.externalAttemptId || '');
  if (!externalAttemptId) return null;
  const row = db.prepare('SELECT * FROM external_attempts WHERE id=? AND task_id=?')
    .get(externalAttemptId, taskId);
  if (!row) {
    throw statusError('Skill report executionEvidence does not belong to this task', 409);
  }
  if (!row.step_run_id) {
    throw statusError('Skill report executionEvidence is not bound to a Step Run', 409);
  }
  return row;
}

function skillReportCommandExecution(db, taskId, report) {
  const id = report.executionEvidence?.commandExecutionId;
  if (!id) return null;
  const row = db.prepare('SELECT * FROM command_executions WHERE id=? AND task_id=?').get(id, taskId);
  if (!row) throw statusError('Skill report commandExecutionId does not belong to this task', 409);
  return row;
}

function commandArtifactExecutionEvidence(db, taskId, report) {
  const row = skillReportCommandExecution(db, taskId, report);
  const attempt = db.prepare('SELECT turn_id FROM attempts WHERE id=? AND task_id=?').get(row.attempt_id, taskId);
  if (!row.turn_id || !attempt || attempt.turn_id !== row.turn_id) {
    throw statusError('Artifact commandExecutionId has an invalid Task, Turn, or Attempt lineage', 409);
  }
  if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(row.status) || !row.finished_at) {
    throw statusError('Artifact commandExecutionId must identify a terminal foreground execution', 409);
  }
  const commandWorkingDirectory = resolvedRegularDirectory(row.working_directory || row.configured_working_directory,
    'Artifact execution working directory');
  const task = db.prepare('SELECT workspace_mode,session_root FROM tasks WHERE id=?').get(taskId);
  // Session commands can deliberately write reports next to their source and
  // output trees. Shared checkouts keep the recorded command directory scope.
  const workingDirectory = task.workspace_mode === 'session-clone'
    ? resolvedRegularDirectory(task.session_root, 'Task Session directory') : commandWorkingDirectory;
  assertArtifactWorkingDirectory(workingDirectory);
  return { commandExecutionId: row.id, workingDirectory, commandWorkingDirectory,
    command: row.command, registeredArtifacts: [] };
}

function retainedTerminalArtifacts(db, externalAttempt, declarations) {
  if (!externalAttempt || externalAttempt.status !== 'failed'
    || !db.prepare(`SELECT 1 FROM external_attempts
      WHERE task_id=? AND step_run_id=? AND chain_key=? AND generation>? AND status='succeeded' LIMIT 1`)
      .get(externalAttempt.task_id, externalAttempt.step_run_id, externalAttempt.chain_key, externalAttempt.generation)) {
    return declarations;
  }
  return declarations.filter(artifact => {
    if (artifact?.kind !== 'pytest-html' || typeof artifact.path !== 'string' || !path.isAbsolute(artifact.path)) return true;
    try {
      const stat = fs.lstatSync(artifact.path);
      if (stat.isFile() && stat.size > 0) return true;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return true;
    }
    // A shared-mode source may be gone after archival. Keep its published copy.
    return Boolean(publishedExternalAttemptArtifact(db, externalAttempt.task_id, externalAttempt.id, artifact));
  });
}

function mergeRegisteredTerminalArtifacts(db, report, externalAttempt) {
  if (!externalAttempt || ['pending', 'running'].includes(report.status)) return report;
  const registered = parseJson(externalAttempt.artifact_declarations_json, []);
  if (!registered.length) return report;
  const artifacts = [...report.artifacts];
  for (const declaration of registered) {
    const sameKey = artifacts.find((artifact) => artifact.key === declaration.key);
    const samePath = artifacts.find((artifact) => artifact.path === declaration.path);
    if (sameKey && (sameKey.path !== declaration.path || sameKey.kind !== declaration.kind)) {
      throw statusError(`Registered artifact key ${declaration.key} conflicts with the terminal report`, 409);
    }
    if (samePath && (samePath.key !== declaration.key || samePath.kind !== declaration.kind)) {
      throw statusError(`Registered artifact path ${declaration.path} conflicts with the terminal report`, 409);
    }
    if (!sameKey) artifacts.push(declaration);
  }
  return normalizeSkillReport({ ...report, artifacts: retainedTerminalArtifacts(db, externalAttempt, artifacts) });
}

function declaredArtifactExecutionEvidence(db, taskId, report, reportStepRunId) {
  const declarations = Array.isArray(report?.artifacts) ? report.artifacts : [];
  if (!declarations.length) return null;
  if (report.executionEvidence?.commandExecutionId) return commandArtifactExecutionEvidence(db, taskId, report);
  const row = skillReportExternalAttempt(db, taskId, report);
  const externalAttemptId = row.id;
  if (row.step_run_id !== reportStepRunId) {
    throw statusError('Artifact executionEvidence belongs to a different Step Run', 409);
  }
  if (!row.origin_turn_id || !row.origin_attempt_id) {
    throw statusError('Artifact executionEvidence is missing its originating Turn or Attempt', 409);
  }
  const originAttempt = db.prepare('SELECT turn_id FROM attempts WHERE id=? AND task_id=?')
    .get(row.origin_attempt_id, taskId);
  if (!originAttempt || originAttempt.turn_id !== row.origin_turn_id) {
    throw statusError('Artifact executionEvidence has an invalid Task, Turn, or Attempt lineage', 409);
  }
  const observation = inspectExternalAttempt(rowToExternalAttempt(row));
  if (!observation.terminal || !['succeeded', 'failed'].includes(observation.status)) {
    throw statusError('Artifact executionEvidence must identify a terminal background execution', 409);
  }
  const evidenceWorkingDirectory = String(
    observation.meta?.work_dir
    || observation.meta?.working_directory
    || observation.meta?.workingDirectory
    || '',
  ).trim();
  if (!path.isAbsolute(evidenceWorkingDirectory)) {
    throw statusError('Artifact executionEvidence META must contain an absolute working directory', 409);
  }
  const workingDirectory = resolvedRegularDirectory(
    evidenceWorkingDirectory,
    'Artifact execution working directory',
  );
  assertArtifactWorkingDirectory(workingDirectory);
  const commandEvidence = backgroundCommandEvidence(row.log_path);
  if (!String(commandEvidence.command || '').trim()) {
    throw statusError('Artifact executionEvidence is missing its background command evidence', 409);
  }
  return {
    externalAttemptId,
    workingDirectory,
    command: commandEvidence.command,
    registeredArtifacts: parseJson(row.artifact_declarations_json, []),
  };
}

function inferredPytestArtifactKey(sourcePath, index, count) {
  if (count === 1) return 'pytest-html';
  const stem = path.basename(sourcePath, path.extname(sourcePath))
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 110);
  return `${stem || 'pytest-html'}-${index + 1}`;
}

function autoRegisterPytestHtmlArtifacts(db, taskId, report, externalAttempt) {
  if (!externalAttempt || !report.primaryExecution) return externalAttempt;
  // Explicit terminal declarations still go through the existing evidence checks.
  // Automatic discovery is for the common running-report -> terminal-reconciliation path.
  if (Array.isArray(report.artifacts) && report.artifacts.length) return externalAttempt;
  const reportWorkingDirectory = String(report.primaryExecution.workingDirectory || '').trim();
  if (!path.isAbsolute(reportWorkingDirectory)) return externalAttempt;

  const observation = inspectExternalAttempt(rowToExternalAttempt(externalAttempt));
  const evidenceWorkingDirectory = String(
    observation.meta?.work_dir
      || observation.meta?.working_directory
      || observation.meta?.workingDirectory
      || '',
  ).trim();
  if (!path.isAbsolute(evidenceWorkingDirectory)) return externalAttempt;

  let reportRoot;
  let evidenceRoot;
  try {
    reportRoot = resolvedRegularDirectory(reportWorkingDirectory, 'Artifact execution working directory');
    evidenceRoot = resolvedRegularDirectory(evidenceWorkingDirectory, 'Artifact execution working directory');
  } catch {
    return externalAttempt;
  }
  if (reportRoot !== evidenceRoot) return externalAttempt;
  try {
    assertArtifactWorkingDirectory(evidenceRoot);
  } catch {
    return externalAttempt;
  }

  const reportPaths = [...new Set(pytestHtmlCommandPaths(report.primaryExecution.command)
    .filter((reportPath) => /\.html?$/i.test(reportPath))
    .map((reportPath) => path.resolve(reportWorkingDirectory, reportPath)))]
    .filter((sourcePath) => pathContains(evidenceRoot, sourcePath));
  if (!reportPaths.length) return externalAttempt;

  const registered = parseJson(externalAttempt.artifact_declarations_json, []);
  const declarations = [...registered];
  let changed = false;
  for (const [index, sourcePath] of reportPaths.entries()) {
    if (declarations.some((artifact) => artifact?.path === sourcePath)) continue;
    const keyBase = inferredPytestArtifactKey(sourcePath, index, reportPaths.length);
    let key = keyBase;
    let suffix = 2;
    while (declarations.some((artifact) => artifact?.key === key)) {
      const suffixText = `-${suffix}`;
      key = `${keyBase.slice(0, 128 - suffixText.length)}${suffixText}`;
      suffix += 1;
    }
    declarations.push({
      key,
      kind: 'pytest-html',
      path: sourcePath,
    });
    changed = true;
  }
  if (!changed) return externalAttempt;

  const normalized = normalizeExternalArtifactDeclarations(declarations, evidenceRoot);
  assertExternalArtifactPathsUnclaimed(db, taskId, normalized);
  const now = nowIso();
  db.prepare(`
    UPDATE external_attempts
    SET artifact_declarations_json=?, updated_at=?
    WHERE id=? AND task_id=?
  `).run(JSON.stringify(normalized), now, externalAttempt.id, taskId);
  insertSessionWorklog(db, taskId, {
    turnId: externalAttempt.origin_turn_id || null,
    kind: 'external.attempt.artifacts.auto_registered',
    message: `Auto-registered ${normalized.length - registered.length} pytest HTML artifact(s) from the report command`,
    payload: {
      externalAttemptId: externalAttempt.id,
      artifactDeclarations: normalized,
      source: 'skill-report.primaryExecution.command',
    },
    actor: 'platform',
  });
  return {
    ...externalAttempt,
    artifact_declarations_json: JSON.stringify(normalized),
  };
}

function declaredArtifactCandidate(declaration, evidence, artifactCount) {
  const sourcePath = path.resolve(declaration.path);
  if (!pathContains(evidence.workingDirectory, sourcePath)) {
    throw statusError(`${declaration.kind} artifact must remain inside its execution working directory`, 409);
  }
  if (declaration.kind === 'pytest-html') {
    const registered = evidence.registeredArtifacts || [];
    if (registered.length) {
      if (!registered.some((artifact) => artifact.key === declaration.key
        && artifact.kind === declaration.kind && artifact.path === sourcePath)) {
        throw statusError(`pytest-html artifact ${declaration.key} was not registered by its executionEvidence`, 409);
      }
    } else {
      const evidencedPaths = pytestHtmlCommandPaths(evidence.command).map((reportPath) => (
        path.resolve(evidence.commandWorkingDirectory || evidence.workingDirectory, reportPath)
      ));
      if (!evidencedPaths.includes(sourcePath)) {
        throw statusError(`pytest-html artifact ${declaration.key} is not an exact --html output of its executionEvidence`, 409);
      }
    }
    return {
      ...pytestHtmlArtifact(declaration, sourcePath, artifactCount),
      workingDirectory: evidence.workingDirectory,
      externalAttemptId: evidence.externalAttemptId,
    };
  }
  return {
    ...failureAnalysisArtifact(declaration, sourcePath),
    workingDirectory: evidence.workingDirectory,
    externalAttemptId: evidence.externalAttemptId,
  };
}

function fileStatFingerprint(stat) {
  return [
    stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs,
  ].map(String).join(':');
}

async function readStablePytestArtifactFile(filePath, options = {}) {
  const label = String(options.label || 'Pytest HTML resource');
  const maxBytes = Number(options.maxBytes || MAX_SKILL_REPORT_ARTIFACT_BYTES);
  const opened = await openRegularFileForRead(filePath, {
    label,
    missingCode: 'REPORT_ARTIFACT_SOURCE_MISSING',
  });
  try {
    if (opened.bytes > maxBytes) {
      throw statusError(`${label} exceeds ${maxBytes} bytes`, 413);
    }
    const content = Buffer.allocUnsafe(opened.bytes);
    let position = 0;
    while (position < content.length) {
      const { bytesRead } = await opened.handle.read(
        content,
        position,
        content.length - position,
        position,
      );
      if (!bytesRead) throw statusError(`${label} changed while it was read`, 409);
      position += bytesRead;
    }
    const [handleAfter, pathAfter] = await Promise.all([
      opened.handle.stat({ bigint: true }),
      fs.promises.lstat(filePath, { bigint: true }),
    ]);
    const expected = fileStatFingerprint(opened.stat);
    if (fileStatFingerprint(handleAfter) !== expected
      || fileStatFingerprint(pathAfter) !== expected) {
      throw statusError(`${label} changed while it was read`, 409);
    }
    return content;
  } finally {
    await opened.handle.close();
  }
}

function pytestHtmlHasActiveReloadPrompt(content) {
  const html = Buffer.isBuffer(content) ? content.toString('utf8') : String(content || '');
  const openingTags = html.match(/<div\b[^>]*>/gi) || [];
  return openingTags.some((tag) => {
    const classMatch = /\bclass\s*=\s*(["'])(.*?)\1/i.exec(tag);
    if (!classMatch) return false;
    const classes = classMatch[2].split(/\s+/).filter(Boolean);
    return classes.includes('summary__reload__button') && !classes.includes('hidden');
  });
}

function pytestHtmlHasReportDocument(content) {
  const html = Buffer.isBuffer(content) ? content.toString('utf8') : String(content || '');
  if (!html.trim()) return false;
  return /<!doctype\b|<html\b|<head\b|<body\b/i.test(html);
}

function assertCompletedPytestHtml(content, label) {
  if (pytestHtmlHasActiveReloadPrompt(content)) {
    throw statusError(`${label} is incomplete: pytest is still running`, 409);
  }
  assertPytestHtmlDocument(content, label);
}

function assertPytestHtmlDocument(content, label) {
  if (!pytestHtmlHasReportDocument(content)) {
    throw statusError(`${label} is empty or was not generated by pytest-html`, 409);
  }
}

function htmlAttribute(tag, name) {
  const escapedName = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `(?:^|\\s)${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\u0060]+))`,
    'i',
  ).exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
}

function decodeHtmlEntities(value) {
  const named = {
    amp: '&', apos: "'", gt: '>', lt: '<', quot: '"',
  };
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(Number(decimal)))
    .replace(/&(amp|apos|gt|lt|quot);/gi, (_, name) => named[name.toLowerCase()]);
}

function decodeLocalArtifactReference(value, label) {
  const decodedHtml = decodeHtmlEntities(value);
  let decoded;
  try {
    decoded = decodeURIComponent(decodedHtml.split(/[?#]/, 1)[0]);
  } catch {
    throw statusError(`${label} has invalid URL encoding`, 409);
  }
  if (!decoded || /[\0\r\n]/.test(decoded)) {
    throw statusError(`${label} has an invalid local path`, 409);
  }
  if (path.isAbsolute(decoded)
    || decoded.startsWith('//')
    || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(decoded)) {
    throw statusError(`${label} must use a local relative path`, 409);
  }
  return decoded;
}

const PYTEST_CSS_ASSET_MEDIA_TYPES = new Map([
  ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.eot', 'application/vnd.ms-fontobject'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.otf', 'font/otf'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.ttf', 'font/ttf'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);
const PYTEST_LOG_REFERENCE = /\blogs\/([A-Za-z0-9][A-Za-z0-9._-]*\.(?:txt|html?))\b/g;

async function readPytestLocalResource(reference, baseDirectory, containmentRoot, label) {
  const relativePath = decodeLocalArtifactReference(reference, label);
  const resourcePath = path.resolve(baseDirectory, relativePath);
  if (!pathContains(containmentRoot, resourcePath)) {
    throw statusError(`${label} must remain inside the execution working directory`, 409);
  }
  let resourceStat;
  try {
    resourceStat = await fs.promises.lstat(resourcePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const missing = statusError(`${label} does not exist: ${reference}`, 409);
      missing.pytestResourceMissing = true;
      throw missing;
    }
    throw error;
  }
  if (!resourceStat.isFile() || resourceStat.isSymbolicLink()) {
    throw statusError(`${label} must be a regular file`, 409);
  }
  const resolvedPath = await fs.promises.realpath(resourcePath);
  if (!pathContains(containmentRoot, resolvedPath)) {
    throw statusError(`${label} must remain inside the execution working directory`, 409);
  }
  try {
    return {
      content: await readStablePytestArtifactFile(resolvedPath, { label }),
      resolvedPath,
    };
  } catch (error) {
    if (!error.statusCode) error.statusCode = 409;
    throw error;
  }
}

async function readPytestLocalResourceFromDirectories(
  reference,
  directories,
  containmentRoot,
  label,
) {
  let missingError = null;
  for (const directory of directories) {
    try {
      return await readPytestLocalResource(reference, directory, containmentRoot, label);
    } catch (error) {
      if (!error.pytestResourceMissing) throw error;
      missingError ||= error;
    }
  }
  throw missingError || statusError(`${label} does not exist: ${reference}`, 409);
}

async function inlinePytestCssAssets(css, stylesheetPath, containmentRoot) {
  if (/(?:^|[;}\s])@import\s/i.test(css)) {
    throw statusError('Pytest HTML stylesheet must not use @import', 409);
  }
  const matches = [...css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)];
  if (!matches.length) return css;
  const replacements = [];
  for (const match of matches) {
    const reference = String(match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!reference || reference.startsWith('#') || /^(?:data|blob):/i.test(reference)) continue;
    const asset = await readPytestLocalResource(
      reference,
      path.dirname(stylesheetPath),
      containmentRoot,
      'Pytest HTML stylesheet asset',
    );
    const mediaType = PYTEST_CSS_ASSET_MEDIA_TYPES.get(
      path.extname(decodeLocalArtifactReference(reference, 'Pytest HTML stylesheet asset')).toLowerCase(),
    );
    if (!mediaType) {
      throw statusError(`Pytest HTML stylesheet asset type is not supported: ${reference}`, 409);
    }
    replacements.push({
      index: match.index,
      length: match[0].length,
      value: `url("data:${mediaType};base64,${asset.content.toString('base64')}")`,
    });
  }
  let transformed = css;
  for (const replacement of replacements.reverse()) {
    transformed = transformed.slice(0, replacement.index)
      + replacement.value
      + transformed.slice(replacement.index + replacement.length);
  }
  return transformed;
}

async function inlinePytestScriptAssets(html, sourceDirectories, containmentRoot) {
  const scriptTags = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)[^>]*>\s*<\/script\s*>/gi)];
  if (!scriptTags.length) return html;
  const replacements = [];
  const scriptCache = new Map();
  for (const match of scriptTags) {
    const src = htmlAttribute(match[0], 'src');
    if (!src || /^(?:data|blob):/i.test(src)
      || src.startsWith('//')
      || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(src)) continue;
    const script = await readPytestLocalResourceFromDirectories(
      src,
      sourceDirectories,
      containmentRoot,
      'Pytest HTML script',
    );
    let content = scriptCache.get(script.resolvedPath);
    if (content == null) {
      content = script.content.toString('utf8').replace(/<\/script/gi, '<\\/script');
      scriptCache.set(script.resolvedPath, content);
    }
    replacements.push({
      index: match.index,
      length: match[0].length,
      value: `<script>${content}</script>`,
    });
  }
  let transformed = html;
  for (const replacement of replacements.reverse()) {
    transformed = transformed.slice(0, replacement.index)
      + replacement.value
      + transformed.slice(replacement.index + replacement.length);
  }
  return transformed;
}

const PYTEST_MEDIA_TYPES = new Map([
  ['.aac', 'audio/aac'],
  ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.flv', 'video/x-flv'],
  ['.gif', 'image/gif'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.m3u8', 'application/vnd.apple.mpegurl'],
  ['.m4a', 'audio/mp4'],
  ['.m4s', 'video/iso.segment'],
  ['.m4v', 'video/x-m4v'],
  ['.mov', 'video/quicktime'],
  ['.mp3', 'audio/mpeg'],
  ['.mp4', 'video/mp4'],
  ['.mpd', 'application/dash+xml'],
  ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.ts', 'video/mp2t'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.vtt', 'text/vtt; charset=utf-8'],
  ['.wav', 'audio/wav'],
  ['.webm', 'video/webm'],
  ['.webp', 'image/webp'],
]);
const PYTEST_IMAGE_EXTENSIONS = new Set([
  '.avif', '.bmp', '.gif', '.jpeg', '.jpg', '.png', '.svg', '.webp',
]);
const EXTERNAL_ARTIFACT_MEDIA_TYPES = new Map([
  ...PYTEST_MEDIA_TYPES,
  ['.css', 'text/css; charset=utf-8'],
  ['.eot', 'application/vnd.ms-fontobject'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.otf', 'font/otf'],
  ['.ttf', 'font/ttf'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);
const PYTEST_MEDIA_ATTRIBUTE_REFERENCE = /\b(?:href|data-src|src)\s*=\s*(?:"|'|\\?&(?:#34|quot);)((?:\.\.\/|\.\/)?(?:[A-Za-z0-9_%+@(),.-]+\/)*[A-Za-z0-9_%+@(),.-]+\.(?:aac|avif|bmp|flv|gif|jpe?g|m3u8|m4a|m4s|m4v|mov|mp3|mp4|mpd|ogg|opus|png|svg|ts|vtt|wav|webm|webp)(?:\?[^"'\\<>\s&]*)?(?:#[^"'\\<>\s&]*)?)/gi;
const PYTEST_CASE_SOURCE_REFERENCE = /\bdata-case-source\s*=\s*(?:"|'|\\?&(?:#34|quot);)((?:\.\.\/|\.\/)?(?:[A-Za-z0-9_%+@(),.-]+\/)*[A-Za-z0-9_%+@(),.-]+\.js)/gi;

function pytestMediaResourceUrl(taskId, reportId, artifactId, resourceId) {
  return `/api/sessions/${encodeURIComponent(taskId)}`
    + `/skill-reports/${encodeURIComponent(reportId)}`
    + `/artifacts/${encodeURIComponent(artifactId)}`
    + `/resources/${encodeURIComponent(resourceId)}`;
}

async function resolvePytestMediaResource(reference, baseDirectory, containmentRoot) {
  const relativePath = decodeLocalArtifactReference(reference, 'Pytest HTML media');
  const resourcePath = path.resolve(baseDirectory, relativePath);
  if (!pathContains(containmentRoot, resourcePath)) {
    throw statusError('Pytest HTML media must remain inside the execution working directory', 409);
  }
  let stat;
  try {
    stat = await fs.promises.lstat(resourcePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const missing = statusError(`Pytest HTML media does not exist: ${reference}`, 409);
      missing.pytestResourceMissing = true;
      throw missing;
    }
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw statusError('Pytest HTML media must be a regular file', 409);
  }
  const resolvedPath = await fs.promises.realpath(resourcePath);
  if (!pathContains(containmentRoot, resolvedPath)) {
    throw statusError('Pytest HTML media must remain inside the execution working directory', 409);
  }
  return resolvedPath;
}

async function hardLinkedPytestArtifactDirectories(sourcePath, containmentRoot) {
  const resolvedSourcePath = path.resolve(sourcePath);
  if (!pathContains(containmentRoot, resolvedSourcePath)) return [];
  let sourceStat;
  try {
    sourceStat = await fs.promises.lstat(resolvedSourcePath);
  } catch {
    return [];
  }
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || Number(sourceStat.nlink) < 2) return [];

  const directories = new Set();
  let variableDirectory = path.dirname(resolvedSourcePath);
  while (variableDirectory !== containmentRoot && pathContains(containmentRoot, variableDirectory)) {
    const parent = path.dirname(variableDirectory);
    if (!pathContains(containmentRoot, parent)) break;
    const suffix = path.relative(variableDirectory, resolvedSourcePath);
    let entries;
    try {
      entries = await fs.promises.readdir(parent, { withFileTypes: true });
    } catch {
      variableDirectory = parent;
      continue;
    }
    if (entries.length <= MAX_PYTEST_ARTIFACT_ALIAS_ENTRIES) {
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const sibling = path.join(parent, entry.name);
        if (sibling === variableDirectory) continue;
        const candidate = path.join(sibling, suffix);
        let candidateStat;
        try {
          candidateStat = await fs.promises.lstat(candidate);
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
          throw error;
        }
        if (candidateStat.isFile()
          && !candidateStat.isSymbolicLink()
          && candidateStat.dev === sourceStat.dev
          && candidateStat.ino === sourceStat.ino) {
          directories.add(path.dirname(candidate));
        }
      }
    }
    variableDirectory = parent;
  }
  return [...directories].sort();
}

async function pytestArtifactResourceDirectories(sourcePath, containmentRoot) {
  return [
    path.dirname(sourcePath),
    ...await hardLinkedPytestArtifactDirectories(sourcePath, containmentRoot),
  ];
}

async function resolvePytestMediaResourceFromDirectories(reference, directories, containmentRoot) {
  let missingError = null;
  for (const directory of directories) {
    try {
      return await resolvePytestMediaResource(reference, directory, containmentRoot);
    } catch (error) {
      if (!error.pytestResourceMissing) throw error;
      missingError ||= error;
    }
  }
  throw missingError || statusError(`Pytest HTML media does not exist: ${reference}`, 409);
}

function pytestImageExtraReferences(html) {
  const references = new Set();
  const addImageExtra = (extra) => {
    if (extra?.format_type === 'image' && typeof extra.content === 'string') {
      const reference = extra.content.trim();
      if (reference && !reference.startsWith('//')
        && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(reference)) {
        let decodedPath = '';
        try {
          decodedPath = decodeURIComponent(reference.split(/[?#]/, 1)[0]);
        } catch {}
        if (PYTEST_IMAGE_EXTENSIONS.has(path.extname(decodedPath).toLowerCase())) {
          references.add(reference);
        }
      }
    }
  };
  for (const match of html.matchAll(/<[^>]+\bdata-jsonblob\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>/gi)) {
    const encoded = htmlAttribute(match[0], 'data-jsonblob');
    if (!encoded) continue;
    try {
      const payload = JSON.parse(decodeHtmlEntities(encoded));
      const tests = payload?.tests;
      if (!tests || typeof tests !== 'object' || Array.isArray(tests)) continue;
      for (const results of Object.values(tests)) {
        if (!Array.isArray(results)) continue;
        for (const result of results) {
          if (Array.isArray(result?.extras)) result.extras.forEach(addImageExtra);
        }
      }
    } catch {
      // Malformed report state is left to pytest-html; other explicit resources still archive.
    }
  }
  return references;
}

function mediaReferencesInHtml(html) {
  const references = new Set();
  for (const match of html.matchAll(PYTEST_MEDIA_ATTRIBUTE_REFERENCE)) {
    references.add(match[1]);
    if (references.size > MAX_PYTEST_MEDIA_RESOURCES) {
      throw statusError(`Pytest HTML references more than ${MAX_PYTEST_MEDIA_RESOURCES} media resources`, 413);
    }
  }
  for (const reference of pytestImageExtraReferences(html)) {
    references.add(reference);
    if (references.size > MAX_PYTEST_MEDIA_RESOURCES) {
      throw statusError(`Pytest HTML references more than ${MAX_PYTEST_MEDIA_RESOURCES} media resources`, 413);
    }
  }
  return [...references];
}

function manifestReferences(content, extension) {
  const references = [];
  if (extension === '.m3u8') {
    for (const match of content.matchAll(/\bURI\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
      references.push(match[1] ?? match[2]);
    }
    for (const line of content.split(/\r?\n/)) {
      const value = line.trim();
      if (value && !value.startsWith('#')) references.push(value);
    }
  } else if (extension === '.mpd') {
    for (const match of content.matchAll(/\b(?:media|initialization|sourceURL|href)\s*=\s*"([^"]+)"/gi)) {
      if (!match[1].includes('$')) references.push(match[1]);
    }
    for (const match of content.matchAll(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL\s*>/gi)) {
      references.push(match[1].trim());
    }
  }
  return [...new Set(references)];
}

const DASH_TEMPLATE_VARIABLE = /\$(RepresentationID|Number|Bandwidth|Time|SubNumber)(?:%0(\d+)d)?\$/g;

function escapeRegexPattern(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeXmlAttributeValue(value) {
  return String(value || '')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function xmlAttributeValue(attributes, name) {
  const escapedName = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `\\b${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
    'i',
  ).exec(String(attributes || ''));
  return decodeXmlAttributeValue(match ? (match[1] ?? match[2] ?? '') : '');
}

function xmlEscapeAttribute(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function removeXmlAttributes(attributes, names) {
  const namesPattern = names.map((name) => String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return String(attributes || '').replace(
    new RegExp(`\\s+(?:${namesPattern})\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'gi'),
    '',
  );
}

function dashTemplatePattern(template, representation) {
  const marker = '\u0000';
  const value = String(template || '').replace(/\$\$/g, marker);
  let pattern = '^';
  let cursor = 0;
  DASH_TEMPLATE_VARIABLE.lastIndex = 0;
  for (const match of value.matchAll(DASH_TEMPLATE_VARIABLE)) {
    pattern += escapeRegexPattern(value.slice(cursor, match.index).replaceAll(marker, '$'));
    const variable = match[1];
    const width = match[2] ? Number(match[2]) : null;
    if (variable === 'RepresentationID') {
      pattern += representation.id ? escapeRegexPattern(representation.id) : '[^/]+';
    } else if (variable === 'Bandwidth') {
      pattern += representation.bandwidth ? escapeRegexPattern(representation.bandwidth) : '\\d+';
    } else if (width) {
      pattern += `\\d{${width}}`;
    } else {
      pattern += '\\d+';
    }
    cursor = match.index + match[0].length;
  }
  pattern += escapeRegexPattern(value.slice(cursor).replaceAll(marker, '$'));
  return new RegExp(pattern + '$');
}

function dashTemplateHasVariable(value) {
  DASH_TEMPLATE_VARIABLE.lastIndex = 0;
  return DASH_TEMPLATE_VARIABLE.test(String(value || ''));
}

function dashTemplateReferencePath(value) {
  return String(value || '').split(/[?#]/, 1)[0];
}

function dashTemplateStaticPath(template, representation) {
  return String(template || '').replace(/\$(RepresentationID|Bandwidth)\$/g, (_, variable) => {
    if (variable === 'RepresentationID') return String(representation.id || '');
    return String(representation.bandwidth || '');
  });
}

async function dashTemplateFiles(template, representation, baseDirectory, containmentRoot) {
  // `%0Nd` is DASH's formatting syntax, not URL escaping. Protect it while
  // decoding ordinary percent-encoded path characters.
  const protectedTemplate = String(template || '').replace(/%0(\d+)d/gi, '%250$1d');
  const decodedTemplate = decodeLocalArtifactReference(protectedTemplate, 'DASH media template');
  const directoryTemplate = path.posix.dirname(decodedTemplate);
  const directoryReference = dashTemplateStaticPath(directoryTemplate, representation);
  if (dashTemplateHasVariable(directoryReference)) {
    throw statusError(`DASH media template has an unsupported directory variable: ${template}`, 409);
  }
  const directory = path.resolve(baseDirectory, directoryReference);
  if (!pathContains(containmentRoot, directory)) {
    throw statusError('DASH media template must remain inside the execution working directory', 409);
  }
  const pattern = dashTemplatePattern(path.posix.basename(decodedTemplate), representation);
  let entries;
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw statusError(`DASH media template directory does not exist: ${template}`, 409);
    }
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !pattern.test(entry.name)) continue;
    const reference = path.posix.join(directoryReference, entry.name);
    const resolvedPath = await resolvePytestMediaResource(
      reference,
      baseDirectory,
      containmentRoot,
    );
    files.push({ reference, resolvedPath });
  }
  files.sort((left, right) => left.reference.localeCompare(right.reference, undefined, { numeric: true }));
  return files;
}

function applyTextReplacements(content, replacements) {
  return replacements
    .sort((left, right) => right.index - left.index)
    .reduce((result, replacement) => (
      result.slice(0, replacement.index)
      + replacement.value
      + result.slice(replacement.index + replacement.length)
    ), content);
}

async function rewriteDashManifest(
  content,
  manifestPath,
  containmentRoot,
  descriptorFor,
  archiveDescriptor,
  literalReplacements,
  warnings,
) {
  const representationPattern = /<Representation\b([^>]*?)>([\s\S]*?)<\/Representation\s*>/gi;
  const representationReplacements = [];
  for (const representationMatch of content.matchAll(representationPattern)) {
    const representation = {
      id: xmlAttributeValue(representationMatch[1], 'id'),
      bandwidth: xmlAttributeValue(representationMatch[1], 'bandwidth'),
    };
    const body = representationMatch[2];
    const templatePattern = /<SegmentTemplate\b([^>]*?)(?:\/>|>([\s\S]*?)<\/SegmentTemplate\s*>)/gi;
    const templateReplacements = [];
    for (const templateMatch of body.matchAll(templatePattern)) {
      const attributes = String(templateMatch[1] || '').replace(/\/\s*$/, '');
      const inner = String(templateMatch[2] || '');
      const media = xmlAttributeValue(attributes, 'media');
      const initialization = xmlAttributeValue(attributes, 'initialization');
      const mediaIsDynamic = dashTemplateHasVariable(media);
      const initializationIsDynamic = dashTemplateHasVariable(initialization);
      if (!mediaIsDynamic && !initializationIsDynamic) continue;

      let mediaDescriptors = [];
      let initializationDescriptor = null;
      try {
        if (mediaIsDynamic) {
          const files = await dashTemplateFiles(
            media,
            representation,
            path.dirname(manifestPath),
            containmentRoot,
          );
          mediaDescriptors = [];
          for (const file of files) {
            const descriptor = await descriptorFor(file.reference, path.dirname(manifestPath));
            await archiveDescriptor(descriptor);
            mediaDescriptors.push(descriptor);
          }
          if (!mediaDescriptors.length) {
            throw statusError(`DASH media template has no matching files: ${media}`, 409);
          }
        }
        if (initializationIsDynamic) {
          const files = await dashTemplateFiles(
            initialization,
            representation,
            path.dirname(manifestPath),
            containmentRoot,
          );
          if (!files.length) {
            throw statusError(`DASH initialization template has no matching files: ${initialization}`, 409);
          }
          initializationDescriptor = await descriptorFor(
            files[0].reference,
            path.dirname(manifestPath),
          );
          await archiveDescriptor(initializationDescriptor);
        }
      } catch (error) {
        if (error.artifactArchiveControlError) throw error;
        warnings.push(`${media || initialization}: ${String(error.message || error)}`);
        continue;
      }

      if (!mediaIsDynamic) {
        if (initializationDescriptor) literalReplacements.set(initialization, initializationDescriptor.url);
        continue;
      }

      const timeline = /<SegmentTimeline\b[\s\S]*?<\/SegmentTimeline\s*>/i.exec(inner)?.[0] || '';
      const initializationUrl = initializationDescriptor?.url
        || literalReplacements.get(initialization)
        || initialization;
      const children = [];
      if (initializationUrl) {
        children.push(`<Initialization sourceURL="${xmlEscapeAttribute(initializationUrl)}" />`);
      }
      if (timeline) children.push(timeline);
      for (const descriptor of mediaDescriptors) {
        children.push(`<SegmentURL media="${xmlEscapeAttribute(descriptor.url)}" />`);
      }
      const segmentList = `<SegmentList${removeXmlAttributes(attributes, ['media', 'initialization'])}>${children.join('')}</SegmentList>`;
      templateReplacements.push({
        index: templateMatch.index,
        length: templateMatch[0].length,
        value: segmentList,
      });
    }
    if (templateReplacements.length) {
      representationReplacements.push({
        index: representationMatch.index,
        length: representationMatch[0].length,
        value: applyTextReplacements(body, templateReplacements),
      });
    }
  }
  if (!representationReplacements.length) return content;
  let transformed = content;
  for (const replacement of representationReplacements.sort((left, right) => right.index - left.index)) {
    const original = content.slice(replacement.index, replacement.index + replacement.length);
    const bodyStart = original.indexOf('>') + 1;
    const bodyEnd = original.toLowerCase().lastIndexOf('</representation>');
    const prefix = original.slice(0, bodyStart);
    const suffix = original.slice(bodyEnd);
    transformed = transformed.slice(0, replacement.index)
      + prefix
      + replacement.value
      + suffix
      + transformed.slice(replacement.index + replacement.length);
  }
  return transformed;
}

function replaceLiteralReferences(content, replacements) {
  const references = [...replacements.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!references.length) return content;
  return content.replace(new RegExp(references.map(escapeRegexPattern).join('|'), 'g'),
    reference => replacements.get(reference));
}

async function archivePytestMediaResources(htmlContent, options) {
  const sourceHtml = htmlContent.toString('utf8');
  const referenceHtml = Buffer.isBuffer(options.referenceContent)
    ? options.referenceContent.toString('utf8')
    : String(options.referenceContent ?? sourceHtml);
  const descriptors = new Map();
  const countedMediaPaths = new Set();
  const warnings = [];
  const removedResource = ensureStorage().prepare(`SELECT bytes, sha256, managed_path, media_deleted_at
    FROM skill_report_artifact_resources
    WHERE id=? AND task_id=? AND media_deleted_at<>''`);
  const removedResourceByPath = ensureStorage().prepare(`SELECT bytes, sha256, managed_path, media_deleted_at
    FROM skill_report_artifact_resources
    WHERE task_id=? AND managed_path=? AND storage_mode='in-place' AND media_deleted_at<>''
    ORDER BY media_deleted_at DESC LIMIT 1`);
  const resourceProgress = async () => {
    try { await options.onProgress?.(); }
    catch (error) {
      error.artifactArchiveControlError = true;
      throw error;
    }
  };
  let lastProgressAt = 0;
  const mediaResourceLimit = Number.isInteger(options.mediaResourceLimit)
    ? Math.max(0, options.mediaResourceLimit)
    : MAX_PYTEST_MEDIA_RESOURCES;

  async function descriptorFor(reference, baseDirectory, descriptorOptions = {}) {
    const baseDirectories = Array.isArray(baseDirectory) ? baseDirectory : [baseDirectory];
    let resolvedPath;
    let deletedResource;
    try {
      resolvedPath = await resolvePytestMediaResourceFromDirectories(reference, baseDirectories, options.containmentRoot);
    } catch (error) {
      if (!options.inPlace || !error.pytestResourceMissing) throw error;
      const relativePath = decodeLocalArtifactReference(reference, 'Pytest HTML media');
      for (const directory of baseDirectories) {
        const candidate = path.resolve(directory, relativePath);
        if (!pathContains(options.containmentRoot, candidate)) continue;
        const deleted = removedResourceByPath.get(options.taskId, candidate);
        if (!deleted) continue;
        resolvedPath = candidate;
        deletedResource = deleted;
        break;
      }
      if (!deletedResource) throw error;
    }
    const countsTowardMediaLimit = descriptorOptions.countsTowardMediaLimit !== false;
    if (countsTowardMediaLimit && !countedMediaPaths.has(resolvedPath)) {
      if (countedMediaPaths.size >= mediaResourceLimit) {
        throw statusError(`Pytest HTML references more than ${mediaResourceLimit} media resources`, 413);
      }
      countedMediaPaths.add(resolvedPath);
    }
    const existing = descriptors.get(resolvedPath);
    if (existing) return existing;
    const extension = path.extname(resolvedPath).toLowerCase();
    const resourceId = `report-resource-${hashContent(`${options.artifactId}\0${resolvedPath}`).slice(0, 32)}`;
    const descriptor = {
      id: resourceId,
      resourceKey: path.relative(options.containmentRoot, resolvedPath).split(path.sep).join('/'),
      fileName: path.basename(resolvedPath),
      mediaType: EXTERNAL_ARTIFACT_MEDIA_TYPES.get(extension) || 'application/octet-stream',
      managedPath: skillReportArtifactResourceFile(
        options.taskId,
        options.reportId,
        options.artifactId,
        resourceId,
        extension,
      ),
      storageMode: options.inPlace ? 'in-place' : 'managed-copy',
      resolvedPath,
      extension,
      status: 'pending',
      url: pytestMediaResourceUrl(
        options.taskId,
        options.reportId,
        options.artifactId,
        resourceId,
      ),
    };
    if (options.inPlace) descriptor.managedPath = resolvedPath;
    if (deletedResource) Object.assign(descriptor, {
      bytes: deletedResource.bytes, sha256: deletedResource.sha256,
      deletedAt: deletedResource.media_deleted_at, status: 'done',
    });
    descriptors.set(resolvedPath, descriptor);
    return descriptor;
  }

  async function archiveDescriptor(descriptor) {
    if (descriptor.status === 'done' || descriptor.status === 'archiving') return descriptor;
    const removed = removedResource.get(descriptor.id, options.taskId);
    if (removed?.managed_path === descriptor.managedPath) {
      Object.assign(descriptor, {
        bytes: removed.bytes,
        sha256: removed.sha256,
        deletedAt: removed.media_deleted_at,
        status: 'done',
      });
      return descriptor;
    }
    if (Date.now() - lastProgressAt >= 1000) {
      await resourceProgress();
      lastProgressAt = Date.now();
    }
    descriptor.status = 'archiving';
    let archived;
    if (['.m3u8', '.mpd'].includes(descriptor.extension)) {
      const manifest = await readStablePytestArtifactFile(descriptor.resolvedPath, {
        label: 'Pytest HTML media manifest',
        maxBytes: MAX_PYTEST_MEDIA_MANIFEST_BYTES,
      });
      const sourceManifest = manifest.toString('utf8');
      descriptor.sourceBytes = manifest.length;
      descriptor.sourceSha256 = hashBuffer(manifest);
      const replacements = new Map();
      for (const reference of manifestReferences(sourceManifest, descriptor.extension)) {
        try {
          const dependency = await descriptorFor(reference, path.dirname(descriptor.resolvedPath));
          await archiveDescriptor(dependency);
          replacements.set(reference, dependency.url);
        } catch (error) {
          if (error.artifactArchiveControlError) throw error;
          warnings.push(`${reference}: ${String(error.message || error)}`);
        }
      }
      let transformedManifest = replaceLiteralReferences(sourceManifest, replacements);
      if (descriptor.extension === '.mpd') {
        transformedManifest = await rewriteDashManifest(
          transformedManifest,
          descriptor.resolvedPath,
          options.containmentRoot,
          descriptorFor,
          archiveDescriptor,
          replacements,
          warnings,
        );
      }
      const transformed = Buffer.from(
        replaceLiteralReferences(transformedManifest, replacements),
        'utf8',
      );
      if (options.inPlace) {
        archived = { bytes: manifest.length, sha256: hashBuffer(manifest), viewContent: transformed.toString('utf8') };
      } else {
        archived = await archiveBufferAtomically(transformed, descriptor.managedPath, { onProgress: resourceProgress });
      }
    } else {
      archived = options.inPlace
        ? await digestRegularFile(descriptor.resolvedPath, { onProgress: resourceProgress })
        : await archiveFileAtomically({
        sourcePath: descriptor.resolvedPath,
        destinationPath: descriptor.managedPath,
        onProgress: resourceProgress,
      });
    }
    if (options.inPlace && IN_PLACE_TEXT_EXTENSIONS.has(descriptor.extension)) {
      const content = await readStablePytestArtifactFile(descriptor.resolvedPath);
      if (content.length !== archived.bytes || hashBuffer(content) !== archived.sha256) {
        throw statusError('Pytest text resource changed while it was archived', 409);
      }
      descriptor.managedPath = await snapshotInPlaceArtifactText(options.taskId, descriptor.resolvedPath, content);
    }
    Object.assign(descriptor, archived, { status: 'done' });
    return descriptor;
  }

  if (!options.inPlace) ensureManagedDirectory(skillReportArtifactResourceDir(
    options.taskId,
    options.reportId,
    options.artifactId,
  ), { label: 'Skill report artifact resource directory' });
  const replacements = new Map();
  // A registered report may be a hard link under a sanitized alias directory.
  // Keep the declared report directory first, then use only exact hard-link
  // siblings as a fallback. This follows actual references without scanning
  // or copying an entire videos directory.
  const artifactDirectories = await pytestArtifactResourceDirectories(
    options.sourcePath,
    options.containmentRoot,
  );

  async function archiveReferences(references, descriptorOptions = {}) {
    for (const reference of new Set(references)) {
      try {
        const descriptor = await descriptorFor(
          reference,
          artifactDirectories,
          descriptorOptions,
        );
        await archiveDescriptor(descriptor);
        replacements.set(reference, descriptor.url);
      } catch (error) {
        if (error.artifactArchiveControlError) throw error;
        warnings.push(`${reference}: ${String(error.message || error)}`);
      }
    }
  }

  await archiveReferences(options.logReferences || [], { countsTowardMediaLimit: false });
  await archiveReferences([...referenceHtml.matchAll(PYTEST_CASE_SOURCE_REFERENCE)].map(match => match[1]),
    { countsTowardMediaLimit: false });
  await archiveReferences(mediaReferencesInHtml(referenceHtml));
  let archivedHtml = replaceLiteralReferences(sourceHtml, replacements);
  let checkView = null;
  const check = readVideoCheckReport(archivedHtml);
  if (check && !/^(?:\/|[A-Za-z][A-Za-z0-9+.-]*:)/.test(check.descriptor.source)) {
    const { descriptor, snapshot } = check;
    try {
      const summaryResource = await descriptorFor(descriptor.source, artifactDirectories, {
        countsTowardMediaLimit: false,
      });
      const summaryContent = await readStablePytestArtifactFile(summaryResource.resolvedPath, {
        label: 'Video Check results',
      });
      const summary = readVideoCheckSummaryScript(summaryContent.toString('utf8'));
      if (summary?.run_id !== descriptor.run_id) {
        throw statusError('Video Check results do not match the report run', 409);
      }
      const detailSources = new Set([summary, snapshot].flatMap((payload) => (
        Object.values(payload?.cases || {}).map((item) => item?.detail_source)
          .filter((source) => typeof source === 'string' && source)
      )));
      const detailReplacements = new Map();
      const sourceDirectory = path.posix.dirname(descriptor.source.split(/[?#]/, 1)[0]);
      const archiveJsonCompanion = async (resource) => {
        if (resource.extension !== '.js') return;
        try {
          const json = await descriptorFor(
            `${path.basename(resource.resolvedPath, '.js')}.json`,
            path.dirname(resource.resolvedPath),
            { countsTowardMediaLimit: false },
          );
          await archiveDescriptor(json);
        } catch (error) {
          if (error.artifactArchiveControlError) throw error;
          if (!error.pytestResourceMissing) warnings.push(`Video Check JSON: ${String(error.message || error)}`);
        }
      };
      for (const source of detailSources) {
        try {
          const relativePath = path.posix.join(sourceDirectory, source);
          const detail = await descriptorFor(relativePath, artifactDirectories, {
            countsTowardMediaLimit: false,
          });
          await archiveDescriptor(detail);
          await archiveJsonCompanion(detail);
          // pytest-html prepends the summary URL's directory to detail_source.
          detailReplacements.set(source, detail.id);
        } catch (error) {
          if (error.artifactArchiveControlError) throw error;
          warnings.push(`Video Check ${source}: ${String(error.message || error)}`);
        }
      }
      const rewriteDetails = (payload) => payload?.run_id === descriptor.run_id
        ? mapVideoCheckDetails(payload, (source) => detailReplacements.get(source) || source)
        : payload;
      const summaryView = videoCheckSummaryScript(rewriteDetails(summary));
      const archivedSummary = options.inPlace
        ? { bytes: summaryContent.length, sha256: hashBuffer(summaryContent), viewContent: summaryView }
        : await archiveBufferAtomically(Buffer.from(summaryView, 'utf8'), summaryResource.managedPath, { onProgress: resourceProgress });
      Object.assign(summaryResource, archivedSummary, { status: 'done' });
      await archiveJsonCompanion(summaryResource);
      archivedHtml = rewriteVideoCheckReport(archivedHtml, (settings) => (
        settings.run_id === descriptor.run_id && settings.source === descriptor.source
          ? { ...settings, source: summaryResource.url }
          : settings
      ), rewriteDetails);
      checkView = { runId: descriptor.run_id, source: summaryResource.url, details: [...detailReplacements] };
    } catch (error) {
      if (error.artifactArchiveControlError) throw error;
      warnings.push(`Video Check ${descriptor.source}: ${String(error.message || error)}`);
    }
  }
  return {
    content: Buffer.from(archivedHtml, 'utf8'),
    resources: [...descriptors.values()].filter((descriptor) => descriptor.status === 'done'),
    warnings,
    view: { replacements: [...replacements], check: checkView },
  };
}

const PYTEST_LOG_VIEWER_STYLE = [
  'html,body{margin:0;min-height:100%;background:#000!important;color:#fff!important;color-scheme:dark}',
  'body{box-sizing:border-box;padding:12px;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;overflow-wrap:anywhere}',
  'pre{margin:0;background:#000!important;color:#fff!important;font:inherit;white-space:pre-wrap}',
  '::selection{background:#0b84c6;color:#fff}',
].join('');
const PYTEST_REPORT_LOG_THEME = [
  '.logwrapper,.logwrapper .logexpander{background:#000!important;color:#fff!important}',
  '.logwrapper .log{background:#000!important;color:#fff!important;border-color:#222!important}',
].join('');
const PYTEST_LOG_VIEWER_DATA_URL_PREFIX = 'data:text/html;charset=utf-8;base64,';

function pytestLogViewerHtml(content) {
  const escaped = String(content || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="dark"><style>${PYTEST_LOG_VIEWER_STYLE}</style></head><body><pre>${escaped}</pre></body></html>`;
}

function pytestLogViewerDataUrl(content) {
  return `${PYTEST_LOG_VIEWER_DATA_URL_PREFIX}${Buffer.from(pytestLogViewerHtml(content), 'utf8').toString('base64')}`;
}

function injectPytestReportLogTheme(html) {
  const source = String(html);
  if (source.includes('data-codex-pytest-log-theme')
    || !/\b(?:logwrapper|logexpander)\b/i.test(source)) return source;
  const style = `<style data-codex-pytest-log-theme>${PYTEST_REPORT_LOG_THEME}</style>`;
  const closingHead = /<\/head\s*>/i.exec(source);
  if (closingHead) {
    return `${source.slice(0, closingHead.index)}${style}${source.slice(closingHead.index)}`;
  }
  const openingHead = /<head\b[^>]*>/i.exec(source);
  if (openingHead) {
    const insertionIndex = openingHead.index + openingHead[0].length;
    return `${source.slice(0, insertionIndex)}${style}${source.slice(insertionIndex)}`;
  }
  const openingHtml = /<html\b[^>]*>/i.exec(source);
  if (openingHtml) {
    const insertionIndex = openingHtml.index + openingHtml[0].length;
    return `${source.slice(0, insertionIndex)}<head>${style}</head>${source.slice(insertionIndex)}`;
  }
  const doctype = /^\s*<!doctype\s+html\s*>/i.exec(source);
  if (doctype) {
    return `${source.slice(0, doctype[0].length)}<head>${style}</head>${source.slice(doctype[0].length)}`;
  }
  return `${style}${source}`;
}

const OMITTED_PYTEST_LOG_DATA_URL = pytestLogViewerDataUrl('Log omitted: artifact size limit');

function replacePytestLogLinks(html, matches, replacements) {
  const fragments = [];
  let cursor = 0;
  for (const match of matches) {
    fragments.push(html.slice(cursor, match.index), replacements.get(match[0]));
    cursor = match.index + match[0].length;
  }
  fragments.push(html.slice(cursor));
  return fragments.join('');
}

async function preparePytestLogLinks(html, sourcePath, containmentRoot, options = {}) {
  const matches = [...html.matchAll(PYTEST_LOG_REFERENCE)];
  if (!matches.length) return { content: html, externalReferences: [] };
  const referenceCounts = new Map();
  for (const match of matches) {
    referenceCounts.set(match[0], Number(referenceCounts.get(match[0]) || 0) + 1);
  }
  const isHtmlLog = (reference) => ['.htm', '.html'].includes(
    path.extname(decodeLocalArtifactReference(reference, 'Pytest HTML log')).toLowerCase(),
  );
  const htmlLogReferences = [...referenceCounts.keys()].filter(isHtmlLog);
  const textMatches = matches.filter((match) => !isHtmlLog(match[0]));
  const textReferenceCounts = new Map(
    [...referenceCounts].filter(([reference]) => !isHtmlLog(reference)),
  );
  if (!textMatches.length) {
    return { content: html, externalReferences: htmlLogReferences };
  }

  let projectedBytes = Buffer.byteLength(html);
  const resolvedLogs = new Map();
  const logDataUrls = new Map();
  const sourceDirectories = options.sourceDirectories || [path.dirname(sourcePath)];
  for (const [reference, count] of textReferenceCounts) {
    const resolvedPath = await resolvePytestMediaResourceFromDirectories(
      reference,
      sourceDirectories,
      containmentRoot,
    );
    const stat = await fs.promises.lstat(resolvedPath);
    let encodedBytes = Number.MAX_SAFE_INTEGER;
    if (Number(stat.size) <= MAX_SKILL_REPORT_ARTIFACT_BYTES) {
      const content = await readStablePytestArtifactFile(resolvedPath, { label: 'Pytest HTML log' });
      const dataUrl = pytestLogViewerDataUrl(content);
      logDataUrls.set(reference, dataUrl);
      encodedBytes = Buffer.byteLength(dataUrl);
    }
    projectedBytes += (encodedBytes - Buffer.byteLength(reference)) * count;
    resolvedLogs.set(reference, resolvedPath);
  }

  if (projectedBytes > MAX_SKILL_REPORT_ARTIFACT_BYTES) {
    if (options.omitOversizedLogs) {
      return {
        content: replacePytestLogLinks(
          html,
          textMatches,
          new Map([...textReferenceCounts.keys()].map((reference) => [
            reference, OMITTED_PYTEST_LOG_DATA_URL,
          ])),
        ),
        externalReferences: htmlLogReferences,
      };
    }
    return { content: html, externalReferences: [...referenceCounts.keys()] };
  }

  const replacements = new Map();
  for (const [reference, resolvedPath] of resolvedLogs) {
    let dataUrl = logDataUrls.get(reference);
    if (!dataUrl) {
      const content = await readStablePytestArtifactFile(resolvedPath, { label: 'Pytest HTML log' });
      dataUrl = pytestLogViewerDataUrl(content);
    }
    replacements.set(reference, dataUrl);
  }
  return {
    content: replacePytestLogLinks(html, textMatches, replacements),
    externalReferences: htmlLogReferences,
  };
}

async function selfContainedPytestHtml(sourceContent, sourcePath, containmentRoot, options = {}) {
  const sourceHtml = sourceContent.toString('utf8');
  const html = sourceHtml;
  const sourceDirectories = await pytestArtifactResourceDirectories(sourcePath, containmentRoot);
  const stylesheetTags = [...html.matchAll(/<link\b[^>]*>/gi)].filter((match) => {
    const rel = htmlAttribute(match[0], 'rel').toLowerCase().split(/\s+/);
    return rel.includes('stylesheet');
  });
  const replacements = [];
  const stylesheetCache = new Map();
  for (const match of stylesheetTags) {
    const href = htmlAttribute(match[0], 'href');
    if (!href) throw statusError('Pytest HTML stylesheet link must include href', 409);
    const stylesheet = await readPytestLocalResourceFromDirectories(
      href,
      sourceDirectories,
      containmentRoot,
      'Pytest HTML stylesheet',
    );
    let css = stylesheetCache.get(stylesheet.resolvedPath);
    if (css == null) {
      css = await inlinePytestCssAssets(
        stylesheet.content.toString('utf8'),
        stylesheet.resolvedPath,
        containmentRoot,
      );
      stylesheetCache.set(stylesheet.resolvedPath, css);
    }
    const media = htmlAttribute(match[0], 'media');
    const mediaAttribute = media
      ? ` media="${media.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`
      : '';
    replacements.push({
      index: match.index,
      length: match[0].length,
      value: `<style type="text/css"${mediaAttribute}>${css.replace(/</g, '\\3c ')}</style>`,
    });
  }
  let transformed = html;
  for (const replacement of replacements.reverse()) {
    transformed = transformed.slice(0, replacement.index)
      + replacement.value
      + transformed.slice(replacement.index + replacement.length);
  }
  if (/\bsessionStorage\b/.test(transformed)
    && !/<script\s+data-codex-pytest-storage(?:\s|>)/i.test(transformed)) {
    const storageShim = `<script data-codex-pytest-storage>
(() => {
try { void window.sessionStorage.length; } catch {
  const values = new Map();
  Object.defineProperty(window, 'sessionStorage', {
    configurable: true,
    value: {
      getItem(key) { key = String(key); return values.has(key) ? values.get(key) : null; },
      setItem(key, value) { values.set(String(key), String(value)); },
      removeItem(key) { values.delete(String(key)); },
      clear() { values.clear(); },
      key(index) { return [...values.keys()][Number(index)] ?? null; },
      get length() { return values.size; },
    },
  });
}
})();
</script>`;
    const headOpen = /<head\b[^>]*>/i.exec(transformed);
    const insertionIndex = headOpen ? headOpen.index + headOpen[0].length : 0;
    transformed = transformed.slice(0, insertionIndex)
      + storageShim
      + transformed.slice(insertionIndex);
  }
  transformed = await inlinePytestScriptAssets(transformed, sourceDirectories, containmentRoot);
  transformed = injectPytestReportLogTheme(transformed);
  const preparedLogs = options.includeLogs === false
    ? { content: transformed, externalReferences: [] }
    : await preparePytestLogLinks(transformed, sourcePath, containmentRoot, {
      ...options,
      sourceDirectories,
    });
  transformed = preparedLogs.content;
  const output = transformed === sourceHtml ? sourceContent : Buffer.from(transformed, 'utf8');
  if (output.length > MAX_SKILL_REPORT_ARTIFACT_BYTES) {
    throw statusError(`Pytest HTML report exceeds ${MAX_SKILL_REPORT_ARTIFACT_BYTES} bytes after embedding local resources`, 413);
  }
  return { content: output, externalLogReferences: preparedLogs.externalReferences };
}

async function readExternalArtifactSnapshot(opened) {
  const content = Buffer.allocUnsafe(opened.bytes);
  let position = 0;
  while (position < content.length) {
    const { bytesRead } = await opened.handle.read(
      content,
      position,
      content.length - position,
      position,
    );
    if (!bytesRead) {
      throw statusError('Registered background artifact ended before its snapshot size', 409);
    }
    position += bytesRead;
  }
  const after = await opened.handle.stat({ bigint: true });
  if (fileStatFingerprint(after) !== fileStatFingerprint(opened.stat)) {
    throw statusError('Registered background artifact changed while its preview was read', 409);
  }
  return content;
}

function externalArtifactResourceUrl(taskId, attemptId, artifactKey, relativePath = '') {
  const base = `/api/sessions/${encodeURIComponent(taskId)}`
    + `/external-attempts/${encodeURIComponent(attemptId)}`
    + `/artifacts/${encodeURIComponent(artifactKey)}/resources/`;
  const segments = String(relativePath || '').split('/');
  // Browsers normalize literal `..` URL segments before sending the request.
  // Encode the whole parent-relative path so the resource route can resolve it
  // against the tracked execution directory instead of losing the prefix.
  const encodedPath = segments.includes('..')
    ? encodeURIComponent(String(relativePath))
    : segments.map(encodeURIComponent).join('/');
  return relativePath ? `${base}${encodedPath}` : base;
}

function externalArtifactPreviewHtml(content, taskId, attemptId, artifactKey) {
  const html = content.toString('utf8');
  const resourceUrl = (reference) => externalArtifactResourceUrl(
    taskId,
    attemptId,
    artifactKey,
    decodeLocalArtifactReference(reference, 'Registered background artifact resource'),
  );
  const withLogs = html.replace(PYTEST_LOG_REFERENCE, (reference) => resourceUrl(reference));
  const preview = withLogs.replace(
    PYTEST_MEDIA_ATTRIBUTE_REFERENCE,
    (attribute, reference) => attribute.replace(reference, resourceUrl(reference)),
  );
  const withCaseSources = preview.replace(PYTEST_CASE_SOURCE_REFERENCE,
    (attribute, reference) => attribute.replace(reference, resourceUrl(reference)));
  const imageExtraReplacements = new Map(
    [...pytestImageExtraReferences(html)].map((reference) => [reference, resourceUrl(reference)]),
  );
  const withImages = replaceLiteralReferences(withCaseSources, imageExtraReplacements);
  const withVideoCheck = rewriteVideoCheckReport(withImages, (descriptor) => (
    typeof descriptor.source === 'string'
      && !/^(?:\/|[A-Za-z][A-Za-z0-9+.-]*:)/.test(descriptor.source)
      ? { ...descriptor, source: resourceUrl(descriptor.source) }
      : descriptor
  ));
  return Buffer.from(withVideoCheck, 'utf8');
}

function externalArtifactMediaType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return EXTERNAL_ARTIFACT_MEDIA_TYPES.get(extension) || 'application/octet-stream';
}

function externalArtifactDeclaration(db, taskId, attemptId, artifactKey) {
  const row = db.prepare(`
    SELECT status, artifact_declarations_json FROM external_attempts WHERE task_id=? AND id=?
  `).get(taskId, String(attemptId || ''));
  if (!row) return null;
  const artifact = parseJson(row.artifact_declarations_json, [])
    .find((item) => item && item.key === String(artifactKey || ''));
  return artifact ? { ...artifact, executionStatus: row.status } : null;
}

function externalArtifactResourceRoot(db, taskId, attemptId, declaration) {
  const fallbackRoot = path.dirname(path.resolve(declaration.path));
  const row = db.prepare(`
    SELECT meta_path FROM external_attempts WHERE task_id=? AND id=?
  `).get(taskId, String(attemptId || ''));
  if (!row?.meta_path) return fallbackRoot;
  let metadata;
  try {
    metadata = parseTrackedMeta(readSmallTrackedArtifact(row.meta_path).content);
  } catch {
    return fallbackRoot;
  }
  const configuredRoot = String(
    metadata.work_dir || metadata.working_directory || metadata.workingDirectory || '',
  ).trim();
  if (!path.isAbsolute(configuredRoot)) return fallbackRoot;
  try {
    const root = resolvedRegularDirectory(configuredRoot, 'Artifact execution working directory');
    assertArtifactWorkingDirectory(root);
    return pathContains(root, path.resolve(declaration.path)) ? root : fallbackRoot;
  } catch {
    return fallbackRoot;
  }
}

async function archiveBufferAtomically(content, destinationPath, options = {}) {
  const temporaryPath = path.join(
    path.dirname(destinationPath),
    `.${path.basename(destinationPath)}.${process.pid}.${crypto.randomUUID()}.source`,
  );
  let handle;
  try {
    handle = await fs.promises.open(
      temporaryPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
      0o600,
    );
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    return await archiveFileAtomically({
      sourcePath: temporaryPath,
      destinationPath,
      onProgress: options.onProgress,
    });
  } finally {
    try { await handle?.close(); } catch {}
    try { await fs.promises.unlink(temporaryPath); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function replaceArchivedBufferAtomically(content, destinationPath, options = {}) {
  const replacementPath = `${destinationPath}.${crypto.randomUUID()}.replacement`;
  try {
    await archiveBufferAtomically(content, replacementPath, options);
    const [destinationStat, replacementStat] = await Promise.all([
      fs.promises.lstat(destinationPath),
      fs.promises.lstat(replacementPath),
    ]);
    if (!destinationStat.isFile() || destinationStat.isSymbolicLink()
      || !replacementStat.isFile() || replacementStat.isSymbolicLink()) {
      throw statusError('Managed pytest HTML report must remain a regular file', 409);
    }
    await fs.promises.rename(replacementPath, destinationPath);
    await fsyncDirectory(path.dirname(destinationPath));
    return await digestRegularFile(destinationPath, {
      label: 'Managed pytest HTML report',
    });
  } finally {
    try { await fs.promises.unlink(replacementPath); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function assertSkillReportRuntimeContext(db, taskId, turnId, attemptId) {
  if (turnId) {
    const turn = db.prepare('SELECT id FROM turns WHERE id=? AND task_id=?').get(turnId, taskId);
    if (!turn) throw statusError('Skill report Turn does not belong to this task', 400);
  }
  if (attemptId) {
    const attempt = db.prepare('SELECT turn_id FROM attempts WHERE id=? AND task_id=?').get(attemptId, taskId);
    if (!attempt) throw statusError('Skill report Attempt does not belong to this task', 400);
    if (turnId && attempt.turn_id !== turnId) {
      throw statusError('Skill report Attempt does not belong to the supplied Turn', 400);
    }
  }
}

function publishSkillReport(sessionId, input, context = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  let report = normalizeSkillReport(input);
  const turnId = String(context.turnId || '').trim();
  const attemptId = String(context.attemptId || '').trim();
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    taskFileCleanup.assertPathsAvailable(db, [report.primaryExecution?.workingDirectory, ...report.artifacts.map(artifact => artifact.path)]);
    assertTaskMediaCleanupIdle(db, task);
    if (task.status === 'completed') {
      throw statusError('Completed sessions are immutable history records', 409);
    }
    assertSkillReportRuntimeContext(db, taskId, turnId, attemptId);
    skillReportCommandExecution(db, taskId, report);
    let externalAttempt = skillReportExternalAttempt(db, taskId, report);
    externalAttempt = autoRegisterPytestHtmlArtifacts(db, taskId, report, externalAttempt);
    report = mergeRegisteredTerminalArtifacts(db, report, externalAttempt);
    const stepRunId = externalAttempt?.step_run_id || null;
    const roundId = stepRunId ? db.prepare('SELECT test_round_id FROM step_runs WHERE id=?').get(stepRunId)?.test_round_id : report.testRoundId;
    if (report.testRoundId && (roundId !== report.testRoundId
      || !db.prepare('SELECT 1 FROM test_rounds WHERE id=? AND task_id=?').get(report.testRoundId, taskId))) {
      throw statusError('Skill report testRoundId does not belong to its Task or execution group', 409);
    }
    if (roundId) report = normalizeSkillReport({ ...report, testRoundId: roundId });
    const skill = taskSnapshotSkillMap(db, taskId).get(report.skillId);
    if (!skill) {
      throw statusError(`Skill not present in this task snapshot: ${report.skillId}`, 400);
    }
    const payloadJson = JSON.stringify(report);
    const reportHash = hashContent(JSON.stringify({
      report,
      skillVersion: Number(skill.version),
      skillContentHash: skill.content_hash,
    }));
    const existing = db.prepare(`
      SELECT * FROM skill_reports
      WHERE task_id=? AND report_key=?
      ORDER BY revision DESC LIMIT 1
    `).get(taskId, report.reportKey);
    if (existing && (existing.step_run_id || null) !== stepRunId) {
      throw statusError('A Skill report key cannot publish revisions across different Step Runs', 409);
    }
    if (existing?.report_hash === reportHash) {
      return { ...rowToSkillReport(existing, db), idempotent: true };
    }
    const revision = Number(db.prepare(`
      SELECT COALESCE(MAX(revision), 0) + 1 AS value
      FROM skill_reports WHERE task_id=? AND report_key=?
    `).get(taskId, report.reportKey).value);
    const id = eventId('skill-report');
    const publishedAt = nowIso();
    db.prepare(`
      INSERT INTO skill_reports (
        id, task_id, step_run_id, turn_id, attempt_id, report_key, revision, report_hash,
        schema_version, skill_id, skill_version, skill_content_hash, report_type,
        status, title, summary, payload_json, published_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      taskId,
      stepRunId,
      turnId || null,
      attemptId || null,
      report.reportKey,
      revision,
      reportHash,
      report.schemaVersion,
      report.skillId,
      Number(skill.version),
      skill.content_hash,
      report.reportType,
      report.status,
      report.title,
      report.summary,
      payloadJson,
      publishedAt,
    );
    if (report.artifacts.length) {
      queueSkillReportArtifactJob(db, taskId, id, publishedAt, context.artifactJobOwner);
    }
    insertSessionWorklog(db, taskId, {
      turnId: turnId || null,
      ts: publishedAt,
      level: report.status === 'failed' ? 'error' : (['partial', 'blocked'].includes(report.status) ? 'warn' : 'info'),
      kind: 'skill.report.published',
      message: report.summary,
      actor: `skill:${report.skillId}`,
      payload: {
        reportId: id,
        stepRunId: stepRunId || '',
        reportKey: report.reportKey,
        revision,
        reportType: report.reportType,
        status: report.status,
        skillId: report.skillId,
        skillVersion: Number(skill.version),
        skillContentHash: skill.content_hash,
        attemptId,
      },
    });
    return { ...rowToSkillReport(db.prepare('SELECT * FROM skill_reports WHERE id=?').get(id), db), idempotent: false };
  }).immediate();
}

function terminalReportExitCode(data, external) {
  const result = parseJson(external?.result_json, {});
  const exitCode = result.exitCode ?? result.exit_code ?? data.exitCode ?? 0;
  return Number.isInteger(Number(exitCode)) ? Number(exitCode) : 0;
}

function terminalReportStatus(data, external) {
  if (data.finalStatus === 'stopped') return 'cancelled';
  const summary = String(data.summary || data.resultText || '');
  if (/\b\d[\d,]*\s+passed\b/i.test(summary) && /\b\d[\d,]*\s+failed\b/i.test(summary)) {
    return 'partial';
  }
  return terminalReportExitCode(data, external) === 0 ? 'succeeded' : 'failed';
}

function missingTerminalPlatformReportSkillsForTask(db, taskId) {
  const usedSkills = new Set(db.prepare(`
    SELECT DISTINCT attribution.skill_id
    FROM command_skill_attributions attribution
    WHERE attribution.task_id=? AND attribution.action='linked'
      AND attribution.sequence=(
        SELECT MAX(latest.sequence) FROM command_skill_attributions latest
        WHERE latest.command_execution_id=attribution.command_execution_id
          AND latest.skill_id=attribution.skill_id
      )
  `).all(taskId).map((row) => row.skill_id));
  const invokedSkills = db.prepare(`
    SELECT DISTINCT json_extract(skill.value, '$.skillId') AS skill_id
    FROM skill_invocations invocation, json_each(invocation.skills_json) skill
    WHERE invocation.task_id=?
  `).all(taskId).map((row) => row.skill_id).filter(Boolean);
  for (const skillId of invokedSkills) usedSkills.add(skillId);
  return [...usedSkills].filter((skillId) => {
    if (!PLATFORM_REPORT_SKILL_IDS.has(skillId)) return false;
    const latestReports = db.prepare(`
      SELECT report.status FROM skill_reports report
      WHERE report.task_id=? AND report.skill_id=?
        AND report.revision=(
          SELECT MAX(latest.revision) FROM skill_reports latest
          WHERE latest.task_id=report.task_id AND latest.report_key=report.report_key
        )
    `).all(taskId, skillId);
    return !latestReports.length || latestReports.some((report) => (
      ['pending', 'running', 'unknown'].includes(report.status)
    ));
  });
}

function latestPlatformReportEvidenceForSkill(db, taskId, skillId) {
  const execution = db.prepare(`
    SELECT execution.id, execution.status, execution.exit_code,
      execution.started_at, execution.finished_at, 'Command execution' AS evidence_kind
    FROM command_executions execution
    JOIN command_skill_attributions attribution
      ON attribution.command_execution_id=execution.id
    WHERE execution.task_id=? AND attribution.skill_id=?
      AND attribution.action='linked'
      AND attribution.sequence=(
        SELECT MAX(latest.sequence) FROM command_skill_attributions latest
        WHERE latest.command_execution_id=attribution.command_execution_id
          AND latest.skill_id=attribution.skill_id
      )
      AND lower(execution.command) NOT LIKE '%codex-skill-report%'
    ORDER BY
      COALESCE(NULLIF(execution.finished_at, ''), NULLIF(execution.started_at, ''), '') DESC,
      attribution.sequence DESC
    LIMIT 1
  `).get(taskId, skillId);
  const invocation = db.prepare(`
    SELECT invocation.id, invocation.status, invocation.exit_code,
      invocation.started_at, invocation.finished_at, 'Skill invocation' AS evidence_kind
    FROM skill_invocations invocation, json_each(invocation.skills_json) skill
    WHERE invocation.task_id=?
      AND json_extract(skill.value, '$.skillId')=?
      AND lower(invocation.command_name)<>'codex-skill-report'
    ORDER BY COALESCE(NULLIF(invocation.finished_at, ''), invocation.started_at) DESC,
      invocation.sequence DESC
    LIMIT 1
  `).get(taskId, skillId);
  if (!execution) return invocation;
  if (!invocation) return execution;
  const executionAt = execution.finished_at || execution.started_at || '';
  const invocationAt = invocation.finished_at || invocation.started_at || '';
  return invocationAt >= executionAt ? invocation : execution;
}

function deploymentFallbackOutcome(execution, data) {
  if (!execution) {
    return {
      exitCode: terminalReportExitCode(data, null),
      status: terminalReportStatus(data, null),
      observedAt: String(data.finishedAt || nowIso()),
      summary: String(data.summary || data.resultText || 'Deployment turn completed.'),
    };
  }
  const exitCode = Number.isInteger(Number(execution.exit_code))
    ? Number(execution.exit_code)
    : null;
  const executionStatus = String(execution.status || '').toLowerCase();
  let status = 'unknown';
  if (executionStatus === 'cancelled') status = 'cancelled';
  else if (exitCode != null) status = exitCode === 0 ? 'succeeded' : 'failed';
  else if (['completed', 'succeeded'].includes(executionStatus)) status = 'succeeded';
  else if (['failed', 'error', 'lost', 'interrupted'].includes(executionStatus)) status = 'failed';
  const exitSummary = exitCode == null ? executionStatus || 'unknown' : `exit code ${exitCode}`;
  return {
    exitCode,
    status,
    observedAt: execution.finished_at || execution.started_at || data.finishedAt || nowIso(),
    summary: `Deployment command reached ${exitSummary}; detailed deployment result was not published.`,
  };
}

function publishMissingRegisteredPytestReports(taskId) {
  const db = ensureStorage();
  assertNoPlatformMaintenance(db);
  const task = db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId);
  if (!task || task.status === 'completed') return [];
  const candidates = db.prepare(`SELECT external.*,invocation.skills_json,runs.run_key
    FROM external_attempts external
    JOIN skill_invocations invocation ON invocation.id=external.skill_invocation_id
    JOIN step_runs runs ON runs.id=external.step_run_id
    WHERE external.task_id=? AND external.status IN ('succeeded','failed')
      AND NOT EXISTS (SELECT 1 FROM skill_reports report WHERE report.task_id=external.task_id
        AND json_extract(report.payload_json,'$.executionEvidence.externalAttemptId')=external.id)
    ORDER BY external.started_at,external.id`).all(taskId);
  const published = [];
  for (const external of candidates) {
    try {
      const declarations = retainedTerminalArtifacts(db, external, parseJson(external.artifact_declarations_json, [])
        .filter(artifact => artifact.kind === 'pytest-html'));
      const skills = parseJson(external.skills_json, []);
      if (!declarations.length || !skills.some(skill => skill.skillId === 'cloud-recording-test')) continue;
      if (!external.origin_turn_id || !external.origin_attempt_id) continue;
      const report = db.transaction(() => {
        if (db.prepare(`SELECT 1 FROM skill_reports WHERE task_id=?
          AND json_extract(payload_json,'$.executionEvidence.externalAttemptId')=? LIMIT 1`).get(taskId, external.id)) return null;
        const result = publishSkillReport(taskId, {
          schemaVersion: 2,
          reportKey: `platform-fallback:cloud-recording-test:${external.run_key.slice(0, 40)}:${hashContent(external.id).slice(0, 32)}`,
          skillId: 'cloud-recording-test', reportType: 'test-result',
          title: `${external.run_key} · ${external.label}`.slice(0, 160),
          status: external.status,
          summary: `后台执行已结束（${external.status}）。平台根据已登记的执行和 HTML 补齐报告；用例结果以原始 HTML 为准。`,
          observedAt: external.finished_at || external.updated_at,
          executionEvidence: { externalAttemptId: external.id }, artifacts: declarations, metrics: [],
          sections: [{ id: 'registered-execution', title: '执行与报告登记', kind: 'fields', priority: 'supporting',
            defaultExpanded: false, fields: [
              { label: '登记方式', value: '平台兜底：该执行此前未发布关联的测试报告。' },
              { label: 'External Attempt', value: external.id, format: 'code' },
              { label: 'Step Run', value: external.step_run_id, format: 'code' },
              { label: 'Run', value: external.run_key, format: 'code' },
              { label: 'HTML 数量', value: declarations.length },
            ] }],
        }, { turnId: external.origin_turn_id, attemptId: external.origin_attempt_id });
        insertSessionWorklog(db, taskId, { kind: 'skill.report.execution_fallback_published',
          turnId: external.origin_turn_id, actor: 'platform',
          message: `Registered missing ${external.run_key} HTML report for ${external.label}`,
          payload: { externalAttemptId: external.id, reportId: result.id, artifactCount: declarations.length } });
        return result;
      }).immediate();
      if (report) published.push(report);
    } catch (error) {
      if (error.statusCode === 503) throw error;
      insertSessionWorklog(db, taskId, { kind: 'skill.report.execution_fallback_failed', level: 'warn', actor: 'platform',
        message: `Could not register ${external.run_key}: ${String(error.message || error)}`,
        payload: { externalAttemptId: external.id, runKey: external.run_key } });
    }
  }
  return published;
}


function publishMissingPlatformReports(taskId, data, skillIds) {
  if (!skillIds.length) return;
  const db = ensureStorage();
  const task = db.prepare('SELECT name FROM tasks WHERE id=?').get(taskId);
  const external = db.prepare(`
    SELECT log_path, done_path, state_path, meta_path, result_json, started_at, finished_at
    FROM external_attempts WHERE task_id=? ORDER BY generation DESC LIMIT 1
  `).get(taskId);
  for (const skillId of skillIds) {
    try {
      const isTestReport = skillId === 'cloud-recording-test';
      const execution = isTestReport
        ? null
        : latestPlatformReportEvidenceForSkill(db, taskId, skillId);
      const outcome = isTestReport
        ? {
            exitCode: terminalReportExitCode(data, external),
            status: terminalReportStatus(data, external),
            observedAt: String(data.finishedAt || nowIso()),
            summary: String(data.summary || data.resultText || `${task?.name || taskId} completed.`),
          }
        : deploymentFallbackOutcome(execution, data);
      const evidence = isTestReport
        ? [
            ['Log', external?.log_path],
            ['Done', external?.done_path],
            ['State', external?.state_path],
            ['Metadata', external?.meta_path],
          ].filter(([, value]) => value)
        : [
            [execution?.evidence_kind || 'Execution', execution?.id],
            ['Command status', execution?.status],
          ].filter(([, value]) => value);
      const report = publishSkillReport(taskId, {
        schemaVersion: 2,
        reportKey: `platform-fallback:${skillId}:${hashContent(taskId).slice(0, 16)}`,
        skillId,
        reportType: isTestReport ? 'test-result' : 'deployment-result',
        title: `${task?.name || taskId} result`,
        status: outcome.status,
        summary: outcome.summary.slice(0, 2000),
        observedAt: String(outcome.observedAt),
        artifacts: [],
        metrics: [{
          key: 'exit-code', label: 'Exit code', value: outcome.exitCode ?? 'unknown',
          tone: outcome.status === 'succeeded' ? 'success' : 'danger',
        }],
        sections: [
          {
            id: 'publication', title: 'Publication', kind: 'fields', priority: 'primary', defaultExpanded: true,
            fields: [
              { label: 'Status', value: outcome.status, format: 'status', tone: outcome.status === 'succeeded' ? 'success' : 'warning' },
              { label: 'Source', value: 'Platform terminal fallback after the Skill did not publish a report.', format: 'text', tone: 'warning' },
            ],
          },
          {
            id: 'runtime-evidence', title: 'Runtime evidence', kind: 'fields', priority: 'debug', defaultExpanded: false,
            fields: evidence.map(([label, value]) => ({ label, value, format: 'code' })),
          },
        ],
      }, { turnId: data.turnId, attemptId: data.attemptId });
      appendSessionWorklog(taskId, {
        turnId: data.turnId,
        kind: 'skill.report.fallback_published', level: 'warn',
        message: `Published terminal fallback report for ${skillId}`,
        payload: { skillId, reportId: report.id, status: outcome.status },
        actor: 'platform',
      });
    } catch (error) {
      appendSessionWorklog(taskId, {
        turnId: data.turnId,
        kind: 'skill.report.fallback_failed', level: 'warn',
        message: `Could not publish terminal fallback report for ${skillId}: ${String(error.message || error)}`,
        payload: { skillId }, actor: 'platform',
      });
    }
  }
}

function inPlaceArtifactPath(db, taskId, filePath) {
  const task = db.prepare('SELECT workspace_mode, session_root FROM tasks WHERE id=?').get(taskId);
  const root = taskSessionRoot(taskId);
  if (task?.workspace_mode !== 'session-clone' || task.session_root !== root
    || !pathContains(root, filePath) || fs.realpathSync(filePath) !== path.resolve(filePath)) {
    throw statusError('In-place artifact must belong to its Task Session directory', 409);
  }
  return path.resolve(filePath);
}

const TASK_MEDIA_SELECTION_LIMIT = 100;
const TASK_MEDIA_CLEANUP_BATCH_SIZE = 10;
const TASK_MEDIA_DELETE_BATCH_SIZE = 1;
const TASK_MEDIA_CLEANUP_LEASE_MS = 60000;
const TASK_MEDIA_TYPES_SQL = `(media_type GLOB 'video/*' OR media_type GLOB 'audio/*'
  OR media_type IN ('application/vnd.apple.mpegurl','application/dash+xml')
  OR (media_type GLOB 'image/*' AND resource_key GLOB '*/videos/*'))`;

function taskMediaCleanupTask(db, taskId, identity = {}, deleting = false, owner = '') {
  const expectedCreatedAt = typeof identity === 'string' ? identity : identity.expectedTaskCreatedAt;
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
  if (!task) throw statusError('Task not found', 404);
  if (typeof identity === 'object') assertExpectedTaskGeneration(task, identity);
  if ((deleting || expectedCreatedAt) && task.created_at !== expectedCreatedAt) {
    throw statusError('The Task changed. Refresh its media list before deleting.', 409);
  }
  if (deleting) {
    assertNoPlatformMaintenance(db);
    if (owner && taskMediaCleanupLease(db, task)?.owner !== owner) throw statusError('Task media cleanup ownership changed', 409);
    assertTaskMediaCleanupIdle(db, task, owner);
    assertInteractiveCliReleased(db, taskId);
    assertTaskNotInCycleDeletion(db, taskId);
    if (ACTIVE_STATUSES.includes(task.status) || task.archive_state === 'pending'
      || hasTaskPlaybackMaterialization(taskId) || taskMediaPlaybacks(db, task).length || db.prepare(`SELECT 1 FROM external_attempts
      WHERE task_id=? AND status='running' LIMIT 1`).get(taskId)
      || db.prepare(`SELECT 1 FROM skill_report_artifact_jobs WHERE task_id=?
        AND status IN ('pending','processing','retry') LIMIT 1`).get(taskId)) {
      throw statusError('Media cleanup is available after this Task and its report archival are idle.', 409);
    }
  }
  return task;
}

function acquireTaskMediaPlayback(taskId, context = {}) {
  const db = ensureStorage(), owner = crypto.randomUUID();
  const key = TASK_MEDIA_PLAYBACK_PREFIX + canonicalTaskId(taskId) + ':' + owner;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const task = taskMediaCleanupTask(db, taskId, context);
    assertTaskMediaCleanupIdle(db, task);
    const processIdentity = inspectProcess(process.pid);
    if (!processIdentity) throw statusError('Cannot establish playback process ownership', 503);
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)')
      .run(key, JSON.stringify({ taskCreatedAt: task.created_at, process: processIdentity }));
  }).immediate();
  return () => db.prepare('DELETE FROM metadata WHERE key=?').run(key);
}

function taskMediaFilePath(task, resource) {
  const file = path.resolve(resource.managed_path);
  const extension = path.extname(resource.file_name).toLowerCase();
  if (path.extname(file).toLowerCase() !== extension || PYTEST_MEDIA_TYPES.get(extension) !== resource.media_type) return null;
  if (resource.storage_mode === 'managed-copy') {
    const expected = skillReportArtifactResourceFile(task.id, resource.report_id, resource.artifact_id, resource.id, extension);
    return expected === file ? file : null;
  }
  if (resource.storage_mode !== 'in-place' || task.workspace_mode !== 'session-clone' || task.session_root !== taskSessionRoot(task.id)) return null;
  const parts = path.relative(task.session_root, file).split(path.sep);
  return parts.length >= 4 && parts[0] === 'task' && parts[2] === 'videos' ? file : null;
}

function inspectTaskMediaFile(task, resource, file = taskMediaFilePath(task, resource), anchoredPath = file) {
  if (!file) return null;
  let stat;
  try {
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) return null;
    stat = fs.lstatSync(anchoredPath, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { file, missing: true };
    throw error;
  }
  if (!stat.isFile() || stat.size !== BigInt(resource.bytes)) return null;
  const token = hashContent([task.created_at, resource.id, resource.sha256, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('\0'));
  return { file, token, reclaimableBytes: stat.nlink === 1n ? Number(stat.blocks * 512n) : 0 };
}

function unlinkTaskMediaFile(task, resource, token) {
  const observed = inspectTaskMediaFile(task, resource);
  if (!observed || (!observed.missing && observed.token !== token)) {
    throw statusError('The selected media file changed.', 409);
  }
  if (observed.missing) return 0;

  // Resolve the final name relative to the open parent on Linux, including if a
  // Task workspace directory is renamed while a cleanup is in progress.
  const directory = path.dirname(observed.file);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const originalMode = fs.fstatSync(fd).mode & 0o7777;
  let modeChanged = false;
  try {
    const parent = process.platform === 'linux' ? `/proc/self/fd/${fd}` : directory;
    if (fs.realpathSync(parent) !== directory) throw statusError('The media directory changed.', 409);
    const target = path.join(parent, path.basename(observed.file));
    const current = inspectTaskMediaFile(task, resource, observed.file, target);
    if (current?.token !== token) throw statusError('The selected media file changed.', 409);
    if (!(originalMode & 0o200)) { fs.fchmodSync(fd, originalMode | 0o200); modeChanged = true; }
    fs.unlinkSync(target);
    fs.fsyncSync(fd);
    return current.reclaimableBytes;
  } finally {
    try { if (modeChanged) fs.fchmodSync(fd, originalMode); } finally { fs.closeSync(fd); }
  }
}

const TASK_PLAYBACK_CACHE_FILE = /^v1-[a-f0-9]{64}\.mp4$/;

function taskPlaybackCachePath(task, id) {
  if (typeof id !== 'string' || !id.startsWith('playback-cache:')) return null;
  const fileName = id.slice('playback-cache:'.length);
  if (!TASK_PLAYBACK_CACHE_FILE.test(fileName)) return null;
  return path.join(sessionSkillReportArtifactDir(task.id), '.playback-cache', fileName);
}

function inspectTaskPlaybackCacheFile(task, selected, anchoredPath = null) {
  const file = taskPlaybackCachePath(task, selected.id);
  if (!file) return null;
  let stat;
  try {
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) return null;
    stat = fs.lstatSync(anchoredPath || file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { file, missing: true };
    throw error;
  }
  if (!stat.isFile() || stat.size <= 0n) return null;
  const token = hashContent([task.created_at, selected.id, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('\0'));
  return { file, token, bytes: Number(stat.size), reclaimableBytes: stat.nlink === 1n ? Number(stat.blocks * 512n) : 0 };
}

function unlinkTaskPlaybackCacheFile(task, selected, token) {
  const observed = inspectTaskPlaybackCacheFile(task, selected);
  if (!observed || (!observed.missing && observed.token !== token)) {
    throw statusError('The selected media file changed.', 409);
  }
  if (observed.missing) return 0;
  const directory = path.dirname(observed.file);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const parent = process.platform === 'linux' ? `/proc/self/fd/${fd}` : directory;
    if (fs.realpathSync(parent) !== directory) throw statusError('The media directory changed.', 409);
    const target = path.join(parent, path.basename(observed.file));
    const current = inspectTaskPlaybackCacheFile(task, selected, target);
    if (current?.token !== token) throw statusError('The selected media file changed.', 409);
    fs.unlinkSync(target);
    fs.fsyncSync(fd);
    return current.reclaimableBytes;
  } finally { fs.closeSync(fd); }
}

function listTaskPlaybackCacheFiles(task, checkControl) {
  const directory = path.join(sessionSkillReportArtifactDir(task.id), '.playback-cache');
  let entries;
  try {
    if (fs.realpathSync(directory) !== directory) return [];
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  return entries.filter(entry => entry.isFile() && TASK_PLAYBACK_CACHE_FILE.test(entry.name)).flatMap(entry => {
    checkControl?.();
    const id = `playback-cache:${entry.name}`;
    const selected = { id, name: entry.name };
    const observed = inspectTaskPlaybackCacheFile(task, selected);
    if (!observed || observed.missing) return [];
    return [{ id, kind: 'playback-cache', name: entry.name, location: '.playback-cache', mediaType: 'video/mp4',
      bytes: observed.bytes, reclaimableBytes: observed.reclaimableBytes, reportCount: 0,
      token: observed.token, pending: false, derived: true }];
  });
}

function eligibleTaskMedia(db, taskId) {
  return db.prepare(`SELECT resource.id, resource.report_id, resource.artifact_id, resource.resource_key,
      resource.file_name, resource.media_type, resource.managed_path, resource.bytes, resource.sha256,
      resource.storage_mode, resource.media_cleanup_token, paths.references_count
    FROM skill_report_artifact_resources resource
    JOIN (SELECT managed_path, COUNT(DISTINCT report_id) AS references_count
      FROM skill_report_artifact_resources WHERE task_id=? AND media_deleted_at='' AND ${TASK_MEDIA_TYPES_SQL}
      GROUP BY managed_path) paths ON paths.managed_path=resource.managed_path
    WHERE resource.task_id=? AND media_deleted_at='' AND ${TASK_MEDIA_TYPES_SQL}
    ORDER BY resource.created_at DESC, resource.id`).all(taskId, taskId);
}

function taskMediaRunVideosDirectory(task, resource) {
  if (resource.storage_mode !== 'in-place') return '';
  const file = taskMediaFilePath(task, resource);
  if (!file) return '';
  const run = path.relative(task.session_root, file).split(path.sep)[1];
  return path.join(task.session_root, 'task', run, 'videos');
}

function taskMediaIsShared(db, task, resource, referenceView) {
  const videosDirectory = taskMediaRunVideosDirectory(task, resource);
  if (!videosDirectory) return false;
  return projectMediaIsShared(db, task.id, videosDirectory, referenceView)
    || otherTaskWorkingDirectories(db, task.id).some(directory => pathContains(task.session_root, directory)
      && pathContains(directory, path.dirname(videosDirectory)));
}

function taskMediaFiles(db, task, referenceView = projectMediaReferenceView(db), checkControl) {
  const rows = eligibleTaskMedia(db, task.id);
  const filesByPath = new Map();
  const sharedRuns = new Map();
  for (const item of rows) {
    if (filesByPath.has(item.managed_path)) continue;
    checkControl?.();
    const observed = inspectTaskMediaFile(task, item);
    if (!observed || (observed.missing && !item.media_cleanup_token)) continue;
    const videosDirectory = taskMediaRunVideosDirectory(task, item);
    if (!sharedRuns.has(videosDirectory)) sharedRuns.set(videosDirectory, taskMediaIsShared(db, task, item, referenceView));
    filesByPath.set(item.managed_path, { id: item.id, kind: 'resource', name: item.file_name, location: path.posix.dirname(item.resource_key), mediaType: item.media_type, bytes: item.bytes,
      reclaimableBytes: observed.reclaimableBytes || 0, reportCount: item.references_count,
      token: observed.missing ? item.media_cleanup_token : observed.token, pending: Boolean(item.media_cleanup_token), shared: sharedRuns.get(videosDirectory) });
  }
  const files = [...filesByPath.values(), ...listTaskPlaybackCacheFiles(task, checkControl)];
  files.sort((left, right) => right.bytes - left.bytes || left.id.localeCompare(right.id));
  return files;
}

function listTaskMediaFiles(sessionId, options = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const task = taskMediaCleanupTask(db, taskId, options);
  const limit = Math.min(TASK_MEDIA_SELECTION_LIMIT, boundedLimit(options.limit ?? 50, 50));
  const offset = boundedOffset(options.offset);
  const inventory = taskMediaFiles(db, task);
  const files = inventory.filter(file => !file.shared);
  const page = files.slice(offset, offset + limit);
  return { files: page, nextOffset: offset + limit < files.length ? offset + limit : null };
}

function taskMediaCleanupToken(task, files) {
  return hashContent(JSON.stringify([task.created_at, files.map(file => [file.id, file.kind, file.token])]));
}

function previewTaskMediaCleanup(sessionId, context = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const task = taskMediaCleanupTask(db, taskId, context);
  const lease = taskMediaCleanupLease(db, task);
  if (lease) return { ...lease.progress, scope: 'task', token: lease.token, canDelete: false, cleaning: true };
  const inventory = taskMediaFiles(db, task);
  const files = inventory.filter(file => !file.shared);
  let canDelete = true;
  try { taskMediaCleanupTask(db, taskId, context, true); }
  catch (error) { if (error.statusCode !== 409 && error.statusCode !== 503) throw error; canDelete = false; }
  return { scope: 'task', token: taskMediaCleanupToken(task, files), canDelete, fileCount: files.length,
    protectedFileCount: inventory.length - files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    reclaimableBytes: files.reduce((sum, file) => sum + file.reclaimableBytes, 0) };
}

async function deleteAllTaskMediaFiles(sessionId, token, context = {}) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    throw statusError('Refresh this Task’s media preview before deleting.', 400);
  }
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const owner = crypto.randomUUID(), leaseKey = TASK_MEDIA_CLEANUP_KEY_PREFIX + taskId;
  const referenceView = projectMediaReferenceView(db);
  const expiresAt = () => new Date(Date.now() + TASK_MEDIA_CLEANUP_LEASE_MS).toISOString();
  let lease;
  const files = db.transaction(() => {
    const task = taskMediaCleanupTask(db, taskId, context, true);
    const allFiles = taskMediaFiles(db, task, referenceView);
    const inventory = allFiles.filter(file => !file.shared);
    if (inventory.length && taskMediaCleanupToken(task, inventory) !== token) {
      throw statusError('This Task’s media changed. Refresh the preview and confirm again.', 409);
    }
    lease = { owner, taskCreatedAt: task.created_at, token, expiresAt: expiresAt(), progress: {
      fileCount: inventory.length, totalFiles: inventory.length, deletedFiles: 0, failedFiles: 0,
      protectedFileCount: allFiles.length - inventory.length,
      bytes: inventory.reduce((sum, file) => sum + file.bytes, 0),
      reclaimableBytes: inventory.reduce((sum, file) => sum + file.reclaimableBytes, 0),
    } };
    db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(leaseKey, JSON.stringify(lease));
    return inventory;
  }).immediate();
  const summary = { scope: 'task', totalFiles: files.length, deletedFiles: 0, failedFiles: 0, reclaimedBytes: 0 };
  const estimatedReclaimableBytes = lease.progress.reclaimableBytes;
  try {
    // Small batches yield to health checks, CLI sockets and progress requests.
    for (let offset = 0; offset < files.length; offset += TASK_MEDIA_DELETE_BATCH_SIZE) {
      await new Promise(resolve => setImmediate(resolve));
      const batch = files.slice(offset, offset + TASK_MEDIA_DELETE_BATCH_SIZE);
      const active = taskMediaCleanupLease(db, { id: taskId, created_at: context.expectedTaskCreatedAt });
      if (active?.owner !== owner) throw statusError('Task media cleanup ownership expired or changed', 409);
      try {
        for (const result of deleteTaskMediaFiles(taskId, batch, { ...context, mediaCleanupOwner: owner }, referenceView).results) {
          if (result.status === 'deleted') { summary.deletedFiles++; summary.reclaimedBytes += result.reclaimedBytes; }
          else summary.failedFiles++;
        }
      } catch {
        summary.failedFiles += batch.length;
      }
      lease.expiresAt = expiresAt();
      Object.assign(lease.progress, { fileCount: files.length - summary.deletedFiles,
        deletedFiles: summary.deletedFiles, failedFiles: summary.failedFiles,
        reclaimableBytes: Math.max(0, estimatedReclaimableBytes - summary.reclaimedBytes) });
      db.prepare("UPDATE metadata SET value=? WHERE key=? AND json_extract(value,'$.owner')=?")
        .run(JSON.stringify(lease), leaseKey, owner);
    }
    return summary;
  } finally {
    db.prepare("DELETE FROM metadata WHERE key=? AND json_extract(value,'$.owner')=?").run(leaseKey, owner);
  }
}

function deleteTaskMediaFiles(sessionId, selection, context = {}, referenceView) {
  if (!Array.isArray(selection) || selection.length < 1 || selection.length > TASK_MEDIA_SELECTION_LIMIT
    || selection.some(item => typeof item?.id !== 'string' || item.id.length > 128
      || !['resource', 'playback-cache'].includes(item.kind || 'resource')
      || !/^[a-f0-9]{64}$/.test(item.token || ''))
    || new Set(selection.map(item => item.id)).size !== selection.length) {
    throw statusError(`Select between 1 and ${TASK_MEDIA_SELECTION_LIMIT} distinct media files from the preview.`, 400);
  }
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  referenceView ||= projectMediaReferenceView(db);
  const resource = db.prepare(`SELECT * FROM skill_report_artifact_resources WHERE id=? AND task_id=? AND ${TASK_MEDIA_TYPES_SQL}`);
  const markPending = db.prepare(`UPDATE skill_report_artifact_resources SET media_cleanup_token=?
    WHERE task_id=? AND managed_path=? AND media_deleted_at='' AND ${TASK_MEDIA_TYPES_SQL}`);
  const markDeleted = db.prepare(`UPDATE skill_report_artifact_resources SET media_deleted_at=?
    WHERE task_id=? AND managed_path=? AND media_cleanup_token=? AND media_deleted_at='' AND ${TASK_MEDIA_TYPES_SQL}`);

  db.transaction(() => {
    const task = taskMediaCleanupTask(db, taskId, context, true, context.mediaCleanupOwner);
    for (const selected of selection) {
      if ((selected.kind || 'resource') === 'playback-cache') {
        const observed = inspectTaskPlaybackCacheFile(task, selected);
        if (!observed || (!observed.missing && observed.token !== selected.token)) {
          throw statusError('A selected media file changed. Refresh the preview and select it again.', 409);
        }
        continue;
      }
      const row = resource.get(selected.id, taskId);
      if (!row || !taskMediaFilePath(task, row)) throw statusError('A selected file is outside this Task’s media list.', 409);
      if (taskMediaIsShared(db, task, row, referenceView)) throw statusError('This media is referenced by another Task and must be retained.', 409);
      const observed = inspectTaskMediaFile(task, row);
      if (row.media_cleanup_token === selected.token && (observed?.missing || observed?.token === selected.token)) continue;
      if (row.media_deleted_at || observed?.token !== selected.token) {
        throw statusError('A selected media file changed. Refresh the preview and select it again.', 409);
      }
      markPending.run(selected.token, taskId, row.managed_path);
    }
  }).immediate();

  const results = [];
  for (const selected of selection) {
    try {
      results.push(db.transaction(() => {
        const task = taskMediaCleanupTask(db, taskId, context, true, context.mediaCleanupOwner);
        if ((selected.kind || 'resource') === 'playback-cache') {
          const observed = inspectTaskPlaybackCacheFile(task, selected);
          if (!observed || (!observed.missing && observed.token !== selected.token)) {
            throw statusError('The selected media file changed.', 409);
          }
          const reclaimedBytes = unlinkTaskPlaybackCacheFile(task, selected, selected.token);
          appendAuditEvent({ scope: 'storage', taskId, entityType: 'test_media', entityId: selected.id,
            kind: 'task.media.deleted', message: 'Deleted selected playback cache', actor: context.actor,
            requestId: context.requestId, payload: { fileName: path.basename(observed.file), bytes: observed.bytes || 0, reclaimedBytes,
              kind: 'playback-cache' } }, db);
          return { id: selected.id, status: 'deleted', reclaimedBytes };
        }
        const row = resource.get(selected.id, taskId);
        if (!row || row.media_cleanup_token !== selected.token) throw statusError('The selected media file changed.', 409);
        if (row.media_deleted_at) return { id: row.id, status: 'deleted', reclaimedBytes: 0 };
        if (taskMediaIsShared(db, task, row, referenceView)) throw statusError('This media is referenced by another Task and must be retained.', 409);
        const reclaimedBytes = unlinkTaskMediaFile(task, row, selected.token);
        markDeleted.run(nowIso(), taskId, row.managed_path, selected.token);
        appendAuditEvent({ scope: 'storage', taskId, entityType: 'test_media', entityId: row.id,
          kind: 'task.media.deleted', message: 'Deleted selected test media', actor: context.actor,
          requestId: context.requestId, payload: { fileName: row.file_name, bytes: row.bytes, reclaimedBytes } }, db);
        return { id: row.id, status: 'deleted', reclaimedBytes };
      }).immediate());
    } catch (error) {
      results.push({ id: selected.id, status: 'failed', code: error.statusCode === 409 ? 'MEDIA_CHANGED_OR_BUSY' : 'MEDIA_DELETE_FAILED' });
    }
  }
  return { results };
}

function describeTaskMediaJobFile(db, task, selected, references, recovering = false) {
  if (selected.kind === 'playback-cache') {
    const observed = inspectTaskPlaybackCacheFile(task, selected);
    if (!observed || !observed.missing && observed.token !== selected.token) throw statusError('The selected media changed; files retained', 409);
    return { path: observed.file, missing: observed.missing, reclaimableBytes: observed.reclaimableBytes || 0 };
  }
  const row = db.prepare(`SELECT * FROM skill_report_artifact_resources WHERE id=? AND task_id=? AND ${TASK_MEDIA_TYPES_SQL}`)
    .get(selected.id, task.id);
  if (!row || !taskMediaFilePath(task, row)) throw statusError('The selected media is outside this Task', 409);
  if (taskMediaIsShared(db, task, row, references)) throw statusError('This media is referenced by another Task and must be retained.', 409);
  const observed = inspectTaskMediaFile(task, row);
  if (row.media_cleanup_token && row.media_cleanup_token !== selected.token
    && (observed?.missing || observed?.token !== selected.token)) throw statusError('The selected media changed; files retained', 409);
  if (!observed || !observed.missing && observed.token !== selected.token
    || observed.missing && !recovering && !row.media_cleanup_token) throw statusError('The selected media changed; files retained', 409);
  return { path: observed.file, missing: observed.missing, reclaimableBytes: observed.reclaimableBytes || 0, sha256: row.sha256 };
}

function markTaskMediaJobFilePending(db, taskId, selected) {
  if (selected.kind === 'playback-cache') return;
  const resource = db.prepare('SELECT managed_path FROM skill_report_artifact_resources WHERE id=? AND task_id=?').get(selected.id, taskId);
  if (!resource) throw statusError('The selected media changed; files retained', 409);
  db.prepare(`UPDATE skill_report_artifact_resources SET media_cleanup_token=?
    WHERE task_id=? AND managed_path=? AND media_deleted_at='' AND ${TASK_MEDIA_TYPES_SQL}`)
    .run(selected.token, taskId, resource.managed_path);
}

function finishTaskMediaJobFile(db, taskId, selected, context) {
  let fileName = path.basename(selected.id.replace(/^playback-cache:/, ''));
  if (selected.kind !== 'playback-cache') {
    const resource = db.prepare('SELECT managed_path,file_name FROM skill_report_artifact_resources WHERE id=? AND task_id=?').get(selected.id, taskId);
    if (!resource) throw statusError('The selected media changed; files retained', 409);
    fileName = resource.file_name;
    db.prepare(`UPDATE skill_report_artifact_resources SET media_deleted_at=?
      WHERE task_id=? AND managed_path=? AND media_cleanup_token=? AND media_deleted_at='' AND ${TASK_MEDIA_TYPES_SQL}`)
      .run(nowIso(), taskId, resource.managed_path, selected.token);
  }
  appendAuditEvent({ scope: 'storage', taskId, entityType: 'test_media', entityId: selected.id,
    kind: 'task.media.deleted', message: 'Deleted media through background cleanup', actor: context.actor,
    requestId: context.requestId, payload: { kind: selected.kind, fileName, bytes: selected.bytes || 0, reclaimedBytes: context.reclaimedBytes || 0 } }, db);
}

function taskMediaJobFilePath(db, task, selected) {
  if (selected.kind === 'playback-cache') return taskPlaybackCachePath(task, selected.id);
  const resource = db.prepare('SELECT * FROM skill_report_artifact_resources WHERE id=? AND task_id=?').get(selected.id, task.id);
  return resource ? taskMediaFilePath(task, resource) : null;
}

const taskMediaJobs = require('./task-media-jobs').createTaskMediaJobs({
  database: ensureStorage, task: taskMediaCleanupTask, writable: assertNoPlatformMaintenance,
  maintenance: db => platformMaintenanceFromDatabase(db), inventory: taskMediaFiles,
  token: taskMediaCleanupToken, references: projectMediaReferenceView,
  describe: describeTaskMediaJobFile, markPending: markTaskMediaJobFilePending, complete: finishTaskMediaJobFile,
  path: taskMediaJobFilePath,
  onError: error => console.error(`[task-media] ${error.stack || error.message}`),
});

const featureExecutionSource = require('./feature-execution-source');
function captureTaskExecutionSource(db, taskId, workingDirectory) {
  const task = db.prepare('SELECT test_type,source_root,source_commit FROM tasks WHERE id=?').get(safeId(taskId));
  return featureExecutionSource.captureSource(task, workingDirectory);
}
function launchSourceAudit(command, invocation) {
  // Registration/reporting helpers describe an execution; their checkout is
  // not evidence of the code that produced it. An explicit command wins even
  // when its historical source snapshot is unavailable.
  const helper = backgroundRegistrationHelper;
  const producer = command || invocation;
  if (!producer || helper.test(command ? featureExecutionSource.executionCommandName(command.command) : invocation.command_name)) return {};
  const start = parseJson(producer.source_audit_json, {}).start;
  const invocationStart = invocation && !helper.test(invocation.command_name) ? parseJson(invocation.source_audit_json, {}).start : null;
  if (command && start && invocationStart
    && (start.root !== invocationStart.root || start.fingerprint !== invocationStart.fingerprint)) {
    return { start: { ...start, status: 'conflict' }, producer: { commandExecutionId: command.id, skillInvocationId: invocation.id } };
  }
  return start ? { start, producer: command ? { commandExecutionId: command.id } : { skillInvocationId: invocation.id } } : {};
}

const backgroundRegistrationHelper = /^codex-(?:background-track|skill-report|feature-workflow|test-round)$/;

function externalSourceAudit(db, row, end = parseJson(row.source_audit_json, {}).end) {
  if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND test_type='feature'").get(row.task_id)) return {};
  const saved = parseJson(row.source_audit_json, {});
  const command = row.source_command_execution_id
    ? db.prepare('SELECT * FROM command_executions WHERE id=? AND task_id=?').get(row.source_command_execution_id, row.task_id) : null;
  // Attribution to the registration call is not producer evidence. Only the
  // separately bound producer may supply an execution source snapshot.
  const invocation = row.producer_invocation_id
    ? db.prepare('SELECT * FROM skill_invocations WHERE id=? AND task_id=?').get(row.producer_invocation_id, row.task_id) : null;
  if (row.source_command_execution_id && !command) return {};
  if (row.producer_invocation_id && !invocation) return {};
  const audit = launchSourceAudit(command, invocation);
  let resultCompletedAt = saved.resultCompletedAt;
  if (!resultCompletedAt && row.status !== 'running') {
    try {
      const done = fs.lstatSync(row.done_path);
      if (done.isFile() && !done.isSymbolicLink()) resultCompletedAt = new Date(done.mtimeMs).toISOString();
    } catch (error) { if (error.code !== 'ENOENT') return {}; }
  }
  if (audit.start?.status === 'captured' && Date.parse(resultCompletedAt) + 1 < Date.parse(audit.start.at)) {
    audit.start = { ...audit.start, status: 'unavailable', reason: 'The result predates the bound producer' };
  }
  return { ...(end && audit.start ? { ...featureExecutionSource.finishSource(audit.start, end), producer: audit.producer } : audit),
    ...(resultCompletedAt ? { resultCompletedAt } : {}) };
}

function bindExternalSource(db, row, command, producerInvocation, registrationInvocation) {
  if (command && row.source_command_execution_id && row.source_command_execution_id !== command.id) {
    throw statusError('A background generation is already linked to a different launch command', 409);
  }
  row.source_command_execution_id ||= command?.id || null;
  if (producerInvocation && row.producer_invocation_id && producerInvocation.id !== row.producer_invocation_id) {
    throw statusError('A background generation is already linked to a different producer invocation', 409);
  }
  row.producer_invocation_id ||= producerInvocation?.id || null;
  row.skill_invocation_id ||= registrationInvocation?.id || null;
  row.source_audit_json = JSON.stringify(externalSourceAudit(db, row));
  db.prepare(`UPDATE external_attempts SET source_command_execution_id=?, skill_invocation_id=?, producer_invocation_id=?, source_audit_json=? WHERE id=?`)
    .run(row.source_command_execution_id, row.skill_invocation_id, row.producer_invocation_id, row.source_audit_json, row.id);
  return row;
}

const featureWorkflows = require('./feature-workflow').createFeatureWorkflows({
  database: ensureStorage,
  validationSource(id, revision) {
    const task = ensureStorage().prepare('SELECT source_root FROM tasks WHERE id=?').get(id);
    try { return featureExecutionSource.sourceRevision(task?.source_root, revision); }
    catch (error) { throw statusError(error.message, 409); }
  },
  async verifyDelivery(id, state, evidence) {
    await this.deliveryValidation(id, state);
    const task = ensureStorage().prepare('SELECT source_root,working_dir FROM tasks WHERE id=?').get(id);
    const repository = task?.source_root || task?.working_dir;
    try {
      const branch = require('./feature-branch');
      branch.verifyDeliverySource(repository, state, evidence.commit);
      await branch.verifyRemoteDelivery(repository, state, evidence);
      return { remoteCommit: evidence.commit, verifiedAt: nowIso() };
    }
    catch (error) { throw statusError(error.message, 409); }
  },
  async deliveryValidation(taskId, state) {
    const evidence = state.stages.find(stage => stage.key === 'validation')?.evidence;
    if (!evidence?.reportKeys?.length) return;
    if (!evidence.reports?.length) throw statusError('Restart validation to bind actual report revisions before delivery', 409);
    const source = this.validationSource(taskId, evidence.commit);
    const scope = await this.validationScope(taskId, evidence, source, evidence.reports);
    this.validationReports(ensureStorage(), taskId, evidence, source, scope, evidence.reports);
  },
  async validationScope(taskId, evidence, source, pinnedReports) {
    const db = ensureStorage();
    const reports = this.validationReports(db, taskId, evidence, source, null, pinnedReports);
    const instances = require('./feature-test-instances');
    const roots = new Map();
    for (const reference of reports) {
      const payload = parseJson(db.prepare('SELECT payload_json FROM skill_reports WHERE id=?').get(reference.reportId).payload_json, {});
      const command = skillReportCommandExecution(db, taskId, payload);
      const external = command ? null : skillReportExternalAttempt(db, taskId, payload);
      const audit = command ? parseJson(command.source_audit_json, {}) : externalSourceAudit(db, external);
      roots.set(reference.reportId, instances.executionCollectionRoot(audit, command?.command || external?.execution_command));
    }
    const descriptors = reports.flatMap(report => skillReportArtifacts(db, taskId, report.reportId)
      .filter(artifact => artifact.kind === 'pytest-html').map(artifact => {
        const row = db.prepare('SELECT * FROM skill_report_artifacts WHERE task_id=? AND id=?').get(taskId, artifact.id);
        return { id: row.id, filePath: row.managed_path, bytes: Number(row.bytes), sha256: row.sha256,
          scope: report.reportId, executionKey: report.reportId, runId: report.reportId };
      }));
    // Large HTML parsing and integrity checks run outside the database write
    // transaction, in the existing bounded parser worker.
    const runs = await require('./pytest-result-summary').readTaskPytestRunSummaries(descriptors);
    return { reports, nodeids: new Set(runs.flatMap(run => roots.get(run.runId) == null ? []
      : run.cases.filter(item => item.outcome !== 'unknown').map(item => instances.repositoryNodeid(roots.get(run.runId), item.nodeid)).filter(Boolean))),
      incomplete: runs.some(run => !run.complete) || [...roots.values()].some(root => root == null) };
  },
  validationReports(db, taskId, evidence, source, scope, pinnedReports) {
    const reports = evidence.reportKeys.map(key => {
      const reference = pinnedReports?.find(report => report.reportKey === key);
      const row = pinnedReports
        ? reference && db.prepare('SELECT * FROM skill_reports WHERE task_id=? AND id=? AND report_key=? AND revision=?').get(taskId, reference.reportId, key, reference.revision)
        : db.prepare('SELECT * FROM skill_reports WHERE task_id=? AND report_key=? ORDER BY revision DESC LIMIT 1').get(taskId, key);
      if (!row || row.report_type !== 'test-result' || !['succeeded', 'failed', 'cancelled', 'partial'].includes(row.status)) {
        throw statusError('Validation must reference terminal test-result reports in this Task', 409);
      }
      const report = parseJson(row.payload_json, {});
      const command = skillReportCommandExecution(db, taskId, report);
      const external = skillReportExternalAttempt(db, taskId, report);
      if (command ? !['completed', 'failed', 'cancelled', 'interrupted'].includes(command.status)
        : !external || !['succeeded', 'failed', 'cancelled', 'lost'].includes(external.status)) {
        throw statusError('Validation reports require actual terminal execution evidence', 409);
      }
      try { featureExecutionSource.verifyReportSource(command ? parseJson(command.source_audit_json, {}) : externalSourceAudit(db, external), source); }
      catch (error) { throw statusError(error.message, 409); }
      if ((!evidence.nodeids.length || ['partial', 'cancelled'].includes(row.status)) && !evidence.gaps.length) {
        throw statusError('Record explicit validation gaps for missing Case results or incomplete execution', 409);
      }
      return { reportKey: key, reportId: row.id, revision: row.revision };
    });
    if (scope) {
      if (JSON.stringify(reports) !== JSON.stringify(scope.reports)) throw statusError('Validation reports changed while reading execution results; retry', 409);
      if (evidence.nodeids.some(nodeid => !scope.nodeids.has(nodeid))) {
        throw statusError('Validation NodeIDs must have actual results in the linked archived pytest HTML reports; run the producer with an explicit --rootdir inside the frozen checkout', 409);
      }
      if (scope.incomplete && !evidence.gaps.length) throw statusError('Record explicit validation gaps for incomplete report results', 409);
    }
    return reports;
  },
  task(db, id, context, writing) {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(canonicalTaskId(id));
    if (!task) throw statusError('Task not found', 404);
    assertExpectedTaskGeneration(task, context);
    if (context.turnId || context.attemptId) assertSkillReportRuntimeContext(db, task.id, context.turnId, context.attemptId);
    if (writing) {
      assertNoPlatformMaintenance(db);
      assertTaskMediaCleanupIdle(db, task);
      if (task.status === 'completed') throw statusError('Completed sessions are immutable history records', 409);
    }
    return task;
  },
  audit(db, id, event, context) {
    insertSessionWorklog(db, id, { kind: `feature.workflow.${event.kind}`, message: `Feature workflow ${event.kind}`,
      payload: event.payload, actor: context.actor || 'feature-workflow', requestId: context.requestId || '',
      turnId: context.turnId || null, attemptId: context.attemptId || null });
  },
  async loadPlan(id, reportId, artifactKey) {
    const db = ensureStorage();
    const artifact = db.prepare(`SELECT * FROM skill_report_artifacts WHERE task_id=? AND report_id=?
      AND artifact_key=? AND kind='feature-test-plan'`).get(id, String(reportId || ''), String(artifactKey || ''));
    if (!artifact) throw statusError('Register and archive this Task’s feature-test-plan file before advancing', 409);
    if (artifact.bytes > featurePlan.MAX_PLAN_BYTES) throw statusError('Test plan exceeds 2 MiB', 413);
    const opened = await openSkillReportArtifactFile(id, reportId, artifact.id);
    try {
      const content = await opened.fileHandle.readFile('utf8');
      return { plan: featurePlan.normalizePlan(JSON.parse(content)), artifact: rowToSkillReportArtifact(artifact) };
    } finally { await opened.fileHandle.close(); }
  },
});

function initializeStorageWorker() {
  if (require('node:worker_threads').isMainThread) throw new Error('Storage worker initialization requires an isolated thread');
  const db = getDatabase({ migrate: false });
  initializedDatabase = db;
}

async function snapshotInPlaceArtifactText(taskId, sourcePath, content) {
  inPlaceArtifactPath(ensureStorage(), taskId, sourcePath);
  const extension = path.extname(sourcePath).toLowerCase();
  // Keep platform versions outside business processors' HTML/log extension globs.
  const destination = path.join(path.dirname(sourcePath), `.artifact-version-${hashBuffer(content)}${extension}.snapshot`);
  const verifyExisting = async () => {
    let observed;
    for (let attempt = 0; attempt < 4; attempt++) {
      try { observed = await digestRegularFile(destination); break; }
      catch (error) {
        if (error.code !== 'ARCHIVE_FILE_CHANGED' || attempt === 3) throw error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    if (observed.bytes !== content.length || observed.sha256 !== hashBuffer(content)) {
      throw statusError('Published text snapshot failed integrity verification', 409);
    }
  };
  if (pathEntryExists(destination)) {
    await verifyExisting();
    return destination;
  }
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.promises.open(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    try { await fs.promises.link(temporary, destination); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await verifyExisting();
    }
    await fs.promises.unlink(temporary);
    await fsyncDirectory(path.dirname(destination));
  } finally {
    await handle?.close();
    try { await fs.promises.unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return destination;
}

function applyInPlaceHtmlView(html, view) {
  const replacements = new Map(view.replacements || []);
  const rewritten = replaceLiteralReferences(html, replacements);
  if (!view.check) return rewritten;
  const details = new Map(view.check.details || []);
  return rewriteVideoCheckReport(rewritten, descriptor => descriptor.run_id === view.check.runId
    ? { ...descriptor, source: view.check.source } : descriptor,
  snapshot => snapshot.run_id === view.check.runId
    ? mapVideoCheckDetails(snapshot, source => details.get(source) || source) : snapshot);
}

async function archiveInPlaceArtifact(db, taskId, row, candidate, context) {
  const sourcePath = inPlaceArtifactPath(db, taskId, candidate.sourcePath);
  const content = await readStablePytestArtifactFile(sourcePath, { label: candidate.label });
  const sha256 = hashBuffer(content);
  const artifactId = `report-artifact-${hashContent(`${row.id}\0${candidate.key}`).slice(0, 32)}`;
  const existing = db.prepare('SELECT * FROM skill_report_artifacts WHERE id=?').get(artifactId);
  if (existing) {
    const archived = await openDigestedRegularFile(inPlaceArtifactPath(db, taskId, existing.managed_path));
    try {
      if (archived.sha256 !== existing.sha256 || archived.bytes !== Number(existing.bytes)) {
        throw statusError('An archived in-place artifact failed integrity verification', 409);
      }
    } finally { await archived.handle.close(); }
    if (candidate.kind === 'pytest-html') {
      const repaired = await repairInPlaceSkillReportArtifactResources(taskId, existing.id, {
        jobOwner: context.jobOwner, onProgress: context.renewLease,
      });
      return { mediaWarningCount: repaired.unresolvedReferences };
    }
    return { mediaWarningCount: 0 };
  }
  // Pytest and later report-processing steps can still update the source file.
  // Keep the published document stable; media stays in its original location.
  if (candidate.kind === 'pytest-html') assertCompletedPytestHtml(content, candidate.label);
  const managedPath = await snapshotInPlaceArtifactText(taskId, sourcePath, content);
  let resources = [];
  let warnings = [];
  let view = {};
  if (candidate.kind === 'pytest-html') {
    const check = readVideoCheckReport(content.toString('utf8'));
    if (check) {
      const summaryPath = path.resolve(path.dirname(sourcePath), decodeLocalArtifactReference(check.descriptor.source, 'Video Check results'));
      if (pathEntryExists(summaryPath)) {
        const summary = readVideoCheckSummaryScript((await readStablePytestArtifactFile(summaryPath)).toString('utf8'));
        if (summary?.run_id === check.descriptor.run_id && !summary.complete
          && !['finished', 'stopped', 'interrupted'].includes(summary.worker_state)) {
          throw statusError('Video Check is still running', 409);
        }
      }
    }
    const selfContained = await selfContainedPytestHtml(content, sourcePath, candidate.workingDirectory);
    const indexed = await archivePytestMediaResources(selfContained.content, {
      taskId, reportId: row.id, artifactId, sourcePath,
      containmentRoot: candidate.workingDirectory, referenceContent: content,
      logReferences: selfContained.externalLogReferences, inPlace: true, onProgress: context.renewLease,
    });
    ({ resources, warnings, view } = indexed);
    view.containmentRoot = candidate.workingDirectory;
  }
  const now = nowIso();
  db.transaction(() => {
    assertSkillReportArtifactJobOwnership(db, row.id, context?.jobOwner);
    const latest = db.prepare('SELECT created_at FROM tasks WHERE id=?').get(taskId);
    if (!latest) throw statusError('Task was deleted during in-place archival', 409);
    db.prepare(`INSERT INTO skill_report_artifacts
      (id, task_id, report_id, artifact_key, label, kind, file_name, media_type, managed_path,
       bytes, sha256, source_sha256, created_at, storage_mode, view_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in-place', ?)`)
      .run(artifactId, taskId, row.id, candidate.key, candidate.label, candidate.kind,
        candidate.fileName, candidate.mediaType, managedPath, content.length, sha256, sha256, now, JSON.stringify(view));
    for (const resource of resources) {
      inPlaceArtifactPath(db, taskId, resource.deletedAt ? path.dirname(resource.managedPath) : resource.managedPath);
      db.prepare(`INSERT INTO skill_report_artifact_resources
        (id, task_id, report_id, artifact_id, resource_key, file_name, media_type, managed_path,
         bytes, sha256, created_at, storage_mode, view_json, media_deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in-place', ?, ?)`)
        .run(resource.id, taskId, row.id, artifactId, resource.resourceKey, resource.fileName,
          resource.mediaType, resource.managedPath, resource.bytes, resource.sha256, now,
          JSON.stringify(resource.viewContent == null ? {} : { content: resource.viewContent }), resource.deletedAt || '');
    }
    insertSessionWorklog(db, taskId, { kind: 'skill.report.artifact.archived',
      message: `Registered in-place artifact ${candidate.label}`,
      payload: { artifactId, storageMode: 'in-place', resources: resources.length,
        textSnapshotBytes: content.length + resources.filter(resource => resource.managedPath.endsWith('.snapshot'))
          .reduce((sum, resource) => sum + resource.bytes, 0), mediaCopiedBytes: 0 },
      actor: context.actor || 'artifact-worker' });
    if (warnings.length) insertSessionWorklog(db, taskId, { kind: 'skill.report.artifact.media_partial', level: 'warn',
      message: `${candidate.label}: ${warnings.length} unavailable resource(s)`, payload: { warnings: warnings.slice(0, 100) } });
  }).immediate();
  return { mediaWarningCount: warnings.length };
}

async function archivePytestHtmlArtifact(db, taskId, row, candidate, context = {}) {
  if (db.prepare('SELECT archive_mode FROM tasks WHERE id=?').get(taskId)?.archive_mode === 'in-place') {
    return archiveInPlaceArtifact(db, taskId, row, candidate, context);
  }
  await context.renewLease?.();
  ensureSessionStorage(taskId);
  ensureManagedDirectory(sessionSkillReportArtifactDir(taskId), {
    label: 'Skill report artifact root',
  });
  ensureManagedDirectory(sessionSkillReportArtifactDir(taskId, row.id), {
    label: 'Skill report artifact directory',
  });
  const artifactId = `report-artifact-${hashContent(`${row.id}\0${candidate.key}`).slice(0, 32)}`;
  const destinationPath = skillReportArtifactFile(taskId, row.id, artifactId, candidate.kind);
  const registeredArtifact = db.prepare(`
    SELECT * FROM skill_report_artifacts WHERE report_id=? AND artifact_key=?
  `).get(row.id, candidate.key);
  let archived;
  let archivedResources = [];
  let mediaWarnings = [];
  let repairedArtifact = false;
  let sourceSha256 = registeredArtifact?.source_sha256 || '';
  let sourceContentSnapshot = null;
  if (!pathEntryExists(destinationPath)) {
    let sourceStat;
    try {
      sourceStat = fs.lstatSync(candidate.sourcePath);
    } catch (error) {
      if (error.code === 'ENOENT') throw statusError('Pytest HTML report does not exist', 409);
      throw error;
    }
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
      throw statusError('Pytest HTML report must be a regular file', 409);
    }
    if (candidate.workingDirectory) {
      const resolvedSourcePath = fs.realpathSync(candidate.sourcePath);
      if (!pathContains(candidate.workingDirectory, resolvedSourcePath)) {
        throw statusError('Pytest HTML report must remain inside its execution working directory', 409);
      }
    }
    if (sourceStat.size > MAX_SKILL_REPORT_ARTIFACT_BYTES) {
      throw statusError(`Pytest HTML report exceeds ${MAX_SKILL_REPORT_ARTIFACT_BYTES} bytes`, 413);
    }
    const sourceContent = await readStablePytestArtifactFile(candidate.sourcePath, {
      label: 'Pytest HTML report',
    });
    sourceContentSnapshot = sourceContent;
    sourceSha256 = hashBuffer(sourceContent);
    assertCompletedPytestHtml(sourceContent, 'Pytest HTML report');
    const resolvedSourcePath = await fs.promises.realpath(candidate.sourcePath);
    const containmentRoot = candidate.workingDirectory || path.dirname(resolvedSourcePath);
    const selfContained = await selfContainedPytestHtml(
      sourceContent,
      resolvedSourcePath,
      containmentRoot,
    );
    const mediaArchive = await archivePytestMediaResources(selfContained.content, {
      taskId,
      reportId: row.id,
      artifactId,
      sourcePath: resolvedSourcePath,
      containmentRoot,
      referenceContent: sourceContent,
      logReferences: selfContained.externalLogReferences,
      mediaResourceLimit: context.mediaResourceLimit,
      onProgress: context.renewLease,
    });
    const archivedContent = mediaArchive.content;
    archivedResources = mediaArchive.resources;
    mediaWarnings = mediaArchive.warnings;
    archived = archivedContent === sourceContent
      ? await archiveFileAtomically({
        sourcePath: candidate.sourcePath,
        destinationPath,
        onProgress: context.renewLease,
      })
      : await archiveBufferAtomically(archivedContent, destinationPath, {
        onProgress: context.renewLease,
      });
  } else {
    const managedContent = await readStablePytestArtifactFile(destinationPath, {
      label: 'Managed pytest HTML report',
    });
    assertCompletedPytestHtml(managedContent, 'Managed pytest HTML report');
    if (registeredArtifact
      && (registeredArtifact.managed_path !== destinationPath
        || Number(registeredArtifact.bytes) !== managedContent.length
        || registeredArtifact.sha256 !== hashBuffer(managedContent))) {
      throw statusError('Managed pytest HTML report failed integrity verification', 409);
    }
    const resolvedSourcePath = path.resolve(candidate.sourcePath);
    const containmentRoot = candidate.workingDirectory || path.dirname(resolvedSourcePath);
    if (pathEntryExists(candidate.sourcePath)) {
      sourceContentSnapshot = await readStablePytestArtifactFile(candidate.sourcePath, {
        label: 'Pytest HTML report',
      });
      assertCompletedPytestHtml(sourceContentSnapshot, 'Pytest HTML report');
    }
    let repairSourceContent = managedContent;
    let repairReferenceContent = managedContent;
    let sourceVerifiedForRepair = false;
    if (!registeredArtifact && sourceContentSnapshot) {
      // A previous owner may have written the file before losing its lease.
      // No published record owns it yet; rebuild its index from the source.
      repairSourceContent = sourceContentSnapshot;
      repairReferenceContent = sourceContentSnapshot;
      sourceVerifiedForRepair = true;
      sourceSha256 = hashBuffer(sourceContentSnapshot);
    }
    const hasOmittedLogs = managedContent.includes(OMITTED_PYTEST_LOG_DATA_URL)
      || managedContent.includes(
        'data:text/plain;charset=utf-8,Log%20omitted%3A%20artifact%20size%20limit',
      );
    if (hasOmittedLogs && sourceContentSnapshot) {
      const sourceContent = sourceContentSnapshot;
      const legacySelfContained = await selfContainedPytestHtml(
        sourceContent,
        resolvedSourcePath,
        containmentRoot,
        { omitOversizedLogs: true },
      );
      const legacyMediaArchive = await archivePytestMediaResources(legacySelfContained.content, {
        taskId,
        reportId: row.id,
        artifactId,
        sourcePath: resolvedSourcePath,
        containmentRoot,
        referenceContent: sourceContent,
        mediaResourceLimit: context.mediaResourceLimit,
      });
      if (legacyMediaArchive.content.equals(managedContent)) {
        repairSourceContent = sourceContent;
        repairReferenceContent = sourceContent;
        sourceVerifiedForRepair = true;
        sourceSha256 = hashBuffer(sourceContent);
      }
    }
    const selfContained = await selfContainedPytestHtml(
      repairSourceContent,
      resolvedSourcePath,
      containmentRoot,
    );
    const mediaArchive = await archivePytestMediaResources(selfContained.content, {
      taskId,
      reportId: row.id,
      artifactId,
      sourcePath: resolvedSourcePath,
      containmentRoot,
      referenceContent: repairReferenceContent,
      logReferences: selfContained.externalLogReferences,
      mediaResourceLimit: context.mediaResourceLimit,
      onProgress: context.renewLease,
    });
    const repairedContent = mediaArchive.content;
    archivedResources = mediaArchive.resources;
    mediaWarnings = mediaArchive.warnings;
    if (repairedContent.equals(managedContent)) {
      archived = await digestRegularFile(destinationPath, {
        label: 'Managed pytest HTML report',
        onProgress: context.renewLease,
      });
    } else {
      if (hasOmittedLogs && !sourceVerifiedForRepair) {
        throw statusError('Pytest HTML source no longer reproduces its managed archive', 409);
      }
      archived = await replaceArchivedBufferAtomically(repairedContent, destinationPath, {
        onProgress: context.renewLease,
      });
      repairedArtifact = true;
    }
  }
  if (archived.bytes > MAX_SKILL_REPORT_ARTIFACT_BYTES) {
    throw statusError(`Pytest HTML report exceeds ${MAX_SKILL_REPORT_ARTIFACT_BYTES} bytes`, 413);
  }
  const createdAt = nowIso();
  db.transaction(() => {
    assertSkillReportArtifactJobOwnership(db, row.id, context?.jobOwner);
    const existing = db.prepare(`
      SELECT * FROM skill_report_artifacts WHERE report_id=? AND artifact_key=?
    `).get(row.id, candidate.key);
    if (existing) {
      if (existing.managed_path !== destinationPath) {
        throw statusError('Registered pytest HTML report does not match its managed archive', 409);
      }
      if (Number(existing.bytes) !== archived.bytes || existing.sha256 !== archived.sha256) {
        if (!repairedArtifact) {
          throw statusError('Registered pytest HTML report does not match its managed archive', 409);
        }
        db.prepare(`
          UPDATE skill_report_artifacts SET bytes=?, sha256=?, source_sha256=? WHERE id=?
        `).run(archived.bytes, archived.sha256, sourceSha256, existing.id);
        insertSessionWorklog(db, taskId, {
          turnId: row.turn_id || null,
          ts: createdAt,
          kind: 'skill.report.artifact.repaired',
          message: `Repaired managed content and embedded local assets in ${candidate.label}`,
          actor: context.actor || 'operator:artifact-repair',
          requestId: context.requestId || '',
          payload: {
            reportId: row.id,
            artifactId,
            kind: candidate.kind,
            bytes: archived.bytes,
            sha256: archived.sha256,
            sourceExternalAttemptId: candidate.externalAttemptId || null,
          },
        });
      } else if (sourceSha256 && existing.source_sha256 !== sourceSha256) {
        db.prepare('UPDATE skill_report_artifacts SET source_sha256=? WHERE id=?')
          .run(sourceSha256, existing.id);
      }
    } else {
      db.prepare(`
        INSERT INTO skill_report_artifacts(
          id, task_id, report_id, artifact_key, label, kind, file_name,
          media_type, managed_path, bytes, sha256, source_sha256, created_at, view_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        artifactId, taskId, row.id, candidate.key, candidate.label, candidate.kind,
        candidate.fileName, candidate.mediaType, destinationPath,
        archived.bytes, archived.sha256, sourceSha256, createdAt,
        JSON.stringify({ containmentRoot: candidate.workingDirectory || path.dirname(path.resolve(candidate.sourcePath)) }),
      );
      insertSessionWorklog(db, taskId, {
        turnId: row.turn_id || null,
        ts: createdAt,
        kind: 'skill.report.artifact.archived',
        message: `Archived ${candidate.label}`,
        actor: context.actor || `skill:${row.skill_id}`,
        requestId: context.requestId || '',
        payload: {
          reportId: row.id,
          artifactId,
          kind: candidate.kind,
          bytes: archived.bytes,
          sha256: archived.sha256,
          sourceExternalAttemptId: candidate.externalAttemptId || null,
        },
      });
    }
    for (const resource of archivedResources) {
      const existingResource = db.prepare(`
        SELECT * FROM skill_report_artifact_resources
        WHERE artifact_id=? AND resource_key=?
      `).get(artifactId, resource.resourceKey);
      if (existingResource) {
        if (path.resolve(existingResource.managed_path) !== path.resolve(resource.managedPath)
          || Number(existingResource.bytes) !== resource.bytes
          || existingResource.sha256 !== resource.sha256) {
          throw statusError('Registered pytest HTML media does not match its managed archive', 409);
        }
        if (resource.sourceSha256) db.prepare(`UPDATE skill_report_artifact_resources
          SET view_json=json_set(view_json,'$.sourceBytes',?,'$.sourceSha256',?) WHERE id=?`)
          .run(resource.sourceBytes, resource.sourceSha256, existingResource.id);
        continue;
      }
      db.prepare(`
        INSERT INTO skill_report_artifact_resources(
          id, task_id, report_id, artifact_id, resource_key, file_name,
          media_type, managed_path, bytes, sha256, created_at, media_deleted_at, view_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        resource.id, taskId, row.id, artifactId, resource.resourceKey, resource.fileName,
        resource.mediaType, resource.managedPath, resource.bytes, resource.sha256, createdAt, resource.deletedAt || '',
        JSON.stringify(resource.sourceSha256 ? { sourceBytes: resource.sourceBytes, sourceSha256: resource.sourceSha256 } : {}),
      );
    }
    if (mediaWarnings.length) {
      insertSessionWorklog(db, taskId, {
        turnId: row.turn_id || null,
        ts: createdAt,
        kind: 'skill.report.artifact.media_partial',
        level: 'warn',
        message: `Archived ${candidate.label} with ${mediaWarnings.length} unavailable media reference(s)`,
        actor: context.actor || `skill:${row.skill_id}`,
        requestId: context.requestId || '',
        payload: {
          reportId: row.id,
          artifactId,
          warningCount: mediaWarnings.length,
          warnings: mediaWarnings.slice(0, 100),
        },
      });
    }
  }).immediate();
  await context.renewLease?.();
  return { mediaWarningCount: mediaWarnings.length };
}

function projectRunVideosDirectory(sourcePath) {
  const reportDirectory = path.dirname(path.resolve(sourcePath));
  if (path.basename(reportDirectory) !== 'report') return null;
  const runDirectory = path.dirname(reportDirectory);
  if (path.basename(path.dirname(runDirectory)) !== 'task') return null;
  return path.join(runDirectory, 'videos');
}

async function projectMediaInventory(videosDirectory, containmentRoot) {
  const files = [], directories = [];
  const visit = async (directory) => {
    const stat = await fs.promises.lstat(directory, { bigint: true });
    if (!stat.isDirectory() || fs.realpathSync(directory) !== directory) throw statusError('Project media directory changed', 409);
    directories.push({ path: directory, identity: `${stat.dev}:${stat.ino}` });
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath);
      } else {
        const stat = await fs.promises.lstat(entryPath, { bigint: true });
        files.push({ path: entryPath, key: path.relative(containmentRoot, entryPath).split(path.sep).join('/'),
          regular: stat.isFile(), fingerprint: projectMediaFingerprint(stat) });
      }
    }
  };
  await visit(videosDirectory);
  return { files, directories };
}

function projectMediaFingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function archivedResourcesForReportRun(db, taskId, row) {
  const rows = row.step_run_id
    ? db.prepare(`
      SELECT DISTINCT resource.resource_key,resource.bytes,resource.sha256,resource.view_json
      FROM skill_report_artifact_resources resource
      JOIN skill_reports report ON report.id=resource.report_id AND report.task_id=resource.task_id
      WHERE resource.task_id=? AND report.step_run_id=?
    `).all(taskId, row.step_run_id)
    : db.prepare(`
      SELECT DISTINCT resource_key,bytes,sha256,view_json
      FROM skill_report_artifact_resources
      WHERE task_id=? AND report_id=?
    `).all(taskId, row.id);
  const resources = new Map();
  for (const resource of rows) {
    const versions = resources.get(resource.resource_key) || [];
    const source = parseJson(resource.view_json, {});
    const hasSourceDigest = Number.isSafeInteger(source.sourceBytes) && source.sourceBytes >= 0
      && /^[a-f0-9]{64}$/.test(source.sourceSha256 || '');
    versions.push(hasSourceDigest ? { bytes: source.sourceBytes, sha256: source.sourceSha256 } : resource);
    resources.set(resource.resource_key, versions);
  }
  return resources;
}

function projectMediaReferenceView(db) {
  let revision = null, references = [];
  return () => {
    const current = db.prepare("SELECT value FROM metadata WHERE key='task_file_reference_revision'").get()?.value || '0';
    if (current !== revision) {
      references = taskFileReferences(db);
      revision = current;
    }
    return references;
  };
}

function projectMediaIsShared(db, taskId, videosDirectory, referenceView) {
  const runDirectory = path.dirname(videosDirectory);
  if (otherTaskWorkingDirectories(db, taskId).some(directory => pathContains(runDirectory, directory))) return true;
  // Cache declarations while their database revision is unchanged. Resolve
  // paths again for every check so changed filesystem aliases stay protected.
  return (referenceView ? referenceView() : taskFileReferences(db)).some(reference => {
    if (reference.task_id === taskId) return false;
    const paths = taskFileCleanup.referencePaths(reference.path);
    return paths.some(file => pathContains(runDirectory, file) || pathContains(file, videosDirectory));
  });
}

function unlinkVerifiedProjectMedia(file) {
  const directory = path.dirname(file.path);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const parent = process.platform === 'linux' ? `/proc/self/fd/${fd}` : directory;
    if (fs.realpathSync(parent) !== directory) return;
    const target = path.join(parent, path.basename(file.path));
    let current;
    try { current = fs.lstatSync(target, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!current.isFile() || projectMediaFingerprint(current) !== file.fingerprint) return;
    fs.unlinkSync(target);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function appendProjectMediaCleanupWorklog(db, taskId, event) {
  try {
    insertSessionWorklog(db, taskId, event);
  } catch {
    // The archive has already been committed; cleanup observability must not
    // turn a successful archive into a retry or remove its managed artifact.
  }
}

async function removeArchivedProjectVideos(db, taskId, row, candidates, context = {}) {
  const archivedResources = archivedResourcesForReportRun(db, taskId, row);
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
  if (!task) return;
  const directories = new Map();
  for (const candidate of candidates) {
    const videosDirectory = projectRunVideosDirectory(candidate.sourcePath);
    if (videosDirectory && !directories.has(videosDirectory)) {
      directories.set(videosDirectory, candidate.workingDirectory || path.dirname(candidate.sourcePath));
    }
  }
  const failures = [];
  for (const [videosDirectory, containmentRoot] of directories) {
    await context.renewLease?.();
    let stat;
    try {
      stat = await fs.promises.lstat(videosDirectory);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      appendProjectMediaCleanupWorklog(db, taskId, {
        kind: 'skill.report.project_media_cleanup_failed',
        level: 'warn',
        message: `Could not inspect project media directory ${videosDirectory}`,
        actor: context.actor || 'artifact-worker',
        requestId: context.requestId || '',
        payload: { videosDirectory, error: String(error.message || error) },
      });
      failures.push(error);
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      appendProjectMediaCleanupWorklog(db, taskId, {
        kind: 'skill.report.project_media_cleanup_skipped',
        level: 'warn',
        message: `Project media path is not a regular directory: ${videosDirectory}`,
        actor: context.actor || 'artifact-worker',
        requestId: context.requestId || '',
        payload: { videosDirectory },
      });
      failures.push(statusError(`Project media path is not a regular directory: ${videosDirectory}`, 409));
      continue;
    }
    if (projectMediaIsShared(db, taskId, videosDirectory)) {
      appendProjectMediaCleanupWorklog(db, taskId, { kind: 'skill.report.project_media_cleanup_deferred',
        message: `Kept project media referenced by another Task: ${videosDirectory}`,
        actor: context.actor || 'artifact-worker', requestId: context.requestId || '',
        payload: { videosDirectory, reason: 'shared_task_reference' } });
      continue;
    }
    const inventory = await projectMediaInventory(videosDirectory, containmentRoot);
    const unarchived = inventory.files.filter(file => !file.regular || !archivedResources.has(file.key)).map(file => file.key);
    if (unarchived.length) {
      appendProjectMediaCleanupWorklog(db, taskId, {
        kind: 'skill.report.project_media_cleanup_deferred',
        level: 'warn',
        message: `Kept project media directory with ${unarchived.length} unarchived file(s): ${videosDirectory}`,
        actor: context.actor || 'artifact-worker',
        requestId: context.requestId || '',
        payload: {
          videosDirectory,
          unarchivedCount: unarchived.length,
          unarchivedResourceKeys: unarchived.slice(0, 100),
        },
      });
      continue;
    }
    try {
      const cleanBatch = db.transaction(files => {
        assertNoPlatformMaintenance(db);
        assertSkillReportArtifactJobOwnership(db, row.id, context.jobOwner);
        if (!db.prepare('SELECT 1 FROM tasks WHERE id=? AND created_at=?').get(taskId, task.created_at)
          || !db.prepare('SELECT 1 FROM skill_reports WHERE id=? AND task_id=?').get(row.id, taskId)) return false;
        if (projectMediaIsShared(db, taskId, videosDirectory)) return false;
        for (const file of files) unlinkVerifiedProjectMedia(file);
        return true;
      });
      let shared = false;
      for (let offset = 0; offset < inventory.files.length; offset += TASK_MEDIA_CLEANUP_BATCH_SIZE) {
        await context.renewLease?.();
        // Hash without a SQLite write lock; recheck ownership and file identity
        // in the short deletion transaction. Late business output must survive.
        const verified = [];
        for (const file of inventory.files.slice(offset, offset + TASK_MEDIA_CLEANUP_BATCH_SIZE)) {
          try {
            const opened = await openDigestedRegularFile(file.path, { onProgress: context.renewLease });
            try {
              const current = await opened.handle.stat({ bigint: true });
              if (projectMediaFingerprint(current) === file.fingerprint && archivedResources.get(file.key)
                .some(resource => resource.bytes === opened.bytes && resource.sha256 === opened.sha256)) verified.push(file);
            } finally { await opened.handle.close(); }
          } catch (error) {
            if (!['ARCHIVE_FILE_MISSING', 'ARCHIVE_FILE_CHANGED', 'ARCHIVE_UNSAFE_FILE'].includes(error.code)) throw error;
          }
        }
        if (!cleanBatch.immediate(verified)) { shared = true; break; }
      }
      if (!shared) db.transaction(() => {
        if (!cleanBatch([])) return;
        for (const directory of [...inventory.directories].reverse()) {
          try {
            if (fs.realpathSync(directory.path) !== directory.path || cleanupPathIdentity(directory.path) !== directory.identity) continue;
            fs.rmdirSync(directory.path);
          } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
        }
      }).immediate();
      await context.renewLease?.();
      const retained = pathEntryExists(videosDirectory);
      appendProjectMediaCleanupWorklog(db, taskId, {
        kind: retained ? 'skill.report.project_media_cleanup_deferred' : 'skill.report.project_media_cleaned',
        message: retained ? `Kept shared, changed or newly produced project media: ${videosDirectory}`
          : `Removed archived project media directory ${videosDirectory}`,
        actor: context.actor || 'artifact-worker',
        requestId: context.requestId || '',
        payload: { videosDirectory, reason: retained ? 'shared_changed_or_new_files' : 'archived_files_removed' },
      });
    } catch (error) {
      appendProjectMediaCleanupWorklog(db, taskId, {
        kind: 'skill.report.project_media_cleanup_failed',
        level: 'warn',
        message: `Could not remove project media directory ${videosDirectory}`,
        actor: context.actor || 'artifact-worker',
        requestId: context.requestId || '',
        payload: { videosDirectory, error: String(error.message || error) },
      });
      failures.push(error);
    }
  }
  if (failures.length) {
    throw statusError(`Could not clean ${failures.length} archived project media director${failures.length === 1 ? 'y' : 'ies'}`, 409);
  }
}

function artifactArchivalError(failures, candidateCount) {
  if (failures.length === 1 && candidateCount === 1) return failures[0].error;
  const details = failures.map(({ declaration, error }) => (
    `${declaration.key}: ${String(error.message || error)}`
  ));
  const statusCode = Number(failures.find(({ error }) => error?.statusCode)?.error.statusCode) || 409;
  return statusError(
    `Failed to archive ${failures.length} of ${candidateCount} declared artifacts: ${details.join('; ')}`,
    statusCode,
  );
}

async function archiveSkillReportArtifacts(sessionId, reportId, context = {}) {
  const db = ensureStorage();
  assertNoPlatformMaintenance(db);
  const taskId = canonicalTaskId(sessionId);
  const row = db.prepare('SELECT * FROM skill_reports WHERE task_id=? AND id=?')
    .get(taskId, String(reportId || ''));
  if (!row) throw statusError('Skill report not found', 404);
  assertSkillReportArtifactJobOwnership(db, row.id, context.jobOwner);
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
  if (!task) throw statusError(`Session ${taskId} not found`, 404);
  assertTaskMediaCleanupIdle(db, task);
  if (task.status === 'completed') {
    throw statusError('Completed sessions are immutable history records', 409);
  }
  const report = parseJson(row.payload_json, {});
  const allDeclarations = Array.isArray(report.artifacts) ? report.artifacts : [];
  const selectedDeclarations = Array.isArray(context.artifactKeys)
    ? allDeclarations.filter((artifact) => context.artifactKeys.includes(artifact.key))
    : allDeclarations;
  const declarations = selectedDeclarations.length
    ? retainedTerminalArtifacts(db, skillReportExternalAttempt(db, taskId, report), selectedDeclarations)
    : selectedDeclarations;
  if (declarations.length !== selectedDeclarations.length) {
    insertSessionWorklog(db, taskId, { kind: 'skill.report.artifacts.superseded_missing',
      actor: context.actor || 'artifact-worker',
      message: 'Skipped unproduced HTML from an older failed technical attempt after a successful retry.',
      payload: { reportId: row.id, externalAttemptId: report.executionEvidence.externalAttemptId,
        skippedKeys: selectedDeclarations.filter(artifact => !declarations.includes(artifact)).map(artifact => artifact.key) } });
  }
  if (!declarations.length) {
    completeSkillReportArtifactJob(db, row.id, context.jobOwner);
    return rowToSkillReport(row, db);
  }
  const evidence = declaredArtifactExecutionEvidence(db, taskId, report, row.step_run_id || '');
  const reusable = await verifiedReusableSkillReportArtifacts(db, row, { ...report, artifacts: declarations }, evidence, context);
  if (reusable.artifactsByKey.size) {
    insertSessionWorklog(db, taskId, {
      turnId: row.turn_id || null,
      kind: 'skill.report.artifacts.reused',
      message: `Reused ${reusable.artifactsByKey.size} managed artifact(s) from prior report revisions`,
      actor: context.actor || `skill:${row.skill_id}`,
      requestId: context.requestId || '',
      payload: {
        reportId: row.id,
        sourceReportId: reusable.sourceReportIds[0] || '',
        sourceReportIds: reusable.sourceReportIds,
        artifactKeys: [...reusable.artifactsByKey.keys()],
      },
    });
  }
  if (reusable.artifactsByKey.size === declarations.length) {
    completeSkillReportArtifactJob(db, row.id, context.jobOwner);
    return rowToSkillReport(row, db);
  }
  const failures = [];
  const artifactCandidates = [];
  let mediaWarningCount = 0;
  for (const declaration of declarations) {
    if (reusable.artifactsByKey.has(declaration.key)) continue;
    try {
      const candidate = declaredArtifactCandidate(declaration, evidence, declarations.length);
      if (candidate.kind === 'pytest-html') {
        artifactCandidates.push(candidate);
        const result = await archivePytestHtmlArtifact(db, taskId, row, candidate, context);
        mediaWarningCount += Number(result?.mediaWarningCount || 0);
      } else {
        await archiveFailureAnalysisArtifact(db, taskId, row, candidate, context);
      }
    } catch (error) {
      if (error.artifactArchiveControlError) throw error;
      failures.push({ declaration, error });
    }
  }
  if (failures.length) {
    throw artifactArchivalError(failures, declarations.length - reusable.artifactsByKey.size);
  }
  if (mediaWarningCount === 0 && task.archive_mode !== 'in-place') {
    await removeArchivedProjectVideos(db, taskId, row, artifactCandidates, context);
  }
  completeSkillReportArtifactJob(db, row.id, context.jobOwner);
  return rowToSkillReport(row, db);
}

function queueSkillReportArtifactJob(db, taskId, reportId, createdAt = nowIso(), ownerInput = '') {
  const owner = String(ownerInput || '').trim();
  const leaseExpiresAt = owner
    ? new Date(Date.now() + REPORT_ARTIFACT_JOB_LEASE_MS).toISOString()
    : '';
  db.prepare(`
    INSERT INTO skill_report_artifact_jobs(
      report_id, task_id, status, attempt_count, lease_owner, lease_expires_at,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(report_id) DO NOTHING
  `).run(
    reportId,
    taskId,
    owner ? 'processing' : 'pending',
    owner ? 1 : 0,
    owner,
    leaseExpiresAt,
    createdAt,
    createdAt,
  );
}

function assertSkillReportArtifactJobOwnership(db, reportId, ownerInput = '') {
  const owner = String(ownerInput || '').trim();
  const job = db.prepare('SELECT status,lease_owner FROM skill_report_artifact_jobs WHERE report_id=?').get(reportId);
  const changed = owner
    ? job?.status !== 'processing' || job.lease_owner !== owner
    : job?.status === 'processing';
  if (changed) {
    throw Object.assign(statusError('Skill report artifact job ownership changed before metadata publication', 409),
      { artifactArchiveControlError: true });
  }
}

function completeSkillReportArtifactJob(db, reportId, ownerInput = '') {
  const owner = String(ownerInput || '').trim();
  const now = nowIso();
  const changed = db.prepare(`
    UPDATE skill_report_artifact_jobs
    SET status='completed', lease_owner='', lease_expires_at='', next_attempt_at='',
      last_error='', completed_at=?, updated_at=?
    WHERE report_id=? AND status<>'completed'
      AND (?='' OR (status='processing' AND lease_owner=?))
  `).run(now, now, reportId, owner, owner);
  if (owner && changed.changes !== 1) {
    throw Object.assign(statusError('Skill report artifact job ownership changed before completion', 409), { artifactArchiveControlError: true });
  }
}

function renewSkillReportArtifactJobLease(reportId, ownerInput) {
  const owner = String(ownerInput || '').trim();
  if (!owner) return;
  const now = nowIso();
  const leaseExpiresAt = new Date(Date.now() + REPORT_ARTIFACT_JOB_LEASE_MS).toISOString();
  const changed = ensureStorage().prepare(`
    UPDATE skill_report_artifact_jobs
    SET lease_expires_at=?, updated_at=?
    WHERE report_id=? AND status='processing' AND lease_owner=?
  `).run(leaseExpiresAt, now, String(reportId || ''), owner);
  if (changed.changes !== 1) {
    throw Object.assign(statusError('Skill report artifact job ownership changed during archival', 409), { artifactArchiveControlError: true });
  }
}

function reportArtifactJobRetryDelayMs(attemptCount) {
  const exponent = Math.min(10, Math.max(0, Number(attemptCount || 1) - 1));
  return Math.min(REPORT_ARTIFACT_JOB_MAX_RETRY_MS, 5000 * (2 ** exponent));
}

function retireSupersededSessionArtifactRetries(db, now) {
  const superseded = db.prepare(`
    SELECT job.report_id, job.task_id, job.last_error, latest.id AS replacement_id
    FROM skill_report_artifact_jobs job
    JOIN tasks task ON task.id=job.task_id AND task.archive_mode='in-place'
    JOIN skill_reports previous ON previous.id=job.report_id
    JOIN skill_reports latest ON latest.task_id=previous.task_id
      AND latest.report_key=previous.report_key AND latest.revision>previous.revision
    JOIN skill_report_artifact_jobs replacement ON replacement.report_id=latest.id
    WHERE job.status='retry' AND replacement.status='completed'
      AND NOT EXISTS (SELECT 1 FROM skill_reports newer
        WHERE newer.task_id=latest.task_id AND newer.report_key=latest.report_key
          AND newer.revision>latest.revision)
  `).all();
  for (const job of superseded) {
    db.prepare(`UPDATE skill_report_artifact_jobs
      SET status='failed', next_attempt_at='', completed_at=?, updated_at=?
      WHERE report_id=? AND status='retry'`).run(now, now, job.report_id);
    insertSessionWorklog(db, job.task_id, {
      kind: 'skill.report.artifact.superseded',
      message: 'Stopped an older artifact retry after its replacement revision archived successfully',
      payload: { reportId: job.report_id, replacementReportId: job.replacement_id, error: job.last_error },
      actor: 'artifact-worker',
    });
  }
}

function claimSkillReportArtifactJobs(workerId, limit = 1) {
  const db = ensureStorage();
  const owner = String(workerId || '').trim();
  if (!owner) throw statusError('Artifact job worker id is required', 400);
  const now = nowIso();
  const leaseExpiresAt = new Date(Date.now() + REPORT_ARTIFACT_JOB_LEASE_MS).toISOString();
  return db.transaction(() => {
    if (platformMaintenanceFromDatabase(db, now)) return [];
    retireSupersededSessionArtifactRetries(db, now);
    const candidates = db.prepare(`
      SELECT jobs.* FROM skill_report_artifact_jobs jobs JOIN tasks ON tasks.id=jobs.task_id
      WHERE NOT ${TASK_MEDIA_CLEANUP_SQL} AND (
        (jobs.status IN ('pending','retry') AND (jobs.next_attempt_at='' OR jobs.next_attempt_at<=?))
        OR (jobs.status='processing' AND jobs.lease_expires_at<=?)
      )
      ORDER BY jobs.created_at, jobs.report_id LIMIT ?
    `).all(now, now, boundedLimit(limit, 1));
    const claimed = [];
    for (const candidate of candidates) {
      const changed = db.prepare(`
        UPDATE skill_report_artifact_jobs
        SET status='processing', attempt_count=attempt_count+1, lease_owner=?,
          lease_expires_at=?, updated_at=?
        WHERE report_id=? AND (
          (status IN ('pending','retry') AND (next_attempt_at='' OR next_attempt_at<=?))
          OR (status='processing' AND lease_expires_at<=?)
        )
      `).run(owner, leaseExpiresAt, now, candidate.report_id, now, now);
      if (changed.changes) {
        claimed.push(db.prepare('SELECT * FROM skill_report_artifact_jobs WHERE report_id=?')
          .get(candidate.report_id));
      }
    }
    return claimed;
  }).immediate();
}

async function processSkillReportArtifactJob(reportId, workerId) {
  const db = ensureStorage();
  const row = db.prepare(`
    SELECT * FROM skill_report_artifact_jobs
    WHERE report_id=? AND status='processing' AND lease_owner=?
  `).get(String(reportId || ''), String(workerId || ''));
  if (!row) return { ok: false, lostLease: true };
  try {
    const report = await archiveSkillReportArtifacts(row.task_id, row.report_id, {
      actor: 'artifact-worker',
      jobOwner: workerId,
      renewLease: () => renewSkillReportArtifactJobLease(row.report_id, workerId),
    });
    return { ok: true, report };
  } catch (error) {
    const now = nowIso();
    const exhausted = Number(row.attempt_count) >= REPORT_ARTIFACT_JOB_MAX_ATTEMPTS;
    const retryAt = exhausted
      ? ''
      : new Date(Date.now() + reportArtifactJobRetryDelayMs(row.attempt_count)).toISOString();
    db.transaction(() => {
      const changed = db.prepare(`
        UPDATE skill_report_artifact_jobs
        SET status=?, lease_owner='', lease_expires_at='', next_attempt_at=?,
          last_error=?, updated_at=?
        WHERE report_id=? AND status='processing' AND lease_owner=?
      `).run(
        exhausted ? 'failed' : 'retry', retryAt,
        String(error.message || error).slice(0, 4000), now, row.report_id, workerId,
      );
      if (!changed.changes) return;
      insertSessionWorklog(db, row.task_id, {
        kind: exhausted ? 'skill.report.artifact.failed' : 'skill.report.artifact.retry_scheduled',
        level: 'warn',
        message: exhausted
          ? `Artifact archival failed after ${Number(row.attempt_count)} attempts`
          : `Artifact archival will retry at ${retryAt}`,
        actor: 'artifact-worker',
        payload: {
          reportId: row.report_id,
          attemptCount: Number(row.attempt_count),
          retryAt,
          error: String(error.message || error),
        },
      });
    }).immediate();
    return { ok: false, error: String(error.message || error), retryAt, exhausted };
  }
}

async function archiveFailureAnalysisArtifact(db, taskId, row, candidate, context) {
  if (candidate.kind !== 'feature-test-plan'
    && db.prepare('SELECT archive_mode FROM tasks WHERE id=?').get(taskId)?.archive_mode === 'in-place') {
    return archiveInPlaceArtifact(db, taskId, row, candidate, context || {});
  }
  await context?.renewLease?.();
  ensureSessionStorage(taskId);
  ensureManagedDirectory(sessionSkillReportArtifactDir(taskId), {
    label: 'Skill report artifact root',
  });
  ensureManagedDirectory(sessionSkillReportArtifactDir(taskId, row.id), {
    label: 'Skill report artifact directory',
  });
  const artifactId = `report-artifact-${hashContent(`${row.id}\0${candidate.key}`).slice(0, 32)}`;
  const destinationPath = skillReportArtifactFile(taskId, row.id, artifactId, candidate.kind);
  const registeredArtifact = db.prepare(`
    SELECT * FROM skill_report_artifacts WHERE report_id=? AND artifact_key=?
  `).get(row.id, candidate.key);
  let archived;
  if (!pathEntryExists(destinationPath)) {
    let sourceStat;
    try {
      sourceStat = fs.lstatSync(candidate.sourcePath);
    } catch (error) {
      if (error.code === 'ENOENT') throw statusError('Failure analysis report does not exist', 409);
      throw error;
    }
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
      throw statusError('Failure analysis report must be a regular file', 409);
    }
    const resolvedSourcePath = fs.realpathSync(candidate.sourcePath);
    if (!pathContains(candidate.workingDirectory, resolvedSourcePath)) {
      throw statusError('Failure analysis report must remain inside its execution working directory', 409);
    }
    if (sourceStat.size > MAX_SKILL_REPORT_ARTIFACT_BYTES) {
      throw statusError(`Failure analysis report exceeds ${MAX_SKILL_REPORT_ARTIFACT_BYTES} bytes`, 413);
    }
    if (candidate.kind === 'feature-test-plan') {
      const content = await readStablePytestArtifactFile(candidate.sourcePath, { maxBytes: featurePlan.MAX_PLAN_BYTES, label: 'Feature test plan' });
      featurePlan.normalizePlan(JSON.parse(content.toString('utf8')));
      archived = await archiveBufferAtomically(content, destinationPath, { onProgress: context?.renewLease });
    } else archived = await archiveFileAtomically({
        sourcePath: candidate.sourcePath, destinationPath, onProgress: context?.renewLease,
      });
  } else {
    archived = await readStablePytestArtifactFile(destinationPath, {
      label: 'Managed failure analysis report',
    });
    if (candidate.kind === 'feature-test-plan') featurePlan.normalizePlan(JSON.parse(archived.toString('utf8')));
    archived = { bytes: archived.length, sha256: hashBuffer(archived) };
    if (registeredArtifact
      && (registeredArtifact.managed_path !== destinationPath
        || Number(registeredArtifact.bytes) !== archived.bytes
        || registeredArtifact.sha256 !== archived.sha256)) {
      throw statusError('Managed failure analysis report failed integrity verification', 409);
    }
  }
  const createdAt = nowIso();
  db.transaction(() => {
    assertSkillReportArtifactJobOwnership(db, row.id, context?.jobOwner);
    const existing = db.prepare(`
      SELECT * FROM skill_report_artifacts WHERE report_id=? AND artifact_key=?
    `).get(row.id, candidate.key);
    if (existing) {
      if (existing.managed_path !== destinationPath
        || Number(existing.bytes) !== archived.bytes
        || existing.sha256 !== archived.sha256) {
        throw statusError('Registered failure analysis report does not match its managed archive', 409);
      }
      if (!existing.source_sha256) {
        db.prepare('UPDATE skill_report_artifacts SET source_sha256=? WHERE id=?')
          .run(archived.sha256, existing.id);
      }
      return;
    }
    db.prepare(`
        INSERT INTO skill_report_artifacts(
          id, task_id, report_id, artifact_key, label, kind, file_name,
          media_type, managed_path, bytes, sha256, source_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      artifactId, taskId, row.id, candidate.key, candidate.label, candidate.kind,
      candidate.fileName, candidate.mediaType, destinationPath,
      archived.bytes, archived.sha256, archived.sha256, createdAt,
    );
    insertSessionWorklog(db, taskId, {
      turnId: row.turn_id || null,
      ts: createdAt,
      kind: 'skill.report.artifact.archived',
      message: `Archived ${candidate.label}`,
      actor: context.actor || `skill:${row.skill_id}`,
      requestId: context.requestId || '',
      payload: {
        reportId: row.id,
        artifactId,
        kind: candidate.kind,
        bytes: archived.bytes,
        sha256: archived.sha256,
        sourceExternalAttemptId: candidate.externalAttemptId || null,
      },
    });
  }).immediate();
  await context?.renewLease?.();
}

function inPlaceArtifactResourceIndex(db, artifact, content) {
  const view = parseJson(artifact.view_json, {});
  const resources = db.prepare('SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?').all(artifact.id);
  const urls = new Set(resources.map(resource => pytestMediaResourceUrl(
    artifact.task_id, artifact.report_id, artifact.id, resource.id)));
  const ids = new Set(resources.map(resource => resource.id));
  const replacements = new Map(view.replacements || []);
  const html = content.toString('utf8');
  const references = new Set([
    ...mediaReferencesInHtml(html),
    ...[...html.matchAll(PYTEST_LOG_REFERENCE)].map(match => match[0]).filter(reference => /\.html?$/i.test(reference)),
    ...[...html.matchAll(PYTEST_CASE_SOURCE_REFERENCE)].map(match => match[1]),
  ]);
  const missing = [...references].filter(reference => !urls.has(replacements.get(reference)?.split(/[?#]/, 1)[0]));
  let dangling = 0;
  const check = readVideoCheckReport(html);
  if (check && !/^(?:\/|[A-Za-z][A-Za-z0-9+.-]*:)/.test(check.descriptor.source)
    && !urls.has(view.check?.source)) dangling++;
  for (const [, id] of view.check?.details || []) if (!ids.has(id)) dangling++;
  for (const resource of resources) {
    if (resource.media_deleted_at) continue;
    const extension = path.extname(resource.file_name).toLowerCase();
    if (!['.m3u8', '.mpd'].includes(extension)) continue;
    const manifest = parseJson(resource.view_json, {}).content;
    if (typeof manifest !== 'string') { dangling++; continue; }
    for (const reference of manifestReferences(manifest, extension)) {
      if (reference.endsWith('/')) continue;
      if (reference.startsWith('/api/sessions/')) {
        if (!urls.has(reference.split(/[?#]/, 1)[0])) dangling++;
      } else if (!/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/.test(reference)) dangling++;
    }
  }
  return { view, resources, missing, dangling, complete: !missing.length && !dangling };
}

async function repairInPlaceSkillReportArtifactResources(sessionId, artifactId, context = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  assertNoPlatformMaintenance(db);
  const artifact = db.prepare(`SELECT artifact.*,report.payload_json AS report_payload_json
    FROM skill_report_artifacts artifact JOIN skill_reports report ON report.id=artifact.report_id
    WHERE artifact.task_id=? AND artifact.id=?`).get(taskId, artifactId);
  if (!artifact || artifact.kind !== 'pytest-html' || artifact.storage_mode !== 'in-place') {
    throw statusError('In-place pytest HTML artifact not found', 404);
  }
  assertSkillReportArtifactJobOwnership(db, artifact.report_id, context.jobOwner);
  const snapshotPath = inPlaceArtifactPath(db, taskId, artifact.managed_path);
  const content = await readStablePytestArtifactFile(snapshotPath);
  if (content.length !== Number(artifact.bytes) || hashBuffer(content) !== artifact.sha256) {
    throw statusError('Managed Skill report artifact failed integrity verification', 409);
  }
  const state = inPlaceArtifactResourceIndex(db, artifact, content);
  if (state.complete) return { artifactId, addedResources: 0, unresolvedReferences: 0, mediaCopiedBytes: 0 };
  const declaration = (parseJson(artifact.report_payload_json, {}).artifacts || [])
    .find(item => item.key === artifact.artifact_key);
  const task = db.prepare('SELECT session_root FROM tasks WHERE id=?').get(taskId);
  const containmentRoot = state.view.containmentRoot || task.session_root;
  let indexed;
  let reusedFrom = '';
  const candidates = db.prepare(`SELECT artifact.*,report.payload_json AS report_payload_json
    FROM skill_report_artifacts artifact JOIN skill_reports report ON report.id=artifact.report_id
    WHERE artifact.task_id=? AND artifact.kind='pytest-html' AND artifact.storage_mode='in-place'
      AND artifact.id<>? AND artifact.source_sha256=? ORDER BY artifact.created_at DESC`)
    .all(taskId, artifact.id, artifact.source_sha256 || artifact.sha256);
  for (const candidate of candidates) {
    const source = (parseJson(candidate.report_payload_json, {}).artifacts || [])
      .find(item => item.key === candidate.artifact_key);
    if (!declaration || source?.path !== declaration.path) continue;
    const retained = inPlaceArtifactResourceIndex(db, candidate, content);
    if (!retained.complete || retained.view.containmentRoot !== containmentRoot) continue;
    let available = true;
    for (let offset = 0; offset < retained.resources.length && available; offset += 64) {
      await context.onProgress?.();
      const valid = await Promise.all(retained.resources.slice(offset, offset + 64).map(async resource => {
        if (resource.storage_mode !== 'in-place') return false;
        try {
          const stat = await fs.promises.lstat(inPlaceArtifactPath(db, taskId, resource.managed_path));
          return stat.isFile() && Number(stat.size) === Number(resource.bytes);
        } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
      }));
      available = valid.every(Boolean);
    }
    if (!available) continue;
    const ids = new Map(retained.resources.map(resource => [resource.id,
      `report-resource-${hashContent(`${artifact.id}\0${path.resolve(containmentRoot, resource.resource_key)}`).slice(0, 32)}`]));
    const oldScope = pytestMediaResourceUrl(taskId, candidate.report_id, candidate.id, '');
    const newScope = pytestMediaResourceUrl(taskId, artifact.report_id, artifact.id, '');
    const rewrite = value => String(value).split(oldScope).join(newScope)
      .replace(/report-resource-[a-f0-9]{32}/g, id => ids.get(id) || id);
    indexed = { view: JSON.parse(rewrite(candidate.view_json)), warnings: [],
      resources: retained.resources.map(resource => ({ id: ids.get(resource.id),
        resourceKey: resource.resource_key, fileName: resource.file_name, mediaType: resource.media_type,
        managedPath: resource.managed_path, bytes: Number(resource.bytes), sha256: resource.sha256,
        viewJson: rewrite(resource.view_json || '{}') })) };
    reusedFrom = candidate.id;
    break;
  }
  if (!indexed) {
    const sourcePath = declaration?.path || snapshotPath;
    const prepared = await selfContainedPytestHtml(content, sourcePath, containmentRoot);
    indexed = await archivePytestMediaResources(prepared.content, {
      taskId, reportId: artifact.report_id, artifactId: artifact.id, sourcePath, containmentRoot,
      referenceContent: content, logReferences: prepared.externalLogReferences,
      inPlace: true, onProgress: context.onProgress,
    });
  }
  await context.onProgress?.();
  let addedResources = 0;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    assertSkillReportArtifactJobOwnership(db, artifact.report_id, context.jobOwner);
    const current = db.prepare('SELECT * FROM skill_report_artifacts WHERE task_id=? AND id=?').get(taskId, artifact.id);
    if (!current || current.sha256 !== artifact.sha256) throw statusError('Report changed during resource index repair', 409);
    for (const resource of indexed.resources) {
      inPlaceArtifactPath(db, taskId, resource.deletedAt ? path.dirname(resource.managedPath) : resource.managedPath);
      const existing = db.prepare('SELECT bytes,sha256 FROM skill_report_artifact_resources WHERE id=?').get(resource.id);
      if (existing && (Number(existing.bytes) !== resource.bytes || existing.sha256 !== resource.sha256)) {
        throw statusError('Existing media resource differs from its retained index', 409);
      }
      const viewJson = resource.viewJson || JSON.stringify(resource.viewContent == null ? {} : { content: resource.viewContent });
      if (!existing) {
        db.prepare(`INSERT INTO skill_report_artifact_resources
          (id,task_id,report_id,artifact_id,resource_key,file_name,media_type,managed_path,bytes,sha256,created_at,storage_mode,view_json,media_deleted_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,'in-place',?,?)`).run(resource.id, taskId, artifact.report_id, artifact.id,
            resource.resourceKey, resource.fileName, resource.mediaType, resource.managedPath,
            resource.bytes, resource.sha256, nowIso(), viewJson, resource.deletedAt || '');
        addedResources++;
      } else db.prepare('UPDATE skill_report_artifact_resources SET view_json=? WHERE id=?').run(viewJson, resource.id);
    }
    const currentView = parseJson(current.view_json, {});
    const replacements = new Map([...(currentView.replacements || []), ...(indexed.view.replacements || [])]);
    db.prepare('UPDATE skill_report_artifacts SET view_json=? WHERE id=?')
      .run(JSON.stringify({ ...currentView, ...indexed.view, containmentRoot, replacements: [...replacements] }), artifact.id);
    insertSessionWorklog(db, taskId, { kind: 'skill.report.artifact.resources_repaired',
      actor: context.actor || 'operator:resource-index-repair',
      message: `Repaired retained resource index for ${artifact.file_name}`,
      payload: { artifactId, addedResources, reusedFrom, mediaCopiedBytes: 0, warnings: indexed.warnings.slice(0, 20) } });
  }).immediate();
  const after = inPlaceArtifactResourceIndex(db,
    db.prepare('SELECT * FROM skill_report_artifacts WHERE id=?').get(artifact.id), content);
  return { artifactId, addedResources, reusedFrom, mediaCopiedBytes: 0,
    unresolvedReferences: after.missing.length + after.dangling, warnings: indexed.warnings };
}

async function repairInPlaceSkillReportArtifactLogs(sessionId, artifactId, context = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  assertNoPlatformMaintenance(db);
  const artifact = db.prepare(`SELECT artifact.*,report.payload_json AS report_payload_json
    FROM skill_report_artifacts artifact JOIN skill_reports report ON report.id=artifact.report_id
    WHERE artifact.task_id=? AND artifact.id=?`).get(taskId, artifactId);
  if (!artifact || artifact.kind !== 'pytest-html' || artifact.storage_mode !== 'in-place') {
    throw statusError('In-place pytest HTML artifact not found', 404);
  }
  assertSkillReportArtifactJobOwnership(db, artifact.report_id);
  const snapshotPath = inPlaceArtifactPath(db, taskId, artifact.managed_path);
  const content = await readStablePytestArtifactFile(snapshotPath);
  if (content.length !== Number(artifact.bytes) || hashBuffer(content) !== artifact.sha256) {
    throw statusError('Managed Skill report artifact failed integrity verification', 409);
  }
  const view = parseJson(artifact.view_json, {});
  const replacements = new Map(view.replacements || []);
  const resourceUrls = new Set(db.prepare('SELECT id FROM skill_report_artifact_resources WHERE artifact_id=?')
    .all(artifact.id).map(row => pytestMediaResourceUrl(taskId, artifact.report_id, artifact.id, row.id)));
  const references = [...new Set([...content.toString('utf8').matchAll(PYTEST_LOG_REFERENCE)].map(match => match[0]))]
    .filter(reference => !resourceUrls.has(replacements.get(reference)));
  if (!references.length) return { artifactId, addedResources: 0, unresolvedReferences: 0 };
  const declaration = (parseJson(artifact.report_payload_json, {}).artifacts || [])
    .find(item => item.key === artifact.artifact_key);
  const task = db.prepare('SELECT session_root FROM tasks WHERE id=?').get(taskId);
  // Empty HTML limits this pass to the explicit log list: videos and other
  // already archived resources are neither copied nor indexed again.
  const indexed = await archivePytestMediaResources(Buffer.alloc(0), {
    taskId, reportId: artifact.report_id, artifactId: artifact.id,
    sourcePath: declaration?.path || snapshotPath,
    containmentRoot: view.containmentRoot || task.session_root,
    logReferences: references, inPlace: true, onProgress: context.onProgress,
  });
  const now = nowIso();
  let addedResources = 0;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    assertSkillReportArtifactJobOwnership(db, artifact.report_id);
    const current = db.prepare('SELECT sha256,view_json FROM skill_report_artifacts WHERE id=? AND task_id=?')
      .get(artifact.id, taskId);
    if (!current || current.sha256 !== artifact.sha256) throw statusError('Report changed during log index repair', 409);
    const currentView = parseJson(current.view_json, {});
    const merged = new Map(currentView.replacements || []);
    for (const resource of indexed.resources) {
      inPlaceArtifactPath(db, taskId, resource.managedPath);
      const existing = db.prepare('SELECT sha256,bytes FROM skill_report_artifact_resources WHERE id=?').get(resource.id);
      if (existing && (existing.sha256 !== resource.sha256 || Number(existing.bytes) !== resource.bytes)) {
        throw statusError('Existing log resource differs from its retained source', 409);
      }
      if (!existing) {
        db.prepare(`INSERT INTO skill_report_artifact_resources
          (id,task_id,report_id,artifact_id,resource_key,file_name,media_type,managed_path,bytes,sha256,created_at,storage_mode,view_json,media_deleted_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,'in-place','{}',?)`)
          .run(resource.id, taskId, artifact.report_id, artifact.id, resource.resourceKey, resource.fileName,
            resource.mediaType, resource.managedPath, resource.bytes, resource.sha256, now, resource.deletedAt || '');
        addedResources++;
      }
    }
    for (const [reference, url] of indexed.view.replacements) merged.set(reference, url);
    db.prepare('UPDATE skill_report_artifacts SET view_json=? WHERE id=?')
      .run(JSON.stringify({ ...currentView, replacements: [...merged] }), artifact.id);
    insertSessionWorklog(db, taskId, { kind: 'skill.report.artifact.logs_repaired',
      message: `Repaired ${indexed.view.replacements.length} retained log link(s) in ${artifact.file_name}`,
      actor: context.actor || 'operator:log-resource-repair',
      payload: { reportId: artifact.report_id, artifactId: artifact.id, addedResources,
        unresolvedReferences: indexed.warnings.length, mediaCopiedBytes: 0 } });
  }).immediate();
  return { artifactId, addedResources, unresolvedReferences: indexed.warnings.length, warnings: indexed.warnings };
}

async function redactSkillReportArtifacts() {
  const db = ensureStorage();
  const rows = db.prepare(`
    SELECT artifact.*
    FROM skill_report_artifacts artifact
    JOIN skill_reports report ON report.id=artifact.report_id AND report.task_id=artifact.task_id
    WHERE artifact.kind='pytest-html' AND artifact.media_type='text/html; charset=utf-8'
    ORDER BY artifact.created_at, artifact.id
  `).all();
  // Kept as a compatibility endpoint for older operators. Report evidence is
  // intentionally immutable in analysis mode, including credential values.
  const result = { scanned: rows.length, redacted: 0, unchanged: rows.length };
  for (const row of rows) {
    const expectedPath = row.storage_mode === 'in-place'
      ? inPlaceArtifactPath(db, row.task_id, row.managed_path)
      : skillReportArtifactFile(row.task_id, row.report_id, row.id, row.kind);
    if (path.resolve(row.managed_path) !== path.resolve(expectedPath)) {
      throw statusError('Managed pytest HTML report path does not match its task ownership', 409);
    }
    const content = await readStablePytestArtifactFile(expectedPath, {
      label: 'Managed pytest HTML report',
    });
    if (content.length !== Number(row.bytes) || hashBuffer(content) !== row.sha256) {
      throw statusError('Managed pytest HTML report failed integrity verification', 409);
    }
  }
  return result;
}

function redactHistoricalSkillReports() {
  const db = ensureStorage();
  const rows = db.prepare(`
    SELECT id, task_id, payload_json
    FROM skill_reports ORDER BY sequence
  `).all();
  // Historical reports are evidence, so this legacy maintenance operation is
  // deliberately read-only and never changes payloads or report hashes.
  const result = { scanned: rows.length, redacted: 0, unchanged: rows.length };
  for (const row of rows) {
    try {
      JSON.parse(row.payload_json);
    } catch {
      throw statusError(`Historical Skill report ${row.id} contains invalid JSON`, 409);
    }
  }
  return result;
}

async function openSkillReportArtifactFile(sessionId, reportId, artifactId, options = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const row = db.prepare(`
    SELECT artifact.*, report.payload_json AS report_payload_json
    FROM skill_report_artifacts artifact
    JOIN skill_reports report ON report.id=artifact.report_id AND report.task_id=artifact.task_id
    WHERE artifact.task_id=? AND artifact.report_id=? AND artifact.id=?
  `).get(taskId, String(reportId || ''), String(artifactId || ''));
  if (!row) return null;
  const expectedPath = row.storage_mode === 'in-place'
    ? inPlaceArtifactPath(db, taskId, row.managed_path)
    : skillReportArtifactFile(taskId, row.report_id, row.id, row.kind);
  if (path.resolve(row.managed_path) !== path.resolve(expectedPath)) {
    throw statusError('Managed pytest HTML report path does not match its task ownership', 409);
  }
  const opened = await openDigestedRegularFile(expectedPath, {
    signal: options.signal,
    label: `Managed ${row.label || 'Skill report artifact'}`,
    missingCode: 'REPORT_ARTIFACT_MISSING',
  });
  if (opened.bytes !== Number(row.bytes) || opened.sha256 !== row.sha256) {
    await opened.handle.close();
    throw statusError('Managed Skill report artifact failed integrity verification', 409);
  }
  if (row.storage_mode === 'in-place' && row.kind === 'pytest-html') {
    try {
      const content = await opened.handle.readFile('utf8');
      const view = parseJson(row.view_json, {});
      const selfContained = await selfContainedPytestHtml(Buffer.from(content), expectedPath, view.containmentRoot);
      const rendered = Buffer.from(applyInPlaceHtmlView(selfContained.content.toString('utf8'), view));
      return {
        content: rendered, bytes: rendered.length,
        fileName: skillReportArtifactFileName(row), mediaType: row.media_type, kind: row.kind,
      };
    } finally { await opened.handle.close(); }
  }
  return {
    fileHandle: opened.handle,
    bytes: opened.bytes,
    fileName: skillReportArtifactFileName(row),
    mediaType: row.media_type,
    kind: row.kind,
  };
}

function normalizePytestMediaKey(input) {
  const mediaKey = String(input || '').trim();
  if (!mediaKey || mediaKey.length > MAX_PYTEST_MEDIA_KEY_LENGTH || /[\u0000-\u001f\u007f]/.test(mediaKey)) {
    throw statusError(
      `Media key must contain 1-${MAX_PYTEST_MEDIA_KEY_LENGTH} characters without control characters`,
      400,
    );
  }
  return mediaKey;
}

function skillReportArtifactForMediaViews(db, sessionId, reportId, artifactId) {
  const taskId = canonicalTaskId(sessionId);
  return db.prepare(`
    SELECT artifact.id, artifact.kind
    FROM skill_report_artifacts artifact
    JOIN skill_reports report
      ON report.id=artifact.report_id AND report.task_id=artifact.task_id
    WHERE artifact.task_id=? AND artifact.report_id=? AND artifact.id=?
  `).get(taskId, String(reportId || ''), String(artifactId || '')) || null;
}

function listSkillReportArtifactMediaViews(sessionId, reportId, artifactId) {
  const db = ensureStorage();
  const artifact = skillReportArtifactForMediaViews(db, sessionId, reportId, artifactId);
  if (!artifact) return null;
  if (artifact.kind !== 'pytest-html') {
    throw statusError('Viewed media state is only available for pytest HTML artifacts', 409);
  }
  return db.prepare(`
    SELECT media_key, viewed_at
    FROM skill_report_artifact_media_views
    WHERE artifact_id=?
    ORDER BY viewed_at, media_key
  `).all(artifact.id).map((row) => ({
    mediaKey: row.media_key,
    viewedAt: row.viewed_at,
  }));
}

function skillReportArtifactPlayerFormatHints(sessionId, reportId, artifactId) {
  const db = ensureStorage();
  const artifact = skillReportArtifactForMediaViews(db, sessionId, reportId, artifactId);
  if (!artifact) return null;
  if (artifact.kind !== 'pytest-html') return new Map();
  const playerExtensions = new Set(['.flv', '.m3u8', '.mpd']);
  return new Map(db.prepare(`
    SELECT id, file_name
    FROM skill_report_artifact_resources
    WHERE artifact_id=?
    ORDER BY id
  `).all(artifact.id).flatMap((row) => {
    const extension = path.extname(row.file_name).toLowerCase();
    return playerExtensions.has(extension) ? [[row.id, extension]] : [];
  }));
}

function skillReportArtifactPlaybackAlternatives(sessionId, reportId, artifactId) {
  const db = ensureStorage();
  const artifact = skillReportArtifactForMediaViews(db, sessionId, reportId, artifactId);
  if (!artifact) return null;
  if (artifact.kind !== 'pytest-html') return new Map();
  const resources = db.prepare(`
    SELECT id, resource_key, file_name
    FROM skill_report_artifact_resources
    WHERE artifact_id=? AND media_deleted_at=''
    ORDER BY resource_key, id
  `).all(artifact.id);
  const mp4ResourcesByDirectory = new Map();
  for (const resource of resources) {
    if (path.extname(resource.file_name).toLowerCase() !== '.mp4') continue;
    const directory = path.posix.dirname(resource.resource_key);
    const candidates = mp4ResourcesByDirectory.get(directory) || [];
    candidates.push(resource);
    mp4ResourcesByDirectory.set(directory, candidates);
  }

  const pairedMp4 = (playlist) => {
    const directory = path.posix.dirname(playlist.resource_key);
    const stem = path.posix.basename(
      playlist.resource_key,
      path.posix.extname(playlist.resource_key),
    );
    return (mp4ResourcesByDirectory.get(directory) || []).map((candidate) => {
      const candidateStem = path.posix.basename(
        candidate.resource_key,
        path.posix.extname(candidate.resource_key),
      );
      let rank = Number.POSITIVE_INFINITY;
      if (candidateStem === stem) rank = 0;
      else if (candidateStem === `${stem}_0`) rank = 1;
      return Number.isFinite(rank) ? { candidate, rank } : null;
    }).filter(Boolean).sort((left, right) => (
      left.rank - right.rank
      || left.candidate.resource_key.localeCompare(right.candidate.resource_key)
      || left.candidate.id.localeCompare(right.candidate.id)
    ))[0]?.candidate || null;
  };

  return new Map(resources.flatMap((resource) => {
    if (path.extname(resource.file_name).toLowerCase() !== '.m3u8') return [];
    const paired = pairedMp4(resource);
    return [[resource.id, { resourceId: paired?.id || '', format: '.mp4' }]];
  }));
}

function markSkillReportArtifactMediaViewed(sessionId, reportId, artifactId, mediaKeyInput) {
  const db = ensureStorage();
  const mediaKey = normalizePytestMediaKey(mediaKeyInput);
  return db.transaction(() => {
    const artifact = skillReportArtifactForMediaViews(db, sessionId, reportId, artifactId);
    if (!artifact) throw statusError('Report artifact not found', 404);
    if (artifact.kind !== 'pytest-html') {
      throw statusError('Viewed media state is only available for pytest HTML artifacts', 409);
    }
    const viewedAt = nowIso();
    const inserted = db.prepare(`
      INSERT INTO skill_report_artifact_media_views(artifact_id, media_key, viewed_at)
      VALUES (?, ?, ?)
      ON CONFLICT(artifact_id, media_key) DO NOTHING
    `).run(artifact.id, mediaKey, viewedAt);
    const row = db.prepare(`
      SELECT media_key, viewed_at
      FROM skill_report_artifact_media_views
      WHERE artifact_id=? AND media_key=?
    `).get(artifact.id, mediaKey);
    return {
      mediaKey: row.media_key,
      viewedAt: row.viewed_at,
      created: inserted.changes === 1,
    };
  }).immediate();
}

async function openSkillReportArtifactResourceFile(
  sessionId,
  reportId,
  artifactId,
  resourceId,
  options = {},
) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const row = db.prepare(`
    SELECT resource.* FROM skill_report_artifact_resources resource
    JOIN skill_report_artifacts artifact
      ON artifact.id=resource.artifact_id
      AND artifact.report_id=resource.report_id
      AND artifact.task_id=resource.task_id
    JOIN skill_reports report
      ON report.id=resource.report_id AND report.task_id=resource.task_id
    WHERE resource.task_id=? AND resource.report_id=?
      AND resource.artifact_id=? AND resource.id=?
  `).get(
    taskId,
    String(reportId || ''),
    String(artifactId || ''),
    String(resourceId || ''),
  );
  if (!row) return null;
  if (row.media_deleted_at) throw statusError('This test media was deleted. The report is still available.', 410);
  const expectedPath = row.storage_mode === 'in-place'
    ? inPlaceArtifactPath(db, taskId, row.managed_path)
    : skillReportArtifactResourceFile(
    taskId,
    row.report_id,
    row.artifact_id,
    row.id,
    path.extname(row.file_name).toLowerCase(),
  );
  if (path.resolve(row.managed_path) !== path.resolve(expectedPath)) {
    throw statusError('Managed pytest HTML media path does not match its report ownership', 409);
  }
  const openOptions = {
    signal: options.signal,
    label: `Managed pytest HTML media ${row.file_name}`,
    missingCode: 'REPORT_ARTIFACT_RESOURCE_MISSING',
  };
  let opened = await openRegularFileForRead(expectedPath, openOptions);
  const fingerprint = fileStatFingerprint(opened.stat);
  const cached = skillReportResourceVerificationCache.get(expectedPath);
  if (!cached || cached.fingerprint !== fingerprint || cached.sha256 !== row.sha256) {
    await opened.handle.close();
    opened = await openDigestedRegularFile(expectedPath, openOptions);
    if (opened.bytes !== Number(row.bytes) || opened.sha256 !== row.sha256) {
      await opened.handle.close();
      throw statusError('Managed pytest HTML media failed integrity verification', 409);
    }
    const verifiedFingerprint = fileStatFingerprint(await opened.handle.stat({ bigint: true }));
    skillReportResourceVerificationCache.set(expectedPath, {
      fingerprint: verifiedFingerprint,
      sha256: row.sha256,
    });
    if (skillReportResourceVerificationCache.size > MAX_PYTEST_MEDIA_RESOURCES) {
      skillReportResourceVerificationCache.delete(skillReportResourceVerificationCache.keys().next().value);
    }
  } else if (opened.bytes !== Number(row.bytes)) {
    await opened.handle.close();
    throw statusError('Managed pytest HTML media failed integrity verification', 409);
  }
  const view = parseJson(row.view_json, {});
  if (row.storage_mode === 'in-place' && typeof view.content === 'string') {
    await opened.handle.close();
    const content = Buffer.from(view.content);
    return { content, bytes: content.length, fileName: row.file_name, mediaType: row.media_type,
      managedPath: expectedPath, sha256: row.sha256 };
  }
  return {
    fileHandle: opened.handle,
    bytes: opened.bytes,
    fileName: row.file_name,
    mediaType: row.media_type,
    managedPath: expectedPath,
    sha256: row.sha256,
  };
}

function listTaskPytestReports(sessionId) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const selections = new Map();
  for (const round of db.prepare('SELECT id,plan_json FROM test_rounds WHERE task_id=?').all(taskId)) {
    for (const group of parseJson(round.plan_json, {}).groups || []) {
      if (Array.isArray(group.nodeids)) selections.set(`${round.id}\0${group.key}`, group.nodeids);
    }
  }
  const runs = db.prepare(`SELECT runs.*, steps.step_key, rounds.number AS round_number FROM step_runs runs
    JOIN task_steps steps ON steps.id=runs.step_id
    LEFT JOIN test_rounds rounds ON rounds.id=runs.test_round_id WHERE runs.task_id=?`).all(taskId);
  const byRun = new Map(runs.map(run => [run.id, run]));
  const attempts = new Map(db.prepare('SELECT * FROM external_attempts WHERE task_id=?').all(taskId).map(row => [row.id, row]));
  const reports = db.prepare(`SELECT * FROM skill_reports r WHERE task_id=? AND revision=(
    SELECT MAX(revision) FROM skill_reports latest WHERE latest.task_id=r.task_id AND latest.report_key=r.report_key)
    ORDER BY sequence`).all(taskId);
  const artifacts = db.prepare("SELECT * FROM skill_report_artifacts WHERE task_id=? AND kind='pytest-html'").all(taskId);
  const artifactsById = new Map(artifacts.map(artifact => [artifact.id, artifact]));
  const descriptors = [];
  for (const report of reports) {
    const payload = parseJson(report.payload_json, {});
    const attempt = attempts.get(payload.executionEvidence?.externalAttemptId);
    const run = byRun.get(report.step_run_id || attempt?.step_run_id);
    let root = run;
    const visited = new Set();
    while (root?.source_run_id && !visited.has(root.id) && byRun.has(root.source_run_id)) {
      visited.add(root.id); root = byRun.get(root.source_run_id);
    }
    const rerun = run?.run_kind === 'rerun' || /^rerun(?:[-_. ]?\d+)?$/i.test(run?.run_key || '')
      || /(?:^|:)rerun(?:[-_. ]?\d+)?(?=:|$)/i.test(report.report_key);
    let scope = root?.step_key || attempt?.chain_key || report.report_key;
    if (rerun) scope = scope.replace(/(?:[:_-])rerun(?:[-_. ]?\d+)?(?:[:_-].*)?$/i, '');
    else if (!root && !attempt?.chain_key) scope = scope.replace(/:initial$/i, '');
    const managed = skillReportArtifacts(db, taskId, report.id)
      .map(artifact => artifactsById.get(artifact.id)).filter(Boolean);
    const declarations = (payload.artifacts || []).filter(artifact => artifact.kind === 'pytest-html');
    const members = [...managed, ...declarations.filter(declaration => !managed.some(artifact => artifact.artifact_key === declaration.key))];
    for (const artifact of members) descriptors.push({
      id: artifact.id || `${report.id}:${artifact.key}`, filePath: artifact.managed_path || '',
      sourcePath: artifact.source_path || artifact.path || '',
      sha256: artifact.sha256 || '', bytes: Number(artifact.bytes || 0), scope, rerun,
      executionKey: attempt?.id || run?.id || report.report_key,
      runId: run?.id || '', runKey: run?.run_key || '', runKind: run?.run_kind || '',
      runNumber: run?.run_number == null ? null : Number(run.run_number), stepKey: run?.step_key || scope,
      roundId: run?.test_round_id || '', groupKey: run?.group_key || '',
      roundNumber: run?.round_number == null ? null : Number(run.round_number),
      expectedNodeids: run ? selections.get(`${run.test_round_id}\0${run.group_key}`) : undefined,
      at: run?.finished_at || attempt?.finished_at || run?.started_at || report.published_at,
      running: ['pending', 'running'].includes(attempt?.status || run?.status || report.status),
    });
  }
  return descriptors;
}

function planTaskTestRound(sessionId, input, context = {}) {
  const db = ensureStorage(), taskId = canonicalTaskId(sessionId);
  return db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId);
    if (!task || task.status === 'completed') throw statusError('Task is absent or archived', 409);
    assertSkillReportRuntimeContext(db, taskId, context.turnId, context.attemptId);
    const round = require('./test-rounds').createTestRound(db, taskId, input, context);
    insertSessionWorklog(db, taskId, { kind: 'test.round.planned', message: `Planned ${round.key}: ${round.groups.length} execution groups`,
      payload: { roundId: round.id, number: round.number }, turnId: context.turnId });
    return round;
  }).immediate();
}

async function taskTestResults(sessionId) {
  const taskId = canonicalTaskId(sessionId), reports = listTaskPytestReports(taskId);
  const { readTaskPytestSummary, readTaskPytestRunSummaries } = require('./pytest-result-summary');
  const [summary, runs] = await Promise.all([readTaskPytestSummary(reports), readTaskPytestRunSummaries(reports)]);
  const byRun = new Map(runs.map(run => [run.runId, run]));
  const db = ensureStorage();
  const rounds = require('./test-rounds').listTestRounds(db, taskId).map(round => {
    const counts = emptyPytestAnalysisCounts();
    const groups = round.groups.map(group => {
      const result = byRun.get(group.id);
      const observed = result?.counts || emptyPytestAnalysisCounts();
      const groupCounts = plannedPytestCounts(observed, group.targetCount);
      addPytestAnalysisCounts(counts, groupCounts);
      const complete = (group.notNeeded && observed.total === 0) || (['succeeded', 'failed'].includes(group.status)
        && result?.complete === true && !groupCounts.unknown
        && (group.targetCount == null || observed.total === group.targetCount));
      return { ...group, counts: groupCounts, complete };
    });
    return { ...round, counts, complete: groups.every(group => group.complete), groups };
  });
  const declared = rounds.find(round => round.kind === 'initial')?.targetCount;
  const final = plannedPytestCounts(summary.final, declared);
  const complete = summary.complete && !final.unknown && rounds.every(round => round.complete)
    && (declared == null || final.total === declared);
  const { supplementFinalPytestCounts } = require('./pytest-log-supplements');
  return { ...summary, ...supplementFinalPytestCounts(db, taskId, final, complete), complete, rounds };
}

const PYTEST_ANALYSIS_OUTCOMES = Object.freeze(['passed', 'failed', 'error', 'skipped', 'xfailed', 'xpassed', 'unknown']);

function emptyPytestAnalysisCounts() {
  return Object.fromEntries(['total', ...PYTEST_ANALYSIS_OUTCOMES].map((key) => [key, 0]));
}

function plannedPytestCounts(observed, targetCount) {
  const counts = { ...observed };
  if (targetCount != null && targetCount > counts.total) {
    counts.unknown += targetCount - counts.total;
    counts.total = targetCount;
  }
  return counts;
}

function addPytestAnalysisCounts(target, source) {
  for (const key of Object.keys(target)) target[key] += Number(source?.[key] || 0);
  return target;
}

function isPytestPass(outcome) {
  return outcome === 'passed' || outcome === 'xpassed';
}

function isPytestFail(outcome) {
  return outcome === 'failed' || outcome === 'error';
}

function passFailRate(counts) {
  const denominator = Number(counts?.passed || 0) + Number(counts?.failed || 0) + Number(counts?.error || 0);
  return {
    denominator,
    pass: Number(counts?.passed || 0),
    fail: Number(counts?.failed || 0) + Number(counts?.error || 0),
    passRate: denominator ? Number((Number(counts.passed || 0) / denominator).toFixed(4)) : null,
    failRate: denominator ? Number(((Number(counts.failed || 0) + Number(counts.error || 0)) / denominator).toFixed(4)) : null,
  };
}

function taskPytestAnalysis(task, runSummaries, options = {}, plannedRerunSteps = null) {
  const requestedStepKey = String(options.stepKey || '').trim();
  const summariesByStep = new Map();
  for (const summary of runSummaries) {
    if (requestedStepKey && summary.stepKey !== requestedStepKey) continue;
    if (!summariesByStep.has(summary.stepKey)) summariesByStep.set(summary.stepKey, new Map());
    const byRunKey = summariesByStep.get(summary.stepKey);
    const key = summary.roundId ? (summary.runKind === 'initial' ? 'initial' : summary.roundNumber === 1 ? 'rerun-1' : '') : summary.runKey;
    if (!key) continue;
    const current = byRunKey.get(key);
    if (!current || !summary.roundId) {
      if (!current || Number(summary.runNumber || 0) > Number(current.runNumber || 0)) byRunKey.set(key, summary);
      continue;
    }
    const cases = [...new Map([...current.cases, ...summary.cases].map(item => [item.key, item])).values()];
    const counts = emptyPytestAnalysisCounts();
    for (const item of cases) { counts.total++; counts[item.outcome]++; }
    byRunKey.set(key, { ...current, cases, counts, available: current.available || summary.available,
      complete: current.complete && summary.complete, notNeeded: current.notNeeded === true && summary.notNeeded === true,
      pendingReports: current.pendingReports + summary.pendingReports });
  }

  const initialCounts = emptyPytestAnalysisCounts();
  const rerunCounts = emptyPytestAnalysisCounts();
  const targetInitialCounts = emptyPytestAnalysisCounts();
  const initialCases = new Map();
  const rerunCases = new Map();
  const transitions = { recovered: 0, persistent: 0, regressed: 0, stablePassed: 0, unmatched: 0 };
  const steps = [];
  let hasMissingRun = false;
  let hasPendingRun = false;
  let hasParseFailure = false;
  let comparableStepCount = 0;

  for (const [stepKey, byRunKey] of summariesByStep) {
    const initial = byRunKey.get('initial');
    // A sealed rerun plan can deliberately omit a source group. Its initial
    // results remain in the comparison without inventing another execution.
    const rerun = byRunKey.get('rerun-1') || (plannedRerunSteps && !plannedRerunSteps.has(stepKey)
      ? { notNeeded: true, available: true, complete: true, pendingReports: 0, cases: [], counts: emptyPytestAnalysisCounts() }
      : null);
    if (initial?.notNeeded && (!rerun || rerun.notNeeded)) continue;
    const initialStepCases = new Map(initial?.cases?.map((item) => [item.key || `${item.scope || ''}\0${item.nodeid}`, item.outcome]) || []);
    const rerunStepCases = new Map(rerun?.cases?.map((item) => [item.key || `${item.scope || ''}\0${item.nodeid}`, item.outcome]) || []);
    if (!initial || !rerun) {
      hasMissingRun = true;
      steps.push({ stepKey, status: 'pending', initialAvailable: Boolean(initial?.available), rerunAvailable: Boolean(rerun?.available) });
      continue;
    }
    if (!initial.complete || !rerun.complete) {
      const pending = initial.pendingReports > 0 || rerun.pendingReports > 0 || !initial.available || !rerun.available;
      if (pending) hasPendingRun = true;
      else hasParseFailure = true;
      steps.push({ stepKey, status: pending ? 'pending' : 'unavailable',
        initialAvailable: initial.available, rerunAvailable: rerun.available });
      continue;
    }
    comparableStepCount++;
    addPytestAnalysisCounts(initialCounts, initial.counts);
    addPytestAnalysisCounts(rerunCounts, rerun.counts);
    for (const [caseKey, outcome] of initialStepCases) initialCases.set(`${stepKey}\0${caseKey}`, outcome);
    for (const [caseKey, outcome] of rerunStepCases) rerunCases.set(`${stepKey}\0${caseKey}`, outcome);
    steps.push({ stepKey, status: 'comparable', initialAvailable: initial.available, rerunAvailable: rerun.available });
  }

  for (const [caseKey, rerunOutcome] of rerunCases) {
    const initialOutcome = initialCases.get(caseKey);
    if (!initialOutcome) {
      transitions.unmatched++;
      continue;
    }
    targetInitialCounts.total++;
    if (Object.prototype.hasOwnProperty.call(targetInitialCounts, initialOutcome)) targetInitialCounts[initialOutcome]++;
    else targetInitialCounts.unknown++;
    if (isPytestFail(initialOutcome) && isPytestPass(rerunOutcome)) transitions.recovered++;
    else if (isPytestFail(initialOutcome) && isPytestFail(rerunOutcome)) transitions.persistent++;
    else if (isPytestPass(initialOutcome) && isPytestFail(rerunOutcome)) transitions.regressed++;
    else if (isPytestPass(initialOutcome) && isPytestPass(rerunOutcome)) transitions.stablePassed++;
  }

  const initialRate = passFailRate(initialCounts);
  const rerunRate = passFailRate(rerunCounts);
  const targetInitialRate = passFailRate(targetInitialCounts);
  const status = hasParseFailure ? 'unavailable'
    : (comparableStepCount ? (hasMissingRun || hasPendingRun ? 'partial' : 'comparable') : 'pending');
  return {
    taskId: task.id, name: task.name, status: task.status, testType: task.testType,
    seriesRunSequence: Number(task.seriesRunSequence || 0), scheduledFor: task.scheduledFor || '',
    analysisStatus: status, comparableStepCount, steps,
    initial: { counts: initialCounts, ...initialRate },
    targetInitial: { counts: targetInitialCounts, ...targetInitialRate },
    rerun: { counts: rerunCounts, ...rerunRate },
    transitions,
  };
}

function aggregatePytestAnalysis(tasks) {
  const aggregate = {
    taskCount: tasks.length, comparableTaskCount: 0, partialTaskCount: 0, pendingTaskCount: 0, unavailableTaskCount: 0,
    initial: { counts: emptyPytestAnalysisCounts() },
    targetInitial: { counts: emptyPytestAnalysisCounts() },
    rerun: { counts: emptyPytestAnalysisCounts() },
    transitions: { recovered: 0, persistent: 0, regressed: 0, stablePassed: 0, unmatched: 0 },
  };
  for (const task of tasks) {
    if (task.analysisStatus === 'comparable') aggregate.comparableTaskCount++;
    else if (task.analysisStatus === 'partial') aggregate.partialTaskCount++;
    else if (task.analysisStatus === 'unavailable') aggregate.unavailableTaskCount++;
    else aggregate.pendingTaskCount++;
    if (task.analysisStatus !== 'comparable') continue;
    addPytestAnalysisCounts(aggregate.initial.counts, task.initial.counts);
    addPytestAnalysisCounts(aggregate.targetInitial.counts, task.targetInitial.counts);
    addPytestAnalysisCounts(aggregate.rerun.counts, task.rerun.counts);
    for (const key of Object.keys(aggregate.transitions)) aggregate.transitions[key] += task.transitions[key];
  }
  aggregate.initial = { counts: aggregate.initial.counts, ...passFailRate(aggregate.initial.counts) };
  aggregate.targetInitial = { counts: aggregate.targetInitial.counts, ...passFailRate(aggregate.targetInitial.counts) };
  aggregate.rerun = { counts: aggregate.rerun.counts, ...passFailRate(aggregate.rerun.counts) };
  return aggregate;
}

function releaseCycleAnalysisFileStamp(filePath) {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch (error) {
    return error.code === 'ENOENT' ? '' : `error:${error.code || 'unknown'}`;
  }
}

function releaseCycleAnalysisCacheKey(db, cycle, rows, requestedType, stepKey) {
  const taskIds = rows.map((row) => row.id);
  const reportRows = taskIds.length
    ? db.prepare(`SELECT task_id, COUNT(*) AS report_count, MAX(published_at) AS latest_published_at,
        MAX(sequence) AS latest_sequence
      FROM skill_reports WHERE task_id IN (${taskIds.map(() => '?').join(',')}) GROUP BY task_id`).all(...taskIds)
    : [];
  const stepRunRows = taskIds.length
    ? db.prepare(`SELECT task_id, id, run_key, run_kind, status, started_at, finished_at, updated_at
        FROM step_runs WHERE task_id IN (${taskIds.map(() => '?').join(',')}) ORDER BY task_id, id`).all(...taskIds)
    : [];
  const externalRows = taskIds.length
    ? db.prepare(`SELECT task_id, id, generation, step_run_id, status, started_at, finished_at, updated_at
        FROM external_attempts WHERE task_id IN (${taskIds.map(() => '?').join(',')}) ORDER BY task_id, id, generation`).all(...taskIds)
    : [];
  const artifactRows = taskIds.length
    ? db.prepare(`SELECT task_id, id, report_id, managed_path, bytes, sha256, created_at
        FROM skill_report_artifacts WHERE task_id IN (${taskIds.map(() => '?').join(',')}) ORDER BY task_id, id`).all(...taskIds)
    : [];
  const liveSources = taskIds.flatMap(taskId => listTaskPytestReports(taskId)
    .filter(report => report.running && report.sourcePath)
    .map(report => [taskId, report.id, report.sourcePath, releaseCycleAnalysisFileStamp(report.sourcePath)]));
  return JSON.stringify({
    cycleId: cycle.id, cycleUpdatedAt: cycle.updated_at, requestedType, stepKey,
    tasks: rows.map((row) => [row.id, row.status, row.test_type, row.updated_at, row.scheduled_for, row.run_sequence]),
    reports: reportRows.map((row) => [row.task_id, row.report_count, row.latest_published_at, row.latest_sequence]),
    stepRuns: stepRunRows.map((row) => [row.task_id, row.id, row.run_key, row.run_kind, row.status, row.started_at, row.finished_at, row.updated_at]),
    externalAttempts: externalRows.map((row) => [row.task_id, row.id, row.generation, row.step_run_id, row.status, row.started_at, row.finished_at, row.updated_at]),
    liveSources,
    artifacts: artifactRows.map(row => [row.task_id, row.id, row.report_id, row.managed_path,
      row.bytes, row.sha256, row.created_at, releaseCycleAnalysisFileStamp(row.managed_path)]),
  });
}

async function buildReleaseCycleAnalysis(db, cycle, rows, requestedType, options) {
  const taskResults = [];
  for (const row of rows) {
    const task = { ...rowToSession(row), scheduledFor: row.scheduled_for, seriesRunSequence: Number(row.run_sequence) };
    const runSummaries = (await readTaskPytestRunSummaries(listTaskPytestReports(task.id))).map(summary => ({ ...summary }));
    const rounds = new Map(require('./test-rounds').listTestRounds(db, task.id).map(round => [round.id, round]));
    const steps = listTaskSteps(task.id);
    const stepByRun = new Map(steps.flatMap(step => step.runs.map(run => [run.id, step.key])));
    const firstRerun = [...rounds.values()].find(round => round.number === 1);
    const plannedRerunSteps = firstRerun && rounds.get(firstRerun.sourceRoundId)?.kind === 'initial'
      && firstRerun.groups.every(group => stepByRun.has(group.sourceRunId))
      ? new Set(firstRerun.groups.map(group => stepByRun.get(group.sourceRunId))) : null;
    const notNeededRuns = new Set([...rounds.values()].flatMap(round => round.groups.filter(group => group.notNeeded).map(group => group.id)));
    for (const step of steps) for (const run of step.runs.filter(run => run.roundId)) {
      if (notNeededRuns.has(run.id)) {
        runSummaries.push({ runId: run.id, runKey: run.runKey, runKind: run.runKind, roundId: run.roundId,
          roundNumber: rounds.get(run.roundId)?.number, stepKey: step.key, notNeeded: true,
          available: true, complete: true, pendingReports: 0, cases: [], counts: emptyPytestAnalysisCounts() });
        continue;
      }
      const summary = runSummaries.find(summary => summary.runId === run.id);
      const complete = ['succeeded', 'failed'].includes(run.status)
        && summary?.complete && (run.targetCount == null || summary.counts.total === run.targetCount);
      if (summary) summary.complete = Boolean(complete);
      else runSummaries.push({ runId: run.id, runKey: run.runKey, runKind: run.runKind, roundId: run.roundId,
        roundNumber: rounds.get(run.roundId)?.number, stepKey: step.key, available: false, complete: false,
        pendingReports: 1, cases: [], counts: emptyPytestAnalysisCounts() });
    }
    const result = taskPytestAnalysis(task, runSummaries, options, plannedRerunSteps);
    const finalResult = await taskTestResults(task.id);
    taskResults.push({ ...result, finalCounts: finalResult.available ? finalResult.final : null, finalComplete: finalResult.available && finalResult.complete });
  }
  const groups = Object.fromEntries(TASK_TEST_TYPES.map((type) => {
    const groupTasks = taskResults.filter((task) => task.testType === type);
    return [type, { summary: aggregatePytestAnalysis(groupTasks), tasks: groupTasks }];
  }));
  const response = {
    cycle: rowToReleaseCycle(cycle), testType: requestedType, runKey: 'rerun-1',
    summary: aggregatePytestAnalysis(taskResults),
    groups,
    trend: taskResults.filter(task => task.status === 'waiting_review').map((task) => ({
      taskId: task.taskId, name: task.name, status: task.status, testType: task.testType, analysisStatus: task.analysisStatus,
      seriesRunSequence: task.seriesRunSequence,
      scheduledFor: task.scheduledFor, initialPassRate: task.initial.passRate,
      finalCounts: task.finalCounts, finalComplete: task.finalComplete,
      rerunPassRate: task.rerun.passRate, initialFailRate: task.initial.failRate,
      rerunFailRate: task.rerun.failRate, targetInitialPassRate: task.targetInitial.passRate,
      targetInitialFailRate: task.targetInitial.failRate, ...task.transitions,
    })),
  };
  return response;
}

async function listReleaseCycleAnalysis(cycleId, options = {}) {
  const normalizedCycleId = normalizeSeriesId(cycleId);
  const requestedType = String(options.testType || 'all').trim().toLowerCase();
  const requestedStepKey = String(options.stepKey || '').trim();
  if (requestedType !== 'all' && !TASK_TEST_TYPES.includes(requestedType)) {
    throw statusError(`testType must be one of: all, ${TASK_TEST_TYPES.join(', ')}`, 400);
  }
  const db = ensureStorage();
  const cycle = db.prepare('SELECT * FROM release_cycles WHERE id=?').get(normalizedCycleId);
  if (!cycle) throw statusError(`Release cycle ${normalizedCycleId} not found`, 404);
  const hotKey = `${normalizedCycleId}\0${requestedType}\0${requestedStepKey}`;
  const hotEntry = releaseCycleAnalysisHotCache.get(hotKey);
  const rows = db.prepare(`
    SELECT tasks.*, series.scheduled_for, series.run_sequence
    FROM task_series_runs series
    JOIN tasks ON tasks.id=series.task_id
    WHERE series.release_cycle_id=?
      AND (?='all' OR tasks.test_type=?)
    ORDER BY series.run_sequence, series.scheduled_for, tasks.id
  `).all(normalizedCycleId, requestedType, requestedType);
  const taskStatuses = JSON.stringify(rows.map(row => [row.id, row.status]));
  if (hotEntry && hotEntry.taskStatuses === taskStatuses
    && Date.now() - hotEntry.checkedAt < RELEASE_CYCLE_ANALYSIS_HOT_TTL_MS) {
    return hotEntry.response;
  }
  const cacheKey = releaseCycleAnalysisCacheKey(db, cycle, rows, requestedType, requestedStepKey);
  if (releaseCycleAnalysisCache.has(cacheKey)) {
    const cached = releaseCycleAnalysisCache.get(cacheKey);
    releaseCycleAnalysisCache.delete(cacheKey);
    releaseCycleAnalysisCache.set(cacheKey, cached);
    rememberReleaseCycleAnalysisHotCache(hotKey, cached, taskStatuses);
    return cached;
  }
  if (releaseCycleAnalysisPending.has(cacheKey)) return releaseCycleAnalysisPending.get(cacheKey);
  const operation = buildReleaseCycleAnalysis(db, cycle, rows, requestedType, options).then(response => {
    releaseCycleAnalysisCache.set(cacheKey, response);
    while (releaseCycleAnalysisCache.size > RELEASE_CYCLE_ANALYSIS_CACHE_MAX) {
      releaseCycleAnalysisCache.delete(releaseCycleAnalysisCache.keys().next().value);
    }
    rememberReleaseCycleAnalysisHotCache(hotKey, response, taskStatuses);
    return response;
  }).finally(() => releaseCycleAnalysisPending.delete(cacheKey));
  releaseCycleAnalysisPending.set(cacheKey, operation);
  return operation;
}

function listSkillReports(sessionId, options = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const history = options.history === true || options.history === '1';
  const timeline = options.view === 'timeline';
  const where = history
    ? 'skill_reports.task_id=?'
    : `skill_reports.task_id=? AND (skill_reports.revision=(
        SELECT MAX(latest.revision) FROM skill_reports latest
        WHERE latest.task_id=skill_reports.task_id AND latest.report_key=skill_reports.report_key
      )${timeline ? ` OR skill_reports.revision=(
        SELECT MIN(first.revision) FROM skill_reports first
        WHERE first.task_id=skill_reports.task_id AND first.report_key=skill_reports.report_key
      )` : ''})`;
  return db.prepare(`
    SELECT * FROM skill_reports
    WHERE ${where}
    ORDER BY published_at DESC, sequence DESC LIMIT ? OFFSET ?
  `).all(taskId, boundedLimit(options.limit, 100), boundedOffset(options.offset))
    .map((row) => rowToSkillReport(row, db));
}

function countAuditEvents() {
  return Number(ensureStorage().prepare('SELECT COUNT(*) AS count FROM audit_events').get().count);
}

function listAudit(options = {}) {
  const db = ensureStorage();
  const limit = boundedLimit(options.limit, 300);
  const offset = boundedOffset(options.offset);
  const clauses = [];
  const params = [];
  if (options.sessionId) {
    clauses.push('(task_id = ? OR entity_id = ?)');
    params.push(safeId(options.sessionId), safeId(options.sessionId));
  }
  if (options.kind) {
    clauses.push('kind LIKE ?');
    params.push(`%${String(options.kind)}%`);
  }
  if (options.q) {
    clauses.push("lower(kind || ' ' || message || ' ' || COALESCE(payload_json, '')) LIKE ?");
    params.push(`%${String(options.q).toLowerCase()}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const includePayload = options.includePayload !== false;
  const projection = includePayload
    ? '*'
    : `id, ts, actor, request_id, level, scope, kind,
       substr(message, 1, 1000) AS message, task_id, entity_type, entity_id,
       CASE WHEN payload_json IS NULL THEN 0 ELSE 1 END AS has_payload`;
  const rows = db.prepare(`SELECT ${projection} FROM audit_events ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return rows.map((row) => ({
    id: row.id, ts: row.ts, actor: row.actor, requestId: row.request_id,
    level: row.level, scope: row.scope, kind: row.kind, message: row.message,
    sessionId: row.task_id, entityType: row.entity_type, entityId: row.entity_id,
    payload: includePayload ? parseJson(row.payload_json, null) : null,
    hasPayload: includePayload ? row.payload_json != null : Boolean(row.has_payload),
  }));
}

function appendSessionLatestLog(sessionId, chunk, reset = false) {
  ensureSessionStorage(sessionId);
  const filePath = sessionLatestLogFile(sessionId);
  const stat = writeManagedFile(filePath, String(chunk || ''), {
    append: !reset,
    mode: 0o600,
    label: 'Session latest log',
  });
  if (stat.size > LATEST_LOG_TRIM_THRESHOLD) {
    const tail = readManagedTextTail(filePath, MAX_LATEST_LOG_BYTES, {
      label: 'Session latest log',
    });
    writeManagedFile(filePath, tail, {
      mode: 0o600,
      label: 'Session latest log',
    });
  }
}

function readSessionLatestLog(sessionId) {
  if (!getSession(sessionId)) return '';
  const filePath = sessionLatestLogFile(sessionId);
  return readManagedTextTail(filePath, MAX_LATEST_LOG_BYTES, {
    label: 'Session latest log',
  });
}

function createTurn(taskId, input) {
  const db = ensureStorage();
  const id = eventId('turn');
  const now = nowIso();
  db.transaction(() => {
    const sequence = Number(db.prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS value FROM turns WHERE task_id = ?').get(taskId).value);
    db.prepare(`
      INSERT INTO turns(id, task_id, sequence, input, status, created_at, started_at)
      VALUES (?, ?, ?, ?, 'running', ?, ?)
    `).run(id, taskId, sequence, String(input || ''), now, now);
  }).immediate();
  return db.prepare('SELECT * FROM turns WHERE id = ?').get(id);
}

function beginSessionTurn(data) {
  const db = ensureStorage();
  const taskId = safeId(data.taskId);
  const turnId = eventId('turn');
  const attemptId = data.createInitialAttempt ? eventId('attempt') : '';
  let session;
  let turn;
  db.transaction(() => {
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    assertTaskNotInCycleDeletion(db, taskId);
    if (!task.enabled) throw statusError('Disabled sessions cannot be run', 409);
    if (task.status !== 'queued') throw statusError(`Session ${taskId} is no longer queued`, 409);
    if (task.lease_owner !== data.workerId) throw statusError(`Session ${taskId} lease is not owned by this worker`, 409);
    const command = db.prepare('SELECT * FROM commands WHERE id = ?').get(data.commandId);
    if (!command || command.task_id !== taskId || command.status !== 'processing' || command.worker_id !== data.workerId) {
      throw statusError(`Run command ${data.commandId} is no longer claimable`, 409);
    }

    const now = nowIso();
    const sequence = Number(db.prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS value FROM turns WHERE task_id = ?').get(taskId).value);
    db.prepare(`
      INSERT INTO turns(id, task_id, sequence, input, status, created_at, started_at)
      VALUES (?, ?, ?, ?, 'running', ?, ?)
    `).run(turnId, taskId, sequence, String(data.input || ''), now, now);
    const continuing = Boolean(task.persistent_session_key);
    const changed = db.prepare(`
      UPDATE tasks SET status=?, summary=?, last_run_at=?, run_count=run_count+1,
        current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
        persistent_session_key=?, last_brief=?, last_error='', retry_count=0,
        recovery_count=CASE WHEN ?='recovery' THEN recovery_count ELSE 0 END,
        recovery_state=?, skill_snapshot_id=?, cancel_requested=0,
        version=version+1, updated_at=?
      WHERE id=? AND status='queued' AND enabled=1 AND lease_owner=?
    `).run(
      continuing ? 'recovering' : 'running',
      String(data.input || task.summary || ''),
      now,
      String(data.persistentSessionKey || task.persistent_session_key || ''),
      String(data.input || task.objective || ''),
      command.type,
      continuing ? 'resumed' : 'running',
      data.skillSnapshotId || task.skill_snapshot_id || null,
      now,
      taskId,
      data.workerId,
    );
    if (changed.changes !== 1) throw statusError(`Session ${taskId} could not start`, 409);
    if (attemptId) {
      db.prepare(`
        INSERT INTO attempts(id, task_id, turn_id, attempt_no, worker_id, status, started_at)
        VALUES (?, ?, ?, 1, ?, 'running', ?)
      `).run(attemptId, taskId, turnId, data.workerId, now);
    }
    session = rowToSession(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
    turn = db.prepare('SELECT * FROM turns WHERE id = ?').get(turnId);
  }).immediate();
  return { session, turn, attemptId };
}

function finishTurn(turnId, status, result = '') {
  ensureStorage().prepare('UPDATE turns SET status = ?, result = ?, finished_at = ? WHERE id = ?')
    .run(status, String(result || ''), nowIso(), turnId);
}

function listTurns(taskId, limit = 100, offset = 0) {
  const rows = ensureStorage().prepare(`
    SELECT * FROM turns WHERE task_id = ? ORDER BY sequence DESC LIMIT ? OFFSET ?
  `).all(safeId(taskId), boundedLimit(limit, 100), boundedOffset(offset));
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.task_id,
    sequence: Number(row.sequence),
    input: row.input,
    status: row.status,
    result: row.result,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }));
}

function listAttempts(taskId, options = {}) {
  const clauses = ['a.task_id = ?'];
  const params = [safeId(taskId)];
  if (options.turnId) {
    clauses.push('a.turn_id = ?');
    params.push(String(options.turnId));
  }
  const rows = ensureStorage().prepare(`
    SELECT a.*, t.sequence AS turn_sequence, t.input AS turn_input
    FROM attempts a JOIN turns t ON t.id=a.turn_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY a.started_at DESC, a.attempt_no DESC LIMIT ? OFFSET ?
  `).all(
    ...params,
    boundedLimit(options.limit, 100),
    boundedOffset(options.offset),
  );
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.task_id,
    turnId: row.turn_id,
    turnSequence: Number(row.turn_sequence || 0),
    turnInput: row.turn_input || '',
    attemptNo: Number(row.attempt_no),
    workerId: row.worker_id,
    status: row.status,
    pid: row.pid,
    pidStartTicks: row.pid_start_ticks || '',
    processGroupId: row.process_group_id,
    exitCode: row.exit_code,
    signal: row.signal || '',
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ...attemptOutputEvidence(row.task_id, row.id),
  }));
}

function createAttempt(taskId, turnId, attemptNo, workerId) {
  const db = ensureStorage();
  const id = eventId('attempt');
  db.transaction(() => {
    const task = db.prepare(`
      SELECT id FROM tasks WHERE id=? AND lease_owner=?
        AND status IN ('running','recovering') AND cancel_requested=0
    `).get(taskId, workerId);
    const turn = db.prepare("SELECT id FROM turns WHERE id=? AND task_id=? AND status='running'")
      .get(turnId, taskId);
    if (!task || !turn) throw statusError(`Cannot create an attempt after session ${taskId} ownership changed`, 409);
    db.prepare(`
      INSERT INTO attempts(id, task_id, turn_id, attempt_no, worker_id, status, started_at)
      VALUES (?, ?, ?, ?, ?, 'running', ?)
    `).run(id, taskId, turnId, Number(attemptNo), workerId, nowIso());
  }).immediate();
  return id;
}

function updateAttempt(attemptId, patch, expectedWorkerId = '') {
  const db = ensureStorage();
  const current = db.prepare('SELECT * FROM attempts WHERE id = ?').get(attemptId);
  if (!current) return false;
  const changed = db.prepare(`
    UPDATE attempts SET status=?, pid=?, pid_start_ticks=?, process_group_id=?,
      exit_code=?, signal=?, error=?, finished_at=?
    WHERE id=? AND (?='' OR (worker_id=? AND status='running'))
  `).run(
    patch.status ?? current.status,
    patch.pid ?? current.pid,
    patch.pidStartTicks ?? current.pid_start_ticks,
    patch.processGroupId ?? current.process_group_id,
    patch.exitCode ?? current.exit_code,
    patch.signal ?? current.signal,
    preserveString(patch.error ?? current.error),
    patch.finishedAt ?? current.finished_at,
    attemptId,
    String(expectedWorkerId || ''),
    String(expectedWorkerId || ''),
  );
  return changed.changes === 1;
}

function registerAttemptProcess(data) {
  const db = ensureStorage();
  const taskId = safeId(data.taskId);
  const pid = Number(data.pid);
  const processGroupId = Number(data.processGroupId);
  const pidStartTicks = String(data.pidStartTicks || '');
  if (!Number.isInteger(pid) || pid < 2 || processGroupId !== pid || !/^\d+$/.test(pidStartTicks)) {
    throw statusError('Execution process identity is invalid', 500);
  }
  let session;
  db.transaction(() => {
    const task = db.prepare(`
      SELECT * FROM tasks WHERE id=? AND lease_owner=?
        AND status IN ('running','recovering') AND cancel_requested=0
    `).get(taskId, data.workerId);
    const attempt = db.prepare(`
      SELECT * FROM attempts WHERE id=? AND task_id=? AND turn_id=?
        AND worker_id=? AND status='running' AND pid IS NULL
    `).get(data.attemptId, taskId, data.turnId, data.workerId);
    if (!task || !attempt) {
      throw statusError(`Session ${taskId} ownership changed before its process was registered`, 409);
    }
    const attemptChanged = db.prepare(`
      UPDATE attempts SET pid=?, pid_start_ticks=?, process_group_id=?
      WHERE id=? AND worker_id=? AND status='running' AND pid IS NULL
    `).run(pid, pidStartTicks, processGroupId, data.attemptId, data.workerId);
    if (attemptChanged.changes !== 1) throw statusError(`Attempt ${data.attemptId} process could not be registered`, 409);
    const taskChanged = db.prepare(`
      UPDATE tasks SET current_pid=?, current_pid_start_ticks=?, current_process_group_id=?,
        status=?, recovery_state=?, version=version+1, updated_at=?
      WHERE id=? AND lease_owner=? AND status IN ('running','recovering') AND cancel_requested=0
    `).run(
      pid,
      pidStartTicks,
      processGroupId,
      data.retryCount ? 'recovering' : 'running',
      data.retryCount ? 'retrying' : (task.run_count > 1 ? 'resumed' : 'running'),
      nowIso(),
      taskId,
      data.workerId,
    );
    if (taskChanged.changes !== 1) throw statusError(`Session ${taskId} process could not be registered`, 409);
    session = enrichSessionsWithScheduling(
      db,
      [rowToSession(db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId))],
    )[0];
  }).immediate();
  return session;
}

function prepareSessionRetry(data) {
  const db = ensureStorage();
  const taskId = safeId(data.taskId);
  let session;
  db.transaction(() => {
    const task = db.prepare(`
      SELECT * FROM tasks WHERE id=? AND lease_owner=?
        AND status IN ('running','recovering')
    `).get(taskId, data.workerId);
    const attempt = db.prepare(`
      SELECT * FROM attempts WHERE id=? AND task_id=? AND turn_id=?
        AND worker_id=? AND status='running'
    `).get(data.attemptId, taskId, data.turnId, data.workerId);
    if (!task || !attempt) throw statusError(`Cannot retry session ${taskId} after ownership changed`, 409);
    const now = String(data.finishedAt || nowIso());
    db.prepare(`
      UPDATE attempts SET status='failed', exit_code=?, signal=?, error=?, finished_at=?
      WHERE id=? AND status='running' AND worker_id=?
    `).run(data.exitCode ?? null, data.signal || null, String(data.summary || ''), now, data.attemptId, data.workerId);
    db.prepare(`
      UPDATE command_executions SET status='failed',
        finished_at=CASE WHEN finished_at='' THEN ? ELSE finished_at END
      WHERE attempt_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')
    `).run(now, data.attemptId);
    const changed = db.prepare(`
      UPDATE tasks SET current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
        summary=?, retry_count=?, last_error=?,
        status='recovering', recovery_state='retry_scheduled', version=version+1, updated_at=?
      WHERE id=? AND lease_owner=? AND status IN ('running','recovering')
    `).run(
      String(data.summary || ''), Number(data.retryCount || 0), String(data.summary || ''),
      nowIso(), taskId, data.workerId,
    );
    if (changed.changes !== 1) throw statusError(`Cannot schedule retry after session ${taskId} ownership changed`, 409);
    insertSessionWorklog(db, taskId, {
      turnId: data.turnId,
      kind: 'session.retry.scheduled',
      level: 'warn',
      message: `Transient failure detected; retry ${Number(data.retryCount || 0)}/${Number(data.maxRetries || 0)} scheduled in ${Math.round(Number(data.delayMs || 0) / 1000)}s`,
      payload: { exitCode: data.exitCode ?? null, signal: data.signal || null, summary: String(data.summary || '') },
    });
    session = enrichSessionsWithScheduling(
      db,
      [rowToSession(db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId))],
    )[0];
  }).immediate();
  return session;
}

function normalizeTrackedPath(value, field, workingDirectory = '') {
  const input = String(value || '').trim().replace(/^(["'`])(.*)\1$/, '$2');
  if (!input || input.includes('\0') || input.length > 4096) {
    throw statusError(`${field} must be a non-empty filesystem path`, 400);
  }
  return path.isAbsolute(input) ? path.normalize(input) : path.resolve(workingDirectory || '.', input);
}

function assertTrackedPathInside(rootDirectory, targetPath, label = 'Tracked path') {
  const root = path.resolve(String(rootDirectory || ''));
  const target = path.resolve(String(targetPath || ''));
  if (!pathContains(root, target)) {
    throw statusError(`${label} must remain inside the declared working directory`, 400);
  }
  // Check the root and its existing ancestors as well. This matters when a
  // launcher registers a checkout before creating it: a missing path can
  // otherwise later appear behind a symlink into platform storage.
  let ancestor = root;
  while (true) {
    try {
      if (fs.lstatSync(ancestor).isSymbolicLink()) {
        throw statusError(`${label} must not traverse symbolic links`, 400);
      }
    } catch (error) {
      if (error.statusCode) throw error;
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  let current = root;
  const relative = path.relative(root, target);
  for (const segment of relative ? relative.split(path.sep) : []) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw statusError(`${label} must not traverse symbolic links`, 400);
    }
    if (!stat.isDirectory() && current !== target) {
      throw statusError(`${label} has a non-directory ancestor`, 400);
    }
  }
  return target;
}

function normalizeTrackedPathInside(value, field, workingDirectory) {
  return assertTrackedPathInside(
    workingDirectory,
    normalizeTrackedPath(value, field, workingDirectory),
    field,
  );
}

function normalizeExternalArtifactDeclarations(value, workingDirectory) {
  const artifacts = normalizeArtifactDeclarations(value || [], 'external artifacts');
  const root = path.resolve(workingDirectory || '.');
  for (const artifact of artifacts) {
    assertExternalTrackedPathSafe(
      assertTrackedPathInside(root, artifact.path, 'External artifact path'),
      'External artifact path',
    );
  }
  return artifacts;
}

function assertExternalArtifactPathsUnclaimed(db, taskId, artifacts) {
  if (!artifacts.length) return;
  const requestedPaths = new Set(artifacts.map((artifact) => artifact.path));
  const attempts = db.prepare(`
    SELECT task_id, artifact_declarations_json
    FROM external_attempts
    WHERE task_id<>? AND artifact_declarations_json<>'[]'
  `).all(taskId);
  for (const attempt of attempts) {
    const conflict = parseJson(attempt.artifact_declarations_json, [])
      .find((artifact) => artifact && requestedPaths.has(String(artifact.path || '')));
    if (conflict) {
      throw statusError(
        `External artifact path is already registered by task ${attempt.task_id}`,
        409,
      );
    }
  }
}

function assertMatchingExternalArtifacts(row, artifacts) {
  const existing = parseJson(row?.artifact_declarations_json, []);
  if (JSON.stringify(existing) !== JSON.stringify(artifacts)) {
    throw statusError('Background execution evidence is already registered with different artifacts', 409);
  }
}

const STEP_RUN_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function canonicalStepRunKey(value, field) {
  const key = String(value || '').trim();
  if (!STEP_RUN_KEY_PATTERN.test(key)) {
    throw statusError(`${field} must match ^[a-z0-9][a-z0-9._-]{0,127}$`, 400);
  }
  return key;
}

function normalizedTargetCount(value) {
  if (value == null || String(value).trim() === '') return null;
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw statusError('targetCount must be a non-negative integer', 400);
  }
  return count;
}

function rowToStepRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.task_id,
    stepId: row.step_id,
    runKey: row.run_key,
    runKind: row.run_kind,
    runNumber: Number(row.run_number),
    roundId: row.test_round_id || '', groupKey: row.group_key || '', groupLabel: row.group_label || '',
    sourceRunId: row.source_run_id || '',
    sourceRunKey: row.source_run_key || '',
    selectionMode: row.selection_mode || '',
    targetCount: row.target_count == null ? null : Number(row.target_count),
    status: row.status,
    createdByTurnId: row.created_by_turn_id || '',
    createdByAttemptId: row.created_by_attempt_id || '',
    startedAt: row.started_at || '',
    finishedAt: row.finished_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    externalAttemptIds: parseJson(row.external_attempt_ids, []),
    reportIds: parseJson(row.report_ids, []),
  };
}

function listTaskSteps(sessionId) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(sessionId);
  const steps = db.prepare(`
    SELECT * FROM task_steps WHERE task_id=? ORDER BY ordinal, created_at, id
  `).all(taskId);
  const runs = db.prepare(`
    SELECT run.*, source.run_key AS source_run_key,
      COALESCE((
        SELECT json_group_array(id) FROM (
          SELECT external.id FROM external_attempts external
          WHERE external.step_run_id=run.id ORDER BY external.created_at, external.id
        )
      ), '[]') AS external_attempt_ids,
      COALESCE((
        SELECT json_group_array(id) FROM (
          SELECT report.id FROM skill_reports report
          WHERE report.step_run_id=run.id ORDER BY report.published_at, report.sequence
        )
      ), '[]') AS report_ids
    FROM step_runs run
    LEFT JOIN step_runs source ON source.id=run.source_run_id
    WHERE run.task_id=?
    ORDER BY run.step_id, run.run_number, run.created_at, run.id
  `).all(taskId).map(rowToStepRun);
  const runsByStep = new Map();
  for (const run of runs) {
    if (!runsByStep.has(run.stepId)) runsByStep.set(run.stepId, []);
    runsByStep.get(run.stepId).push(run);
  }
  return steps.map((step) => ({
    id: step.id,
    sessionId: step.task_id,
    key: step.step_key,
    label: step.label,
    ordinal: Number(step.ordinal),
    status: step.status,
    createdAt: step.created_at,
    updatedAt: step.updated_at,
    runs: runsByStep.get(step.id) || [],
  }));
}

function requestedStepRunIdentity(data) {
  const stepRunId = String(data.stepRunId || '').trim();
  const supplied = [
    data.stepKey, data.stepLabel, data.runKey, data.runKind,
    data.sourceRunKey, data.selectionMode, data.targetCount,
  ].some((value) => value != null && String(value).trim() !== '');
  if (stepRunId && supplied) {
    throw statusError('stepRunId cannot be combined with Step or Run creation options', 400);
  }
  if (stepRunId) return { stepRunId };
  if (!supplied) return null;
  const stepKey = canonicalStepRunKey(data.stepKey, 'stepKey');
  const runKey = canonicalStepRunKey(data.runKey, 'runKey');
  const runKind = String(data.runKind || '').trim();
  if (!['initial', 'rerun'].includes(runKind)) {
    throw statusError('runKind must be initial or rerun', 400);
  }
  const sourceRunKey = String(data.sourceRunKey || '').trim();
  if (runKind === 'rerun' && !sourceRunKey) {
    throw statusError('sourceRunKey is required for a rerun', 400);
  }
  if (runKind === 'initial' && sourceRunKey) {
    throw statusError('sourceRunKey is only valid for a rerun', 400);
  }
  const requestedStepLabel = String(data.stepLabel || '').trim() || stepKey;
  if (requestedStepLabel.length > 200) {
    throw statusError('stepLabel exceeds 200 characters', 400);
  }
  return {
    stepKey,
    stepLabel: requestedStepLabel,
    runKey,
    runKind,
    sourceRunKey: sourceRunKey ? canonicalStepRunKey(sourceRunKey, 'sourceRunKey') : '',
    selectionMode: String(data.selectionMode || '').trim().slice(0, 128),
    targetCount: normalizedTargetCount(data.targetCount),
  };
}

function resolveExternalStepRun(db, taskId, data, originTurnId, originAttemptId) {
  const identity = requestedStepRunIdentity(data);
  if (!identity) return null;
  if (identity.stepRunId) {
    const existing = db.prepare(`
      SELECT run.*, step.step_key, step.label AS step_label
      FROM step_runs run JOIN task_steps step ON step.id=run.step_id
      WHERE run.id=? AND run.task_id=? AND step.task_id=?
    `).get(identity.stepRunId, taskId, taskId);
    if (!existing) throw statusError('stepRunId does not belong to this task', 409);
    if (data.testRoundId && existing.test_round_id !== data.testRoundId) throw statusError('Execution group does not belong to this test round', 409);
    if (existing.test_round_id && existing.target_count === 0) throw statusError('A zero-case execution group needs no execution', 409);
    return existing;
  }

  let step = db.prepare('SELECT * FROM task_steps WHERE task_id=? AND step_key=?')
    .get(taskId, identity.stepKey);
  const now = nowIso();
  if (!step) {
    const ordinal = Number(db.prepare(`
      SELECT COALESCE(MAX(ordinal), 0) + 1 AS value FROM task_steps WHERE task_id=?
    `).get(taskId).value);
    const stepId = eventId('step');
    db.prepare(`
      INSERT INTO task_steps(id, task_id, step_key, label, ordinal, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(stepId, taskId, identity.stepKey, identity.stepLabel, ordinal, now, now);
    step = db.prepare('SELECT * FROM task_steps WHERE id=?').get(stepId);
  } else if (step.label !== identity.stepLabel) {
    throw statusError(`Step ${identity.stepKey} is already registered with label ${step.label}`, 409);
  }

  let sourceRun = null;
  if (identity.sourceRunKey) {
    sourceRun = db.prepare('SELECT * FROM step_runs WHERE step_id=? AND run_key=?')
      .get(step.id, identity.sourceRunKey);
    if (!sourceRun) throw statusError('sourceRunKey does not identify a Run in this Step', 409);
  }
  const existing = db.prepare('SELECT * FROM step_runs WHERE step_id=? AND run_key=?')
    .get(step.id, identity.runKey);
  if (existing) {
    const sameIdentity = existing.run_kind === identity.runKind
      && (existing.source_run_id || '') === (sourceRun?.id || '')
      && existing.selection_mode === identity.selectionMode
      && (existing.target_count == null ? null : Number(existing.target_count)) === identity.targetCount;
    if (!sameIdentity) {
      throw statusError(`Run ${identity.runKey} is already registered with different semantics`, 409);
    }
    return { ...existing, step_key: step.step_key, step_label: step.label };
  }
  if (identity.runKind === 'initial') {
    const initial = db.prepare("SELECT run_key FROM step_runs WHERE step_id=? AND run_kind='initial'")
      .get(step.id);
    if (initial) throw statusError(`Step ${identity.stepKey} already has initial Run ${initial.run_key}`, 409);
  }
  const runNumber = identity.runKind === 'initial'
    ? 0
    : Number(db.prepare(`
      SELECT COALESCE(MAX(run_number), 0) + 1 AS value FROM step_runs WHERE step_id=?
    `).get(step.id).value);
  const runId = eventId('step-run');
  db.prepare(`
    INSERT INTO step_runs(
      id, task_id, step_id, run_key, run_kind, run_number, source_run_id,
      selection_mode, target_count, status, created_by_turn_id, created_by_attempt_id,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
  `).run(
    runId, taskId, step.id, identity.runKey, identity.runKind, runNumber,
    sourceRun?.id || null, identity.selectionMode, identity.targetCount,
    originTurnId || null, originAttemptId || null, now, now,
  );
  return {
    ...db.prepare('SELECT * FROM step_runs WHERE id=?').get(runId),
    step_key: step.step_key,
    step_label: step.label,
  };
}

function refreshStepRunStatus(db, stepRunId) {
  if (!stepRunId) return;
  const run = db.prepare('SELECT * FROM step_runs WHERE id=?').get(stepRunId);
  if (!run) return;
  const attempts = db.prepare(`
    SELECT * FROM external_attempts WHERE step_run_id=?
    ORDER BY chain_key, generation DESC, created_at DESC
  `).all(stepRunId);
  const latestByChain = new Map();
  for (const attempt of attempts) {
    if (!latestByChain.has(attempt.chain_key)) latestByChain.set(attempt.chain_key, attempt);
  }
  const latest = [...latestByChain.values()];
  let status = 'pending';
  if (latest.some((attempt) => attempt.status === 'running')) status = 'running';
  else if (latest.some((attempt) => attempt.status === 'failed')) status = 'failed';
  else if (latest.some((attempt) => attempt.status === 'lost')) status = 'lost';
  else if (latest.some((attempt) => attempt.status === 'cancelled')) status = 'cancelled';
  else if (latest.length && latest.every((attempt) => attempt.status === 'succeeded')) status = 'succeeded';
  const startedAt = attempts.map((attempt) => attempt.started_at).filter(Boolean).sort()[0] || '';
  const finishedAt = ['pending', 'running'].includes(status)
    ? ''
    : latest.map((attempt) => attempt.finished_at).filter(Boolean).sort().at(-1) || '';
  const now = nowIso();
  db.prepare(`
    UPDATE step_runs SET status=?, started_at=?, finished_at=?, updated_at=? WHERE id=?
  `).run(status, startedAt, finishedAt, now, stepRunId);
  const runningStep = db.prepare(`
    SELECT 1 FROM step_runs WHERE step_id=? AND status='running' LIMIT 1
  `).get(run.step_id);
  const latestRun = db.prepare(`
    SELECT status FROM step_runs WHERE step_id=?
    ORDER BY run_number DESC, created_at DESC LIMIT 1
  `).get(run.step_id);
  db.prepare('UPDATE task_steps SET status=?, updated_at=? WHERE id=?')
    .run(runningStep ? 'running' : (latestRun?.status || 'pending'), now, run.step_id);
}

function backgroundCommandEvidence(logPath) {
  const normalizedLogPath = String(logPath || '');
  const basePath = normalizedLogPath.endsWith('.log') ? normalizedLogPath.slice(0, -4) : normalizedLogPath;
  const commandPath = `${basePath}.cmd`;
  return { commandPath, command: readSmallTrackedArtifact(commandPath, 64 * 1024).content };
}

function rowToExternalAttempt(row) {
  if (!row) return null;
  const commandEvidence = backgroundCommandEvidence(row.log_path);
  return {
    id: row.id,
    sessionId: row.task_id,
    stepRunId: row.step_run_id || '',
    originTurnId: row.origin_turn_id || '',
    originAttemptId: row.origin_attempt_id || '',
    sourceCommandExecutionId: row.source_command_execution_id || '',
    ...(row.producer_invocation_id ? { producerInvocationId: row.producer_invocation_id } : {}),
    skillInvocationId: row.skill_invocation_id || '',
    skills: [],
    chainKey: row.chain_key,
    generation: Number(row.generation),
    label: row.label,
    status: row.status,
    ...(row.source_audit_json && row.source_audit_json !== '{}' ? { sourceAudit: parseJson(row.source_audit_json, {}) } : {}),
    pid: row.pid,
    pidStartTicks: row.pid_start_ticks || '',
    processGroupId: row.process_group_id,
    cgroupPath: row.cgroup_path || '',
    cgroupInode: row.cgroup_inode || '',
    logPath: row.log_path,
    commandPath: commandEvidence.commandPath,
    command: commandEvidence.command,
    donePath: row.done_path,
    statePath: row.state_path,
    metaPath: row.meta_path,
    artifactDeclarations: parseJson(row.artifact_declarations_json, []),
    checkIntervalSeconds: Number(row.check_interval_seconds),
    followUpPrompt: row.follow_up_prompt,
    lastObservation: row.last_observation,
    result: parseJson(row.result_json, {}),
    archivedLogPath: row.archived_log_path || '',
    archivedLogBytes: row.archived_log_bytes == null ? null : Number(row.archived_log_bytes),
    archivedLogSha256: row.archived_log_sha256 || '',
    archiveStatus: row.archive_status || 'pending',
    archiveError: row.archive_error || '',
    archiveAttemptCount: Number(row.archive_attempt_count || 0),
    archiveNextRetryAt: row.archive_next_retry_at || '',
    archiveLeaseOwner: row.archive_lease_owner || '',
    archiveLeaseExpiresAt: row.archive_lease_expires_at || '',
    archivedAt: row.archived_at || '',
    archiveVerifyStatus: row.archive_verify_status || 'pending',
    archiveVerifyError: row.archive_verify_error || '',
    archiveVerifyCount: Number(row.archive_verify_count || 0),
    archiveVerifiedAt: row.archive_verified_at || '',
    archiveVerifyNextAt: row.archive_verify_next_at || '',
    archiveVerifyLeaseOwner: row.archive_verify_lease_owner || '',
    archiveVerifyLeaseExpiresAt: row.archive_verify_lease_expires_at || '',
    startedAt: row.started_at,
    lastCheckedAt: row.last_checked_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToScheduledJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.task_id,
    externalAttemptId: row.external_attempt_id || '',
    generation: Number(row.generation),
    sequence: Number(row.sequence),
    kind: row.kind,
    dueAt: row.due_at,
    payload: parseJson(row.payload_json, {}),
    idempotencyKey: row.idempotency_key,
    status: row.status,
    leaseOwner: row.lease_owner || '',
    leaseExpiresAt: row.lease_expires_at || '',
    commandId: row.command_id || '',
    attemptCount: Number(row.attempt_count),
    maxAttempts: Number(row.max_attempts),
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

function buildExternalFollowUpPrompt(attempt) {
  const customPrompt = String(attempt.followUpPrompt || '').trim();
  return [
    `Continue background execution ${attempt.id} in this same task Session.`,
    `Business label: ${attempt.label || attempt.id}`,
    `PID (auxiliary only): ${attempt.pid || 'unknown'}`,
    `LOG: ${attempt.logPath}`,
    `DONE: ${attempt.donePath || '(not provided)'}`,
    `STATE: ${attempt.statePath || '(not provided)'}`,
    `META: ${attempt.metaPath || '(not provided)'}`,
    'Inspect DONE, STATE and META before PID because process IDs can be reused.',
    'If it is still running, report the current observation. The platform will schedule the next durable check.',
    'If it is terminal, collect the final result with concrete evidence.',
    'If the task objective and governing Skill already authorize a dependent phase, advance that phase in this same Turn before reporting. Do not wait for another user message or scheduled check; respect explicit launch-only and stop boundaries.',
    customPrompt,
  ].filter(Boolean).join('\n');
}

function enrichExternalFollowUp(db, row, followUpPrompt) {
  const prompt = String(followUpPrompt || '').trim().slice(0, 16000);
  if (!prompt || String(row.follow_up_prompt || '').trim()) return rowToExternalAttempt(row);
  const now = nowIso();
  db.prepare(`
    UPDATE external_attempts SET follow_up_prompt=?, updated_at=? WHERE id=?
  `).run(prompt, now, row.id);
  const updatedRow = db.prepare('SELECT * FROM external_attempts WHERE id=?').get(row.id);
  const attempt = rowToExternalAttempt(updatedRow);
  const schedules = db.prepare(`
    SELECT * FROM scheduled_jobs
    WHERE external_attempt_id=? AND generation=? AND status IN ('pending','leased')
  `).all(row.id, Number(row.generation));
  const updateSchedule = db.prepare('UPDATE scheduled_jobs SET payload_json=?, updated_at=? WHERE id=?');
  for (const schedule of schedules) {
    const payload = parseJson(schedule.payload_json, {});
    payload.prompt = buildExternalFollowUpPrompt(attempt);
    updateSchedule.run(JSON.stringify(payload), now, schedule.id);
  }
  return attempt;
}

function insertScheduledJob(db, attempt, dueAt = '') {
  const sequence = Number(db.prepare(`
    SELECT COALESCE(MAX(sequence), 0) + 1 AS value
    FROM scheduled_jobs WHERE external_attempt_id=? AND generation=?
  `).get(attempt.id, Number(attempt.generation)).value);
  const id = eventId('scheduled');
  const now = nowIso();
  const scheduledAt = String(dueAt || new Date(Date.now()
    + (boundedExternalCheckSeconds(attempt.checkIntervalSeconds) * 1000)).toISOString());
  const payload = {
    externalAttemptId: attempt.id,
    generation: Number(attempt.generation),
    sequence,
    prompt: buildExternalFollowUpPrompt(attempt),
    pid: attempt.pid || null,
    logPath: attempt.logPath,
    donePath: attempt.donePath,
    statePath: attempt.statePath,
    metaPath: attempt.metaPath,
  };
  db.prepare(`
    INSERT INTO scheduled_jobs(
      id, task_id, external_attempt_id, generation, sequence, kind, due_at,
      payload_json, idempotency_key, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'external_check', ?, ?, ?, 'pending', ?, ?)
  `).run(
    id, attempt.sessionId, attempt.id, Number(attempt.generation), sequence, scheduledAt,
    JSON.stringify(payload), `${attempt.id}:${attempt.generation}:${sequence}`, now, now,
  );
  insertSessionWorklog(db, attempt.sessionId, {
    turnId: attempt.originTurnId || null,
    kind: 'schedule.created',
    message: `Scheduled background check ${sequence} for ${attempt.label || attempt.id}`,
    payload: { scheduledJobId: id, externalAttemptId: attempt.id, generation: attempt.generation, sequence, dueAt: scheduledAt },
  });
  return rowToScheduledJob(db.prepare('SELECT * FROM scheduled_jobs WHERE id=?').get(id));
}

function listExternalAttempts(taskId, options = {}) {
  const db = ensureStorage();
  const statuses = String(options.status || '').split(',').map((item) => item.trim()).filter(Boolean);
  const statusSql = statuses.length ? ` AND status IN (${statuses.map(() => '?').join(',')})` : '';
  const attempts = db.prepare(`
    SELECT * FROM external_attempts WHERE task_id=?${statusSql}
    ORDER BY created_at DESC LIMIT ? OFFSET ?
  `).all(
    safeId(taskId), ...statuses, boundedLimit(options.limit, 100), boundedOffset(options.offset),
  ).map(rowToExternalAttempt);
  return enrichExternalAttemptSkills(db, attempts);
}

function getExternalAttempt(taskId, attemptId) {
  const db = ensureStorage();
  const attempt = rowToExternalAttempt(db.prepare(`
    SELECT * FROM external_attempts WHERE task_id=? AND id=?
  `).get(safeId(taskId), String(attemptId || '')));
  return attempt ? enrichExternalAttemptSkills(db, [attempt])[0] : null;
}

async function openExternalAttemptLogFile(taskId, attemptId, options = {}) {
  const db = ensureStorage();
  const normalizedTaskId = safeId(taskId);
  const row = db.prepare(`
    SELECT * FROM external_attempts WHERE task_id=? AND id=?
  `).get(normalizedTaskId, String(attemptId || ''));
  if (!row) return null;
  if (row.archive_status === 'archived') {
    const expectedPath = externalAttemptArchiveFile(row.task_id, row.id);
    let observed = null;
    let opened = null;
    let error = null;
    try {
      if (path.resolve(row.archived_log_path) !== path.resolve(expectedPath)) {
        const mismatch = new Error('Managed archive path does not match its task ownership');
        mismatch.code = 'ARCHIVE_PATH_MISMATCH';
        throw mismatch;
      }
      opened = await openDigestedRegularFile(expectedPath, { signal: options.signal });
      observed = {
        bytes: opened.bytes,
        sha256: opened.sha256,
      };
      if (observed.bytes !== Number(row.archived_log_bytes)
        || observed.sha256 !== row.archived_log_sha256) {
        const mismatch = new Error('Managed archive size or SHA-256 does not match its record');
        mismatch.code = 'ARCHIVE_DIGEST_MISMATCH';
        throw mismatch;
      }
      return { fileHandle: opened.handle, filePath: expectedPath, bytes: observed.bytes };
    } catch (caught) {
      error = caught;
      try { await opened?.handle.close(); } catch {}
    }
    if (error?.code === 'ARCHIVE_READ_ABORTED') {
      error.statusCode = 499;
      error.expected = true;
      throw error;
    }
    recordExternalArchiveIntegrityFailure(db, row, error, observed, 'api-integrity-check');
    throw statusError('Preserved background log failed integrity verification', 409);
  }
  if (row.archived_log_sha256) {
    throw statusError('Preserved background log is awaiting integrity repair', 409);
  }
  let opened = null;
  try {
    opened = await openRegularFileForRead(row.log_path, {
      label: 'Tracked log',
      missingCode: 'TRACKED_LOG_MISSING',
      signal: options.signal,
    });
    const openedPath = await fs.promises.realpath(`/proc/self/fd/${opened.handle.fd}`);
    if (openedPath !== path.resolve(row.log_path)) {
      await opened.handle.close();
      throw statusError('Tracked log must not traverse symbolic links', 409);
    }
    return { fileHandle: opened.handle, filePath: row.log_path, bytes: opened.bytes };
  } catch (error) {
    try { await opened?.handle.close(); } catch {}
    if (error?.code === 'ARCHIVE_READ_ABORTED') {
      error.statusCode = 499;
      error.expected = true;
      throw error;
    }
    if (Number(error?.statusCode) === 409) throw error;
    return null;
  }
}

function publishedExternalAttemptArtifact(db, taskId, attemptId, declaration) {
  // Each artifact and all its resources are published in one transaction, before
  // source cleanup. Other artifacts may still be archiving, and execution status
  // reconciliation can lag behind the archive's terminal-evidence validation.
  const rows = db.prepare(`SELECT artifact.*, report.payload_json
    FROM skill_report_artifacts artifact
    JOIN skill_reports report ON report.id=artifact.report_id AND report.task_id=artifact.task_id
    JOIN external_attempts execution ON execution.task_id=artifact.task_id AND execution.id=?
    WHERE artifact.task_id=? AND artifact.artifact_key=? AND artifact.kind=?
      AND json_extract(report.payload_json,'$.executionEvidence.externalAttemptId')=execution.id
      AND COALESCE(report.step_run_id,'')=COALESCE(execution.step_run_id,'')
    ORDER BY report.sequence DESC`).all(String(attemptId), taskId, declaration.key, declaration.kind);
  return rows.find(row => {
    const declared = (parseJson(row.payload_json, {}).artifacts || []).find(item => item.key === declaration.key);
    return !declared?.path || path.resolve(declared.path) === path.resolve(declaration.path);
  }) || null;
}

function publishedExternalAttemptResource(db, taskId, attemptId, declaration, relativePath) {
  const artifact = publishedExternalAttemptArtifact(db, taskId, attemptId, declaration);
  if (!artifact) return null;
  const root = parseJson(artifact.view_json, {}).containmentRoot
    || externalArtifactResourceRoot(db, taskId, attemptId, declaration);
  const sourcePath = path.resolve(path.dirname(path.resolve(declaration.path)), relativePath);
  if (!pathContains(root, sourcePath)) return null;
  const key = path.relative(root, sourcePath).split(path.sep).join('/');
  const resource = db.prepare(`SELECT id,file_name FROM skill_report_artifact_resources
    WHERE task_id=? AND report_id=? AND artifact_id=? AND resource_key=?`)
    .get(taskId, artifact.report_id, artifact.id, key);
  return resource ? {
    redirectUrl: rowToSkillReportArtifact(artifact).url + '/resources/' + resource.id,
    formatHint: path.extname(resource.file_name),
  } : null;
}

async function openExternalAttemptArtifactFile(taskId, attemptId, artifactKey, options = {}) {
  const db = ensureStorage();
  const normalizedTaskId = safeId(taskId);
  const declaration = externalArtifactDeclaration(db, normalizedTaskId, attemptId, artifactKey);
  if (!declaration) return null;
  const published = publishedExternalAttemptArtifact(db, normalizedTaskId, attemptId, declaration);
  if (published) return { redirectUrl: rowToSkillReportArtifact(published).url };
  const mediaType = ['pytest-html', 'failure-analysis-html'].includes(declaration.kind)
    ? 'text/html; charset=utf-8'
    : declaration.kind === 'failure-analysis-markdown' ? 'text/markdown; charset=utf-8' : '';
  if (!mediaType) return null;
  let opened;
  try {
    opened = await openRegularFileForRead(declaration.path, {
      label: 'Registered background artifact',
      missingCode: 'REGISTERED_ARTIFACT_MISSING',
      signal: options.signal,
    });
    const openedPath = await fs.promises.realpath(`/proc/self/fd/${opened.handle.fd}`);
    if (openedPath !== path.resolve(declaration.path)) {
      throw statusError('Registered background artifact must not use symbolic links', 409);
    }
    if (opened.bytes > MAX_SKILL_REPORT_ARTIFACT_BYTES) {
      throw statusError(`Registered artifact exceeds ${MAX_SKILL_REPORT_ARTIFACT_BYTES} bytes`, 413);
    }
    if (declaration.kind === 'pytest-html') {
      const snapshot = await readExternalArtifactSnapshot(opened);
      // A terminal process does not mean report post-processing/archival is done.
      // Preview remains available; the archive still requires a complete document.
      assertPytestHtmlDocument(snapshot, 'Registered pytest HTML report');
      await opened.handle.close();
      opened = null;
      const sourcePath = path.resolve(declaration.path);
      let preview = snapshot;
      try {
        const containmentRoot = externalArtifactResourceRoot(
          db,
          normalizedTaskId,
          attemptId,
          declaration,
        );
        const selfContained = await selfContainedPytestHtml(
          snapshot,
          sourcePath,
          containmentRoot,
          { includeLogs: false },
        );
        preview = externalArtifactPreviewHtml(
          selfContained.content,
          taskId,
          attemptId,
          artifactKey,
        );
      } catch {
        // The report stays viewable while an optional local dependency is still being written.
      }
      return {
        content: preview,
        bytes: preview.length,
        fileName: pytestArtifactDisplayFileName(declaration.path),
        mediaType,
      };
    }
    return {
      fileHandle: opened.handle,
      bytes: opened.bytes,
      fileName: path.basename(declaration.path),
      mediaType,
      kind: declaration.kind,
    };
  } catch (error) {
    try { await opened?.handle.close(); } catch {}
    if (error?.code === 'REGISTERED_ARTIFACT_MISSING' || error?.code === 'ENOENT') {
      // Publication and cleanup can finish while the source open is in flight.
      const archived = publishedExternalAttemptArtifact(db, normalizedTaskId, attemptId, declaration);
      return archived ? { redirectUrl: rowToSkillReportArtifact(archived).url } : null;
    }
    if (error?.code === 'ARCHIVE_READ_ABORTED') {
      error.statusCode = 499;
      error.expected = true;
    }
    const retries = Number(options.previewRetries || 0);
    const changed = Number(error.statusCode) === 409 || error.code === 'ARCHIVE_FILE_CHANGED';
    if (changed && retries < 3 && !options.signal?.aborted) {
      await new Promise(resolve => setTimeout(resolve, 50));
      return openExternalAttemptArtifactFile(taskId, attemptId, artifactKey, { ...options, previewRetries: retries + 1 });
    }
    if (error.code === 'ARCHIVE_FILE_CHANGED') error.statusCode = 409;
    throw error;
  }
}

async function openExternalAttemptArtifactResourceFile(taskId, attemptId, artifactKey, resourcePath, options = {}) {
  const db = ensureStorage();
  const normalizedTaskId = safeId(taskId);
  const declaration = externalArtifactDeclaration(db, normalizedTaskId, attemptId, artifactKey);
  if (!declaration || declaration.kind !== 'pytest-html') return null;
  let relativePath;
  try {
    relativePath = decodeLocalArtifactReference(resourcePath, 'Registered background artifact resource');
  } catch (error) {
    error.statusCode = 404;
    throw error;
  }
  const published = publishedExternalAttemptResource(db, normalizedTaskId, attemptId, declaration, relativePath);
  if (published) return published;
  const root = externalArtifactResourceRoot(db, normalizedTaskId, attemptId, declaration);
  const sourcePath = path.resolve(path.dirname(path.resolve(declaration.path)), relativePath);
  if (!pathContains(root, sourcePath)) return null;
  let opened;
  try {
    opened = await openRegularFileForRead(sourcePath, {
      label: 'Registered background artifact resource',
      missingCode: 'REGISTERED_ARTIFACT_RESOURCE_MISSING',
      signal: options.signal,
    });
    const openedPath = await fs.promises.realpath(`/proc/self/fd/${opened.handle.fd}`);
    const sourceRoot = await fs.promises.realpath(root);
    if (!pathContains(sourceRoot, openedPath) || openedPath !== sourcePath) {
      throw statusError('Registered background artifact resource must not use symbolic links', 409);
    }
  } catch (error) {
    try { await opened?.handle.close(); } catch {}
    if (error?.code === 'REGISTERED_ARTIFACT_RESOURCE_MISSING' || error?.code === 'ENOENT') {
      return publishedExternalAttemptResource(db, normalizedTaskId, attemptId, declaration, relativePath);
    }
    throw error;
  }
  if (opened.bytes > MAX_SKILL_REPORT_ARTIFACT_BYTES) {
    await opened.handle.close();
    throw statusError(`Registered artifact resource exceeds ${MAX_SKILL_REPORT_ARTIFACT_BYTES} bytes`, 413);
  }
  return {
    fileHandle: opened.handle,
    bytes: opened.bytes,
    fileName: path.basename(sourcePath),
    mediaType: externalArtifactMediaType(sourcePath),
    resourcePath: relativePath,
  };
}

async function getExternalAttemptLogFile(taskId, attemptId) {
  const opened = await openExternalAttemptLogFile(taskId, attemptId);
  if (!opened) return '';
  try {
    return opened.filePath;
  } finally {
    await opened.fileHandle.close();
  }
}

function listScheduledJobs(taskId, options = {}) {
  const db = ensureStorage();
  const statuses = String(options.status || '').split(',').map((item) => item.trim()).filter(Boolean);
  const statusSql = statuses.length ? ` AND status IN (${statuses.map(() => '?').join(',')})` : '';
  const jobs = db.prepare(`
    SELECT * FROM scheduled_jobs WHERE task_id=?${statusSql}
    ORDER BY due_at DESC, sequence DESC LIMIT ? OFFSET ?
  `).all(
    safeId(taskId), ...statuses, boundedLimit(options.limit, 100), boundedOffset(options.offset),
  ).map(rowToScheduledJob);
  const externalAttemptIds = unique(jobs.map((job) => job.externalAttemptId).filter(Boolean));
  if (!externalAttemptIds.length) return jobs;
  const attempts = db.prepare(`
    SELECT * FROM external_attempts
    WHERE task_id=? AND id IN (${externalAttemptIds.map(() => '?').join(',')})
  `).all(safeId(taskId), ...externalAttemptIds).map(rowToExternalAttempt);
  const skillsByAttempt = new Map(
    enrichExternalAttemptSkills(db, attempts).map((attempt) => [attempt.id, attempt.skills]),
  );
  return jobs.map((job) => ({ ...job, skills: skillsByAttempt.get(job.externalAttemptId) || [] }));
}

function registerExternalAttempt(data, context = {}) {
  const db = ensureStorage();
  const taskId = safeId(data.taskId || process.env.CODEX_TASK_ID);
  let registered;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    assertTaskMediaCleanupIdle(db, task);
    if (task.status === 'completed') throw statusError('Completed sessions cannot track background work', 409);
    if (task.cancel_requested || ['stopping', 'stopped'].includes(task.status)) {
      throw statusError('Stopped sessions cannot register new background work', 409);
    }
    const originTurnId = String(data.turnId || process.env.CODEX_TASK_TURN_ID || '');
    const originAttemptId = String(data.attemptId || process.env.CODEX_TASK_ATTEMPT_ID || '');
    const originTurn = originTurnId
      ? db.prepare('SELECT * FROM turns WHERE id=? AND task_id=?').get(originTurnId, taskId)
      : null;
    if (originTurnId && !originTurn) {
      throw statusError('The background execution turn does not belong to this task', 409);
    }
    const originAttempt = originAttemptId
      ? db.prepare('SELECT * FROM attempts WHERE id=? AND task_id=?').get(originAttemptId, taskId)
      : null;
    if (originAttemptId && !originAttempt) {
      throw statusError('The background execution attempt does not belong to this task', 409);
    }
    if (originTurn && originAttempt && originAttempt.turn_id !== originTurn.id) {
      throw statusError('The background execution attempt does not belong to the supplied turn', 409);
    }
    const hasExplicitWorkingDirectory = data.workingDirectory != null
      && String(data.workingDirectory).trim() !== '';
    const requestedWorkingDirectory = String(
      hasExplicitWorkingDirectory ? data.workingDirectory : (task.working_dir || '.'),
    );
    let workingDirectory;
    try {
      workingDirectory = resolvedRegularDirectory(
        requestedWorkingDirectory,
        'External execution working directory',
      );
    } catch (error) {
      // Preserve the registration contract for launchers that create their
      // checkout immediately after registration. Existing directories still
      // go through realpath and symlink checks above.
      if (error.statusCode !== 409 || !/does not exist$/.test(error.message)) throw error;
      workingDirectory = path.resolve(requestedWorkingDirectory);
    }
    // External runners may use an independent business checkout. Keep that
    // existing API contract while preventing tracked evidence from pointing
    // into the platform's own storage tree.
    const artifactsSupplied = data.artifacts != null;
    const sourceExecutionId = String(data.sourceCommandExecutionId || '');
    const sourceExecution = sourceExecutionId
      ? db.prepare('SELECT * FROM command_executions WHERE id=?').get(sourceExecutionId)
      : null;
    if (sourceExecutionId && (!sourceExecution || sourceExecution.task_id !== taskId
      || (originTurnId && sourceExecution.turn_id !== originTurnId)
      || (originAttemptId && sourceExecution.attempt_id !== originAttemptId))) {
      throw statusError('The source command execution does not belong to this background attempt', 409);
    }
    const skillInvocationId = String(
      data.skillInvocationId || process.env.CODEX_SKILL_INVOCATION_ID || '',
    );
    const skillInvocation = skillInvocationId
      ? db.prepare('SELECT * FROM skill_invocations WHERE id=?').get(skillInvocationId)
      : null;
    if (skillInvocationId && (!skillInvocation || skillInvocation.task_id !== taskId
      || (originTurnId && skillInvocation.turn_id !== originTurnId)
      || (originAttemptId && skillInvocation.attempt_id !== originAttemptId))) {
      throw statusError('The Skill invocation does not belong to this background attempt', 409);
    }
    const producerInvocationId = String(data.producerInvocationId || '');
    const producerInvocation = producerInvocationId
      ? db.prepare('SELECT * FROM skill_invocations WHERE id=?').get(producerInvocationId) : null;
    if (producerInvocationId && (!producerInvocation || producerInvocation.task_id !== taskId
      || originTurnId && producerInvocation.turn_id !== originTurnId
      || originAttemptId && producerInvocation.attempt_id !== originAttemptId)) {
      throw statusError('The producer invocation does not belong to this background attempt', 409);
    }
    const stepRun = resolveExternalStepRun(
      db,
      taskId,
      data,
      originTurnId,
      originAttemptId,
    );
    const assertMatchingStepRun = (row) => {
      if (stepRun && row && row.step_run_id !== stepRun.id) {
        throw statusError('Background execution evidence is already bound to a different Run', 409);
      }
    };
    const requestedLogPath = normalizeTrackedPath(data.logPath, 'logPath', workingDirectory);
    const logInsideWorkingDirectory = pathContains(workingDirectory, requestedLogPath);
    if (hasExplicitWorkingDirectory && !logInsideWorkingDirectory) {
      throw statusError('logPath must remain inside the declared working directory', 400);
    }
    const evidenceWorkingDirectory = logInsideWorkingDirectory
      ? workingDirectory
      : path.dirname(requestedLogPath);
    const logPath = assertExternalTrackedPathSafe(requestedLogPath, 'logPath');
    taskFileCleanup.assertPathsAvailable(db, [workingDirectory, logPath, data.donePath, data.statePath, data.metaPath,
      ...(Array.isArray(data.artifacts) ? data.artifacts : []).map(artifact => artifact.path)]);
    const artifactDeclarations = normalizeExternalArtifactDeclarations(
      data.artifacts,
      evidenceWorkingDirectory,
    );
    assertExternalArtifactPathsUnclaimed(db, taskId, artifactDeclarations);
    const basePath = logPath.endsWith('.log') ? logPath.slice(0, -4) : logPath;
    const label = String(data.label || path.basename(basePath) || 'background execution').slice(0, 300);
    if (sourceExecutionId) {
      const existing = db.prepare('SELECT * FROM external_attempts WHERE source_command_execution_id=?').get(sourceExecutionId);
      if (existing) {
        assertMatchingStepRun(existing);
        if (artifactsSupplied) assertMatchingExternalArtifacts(existing, artifactDeclarations);
        bindExternalSource(db, existing, sourceExecution, producerInvocation, skillInvocation);
        registered = enrichExternalFollowUp(db, existing, data.followUpPrompt);
        return;
      }
    }
    const previousRunAttempt = stepRun ? db.prepare(`
      SELECT chain_key FROM external_attempts WHERE step_run_id=?
      ORDER BY created_at DESC, generation DESC LIMIT 1
    `).get(stepRun.id) : null;
    const requestedChainKey = String(data.chainKey || '');
    if (previousRunAttempt && requestedChainKey
      && requestedChainKey !== previousRunAttempt.chain_key) {
      throw statusError('A Run cannot switch to a different background execution chain', 409);
    }
    const chainKey = requestedChainKey
      || previousRunAttempt?.chain_key
      || hashContent(`${label}\0${logPath}`).slice(0, 32);
    const existingChainOwner = db.prepare(`
      SELECT step_run_id FROM external_attempts
      WHERE task_id=? AND chain_key=?
      ORDER BY generation DESC, created_at DESC LIMIT 1
    `).get(taskId, chainKey);
    if (existingChainOwner
      && (existingChainOwner.step_run_id || null) !== (stepRun?.id || null)) {
      throw statusError('A background execution chain cannot belong to different Runs', 409);
    }
    const pid = Number.isInteger(Number(data.pid)) && Number(data.pid) >= 2 ? Number(data.pid) : null;
    const donePath = assertExternalTrackedPathSafe(
      normalizeTrackedPathInside(data.donePath || `${basePath}.done`, 'donePath', evidenceWorkingDirectory),
      'donePath',
    );
    const statePath = assertExternalTrackedPathSafe(
      normalizeTrackedPathInside(data.statePath || `${basePath}.state`, 'statePath', evidenceWorkingDirectory),
      'statePath',
    );
    const metaPath = assertExternalTrackedPathSafe(
      normalizeTrackedPathInside(data.metaPath || `${basePath}.meta`, 'metaPath', evidenceWorkingDirectory),
      'metaPath',
    );
    const matchingEvidence = db.prepare(`
      SELECT * FROM external_attempts
      WHERE task_id=? AND log_path=? AND done_path=? AND state_path=? AND meta_path=?
        AND pid IS ?
      ORDER BY generation DESC LIMIT 1
    `).get(taskId, logPath, donePath, statePath, metaPath, pid);
    if (matchingEvidence && matchingEvidence.status !== 'running') {
      assertMatchingStepRun(matchingEvidence);
      const sameOrigin = originAttemptId && matchingEvidence.origin_attempt_id === originAttemptId;
      const originStartedAt = Date.parse(originAttempt?.started_at || '');
      const evidenceTimes = [donePath, statePath, metaPath].map((filePath) => {
        try {
          const stat = fs.lstatSync(filePath);
          return stat.isFile() && !stat.isSymbolicLink() ? stat.mtimeMs : NaN;
        } catch {
          return NaN;
        }
      }).filter(Number.isFinite);
      const evidencePredatesOrigin = Number.isFinite(originStartedAt)
        && evidenceTimes.length > 0
        && Math.max(...evidenceTimes) < originStartedAt;
      if (sameOrigin || evidencePredatesOrigin) {
        if (artifactsSupplied) assertMatchingExternalArtifacts(matchingEvidence, artifactDeclarations);
        bindExternalSource(db, matchingEvidence, sourceExecution, producerInvocation, skillInvocation);
        registered = enrichExternalFollowUp(db, matchingEvidence, data.followUpPrompt);
        return;
      }
    }
    const matchingActive = db.prepare(`
      SELECT * FROM external_attempts
      WHERE task_id=? AND log_path=? AND status='running'
      ORDER BY generation DESC LIMIT 1
    `).get(taskId, logPath);
    assertMatchingStepRun(matchingActive);
    const sameOrigin = matchingActive && originAttemptId
      && matchingActive.origin_attempt_id === originAttemptId;
    const sameSource = matchingActive && sourceExecutionId
      && matchingActive.source_command_execution_id === sourceExecutionId;
    if (matchingActive && sameOrigin && sourceExecutionId
      && matchingActive.source_command_execution_id
      && !sameSource) {
      throw statusError('An active background generation is already linked to a different launch command', 409);
    }
    if (matchingActive && (sameOrigin || sameSource || (!originAttemptId && !sourceExecutionId))) {
      if (artifactsSupplied) assertMatchingExternalArtifacts(matchingActive, artifactDeclarations);
      if (sourceExecutionId && !matchingActive.source_command_execution_id) {
        const sourceStartedAt = String(sourceExecution?.started_at || '');
        const currentStartedAtMs = Date.parse(matchingActive.started_at);
        const sourceStartedAtMs = Date.parse(sourceStartedAt);
        const refinedStartedAt = Number.isFinite(sourceStartedAtMs)
          && (!Number.isFinite(currentStartedAtMs) || sourceStartedAtMs > currentStartedAtMs)
          ? sourceStartedAt
          : matchingActive.started_at;
        db.prepare(`
          UPDATE external_attempts
          SET source_command_execution_id=?, started_at=?, updated_at=? WHERE id=?
        `).run(sourceExecutionId, refinedStartedAt, nowIso(), matchingActive.id);
        matchingActive.source_command_execution_id = sourceExecutionId;
        matchingActive.started_at = refinedStartedAt;
      }
      if (skillInvocationId && !matchingActive.skill_invocation_id) {
        db.prepare(`
          UPDATE external_attempts SET skill_invocation_id=?, updated_at=? WHERE id=?
        `).run(skillInvocationId, nowIso(), matchingActive.id);
        matchingActive.skill_invocation_id = skillInvocationId;
      }
      bindExternalSource(db, matchingActive, sourceExecution, producerInvocation, skillInvocation);
      registered = enrichExternalFollowUp(db, matchingActive, data.followUpPrompt);
      return;
    }
    const activeStepRunAttempt = stepRun ? db.prepare(`
      SELECT id FROM external_attempts WHERE step_run_id=? AND status='running' LIMIT 1
    `).get(stepRun.id) : null;
    if (activeStepRunAttempt) {
      throw statusError('This Run already has an active background generation', 409);
    }
    const matchingActiveChain = db.prepare(`
      SELECT * FROM external_attempts
      WHERE task_id=? AND chain_key=? AND status='running'
      ORDER BY generation DESC LIMIT 1
    `).get(taskId, chainKey);
    assertMatchingStepRun(matchingActiveChain);
    if (matchingActive || matchingActiveChain) {
      throw statusError('An active background generation already owns this evidence path or chain', 409);
    }
    const generation = Number(db.prepare(`
      SELECT COALESCE(MAX(generation), 0) + 1 AS value
      FROM external_attempts WHERE task_id=? AND chain_key=?
    `).get(taskId, chainKey).value);
    const now = nowIso();
    const processIdentity = pid ? inspectProcess(pid) : null;
    const trackedProcessIdentity = processIdentity
      && processIdentity.processGroupId === pid
      && processIdentity.sessionId === pid
      ? processIdentity
      : null;
    let suppliedStartedAt = '';
    if (data.startedAt != null && String(data.startedAt).trim()) {
      const parsedStartedAt = Date.parse(String(data.startedAt));
      if (!Number.isFinite(parsedStartedAt)) throw statusError('startedAt must be a valid timestamp', 400);
      suppliedStartedAt = new Date(parsedStartedAt).toISOString();
    }
    const startedAt = String(sourceExecution?.started_at || originAttempt?.started_at || suppliedStartedAt || now);
    const id = eventId('external');
    const attempt = {
      id,
      sessionId: taskId,
      originTurnId,
      originAttemptId,
      chainKey,
      generation,
      label,
      pid,
      pidStartTicks: trackedProcessIdentity?.startTicks || '',
      processGroupId: trackedProcessIdentity?.processGroupId ?? null,
      logPath,
      donePath,
      statePath,
      metaPath,
      artifactDeclarations,
      checkIntervalSeconds: boundedExternalCheckSeconds(data.checkIntervalSeconds),
      followUpPrompt: String(data.followUpPrompt || '').slice(0, 16000),
    };
    db.prepare(`
      UPDATE scheduled_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL,
        last_error='Replaced by a newer background generation', finished_at=?, updated_at=?
      WHERE task_id=? AND external_attempt_id IN (
        SELECT id FROM external_attempts WHERE task_id=? AND chain_key=? AND generation<?
      ) AND status IN ('pending','leased')
    `).run(now, now, taskId, taskId, chainKey, generation);
    db.prepare(`
      INSERT INTO external_attempts(
        id, task_id, step_run_id, origin_turn_id, origin_attempt_id, source_command_execution_id,
        skill_invocation_id, producer_invocation_id,
        chain_key, generation, label, status, pid, pid_start_ticks, process_group_id,
        log_path, done_path, state_path,
        meta_path, artifact_declarations_json, check_interval_seconds, follow_up_prompt,
        started_at, created_at, updated_at, source_audit_json, execution_command
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, taskId, stepRun?.id || null,
      originTurnId || null, originAttemptId || null, sourceExecutionId || null,
      skillInvocationId || null, producerInvocationId || null,
      chainKey, generation, label, attempt.pid, attempt.pidStartTicks, attempt.processGroupId,
      logPath, attempt.donePath, attempt.statePath,
      attempt.metaPath, JSON.stringify(attempt.artifactDeclarations),
      attempt.checkIntervalSeconds, attempt.followUpPrompt,
      startedAt, now, now, JSON.stringify(launchSourceAudit(sourceExecution, producerInvocation)), backgroundCommandEvidence(logPath).command,
    );
    refreshStepRunStatus(db, stepRun?.id);
    registered = rowToExternalAttempt(db.prepare('SELECT * FROM external_attempts WHERE id=?').get(id));
    const dueAt = data.dueAt || new Date(Date.now()
      + (boundedExternalCheckSeconds(data.checkAfterSeconds, attempt.checkIntervalSeconds) * 1000)).toISOString();
    insertScheduledJob(db, registered, dueAt);
    insertSessionWorklog(db, taskId, {
      turnId: originTurnId || null,
      kind: 'external.attempt.registered',
      message: `Registered background execution ${label}`,
      payload: {
        externalAttemptId: id, stepRunId: stepRun?.id || '', generation, pid: attempt.pid, logPath,
        donePath: attempt.donePath, statePath: attempt.statePath, metaPath: attempt.metaPath,
        artifactDeclarations: attempt.artifactDeclarations,
        checkIntervalSeconds: attempt.checkIntervalSeconds,
      },
      actor: context.actor || 'codex-runtime', requestId: context.requestId || '',
    });
  }).immediate();
  if (registered?.pidStartTicks && registered?.processGroupId === registered?.pid) {
    const cgroup = placeExternalAttemptInTaskCgroup({
      taskId,
      identity: { pid: registered.pid, startTicks: registered.pidStartTicks, processGroupId: registered.processGroupId },
    });
    if (cgroup.attached) {
      db.prepare(`
        UPDATE external_attempts SET cgroup_path=?, cgroup_inode=?, updated_at=?
        WHERE id=? AND status='running'
      `).run(cgroup.path, cgroup.inode, nowIso(), registered.id);
      registered = rowToExternalAttempt(db.prepare('SELECT * FROM external_attempts WHERE id=?').get(registered.id));
    }
  }
  if (registered?.stepRunId) {
    const run = db.prepare(`
      SELECT run.*, step.step_key, step.label AS step_label
      FROM step_runs run JOIN task_steps step ON step.id=run.step_id
      WHERE run.id=?
    `).get(registered.stepRunId);
    if (run) {
      registered = {
        ...registered,
        stepId: run.step_id,
        stepKey: run.step_key,
        stepLabel: run.step_label,
        runKey: run.run_key,
        runKind: run.run_kind,
        runNumber: Number(run.run_number),
      };
    }
  }
  return enrichExternalAttemptSkills(db, [registered])[0];
}

function detachedLaunchFields(value) {
  const fields = {};
  const pattern = /^\s*(PID|LOG|DONE|CMD|PIDFILE|STATE|META)\s*[:=]\s*(.+?)\s*$/gim;
  let match;
  while ((match = pattern.exec(String(value || '')))) {
    fields[match[1].toLowerCase()] = match[2].trim().replace(/^(["'`])(.*)\1$/, '$2');
  }
  return fields;
}

function concreteDetachedLaunchFields(value, workingDirectory) {
  const fields = detachedLaunchFields(value);
  const pid = Number(fields.pid);
  if (!Number.isSafeInteger(pid) || pid < 2 || !fields.log) return null;
  if (['log', 'done', 'state', 'meta'].some((key) => /[<>]/.test(String(fields[key] || '')))) return null;
  try {
    const logPath = normalizeTrackedPath(fields.log, 'logPath', workingDirectory);
    const stat = fs.lstatSync(logPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return { ...fields, pid, logPath };
  } catch {
    return null;
  }
}

function repairPlaceholderExternalAttemptDetections(dbOverride = null) {
  const db = dbOverride || ensureStorage();
  const candidates = db.prepare(`
    SELECT e.*, c.output AS source_output
    FROM external_attempts e
    JOIN command_executions c ON c.id=e.source_command_execution_id
    WHERE e.source_command_execution_id IS NOT NULL
      AND e.archived_log_sha256='' AND e.archived_log_bytes IS NULL AND e.archived_at=''
  `).all().filter((row) => {
    const fields = detachedLaunchFields(row.source_output);
    const placeholdersMatch = fields.log?.toUpperCase() === '<LOG>'
      && fields.done?.toUpperCase() === '<DONE>'
      && fields.state?.toUpperCase() === '<STATE>'
      && fields.meta?.toUpperCase() === '<META>';
    const storedPathsMatch = path.basename(row.log_path).toUpperCase() === '<LOG>'
      && path.basename(row.done_path).toUpperCase() === '<DONE>'
      && path.basename(row.state_path).toUpperCase() === '<STATE>'
      && path.basename(row.meta_path).toUpperCase() === '<META>';
    const evidenceMissing = [row.log_path, row.done_path, row.state_path, row.meta_path, row.archived_log_path]
      .every((filePath) => !filePath || !fileExists(filePath));
    return placeholdersMatch && storedPathsMatch && evidenceMissing && Number(fields.pid) === Number(row.pid);
  });
  if (!candidates.length) return 0;

  let removed = 0;
  db.transaction(() => {
    for (const row of candidates) {
      const changed = db.prepare(`
        DELETE FROM external_attempts
        WHERE id=? AND source_command_execution_id=?
          AND archived_log_sha256='' AND archived_log_bytes IS NULL AND archived_at=''
      `).run(row.id, row.source_command_execution_id);
      if (!changed.changes) continue;
      insertSessionWorklog(db, row.task_id, {
        turnId: row.origin_turn_id || null,
        kind: 'external.attempt.false_positive.removed',
        level: 'warn',
        message: `${row.label || row.id}: removed a background task created from documentation placeholders`,
        payload: {
          externalAttemptId: row.id,
          commandExecutionId: row.source_command_execution_id,
          reason: 'placeholder_launch_output',
        },
        actor: 'system',
      });
      removed += 1;
    }
  }).immediate();
  return removed;
}

function detectExternalAttemptsForTurn(taskId, turnId, attemptId) {
  const db = ensureStorage();
  const rows = db.prepare(`
    SELECT * FROM command_executions
    WHERE task_id=? AND turn_id=? AND attempt_id=?
    ORDER BY started_at, id
  `).all(safeId(taskId), String(turnId), String(attemptId));
  const detected = [];
  for (const row of rows) {
    const declaredSkillIds = parseDeclaredSkillIds(row.command);
    if (!declaredSkillIds.includes('run-in-background')) continue;
    const fields = concreteDetachedLaunchFields(
      row.output,
      row.working_directory || row.configured_working_directory,
    );
    if (!fields) continue;
    const stress = /stress|frequency|momo/i.test(`${row.command}\n${row.output}`);
    const interval = stress ? 1800 : DEFAULT_EXTERNAL_CHECK_SECONDS;
    const followUpPrompt = stress && declaredSkillIds.includes('converter-test')
      ? 'This is a converter stress follow-up. Apply converter-test status rules and, when available, use rtsc-stress-report for the interval since the previous check. Save the report outcome in this task worklog.'
      : (declaredSkillIds.includes('converter-test')
        ? 'Apply converter-test result collection rules. On terminal failure, collect the failed cases and use analyze-failures when it is available.'
        : 'Apply the governing background business Skill when collecting this result.');
    const existing = db.prepare(`
      SELECT * FROM external_attempts
      WHERE task_id=? AND log_path=? AND done_path=? AND state_path=? AND meta_path=?
        AND pid IS ? AND step_run_id IS NOT NULL
      ORDER BY generation DESC LIMIT 1
    `).get(
      taskId,
      fields.logPath,
      fields.done,
      fields.state,
      fields.meta,
      fields.pid,
    );
    if (!existing) {
      appendSessionWorklog(taskId, {
        turnId,
        kind: 'external.attempt.registration_missing',
        level: 'error',
        message: 'Detached execution was not explicitly registered with a Step Run',
        payload: { commandExecutionId: row.id, logPath: fields.logPath },
      });
      continue;
    }
    try {
      detected.push(registerExternalAttempt({
        taskId,
        turnId,
        attemptId,
        sourceCommandExecutionId: row.id,
        stepRunId: existing.step_run_id,
        workingDirectory: row.working_directory || row.configured_working_directory,
        pid: fields.pid,
        logPath: fields.logPath,
        donePath: fields.done,
        statePath: fields.state,
        metaPath: fields.meta,
        label: path.basename(String(fields.log)).replace(/\.log$/i, ''),
        checkAfterSeconds: interval,
        checkIntervalSeconds: interval,
        followUpPrompt,
      }));
    } catch (error) {
      appendSessionWorklog(taskId, {
        turnId,
        kind: 'external.attempt.detection_failed',
        level: 'warn',
        message: `Could not register detached execution output: ${error.message}`,
        payload: { commandExecutionId: row.id },
      });
    }
  }
  return detected;
}

function readSmallTrackedArtifact(filePath, maxBytes = 65536) {
  const preview = readTrackedArtifactPreview(filePath, maxBytes);
  if (!preview || preview.size > maxBytes) return { content: '', mtimeMs: null };
  return { content: preview.content.toString('utf8'), mtimeMs: preview.mtimeMs };
}

function readTrackedArtifactPreview(filePath, maxBytes = 65536) {
  if (!filePath) return null;
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (fs.realpathSync(`/proc/self/fd/${fd}`) !== path.resolve(filePath)) {
      return null;
    }
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, maxBytes));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = fs.readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
      if (count === 0) break;
      bytesRead += count;
    }
    return { content: buffer.subarray(0, bytesRead), size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseTrackedMeta(content) {
  const text = String(content || '').trim();
  if (!text) return {};
  const json = parseJson(text, null);
  if (json && typeof json === 'object' && !Array.isArray(json)) return json;
  const result = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z][A-Za-z0-9_]*)=(.*)$/);
    if (match) result[match[1]] = match[2];
  }
  return result;
}

function artifactIsFresh(artifact, startedAtMs) {
  if (!artifact.content) return false;
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(artifact.mtimeMs)) return true;
  return artifact.mtimeMs >= startedAtMs - 1000;
}

function processIsAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) < 2) return null;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM' ? true : false;
  }
}

function externalAttemptRuntimeActivity(attempt) {
  const cgroup = attempt.cgroupPath && attempt.cgroupInode
    ? inspectVerifiedTaskCgroup({
      taskId: attempt.sessionId,
      cgroupPath: attempt.cgroupPath,
      cgroupInode: attempt.cgroupInode,
    })
    : null;
  const identity = Number.isInteger(Number(attempt.pid))
    && Number(attempt.pid) >= 2
    && /^\d+$/.test(String(attempt.pidStartTicks || ''))
    && Number(attempt.processGroupId) === Number(attempt.pid)
    ? {
      pid: Number(attempt.pid),
      startTicks: String(attempt.pidStartTicks),
      processGroupId: Number(attempt.processGroupId),
    }
    : null;
  const processGroupActive = identity ? processGroupStillBelongsTo(identity) : false;
  return {
    active: Boolean(cgroup?.active || processGroupActive),
    cgroupVerified: Boolean(cgroup?.verified),
    cgroupProcesses: Number(cgroup?.processes || 0),
    cgroupThreads: Number(cgroup?.threads || 0),
    processGroupActive,
  };
}

function inspectExternalAttempt(attempt) {
  let doneArtifact = { content: '', mtimeMs: null };
  let stateArtifact = { content: '', mtimeMs: null };
  let metaArtifact = { content: '', mtimeMs: null };
  try { doneArtifact = readSmallTrackedArtifact(attempt.donePath, 4096); } catch {}
  try { stateArtifact = readSmallTrackedArtifact(attempt.statePath, 4096); } catch {}
  try { metaArtifact = readSmallTrackedArtifact(attempt.metaPath); } catch {}
  const startedAtMs = Date.parse(attempt.startedAt || attempt.createdAt);
  const staleArtifacts = [];
  const freshDone = artifactIsFresh(doneArtifact, startedAtMs);
  const freshState = artifactIsFresh(stateArtifact, startedAtMs);
  const freshMeta = artifactIsFresh(metaArtifact, startedAtMs);
  if (doneArtifact.content && !freshDone) staleArtifacts.push('done');
  if (stateArtifact.content && !freshState) staleArtifacts.push('state');
  if (metaArtifact.content && !freshMeta) staleArtifacts.push('meta');
  const done = freshDone ? doneArtifact.content.trim() : '';
  const state = freshState ? stateArtifact.content.trim().toLowerCase() : '';
  let meta = {};
  if (freshMeta) meta = parseTrackedMeta(metaArtifact.content);
  const doneCode = done.match(/-?\d+/)?.[0];
  const metaCode = [meta.exit_code, meta.exitCode, meta.returncode].find((value) => Number.isInteger(Number(value)));
  const exitCode = doneCode == null ? (metaCode == null ? null : Number(metaCode)) : Number(doneCode);
  const terminalState = /^(finished|completed|failed|cancelled|stopped|done)$/.test(state)
    || Boolean(meta.finished_at || meta.finishedAt || meta.ended_at || meta.endedAt);
  const alive = processIsAlive(attempt.pid);
  const runtime = externalAttemptRuntimeActivity(attempt);
  const ageMs = Date.now() - new Date(attempt.startedAt || attempt.createdAt).getTime();
  const staleSuffix = staleArtifacts.length ? ` stale_ignored=${staleArtifacts.join(',')}` : '';
  if ((exitCode != null || terminalState) && runtime.active) {
    return {
      status: 'running', terminal: false, exitCode, state, meta, pidAlive: alive,
      runtimeActive: true, runtime,
      terminalEvidencePending: true,
      ignoredStaleArtifacts: staleArtifacts,
      observation: `state=${state || 'unknown'} exit=${exitCode ?? 'unknown'} runtime=running${staleSuffix}`,
    };
  }
  if (exitCode != null || terminalState) {
    const status = exitCode === 0 ? 'succeeded' : 'failed';
    return {
      status, terminal: true, exitCode, state, meta, pidAlive: alive,
      runtimeActive: false, runtime,
      ignoredStaleArtifacts: staleArtifacts,
      observation: `state=${state || 'unknown'} exit=${exitCode ?? 'unknown'}${staleSuffix}`,
    };
  }
  if (runtime.active) {
    return {
      status: 'running', terminal: false, exitCode: null, state, meta, pidAlive: alive,
      runtimeActive: true, runtime,
      ignoredStaleArtifacts: staleArtifacts,
      observation: `state=${state || 'unknown'} runtime=running${staleSuffix}`,
    };
  }
  if (alive === false && ageMs > 60000) {
    return {
      status: 'lost', terminal: true, exitCode: null, state, meta, pidAlive: false,
      runtimeActive: false, runtime,
      ignoredStaleArtifacts: staleArtifacts,
      observation: `state=${state || 'unknown'} pid=not-running${staleSuffix}`,
    };
  }
  return {
    status: 'running', terminal: false, exitCode: null, state, meta, pidAlive: alive,
    runtimeActive: false, runtime,
    ignoredStaleArtifacts: staleArtifacts,
    observation: `state=${state || 'unknown'} pid=${alive === true ? 'running' : 'unverified'}${staleSuffix}`,
  };
}

function terminalReportObservedAt(observation) {
  const candidate = observation.meta?.ended_at || observation.meta?.endedAt
    || observation.meta?.finished_at || observation.meta?.finishedAt || nowIso();
  const timestamp = Date.parse(candidate);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : nowIso();
}

function terminalReconciliationSourceReport(db, attempt) {
  if (!attempt.stepRunId) return null;
  const rows = db.prepare(`
    SELECT * FROM skill_reports WHERE task_id=? AND step_run_id=?
    ORDER BY published_at DESC, sequence DESC
  `).all(attempt.sessionId, attempt.stepRunId);
  return rows.find((row) => {
    const payload = parseJson(row.payload_json, {});
    return payload.executionEvidence?.externalAttemptId === attempt.id;
  }) || null;
}

function publishTerminalReconciliationReport(attempt, observation) {
  const db = ensureStorage();
  const source = terminalReconciliationSourceReport(db, attempt);
  if (!source) return null;
  const payload = parseJson(source.payload_json, {});
  if (!['pending', 'running'].includes(payload.status)) return null;
  const observedAt = terminalReportObservedAt(observation);
  const status = observation.status === 'succeeded' ? 'succeeded' : 'failed';
  const exitCode = observation.exitCode == null ? null : Number(observation.exitCode);
  const summary = exitCode == null
    ? `Background execution reached ${status}; detailed business result collection is pending.`
    : `Background execution reached ${status} with exit code ${exitCode}; detailed business result collection is pending.`;
  const reconciliationSection = {
    id: 'platform-reconciliation',
    title: 'Platform reconciliation',
    kind: 'fields',
    priority: 'primary',
    sensitivity: 'normal',
    defaultExpanded: true,
    fields: [
      { label: 'Execution', value: status, format: 'status', tone: status === 'succeeded' ? 'success' : 'danger' },
      { label: 'Exit code', value: exitCode ?? 'unknown', format: 'code', tone: status === 'succeeded' ? 'success' : 'danger' },
      { label: 'Source', value: 'DONE/STATE/META terminal reconciliation', format: 'text', tone: 'neutral' },
    ],
  };
  try {
    const report = publishSkillReport(attempt.sessionId, {
      ...payload,
      status,
      summary,
      observedAt,
      primaryExecution: payload.primaryExecution ? {
        ...payload.primaryExecution,
        status,
        exitCode,
        finishedAt: observedAt,
      } : null,
      artifacts: payload.artifacts || [],
      sections: [
        reconciliationSection,
        ...(payload.sections || []).filter((section) => section.id !== reconciliationSection.id),
      ].slice(0, 16),
    }, { turnId: source.turn_id || '', attemptId: source.attempt_id || '' });
    appendSessionWorklog(attempt.sessionId, {
      turnId: source.turn_id || null,
      kind: 'skill.report.terminal_reconciled',
      level: status === 'succeeded' ? 'info' : 'warn',
      message: `Published terminal reconciliation report for ${attempt.label || attempt.id}`,
      actor: 'platform',
      payload: {
        reportId: report.id,
        reportKey: report.reportKey,
        externalAttemptId: attempt.id,
        status,
        exitCode,
      },
    });
    return report;
  } catch (error) {
    appendSessionWorklog(attempt.sessionId, {
      turnId: source.turn_id || null,
      kind: 'skill.report.terminal_reconciliation_failed',
      level: 'warn',
      message: `Could not publish terminal reconciliation report: ${String(error.message || error)}`,
      actor: 'platform',
      payload: { externalAttemptId: attempt.id },
    });
    return null;
  }
}

function reconcileExternalAttempts(taskId, options = {}) {
  const db = ensureStorage();
  const attempts = listExternalAttempts(taskId, { status: 'running', limit: MAX_QUERY_LIMIT });
  const preserveTerminalSchedule = Boolean(options.preserveTerminalSchedule);
  const results = [];
  for (const attempt of attempts) {
    const observation = inspectExternalAttempt(attempt);
    const currentRow = db.prepare('SELECT * FROM external_attempts WHERE id=?').get(attempt.id);
    const start = externalSourceAudit(db, currentRow).start;
    const sourceSnapshot = observation.terminal && start
      ? captureTaskExecutionSource(db, attempt.sessionId, observation.meta?.work_dir || observation.meta?.working_directory
        || observation.meta?.workingDirectory || start.root) : null;
    db.transaction(() => {
      const current = db.prepare("SELECT * FROM external_attempts WHERE id=? AND status='running'").get(attempt.id);
      if (!current) return;
      const now = nowIso();
      if (observation.terminal) {
        db.prepare(`
          UPDATE external_attempts SET status=?, last_observation=?, result_json=?,
            last_checked_at=?, finished_at=?, updated_at=?, source_audit_json=? WHERE id=? AND status='running'
        `).run(
          observation.status, observation.observation, JSON.stringify(observation),
          now, now, now, JSON.stringify(externalSourceAudit(db, { ...current, status: observation.status }, sourceSnapshot)), attempt.id,
        );
        refreshStepRunStatus(db, current.step_run_id);
        if (preserveTerminalSchedule) {
          const futureSchedule = db.prepare(`
            SELECT 1 FROM scheduled_jobs
            WHERE external_attempt_id=? AND generation=?
              AND status IN ('pending','leased') LIMIT 1
          `).get(attempt.id, attempt.generation);
          if (futureSchedule) {
            db.prepare(`
              UPDATE scheduled_jobs SET due_at=?, last_error='', updated_at=?
              WHERE external_attempt_id=? AND generation=? AND status='pending'
            `).run(now, now, attempt.id, attempt.generation);
          } else {
            // A dispatched check is the current in-flight Turn, not a future
            // collection opportunity. Preserve one pending terminal follow-up.
            insertScheduledJob(db, { ...attempt, ...rowToExternalAttempt(current) }, now);
          }
        } else {
          db.prepare(`
            UPDATE scheduled_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL,
              last_error='Background execution reached a terminal state', finished_at=?, updated_at=?
            WHERE external_attempt_id=? AND generation=? AND status IN ('pending','leased')
          `).run(now, now, attempt.id, attempt.generation);
        }
        insertSessionWorklog(db, attempt.sessionId, {
          kind: `external.attempt.${observation.status}`,
          level: observation.status === 'succeeded' ? 'info' : 'warn',
          message: `${attempt.label || attempt.id}: ${observation.observation}`,
          payload: { externalAttemptId: attempt.id, generation: attempt.generation, ...observation },
        });
      } else {
        db.prepare(`
          UPDATE external_attempts SET last_observation=?, result_json=?,
            last_checked_at=?, updated_at=? WHERE id=? AND status='running'
        `).run(observation.observation, JSON.stringify(observation), now, now, attempt.id);
        const hasNext = db.prepare(`
          SELECT 1 FROM scheduled_jobs
          WHERE external_attempt_id=? AND generation=? AND status IN ('pending','leased') LIMIT 1
        `).get(attempt.id, attempt.generation);
        if (!hasNext) insertScheduledJob(db, { ...attempt, ...rowToExternalAttempt(current) });
        insertSessionWorklog(db, attempt.sessionId, {
          kind: 'external.attempt.observed',
          message: `${attempt.label || attempt.id}: ${observation.observation}`,
          payload: { externalAttemptId: attempt.id, generation: attempt.generation, ...observation },
        });
      }
    }).immediate();
    results.push({ id: attempt.id, ...observation });
  }
  for (const result of results.filter((entry) => entry.terminal)) {
    const attempt = getExternalAttempt(taskId, result.id);
    if (attempt) publishTerminalReconciliationReport(attempt, result);
  }
  return results;
}

function reconcileRunningExternalAttempts() {
  const db = ensureStorage();
  const terminalTaskIds = new Set();
  const rows = db.prepare(`
    SELECT * FROM external_attempts WHERE status='running' ORDER BY task_id, created_at
  `).all();
  for (const row of rows) {
    if (inspectExternalAttempt(rowToExternalAttempt(row)).terminal) terminalTaskIds.add(row.task_id);
  }
  const results = [];
  for (const taskId of terminalTaskIds) {
    results.push(...reconcileExternalAttempts(taskId, { preserveTerminalSchedule: true }));
  }
  return results;
}

function externalArchiveRetryDelayMs(attemptCount) {
  const exponent = Math.min(18, Math.max(0, Number(attemptCount || 1) - 1));
  return Math.min(EXTERNAL_ARCHIVE_MAX_RETRY_MS, 5000 * (2 ** exponent));
}

function recordExternalArchiveIntegrityFailure(db, row, error, observed = null, actor = 'archive-worker') {
  let recorded = false;
  db.transaction(() => {
    const current = db.prepare(`
      SELECT * FROM external_attempts WHERE id=? AND archive_status='archived'
    `).get(row.id);
    if (!current || current.archived_log_sha256 !== row.archived_log_sha256) return;
    const now = nowIso();
    const message = String(error?.message || error || 'Managed archive integrity check failed').slice(0, 4000);
    db.prepare(`
      UPDATE external_attempts
      SET archive_status='failed', archive_error=?, archive_next_retry_at=?,
        archive_lease_owner='', archive_lease_expires_at='',
        archive_verify_status='failed', archive_verify_error=?,
        archive_verify_lease_owner='', archive_verify_lease_expires_at='', updated_at=?
      WHERE id=? AND archive_status='archived' AND archived_log_sha256=?
    `).run(message, now, message, now, row.id, row.archived_log_sha256);
    insertSessionWorklog(db, row.task_id, {
      turnId: row.origin_turn_id || null,
      kind: 'external.log_archive.integrity_failed',
      level: 'error',
      message: `${row.label || row.id}: preserved background log integrity check failed`,
      payload: {
        externalAttemptId: row.id,
        errorCode: String(error?.code || 'ARCHIVE_INTEGRITY_FAILED'),
        expectedBytes: row.archived_log_bytes == null ? null : Number(row.archived_log_bytes),
        expectedSha256: row.archived_log_sha256,
        observedBytes: observed?.bytes ?? null,
        observedSha256: observed?.sha256 || '',
      },
      actor,
    });
    recorded = true;
  }).immediate();
  return recorded;
}

async function quarantineManagedArchive(taskId, attemptId, destinationPath) {
  const directory = sessionExternalAttemptOutputDir(taskId);
  const quarantineDirectory = path.join(directory, '.quarantine');
  ensureManagedDirectory(quarantineDirectory, {
    label: 'External attempt archive quarantine directory',
  });
  const stat = fs.lstatSync(destinationPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    const error = new Error('Unsafe managed archive cannot be quarantined automatically');
    error.code = 'ARCHIVE_UNSAFE_FILE';
    throw error;
  }
  const stamp = nowIso().replace(/[^0-9]/g, '').slice(0, 17);
  const quarantinePath = path.join(
    quarantineDirectory,
    `${safeId(attemptId)}.${stamp}.${crypto.randomUUID()}.corrupt.log`,
  );
  await fs.promises.rename(destinationPath, quarantinePath);
  await fsyncDirectory(directory);
  await fsyncDirectory(quarantineDirectory);
  return quarantinePath;
}

async function prepareExternalArchiveRepair(row, destinationPath, sourcePath = row.log_path) {
  const expectedSha256 = String(row.archived_log_sha256 || '');
  if (!expectedSha256) return { repaired: false, quarantinedPath: '' };
  let destinationDigest = null;
  try {
    destinationDigest = await digestRegularFile(destinationPath);
    if (destinationDigest.bytes === Number(row.archived_log_bytes)
      && destinationDigest.sha256 === expectedSha256) {
      return { repaired: false, quarantinedPath: '', existingValid: true };
    }
  } catch (error) {
    if (error.code !== 'ARCHIVE_FILE_MISSING') throw error;
  }

  const sourceDigest = await digestRegularFile(sourcePath, {
    label: 'Tracked log',
    missingCode: 'ARCHIVE_SOURCE_MISSING',
  });
  if (sourceDigest.bytes !== Number(row.archived_log_bytes)
    || sourceDigest.sha256 !== expectedSha256) {
    const error = new Error('Tracked log no longer matches the preserved archive record');
    error.code = 'ARCHIVE_REPAIR_SOURCE_MISMATCH';
    throw error;
  }
  const quarantinedPath = destinationDigest
    ? await quarantineManagedArchive(row.task_id, row.id, destinationPath)
    : '';
  return { repaired: true, quarantinedPath, existingValid: false };
}

async function resolveExternalArchiveSource(db, row) {
  if (pathEntryExists(row.log_path) || row.pid == null) {
    return {
      sourcePath: row.log_path,
      sourceExternalAttemptId: '',
      expectedBytes: null,
      expectedSha256: '',
    };
  }

  const sibling = db.prepare(`
    SELECT * FROM external_attempts
    WHERE task_id=? AND id<>? AND pid=?
      AND done_path=? AND state_path=? AND meta_path=?
      AND archive_status='archived' AND archive_verify_status='verified'
    ORDER BY archive_verified_at DESC, archived_at DESC, updated_at DESC, id DESC
    LIMIT 1
  `).get(
    row.task_id, row.id, row.pid,
    row.done_path, row.state_path, row.meta_path,
  );
  if (!sibling) {
    return {
      sourcePath: row.log_path,
      sourceExternalAttemptId: '',
      expectedBytes: null,
      expectedSha256: '',
    };
  }

  const expectedPath = externalAttemptArchiveFile(sibling.task_id, sibling.id);
  if (path.resolve(sibling.archived_log_path) !== path.resolve(expectedPath)) {
    const error = new Error('Verified sibling archive path does not match its task ownership');
    error.code = 'ARCHIVE_SIBLING_PATH_MISMATCH';
    throw error;
  }
  const observed = await digestRegularFile(expectedPath, {
    label: 'Verified sibling archive',
    missingCode: 'ARCHIVE_SIBLING_MISSING',
  });
  if (observed.bytes !== Number(sibling.archived_log_bytes)
    || observed.sha256 !== sibling.archived_log_sha256) {
    const error = new Error('Verified sibling archive size or SHA-256 does not match its record');
    error.code = 'ARCHIVE_SIBLING_DIGEST_MISMATCH';
    throw error;
  }
  return {
    sourcePath: expectedPath,
    sourceExternalAttemptId: sibling.id,
    expectedBytes: observed.bytes,
    expectedSha256: observed.sha256,
  };
}

function claimExternalAttemptArchives(workerId, limit = 1, options = {}) {
  const normalizedWorkerId = String(workerId || '').trim();
  if (!normalizedWorkerId) throw statusError('Archive worker id is required', 400);
  const taskId = options.taskId ? safeId(options.taskId) : '';
  const db = ensureStorage();
  return db.transaction(() => {
    if (platformMaintenanceFromDatabase(db)) return [];
    const now = nowIso();
    const rows = db.prepare(`
      SELECT * FROM external_attempts
      WHERE status IN ('succeeded','failed','lost','cancelled')
        AND (?='' OR task_id=?)
        AND (
          (archive_status IN ('pending','failed')
            AND (archive_next_retry_at='' OR archive_next_retry_at<=?))
          OR (archive_status='failed' AND archive_error='Tracked log does not exist'
            AND pid IS NOT NULL AND EXISTS (
              SELECT 1 FROM external_attempts AS sibling
              WHERE sibling.task_id=external_attempts.task_id
                AND sibling.id<>external_attempts.id AND sibling.pid=external_attempts.pid
                AND sibling.done_path=external_attempts.done_path
                AND sibling.state_path=external_attempts.state_path
                AND sibling.meta_path=external_attempts.meta_path
                AND sibling.archive_status='archived'
                AND sibling.archive_verify_status='verified'
            ))
          OR (archive_status='archiving'
            AND (archive_lease_expires_at='' OR archive_lease_expires_at<=?))
        )
      ORDER BY
        CASE archive_status WHEN 'pending' THEN 0 WHEN 'archiving' THEN 1 ELSE 2 END,
        COALESCE(NULLIF(finished_at, ''), updated_at), id
      LIMIT ?
    `).all(taskId, taskId, now, now, Math.min(EXTERNAL_ARCHIVE_MAX_CLAIM, boundedLimit(limit, 1)));
    const leaseExpiresAt = new Date(Date.now() + EXTERNAL_ARCHIVE_LEASE_MS).toISOString();
    const claimed = [];
    for (const row of rows) {
      const archivedLogPath = externalAttemptArchiveFile(row.task_id, row.id);
      const changed = db.prepare(`
        UPDATE external_attempts
        SET archive_status='archiving', archived_log_path=?, archive_error='',
          archive_attempt_count=archive_attempt_count+1, archive_lease_owner=?,
          archive_lease_expires_at=?, updated_at=?
        WHERE id=? AND status IN ('succeeded','failed','lost','cancelled')
          AND (
            (archive_status IN ('pending','failed')
              AND (archive_next_retry_at='' OR archive_next_retry_at<=?))
            OR (archive_status='failed' AND archive_error='Tracked log does not exist'
              AND pid IS NOT NULL AND EXISTS (
                SELECT 1 FROM external_attempts AS sibling
                WHERE sibling.task_id=external_attempts.task_id
                  AND sibling.id<>external_attempts.id AND sibling.pid=external_attempts.pid
                  AND sibling.done_path=external_attempts.done_path
                  AND sibling.state_path=external_attempts.state_path
                  AND sibling.meta_path=external_attempts.meta_path
                  AND sibling.archive_status='archived'
                  AND sibling.archive_verify_status='verified'
              ))
            OR (archive_status='archiving'
              AND (archive_lease_expires_at='' OR archive_lease_expires_at<=?))
          )
      `).run(archivedLogPath, normalizedWorkerId, leaseExpiresAt, now, row.id, now, now);
      if (changed.changes) {
        claimed.push(rowToExternalAttempt(db.prepare('SELECT * FROM external_attempts WHERE id=?').get(row.id)));
      }
    }
    return claimed;
  }).immediate();
}

function renewExternalArchiveLease(attemptId, workerId) {
  const changed = ensureStorage().prepare(`
    UPDATE external_attempts SET archive_lease_expires_at=?, updated_at=?
    WHERE id=? AND archive_status='archiving' AND archive_lease_owner=?
  `).run(
    new Date(Date.now() + EXTERNAL_ARCHIVE_LEASE_MS).toISOString(),
    nowIso(), String(attemptId), String(workerId),
  );
  if (changed.changes !== 1) {
    const error = new Error('External attempt archive lease was lost');
    error.code = 'ARCHIVE_LEASE_LOST';
    throw error;
  }
}

function prepareExternalAttemptArchiveStorage(taskId, attemptId) {
  ensureSessionStorage(taskId);
  const directory = sessionExternalAttemptOutputDir(taskId);
  ensureManagedDirectory(directory, {
    label: 'External attempt output directory',
  });
  const prefix = `.${path.basename(externalAttemptArchiveFile(taskId, attemptId))}.`;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith('.tmp')) continue;
    const temporaryPath = path.join(directory, entry.name);
    const stat = fs.lstatSync(temporaryPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      const error = new Error('Unsafe stale external archive temporary file');
      error.code = 'ARCHIVE_UNSAFE_FILE';
      throw error;
    }
    fs.unlinkSync(temporaryPath);
  }
  return externalAttemptArchiveFile(taskId, attemptId);
}

async function processExternalAttemptArchive(attemptId, workerId, options = {}) {
  const db = ensureStorage();
  const normalizedAttemptId = String(attemptId || '');
  const normalizedWorkerId = String(workerId || '');
  const row = db.prepare(`
    SELECT * FROM external_attempts
    WHERE id=? AND archive_status='archiving' AND archive_lease_owner=?
  `).get(normalizedAttemptId, normalizedWorkerId);
  if (!row) return { ok: false, lostLease: true, attemptId: normalizedAttemptId };

  let destinationPath = externalAttemptArchiveFile(row.task_id, row.id);
  try {
    destinationPath = prepareExternalAttemptArchiveStorage(row.task_id, row.id);
    const archiveSource = await resolveExternalArchiveSource(db, row);
    const repair = await prepareExternalArchiveRepair(row, destinationPath, archiveSource.sourcePath);
    const archived = await archiveFileAtomically({
      sourcePath: archiveSource.sourcePath,
      destinationPath,
      faultInjector: options.faultInjector,
      onProgress: () => renewExternalArchiveLease(row.id, normalizedWorkerId),
    });
    if (archiveSource.sourceExternalAttemptId
      && (archived.bytes !== archiveSource.expectedBytes
        || archived.sha256 !== archiveSource.expectedSha256)) {
      await quarantineManagedArchive(row.task_id, row.id, destinationPath);
      const error = new Error('Copied sibling archive no longer matches its verified record');
      error.code = 'ARCHIVE_SIBLING_CHANGED';
      throw error;
    }
    let recorded = false;
    db.transaction(() => {
      const now = nowIso();
      const verifyNextAt = new Date(Date.now() + EXTERNAL_ARCHIVE_VERIFY_INTERVAL_MS).toISOString();
      const changed = db.prepare(`
        UPDATE external_attempts
        SET archive_status='archived', archived_log_path=?, archived_log_bytes=?,
          archived_log_sha256=?, archived_at=?, archive_error='', archive_next_retry_at='',
          archive_lease_owner='', archive_lease_expires_at='',
          archive_verify_status='verified', archive_verify_error='',
          archive_verified_at=?, archive_verify_next_at=?,
          archive_verify_lease_owner='', archive_verify_lease_expires_at='', updated_at=?
        WHERE id=? AND archive_status='archiving' AND archive_lease_owner=?
      `).run(
        destinationPath, archived.bytes, archived.sha256, now, now, verifyNextAt, now,
        row.id, normalizedWorkerId,
      );
      if (!changed.changes) return;
      const completeEvidence = ['succeeded', 'failed'].includes(row.status);
      insertSessionWorklog(db, row.task_id, {
        turnId: row.origin_turn_id || null,
        kind: repair.repaired ? 'external.log_archive.repaired' : 'external.log_archive.completed',
        message: repair.repaired
          ? `${row.label || row.id}: repaired the preserved background log from matching source evidence`
          : `${row.label || row.id}: preserved the ${completeEvidence ? 'complete' : 'terminal snapshot of the'} background log`,
        payload: {
          externalAttemptId: row.id,
          archivedLogPath: destinationPath,
          bytes: archived.bytes,
          sha256: archived.sha256,
          recoveredExisting: archived.recoveredExisting,
          evidenceKind: completeEvidence ? 'complete' : 'terminal_snapshot',
          repaired: repair.repaired,
          quarantinedPath: repair.quarantinedPath,
          sourceExternalAttemptId: archiveSource.sourceExternalAttemptId || null,
        },
        actor: 'archive-worker',
      });
      recorded = true;
    }).immediate();
    return {
      ok: recorded,
      lostLease: !recorded,
      attemptId: row.id,
      path: destinationPath,
      repaired: repair.repaired,
      quarantinedPath: repair.quarantinedPath,
      sourceExternalAttemptId: archiveSource.sourceExternalAttemptId || '',
      ...archived,
    };
  } catch (error) {
    const message = String(error?.message || error).slice(0, 4000);
    let recorded = false;
    db.transaction(() => {
      const current = db.prepare(`
        SELECT * FROM external_attempts
        WHERE id=? AND archive_status='archiving' AND archive_lease_owner=?
      `).get(row.id, normalizedWorkerId);
      if (!current) return;
      const now = nowIso();
      const nextRetryAt = new Date(Date.now()
        + externalArchiveRetryDelayMs(current.archive_attempt_count)).toISOString();
      db.prepare(`
        UPDATE external_attempts
        SET archive_status='failed', archive_error=?, archive_next_retry_at=?,
          archive_lease_owner='', archive_lease_expires_at='', updated_at=?
        WHERE id=? AND archive_status='archiving' AND archive_lease_owner=?
      `).run(message, nextRetryAt, now, row.id, normalizedWorkerId);
      insertSessionWorklog(db, row.task_id, {
        turnId: row.origin_turn_id || null,
        kind: 'external.log_archive.failed',
        level: 'warn',
        message: `${row.label || row.id}: background log preservation failed: ${message}`,
        payload: {
          externalAttemptId: row.id,
          errorCode: String(error?.code || 'ARCHIVE_FAILED'),
          archiveAttemptCount: Number(current.archive_attempt_count || 0),
          nextRetryAt,
        },
        actor: 'archive-worker',
      });
      recorded = true;
    }).immediate();
    return {
      ok: false,
      lostLease: !recorded,
      attemptId: row.id,
      error: message,
      errorCode: String(error?.code || 'ARCHIVE_FAILED'),
    };
  }
}

function claimExternalArchiveVerifications(workerId, limit = 1, options = {}) {
  const normalizedWorkerId = String(workerId || '').trim();
  if (!normalizedWorkerId) throw statusError('Archive verification worker id is required', 400);
  const taskId = options.taskId ? safeId(options.taskId) : '';
  const db = ensureStorage();
  return db.transaction(() => {
    if (platformMaintenanceFromDatabase(db)) return [];
    const now = nowIso();
    const rows = db.prepare(`
      SELECT * FROM external_attempts
      WHERE archive_status='archived' AND (?='' OR task_id=?)
        AND (
          (archive_verify_status IN ('pending','verified','failed')
            AND (archive_verify_next_at='' OR archive_verify_next_at<=?))
          OR (archive_verify_status='verifying'
            AND (archive_verify_lease_expires_at='' OR archive_verify_lease_expires_at<=?))
        )
      ORDER BY COALESCE(NULLIF(archive_verify_next_at, ''), NULLIF(archive_verified_at, ''), archived_at), id
      LIMIT ?
    `).all(taskId, taskId, now, now, Math.min(EXTERNAL_ARCHIVE_MAX_CLAIM, boundedLimit(limit, 1)));
    const leaseExpiresAt = new Date(Date.now() + EXTERNAL_ARCHIVE_VERIFY_LEASE_MS).toISOString();
    const claimed = [];
    for (const row of rows) {
      const changed = db.prepare(`
        UPDATE external_attempts
        SET archive_verify_status='verifying', archive_verify_error='',
          archive_verify_count=archive_verify_count+1, archive_verify_lease_owner=?,
          archive_verify_lease_expires_at=?, updated_at=?
        WHERE id=? AND archive_status='archived'
          AND (
            (archive_verify_status IN ('pending','verified','failed')
              AND (archive_verify_next_at='' OR archive_verify_next_at<=?))
            OR (archive_verify_status='verifying'
              AND (archive_verify_lease_expires_at='' OR archive_verify_lease_expires_at<=?))
          )
      `).run(normalizedWorkerId, leaseExpiresAt, now, row.id, now, now);
      if (changed.changes) {
        claimed.push(rowToExternalAttempt(db.prepare('SELECT * FROM external_attempts WHERE id=?').get(row.id)));
      }
    }
    return claimed;
  }).immediate();
}

function renewExternalArchiveVerificationLease(attemptId, workerId) {
  const changed = ensureStorage().prepare(`
    UPDATE external_attempts SET archive_verify_lease_expires_at=?, updated_at=?
    WHERE id=? AND archive_status='archived'
      AND archive_verify_status='verifying' AND archive_verify_lease_owner=?
  `).run(
    new Date(Date.now() + EXTERNAL_ARCHIVE_VERIFY_LEASE_MS).toISOString(),
    nowIso(), String(attemptId), String(workerId),
  );
  if (changed.changes !== 1) {
    const error = new Error('External archive verification lease was lost');
    error.code = 'ARCHIVE_VERIFY_LEASE_LOST';
    throw error;
  }
}

async function processExternalArchiveVerification(attemptId, workerId, options = {}) {
  const db = ensureStorage();
  const normalizedAttemptId = String(attemptId || '');
  const normalizedWorkerId = String(workerId || '');
  const row = db.prepare(`
    SELECT * FROM external_attempts
    WHERE id=? AND archive_status='archived'
      AND archive_verify_status='verifying' AND archive_verify_lease_owner=?
  `).get(normalizedAttemptId, normalizedWorkerId);
  if (!row) return { ok: false, lostLease: true, attemptId: normalizedAttemptId };
  let observed = null;
  try {
    const expectedPath = externalAttemptArchiveFile(row.task_id, row.id);
    if (path.resolve(row.archived_log_path) !== path.resolve(expectedPath)) {
      const error = new Error('Managed archive path does not match its task ownership');
      error.code = 'ARCHIVE_PATH_MISMATCH';
      throw error;
    }
    observed = await digestRegularFile(expectedPath);
    await options.faultInjector?.('after_digest');
    renewExternalArchiveVerificationLease(row.id, normalizedWorkerId);
    if (observed.bytes !== Number(row.archived_log_bytes)
      || observed.sha256 !== row.archived_log_sha256) {
      const error = new Error('Managed archive size or SHA-256 does not match its record');
      error.code = 'ARCHIVE_DIGEST_MISMATCH';
      throw error;
    }
    let recorded = false;
    db.transaction(() => {
      const current = db.prepare(`
        SELECT * FROM external_attempts
        WHERE id=? AND archive_status='archived'
          AND archive_verify_status='verifying' AND archive_verify_lease_owner=?
      `).get(row.id, normalizedWorkerId);
      if (!current) return;
      const now = nowIso();
      const nextAt = new Date(Date.now() + EXTERNAL_ARCHIVE_VERIFY_INTERVAL_MS).toISOString();
      db.prepare(`
        UPDATE external_attempts
        SET archive_verify_status='verified', archive_verify_error='', archive_verified_at=?,
          archive_verify_next_at=?, archive_verify_lease_owner='',
          archive_verify_lease_expires_at='', updated_at=?
        WHERE id=? AND archive_status='archived'
          AND archive_verify_status='verifying' AND archive_verify_lease_owner=?
      `).run(now, nextAt, now, row.id, normalizedWorkerId);
      if (Number(current.archive_verify_count || 0) === 1) {
        insertSessionWorklog(db, row.task_id, {
          turnId: row.origin_turn_id || null,
          kind: 'external.log_archive.verified',
          message: `${row.label || row.id}: verified the preserved background log`,
          payload: {
            externalAttemptId: row.id,
            bytes: observed.bytes,
            sha256: observed.sha256,
            nextVerificationAt: nextAt,
          },
          actor: 'archive-worker',
        });
      }
      recorded = true;
    }).immediate();
    return { ok: recorded, lostLease: !recorded, attemptId: row.id, ...observed };
  } catch (error) {
    if (error?.code === 'ARCHIVE_VERIFY_LEASE_LOST') {
      return {
        ok: false,
        lostLease: true,
        attemptId: row.id,
        error: String(error.message || error),
        errorCode: error.code,
      };
    }
    const recorded = recordExternalArchiveIntegrityFailure(db, row, error, observed, 'archive-worker');
    return {
      ok: false,
      lostLease: !recorded,
      attemptId: row.id,
      error: String(error?.message || error),
      errorCode: String(error?.code || 'ARCHIVE_INTEGRITY_FAILED'),
    };
  }
}

function externalArchiveIntegrityStatus() {
  const db = ensureStorage();
  const terminal = "status IN ('succeeded','failed','lost','cancelled')";
  const count = (condition) => Number(db.prepare(`
    SELECT COUNT(*) AS count FROM external_attempts WHERE ${terminal} AND ${condition}
  `).get().count);
  const latestFailure = db.prepare(`
    SELECT task_id, id, archive_error, archive_verify_error, updated_at
    FROM external_attempts
    WHERE ${terminal} AND (archive_status='failed' OR archive_verify_status='failed')
    ORDER BY updated_at DESC, id DESC LIMIT 1
  `).get();
  const lastVerified = db.prepare(`
    SELECT MAX(archive_verified_at) AS value FROM external_attempts
    WHERE archive_status='archived' AND archive_verify_status='verified'
  `).get().value || '';
  const status = {
    total: count('1=1'),
    archived: count("archive_status='archived'"),
    pending: count("archive_status='pending'"),
    archiving: count("archive_status='archiving'"),
    failed: count("archive_status='failed'"),
    verifying: count("archive_verify_status='verifying'"),
    verificationFailed: count("archive_verify_status='failed'"),
    failures: count("archive_status='failed' OR archive_verify_status='failed'"),
    lastVerifiedAt: lastVerified,
    latestFailure: latestFailure ? {
      sessionId: latestFailure.task_id,
      attemptId: latestFailure.id,
      error: latestFailure.archive_verify_error || latestFailure.archive_error || '',
      updatedAt: latestFailure.updated_at,
    } : null,
  };
  return { ...status, ok: status.failures === 0 };
}

function trackingCounts(db, taskId) {
  return {
    external: Number(db.prepare("SELECT COUNT(*) AS count FROM external_attempts WHERE task_id=? AND status='running'").get(taskId).count),
    scheduled: Number(db.prepare(`
      SELECT COUNT(*) AS count FROM scheduled_jobs
      WHERE task_id=? AND status IN ('pending','leased','dispatched')
    `).get(taskId).count),
  };
}

function rowToCommandExecution(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.task_id,
    turnId: row.turn_id,
    attemptId: row.attempt_id,
    runtimeItemId: row.runtime_item_id,
    turnSequence: Number(row.turn_sequence || 0),
    turnInput: row.turn_input || '',
    command: row.command,
    workingDirectory: row.working_directory,
    configuredWorkingDirectory: row.configured_working_directory,
    workingDirectoryReported: Boolean(row.working_directory),
    output: row.output,
    attemptNo: Number(row.attempt_no || 0),
    exitCode: row.exit_code,
    status: row.status,
    ...(row.source_audit_json && row.source_audit_json !== '{}' ? { sourceAudit: parseJson(row.source_audit_json, {}) } : {}),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    rawEvent: parseJson(row.raw_event_json, {}),
  };
}

function parseDeclaredSkillIds(command) {
  let candidate = String(command || '').trim();
  const launcher = candidate.match(/^(?:[^\s"']*\/)?(?:ba)?sh\s+-lc\s+/);
  if (launcher) candidate = candidate.slice(launcher[0].length).trimStart();
  const match = candidate.match(/^["']?(?:[^\s"']*\/)?codex-skill-use\s+((?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}\s+)+)--(?:\s|["']|$)/);
  if (!match) return [];
  return unique(match[1].trim().split(/\s+/));
}

function rowToCommandSkillAttribution(row) {
  return {
    id: row.id,
    sequence: Number(row.sequence),
    sessionId: row.task_id,
    commandExecutionId: row.command_execution_id,
    skillId: row.skill_id,
    version: Number(row.skill_version),
    contentHash: row.skill_content_hash,
    action: row.action,
    source: row.source,
    reason: row.reason,
    actor: row.actor,
    ts: row.ts,
  };
}

function taskSnapshotSkillMap(db, taskId) {
  const rows = db.prepare(`
    SELECT e.* FROM tasks t
    JOIN skill_snapshot_entries e ON e.snapshot_id=t.skill_snapshot_id
    WHERE t.id=? ORDER BY e.skill_id
  `).all(taskId);
  return new Map(rows.map((row) => [row.skill_id, row]));
}

function insertCommandSkillAttribution(db, data) {
  db.prepare(`
    INSERT INTO command_skill_attributions
      (id, task_id, command_execution_id, skill_id, skill_version, skill_content_hash,
       action, source, reason, actor, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventId('skill-attribution'), data.taskId, data.commandExecutionId, data.skillId,
    data.version, data.contentHash, data.action, data.source, data.reason || '',
    data.actor, data.ts || nowIso(),
  );
}

function ensureRuntimeSkillAttributions(db, execution) {
  const declaredSkillIds = parseDeclaredSkillIds(execution.command);
  if (!declaredSkillIds.length) return;
  const existing = db.prepare(`
    SELECT skill_id, source FROM command_skill_attributions
    WHERE command_execution_id=? ORDER BY sequence
  `).all(execution.id);
  if (existing.some((row) => row.source === 'operator')) return;
  const runtimeSkillIds = new Set(existing.map((row) => row.skill_id));
  const availableSkills = taskSnapshotSkillMap(db, execution.sessionId);
  for (const skillId of declaredSkillIds) {
    if (runtimeSkillIds.has(skillId)) continue;
    const skill = availableSkills.get(skillId);
    if (!skill) continue;
    insertCommandSkillAttribution(db, {
      taskId: execution.sessionId,
      commandExecutionId: execution.id,
      skillId,
      version: Number(skill.version),
      contentHash: skill.content_hash,
      action: 'linked',
      source: 'runtime',
      reason: 'Declared by codex-skill-use',
      actor: 'codex-runtime',
      ts: execution.startedAt || nowIso(),
    });
  }
}

function enrichCommandExecutions(db, executions) {
  if (!executions.length) return [];
  const placeholders = executions.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT * FROM command_skill_attributions
    WHERE command_execution_id IN (${placeholders}) ORDER BY sequence
  `).all(...executions.map((execution) => execution.id));
  const historyByExecution = new Map(executions.map((execution) => [execution.id, []]));
  for (const row of rows) historyByExecution.get(row.command_execution_id)?.push(rowToCommandSkillAttribution(row));
  const availableSkills = taskSnapshotSkillMap(db, executions[0].sessionId);
  return executions.map((execution) => {
    const history = historyByExecution.get(execution.id) || [];
    const effective = new Map();
    for (const attribution of history) effective.set(attribution.skillId, attribution);
    const skills = [...effective.values()]
      .filter((attribution) => attribution.action === 'linked')
      .sort((left, right) => left.skillId.localeCompare(right.skillId));
    const declaredSkillIds = parseDeclaredSkillIds(execution.command);
    return {
      ...execution,
      declaredSkillIds,
      unresolvedSkillIds: declaredSkillIds.filter((skillId) => !availableSkills.has(skillId)),
      skills,
      skillAttributionHistory: [...history].reverse(),
    };
  });
}

function commandSourceSnapshot(db, data) {
  const item = data.event?.item;
  if (item?.type !== 'command_execution') return null;
  if (!['item.started', 'item.completed'].includes(data.event.type)) return null;
  if (data.event.recovered_from_rollout) return null;
  const existing = db.prepare('SELECT * FROM command_executions WHERE task_id=? AND turn_id=? AND attempt_id=? AND runtime_item_id=?')
    .get(safeId(data.taskId), String(data.turnId), String(data.attemptId), String(item.id || data.runtimeItemId || ''));
  if (existing?.finished_at || !existing && data.event.type !== 'item.started') return null;
  if (existing && data.event.type === 'item.started') return null;
  const cwd = item.cwd || item.working_directory || item.workingDirectory || existing?.working_directory || data.configuredWorkingDirectory;
  return captureTaskExecutionSource(db, data.taskId, cwd);
}

function invocationSourceForCommand(db, data, existing, command, finishedAt) {
  const hash = featureExecutionSource.invocationCommandHash(command);
  if (!hash || !existing?.started_at || !finishedAt) return null;
  const rows = db.prepare(`SELECT source_audit_json FROM skill_invocations
    WHERE task_id=? AND turn_id=? AND attempt_id=? AND parent_invocation_id IS NULL
      AND status<>'running' AND started_at>=? AND finished_at<=?`).all(
    safeId(data.taskId), String(data.turnId), String(data.attemptId), existing.started_at, finishedAt);
  const cwd = data.event.item.cwd || data.event.item.working_directory || data.event.item.workingDirectory
    || existing.working_directory || data.configuredWorkingDirectory;
  const matches = rows.map(row => parseJson(row.source_audit_json, {}))
    .filter(audit => audit.commandHash === hash && audit.start?.workingDirectory === cwd);
  return matches.length === 1 ? matches[0] : null;
}

function insertCommandExecution(db, data, sourceSnapshot) {
  const event = preserveValue(data.event || {});
  const item = event?.item;
  if (!item || item.type !== 'command_execution') return null;
  const runtimeItemId = String(item.id || data.runtimeItemId || eventId('runtime-item'));
  const existing = db.prepare(`
    SELECT * FROM command_executions
    WHERE task_id=? AND turn_id=? AND attempt_id=? AND runtime_item_id=?
  `).get(safeId(data.taskId), String(data.turnId), String(data.attemptId), runtimeItemId);
  const now = String(data.ts || nowIso());
  const command = item.command == null
    ? ''
    : (typeof item.command === 'string' ? item.command : JSON.stringify(item.command));
  const outputValue = item.aggregated_output ?? item.output ?? item.stdout ?? '';
  const output = typeof outputValue === 'string' ? outputValue : JSON.stringify(outputValue);
  const status = String(item.status || (event.type === 'item.completed' ? 'completed' : 'running'));
  const startedAt = String(existing?.started_at || item.started_at || (event.type === 'item.started' ? now : ''));
  const finishedAt = String(item.finished_at || (event.type === 'item.completed' ? now : existing?.finished_at || ''));
  const id = existing?.id || eventId('execution');
  let sourceAudit = parseJson(existing?.source_audit_json, {});
  if (!existing && event.type === 'item.started' && sourceSnapshot) sourceAudit = { start: sourceSnapshot };
  if (event.type === 'item.completed' && !sourceAudit.end) {
    sourceAudit = invocationSourceForCommand(db, data, existing, command || existing?.command || '', finishedAt)
      || featureExecutionSource.finishSource(sourceAudit.start, sourceSnapshot);
  }
  const reportedWorkingDirectory = [item.cwd, item.working_directory, item.workingDirectory]
    .find((value) => typeof value === 'string');
  taskFileCleanup.assertPathsAvailable(db, [reportedWorkingDirectory, data.workingDirectory]);
  db.prepare(`
    INSERT INTO command_executions
      (id, task_id, turn_id, attempt_id, runtime_item_id, command, working_directory,
       configured_working_directory, output, exit_code, status, started_at, finished_at, raw_event_json, source_audit_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, turn_id, attempt_id, runtime_item_id) DO UPDATE SET
      command=CASE
        WHEN excluded.command<>'' THEN excluded.command
        ELSE command_executions.command
      END,
      working_directory=CASE
        WHEN excluded.working_directory<>'' THEN excluded.working_directory
        ELSE command_executions.working_directory
      END,
      configured_working_directory=CASE
        WHEN excluded.configured_working_directory<>'' THEN excluded.configured_working_directory
        ELSE command_executions.configured_working_directory
      END,
      output=CASE
        WHEN excluded.output<>'' THEN excluded.output
        ELSE command_executions.output
      END,
      exit_code=COALESCE(excluded.exit_code, command_executions.exit_code),
      status=excluded.status, started_at=CASE WHEN command_executions.started_at='' THEN excluded.started_at ELSE command_executions.started_at END,
      finished_at=excluded.finished_at, raw_event_json=excluded.raw_event_json, source_audit_json=excluded.source_audit_json
  `).run(
    id,
    safeId(data.taskId),
    String(data.turnId),
    String(data.attemptId),
    runtimeItemId,
    command || existing?.command || '',
    String(reportedWorkingDirectory || ''),
    String(data.configuredWorkingDirectory || existing?.configured_working_directory || ''),
    output || existing?.output || '',
    item.exit_code ?? existing?.exit_code ?? null,
    status,
    startedAt,
    finishedAt,
    JSON.stringify(event),
    JSON.stringify(sourceAudit),
  );
  const execution = rowToCommandExecution(db.prepare(`
    SELECT ce.*, t.sequence AS turn_sequence, t.input AS turn_input, a.attempt_no
    FROM command_executions ce
    JOIN turns t ON t.id=ce.turn_id
    JOIN attempts a ON a.id=ce.attempt_id
    WHERE ce.id=?
  `).get(id));
  ensureRuntimeSkillAttributions(db, execution);
  return execution;
}

function recordCommandExecution(data) {
  const db = ensureStorage();
  const sourceSnapshot = commandSourceSnapshot(db, data);
  let execution;
  db.transaction(() => {
    execution = insertCommandExecution(db, data, sourceSnapshot);
  }).immediate();
  return execution;
}

function appendRuntimeWorklog(sessionId, event, runtimeEvent, attemptId, configuredWorkingDirectory = '') {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  const command = { taskId, turnId: event.turnId, attemptId, configuredWorkingDirectory, event: runtimeEvent, ts: event.ts };
  const sourceSnapshot = commandSourceSnapshot(db, command);
  let record;
  db.transaction(() => {
    record = insertSessionWorklog(db, taskId, event);
    if (runtimeEvent?.item?.type === 'command_execution') {
      insertCommandExecution(db, { ...command, ts: event.ts }, sourceSnapshot);
    }
  }).immediate();
  return record;
}

function rowToSkillInvocation(row) {
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.task_id,
    turnId: row.turn_id || '',
    attemptId: row.attempt_id || '',
    parentInvocationId: row.parent_invocation_id || '',
    skills: parseJson(row.skills_json, []),
    commandName: row.command_name || '',
    status: row.status,
    ...(row.source_audit_json && row.source_audit_json !== '{}' ? { sourceAudit: parseJson(row.source_audit_json, {}) } : {}),
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    signal: row.signal || '',
    startedAt: row.started_at,
    finishedAt: row.finished_at || '',
    updatedAt: row.updated_at,
  };
}

function startSkillInvocation(data) {
  const db = getDatabase();
  const taskId = safeId(data.taskId || process.env.CODEX_TASK_ID);
  const sourceSnapshot = captureTaskExecutionSource(db, taskId, data.workingDirectory || process.cwd());
  const turnId = String(data.turnId || process.env.CODEX_TASK_TURN_ID || '');
  const attemptId = String(data.attemptId || process.env.CODEX_TASK_ATTEMPT_ID || '');
  const skillIds = unique(toArray(data.skillIds).map((value) => String(value).trim()).filter(Boolean));
  if (!turnId || !attemptId) throw statusError('Skill invocation requires Task, Turn, and Attempt context', 400);
  if (!skillIds.length || skillIds.length > MAX_SKILL_FILES
    || skillIds.some((skillId) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skillId))) {
    throw statusError('Skill invocation requires valid Skill IDs', 400);
  }
  let invocation;
  db.transaction(() => {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    const turn = db.prepare('SELECT * FROM turns WHERE id=? AND task_id=?').get(turnId, taskId);
    const attempt = db.prepare('SELECT * FROM attempts WHERE id=? AND task_id=?').get(attemptId, taskId);
    if (!turn || !attempt || attempt.turn_id !== turn.id) {
      throw statusError('Skill invocation does not belong to the supplied Task, Turn, and Attempt', 409);
    }
    const availableSkills = taskSnapshotSkillMap(db, taskId);
    const missing = skillIds.filter((skillId) => !availableSkills.has(skillId));
    if (missing.length) throw statusError(`Skill not present in this task snapshot: ${missing.join(', ')}`, 400);
    const parentInvocationId = String(data.parentInvocationId || '');
    if (parentInvocationId) {
      const parent = db.prepare('SELECT task_id, turn_id, attempt_id FROM skill_invocations WHERE id=?')
        .get(parentInvocationId);
      if (!parent || parent.task_id !== taskId || parent.turn_id !== turnId || parent.attempt_id !== attemptId) {
        throw statusError('Parent Skill invocation does not belong to this Attempt', 409);
      }
    }
    const skills = skillIds.map((skillId) => {
      const skill = availableSkills.get(skillId);
      return {
        skillId,
        name: skill.name,
        origin: skill.origin,
        version: Number(skill.version),
        contentHash: skill.content_hash,
      };
    });
    const id = eventId('skill-invocation');
    const now = nowIso();
    db.prepare(`
      INSERT INTO skill_invocations(
        id, task_id, turn_id, attempt_id, parent_invocation_id, skills_json,
        command_name, status, started_at, updated_at, source_audit_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
    `).run(
      id, taskId, turnId, attemptId, parentInvocationId || null, JSON.stringify(skills),
      String(data.commandName || '').slice(0, 300), now, now, JSON.stringify(sourceSnapshot
        ? { start: sourceSnapshot, commandHash: featureExecutionSource.argumentHash(data.commandArgv) } : {}),
    );
    invocation = rowToSkillInvocation(db.prepare('SELECT * FROM skill_invocations WHERE id=?').get(id));
  }).immediate();
  return invocation;
}

function finishSkillInvocation(invocationId, data = {}) {
  const db = getDatabase();
  const id = String(invocationId || '');
  const before = db.prepare('SELECT * FROM skill_invocations WHERE id=?').get(id);
  const sourceAudit = parseJson(before?.source_audit_json, {});
  const sourceSnapshot = before?.status === 'running' && sourceAudit.start
    ? captureTaskExecutionSource(db, before.task_id, sourceAudit.start.workingDirectory) : null;
  const signal = String(data.signal || '').slice(0, 64);
  const exitCode = data.exitCode == null ? null : Number(data.exitCode);
  if (exitCode != null && !Number.isInteger(exitCode)) {
    throw statusError('Skill invocation exitCode must be an integer', 400);
  }
  let invocation;
  db.transaction(() => {
    const row = db.prepare('SELECT * FROM skill_invocations WHERE id=?').get(id);
    if (!row) throw statusError(`Skill invocation ${id} not found`, 404);
    if (row.status !== 'running') {
      invocation = rowToSkillInvocation(row);
      return;
    }
    const status = signal ? 'interrupted' : (exitCode === 0 ? 'succeeded' : 'failed');
    const now = nowIso();
    db.prepare(`
      UPDATE skill_invocations
      SET status=?, exit_code=?, signal=?, finished_at=?, updated_at=?, source_audit_json=?
      WHERE id=? AND status='running'
    `).run(status, exitCode, signal, now, now,
      JSON.stringify(sourceAudit.start ? { ...featureExecutionSource.finishSource(sourceAudit.start, sourceSnapshot), commandHash: sourceAudit.commandHash } : {}), id);
    invocation = rowToSkillInvocation(db.prepare('SELECT * FROM skill_invocations WHERE id=?').get(id));
  }).immediate();
  return invocation;
}

function listSkillInvocations(taskId, options = {}) {
  const clauses = ['task_id=?'];
  const params = [safeId(taskId)];
  if (options.turnId) {
    clauses.push('turn_id=?');
    params.push(String(options.turnId));
  }
  return ensureStorage().prepare(`
    SELECT * FROM skill_invocations
    WHERE ${clauses.join(' AND ')}
    ORDER BY started_at DESC, sequence DESC LIMIT ? OFFSET ?
  `).all(
    ...params,
    boundedLimit(options.limit, 100),
    boundedOffset(options.offset),
  ).map(rowToSkillInvocation);
}

function enrichExternalAttemptSkills(db, attempts) {
  if (!attempts.length) return attempts;
  const attemptsById = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  const skillsByAttempt = new Map(attempts.map((attempt) => [attempt.id, new Map()]));
  const addSkill = (attemptId, skill, source) => {
    const target = skillsByAttempt.get(attemptId);
    const skillId = String(skill.skillId || skill.skill_id || '');
    if (!target || !skillId || target.has(skillId)) return;
    target.set(skillId, {
      skillId,
      version: Number(skill.version ?? skill.skill_version ?? 0),
      contentHash: String(skill.contentHash || skill.content_hash || skill.skill_content_hash || ''),
      source,
    });
  };

  const invocationIds = unique(attempts.map((attempt) => attempt.skillInvocationId).filter(Boolean));
  if (invocationIds.length) {
    const rows = db.prepare(`
      SELECT * FROM skill_invocations WHERE id IN (${invocationIds.map(() => '?').join(',')})
    `).all(...invocationIds);
    const invocations = new Map(rows.map((row) => [row.id, rowToSkillInvocation(row)]));
    for (const attempt of attempts) {
      const invocation = invocations.get(attempt.skillInvocationId);
      for (const skill of invocation?.skills || []) addSkill(attempt.id, skill, 'invocation');
    }
  }

  const taskIds = unique(attempts.map((attempt) => attempt.sessionId));
  const attemptIds = [...attemptsById.keys()];
  for (const taskId of taskIds) {
    const reports = db.prepare(`
      SELECT skill_id, skill_version, skill_content_hash, payload_json
      FROM skill_reports
      WHERE task_id=?
        AND json_extract(payload_json, '$.executionEvidence.externalAttemptId')
          IN (${attemptIds.map(() => '?').join(',')})
      ORDER BY sequence DESC
    `).all(taskId, ...attemptIds);
    for (const report of reports) {
      const payload = parseJson(report.payload_json, {});
      const attemptId = String(payload.executionEvidence?.externalAttemptId || '');
      if (attemptsById.has(attemptId)) addSkill(attemptId, report, 'skill-report');
    }
  }

  const sourceExecutionIds = unique(attempts.map((attempt) => attempt.sourceCommandExecutionId).filter(Boolean));
  if (sourceExecutionIds.length) {
    const attributionRows = db.prepare(`
      SELECT * FROM command_skill_attributions
      WHERE command_execution_id IN (${sourceExecutionIds.map(() => '?').join(',')})
      ORDER BY sequence
    `).all(...sourceExecutionIds);
    const effective = new Map();
    for (const row of attributionRows) effective.set(`${row.command_execution_id}\0${row.skill_id}`, row);
    const attemptsByExecution = new Map();
    for (const attempt of attempts) {
      const values = attemptsByExecution.get(attempt.sourceCommandExecutionId) || [];
      values.push(attempt.id);
      attemptsByExecution.set(attempt.sourceCommandExecutionId, values);
    }
    for (const row of effective.values()) {
      if (row.action !== 'linked') continue;
      for (const attemptId of attemptsByExecution.get(row.command_execution_id) || []) {
        addSkill(attemptId, row, 'command');
      }
    }
  }

  return attempts.map((attempt) => ({
    ...attempt,
    skills: [...skillsByAttempt.get(attempt.id).values()]
      .sort((left, right) => left.skillId.localeCompare(right.skillId)),
  }));
}

function listCommandExecutions(taskId, options = {}) {
  const clauses = ['task_id = ?'];
  const params = [safeId(taskId)];
  if (options.turnId) {
    clauses.push('turn_id = ?');
    params.push(String(options.turnId));
  }
  if (options.executionId) {
    clauses.push('id = ?');
    params.push(String(options.executionId));
  }
  const db = ensureStorage();
  const rows = db.prepare(`
    SELECT ce.*, t.sequence AS turn_sequence, t.input AS turn_input, a.attempt_no
    FROM command_executions ce
    JOIN turns t ON t.id=ce.turn_id
    JOIN attempts a ON a.id=ce.attempt_id
    WHERE ${clauses.map((clause) => `ce.${clause}`).join(' AND ')}
    ORDER BY COALESCE(NULLIF(ce.finished_at, ''), ce.started_at) DESC, ce.id DESC LIMIT ? OFFSET ?
  `).all(
    ...params,
    boundedLimit(options.limit, 100),
    boundedOffset(options.offset),
  );
  return enrichCommandExecutions(db, rows.map(rowToCommandExecution));
}

function setCommandExecutionSkills(taskId, executionId, skillIds, reason, context = {}) {
  const db = ensureStorage();
  const normalizedTaskId = safeId(taskId);
  if (!Array.isArray(skillIds) || skillIds.length > MAX_SKILL_FILES
    || skillIds.some((skillId) => typeof skillId !== 'string')) {
    throw statusError('skillIds must be an array of Skill IDs', 400);
  }
  const desiredSkillIds = unique(skillIds.map((skillId) => skillId.trim()).filter(Boolean));
  if (desiredSkillIds.some((skillId) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skillId))) {
    throw statusError('skillIds contains an invalid Skill ID', 400);
  }
  const correctionReason = String(reason || '').trim();
  if (!correctionReason) throw statusError('A correction reason is required', 400);
  if (correctionReason.length > MAX_ATTRIBUTION_REASON_LENGTH) {
    throw statusError(`Correction reason exceeds ${MAX_ATTRIBUTION_REASON_LENGTH} characters`, 400);
  }
  let result;
  db.transaction(() => {
    assertNoPlatformMaintenance(db);
    const executionRow = db.prepare(`
      SELECT ce.*, t.sequence AS turn_sequence, t.input AS turn_input, a.attempt_no
      FROM command_executions ce
      JOIN turns t ON t.id=ce.turn_id
      JOIN attempts a ON a.id=ce.attempt_id
      WHERE ce.task_id=? AND ce.id=?
    `).get(normalizedTaskId, String(executionId));
    if (!executionRow) throw statusError(`Command execution ${executionId} not found`, 404);
    const availableSkills = taskSnapshotSkillMap(db, normalizedTaskId);
    const invalid = desiredSkillIds.filter((skillId) => !availableSkills.has(skillId));
    if (invalid.length) throw statusError(`Skill not present in this task snapshot: ${invalid.join(', ')}`, 400);
    const historyRows = db.prepare(`
      SELECT * FROM command_skill_attributions WHERE command_execution_id=? ORDER BY sequence
    `).all(executionRow.id);
    const effective = new Map();
    for (const row of historyRows) effective.set(row.skill_id, row);
    const currentSkillIds = [...effective.values()]
      .filter((row) => row.action === 'linked')
      .map((row) => row.skill_id)
      .sort();
    const desired = new Set(desiredSkillIds);
    const current = new Set(currentSkillIds);
    const ts = nowIso();
    const actor = String(context.actor || 'operator');
    const changes = [];
    for (const skillId of currentSkillIds.filter((id) => !desired.has(id))) {
      const row = effective.get(skillId);
      insertCommandSkillAttribution(db, {
        taskId: normalizedTaskId, commandExecutionId: executionRow.id, skillId,
        version: Number(row.skill_version), contentHash: row.skill_content_hash,
        action: 'unlinked', source: 'operator', reason: correctionReason, actor, ts,
      });
      changes.push({ skillId, action: 'unlinked' });
    }
    for (const skillId of desiredSkillIds.filter((id) => !current.has(id))) {
      const skill = availableSkills.get(skillId);
      insertCommandSkillAttribution(db, {
        taskId: normalizedTaskId, commandExecutionId: executionRow.id, skillId,
        version: Number(skill.version), contentHash: skill.content_hash,
        action: 'linked', source: 'operator', reason: correctionReason, actor, ts,
      });
      changes.push({ skillId, action: 'linked' });
    }
    if (changes.length) {
      insertSessionWorklog(db, normalizedTaskId, {
        turnId: executionRow.turn_id,
        kind: 'command.skills.corrected',
        message: `Corrected Skill attribution for command ${executionRow.runtime_item_id}`,
        payload: {
          commandExecutionId: executionRow.id,
          before: currentSkillIds,
          after: [...desiredSkillIds].sort(),
          changes,
          reason: correctionReason,
        },
        actor,
        requestId: context.requestId || '',
        ts,
      });
    }
    result = enrichCommandExecutions(db, [rowToCommandExecution(executionRow)])[0];
  }).immediate();
  return result;
}

function getSessionSkillUsage(taskId) {
  const db = ensureStorage();
  const normalizedTaskId = safeId(taskId);
  const task = db.prepare('SELECT skill_snapshot_id FROM tasks WHERE id=?').get(normalizedTaskId);
  if (!task) throw statusError(`Session ${normalizedTaskId} not found`, 404);
  if (!task.skill_snapshot_id) {
    return { snapshot: null, skills: [], attributedCommandCount: 0, invocationCount: 0 };
  }
  const snapshot = db.prepare('SELECT * FROM skill_snapshots WHERE id=?').get(task.skill_snapshot_id);
  const entries = db.prepare(`
    SELECT skill_id, version, origin, name, content_hash
    FROM skill_snapshot_entries WHERE snapshot_id=? ORDER BY skill_id
  `).all(task.skill_snapshot_id);
  const attributions = db.prepare(`
    SELECT * FROM command_skill_attributions WHERE task_id=? ORDER BY sequence
  `).all(normalizedTaskId);
  const invocations = db.prepare(`
    SELECT * FROM skill_invocations WHERE task_id=? ORDER BY sequence
  `).all(normalizedTaskId).map(rowToSkillInvocation);
  const effective = new Map();
  const correctionCounts = new Map();
  for (const row of attributions) {
    effective.set(`${row.command_execution_id}\0${row.skill_id}`, row);
    if (row.source === 'operator') correctionCounts.set(row.skill_id, (correctionCounts.get(row.skill_id) || 0) + 1);
  }
  const commandIds = new Set();
  const usage = new Map(entries.map((entry) => [entry.skill_id, {
    commandIds: new Set(), invocationIds: new Set(), lastUsedAt: '',
  }]));
  for (const row of effective.values()) {
    if (row.action !== 'linked') continue;
    commandIds.add(row.command_execution_id);
    const item = usage.get(row.skill_id);
    if (!item) continue;
    item.commandIds.add(row.command_execution_id);
    if (!item.lastUsedAt || row.ts > item.lastUsedAt) item.lastUsedAt = row.ts;
  }
  for (const invocation of invocations) {
    for (const skill of invocation.skills) {
      const item = usage.get(skill.skillId);
      if (!item) continue;
      item.invocationIds.add(invocation.id);
      if (!item.lastUsedAt || invocation.startedAt > item.lastUsedAt) {
        item.lastUsedAt = invocation.startedAt;
      }
    }
  }
  return {
    snapshot: {
      id: snapshot.id,
      contentHash: snapshot.content_hash,
      createdAt: snapshot.created_at,
    },
    skills: entries.map((entry) => ({
      id: entry.skill_id,
      name: entry.name,
      origin: entry.origin,
      version: Number(entry.version),
      contentHash: entry.content_hash,
      commandCount: usage.get(entry.skill_id).commandIds.size,
      invocationCount: usage.get(entry.skill_id).invocationIds.size,
      lastUsedAt: usage.get(entry.skill_id).lastUsedAt,
      correctionCount: correctionCounts.get(entry.skill_id) || 0,
    })),
    attributedCommandCount: commandIds.size,
    invocationCount: invocations.length,
  };
}

function claimDueScheduledJobs(workerId, limit = 20) {
  const db = ensureStorage();
  return db.transaction(() => {
    const now = nowIso();
    if (platformMaintenanceFromDatabase(db, now)) return [];
    db.prepare(`
      UPDATE scheduled_jobs SET status='pending', lease_owner=NULL, lease_expires_at=NULL,
        last_error='Recovered expired scheduler lease', updated_at=?
      WHERE status='leased' AND (lease_expires_at IS NULL OR lease_expires_at < ?)
    `).run(now, now);
    const rows = db.prepare(`
      SELECT j.* FROM scheduled_jobs j
      JOIN tasks t ON t.id=j.task_id
      WHERE j.status='pending' AND j.due_at<=? AND t.status='waiting_scheduled'
        AND NOT ${TASK_CYCLE_DELETION_SQL.replaceAll('tasks.', 't.')}
      ORDER BY j.due_at, j.created_at LIMIT ?
    `).all(now, Math.max(1, Math.min(100, Number(limit || 20))));
    const expires = new Date(Date.now() + SCHEDULE_CLAIM_TTL_MS).toISOString();
    const claimed = [];
    const claim = db.prepare(`
      UPDATE scheduled_jobs SET status='leased', lease_owner=?, lease_expires_at=?, updated_at=?
      WHERE id=? AND status='pending'
    `);
    for (const row of rows) {
      if (claim.run(workerId, expires, now, row.id).changes) {
        claimed.push(rowToScheduledJob({ ...row, status: 'leased', lease_owner: workerId, lease_expires_at: expires, updated_at: now }));
      }
    }
    return claimed;
  }).immediate();
}

function dispatchClaimedScheduledJob(jobId, workerId) {
  const db = ensureStorage();
  const claimedJob = db.prepare(`
    SELECT * FROM scheduled_jobs WHERE id=? AND status='leased' AND lease_owner=?
  `).get(jobId, workerId);
  const claimedExternal = claimedJob?.external_attempt_id
    ? db.prepare('SELECT * FROM external_attempts WHERE id=?').get(claimedJob.external_attempt_id)
    : null;

  // External processes are already reconciled by the platform worker. A due
  // check only needs to wake Codex after the process reaches a terminal state;
  // polling an active process must not create a full scheduled Turn.
  if (!platformMaintenanceFromDatabase(db, nowIso())
    && claimedJob?.kind === 'external_check' && claimedExternal?.status === 'running') {
    reconcileExternalAttempts(claimedJob.task_id, { preserveTerminalSchedule: true });
  }

  let dispatched = null;
  db.transaction(() => {
    const now = nowIso();
    if (platformMaintenanceFromDatabase(db, now)) return;
    const job = db.prepare(`
      SELECT * FROM scheduled_jobs WHERE id=? AND status='leased' AND lease_owner=?
    `).get(jobId, workerId);
    if (!job) return;
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(job.task_id);
    const external = job.external_attempt_id
      ? db.prepare('SELECT * FROM external_attempts WHERE id=?').get(job.external_attempt_id)
      : null;
    if (!task || task.status !== 'waiting_scheduled'
      || (external && Number(external.generation) !== Number(job.generation))) {
      db.prepare(`
        UPDATE scheduled_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL,
          last_error='Task or background generation is no longer dispatchable', finished_at=?, updated_at=?
        WHERE id=?
      `).run(now, now, job.id);
      return;
    }
    if (job.kind === 'external_check' && external?.status === 'running') {
      const nextDueAt = new Date(Date.now()
        + (boundedExternalCheckSeconds(external.check_interval_seconds) * 1000)).toISOString();
      db.prepare(`
        UPDATE scheduled_jobs
        SET status='pending', due_at=?, lease_owner=NULL, lease_expires_at=NULL,
          command_id=NULL, last_error='', finished_at='', updated_at=?
        WHERE id=? AND status='leased' AND lease_owner=?
      `).run(nextDueAt, now, job.id, workerId);
      insertSessionWorklog(db, job.task_id, {
        kind: 'schedule.external_check_deferred',
        message: `Observed active background execution ${external.id}; deferred the next check without starting a Codex Turn.`,
        payload: {
          scheduledJobId: job.id,
          externalAttemptId: external.id,
          generation: Number(external.generation),
          sequence: Number(job.sequence),
          nextDueAt,
          observation: String(external.last_observation || ''),
        },
      });
      return;
    }
    // Process observation above can run alongside an idle CLI. A new Codex
    // turn must wait until Web has handed off and released that CLI's runtime.
    if (db.prepare('SELECT 1 FROM metadata WHERE key=?').get(INTERACTIVE_CLI_KEY_PREFIX + task.id)) {
      db.prepare(`UPDATE scheduled_jobs SET status='pending',lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE id=? AND status='leased' AND lease_owner=?`).run(now, job.id, workerId);
      return;
    }
    const payload = parseJson(job.payload_json, {});
    const nextAttempt = Number(job.attempt_count || 0) + 1;
    const commandId = eventId('scheduled-command');
    db.prepare(`
      INSERT INTO commands(id, task_id, type, input, idempotency_key, status, created_at)
      VALUES (?, ?, 'scheduled', ?, ?, 'pending', ?)
    `).run(commandId, job.task_id, String(payload.prompt || ''), `${job.id}:dispatch:${nextAttempt}`, now);
    const taskChanged = db.prepare(`
      UPDATE tasks SET status='queued', recovery_state='scheduled_queued', last_brief=?,
        cancel_requested=0, version=version+1, updated_at=?
      WHERE id=? AND status='waiting_scheduled'
    `).run(String(payload.prompt || ''), now, job.task_id);
    if (taskChanged.changes !== 1) throw statusError(`Scheduled task ${job.task_id} changed before dispatch`, 409);
    db.prepare(`
      UPDATE scheduled_jobs SET status='dispatched', lease_owner=NULL, lease_expires_at=NULL,
        command_id=?, attempt_count=?, last_error='', updated_at=? WHERE id=?
    `).run(commandId, nextAttempt, now, job.id);
    insertSessionWorklog(db, job.task_id, {
      kind: 'schedule.dispatched',
      message: `Dispatched scheduled background check ${Number(job.sequence)}`,
      payload: {
        scheduledJobId: job.id, externalAttemptId: job.external_attempt_id,
        generation: Number(job.generation), sequence: Number(job.sequence), commandId,
      },
    });
    dispatched = { ...rowToScheduledJob(job), status: 'dispatched', commandId, attemptCount: nextAttempt };
  }).immediate();
  return dispatched;
}

function trackedExternalProcesses(db, taskId, statuses) {
  const placeholders = statuses.map(() => '?').join(',');
  return db.prepare(`
    SELECT id, pid, pid_start_ticks, process_group_id, cgroup_path, cgroup_inode
    FROM external_attempts
    WHERE task_id=? AND status IN (${placeholders})
    ORDER BY created_at DESC, id DESC
  `).all(taskId, ...statuses).flatMap((attempt) => {
    if (!Number.isInteger(Number(attempt.pid))
      || Number(attempt.pid) < 2
      || !/^\d+$/.test(String(attempt.pid_start_ticks || ''))
      || Number(attempt.process_group_id) !== Number(attempt.pid)) {
      return [];
    }
    return [{
      externalAttemptId: attempt.id,
      pid: Number(attempt.pid),
      startTicks: String(attempt.pid_start_ticks),
      processGroupId: Number(attempt.process_group_id),
      cgroupPath: String(attempt.cgroup_path || ''),
      cgroupInode: String(attempt.cgroup_inode || ''),
    }];
  });
}

function taskRuntimeActivity(db, taskId) {
  const externalProcesses = trackedExternalProcesses(
    db,
    taskId,
    ['running', 'succeeded', 'failed', 'lost', 'cancelled'],
  );
  const activeProcesses = externalProcesses.filter((external) => externalAttemptRuntimeActivity({
    sessionId: taskId,
    pid: external.pid,
    pidStartTicks: external.startTicks,
    processGroupId: external.processGroupId,
    cgroupPath: external.cgroupPath,
    cgroupInode: external.cgroupInode,
  }).active);
  return { active: activeProcesses.length > 0, externalProcesses: activeProcesses };
}

function finalizeStoppedTaskIfRuntimeEmpty(taskId, context = {}) {
  const db = ensureStorage();
  let finalized = false;
  db.transaction(() => {
    const task = db.prepare("SELECT * FROM tasks WHERE id=? AND status='stopping'").get(taskId);
    if (!task || (context.expectedTaskCreatedAt && task.created_at !== context.expectedTaskCreatedAt)
      || taskRuntimeActivity(db, taskId).active) return;
    const now = nowIso();
    const changed = db.prepare(`
      UPDATE tasks SET status='stopped', recovery_state='stopped', current_pid=NULL,
        current_pid_start_ticks='', current_process_group_id=NULL,
        lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
        version=version+1, updated_at=?
      WHERE id=? AND status='stopping' AND (lease_owner IS NULL OR lease_owner='')
    `).run(now, taskId);
    if (!changed.changes) return;
    insertSessionWorklog(db, taskId, {
      kind: 'session.stopped', level: 'warn',
      message: 'Task session stopped after all owned runtime processes exited.',
      payload: { reason: 'owned_runtime_empty' },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    });
    finalized = true;
  }).immediate();
  return finalized;
}

function cancelTaskScheduledWork(db, taskId, reason, context = {}) {
  const now = nowIso();
  const affectedStepRunIds = db.prepare(`
    SELECT DISTINCT step_run_id FROM external_attempts
    WHERE task_id=? AND status='running' AND step_run_id IS NOT NULL
  `).all(taskId).map((row) => row.step_run_id);
  const jobs = db.prepare(`
    UPDATE scheduled_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL,
      last_error=?, finished_at=?, updated_at=?
    WHERE task_id=? AND status IN ('pending','leased','dispatched')
  `).run(String(reason || 'Cancelled by operator'), now, now, taskId).changes;
  const externalProcesses = trackedExternalProcesses(db, taskId, ['running']);
  const attempts = db.prepare(`
    UPDATE external_attempts SET status='cancelled', last_observation=?, finished_at=?, updated_at=?
    WHERE task_id=? AND status='running'
  `).run(String(reason || 'Cancelled by operator'), now, now, taskId).changes;
  for (const stepRunId of affectedStepRunIds) refreshStepRunStatus(db, stepRunId);
  if (jobs || attempts) {
    insertSessionWorklog(db, taskId, {
      kind: 'schedule.cancelled', level: 'warn',
      message: `Cancelled ${jobs} scheduled check(s) and ${attempts} tracked background execution(s)`,
      payload: { jobs, externalAttempts: attempts, reason: String(reason || '') },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    });
  }
  return { jobs, attempts, externalProcesses };
}

function terminateTrackedExternalProcesses(taskId, externalProcesses, context = {}) {
  const taskCreatedAt = context.expectedTaskCreatedAt
    || ensureStorage().prepare('SELECT created_at FROM tasks WHERE id=?').get(taskId)?.created_at;
  if (!taskCreatedAt) return;
  // Stop timers can outlive deletion and reuse of the Task ID. Bind every
  // delayed signal, worklog and final state update to the original generation.
  const forCurrentTask = operation => {
    const db = ensureStorage();
    return db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM tasks WHERE id=? AND created_at=?').get(taskId, taskCreatedAt)) return;
      return operation(db);
    }).immediate();
  };
  const settle = () => forCurrentTask(() => finalizeStoppedTaskIfRuntimeEmpty(taskId,
    { ...context, expectedTaskCreatedAt: taskCreatedAt }));
  for (const external of externalProcesses) forCurrentTask(db => {
    const cgroupResult = external.cgroupPath && external.cgroupInode
      ? killVerifiedTaskCgroup({
        taskId,
        cgroupPath: external.cgroupPath,
        cgroupInode: external.cgroupInode,
      })
      : null;
    if (cgroupResult?.killed) {
      insertSessionWorklog(db, taskId, {
        kind: 'external.attempt.stop.cgroup_killed', level: 'warn',
        message: `Killed ${cgroupResult.members} process(es) in task cgroup for ${external.externalAttemptId}`,
        payload: { externalAttemptId: external.externalAttemptId, backend: 'cgroup.kill', ...cgroupResult },
        actor: context.actor || 'operator', requestId: context.requestId || '',
      });
      return;
    }
    const identity = {
      pid: external.pid,
      startTicks: external.startTicks,
      processGroupId: external.processGroupId,
    };
    let result;
    try {
      result = signalVerifiedProcessGroup(identity, 'SIGTERM');
    } catch (error) {
      result = { signalled: false, reason: String(error?.code || error?.message || 'signal_failed') };
    }
    insertSessionWorklog(db, taskId, {
      kind: 'external.attempt.stop.signalled',
      level: result.signalled ? 'warn' : 'info',
      message: result.signalled
        ? `Sent SIGTERM to tracked background execution ${external.externalAttemptId}`
        : `Did not signal tracked background execution ${external.externalAttemptId}: ${result.reason}`,
      payload: { externalAttemptId: external.externalAttemptId, signal: 'SIGTERM', ...result },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    });
    if (!result.signalled) return;
    const timer = setTimeout(() => forCurrentTask(currentDb => {
      let forced;
      try {
        forced = signalVerifiedProcessGroup(identity, 'SIGKILL');
      } catch (error) {
        forced = { signalled: false, reason: String(error?.code || error?.message || 'signal_failed') };
      }
      insertSessionWorklog(currentDb, taskId, {
        kind: 'external.attempt.stop.forced',
        level: forced.signalled ? 'warn' : 'info',
        message: forced.signalled
          ? `Sent SIGKILL to tracked background execution ${external.externalAttemptId}`
          : `Tracked background execution ${external.externalAttemptId} exited before SIGKILL: ${forced.reason}`,
        payload: { externalAttemptId: external.externalAttemptId, signal: 'SIGKILL', ...forced },
        actor: context.actor || 'operator', requestId: context.requestId || '',
      });
      const settleTimer = setTimeout(settle, 50);
      settleTimer.unref();
    }), EXTERNAL_STOP_GRACE_MS);
    timer.unref();
  });
  const settleTimer = setTimeout(settle, 50);
  settleTimer.unref();
}

function queueSessionRunInTransaction(
  db,
  sessionId,
  input = '',
  idempotencyKey = '',
  context = {},
  commandType = 'run',
  allowEnqueue = true,
) {
  const taskId = safeId(sessionId);
  const commandId = eventId('command');
  const key = String(idempotencyKey || commandId);
  const runInput = String(input || '');
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) throw statusError(`Session ${taskId} not found`, 404);
  assertExpectedTaskGeneration(task, context);
  const existingCommand = db.prepare('SELECT task_id, type, input FROM commands WHERE idempotency_key = ?').get(key);
  if (existingCommand) {
    if (existingCommand.task_id !== taskId) throw statusError('Idempotency key already belongs to another task', 409);
    if (existingCommand.type !== commandType || existingCommand.input !== runInput) {
      const operation = commandType === 'create_run' ? 'create-and-run' : 'run';
      throw statusError(`Idempotency key does not match the original ${operation} request`, 409);
    }
    return rowToSession(task);
  }
  if (!task.enabled) throw statusError('Disabled sessions cannot be run', 409);
  if (task.status === 'completed') throw statusError('Completed sessions are immutable history records', 409);
  if (!allowEnqueue) return null;
  assertNoPlatformMaintenance(db);
  assertTaskMediaCleanupIdle(db, task);
  assertTaskNotInCycleDeletion(db, taskId);
  if (ACTIVE_STATUSES.includes(task.status)) {
    throw statusError('Session already has an active run command', 409);
  }
  assertInteractiveCliReleased(db, taskId);
  assertTaskStartupLocation(resolveWorkingDir(taskAgentDirectory(task)));
  if (task.workspace_mode === 'session-clone') reopenSessionSource(taskId);
  const now = nowIso();
  db.prepare(`
    INSERT INTO commands(id, task_id, type, input, idempotency_key, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?)
  `).run(commandId, taskId, commandType, runInput, key, now);
  db.prepare(`
    UPDATE tasks SET status='queued', recovery_state='queued', last_brief=?,
      archive_state=CASE WHEN workspace_mode='session-clone' THEN 'active' ELSE archive_state END,
      cancel_requested=0, version=version+1, updated_at=? WHERE id=?
  `).run(runInput || task.objective || '', now, taskId);
  insertSessionWorklog(db, taskId, {
    kind: 'session.queued', message: `Queued task session ${taskId}`,
    payload: { commandId, commandType, idempotencyKey: key, input: runInput },
    actor: context.actor || 'operator', requestId: context.requestId || '',
  });
  return rowToSession(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
}

function queueSessionRun(sessionId, input = '', idempotencyKey = '', context = {}, options = {}) {
  const db = ensureStorage();
  return db.transaction(() => queueSessionRunInTransaction(
    db,
    sessionId,
    input,
    idempotencyKey,
    context,
    'run',
    options.allowEnqueue !== false,
  )).immediate();
}

function sessionMatchesCreateRequest(task, taskId, data) {
  const workspaceMode = normalizeWorkspaceMode(data.workspaceMode);
  const requestedWorkingDir = String(data.workingDir || '.').trim() || '.';
  const defaultControl = workspaceMode === 'shared' && usesTaskControlWorkspace(task)
    && requestedWorkingDir === '.';
  const expectedWorkingDir = workspaceMode === 'session-clone'
    ? taskSessionRoot(taskId)
    : defaultControl ? taskSessionPaths(taskId).agent : requestedWorkingDir;
  return task.id === taskId
    && task.name === String(data.name || taskId).trim()
    && task.objective === String(data.objective || '').trim()
    && task.working_dir === expectedWorkingDir
    && (data.workspaceMode == null || task.workspace_mode === workspaceMode)
    && (data.sourceMode == null
      || task.source_mode === String(data.sourceMode || (workspaceMode === 'session-clone' ? 'session-clone' : 'shared-repo')))
    && task.notes === String(data.notes || '').trim()
    && normalizeTaskProject(task.project) === normalizeTaskProject(data.project)
    && JSON.stringify(normalizeTaskTags(parseJson(task.tags_json, [])))
      === JSON.stringify(normalizeTaskTags(data.tags))
    && normalizeTaskTestType(task.test_type) === normalizeTaskTestType(data.testType)
    && Boolean(task.enabled) === true
    && Boolean(task.auto_resume) === (data.autoResume !== false)
    && Number(task.max_retries) === Math.min(
      MAX_TASK_RETRIES,
      Math.max(0, Number(data.maxRetries ?? 2)),
    );
}

function createAndQueueSession(id, data, input = '', idempotencyKey = '', context = {}) {
  const db = ensureStorage();
  const taskId = canonicalTaskId(id);
  validateTaskBody({ ...data, id: taskId }, { creating: true, requireId: true });
  if (data.enabled === false) throw statusError('Disabled sessions cannot be created and run atomically', 400);
  const runInput = String(input || data.objective || '');
  const key = String(idempotencyKey || eventId('command'));
  return db.transaction(() => {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    const keyedCommand = db.prepare('SELECT * FROM commands WHERE idempotency_key=?').get(key);
    if (keyedCommand && keyedCommand.task_id !== taskId) {
      throw statusError('Idempotency key already belongs to another task', 409);
    }
    if (task) {
      const originalCommand = keyedCommand || db.prepare(`
        SELECT * FROM commands WHERE task_id=? AND type='create_run' ORDER BY created_at LIMIT 1
      `).get(taskId);
      if (!originalCommand || originalCommand.type !== 'create_run'
        || originalCommand.input !== runInput || !sessionMatchesCreateRequest(task, taskId, data)) {
        throw statusError(`Session ${taskId} already exists with a different create-and-run request`, 409);
      }
      const linked = db.prepare('SELECT release_cycle_id FROM task_series_runs WHERE task_id=?').get(taskId);
      if ((linked?.release_cycle_id || '') !== String(data.releaseCycleId || '')) {
        throw statusError('Idempotency request does not match the original release cycle', 409);
      }
      return { session: enrichSessionsWithScheduling(db, [rowToSession(task)])[0], created: false };
    }
    if (keyedCommand) throw statusError('Idempotency key belongs to a missing task', 409);
    saveSessionInTransaction(db, taskId, { ...data, status: 'idle' }, { ...context, createOnly: true });
    const session = queueSessionRunInTransaction(
      db,
      taskId,
      runInput,
      key,
      context,
      'create_run',
    );
    return { session: enrichSessionsWithScheduling(db, [session])[0], created: true };
  }).immediate();
}

function claimPendingCommands(workerId, limit = 10) {
  const db = ensureStorage();
  return db.transaction(() => {
    const now = nowIso();
    if (platformMaintenanceFromDatabase(db, now)) return [];
    db.prepare(`
      UPDATE commands SET status='pending', worker_id='', claimed_at='', claim_expires_at='',
        error='Recovered stale command claim'
      WHERE status='processing' AND (claim_expires_at='' OR claim_expires_at < ?)
        AND task_id IN (SELECT id FROM tasks WHERE status='queued')
    `).run(now);
    const rows = db.prepare(`
      SELECT commands.* FROM commands
      JOIN tasks ON tasks.id=commands.task_id
      WHERE commands.status='pending' AND tasks.status='queued'
        AND NOT ${TASK_MEDIA_CLEANUP_SQL}
        AND NOT ${SERIES_QUEUE_BLOCKED_SQL}
        AND NOT ${TASK_CYCLE_DELETION_SQL}
        AND NOT EXISTS (SELECT 1 FROM metadata m
          WHERE m.key='${RUNTIME_RELEASE_KEY_PREFIX}' || tasks.id
            AND json_extract(m.value, '$.expiresAt')>?)
        AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='${INTERACTIVE_CLI_KEY_PREFIX}' || tasks.id)
      ORDER BY commands.created_at LIMIT ?
    `)
      .all(now, Math.max(1, Number(limit || 10)));
    const claimed = [];
    const expires = new Date(Date.now() + COMMAND_CLAIM_TTL_MS).toISOString();
    const statement = db.prepare(`
      UPDATE commands SET status='processing', worker_id=?, claimed_at=?, claim_expires_at=?
      WHERE id=? AND status='pending'
    `);
    for (const row of rows) {
      if (statement.run(workerId, now, expires, row.id).changes) {
        claimed.push({ ...row, worker_id: workerId, claimed_at: now, claim_expires_at: expires });
      }
    }
    return claimed;
  }).immediate();
}

function finishCommand(commandId, status = 'completed', error = '') {
  ensureStorage().prepare("UPDATE commands SET status=?, error=?, claim_expires_at='', finished_at=? WHERE id=?")
    .run(status, preserveString(error), nowIso(), commandId);
}

function finishClaimedCommand(commandId, workerId, status = 'completed', error = '') {
  return ensureStorage().prepare(`
    UPDATE commands SET status=?, error=?, claim_expires_at='', finished_at=?
    WHERE id=? AND status='processing' AND worker_id=?
  `).run(status, preserveString(error), nowIso(), commandId, workerId).changes === 1;
}

function deferClaimedCommand(commandId, workerId, error = '') {
  const retryAt = new Date(Date.now() + 1000).toISOString();
  return ensureStorage().prepare(`
    UPDATE commands SET error=?, claim_expires_at=?
    WHERE id=? AND status='processing' AND worker_id=?
  `).run(preserveString(error), retryAt, commandId, workerId).changes === 1;
}

function renewClaimedCommand(commandId, workerId, ttlMs = COMMAND_CLAIM_TTL_MS) {
  const now = nowIso();
  const expires = new Date(Date.now() + ttlMs).toISOString();
  return ensureStorage().prepare(`
    UPDATE commands SET claim_expires_at=?
    WHERE id=? AND status='processing' AND worker_id=? AND claim_expires_at>?
  `).run(expires, commandId, workerId, now).changes === 1;
}

function failClaimedCommand(commandId, workerId, error) {
  const db = ensureStorage();
  let handled = false;
  db.transaction(() => {
    const command = db.prepare(`
      SELECT * FROM commands WHERE id=? AND status='processing' AND worker_id=?
    `).get(commandId, workerId);
    if (!command) return;
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(command.task_id);
    if (!task) return;
    const stopping = task.status === 'stopping' || Boolean(task.cancel_requested);
    const scheduledJob = command.type === 'scheduled'
      ? db.prepare(`
        SELECT * FROM scheduled_jobs
        WHERE task_id=? AND command_id=? AND status='dispatched'
      `).get(command.task_id, command.id)
      : null;
    const message = stopping
      ? 'Task stopped before the execution process could continue'
      : preserveString(error?.message || error || 'Task execution failed');
    const retryScheduled = Boolean(scheduledJob && !stopping
      && Number(scheduledJob.attempt_count) < Number(scheduledJob.max_attempts));
    const finalStatus = stopping ? 'stopped' : (retryScheduled ? 'waiting_scheduled' : 'failed');
    const recoveryState = stopping ? 'stopped' : (retryScheduled ? 'scheduled_retry_waiting' : 'failed');
    const finishedAt = nowIso();
    const taskChanged = db.prepare(`
      UPDATE tasks SET status=?, recovery_state=?, last_error=?, summary=?,
        current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
        lease_owner=NULL, lease_expires_at=NULL,
        cancel_requested=0,
        version=version+1, updated_at=?
      WHERE id=? AND lease_owner=? AND status IN ('queued','running','recovering','stopping')
    `).run(
      finalStatus, recoveryState, stopping ? '' : message, message,
      finishedAt, command.task_id, workerId,
    ).changes;
    if (!taskChanged) return;
    db.prepare(`
      UPDATE command_executions SET status=?, finished_at=CASE WHEN finished_at='' THEN ? ELSE finished_at END
      WHERE task_id=? AND attempt_id IN (
        SELECT id FROM attempts WHERE task_id=? AND worker_id=? AND status='running'
      ) AND status NOT IN ('completed','failed','cancelled','interrupted')
    `).run(stopping ? 'cancelled' : 'failed', finishedAt, command.task_id, command.task_id, workerId);
    db.prepare(`
      UPDATE attempts SET status=?, error=?, finished_at=?
      WHERE task_id=? AND worker_id=? AND status='running'
    `).run(stopping ? 'cancelled' : 'failed', message, finishedAt, command.task_id, workerId);
    db.prepare(`
      UPDATE turns SET status=?, result=?, finished_at=?
      WHERE task_id=? AND status='running'
    `).run(stopping ? 'stopped' : 'failed', message, finishedAt, command.task_id);
    db.prepare(`
      UPDATE commands SET status=?, error=?, claim_expires_at='', finished_at=?
      WHERE id=? AND status='processing' AND worker_id=?
    `).run(stopping ? 'cancelled' : 'failed', message, finishedAt, commandId, workerId);
    if (scheduledJob && !stopping) {
      if (retryScheduled) {
        const retryAt = new Date(Date.now()
          + Math.min(300000, 30000 * Math.max(1, Number(scheduledJob.attempt_count)))).toISOString();
        db.prepare(`
          UPDATE scheduled_jobs SET status='pending', due_at=?, lease_owner=NULL, lease_expires_at=NULL,
            command_id=NULL, last_error=?, finished_at='', updated_at=?
          WHERE id=? AND status='dispatched' AND command_id=?
        `).run(retryAt, message, finishedAt, scheduledJob.id, command.id);
        insertSessionWorklog(db, command.task_id, {
          kind: 'schedule.retry_scheduled', level: 'warn',
          message: `Scheduled check could not start and will retry at ${retryAt}`,
          payload: {
            scheduledJobId: scheduledJob.id,
            externalAttemptId: scheduledJob.external_attempt_id,
            commandId: command.id,
            retryAt,
            attemptCount: Number(scheduledJob.attempt_count),
            maxAttempts: Number(scheduledJob.max_attempts),
            error: message,
          },
        });
      } else {
        db.prepare(`
          UPDATE scheduled_jobs SET status='failed', lease_owner=NULL, lease_expires_at=NULL,
            last_error=?, finished_at=?, updated_at=?
          WHERE id=? AND status='dispatched' AND command_id=?
        `).run(message, finishedAt, finishedAt, scheduledJob.id, command.id);
        const external = scheduledJob.external_attempt_id
          ? db.prepare("SELECT * FROM external_attempts WHERE id=? AND status='running'")
            .get(scheduledJob.external_attempt_id)
          : null;
        if (external) {
          const previousResult = parseJson(external.result_json, {});
          const observation = `monitoring lost after ${Number(scheduledJob.attempt_count)} failed scheduled check attempts`;
          const result = {
            ...previousResult,
            status: 'lost',
            terminal: true,
            observation,
            monitoringFailure: {
              scheduledJobId: scheduledJob.id,
              commandId: command.id,
              attemptCount: Number(scheduledJob.attempt_count),
              maxAttempts: Number(scheduledJob.max_attempts),
              error: message,
            },
          };
          db.prepare(`
            UPDATE external_attempts SET status='lost', last_observation=?, result_json=?,
              finished_at=?, updated_at=? WHERE id=? AND status='running'
          `).run(observation, JSON.stringify(result), finishedAt, finishedAt, external.id);
          refreshStepRunStatus(db, external.step_run_id);
          db.prepare(`
            UPDATE scheduled_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL,
              last_error='Cancelled after background monitoring was lost', finished_at=?, updated_at=?
            WHERE external_attempt_id=? AND generation=? AND id<>?
              AND status IN ('pending','leased','dispatched')
          `).run(finishedAt, finishedAt, external.id, scheduledJob.generation, scheduledJob.id);
          insertSessionWorklog(db, command.task_id, {
            kind: 'external.attempt.lost', level: 'error',
            message: `${external.label || external.id}: ${observation}`,
            payload: { externalAttemptId: external.id, generation: Number(external.generation), ...result },
          });
        }
        insertSessionWorklog(db, command.task_id, {
          kind: 'schedule.failed', level: 'error',
          message: `Scheduled check failed to start after ${Number(scheduledJob.attempt_count)} attempt(s)`,
          payload: {
            scheduledJobId: scheduledJob.id,
            externalAttemptId: scheduledJob.external_attempt_id,
            commandId: command.id,
            attemptCount: Number(scheduledJob.attempt_count),
            maxAttempts: Number(scheduledJob.max_attempts),
            error: message,
          },
        });
      }
    }
    if (!retryScheduled) {
      insertSessionWorklog(db, command.task_id, {
        kind: stopping ? 'session.stopped' : 'session.failed',
        level: stopping ? 'warn' : 'error', message,
        payload: { commandId, scheduledJobId: scheduledJob?.id || '' },
      });
    }
    handled = true;
  }).immediate();
  return handled;
}

function acquireTaskLease(taskId, workerId, ttlMs = TASK_LEASE_TTL_MS) {
  const db = ensureStorage();
  const now = nowIso();
  const expires = new Date(Date.now() + ttlMs).toISOString();
  const result = db.prepare(`
    UPDATE tasks SET lease_owner=?, lease_expires_at=?, version=version+1, updated_at=?
    WHERE id=? AND status='queued'
      AND NOT ${TASK_MEDIA_CLEANUP_SQL}
      AND (lease_owner IS NULL OR lease_owner=? OR lease_expires_at IS NULL OR lease_expires_at < ?)
      AND NOT ${SERIES_QUEUE_BLOCKED_SQL}
      AND NOT ${TASK_CYCLE_DELETION_SQL}
      AND NOT EXISTS (SELECT 1 FROM metadata m
        WHERE m.key='${RUNTIME_RELEASE_KEY_PREFIX}' || tasks.id
          AND json_extract(m.value, '$.expiresAt')>?)
      AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='${INTERACTIVE_CLI_KEY_PREFIX}' || tasks.id)
  `).run(workerId, expires, now, safeId(taskId), workerId, now, now);
  return result.changes === 1;
}

function renewTaskLease(taskId, workerId, ttlMs = TASK_LEASE_TTL_MS) {
  const expires = new Date(Date.now() + ttlMs).toISOString();
  return ensureStorage().prepare('UPDATE tasks SET lease_expires_at=? WHERE id=? AND lease_owner=?')
    .run(expires, safeId(taskId), workerId).changes === 1;
}

function releaseTaskLease(taskId, workerId) {
  ensureStorage().prepare(`
    UPDATE tasks SET lease_owner=NULL, lease_expires_at=NULL, current_pid=NULL,
      current_pid_start_ticks='', current_process_group_id=NULL
    WHERE id=? AND lease_owner=?
  `).run(safeId(taskId), workerId);
}

function prepareSessionStop(sessionId, context = {}) {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  const identity = sessionOperationIdentity('stop', taskId, context);
  return db.transaction(() => {
    const receipt = readSessionOperationReceipt(db, identity);
    if (receipt) return { replayed: true, ok: Boolean(receipt.ok) };
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    assertExpectedTaskGeneration(task, identity);
    if (context.preparedTaskCreatedAt && context.preparedTaskCreatedAt !== task.created_at) {
      throw statusError('Task was replaced after this stop was prepared', 409);
    }
    return { replayed: false, taskCreatedAt: task.created_at };
  }).immediate();
}

function requestSessionStop(sessionId, context = {}) {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  const identity = sessionOperationIdentity('stop', taskId, context);
  let stopped = Boolean(context.interactiveTerminated);
  let externalProcesses = [];
  let taskCreatedAt = '';
  db.transaction(() => {
    const plan = prepareSessionStop(taskId, context);
    let task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (plan.replayed) {
      stopped = plan.ok;
      const original = db.prepare('SELECT task_created_at FROM session_operation_receipts WHERE idempotency_key=?')
        .get(identity.idempotencyKey);
      if (!task || original.task_created_at !== task.created_at) return;
      taskCreatedAt = task.created_at;
      if (['stopping', 'stopped'].includes(task.status)) {
        externalProcesses = taskRuntimeActivity(db, taskId).externalProcesses;
      }
      return;
    }
    taskCreatedAt = plan.taskCreatedAt;
    // Validation and reconciliation share the write transaction so another
    // caller cannot replace the Task between checking identity and changing it.
    reconcileExternalAttempts(taskId, { preserveTerminalSchedule: false });
    task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (task.status === 'waiting_scheduled') {
      cancelTaskScheduledWork(db, taskId, 'Task monitoring stopped by operator', context);
      externalProcesses = taskRuntimeActivity(db, taskId).externalProcesses;
      const nextStatus = externalProcesses.length ? 'stopping' : 'stopped';
      db.prepare(`
        UPDATE tasks SET status=?, recovery_state=?, cancel_requested=?,
          current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
          lease_owner=NULL, lease_expires_at=NULL,
          version=version+1, updated_at=? WHERE id=?
      `).run(nextStatus, nextStatus, nextStatus === 'stopping' ? 1 : 0, nowIso(), taskId);
      stopped = true;
      insertSessionWorklog(db, taskId, {
        kind: 'session.stop.requested', level: 'warn',
        message: `Stop requested for scheduled task session ${taskId}`,
        actor: context.actor || 'operator', requestId: context.requestId || '',
      });
    } else if (task.status === 'queued') {
      db.prepare("UPDATE commands SET status='cancelled', claim_expires_at='', finished_at=? WHERE task_id=? AND status IN ('pending','processing')")
        .run(nowIso(), taskId);
      cancelTaskScheduledWork(db, taskId, 'Task stopped before scheduled execution', context);
      externalProcesses = taskRuntimeActivity(db, taskId).externalProcesses;
      const nextStatus = externalProcesses.length ? 'stopping' : 'stopped';
      db.prepare(`
        UPDATE tasks SET status=?, recovery_state=?, cancel_requested=?,
          current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
          lease_owner=NULL, lease_expires_at=NULL,
          version=version+1, updated_at=? WHERE id=?
      `).run(nextStatus, nextStatus, nextStatus === 'stopping' ? 1 : 0, nowIso(), taskId);
      stopped = true;
      insertSessionWorklog(db, taskId, {
        kind: 'session.stop.requested', level: 'warn',
        message: `Stop requested for task session ${taskId}`,
        actor: context.actor || 'operator', requestId: context.requestId || '',
      });
    } else if (['running', 'recovering', 'stopping'].includes(task.status)) {
      cancelTaskScheduledWork(db, taskId, 'Task execution stopped by operator', context);
      externalProcesses = taskRuntimeActivity(db, taskId).externalProcesses;
      db.prepare(`
        UPDATE tasks SET status='stopping', recovery_state='stopping', cancel_requested=1,
          version=version+1, updated_at=? WHERE id=?
      `).run(nowIso(), taskId);
      stopped = true;
      insertSessionWorklog(db, taskId, {
        kind: 'session.stop.requested', level: 'warn',
        message: `Stop requested for task session ${taskId}`,
        actor: context.actor || 'operator', requestId: context.requestId || '',
      });
    } else if (task.status === 'stopped' || taskRuntimeActivity(db, taskId).active) {
      cancelTaskScheduledWork(db, taskId, 'Task residual execution stopped by operator', context);
      externalProcesses = taskRuntimeActivity(db, taskId).externalProcesses;
      stopped = stopped || externalProcesses.length > 0;
      if (externalProcesses.length) {
        db.prepare(`
          UPDATE tasks SET status='stopping', recovery_state='stopping', cancel_requested=1,
            version=version+1, updated_at=? WHERE id=?
        `).run(nowIso(), taskId);
        insertSessionWorklog(db, taskId, {
          kind: 'session.stop.residual_cleanup', level: 'warn',
          message: `Retrying cleanup for ${externalProcesses.length} tracked background process group(s)`,
          actor: context.actor || 'operator', requestId: context.requestId || '',
        });
      }
    } else if (context.interactiveTerminated && task.status !== 'completed') {
      db.prepare(`UPDATE tasks SET status='stopped',recovery_state='stopped',cancel_requested=0,
        lease_owner=NULL,lease_expires_at=NULL,version=version+1,updated_at=? WHERE id=?`).run(nowIso(), taskId);
    }
    writeSessionOperationReceipt(db, identity, task.created_at, { ok: stopped }, context);
  }).immediate();
  if (!taskCreatedAt) return stopped;
  const stopContext = { ...context, expectedTaskCreatedAt: taskCreatedAt };
  if (externalProcesses.length) {
    terminateTrackedExternalProcesses(taskId, externalProcesses, stopContext);
  } else {
    finalizeStoppedTaskIfRuntimeEmpty(taskId, stopContext);
  }
  return stopped;
}

const IDLE_RUNTIME_TASK_SQL = `
  persistent_session_key<>'' AND status NOT IN ('queued','running','recovering','stopping')
  AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='${INTERACTIVE_CLI_KEY_PREFIX}' || tasks.id)
  AND current_pid IS NULL AND (lease_owner IS NULL OR lease_owner='')
  AND COALESCE(NULLIF(last_finished_at,''),updated_at)<=?
  AND NOT EXISTS (SELECT 1 FROM commands c WHERE c.task_id=tasks.id AND c.status IN ('pending','processing'))`;

function listIdleTaskRuntimes(cutoff = new Date(Date.now() - 60000).toISOString()) {
  return ensureStorage().prepare(`SELECT id FROM tasks WHERE ${IDLE_RUNTIME_TASK_SQL} ORDER BY updated_at,id`)
    .all(cutoff).map(row => row.id);
}

async function releaseOrphanTaskRuntimes(options = {}) {
  const db = ensureStorage();
  const reference = db.prepare('SELECT 1 FROM tasks WHERE id=? OR persistent_session_key=? LIMIT 1');
  const results = await releaseOrphanTaskProcesses({ ...options,
    isReferenced: (taskId, sessionKey) => Boolean(platformMaintenanceFromDatabase(db) || reference.get(taskId, sessionKey)),
  });
  for (const result of results) {
    if (!result.released.length && !result.errors.length) continue;
    appendAuditEvent({
      scope: 'runtime', entityType: 'bridge_session', entityId: result.sessionId,
      kind: result.errors.length ? 'runtime.orphan.release.failed' : 'runtime.orphan.released',
      level: result.errors.length ? 'warn' : 'info',
      message: `Released ${result.released.length} orphan Codex process(es); Session files retained.`,
      payload: { taskId: result.taskId, released: result.released, errors: result.errors, skipped: result.skipped || '' },
    }, db);
  }
  return results;
}

function getTaskRuntimeRelease(taskId) {
  const row = ensureStorage().prepare('SELECT value FROM metadata WHERE key=?').get(RUNTIME_RELEASE_KEY_PREFIX + safeId(taskId));
  const lease = parseJson(row?.value, null);
  return lease?.expiresAt > nowIso() ? lease : null;
}

function claimIdleTaskRuntime(taskId, cutoff = new Date(Date.now() - 60000).toISOString()) {
  const db = ensureStorage();
  return db.transaction(() => {
    if (platformMaintenanceFromDatabase(db) || getTaskRuntimeRelease(taskId)) return null;
    const task = db.prepare(`SELECT * FROM tasks WHERE id=? AND ${IDLE_RUNTIME_TASK_SQL}`).get(taskId, cutoff);
    if (!task) return null;
    const lease = { taskId: task.id, taskCreatedAt: task.created_at, sessionKey: task.persistent_session_key,
      sourceDir: bridgeCleanupSourceDir(db, task),
      owner: crypto.randomUUID(), expiresAt: new Date(Date.now() + 30000).toISOString() };
    db.prepare(`INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(RUNTIME_RELEASE_KEY_PREFIX + task.id, JSON.stringify(lease));
    return lease;
  }).immediate();
}

function finishIdleTaskRuntimeRelease(lease, result) {
  const db = ensureStorage();
  return db.transaction(() => {
    const key = RUNTIME_RELEASE_KEY_PREFIX + lease.taskId;
    const stored = db.prepare('SELECT value FROM metadata WHERE key=?').get(key);
    if (parseJson(stored?.value, null)?.owner !== lease.owner) return false;
    db.prepare('DELETE FROM metadata WHERE key=?').run(key);
    const task = db.prepare('SELECT created_at,persistent_session_key FROM tasks WHERE id=?').get(lease.taskId);
    if (task?.created_at !== lease.taskCreatedAt || task.persistent_session_key !== lease.sessionKey) return true;
    if (result.released.length || result.errors.length) insertSessionWorklog(db, lease.taskId, {
      kind: result.errors.length ? 'session.runtime.release.failed' : 'session.runtime.released',
      level: result.errors.length ? 'warn' : 'info',
      message: result.errors.length ? 'Idle Codex runtime release needs retry.'
        : `Released ${result.released.length} idle Codex process(es); Session history retained for reconnect.`,
      payload: { sessionId: result.sessionId, releasedCount: result.released.length, errors: result.errors },
      actor: 'system',
    });
    return true;
  }).immediate();
}

function retainOwnedTaskSessionHistory(taskId, sessionKey) {
  const db = ensureStorage();
  return db.transaction(() => {
    if (platformMaintenanceFromDatabase(db)) return 0;
    const task = db.prepare('SELECT persistent_session_key FROM tasks WHERE id=?').get(taskId);
    if (task?.persistent_session_key !== sessionKey) return 0;
    return retainTaskSessionHistory(taskId, sessionKey);
  }).immediate();
}

function finalizeSessionTurn(data) {
  const db = ensureStorage();
  const taskId = safeId(data.taskId);
  let session;
  let missingPlatformReportSkills = [];
  db.transaction(() => {
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    if (task.lease_owner !== data.workerId || !['running', 'recovering', 'stopping'].includes(task.status)) {
      throw statusError(`Session ${taskId} lease or state is no longer owned by this worker`, 409);
    }
    const command = db.prepare('SELECT * FROM commands WHERE id=?').get(data.commandId);
    if (!command || command.task_id !== taskId || command.status !== 'processing' || command.worker_id !== data.workerId) {
      throw statusError(`Run command ${data.commandId} is no longer owned by this worker`, 409);
    }
    const turn = db.prepare('SELECT * FROM turns WHERE id=?').get(data.turnId);
    if (!turn || turn.task_id !== taskId || turn.status !== 'running') {
      throw statusError(`Turn ${data.turnId} is no longer active for session ${taskId}`, 409);
    }
    const attempt = db.prepare('SELECT * FROM attempts WHERE id=?').get(data.attemptId);
    const attemptAlreadyFinalized = Boolean(data.attemptAlreadyFinalized);
    const expectedAttemptStatus = attemptAlreadyFinalized ? 'failed' : 'running';
    if (!attempt || attempt.task_id !== taskId || attempt.turn_id !== data.turnId
      || attempt.worker_id !== data.workerId || attempt.status !== expectedAttemptStatus) {
      throw statusError(`Attempt ${data.attemptId} is no longer owned by this worker`, 409);
    }
    // Background detection is part of finalization ownership: a stale worker
    // must not create schedules after another worker has recovered the task.
    detectExternalAttemptsForTurn(taskId, data.turnId, data.attemptId);
    // If terminal evidence appears after a scheduled check's last observation,
    // keep one immediate collection Turn instead of dropping the handoff.
    reconcileExternalAttempts(taskId, { preserveTerminalSchedule: true });
    const finishedAt = String(data.finishedAt || nowIso());
    const requestedFinalStatus = String(data.finalStatus || 'failed');
    const attemptStatus = requestedFinalStatus === 'waiting_review'
      ? 'completed'
      : (requestedFinalStatus === 'stopped' ? 'cancelled' : requestedFinalStatus);
    if (!attemptAlreadyFinalized) {
      const attemptChanged = db.prepare(`
        UPDATE attempts SET status=?, exit_code=?, signal=?, error=?, finished_at=?
        WHERE id=? AND status='running' AND worker_id=?
      `).run(
        attemptStatus,
        data.exitCode ?? null,
        data.signal || null,
        attemptStatus === 'completed' ? '' : String(data.summary || ''),
        finishedAt,
        data.attemptId,
        data.workerId,
      );
      if (attemptChanged.changes !== 1) throw statusError(`Attempt ${data.attemptId} could not be finalized`, 409);
    }
    db.prepare(`
      UPDATE command_executions SET status=?,
        finished_at=CASE WHEN finished_at='' THEN ? ELSE finished_at END
      WHERE attempt_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')
    `).run(attemptStatus, finishedAt, data.attemptId);
    const turnChanged = db.prepare("UPDATE turns SET status=?, result=?, finished_at=? WHERE id=? AND status='running'")
      .run(
        requestedFinalStatus === 'waiting_review' ? 'completed' : requestedFinalStatus,
        String(data.resultText || data.summary || ''),
        finishedAt,
        data.turnId,
      );
    if (turnChanged.changes !== 1) throw statusError(`Turn ${data.turnId} could not be finalized`, 409);
    const scheduledJob = db.prepare("SELECT * FROM scheduled_jobs WHERE command_id=? AND status='dispatched'").get(data.commandId);
    if (scheduledJob) {
      if (requestedFinalStatus === 'waiting_review') {
        db.prepare(`
          UPDATE scheduled_jobs SET status='completed', lease_owner=NULL, lease_expires_at=NULL,
            last_error='', finished_at=?, updated_at=? WHERE id=? AND status='dispatched'
        `).run(finishedAt, finishedAt, scheduledJob.id);
        insertSessionWorklog(db, taskId, {
          turnId: data.turnId,
          kind: 'schedule.completed',
          message: `Completed scheduled background check ${Number(scheduledJob.sequence)}`,
          payload: { scheduledJobId: scheduledJob.id, externalAttemptId: scheduledJob.external_attempt_id },
        });
      } else {
        const activeExternal = Number(db.prepare(`
          SELECT COUNT(*) AS count FROM external_attempts WHERE task_id=? AND status='running'
        `).get(taskId).count);
        const retryCurrent = !activeExternal && Number(scheduledJob.attempt_count) < Number(scheduledJob.max_attempts);
        const retryAt = new Date(Date.now() + Math.min(300000, 30000 * Math.max(1, Number(scheduledJob.attempt_count)))).toISOString();
        db.prepare(`
          UPDATE scheduled_jobs SET status=?, due_at=?, lease_owner=NULL, lease_expires_at=NULL,
            command_id=NULL, last_error=?, finished_at=?, updated_at=? WHERE id=? AND status='dispatched'
        `).run(
          retryCurrent ? 'pending' : 'failed', retryCurrent ? retryAt : scheduledJob.due_at,
          String(data.summary || requestedFinalStatus), retryCurrent ? '' : finishedAt,
          finishedAt, scheduledJob.id,
        );
        insertSessionWorklog(db, taskId, {
          turnId: data.turnId,
          kind: retryCurrent ? 'schedule.retry_scheduled' : 'schedule.failed',
          level: 'warn',
          message: retryCurrent
            ? `Scheduled check failed and will retry at ${retryAt}`
            : `Scheduled check ${Number(scheduledJob.sequence)} failed`,
          payload: { scheduledJobId: scheduledJob.id, retryAt: retryCurrent ? retryAt : '', summary: String(data.summary || '') },
        });
      }
    }
    const tracked = trackingCounts(db, taskId);
    const ownedRuntimeActive = taskRuntimeActivity(db, taskId).active;
    const finalStatus = ownedRuntimeActive && requestedFinalStatus === 'stopped'
      ? 'stopping'
      : ((tracked.external || tracked.scheduled) && requestedFinalStatus !== 'stopped'
        ? 'waiting_scheduled'
        : requestedFinalStatus);
    const taskChanged = db.prepare(`
      UPDATE tasks SET status=?, current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
        summary=?, last_finished_at=?, archived_at='',
        archive_state=CASE WHEN workspace_mode='session-clone' AND ?<>'waiting_scheduled' THEN 'pending' ELSE archive_state END,
        last_error=?, recovery_state=?, retry_count=?, cancel_requested=0,
        recovery_count=CASE WHEN ?='waiting_review' THEN 0 ELSE recovery_count END,
        lease_owner=NULL, lease_expires_at=NULL, version=version+1, updated_at=?
      WHERE id=? AND lease_owner=? AND status IN ('running','recovering','stopping')
    `).run(
      finalStatus,
      String(data.summary || ''),
      finishedAt,
      finalStatus,
      ['waiting_review', 'waiting_scheduled', 'stopped'].includes(finalStatus) && requestedFinalStatus === 'waiting_review'
        ? ''
        : String(data.summary || ''),
      finalStatus === 'waiting_scheduled'
        ? 'scheduled_waiting'
        : (finalStatus === 'waiting_review' ? 'waiting_review' : (finalStatus === 'failed' && data.transient ? 'recoverable' : finalStatus)),
      Number(data.retryCount || 0),
      finalStatus,
      finishedAt,
      taskId,
      data.workerId,
    );
    if (taskChanged.changes !== 1) throw statusError(`Session ${taskId} could not be finalized`, 409);
    if (finalStatus === 'waiting_review') {
      missingPlatformReportSkills = missingTerminalPlatformReportSkillsForTask(db, taskId);
      // Publish the declared Run jobs before committing waiting_review, so
      // Session sealing cannot observe an empty archive queue in between.
      try {
        const registered = publishMissingRegisteredPytestReports(taskId);
        const covered = new Set(registered.map(report => report.skillId));
        missingPlatformReportSkills = missingPlatformReportSkills.filter(skillId => !covered.has(skillId));
      } catch (error) {
        insertSessionWorklog(db, taskId, { kind: 'skill.report.execution_fallback_failed', level: 'warn', actor: 'platform',
          message: `Could not register a missing execution report: ${String(error.message || error)}` });
      }
    }
    if (data.resultText) {
      insertSessionWorklog(db, taskId, {
        turnId: data.turnId,
        kind: 'session.turn.result',
        message: String(data.resultText),
        payload: { result: String(data.resultText) },
      });
    }
    insertSessionWorklog(db, taskId, {
      turnId: data.turnId,
      kind: finalStatus === 'waiting_scheduled'
        ? 'session.waiting_scheduled'
        : (finalStatus === 'waiting_review' ? 'session.waiting_review' : `session.${finalStatus}`),
      level: ['waiting_review', 'waiting_scheduled'].includes(finalStatus) ? 'info' : 'warn',
      message: finalStatus === 'waiting_scheduled'
        ? `${task.name}: Codex execution released; durable background checks remain scheduled`
        : (finalStatus === 'waiting_review'
        ? `${task.name}: turn completed and is waiting for operator review`
        : `${task.name}: ${data.summary || finalStatus}`),
      payload: {
        exitCode: data.exitCode ?? null,
        signal: data.signal || null,
        retryCount: Number(data.retryCount || 0),
        transient: Boolean(data.transient),
        activeExternalAttempts: tracked.external,
        activeScheduledJobs: tracked.scheduled,
      },
    });
    const commandStatus = requestedFinalStatus === 'waiting_review'
      ? 'completed'
      : (requestedFinalStatus === 'stopped' ? 'cancelled' : 'failed');
    const commandChanged = db.prepare(`
      UPDATE commands SET status=?, error=?, claim_expires_at='', finished_at=?
      WHERE id=? AND status='processing' AND worker_id=?
    `).run(
      commandStatus,
      commandStatus === 'completed' ? '' : String(data.summary || requestedFinalStatus),
      finishedAt,
      data.commandId,
      data.workerId,
    );
    if (commandChanged.changes !== 1) throw statusError(`Run command ${data.commandId} could not be finalized`, 409);
    session = enrichSessionsWithScheduling(
      db,
      [rowToSession(db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId))],
    )[0];
  }).immediate();
  publishMissingPlatformReports(taskId, data, missingPlatformReportSkills);
  return session;
}

function prepareSessionCompletion(sessionId, context = {}) {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  const identity = sessionOperationIdentity('complete', taskId, context);
  return db.transaction(() => {
    const receipt = readSessionOperationReceipt(db, identity);
    if (receipt) return { replayed: true, session: receipt };
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    assertExpectedTaskGeneration(task, identity);
    assertTaskMediaCleanupIdle(db, task);
    if (context.preparedTaskCreatedAt && task.created_at !== context.preparedTaskCreatedAt) {
      throw statusError('Task was replaced after this completion was prepared', 409);
    }
    if (task.status === 'completed') {
      const session = rowToSession(task);
      writeSessionOperationReceipt(db, identity, task.created_at, session, context);
      return { replayed: true, session };
    }
    if (!['waiting_review', 'waiting_input'].includes(task.status)) {
      throw statusError('Only a reviewed task can be completed', 409);
    }
    const tracked = trackingCounts(db, taskId);
    if (tracked.external || tracked.scheduled) {
      throw statusError('Task still has background executions or scheduled checks', 409);
    }
    if (db.prepare(`
      SELECT 1 FROM skill_report_artifact_jobs
      WHERE task_id=? AND status IN ('pending','processing','retry') LIMIT 1
    `).get(taskId)) {
      throw statusError('Task still has report artifacts awaiting archival', 409);
    }
    if (taskRuntimeActivity(db, taskId).active) {
      throw statusError('Task still has owned runtime processes or threads', 409);
    }
    return { replayed: false, session: rowToSession(task), taskCreatedAt: task.created_at };
  }).immediate();
}

function completeSession(sessionId, context = {}) {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  const identity = sessionOperationIdentity('complete', taskId, context);
  return db.transaction(() => {
    const plan = prepareSessionCompletion(taskId, context);
    if (plan.replayed) return plan.session;
    if (plan.session.workspaceMode === 'session-clone' && plan.session.archiveState !== 'archived') {
      throw statusError('Session files are awaiting in-place archive verification', 409);
    }
    const now = nowIso();
    db.prepare(`
      UPDATE tasks SET status='completed', archived_at=?, recovery_state='archived',
        lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
        version=version+1, updated_at=? WHERE id=?
    `).run(now, now, taskId);
    insertSessionWorklog(db, taskId, {
      kind: 'session.completed',
      message: `Completed and archived task session ${taskId}`,
      actor: context.actor || 'operator', requestId: context.requestId || '',
    });
    const session = rowToSession(db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
    writeSessionOperationReceipt(db, identity, plan.taskCreatedAt, session, context);
    return session;
  }).immediate();
}

function resetSession(sessionId, context = {}) {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  const identity = sessionOperationIdentity('reset', taskId, context);
  let session;
  db.transaction(() => {
    const receipt = readSessionOperationReceipt(db, identity);
    if (receipt) {
      session = receipt;
      return;
    }
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    assertTaskNotInCycleDeletion(db, taskId);
    assertExpectedTaskGeneration(task, identity);
    assertTaskMediaCleanupIdle(db, task);
    assertInteractiveCliReleased(db, taskId);
    if (ACTIVE_STATUSES.includes(task.status)) {
      throw statusError('Stop the active task before resetting its Session', 409);
    }
    if (task.current_pid || task.lease_owner || task.lease_expires_at) {
      throw statusError('Task runtime ownership must be released before resetting its Session', 409);
    }
    if (db.prepare(`
      SELECT 1 FROM commands
      WHERE task_id=? AND status IN ('pending','processing') LIMIT 1
    `).get(taskId)) {
      throw statusError('Task still has an active run command', 409);
    }
    if (db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND status='running' LIMIT 1").get(taskId)) {
      throw statusError('Task still has a running Attempt', 409);
    }
    const tracked = trackingCounts(db, taskId);
    if (tracked.external || tracked.scheduled) {
      throw statusError('Task still has background executions or scheduled checks', 409);
    }
    if (taskRuntimeActivity(db, taskId).active) {
      throw statusError('Task still has owned runtime processes or threads', 409);
    }

    const previousSessionKey = String(task.persistent_session_key || '').trim();
    if (previousSessionKey && db.prepare(`
      SELECT 1 FROM bridge_cleanup_jobs
      WHERE task_id=? AND task_created_at=? AND session_key=? AND status='processing'
    `).get(taskId, task.created_at, previousSessionKey)) {
      throw statusError('The current task Runtime is already being reclaimed', 409);
    }
    if (previousSessionKey) {
      enqueueBridgeCleanupJob(db, task, 'deleted', context);
      db.prepare(`
        UPDATE bridge_cleanup_jobs SET reason='deleted', updated_at=?
        WHERE task_id=? AND task_created_at=? AND session_key=?
          AND status IN ('pending','retry')
      `).run(nowIso(), taskId, task.created_at, previousSessionKey);
    }

    const now = nowIso();
    db.prepare(`
      UPDATE tasks SET status='idle', summary='', last_run_at='', last_finished_at='',
        archived_at='', current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
        persistent_session_key='', retry_count=0, recovery_count=0, last_brief='', last_error='',
        recovery_state='reset', lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
        version=version+1, updated_at=? WHERE id=?
    `).run(now, taskId);
    insertSessionWorklog(db, taskId, {
      kind: 'session.reset', level: 'warn',
      message: `Reset the current Codex Session for task ${taskId}`,
      payload: { previousStatus: task.status, runtimeCleanupQueued: Boolean(previousSessionKey) },
      actor: context.actor || 'operator', requestId: context.requestId || '',
    });
    session = rowToSession(db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId));
    writeSessionOperationReceipt(db, identity, task.created_at, session, context);
  }).immediate();
  return session;
}

function restoreCompletedSession(sessionId, context = {}) {
  const db = ensureStorage();
  const taskId = safeId(sessionId);
  const identity = sessionOperationIdentity('restore', taskId, context);
  let session;
  db.transaction(() => {
    const receipt = readSessionOperationReceipt(db, identity);
    if (receipt) {
      session = receipt;
      return;
    }
    assertNoPlatformMaintenance(db);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    if (!task) throw statusError(`Session ${taskId} not found`, 404);
    assertTaskNotInCycleDeletion(db, taskId);
    assertExpectedTaskGeneration(task, identity);
    assertTaskMediaCleanupIdle(db, task);
    if (task.status !== 'completed') throw statusError('Only a completed task can be restored', 409);
    if (!String(task.persistent_session_key || '').trim()) {
      throw statusError('The completed task does not have a resumable Codex Session', 409);
    }
    const cleanup = db.prepare(`
      SELECT id, status FROM bridge_cleanup_jobs
      WHERE task_id=? AND task_created_at=? AND session_key=?
      ORDER BY created_at DESC LIMIT 1
    `).get(taskId, task.created_at, task.persistent_session_key);
    if (cleanup?.status === 'processing') {
      throw statusError('The completed task Runtime is currently being reclaimed', 409);
    }
    if (cleanup?.status === 'completed') {
      throw statusError('The completed task Runtime has already been reclaimed', 409);
    }
    if (cleanup) {
      db.prepare("DELETE FROM bridge_cleanup_jobs WHERE id=? AND status IN ('pending','retry')").run(cleanup.id);
      appendAuditEvent({
        scope: 'runtime', taskId, entityType: 'bridge_cleanup', entityId: cleanup.id,
        kind: 'bridge.session.cleanup.cancelled',
        message: `Cancelled Bridge Session cleanup while restoring ${taskId}`,
        actor: context.actor || 'operator', requestId: context.requestId || '',
      }, db);
    }
    const now = nowIso();
    db.prepare(`
      UPDATE tasks SET status='waiting_input', archived_at='', recovery_state='restored',
        version=version+1, updated_at=? WHERE id=? AND status='completed'
    `).run(now, taskId);
    insertSessionWorklog(db, taskId, {
      kind: 'session.restored',
      message: `Restored archived task session ${taskId}`,
      actor: context.actor || 'operator', requestId: context.requestId || '',
    });
    session = rowToSession(db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId));
    writeSessionOperationReceipt(db, identity, task.created_at, session, context);
  }).immediate();
  return session;
}

function recoverExpiredTasks() {
  const db = ensureStorage();
  const now = nowIso();
  const recovered = [];
  const stoppingCleanup = [];
  db.transaction(() => {
    for (const row of db.prepare('SELECT key,value FROM metadata WHERE key GLOB ?').all(INTERACTIVE_CLI_KEY_PREFIX + '*')) {
      const record = parseJson(row.value, null);
      const task = record ? db.prepare('SELECT * FROM tasks WHERE id=?').get(record.taskId) : null;
      if (!task || task.created_at !== record.taskCreatedAt || task.persistent_session_key !== record.sessionKey) {
        db.prepare('DELETE FROM metadata WHERE key=?').run(row.key);
      } else if (!interactiveCliOwnerIsAlive(record)) {
        // Keep the ownership record until Web has drained its PTY group and
        // detached runtime. Removing it here would allow an overlapping resume.
        if (!record.orphaned) {
          record.orphaned = true;
          db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(record), row.key);
          const nextStatus = task.status === 'stopping' ? 'stopping' : record.state === 'running' ? 'interrupted' : task.status;
          db.prepare(`UPDATE tasks SET status=?,recovery_state='interactive_cli_owner_lost',
            lease_owner=NULL,lease_expires_at=NULL,version=version+1,updated_at=? WHERE id=?`).run(nextStatus, now, task.id);
        }
      }
    }
    const rows = db.prepare(`
      SELECT * FROM tasks
      WHERE (
        status IN ('running', 'recovering', 'stopping')
        AND (lease_expires_at IS NULL OR lease_expires_at < ?)
      ) OR (
        status = 'interrupted' AND auto_resume = 1
        AND recovery_count < max_retries
        AND recovery_state NOT LIKE 'interactive_cli_%'
      )
    `).all(now);
    for (const task of rows) {
      if (taskMediaCleanupLease(db, task) || taskDeletionState.preparation(db, task)) continue;
      if (task.recovery_state.startsWith('interactive_cli_')) {
        const key = INTERACTIVE_CLI_KEY_PREFIX + task.id;
        const record = parseJson(db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value, null);
        if (record?.taskCreatedAt === task.created_at && !interactiveCliOwnerIsAlive(record)) continue;
        // The owning Web drains detached CLI helpers after PTY exit. A dead
        // group alone does not prove it is safe to release execution ownership.
        if (record?.taskCreatedAt === task.created_at && interactiveCliOwnerIsAlive(record)) {
          record.expiresAt = new Date(Date.now() + INTERACTIVE_CLI_LEASE_MS).toISOString();
          db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(record), key);
          db.prepare('UPDATE tasks SET lease_expires_at=? WHERE id=? AND lease_owner=?')
            .run(record.expiresAt, task.id, record.owner);
          continue;
        }
        db.prepare('DELETE FROM metadata WHERE key=?').run(key);
        db.prepare(`UPDATE tasks SET status='interrupted',recovery_state='interactive_cli_interrupted',
          lease_owner=NULL,lease_expires_at=NULL,version=version+1,updated_at=? WHERE id=?`).run(now, task.id);
        insertSessionWorklog(db, task.id, { kind: 'session.interactive_cli.state', level: 'warn',
          message: 'Interactive CLI exited without a live owner; waiting for explicit recovery.',
          payload: { status: 'interrupted' } });
        recovered.push({ id: task.id, resumed: false, status: 'interrupted' });
        continue;
      }
      const scheduledJob = db.prepare(`
        SELECT j.* FROM scheduled_jobs j
        JOIN commands c ON c.id=j.command_id
        WHERE j.task_id=? AND j.status='dispatched' AND c.status='processing'
        ORDER BY j.updated_at DESC LIMIT 1
      `).get(task.id);
      const interruptedStatus = task.status === 'stopping' ? 'cancelled' : 'interrupted';
      const interruptedMessage = task.status === 'stopping' ? 'Stopped after worker interruption' : 'Worker lease expired';
      db.prepare(`
        UPDATE command_executions SET status=?, finished_at=CASE WHEN finished_at='' THEN ? ELSE finished_at END
        WHERE task_id=? AND attempt_id IN (
          SELECT id FROM attempts WHERE task_id=? AND status='running'
        ) AND status NOT IN ('completed','failed','cancelled','interrupted')
      `).run(interruptedStatus, now, task.id, task.id);
      db.prepare(`
        UPDATE attempts SET status=?, error=?, finished_at=?
        WHERE task_id=? AND status='running'
      `).run(interruptedStatus, interruptedMessage, now, task.id);
      db.prepare(`
        UPDATE turns SET status=?, result=?, finished_at=?
        WHERE task_id=? AND status='running'
      `).run(task.status === 'stopping' ? 'stopped' : 'interrupted', interruptedMessage, now, task.id);
      db.prepare(`
        UPDATE commands SET status=?, error=?, claim_expires_at='', finished_at=?
        WHERE task_id=? AND status='processing'
      `).run(
        task.status === 'stopping' ? 'cancelled' : 'failed',
        task.status === 'stopping' ? interruptedMessage : 'Worker lease expired',
        now,
        task.id,
      );
      if (task.status === 'stopping') {
        const runtime = taskRuntimeActivity(db, task.id);
        if (runtime.active) {
          db.prepare(`
            UPDATE tasks SET recovery_state='stopping', current_pid=NULL,
              current_pid_start_ticks='', current_process_group_id=NULL,
              lease_owner=NULL, lease_expires_at=NULL, cancel_requested=1,
              version=version+1, updated_at=? WHERE id=? AND status='stopping'
          `).run(now, task.id);
          stoppingCleanup.push({ taskId: task.id, taskCreatedAt: task.created_at, externalProcesses: runtime.externalProcesses });
          recovered.push({ id: task.id, resumed: false, status: 'stopping' });
          continue;
        }
        db.prepare(`
          UPDATE tasks SET status='stopped', recovery_state='stopped', current_pid=NULL,
            current_pid_start_ticks='', current_process_group_id=NULL,
            lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
            version=version+1, updated_at=? WHERE id=?
        `).run(now, task.id);
        recovered.push({ id: task.id, resumed: false, status: 'stopped' });
        insertSessionWorklog(db, task.id, {
          kind: 'session.stopped',
          level: 'warn',
          message: 'Task session stopped after worker interruption.',
          payload: {
            reason: 'worker_lease_expired',
            recoveryCount: Number(task.recovery_count || 0),
            maxRetries: Number(task.max_retries || 0),
          },
        });
        continue;
      }
      if (scheduledJob) {
        const retryAt = new Date(Date.now() + 30000).toISOString();
        db.prepare(`
          UPDATE scheduled_jobs SET status='pending', due_at=?, lease_owner=NULL, lease_expires_at=NULL,
            command_id=NULL, last_error='Recovered scheduled check after worker lease expiry',
            finished_at='', updated_at=? WHERE id=? AND status='dispatched'
        `).run(retryAt, now, scheduledJob.id);
        db.prepare(`
          UPDATE tasks SET status='waiting_scheduled', recovery_state='scheduled_recovered', current_pid=NULL,
            current_pid_start_ticks='', current_process_group_id=NULL,
            lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
            version=version+1, updated_at=? WHERE id=?
        `).run(now, task.id);
        recovered.push({ id: task.id, resumed: true, status: 'waiting_scheduled' });
        insertSessionWorklog(db, task.id, {
          kind: 'schedule.recovered', level: 'warn',
          message: 'Recovered a scheduled background check after worker interruption.',
          payload: { scheduledJobId: scheduledJob.id, retryAt, reason: 'worker_lease_expired' },
        });
        continue;
      }
      if (task.auto_resume && Number(task.recovery_count || 0) < Number(task.max_retries || 0)) {
        const commandId = eventId('recovery');
        db.prepare(`
          INSERT INTO commands(id, task_id, type, input, idempotency_key, status, created_at)
          VALUES (?, ?, 'recovery', ?, ?, 'pending', ?)
        `).run(commandId, task.id, 'Recover the interrupted task from its latest completed action.', commandId, now);
        db.prepare(`
          UPDATE tasks SET status='queued', recovery_state='recovery_queued', current_pid=NULL,
            current_pid_start_ticks='', current_process_group_id=NULL,
            lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
            recovery_count=recovery_count+1, version=version+1, updated_at=? WHERE id=?
        `).run(now, task.id);
        recovered.push({ id: task.id, resumed: true, status: 'queued' });
      } else {
        db.prepare(`
          UPDATE tasks SET status='interrupted', recovery_state=?, current_pid=NULL,
            current_pid_start_ticks='', current_process_group_id=NULL,
            lease_owner=NULL, lease_expires_at=NULL, cancel_requested=0,
            version=version+1, updated_at=? WHERE id=?
        `).run(task.auto_resume ? 'retry_exhausted' : 'recoverable', now, task.id);
        recovered.push({ id: task.id, resumed: false, status: 'interrupted' });
      }
      insertSessionWorklog(db, task.id, {
        kind: task.status === 'stopping'
          ? 'session.stopped'
          : (task.auto_resume && Number(task.recovery_count || 0) < Number(task.max_retries || 0)
            ? 'session.resume.queued'
            : 'session.interrupted'),
        level: 'warn',
        message: task.status === 'stopping'
          ? 'Task session stopped after worker interruption.'
          : (task.auto_resume && Number(task.recovery_count || 0) < Number(task.max_retries || 0)
            ? 'Queued automatic session recovery after worker interruption.'
            : (task.auto_resume
              ? 'Task session interrupted after automatic recovery attempts were exhausted.'
              : 'Task session interrupted after worker lease expired.')),
        payload: {
          reason: 'worker_lease_expired',
          recoveryCount: Number(task.recovery_count || 0),
          maxRetries: Number(task.max_retries || 0),
        },
      });
    }
    const orphanedExternalAttempts = db.prepare(`
      SELECT e.* FROM external_attempts e
      JOIN tasks t ON t.id=e.task_id
      WHERE t.status='waiting_scheduled' AND e.status='running'
        AND NOT EXISTS (
          SELECT 1 FROM scheduled_jobs j
          WHERE j.external_attempt_id=e.id AND j.generation=e.generation
            AND j.status IN ('pending','leased','dispatched')
        )
      ORDER BY e.created_at, e.id
    `).all();
    for (const row of orphanedExternalAttempts) {
      const attempt = rowToExternalAttempt(row);
      const job = insertScheduledJob(db, attempt, now);
      db.prepare(`
        UPDATE tasks SET recovery_state='scheduled_recovered', version=version+1, updated_at=?
        WHERE id=? AND status='waiting_scheduled'
      `).run(now, row.task_id);
      insertSessionWorklog(db, row.task_id, {
        kind: 'schedule.recovered', level: 'warn',
        message: 'Recreated a missing durable background check.',
        payload: {
          scheduledJobId: job.id,
          externalAttemptId: row.id,
          generation: Number(row.generation),
          dueAt: job.dueAt,
          reason: 'missing_active_schedule',
        },
      });
    }
    const strandedTasks = db.prepare(`
      SELECT t.* FROM tasks t
      WHERE t.status='waiting_scheduled'
        AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='${INTERACTIVE_CLI_KEY_PREFIX}' || t.id)
        AND NOT EXISTS (
          SELECT 1 FROM external_attempts e
          WHERE e.task_id=t.id AND e.status='running'
        )
        AND NOT EXISTS (
          SELECT 1 FROM scheduled_jobs j
          WHERE j.task_id=t.id AND j.status IN ('pending','leased','dispatched')
        )
      ORDER BY t.created_at, t.id
    `).all();
    for (const task of strandedTasks) {
      const runtime = taskRuntimeActivity(db, task.id);
      if (runtime.active) {
        for (const external of runtime.externalProcesses.slice(0, 1)) {
          const row = db.prepare('SELECT * FROM external_attempts WHERE id=?').get(external.externalAttemptId);
          if (!row) continue;
          db.prepare(`
            UPDATE external_attempts SET status='running', finished_at='', updated_at=? WHERE id=?
          `).run(now, row.id);
          refreshStepRunStatus(db, row.step_run_id);
          insertScheduledJob(db, rowToExternalAttempt({ ...row, status: 'running', finished_at: '', updated_at: now }), now);
        }
        continue;
      }
      const changed = db.prepare(`
        UPDATE tasks SET status='waiting_review', recovery_state='waiting_review',
          current_pid=NULL, current_pid_start_ticks='', current_process_group_id=NULL,
          lease_owner=NULL, lease_expires_at=NULL,
          version=version+1, updated_at=?
        WHERE id=? AND status='waiting_scheduled'
      `).run(now, task.id);
      if (!changed.changes) continue;
      insertSessionWorklog(db, task.id, {
        kind: 'session.waiting_review', level: 'warn',
        message: `${task.name}: repaired a scheduled wait with no remaining background work`,
        payload: {
          reason: 'tracking_state_recovered',
          activeExternalAttempts: 0,
          activeScheduledJobs: 0,
        },
      });
    }
  }).immediate();
  for (const cleanup of stoppingCleanup) {
    terminateTrackedExternalProcesses(cleanup.taskId, cleanup.externalProcesses,
      { actor: 'system', expectedTaskCreatedAt: cleanup.taskCreatedAt });
  }
  return recovered;
}

function materializeSkillSnapshot(snapshotId) {
  const db = ensureStorage();
  const snapshot = db.prepare('SELECT * FROM skill_snapshots WHERE id = ?').get(snapshotId);
  if (!snapshot) return null;
  const entries = db.prepare('SELECT * FROM skill_snapshot_entries WHERE snapshot_id = ? ORDER BY skill_id').all(snapshotId);
  const fileRows = db.prepare(`
    SELECT * FROM skill_snapshot_files WHERE snapshot_id=? ORDER BY skill_id, file_path
  `).all(snapshotId);
  const filesBySkill = new Map(entries.map((entry) => [entry.skill_id, []]));
  for (const row of fileRows) {
    filesBySkill.get(row.skill_id)?.push({
      path: row.file_path,
      content: Buffer.from(row.content),
      mode: Number(row.mode),
      contentHash: row.content_hash,
    });
  }
  const taskSnapshotDir = path.join(SKILL_SNAPSHOTS_DIR, safeId(snapshot.task_id));
  const snapshotDir = path.join(taskSnapshotDir, snapshot.id);
  const manifest = {
    id: snapshot.id,
    taskId: snapshot.task_id,
    contentHash: snapshot.content_hash,
    createdAt: snapshot.created_at,
    skills: entries.map((entry) => ({
      id: entry.skill_id,
      name: entry.name,
      origin: entry.origin,
      version: Number(entry.version),
      contentHash: entry.content_hash,
      files: (filesBySkill.get(entry.skill_id) || []).map((file) => ({
        path: file.path,
        mode: file.mode,
        contentHash: file.contentHash,
      })),
    })),
  };
  const expectedNames = new Set(['manifest.json', ...entries.map((entry) => safeId(entry.skill_id))]);
  let valid = false;
  try {
    const snapshotStat = fs.lstatSync(snapshotDir);
    valid = snapshotStat.isDirectory() && !snapshotStat.isSymbolicLink();
    const names = valid ? fs.readdirSync(snapshotDir) : [];
    valid = valid && names.length === expectedNames.size && names.every((name) => expectedNames.has(name));
    const manifestPath = path.join(snapshotDir, 'manifest.json');
    const manifestStat = valid ? fs.lstatSync(manifestPath) : null;
    const storedManifest = manifestStat?.isFile() && !manifestStat.isSymbolicLink()
      ? readJson(manifestPath, null)
      : null;
    valid = valid && (snapshotStat.mode & 0o777) === 0o500
      && (manifestStat?.mode & 0o777) === 0o400
      && JSON.stringify(storedManifest) === JSON.stringify(manifest);
    for (const entry of entries) {
      if (!valid) break;
      const skillDir = path.join(snapshotDir, safeId(entry.skill_id));
      const expectedFiles = filesBySkill.get(entry.skill_id) || [];
      const actualFiles = [];
      const visit = (directory, relativeDirectory = '') => {
        const directoryStat = fs.lstatSync(directory);
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || (directoryStat.mode & 0o777) !== 0o500) {
          throw new Error('Invalid snapshot directory');
        }
        for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
          const relativePath = relativeDirectory ? `${relativeDirectory}/${item.name}` : item.name;
          const absolutePath = path.join(directory, item.name);
          if (item.isSymbolicLink()) throw new Error('Invalid snapshot link');
          if (item.isDirectory()) visit(absolutePath, relativePath);
          else if (item.isFile()) actualFiles.push({ relativePath, absolutePath });
          else throw new Error('Invalid snapshot entry');
        }
      };
      visit(skillDir);
      valid = actualFiles.length === expectedFiles.length;
      for (const file of expectedFiles) {
        if (!valid) break;
        const actual = actualFiles.find((item) => item.relativePath === file.path);
        const stat = actual ? fs.lstatSync(actual.absolutePath) : null;
        const expectedMode = file.mode & 0o111 ? 0o500 : 0o400;
        valid = Boolean(stat?.isFile() && !stat.isSymbolicLink()
          && (stat.mode & 0o777) === expectedMode
          && hashBuffer(fs.readFileSync(actual.absolutePath)) === file.contentHash);
      }
    }
  } catch {
    valid = false;
  }

  if (!valid) {
    ensureManagedDirectory(SKILL_SNAPSHOTS_DIR, {
      label: 'Skill snapshot storage root',
    });
    ensureManagedDirectory(taskSnapshotDir, {
      label: 'Task Skill snapshot directory',
    });
    const materializingDir = path.join(taskSnapshotDir, `.${snapshot.id}.materializing-${crypto.randomUUID()}`);
    const staleDir = path.join(taskSnapshotDir, `.${snapshot.id}.stale-${crypto.randomUUID()}`);
    let stagedExisting = false;
    try {
      ensureManagedDirectory(materializingDir, {
        label: 'Skill snapshot materializing directory',
      });
      for (const entry of entries) {
        const skillDir = path.join(materializingDir, safeId(entry.skill_id));
        ensureManagedDirectory(skillDir, {
          label: 'Materialized Skill directory',
        });
        for (const file of filesBySkill.get(entry.skill_id) || []) {
          const filePath = path.join(skillDir, ...file.path.split('/'));
          ensureManagedDirectory(path.dirname(filePath), {
            recursive: true,
            label: 'Materialized Skill child directory',
          });
          writeManagedFile(filePath, file.content, {
            exclusive: true,
            mode: file.mode & 0o111 ? 0o500 : 0o400,
            label: 'Materialized Skill file',
          });
        }
        const lockDirectories = (directory) => {
          for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
            if (item.isDirectory()) lockDirectories(path.join(directory, item.name));
          }
          fs.chmodSync(directory, 0o500);
        };
        lockDirectories(skillDir);
      }
      writeManagedFile(path.join(materializingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), {
        exclusive: true,
        mode: 0o400,
        label: 'Skill snapshot manifest',
      });
      fs.chmodSync(materializingDir, 0o500);
      if (pathEntryExists(snapshotDir)) {
        fs.renameSync(snapshotDir, staleDir);
        stagedExisting = true;
      }
      fs.renameSync(materializingDir, snapshotDir);
      if (stagedExisting) removeTree(staleDir);
    } catch (error) {
      try {
        if (!pathEntryExists(snapshotDir) && stagedExisting && pathEntryExists(staleDir)) fs.renameSync(staleDir, snapshotDir);
        if (pathEntryExists(materializingDir)) removeTree(materializingDir);
      } catch {}
      throw error;
    }
  }
  return {
    id: snapshot.id,
    taskId: snapshot.task_id,
    contentHash: snapshot.content_hash,
    path: snapshotDir,
    skills: entries.map((entry) => ({
      id: entry.skill_id, name: entry.name, origin: entry.origin,
      version: Number(entry.version), contentHash: entry.content_hash,
      fileCount: (filesBySkill.get(entry.skill_id) || []).length,
    })),
  };
}

function ensureTaskSkillSnapshot(taskId) {
  refreshSourceSkills();
  const db = ensureStorage();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(safeId(taskId));
  if (!task) throw statusError(`Session ${taskId} not found`, 404);
  if (task.skill_snapshot_id) return materializeSkillSnapshot(task.skill_snapshot_id);
  const skills = db.prepare(`
    SELECT s.*, v.content FROM skills s
    JOIN skill_versions v ON v.skill_id=s.id AND v.version=s.current_version
    WHERE s.enabled=1 ORDER BY s.id
  `).all();
  const digest = hashContent(JSON.stringify(skills.map((skill) => [skill.id, skill.current_version, skill.content_hash])));
  const snapshotId = `snapshot-${safeId(task.id)}-${digest.slice(0, 16)}`;
  const now = nowIso();
  db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO skill_snapshots(id, task_id, content_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(snapshotId, task.id, digest, now);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO skill_snapshot_entries
        (snapshot_id, skill_id, version, origin, name, content, content_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFile = db.prepare(`
      INSERT OR IGNORE INTO skill_snapshot_files
        (snapshot_id, skill_id, file_path, content, mode, content_hash)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const skill of skills) {
      insert.run(snapshotId, skill.id, skill.current_version, skill.origin, skill.name, skill.content, skill.content_hash);
      for (const file of skillVersionFiles(db, skill.id, skill.current_version)) {
        insertFile.run(snapshotId, skill.id, file.path, file.content, file.mode, file.contentHash);
      }
    }
    db.prepare('UPDATE tasks SET skill_snapshot_id=?, version=version+1, updated_at=? WHERE id=?')
      .run(snapshotId, now, task.id);
  }).immediate();
  return materializeSkillSnapshot(snapshotId);
}

function hasActiveSessions(dbOverride = null) {
  const db = dbOverride || ensureStorage();
  const placeholders = ACTIVE_STATUSES.map(() => '?').join(',');
  return Boolean(db.prepare(`SELECT 1 FROM tasks WHERE status IN (${placeholders}) LIMIT 1`).get(...ACTIVE_STATUSES));
}

function hasExternalArchivesInProgress(dbOverride = null) {
  const db = dbOverride || ensureStorage();
  return Boolean(db.prepare(`
    SELECT 1 FROM external_attempts
    WHERE archive_status='archiving' OR archive_verify_status='verifying' LIMIT 1
  `).get());
}

function decodeBundleSkillFiles(skill) {
  if (skill.files == null) return skill;
  if (!Array.isArray(skill.files)) throw statusError(`Skill ${skill.id} files must be an array`, 400);
  const decoded = skill.files.map((file) => {
    if (!file || typeof file !== 'object' || Array.isArray(file)
      || typeof file.path !== 'string' || typeof file.contentBase64 !== 'string'
      || (file.mode != null && !Number.isInteger(file.mode))) {
      throw statusError(`Skill ${skill.id} contains an invalid file entry`, 400);
    }
    const encoded = file.contentBase64;
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw statusError(`Skill ${skill.id} contains invalid base64 content`, 400);
    }
    return { path: file.path, content: Buffer.from(encoded, 'base64'), mode: file.mode };
  });
  return { ...skill, files: normalizeSkillFiles(decoded, skill.content) };
}

function exportConfigBundle() {
  const db = ensureStorage();
  return {
    format: 'codex-ops-bundle',
    version: 4,
    exportedAt: nowIso(),
    skills: listManagedSkills().map((skill) => {
      const exported = {
        id: skill.id,
        name: skill.name,
        category: skill.category,
        description: skill.description,
        tags: skill.tags,
        enabled: skill.enabled,
        content: skill.content,
      };
      const files = skillVersionFiles(db, skill.id, skill.version);
      if (files.length > 1) {
        exported.files = files.map((file) => ({
          path: file.path,
          mode: file.mode,
          contentBase64: file.content.toString('base64'),
        }));
      }
      return exported;
    }),
    sessions: listSessions().filter((session) => session.status !== 'completed').map((session) => ({
      id: session.id,
      name: session.name,
      objective: session.objective,
      workingDir: session.workspaceMode === 'session-clone' || usesTaskControlWorkspace(session) ? '.' : session.workingDir,
      ...(session.workspaceMode === 'session-clone'
        ? { workspaceMode: session.workspaceMode, sourceMode: session.sourceMode }
        : {}),
      notes: session.notes,
      project: session.project,
      tags: session.tags,
      testType: session.testType,
      enabled: session.enabled,
      autoResume: session.autoResume,
      maxRetries: session.maxRetries,
    })),
  };
}

function importConfigBundle(bundle, mode = 'merge', context = {}) {
  if (!bundle || bundle.format !== 'codex-ops-bundle') throw statusError('Unsupported bundle format', 400);
  if (![3, 4].includes(bundle.version)) throw statusError('Only config bundle versions 3 and 4 are supported', 400);
  if (!['merge', 'replace'].includes(mode)) throw statusError('Import mode must be merge or replace', 400);
  if (hasActiveSessions()) throw statusError('Stop all active sessions before importing configuration', 409);
  if (hasExternalArchivesInProgress()) {
    throw statusError('Wait for background log archival before importing configuration', 409);
  }
  const db = ensureStorage();
  if (bundle.skills != null && !Array.isArray(bundle.skills)) throw statusError('Bundle skills must be an array', 400);
  if (bundle.sessions != null && !Array.isArray(bundle.sessions)) throw statusError('Bundle sessions must be an array', 400);
  const skills = (Array.isArray(bundle.skills) ? bundle.skills : []).map(decodeBundleSkillFiles);
  const sessions = Array.isArray(bundle.sessions) ? bundle.sessions : [];
  if (skills.length > 5000 || sessions.length > 5000) throw statusError('Bundle contains too many entries', 400);
  const skillIds = new Set();
  const sessionIds = new Set();
  for (const skill of skills) {
    validateSkillBody(skill, { creating: true, requireId: true });
    const skillId = canonicalManagedSkillId(skill.id);
    if (skillIds.has(skillId)) throw statusError(`Duplicate imported skill id: ${skillId}`, 400);
    skillIds.add(skillId);
  }
  for (const session of sessions) {
    validateTaskBody(session, { creating: true, requireId: true });
    const sessionId = canonicalTaskId(session?.id);
    if (sessionIds.has(sessionId)) throw statusError(`Duplicate imported session id: ${sessionId}`, 400);
    sessionIds.add(sessionId);
    if (session.workspaceMode !== 'session-clone') resolveWorkingDir(session.workingDir || '.');
    if (ACTIVE_STATUSES.includes(String(session.status || 'idle'))) {
      throw statusError(`Session ${session.id} has an active status that cannot be imported`, 400);
    }
  }
  refreshSourceSkills();
  const completedTaskIds = new Set(db.prepare("SELECT id FROM tasks WHERE status='completed'").all().map((row) => row.id));
  if (mode === 'replace') {
    const collision = [...sessionIds].find((id) => completedTaskIds.has(id));
    if (collision) throw statusError(`Imported session ${collision} conflicts with immutable completed history`, 409);
  }
  const result = {
    mode,
    importedAt: nowIso(),
    counts: { skills: skills.length, sessions: sessions.length },
    preservedCompletedSessions: mode === 'replace' ? completedTaskIds.size : 0,
  };
  let removedTaskIds = [];
  let stagedFiles = [];
  try {
    db.transaction(() => {
      assertNoPlatformMaintenance(db);
      if (hasActiveSessions(db)) throw statusError('Stop all active sessions before importing configuration', 409);
      const cleanupActivity = platformActivityCountsFromDatabase(db);
      if (cleanupActivity.mediaCleanups || cleanupActivity.taskFilePreparations) throw statusError('Wait for Task file cleanup before importing configuration', 409);
      if (hasExternalArchivesInProgress(db)) {
        throw statusError('Wait for background log archival before importing configuration', 409);
      }
      const activity = platformActivityCountsFromDatabase(db);
      if (Object.values(activity).some(count => count > 0)) {
        const busy = Object.entries(activity).filter(([, count]) => count > 0).map(([key, count]) => `${key}=${count}`).join(', ');
        throw statusError(`Wait for platform activity before importing configuration: ${busy}`, 409);
      }
      for (const task of db.prepare('SELECT id,created_at FROM tasks').all()) {
        assertTaskMediaCleanupIdle(db, task);
        if (taskRuntimeActivity(db, task.id).active) throw statusError(`Task ${task.id} still has owned runtime processes`, 409);
      }
      if (mode === 'replace') {
        const removedTasks = db.prepare("SELECT id, created_at, workspace_mode FROM tasks WHERE status<>'completed'").all();
        removedTaskIds = removedTasks.map((row) => row.id);
        for (const task of removedTasks) stagedFiles.push(...stageTaskFilesForDeletion(db, task.id, task.created_at, task.workspace_mode, [], removedTaskIds));
        db.prepare("DELETE FROM tasks WHERE status<>'completed'").run();
        db.prepare("DELETE FROM skills WHERE origin='managed'").run();
      }
      for (const skill of skills) saveSkill(skill.id, skill, context);
      for (const session of sessions) {
        saveSession(session.id, {
          ...session,
          status: 'idle',
          summary: '',
          runCount: 0,
          persistentSessionKey: '',
          lastRunAt: '',
          lastFinishedAt: '',
          archivedAt: '',
          lastBrief: '',
          lastError: '',
          recoveryState: 'idle',
        }, context);
      }
      appendAuditEvent({
        scope: 'config', entityType: 'bundle', entityId: 'config',
        kind: 'bundle.imported', message: `Imported config bundle in ${mode} mode`, payload: result,
        actor: context.actor || 'operator', requestId: context.requestId || '',
      }, db);
    }).immediate();
  } catch (error) {
    restoreStagedTaskFiles(stagedFiles);
    throw error;
  }
  if (!context.deferFileCleanup) discardStagedTaskFiles(stagedFiles, removedTaskIds.join(','));
  return result;
}

function setMetadata(key, value) {
  ensureStorage().prepare(`
    INSERT INTO metadata(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).run(String(key), JSON.stringify(value));
}

function getMetadata(key, fallback = null) {
  const row = ensureStorage().prepare('SELECT value FROM metadata WHERE key = ?').get(String(key));
  return row ? parseJson(row.value, fallback) : fallback;
}

function platformMaintenanceFromDatabase(db, now = nowIso()) {
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(PLATFORM_MAINTENANCE_KEY);
  if (!row) return null;
  const value = parseJson(row.value, null);
  if (!value || typeof value !== 'object' || String(value.expiresAt || '') <= now) return null;
  return {
    kind: String(value.kind || 'maintenance'),
    owner: String(value.owner || ''),
    startedAt: String(value.startedAt || ''),
    expiresAt: String(value.expiresAt || ''),
  };
}

function getPlatformMaintenance() {
  return platformMaintenanceFromDatabase(ensureStorage());
}

function platformActivityCountsFromDatabase(db) {
  const countStatuses = (table, statuses) => {
    const placeholders = statuses.map(() => '?').join(',');
    return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE status IN (${placeholders})`)
      .get(...statuses).count);
  };
  return {
    interactiveClis: Number(db.prepare('SELECT COUNT(*) AS count FROM metadata WHERE key GLOB ?')
      .get(INTERACTIVE_CLI_KEY_PREFIX + '*').count),
    tasks: countStatuses('tasks', ACTIVE_STATUSES),
    attempts: countStatuses('attempts', ['running']),
    commands: countStatuses('commands', ['pending', 'processing']),
    scheduledJobs: countStatuses('scheduled_jobs', ACTIVE_SCHEDULE_STATUSES),
    externalAttempts: countStatuses('external_attempts', ACTIVE_EXTERNAL_STATUSES),
    externalArchives: Number(db.prepare(`
      SELECT COUNT(*) AS count FROM external_attempts WHERE archive_status='archiving'
    `).get().count),
    externalArchiveVerifications: Number(db.prepare(`
      SELECT COUNT(*) AS count FROM external_attempts WHERE archive_verify_status='verifying'
    `).get().count),
    reportArtifactArchives: countStatuses('skill_report_artifact_jobs', ['processing']),
    bridgeCleanups: countStatuses('bridge_cleanup_jobs', ['processing']),
    releaseCycleDeletions: countStatuses('release_cycle_deletions', ['processing']),
    mediaCleanups: Number(db.prepare(`SELECT COUNT(*) AS count FROM metadata m JOIN tasks t
      ON m.key=? || t.id WHERE json_extract(m.value,'$.taskCreatedAt')=t.created_at
        AND json_extract(m.value,'$.expiresAt')>?
        AND (json_extract(m.value,'$.jobId') IS NULL OR EXISTS (
          SELECT 1 FROM task_media_jobs j WHERE j.id=json_extract(m.value,'$.jobId') AND j.worker_owner<>''
            AND j.status IN ('preparing','running','pausing','cancelling')))`
    ).get(TASK_MEDIA_CLEANUP_KEY_PREFIX, nowIso()).count),
    taskFilePreparations: Number(db.prepare("SELECT COUNT(*) AS count FROM metadata WHERE key LIKE ? AND COALESCE(json_extract(value,'$.state'),'preparing')<>'failed'").get(taskDeletionState.PREFIX + '%').count),
    taskFileCleanups: taskFileCleanup.activeCount(db),
    mediaPlaybacks: taskMediaPlaybacks(db).length,
  };
}

function getPlatformActivityCounts() {
  return platformActivityCountsFromDatabase(ensureStorage());
}

function acquirePlatformMaintenance(kind, owner, ttlMs = 120000) {
  const normalizedKind = String(kind || '').trim();
  const normalizedOwner = String(owner || '').trim();
  if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(normalizedKind)) throw statusError('Invalid maintenance kind', 400);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(normalizedOwner)) throw statusError('Invalid maintenance owner', 400);
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 30000 || ttlMs > 600000) {
    throw statusError('Maintenance TTL must be between 30000 and 600000 milliseconds', 400);
  }
  const db = ensureStorage();
  return db.transaction(() => {
    const now = nowIso();
    const existing = platformMaintenanceFromDatabase(db, now);
    if (existing) throw statusError(`Platform maintenance is already active: ${existing.kind}`, 409);
    const activity = platformActivityCountsFromDatabase(db);
    if (Object.values(activity).some((count) => count > 0)) {
      const summary = Object.entries(activity).map(([key, count]) => `${key}=${count}`).join(', ');
      const error = statusError(`Platform activity prevents maintenance: ${summary}`, 409);
      error.activityCounts = activity;
      throw error;
    }
    const value = {
      kind: normalizedKind,
      owner: normalizedOwner,
      startedAt: now,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    };
    db.prepare(`
      INSERT INTO metadata(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(PLATFORM_MAINTENANCE_KEY, JSON.stringify(value));
    return value;
  }).immediate();
}

function renewPlatformMaintenance(owner, ttlMs = 120000) {
  const normalizedOwner = String(owner || '').trim();
  const db = ensureStorage();
  return db.transaction(() => {
    const current = platformMaintenanceFromDatabase(db);
    if (!current || current.owner !== normalizedOwner) return null;
    const renewed = { ...current, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
    db.prepare('UPDATE metadata SET value=? WHERE key=?')
      .run(JSON.stringify(renewed), PLATFORM_MAINTENANCE_KEY);
    return renewed;
  }).immediate();
}

function releasePlatformMaintenance(owner) {
  const normalizedOwner = String(owner || '').trim();
  const db = ensureStorage();
  return db.transaction(() => {
    const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(PLATFORM_MAINTENANCE_KEY);
    const current = row ? parseJson(row.value, null) : null;
    if (!current || String(current.owner || '') !== normalizedOwner) return false;
    return db.prepare('DELETE FROM metadata WHERE key=?').run(PLATFORM_MAINTENANCE_KEY).changes === 1;
  }).immediate();
}

function seedExamples() {
  ensureStorage();
}

module.exports = {
  assertNoPlatformMaintenance,
  ACTIVE_STATUSES,
  SESSION_STATUSES,
  TASK_RETENTION_DAYS,
  ensureStorage,
  seedExamples,
  refreshSourceSkills,
  listManagedSkills,
  listSkills,
  listSkillSummaries,
  countSkills,
  getSkill,
  saveSkill,
  setSkillEnabled,
  importSkillArchive,
  deleteSkill,
  listSessions,
  countSessions,
  taskCatalog,
  listReleaseCycles,
  listReleaseCycleAnalysis,
  getReleaseCycle,
  createReleaseCycle,
  createTaskSeriesSchedule,
  closeReleaseCycle,
  reopenReleaseCycle,
  pauseReleaseCycle,
  resumeReleaseCycle,
  deleteReleaseCycle,
  normalizeRetainedReleaseCycles,
  getReleaseCycleDeletion,
  claimReleaseCycleDeletions,
  processReleaseCycleDeletion,
  createReleaseCycleTask,
  listReleaseCycleTasks,
  linkTaskToReleaseCycle,
  claimDueTaskSeriesSchedules,
  sessionStats,
  countExecutingSessions,
  checkStateInvariants,
  listActiveProcessIdentities,
  getSession,
  getTaskTestProgress,
  getTasksTestProgress,
  saveSession,
  listTaskFileCleanups,
  processTaskFileCleanups,
  processTaskFileCleanupsAsync,
  waitForTaskFileOperations,
  setTaskFileCleanupPaused,
  updateTaskSourceMetadata,
  sealPendingSessionWorkspace,
  listTaskSourceFiles,
  openTaskSourceFile,
  updateSession,
  deleteSession,
  deleteSessionAsync,
  getTaskDeletionStatus,
  taskRetentionStatus,
  performTaskRetentionCleanup,
  claimBridgeCleanupJobs,
  processBridgeCleanupJob,
  bridgeCleanupStatus,
  listBridgeRuntimeInventory,
  listBridgeRuntimeInventoryAsync,
  requestBridgeSessionReclaim,
  listIdleTaskRuntimes,
  releaseOrphanTaskRuntimes,
  getTaskRuntimeRelease,
  claimIdleTaskRuntime,
  finishIdleTaskRuntimeRelease,
  retainOwnedTaskSessionHistory,
  appendSessionWorklog,
  listSessionWorklogs,
  publishSkillReport,
  publishMissingRegisteredPytestReports,
  archiveSkillReportArtifacts,
  repairInPlaceSkillReportArtifactLogs,
  repairInPlaceSkillReportArtifactResources,
  claimSkillReportArtifactJobs,
  processSkillReportArtifactJob,
  redactSkillReportArtifacts,
  redactHistoricalSkillReports,
  openSkillReportArtifactFile,
  snapshotInPlaceArtifactText,
  openSkillReportArtifactResourceFile,
  acquireTaskMediaPlayback,
  listTaskMediaFiles,
  deleteTaskMediaFiles,
  previewTaskMediaCleanup,
  deleteAllTaskMediaFiles,
  taskMediaJobs,
  featureWorkflows,
  initializeTaskMediaWorker: initializeStorageWorker,
  initializeStorageWorker,
  skillReportArtifactPlayerFormatHints,
  skillReportArtifactPlaybackAlternatives,
  listSkillReportArtifactMediaViews,
  markSkillReportArtifactMediaViewed,
  listSkillReports,
  listTaskPytestReports,
  taskTestResults,
  planTaskTestRound,
  appendSessionLatestLog,
  readSessionLatestLog,
  appendAuditEvent,
  appendAuditEventUnlessMaintenance,
  appendAuditEvents,
  appendAuditEventsIdempotent,
  listAudit,
  countAuditEvents,
  createTurn,
  beginSessionTurn,
  finishTurn,
  listTurns,
  listAttempts,
  listTaskSteps,
  prepareSessionBridgeOutputFile,
  prepareAttemptOutputFiles,
  getAttemptOutput,
  getAttemptOutputFile,
  listExternalAttempts,
  getExternalAttempt,
  getExternalAttemptLogFile,
  openExternalAttemptLogFile,
  openExternalAttemptArtifactFile,
  openExternalAttemptArtifactResourceFile,
  externalArchiveIntegrityStatus,
  listScheduledJobs,
  createAttempt,
  updateAttempt,
  registerAttemptProcess,
  prepareSessionRetry,
  recordCommandExecution,
  appendRuntimeWorklog,
  startSkillInvocation,
  finishSkillInvocation,
  listSkillInvocations,
  listCommandExecutions,
  setCommandExecutionSkills,
  getSessionSkillUsage,
  parseDeclaredSkillIds,
  registerExternalAttempt,
  repairPlaceholderExternalAttemptDetections,
  detectExternalAttemptsForTurn,
  reconcileExternalAttempts,
  reconcileRunningExternalAttempts,
  claimExternalAttemptArchives,
  processExternalAttemptArchive,
  claimExternalArchiveVerifications,
  processExternalArchiveVerification,
  claimDueScheduledJobs,
  dispatchClaimedScheduledJob,
  createAndQueueSession,
  queueSessionRun,
  claimPendingCommands,
  renewClaimedCommand,
  finishCommand,
  finishClaimedCommand,
  deferClaimedCommand,
  failClaimedCommand,
  acquireTaskLease,
  renewTaskLease,
  releaseTaskLease,
  requestSessionStop,
  prepareSessionStop,
  completeSession,
  prepareSessionCompletion,
  resetSession,
  restoreCompletedSession,
  recoverExpiredTasks,
  ensureTaskSkillSnapshot,
  hasActiveSessions,
  exportConfigBundle,
  importConfigBundle,
  setMetadata,
  getMetadata,
  getPlatformMaintenance,
  getPlatformActivityCounts,
  acquirePlatformMaintenance,
  renewPlatformMaintenance,
  releasePlatformMaintenance,
  statusError,
  canonicalTaskId,
  canonicalManagedSkillId,
  finalizeSessionTurn,
};
