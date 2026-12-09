'use strict';
const fs = require('node:fs');
const path = require('node:path');
function plan() {
  return { schemaVersion: 1, title: '示例版本测试点', version: '3.19.1', business: 'cloud-recording',
    source: { location: 'https://example.invalid/submission/1', title: '示例提测文档', revision: '7', sha256: '' },
    requirements: [{ id: 'F1', title: '配置更新', locator: 'Feature 1 / 配置更新', description: '更新配置后查询到新值。',
      points: [{ id: 'P1', title: '更新后查询新配置', kind: 'normal', priority: 'P1', coverage: 'extend',
        preconditions: '任务已创建', inputs: '新配置值', steps: ['更新配置', '查询任务配置'],
        expected: ['查询结果与本次输入一致'], existingCases: ['test_config.py::test_update'] },
      { id: 'P2', title: '非法输入保持原配置', kind: 'error', priority: 'P1', coverage: 'new',
        preconditions: '任务已有有效配置', inputs: '非法配置值', steps: ['提交非法配置', '再次查询任务'],
        expected: ['更新被拒绝', '原配置不变'], existingCases: [] }] }] };
}
function casePlan() {
  const value = plan();
  return { ...value, schemaVersion: 2, cases: value.requirements[0].points.map((point, index) => ({
    id: 'C' + (index + 1), title: point.title, filePath: 'test_config.py', className: '',
    functionName: index ? 'test_update_reject' : 'test_update', strategy: index ? 'new' : 'extend',
    pointIds: [point.id], preconditions: point.preconditions, inputs: point.inputs, parameters: '',
    steps: point.steps, expected: point.expected, cleanup: '由现有任务fixture回收本例资源',
    existingNodeids: point.existingCases, gapReason: '',
  })) };
}
function legacyWorkflow(taskId) {
  const { getDatabase } = require('../../src/database');
  const { LEGACY_STAGES } = require('../../public/feature-plan');
  const timestamp = new Date().toISOString();
  getDatabase().prepare(`INSERT INTO task_feature_workflows(task_id,revision,state_json,created_at,updated_at)
    VALUES (?,0,?,?,?)`).run(taskId, JSON.stringify({
    configuration: null, baseline: null, stages: LEGACY_STAGES.map(key => ({ key, status: 'pending' })),
  }), timestamp, timestamp);
}
async function archivePlan(taskId, project, input = plan()) {
  const store = require('../../src/store');
  const { getDatabase } = require('../../src/database');
  store.saveSkill('feature-writing', { name: 'Feature writing', content: '---\nname: feature-writing\ndescription: Isolated Feature fixture\n---\n# Feature fixture\n' });
  const snapshot = store.ensureTaskSkillSnapshot(taskId), workerId = taskId + '-worker';
  const runtime = getDatabase().transaction(() => {
    store.queueSessionRun(taskId, 'Generate a test plan', taskId + '-plan-run');
    const command = store.claimPendingCommands(workerId, 50).find(value => value.task_id === taskId);
    if (!command || !store.acquireTaskLease(taskId, workerId)) throw new Error('Fixture must own its Task Turn');
    return { ...store.beginSessionTurn({ taskId, commandId: command.id, workerId, input: command.input,
      persistentSessionKey: 'single:' + taskId, skillSnapshotId: snapshot.id, createInitialAttempt: true }), command };
  }).immediate();
  const command = runtime.command;
  const source = path.join(project, taskId + '-test-plan.json');
  fs.writeFileSync(source, JSON.stringify(input), { mode: 0o600 });
  const execution = store.recordCommandExecution({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId,
    configuredWorkingDirectory: project, event: { type: 'item.completed', item: { id: taskId + '-plan-command', type: 'command_execution',
      command: 'node generate-plan.js', cwd: project, status: 'completed', exit_code: 0 } } });
  const archiveOwner = `feature-plan-fixture-${process.pid}`;
  const published = store.publishSkillReport(taskId, { schemaVersion: 2, reportKey: 'feature:test-plan',
    skillId: 'feature-writing', reportType: 'business-result', title: '测试点导图', status: 'succeeded', summary: '测试点文件已生成。',
    executionEvidence: { commandExecutionId: execution.id }, artifacts: [{ key: 'test-plan', kind: 'feature-test-plan', path: source }],
    metrics: [], sections: [{ id: 'source', title: '需求来源', kind: 'fields', fields: [{ label: '来源', value: input.source.location }] }],
  }, { turnId: runtime.turn.id, attemptId: runtime.attemptId, artifactJobOwner: archiveOwner });
  let report;
  try { report = await store.archiveSkillReportArtifacts(taskId, published.id, { jobOwner: archiveOwner }); }
  finally {
    store.finalizeSessionTurn({ taskId, turnId: runtime.turn.id, attemptId: runtime.attemptId, commandId: command.id,
      workerId, exitCode: 0, summary: 'Plan fixture finished', finalStatus: 'waiting_review', retryCount: 0 });
  }
  return { report, source, context: { turnId: runtime.turn.id, attemptId: runtime.attemptId }, snapshotPath: snapshot.path };
}
module.exports = { plan, casePlan, legacyWorkflow, archivePlan };
