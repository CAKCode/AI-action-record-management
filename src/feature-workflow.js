'use strict';
const crypto = require('node:crypto');
const { STAGES, text, configuration, analysis, normalizePlan, caseTarget } = require('../public/feature-plan');
const { repositoryNodeid, collectedNodeids } = require('./feature-test-instances');
const fail = (message, statusCode = 409) => { throw Object.assign(new Error(message), { statusCode }); };
const now = () => new Date().toISOString();
const digest = plan => crypto.createHash('sha256').update(JSON.stringify(plan)).digest('hex');
function strings(values, label, maximum = 1000) {
  if (!Array.isArray(values) || values.length > maximum) fail(`Invalid ${label}`, 400);
  return values.map(value => text(value, label, 4000, true));
}
function commit(value, label) {
  const revision = text(value, label, 64, true);
  if (!/^[a-f0-9]{40,64}$/.test(revision)) fail(`Use a full ${label}`, 400);
  return revision;
}
function matchesSource(state, plan) {
  if (JSON.stringify(configuration(plan)) !== JSON.stringify(state.configuration)) fail('The test plan must match the frozen document, version and business');
  const fields = state.workflowVersion === 1 ? ['id', 'title', 'locator'] : ['id', 'title', 'locator', 'description'];
  const identity = requirement => fields.map(field => requirement[field]);
  if (JSON.stringify(plan.requirements.map(identity))
    !== JSON.stringify(state.stages[0].evidence.requirements.map(identity))) fail('Preserve every original requirement and its order in the test plan');
}
function caseEvidence(input, state) {
  const designed = state.stages.find(stage => stage.key === 'case-design').evidence.cases;
  if (!Array.isArray(input.caseResults) || input.caseResults.length !== designed.length) fail('Account for every designed case before completing authoring', 400);
  const planned = new Map(designed.map(item => [item.id, item])), seen = new Set();
  const caseResults = input.caseResults.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Invalid case implementation result', 400);
    const entry = planned.get(item.caseId);
    if (!entry || seen.has(item.caseId)) fail('Use unique Case IDs from the registered design', 400);
    seen.add(item.caseId);
    if (!['implemented', 'reused', 'manual', 'blocked'].includes(item.status)) fail('Invalid case implementation status', 400);
    const automatic = ['implemented', 'reused'].includes(item.status);
    if (automatic && !['reuse', 'extend', 'new'].includes(entry.strategy)) fail('Manual or unclear cases cannot be reported as implemented', 400);
    const nodeids = strings(item.nodeids || [], 'case NodeIDs');
    if (new Set(nodeids).size !== nodeids.length) fail('Collected Case NodeIDs must be unique', 400);
    const target = caseTarget(entry);
    if (automatic && (!nodeids.length || nodeids.some(id => id !== target && !id.startsWith(target + '[')))) fail('Collected NodeIDs must match the designed file, class and function', 400);
    if (!automatic && nodeids.length) fail('Unimplemented cases cannot claim collected NodeIDs', 400);
    return { caseId: item.caseId, status: item.status, nodeids,
      reason: text(item.reason, 'case implementation reason', 4000, !automatic) };
  });
  const nodeids = [...new Set(caseResults.flatMap(item => item.nodeids.map(nodeid => repositoryNodeid(planned.get(item.caseId).collectionRoot || '', nodeid))))];
  const paths = [...new Set(caseResults.filter(item => item.nodeids.length).map(item => planned.get(item.caseId).filePath))];
  const suppliedNodeids = input.nodeids == null ? nodeids : strings(input.nodeids, 'case NodeIDs');
  const suppliedPaths = input.paths == null ? paths : strings(input.paths, 'case paths');
  const rawNodeids = [...new Set(caseResults.flatMap(item => item.nodeids))];
  if (![nodeids, rawNodeids].some(expected => suppliedNodeids.length === expected.length && suppliedNodeids.every(id => expected.includes(id)))) fail('Case totals must come from the designed Case results', 400);
  if (suppliedPaths.length !== paths.length || suppliedPaths.some(file => !paths.includes(file))) fail('Case paths must match the implemented design', 400);
  return { summary: text(input.summary, 'case summary', 4000, true), caseResults, paths, nodeids,
    gaps: strings(input.gaps || [], 'gaps'), validation: text(input.validation, 'authoring checks', 8000, true) };
}

function createFeatureWorkflows(options) {
  const read = (db, taskId) => {
    const row = db.prepare('SELECT * FROM task_feature_workflows WHERE task_id=?').get(taskId);
    return row ? { workflowVersion: 1, ...JSON.parse(row.state_json), revision: row.revision } : {
      workflowVersion: 2, revision: 0, configuration: null, baseline: null, stages: STAGES.map(key => ({ key, status: 'pending' })),
    };
  };
  function task(db, id, context, writing = false) {
    const current = options.task(db, id, context, writing);
    if (current.test_type !== 'feature') fail('This workflow belongs to Feature Tasks', 400);
    return current;
  }
  function write(db, current, state, context, event) {
    const timestamp = now(), revision = state.revision + 1;
    db.prepare(`INSERT INTO task_feature_workflows(task_id,revision,state_json,created_at,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET revision=excluded.revision,state_json=excluded.state_json,updated_at=excluded.updated_at`)
      .run(current.id, revision, JSON.stringify(state), timestamp, timestamp);
    options.audit(db, current.id, event, context);
    return { ...state, revision };
  }
  function mutate(id, context, change) {
    const db = options.database();
    return db.transaction(() => {
      const current = task(db, id, context, true), state = read(db, current.id);
      if (context.expectedRevision != null && state.revision !== context.expectedRevision) fail('Feature workflow changed; refresh before retrying');
      const event = change(state, db, current);
      return event ? write(db, current, state, context, event) : state;
    }).immediate();
  }
  function ordered(state, key) {
    const index = state.stages.findIndex(stage => stage.key === key);
    if (index === -1) fail('Unknown Feature stage', 400);
    if (!state.configuration) fail('Register the submission document, version and business first');
    if (state.stages.slice(0, index).some(stage => stage.status !== 'succeeded')) fail('Complete the preceding Feature stages first');
    return state.stages[index];
  }
  return {
    get(id, context = {}) {
      const db = options.database(), current = task(db, id, context);
      return { ...read(db, current.id), taskCreatedAt: current.created_at };
    },
    async checkDelivery(id, context = {}) {
      const initial = this.get(id, context);
      const stage = ordered(initial, 'delivery');
      if (stage.status !== 'succeeded') await options.deliveryValidation(id, initial);
      const current = this.get(id, { ...context, expectedTaskCreatedAt: initial.taskCreatedAt });
      if (current.revision !== initial.revision) fail('Feature workflow changed; refresh before retrying');
      return current;
    },
    configure(id, input, context = {}) {
      const config = configuration(input);
      return mutate(id, context, state => {
        if (state.configuration && JSON.stringify(state.configuration) === JSON.stringify(config)) return;
        if (state.configuration && state.stages.some(stage => stage.status !== 'pending')) fail('The source, version and branch are frozen once analysis starts');
        state.configuration = config;
        return { kind: 'configured', payload: { branch: config.branch, source: config.source } };
      });
    },
    baseline(id, input, context = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid source baseline', 400);
      const baseline = { repository: text(input.repository, 'repository', 2048, true),
        branch: text(input.branch, 'branch', 220, true), baseBranch: text(input.baseBranch, 'baseBranch', 200, true),
        baseCommit: text(input.baseCommit, 'baseCommit', 64, true) };
      if (!/^[a-f0-9]{40,64}$/.test(baseline.baseCommit) || /:\/\/[^/]*@|[?]/.test(baseline.repository)) fail('Use a repository without credentials and a full base commit', 400);
      return mutate(id, context, state => {
        ordered(state, 'cases');
        if (baseline.branch !== state.configuration.branch) fail('Use the configured temp/version-business branch');
        if (state.baseline && JSON.stringify(state.baseline) !== JSON.stringify(baseline)) fail('The Feature source baseline is immutable');
        if (state.baseline) return;
        state.baseline = baseline;
        return { kind: 'baseline', payload: baseline };
      });
    },
    start(id, key, context = {}) {
      return mutate(id, context, (state, db, current) => {
        const stage = ordered(state, key);
        if (key === 'case-design' && (!current.source_commit || !current.source_manifest_hash)) fail('Freeze the independent source checkout before designing Case names and coverage');
        if (key === 'cases' && !state.baseline) fail('Prepare and register the temporary branch before writing cases');
        if (['running', 'succeeded'].includes(stage.status)) return;
        Object.assign(stage, { status: 'running', startedAt: stage.startedAt || now(), finishedAt: '', error: '' });
        return { kind: 'stage.started', payload: { stage: key } };
      });
    },
    restart(id, key, context = {}) {
      return mutate(id, context, state => {
        if (!['cases', 'review', 'validation'].includes(key)) fail('Only authoring, review or validation can be restarted', 400);
        ordered(state, key);
        if (key === 'cases' && !state.baseline) fail('Prepare and register the temporary branch before writing cases');
        if (state.stages.find(stage => stage.key === 'delivery')?.status === 'succeeded') fail('Completed delivery evidence is immutable');
        const index = state.stages.findIndex(stage => stage.key === key);
        const invalidated = state.stages.slice(index).map(stage => stage.key);
        state.stages.splice(index, state.stages.length - index, ...invalidated.map(stage => ({ key: stage, status: 'pending' })));
        Object.assign(state.stages[index], { status: 'running', startedAt: now() });
        return { kind: 'stage.restarted', payload: { stage: key, invalidated, previousRevision: state.revision } };
      });
    },
    async complete(id, key, input, context = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Stage evidence must be an object', 400);
      const initial = this.get(id, context);
      if (context.expectedRevision != null && initial.revision !== context.expectedRevision) fail('Feature workflow changed; refresh before retrying');
      const previouslyCompleted = ordered(initial, key).status === 'succeeded';
      let evidence;
      if (key === 'analysis') evidence = analysis(input);
      else if (key === 'case-design') {
        const plan = normalizePlan(input);
        if (plan.schemaVersion !== 2) fail('New Feature designs require schemaVersion 2 with named cases', 400);
        matchesSource(initial, plan);
        evidence = { summary: plan.title, planHash: digest(plan), cases: plan.cases, caseCount: plan.cases.length,
          requirementCount: plan.requirements.length, pointCount: plan.requirements.reduce((sum, item) => sum + item.points.length, 0) };
      }
      else if (key === 'test-plan') {
        const reportId = text(input.reportId, 'reportId', 128, true), artifactKey = text(input.artifactKey, 'artifactKey', 128, true);
        const loaded = await options.loadPlan(id, reportId, artifactKey);
        const config = loaded.plan;
        matchesSource(initial, config);
        if (initial.workflowVersion !== 1 && (config.schemaVersion !== 2
          || digest(config) !== initial.stages.find(stage => stage.key === 'case-design').evidence.planHash)) fail('Archive the exact registered Case design before writing cases');
        evidence = { reportId, artifactKey, artifact: loaded.artifact,
          requirementCount: config.requirements.length, pointCount: config.requirements.reduce((sum, item) => sum + item.points.length, 0),
          ...(config.cases ? { caseCount: config.cases.length } : {}) };
      } else if (key === 'cases') {
        evidence = initial.workflowVersion !== 1 ? caseEvidence(input, initial) : { summary: text(input.summary, 'case summary', 4000, true),
          paths: strings(input.paths, 'case paths'), nodeids: strings(input.nodeids, 'nodeids'), gaps: strings(input.gaps || [], 'gaps'),
          validation: text(input.validation, 'validation evidence', 8000, true) };
        if (initial.workflowVersion === 1 && (!evidence.paths.length || !evidence.nodeids.length && !evidence.gaps.length)) fail('Record implemented/reused cases or explicit coverage gaps', 400);
      } else if (key === 'review') {
        if (!Array.isArray(input.reviews) || input.reviews.length !== 2
          || input.reviews[0]?.kind !== 'requirements' || input.reviews[1]?.kind !== 'assertions') fail('Record requirements review first, then assertion and cleanup review', 400);
        evidence = { summary: text(input.summary, 'review summary', 4000, true), reviews: input.reviews.map(review => ({
          kind: review.kind, summary: text(review.summary, 'review findings', 4000, true),
          revision: commit(review.revision, 'review revision'), findings: strings(review.findings || [], 'review findings'),
          corrections: strings(review.corrections || [], 'review corrections'), gaps: strings(review.gaps || [], 'review gaps'),
        })) };
      } else if (key === 'validation') {
        evidence = { summary: text(input.summary, 'validation summary', 4000, true),
          commit: commit(input.commit, 'tested commit'), collection: text(input.collection, 'collection evidence', 8000, true),
          nodeids: strings(input.nodeids || [], 'validated NodeIDs', 10000), reportKeys: strings(input.reportKeys || [], 'test report keys'),
          gaps: strings(input.gaps || [], 'validation gaps') };
        if (!evidence.reportKeys.length && !evidence.gaps.length) fail('Link actual test reports or explain why execution was unavailable', 400);
        const collected = new Set(previouslyCompleted ? initial.stages.find(stage => stage.key === 'cases').evidence.nodeids : collectedNodeids(initial));
        if (new Set(evidence.nodeids).size !== evidence.nodeids.length
          || evidence.nodeids.some(id => !collected.has(id))) fail('Validation NodeIDs must belong to the collected instances of the registered Case design', 400);
        if (new Set(evidence.reportKeys).size !== evidence.reportKeys.length) fail('Test report keys must be unique', 400);
        if (!previouslyCompleted) {
          if (evidence.nodeids.length && !evidence.reportKeys.length) fail('Validated NodeIDs require linked actual test reports', 400);
          if (evidence.nodeids.length < collected.size && !evidence.gaps.length) fail('Record explicit validation gaps for collected instances without results', 400);
        }
      } else if (key === 'delivery') {
        evidence = { branch: text(input.branch, 'branch', 220, true), commit: text(input.commit, 'commit', 64, true),
          remoteCommit: text(input.remoteCommit, 'remoteCommit', 64, true), verifiedAt: text(input.verifiedAt, 'verifiedAt', 64, true),
          status: 'pushed' };
        if (evidence.branch !== initial.configuration.branch || !/^[a-f0-9]{40,64}$/.test(evidence.commit)
          || evidence.commit !== evidence.remoteCommit || !Number.isFinite(Date.parse(evidence.verifiedAt))) fail('Verify the exact temporary branch and remote commit before completing delivery');
      } else fail('Unknown Feature stage', 400);
      const validationSource = key === 'validation' && !previouslyCompleted && evidence.reportKeys.length
        ? options.validationSource(id, evidence.commit) : null;
      const validationScope = key === 'validation' && !previouslyCompleted
        ? await options.validationScope(id, evidence, validationSource) : null;
      if (key === 'delivery' && !previouslyCompleted) Object.assign(evidence, await options.verifyDelivery(id, initial, evidence));
      return mutate(id, { ...context, expectedTaskCreatedAt: initial.taskCreatedAt, expectedRevision: initial.revision }, (state, db) => {
        const stage = ordered(state, key);
        if (key === 'validation') {
          evidence.reports = stage.status === 'succeeded' ? stage.evidence.reports : options.validationReports(db, id, evidence, validationSource, validationScope);
        }
        if (stage.status === 'succeeded') {
          if (key === 'delivery' && ['branch', 'commit', 'remoteCommit'].every(field => stage.evidence[field] === evidence[field])) return;
          if (JSON.stringify(stage.evidence) !== JSON.stringify(evidence)) fail('Completed stage evidence is immutable');
          return;
        }
        if (stage.status !== 'running') fail('Start this Feature stage before completing it');
        Object.assign(stage, { status: 'succeeded', finishedAt: now(), evidence, error: '' });
        return { kind: 'stage.completed', payload: { stage: key, evidence } };
      });
    },
    fail(id, key, error, context = {}) {
      return mutate(id, context, state => {
        const stage = key === 'analysis' && !state.configuration ? state.stages[0] : ordered(state, key);
        if (stage.status === 'succeeded') fail('A completed stage cannot be marked failed');
        Object.assign(stage, { status: 'failed', error: text(error, 'stage error', 4000, true), finishedAt: now() });
        return { kind: 'stage.failed', payload: { stage: key, error: stage.error } };
      });
    },
  };
}
module.exports = { createFeatureWorkflows };
