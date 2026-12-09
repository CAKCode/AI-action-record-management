(function (root, factory) {
  const cards = factory();
  if (typeof module === 'object' && module.exports) module.exports = cards;
  else root.CodexReportCards = cards;
}(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const definitions = [
    { id: 'test', reportType: 'test-result', labels: { zh: '测试结果', en: 'Test result' }, sectionId: 'case-results', sectionLabels: { zh: '用例结果', en: 'Case results' }, columns: ['case', 'outcome', 'detail'] },
    { id: 'deployment', reportType: 'deployment-result', labels: { zh: '部署结果', en: 'Deployment result' }, sectionId: 'targets', sectionLabels: { zh: '部署目标', en: 'Deployment targets' }, columns: ['target', 'component', 'version', 'outcome'] },
    { id: 'deployment-version', reportType: 'deployment-version', labels: { zh: '版本信息', en: 'Version information' }, sectionId: 'version-info', sectionLabels: { zh: '版本信息登记', en: 'Registered versions' }, columns: ['component', 'appVersion', 'version', 'release', 'commit', 'image', 'details', 'status'] },
    { id: 'analysis', reportType: 'failure-analysis', aliases: ['failure-analysis-result'], labels: { zh: '失败分析', en: 'Failure analysis' }, sectionId: 'findings', sectionLabels: { zh: '分析结论与证据', en: 'Findings and evidence' }, columns: ['case', 'classification', 'evidence', 'action'] },
    { id: 'workflow', reportType: 'workflow-progress', aliases: ['workflow-result'], labels: { zh: '流程进度', en: 'Workflow progress' }, sectionId: 'stages', sectionLabels: { zh: '阶段进度', en: 'Stage progress' }, columns: ['stage', 'outcome', 'detail'] },
    { id: 'business', reportType: 'business-result', labels: { zh: '业务结果', en: 'Business result' }, sectionId: 'details', sectionLabels: { zh: '业务详情', en: 'Business details' } },
  ];

  const columnLabels = {
    case: ['用例', 'Case'], outcome: ['结果', 'Outcome'], detail: ['说明', 'Detail'],
    target: ['目标', 'Target'], component: ['组件', 'Component'], appVersion: ['AppVersion', 'AppVersion'], version: ['版本', 'Version'], release: ['Release', 'Release'], commit: ['提交', 'Commit'], image: ['镜像', 'Image'], details: ['部署详情', 'Deployment details'], status: ['状态', 'Status'],
    classification: ['分类', 'Classification'], evidence: ['证据', 'Evidence'], action: ['下一步', 'Next action'],
    stage: ['阶段', 'Stage'], scope: ['统计口径', 'Scope'], total: ['总数', 'Total'],
    passed: ['Pass', 'Pass'], failed: ['Fail', 'Fail'], skipped: ['Skip', 'Skip'],
    error: ['Error', 'Error'], xfailed: ['XFail', 'XFail'], xpassed: ['XPass', 'XPass'], unknown: ['未知', 'Unknown'],
  };
  const metrics = {
    total: ['总数', 'Total', 'neutral'], passed: ['Pass', 'Pass', 'success'], failed: ['Fail', 'Fail', 'danger'],
    skipped: ['Skip', 'Skip', 'neutral'], error: ['Error', 'Error', 'danger'], xfailed: ['XFail', 'XFail', 'neutral'],
    duration: ['耗时', 'Duration', 'neutral'], selected: ['重跑用例', 'Selected cases', 'neutral'],
    recovered: ['重跑恢复', 'Recovered', 'success'], persistent: ['仍需处理', 'Still failing', 'danger'],
    targets: ['目标数', 'Targets', 'neutral'], succeeded: ['成功', 'Succeeded', 'success'],
    analyzed: ['已分析', 'Analyzed', 'neutral'], confirmed: ['确认问题', 'Confirmed issues', 'danger'],
    unresolved: ['待确认', 'Unresolved', 'warning'], completed: ['已完成阶段', 'Completed stages', 'success'],
    stages: ['阶段总数', 'Stages', 'neutral'],
  };
  const metricOrder = {
    test: ['total', 'passed', 'failed', 'skipped', 'error', 'xfailed', 'duration'], 'deployment-version': [],
    deployment: ['targets', 'succeeded', 'failed', 'duration'],
    analysis: ['analyzed', 'confirmed', 'unresolved'], workflow: ['stages', 'completed', 'failed'], business: [],
  };
  const presets = [
    { id: 'rerun', reportType: 'test-result', labels: { zh: '重跑结果', en: 'Rerun results' },
      metrics: ['selected', 'passed', 'failed', 'recovered', 'persistent', 'duration'] },
    { id: 'final-summary', reportType: 'workflow-progress', labels: { zh: '最终汇总', en: 'Final summary' },
      sectionId: 'final-results', columns: ['scope', 'total', 'passed', 'failed', 'skipped', 'error', 'xfailed', 'xpassed', 'unknown'] },
  ];

  function localLabel(values, language) {
    return values?.[language === 'en' ? 1 : 0];
  }

  function cardCatalog() {
    return { templateVersion: 1, schemaVersion: 2,
      cards: definitions.map(card => ({ ...card, metrics: metricOrder[card.id],
        columnLabels: Object.fromEntries((card.columns || []).map(key => [key, columnLabels[key]])) })),
      presets, metricFields: metrics };
  }

  function templateMetrics(data, keys, language) {
    const supplied = new Map(Array.isArray(data.metrics)
      ? data.metrics.map(metric => [metric.key, metric])
      : Object.entries(data.metrics || {}).map(([key, value]) => [key, { value }]));
    if (!supplied.has('error') && supplied.has('errors')) supplied.set('error', supplied.get('errors'));
    supplied.delete('errors');
    return [...new Set([...keys, ...supplied.keys()])].flatMap(key => {
      const input = supplied.get(key);
      if (input?.value == null || input.value === '') return [];
      const standard = metrics[key];
      return [{ key, label: standard ? localLabel(standard, language) : (input.label || key),
        value: input.value, tone: standard?.[2] || input.tone || 'neutral' }];
    });
  }

  function definition(reportType) {
    const type = String(reportType || '').trim().toLowerCase();
    return definitions.find(card => card.reportType === type || card.id === type || card.aliases?.includes(type))
      || definitions[definitions.length - 1];
  }

  function createTemplate(options = {}) {
    const language = options.language === 'en' ? 'en' : 'zh';
    const preset = options.preset ? presets.find(item => item.id === options.preset) : null;
    if (options.preset && !preset) throw new Error(`Unknown report card preset: ${options.preset}`);
    const card = definition(options.type || preset?.reportType);
    if (preset && preset.reportType !== card.reportType) throw new Error(`The ${preset.id} preset uses ${preset.reportType}`);
    const data = options.data || {};
    const requested = String(options.type || card.reportType);
    const normalized = requested.trim().toLowerCase();
    const reportType = [card.id, card.reportType, ...(card.aliases || [])].includes(normalized) ? card.reportType : requested;
    const summary = options.summary || data.summary || (language === 'en' ? 'Fill in the observed business conclusion.' : '待补充本轮真实业务结论。');
    const columns = preset?.columns || card.columns;
    const section = {
      id: preset?.sectionId || card.sectionId, title: preset?.sectionId ? preset.labels[language] : card.sectionLabels[language],
      kind: columns ? 'table' : 'fields', priority: 'primary', defaultExpanded: true,
      ...(columns
        ? { columns: columns.map(key => ({ key, label: localLabel(columnLabels[key], language) || key, format: 'text' })), rows: data.rows || [] }
        : { fields: data.fields || [{ label: language === 'en' ? 'Result' : '结果', value: '' }] }),
    };
    const report = {
      schemaVersion: 2,
      reportKey: options.reportKey || 'business:run',
      skillId: options.skillId || 'business-skill',
      reportType, title: options.title || data.title || preset?.labels[language] || card.labels[language],
      status: options.status || data.status || 'unknown', summary,
      artifacts: ['pending', 'running'].includes(options.status || data.status) ? [] : (data.artifacts || []),
      metrics: templateMetrics(data, preset?.metrics || metricOrder[card.id], language), sections: [section],
    };
    if (preset?.id === 'final-summary') {
      const countsData = data.available === false ? {} : data;
      section.rows = ['cumulative', 'final'].flatMap(scope => {
        if (!countsData[scope]) return [];
        const counts = Object.fromEntries(preset.columns.filter(key => countsData[scope][key] != null).map(key => [key, countsData[scope][key]]));
        return [{ scope: scope === 'cumulative' ? (language === 'en' ? 'Cumulative (including reruns)' : '累计（含重跑）')
          : (language === 'en' ? 'Final (reruns replace earlier results)' : '最终（重跑覆盖）'), ...counts }];
      });
      const countMetrics = ['cumulative', 'final'].flatMap(scope => ['total', 'passed', 'failed'].flatMap(key => {
        const value = countsData[scope]?.[key];
        if (value == null) return [];
        const prefix = scope === 'cumulative' ? (language === 'en' ? 'Cumulative' : '累计') : (language === 'en' ? 'Final' : '最终');
        return [{ key: `${scope}_${key}`, label: `${prefix} ${localLabel(metrics[key], language)}`, value, tone: metrics[key][2] }];
      }));
      report.metrics = [...countMetrics, ...report.metrics.filter(metric => !countMetrics.some(count => count.key === metric.key))];
      if (typeof data.complete === 'boolean') report.sections.push({ id: 'count-source',
        title: language === 'en' ? 'Count provenance' : '统计来源', kind: 'fields', priority: 'supporting', defaultExpanded: false,
        fields: [
          { label: language === 'en' ? 'Complete' : '统计完整', value: data.complete },
          ...(typeof data.available === 'boolean' ? [{ label: language === 'en' ? 'Available' : '统计可用', value: data.available }] : []),
          ...[['reportCount', '已读取报告', 'Reports read'], ['executed', '实际执行（不含 Skip）', 'Executions excluding Skip']]
            .filter(([key]) => data[key] != null).map(([key, zh, en]) => ({ label: language === 'en' ? en : zh, value: data[key] })),
        ] });
    }
    for (const [id, title] of [['context', language === 'en' ? 'Scope and environment' : '范围与环境'],
      ['evidence', language === 'en' ? 'Evidence and details' : '证据与详情']]) {
      if (data[id]?.length) report.sections.push({ id, title, kind: 'fields', priority: 'supporting', defaultExpanded: false, fields: data[id] });
    }
    report.sections.push(...(data.sections || []));
    const executionEvidence = options.externalAttemptId
      ? { externalAttemptId: options.externalAttemptId } : data.executionEvidence;
    if (executionEvidence) report.executionEvidence = { ...executionEvidence };
    if (data.testRoundId) report.testRoundId = data.testRoundId;
    const relatedReports = options.relatedReports || data.relatedReportKeys;
    if (relatedReports) report.relatedReportKeys = Array.isArray(relatedReports)
      ? relatedReports : relatedReports.split(',').map(key => key.trim()).filter(Boolean);
    if (data.observedAt) report.observedAt = data.observedAt;
    if (options.command || data.primaryExecution?.command) report.primaryExecution = {
      ...data.primaryExecution, label: data.primaryExecution?.label || report.title,
      command: options.command || data.primaryExecution.command,
      workingDirectory: options.workingDirectory || data.primaryExecution?.workingDirectory || '', status: report.status,
    };
    return report;
  }

  function combinedStatus(statuses) {
    if (!statuses.length) return 'unknown';
    if (statuses.includes('running')) return 'running';
    if (statuses.includes('pending')) return statuses.every(status => status === 'pending') ? 'pending' : 'running';
    if (statuses.includes('blocked')) return 'blocked';
    if (statuses.every(status => status === 'succeeded')) return 'succeeded';
    if (statuses.every(status => status === 'failed')) return 'failed';
    if (statuses.every(status => status === 'cancelled')) return 'cancelled';
    if (statuses.every(status => status === 'unknown')) return 'unknown';
    return 'partial';
  }

  function reportRoundNumber(report) {
    const explicit = Number(report?.roundNumber);
    if (report?.roundNumber != null && report.roundNumber !== '' && Number.isInteger(explicit) && explicit >= 0) return explicit;
    const values = [report?.runKey, report?.reportKey, report?.title];
    for (const value of values) {
      const match = String(value || '').match(/(?:^|[\s:/_.-])rerun[-_. #]?(\d+)(?=$|[^0-9])/i);
      if (match) return Number(match[1]);
    }
    return null;
  }

  function reportRoundDescriptor(group, isRerun) {
    if (String(group.report?.reportType || '').toLowerCase() !== 'test-result') return null;
    const roundId = String(group.report.testRoundId || '').trim();
    if (!roundId) return null;
    const members = [group.report, ...group.relatedReports];
    const testReports = members.filter(report => String(report?.reportType || '').toLowerCase() === 'test-result'
      && String(report.testRoundId || '').trim() === roundId);
    const rerun = testReports.some(report => isRerun(report));
    const number = testReports.map(reportRoundNumber).find(value => Number.isInteger(value));
    return { key: `test-round:${roundId}`, kind: rerun ? 'rerun' : 'initial', number };
  }

  function reportRoundScore(report) {
    return (Array.isArray(report?.artifactDeclarations) ? report.artifactDeclarations.length : 0) * 100
      + (Array.isArray(report?.metrics) ? report.metrics.length : 0) * 10
      + (Array.isArray(report?.sections) ? report.sections.length : 0);
  }

  function isRoundAggregate(report, reports) {
    if (report.stepRunId || report.executionEvidence?.externalAttemptId) return false;
    if (reports.length === 1) return true;
    const byKey = new Map(reports.map(member => [member.reportKey, member]));
    const covered = new Set([report.reportKey]);
    const pending = [...(report.relatedReportKeys || [])];
    while (pending.length) {
      const key = pending.pop();
      if (covered.has(key)) continue;
      covered.add(key);
      pending.push(...(byKey.get(key)?.relatedReportKeys || []));
    }
    return reports.every(member => member.reportKey && covered.has(member.reportKey));
  }

  function roundPresentationGroup(descriptor, groups, options) {
    const members = [...new Set(groups.flatMap(group => [group.report, ...group.relatedReports]))];
    const testReports = members.filter(report => String(report?.reportType || '').toLowerCase() === 'test-result');
    const statusReports = testReports.length ? testReports : members;
    const representatives = testReports.filter(report => isRoundAggregate(report, testReports));
    const representative = [...representatives].sort((left, right) => (
      reportRoundScore(right) - reportRoundScore(left)
        || Date.parse(right.publishedAt || 0) - Date.parse(left.publishedAt || 0)
    ))[0];
    const aggregate = representative && (testReports.length > 1 || reportRoundScore(representative) > 0) ? representative : null;
    const title = options.roundTitle?.(descriptor)
      || (descriptor.kind === 'initial'
        ? 'Initial results'
        : `${options.rerunTitle || 'Rerun results'}${descriptor.number == null ? '' : ` #${descriptor.number}`}`);
    const summary = aggregate?.summary
      || (descriptor.kind === 'rerun'
        ? options.rerunSummary?.(members.length) || `${members.length} rerun reports`
        : `${members.length} initial reports`);
    const relatedReports = aggregate ? members.filter(report => report !== aggregate) : members;
    return {
      report: {
        ...(aggregate || {}),
        reportKey: `presentation:round:${descriptor.key}`,
        presentationGroup: descriptor.key === 'legacy-reruns' ? 'rerun' : 'round',
        reportType: 'test-result',
        title,
        summary,
        status: combinedStatus(statusReports.map(report => report.status || 'unknown')),
        publishedAt: members.map(report => report.publishedAt).filter(Boolean).sort().at(-1) || '',
        ...(aggregate ? {} : { metrics: [], sections: [], artifacts: [], registeredArtifacts: [], artifactDeclarations: [] }),
      },
      relatedReports,
    };
  }

  function groupReports(reports, options = {}) {
    const latest = new Map();
    for (const report of reports) {
      if (!report.reportKey) continue;
      const previous = latest.get(report.reportKey);
      const revision = Number(report.revision || 0) - Number(previous?.revision || 0);
      if (!previous || revision > 0 || revision === 0
        && (Date.parse(report.publishedAt || '') || 0) > (Date.parse(previous.publishedAt || '') || 0)) {
        latest.set(report.reportKey, report);
      }
    }
    // Timeline callers also supply first revisions. Only current revisions
    // participate in result cards; the caller retains the full event history.
    reports = reports.filter(report => !report.reportKey || latest.get(report.reportKey) === report);
    const rerunKeys = options.rerunKeys || new Set();
    const isRerun = report => rerunKeys.has(report.reportKey || report.id);
    const byKey = new Map(reports.map(report => [report.reportKey, report]));
    const parents = new Map();
    for (const parent of reports) {
      for (const key of parent.relatedReportKeys || []) {
        const child = byKey.get(key);
        if (!child || child === parent || parents.has(child)) continue;
        if (parent.testRoundId && child.testRoundId && parent.testRoundId !== child.testRoundId) continue;
        // A rerun stage stays visible even when a final summary references it.
        if (isRerun(child) && !isRerun(parent)) continue;
        let ancestor = parent;
        while (ancestor && ancestor !== child) ancestor = parents.get(ancestor);
        if (!ancestor) parents.set(child, parent);
      }
    }
    const children = new Map();
    for (const [child, parent] of parents) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(child);
    }
    const descendants = report => (children.get(report) || []).flatMap(child => [child, ...descendants(child)]);
    const groups = reports.filter(report => !parents.has(report))
      .map(report => ({ report, relatedReports: descendants(report) }));
    const roundGroups = new Map();
    const legacyReruns = [];
    const displayGroups = new Map();
    for (const group of groups) {
      const descriptor = reportRoundDescriptor(group, isRerun);
      if (descriptor) {
        if (!roundGroups.has(descriptor.key)) roundGroups.set(descriptor.key, { descriptor, groups: [] });
        roundGroups.get(descriptor.key).groups.push(group);
      } else if (isRerun(group.report)) {
        legacyReruns.push(group);
      }
    }
    for (const { descriptor, groups: roundMembers } of roundGroups.values()) {
      displayGroups.set(descriptor.key, roundPresentationGroup(descriptor, roundMembers, options));
    }
    if (legacyReruns.length > 1) {
      const descriptor = { key: 'legacy-reruns', kind: 'rerun', number: null };
      displayGroups.set(descriptor.key, roundPresentationGroup(descriptor, legacyReruns, options));
    }
    const emitted = new Set();
    return groups.flatMap(group => {
      const descriptor = reportRoundDescriptor(group, isRerun);
      const key = descriptor?.key || (isRerun(group.report) && legacyReruns.length > 1 ? 'legacy-reruns' : '');
      if (!key) return [group];
      if (emitted.has(key)) return [];
      emitted.add(key);
      return displayGroups.has(key) ? [displayGroups.get(key)] : [group];
    });
  }

  return { definitions, definition, presets, cardCatalog, createTemplate, groupReports, combinedStatus };
}));
