require('./fixtures/isolated-platform-env.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const YAML = require('yaml');
const vm = require('node:vm');
const {
  readVideoCheckReport,
  readVideoCheckSummaryScript,
} = require('../src/pytest-video-check');

const ROOT_DIR = path.resolve(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-skill-report-'));
const dataDir = path.join(tempDir, 'data');
const runtimeDir = path.join(tempDir, 'runtime');
const workspaceRoot = path.join(tempDir, 'workspaces');
const projectDir = path.join(workspaceRoot, 'project');
const sourceCodexHome = path.join(tempDir, 'codex-home');
const workspaceSkills = path.join(tempDir, 'workspace-skills');
let artifactEvidenceSequence = 0;

for (const directory of [dataDir, runtimeDir, projectDir, sourceCodexHome, workspaceSkills]) {
  fs.mkdirSync(directory, { recursive: true });
}

process.env.CODEX_DESK_DATA_DIR = dataDir;
process.env.CODEX_DESK_RUNTIME_DIR = runtimeDir;
process.env.CODEX_TASK_WORKSPACE_ROOTS = workspaceRoot;
process.env.SOURCE_CODEX_HOME = sourceCodexHome;
process.env.WORKSPACE_CODEX_SKILLS_DIR = workspaceSkills;
process.env.CODEX_ALLOW_ROOT_EXECUTION = '1';

const store = require('../src/store');
const { closeDatabase, getDatabase } = require('../src/database');
const { normalizeSkillReport } = require('../src/skill-report');
const { createRolloutAuditReader, recoverRollout } = require('../bin/recover-codex-rollout');
const { stableBridgeSessionId, sessionTargets } = require('../src/bridge-runtime-cleanup');

function reportFixture(overrides = {}) {
  return {
    schemaVersion: 2,
    reportKey: 'cloud-recording:curated-3',
    skillId: 'report-skill',
    reportType: 'test-result',
    title: 'Cloud recording result',
    status: 'partial',
    summary: 'Three cases completed: 2 passed and 1 failed.',
    observedAt: '2026-08-04T12:14:20.000Z',
    primaryExecution: {
      label: 'Cloud recording pytest',
      command: 'python3 -m pytest -v test_cloud_recording.py --ak <AK_FROM_ENV> --sk <SK_FROM_ENV>',
      workingDirectory: '/home/jenkins/premium_robot',
      commandPath: '/home/jenkins/premium_robot/task/cloud-recording.cmd',
      status: 'partial',
      exitCode: 1,
      startedAt: '2026-08-04T12:11:56.000Z',
      finishedAt: '2026-08-04T12:14:20.000Z',
    },
    artifacts: [],
    metrics: [
      { key: 'passed', label: 'Passed', value: 2, tone: 'success' },
      { key: 'failed', label: 'Failed', value: 1, tone: 'danger' },
      { key: 'duration', label: 'Duration', value: '2m 23s', tone: 'neutral' },
    ],
    sections: [
      {
        id: 'business-result', title: 'Business result', kind: 'fields', priority: 'primary',
        defaultExpanded: true,
        fields: [
          { label: 'Outcome', value: '2 passed / 1 failed', format: 'status', tone: 'warning' },
          { label: 'Failed case', value: 'test_check_ncs[live-uploaded-mix]', format: 'code', tone: 'danger' },
          { label: 'Expected', value: 'serviceType=2', format: 'code' },
          { label: 'Actual', value: 'serviceType=1', format: 'code', tone: 'danger' },
        ],
      },
      {
        id: 'current-state', title: 'Current state', kind: 'fields', priority: 'primary',
        defaultExpanded: true,
        fields: [
          { label: 'Execution', value: 'finished', format: 'status', tone: 'success' },
          { label: 'Exit code', value: 1, format: 'code', tone: 'danger' },
        ],
      },
      {
        id: 'gw-deployment', title: 'GW deployment', kind: 'table', priority: 'supporting',
        defaultExpanded: false,
        columns: [
          { key: 'component', label: 'Component', format: 'text' },
          { key: 'image', label: 'Image', format: 'code' },
          { key: 'match', label: 'Image ID match', format: 'status' },
        ],
        rows: [{ component: 'worker', image: 'registry/gw-worker:v1', match: true }],
      },
      {
        id: 'runtime-evidence', title: 'Runtime evidence', kind: 'fields', priority: 'debug',
        defaultExpanded: false,
        fields: [{ label: 'Log', value: '/tmp/cloud-recording.log', format: 'code' }],
      },
      {
        id: 'raw-payload', title: 'Raw payload', kind: 'json', priority: 'debug',
        defaultExpanded: true,
        data: { status: 'failed', nested: { value: '<script>alert(1)</script>' } },
      },
      {
        id: 'credentials', title: 'Credentials', kind: 'fields', priority: 'debug',
        sensitivity: 'sensitive', defaultExpanded: true,
        fields: [{ label: 'Source', value: 'private-file', format: 'text' }],
      },
    ],
    ...overrides,
  };
}

function createRunningTask(taskId, workerId, overrides = {}) {
  store.saveSession(taskId, {
    name: taskId,
    objective: 'Publish structured Skill reports.',
    workingDir: projectDir,
    ...overrides,
  });
  const snapshot = store.ensureTaskSkillSnapshot(taskId);
  store.queueSessionRun(taskId, 'Publish a report.', `${taskId}:run`);
  const command = store.claimPendingCommands(workerId, 10)
    .find((candidate) => candidate.task_id === taskId);
  assert.ok(command);
  assert.equal(store.acquireTaskLease(taskId, workerId), true);
  const started = store.beginSessionTurn({
    taskId,
    commandId: command.id,
    workerId,
    input: command.input,
    persistentSessionKey: `single:${taskId}`,
    skillSnapshotId: snapshot.id,
    createInitialAttempt: true,
  });
  return { ...started, command, snapshot, workerId };
}

function ensureReportSkill() {
  store.saveSkill('report-skill', {
    name: 'Report Skill',
    description: 'Publishes structured business reports.',
    content: '---\nname: report-skill\ndescription: Publishes structured business reports.\n---\n# Report Skill\n',
  });
}

function ensureCloudRecordingReportSkill() {
  store.saveSkill('cloud-recording-test', {
    name: 'Cloud Recording Test',
    description: 'Runs cloud recording tests and publishes structured results.',
    content: '---\nname: cloud-recording-test\ndescription: Runs cloud recording tests.\n---\n# Cloud Recording Test\n',
  });
}

function registerTrackedPytest(taskId, workingDirectory, options = {}) {
  const basePath = path.join(workingDirectory, options.baseName || 'tracked-pytest');
  const logPath = `${basePath}.log`;
  const commandPath = `${basePath}.cmd`;
  const htmlNames = Array.isArray(options.htmlNames) && options.htmlNames.length
    ? options.htmlNames
    : [options.htmlName || 'tracked-pytest.html'];
  const htmlPaths = htmlNames.map((htmlName) => path.join(workingDirectory, htmlName));
  const command = htmlPaths.map((htmlPath) => (
    `python3 -m pytest tests --html ${JSON.stringify(htmlPath)}`
  )).join(' && ');
  fs.mkdirSync(workingDirectory, { recursive: true });
  fs.writeFileSync(logPath, 'pytest output\n', { mode: 0o600 });
  fs.writeFileSync(commandPath, `${command}\n`, { mode: 0o600 });
  for (const [index, htmlPath] of htmlPaths.entries()) {
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><title>Tracked pytest ${index + 1}</title>`,
      { mode: 0o600 },
    );
  }
  const external = store.registerExternalAttempt({
    taskId,
    turnId: options.runtime?.turn.id,
    attemptId: options.runtime?.attemptId,
    pid: 999999986,
    logPath,
    donePath: `${basePath}.done`,
    statePath: `${basePath}.state`,
    metaPath: `${basePath}.meta`,
    stepKey: options.stepKey || 'normal',
    stepLabel: options.stepLabel || 'Normal',
    runKey: options.runKey || 'initial',
    runKind: options.runKind || 'initial',
    sourceRunKey: options.sourceRunKey,
  });
  fs.writeFileSync(`${basePath}.state`, options.running ? 'running\n' : 'finished\n');
  fs.writeFileSync(`${basePath}.meta`, JSON.stringify({ work_dir: workingDirectory }));
  if (!options.running) fs.writeFileSync(`${basePath}.done`, '1\n');
  return { command, commandPath, external, htmlPath: htmlPaths[0], htmlPaths };
}

function registerArtifactExecution(taskId, runtime, workingDirectory, command, options = {}) {
  artifactEvidenceSequence += 1;
  const basePath = path.join(workingDirectory, `.artifact-evidence-${artifactEvidenceSequence}`);
  fs.mkdirSync(workingDirectory, { recursive: true });
  fs.writeFileSync(`${basePath}.log`, 'pytest output\n', { mode: 0o600 });
  fs.writeFileSync(`${basePath}.cmd`, `${command}\n`, { mode: 0o600 });
  fs.writeFileSync(`${basePath}.state`, options.running ? 'running\n' : 'finished\n');
  fs.writeFileSync(`${basePath}.meta`, JSON.stringify({ work_dir: workingDirectory }));
  if (!options.running) fs.writeFileSync(`${basePath}.done`, `${options.exitCode ?? 1}\n`);
  return store.registerExternalAttempt({
    taskId,
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    pid: 999999985,
    logPath: `${basePath}.log`,
    donePath: `${basePath}.done`,
    statePath: `${basePath}.state`,
    metaPath: `${basePath}.meta`,
    stepKey: options.stepKey || 'normal',
    stepLabel: options.stepLabel || 'Normal',
    runKey: options.runKey || 'initial',
    runKind: options.runKind || 'initial',
    sourceRunKey: options.sourceRunKey,
    artifacts: options.artifacts,
    skillInvocationId: options.skillInvocationId,
  });
}

function publishArtifactReport(taskId, runtime, input, artifacts, options = {}) {
  const workingDirectory = input.primaryExecution?.workingDirectory || projectDir;
  const external = registerArtifactExecution(
    taskId,
    runtime,
    workingDirectory,
    options.command || input.primaryExecution?.command || 'pytest',
    options,
  );
  const report = store.publishSkillReport(taskId, {
    ...input,
    executionEvidence: { externalAttemptId: external.id },
    artifacts,
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  return { report, external };
}

function requestJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: pathname }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, payload: JSON.parse(body) });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
  });
}

async function waitForApi(port, pathname) {
  let lastError;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    try {
      return await requestJson(port, pathname);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError || new Error('API did not start');
}

test.after(() => {
  closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('completed Task deletion removes archived media, viewed state and pending reclaim while retaining sources', async () => {
  ensureReportSkill();
  const taskId = 'completed-media-delete';
  const runtime = createRunningTask(taskId, 'completed-media-delete-worker');
  const sourceDir = path.join(projectDir, 'completed-media-delete-source');
  fs.mkdirSync(sourceDir, { recursive: true });
  const htmlPath = path.join(sourceDir, 'complete-report.html');
  const sourceVideo = path.join(sourceDir, 'video.mp4');
  fs.writeFileSync(sourceVideo, 'video original');
  fs.writeFileSync(htmlPath, '<!doctype html><html><body><video src="video.mp4"></video></body></html>');
  const { report } = publishArtifactReport(taskId, runtime, reportFixture({
    reportKey: 'test:complete-delete', status: 'succeeded',
    primaryExecution: { ...reportFixture().primaryExecution, workingDirectory: sourceDir, command: `pytest tests --html ${htmlPath}`, status: 'succeeded' },
  }), [{ key: 'html', kind: 'pytest-html', path: htmlPath }], {
    exitCode: 0, artifacts: [{ key: 'html', kind: 'pytest-html', path: htmlPath }],
  });
  const archived = await store.archiveSkillReportArtifacts(taskId, report.id);
  const [artifact] = archived.artifacts;
  const database = getDatabase();
  assert.ok(database.prepare('SELECT COUNT(*) AS count FROM skill_report_artifact_resources WHERE task_id=?').get(taskId).count > 0);
  store.markSkillReportArtifactMediaViewed(taskId, report.id, artifact.id, 'video:one');
  const taskDir = path.join(dataDir, 'sessions', taskId);
  const cacheDir = path.join(taskDir, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'converted.mp4'), 'cache');
  store.finalizeSessionTurn({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId,
    commandId: runtime.command.id, workerId: runtime.workerId, exitCode: 0,
    summary: 'Media archived.', finalStatus: 'waiting_review', retryCount: 0 });
  database.prepare("UPDATE scheduled_jobs SET status='completed' WHERE task_id=?").run(taskId);
  store.updateSession({ ...store.getSession(taskId), status: 'waiting_review' });
  const sessionKey = store.getSession(taskId).persistentSessionKey;
  const sessionId = stableBridgeSessionId(sessionKey, projectDir);
  const targets = sessionTargets(sessionKey, sessionId);
  for (const directory of [targets.workfileDir, targets.skillDir, targets.codexHome, targets.chatfileDir, path.dirname(targets.recordFile)]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(path.join(targets.codexHome, 'runtime.json'), '{}');
  fs.writeFileSync(targets.recordFile, JSON.stringify({
    sessionId, botId: 'codex-task-sessions', botName: 'codex-task-sessions', chatKey: sessionKey,
    workspaceId: `user:codex-task-sessions:${targets.userId}`, workspaceScope: 'user', workspaceMode: 'team',
    cwdDir: targets.workfileDir, skillDir: targets.skillDir, chatfileDir: targets.chatfileDir, workfileDir: targets.workfileDir,
    roomfileDir: null, createdAt: Date.now(), updatedAt: Date.now(), threadId: 'delete-runtime-thread',
  }));
  store.completeSession(taskId);
  const inventory = store.listBridgeRuntimeInventory();
  const storage = inventory.tasks.find(task => task.taskId === taskId);
  assert.equal(storage.canDelete, true);
  assert.ok(storage.archiveBytes >= fs.statSync(sourceVideo).size);
  assert.ok(storage.otherBytes > 0);
  assert.ok(storage.runtimeBytes > 0);
  database.prepare("UPDATE skill_report_artifact_jobs SET status='processing' WHERE report_id=?").run(report.id);
  assert.throws(() => store.deleteSession(taskId), error => error.statusCode === 409 && /artifact archival/.test(error.message));
  assert.equal(fs.existsSync(taskDir), true);
  assert.equal(store.listBridgeRuntimeInventory().tasks.find(task => task.taskId === taskId).deletionBlockedReason, 'archiving');
  database.prepare("UPDATE skill_report_artifact_jobs SET status='completed' WHERE report_id=?").run(report.id);
  const context = { idempotencyKey: 'completed-delete-request', expectedTaskCreatedAt: store.getSession(taskId).createdAt };
  assert.equal(store.deleteSession(taskId, context), true);
  assert.equal(store.deleteSession(taskId, context), true);
  assert.equal(fs.existsSync(taskDir), false);
  assert.equal(fs.readFileSync(sourceVideo, 'utf8'), 'video original');
  assert.equal(fs.existsSync(htmlPath), true);
  for (const table of ['skill_reports','skill_report_artifacts','skill_report_artifact_resources','skill_report_artifact_jobs','scheduled_jobs','external_attempts','turns','attempts','worklog_events']) {
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE task_id=?`).get(taskId).count, 0, table);
  }
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM skill_report_artifact_media_views WHERE artifact_id=?').get(artifact.id).count, 0);
  const cleanup = database.prepare('SELECT reason, status FROM bridge_cleanup_jobs WHERE task_id=?').get(taskId);
  assert.equal(cleanup.reason, 'deleted');
  assert.equal(cleanup.status, 'pending');
  const cleanupWorker = 'full-delete-runtime-worker';
  const job = store.claimBridgeCleanupJobs(cleanupWorker, 100).find(item => item.taskId === taskId);
  assert.ok(job);
  const result = await store.processBridgeCleanupJob(job, cleanupWorker);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.existsSync(targets.workspaceRoot), false);
  assert.equal(fs.existsSync(targets.codexHome), false);
  assert.equal(fs.existsSync(targets.recordFile), false);
  assert.equal(fs.existsSync(sourceVideo), true);
});

test('Skill report schema preserves useful sections and forces sensitive evidence closed', () => {
  const normalized = normalizeSkillReport(reportFixture());
  assert.equal(normalized.sections.find((section) => section.id === 'business-result').defaultExpanded, true);
  assert.equal(normalized.sections.find((section) => section.id === 'current-state').defaultExpanded, true);
  assert.equal(normalized.sections.find((section) => section.id === 'gw-deployment').defaultExpanded, false);
  assert.equal(normalized.sections.find((section) => section.id === 'raw-payload').defaultExpanded, false);
  assert.equal(normalized.sections.find((section) => section.id === 'credentials').defaultExpanded, false);
  assert.equal(normalized.primaryExecution.command.includes('<AK_FROM_ENV>'), true);
  assert.equal(normalized.primaryExecution.exitCode, 1);
  assert.deepEqual(normalized.artifacts, []);

  const executionScoped = normalizeSkillReport(reportFixture({ countScope: 'execution' }));
  assert.equal(executionScoped.countScope, 'execution');
  assert.throws(() => normalizeSkillReport(reportFixture({ countScope: 'shard' })), /countScope has an unsupported value/);

  const duplicate = reportFixture();
  duplicate.sections[1].id = duplicate.sections[0].id;
  assert.throws(() => normalizeSkillReport(duplicate), /duplicate ids/);
  assert.throws(() => normalizeSkillReport({ ...reportFixture(), schemaVersion: 1 }), /schemaVersion must be 2/);
  assert.throws(() => normalizeSkillReport({ ...reportFixture(), metrics: Array(13).fill({}) }), /metrics exceeds 12/);
  assert.throws(() => normalizeSkillReport(reportFixture({
    primaryExecution: { label: 'pytest', command: 'pytest', status: 'finished' },
  })), /primaryExecution.status has an unsupported value/);
  assert.throws(() => normalizeSkillReport(reportFixture({
    primaryExecution: { label: 'pytest', command: 'pytest', exitCode: 256 },
  })), /primaryExecution.exitCode/);
  assert.throws(() => normalizeSkillReport(reportFixture({
    primaryExecution: { label: 'pytest', command: 'pytest', exitCode: '1' },
  })), /primaryExecution.exitCode/);
  assert.throws(() => normalizeSkillReport({
    ...reportFixture(), artifacts: undefined,
  }), /artifacts must be an array/);
  assert.throws(() => normalizeSkillReport(reportFixture({
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: 'relative.html' }],
  })), /must be an absolute path/);
  assert.throws(() => normalizeSkillReport(reportFixture({
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: '/tmp/<SESSION_ROOT>/normal.html' }],
  })), /unresolved placeholder/);
  assert.throws(() => normalizeSkillReport(reportFixture({
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: '/tmp/normal.html' }],
  })), /executionEvidence is required/);
  assert.throws(() => normalizeSkillReport(reportFixture({
    status: 'running',
    executionEvidence: { externalAttemptId: 'external-running' },
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: '/tmp/normal.html' }],
  })), /running reports cannot declare artifacts/);
});

test('Skill report normalization preserves credential values as test evidence', () => {
  const accessKey = 'report-access-key-secret';
  const secretKey = 'report-secret-key-secret';
  const token = 'report-bearer-token-secret';
  const cookie = 'report-cookie-secret';
  const normalized = normalizeSkillReport(reportFixture({
    title: `Report token=${token}`,
    summary: `Request used https://example.test/api?api_key=${accessKey}`,
    primaryExecution: {
      ...reportFixture().primaryExecution,
      label: `Run password=${secretKey}`,
      command: `pytest --ak ${accessKey} --sk=${secretKey} --token ${token}`,
    },
    metrics: [{ key: 'request', label: `Request token=${token}`, value: `Authorization: Bearer ${token}` }],
    sections: [{
      id: 'evidence', title: `Evidence token=${token}`, kind: 'fields', description: `password=${secretKey}`,
      fields: [{
        label: `Payload token=${token}`,
        value: `{"apiKey":"${accessKey}","secretKey":"${secretKey}"}\nCookie: sid=${cookie}`,
      }],
    }, {
      id: 'raw', title: 'Raw', kind: 'json',
      data: { token, nested: { authorization: `Basic ${token}` } },
    }, {
      id: 'list', title: 'List', kind: 'list',
      items: [{ label: `token=${token}`, value: `password=${secretKey}` }],
    }, {
      id: 'table', title: 'Table', kind: 'table',
      columns: [{ key: 'evidence', label: `Authorization: Basic ${token}` }],
      rows: [{ evidence: `secretKey=${secretKey}` }],
    }],
  }));

  const serialized = JSON.stringify(normalized);
  for (const value of [accessKey, secretKey, token, cookie]) assert.match(serialized, new RegExp(value));
  assert.match(normalized.summary, new RegExp(`api_key=${accessKey}`));
  assert.equal(normalized.title, `Report token=${token}`);
  assert.equal(normalized.primaryExecution.label, `Run password=${secretKey}`);
  assert.equal(normalized.primaryExecution.command, `pytest --ak ${accessKey} --sk=${secretKey} --token ${token}`);
  assert.equal(normalized.metrics[0].label, `Request token=${token}`);
  assert.equal(normalized.metrics[0].value, `Authorization: Bearer ${token}`);
  assert.equal(normalized.sections[0].title, `Evidence token=${token}`);
  assert.equal(normalized.sections[0].description, `password=${secretKey}`);
  assert.equal(normalized.sections[0].fields[0].label, `Payload token=${token}`);
  assert.equal(normalized.sections[0].fields[0].value, `{"apiKey":"${accessKey}","secretKey":"${secretKey}"}\nCookie: sid=${cookie}`);
  assert.deepEqual(normalized.sections[1].data, {
    token, nested: { authorization: `Basic ${token}` },
  });
  assert.deepEqual(normalized.sections[2].items, [{
    label: `token=${token}`, value: `password=${secretKey}`, tone: 'neutral',
  }]);
  assert.equal(normalized.sections[3].columns[0].label, `Authorization: Basic ${token}`);
  assert.equal(normalized.sections[3].rows[0].evidence, `secretKey=${secretKey}`);
});

test('legacy historical report redaction command is read-only', () => {
  ensureReportSkill();
  const runtime = createRunningTask('historical-report-redaction-task', 'historical-report-redaction-worker');
  const published = store.publishSkillReport('historical-report-redaction-task', reportFixture({
    reportKey: 'historical:redaction',
  }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const legacySecret = 'legacy-report-api-key-secret';
  const database = getDatabase();
  const row = database.prepare('SELECT * FROM skill_reports WHERE id=?').get(published.id);
  const legacyReport = JSON.parse(row.payload_json);
  legacyReport.summary = `Historical request api_key=${legacySecret}`;
  legacyReport.sections[0].fields[0].value = `Authorization: Bearer ${legacySecret}`;
  const legacyPayload = JSON.stringify(legacyReport);
  database.prepare('UPDATE skill_reports SET summary=?, payload_json=?, report_hash=? WHERE id=?').run(
    legacyReport.summary,
    legacyPayload,
    'a'.repeat(64),
    published.id,
  );

  const preview = store.redactHistoricalSkillReports({ dryRun: true });
  assert.deepEqual(preview, { scanned: 1, redacted: 0, unchanged: 1 });
  assert.equal(
    database.prepare('SELECT payload_json FROM skill_reports WHERE id=?').get(published.id).payload_json,
    legacyPayload,
  );

  const applied = store.redactHistoricalSkillReports({ actor: 'test:historical-report-redaction' });
  assert.deepEqual(applied, { scanned: 1, redacted: 0, unchanged: 1 });
  const preserved = store.listSkillReports('historical-report-redaction-task')
    .find((report) => report.id === published.id);
  const serialized = JSON.stringify(preserved);
  assert.match(serialized, new RegExp(legacySecret));
  assert.equal(preserved.revision, published.revision);
  assert.match(preserved.summary, new RegExp(`api_key=${legacySecret}`));
  assert.equal(preserved.sections[0].fields[0].value, `Authorization: Bearer ${legacySecret}`);
  assert.equal(preserved.reportHash, 'a'.repeat(64));
  const firstRedactionEvents = store.listSessionWorklogs('historical-report-redaction-task')
    .filter((entry) => entry.kind === 'skill.report.redacted');
  assert.equal(firstRedactionEvents.length, 0);

  const repeated = store.redactHistoricalSkillReports();
  assert.deepEqual(repeated, { scanned: 1, redacted: 0, unchanged: 1 });
  const reopened = store.listSkillReports('historical-report-redaction-task')
    .find((report) => report.id === published.id);
  assert.equal(reopened.reportHash, preserved.reportHash);
  assert.equal(
    store.listSessionWorklogs('historical-report-redaction-task')
      .filter((entry) => entry.kind === 'skill.report.redacted').length,
    0,
  );
});

test('terminal pytest reports archive concrete --html output inside the execution directory', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-artifact-task', 'pytest-html-artifact-worker');
  const reportDirectory = path.join(projectDir, 'reports');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const html = '<!doctype html><title>Pytest result</title><p>2 passed</p>';
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:auto',
    status: 'succeeded',
    summary: 'Two cases passed.',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'python3 -m pytest -v tests --html "reports/pytest-result.html" --self-contained-html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-artifact-task',
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );
  const archived = await store.archiveSkillReportArtifacts(
    'pytest-html-artifact-task',
    published.id,
  );
  assert.equal(archived.artifacts.length, 1);
  const [artifact] = archived.artifacts;
  assert.equal(artifact.kind, 'pytest-html');
  assert.equal(artifact.fileName, 'pytest-result.html');
  assert.equal(artifact.bytes, Buffer.byteLength(html));
  assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
  assert.equal(
    artifact.url,
    `/api/sessions/pytest-html-artifact-task/skill-reports/${published.id}/artifacts/${artifact.id}`,
  );
  const opened = await store.openSkillReportArtifactFile(
    'pytest-html-artifact-task',
    published.id,
    artifact.id,
  );
  try {
    assert.equal(await opened.fileHandle.readFile('utf8'), html);
  } finally {
    await opened.fileHandle.close();
  }
});

test('pytest HTML viewed media state is shared, idempotent, and cascades with its Task', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-viewed-media-task';
  const taskRuntime = createRunningTask(taskId, 'pytest-html-viewed-media-worker');
  const reportPath = path.join(projectDir, 'pytest-html-viewed-media.html');
  fs.writeFileSync(
    reportPath,
    '<!doctype html><a class="vm_video_link" data-media-key="video:one">Video</a>',
    { mode: 0o600 },
  );
  const input = reportFixture({
    reportKey: 'pytest-html:viewed-media',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: `pytest -v tests --html ${reportPath}`,
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report } = publishArtifactReport(
    taskId,
    taskRuntime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: reportPath }],
    { exitCode: 0 },
  );
  const [artifact] = (await store.archiveSkillReportArtifacts(taskId, report.id)).artifacts;

  assert.deepEqual(store.listSkillReportArtifactMediaViews(taskId, report.id, artifact.id), []);
  const first = store.markSkillReportArtifactMediaViewed(
    taskId,
    report.id,
    artifact.id,
    'video:one',
  );
  assert.equal(first.created, true);
  assert.match(first.viewedAt, /^\d{4}-\d{2}-\d{2}T/);
  const repeated = store.markSkillReportArtifactMediaViewed(
    taskId,
    report.id,
    artifact.id,
    'video:one',
  );
  assert.deepEqual(repeated, { ...first, created: false });
  assert.deepEqual(store.listSkillReportArtifactMediaViews(taskId, report.id, artifact.id), [{
    mediaKey: 'video:one',
    viewedAt: first.viewedAt,
  }]);
  assert.throws(
    () => store.markSkillReportArtifactMediaViewed(taskId, report.id, artifact.id, ''),
    (error) => error.statusCode === 400,
  );

  const db = getDatabase();
  db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM skill_report_artifact_media_views WHERE artifact_id=?
  `).get(artifact.id).count, 0);
});

test('successful archive removes the project Run video copy but keeps the source copy', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-project-media-cleanup-task';
  const runtime = createRunningTask(taskId, 'pytest-html-project-media-cleanup-worker');
  const runRoot = path.join(projectDir, 'task', 'run-media-cleanup');
  const reportDirectory = path.join(runRoot, 'report');
  const projectVideoDirectory = path.join(runRoot, 'videos', 'case-1');
  const sourceVideoDirectory = path.join(tempDir, 'jenkins-videos', 'run-media-cleanup', 'case-1');
  const htmlPath = path.join(reportDirectory, 'result.html');
  const projectVideoPath = path.join(projectVideoDirectory, 'clip.mp4');
  const sourceVideoPath = path.join(sourceVideoDirectory, 'clip.mp4');
  const video = Buffer.from('source video bytes\n', 'utf8');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.mkdirSync(projectVideoDirectory, { recursive: true });
  fs.mkdirSync(sourceVideoDirectory, { recursive: true });
  fs.writeFileSync(sourceVideoPath, video, { mode: 0o600 });
  fs.copyFileSync(sourceVideoPath, projectVideoPath);
  fs.writeFileSync(
    htmlPath,
    '<!doctype html><a href="../videos/case-1/clip.mp4">Video</a>',
    { mode: 0o600 },
  );
  const input = reportFixture({
    reportKey: 'pytest-html:project-media-cleanup',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html task/run-media-cleanup/report/result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  assert.equal(artifact.fileName, 'run-media-cleanup.html');
  const resources = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?
  `).all(artifact.id);
  assert.deepEqual(resources.map((resource) => resource.file_name), ['clip.mp4']);
  assert.equal(fs.existsSync(path.join(runRoot, 'videos')), false);
  assert.deepEqual(fs.readFileSync(sourceVideoPath), video);
  assert.equal(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'skill.report.project_media_cleaned'
  )), true);
});

for (const ownership of ['direct', 'nested', 'alias', 'report']) test(`automatic media cleanup preserves another Task's ${ownership} ownership`, async () => {
  ensureReportSkill();
  const taskId = `archive-shared-${ownership}`, runtime = createRunningTask(taskId, `worker-${ownership}`);
  const runRoot = path.join(projectDir, 'task', taskId), videos = path.join(runRoot, 'videos');
  const reportPath = path.join(runRoot, 'report', 'result.html');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true }); fs.mkdirSync(videos, { recursive: true });
  const mediaPath = path.join(videos, 'clip.mp4'); fs.writeFileSync(mediaPath, 'shared media');
  fs.writeFileSync(reportPath, '<!doctype html><a href="../videos/clip.mp4">Video</a>');
  let workingDir = ownership === 'report' ? projectDir : videos;
  if (ownership === 'nested') { workingDir = path.join(videos, 'child'); fs.mkdirSync(workingDir); }
  if (ownership === 'alias') { workingDir = path.join(projectDir, `alias-${taskId}`); fs.symlinkSync(videos, workingDir); }
  const other = store.saveSession(`other-${taskId}`, { name: 'Other Task', objective: 'Keep shared evidence', workingDir });
  if (ownership === 'report') getDatabase().prepare(`INSERT INTO skill_reports
    (id,task_id,report_key,revision,report_hash,schema_version,skill_id,skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,1,?,2,'report-skill',1,?,'workflow-progress','succeeded','Other','Other',?,?)`)
    .run(`other-report-${ownership}`, other.id, 'other', 'a'.repeat(64), 'a'.repeat(64),
      JSON.stringify({ artifacts: [{ key: 'html', path: reportPath }] }), new Date().toISOString());
  const { report } = publishArtifactReport(taskId, runtime, reportFixture({ reportKey: taskId,
    primaryExecution: { ...reportFixture().primaryExecution, workingDirectory: projectDir, command: `pytest --html ${reportPath}` } }),
  [{ key: 'normal', kind: 'pytest-html', path: reportPath }]);
  assert.equal((await store.archiveSkillReportArtifacts(taskId, report.id)).artifacts.length, 1);
  assert.equal(fs.readFileSync(mediaPath, 'utf8'), 'shared media');
  assert.equal(fs.existsSync(workingDir), true);
});

for (const change of ['new-file', 'changed-file', 'new-owner']) test(`automatic cleanup keeps a ${change} observed after archive publication`, async () => {
  ensureReportSkill();
  const taskId = `archive-race-${change}`, runtime = createRunningTask(taskId, `worker-${change}`);
  const runRoot = path.join(projectDir, 'task', taskId), videos = path.join(runRoot, 'videos');
  const reportPath = path.join(runRoot, 'report', 'result.html'), mediaPath = path.join(videos, 'clip.mp4');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true }); fs.mkdirSync(videos, { recursive: true });
  fs.writeFileSync(mediaPath, 'original media');
  fs.writeFileSync(reportPath, '<!doctype html><a href="../videos/clip.mp4">Video</a>');
  const { report } = publishArtifactReport(taskId, runtime, reportFixture({ reportKey: taskId,
    primaryExecution: { ...reportFixture().primaryExecution, workingDirectory: projectDir, command: `pytest --html ${reportPath}` } }),
  [{ key: 'normal', kind: 'pytest-html', path: reportPath }]);
  const protectedFile = change === 'new-file' ? path.join(videos, 'new.mp4') : mediaPath;
  const readdir = fs.promises.readdir;
  let injected = false;
  fs.promises.readdir = async function (directory, ...args) {
    const entries = await readdir.call(this, directory, ...args);
    if (String(directory) === videos && !injected) {
      injected = true;
      if (change === 'new-owner') store.saveSession('late-media-owner', { name: 'Late owner', objective: 'Keep working directory', workingDir: videos });
      else fs.writeFileSync(protectedFile, 'new business output');
    }
    return entries;
  };
  try { await store.archiveSkillReportArtifacts(taskId, report.id); }
  finally { fs.promises.readdir = readdir; }
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(protectedFile, 'utf8'), change === 'new-owner' ? 'original media' : 'new business output');
  if (change === 'new-file') assert.equal(fs.existsSync(mediaPath), false);
});

test('incomplete media archive keeps the project Run video copy for retry', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-project-media-partial-task';
  const runtime = createRunningTask(taskId, 'pytest-html-project-media-partial-worker');
  const runRoot = path.join(projectDir, 'task', 'run-media-partial');
  const reportDirectory = path.join(runRoot, 'report');
  const projectVideoDirectory = path.join(runRoot, 'videos', 'case-1');
  const htmlPath = path.join(reportDirectory, 'result.html');
  const projectVideoPath = path.join(projectVideoDirectory, 'clip.mp4');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.mkdirSync(projectVideoDirectory, { recursive: true });
  fs.writeFileSync(projectVideoPath, 'project video bytes\n', { mode: 0o600 });
  fs.writeFileSync(
    htmlPath,
    '<!doctype html><a href="../videos/case-1/clip.mp4">Video</a>'
      + '<a href="../videos/case-1/missing.mp4">Missing</a>',
    { mode: 0o600 },
  );
  const input = reportFixture({
    reportKey: 'pytest-html:project-media-partial',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html task/run-media-partial/report/result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  await store.archiveSkillReportArtifacts(taskId, published.id);
  assert.equal(fs.existsSync(projectVideoDirectory), true);
  assert.equal(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'skill.report.project_media_cleaned'
  )), false);
});

test('unmounted project media is retained instead of being deleted after a partial reference archive', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-unmounted-project-media-task';
  const runtime = createRunningTask(taskId, 'pytest-html-unmounted-project-media-worker');
  const runRoot = path.join(projectDir, 'task', 'run-unmounted-media');
  const reportDirectory = path.join(runRoot, 'report');
  const projectVideoDirectory = path.join(runRoot, 'videos', 'case-1');
  const htmlPath = path.join(reportDirectory, 'result.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.mkdirSync(projectVideoDirectory, { recursive: true });
  fs.writeFileSync(path.join(projectVideoDirectory, 'mounted.mp4'), 'mounted video\n', { mode: 0o600 });
  fs.writeFileSync(path.join(projectVideoDirectory, 'unmounted.mp4'), 'unmounted video\n', { mode: 0o600 });
  fs.writeFileSync(
    htmlPath,
    '<!doctype html><a href="../videos/case-1/mounted.mp4">Video</a>',
    { mode: 0o600 },
  );
  const input = reportFixture({
    reportKey: 'pytest-html:unmounted-project-media',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html task/run-unmounted-media/report/result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  assert.equal(archived.artifacts.length, 1);
  assert.equal(fs.existsSync(path.join(projectVideoDirectory, 'mounted.mp4')), true);
  assert.equal(fs.existsSync(path.join(projectVideoDirectory, 'unmounted.mp4')), true);
  const deferred = store.listSessionWorklogs(taskId).find((entry) => (
    entry.kind === 'skill.report.project_media_cleanup_deferred'
  ));
  assert.equal(deferred?.payload?.unarchivedCount, 1);
  assert.match(deferred?.payload?.unarchivedResourceKeys?.[0] || '', /unmounted\.mp4$/);
});

test('a later report revision reuses an identical archived artifact after project media cleanup', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-artifact-revision-reuse-task';
  const runtime = createRunningTask(taskId, 'pytest-html-artifact-revision-reuse-worker');
  const runRoot = path.join(projectDir, 'task', 'run-revision-reuse');
  const reportDirectory = path.join(runRoot, 'report');
  const projectVideoDirectory = path.join(runRoot, 'videos', 'case-1');
  const htmlPath = path.join(reportDirectory, 'result.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.mkdirSync(projectVideoDirectory, { recursive: true });
  fs.writeFileSync(path.join(projectVideoDirectory, 'clip.mp4'), 'revision video\n', { mode: 0o600 });
  fs.writeFileSync(htmlPath, '<!doctype html><a href="../videos/case-1/clip.mp4">Video</a>', { mode: 0o600 });
  const artifacts = [{ key: 'normal', kind: 'pytest-html', path: htmlPath }];
  const input = reportFixture({
    reportKey: 'pytest-html:artifact-revision-reuse',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html task/run-revision-reuse/report/result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: first, external } = publishArtifactReport(
    taskId, runtime, input, artifacts, { exitCode: 0 },
  );
  const archivedFirst = await store.archiveSkillReportArtifacts(taskId, first.id);
  assert.equal(fs.existsSync(path.join(runRoot, 'videos')), false);

  const revised = store.publishSkillReport(taskId, {
    ...input,
    summary: 'Revised summary with the same immutable pytest artifact.',
    executionEvidence: { externalAttemptId: external.id },
    artifacts,
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  assert.equal(revised.revision, 2);
  assert.deepEqual(revised.artifacts, []);
  const archivedRevision = await store.archiveSkillReportArtifacts(taskId, revised.id);
  assert.deepEqual(archivedRevision.artifacts, archivedFirst.artifacts);
  assert.equal(getDatabase().prepare(`
    SELECT status FROM skill_report_artifact_jobs WHERE report_id=?
  `).get(revised.id).status, 'completed');

  fs.mkdirSync(projectVideoDirectory, { recursive: true });
  fs.writeFileSync(path.join(projectVideoDirectory, 'clip.mp4'), 'changed revision video\n', { mode: 0o600 });
  fs.writeFileSync(
    htmlPath,
    '<!doctype html><title>Changed report</title><a href="../videos/case-1/clip.mp4">Video</a>',
    { mode: 0o600 },
  );
  const changed = store.publishSkillReport(taskId, {
    ...input,
    summary: 'A new revision whose source HTML also changed.',
    executionEvidence: { externalAttemptId: external.id },
    artifacts,
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const archivedChanged = await store.archiveSkillReportArtifacts(taskId, changed.id);
  assert.notEqual(archivedChanged.artifacts[0].id, archivedFirst.artifacts[0].id);
  assert.equal(fs.existsSync(path.join(runRoot, 'videos')), false);
});

test('a later report revision reuses unchanged HTML when failure analysis is added', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-partial-artifact-reuse-task';
  const runtime = createRunningTask(taskId, 'pytest-html-partial-artifact-reuse-worker');
  const reportDirectory = path.join(projectDir, 'partial-artifact-reuse');
  const mediaDirectory = path.join(reportDirectory, 'videos');
  const htmlPath = path.join(reportDirectory, 'result.html');
  const markdownPath = path.join(reportDirectory, 'failure-analysis.md');
  fs.mkdirSync(mediaDirectory, { recursive: true });
  fs.writeFileSync(path.join(mediaDirectory, 'clip.mp4'), 'revision video\n', { mode: 0o600 });
  fs.writeFileSync(htmlPath, '<!doctype html><a href="videos/clip.mp4">Video</a>', { mode: 0o600 });
  const htmlArtifact = { key: 'normal', kind: 'pytest-html', path: htmlPath };
  const input = reportFixture({
    reportKey: 'pytest-html:partial-artifact-reuse',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: `pytest -v tests --html ${JSON.stringify(htmlPath)}`,
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: first, external } = publishArtifactReport(
    taskId, runtime, input, [htmlArtifact], { exitCode: 1 },
  );
  const archivedFirst = await store.archiveSkillReportArtifacts(taskId, first.id);
  const [firstHtml] = archivedFirst.artifacts;
  const firstResourceCount = getDatabase().prepare(`
    SELECT COUNT(*) AS count FROM skill_report_artifact_resources WHERE task_id=?
  `).get(taskId).count;

  fs.writeFileSync(markdownPath, '# Failure analysis\n', { mode: 0o600 });
  const revised = store.publishSkillReport(taskId, {
    ...input,
    summary: 'Added failure analysis without changing the pytest report.',
    executionEvidence: { externalAttemptId: external.id },
    artifacts: [
      htmlArtifact,
      { key: 'failure-analysis', kind: 'failure-analysis-markdown', path: markdownPath },
    ],
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const archivedRevision = await store.archiveSkillReportArtifacts(taskId, revised.id);
  const revisedHtml = archivedRevision.artifacts.find((artifact) => artifact.key === 'normal');
  const markdown = archivedRevision.artifacts.find((artifact) => artifact.key === 'failure-analysis');

  assert.equal(revisedHtml.id, firstHtml.id);
  assert.equal(markdown.kind, 'failure-analysis-markdown');
  assert.equal(getDatabase().prepare(`
    SELECT COUNT(*) AS count FROM skill_report_artifact_resources WHERE task_id=?
  `).get(taskId).count, firstResourceCount);
  assert.deepEqual(getDatabase().prepare(`
    SELECT artifact_key FROM skill_report_artifacts WHERE report_id=? ORDER BY artifact_key
  `).all(revised.id), [{ artifact_key: 'failure-analysis' }]);
});

test('phase report references round-trip without rebinding child execution evidence', () => {
  ensureReportSkill();
  const id = 'phase-report-references-task';
  const runtime = createRunningTask(id, 'phase-report-references-worker');
  const phase = store.publishSkillReport(id, reportFixture({
    reportKey: 'release:rerun', relatedReportKeys: ['rerun:gw51', 'rerun:gw53'],
  }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  assert.deepEqual(phase.relatedReportKeys, ['rerun:gw51', 'rerun:gw53']);
  assert.deepEqual(store.listSkillReports(id).find(report => report.id === phase.id).relatedReportKeys,
    ['rerun:gw51', 'rerun:gw53']);
  assert.equal(phase.executionEvidence, null);
  assert.equal(phase.stepRunId, '');
  assert.deepEqual(phase.artifacts, []);
});

test('terminal registered reruns get their own missing report even when the Skill published initial results', async () => {
  ensureCloudRecordingReportSkill();
  const taskId = 'missing-rerun-report';
  const runtime = createRunningTask(taskId, `${taskId}-worker`);
  const initialPath = path.join(projectDir, 'missing-rerun-initial.html');
  fs.writeFileSync(initialPath, '<!doctype html><title>Initial</title>');
  const initial = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${initialPath}`,
    { stepKey: 'rerun-group', artifacts: [{ key: 'initial-html', kind: 'pytest-html', path: initialPath }] });
  store.publishSkillReport(taskId, reportFixture({ skillId: 'cloud-recording-test', reportKey: 'initial:already-published',
    executionEvidence: { externalAttemptId: initial.id } }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const invocation = store.startSkillInvocation({ taskId, turnId: runtime.turn.id,
    attemptId: runtime.attemptId, skillIds: ['cloud-recording-test'], commandName: 'run-rerun' });
  const htmlPath = path.join(projectDir, 'missing-rerun.html');
  fs.writeFileSync(htmlPath, '<!doctype html><html><body>Rerun result</body></html>');
  const external = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${htmlPath}`,
    { stepKey: 'rerun-group', runKey: 'rerun-1', runKind: 'rerun', sourceRunKey: 'initial',
      artifacts: [{ key: 'rerun-html', kind: 'pytest-html', path: htmlPath }] });
  getDatabase().prepare('UPDATE external_attempts SET skill_invocation_id=? WHERE id=?').run(invocation.id, external.id);
  store.finishSkillInvocation(invocation.id, { exitCode: 1 });
  store.reconcileExternalAttempts(taskId);
  store.finalizeSessionTurn({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId,
    commandId: runtime.command.id, workerId: runtime.workerId, exitCode: 0,
    summary: 'Rerun finished; stage summary published.', finalStatus: 'waiting_review', retryCount: 0 });
  const reports = store.listSkillReports(taskId);
  const fallback = reports.find(report => report.executionEvidence?.externalAttemptId === external.id);
  assert.ok(fallback);
  assert.equal(fallback.skillId, 'cloud-recording-test');
  assert.equal(fallback.status, 'failed');
  assert.equal(fallback.artifactDeclarations[0].path, htmlPath);
  assert.match(fallback.reportKey, /rerun-1/);
  assert.equal(reports.length, 2);
  assert.equal(store.publishMissingRegisteredPytestReports(taskId).length, 0);
  for (const report of reports) {
    if (report.artifactDeclarations.length) await store.archiveSkillReportArtifacts(taskId, report.id);
  }
});

test('fallback reports accept maximum-length Run keys and continue after a malformed legacy declaration', async () => {
  ensureCloudRecordingReportSkill();
  const taskId = 'fallback-run-key-boundaries';
  const runtime = createRunningTask(taskId, `${taskId}-worker`);
  const invocation = store.startSkillInvocation({ taskId, turnId: runtime.turn.id,
    attemptId: runtime.attemptId, skillIds: ['cloud-recording-test'], commandName: 'fixture' });
  const initial = registerArtifactExecution(taskId, runtime, projectDir, 'pytest tests', { skillInvocationId: invocation.id });
  store.publishSkillReport(taskId, reportFixture({ skillId: 'cloud-recording-test', reportKey: 'boundary:initial',
    executionEvidence: { externalAttemptId: initial.id } }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const ids = [];
  for (const [index, key] of ['rerun-bad', 'rerun-' + 'x'.repeat(122), 'rerun-good'].entries()) {
    const reportPath = path.join(projectDir, `${taskId}-${index}.html`);
    fs.writeFileSync(reportPath, '<!doctype html><html><body>Result</body></html>');
    const execution = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${reportPath}`, {
      runKey: key, runKind: 'rerun', sourceRunKey: 'initial', skillInvocationId: invocation.id,
      artifacts: [{ key: 'html', kind: 'pytest-html', path: reportPath }],
    });
    getDatabase().prepare('UPDATE external_attempts SET started_at=? WHERE id=?')
      .run(new Date(Date.now() - 10000 + index * 100).toISOString(), execution.id);
    ids.push(execution.id);
  }
  getDatabase().prepare('UPDATE external_attempts SET artifact_declarations_json=? WHERE id=?')
    .run(JSON.stringify([{ key: 'html', kind: 'pytest-html', path: 'invalid-relative.html' }]), ids[0]);
  store.reconcileExternalAttempts(taskId);
  const published = store.publishMissingRegisteredPytestReports(taskId);
  assert.equal(published.length, 2);
  assert.ok(published.every(report => report.reportKey.length <= 128));
  assert.deepEqual(new Set(published.map(report => report.executionEvidence.externalAttemptId)), new Set(ids.slice(1)));
  assert.ok(store.listSessionWorklogs(taskId).some(event => event.kind === 'skill.report.execution_fallback_failed'));
  for (const report of published) await store.archiveSkillReportArtifacts(taskId, report.id);
});

for (const producedOldReport of [false, true]) {
  test(`a successful technical retry preserves only produced earlier HTML (old output=${producedOldReport})`, async () => {
    ensureCloudRecordingReportSkill();
    const taskId = `fallback-technical-retry-${producedOldReport}`;
    const runtime = createRunningTask(taskId, `${taskId}-worker`);
    const invocation = store.startSkillInvocation({ taskId, turnId: runtime.turn.id,
      attemptId: runtime.attemptId, skillIds: ['cloud-recording-test'], commandName: 'fixture' });
    const firstPath = path.join(projectDir, `${taskId}-first.html`);
    const secondPath = path.join(projectDir, `${taskId}-second.html`);
    if (producedOldReport) fs.writeFileSync(firstPath, '<!doctype html><title>Earlier failure</title>');
    fs.writeFileSync(secondPath, '<!doctype html><title>Successful retry</title>');
    const first = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${firstPath}`, {
      skillInvocationId: invocation.id, artifacts: [{ key: 'html', kind: 'pytest-html', path: firstPath }],
    });
    store.reconcileExternalAttempts(taskId);
    const second = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${secondPath}`, {
      skillInvocationId: invocation.id, exitCode: 0, artifacts: [{ key: 'html', kind: 'pytest-html', path: secondPath }],
    });
    const current = store.publishSkillReport(taskId, reportFixture({ skillId: 'cloud-recording-test',
      reportKey: 'technical:current', status: 'succeeded', executionEvidence: { externalAttemptId: second.id } }),
    { turnId: runtime.turn.id, attemptId: runtime.attemptId });
    store.reconcileExternalAttempts(taskId);
    await store.archiveSkillReportArtifacts(taskId, current.id);
    store.finishSkillInvocation(invocation.id, { exitCode: 0 });
    store.finalizeSessionTurn({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId,
      commandId: runtime.command.id, workerId: runtime.workerId, exitCode: 0,
      summary: 'Technical retry succeeded', finalStatus: 'waiting_review', retryCount: 0 });
    const reports = store.listSkillReports(taskId);
    assert.equal(reports.some(report => report.executionEvidence?.externalAttemptId === first.id), producedOldReport);
    for (const report of reports) await store.archiveSkillReportArtifacts(taskId, report.id);
    assert.equal(store.completeSession(taskId).status, 'completed');
  });
}

for (const [publishedBeforeRetry, producedOldOutput] of [[false, true], [true, true], [true, false]]) {
  test(`successful retry releases missing older HTML while retaining produced output and registration history (published=${publishedBeforeRetry}, produced=${producedOldOutput})`, async () => {
    ensureCloudRecordingReportSkill();
    const taskId = `partial-retry-html-${publishedBeforeRetry}-${producedOldOutput}`;
    const runtime = createRunningTask(taskId, `${taskId}-worker`);
    const invocation = store.startSkillInvocation({ taskId, turnId: runtime.turn.id,
      attemptId: runtime.attemptId, skillIds: ['cloud-recording-test'], commandName: 'fixture' });
    const declarations = ['produced', 'missing', 'empty'].map(key => ({ key, kind: 'pytest-html',
      path: path.join(projectDir, `${taskId}-${key}.html`) }));
    if (producedOldOutput) fs.writeFileSync(declarations[0].path, '<!doctype html><title>Earlier output</title>');
    fs.writeFileSync(declarations[2].path, '');
    const first = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${declarations[0].path}`, {
      skillInvocationId: invocation.id, artifacts: declarations,
    });
    store.reconcileExternalAttempts(taskId);
    let earlier;
    if (publishedBeforeRetry) {
      earlier = store.publishSkillReport(taskId, reportFixture({ skillId: 'cloud-recording-test',
        reportKey: 'technical:earlier', status: 'failed', executionEvidence: { externalAttemptId: first.id } }),
      { turnId: runtime.turn.id, attemptId: runtime.attemptId });
      await assert.rejects(store.archiveSkillReportArtifacts(taskId, earlier.id), /Failed to archive/);
    }
    const retryPath = path.join(projectDir, `${taskId}-retry.html`);
    fs.writeFileSync(retryPath, '<!doctype html><title>Successful retry</title>');
    const second = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${retryPath}`, {
      skillInvocationId: invocation.id, exitCode: 0,
      artifacts: [{ key: 'html', kind: 'pytest-html', path: retryPath }],
    });
    store.reconcileExternalAttempts(taskId);
    const current = store.publishSkillReport(taskId, reportFixture({ skillId: 'cloud-recording-test',
      reportKey: 'technical:current', status: 'succeeded', executionEvidence: { externalAttemptId: second.id } }),
    { turnId: runtime.turn.id, attemptId: runtime.attemptId });
    await store.archiveSkillReportArtifacts(taskId, current.id);
    store.finishSkillInvocation(invocation.id, { exitCode: 0 });
    store.finalizeSessionTurn({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId,
      commandId: runtime.command.id, workerId: runtime.workerId, exitCode: 0,
      summary: 'Retry finished', finalStatus: 'waiting_review', retryCount: 0 });
    earlier ||= store.listSkillReports(taskId).find(report => report.executionEvidence?.externalAttemptId === first.id);
    assert.ok(earlier);
    if (!publishedBeforeRetry) assert.deepEqual(earlier.artifactDeclarations, [declarations[0]]);
    const archived = await store.archiveSkillReportArtifacts(taskId, earlier.id);
    assert.deepEqual(archived.artifacts.map(artifact => artifact.key), producedOldOutput ? ['produced'] : []);
    assert.deepEqual(JSON.parse(getDatabase().prepare('SELECT artifact_declarations_json FROM external_attempts WHERE id=?')
      .get(first.id).artifact_declarations_json), declarations);
    assert.equal(store.completeSession(taskId).status, 'completed');
  });
}

test('a publishing CLI owner prevents the Worker from archiving the same report concurrently', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-owned-artifact-job-task';
  const runtime = createRunningTask(taskId, 'pytest-html-owned-artifact-job-worker');
  const htmlPath = path.join(projectDir, 'owned-artifact-job.html');
  fs.writeFileSync(htmlPath, '<!doctype html><title>Owned artifact</title>', { mode: 0o600 });
  const external = registerArtifactExecution(
    taskId,
    runtime,
    projectDir,
    'pytest -v tests --html owned-artifact-job.html',
    { artifacts: [{ key: 'normal', kind: 'pytest-html', path: htmlPath }] },
  );
  const owner = 'skill-report-cli:test-owner';
  const published = store.publishSkillReport(taskId, reportFixture({
    reportKey: 'pytest-html:owned-artifact-job',
    executionEvidence: { externalAttemptId: external.id },
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html owned-artifact-job.html',
      workingDirectory: projectDir,
    },
  }), {
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    artifactJobOwner: owner,
  });

  assert.equal(store.claimSkillReportArtifactJobs('different-worker', 100)
    .some((job) => job.report_id === published.id), false);
  const processed = await store.processSkillReportArtifactJob(published.id, owner);
  assert.equal(processed.ok, true);
  assert.equal(processed.report.artifacts.length, 1);
});

for (const workspaceMode of ['shared', 'session-clone']) {
  for (const throwFromProgress of [true, false]) {
    test(`a replaced artifact owner cannot publish resource metadata (${workspaceMode}, progress throws=${throwFromProgress})`, async () => {
      ensureReportSkill();
      const taskId = `resource-owner-${workspaceMode}-${throwFromProgress}`;
      const runtime = createRunningTask(taskId, `${taskId}-worker`, { workspaceMode });
      const root = store.getSession(taskId).sessionRoot || path.join(projectDir, taskId);
      const directory = path.join(root, 'report');
      fs.mkdirSync(path.join(directory, 'logs'), { recursive: true });
      const reportPath = path.join(directory, 'result.html');
      const button = '<button onclick="(function(url){frame.src=url;})(\'logs/case.html\')">Log</button>';
      const blob = JSON.stringify({ tests: { test_case: [{ result: 'Failed', extras: [{ format_type: 'html', content: button }] }] } })
        .replace(/&/g, '&amp;').replace(/"/g, '&#34;');
      fs.writeFileSync(reportPath, `<!doctype html><html><body><div data-jsonblob="${blob}"></div></body></html>`);
      fs.writeFileSync(path.join(directory, 'logs/case.html'), '<!doctype html><pre>Case log</pre>');
      const { report } = publishArtifactReport(taskId, runtime, reportFixture({
        reportKey: `${taskId}:report`, primaryExecution: { ...reportFixture().primaryExecution,
          command: `pytest tests --html ${reportPath}`, workingDirectory: root },
      }), [{ key: 'html', kind: 'pytest-html', path: reportPath }]);
      const db = getDatabase();
      db.prepare("UPDATE skill_report_artifact_jobs SET status='processing',lease_owner='original' WHERE report_id=?").run(report.id);
      let progressCalls = 0;
      let replaced = false;
      await assert.rejects(() => store.archiveSkillReportArtifacts(taskId, report.id, {
        jobOwner: 'original',
        renewLease() {
          progressCalls++;
          if (replaced || progressCalls < (workspaceMode === 'shared' ? 2 : 1)) return;
          replaced = true;
          db.prepare("UPDATE skill_report_artifact_jobs SET lease_owner='replacement' WHERE report_id=?").run(report.id);
          if (throwFromProgress) throw Object.assign(new Error('Resource progress lost its lease'), { statusCode: 409 });
        },
      }), /ownership|lease/);
      assert.equal(replaced, true);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM skill_report_artifacts WHERE report_id=?').get(report.id).n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM skill_report_artifact_resources WHERE report_id=?').get(report.id).n, 0);
      assert.equal(db.prepare('SELECT lease_owner FROM skill_report_artifact_jobs WHERE report_id=?').get(report.id).lease_owner, 'replacement');
      const retried = await store.processSkillReportArtifactJob(report.id, 'replacement');
      assert.equal(retried.ok, true, retried.error);
      assert.equal(retried.report.artifacts.length, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM skill_report_artifact_resources WHERE report_id=?').get(report.id).n, 1);
    });
  }
}

test('a verified Session correction retires an older artifact retry while preserving its error and history', async () => {
  ensureReportSkill();
  const taskId = 'artifact-corrected-revision-task';
  const runtime = createRunningTask(taskId, 'artifact-corrected-revision-worker', { workspaceMode: 'session-clone' });
  const sessionRoot = store.getSession(taskId).sessionRoot;
  const runRoot = path.join(sessionRoot, 'task', 'initial');
  fs.mkdirSync(runRoot, { recursive: true });
  const htmlPath = path.join(runRoot, 'corrected-revision.html');
  const markdownPath = path.join(runRoot, 'corrected-revision-analysis.md');
  fs.writeFileSync(htmlPath, '<!doctype html><title>Correction</title>');
  const htmlArtifact = { key: 'normal', kind: 'pytest-html', path: htmlPath };
  const external = registerArtifactExecution(taskId, runtime, sessionRoot,
    'pytest tests --html task/initial/corrected-revision.html', { artifacts: [htmlArtifact] });
  const input = reportFixture({
    reportKey: 'corrected-revision',
    executionEvidence: { externalAttemptId: external.id },
    artifacts: [htmlArtifact, { key: 'analysis', kind: 'failure-analysis-markdown', path: markdownPath }],
    primaryExecution: { ...reportFixture().primaryExecution, workingDirectory: sessionRoot },
  });
  const context = { turnId: runtime.turn.id, attemptId: runtime.attemptId, artifactJobOwner: 'correction-owner' };
  const original = store.publishSkillReport(taskId, input, context);
  assert.equal((await store.processSkillReportArtifactJob(original.id, context.artifactJobOwner)).ok, false);
  const db = getDatabase();
  const originalJob = db.prepare('SELECT * FROM skill_report_artifact_jobs WHERE report_id=?').get(original.id);
  assert.equal(originalJob.status, 'retry');

  fs.writeFileSync(markdownPath, '# Corrected evidence\n');
  const corrected = store.publishSkillReport(taskId, { ...input, summary: 'Corrected evidence is available.' }, context);
  store.claimSkillReportArtifactJobs('correction-check', 1);
  assert.equal(db.prepare('SELECT status FROM skill_report_artifact_jobs WHERE report_id=?').get(original.id).status, 'retry');
  assert.equal((await store.processSkillReportArtifactJob(corrected.id, context.artifactJobOwner)).ok, true);
  store.claimSkillReportArtifactJobs('correction-check', 1);
  const retired = db.prepare('SELECT * FROM skill_report_artifact_jobs WHERE report_id=?').get(original.id);
  assert.equal(retired.status, 'failed');
  assert.equal(retired.last_error, originalJob.last_error);
  assert.equal(retired.next_attempt_at, '');
  assert.ok(retired.completed_at);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM skill_reports WHERE task_id=?').get(taskId).n, 2);
  assert.ok(db.prepare('SELECT 1 FROM skill_report_artifacts WHERE report_id=?').get(original.id));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM worklog_events WHERE task_id=? AND kind='skill.report.artifact.superseded'").get(taskId).n, 1);
  store.claimSkillReportArtifactJobs('correction-check', 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM worklog_events WHERE task_id=? AND kind='skill.report.artifact.superseded'").get(taskId).n, 1);
});

test('project media cleanup failures keep the artifact job retryable', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-project-media-cleanup-retry-task';
  const runtime = createRunningTask(taskId, 'pytest-html-project-media-cleanup-retry-worker');
  const runRoot = path.join(projectDir, 'task', 'run-media-cleanup-retry');
  const reportDirectory = path.join(runRoot, 'report');
  const videosTarget = path.join(tempDir, 'project-media-cleanup-retry-target');
  const htmlPath = path.join(reportDirectory, 'result.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.mkdirSync(videosTarget, { recursive: true });
  fs.symlinkSync(videosTarget, path.join(runRoot, 'videos'));
  fs.writeFileSync(htmlPath, '<!doctype html><title>Cleanup retry</title>', { mode: 0o600 });
  const external = registerArtifactExecution(
    taskId,
    runtime,
    projectDir,
    'pytest -v tests --html task/run-media-cleanup-retry/report/result.html',
    { artifacts: [{ key: 'normal', kind: 'pytest-html', path: htmlPath }] },
  );
  const owner = 'artifact-worker:cleanup-retry';
  const published = store.publishSkillReport(taskId, reportFixture({
    reportKey: 'pytest-html:project-media-cleanup-retry',
    executionEvidence: { externalAttemptId: external.id },
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html task/run-media-cleanup-retry/report/result.html',
      workingDirectory: projectDir,
    },
  }), {
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    artifactJobOwner: owner,
  });

  const processed = await store.processSkillReportArtifactJob(published.id, owner);
  assert.equal(processed.ok, false);
  assert.equal(processed.exhausted, false);
  const job = getDatabase().prepare(`
    SELECT status, last_error FROM skill_report_artifact_jobs WHERE report_id=?
  `).get(published.id);
  assert.equal(job.status, 'retry');
  assert.match(job.last_error, /Could not clean 1 archived project media directory/);
  assert.equal(fs.lstatSync(path.join(runRoot, 'videos')).isSymbolicLink(), true);
});

test('stop reconciles terminal evidence and archives registered wrapper HTML artifacts', async () => {
  ensureReportSkill();
  const taskId = 'stop-terminal-artifact-reconciliation-task';
  const runtime = createRunningTask(taskId, 'stop-terminal-artifact-reconciliation-worker');
  const reportDirectory = path.join(projectDir, 'stop-terminal-artifact-reconciliation-output');
  fs.mkdirSync(reportDirectory, { recursive: true });
  const basePath = path.join(reportDirectory, 'stop-terminal-artifact-reconciliation');
  const htmlPath = path.join(reportDirectory, 'stop-terminal-artifact-reconciliation.html');
  fs.writeFileSync(`${basePath}.log`, 'pytest wrapper output\n', { mode: 0o600 });
  fs.writeFileSync(`${basePath}.cmd`, `python3 wrapper.py --report ${htmlPath}\n`, { mode: 0o600 });
  fs.writeFileSync(`${basePath}.state`, 'running\n', { mode: 0o600 });
  fs.writeFileSync(`${basePath}.meta`, JSON.stringify({ work_dir: projectDir }), { mode: 0o600 });
  const external = store.registerExternalAttempt({
    taskId,
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    pid: 999999984,
    workingDirectory: projectDir,
    logPath: `${basePath}.log`,
    donePath: `${basePath}.done`,
    statePath: `${basePath}.state`,
    metaPath: `${basePath}.meta`,
    stepKey: 'normal',
    stepLabel: 'Normal',
    runKey: 'initial',
    runKind: 'initial',
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  });
  store.publishSkillReport(taskId, reportFixture({
    reportKey: 'pytest-html:stop-reconciliation',
    status: 'running',
    summary: 'Pytest is running.',
    executionEvidence: { externalAttemptId: external.id },
    artifacts: [],
  }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const [runningReport] = store.listSkillReports(taskId);
  assert.deepEqual(runningReport.registeredArtifacts, [{
    key: 'normal',
    kind: 'pytest-html',
    fileName: path.basename(htmlPath),
    executionStatus: 'running',
    url: `/api/sessions/${taskId}/external-attempts/${external.id}/artifacts/normal`,
  }]);
  assert.equal(JSON.stringify(runningReport.registeredArtifacts).includes(projectDir), false);
  const waiting = store.finalizeSessionTurn({
    taskId,
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    commandId: runtime.command.id,
    workerId: runtime.workerId,
    exitCode: 0,
    summary: 'Background pytest launched.',
    finalStatus: 'waiting_review',
    retryCount: 0,
  });
  assert.equal(waiting.status, 'waiting_scheduled');

  fs.writeFileSync(htmlPath, '<!doctype html><title>Finished wrapper report</title>', { mode: 0o600 });
  fs.writeFileSync(`${basePath}.done`, '1\n', { mode: 0o600 });
  fs.writeFileSync(`${basePath}.state`, 'finished\n', { mode: 0o600 });
  fs.writeFileSync(`${basePath}.meta`, JSON.stringify({
    work_dir: projectDir,
    ended_at: new Date().toISOString(),
    exit_code: 1,
  }), { mode: 0o600 });

  assert.equal(store.requestSessionStop(taskId), true);
  assert.equal(store.getExternalAttempt(taskId, external.id).status, 'failed');
  assert.equal(store.getSession(taskId).status, 'stopped');
  const [terminalReport] = store.listSkillReports(taskId);
  assert.equal(terminalReport.status, 'failed');
  assert.deepEqual(terminalReport.artifactDeclarations, [
    { key: 'normal', kind: 'pytest-html', path: htmlPath },
  ]);

  const swappedDirectory = path.join(projectDir, 'stop-terminal-artifact-reconciliation-swapped');
  fs.mkdirSync(swappedDirectory, { recursive: true });
  fs.writeFileSync(path.join(swappedDirectory, path.basename(htmlPath)),
    '<!doctype html><title>Unexpected report target</title>', { mode: 0o600 });
  fs.renameSync(reportDirectory, `${reportDirectory}.original`);
  fs.symlinkSync(swappedDirectory, reportDirectory, 'dir');
  const [swappedReport] = store.listSkillReports(taskId);
  assert.equal(swappedReport.registeredArtifacts[0].available, false);
  assert.equal(swappedReport.registeredArtifacts[0].availabilityReason, 'empty_or_missing');
  fs.unlinkSync(reportDirectory);
  fs.renameSync(`${reportDirectory}.original`, reportDirectory);
  fs.rmSync(swappedDirectory, { recursive: true, force: true });

  const [job] = store.claimSkillReportArtifactJobs('stop-terminal-artifact-worker', 1);
  assert.equal(job.report_id, terminalReport.id);
  const archived = await store.processSkillReportArtifactJob(
    job.report_id,
    'stop-terminal-artifact-worker',
  );
  assert.equal(archived.ok, true, archived.error);
  const [managedReport] = store.listSkillReports(taskId);
  assert.equal(managedReport.artifacts.length, 1);
  assert.equal(managedReport.artifacts[0].fileName, path.basename(htmlPath));
});

test('one Skill report archives every distinct pytest HTML output with stable identities', async () => {
  ensureReportSkill();
  const taskId = 'pytest-multiple-html-artifact-task';
  const runtime = createRunningTask(taskId, 'pytest-multiple-html-artifact-worker');
  const reportDirectory = path.join(projectDir, 'multiple-html-reports');
  const reportFiles = [
    ['command-first.html', '<!doctype html><title>Command first</title>'],
    ['command-second.html', '<!doctype html><title>Command second</title>'],
    ['declared-third.html', '<!doctype html><title>Declared third</title>'],
  ];
  fs.mkdirSync(reportDirectory, { recursive: true });
  for (const [fileName, content] of reportFiles) {
    fs.writeFileSync(path.join(reportDirectory, fileName), content, { mode: 0o600 });
  }
  const declaredSecondPath = path.join(reportDirectory, reportFiles[1][0]);
  const declaredThirdPath = path.join(reportDirectory, reportFiles[2][0]);
  const input = reportFixture({
    reportKey: 'pytest-html:multiple',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: [
        'python3 -m pytest tests/first --html multiple-html-reports/command-first.html',
        'python3 -m pytest tests/second --html=multiple-html-reports/command-second.html',
        'python3 -m pytest tests/third --html=multiple-html-reports/declared-third.html',
      ].join(' && '),
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
    sections: [{
      id: 'runtime-evidence', title: 'Runtime evidence', kind: 'fields', priority: 'debug',
      defaultExpanded: false,
      fields: [
        { label: 'Normal final report', value: declaredSecondPath, format: 'code' },
        { label: 'Long final report', value: declaredThirdPath, format: 'code' },
      ],
    }],
  });
  const artifacts = reportFiles.map(([fileName], index) => ({
    key: ['first', 'normal', 'long'][index],
    kind: 'pytest-html',
    path: path.join(reportDirectory, fileName),
  }));
  const { report: published } = publishArtifactReport(
    taskId, runtime, input, artifacts, { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);

  assert.equal(archived.artifacts.length, 3);
  assert.deepEqual(
    archived.artifacts.map((artifact) => artifact.fileName).sort(),
    reportFiles.map(([fileName]) => fileName).sort(),
  );
  assert.equal(new Set(archived.artifacts.map((artifact) => artifact.key)).size, 3);
  assert.equal(
    archived.artifacts.find((artifact) => artifact.fileName === 'command-second.html').key,
    'normal',
  );
  for (const artifact of archived.artifacts) {
    const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
    try {
      assert.equal(
        await opened.fileHandle.readFile('utf8'),
        reportFiles.find(([fileName]) => fileName === artifact.fileName)[1],
      );
    } finally {
      await opened.fileHandle.close();
    }
  }

  const repeated = await store.archiveSkillReportArtifacts(taskId, published.id);
  assert.deepEqual(
    repeated.artifacts.map((artifact) => artifact.id).sort(),
    archived.artifacts.map((artifact) => artifact.id).sort(),
  );
  assert.equal(
    store.listSessionWorklogs(taskId)
      .filter((entry) => entry.kind === 'skill.report.artifact.archived').length,
    3,
  );
});

test('invalid pytest HTML outputs do not block other outputs from the same report', async () => {
  ensureReportSkill();
  const taskId = 'pytest-multiple-html-partial-artifact-task';
  const runtime = createRunningTask(taskId, 'pytest-multiple-html-partial-artifact-worker');
  const reportDirectory = path.join(projectDir, 'partial-html-reports');
  const missingPath = path.join(reportDirectory, 'missing.html');
  const oversizedPath = path.join(reportDirectory, 'oversized.html');
  const validPath = path.join(reportDirectory, 'valid.html');
  const validHtml = '<!doctype html><title>Valid report</title>';
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(oversizedPath, '', { mode: 0o600 });
  fs.truncateSync(oversizedPath, (64 * 1024 * 1024) + 1);
  fs.writeFileSync(validPath, validHtml, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:multiple-partial',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: [
        `pytest tests/missing --html ${JSON.stringify(missingPath)}`,
        `pytest tests/oversized --html ${JSON.stringify(oversizedPath)}`,
        `pytest tests/valid --html ${JSON.stringify(validPath)}`,
      ].join(' && '),
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(taskId, runtime, input, [
    { key: 'missing', kind: 'pytest-html', path: missingPath },
    { key: 'oversized', kind: 'pytest-html', path: oversizedPath },
    { key: 'valid', kind: 'pytest-html', path: validPath },
  ]);

  await assert.rejects(
    store.archiveSkillReportArtifacts(taskId, published.id),
    /Failed to archive 2 of 3 declared artifacts:.*does not exist.*exceeds 67108864 bytes/,
  );

  const [artifact] = store.listSkillReports(taskId)[0].artifacts;
  assert.equal(artifact.fileName, 'valid.html');
  const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    assert.equal(await opened.fileHandle.readFile('utf8'), validHtml);
  } finally {
    await opened.fileHandle.close();
  }
});

test('archives declared analysis HTML and Markdown alongside pytest HTML', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('failure-analysis-artifact-task', 'failure-analysis-artifact-worker');
  const htmlPath = path.join(projectDir, 'failure-analysis-result.html');
  const markdownPath = path.join(projectDir, 'failure_analysis_result.md');
  const analysisHtmlPath = path.join(projectDir, 'failure_analysis_result.html');
  const analysisHtml = '<!doctype html><html><head><title>Failure analysis</title></head><body><h1>证据与结论</h1></body></html>';
  fs.writeFileSync(htmlPath, '<!doctype html><title>Pytest result</title>', { mode: 0o600 });
  fs.writeFileSync(markdownPath, '# Failure analysis\n\n- BUG: 1\n', { mode: 0o600 });
  fs.writeFileSync(analysisHtmlPath, analysisHtml, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'failure-analysis:artifact',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: `python3 -m pytest tests --html ${JSON.stringify(htmlPath)}`,
      workingDirectory: projectDir,
      commandPath: path.join(projectDir, 'failure-analysis.cmd'),
    },
    sections: [{
      id: 'runtime-evidence', title: 'Runtime evidence', kind: 'fields', priority: 'debug',
      defaultExpanded: false,
      fields: [{ label: 'Failure report', value: markdownPath, format: 'code' }],
    }],
  });
  const artifacts = [
    { key: 'pytest', kind: 'pytest-html', path: htmlPath },
    { key: 'failure-analysis', kind: 'failure-analysis-markdown', path: markdownPath },
    { key: 'failure-analysis-html', kind: 'failure-analysis-html', path: analysisHtmlPath },
  ];
  const { report: published, external } = publishArtifactReport(
    'failure-analysis-artifact-task',
    runtime,
    input,
    artifacts,
    { artifacts },
  );
  assert.equal(published.registeredArtifacts.find(artifact => artifact.key === 'failure-analysis-html').kind,
    'failure-analysis-html');
  const preview = await store.openExternalAttemptArtifactFile('failure-analysis-artifact-task', external.id, 'failure-analysis-html');
  try { assert.equal(await preview.fileHandle.readFile('utf8'), analysisHtml); }
  finally { await preview.fileHandle.close(); }

  const archived = await store.archiveSkillReportArtifacts(
    'failure-analysis-artifact-task',
    published.id,
  );

  assert.equal(archived.artifacts.length, 3);
  const archivedHtml = archived.artifacts.find(artifact => artifact.kind === 'failure-analysis-html');
  assert.equal(archivedHtml.fileName, 'failure_analysis_result.html');
  const redirect = await store.openExternalAttemptArtifactFile('failure-analysis-artifact-task', external.id, 'failure-analysis-html');
  assert.equal(redirect.redirectUrl, archivedHtml.url);
  const openedHtml = await store.openSkillReportArtifactFile('failure-analysis-artifact-task', published.id, archivedHtml.id);
  try { assert.equal(await openedHtml.fileHandle.readFile('utf8'), analysisHtml); }
  finally { await openedHtml.fileHandle.close(); }
  const markdown = archived.artifacts.find((artifact) => artifact.kind === 'failure-analysis-markdown');
  assert.ok(markdown);
  assert.equal(markdown.fileName, 'failure_analysis_result.md');
  assert.equal(markdown.mediaType, 'text/markdown; charset=utf-8');
  const opened = await store.openSkillReportArtifactFile(
    'failure-analysis-artifact-task', published.id, markdown.id,
  );
  try {
    assert.equal(await opened.fileHandle.readFile('utf8'), '# Failure analysis\n\n- BUG: 1\n');
  } finally {
    await opened.fileHandle.close();
  }
});

test('live command audit mounts analysis in the producing Turn and final recovery keeps its identity', async () => {
  ensureReportSkill();
  const taskId = 'live-analysis-same-turn';
  const runtime = createRunningTask(taskId, `${taskId}-worker`);
  const analysisPath = path.join(projectDir, `${taskId}.html`);
  const rolloutPath = path.join(projectDir, `${taskId}.jsonl`);
  const content = '<!doctype html><title>失败分析</title><p>已有分析结果</p>';
  fs.writeFileSync(analysisPath, content);
  const envelope = (payload) => JSON.stringify({
    timestamp: new Date().toISOString(), type: 'response_item', payload,
  }) + '\n';
  const command = `python3 analyze.py --output ${JSON.stringify(analysisPath)}`;
  fs.writeFileSync(rolloutPath, envelope({ type: 'custom_tool_call', call_id: 'render-analysis', name: 'exec',
    input: `text(await tools.exec_command(${JSON.stringify({ cmd: command, workdir: projectDir })}));` }));
  const options = { '--task': taskId, '--turn': runtime.turn.id, '--attempt': runtime.attemptId,
    '--rollout': rolloutPath, '--working-dir': projectDir };
  const reader = createRolloutAuditReader(options);

  // 生成命令尚未返回时，保留执行中状态，等待真实完成记录。
  reader.read();
  const execution = store.listCommandExecutions(taskId)[0];
  assert.equal(execution.status, 'in_progress');
  const input = reportFixture({ reportKey: `${taskId}:analysis`, reportType: 'failure-analysis', primaryExecution: null,
    executionEvidence: { commandExecutionId: execution.id },
    artifacts: [{ key: 'analysis', kind: 'failure-analysis-html', path: analysisPath }] });
  assert.equal(execution.finishedAt, '');

  // 输出跨写入且中文字符被拆分时，必须等完整记录落盘后才标记完成。
  const output = Buffer.from(envelope({ type: 'custom_tool_call_output', call_id: 'render-analysis', output: '生成成功' }));
  const splitAt = output.indexOf(Buffer.from('生成')) + 1;
  fs.appendFileSync(rolloutPath, output.subarray(0, splitAt));
  reader.read();
  reader.read();
  assert.equal(store.listCommandExecutions(taskId)[0].finishedAt, '');
  fs.appendFileSync(rolloutPath, output.subarray(splitAt));
  reader.read();
  assert.equal(store.listCommandExecutions(taskId)[0].output, '生成成功');
  assert.equal(store.listCommandExecutions(taskId)[0].status, 'completed');

  // 同一轮仍在执行时，真实生成命令已可用于挂载并读取分析 HTML。
  assert.equal(store.getSession(taskId).status, 'running');
  const published = store.publishSkillReport(taskId, input, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const opened = await store.openSkillReportArtifactFile(taskId, published.id, archived.artifacts[0].id);
  try { assert.equal(await opened.fileHandle.readFile('utf8'), content); }
  finally { await opened.fileHandle.close(); }

  // 会话结束补录及文件追加后的再次补录，都复用审计身份且不重复写命令事件。
  const commandEvents = () => store.listSessionWorklogs(taskId, { limit: 100 })
    .filter((event) => event.payload?.event?.item?.type === 'command_execution');
  assert.equal(commandEvents().length, 2);
  recoverRollout(options);
  fs.appendFileSync(rolloutPath, envelope({ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: '分析报告已挂载' }] }));
  recoverRollout(options);
  assert.equal(commandEvents().length, 2);
  assert.equal(store.listCommandExecutions(taskId).length, 1);
  assert.equal(store.listCommandExecutions(taskId)[0].id, execution.id);
  reader.close();
});

for (const exitCode of [0, 2]) {
  test(`native function shell calls retain the producing command through polling and exit ${exitCode}`, async () => {
    ensureReportSkill();
    const taskId = `native-shell-audit-${exitCode}`;
    const runtime = createRunningTask(taskId, `${taskId}-worker`);
    const rolloutPath = path.join(projectDir, `${taskId}.jsonl`);
    const analysisPath = path.join(projectDir, `${taskId}.html`);
    const record = payload => JSON.stringify({
      timestamp: new Date().toISOString(), type: 'response_item', payload,
    }) + '\n';
    const call = (id, name, args) => record({
      type: 'function_call', name, call_id: id, arguments: JSON.stringify(args),
    });
    const output = (id, state, text) => record({
      type: 'function_call_output', call_id: id,
      output: `Chunk ID: ${id}\nWall time: 0.0010 seconds\nProcess ${state}\nOriginal token count: 1\nOutput:\n${text}`,
    });
    const command = `python3 render.py --output ${analysisPath}`;
    fs.writeFileSync(analysisPath, '<!doctype html><title>实际生成的分析文件</title>');
    fs.writeFileSync(rolloutPath,
      call('provider-read', 'execute_action', { actionId: 'confluence.get_page', input: { pageId: '123' } })
      + record({ type: 'function_call_output', call_id: 'provider-read', output: '{"status":"SUCCEEDED"}' })
      + call('render', 'exec_command', { cmd: command, workdir: projectDir })
      + output('render', 'running with session ID 7311', 'FIRST'));
    const options = { '--task': taskId, '--turn': runtime.turn.id, '--attempt': runtime.attemptId,
      '--rollout': rolloutPath, '--working-dir': projectDir };
    const reader = createRolloutAuditReader(options);
    try {
      reader.read();
      const executions = store.listCommandExecutions(taskId);
      assert.equal(executions.length, 1);
      const execution = executions[0];
      assert.equal(execution.command, command);
      assert.equal(execution.workingDirectory, projectDir);
      assert.equal(execution.finishedAt, '');
      const input = reportFixture({ reportKey: `${taskId}:analysis`, reportType: 'failure-analysis',
        primaryExecution: null, executionEvidence: { commandExecutionId: execution.id },
        artifacts: [{ key: 'analysis', kind: 'failure-analysis-html', path: analysisPath }] });
      const context = { turnId: runtime.turn.id, attemptId: runtime.attemptId };
      const premature = store.publishSkillReport(taskId, input, context);
      await assert.rejects(store.archiveSkillReportArtifacts(taskId, premature.id), /terminal foreground execution/);

      fs.appendFileSync(rolloutPath, call('poll', 'functions.write_stdin', { session_id: 7311, chars: '' })
        + output('poll', 'running with session ID 7311', 'SECOND'));
      reader.read();
      assert.equal(store.listCommandExecutions(taskId).find(row => row.id === execution.id).finishedAt, '');

      fs.appendFileSync(rolloutPath, call('finish', 'write_stdin', { session_id: 7311, chars: '' })
        + output('finish', `exited with code ${exitCode}`, 'FINAL'));
      reader.read();
      const completed = store.listCommandExecutions(taskId).find(row => row.id === execution.id);
      assert.equal(completed.status, exitCode ? 'failed' : 'completed');
      assert.equal(completed.exitCode, exitCode);
      assert.match(completed.output, /FIRST[\s\S]*SECOND[\s\S]*FINAL/);
      const published = store.publishSkillReport(taskId, input, context);
      const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
      assert.equal(archived.artifacts.length, 1);
      recoverRollout(options);
      assert.equal(store.listCommandExecutions(taskId).filter(row => row.command === command).length, 1);
    } finally { reader.close(); }
  });
}

test('live audit waits for a deferred tool cell to finish before completing its commands', () => {
  ensureReportSkill();
  const taskId = 'live-analysis-deferred';
  const runtime = createRunningTask(taskId, `${taskId}-worker`);
  const rolloutPath = path.join(projectDir, `${taskId}.jsonl`);
  const record = (payload) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload }) + '\n';
  fs.writeFileSync(rolloutPath, record({ type: 'custom_tool_call', name: 'exec', call_id: 'render',
    input: `text(await tools.exec_command(${JSON.stringify({ cmd: 'python3 render.py', workdir: projectDir })}));` })
    + record({ type: 'custom_tool_call_output', call_id: 'render', output: 'Script running with cell ID render-cell\nOutput:\nFIRST_SEGMENT' }));
  const options = { '--task': taskId, '--turn': runtime.turn.id, '--attempt': runtime.attemptId,
    '--rollout': rolloutPath, '--working-dir': projectDir };
  const reader = createRolloutAuditReader(options);
  // 工具返回仍在运行的 cell 时，不能将生成命令误记为已完成。
  reader.read();
  assert.equal(store.listCommandExecutions(taskId)[0].finishedAt, '');
  for (const [callId, output] of [['poll-1', 'Script running with cell ID render-cell\nOutput:\nSECOND_SEGMENT'],
    ['poll-2', 'Script completed\nOutput:\nRendered HTML']]) {
    fs.appendFileSync(rolloutPath, record({ type: 'custom_tool_call', name: 'wait', call_id: callId,
      input: JSON.stringify({ cell_id: 'render-cell' }) })
      + record({ type: 'custom_tool_call_output', call_id: callId, output }));
    reader.read();
    const renderer = store.listCommandExecutions(taskId).find((row) => row.command === 'python3 render.py');
    assert.equal(renderer.status, callId === 'poll-1' ? 'in_progress' : 'completed');
  }
  // 后续 wait 的真实终态回填原命令，最终补录仍复用原身份。
  const renderer = store.listCommandExecutions(taskId).find((row) => row.command === 'python3 render.py');
  assert.match(renderer.output, /FIRST_SEGMENT[\s\S]*SECOND_SEGMENT[\s\S]*Rendered HTML/);
  assert.match(renderer.output, /Rendered HTML/);
  recoverRollout(options);
  assert.equal(store.listCommandExecutions(taskId).find((row) => row.command === 'python3 render.py').id, renderer.id);
  assert.equal(store.listCommandExecutions(taskId).find((row) => row.command === 'python3 render.py').output, renderer.output);
  reader.close();
});

for (const exitCode of [0, 2]) {
  test(`shell audit keeps the original command running until write_stdin reports exit ${exitCode}`, async () => {
    ensureReportSkill();
    const taskId = `shell-audit-exit-${exitCode}`;
    const runtime = createRunningTask(taskId, `${taskId}-worker`);
    const rolloutPath = path.join(projectDir, `${taskId}.jsonl`);
    const analysisPath = path.join(projectDir, `${taskId}.html`);
    const record = (payload) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload }) + '\n';
    const call = (id, input) => record({ type: 'custom_tool_call', name: 'exec', call_id: id, input });
    const output = (id, value) => record({ type: 'custom_tool_call_output', call_id: id,
      output: `Script completed\nOutput:\n${JSON.stringify(value)}` });
    fs.writeFileSync(analysisPath, '<!doctype html><title>尚未生成完整报告</title>');
    fs.writeFileSync(rolloutPath, call('render', `text(await tools.exec_command(${JSON.stringify({
      cmd: `python3 render.py --output ${analysisPath}`, workdir: projectDir,
    })}));`) + output('render', { session_id: 7311, wall_time_seconds: 1, output: 'FIRST_OUTPUT' }));
    const options = { '--task': taskId, '--turn': runtime.turn.id, '--attempt': runtime.attemptId,
      '--rollout': rolloutPath, '--working-dir': projectDir };
    const reader = createRolloutAuditReader(options);
    try {
      // exec 已返回不代表 shell 退出；报告文件存在也不能提前归档。
      reader.read();
      const execution = store.listCommandExecutions(taskId)[0];
      assert.equal(execution.status, 'in_progress');
      assert.equal(execution.finishedAt, '');
      const input = reportFixture({ reportKey: `${taskId}:analysis`, reportType: 'failure-analysis', primaryExecution: null,
        executionEvidence: { commandExecutionId: execution.id },
        artifacts: [{ key: 'analysis', kind: 'failure-analysis-html', path: analysisPath }] });
      const context = { turnId: runtime.turn.id, attemptId: runtime.attemptId };
      const premature = store.publishSkillReport(taskId, input, context);
      await assert.rejects(store.archiveSkillReportArtifacts(taskId, premature.id), /terminal foreground execution/);

      // 连续轮询把输出追加回原命令，仍在运行时不写 finishedAt。
      fs.appendFileSync(rolloutPath, call('poll', 'text(await tools.write_stdin({session_id:7311,chars:"",yield_time_ms:1000}));')
        + output('poll', { session_id: 7311, wall_time_seconds: 1, output: 'SECOND_OUTPUT' }));
      reader.read();
      assert.equal(store.listCommandExecutions(taskId).find(row => row.id === execution.id).finishedAt, '');

      // 真实退出结果才完成原命令，并保留退出码及全部分段证据。
      fs.appendFileSync(rolloutPath, call('finish', `text(await tools.write_stdin(${JSON.stringify({ session_id: 7311, chars: '' })}));`)
        + output('finish', { exit_code: exitCode, output: 'FINAL_OUTPUT' }));
      fs.writeFileSync(analysisPath, '<!doctype html><title>完整分析报告</title><p>真实终态证据</p>');
      reader.read();
      const completed = store.listCommandExecutions(taskId).find(row => row.id === execution.id);
      assert.equal(completed.status, exitCode ? 'failed' : 'completed');
      assert.equal(completed.exitCode, exitCode);
      assert.ok(completed.finishedAt);
      assert.match(completed.output, /FIRST_OUTPUT[\s\S]*SECOND_OUTPUT[\s\S]*FINAL_OUTPUT/);
      const published = store.publishSkillReport(taskId, { ...input, summary: '收集到真实 shell 终态。' }, context);
      const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
      assert.equal(archived.artifacts.length, 1);
      reader.read({ final: true });
      assert.equal(store.listCommandExecutions(taskId).find(row => row.id === execution.id).output, completed.output);
      assert.equal(store.listCommandExecutions(taskId).filter(row => row.id === execution.id).length, 1);
    } finally { reader.close(); }
  });
}

test('multiple shell Sessions finish independently and interrupted audits retain collected output', () => {
  ensureReportSkill();
  const taskId = 'shell-audit-multiple';
  const runtime = createRunningTask(taskId, `${taskId}-worker`);
  const rolloutPath = path.join(projectDir, `${taskId}.jsonl`);
  const record = (payload) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload }) + '\n';
  const output = (id, value) => record({ type: 'custom_tool_call_output', call_id: id,
    output: `Script completed\nOutput:\n${JSON.stringify(value)}` });
  fs.writeFileSync(rolloutPath, record({ type: 'custom_tool_call', name: 'exec', call_id: 'render',
    input: `text(await tools.exec_command(${JSON.stringify({ cmd: 'python3 render.py', workdir: projectDir })}));` })
    + output('render', [{ session_id: 7311, output: 'FIRST', wall_time_seconds: 1 },
      { session_id: 7312, output: 'SECOND', wall_time_seconds: 1 }]));
  const options = { '--task': taskId, '--turn': runtime.turn.id, '--attempt': runtime.attemptId,
    '--rollout': rolloutPath, '--working-dir': projectDir };
  const reader = createRolloutAuditReader(options);
  try {
    reader.read();
    const execution = store.listCommandExecutions(taskId)[0];
    fs.appendFileSync(rolloutPath, record({ type: 'custom_tool_call', name: 'exec', call_id: 'poll',
      input: 'text(await tools.write_stdin({session_id:7311,chars:""})); text(await tools.write_stdin({session_id:7312,chars:""}));' })
      + output('poll', [{ exit_code: 2, output: 'FIRST_FAILED' }, { session_id: 7312, output: 'SECOND_RUNNING', wall_time_seconds: 1 }]));
    // 一项退出不能提前完成整个生成命令，剩余 Session 继续等待。
    reader.read();
    const running = store.listCommandExecutions(taskId).find(row => row.id === execution.id);
    assert.equal(running.finishedAt, '');
    assert.match(running.output, /FIRST_FAILED[\s\S]*SECOND_RUNNING/);

    // 会话中断后保留已收集输出，不把剩余进程误记为成功。
    reader.read({ final: true });
    const interrupted = store.listCommandExecutions(taskId).find(row => row.id === execution.id);
    assert.equal(interrupted.status, 'interrupted');
    assert.match(interrupted.output, /FIRST_FAILED[\s\S]*SECOND_RUNNING[\s\S]*No terminal/);
  } finally { reader.close(); }
});

for (const [workspaceMode, format] of [
  ['shared', 'markdown'], ['shared', 'html'],
  ['session-clone', 'markdown'], ['session-clone', 'html'],
]) {
  test(`foreground analysis commands archive ${format} without a background Attempt (${workspaceMode})`, async () => {
    ensureReportSkill();
    const id = `foreground-analysis-${workspaceMode}-${format}`;
    const runtime = createRunningTask(id, `${id}-worker`, { workspaceMode });
    const task = store.getSession(id);
    const directory = workspaceMode === 'session-clone' ? path.join(task.sessionRoot, '.agent') : projectDir;
    fs.mkdirSync(directory, { recursive: true });
    const analysisPath = path.join(task.sessionRoot || directory, `${id}.${format === 'html' ? 'html' : 'md'}`);
    const content = format === 'html'
      ? '<!doctype html><html lang="zh-CN"><head><title>分析报告</title><style>body{color:#123}</style></head><body><h1>失败分析</h1><details><summary>证据</summary>Expected / actual</details></body></html>'
      : '# Foreground failure analysis\n\nExpected / actual and evidence.\n';
    fs.writeFileSync(analysisPath, content);
    const execution = store.recordCommandExecution({
      taskId: id, turnId: runtime.turn.id, attemptId: runtime.attemptId,
      configuredWorkingDirectory: directory,
      event: { type: 'item.completed', item: { id: `${id}-command`, type: 'command_execution',
        command: `python3 analyze.py --output ${JSON.stringify(analysisPath)}`, cwd: directory,
        status: 'completed', exit_code: 0 } },
    });
    const input = reportFixture({ reportKey: `${id}:analysis`, reportType: 'failure-analysis', primaryExecution: null,
      executionEvidence: { commandExecutionId: execution.id },
      artifacts: [{ key: 'analysis', kind: `failure-analysis-${format}`, path: analysisPath }] });
    const published = store.publishSkillReport(id, input, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
    assert.equal(published.stepRunId, '');
    const archived = await store.archiveSkillReportArtifacts(id, published.id);
    assert.equal(archived.artifacts.length, 1);
    assert.equal(archived.executionEvidence.commandExecutionId, execution.id);
    assert.equal(archived.artifacts[0].kind, `failure-analysis-${format}`);
    assert.equal(archived.artifacts[0].fileName, path.basename(analysisPath));
    assert.equal(archived.artifacts[0].mediaType, `text/${format}; charset=utf-8`);
    fs.writeFileSync(analysisPath, 'Later source edits must not change the published report.');
    const opened = await store.openSkillReportArtifactFile(id, published.id, archived.artifacts[0].id);
    try { assert.equal(await opened.fileHandle.readFile('utf8'), content); }
    finally { await opened.fileHandle.close(); }
    assert.equal(getDatabase().prepare('SELECT COUNT(*) AS count FROM external_attempts WHERE task_id=?').get(id).count, 0);
    assert.equal(store.publishSkillReport(id, input, { turnId: runtime.turn.id, attemptId: runtime.attemptId }).idempotent, true);
    const otherId = `${id}-other`;
    const other = createRunningTask(otherId, `${otherId}-worker`);
    assert.throws(() => store.publishSkillReport(otherId, input, { turnId: other.turn.id, attemptId: other.attemptId }),
      /commandExecutionId does not belong/);
  });
}

test('analysis artifact formats accept their own extensions and preserve execution evidence', () => {
  for (const [kind, extension] of [['failure-analysis-html', 'html'], ['failure-analysis-html', 'htm'],
    ['failure-analysis-markdown', 'md']]) {
    const report = reportFixture({ executionEvidence: { commandExecutionId: 'execution-analysis' },
      artifacts: [{ key: 'analysis', kind, path: `/tmp/analysis.${extension}` }] });
    assert.equal(normalizeSkillReport(report).artifacts[0].kind, kind);
    const wrongExtension = kind === 'failure-analysis-html' ? 'md' : 'html';
    assert.throws(() => normalizeSkillReport({ ...report,
      artifacts: [{ key: 'analysis', kind, path: `/tmp/analysis.${wrongExtension}` }] }), /unsupported extension/);
  }
});

test('execution evidence selects exactly one existing execution identity', () => {
  const evidence = normalizeSkillReport(reportFixture({ executionEvidence: { commandExecutionId: 'execution-analysis' } })).executionEvidence;
  assert.deepEqual(evidence, { commandExecutionId: 'execution-analysis' });
  assert.throws(() => normalizeSkillReport(reportFixture({ executionEvidence: {} })), /exactly one/);
  assert.throws(() => normalizeSkillReport(reportFixture({ executionEvidence: {
    commandExecutionId: 'execution-analysis', externalAttemptId: 'external-analysis',
  } })), /exactly one/);
});

test('terminal tracked pytest authorizes HTML archival outside task workspace roots', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-tracked-external-task';
  const runtime = createRunningTask(taskId, 'pytest-html-tracked-external-worker');
  const externalDirectory = path.join(tempDir, 'business-checkout', taskId);
  const tracked = registerTrackedPytest(taskId, externalDirectory, { runtime });
  const published = store.publishSkillReport(taskId, reportFixture({
    reportKey: 'pytest-html:tracked-external',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: tracked.command,
      commandPath: tracked.commandPath,
      workingDirectory: externalDirectory,
    },
    executionEvidence: { externalAttemptId: tracked.external.id },
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: tracked.htmlPath }],
  }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  assert.equal(archived.artifacts.length, 1);
  assert.equal(archived.artifacts[0].fileName, path.basename(tracked.htmlPath));
  assert.ok(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'skill.report.artifact.archived'
      && entry.payload.sourceExternalAttemptId === tracked.external.id
  )));
});

test('terminal tracked pytest authorizes every evidenced HTML outside task workspace roots', async () => {
  ensureReportSkill();
  const taskId = 'pytest-multiple-html-tracked-external-task';
  const runtime = createRunningTask(taskId, 'pytest-multiple-html-tracked-external-worker');
  const externalDirectory = path.join(tempDir, 'business-checkout', taskId);
  const tracked = registerTrackedPytest(taskId, externalDirectory, {
    runtime,
    htmlNames: ['first-external.html', 'second-external.html'],
  });
  const published = store.publishSkillReport(taskId, reportFixture({
    reportKey: 'pytest-html:multiple-tracked-external',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: tracked.command,
      commandPath: tracked.commandPath,
      workingDirectory: externalDirectory,
    },
    executionEvidence: { externalAttemptId: tracked.external.id },
    artifacts: tracked.htmlPaths.map((htmlPath, index) => ({
      key: `report-${index + 1}`, kind: 'pytest-html', path: htmlPath,
    })),
  }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);

  assert.deepEqual(
    archived.artifacts.map((artifact) => artifact.fileName).sort(),
    tracked.htmlPaths.map((htmlPath) => path.basename(htmlPath)).sort(),
  );
  const archiveEvents = store.listSessionWorklogs(taskId)
    .filter((entry) => entry.kind === 'skill.report.artifact.archived');
  assert.equal(archiveEvents.length, 2);
  assert.equal(archiveEvents.every((entry) => (
    entry.payload.sourceExternalAttemptId === tracked.external.id
  )), true);
});

test('explicit artifact path is validated against its tracked command instead of display fields', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-declared-external-task';
  const runtime = createRunningTask(taskId, 'pytest-html-declared-external-worker');
  const externalDirectory = path.join(tempDir, 'business-checkout', taskId);
  const tracked = registerTrackedPytest(taskId, externalDirectory, { runtime });
  const input = reportFixture({
    reportKey: 'pytest-html:declared-external',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'python3 -m pytest tests --html <LOCAL_REPORT_OMITTED_OVER_64MB>',
      commandPath: tracked.commandPath,
      workingDirectory: externalDirectory,
    },
    sections: [{
      id: 'runtime-evidence', title: 'Runtime evidence', kind: 'fields', priority: 'debug',
      defaultExpanded: false,
      fields: [{ label: 'Local report path', value: tracked.htmlPath, format: 'code' }],
    }],
  });
  const published = store.publishSkillReport(taskId, {
    ...input,
    executionEvidence: { externalAttemptId: tracked.external.id },
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: tracked.htmlPath }],
  }, {
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
  });

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);

  assert.equal(archived.artifacts.length, 1);
  assert.equal(archived.artifacts[0].kind, 'pytest-html');
  assert.equal(archived.artifacts[0].fileName, path.basename(tracked.htmlPath));

  const untrackedPath = path.join(externalDirectory, 'untracked.html');
  fs.writeFileSync(untrackedPath, '<!doctype html><title>Untracked</title>', { mode: 0o600 });
  const mismatched = store.publishSkillReport(taskId, {
    ...input,
    reportKey: 'pytest-html:declared-external-mismatch',
    executionEvidence: { externalAttemptId: tracked.external.id },
    artifacts: [{ key: 'untracked', kind: 'pytest-html', path: untrackedPath }],
    sections: [{
      ...input.sections[0],
      fields: [{ label: 'Local report path', value: untrackedPath, format: 'code' }],
    }],
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  await assert.rejects(
    store.archiveSkillReportArtifacts(taskId, mismatched.id),
    /is not an exact --html output/,
  );
});

test('external pytest HTML archival requires matching command and terminal evidence', async () => {
  ensureReportSkill();
  const cases = [
    { suffix: 'command', running: false, wrongPath: true, error: /is not an exact --html output/ },
    { suffix: 'running', running: true, wrongPath: false, error: /must identify a terminal background execution/ },
  ];
  for (const fixture of cases) {
    const taskId = `pytest-html-tracked-${fixture.suffix}-task`;
    const runtime = createRunningTask(taskId, `pytest-html-tracked-${fixture.suffix}-worker`);
    const externalDirectory = path.join(tempDir, 'business-checkout', taskId);
    const tracked = registerTrackedPytest(taskId, externalDirectory, {
      runtime, running: fixture.running,
    });
    const declaredPath = fixture.wrongPath
      ? path.join(externalDirectory, 'not-command-output.html')
      : tracked.htmlPath;
    if (fixture.wrongPath) {
      fs.writeFileSync(declaredPath, '<!doctype html><title>Wrong output</title>', { mode: 0o600 });
    }
    const published = store.publishSkillReport(taskId, reportFixture({
      reportKey: `pytest-html:tracked-${fixture.suffix}`,
      primaryExecution: {
        ...reportFixture().primaryExecution,
        command: tracked.command,
        commandPath: tracked.commandPath,
        workingDirectory: externalDirectory,
      },
      executionEvidence: { externalAttemptId: tracked.external.id },
      artifacts: [{ key: 'normal', kind: 'pytest-html', path: declaredPath }],
    }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });

    await assert.rejects(
      store.archiveSkillReportArtifacts(taskId, published.id),
      fixture.error,
    );
    assert.deepEqual(store.listSkillReports(taskId)[0].artifacts, []);
  }
});

test('artifact execution evidence cannot be reused by another task', async () => {
  ensureReportSkill();
  const ownerRuntime = createRunningTask('artifact-evidence-owner-task', 'artifact-evidence-owner-worker');
  const reportRuntime = createRunningTask('artifact-evidence-other-task', 'artifact-evidence-other-worker');
  const htmlPath = path.join(projectDir, 'cross-task-report.html');
  const command = `pytest -v tests --html ${JSON.stringify(htmlPath)}`;
  fs.writeFileSync(htmlPath, '<!doctype html><title>Cross task</title>', { mode: 0o600 });
  const external = registerArtifactExecution(
    'artifact-evidence-owner-task', ownerRuntime, projectDir, command,
  );
  assert.throws(
    () => store.publishSkillReport('artifact-evidence-other-task', reportFixture({
      reportKey: 'pytest-html:cross-task-evidence',
      executionEvidence: { externalAttemptId: external.id },
      artifacts: [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
      primaryExecution: {
        ...reportFixture().primaryExecution,
        command,
        workingDirectory: projectDir,
      },
    }), { turnId: reportRuntime.turn.id, attemptId: reportRuntime.attemptId }),
    /executionEvidence does not belong to this task/,
  );
});

test('pytest HTML archival embeds local stylesheets and their local assets', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-styles-task', 'pytest-html-styles-worker');
  const reportDirectory = path.join(projectDir, 'styled-report');
  const assetDirectory = path.join(reportDirectory, 'assets');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const html = [
    '<!doctype html><html><head>',
    '<link media="screen" href="assets/style.css" rel="stylesheet" type="text/css"/>',
    '</head><body><p>2 passed</p>',
    '<script>sessionStorage.setItem("pytest", "ready")</script></body></html>',
  ].join('');
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  fs.mkdirSync(assetDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  fs.writeFileSync(
    path.join(assetDirectory, 'style.css'),
    'body { font-family: sans-serif; background-image: url("dot.png"); }',
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(assetDirectory, 'dot.png'), image, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:styles',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html styled-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-styles-task', runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );
  const archived = await store.archiveSkillReportArtifacts(
    'pytest-html-styles-task',
    published.id,
  );
  const [artifact] = archived.artifacts;
  const opened = await store.openSkillReportArtifactFile(
    'pytest-html-styles-task',
    published.id,
    artifact.id,
  );
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    assert.doesNotMatch(archivedHtml, /<link\b/i);
    assert.match(archivedHtml, /<style type="text\/css" media="screen">/);
    assert.match(archivedHtml, /font-family: sans-serif/);
    assert.match(archivedHtml, new RegExp(`data:image/png;base64,${image.toString('base64')}`));
    assert.match(archivedHtml, /<script data-codex-pytest-storage>/);
    assert.equal(
      archivedHtml.indexOf('data-codex-pytest-storage')
        < archivedHtml.indexOf('sessionStorage.setItem'),
      true,
    );
    assert.equal(artifact.bytes, Buffer.byteLength(archivedHtml));
    assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
  } finally {
    await opened.fileHandle.close();
  }

  const artifactDirectory = path.join(
    dataDir,
    'sessions',
    'pytest-html-styles-task',
    'skill-report-artifacts',
    published.id,
  );
  const artifactPath = path.join(artifactDirectory, `${artifact.id}.html`);
  fs.writeFileSync(artifactPath, html, { mode: 0o600 });
  const database = new Database(path.join(dataDir, 'codex-tasks.db'));
  database.prepare('UPDATE skill_report_artifacts SET bytes=?, sha256=? WHERE id=?').run(
    Buffer.byteLength(html),
    require('node:crypto').createHash('sha256').update(html).digest('hex'),
    artifact.id,
  );
  database.close();

  const repaired = await store.archiveSkillReportArtifacts(
    'pytest-html-styles-task',
    published.id,
  );
  assert.equal(repaired.artifacts[0].bytes > Buffer.byteLength(html), true);
  assert.equal(repaired.artifacts[0].sha256, artifact.sha256);
  const reopened = await store.openSkillReportArtifactFile(
    'pytest-html-styles-task',
    published.id,
    artifact.id,
  );
  try {
    const repairedHtml = await reopened.fileHandle.readFile('utf8');
    assert.doesNotMatch(repairedHtml, /<link\b/i);
    assert.match(repairedHtml, /font-family: sans-serif/);
  } finally {
    await reopened.fileHandle.close();
  }
});

test('pytest HTML archival hosts entity-encoded MP4 and HLS media dependencies', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-media-task';
  const runtime = createRunningTask(taskId, 'pytest-html-media-worker');
  const reportDirectory = path.join(projectDir, 'media-report');
  const videoDirectory = path.join(projectDir, 'videos', 'media-run');
  const scriptDirectory = path.join(reportDirectory, 'assets', 'video');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const mp4 = Buffer.from('0123456789abcdef', 'utf8');
  const segment = Buffer.from('hls-segment-bytes', 'utf8');
  fs.mkdirSync(videoDirectory, { recursive: true });
  fs.mkdirSync(scriptDirectory, { recursive: true });
  fs.writeFileSync(path.join(videoDirectory, 'clip.mp4'), mp4, { mode: 0o600 });
  fs.writeFileSync(path.join(videoDirectory, 'segment.ts'), segment, { mode: 0o600 });
  fs.writeFileSync(
    path.join(videoDirectory, 'stream.m3u8'),
    '#EXTM3U\n#EXTINF:1.0,\nsegment.ts\n#EXT-X-ENDLIST\n',
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(scriptDirectory, 'hls.min.js'),
    'window.Hls = { isSupported: function(){ return true; } };',
    { mode: 0o600 },
  );
  const html = [
    '<!doctype html><html><head><script src="assets/video/hls.min.js"></script></head><body>',
    '<div id="data-container" data-jsonblob="{&#34;row&#34;:&#34;',
    '&lt;a href=\\&#34;../videos/media-run/clip.mp4\\&#34; data-src=\\&#34;../videos/media-run/clip.mp4\\&#34;&gt;MP4&lt;/a&gt;',
    '&lt;a href=\\&#34;../videos/media-run/stream.m3u8\\&#34; data-src=\\&#34;../videos/media-run/stream.m3u8\\&#34;&gt;HLS&lt;/a&gt;',
    '&lt;a href=\\&#34;../videos/media-run/missing.mp4\\&#34; data-src=\\&#34;../videos/media-run/missing.mp4\\&#34;&gt;Missing&lt;/a&gt;',
    '&#34;}"></div></body></html>',
  ].join('');
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:media',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html media-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId, runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const database = getDatabase();
  const resources = database.prepare(`
    SELECT * FROM skill_report_artifact_resources
    WHERE artifact_id=? ORDER BY file_name
  `).all(artifact.id);
  assert.deepEqual(resources.map((resource) => resource.file_name), [
    'clip.mp4', 'segment.ts', 'stream.m3u8',
  ]);
  assert.equal(new Set(resources.map((resource) => resource.managed_path)).size, 3);

  const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    assert.doesNotMatch(archivedHtml, /<script[^>]+src=/i);
    assert.match(archivedHtml, /window\.Hls/);
    assert.doesNotMatch(archivedHtml, /\.\.\/videos\/media-run\/(?:clip\.mp4|stream\.m3u8)/);
    assert.match(archivedHtml, /\.\.\/videos\/media-run\/missing\.mp4/);
    for (const resource of resources.filter(({ file_name: fileName }) => fileName !== 'segment.ts')) {
      assert.match(archivedHtml, new RegExp(`/resources/${resource.id}`));
    }
  } finally {
    await opened.fileHandle.close();
  }

  const manifestRow = resources.find(({ file_name: fileName }) => fileName === 'stream.m3u8');
  const segmentRow = resources.find(({ file_name: fileName }) => fileName === 'segment.ts');
  const manifest = await store.openSkillReportArtifactResourceFile(
    taskId, published.id, artifact.id, manifestRow.id,
  );
  try {
    const content = await manifest.fileHandle.readFile('utf8');
    assert.doesNotMatch(content, /^segment\.ts$/m);
    assert.match(content, new RegExp(`/resources/${segmentRow.id}`));
  } finally {
    await manifest.fileHandle.close();
  }
  const openedMp4 = await store.openSkillReportArtifactResourceFile(
    taskId,
    published.id,
    artifact.id,
    resources.find(({ file_name: fileName }) => fileName === 'clip.mp4').id,
  );
  try {
    assert.deepEqual(await openedMp4.fileHandle.readFile(), mp4);
  } finally {
    await openedMp4.fileHandle.close();
  }
  assert.equal(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'skill.report.artifact.media_partial'
    && entry.payload?.warningCount === 1
  )), true);
});

test('pytest HTML archival hosts video-manager links and structured image extras', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-image-media-task';
  const runtime = createRunningTask(taskId, 'pytest-html-image-media-worker');
  const runDirectory = path.join(projectDir, 'task', 'image-media');
  const reportDirectory = path.join(runDirectory, 'report');
  const videoDirectory = path.join(runDirectory, 'videos', 'case-images');
  const assetDirectory = path.join(reportDirectory, 'assets');
  const htmlPath = path.join(reportDirectory, 'result.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.mkdirSync(videoDirectory, { recursive: true });
  fs.mkdirSync(assetDirectory, { recursive: true });
  const imageTypes = new Map([
    ['fixture.bmp', 'image/bmp'],
    ['fixture.gif', 'image/gif'],
    ['fixture.jpeg', 'image/jpeg'],
    ['fixture.jpg', 'image/jpeg'],
    ['fixture.png', 'image/png'],
    ['fixture.svg', 'image/svg+xml'],
    ['fixture.webp', 'image/webp'],
  ]);
  for (const fileName of imageTypes.keys()) {
    fs.writeFileSync(path.join(videoDirectory, fileName), `image:${fileName}\n`, { mode: 0o600 });
  }
  fs.writeFileSync(path.join(assetDirectory, 'extra.png'), 'image:extra.png\n', { mode: 0o600 });
  const links = [...imageTypes.keys()].map((fileName) => (
    `<a class="vm_video_link" data-src="../videos/case-images/${fileName}"`
      + ` data-media-type="image" data-media-format="${path.extname(fileName).slice(1)}">${fileName}</a>`
  )).join('');
  const jsonBlob = JSON.stringify({
    row: links,
    tests: {
      'image-case': [{
        extras: [{
          name: 'Structured image extra',
          format_type: 'image',
          content: 'assets/extra.png',
          mime_type: 'image/png',
          extension: 'png',
        }],
        result: 'Passed',
      }],
    },
  }).replace(/&/g, '&amp;').replace(/"/g, '&#34;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><div id="data-container" data-jsonblob="${jsonBlob}"></div>`,
    { mode: 0o600 },
  );
  const input = reportFixture({
    reportKey: 'pytest-html:image-media',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest tests --html task/image-media/report/result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const resources = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources
    WHERE artifact_id=? ORDER BY file_name
  `).all(artifact.id);
  assert.deepEqual(resources.map((resource) => resource.file_name), [
    'extra.png',
    ...[...imageTypes.keys()].sort(),
  ]);
  for (const resource of resources) {
    assert.equal(
      resource.media_type,
      resource.file_name === 'extra.png' ? 'image/png' : imageTypes.get(resource.file_name),
    );
  }
  const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    const content = await opened.fileHandle.readFile('utf8');
    assert.doesNotMatch(content, /\.\.\/videos\/case-images\//);
    assert.doesNotMatch(content, /assets\/extra\.png/);
    for (const resource of resources) {
      assert.match(content, new RegExp(`/resources/${resource.id}`));
    }
  } finally {
    await opened.fileHandle.close();
  }
  assert.equal(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'skill.report.artifact.media_partial'
  )), false);
  assert.equal(fs.existsSync(path.join(runDirectory, 'videos')), false);
  assert.equal(fs.existsSync(path.join(assetDirectory, 'extra.png')), true);
});

test('pytest HTML archival deduplicates linked audio, AV, and video HLS playlists', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-shared-hls-bundle-task';
  const runtime = createRunningTask(taskId, 'pytest-html-shared-hls-bundle-worker');
  const runDirectory = path.join(projectDir, 'task', 'shared-hls-bundle');
  const reportDirectory = path.join(runDirectory, 'report');
  const videoDirectory = path.join(runDirectory, 'videos', 'case-media');
  const htmlPath = path.join(reportDirectory, 'result.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.mkdirSync(videoDirectory, { recursive: true });
  fs.writeFileSync(path.join(videoDirectory, 'audio.ts'), 'audio segment\n', { mode: 0o600 });
  fs.writeFileSync(path.join(videoDirectory, 'video.ts'), 'video segment\n', { mode: 0o600 });
  fs.writeFileSync(
    path.join(videoDirectory, 'audio.m3u8'),
    '#EXTM3U\n#EXTINF:1.0,\naudio.ts\n#EXT-X-ENDLIST\n',
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(videoDirectory, 'video.m3u8'),
    '#EXTM3U\n#EXTINF:1.0,\nvideo.ts\n#EXT-X-ENDLIST\n',
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(videoDirectory, 'av.m3u8'),
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI=\'audio.m3u8\'\n'
      + '#EXT-X-STREAM-INF:AUDIO="audio",BANDWIDTH=1\nvideo.m3u8\n',
    { mode: 0o600 },
  );
  const html = [
    '<!doctype html><div id="data-container" data-jsonblob="{&#34;row&#34;:&#34;',
    '&lt;a class=\&#34;vm_video_link\&#34; data-src=\&#34;../videos/case-media/audio.m3u8\&#34;&gt;Audio&lt;/a&gt;',
    '&lt;a class=\&#34;vm_video_link\&#34; data-src=\&#34;../videos/case-media/av.m3u8\&#34;&gt;AV&lt;/a&gt;',
    '&lt;a class=\&#34;vm_video_link\&#34; data-src=\&#34;../videos/case-media/video.m3u8\&#34;&gt;Video&lt;/a&gt;',
    '&#34;}"></div>',
  ].join('');
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:shared-hls-bundle',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest tests --html task/shared-hls-bundle/report/result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const resources = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources
    WHERE artifact_id=? ORDER BY file_name
  `).all(artifact.id);
  assert.deepEqual(resources.map((resource) => resource.file_name), [
    'audio.m3u8', 'audio.ts', 'av.m3u8', 'video.m3u8', 'video.ts',
  ]);
  assert.equal(new Set(resources.map((resource) => resource.managed_path)).size, 5);
  const byName = Object.fromEntries(resources.map((resource) => [resource.file_name, resource]));
  const openManagedText = async (fileName) => {
    const opened = await store.openSkillReportArtifactResourceFile(
      taskId,
      published.id,
      artifact.id,
      byName[fileName].id,
    );
    try {
      return await opened.fileHandle.readFile('utf8');
    } finally {
      await opened.fileHandle.close();
    }
  };
  const avManifest = await openManagedText('av.m3u8');
  assert.doesNotMatch(avManifest, /URI='audio\.m3u8'/);
  assert.match(avManifest, new RegExp(`/resources/${byName['audio.m3u8'].id}`));
  assert.match(avManifest, new RegExp(`/resources/${byName['video.m3u8'].id}`));
  assert.match(await openManagedText('audio.m3u8'), new RegExp(`/resources/${byName['audio.ts'].id}`));
  assert.match(await openManagedText('video.m3u8'), new RegExp(`/resources/${byName['video.ts'].id}`));
  assert.equal(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'skill.report.artifact.media_partial'
  )), false);
  assert.equal(fs.existsSync(path.join(runDirectory, 'videos')), false);
});

test('pytest HTML archival resolves media from the real directory behind a hard-link alias', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-hard-link-media-task';
  const runtime = createRunningTask(taskId, 'pytest-html-hard-link-media-worker');
  const canonicalDirectory = path.join(projectDir, 'cr-full-then-mix-gw53-20260827-123540', 'full');
  const aliasDirectory = path.join(projectDir, 'cr_full_then_mix_gw53_full_20260827_123939_714699634', 'full');
  const canonicalVideoDirectory = path.join(
    projectDir,
    'cr-full-then-mix-gw53-20260827-123540',
    'videos',
    'recording-run',
  );
  const canonicalHtmlPath = path.join(canonicalDirectory, 'pytest-result.html');
  const aliasHtmlPath = path.join(aliasDirectory, 'pytest-result.html');
  const manifestPath = path.join(canonicalVideoDirectory, 'stream.m3u8');
  const segmentPath = path.join(canonicalVideoDirectory, 'segment.ts');
  fs.mkdirSync(canonicalDirectory, { recursive: true });
  fs.mkdirSync(aliasDirectory, { recursive: true });
  fs.mkdirSync(canonicalVideoDirectory, { recursive: true });
  fs.writeFileSync(segmentPath, 'segment bytes\n', { mode: 0o600 });
  fs.writeFileSync(manifestPath, '#EXTM3U\n#EXTINF:1.0,\nsegment.ts\n#EXT-X-ENDLIST\n', { mode: 0o600 });
  fs.writeFileSync(
    canonicalHtmlPath,
    '<!doctype html><a href="../videos/recording-run/stream.m3u8">HLS</a>',
    { mode: 0o600 },
  );
  fs.linkSync(canonicalHtmlPath, aliasHtmlPath);

  const input = reportFixture({
    reportKey: 'pytest-html:hard-link-media',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html cr_full_then_mix_gw53_full_20260827_123939_714699634/full/pytest-result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: aliasHtmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const resources = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources
    WHERE artifact_id=? ORDER BY file_name
  `).all(artifact.id);
  assert.deepEqual(resources.map((resource) => resource.file_name), ['segment.ts', 'stream.m3u8']);
  assert.equal(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'skill.report.artifact.media_partial'
  )), false);

  const openedHtml = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    const content = await openedHtml.fileHandle.readFile('utf8');
    assert.doesNotMatch(content, /\.\.\/videos\/recording-run\/stream\.m3u8/);
    assert.match(content, new RegExp(`/resources/${resources.find((resource) => resource.file_name === 'stream.m3u8').id}`));
  } finally {
    await openedHtml.fileHandle.close();
  }
});

test('pytest HTML archival expands DASH segment templates into managed resources', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-dash-template-task';
  const runtime = createRunningTask(taskId, 'pytest-html-dash-template-worker');
  const reportDirectory = path.join(projectDir, 'dash-template-report');
  const videoDirectory = path.join(reportDirectory, 'videos');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const prefix = 'dash-record';
  const files = {
    audioInit: `${prefix}_0_init.webm`,
    audioOne: `${prefix}_0_000001.webm`,
    audioTwo: `${prefix}_0_000002.webm`,
    videoInit: `${prefix}_1_init.webm`,
    videoOne: `${prefix}_1_000001.webm`,
    videoTwo: `${prefix}_1_000002.webm`,
  };
  fs.mkdirSync(videoDirectory, { recursive: true });
  for (const [key, fileName] of Object.entries(files)) {
    fs.writeFileSync(path.join(videoDirectory, fileName), `${key}\n`, { mode: 0o600 });
  }
  const mpd = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<MPD type="static" mediaPresentationDuration="PT2S">',
    '  <Period>',
    '    <AdaptationSet contentType="audio">',
    '      <Representation id="0" bandwidth="69038" mimeType="audio/webm">',
    `        <SegmentTemplate timescale="1000" initialization="${prefix}_$RepresentationID$_init.webm" media="${prefix}_$RepresentationID$_$Number%06d$.webm" startNumber="1">`,
    '          <SegmentTimeline><S t="0" d="1000" /><S d="1000" /></SegmentTimeline>',
    '        </SegmentTemplate>',
    '      </Representation>',
    '    </AdaptationSet>',
    '    <AdaptationSet contentType="video">',
    '      <Representation id="1" bandwidth="2466603" mimeType="video/webm">',
    `        <SegmentTemplate timescale="1000" initialization="${prefix}_$RepresentationID$_init.webm" media="${prefix}_$RepresentationID$_$Number%06d$.webm" startNumber="1">`,
    '          <SegmentTimeline><S t="0" d="1000" /><S d="1000" /></SegmentTimeline>',
    '        </SegmentTemplate>',
    '      </Representation>',
    '    </AdaptationSet>',
    '  </Period>',
    '</MPD>',
  ].join('\n');
  const mpdPath = path.join(videoDirectory, 'stream.mpd');
  fs.writeFileSync(mpdPath, mpd, { mode: 0o600 });
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><a href="videos/stream.mpd" data-src="videos/stream.mpd">DASH</a>`,
    { mode: 0o600 },
  );
  const input = reportFixture({
    reportKey: 'pytest-html:dash-template',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html dash-template-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const database = getDatabase();
  const resources = database.prepare(`
    SELECT * FROM skill_report_artifact_resources
    WHERE artifact_id=? ORDER BY file_name
  `).all(artifact.id);
  assert.deepEqual(resources.map((resource) => resource.file_name), [
    files.audioOne,
    files.audioTwo,
    files.audioInit,
    files.videoOne,
    files.videoTwo,
    files.videoInit,
    'stream.mpd',
  ].sort());

  const manifestRow = resources.find((resource) => resource.file_name === 'stream.mpd');
  const manifest = await store.openSkillReportArtifactResourceFile(
    taskId,
    published.id,
    artifact.id,
    manifestRow.id,
  );
  try {
    const archivedManifest = await manifest.fileHandle.readFile('utf8');
    assert.doesNotMatch(archivedManifest, /\$RepresentationID\$|\$Number%06d\$/);
    assert.match(archivedManifest, /<SegmentList/);
    assert.equal((archivedManifest.match(/<SegmentURL\b/g) || []).length, 4);
    assert.equal((archivedManifest.match(/<Initialization\b/g) || []).length, 2);
    for (const resource of resources.filter((item) => item.file_name !== 'stream.mpd')) {
      assert.match(archivedManifest, new RegExp(`/resources/${resource.id}`));
    }
  } finally {
    await manifest.fileHandle.close();
  }

  const archivedHtml = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    assert.match(await archivedHtml.fileHandle.readFile('utf8'), new RegExp(`/resources/${manifestRow.id}`));
  } finally {
    await archivedHtml.fileHandle.close();
  }
});

test('multiple pytest HTML artifacts isolate media with identical file names', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-media-isolation-task';
  const runtime = createRunningTask(taskId, 'pytest-html-media-isolation-worker');
  const paths = [];
  for (const suffix of ['normal', 'rerun']) {
    const reportDirectory = path.join(projectDir, `media-${suffix}`);
    const mediaDirectory = path.join(reportDirectory, 'videos');
    const htmlPath = path.join(reportDirectory, `${suffix}.html`);
    fs.mkdirSync(mediaDirectory, { recursive: true });
    fs.writeFileSync(path.join(mediaDirectory, 'same.mp4'), suffix, { mode: 0o600 });
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><a href="videos/same.mp4" data-src="videos/same.mp4">${suffix}</a>`,
      { mode: 0o600 },
    );
    paths.push(htmlPath);
  }
  const input = reportFixture({
    reportKey: 'pytest-html:media-isolation',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: `pytest -v tests --html ${paths[0]} --html ${paths[1]}`,
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    paths.map((htmlPath, index) => ({
      key: ['normal', 'rerun'][index], kind: 'pytest-html', path: htmlPath,
    })),
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  assert.equal(archived.artifacts.length, 2);
  const resources = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources WHERE report_id=? ORDER BY artifact_id
  `).all(published.id);
  assert.equal(resources.length, 2);
  assert.equal(new Set(resources.map((resource) => resource.artifact_id)).size, 2);
  assert.equal(new Set(resources.map((resource) => resource.id)).size, 2);
  assert.equal(new Set(resources.map((resource) => resource.managed_path)).size, 2);
});

function videoCheckFixture(directory, runId = 'check-run') {
  fs.mkdirSync(path.join(directory, 'checks', 'details'), { recursive: true });
  const payload = {
    run_id: runId, complete: true, worker_state: 'finished',
    cases: { case1: { nodeid: 'test_mix', status: 'PASS', detail_source: 'details/case1.js' } },
  };
  const detail = { run_id: runId, case_id: 'case1', detail: { nodeid: 'test_mix', status: 'PASS', message: 'actual check response' } };
  fs.writeFileSync(path.join(directory, 'checks', 'results.js'), `window.__pytestVideoCheck = ${JSON.stringify(payload)};`);
  fs.writeFileSync(path.join(directory, 'checks', 'results.json'), JSON.stringify(payload));
  fs.writeFileSync(path.join(directory, 'checks', 'details', 'case1.js'),
    `window.__pytestVideoCheckDetails = window.__pytestVideoCheckDetails || {};window.__pytestVideoCheckDetails["case1"] = ${JSON.stringify(detail)};`);
  fs.writeFileSync(path.join(directory, 'checks', 'details', 'case1.json'), JSON.stringify(detail));
  fs.writeFileSync(path.join(directory, 'checks', 'config.json'), '{"token":"private-checker-config"}');
  const blob = JSON.stringify({ videoCheck: { run_id: runId, source: 'checks/results.js' }, tests: {} })
    .replace(/"/g, '&#34;');
  const html = `<!doctype html><html><body><div data-jsonblob="${blob}"></div>`
    + `<script id="video-check-snapshot" type="application/json" data-run-id="${runId}">${JSON.stringify(payload)}</script>`
    + '</body></html>';
  return { html, payload, detail };
}

test('Video Check archives independently loadable results and details without copying checker runtime', async () => {
  ensureReportSkill();
  const taskId = 'pytest-video-check-archive-task';
  const runtime = createRunningTask(taskId, 'pytest-video-check-archive-worker');
  const directory = path.join(projectDir, 'video-check-archive');
  const htmlPath = path.join(directory, 'report.html');
  const fixture = videoCheckFixture(directory);
  fs.writeFileSync(htmlPath, fixture.html);
  const { report } = publishArtifactReport(taskId, runtime, reportFixture({
    reportKey: 'pytest:video-check-archive', status: 'succeeded',
    primaryExecution: { ...reportFixture().primaryExecution, command: `pytest tests --html ${htmlPath}`, workingDirectory: projectDir, status: 'succeeded', exitCode: 0 },
  }), [{ key: 'html', kind: 'pytest-html', path: htmlPath }], { exitCode: 0 });
  const [artifact] = (await store.archiveSkillReportArtifacts(taskId, report.id)).artifacts;
  const rows = getDatabase().prepare('SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?').all(artifact.id);
  assert.deepEqual(rows.map(r => r.file_name).sort(), ['case1.js', 'case1.json', 'results.js', 'results.json']);
  assert.equal(rows.find(r => r.file_name === 'results.js').media_type, 'text/javascript; charset=utf-8');
  const opened = await store.openSkillReportArtifactFile(taskId, report.id, artifact.id);
  let archived;
  try { archived = readVideoCheckReport(await opened.fileHandle.readFile('utf8')); }
  finally { await opened.fileHandle.close(); }
  const summaryRow = rows.find(r => r.file_name === 'results.js');
  const detailRow = rows.find(r => r.file_name === 'case1.js');
  assert.ok(archived.descriptor.source.endsWith(`/resources/${summaryRow.id}`));
  assert.equal(archived.snapshot.cases.case1.detail_source, detailRow.id);
  assert.equal(archived.snapshot.cases.case1.status, fixture.payload.cases.case1.status);
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), fixture.html);

  // Repair a legacy managed HTML that still points to its local checker files.
  const managedPath = getDatabase().prepare('SELECT managed_path FROM skill_report_artifacts WHERE id=?').get(artifact.id).managed_path;
  fs.writeFileSync(managedPath, fixture.html);
  getDatabase().prepare('UPDATE skill_report_artifacts SET bytes=?, sha256=? WHERE id=?').run(
    Buffer.byteLength(fixture.html), require('node:crypto').createHash('sha256').update(fixture.html).digest('hex'), artifact.id,
  );
  await store.archiveSkillReportArtifacts(taskId, report.id);
  assert.ok(readVideoCheckReport(fs.readFileSync(managedPath, 'utf8')).descriptor.source.endsWith(`/resources/${summaryRow.id}`));
  assert.ok(store.listSessionWorklogs(taskId).some(e => e.kind === 'skill.report.artifact.repaired'));
  assert.equal(getDatabase().prepare('SELECT COUNT(*) AS n FROM skill_report_artifact_resources WHERE artifact_id=?').get(artifact.id).n, 4);

  // The archived UI must keep working after the local checker output disappears.
  fs.rmSync(path.join(directory, 'checks'), { recursive: true });
  const context = { window: {} };
  for (const row of [summaryRow, detailRow]) {
    const resource = await store.openSkillReportArtifactResourceFile(taskId, report.id, artifact.id, row.id);
    try { vm.runInNewContext(await resource.fileHandle.readFile('utf8'), context); }
    finally { await resource.fileHandle.close(); }
  }
  assert.equal(context.window.__pytestVideoCheck.cases.case1.detail_source, detailRow.id);
  assert.equal(context.window.__pytestVideoCheckDetails.case1.detail.message, 'actual check response');
});

test('Video Check backfill can target one artifact without creating other declared archives', async () => {
  ensureReportSkill();
  const taskId = 'pytest-video-check-backfill-scope-task';
  const runtime = createRunningTask(taskId, 'pytest-video-check-backfill-scope-worker');
  const directory = path.join(projectDir, 'video-check-backfill-scope');
  const htmlPath = path.join(directory, 'report.html');
  const otherPath = path.join(directory, 'other.html');
  const fixture = videoCheckFixture(directory);
  fs.writeFileSync(htmlPath, fixture.html);
  fs.writeFileSync(otherPath, '<!doctype html><html><body>unrelated report</body></html>');
  const { report } = publishArtifactReport(taskId, runtime, reportFixture({
    reportKey: 'pytest:video-check-backfill-scope', status: 'succeeded',
    primaryExecution: { ...reportFixture().primaryExecution, command: `pytest tests --html ${htmlPath} && pytest tests --html ${otherPath}`, workingDirectory: projectDir, status: 'succeeded', exitCode: 0 },
  }), [{ key: 'html', kind: 'pytest-html', path: htmlPath }, { key: 'other', kind: 'pytest-html', path: otherPath }], { exitCode: 0 });
  await store.archiveSkillReportArtifacts(taskId, report.id, { artifactKeys: ['html'] });
  const artifacts = getDatabase().prepare('SELECT artifact_key FROM skill_report_artifacts WHERE report_id=?').all(report.id);
  assert.deepEqual(artifacts, [{ artifact_key: 'html' }]);
  assert.equal(fs.readFileSync(otherPath, 'utf8'), '<!doctype html><html><body>unrelated report</body></html>');
});

test('case source stays external and survives preview and managed archival', async () => {
  ensureReportSkill();
  const taskId = 'pytest-case-source-task';
  const runtime = createRunningTask(taskId, 'pytest-case-source-worker');
  const directory = path.join(projectDir, 'case-source');
  const sourceDirectory = path.join(directory, 'report.case-sources');
  fs.mkdirSync(sourceDirectory, { recursive: true });
  const script = 'window.__pytestHtmlCaseSourceLoaded({id:"source1",source:"CASE_SOURCE_NOT_INLINE"});';
  fs.writeFileSync(path.join(sourceDirectory, 'source1.js'), script);
  const htmlPath = path.join(directory, 'report.html');
  const link = '<a data-case-source="report.case-sources/source1.js" data-case-source-id="source1">video</a>';
  const blob = JSON.stringify({ tests: { case1: [{ resultsTableRow: [link] }] } })
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  fs.writeFileSync(htmlPath, `<!doctype html><html><body>${link}<div data-jsonblob="${blob}"></div></body></html>`);
  const artifacts = [{ key: 'html', kind: 'pytest-html', path: htmlPath }];
  const { report, external } = publishArtifactReport(taskId, runtime, reportFixture({
    reportKey: 'pytest:case-source', status: 'succeeded',
    primaryExecution: { ...reportFixture().primaryExecution, workingDirectory: projectDir,
      command: `pytest tests --html ${htmlPath}` },
  }), artifacts, { artifacts });
  const preview = await store.openExternalAttemptArtifactFile(taskId, external.id, 'html');
  assert.match(preview.content.toString(), /data-case-source=.*external-attempts/);
  const live = await store.openExternalAttemptArtifactResourceFile(taskId, external.id, 'html', 'report.case-sources/source1.js');
  try { assert.equal(await live.fileHandle.readFile('utf8'), script); }
  finally { await live.fileHandle.close(); }
  const archived = await store.archiveSkillReportArtifacts(taskId, report.id);
  const artifact = archived.artifacts[0];
  const opened = await store.openSkillReportArtifactFile(taskId, report.id, artifact.id);
  let archivedHtml;
  try { archivedHtml = opened.content?.toString() || await opened.fileHandle.readFile('utf8'); }
  finally { await opened.fileHandle?.close(); }
  assert.doesNotMatch(archivedHtml, /CASE_SOURCE_NOT_INLINE/);
  assert.doesNotMatch(archivedHtml, /report\.case-sources\/source1\.js/);
  const resources = getDatabase().prepare('SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?').all(artifact.id);
  assert.equal(resources.length, 1);
  fs.unlinkSync(path.join(sourceDirectory, 'source1.js'));
  const source = await store.openSkillReportArtifactResourceFile(taskId, report.id, artifact.id, resources[0].id);
  try { assert.equal(await source.fileHandle.readFile('utf8'), script); }
  finally { await source.fileHandle.close(); }
});

test('Video Check preview keeps polling current results and loading per-case details', async () => {
  ensureReportSkill();
  const taskId = 'pytest-video-check-preview-task';
  const runtime = createRunningTask(taskId, 'pytest-video-check-preview-worker');
  const directory = path.join(projectDir, 'video-check-preview');
  const htmlPath = path.join(directory, 'report.html');
  const fixture = videoCheckFixture(directory);
  fs.writeFileSync(htmlPath, fixture.html);
  const external = registerArtifactExecution(taskId, runtime, projectDir, `pytest tests --html ${htmlPath}`, {
    running: true, artifacts: [{ key: 'html', kind: 'pytest-html', path: htmlPath }],
  });
  const preview = await store.openExternalAttemptArtifactFile(taskId, external.id, 'html');
  const check = readVideoCheckReport(preview.content.toString('utf8'));
  assert.equal(check.descriptor.source, `/api/sessions/${taskId}/external-attempts/${external.id}/artifacts/html/resources/checks/results.js`);
  assert.equal(check.snapshot.cases.case1.detail_source, 'details/case1.js');
  for (const status of ['RUNNING', 'WARN']) {
    const payload = { ...fixture.payload, complete: status === 'WARN', cases: { case1: { ...fixture.payload.cases.case1, status } } };
    fs.writeFileSync(path.join(directory, 'checks', 'results.js'), `window.__pytestVideoCheck = ${JSON.stringify(payload)};`);
    const resource = await store.openExternalAttemptArtifactResourceFile(taskId, external.id, 'html', 'checks/results.js');
    try { assert.equal(readVideoCheckSummaryScript(await resource.fileHandle.readFile('utf8')).cases.case1.status, status); }
    finally { await resource.fileHandle.close(); }
  }
});

test('Video Check signed archived and live scripts load without browser credentials', async () => {
  ensureReportSkill();
  const taskId = 'pytest-video-check-signed-task';
  const runtime = createRunningTask(taskId, 'pytest-video-check-signed-worker');
  const directory = path.join(projectDir, 'video-check-signed');
  const htmlPath = path.join(directory, 'report.html');
  const fixture = videoCheckFixture(directory);
  fs.writeFileSync(htmlPath, fixture.html);
  const declarations = [{ key: 'html', kind: 'pytest-html', path: htmlPath }];
  const { report, external } = publishArtifactReport(taskId, runtime, reportFixture({
    reportKey: 'pytest:video-check-signed', status: 'succeeded',
    primaryExecution: { ...reportFixture().primaryExecution, command: `pytest tests --html ${htmlPath}`, workingDirectory: projectDir, status: 'succeeded', exitCode: 0 },
  }), declarations, { exitCode: 0, artifacts: declarations });
  const [artifact] = (await store.archiveSkillReportArtifacts(taskId, report.id)).artifacts;
  const listener = http.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), CODEX_DISABLE_WORKER: '1',
      CODEX_DESK_AUTH_USER: 'check-test', CODEX_DESK_AUTH_PASSWORD: 'check-test-password',
      CODEX_DB_BACKUP_INTERVAL_HOURS: '0', CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.on('data', c => { output += c; });
  server.stderr.on('data', c => { output += c; });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForApi(port, '/api/health');
    for (const artifactUrl of [artifact.url, `/api/sessions/${taskId}/external-attempts/${external.id}/artifacts/html`]) {
      const response = await fetch(base + artifactUrl, { headers: { Authorization: `Basic ${Buffer.from('check-test:check-test-password').toString('base64')}` } });
      assert.equal(response.status, 200, `${artifactUrl}: ${output}`);
      const check = readVideoCheckReport(await response.text());
      const summary = await fetch(base + check.descriptor.source + '?t=123');
      assert.equal(summary.status, 200);
      assert.match(summary.headers.get('content-type'), /javascript/);
      const payload = readVideoCheckSummaryScript(await summary.text());
      assert.equal(payload.cases.case1.status, 'PASS');
      const directoryUrl = check.descriptor.source.slice(0, check.descriptor.source.lastIndexOf('/') + 1);
      for (const state of [check.snapshot, payload]) {
        const detailUrl = directoryUrl + state.cases.case1.detail_source + '?t=123';
        const detail = await fetch(base + detailUrl);
        assert.equal(detail.status, 200);
        const context = { window: {} };
        vm.runInNewContext(await detail.text(), context);
        assert.equal(context.window.__pytestVideoCheckDetails.case1.detail.message, 'actual check response');
      }
    }
  } finally {
    server.kill('SIGTERM');
    await new Promise(resolve => { if (server.exitCode != null) resolve(); else server.once('exit', resolve); });
  }
});

test('Video Check missing details do not block other resources or the archived HTML', async () => {
  ensureReportSkill();
  const taskId = 'pytest-video-check-missing-task';
  const runtime = createRunningTask(taskId, 'pytest-video-check-missing-worker');
  const directory = path.join(projectDir, 'video-check-missing');
  const htmlPath = path.join(directory, 'report.html');
  const fixture = videoCheckFixture(directory);
  fs.writeFileSync(htmlPath, fixture.html);
  fs.unlinkSync(path.join(directory, 'checks', 'details', 'case1.js'));
  const { report } = publishArtifactReport(taskId, runtime, reportFixture({
    reportKey: 'pytest:video-check-missing', status: 'succeeded',
    primaryExecution: { ...reportFixture().primaryExecution, command: `pytest tests --html ${htmlPath}`, workingDirectory: projectDir, status: 'succeeded', exitCode: 0 },
  }), [{ key: 'html', kind: 'pytest-html', path: htmlPath }], { exitCode: 0 });
  const [artifact] = (await store.archiveSkillReportArtifacts(taskId, report.id)).artifacts;
  assert.ok(artifact);
  const warning = store.listSessionWorklogs(taskId).find(e => e.kind === 'skill.report.artifact.media_partial');
  assert.match(JSON.stringify(warning.payload), /Video Check.*case1\.js/);
});

test('pytest HTML archival embeds referenced logtxt files for offline report viewing', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-logtxt-task', 'pytest-html-logtxt-worker');
  const reportDirectory = path.join(projectDir, 'logtxt-report');
  const logDirectory = path.join(reportDirectory, 'logs');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const logName = 'case___gw13__123.txt';
  const logContent = 'setup failed: <untrusted detail>\n';
  const html = [
    '<!doctype html><html><body>',
    '<div class="logwrapper"><div class="log">embedded log</div></div>',
    `<button onclick="openLog('logs/${logName}')">Log</button>`,
    `<a href="logs/${logName}">duplicate</a>`,
    ...Array.from({ length: 1024 }, (_, index) => `<a href="logs/${logName}">duplicate-${index}</a>`),
    '</body></html>',
  ].join('');
  fs.mkdirSync(logDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  fs.writeFileSync(path.join(logDirectory, logName), logContent, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:logtxt',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html logtxt-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-logtxt-task', runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );
  const archived = await store.archiveSkillReportArtifacts('pytest-html-logtxt-task', published.id);
  const [artifact] = archived.artifacts;
  const opened = await store.openSkillReportArtifactFile(
    'pytest-html-logtxt-task',
    published.id,
    artifact.id,
  );
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    const embeddedLog = /data:text\/html;charset=utf-8;base64,([A-Za-z0-9+/=]+)/.exec(archivedHtml)?.[1] || '';
    const embeddedLogHtml = Buffer.from(embeddedLog, 'base64').toString('utf8');
    assert.doesNotMatch(archivedHtml, new RegExp(`logs/${logName}`));
    assert.equal((archivedHtml.match(/data:text\/html;charset=utf-8;base64,[A-Za-z0-9+/=]+/g) || []).length, 1026);
    assert.match(embeddedLogHtml, /background:#000!important/);
    assert.match(embeddedLogHtml, /color:#fff!important/);
    assert.match(embeddedLogHtml, /setup failed: &lt;untrusted detail&gt;/);
    assert.match(archivedHtml, /data-codex-pytest-log-theme/);
    assert.equal(artifact.bytes, Buffer.byteLength(archivedHtml));
  } finally {
    await opened.fileHandle.close();
  }
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
  assert.equal(fs.readFileSync(path.join(logDirectory, logName), 'utf8'), logContent);
});

test('pytest HTML archival preserves referenced HTML logs as managed resources', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-loghtml-task';
  const runtime = createRunningTask(taskId, 'pytest-html-loghtml-worker');
  const reportDirectory = path.join(projectDir, 'loghtml-report');
  const logDirectory = path.join(reportDirectory, 'logs');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const logName = 'case___gw13__123.html';
  const logContent = '<!doctype html><style>body{color:white}</style><pre>case log</pre>';
  const html = [
    '<!doctype html><html><body>',
    `<button onclick="openLog('logs/${logName}')">Log</button>`,
    `<a href="logs/${logName}">duplicate</a>`,
    '</body></html>',
  ].join('');
  fs.mkdirSync(logDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  fs.writeFileSync(path.join(logDirectory, logName), logContent, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:loghtml',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html loghtml-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId, runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const [resource] = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?
  `).all(artifact.id);
  assert.ok(resource);
  assert.equal(resource.file_name, logName);
  assert.equal(resource.media_type, 'text/html; charset=utf-8');
  const resourceUrl = `/api/sessions/${taskId}/skill-reports/${published.id}`
    + `/artifacts/${artifact.id}/resources/${resource.id}`;
  const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    assert.doesNotMatch(archivedHtml, new RegExp(`logs/${logName}`));
    assert.equal((archivedHtml.match(new RegExp(resourceUrl, 'g')) || []).length, 2);
  } finally {
    await opened.fileHandle.close();
  }
  const openedResource = await store.openSkillReportArtifactResourceFile(
    taskId, published.id, artifact.id, resource.id,
  );
  try {
    assert.equal(await openedResource.fileHandle.readFile('utf8'), logContent);
    assert.equal(openedResource.mediaType, 'text/html; charset=utf-8');
  } finally {
    await openedResource.fileHandle.close();
  }
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
  assert.equal(fs.readFileSync(path.join(logDirectory, logName), 'utf8'), logContent);
});

test('in-place log repair restores missing resource links without changing reports or media', async () => {
  ensureReportSkill();
  const taskId = 'repair-in-place-log-index';
  const runtime = createRunningTask(taskId, `${taskId}-worker`, { workspaceMode: 'session-clone' });
  const root = store.getSession(taskId).sessionRoot;
  const directory = path.join(root, 'task/report');
  fs.mkdirSync(path.join(directory, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'videos'), { recursive: true });
  const reportPath = path.join(directory, 'result.html');
  const reportHtml = '<!doctype html><html><body><button onclick="openLog(\'logs/case.html\')">Log</button><video src="videos/sample.mp4"></video></body></html>';
  fs.writeFileSync(reportPath, reportHtml);
  fs.writeFileSync(path.join(directory, 'logs/case.html'), '<!doctype html><pre>Exact case log</pre>');
  fs.writeFileSync(path.join(directory, 'videos/sample.mp4'), 'existing media');
  const { report } = publishArtifactReport(taskId, runtime, reportFixture({ reportKey: 'repair:logs',
    primaryExecution: { ...reportFixture().primaryExecution, command: `pytest tests --html ${reportPath}`, workingDirectory: root },
  }), [{ key: 'html', kind: 'pytest-html', path: reportPath }]);
  const archived = await store.archiveSkillReportArtifacts(taskId, report.id);
  const artifact = archived.artifacts[0];
  const db = getDatabase();
  const original = db.prepare('SELECT * FROM skill_report_artifacts WHERE id=?').get(artifact.id);
  const mediaBefore = db.prepare("SELECT * FROM skill_report_artifact_resources WHERE artifact_id=? AND media_type='video/mp4'").get(artifact.id);
  const view = JSON.parse(original.view_json);
  view.replacements = view.replacements.filter(([reference]) => !reference.startsWith('logs/'));
  db.prepare("DELETE FROM skill_report_artifact_resources WHERE artifact_id=? AND file_name='case.html'").run(artifact.id);
  db.prepare('UPDATE skill_report_artifacts SET view_json=? WHERE id=?').run(JSON.stringify(view), artifact.id);
  const repaired = await store.repairInPlaceSkillReportArtifactLogs(taskId, artifact.id);
  assert.equal(repaired.addedResources, 1);
  const after = db.prepare('SELECT * FROM skill_report_artifacts WHERE id=?').get(artifact.id);
  assert.equal(after.sha256, original.sha256);
  assert.equal(after.managed_path, original.managed_path);
  assert.equal(after.bytes, original.bytes);
  assert.equal(fs.readFileSync(reportPath, 'utf8'), reportHtml);
  assert.deepEqual(db.prepare('SELECT * FROM skill_report_artifact_resources WHERE id=?').get(mediaBefore.id), mediaBefore);
  const opened = await store.openSkillReportArtifactFile(taskId, report.id, artifact.id);
  assert.match(opened.content.toString(), /\/resources\/report-resource-/);
  assert.doesNotMatch(opened.content.toString(), /logs\/case\.html/);
  const resource = db.prepare("SELECT * FROM skill_report_artifact_resources WHERE artifact_id=? AND file_name='case.html'").get(artifact.id);
  const log = await store.openSkillReportArtifactResourceFile(taskId, report.id, artifact.id, resource.id);
  try { assert.equal(await log.fileHandle.readFile('utf8'), '<!doctype html><pre>Exact case log</pre>'); }
  finally { await log.fileHandle.close(); }
  assert.equal((await store.repairInPlaceSkillReportArtifactLogs(taskId, artifact.id)).addedResources, 0);
});

test('in-place archive and reuse heal media graphs from retained metadata without copying videos', async () => {
  ensureReportSkill();
  const taskId = 'repair-in-place-media-graph';
  const runtime = createRunningTask(taskId, `${taskId}-worker`, { workspaceMode: 'session-clone' });
  const root = store.getSession(taskId).sessionRoot;
  const directory = path.join(root, 'task/report');
  for (const name of ['logs', 'videos']) fs.mkdirSync(path.join(directory, name), { recursive: true });
  const reportPath = path.join(directory, 'result.html');
  const html = '<!doctype html><html><body><button onclick="openLog(\'logs/case.html\')">Log</button><video src="videos/sample(a)+.mp4"></video><a href="videos/sample.m3u8">HLS</a><a href="videos/sample.mpd">DASH</a></body></html>';
  fs.writeFileSync(reportPath, html);
  fs.writeFileSync(path.join(directory, 'logs/case.html'), '<!doctype html><pre>Case log</pre>');
  fs.writeFileSync(path.join(directory, 'videos/sample(a)+.mp4'), 'retained MP4');
  fs.writeFileSync(path.join(directory, 'videos/sample.m3u8'), '#EXTM3U\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST\n');
  fs.writeFileSync(path.join(directory, 'videos/part.ts'), 'retained TS');
  fs.writeFileSync(path.join(directory, 'videos/sample.mpd'), '<MPD><Period><Representation><SegmentList><Initialization sourceURL="init.webm"/><SegmentURL media="audio.webm"/></SegmentList></Representation></Period></MPD>');
  fs.writeFileSync(path.join(directory, 'videos/init.webm'), 'retained DASH init');
  fs.writeFileSync(path.join(directory, 'videos/audio.webm'), 'retained DASH audio');
  const input = reportFixture({ reportKey: 'repair:media', primaryExecution: {
    ...reportFixture().primaryExecution, command: `pytest tests --html ${reportPath}`, workingDirectory: root,
  } });
  const { report, external } = publishArtifactReport(taskId, runtime, input,
    [{ key: 'html', kind: 'pytest-html', path: reportPath }]);
  const complete = await store.archiveSkillReportArtifacts(taskId, report.id);
  const good = complete.artifacts[0];
  const db = getDatabase();
  const goodRow = db.prepare('SELECT * FROM skill_report_artifacts WHERE id=?').get(good.id);
  const sourceResources = db.prepare('SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?').all(good.id);
  assert.equal(sourceResources.length, 7);
  const next = store.publishSkillReport(taskId, { ...input, summary: 'A newer presentation',
    executionEvidence: { externalAttemptId: external.id },
    artifacts: [{ key: 'html', kind: 'pytest-html', path: reportPath }],
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const badId = 'report-artifact-' + require('node:crypto').createHash('sha256').update(next.id + '\0html').digest('hex').slice(0, 32);
  db.prepare(`INSERT INTO skill_report_artifacts
    (id,task_id,report_id,artifact_key,label,kind,file_name,media_type,managed_path,bytes,sha256,source_sha256,created_at,storage_mode,view_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'in-place',?)`).run(badId, taskId, next.id, 'html', goodRow.label,
    goodRow.kind, goodRow.file_name, goodRow.media_type, goodRow.managed_path, goodRow.bytes, goodRow.sha256,
    goodRow.source_sha256, new Date().toISOString(), JSON.stringify({ containmentRoot: root, replacements: [], check: null }));
  db.prepare("UPDATE skill_report_artifact_jobs SET status='completed' WHERE report_id=?").run(next.id);
  await store.repairInPlaceSkillReportArtifactLogs(taskId, badId);
  store.markSkillReportArtifactMediaViewed(taskId, next.id, badId, 'existing-viewed-key');
  const healed = await store.archiveSkillReportArtifacts(taskId, next.id);
  assert.equal(healed.artifacts[0].id, badId);
  let resources = db.prepare('SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?').all(badId);
  assert.equal(resources.length, 7);
  for (const row of resources) {
    const source = sourceResources.find(item => item.resource_key === row.resource_key);
    assert.equal(row.managed_path, source.managed_path);
    assert.equal(row.sha256, source.sha256);
    assert.equal(row.storage_mode, 'in-place');
    const view = JSON.parse(row.view_json);
    if (view.content) {
      assert.match(view.content, new RegExp(badId));
      assert.doesNotMatch(view.content, new RegExp(good.id));
    }
  }
  assert.equal(db.prepare('SELECT sha256 FROM skill_report_artifacts WHERE id=?').get(badId).sha256, goodRow.sha256);
  assert.equal(fs.readFileSync(reportPath, 'utf8'), html);
  assert.equal((await store.repairInPlaceSkillReportArtifactResources(taskId, badId)).addedResources, 0);
  db.prepare('DELETE FROM skill_report_artifact_resources WHERE artifact_id=?').run(badId);
  const third = store.publishSkillReport(taskId, { ...input, summary: 'Reuse must validate the resource graph',
    executionEvidence: { externalAttemptId: external.id },
    artifacts: [{ key: 'html', kind: 'pytest-html', path: reportPath }],
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const reused = await store.archiveSkillReportArtifacts(taskId, third.id);
  assert.equal(reused.artifacts[0].id, badId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM skill_report_artifact_resources WHERE artifact_id=?').get(badId).n, 7);
  assert.equal(store.listSkillReportArtifactMediaViews(taskId, next.id, badId).length, 1);
  db.prepare("DELETE FROM skill_report_artifact_resources WHERE artifact_id=? AND file_name='part.ts'").run(badId);
  assert.equal((await store.repairInPlaceSkillReportArtifactResources(taskId, badId)).addedResources, 1);
  db.prepare('DELETE FROM skill_report_artifact_resources WHERE artifact_id IN (?,?)').run(badId, good.id);
  const rebuilt = await store.repairInPlaceSkillReportArtifactResources(taskId, badId);
  assert.equal(rebuilt.reusedFrom, '');
  assert.equal(rebuilt.unresolvedReferences, 0);
  assert.equal(rebuilt.mediaCopiedBytes, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM skill_report_artifact_resources WHERE artifact_id=?').get(badId).n, 7);
  assert.equal(fs.readFileSync(path.join(directory, 'videos/sample(a)+.mp4'), 'utf8'), 'retained MP4');
});

test('in-place HLS playback reads transformed manifests and isolates media with identical source playlists', async t => {
  ensureReportSkill();
  const taskId = 'in-place-hls-playback';
  const runtime = createRunningTask(taskId, `${taskId}-worker`, { workspaceMode: 'session-clone' });
  const task = store.getSession(taskId);
  const directory = path.join(task.sessionRoot, 'task', 'hls');
  const htmlPath = path.join(directory, 'report', 'result.html');
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  const playlist = '#EXTM3U\n#EXTINF:2,\nclip.ts\n#EXT-X-ENDLIST\n';
  for (const group of ['one', 'two']) {
    const media = path.join(directory, 'videos', group);
    fs.mkdirSync(media, { recursive: true });
    fs.writeFileSync(path.join(media, 'clip.ts'), `media from ${group}`);
    fs.writeFileSync(path.join(media, 'clip.m3u8'), playlist);
  }
  fs.writeFileSync(htmlPath, '<!doctype html><html><body><video src="../videos/one/clip.m3u8"></video><video src="../videos/two/clip.m3u8"></video></body></html>');
  const fakeFfmpeg = path.join(tempDir, 'in-place-hls-ffmpeg');
  const calls = path.join(tempDir, 'in-place-hls-ffmpeg-calls');
  fs.writeFileSync(fakeFfmpeg, [
    `#!${process.execPath}`,
    "const fs = require('fs');",
    "const { fileURLToPath } = require('url');",
    "const manifest = fs.readFileSync(process.argv[process.argv.indexOf('-i') + 1], 'utf8');",
    "const segment = manifest.split(/\\r?\\n/).find(line => line.startsWith('file:'));",
    "fs.writeFileSync(process.argv.at(-1), fs.readFileSync(fileURLToPath(segment)));",
    `fs.appendFileSync(${JSON.stringify(calls)}, 'converted\\n');`,
  ].join('\n'), { mode: 0o700 });
  const previousFfmpeg = process.env.CODEX_REPORT_FFMPEG_PATH;
  process.env.CODEX_REPORT_FFMPEG_PATH = fakeFfmpeg;
  t.after(() => {
    if (previousFfmpeg == null) delete process.env.CODEX_REPORT_FFMPEG_PATH;
    else process.env.CODEX_REPORT_FFMPEG_PATH = previousFfmpeg;
  });
  const input = reportFixture({ reportKey: 'test:in-place-hls', primaryExecution: {
    ...reportFixture().primaryExecution, command: `pytest tests --html ${htmlPath}`, workingDirectory: task.sessionRoot,
  } });
  const { report } = publishArtifactReport(taskId, runtime, input, [{ key: 'html', kind: 'pytest-html', path: htmlPath }]);
  const artifact = (await store.archiveSkillReportArtifacts(taskId, report.id)).artifacts[0];
  const resources = getDatabase().prepare("SELECT * FROM skill_report_artifact_resources WHERE artifact_id=? AND media_type='application/vnd.apple.mpegurl' ORDER BY resource_key")
    .all(artifact.id);
  assert.equal(resources.length, 2);
  assert.equal(resources[0].sha256, resources[1].sha256);
  const { openHlsPlaybackFile } = require('../src/report-media-playback');
  for (const [resource, expected] of [[resources[0], 'media from one'], [resources[1], 'media from two'], [resources[0], 'media from one']]) {
    const playback = await openHlsPlaybackFile({ taskId, reportId: report.id, artifactId: artifact.id, resourceId: resource.id,
      openResource: id => store.openSkillReportArtifactResourceFile(taskId, report.id, artifact.id, id) });
    t.after(() => playback.fileHandle.close());
    assert.equal(await playback.fileHandle.readFile('utf8'), expected);
  }
  assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 2);
});

test('media cleanup finds the current file across older report references with different sizes', async () => {
  ensureReportSkill();
  const taskId = 'in-place-media-replaced';
  const runtime = createRunningTask(taskId, `${taskId}-worker`, { workspaceMode: 'session-clone' });
  const task = store.getSession(taskId);
  const directory = path.join(task.sessionRoot, 'task', 'regression');
  const htmlPath = path.join(directory, 'report', 'result.html');
  const mediaPath = path.join(directory, 'videos', 'result.mp4');
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.mkdirSync(path.dirname(mediaPath), { recursive: true });
  const media = Buffer.alloc(1025);
  fs.writeFileSync(mediaPath, media);
  fs.writeFileSync(htmlPath, '<!doctype html><html><body><video src="../videos/result.mp4"></video></body></html>');
  const input = reportFixture({ reportKey: 'test:replaced-media', primaryExecution: {
    ...reportFixture().primaryExecution, command: `pytest tests --html ${htmlPath}`, workingDirectory: task.sessionRoot,
  } });
  const artifacts = [{ key: 'html', kind: 'pytest-html', path: htmlPath }];
  const { report, external } = publishArtifactReport(taskId, runtime, input, artifacts);
  await store.archiveSkillReportArtifacts(taskId, report.id);
  const second = store.publishSkillReport(taskId, { ...input, reportKey: 'test:replaced-media:second',
    executionEvidence: { externalAttemptId: external.id }, artifacts,
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  await store.archiveSkillReportArtifacts(taskId, second.id);
  const db = getDatabase();
  const resources = db.prepare('SELECT * FROM skill_report_artifact_resources WHERE task_id=? AND managed_path=? ORDER BY id').all(taskId, mediaPath);
  assert.equal(resources.length, 2);
  // Seed the older reference with the lowest ID, independent of generated UUIDs.
  db.prepare('UPDATE skill_report_artifact_resources SET bytes=?,sha256=?,created_at=? WHERE id=?')
    .run(1024, require('crypto').createHash('sha256').update(Buffer.alloc(1024)).digest('hex'), '2000-01-01T00:00:00.000Z', resources[0].id);
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  db.prepare("UPDATE external_attempts SET status='succeeded' WHERE task_id=?").run(taskId);
  db.prepare("UPDATE skill_report_artifact_jobs SET status='completed' WHERE task_id=?").run(taskId);
  const context = { expectedTaskCreatedAt: task.createdAt };
  const listed = store.listTaskMediaFiles(taskId, context);
  assert.equal(listed.files.length, 1);
  assert.equal(listed.files[0].id, resources[1].id);
  assert.equal(listed.files[0].bytes, 1025);
  assert.equal(listed.files[0].reportCount, 2);
  assert.equal(store.deleteTaskMediaFiles(taskId, listed.files, context).results[0].status, 'deleted');
  assert.equal(fs.existsSync(mediaPath), false);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM skill_report_artifact_resources WHERE task_id=? AND media_deleted_at<>''").get(taskId).n, 2);
  assert.ok(fs.existsSync(htmlPath));
});

test('selected in-place media is cleaned once across report revisions and leaves evidence readable', async () => {
  ensureReportSkill();
  const taskId = 'in-place-media-cleanup';
  const runtime = createRunningTask(taskId, `${taskId}-worker`, { workspaceMode: 'session-clone' });
  const task = store.getSession(taskId);
  const directory = path.join(task.sessionRoot, 'task', 'regression');
  const reportPath = path.join(directory, 'report', 'result.html');
  const selectedPath = path.join(directory, 'videos', 'selected.mp4');
  const keepPath = path.join(directory, 'videos', 'keep.mp4');
  const logPath = path.join(directory, 'report', 'logs', 'case.html');
  for (const file of [selectedPath, logPath]) fs.mkdirSync(path.dirname(file), { recursive: true });
  const html = '<!doctype html><html><body><button onclick="openLog(\'logs/case.html\')">Log</button><video src="../videos/selected.mp4"></video><video src="../videos/keep.mp4"></video></body></html>';
  fs.writeFileSync(reportPath, html);
  fs.writeFileSync(selectedPath, 'selected media');
  fs.writeFileSync(keepPath, 'preserved media');
  fs.writeFileSync(logPath, '<!doctype html><pre>Case evidence</pre>');
  const input = reportFixture({ reportKey: 'test-media:initial', primaryExecution: {
    ...reportFixture().primaryExecution, command: `pytest tests --html ${reportPath}`, workingDirectory: task.sessionRoot,
  } });
  const artifacts = [{ key: 'html', kind: 'pytest-html', path: reportPath }];
  const { report, external } = publishArtifactReport(taskId, runtime, input, artifacts);
  const firstArtifact = (await store.archiveSkillReportArtifacts(taskId, report.id)).artifacts[0];
  const second = store.publishSkillReport(taskId, { ...input, reportKey: 'test-media:comparison',
    executionEvidence: { externalAttemptId: external.id }, artifacts,
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const secondArtifact = (await store.archiveSkillReportArtifacts(taskId, second.id)).artifacts[0];
  const db = getDatabase();
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  db.prepare("UPDATE external_attempts SET status='succeeded' WHERE task_id=?").run(taskId);
  db.prepare("UPDATE skill_report_artifact_jobs SET status='completed' WHERE task_id=?").run(taskId);
  const context = { expectedTaskCreatedAt: task.createdAt };
  const { files } = store.listTaskMediaFiles(taskId, context);
  assert.equal(files.length, 2);
  const selected = files.find(file => file.name === 'selected.mp4');
  assert.equal(selected.reportCount, 2);
  assert.equal(store.deleteTaskMediaFiles(taskId, [selected], context).results[0].status, 'deleted');
  assert.equal(fs.existsSync(selectedPath), false);
  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'preserved media');
  assert.equal(fs.readFileSync(reportPath, 'utf8'), html);
  assert.match(fs.readFileSync(logPath, 'utf8'), /Case evidence/);
  for (const artifact of [firstArtifact, secondArtifact]) {
    const selectedRow = db.prepare('SELECT id,report_id FROM skill_report_artifact_resources WHERE artifact_id=? AND managed_path=?')
      .get(artifact.id, selectedPath);
    await assert.rejects(store.openSkillReportArtifactResourceFile(taskId, selectedRow.report_id, artifact.id, selectedRow.id),
      error => error.statusCode === 410);
    const opened = await store.openSkillReportArtifactFile(taskId, selectedRow.report_id, artifact.id);
    assert.ok(opened);
    await opened.fileHandle?.close();
  }
  fs.writeFileSync(reportPath, html.replace('</body>', '<p>Updated comparison</p></body>'));
  const revised = store.publishSkillReport(taskId, { ...input, reportKey: 'test-media:after-cleanup',
    executionEvidence: { externalAttemptId: external.id }, artifacts,
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const revisedArtifact = (await store.archiveSkillReportArtifacts(taskId, revised.id)).artifacts[0];
  const deletedReference = db.prepare('SELECT * FROM skill_report_artifact_resources WHERE artifact_id=? AND managed_path=?')
    .get(revisedArtifact.id, selectedPath);
  assert.ok(deletedReference.media_deleted_at);
  await assert.rejects(store.openSkillReportArtifactResourceFile(taskId, revised.id, revisedArtifact.id, deletedReference.id),
    error => error.statusCode === 410);
  assert.equal((await store.repairInPlaceSkillReportArtifactResources(taskId, revisedArtifact.id)).unresolvedReferences, 0);
  fs.writeFileSync(selectedPath, 'newly generated media');
  fs.writeFileSync(reportPath, html.replace('</body>', '<p>New test execution</p></body>'));
  const regenerated = store.publishSkillReport(taskId, { ...input, reportKey: 'test-media:regenerated',
    executionEvidence: { externalAttemptId: external.id }, artifacts,
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  const regeneratedArtifact = (await store.archiveSkillReportArtifacts(taskId, regenerated.id)).artifacts[0];
  const freshReference = db.prepare('SELECT * FROM skill_report_artifact_resources WHERE artifact_id=? AND managed_path=?')
    .get(regeneratedArtifact.id, selectedPath);
  assert.equal(freshReference.media_deleted_at, '');
  const openedMedia = await store.openSkillReportArtifactResourceFile(taskId, regenerated.id, regeneratedArtifact.id, freshReference.id);
  assert.ok(openedMedia);
  await openedMedia.fileHandle?.close();
});

test('test media cleanup lists and deletes playback caches with preview tokens and safe pagination', () => {
  const taskId = 'playback-cache-cleanup';
  const task = store.saveSession(taskId, { name: taskId, objective: 'Reclaim playback cache', workingDir: projectDir });
  getDatabase().prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  const directory = path.join(dataDir, 'sessions', taskId, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  const first = path.join(directory, `v1-${'a'.repeat(64)}.mp4`);
  const second = path.join(directory, `v1-${'b'.repeat(64)}.mp4`);
  const log = path.join(directory, 'preserved.log');
  fs.writeFileSync(first, Buffer.alloc(2048));
  fs.writeFileSync(second, Buffer.alloc(1024));
  fs.writeFileSync(log, 'retained evidence');
  fs.symlinkSync(log, path.join(directory, `v1-${'c'.repeat(64)}.mp4`));
  const context = { expectedTaskCreatedAt: task.createdAt };
  const page = store.listTaskMediaFiles(taskId, { ...context, limit: 1 });
  assert.equal(page.files.length, 1);
  assert.equal(page.nextOffset, 1);
  assert.equal(page.files[0].name, path.basename(first));
  assert.equal(page.files[0].kind, 'playback-cache');
  const tail = store.listTaskMediaFiles(taskId, { ...context, limit: 1, offset: 1 });
  assert.equal(tail.nextOffset, null);
  assert.equal(tail.files[0].name, path.basename(second));
  const { id, kind, token } = page.files[0];
  const selected = { id, kind, token };
  fs.writeFileSync(first, 'changed cache');
  assert.throws(() => store.deleteTaskMediaFiles(taskId, [selected], context), error => error.statusCode === 409);
  assert.equal(fs.readFileSync(first, 'utf8'), 'changed cache');
  const refreshed = store.listTaskMediaFiles(taskId, context).files.find(file => file.id === id);
  assert.equal(store.deleteTaskMediaFiles(taskId, [{ id, kind, token: refreshed.token }], context).results[0].status, 'deleted');
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.existsSync(second), true);
  assert.equal(fs.readFileSync(log, 'utf8'), 'retained evidence');
  assert.throws(() => store.deleteTaskMediaFiles(taskId, [{ id: 'playback-cache:../../file.mp4', kind, token }], context),
    error => error.statusCode === 409);
});

test('pytest HTML log resources remain complete when media reaches its resource limit', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-log-media-budget-task';
  const runtime = createRunningTask(taskId, 'pytest-html-log-media-budget-worker');
  const reportDirectory = path.join(projectDir, 'log-media-budget-report');
  const logDirectory = path.join(reportDirectory, 'logs');
  const mediaDirectory = path.join(reportDirectory, 'media');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const logNames = ['case-one.html', 'case-two.html'];
  const mediaNames = ['clip-one.mp4', 'clip-two.mp4'];
  fs.mkdirSync(logDirectory, { recursive: true });
  fs.mkdirSync(mediaDirectory, { recursive: true });
  for (const logName of logNames) {
    fs.writeFileSync(
      path.join(logDirectory, logName),
      `<!doctype html><pre>${logName}</pre>`,
      { mode: 0o600 },
    );
  }
  for (const mediaName of mediaNames) {
    fs.writeFileSync(path.join(mediaDirectory, mediaName), mediaName, { mode: 0o600 });
  }
  const html = [
    '<!doctype html><html><body>',
    ...mediaNames.map((mediaName) => `<a data-src="media/${mediaName}">${mediaName}</a>`),
    ...logNames.map((logName) => `<button onclick="openLog('logs/${logName}')">Log</button>`),
    '</body></html>',
  ].join('');
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:log-media-budget',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html log-media-budget-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId,
    runtime,
    input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id, {
    mediaResourceLimit: 1,
  });
  const [artifact] = archived.artifacts;
  const resources = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources WHERE artifact_id=? ORDER BY file_name
  `).all(artifact.id);
  assert.deepEqual(resources.map((resource) => resource.file_name), [
    'case-one.html', 'case-two.html', 'clip-one.mp4',
  ]);
  const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    for (const logName of logNames) {
      assert.doesNotMatch(archivedHtml, new RegExp(`logs/${logName}`));
    }
    assert.doesNotMatch(archivedHtml, /media\/clip-one\.mp4/);
    assert.match(archivedHtml, /media\/clip-two\.mp4/);
  } finally {
    await opened.fileHandle.close();
  }
  const warning = store.listSessionWorklogs(taskId).find((entry) => (
    entry.kind === 'skill.report.artifact.media_partial'
  ));
  assert.equal(warning?.payload?.warningCount, 1);
  assert.match(warning?.payload?.warnings?.[0] || '', /clip-two\.mp4/);
});

test('pytest HTML archival resolves logs and media beside a hard-linked report alias', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-hardlink-log-task';
  const runtime = createRunningTask(taskId, 'pytest-html-hardlink-log-worker');
  const taskDirectory = path.join(projectDir, 'hardlink-log-task');
  const reportDirectory = path.join(taskDirectory, 'business-report', 'full');
  const trackedDirectory = path.join(taskDirectory, 'tracked-attempt', 'full');
  const logDirectory = path.join(reportDirectory, 'logs');
  const scriptDirectory = path.join(reportDirectory, 'assets', 'video');
  const reportName = 'pytest-result.html';
  const logName = 'case___hardlink__123.html';
  const reportPath = path.join(reportDirectory, reportName);
  const trackedPath = path.join(trackedDirectory, reportName);
  const logContent = '<!doctype html><pre>hard-linked report log</pre>';
  const hlsScript = 'window.Hls = { isSupported: function(){ return true; } };';
  const aliasOnlyVideo = path.join(taskDirectory, 'business-report', 'videos', 'alias-only.mp4');
  const html = [
    '<!doctype html><script src="assets/video/hls.min.js"></script>',
    `<button onclick="openLog('logs/${logName}')">Log</button>`,
    '<a href="../videos/alias-only.mp4">Video</a>',
  ].join('');
  fs.mkdirSync(logDirectory, { recursive: true });
  fs.mkdirSync(scriptDirectory, { recursive: true });
  fs.mkdirSync(trackedDirectory, { recursive: true });
  fs.mkdirSync(path.dirname(aliasOnlyVideo), { recursive: true });
  fs.writeFileSync(reportPath, html, { mode: 0o600 });
  fs.linkSync(reportPath, trackedPath);
  fs.writeFileSync(path.join(logDirectory, logName), logContent, { mode: 0o600 });
  fs.writeFileSync(path.join(scriptDirectory, 'hls.min.js'), hlsScript, { mode: 0o600 });
  fs.writeFileSync(aliasOnlyVideo, Buffer.from('video'), { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:hardlink-log',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: `pytest -v tests --html ${trackedPath}`,
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId, runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: trackedPath }],
    { exitCode: 0 },
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const resources = getDatabase().prepare(`
    SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?
  `).all(artifact.id);
  assert.equal(resources.length, 2);
  const logResource = resources.find((resource) => resource.file_name === logName);
  const videoResource = resources.find((resource) => resource.file_name === 'alias-only.mp4');
  assert.ok(logResource);
  assert.ok(videoResource);
  const resourceUrl = `/api/sessions/${taskId}/skill-reports/${published.id}`
    + `/artifacts/${artifact.id}/resources/${logResource.id}`;
  const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    assert.doesNotMatch(archivedHtml, /<script[^>]+src=/i);
    assert.match(archivedHtml, /window\.Hls = \{ isSupported/);
    assert.doesNotMatch(archivedHtml, new RegExp(`logs/${logName}`));
    assert.match(archivedHtml, new RegExp(resourceUrl));
  } finally {
    await opened.fileHandle.close();
  }
});

test('pytest HTML remains openable when referenced logs exceed the artifact size limit', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-large-logtxt-task';
  const runtime = createRunningTask(taskId, 'pytest-html-large-logtxt-worker');
  const reportDirectory = path.join(projectDir, 'large-logtxt-report');
  const logDirectory = path.join(reportDirectory, 'logs');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const logName = 'large-case___gw13__123.txt';
  const logContent = `${'diagnostic detail '.repeat(16384)}\n`;
  const html = [
    '<!doctype html><html><body>',
    ...Array.from({ length: 300 }, (_, index) => (
      `<a href="logs/${logName}">case-log-${index}</a>`
    )),
    '</body></html>',
  ].join('');
  fs.mkdirSync(logDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  fs.writeFileSync(path.join(logDirectory, logName), logContent, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:large-logtxt',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html large-logtxt-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId, runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );

  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  const [artifact] = archived.artifacts;
  const opened = await store.openSkillReportArtifactFile(taskId, published.id, artifact.id);
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    assert.doesNotMatch(archivedHtml, /Log%20omitted%3A%20artifact%20size%20limit/);
    const resources = getDatabase().prepare(`
      SELECT * FROM skill_report_artifact_resources WHERE artifact_id=?
    `).all(artifact.id);
    assert.equal(resources.length, 1);
    const [resource] = resources;
    const resourceUrl = `/api/sessions/${taskId}/skill-reports/${published.id}
      /artifacts/${artifact.id}/resources/${resource.id}`.replace(/\s+/g, '');
    assert.equal((archivedHtml.match(new RegExp(resourceUrl, 'g')) || []).length, 300);
    const openedResource = await store.openSkillReportArtifactResourceFile(
      taskId, published.id, artifact.id, resource.id,
    );
    try {
      assert.equal(await openedResource.fileHandle.readFile('utf8'), logContent);
      assert.equal(openedResource.mediaType, 'text/plain; charset=utf-8');
    } finally {
      await openedResource.fileHandle.close();
    }
    assert.equal(artifact.bytes < 64 * 1024 * 1024, true);
  } finally {
    await opened.fileHandle.close();
  }
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
});

test('pytest HTML archival preserves credentials in report and embedded log evidence', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-redaction-task', 'pytest-html-redaction-worker');
  const reportDirectory = path.join(projectDir, 'redaction-report');
  const logDirectory = path.join(reportDirectory, 'logs');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const logName = 'case___gw13__456.txt';
  const accessKey = 'artifact-access-key-value';
  const secretKey = 'artifact-secret-key-value';
  const bearerToken = 'artifact-bearer-token-value';
  const basicCredential = 'artifact-basic-credential-value';
  const cookieCredential = 'artifact-cookie-credential-value';
  const logContent = [
    `{"accessKey":"${accessKey}","secretKey":"${secretKey}"}`,
    `Authorization: Bearer ${bearerToken}`,
    `Authorization: Basic ${basicCredential}`,
    `Cookie: session=${cookieCredential}; theme=dark`,
    'ordinary diagnostic detail',
  ].join('\n');
  const html = [
    '<!doctype html><html><body>',
    `<div data-request='{"apiKey":"${accessKey}"}'>Report</div>`,
    `<button onclick="openLog('logs/${logName}')">Log</button>`,
    '</body></html>',
  ].join('');
  fs.mkdirSync(logDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  fs.writeFileSync(path.join(logDirectory, logName), logContent, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:redaction',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html redaction-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-redaction-task', runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );
  const archived = await store.archiveSkillReportArtifacts('pytest-html-redaction-task', published.id);
  const opened = await store.openSkillReportArtifactFile(
    'pytest-html-redaction-task', published.id, archived.artifacts[0].id,
  );
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    const embeddedLog = Buffer.from(
      archivedHtml.match(/data:text\/html;charset=utf-8;base64,([A-Za-z0-9+/=]+)/)?.[1] || '',
      'base64',
    ).toString('utf8').replace(/^[\s\S]*?<pre>/, '').replace(/<\/pre>[\s\S]*$/, '')
      .replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
    for (const credential of [accessKey, secretKey, bearerToken, basicCredential, cookieCredential]) {
      assert.match(embeddedLog, new RegExp(credential));
    }
    assert.match(archivedHtml, new RegExp(`apiKey":"${accessKey}`));
    assert.match(embeddedLog, new RegExp(`accessKey":"${accessKey}`));
    assert.match(embeddedLog, new RegExp(`secretKey":"${secretKey}`));
    assert.match(embeddedLog, new RegExp(`Authorization: Bearer ${bearerToken}`));
    assert.match(embeddedLog, new RegExp(`Authorization: Basic ${basicCredential}`));
    assert.match(embeddedLog, new RegExp(`Cookie: session=${cookieCredential}`));
    assert.match(embeddedLog, /ordinary diagnostic detail/);
  } finally {
    await opened.fileHandle.close();
  }
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
  assert.equal(fs.readFileSync(path.join(logDirectory, logName), 'utf8'), logContent);
});

test('pytest HTML archival preserves credentials in pre-embedded log data', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-embedded-redaction-task', 'pytest-html-embedded-redaction-worker');
  const reportDirectory = path.join(projectDir, 'embedded-redaction-report');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  const secret = 'pre-embedded-secret-value';
  const embeddedLog = Buffer.from(`token=${secret}\nvisible detail\n`, 'utf8').toString('base64');
  const html = `<!doctype html><html><body><button onclick="openLog('data:text/plain;charset=utf-8;base64,${embeddedLog}')">Log</button></body></html>`;
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, html, { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:embedded-redaction',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html embedded-redaction-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-embedded-redaction-task', runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );
  const archived = await store.archiveSkillReportArtifacts(
    'pytest-html-embedded-redaction-task', published.id,
  );
  const opened = await store.openSkillReportArtifactFile(
    'pytest-html-embedded-redaction-task', published.id, archived.artifacts[0].id,
  );
  try {
    const archivedHtml = await opened.fileHandle.readFile('utf8');
    const redactedLog = Buffer.from(
      archivedHtml.match(/data:text\/plain;charset=utf-8;base64,([A-Za-z0-9+/=]+)/)?.[1] || '',
      'base64',
    ).toString('utf8');
    assert.match(redactedLog, new RegExp(secret));
    assert.match(redactedLog, new RegExp(`token=${secret}`));
    assert.match(redactedLog, /visible detail/);
  } finally {
    await opened.fileHandle.close();
  }
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
});

test('legacy report artifact redaction command is read-only', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-historical-redaction-task', 'pytest-html-historical-redaction-worker');
  const reportDirectory = path.join(projectDir, 'historical-redaction-report');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, '<!doctype html><html><body>clean report</body></html>', { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:historical-redaction',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html historical-redaction-report/pytest-result.html',
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-historical-redaction-task', runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );
  const archived = await store.archiveSkillReportArtifacts(
    'pytest-html-historical-redaction-task', published.id,
  );
  const artifact = archived.artifacts[0];
  const artifactPath = path.join(
    dataDir, 'sessions', 'pytest-html-historical-redaction-task', 'skill-report-artifacts',
    published.id, `${artifact.id}.html`,
  );
  const secret = 'historical-artifact-secret';
  const unsafeContent = Buffer.from(
    `<!doctype html><html><body>token=${secret}</body></html>`,
    'utf8',
  );
  fs.writeFileSync(artifactPath, unsafeContent, { mode: 0o600 });
  const database = new Database(path.join(dataDir, 'codex-tasks.db'));
  try {
    database.prepare('UPDATE skill_report_artifacts SET bytes=?, sha256=? WHERE id=?').run(
      unsafeContent.length,
      require('node:crypto').createHash('sha256').update(unsafeContent).digest('hex'),
      artifact.id,
    );
  } finally {
    database.close();
  }
  const dryRun = await store.redactSkillReportArtifacts({ dryRun: true });
  assert.equal(dryRun.redacted, 0);
  assert.equal(dryRun.unchanged, dryRun.scanned);
  assert.match(fs.readFileSync(artifactPath, 'utf8'), new RegExp(secret));
  const result = await store.redactSkillReportArtifacts();
  assert.deepEqual(result, dryRun);
  const repaired = fs.readFileSync(artifactPath, 'utf8');
  assert.match(repaired, new RegExp(secret));
  const reopened = await store.openSkillReportArtifactFile(
    'pytest-html-historical-redaction-task', published.id, artifact.id,
  );
  try {
    assert.equal(await reopened.fileHandle.readFile('utf8'), repaired);
  } finally {
    await reopened.fileHandle.close();
  }
  assert.equal(
    store.listSkillReports('pytest-html-historical-redaction-task').find((report) => report.id === published.id).reportHash,
    published.reportHash,
  );
  assert.equal(store.listSessionWorklogs('pytest-html-historical-redaction-task').some((entry) => (
    entry.kind === 'skill.report.artifact.redacted'
  )), false);
});

test('pytest HTML archival rejects unsafe or unavailable stylesheet dependencies', async () => {
  ensureReportSkill();
  const cases = [
    {
      suffix: 'missing',
      href: 'assets/missing.css',
      expected: /stylesheet does not exist/,
    },
    {
      suffix: 'escape',
      href: '../../outside-style.css',
      expected: /stylesheet must remain inside the execution working directory/,
      setup() {
        fs.writeFileSync(path.join(workspaceRoot, 'outside-style.css'), 'body {}', { mode: 0o600 });
      },
    },
    {
      suffix: 'symlink',
      href: 'assets/style.css',
      expected: /stylesheet must be a regular file/,
      setup(reportDirectory) {
        const assetDirectory = path.join(reportDirectory, 'assets');
        const target = path.join(reportDirectory, 'real-style.css');
        fs.mkdirSync(assetDirectory, { recursive: true });
        fs.writeFileSync(target, 'body {}', { mode: 0o600 });
        fs.symlinkSync(target, path.join(assetDirectory, 'style.css'));
      },
    },
  ];

  for (const fixture of cases) {
    const taskId = `pytest-html-style-${fixture.suffix}-task`;
    const runtime = createRunningTask(taskId, `pytest-html-style-${fixture.suffix}-worker`);
    const reportDirectory = path.join(projectDir, `unsafe-style-${fixture.suffix}`);
    const htmlPath = path.join(reportDirectory, 'pytest-result.html');
    fs.mkdirSync(reportDirectory, { recursive: true });
    fixture.setup?.(reportDirectory);
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><link rel="stylesheet" href="${fixture.href}"><p>result</p>`,
      { mode: 0o600 },
    );
    const input = reportFixture({
      reportKey: `pytest-html:style-${fixture.suffix}`,
      status: 'succeeded',
      primaryExecution: {
        ...reportFixture().primaryExecution,
        command: `pytest tests --html unsafe-style-${fixture.suffix}/pytest-result.html`,
        workingDirectory: projectDir,
        status: 'succeeded',
        exitCode: 0,
      },
    });
    const { report: published } = publishArtifactReport(
      taskId, runtime, input,
      [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
      { exitCode: 0 },
    );
    await assert.rejects(
      store.archiveSkillReportArtifacts(taskId, published.id),
      fixture.expected,
    );
    assert.deepEqual(store.listSkillReports(taskId)[0].artifacts, []);
  }
});

test('pytest HTML archival reports a missing local player script instead of silently publishing it', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-missing-player-script-task';
  const runtime = createRunningTask(taskId, 'pytest-html-missing-player-script-worker');
  const reportDirectory = path.join(projectDir, 'missing-player-script');
  const htmlPath = path.join(reportDirectory, 'pytest-result.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(
    htmlPath,
    '<!doctype html><script src="assets/video/missing-player.js"></script><p>result</p>',
    { mode: 0o600 },
  );
  const input = reportFixture({
    reportKey: 'pytest-html:missing-player-script',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest tests --html missing-player-script/pytest-result.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    taskId, runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
    { exitCode: 0 },
  );

  await assert.rejects(
    store.archiveSkillReportArtifacts(taskId, published.id),
    /script does not exist/,
  );
  assert.deepEqual(store.listSkillReports(taskId)[0].artifacts, []);
});

test('explicit pytest HTML declarations reject paths outside the execution directory', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-escape-task', 'pytest-html-escape-worker');
  const outsidePath = path.join(workspaceRoot, 'outside.html');
  fs.writeFileSync(outsidePath, '<!doctype html><title>Outside</title>', { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:escape',
    status: 'succeeded',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html=../outside.html',
      workingDirectory: projectDir,
      status: 'succeeded',
      exitCode: 0,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-escape-task', runtime, input,
    [{ key: 'outside', kind: 'pytest-html', path: outsidePath }],
    { exitCode: 0 },
  );
  await assert.rejects(
    store.archiveSkillReportArtifacts('pytest-html-escape-task', published.id),
    /must remain inside its execution working directory/,
  );
  assert.deepEqual(store.listSkillReports('pytest-html-escape-task')[0].artifacts, []);
});

test('commands and Section fields are not used to discover undeclared artifacts', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-no-discovery-task';
  const runtime = createRunningTask(taskId, 'pytest-html-no-discovery-worker');
  const htmlPath = path.join(projectDir, 'undeclared.html');
  fs.writeFileSync(htmlPath, '<!doctype html><title>Undeclared</title>', { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:no-discovery',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html undeclared.html',
      workingDirectory: projectDir,
      status: 'failed',
      exitCode: 1,
    },
    sections: [{
      id: 'runtime-evidence', title: 'Runtime evidence', kind: 'fields',
      fields: [{ label: 'HTML report path', value: htmlPath, format: 'code' }],
    }],
  });
  const published = store.publishSkillReport(taskId, input, {
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
  });
  const archived = await store.archiveSkillReportArtifacts(taskId, published.id);
  assert.deepEqual(archived.artifacts, []);
  assert.deepEqual(archived.artifactDeclarations, []);
});

test('running pytest reports auto-register HTML outputs for terminal reconciliation', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-auto-registration-task';
  const runtime = createRunningTask(taskId, 'pytest-html-auto-registration-worker');
  const externalDirectory = path.join(tempDir, 'business-checkout', taskId);
  const tracked = registerTrackedPytest(taskId, externalDirectory, {
    runtime,
    running: true,
  });
  // The real detached launcher .cmd usually contains only its wrapper command;
  // the report command is the authoritative source for the pytest HTML path.
  fs.writeFileSync(tracked.commandPath, 'bash /tmp/run-pytest-wrapper.sh\n', { mode: 0o600 });
  const running = store.publishSkillReport(taskId, reportFixture({
    reportKey: 'pytest-html:auto-registration',
    status: 'running',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: tracked.command,
      commandPath: tracked.commandPath,
      workingDirectory: externalDirectory,
      status: 'running',
      exitCode: null,
    },
    executionEvidence: { externalAttemptId: tracked.external.id },
    artifacts: [],
  }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  assert.deepEqual(running.artifactDeclarations, []);
  assert.deepEqual(store.getExternalAttempt(taskId, tracked.external.id).artifactDeclarations, [{
    key: 'pytest-html', kind: 'pytest-html', path: tracked.htmlPath,
  }]);

  fs.writeFileSync(`${tracked.external.statePath}`, 'finished\n');
  fs.writeFileSync(`${tracked.external.donePath}`, '0\n');
  fs.writeFileSync(`${tracked.external.metaPath}`, JSON.stringify({
    work_dir: externalDirectory,
    ended_at: new Date().toISOString(),
    exit_code: 0,
  }));
  const [reconciled] = store.reconcileExternalAttempts(taskId);
  assert.equal(reconciled.status, 'succeeded');
  const terminal = store.listSkillReports(taskId)[0];
  assert.deepEqual(terminal.artifactDeclarations.map((artifact) => artifact.path), [tracked.htmlPath]);
  const archived = await store.archiveSkillReportArtifacts(taskId, terminal.id);
  assert.equal(archived.artifacts.length, 1);
  assert.equal(archived.artifacts[0].fileName, path.basename(tracked.htmlPath));
  assert.ok(store.listSessionWorklogs(taskId).some((entry) => (
    entry.kind === 'external.attempt.artifacts.auto_registered'
  )));
});

test('running pytest ignores unresolved placeholder HTML paths during auto-registration', async () => {
  ensureReportSkill();
  const taskId = 'pytest-html-unresolved-path-task';
  const runtime = createRunningTask(taskId, 'pytest-html-unresolved-path-worker');
  const externalDirectory = path.join(tempDir, 'business-checkout', taskId);
  const tracked = registerTrackedPytest(taskId, externalDirectory, { runtime, running: true });
  getDatabase().prepare('UPDATE external_attempts SET artifact_declarations_json=? WHERE id=?')
    .run(JSON.stringify([{ key: 'webrecord-whiteboard-initial', kind: 'pytest-html', path: tracked.htmlPath }]), tracked.external.id);
  const placeholderPath = path.join(externalDirectory, '<SESSION_ROOT>', 'report.html');
  const running = store.publishSkillReport(taskId, reportFixture({
    reportKey: 'pytest-html:unresolved-path',
    status: 'running',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: `pytest -v tests --html ${JSON.stringify(placeholderPath)}`,
      commandPath: tracked.commandPath,
      workingDirectory: externalDirectory,
      status: 'running',
      exitCode: null,
    },
    executionEvidence: { externalAttemptId: tracked.external.id },
    artifacts: [],
  }), { turnId: runtime.turn.id, attemptId: runtime.attemptId });
  assert.deepEqual(running.artifactDeclarations, []);
  assert.deepEqual(store.getExternalAttempt(taskId, tracked.external.id).artifactDeclarations, [{
    key: 'webrecord-whiteboard-initial', kind: 'pytest-html', path: tracked.htmlPath,
  }]);
});

test('terminal evidence does not permit an HTML report that still shows pytest running', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-terminal-reload-task', 'pytest-html-terminal-reload-worker');
  const reportDirectory = path.join(projectDir, 'terminal-reload-report');
  const htmlPath = path.join(reportDirectory, 'normal.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, [
    '<!doctype html><html><body>',
    '<div class="summary__reload__button" onclick="location.reload()">Reload</div>',
    '<div class="summary__reload__button hidden" onclick="location.reload()">Hidden</div>',
    '</body></html>',
  ].join(''), { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:terminal-reload',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html normal.html',
      workingDirectory: reportDirectory,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-terminal-reload-task', runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );
  await assert.rejects(
    store.archiveSkillReportArtifacts('pytest-html-terminal-reload-task', published.id),
    /pytest is still running/,
  );
  assert.deepEqual(store.listSkillReports('pytest-html-terminal-reload-task')[0].artifacts, []);
});

test('registered URLs survive archive publication and source cleanup during an in-flight open', async (t) => {
  ensureReportSkill();
  for (const target of ['html', 'video']) {
    const taskId = `archive-handoff-race-${target}`;
    const runtime = createRunningTask(taskId, `${taskId}-worker`);
    const directory = path.join(projectDir, taskId);
    fs.mkdirSync(directory, { recursive: true });
    const htmlPath = path.join(directory, 'report.html');
    const videoPath = path.join(directory, 'clip.mp4');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body><video src="clip.mp4"></video></body></html>');
    fs.writeFileSync(videoPath, 'archived video');
    const artifacts = [{ key: 'html', kind: 'pytest-html', path: htmlPath }];
    const { report, external } = publishArtifactReport(taskId, runtime, reportFixture({
      reportKey: 'test:archive-handoff',
      primaryExecution: { ...reportFixture().primaryExecution,
        workingDirectory: directory, command: `pytest tests --html ${htmlPath}` },
    }), artifacts, { artifacts });
    const targetPath = target === 'html' ? htmlPath : videoPath;
    const originalOpen = fs.promises.open.bind(fs.promises);
    let archived;
    const interceptedOpen = t.mock.method(fs.promises, 'open', async (...args) => {
      if (args[0] === targetPath) {
        interceptedOpen.mock.restore();
        archived = await store.archiveSkillReportArtifacts(taskId, report.id);
        fs.unlinkSync(targetPath);
      }
      return originalOpen(...args);
    });
    try {
      const response = target === 'html'
        ? await store.openExternalAttemptArtifactFile(taskId, external.id, 'html')
        : await store.openExternalAttemptArtifactResourceFile(taskId, external.id, 'html', 'clip.mp4');
      assert.ok(archived, 'archive completed after the source read began');
      let expected = archived.artifacts[0].url;
      if (target === 'video') {
        const resource = getDatabase().prepare('SELECT id FROM skill_report_artifact_resources WHERE artifact_id=?')
          .get(archived.artifacts[0].id);
        expected += '/resources/' + resource.id;
      }
      assert.equal(response.redirectUrl, expected);
      assert.equal(fs.existsSync(targetPath), false);
    } finally {
      interceptedOpen.mock.restore();
    }
  }
});

test('empty or title-only pytest HTML is not published as an openable report', async () => {
  ensureReportSkill();
  const runtime = createRunningTask('pytest-html-empty-report-task', 'pytest-html-empty-report-worker');
  const reportDirectory = path.join(projectDir, 'empty-report');
  const htmlPath = path.join(reportDirectory, 'normal.html');
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(htmlPath, '<title>normal.html</title>', { mode: 0o600 });
  const input = reportFixture({
    reportKey: 'pytest-html:empty-report',
    status: 'failed',
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: 'pytest -v tests --html normal.html',
      workingDirectory: reportDirectory,
      status: 'failed',
      exitCode: 1,
    },
  });
  const { report: published } = publishArtifactReport(
    'pytest-html-empty-report-task', runtime, input,
    [{ key: 'normal', kind: 'pytest-html', path: htmlPath }],
  );
  await assert.rejects(
    store.archiveSkillReportArtifacts('pytest-html-empty-report-task', published.id),
    /empty or was not generated by pytest-html/,
  );
  assert.deepEqual(store.listSkillReports('pytest-html-empty-report-task')[0].artifacts, []);
});

test('database startup removes the legacy whole-history report hash constraint', () => {
  const legacyDataDir = path.join(tempDir, 'legacy-report-database');
  fs.mkdirSync(legacyDataDir, { recursive: true });
  const databasePath = path.join(legacyDataDir, 'codex-tasks.db');
  const legacy = new Database(databasePath);
  legacy.exec(`
    CREATE TABLE skill_reports (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      turn_id TEXT,
      attempt_id TEXT,
      report_key TEXT NOT NULL,
      revision INTEGER NOT NULL,
      report_hash TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      skill_id TEXT NOT NULL,
      skill_version INTEGER NOT NULL,
      skill_content_hash TEXT NOT NULL,
      report_type TEXT NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      published_at TEXT NOT NULL,
      UNIQUE(task_id, report_key, revision),
      UNIQUE(task_id, report_key, report_hash)
    );
  `);
  legacy.close();

  const migrated = spawnSync(process.execPath, ['-e', "require('./src/database').getDatabase().close()"], {
    cwd: ROOT_DIR,
    env: { ...process.env, CODEX_DESK_DATA_DIR: legacyDataDir },
    encoding: 'utf8',
  });
  assert.equal(migrated.status, 0, migrated.stderr);

  const inspected = new Database(databasePath, { readonly: true });
  const definition = inspected.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='skill_reports'",
  ).get().sql;
  inspected.close();
  assert.doesNotMatch(definition, /UNIQUE\s*\(\s*task_id\s*,\s*report_key\s*,\s*report_hash\s*\)/i);
  assert.match(definition, /UNIQUE\s*\(\s*task_id\s*,\s*report_key\s*,\s*revision\s*\)/i);
});

test('Skill reports are attributed, revisioned, queryable, and immutable with their task', async () => {
  ensureReportSkill();

  const direct = createRunningTask('report-direct-task', 'report-direct-worker');
  const first = store.publishSkillReport('report-direct-task', reportFixture(), {
    turnId: direct.turn.id,
    attemptId: direct.attemptId,
  });
  assert.equal(first.revision, 1);
  assert.equal(first.skillVersion, 1);
  assert.match(first.skillContentHash, /^[a-f0-9]{64}$/);
  assert.equal(first.idempotent, false);
  assert.equal(first.primaryExecution.command, reportFixture().primaryExecution.command);

  const repeated = store.publishSkillReport('report-direct-task', reportFixture(), {
    turnId: direct.turn.id,
    attemptId: direct.attemptId,
  });
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.idempotent, true);

  const secondInput = reportFixture({ status: 'failed', summary: 'A later failed revision.' });
  const second = store.publishSkillReport('report-direct-task', secondInput, {
    turnId: direct.turn.id,
    attemptId: direct.attemptId,
  });
  assert.equal(second.revision, 2);

  const reverted = store.publishSkillReport('report-direct-task', reportFixture(), {
    turnId: direct.turn.id,
    attemptId: direct.attemptId,
  });
  assert.equal(reverted.revision, 3);
  assert.equal(reverted.idempotent, false);
  assert.deepEqual(store.listSkillReports('report-direct-task').map((report) => report.revision), [3]);
  assert.deepEqual(store.listSkillReports('report-direct-task', { history: true })
    .map((report) => report.revision), [3, 2, 1]);
  assert.equal(store.listSessionWorklogs('report-direct-task')
    .filter((event) => event.kind === 'skill.report.published').length, 3);

  assert.throws(() => store.publishSkillReport('report-direct-task', {
    ...reportFixture(), reportKey: 'wrong-skill', skillId: 'not-in-snapshot',
  }, { turnId: direct.turn.id, attemptId: direct.attemptId }), /not present in this task snapshot/);
  assert.throws(() => store.publishSkillReport('report-direct-task', {
    ...reportFixture(), reportKey: 'wrong-context',
  }, { turnId: direct.turn.id, attemptId: 'attempt-from-another-task' }), /does not belong to this task/);

  store.finalizeSessionTurn({
    taskId: 'report-direct-task', turnId: direct.turn.id, attemptId: direct.attemptId,
    commandId: direct.command.id, workerId: direct.workerId, exitCode: 0,
    summary: 'Report task complete.', finalStatus: 'waiting_review', retryCount: 0,
  });
  store.completeSession('report-direct-task');
  assert.throws(() => store.publishSkillReport('report-direct-task', {
    ...reportFixture(), reportKey: 'completed-task-report',
  }), /immutable history records/);

  const cliTask = createRunningTask('report-cli-task', 'report-cli-worker');
  const reportPath = path.join(tempDir, 'report.json');
  const yamlPath = path.join(tempDir, 'report.yaml');
  const cliHtmlPath = path.join(projectDir, 'cli-pytest-report.html');
  const cliCommand = 'python3 -m pytest -v test_cloud_recording.py --html=cli-pytest-report.html';
  fs.writeFileSync(cliHtmlPath, '<!doctype html><title>CLI pytest report</title>', 'utf8');
  const cliExternal = registerArtifactExecution(
    'report-cli-task', cliTask, projectDir, cliCommand,
  );
  fs.writeFileSync(reportPath, JSON.stringify(reportFixture({
    reportKey: 'cli-report',
    executionEvidence: { externalAttemptId: cliExternal.id },
    artifacts: [{ key: 'normal', kind: 'pytest-html', path: cliHtmlPath }],
    primaryExecution: {
      ...reportFixture().primaryExecution,
      command: cliCommand,
      workingDirectory: projectDir,
    },
  })), 'utf8');
  fs.writeFileSync(yamlPath, YAML.stringify(reportFixture({ reportKey: 'cli-yaml-report' })), 'utf8');

  const cli = path.join(ROOT_DIR, 'bin', 'full-access', 'codex-skill-report');
  const wrapper = path.join(ROOT_DIR, 'bin', 'full-access', 'codex-skill-use');
  const runtimeEnv = {
    ...process.env,
    CODEX_TASK_ID: 'report-cli-task',
    CODEX_TASK_TURN_ID: cliTask.turn.id,
    CODEX_TASK_ATTEMPT_ID: cliTask.attemptId,
    CODEX_TASK_SKILL_SNAPSHOT: cliTask.snapshot.path,
  };
  const missingAttribution = spawnSync(cli, ['publish', '--file', reportPath], {
    cwd: tempDir, env: runtimeEnv, encoding: 'utf8',
  });
  assert.equal(missingAttribution.status, 78);
  assert.match(missingAttribution.stderr, /publish through codex-skill-use/);

  const wrongAttribution = spawnSync(cli, ['publish', '--file', reportPath], {
    cwd: tempDir, env: { ...runtimeEnv, CODEX_ACTIVE_SKILL_IDS: 'different-skill' }, encoding: 'utf8',
  });
  assert.equal(wrongAttribution.status, 65);
  assert.match(wrongAttribution.stderr, /report Skill is not active/);

  const jsonPublished = spawnSync(wrapper, [
    'report-skill', '--', cli, 'publish', '--file', reportPath,
  ], { cwd: tempDir, env: runtimeEnv, encoding: 'utf8' });
  assert.equal(jsonPublished.status, 0, jsonPublished.stderr);
  assert.match(jsonPublished.stdout, /REVISION=1/);
  assert.match(jsonPublished.stdout, /IDEMPOTENT=false/);
  assert.match(jsonPublished.stdout, /ARTIFACTS=1/);
  const [historicalSkill] = store.getExternalAttempt('report-cli-task', cliExternal.id).skills;
  assert.equal(historicalSkill.skillId, 'report-skill');
  assert.equal(historicalSkill.source, 'skill-report');
  assert.match(historicalSkill.contentHash, /^[a-f0-9]{64}$/);

  const shortCommandPublished = spawnSync(wrapper, [
    'report-skill', '--', 'codex-skill-report', 'publish', '--file', reportPath,
  ], {
    cwd: tempDir,
    env: { ...runtimeEnv, PATH: path.dirname(process.execPath) },
    encoding: 'utf8',
  });
  assert.equal(shortCommandPublished.status, 0, shortCommandPublished.stderr);
  assert.match(shortCommandPublished.stdout, /IDEMPOTENT=true/);
  assert.match(shortCommandPublished.stdout, /ARTIFACTS=1/);

  const yamlPublished = spawnSync(wrapper, [
    'report-skill', '--', cli, 'publish', '--file', yamlPath,
  ], { cwd: tempDir, env: runtimeEnv, encoding: 'utf8' });
  assert.equal(yamlPublished.status, 0, yamlPublished.stderr);
  assert.match(yamlPublished.stdout, /REPORT_KEY=cli-yaml-report/);

  const yamlRepeated = spawnSync(wrapper, [
    'report-skill', '--', cli, 'publish', '--file', yamlPath,
  ], { cwd: tempDir, env: runtimeEnv, encoding: 'utf8' });
  assert.equal(yamlRepeated.status, 0, yamlRepeated.stderr);
  assert.match(yamlRepeated.stdout, /IDEMPOTENT=true/);

  const port = 22000 + (process.pid % 1000);
  let serverOutput = '';
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: {
      ...runtimeEnv,
      HOST: '127.0.0.1',
      PORT: String(port),
      CODEX_DISABLE_WORKER: '1',
      CODEX_DB_BACKUP_INTERVAL_HOURS: '0',
      CODEX_RECOVERY_CHECKPOINT_INTERVAL_HOURS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => { serverOutput += chunk.toString(); });
  server.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });
  try {
    const latest = await waitForApi(port, '/api/sessions/report-cli-task/skill-reports?limit=100&offset=0');
    assert.equal(latest.status, 200, serverOutput);
    assert.deepEqual(latest.payload.map((report) => report.reportKey).sort(), ['cli-report', 'cli-yaml-report']);
    assert.ok(latest.payload.every((report) => report.skillId === 'report-skill'));
    assert.equal(latest.payload[0].primaryExecution.command, reportFixture().primaryExecution.command);
    const cliReport = latest.payload.find((report) => report.reportKey === 'cli-report');
    assert.equal(cliReport.artifacts.length, 1);
    assert.equal(cliReport.artifacts[0].kind, 'pytest-html');
    assert.equal(cliReport.artifacts[0].fileName, 'cli-pytest-report.html');
    const history = await requestJson(port, '/api/sessions/report-cli-task/skill-reports?history=1');
    assert.equal(history.status, 200);
    assert.equal(history.payload.length, 2);
  } finally {
    server.kill('SIGTERM');
    await new Promise((resolve) => {
      if (server.exitCode != null) resolve();
      else server.once('exit', resolve);
    });
  }
});

test('the Skill command wrapper records invocations and background tracking inherits them', () => {
  for (const skillId of ['cloud-recording-test', 'run-in-background']) {
    store.saveSkill(skillId, {
      name: skillId,
      description: `${skillId} invocation fixture`,
      content: `---\nname: ${skillId}\ndescription: invocation fixture\n---\n# ${skillId}\n`,
    });
  }
  const taskId = 'automatic-skill-invocation-task';
  const runtime = createRunningTask(taskId, 'automatic-skill-invocation-worker');
  const basePath = path.join(projectDir, 'automatic-skill-invocation');
  fs.writeFileSync(`${basePath}.log`, 'background output\n', { mode: 0o600 });
  const wrapper = path.join(ROOT_DIR, 'bin', 'full-access', 'codex-skill-use');
  const tracker = path.join(ROOT_DIR, 'bin', 'full-access', 'codex-background-track');
  const result = spawnSync(wrapper, [
    'cloud-recording-test', 'run-in-background', '--', tracker, 'register',
    '--pid', '999999984', '--log', `${basePath}.log`,
    '--done', `${basePath}.done`, '--state', `${basePath}.state`, '--meta', `${basePath}.meta`,
    '--step-key', 'normal', '--step-label', 'Normal', '--run-key', 'initial', '--run-kind', 'initial',
  ], {
    cwd: projectDir,
    env: {
      ...process.env,
      CODEX_TASK_ID: taskId,
      CODEX_TASK_TURN_ID: runtime.turn.id,
      CODEX_TASK_ATTEMPT_ID: runtime.attemptId,
      CODEX_TASK_SKILL_SNAPSHOT: runtime.snapshot.path,
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const trackingId = result.stdout.match(/^TRACKING_ID=(.+)$/m)?.[1];
  assert.ok(trackingId);

  const [invocation] = store.listSkillInvocations(taskId);
  assert.equal(invocation.status, 'succeeded');
  assert.equal(invocation.exitCode, 0);
  assert.equal(invocation.commandName, 'codex-background-track');
  assert.deepEqual(invocation.skills.map((skill) => skill.skillId), [
    'cloud-recording-test', 'run-in-background',
  ]);

  const external = store.getExternalAttempt(taskId, trackingId);
  assert.equal(external.skillInvocationId, invocation.id);
  assert.deepEqual(external.skills.map((skill) => [skill.skillId, skill.source]), [
    ['cloud-recording-test', 'invocation'],
    ['run-in-background', 'invocation'],
  ]);
  const [scheduled] = store.listScheduledJobs(taskId);
  assert.equal(scheduled.externalAttemptId, external.id);
  assert.deepEqual(scheduled.skills, external.skills);

  const usage = store.getSessionSkillUsage(taskId);
  assert.equal(usage.invocationCount, 1);
  assert.equal(usage.skills.find((skill) => skill.id === 'cloud-recording-test').invocationCount, 1);
  assert.equal(usage.skills.find((skill) => skill.id === 'run-in-background').invocationCount, 1);
});

test('session-clone tracking accepts sibling report output when called from the source checkout', () => {
  ensureCloudRecordingReportSkill();
  const taskId = 'clone-tracker-sibling-report';
  const runtime = createRunningTask(taskId, 'clone-tracker-worker', { workspaceMode: 'session-clone' });
  const task = store.getSession(taskId);
  fs.mkdirSync(task.sourceRoot, { recursive: true });
  const output = path.join(task.sessionRoot, 'task', 'sample');
  fs.mkdirSync(output, { recursive: true });
  const log = path.join(output, 'sample.log');
  const html = path.join(output, 'sample.html');
  fs.writeFileSync(log, 'sample log'); fs.writeFileSync(html, '<html>Sample report</html>');
  const round = store.planTaskTestRound(taskId, { key: 'initial', kind: 'initial', groups: [{ key: 'sample', targetCount: 1 }] });
  const result = spawnSync(path.join(ROOT_DIR, 'bin/full-access/codex-background-track'), [
    'register', '--pid', '999999983', '--log', log,
    '--test-round-id', round.id, '--step-run-id', round.groups[0].id,
    '--artifact', `pytest-html:sample-initial:${html}`,
  ], { cwd: task.sourceRoot, encoding: 'utf8', env: { ...process.env,
    CODEX_TASK_ID: taskId, CODEX_TASK_TURN_ID: runtime.turn.id, CODEX_TASK_ATTEMPT_ID: runtime.attemptId,
    CODEX_TASK_WORKSPACE_MODE: 'session-clone', CODEX_TASK_SESSION_ROOT: task.sessionRoot,
  } });
  assert.equal(result.status, 0, result.stderr);
  const id = result.stdout.match(/^TRACKING_ID=(.+)$/m)?.[1];
  const attempt = store.getExternalAttempt(taskId, id);
  assert.equal(attempt.sessionId, taskId);
  assert.equal(attempt.artifactDeclarations[0].path, html);
});

test('automatic deployment invocations drive terminal fallback reports without command parsing', () => {
  const skillId = 'rtsc-cicd-deploy';
  store.saveSkill(skillId, {
    name: skillId,
    description: 'Automatic deployment invocation fixture',
    content: `---\nname: ${skillId}\ndescription: deployment invocation fixture\n---\n# ${skillId}\n`,
  });
  const taskId = 'automatic-deployment-fallback-task';
  const runtime = createRunningTask(taskId, 'automatic-deployment-fallback-worker');
  const invocation = store.startSkillInvocation({
    taskId,
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    skillIds: [skillId],
    commandName: 'cicd_deploy.py',
  });
  store.finishSkillInvocation(invocation.id, { exitCode: 0 });
  store.finalizeSessionTurn({
    taskId,
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    commandId: runtime.command.id,
    workerId: runtime.workerId,
    exitCode: 0,
    summary: 'Deployment command completed.',
    finalStatus: 'waiting_review',
    retryCount: 0,
  });

  const [report] = store.listSkillReports(taskId);
  assert.equal(report.skillId, skillId);
  assert.equal(report.reportType, 'deployment-result');
  assert.equal(report.status, 'succeeded');
  const evidence = report.sections.find((section) => section.id === 'runtime-evidence');
  assert.ok(evidence.fields.some((field) => field.label === 'Skill invocation' && field.value === invocation.id));
});

test('terminal cloud-recording turns receive a fallback report when the Skill omits publication', () => {
  ensureCloudRecordingReportSkill();
  const runtime = createRunningTask('missing-cloud-report-task', 'missing-cloud-report-worker');
  store.recordCommandExecution({
    taskId: 'missing-cloud-report-task',
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    event: {
      type: 'item.completed',
      item: {
        id: 'cloud-recording-command',
        type: 'command_execution',
        command: '/usr/local/bin/codex-skill-use cloud-recording-test -- pytest -q cloud_recording',
        status: 'completed',
        exit_code: 1,
      },
    },
  });
  const external = store.registerExternalAttempt({
    taskId: 'missing-cloud-report-task',
    logPath: path.join(projectDir, 'missing-cloud-report.log'),
    donePath: path.join(projectDir, 'missing-cloud-report.done'),
    statePath: path.join(projectDir, 'missing-cloud-report.state'),
    metaPath: path.join(projectDir, 'missing-cloud-report.meta'),
  });
  const database = getDatabase();
  database.prepare(`
    UPDATE external_attempts SET status='failed', result_json=? WHERE id=?
  `).run(JSON.stringify({ exitCode: 7 }), external.id);
  database.prepare(`
    UPDATE scheduled_jobs SET status='completed' WHERE external_attempt_id=?
  `).run(external.id);

  store.finalizeSessionTurn({
    taskId: 'missing-cloud-report-task', turnId: runtime.turn.id, attemptId: runtime.attemptId,
    commandId: runtime.command.id, workerId: runtime.workerId, exitCode: 1,
    summary: '3 passed, 2 failed.', finalStatus: 'waiting_review', retryCount: 0,
  });

  const [report] = store.listSkillReports('missing-cloud-report-task');
  assert.equal(report.skillId, 'cloud-recording-test');
  assert.equal(report.status, 'partial');
  assert.match(report.reportKey, /^platform-fallback:cloud-recording-test:/);
  assert.equal(report.metrics.find((metric) => metric.key === 'exit-code').value, 7);
  assert.equal(report.sections.find((section) => section.id === 'publication').fields[1].tone, 'warning');
  assert.ok(store.listSessionWorklogs('missing-cloud-report-task').some((entry) => (
    entry.kind === 'skill.report.fallback_published'
  )));
});

test('terminal CICD and GW turns receive fallbacks when only progress was reported', () => {
  const deploymentSkillIds = ['rtsc-cicd-deploy', 'cloud-recording-gw-deploy'];
  for (const skillId of deploymentSkillIds) {
    store.saveSkill(skillId, {
      name: skillId,
      description: `${skillId} test fixture`,
      content: `---\nname: ${skillId}\ndescription: deployment test fixture\n---\n# ${skillId}\n`,
    });
  }
  const taskId = 'missing-terminal-deployment-report-task';
  const runtime = createRunningTask(taskId, 'missing-terminal-deployment-report-worker');
  for (const [index, skillId] of deploymentSkillIds.entries()) {
    store.recordCommandExecution({
      taskId,
      turnId: runtime.turn.id,
      attemptId: runtime.attemptId,
      event: {
        type: 'item.completed',
        item: {
          id: `deployment-command-${index}`,
          type: 'command_execution',
          command: `/usr/local/bin/codex-skill-use ${skillId} -- true`,
          status: 'completed',
          exit_code: 0,
        },
      },
    });
    store.publishSkillReport(taskId, {
      schemaVersion: 2,
      reportKey: `${skillId}:progress`,
      skillId,
      reportType: 'deployment-result',
      title: `${skillId} deployment`,
      status: 'running',
      summary: `${skillId} preflight completed.`,
      observedAt: '2026-08-04T12:00:00.000Z',
      artifacts: [],
      metrics: [],
      sections: [{
        id: 'deployment-progress', title: 'Deployment progress', kind: 'fields',
        priority: 'primary', defaultExpanded: true,
        fields: [{ label: 'Phase', value: 'preflight', format: 'status', tone: 'success' }],
      }],
    }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
    store.recordCommandExecution({
      taskId,
      turnId: runtime.turn.id,
      attemptId: runtime.attemptId,
      event: {
        type: 'item.completed',
        item: {
          id: `deployment-report-command-${index}`,
          type: 'command_execution',
          command: `/usr/local/bin/codex-skill-use ${skillId} -- codex-skill-report publish --file deployment.json`,
          status: 'failed',
          exit_code: 7,
        },
      },
    });
    if (skillId === 'rtsc-cicd-deploy') {
      store.publishSkillReport(taskId, {
        schemaVersion: 2,
        reportKey: `${skillId}:other-target`,
        skillId,
        reportType: 'deployment-result',
        title: `${skillId} other deployment`,
        status: 'succeeded',
        summary: 'A separate CICD target was already terminal.',
        observedAt: '2026-08-04T12:01:00.000Z',
        artifacts: [],
        metrics: [],
        sections: [{
          id: 'deployment-progress', title: 'Deployment progress', kind: 'fields',
          priority: 'primary', defaultExpanded: true,
          fields: [{ label: 'Phase', value: 'verify', format: 'status', tone: 'success' }],
        }],
      }, { turnId: runtime.turn.id, attemptId: runtime.attemptId });
    }
  }
  const external = store.registerExternalAttempt({
    taskId,
    logPath: path.join(projectDir, 'later-pytest.log'),
    donePath: path.join(projectDir, 'later-pytest.done'),
    statePath: path.join(projectDir, 'later-pytest.state'),
    metaPath: path.join(projectDir, 'later-pytest.meta'),
  });
  const database = getDatabase();
  database.prepare(`
    UPDATE external_attempts SET status='failed', result_json=? WHERE id=?
  `).run(JSON.stringify({ exitCode: 9 }), external.id);
  database.prepare(`
    UPDATE scheduled_jobs SET status='completed' WHERE external_attempt_id=?
  `).run(external.id);

  store.finalizeSessionTurn({
    taskId,
    turnId: runtime.turn.id,
    attemptId: runtime.attemptId,
    commandId: runtime.command.id,
    workerId: runtime.workerId,
    exitCode: 1,
    summary: 'A later pytest execution failed after both deployments completed.',
    finalStatus: 'waiting_review',
    retryCount: 0,
  });

  const reports = store.listSkillReports(taskId, { history: true, limit: 100 });
  for (const skillId of deploymentSkillIds) {
    const skillReports = reports.filter((report) => report.skillId === skillId);
    assert.equal(skillReports.length, skillId === 'rtsc-cicd-deploy' ? 3 : 2);
    assert.ok(skillReports.some((report) => report.status === 'running'));
    const fallback = skillReports.find((report) => report.reportKey.startsWith('platform-fallback:'));
    assert.ok(fallback);
    assert.equal(fallback.reportType, 'deployment-result');
    assert.equal(fallback.status, 'succeeded');
    assert.equal(fallback.metrics.find((metric) => metric.key === 'exit-code').value, 0);
    assert.match(fallback.summary, /exit code 0/);
    assert.doesNotMatch(fallback.summary, /later pytest/i);
  }
});

test('Task media cleanup preserves another Task using the same in-place run', async () => {
  ensureReportSkill();
  const taskId='media-owner', runtime=createRunningTask(taskId,'owner-worker',{workspaceMode:'session-clone'});
  const task=store.getSession(taskId),directory=path.join(task.sessionRoot,'task','regression'),htmlPath=path.join(directory,'report','result.html'),mediaPath=path.join(directory,'videos','shared.mp4');
  fs.mkdirSync(path.dirname(htmlPath),{recursive:true});fs.mkdirSync(path.dirname(mediaPath),{recursive:true});
  fs.writeFileSync(mediaPath,'shared media');fs.writeFileSync(htmlPath,'<!doctype html><html><video src="../videos/shared.mp4"></video></html>');
  const input=reportFixture({reportKey:'review:media',primaryExecution:{...reportFixture().primaryExecution,command:`pytest tests --html ${htmlPath}`,workingDirectory:task.sessionRoot}});
  const {report}=publishArtifactReport(taskId,runtime,input,[{key:'html',kind:'pytest-html',path:htmlPath}]);
  await store.archiveSkillReportArtifacts(taskId,report.id);
  const db=getDatabase();
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  db.prepare("UPDATE external_attempts SET status='succeeded' WHERE task_id=?").run(taskId);
  db.prepare("UPDATE skill_report_artifact_jobs SET status='completed' WHERE task_id=?").run(taskId);
  store.saveSession('media-consumer',{name:'Consumer',objective:'Read retained media',workingDir:path.dirname(mediaPath)});
  const external=store.registerExternalAttempt({taskId:'media-consumer',pid:999999985,workingDirectory:directory,logPath:path.join(path.dirname(mediaPath),'consumer.log'),artifacts:[{key:'html',kind:'pytest-html',path:htmlPath}]});
  const context={expectedTaskCreatedAt:task.createdAt},preview=store.previewTaskMediaCleanup(taskId,context);
  assert.equal(preview.fileCount,0);
  assert.equal(preview.protectedFileCount,1);
  assert.equal(fs.existsSync(mediaPath),true);
  assert.equal(store.getExternalAttempt('media-consumer',external.id).status,'running');
});

function inPlaceMediaCleanupFixture(taskId, withIndependentMedia = false) {
  ensureReportSkill();
  const runtime = createRunningTask(taskId, `${taskId}-worker`, { workspaceMode: 'session-clone' });
  const task = store.getSession(taskId), runDirectory = path.join(task.sessionRoot, 'task', 'regression');
  const reportPath = path.join(runDirectory, 'report', 'result.html');
  const mediaPath = path.join(runDirectory, 'videos', 'shared.mp4');
  const independentPath = path.join(task.sessionRoot, 'task', 'independent', 'videos', 'own.mp4');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.mkdirSync(path.dirname(mediaPath), { recursive: true });
  fs.writeFileSync(mediaPath, 'media retained for another Task');
  if (withIndependentMedia) {
    fs.mkdirSync(path.dirname(independentPath), { recursive: true });
    fs.writeFileSync(independentPath, 'independent');
  }
  fs.writeFileSync(reportPath, '<!doctype html><html><video src="../videos/shared.mp4"></video>'
    + (withIndependentMedia ? '<video src="../../independent/videos/own.mp4"></video>' : '') + '</html>');
  const input = reportFixture({ reportKey: `${taskId}:report`, primaryExecution: {
    ...reportFixture().primaryExecution, command: `pytest tests --html ${reportPath}`, workingDirectory: task.sessionRoot,
  } });
  const { report } = publishArtifactReport(taskId, runtime, input, [{ key: 'html', kind: 'pytest-html', path: reportPath }]);
  return { task, report, reportPath, mediaPath, independentPath, runDirectory, context: { expectedTaskCreatedAt: task.createdAt } };
}

async function idleMediaCleanupFixture(taskId, withIndependentMedia = false) {
  const fixture = inPlaceMediaCleanupFixture(taskId, withIndependentMedia);
  await store.archiveSkillReportArtifacts(taskId, fixture.report.id);
  const db = getDatabase();
  db.prepare("UPDATE tasks SET status='waiting_review' WHERE id=?").run(taskId);
  db.prepare("UPDATE external_attempts SET status='succeeded' WHERE task_id=?").run(taskId);
  db.prepare("UPDATE skill_report_artifact_jobs SET status='completed' WHERE task_id=?").run(taskId);
  return fixture;
}

test('a fresh media confirmation replaces stale pending tokens without accepting an old file version', async () => {
  const taskId = 'refreshed-pending-media', fixture = await idleMediaCleanupFixture(taskId);
  const original = store.listTaskMediaFiles(taskId, fixture.context).files[0];
  const db = getDatabase();
  db.prepare('UPDATE skill_report_artifact_resources SET media_cleanup_token=? WHERE task_id=?').run(original.token, taskId);
  const before = fs.statSync(fixture.mediaPath);
  fs.writeFileSync(fixture.mediaPath, Buffer.alloc(before.size, 90));
  assert.throws(() => store.deleteTaskMediaFiles(taskId, [original], fixture.context), error => error.statusCode === 409,
    '旧 pending token 不能绕过当前文件版本校验');
  const current = store.listTaskMediaFiles(taskId, fixture.context).files[0];
  assert.notEqual(current.token, original.token, '刷新必须确认当前文件版本');
  const preview = store.previewTaskMediaCleanup(taskId, fixture.context);
  const job = store.taskMediaJobs.queue(taskId, preview.token, { ...fixture.context, idempotencyKey: 'fresh-pending-confirmation' });
  const owner = 'pending-media-worker';
  const { inspectProcess } = require('../src/process-identity');
  assert.equal(store.taskMediaJobs.claim(owner, inspectProcess(process.pid)), job.id);
  await store.taskMediaJobs.run(job.id, owner);
  assert.equal(store.taskMediaJobs.get(taskId, job.id, fixture.context).deletedFiles, 1);
  assert.equal(fs.existsSync(fixture.mediaPath), false);
});

for (const ownership of ['directory', 'alias', 'report']) test(`media preview retains another Task's ${ownership} reference`, async () => {
  const taskId = `shared-media-${ownership}`, otherId = `media-reader-${ownership}`;
  const fixture = await idleMediaCleanupFixture(taskId);
  let directory = path.dirname(fixture.mediaPath);
  if (ownership === 'alias') {
    const alias = path.join(projectDir, `${otherId}-alias`);
    fs.symlinkSync(directory, alias);
    directory = alias;
  }
  store.saveSession(otherId, { name: otherId, objective: 'Read retained media', workingDir: ownership === 'report' ? projectDir : directory });
  if (ownership === 'report') store.registerExternalAttempt({ taskId: otherId, pid: 999999985,
    workingDirectory: fixture.runDirectory, logPath: path.join(fixture.runDirectory, 'consumer.log'),
    artifacts: [{ key: 'html', kind: 'pytest-html', path: fixture.reportPath }] });
  const preview = store.previewTaskMediaCleanup(taskId, fixture.context);
  assert.equal(preview.fileCount, 0);
  assert.equal(preview.protectedFileCount, 1);
  assert.equal((await store.deleteAllTaskMediaFiles(taskId, preview.token, fixture.context)).deletedFiles, 0);
  assert.ok(fs.existsSync(fixture.mediaPath));
  assert.ok(fs.existsSync(fixture.reportPath));
});

test('media cleanup rechecks references created after preview and before its first batch', async () => {
  const taskId = 'late-media-reader', fixture = await idleMediaCleanupFixture(taskId);
  const selection = store.listTaskMediaFiles(taskId, fixture.context).files;
  const preview = store.previewTaskMediaCleanup(taskId, fixture.context);
  assert.equal(preview.fileCount, 1);
  const cleaning = store.deleteAllTaskMediaFiles(taskId, preview.token, fixture.context);
  store.saveSession('late-reader', { name: 'Late reader', objective: 'Read media', workingDir: path.dirname(fixture.mediaPath) });
  const result = await cleaning;
  assert.equal(result.deletedFiles, 0);
  assert.equal(result.failedFiles, 1);
  assert.ok(fs.existsSync(fixture.mediaPath));
  assert.throws(() => store.deleteTaskMediaFiles(taskId, selection, fixture.context), error => error.statusCode === 409);
  assert.equal(getDatabase().prepare('SELECT media_cleanup_token FROM skill_report_artifact_resources WHERE task_id=?').get(taskId).media_cleanup_token, '');
  assert.equal(store.previewTaskMediaCleanup(taskId, fixture.context).protectedFileCount, 1);
});

test('bulk media cleanup scans unchanged reference declarations once across files', async t => {
  const taskId = 'media-reference-scan-budget';
  const fixture = await idleMediaCleanupFixture(taskId, true);
  const preview = store.previewTaskMediaCleanup(taskId, fixture.context);
  const db = getDatabase(), prepare = db.prepare;
  let referenceScans = 0;
  t.mock.method(db, 'prepare', function (sql, ...args) {
    if (sql.includes('FROM task_file_reference_index')) referenceScans++;
    return prepare.call(this, sql, ...args);
  });
  const result = await store.deleteAllTaskMediaFiles(taskId, preview.token, fixture.context);
  assert.equal(result.deletedFiles, 2);
  assert.equal(referenceScans, 1, '引用未变化时，删除更多媒体不能重复扫描所有报告及执行记录');
  assert.ok(fs.existsSync(fixture.reportPath), '媒体清理必须保留报告');
});

test('Task cleanup removes independent media while retaining a shared run', async () => {
  const taskId = 'partially-shared-media', fixture = await idleMediaCleanupFixture(taskId, true);
  store.saveSession('shared-run-reader', { name: 'Reader', objective: 'Read media', workingDir: path.dirname(fixture.mediaPath) });
  const preview = store.previewTaskMediaCleanup(taskId, fixture.context);
  assert.equal(preview.fileCount, 1);
  assert.equal(preview.protectedFileCount, 1);
  const result = await store.deleteAllTaskMediaFiles(taskId, preview.token, fixture.context);
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.failedFiles, 0);
  assert.ok(fs.existsSync(fixture.mediaPath));
  assert.equal(fs.existsSync(fixture.independentPath), false);
  assert.ok(fs.existsSync(fixture.reportPath));
});

test('media cleanup rechecks each file after another Task adds a reference', async t => {
  const taskId = 'shared-after-marking', fixture = await idleMediaCleanupFixture(taskId, true);
  const preview = store.previewTaskMediaCleanup(taskId, fixture.context);
  assert.equal(preview.fileCount, 2);
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (path.basename(file) === 'shared.mp4') store.saveSession('between-files-reader', {
      name: 'Reader', objective: 'Read newly shared media', workingDir: path.dirname(fixture.independentPath),
    });
  });
  const result = await store.deleteAllTaskMediaFiles(taskId, preview.token, fixture.context);
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.failedFiles, 1);
  assert.equal(fs.existsSync(fixture.mediaPath), false);
  assert.ok(fs.existsSync(fixture.independentPath));
  assert.ok(fs.existsSync(fixture.reportPath));
});

test('background media jobs retain a new reference introduced between file deletions', async t => {
  const taskId = 'background-shared-between-files';
  const fixture = await idleMediaCleanupFixture(taskId, true);
  const preview = store.previewTaskMediaCleanup(taskId, fixture.context);
  const job = store.taskMediaJobs.queue(taskId, preview.token, fixture.context);
  const unlink = fs.unlinkSync;
  let registered = false;
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (!registered && path.basename(String(file)).startsWith('.media-delete-')) {
      registered = true;
      store.saveSession('background-media-reader', { name: 'Late reader', objective: 'Keep the remaining media',
        workingDir: path.dirname(fixture.independentPath) });
    }
  });
  const owner = 'background-reference-worker';
  assert.equal(store.taskMediaJobs.claim(owner, require('../src/process-identity').inspectProcess(process.pid)), job.id);
  await store.taskMediaJobs.run(job.id, owner);
  const result = store.taskMediaJobs.get(taskId, job.id, fixture.context);
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.failedFiles, 1);
  assert.ok(fs.existsSync(fixture.independentPath), '逐文件复核必须保留刚被其他任务引用的媒体');
  assert.ok(fs.existsSync(fixture.reportPath));
});
