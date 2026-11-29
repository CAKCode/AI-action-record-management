'use strict';

// The listener supplies the authenticated Turn context through its own environment.
const fs = require('node:fs');
const path = require('node:path');
const { pathContains } = require('../../src/workspaces');
const { getDatabase } = require('../../src/database');
const store = require('../../src/store');

async function dispatch({ operation, data }) {
  const { CODEX_TASK_ID: taskId, CODEX_TASK_TURN_ID: turnId, CODEX_TASK_ATTEMPT_ID: attemptId,
    WECOM_BRIDGE_CHAT_KEY: key, CODEX_POD_IDENTITY: podRuntime } = process.env;
  const db = getDatabase();
  const active = db.prepare(`SELECT 1 FROM attempts a JOIN tasks t ON t.id=a.task_id
    WHERE a.id=? AND a.task_id=? AND a.turn_id=? AND a.status='running'
    AND t.persistent_session_key=? AND t.cancel_requested=0`).get(attemptId, taskId, turnId, key);
  if (!active) throw new Error('The Pod no longer owns an active Attempt');
  const context = { taskId, turnId, attemptId };
  const roots = [process.env.CODEX_POD_WORKSPACE, process.cwd(), process.env.TMPDIR];
  function checkPath(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value) ||
        !roots.some(root => root && pathContains(root, path.resolve(value)))) {
      throw new Error('Evidence must be in a directory mounted for this Session');
    }
  }
  switch (operation) {
    case 'list-test-rounds':
      return require('../../src/test-rounds').listTestRounds(db, taskId);
    case 'plan-test-round':
      return store.planTaskTestRound(taskId, data, { turnId, attemptId });
    case 'start': {
      const invocation = store.startSkillInvocation({ ...data, ...context });
      if (data.skillIds.includes('codex-task-platform-api')) {
        invocation.apiToken = require('../../src/task-api-auth').podApiToken(invocation.id);
      }
      return invocation;
    }
    case 'finish':
      if (!db.prepare('SELECT 1 FROM skill_invocations WHERE id=? AND attempt_id=?').get(data.id, attemptId)) {
        throw new Error('Skill invocation does not belong to this Attempt');
      }
      return store.finishSkillInvocation(data.id, { exitCode: data.exitCode, signal: data.signal });
    case 'register':
      checkPath(data.workingDirectory);
      for (const name of ['logPath', 'donePath', 'statePath', 'metaPath']) {
        if (data[name]) checkPath(path.resolve(data.workingDirectory, data[name]));
      }
      for (const artifact of data.artifacts || []) checkPath(artifact.path);
      {
        const pid = Number(data.pid);
        if (!Number.isInteger(pid) || pid < 2) throw new Error('Invalid Pod process identity');
        const identity = await require('../../src/pod-runtime').processRequest(podRuntime, 'inspect', { pid });
        return store.registerExternalAttempt({ ...data, ...context }, { podRuntime, identity });
      }
    case 'publish': {
      for (const artifact of data.artifacts || []) checkPath(artifact.path);
      const owner = 'pod-report:' + require('node:crypto').randomUUID();
      const published = store.publishSkillReport(taskId, data, { ...context, artifactJobOwner: owner });
      if (published.idempotent || !published.artifactDeclarations.length || published.artifacts.length) return published;
      const result = await store.processSkillReportArtifactJob(published.id, owner);
      if (!result.ok) throw new Error(result.error);
      return { ...result.report, idempotent: false };
    }
    default:
      throw new Error('Unknown Pod Skill operation');
  }
}
dispatch(JSON.parse(fs.readFileSync(0, 'utf8'))).then(result => process.stdout.write(JSON.stringify(result)))
  .catch(error => { process.stderr.write(error.message); process.exitCode = 1; });
