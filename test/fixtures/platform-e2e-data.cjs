'use strict';
const fs = require('node:fs');
const path = require('node:path');
const store = require('../../src/store');
const { getDatabase } = require('../../src/database');
const { sessionTargets, stableBridgeSessionId } = require('../../src/bridge-runtime-cleanup');

function createRuntime(taskId) {
  const task = store.getSession(taskId);
  const sessionKey = task?.persistentSessionKey || `single:${taskId}-e2e`;
  if (task && !task.persistentSessionKey) store.updateSession({ ...task, persistentSessionKey: sessionKey, bridgeSessionKey: sessionKey });
  const sourceDir = task ? require('../../src/task-session-workspace').taskAgentDirectory(task) : process.env.CODEX_TASK_WORKSPACE_ROOTS;
  const sessionId = stableBridgeSessionId(sessionKey, sourceDir);
  const targets = sessionTargets(sessionKey, sessionId);
  for (const directory of [targets.workfileDir, targets.skillDir, targets.codexHome, targets.chatfileDir, path.dirname(targets.recordFile)]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(path.join(targets.codexHome, 'evidence.log'), 'E2E retained runtime');
  fs.mkdirSync(path.join(targets.codexHome, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(targets.codexHome, 'sessions/rollout.jsonl'), JSON.stringify({
    type: 'session_meta', payload: { id: `thread-${sessionId}` },
  }) + '\n');
  fs.writeFileSync(targets.recordFile, JSON.stringify({ sessionId, botId: 'codex-task-sessions', botName: 'codex-task-sessions', chatKey: sessionKey,
    workspaceId: `user:codex-task-sessions:${targets.userId}`, workspaceScope: 'user', workspaceMode: 'team',
    cwdDir: targets.workfileDir, skillDir: targets.skillDir, chatfileDir: targets.chatfileDir, workfileDir: targets.workfileDir,
    roomfileDir: null, createdAt: Date.now(), updatedAt: Date.now(), threadId: `thread-${sessionId}` }));
  return { sessionId, targets };
}

async function publishResult(taskId, options = {}) {
  const key = options.key || 'initial';
  const outcomes = options.outcomes || { test_pass: 'Passed', test_fail: 'Failed' };
  const task = store.getSession(taskId);
  const snapshot = store.ensureTaskSkillSnapshot(taskId);
  const workerId = `e2e-seed-${process.pid}`;
  const runtime = getDatabase().transaction(() => {
    store.queueSessionRun(taskId, `E2E publish ${key}`, `${taskId}:${key}:publish`);
    const command = store.claimPendingCommands(workerId, 50).find(value => value.task_id === taskId);
    if (!command || !store.acquireTaskLease(taskId, workerId)) throw new Error('E2E publishing must own its Turn');
    return { ...store.beginSessionTurn({ taskId, commandId: command.id, workerId, input: command.input,
      persistentSessionKey: task.persistentSessionKey || `single:${taskId}-e2e`, skillSnapshotId: snapshot.id, createInitialAttempt: true }), command };
  }).immediate();
  const directory = task.workspaceMode === 'session-clone'
    ? path.join(task.sessionRoot, 'task', key) : path.join(task.workingDir, 'task', taskId, key);
  fs.mkdirSync(path.join(directory, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'videos'), { recursive: true });
  const htmlPath = path.join(directory, 'result.html');
  const mediaPath = path.join(directory, 'videos/video.mp4');
  const logPath = path.join(directory, 'logs/case.html');
  fs.writeFileSync(mediaPath, '0123456789-e2e-video');
  fs.writeFileSync(logPath, '<!doctype html><pre>E2E case log retained</pre>');
  const tests = Object.fromEntries(Object.entries(outcomes).map(([nodeid, result]) => [nodeid, [{ result }]]));
  fs.writeFileSync(htmlPath, `<!doctype html><html><body><h1>E2E pytest report</h1><video src="videos/video.mp4"></video><a href="logs/case.html">Case log</a><div data-jsonblob="${JSON.stringify({ tests }).replace(/"/g, '&quot;')}"></div></body></html>`);
  const base = path.join(directory, 'pytest');
  const command = `python3 -m pytest tests --html ${htmlPath}`;
  const failed = Object.values(outcomes).some(value => ['Failed', 'Error'].includes(value));
  for (const [extension, content] of Object.entries({ log: 'E2E pytest execution log', cmd: command, state: 'finished', meta: JSON.stringify({ work_dir: directory }), done: failed ? '1' : '0' })) {
    fs.writeFileSync(`${base}.${extension}`, content);
  }
  const round = options.stepRunId ? null : store.planTaskTestRound(taskId, {
    key, kind: 'initial', groups: [{ key: 'normal', label: 'E2E normal', targetCount: Object.keys(outcomes).length }],
  });
  const archiveOwner = `e2e-seed-${process.pid}`;
  const external = store.registerExternalAttempt({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId,
    label: `E2E ${key}`, stepRunId: options.stepRunId || round.groups[0].id,
    pid: 999999985, workingDirectory: directory, logPath: `${base}.log`, artifacts: [{ key: 'html', kind: 'pytest-html', path: htmlPath }] });
  store.reconcileExternalAttempts(taskId);
  const report = store.publishSkillReport(taskId, { schemaVersion: 2, reportKey: `${taskId}:${key}`, skillId: 'e2e-test',
    reportType: 'test-result', title: options.title || `E2E report ${key}`, status: failed ? 'failed' : 'succeeded', summary: options.text || 'E2E business result',
    executionEvidence: { externalAttemptId: external.id },
    primaryExecution: { label: `E2E ${key}`, command, workingDirectory: directory, status: failed ? 'failed' : 'succeeded', exitCode: failed ? 1 : 0 },
    artifacts: [{ key: 'html', kind: 'pytest-html', path: htmlPath }],
    metrics: [{ key: 'total', label: 'Total', value: Object.keys(outcomes).length }, ...['Passed', 'Failed', 'Error', 'Skipped'].map(result => ({ key: result.toLowerCase(), label: result, value: Object.values(outcomes).filter(value => value === result).length }))],
    sections: [{ id: 'result', title: 'E2E business evidence', kind: 'fields', fields: [{ label: 'Result', value: options.text || 'E2E result text' }] }],
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId, artifactJobOwner: archiveOwner });
  const archived = await store.archiveSkillReportArtifacts(taskId, report.id, { jobOwner: archiveOwner });
  for (const job of store.claimExternalAttemptArchives(archiveOwner, 10, { taskId })) {
    await store.processExternalAttemptArchive(job.id, archiveOwner);
  }
  store.finalizeSessionTurn({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId, commandId: runtime.command.id,
    workerId, exitCode: failed ? 1 : 0, summary: 'E2E result published', finalStatus: 'waiting_review', retryCount: 0 });
  return { report: archived, externalId: external.id, htmlPath, mediaPath, logPath, roundId: round?.id };
}

function freezeSource(taskId) {
  const task = store.getSession(taskId);
  fs.mkdirSync(task.sourceRoot, { recursive: true });
  const { execFileSync } = require('node:child_process');
  const git = (...args) => execFileSync('git', ['-C', task.sourceRoot, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(task.sourceRoot, 'case.py'), 'def test_case(): pass\n');
  git('add', 'case.py');
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', 'commit', '-qm', 'E2E frozen source');
  const commit = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(task.sessionRoot, 'source-manifest.json'), JSON.stringify({
    schema_version: 1, task_id: taskId, source_root: task.sourceRoot, commit,
  }));
  return store.updateTaskSourceMetadata(taskId, {});
}

module.exports = { createRuntime, publishResult, freezeSource };
