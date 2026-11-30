require('./fixtures/isolated-platform-env.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-reliability-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  CODEX_DESK_DATA_DIR: path.join(root, 'data'), CODEX_DESK_RUNTIME_DIR: path.join(root, 'runtime'),
  CODEX_TASK_WORKSPACE_ROOTS: workspace, CODEX_TASK_SESSIONS_DIR: path.join(root, 'sessions'),
  SOURCE_CODEX_HOME: path.join(root, 'source-home'), WORKSPACE_CODEX_SKILLS_DIR: path.join(root, 'skills'),
  BRIDGE_RUNTIME_ROOT: path.join(root, 'bridge'), BRIDGE_CHATFILE_ROOT: path.join(root, 'chatfiles'),
});
const store = require('../src/store');
const { getDatabase, closeDatabase } = require('../src/database');
const { inspectProcess } = require('../src/process-identity');
const { createInteractiveTaskStateStore } = require('../src/interactive-task-state');
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }); });
const task = id => store.saveSession(id, { name: id, objective: 'isolated reliability regression', workingDir: workspace });
const bundle = { format: 'codex-ops-bundle', version: 4, sessions: [], skills: [] };

function pendingReport(taskId, id) {
  const db = getDatabase(), now = new Date().toISOString();
  db.prepare(`INSERT INTO skill_reports(id,task_id,report_key,revision,report_hash,schema_version,
    skill_id,skill_version,skill_content_hash,report_type,status,title,summary,payload_json,published_at)
    VALUES (?,?,?,1,?,2,'fixture',1,?,'workflow-progress','succeeded','Fixture','Fixture','{}',?)`)
    .run(id, taskId, id, id, 'a'.repeat(64), now);
  db.prepare(`INSERT INTO skill_report_artifact_jobs(report_id,task_id,status,created_at,updated_at)
    VALUES (?,?,'pending',?,?)`).run(id, taskId, now, now);
}

for (const mode of ['merge', 'replace']) test(`${mode} import preserves a Task owned by an idle interactive CLI`, () => {
  const current = task(`import-cli-${mode}`), db = getDatabase();
  db.prepare("UPDATE tasks SET status='waiting_review',persistent_session_key=? WHERE id=?").run(`single:${current.id}`, current.id);
  const states = createInteractiveTaskStateStore({ database: store.ensureStorage, appendWorklog: store.appendSessionWorklog,
    assertWritable: store.assertNoPlatformMaintenance, getMaintenance: store.getPlatformMaintenance });
  states.started({ taskId: current.id, taskCreatedAt: current.createdAt, sessionKey: `single:${current.id}`,
    owner: `review:${mode}`, serverIdentity: inspectProcess(process.pid), processIdentity: inspectProcess(process.pid) });
  const evidence = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id, 'latest.log');
  fs.mkdirSync(path.dirname(evidence), { recursive: true });
  fs.writeFileSync(evidence, 'preserved interactive evidence');
  try {
    assert.throws(() => store.importConfigBundle(bundle, mode), error => error.statusCode === 409);
    assert.equal(store.getSession(current.id).status, 'waiting_input');
    assert.equal(fs.readFileSync(evidence, 'utf8'), 'preserved interactive evidence');
    assert.ok(db.prepare('SELECT 1 FROM metadata WHERE key=?').get('interactive_cli:' + current.id));
  } finally { db.prepare('DELETE FROM metadata WHERE key=?').run('interactive_cli:' + current.id); }
});

test('configuration replacement waits for report archival and succeeds after it releases ownership', () => {
  const current = task('import-report-archive'), db = getDatabase();
  pendingReport(current.id, 'import-report');
  db.prepare("UPDATE skill_report_artifact_jobs SET status='processing',lease_owner='fixture-worker' WHERE report_id='import-report'").run();
  try {
    assert.throws(() => store.importConfigBundle(bundle, 'replace'), error => error.statusCode === 409);
    assert.ok(store.getSession(current.id));
  } finally { db.prepare("DELETE FROM skill_report_artifact_jobs WHERE report_id='import-report'").run(); }
  const result = store.importConfigBundle(bundle, 'replace');
  assert.equal(result.mode, 'replace');
  assert.equal(store.getSession(current.id), null);
});

test('configuration replacement protects a terminal background process that has not exited', async t => {
  const current = task('import-residual-runtime'), db = getDatabase();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const logPath = path.join(workspace, 'residual.log'); fs.writeFileSync(logPath, 'evidence');
  const external = store.registerExternalAttempt({ taskId: current.id, pid: child.pid, logPath, workingDirectory: workspace });
  db.prepare("UPDATE external_attempts SET status='succeeded' WHERE id=?").run(external.id);
  db.prepare("UPDATE scheduled_jobs SET status='cancelled' WHERE task_id=?").run(current.id);
  assert.equal(store.getPlatformActivityCounts().externalAttempts, 0);
  assert.throws(() => store.importConfigBundle(bundle, 'replace'), error => error.statusCode === 409);
  assert.ok(store.getSession(current.id));
});

for (const state of ['pending', 'retry', 'processing']) test(`maintenance leaves ${state} artifact jobs and retry counts unchanged`, () => {
  const current = task(`maintenance-${state}`), db = getDatabase(), id = `maintenance-report-${state}`;
  const lease = store.acquirePlatformMaintenance('recovery_checkpoint', `review:${state}`, 60000);
  try {
    pendingReport(current.id, id);
    db.prepare("UPDATE skill_report_artifact_jobs SET status=?,attempt_count=2,lease_expires_at='2000-01-01T00:00:00.000Z' WHERE report_id=?").run(state, id);
    assert.deepEqual(store.claimSkillReportArtifactJobs('review-worker', 1), []);
    const row = db.prepare('SELECT status,attempt_count FROM skill_report_artifact_jobs WHERE report_id=?').get(id);
    assert.deepEqual(row, { status: state, attempt_count: 2 });
  } finally { store.releasePlatformMaintenance(lease.owner); }
  assert.equal(store.claimSkillReportArtifactJobs('review-worker', 1)[0].report_id, id);
  db.prepare('DELETE FROM skill_report_artifact_jobs WHERE report_id=?').run(id);
});

test('an active media cleanup prevents direct archival and artifact job claims', async () => {
  const current = task('cleanup-archive-entry'), db = getDatabase();
  const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `v1-${'a'.repeat(64)}.mp4`), 'fixture media');
  const context = { expectedTaskCreatedAt: current.createdAt }, preview = store.previewTaskMediaCleanup(current.id, context);
  const deletion = store.deleteAllTaskMediaFiles(current.id, preview.token, context);
  try {
    pendingReport(current.id, 'cleanup-archive-report');
    assert.deepEqual(store.claimSkillReportArtifactJobs('review-worker', 1), []);
    await assert.rejects(store.archiveSkillReportArtifacts(current.id, 'cleanup-archive-report'), error => error.statusCode === 409);
    assert.equal(db.prepare('SELECT attempt_count FROM skill_report_artifact_jobs WHERE report_id=?').get('cleanup-archive-report').attempt_count, 0);
  } finally {
    db.prepare('DELETE FROM skill_reports WHERE id=?').run('cleanup-archive-report');
    assert.equal((await deletion).deletedFiles, 1);
  }
});

test('media cleanup rejects new execution and report registrations without partial records', async () => {
  store.saveSkill('review-report', { name: 'Review report', content: '# Review report\n' });
  const current = task('cleanup-registration'), other = task('other-registration'), db = getDatabase();
  store.ensureTaskSkillSnapshot(current.id);
  const directory = path.join(process.env.CODEX_DESK_DATA_DIR, 'sessions', current.id, 'skill-report-artifacts', '.playback-cache');
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < 25; index++) fs.writeFileSync(path.join(directory, `v1-${index.toString(16).padStart(64, '0')}.mp4`), 'fixture media');
  const context = { expectedTaskCreatedAt: current.createdAt }, preview = store.previewTaskMediaCleanup(current.id, context);
  const deletion = store.deleteAllTaskMediaFiles(current.id, preview.token, context);
  const logPath = path.join(workspace, 'new-background.log'); fs.writeFileSync(logPath, 'background evidence');
  const registration = { taskId: current.id, workingDirectory: workspace, logPath, pid: 999999980,
    stepKey: 'normal', runKey: 'initial', runKind: 'initial' };
  const input = { schemaVersion: 2, reportKey: 'cleanup-report', skillId: 'review-report', reportType: 'workflow-progress',
    title: 'Fixture', status: 'succeeded', summary: 'Fixture', observedAt: new Date().toISOString(),
    artifacts: [], metrics: [], primaryExecution: { label: 'Fixture', command: 'echo done', workingDirectory: workspace, status: 'succeeded', exitCode: 0 },
    sections: [{ id: 'result', title: 'Result', kind: 'fields', fields: [{ label: 'Outcome', value: 'done' }] }] };
  try {
    assert.throws(() => store.registerExternalAttempt(registration), error => error.statusCode === 409);
    assert.throws(() => store.publishSkillReport(current.id, input), error => error.statusCode === 409);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM external_attempts WHERE task_id=?').get(current.id).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM task_steps WHERE task_id=?').get(current.id).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM skill_reports WHERE task_id=?').get(current.id).n, 0);
    assert.equal(store.registerExternalAttempt({ ...registration, taskId: other.id, logPath: path.join(workspace, 'other.log') }).status, 'running');
  } finally {
    db.prepare("UPDATE external_attempts SET status='cancelled' WHERE task_id=?").run(current.id);
    const result = await deletion;
    assert.equal(result.deletedFiles, 25); assert.equal(result.failedFiles, 0);
  }
  assert.ok(store.registerExternalAttempt(registration).id);
  assert.equal(store.publishSkillReport(current.id, input).reportKey, input.reportKey);
});
