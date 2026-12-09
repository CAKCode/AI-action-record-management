(function (root, factory) {
  const model = factory();
  if (typeof module === 'object' && module.exports) module.exports = model;
  else root.CodexFeaturePlan = model;
}(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const MAX_PLAN_BYTES = 2 * 1024 * 1024;
  const LEGACY_STAGES = ['analysis', 'test-plan', 'cases', 'delivery'];
  const STAGES = ['analysis', 'case-design', 'test-plan', 'cases', 'review', 'validation', 'delivery'];
  const STRATEGIES = ['reuse', 'extend', 'new', 'manual', 'unclear'];
  const fail = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  function text(value, label, maximum = 4000, required = false) {
    if (value == null && !required) return '';
    if (typeof value !== 'string' || value.length > maximum || required && !value.trim()
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail(`Invalid ${label}`);
    return value.trim();
  }
  function list(value, label, maximum, required = false) {
    if (!Array.isArray(value) || value.length > maximum || required && !value.length) fail(`Invalid ${label}`);
    return value;
  }
  function record(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`Invalid ${label}`);
    return value;
  }
  function strings(value, label, required = false, maximum = 50) {
    return list(value || [], label, maximum, required).map(item => text(item, label, 4000, true));
  }
  function caseTarget(value) {
    const file = value.collectionRoot ? value.filePath.slice(value.collectionRoot.length + 1) : value.filePath;
    return [file, value.className, value.functionName].filter(Boolean).join('::');
  }
  function plannedCases(values, pointIds) {
    const ids = new Set(), targets = new Set(), covered = new Set();
    let links = 0;
    const cases = list(values, 'cases', 1000, true).map(value => {
      record(value, 'case');
      const id = text(value.id, 'case.id', 100, true);
      if (ids.has(id)) fail('Case IDs must be unique');
      ids.add(id);
      if (!STRATEGIES.includes(value.strategy)) fail('Invalid case strategy');
      const automatic = ['reuse', 'extend', 'new'].includes(value.strategy);
      const functionName = text(value.functionName, 'case.functionName', 200, automatic);
      const filePath = text(value.filePath, 'case.filePath', 1000, automatic);
      const collectionRoot = text(value.collectionRoot, 'case.collectionRoot', 1000);
      const className = text(value.className, 'case.className', 200);
      if (functionName && !/^test_[A-Za-z0-9_]+$/.test(functionName)) fail('Use a pytest test_ function name');
      if (className && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(className)) fail('Invalid case class name');
      if (filePath && (!/^[A-Za-z0-9_./-]+\.py$/.test(filePath) || filePath.startsWith('/')
        || filePath.split('/').some(part => !part || part === '.' || part === '..'))) fail('Use a relative Python case file path');
      if (collectionRoot && (!/^[A-Za-z0-9_./-]+$/.test(collectionRoot) || collectionRoot.startsWith('/')
        || collectionRoot.split('/').some(part => !part || part === '.' || part === '..')
        || !filePath.startsWith(collectionRoot + '/'))) fail('The collection root must be a relative parent directory of the case file');
      if (functionName && filePath) {
        const target = [filePath, className, functionName].filter(Boolean).join('::');
        if (targets.has(target)) fail('Keep parameter instances in one planned case, not duplicate function targets');
        targets.add(target);
      }
      const references = strings(value.pointIds, 'case.pointIds', true, 100);
      if (new Set(references).size !== references.length || references.some(id => !pointIds.has(id))) fail('Cases must reference existing, unique test point IDs');
      links += references.length;
      if (links > 5000) fail('A plan supports at most 5000 case-to-point links');
      references.forEach(id => covered.add(id));
      const existingNodeids = strings(value.existingNodeids, 'case.existingNodeids');
      if (value.strategy === 'reuse' && !existingNodeids.length) fail('Reused cases need actual existing NodeIDs');
      const target = caseTarget({ filePath, collectionRoot, className, functionName });
      if (automatic && existingNodeids.some(nodeid => nodeid !== target && !nodeid.startsWith(target + '['))) fail('Existing NodeIDs must match the planned file, class and function');
      return { id, title: text(value.title, 'case.title', 300, true), functionName, filePath, collectionRoot, className,
        strategy: value.strategy, pointIds: references,
        preconditions: text(value.preconditions, 'case.preconditions', 4000, true),
        inputs: text(value.inputs, 'case.inputs', 4000, true),
        parameters: text(value.parameters, 'case.parameters'),
        steps: strings(value.steps, 'case.steps', true), expected: strings(value.expected, 'case.expected', true),
        cleanup: text(value.cleanup, 'case.cleanup', 4000, true), existingNodeids,
        gapReason: text(value.gapReason, 'case.gapReason', 4000, !automatic) };
    });
    if ([...pointIds].some(id => !covered.has(id))) fail('Every test point needs an automatic, manual or explicitly unclear case');
    return cases;
  }
  function branchName(version, business) {
    const segment = (value, label) => {
      const result = text(value, label, 100, true);
      if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(result) || result.includes('..')
        || result.endsWith('.') || result.endsWith('.lock')) fail(`Invalid ${label} for a Git branch`);
      return result;
    };
    return `temp/${segment(version, 'version')}-${segment(business, 'business')}`;
  }
  function source(value) {
    record(value, 'source');
    const location = text(value.location, 'source.location', 2048, true);
    if (/^https?:\/\//i.test(location)) {
      const url = new URL(location);
      if (url.username || url.password || [...url.searchParams.keys()].some(key => /token|password|secret|cookie/i.test(key))) fail('Source URL must not contain credentials');
    } else if (!location.startsWith('/') || location.startsWith('//')) fail('Source must be an HTTP(S) document or an absolute file path');
    const revision = text(Number.isSafeInteger(value.revision) && value.revision > 0 ? String(value.revision) : value.revision, 'source.revision', 200);
    const sha256 = text(value.sha256, 'source.sha256', 64);
    if (sha256 && !/^[a-f0-9]{64}$/i.test(sha256)) fail('Invalid source.sha256');
    if (!revision && !sha256) fail('Record the document revision or SHA-256 before analysis');
    return { location, title: text(value.title, 'source.title', 300, true), revision, sha256 };
  }
  function configuration(value) {
    record(value, 'Feature workflow configuration');
    const version = text(value.version, 'version', 100, true), business = text(value.business, 'business', 100, true);
    return { version, business, branch: branchName(version, business), source: source(value.source) };
  }
  function analysis(value) {
    record(value, 'analysis');
    const ids = new Set();
    const requirements = list(value.requirements, 'requirements', 200, true).map(item => {
      record(item, 'requirement');
      const id = text(item.id, 'requirement.id', 100, true);
      if (ids.has(id)) fail('Requirement IDs must be unique');
      ids.add(id);
      return { id, title: text(item.title, 'requirement.title', 300, true),
        locator: text(item.locator, 'requirement.locator', 1000, true),
        description: text(item.description, 'requirement.description', 4000, true) };
    });
    return { summary: text(value.summary, 'analysis.summary', 4000, true), requirements };
  }
  function normalizePlan(value) {
    record(value, 'test plan');
    if (![1, 2].includes(value.schemaVersion)) fail('test plan schemaVersion must be 1 or 2');
    if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_PLAN_BYTES) fail('Test plan exceeds 2 MiB');
    const config = configuration(value), requirements = analysis({ summary: value.title, requirements: value.requirements }).requirements;
    const pointIds = new Set();
    const kinds = ['normal', 'boundary', 'error', 'state', 'compatibility', 'performance', 'manual'];
    const normalized = { schemaVersion: value.schemaVersion, title: text(value.title, 'title', 300, true), ...config,
      requirements: requirements.map((requirement, index) => ({ ...requirement,
        points: list(value.requirements[index].points, 'test points', 100, true).map(point => {
          record(point, 'test point');
          const id = text(point.id, 'point.id', 100, true);
          if (pointIds.has(id) || pointIds.size >= 1000) fail('Test point IDs must be unique, with at most 1000 points');
          pointIds.add(id);
          if (!kinds.includes(point.kind) || !STRATEGIES.includes(point.coverage)
            || !['P0', 'P1', 'P2', 'P3'].includes(point.priority)) fail('Invalid test point kind, coverage or priority');
          return { id, title: text(point.title, 'point.title', 300, true), kind: point.kind, priority: point.priority,
            coverage: point.coverage, preconditions: text(point.preconditions, 'point.preconditions'),
            inputs: text(point.inputs, 'point.inputs'), steps: strings(point.steps, 'steps', true),
            expected: strings(point.expected, 'expected', true), existingCases: strings(point.existingCases, 'existingCases') };
        }),
      })) };
    if (value.schemaVersion === 2) normalized.cases = plannedCases(value.cases, pointIds);
    return normalized;
  }
  return { MAX_PLAN_BYTES, STAGES, LEGACY_STAGES, text, configuration, analysis, normalizePlan, branchName, caseTarget };
}));
