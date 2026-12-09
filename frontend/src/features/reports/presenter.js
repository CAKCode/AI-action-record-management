// Business report formatting retained from the established workbench.
// This module only formats escaped HTML; React owns navigation, data and actions.
import cards from '../../../../public/report-cards.js';

export function createReportPresenter(context) {
const state = { lang: context.locale || 'zh', currentTaskId: context.taskId || '', currentExecutions: context.executions || [] };
const tr = key => context.translate(key);
const trf = (key, values = {}) => tr(key).replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => String(values[name] ?? ''));
const dateTimeFormatters = new Map();

const EXTERNAL_ATTEMPT_TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'lost', 'cancelled']);

const TERMINAL_BACKGROUND_SCHEDULE_MESSAGE = 'Background execution reached a terminal state';

const ACTIVE_STATUSES = ['queued', 'running', 'recovering', 'stopping', 'waiting_scheduled'];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  const locale = state.lang === 'zh' ? 'zh-CN' : 'en-US';
  if (!dateTimeFormatters.has(locale)) {
    dateTimeFormatters.set(locale, new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }));
  }
  return dateTimeFormatters.get(locale).format(date);
}

function formatTimelineTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  const locale = state.lang === 'zh' ? 'zh-CN' : 'en-US';
  const key = `timeline:${locale}`;
  if (!dateTimeFormatters.has(key)) {
    dateTimeFormatters.set(key, new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }));
  }
  return dateTimeFormatters.get(key).format(date);
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value || 0));
  if (!Number.isFinite(bytes) || bytes === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const amount = bytes / (1024 ** index);
  const locale = state.lang === 'zh' ? 'zh-CN' : 'en-US';
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: index === 0 ? 0 : 1 }).format(amount)} ${units[index]}`;
}

function statusLabel(task) {
  if (task.enabled === false && !isActiveTask(task)) return tr('disabled');
  if (task.recoveryState === 'recoverable' && task.status !== 'running') return tr('recoverable');
  return tr(task.status || 'idle');
}

function statusClass(task) {
  if (task.enabled === false && !isActiveTask(task)) return 'disabled';
  return task.recoveryState === 'recoverable' && task.status !== 'running' ? 'recoverable' : (task.status || 'idle');
}

function isActiveTask(task) {
  return ACTIVE_STATUSES.includes(task?.status);
}

function eventMetadata(event) {
  const parts = [];
  if (event.actor) parts.push(`${tr('actor')}: ${event.actor}`);
  if (event.requestId) parts.push(`${tr('requestId')}: ${event.requestId}`);
  if (event.sessionId) parts.push(`${tr('task')}: ${event.sessionId}`);
  else if (event.scope) parts.push(event.scope);
  return parts.join(' · ');
}

function eventList(events, emptyKey = 'noAudit') {
  if (!events.length) return `<div class="empty-state">${escapeHtml(tr(emptyKey))}</div>`;
  return events.map((event) => `
    <article class="event-item ${escapeHtml(event.level || 'info')}">
      <div class="event-rail"><span></span></div>
      <div class="event-content">
        <div class="event-top"><code>${escapeHtml(event.kind || 'event')}</code><time>${escapeHtml(formatTime(event.ts))}</time></div>
        <p>${escapeHtml(event.message || '-')}</p>
        ${commandExecutionDetail(event)}
        <div class="event-meta">${escapeHtml(eventMetadata(event))}</div>
        ${event.payload ? `<details><summary>${escapeHtml(tr('payload'))}</summary><pre>${escapeHtml(JSON.stringify(event.payload, null, 2))}</pre></details>` : ''}
      </div>
    </article>`).join('');
}

function commandExecutionDetail(event) {
  const item = event?.payload?.event?.item;
  if (!item || item.type !== 'command_execution') return '';
  const output = item.aggregated_output ?? item.output ?? item.stdout ?? '';
  return `<div class="command-audit">
    <span>${escapeHtml(tr('fullCommand'))}</span>
    <pre>${escapeHtml(item.command || '')}</pre>
    <span>${escapeHtml(tr('commandOutput'))}</span>
    <pre>${escapeHtml(output || '-')}</pre>
  </div>`;
}

function worklogEventList(events) {
  const finalReplies = new Map();
  events.forEach((event) => {
    if (event.kind === 'session.turn.result' && event.turnId) {
      finalReplies.set(event.turnId, String(event.message || ''));
    }
  });
  const visibleEvents = events.filter((event, index) => {
    const item = event?.payload?.event?.item;
    if (item?.type === 'command_execution') return false;
    if (item?.type === 'agent_message' && event.turnId
      && finalReplies.get(event.turnId) === String(event.message || '')) return false;
    const previous = events[index - 1];
    if (event.kind === 'runtime.turn.failed'
      && previous?.kind === 'runtime.error'
      && previous.turnId === event.turnId
      && String(previous.message || '') === String(event.message || '')) return false;
    return true;
  }).map((event) => {
    const item = event?.payload?.event?.item;
    const payloadRepeatsMessage = item?.type === 'agent_message'
      || ['runtime.error', 'runtime.turn.failed'].includes(event.kind)
      || (event.kind === 'session.turn.result'
        && String(event.payload?.result || '') === String(event.message || ''));
    return payloadRepeatsMessage ? { ...event, payload: null } : event;
  });
  return eventList(visibleEvents, 'noWorklog');
}

function reportStatusPresentation(status) {
  const values = {
    pending: ['reportStatusPending', 'neutral'],
    running: ['reportStatusRunning', 'info'],
    succeeded: ['reportStatusSucceeded', 'success'],
    failed: ['reportStatusFailed', 'danger'],
    partial: ['reportStatusPartial', 'warning'],
    blocked: ['reportStatusBlocked', 'warning'],
    cancelled: ['reportStatusCancelled', 'neutral'],
    unknown: ['reportStatusUnknown', 'neutral'],
  };
  const [label, tone] = values[status] || values.unknown;
  return { label: tr(label), tone };
}

function reportDisplayValue(value, format = 'text') {
  if (value == null || value === '') return '-';
  if (format === 'datetime') return formatTime(value);
  if (format === 'bytes') return formatBytes(value);
  return String(value);
}

function reportValueHtml(value, format = 'text', tone = 'neutral') {
  const display = escapeHtml(reportDisplayValue(value, format));
  return ['code', 'url'].includes(format)
    ? `<code class="report-value tone-${escapeHtml(tone)}">${display}</code>`
    : `<span class="report-value tone-${escapeHtml(tone)}">${display}</span>`;
}

function executionCommandDetails(command, preClass = 'business-command', key = '') {
  const identity = key ? ` data-detail-key="command:${escapeHtml(key)}"` : '';
  return `<details class="command-details"${identity}><summary>${escapeHtml(tr('actualCommand'))}</summary><pre class="${escapeHtml(preClass)}"><span aria-hidden="true">$</span> ${escapeHtml(command || '')}</pre></details>`;
}

function skillReportSection(section) {
  const description = section.description
    ? `<p class="report-section-description">${escapeHtml(section.description)}</p>`
    : '';
  let content = '';
  if (section.kind === 'fields') {
    content = `<dl class="report-fields">${(section.fields || []).map((field) => `
      <div><dt>${escapeHtml(field.label)}</dt><dd>${reportValueHtml(field.value, field.format, field.tone)}</dd></div>`).join('')}</dl>`;
  } else if (section.kind === 'list') {
    content = `<ul class="report-list">${(section.items || []).map((item) => `
      <li class="tone-${escapeHtml(item.tone || 'neutral')}">${item.label ? `<strong>${escapeHtml(item.label)}</strong>` : ''}<span>${escapeHtml(reportDisplayValue(item.value))}</span></li>`).join('')}</ul>`;
  } else if (section.kind === 'table') {
    content = `<div class="report-table-scroll"><table class="report-table"><thead><tr>${(section.columns || []).map((column) => `<th>${escapeHtml(column.label)}</th>`).join('')}</tr></thead><tbody>${(section.rows || []).map((row) => `<tr>${(section.columns || []).map((column) => `<td>${reportValueHtml(row[column.key], column.format)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  } else {
    content = `<pre class="report-json">${escapeHtml(JSON.stringify(section.data, null, 2))}</pre>`;
  }
  const expanded = section.defaultExpanded === true
    && section.sensitivity !== 'sensitive'
    && section.kind !== 'json'
    && !/(?:^|[-_\s])(?:command|execution)(?:$|[-_\s])|执行命令|实际执行.*命令/i.test(`${section.id || ''} ${section.title || ''}`);
  return `<details class="report-section priority-${escapeHtml(section.priority || 'supporting')} sensitivity-${escapeHtml(section.sensitivity || 'normal')}"${expanded ? ' open' : ''}>
    <summary><span>${escapeHtml(section.title)}</span><code>${escapeHtml(section.kind || 'fields')}</code></summary>
    <div class="report-section-body">${description}${content}</div>
  </details>`;
}

function reportArtifactNameFromPath(value) {
  const pathParts = String(value || '').split(/[\\/]/).filter(Boolean);
  const fileName = pathParts.at(-1) || '';
  if (/^result\.html?$/i.test(fileName) && pathParts.length >= 3 && pathParts.at(-2) === 'report') {
    return `${pathParts.at(-3)}.html`;
  }
  return fileName;
}

function reportArtifactDisplayName(artifact, declarations, fallbackLabel) {
  const fileName = String(artifact?.fileName || '').trim() || tr(fallbackLabel);
  const displayFileName = String(artifact?.displayFileName || '').trim();
  if (displayFileName) return displayFileName;
  const artifactKey = String(artifact?.key || '').trim();
  if (artifact?.kind !== 'pytest-html' || !/^result\.html?$/i.test(fileName)) return fileName;
  const declaration = (declarations || []).find((candidate) => (
    candidate?.kind === artifact.kind && String(candidate.key || '') === artifactKey
      && (!artifact.reportKey || candidate.reportKey === artifact.reportKey)
  ));
  return reportArtifactNameFromPath(declaration?.path) || (artifactKey ? `${artifactKey}.html` : fileName);
}

function reportArtifactIdentity(artifact) {
  return `${artifact.reportKey || ''}\0${artifact.kind}\0${artifact.key || artifact.fileName || artifact.id || ''}`;
}

function reportArtifactViewerUrl(artifactUrl, displayName) {
  if (/\.json$/i.test(displayName)) return `/#/test-plan?artifact=${encodeURIComponent(artifactUrl)}`;
  const parameters = new URLSearchParams({ artifact: artifactUrl, title: displayName });
  return `/report-viewer.html?${parameters}`;
}

function reportFilenameCopyButton(displayName) {
  return `<button type="button" class="report-artifact-copy" data-action="copy-report-name" data-copy-text="${escapeHtml(displayName)}" title="${escapeHtml(tr('copyReportName'))}" aria-label="${escapeHtml(tr('copyReportName'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg></button>`;
}

function failureAnalysisReportLinks(reports) {
  const entries = new Map();
  for (const report of latestReportRevisions(reports)) {
    const add = (artifact, registered) => {
      if (!['failure-analysis-html', 'failure-analysis-markdown'].includes(artifact.kind)) return;
      const scoped = { ...artifact, reportKey: report.reportKey || report.id || '' };
      const key = reportArtifactIdentity(scoped);
      if (!entries.has(key)) entries.set(key, { artifact: scoped, report, registered });
    };
    for (const artifact of report.artifacts || []) add(artifact, false);
    for (const artifact of report.registeredArtifacts || []) add(artifact, true);
  }
  if (!entries.size) return '';
  return `<section class="failure-analysis-reports" aria-label="${escapeHtml(tr('failureAnalysisReport'))}">
    <div class="failure-analysis-reports-heading"><strong>${escapeHtml(tr('failureAnalysisReport'))}</strong><span>${escapeHtml(tr('analysisReportHint'))}</span></div>
    <div class="failure-analysis-report-list">${[...entries.values()].map(({ artifact, report, registered }) => {
      const name = reportArtifactDisplayName(artifact, report.artifactDeclarations || [], 'failureAnalysisReport');
      const available = artifact.url && artifact.available !== false;
      const detail = artifact.available === false ? tr('artifactUnavailable')
        : registered ? tr('artifactRegisteredPending') : formatBytes(artifact.bytes || 0);
      return `<div class="failure-analysis-report">
        <div class="failure-analysis-report-meta"><strong>${escapeHtml(report.title || name)}</strong><span><code>${escapeHtml(name)}</code><small>${escapeHtml(detail)}</small></span></div>
        <div class="failure-analysis-report-actions">${reportFilenameCopyButton(name)}${available ? `<a class="button primary small analysis-report-open" href="${escapeHtml(reportArtifactViewerUrl(artifact.url, name))}" target="_blank" rel="noopener">${escapeHtml(tr('viewFullAnalysis'))}<span aria-hidden="true">↗</span></a>` : ''}</div>
      </div>`;
    }).join('')}</div>
  </section>`;
}

function reportArtifactLinks(
  artifacts,
  registeredArtifacts = [],
  reportStatus = '',
  artifactDeclarations = [],
) {
  const groups = [
    { kind: 'pytest-html', label: 'pytestHtmlReport', action: 'openHtmlReport' },
    { kind: 'failure-analysis-html', label: 'failureAnalysisReport', action: 'viewFullAnalysis' },
    { kind: 'failure-analysis-markdown', label: 'failureAnalysisReport', action: 'openMarkdownReport' },
    { kind: 'feature-test-plan', label: 'featurePlanMap', action: 'featurePlanPreview' },
  ];
  const managed = artifacts || [];
  const managedKeys = new Set(managed.map(reportArtifactIdentity));
  const pending = (registeredArtifacts || []).filter((artifact) => (
    !managedKeys.has(reportArtifactIdentity(artifact))
  ));
  return groups.map((group) => {
    const reports = managed.filter((artifact) => artifact.kind === group.kind && artifact.url);
    const registrations = pending.filter((artifact) => artifact.kind === group.kind);
    if (!reports.length && !registrations.length) return '';
    const entries = [...reports.map(artifact => ({ artifact, registered: false })),
      ...registrations.map(artifact => ({ artifact, registered: true }))];
    return `<div class="report-artifacts">
      <div class="report-artifacts-heading"><span>${escapeHtml(tr(group.label))}</span><small>${entries.length}</small></div>
      <div class="report-artifact-list" role="list">${entries.map(({ artifact, registered }) => {
      const displayName = reportArtifactDisplayName(artifact, artifactDeclarations, group.label);
      const running = artifact.executionStatus === 'running' || reportStatus === 'running';
      const unavailable = registered && artifact.available === false;
      const stateClass = unavailable ? ' report-artifact-unavailable' : (registered ? ' report-artifact-pending' : '');
      const label = unavailable ? 'artifactUnavailable' : (running ? 'artifactRegisteredRunning' : 'artifactRegisteredPending');
      const detailKey = `${artifact.reportKey || ''}:${artifact.id || artifact.key || displayName}`;
      const open = artifact.url && !unavailable
        ? `<a class="report-artifact-open" href="${escapeHtml(reportArtifactViewerUrl(artifact.url, displayName))}" target="_blank" rel="noopener"><b>${escapeHtml(tr(group.action))}</b><span aria-hidden="true">↗</span></a>` : '';
      return `<div class="report-artifact-row${stateClass}" role="listitem">
        <span class="report-artifact-kind" aria-hidden="true">${group.kind === 'feature-test-plan' ? 'MAP' : group.kind === 'failure-analysis-markdown' ? 'MD' : 'HTML'}</span>
        <details class="report-artifact-name" data-detail-key="artifact-name:${escapeHtml(detailKey)}">
          <summary title="${escapeHtml(displayName)}"><strong>${escapeHtml(displayName)}</strong></summary>
          <code>${escapeHtml(displayName)}</code>
        </details>
        <small class="report-artifact-size">${registered ? escapeHtml(tr(label)) : escapeHtml(formatBytes(artifact.bytes || 0))}</small>
        ${reportFilenameCopyButton(displayName)}
        ${open}
      </div>`;
    }).join('')}</div></div>`;
  }).join('');
}

function artifactFileName(value) {
  return String(value || '').split(/[\\/]/).filter(Boolean).at(-1) || '';
}

function reportsWithRegisteredArtifacts(reports, externalAttempts) {
  const attemptsById = new Map((externalAttempts || []).map((attempt) => [attempt.id, attempt]));
  return (reports || []).map((report) => {
    const registered = new Map((report.registeredArtifacts || []).map((artifact) => [
      `${artifact.kind}\0${artifact.key || artifact.fileName || ''}`, artifact,
    ]));
    const externalAttemptId = String(report.executionEvidence?.externalAttemptId || '');
    const attempt = attemptsById.get(externalAttemptId);
    for (const artifact of attempt?.artifactDeclarations || []) {
      if (!['pytest-html', 'failure-analysis-html', 'failure-analysis-markdown'].includes(artifact?.kind)) continue;
      const key = String(artifact.key || '');
      const fileName = artifactFileName(artifact.path);
      if (!key || !fileName) continue;
      const identity = `${artifact.kind}\0${key}`;
      const existing = registered.get(identity);
      const displayFileName = reportArtifactNameFromPath(artifact.path);
      if (existing) {
        if (displayFileName && displayFileName !== existing.fileName) {
          registered.set(identity, { ...existing, displayFileName });
        }
      } else {
        registered.set(identity, {
          key,
          kind: artifact.kind,
          fileName,
          ...(displayFileName !== fileName ? { displayFileName } : {}),
          executionStatus: attempt.status,
        });
      }
    }
    return { ...report, registeredArtifacts: [...registered.values()] };
  });
}

function businessExecutionEvidenceScore(entry) {
  const status = normalizedExecutionStatus(entry.status, entry.exitCode);
  const terminal = !['pending', 'running'].includes(status);
  if (entry.evidenceSource === 'report') return terminal && status !== 'unknown' ? 500 : 250;
  if (terminal && entry.exitCode != null) return 400;
  if (terminal && !['unknown', 'failed'].includes(status)) return 350;
  if (['pending', 'running'].includes(status)) return 200;
  return 100;
}

function mergeBusinessExecutionEvidence(existing, candidate) {
  if (!existing) return candidate;
  const preferred = businessExecutionEvidenceScore(candidate) > businessExecutionEvidenceScore(existing)
    ? candidate
    : existing;
  const fallback = preferred === candidate ? existing : candidate;
  return {
    ...fallback,
    ...preferred,
    skillId: preferred.skillId || fallback.skillId,
    skillVersion: preferred.skillVersion || fallback.skillVersion,
    skillContentHash: preferred.skillContentHash || fallback.skillContentHash,
    workingDirectory: preferred.workingDirectory || fallback.workingDirectory,
  };
}

function sameExternalEvidence(left, right) {
  if (left.pid == null || right.pid == null || Number(left.pid) !== Number(right.pid)) return false;
  if (left.chainKey && right.chainKey && left.chainKey !== right.chainKey) return false;
  return ['logPath', 'donePath', 'statePath', 'metaPath'].every((key) => (
    String(left[key] || '') === String(right[key] || '')
  ));
}

function canonicalBusinessAttempts(externalAttempts) {
  const attempts = externalAttempts || [];
  return attempts.filter((attempt) => {
    const ignored = attempt.result?.ignoredStaleArtifacts;
    if (!Array.isArray(ignored) || ignored.length === 0) return true;
    const status = normalizedExecutionStatus(attempt.status, externalAttemptExitCode(attempt));
    if (!['failed', 'unknown'].includes(status) || externalAttemptExitCode(attempt) != null) return true;
    return !attempts.some((candidate) => candidate !== attempt
      && sameExternalEvidence(attempt, candidate)
      && externalAttemptExitCode(candidate) != null);
  });
}

function businessExecutionEntries(reports, externalAttempts) {
  const entries = new Map();
  const add = (entry) => {
    const command = String(entry.command || '').trim();
    if (!command) return;
    const key = String(entry.commandPath || '').trim() || command;
    const existing = entries.get(key);
    entries.set(key, mergeBusinessExecutionEvidence(existing, { ...entry, command }));
  };

  for (const attempt of canonicalBusinessAttempts(externalAttempts)) {
    add({
      id: attempt.id,
      evidenceSource: 'external',
      label: attempt.label || tr('businessExecution'),
      command: attempt.command,
      commandPath: attempt.commandPath,
      status: attempt.status,
      exitCode: externalAttemptExitCode(attempt),
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt || attempt.lastCheckedAt,
    });
  }
  for (const report of reports || []) {
    const execution = report.primaryExecution;
    if (!execution?.command) continue;
    add({
      id: report.id,
      evidenceSource: 'report',
      label: execution.label,
      command: execution.command,
      commandPath: execution.commandPath,
      workingDirectory: execution.workingDirectory,
      status: execution.status,
      exitCode: execution.exitCode,
      startedAt: execution.startedAt,
      finishedAt: execution.finishedAt,
      skillId: report.skillId,
      skillVersion: report.skillVersion,
      skillContentHash: report.skillContentHash,
    });
  }
  return [...entries.values()];
}

function businessExecutionList(reports, externalAttempts) {
  const entries = businessExecutionEntries(reports, externalAttempts);
  if (!entries.length) return '';
  return `<section class="business-executions">
    <div class="business-executions-heading"><span class="section-label">${escapeHtml(tr('businessCommands'))}</span><strong>${entries.length}</strong></div>
    <div class="business-execution-list">${entries.map((execution) => {
    const status = reportStatusPresentation(execution.status);
    const skill = execution.skillId
      ? `<span class="business-execution-skill"><span>${escapeHtml(tr('primarySkill'))}</span><strong>${escapeHtml(execution.skillId)}</strong>${execution.skillVersion ? `<code>v${Number(execution.skillVersion)}${execution.skillContentHash ? ` · ${escapeHtml(shortHash(execution.skillContentHash))}` : ''}</code>` : ''}</span>`
      : '';
    return `<article class="business-execution">
      <header class="business-execution-head">
        <div><span class="section-label">${escapeHtml(tr('businessExecution'))}</span><h3>${escapeHtml(execution.label || tr('businessExecution'))}</h3></div>
        <span class="status-badge ${escapeHtml(execution.status || 'unknown')}">${escapeHtml(status.label)}</span>
      </header>
      ${skill}
      ${executionCommandDetails(execution.command, 'business-command', execution.id || execution.commandPath)}
      <div class="business-execution-meta">
        ${execution.workingDirectory ? `<span>${escapeHtml(tr('runtimeWorkingDir'))} <code>${escapeHtml(execution.workingDirectory)}</code></span>` : ''}
        <span>${escapeHtml(tr('exitCode'))} <code>${execution.exitCode == null ? '-' : Number(execution.exitCode)}</code></span>
        ${execution.finishedAt || execution.startedAt ? `<time>${escapeHtml(formatTime(execution.finishedAt || execution.startedAt))}</time>` : ''}
        ${execution.commandPath ? `<span>${escapeHtml(tr('commandPath'))} <code>${escapeHtml(execution.commandPath)}</code></span>` : ''}
      </div>
    </article>`;
  }).join('')}</div>
  </section>`;
}

function isPytestCommand(command) {
  return /(^|[^A-Za-z0-9_])pytest([^A-Za-z0-9_]|$)/i.test(String(command || ''));
}

function directExecutionTarget(command) {
  let target = String(command || '').trim();
  const shellLauncher = target.match(/^(?:[^\s"']*\/)?(?:ba)?sh\s+-lc\s+([\s\S]+)$/);
  if (shellLauncher) {
    target = shellLauncher[1].trim();
    const quote = target[0];
    if ((quote === '"' || quote === "'") && target.endsWith(quote)) {
      target = target.slice(1, -1).trim();
    }
  }
  const skillWrapper = target.match(
    /^(?:[^\s"']*\/)?codex-skill-use\s+(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}\s+)+--\s+([\s\S]+)$/,
  );
  return (skillWrapper ? skillWrapper[1] : target).trim();
}

function isDirectPytestExecution(command) {
  const target = directExecutionTarget(command);
  return /^(?:exec\s+)?(?:(?:[^\s=]+=[^\s]+)\s+)*(?:(?:[^\s"']*\/)?pytest(?:\s|$)|(?:[^\s"']*\/)?python(?:3(?:\.\d+)*)?\s+(?:-[A-Za-z]+\s+)*-m\s+pytest(?:\s|$))/i.test(target);
}

function normalizedCommand(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

function normalizedExecutionStatus(status, exitCode) {
  const value = String(status || '').toLowerCase();
  if (['pending', 'running', 'succeeded', 'failed', 'partial', 'blocked', 'cancelled', 'unknown'].includes(value)) {
    return value;
  }
  if (['completed', 'finished'].includes(value)) return Number(exitCode) === 0 ? 'succeeded' : 'failed';
  if (['lost', 'interrupted', 'error'].includes(value)) return 'failed';
  if (exitCode != null) return Number(exitCode) === 0 ? 'succeeded' : 'failed';
  return 'unknown';
}

function executionSkillIds(execution) {
  return [...new Set((execution?.skills || [])
    .map((skill) => String(skill.skillId || '').trim())
    .filter(Boolean))];
}

function isBusinessTestExecution(execution) {
  if (!isDirectPytestExecution(execution?.command)) return false;
  return executionSkillIds(execution).some((skillId) => (
    /(^|[-_.])(test|smoke|regression)([-_.]|$)/i.test(skillId)
      && skillId !== 'analyze-failures'
  ));
}

function reportMetricSummary(report) {
  const preferred = new Set(['passed', 'failed', 'skipped', 'error', 'errors', 'total']);
  const metrics = (report?.metrics || []).filter((metric) => preferred.has(String(metric.key || '').toLowerCase()));
  return metrics.map((metric) => `${metric.label}: ${reportDisplayValue(metric.value)}`).join(' · ');
}

function reportFieldValue(report, labels) {
  const expected = new Set(labels.map((label) => String(label).trim().toLowerCase()));
  for (const section of report?.sections || []) {
    for (const field of section.fields || []) {
      if (expected.has(String(field.label || '').trim().toLowerCase())) return String(field.value ?? '').trim();
    }
  }
  return '';
}

function isReportedTestResult(report) {
  return !report?.relatedReportKeys?.length
    && String(report?.reportType || '').trim().toLowerCase() === 'test-result';
}

function reportedTestRun(report) {
  const exitCodeValue = reportFieldValue(report, ['Exit code']);
  const exitCode = /^-?\d+$/.test(exitCodeValue) ? Number(exitCodeValue) : null;
  return {
    id: report.id,
    report,
    command: reportFieldValue(report, ['Command']),
    commandPath: reportFieldValue(report, ['Command snapshot', 'Command path']),
    workingDirectory: reportFieldValue(report, ['Working directory']),
    startedAt: reportFieldValue(report, ['Started', 'Started at']) || report.observedAt || report.publishedAt,
    finishedAt: reportFieldValue(report, ['Finished', 'Finished at']) || report.observedAt || report.publishedAt,
    status: normalizedExecutionStatus(report.status, exitCode),
    exitCode,
    skillIds: [report.skillId].filter(Boolean),
    reportedOnly: true,
  };
}

function reportExecutionKey(report) {
  const execution = report.primaryExecution || {};
  const identity = String(execution.commandPath || '').trim()
    || normalizedCommand(execution.command)
    || report.reportKey;
  return `${identity}\n${execution.startedAt || report.reportKey}`;
}

function sameBusinessExecution(run, attempt) {
  const samePath = run.commandPath && attempt.commandPath && run.commandPath === attempt.commandPath;
  const sameCommand = normalizedCommand(run.command) === normalizedCommand(attempt.command);
  if (!samePath && !sameCommand) return false;
  if (!run.startedAt || !attempt.startedAt) return true;
  return Math.abs(Date.parse(run.startedAt) - Date.parse(attempt.startedAt)) < 10000;
}

function externalAttemptStartedAt(attempt) {
  const recorded = attempt?.result?.meta?.started_at || attempt?.result?.meta?.startedAt;
  return Number.isFinite(Date.parse(recorded || '')) ? recorded : attempt?.startedAt;
}

function sameBusinessExecutionTime(run, execution) {
  const pairs = [
    [run.startedAt, execution.startedAt],
    [run.finishedAt, execution.finishedAt],
  ];
  return pairs.some(([left, right]) => {
    const leftTime = Date.parse(left || '');
    const rightTime = Date.parse(right || '');
    return Number.isFinite(leftTime) && Number.isFinite(rightTime) && Math.abs(leftTime - rightTime) < 10000;
  });
}

function latestReportRevisions(reports) {
  const latest = new Map();
  (reports || []).forEach((report, index) => {
    const key = report.reportKey || report.id || `unkeyed:${index}`;
    const existing = latest.get(key);
    const revision = Number(report.revision) || 0;
    const existingRevision = Number(existing?.revision) || 0;
    const publishedAt = Date.parse(report.publishedAt || report.observedAt || 0);
    const existingPublishedAt = Date.parse(existing?.publishedAt || existing?.observedAt || 0);
    if (!existing || revision > existingRevision
      || (revision === existingRevision && publishedAt >= existingPublishedAt)) {
      latest.set(key, report);
    }
  });
  return [...latest.values()];
}

function explicitBusinessTestRuns(reports, externalAttempts, executions, steps) {
  const commandExecutions = new Map((executions || []).map((execution) => [execution.id, execution]));
  const reportsByRun = new Map();
  for (const report of reports || []) {
    if (!report.stepRunId) continue;
    if (!reportsByRun.has(report.stepRunId)) reportsByRun.set(report.stepRunId, []);
    reportsByRun.get(report.stepRunId).push(report);
  }
  const attemptsByRun = new Map();
  for (const attempt of canonicalBusinessAttempts(externalAttempts)) {
    if (!attempt.stepRunId) continue;
    if (!attemptsByRun.has(attempt.stepRunId)) attemptsByRun.set(attempt.stepRunId, []);
    attemptsByRun.get(attempt.stepRunId).push(attempt);
  }
  const result = [];
  for (const step of [...steps].sort((left, right) => left.ordinal - right.ordinal)) {
    for (const stepRun of [...(step.runs || [])].sort((left, right) => left.runNumber - right.runNumber)) {
      const runReports = reportsByRun.get(stepRun.id) || [];
      const report = latestReportRevisions(runReports).sort((left, right) => {
        const typePriority = Number(isReportedTestResult(left)) - Number(isReportedTestResult(right));
        return typePriority || Date.parse(left.publishedAt || 0) - Date.parse(right.publishedAt || 0);
      }).at(-1);
      const attempts = attemptsByRun.get(stepRun.id) || [];
      const externalAttempt = [...attempts].sort((left, right) => (
        Date.parse(left.createdAt || left.startedAt || 0) - Date.parse(right.createdAt || right.startedAt || 0)
      )).at(-1);
      const primary = report?.primaryExecution;
      const reported = report && isReportedTestResult(report) ? reportedTestRun(report) : null;
      const command = primary?.command || externalAttempt?.command || reported?.command || '';
      if (!isPytestCommand(command) && !isReportedTestResult(report)) continue;
      const linkedExecution = commandExecutions.get(externalAttempt?.sourceCommandExecutionId);
      const exitCode = primary?.exitCode ?? externalAttemptExitCode(externalAttempt) ?? reported?.exitCode ?? null;
      const reportStatus = report ? normalizedExecutionStatus(report.status, exitCode) : '';
      const runStatus = normalizedExecutionStatus(stepRun.status, exitCode);
      result.push({
        id: stepRun.id,
        step,
        stepRun,
        report,
        artifactReports: runReports,
        externalAttempt,
        command,
        commandPath: primary?.commandPath || externalAttempt?.commandPath || reported?.commandPath || '',
        workingDirectory: primary?.workingDirectory || reported?.workingDirectory || '',
        startedAt: primary?.startedAt || stepRun.startedAt || reported?.startedAt || externalAttemptStartedAt(externalAttempt),
        finishedAt: primary?.finishedAt || stepRun.finishedAt || reported?.finishedAt || externalAttempt?.finishedAt || '',
        status: reportStatus && !['pending', 'running', 'unknown'].includes(reportStatus)
          ? reportStatus
          : runStatus,
        exitCode,
        skillIds: [...new Set([
          ...runReports.map((item) => item.skillId).filter(Boolean),
          ...executionSkillIds(linkedExecution),
        ])],
        attemptGenerations: attempts.length,
      });
    }
  }
  return result;
}

function businessTestRuns(reports, externalAttempts, executions, steps = []) {
  if ((steps || []).length) {
    return explicitBusinessTestRuns(reports, externalAttempts, executions, steps);
  }
  const commandExecutions = new Map((executions || []).map((execution) => [execution.id, execution]));
  const runs = new Map();
  const reportHistory = new Map();
  for (const report of reports || []) {
    const key = report.reportKey || report.id;
    if (!reportHistory.has(key)) reportHistory.set(key, []);
    reportHistory.get(key).push(report);
  }
  const orderedReports = latestReportRevisions(reports).sort((left, right) => (
    Date.parse(left.publishedAt || left.observedAt || 0) - Date.parse(right.publishedAt || right.observedAt || 0)
  ));

  for (const report of orderedReports) {
    const primary = report.primaryExecution;
    const artifactReports = reportHistory.get(report.reportKey || report.id) || [report];
    if (!primary || !isPytestCommand(primary.command)) {
      if (isReportedTestResult(report)) {
        runs.set(`report:${report.reportKey || report.id}`, {
          ...reportedTestRun(report), artifactReports,
        });
      }
      continue;
    }
    const key = reportExecutionKey(report);
    const existing = runs.get(key) || {};
    runs.set(key, {
      ...existing,
      id: existing.id || report.id,
      report,
      artifactReports: [...(existing.artifactReports || []), ...artifactReports],
      command: primary.command,
      commandPath: primary.commandPath,
      workingDirectory: primary.workingDirectory,
      startedAt: primary.startedAt || existing.startedAt || report.publishedAt,
      finishedAt: primary.finishedAt || existing.finishedAt,
      status: normalizedExecutionStatus(primary.status || report.status, primary.exitCode),
      exitCode: primary.exitCode,
      skillIds: [report.skillId],
    });
  }

  const usedSourceExecutionIds = new Set();
  for (const attempt of canonicalBusinessAttempts(externalAttempts)) {
    if (!isPytestCommand(attempt.command)) continue;
    if (attempt.sourceCommandExecutionId) usedSourceExecutionIds.add(attempt.sourceCommandExecutionId);
    const linkedExecution = commandExecutions.get(attempt.sourceCommandExecutionId);
    const normalizedAttempt = { ...attempt, startedAt: externalAttemptStartedAt(attempt) };
    const existing = [...runs.values()].find((run) => (
      sameBusinessExecution(run, normalizedAttempt)
        || (run.reportedOnly && sameBusinessExecutionTime(run, normalizedAttempt))
    ));
    const attemptStatus = normalizedExecutionStatus(attempt.status, externalAttemptExitCode(attempt));
    const attemptIsTerminal = Boolean(attempt.finishedAt)
      && !['pending', 'running'].includes(attemptStatus);
    const reportIsTerminal = existing?.report
      && !['pending', 'running'].includes(existing.status);
    const value = {
      ...(existing || {}),
      id: existing?.id || attempt.id,
      externalAttempt: attempt,
      command: existing?.reportedOnly ? attempt.command : (existing?.command || attempt.command),
      commandPath: existing?.reportedOnly ? attempt.commandPath : (existing?.commandPath || attempt.commandPath),
      startedAt: existing?.startedAt || normalizedAttempt.startedAt || attempt.createdAt,
      finishedAt: existing?.finishedAt || attempt.finishedAt,
      status: reportIsTerminal || (existing?.report && !attemptIsTerminal)
        ? existing.status
        : attemptStatus,
      exitCode: existing?.exitCode ?? externalAttemptExitCode(attempt),
      skillIds: existing?.skillIds?.length ? existing.skillIds : executionSkillIds(linkedExecution),
      reportedOnly: false,
    };
    if (existing) {
      const key = [...runs.entries()].find(([, run]) => run === existing)?.[0];
      if (key) runs.set(key, value);
    } else {
      runs.set(`external:${attempt.id}`, value);
    }
  }

  for (const execution of executions || []) {
    if (usedSourceExecutionIds.has(execution.id) || !isBusinessTestExecution(execution)) continue;
    const command = normalizedCommand(execution.command);
    const reportedEntry = [...runs.entries()].find(([, run]) => (
      run.reportedOnly && sameBusinessExecutionTime(run, execution)
    ));
    if (reportedEntry) {
      const [key, run] = reportedEntry;
      runs.set(key, {
        ...run,
        command: execution.command,
        workingDirectory: execution.workingDirectory,
        startedAt: execution.startedAt || run.startedAt,
        finishedAt: execution.finishedAt || run.finishedAt,
        exitCode: execution.exitCode,
        skillIds: [...new Set([...run.skillIds, ...executionSkillIds(execution)])],
        reportedOnly: false,
      });
      continue;
    }
    const duplicate = [...runs.values()].some((run) => {
      const existing = normalizedCommand(run.command);
      return existing === command || existing.includes(command) || command.includes(existing);
    });
    if (duplicate) continue;
    runs.set(`command:${execution.id}`, {
      id: execution.id,
      command: execution.command,
      workingDirectory: execution.workingDirectory,
      startedAt: execution.startedAt || execution.finishedAt,
      finishedAt: execution.finishedAt,
      status: normalizedExecutionStatus(execution.status, execution.exitCode),
      exitCode: execution.exitCode,
      skillIds: executionSkillIds(execution),
    });
  }

  return [...runs.values()].sort((left, right) => (
    Date.parse(left.startedAt || 0) - Date.parse(right.startedAt || 0)
  ));
}

function deploymentCategory(value) {
  const source = [value?.skillId, ...(value?.skillIds || []), value?.reportType, value?.reportKey, value?.title, value?.label, value?.command]
    .map((item) => String(item || '').toLowerCase()).join(' ');
  if (/(^|[^a-z0-9])(ci[-_. ]?cd|cicd)([^a-z0-9]|$)/.test(source)) return 'cicdDeployment';
  if (/(^|[^a-z0-9])gw([^a-z0-9]|$)/.test(source) && /deploy/.test(source)) return 'gwDeployment';
  if (/deploy/.test(source)) return 'serviceDeployment';
  return '';
}

function businessTimelineReports(reports) {
  reports = (reports || []).filter(report => !report.relatedReportKeys?.length);
  const deploymentGroups = groupedBy(
    (reports || []).filter((report) => deploymentCategory(report)),
    (report) => report.reportKey || report.id,
  );
  const deploymentReports = deploymentGroups.flatMap((group) => {
    const revisions = [...group].sort((left, right) => (
      (Number(left.revision) || 0) - (Number(right.revision) || 0)
      || Date.parse(left.publishedAt || 0) - Date.parse(right.publishedAt || 0)
    ));
    const first = revisions[0];
    const latest = revisions.at(-1);
    const firstIsTerminal = !['pending', 'running', 'unknown'].includes(first.status);
    const latestIsTerminal = !['pending', 'running', 'unknown'].includes(latest.status);
    if (firstIsTerminal) return [{ ...latest, deploymentBoundary: 'finished' }];
    if (first === latest) return [{ ...first, deploymentBoundary: 'started' }];
    return [
      { ...first, deploymentBoundary: 'started' },
      ...(latestIsTerminal ? [{ ...latest, deploymentBoundary: 'finished' }] : []),
    ];
  });
  const latestOtherReports = latestReportRevisions(reports)
    .filter((report) => !deploymentCategory(report));
  return [...latestOtherReports, ...deploymentReports].sort((left, right) => (
    (Date.parse(left.observedAt || left.publishedAt || 0)
      - Date.parse(right.observedAt || right.publishedAt || 0))
      || (Number(left.revision) || 0) - (Number(right.revision) || 0)
  ));
}

function deploymentTimelineTitle(report) {
  const category = deploymentCategory(report);
  const boundary = report.deploymentBoundary === 'finished' ? 'deploymentFinished' : 'deploymentStarted';
  return `${tr(category)} · ${tr(boundary)}`;
}

function isFailureAnalysisReport(report) {
  const source = `${report?.skillId || ''} ${report?.reportType || ''}`.toLowerCase();
  const hasFailureSection = (report?.sections || []).some((section) => (
    /(^|[-_. ])failure(?:[-_. ]|$)/i.test(`${section.id || ''} ${section.title || ''}`)
      && (
        /failure[-_. ]?analysis/i.test(`${section.id || ''} ${section.title || ''}`)
        || (section.fields || []).some((field) => /classification|分类/i.test(String(field.label || '')))
      )
  ));
  return source.includes('analyze-failures') || /failure[-_. ]?analysis/.test(source) || hasFailureSection;
}

function failureAnalysisSummary(report) {
  const section = (report?.sections || []).find((item) => (
    /(^|[-_. ])failure(?:[-_. ]?analysis)?($|[-_. ])/i.test(`${item.id || ''} ${item.title || ''}`)
  ));
  const classification = (section?.fields || []).find((field) => (
    /classification|分类/i.test(String(field.label || ''))
  ));
  return classification?.value ? String(classification.value) : report.summary;
}

function testRunSummary(run) {
  const reportStatus = normalizedExecutionStatus(run.report?.status);
  const externalResult = run.externalAttempt?.result || {};
  if (run.externalAttempt?.finishedAt && ['pending', 'running'].includes(reportStatus)) {
    if (externalResult.summary || externalResult.message) {
      return externalResult.summary || externalResult.message;
    }
    return trf('exitCodeSummary', { code: run.exitCode == null ? '-' : run.exitCode });
  }
  const metrics = reportMetricSummary(run.report);
  if (metrics) return metrics;
  if (run.report?.summary) return run.report.summary;
  if (externalResult.summary || externalResult.message) return externalResult.summary || externalResult.message;
  if (['pending', 'running'].includes(run.status)) return reportStatusPresentation(run.status).label;
  return trf('exitCodeSummary', { code: run.exitCode == null ? '-' : run.exitCode });
}

function businessRegressionTitle(runOrIndex, fallbackIndex = 0) {
  if (runOrIndex && typeof runOrIndex === 'object' && runOrIndex.stepRun) {
    const runTitle = isRerunRun(runOrIndex)
      ? `${tr('regressionRerun')} #${legacyRegressionRound(runOrIndex).number}`
      : tr('initialRegression');
    return runOrIndex.step?.label ? `${runOrIndex.step.label} · ${runTitle}` : runTitle;
  }
  const index = typeof runOrIndex === 'number' ? runOrIndex : Number(fallbackIndex);
  return index > 0 ? `${tr('regressionRerun')} #${index}` : tr('initialRegression');
}

function businessFinalSummary(runs) {
  return runs.map((run, index) => `${businessRegressionTitle(run, index)}: ${testRunSummary(run)}`).join(' · ');
}

function pytestMetricValue(report, keys) {
  const wanted = new Set(keys);
  const metric = (report?.metrics || []).find((item) => wanted.has(String(item?.key || '').toLowerCase()));
  const value = Number(metric?.value);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function pytestRunResultCounts(run) {
  const report = run?.report;
  if (!report) return null;
  const total = pytestMetricValue(report, ['total', 'selected', 'collected']);
  const passed = pytestMetricValue(report, ['passed', 'pass']) || 0;
  const failed = (pytestMetricValue(report, ['failed', 'fail']) || 0)
    + (pytestMetricValue(report, ['error', 'errors']) || 0);
  const skipped = pytestMetricValue(report, ['skipped', 'skip']) || 0;
  const xfailed = pytestMetricValue(report, ['xfailed']) || 0;
  const xpassed = pytestMetricValue(report, ['xpassed']) || 0;
  if (total == null && passed + failed + skipped + xfailed + xpassed === 0) return null;
  return {
    total: Math.max(total == null ? 0 : total, passed + failed + skipped + xfailed + xpassed),
    passed, failed, skipped, xfailed, xpassed, error: 0, unknown: 0,
  };
}

function pytestResultRowHtml(title, note, counts, number) {
  return `<div class="final-result-row">
    <div class="final-result-row-title"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(note)}</span></div>
    <div class="final-result-number"><span>${escapeHtml(tr('resultTotal'))}</span><strong>${number(counts.total)}</strong></div>
    <div class="final-result-number tone-success"><span>Pass</span><strong>${number(counts.passed)}</strong></div>
    <div class="final-result-number tone-danger"><span>Fail</span><strong>${number(counts.failed)}</strong></div>
    <div class="final-result-number tone-danger"><span>Error</span><strong>${number(counts.error)}</strong></div>
    <div class="final-result-other">${[['Skip', 'skipped'], ['XFail', 'xfailed'], ['XPass', 'xpassed'], [tr('unknown'), 'unknown']]
      .filter(([, key]) => counts[key]).map(([label, key]) => `<span>${escapeHtml(label)} <b>${number(counts[key])}</b></span>`).join('')}</div>
  </div>`;
}

function testRoundRuns(runs, rounds) {
  const groupsByRun = new Map(rounds.flatMap(round => round.groups.map(group => [group.id, { round, group }])));
  return runs.map(run => {
    const member = groupsByRun.get(run.id);
    return member ? { ...run, step: { ...run.step, label: member.group.label },
      stepRun: { ...run.stepRun, testRoundId: member.round.id, roundNumber: member.round.number } } : run;
  });
}

function testRoundSummary(task, summary, runs, reports, events, options = {}) {
  const number = value => Number(value || 0).toLocaleString(state.lang === 'zh' ? 'zh-CN' : 'en-US');
  const roundTitle = round => round.kind === 'initial' ? tr('initialRegression') : `${tr('regressionRerun')} #${round.number}`;
  const details = summary.rounds.map(round => `<section class="test-round-detail">
    ${pytestResultRowHtml(roundTitle(round), `${round.groups.length} ${tr('executionGroups')}${round.complete === false ? ` · ${tr('roundResultsIncomplete')}` : ''}`, round.counts, number)}
    </section>`).join('');
  const active = ACTIVE_STATUSES.includes(task.status);
  if (options.timelineOnly) return businessTimelinePageHtml(events);
  return `<section class="business-summary summary-only">
    <header class="business-summary-head"><div><span class="section-label">${escapeHtml(tr('businessResult'))}</span>
      <h3>${escapeHtml(tr(!active && summary.complete ? 'finalResult' : 'currentResult'))}</h3></div>
      ${!summary.complete ? `<p class="final-result-incomplete">${escapeHtml(tr('resultCountsIncomplete'))}</p>` : ''}
      <div class="final-result-statistics final-result-primary">${pytestResultRowHtml('', '', summary.final, number)}</div>
      <details class="test-rounds-details" data-detail-key="test-rounds"><summary>${escapeHtml(tr('roundDetails'))} · ${summary.rounds.length}</summary>
        ${details}</details>
      ${failureAnalysisReportLinks(reports)}
    </header>
    <section class="business-regressions">
      <div class="business-summary-section-head"><span class="section-label">${escapeHtml(tr('regressionRounds'))}</span><strong>${businessRegressionRounds(runs, summary.rounds).length}</strong></div>
      <div class="business-regression-list">${businessRegressionListHtml(runs, summary.rounds)}</div>
    </section>
    ${options.includeTimeline === false ? '' : businessTimelineSectionHtml(events)}
  </section>`;
}

function pytestResultSummaryHtml(summary, runs = []) {
  if (!summary?.available) return '';
  const number = value => Number(value || 0).toLocaleString(state.lang === 'zh' ? 'zh-CN' : 'en-US');
  const runRows = (runs || []).map((run, index) => {
    const counts = pytestRunResultCounts(run);
    return counts ? pytestResultRowHtml(businessRegressionTitle(run, index), tr('runResultBreakdownHint'), counts, number) : '';
  }).filter(Boolean).join('');
  const aggregateRows = [
    ['cumulativeResults', 'includingReruns', summary.cumulative],
    ['finalCaseResults', 'rerunsReplaceEarlier', summary.final],
  ].map(([title, note, counts]) => pytestResultRowHtml(tr(title), tr(note), counts, number)).join('');
  return `<div class="final-result-statistics">
    ${!summary.complete ? `<p class="final-result-incomplete">${escapeHtml(tr('resultCountsIncomplete'))}</p>` : ''}
    ${runRows ? `<section class="final-result-group"><div class="final-result-group-title"><strong>${escapeHtml(tr('runResultBreakdown'))}</strong><span>${escapeHtml(tr('runResultBreakdownHint'))}</span></div>${runRows}</section>` : ''}
    <section class="final-result-group"><div class="final-result-group-title"><strong>${escapeHtml(tr('aggregateResults'))}</strong><span>${escapeHtml(tr('aggregateResultsHint'))}</span></div>${aggregateRows}</section>
    <p class="final-result-count-note">${escapeHtml(trf('caseCountNotes', { count: number(summary.executed) }))}</p>
  </div>`;
}

function finalPytestStatus(summary) {
  if (!summary.complete) return 'unknown';
  if (summary.final.failed || summary.final.error) return summary.final.passed ? 'partial' : 'failed';
  return summary.final.passed ? 'succeeded' : 'unknown';
}

function reportedScheduledFollowUp(report) {
  const section = (report?.sections || []).find((item) => item.id === 'scheduled-follow-up');
  const data = section?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const createdAt = String(data.createdAt || '').trim();
  const dueAt = String(data.dueAt || '').trim();
  if (!Number.isFinite(Date.parse(createdAt)) || !Number.isFinite(Date.parse(dueAt))) return null;
  return {
    createdAt,
    dueAt,
    label: String(data.label || '').trim(),
  };
}

function isFailureAnalysisExecution(execution) {
  const skillIds = executionSkillIds(execution);
  if (!skillIds.includes('analyze-failures') || skillIds.includes('agent-worklog')) return false;
  const target = directExecutionTarget(execution?.command);
  return Boolean(target)
    && !/SKILL\.md(?:\s|$)/i.test(target)
    && !/(?:^|\/)codex-(?:skill-report|background-track)(?:\s|$)/i.test(target);
}

function formatTimelineDate(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  const locale = state.lang === 'zh' ? 'zh-CN' : 'en-US';
  const key = `timeline-date:${locale}`;
  if (!dateTimeFormatters.has(key)) {
    dateTimeFormatters.set(key, new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: '2-digit', day: '2-digit',
    }));
  }
  return dateTimeFormatters.get(key).format(date);
}

function formatTimelineClock(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  const locale = state.lang === 'zh' ? 'zh-CN' : 'en-US';
  const key = `timeline-clock:${locale}`;
  if (!dateTimeFormatters.has(key)) {
    dateTimeFormatters.set(key, new Intl.DateTimeFormat(locale, {
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }));
  }
  return dateTimeFormatters.get(key).format(date);
}

function timelineEventHtml(event) {
  const status = event.status ? reportStatusPresentation(event.status) : null;
  const skills = (event.skillIds || []).length
    ? `<div class="business-timeline-skills"><span>${escapeHtml(tr('skillUsed'))}</span>${event.skillIds.map((skillId) => `<code>${escapeHtml(skillId)}</code>`).join('')}</div>`
    : '';
  const target = event.targetAt
    ? `<div class="business-timeline-target"><span>${escapeHtml(tr('scheduledFor'))}</span><time datetime="${escapeHtml(event.targetAt)}">${escapeHtml(formatTimelineTime(event.targetAt))}</time></div>`
    : '';
  return `<li class="business-timeline-event tone-${escapeHtml(event.tone || status?.tone || 'neutral')}">
    <time class="business-timeline-time" datetime="${escapeHtml(event.at || '')}"><strong>${escapeHtml(formatTimelineClock(event.at))}</strong><span>${escapeHtml(formatTimelineDate(event.at))}</span></time>
    <span class="business-timeline-rail" aria-hidden="true"><i></i></span>
    <div class="business-timeline-content">
      <header><strong>${escapeHtml(event.title)}</strong>${status ? `<span class="report-status tone-${escapeHtml(status.tone)}">${escapeHtml(status.label)}</span>` : ''}</header>
      ${event.detail ? `<p>${escapeHtml(event.detail)}</p>` : ''}
      ${skills}${target}
    </div>
  </li>`;
}

function collapseConsecutiveFollowUps(events) {
  const collapsed = [];
  for (const event of events) {
    const previous = collapsed[collapsed.length - 1];
    if (event.kind === 'scheduled-follow-up' && previous?.kind === 'scheduled-follow-up-group') {
      previous.events.push(event);
      continue;
    }
    if (event.kind === 'scheduled-follow-up') {
      collapsed.push({
        kind: 'scheduled-follow-up-group',
        at: event.at,
        events: [event],
      });
      continue;
    }
    collapsed.push(event);
  }
  return collapsed;
}

function scheduledFollowUpGroupHtml(group) {
  const count = group.events.length;
  if (count === 1) return timelineEventHtml(group.events[0]);
  return `<li class="business-followup-group">
    <details>
      <summary><span>${escapeHtml(tr('followupBooked'))}</span><strong>${count}</strong></summary>
      <ol class="business-timeline business-followup-group-events">${group.events.map(timelineEventHtml).join('')}</ol>
    </details>
  </li>`;
}

function businessTimelineHtml(events) {
  return collapseConsecutiveFollowUps(events).map((event) => (
    event.kind === 'scheduled-follow-up-group' ? scheduledFollowUpGroupHtml(event) : timelineEventHtml(event)
  )).join('');
}

function businessTimelineSectionHtml(events) {
  return `<section class="business-milestones">
      <div class="business-summary-section-head"><span class="section-label">${escapeHtml(tr('businessTimeline'))}</span><strong>${events.length}</strong></div>
      <ol class="business-timeline">${businessTimelineHtml(events)}</ol>
    </section>`;
}

function businessTimelinePageHtml(events) {
  if (!events.length) return `<div class="empty-state">${escapeHtml(tr('noBusinessTimeline'))}</div>`;
  return `<div class="business-timeline-page">${businessTimelineSectionHtml(events)}</div>`;
}

function isRerunKey(value) {
  return String(value || '').split(':').some(part => /(?:^|-)rerun(?:[-_. ]?\d+)?$/i.test(part));
}

function isRerunReport(report, runById = new Map()) {
  if (String(report?.reportType || '').toLowerCase() !== 'test-result') return false;
  const run = runById.get(report.stepRunId);
  if (run) return run.runKind === 'rerun' || isRerunKey(run.runKey);
  return isRerunKey(report.reportKey)
    || /(?:^|[\s:/-])rerun(?:[-_ ]?\d+)?(?=$|[\s:/-])|重跑/i.test(report.title || '');
}

function isRerunRun(run) {
  if (run?.stepRun) return run.stepRun.runKind === 'rerun' || isRerunKey(run.stepRun.runKey);
  return isRerunReport(run?.report);
}

function legacyRegressionRound(run) {
  const kind = isRerunRun(run) ? 'rerun' : 'initial';
  const keys = [run.stepRun?.runKey, run.report?.reportKey, run.report?.title];
  const match = keys.map(key => String(key || '').match(/(?:^|[\s:/_.-])rerun[-_. #]?(\d+)(?=$|[^0-9])/i)).find(Boolean);
  const number = kind === 'initial' ? 0 : (Number(run.stepRun?.roundNumber) || Number(match?.[1]) || 1);
  return { kind, number };
}

function businessRegressionRounds(runs, rounds = []) {
  const groups = new Map(rounds.map(round => [round.id, { ...round, runs: [] }]));
  const roundByRun = new Map(rounds.flatMap(round => (round.groups || []).map(group => [group.id, round])));
  for (const run of runs) {
    const registeredRound = roundByRun.get(run.id);
    const roundId = registeredRound?.id || run.stepRun?.testRoundId || run.testRoundId || run.report?.testRoundId;
    const identity = registeredRound || legacyRegressionRound(run);
    const key = roundId || `legacy:${identity.kind}:${identity.number}`;
    if (!groups.has(key)) groups.set(key, { id: key, kind: identity.kind, number: identity.number, runs: [] });
    groups.get(key).runs.push(run);
  }
  return [...groups.values()].sort((left, right) => (
    Number(left.kind === 'rerun') - Number(right.kind === 'rerun')
      || Number(left.number) - Number(right.number)
  ));
}

function businessRoundRuns(round) {
  const plannedIds = new Set((round.groups || []).map(group => group.id));
  const runsById = new Map(round.runs.map(run => [run.id, run]));
  return [
    ...(round.groups || []).map(group => ({ ...(runsById.get(group.id) || {
      id: group.id, step: { label: group.label }, status: group.status || 'pending',
      startedAt: group.startedAt, finishedAt: group.finishedAt, command: '', skillIds: [],
    }), notNeeded: group.notNeeded === true })),
    ...round.runs.filter(run => !plannedIds.has(run.id)),
  ];
}

function businessRoundCounts(round, runs) {
  if (round.counts) return round.counts;
  const keys = ['total', 'passed', 'failed', 'error', 'skipped', 'xfailed', 'xpassed', 'unknown'];
  const counts = runs.map(run => {
    const counts = pytestRunResultCounts(run);
    if (!counts) return null;
    return { ...counts, failed: pytestMetricValue(run.report, ['failed', 'fail']) || 0,
      error: pytestMetricValue(run.report, ['error', 'errors']) || 0 };
  });
  if (!counts.length || counts.some(value => !value)) return null;
  return Object.fromEntries(keys.map(key => [key, counts.reduce((total, value) => total + value[key], 0)]));
}

function businessRegressionListHtml(runs, rounds = []) {
  return businessRegressionRounds(runs, rounds).map(businessRegressionRoundHtml).join('');
}

function businessRegressionRoundHtml(round) {
  const runs = businessRoundRuns(round);
  const rerun = round.kind === 'rerun';
  const title = rerun ? `${tr('regressionRerun')} #${round.number}` : tr('initialRegression');
  let statusKey = cards?.combinedStatus?.(runs.map(run => run.status)) || 'unknown';
  if (round.complete === false && statusKey === 'succeeded') statusKey = 'unknown';
  const status = reportStatusPresentation(statusKey);
  const artifactReports = runs.flatMap(run => run.artifactReports?.length ? run.artifactReports : [run.report].filter(Boolean));
  const counts = businessRoundCounts(round, runs);
  const statistics = counts ? `<div class="business-round-counts">${pytestResultRowHtml('', '', counts,
    value => Number(value || 0).toLocaleString(state.lang === 'zh' ? 'zh-CN' : 'en-US'))}</div>` : '';
  return `<article class="business-regression business-round-group${rerun ? ' business-rerun-group' : ''} tone-${escapeHtml(status.tone)}" data-test-round-id="${escapeHtml(round.id)}">
    <header class="business-regression-head"><div><h4>${escapeHtml(title)}</h4><span class="business-regression-index">${runs.length} ${escapeHtml(tr('executionGroups'))}</span></div><span class="report-status tone-${escapeHtml(status.tone)}">${escapeHtml(status.label)}</span></header>
    ${statistics}
    ${round.complete === false ? `<p class="business-round-incomplete">${escapeHtml(tr('roundResultsIncomplete'))}</p>` : ''}
    ${businessRunArtifactLinks({ artifactReports, report: { status: statusKey } })}
    <div class="business-rerun-list">${runs.map(run => `<details class="business-rerun-entry business-round-entry" data-detail-key="round:${escapeHtml(round.id)}:group:${escapeHtml(run.id)}">
      <summary><span>${escapeHtml(run.step?.label || run.report?.title || title)}</span><span class="report-status tone-${run.notNeeded ? 'neutral' : escapeHtml(reportStatusPresentation(run.status).tone)}">${escapeHtml(run.notNeeded ? tr('executionNotNeeded') : reportStatusPresentation(run.status).label)}</span></summary>
      <div class="business-rerun-body">${run.notNeeded ? `<p>${escapeHtml(tr('emptyExecutionGroupHint'))}</p>` : `<p>${escapeHtml(testRunSummary(run))}</p>
      <div class="business-execution-meta"><span>${escapeHtml(tr('startedAtShort'))} <time>${escapeHtml(formatTimelineTime(run.startedAt))}</time></span><span>${escapeHtml(tr('finishedAtShort'))} <time>${escapeHtml(formatTimelineTime(run.finishedAt))}</time></span>${(run.skillIds || []).map(id => `<code>${escapeHtml(id)}</code>`).join('')}</div>
      ${run.command ? executionCommandDetails(run.command, 'business-command', run.id) : ''}`}
      </div></details>`).join('')}</div>
  </article>`;
}

function businessRunArtifactLinks(run) {
  const reports = run.artifactReports?.length ? run.artifactReports : [run.report].filter(Boolean);
  const artifacts = new Map();
  const registered = new Map();
  const declarations = new Map();
  for (const report of [...reports].sort((left, right) => (
    Date.parse(left.publishedAt || 0) - Date.parse(right.publishedAt || 0)
      || Number(left.revision || 0) - Number(right.revision || 0)
  ))) {
    const reportKey = report.reportKey || report.id || '';
    for (const artifact of report.artifacts || []) {
      const scopedArtifact = { ...artifact, reportKey };
      artifacts.set(reportArtifactIdentity(scopedArtifact), scopedArtifact);
    }
    for (const artifact of report.registeredArtifacts || []) {
      const scopedArtifact = { ...artifact, reportKey };
      registered.set(reportArtifactIdentity(scopedArtifact), scopedArtifact);
    }
    for (const artifact of report.artifactDeclarations || []) {
      const scopedArtifact = { ...artifact, reportKey };
      declarations.set(reportArtifactIdentity(scopedArtifact), scopedArtifact);
    }
  }
  return reportArtifactLinks(
    [...artifacts.values()], [...registered.values()], run.report?.status, [...declarations.values()],
  );
}

function businessRunIndexAt(runs, value, roundId = '') {
  const at = Date.parse(value || 0);
  let runIndex = -1;
  let latestStartedAt = -Infinity;
  runs.forEach((run, index) => {
    if (roundId && run.stepRun?.testRoundId !== roundId) return;
    const startedAt = Date.parse(run.startedAt || '');
    if (startedAt <= at && startedAt >= latestStartedAt) {
      latestStartedAt = startedAt;
      runIndex = index;
    }
  });
  return runIndex;
}

function failureAnalysisTime(value) {
  return value.observedAt || value.startedAt || value.finishedAt || value.publishedAt;
}

function failureAnalysisContext(runs, rounds, value) {
  const registeredIndex = value.stepRunId ? runs.findIndex(run => run.id === value.stepRunId) : -1;
  const roundId = value.testRoundId || runs[registeredIndex]?.stepRun?.testRoundId || '';
  const at = failureAnalysisTime(value);
  const runIndex = registeredIndex >= 0 ? registeredIndex : businessRunIndexAt(runs, at, roundId);
  const round = rounds.find(item => item.id === (roundId || runs[runIndex]?.stepRun?.testRoundId));
  return { runIndex, round, key: round ? `round:${round.id}` : `run:${runIndex}` };
}

function failureAnalysisTitle(runIndex, completed = false, runs = [], round = null) {
  if (!round && runIndex < 0) return tr(completed ? 'failureAnalysisCompleted' : 'failureAnalysis');
  const runTitle = round
    ? (round.kind === 'initial' ? tr('initialRegression') : `${tr('regressionRerun')} #${round.number}`)
    : businessRegressionTitle(runs[runIndex] || runIndex, runIndex);
  return `${runTitle} ${tr(completed ? 'failureAnalysisCompleted' : 'failureAnalysis')}`;
}

function businessRunsFinished(runs, rounds = []) {
  return rounds.length
    ? rounds.every(round => round.groups.every(group => ['succeeded', 'failed'].includes(group.status)))
    : runs.length > 0 && runs.every(run => run.finishedAt && !['pending', 'running'].includes(run.status));
}

function businessSummaryStage(task, runs, analysisReports, analysisExecution, pytestSummary = null) {
  const candidates = [];
  const latestRun = runs[runs.length - 1];
  if (latestRun) {
    const index = runs.length - 1;
    const running = ['pending', 'running'].includes(latestRun.status);
    candidates.push({
      at: latestRun.finishedAt || latestRun.startedAt,
      sortOrder: 10,
      title: businessRegressionTitle(latestRun, index),
      detail: running ? trf('runInProgress', { number: index + 1 }) : testRunSummary(latestRun),
      status: latestRun.status,
    });
  }
  const latestRunStartedAt = Date.parse(latestRun?.startedAt || 0);
  const analysisExecutionAt = Date.parse(analysisExecution?.startedAt || analysisExecution?.finishedAt || 0);
  if (analysisExecution && (!latestRun || analysisExecutionAt > latestRunStartedAt)) {
    const runIndex = businessRunIndexAt(runs, analysisExecution.startedAt || analysisExecution.finishedAt);
    candidates.push({
      at: analysisExecution.startedAt || analysisExecution.finishedAt,
      sortOrder: 20,
      title: failureAnalysisTitle(runIndex, false, runs),
      detail: tr('failureAnalysisPending'),
      status: ACTIVE_STATUSES.includes(task.status) ? 'running' : 'unknown',
    });
  }
  for (const report of analysisReports) {
    const at = failureAnalysisTime(report);
    const { runIndex } = failureAnalysisContext(runs, [], report);
    candidates.push({
      at,
      sortOrder: 30,
      title: failureAnalysisTitle(runIndex, true, runs),
      detail: failureAnalysisSummary(report),
      status: normalizedExecutionStatus(report.status),
    });
  }
  const taskIsActive = ACTIVE_STATUSES.includes(task.status);
  if (!taskIsActive && businessRunsFinished(runs) && (!pytestSummary?.available || pytestSummary.complete)) {
    return {
      title: tr('finalResult'),
      detail: businessFinalSummary(runs),
      status: latestRun.status,
    };
  }
  candidates.sort((left, right) => {
    const timeDifference = Date.parse(left.at || 0) - Date.parse(right.at || 0);
    return timeDifference || left.sortOrder - right.sortOrder;
  });
  return candidates[candidates.length - 1] || {
    title: tr('currentResult'), detail: tr('waitingForTestResult'), status: 'pending',
  };
}

function containsTestRequestDocument(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  const confluenceLink = /https?:\/\/[^\s"'<>]*(?:confluence|\/wiki\/(?:spaces|display|pages)\/|\/pages\/viewpage\.action)/i;
  if (confluenceLink.test(text)) return true;
  const requestLabel = /(?:提测(?:文档|报告|说明|申请单)|测试(?:申请|提测)(?:文档|报告|说明|单)?|test[- ]request(?:\s+(?:document|report|brief))?)/i;
  if (!requestLabel.test(text)) return false;
  return /(?:https?:\/\/\S+|(?:^|[\s"'(])(?:\/|\.\.?\/)?[^\s"'<>]+\.(?:md|pdf|docx?|xlsx?|pptx?|html?|txt|xmind)\b|(?:附件|attachment|文档|报告)\s*[:：]\s*\S+)/im.test(text);
}

function testRequestDocumentEvent(task, executions) {
  const taskText = [task?.name, task?.objective, task?.notes].filter(Boolean).join('\n');
  if (containsTestRequestDocument(taskText)) {
    return { at: task.createdAt, detail: task.name || task.objective || task.id };
  }
  const documentedExecution = [...(executions || [])]
    .filter((execution) => containsTestRequestDocument(execution.turnInput))
    .sort((left, right) => (
      Date.parse(left.startedAt || left.finishedAt || 0) - Date.parse(right.startedAt || right.finishedAt || 0)
    ))[0];
  if (!documentedExecution) return null;
  return {
    at: documentedExecution.startedAt || documentedExecution.finishedAt || task.createdAt,
    detail: task.name || task.objective || task.id,
  };
}

function scheduledFollowUpTimelineEvents(reports, externalAttempts, scheduledJobs) {
  const events = [];
  const attemptsById = new Map((externalAttempts || []).map((attempt) => [attempt.id, attempt]));
  const scheduledFollowUpKeys = new Set();
  for (const job of scheduledJobs || []) {
    const attempt = attemptsById.get(job.externalAttemptId);
    const label = attempt?.label || '';
    scheduledFollowUpKeys.add(`${label}\n${job.dueAt || ''}`);
    events.push({
      at: job.createdAt || job.updatedAt || job.dueAt,
      targetAt: job.dueAt,
      sortOrder: 40,
      title: tr('followupBooked'),
      detail: label,
      tone: 'info',
      kind: 'scheduled-follow-up',
    });
  }
  for (const report of latestReportRevisions(reports)) {
    const followUp = reportedScheduledFollowUp(report);
    if (!followUp) continue;
    const key = `${followUp.label}\n${followUp.dueAt}`;
    if (scheduledFollowUpKeys.has(key)) continue;
    scheduledFollowUpKeys.add(key);
    events.push({
      at: followUp.createdAt,
      targetAt: followUp.dueAt,
      sortOrder: 40,
      title: tr('followupBooked'),
      detail: followUp.label,
      tone: 'info',
      kind: 'scheduled-follow-up',
    });
  }
  return events;
}

function taskSummaryOutcome(task) {
  const outcomes = {
    idle: 'pending',
    queued: 'pending',
    running: 'running',
    recovering: 'running',
    stopping: 'running',
    waiting_scheduled: 'running',
    waiting_review: 'succeeded',
    waiting_input: 'blocked',
    completed: 'succeeded',
    failed: 'failed',
    interrupted: 'failed',
    stopped: 'cancelled',
  };
  return outcomes[task?.status] || 'unknown';
}

function taskSummaryDetail(task, reports = []) {
  const detail = String(task?.lastError || task?.summary || task?.objective || task?.notes || '-');
  if (!(reports || []).some(report => deploymentCategory(report))) return detail;
  const lines = detail.split(/\r?\n/)
    .filter(line => !/(?:^|[\s：:])(commit|head|image|镜像|appversion|docker|release[-_ ]?(?:prod|staging)|版本)(?:[\s：:=]|$)/i.test(line))
    .map(line => line
      .replace(/(?:commit|head|image|镜像|appversion|docker|版本)\s*[=:：]\s*\S+/ig, '')
      .replace(/\s{2,}/g, ' ')
      .trim())
    .filter(Boolean);
  return lines.join('\n').trim() || '-';
}

function generalTaskSummaryTimeline(task, reports, externalAttempts, scheduledJobs, executions, options = {}) {
  const events = [{
    at: task.createdAt,
    sortOrder: 0,
    title: tr('taskCreated'),
    detail: task.name || task.id,
    tone: 'info',
  }];
  const executionsById = new Map((executions || []).map((execution) => [execution.id, execution]));
  const timelineReports = businessTimelineReports(reports);

  for (const report of timelineReports) {
    const category = deploymentCategory(report);
    events.push({
      at: report.observedAt || report.publishedAt || task.updatedAt,
      sortOrder: 30,
      title: category ? deploymentTimelineTitle(report) : (report.title || tr('structuredResult')),
      detail: report.summary || reportMetricSummary(report) || tr('structuredResult'),
      status: normalizedExecutionStatus(report.status, report.primaryExecution?.exitCode),
      skillIds: [report.skillId].filter(Boolean),
    });
  }

  for (const attempt of canonicalBusinessAttempts(externalAttempts)) {
    const exitCode = externalAttemptExitCode(attempt);
    const status = normalizedExecutionStatus(attempt.status, exitCode);
    const result = attempt.result && typeof attempt.result === 'object' ? attempt.result : {};
    const linkedExecution = executionsById.get(attempt.sourceCommandExecutionId);
    events.push({
      at: attempt.finishedAt || attempt.lastCheckedAt || externalAttemptStartedAt(attempt) || attempt.createdAt,
      sortOrder: 20,
      title: attempt.label || tr('externalExecution'),
      detail: result.summary || result.message || (exitCode == null
        ? reportStatusPresentation(status).label
        : trf('exitCodeSummary', { code: exitCode })),
      status,
      skillIds: executionSkillIds(linkedExecution),
    });
  }

  events.push(...scheduledFollowUpTimelineEvents(reports, externalAttempts, scheduledJobs));
  const resultDetail = String(task.lastError || task.summary || '').trim();
  if (resultDetail) {
    events.push({
      at: task.lastFinishedAt || task.updatedAt || task.lastRunAt || task.createdAt,
      sortOrder: 100,
      title: tr(task.status === 'completed' ? 'finalResult' : 'currentResult'),
      detail: resultDetail,
      status: taskSummaryOutcome(task),
    });
  }
  events.sort((left, right) => {
    const timeDifference = Date.parse(left.at || 0) - Date.parse(right.at || 0);
    return timeDifference || left.sortOrder - right.sortOrder;
  });

  if (options.timelineOnly) return businessTimelinePageHtml(events);

  return `<section class="business-summary summary-only general-task-summary">
    <header class="business-summary-head">
      <div><span class="section-label">${escapeHtml(tr('currentStatus'))}</span><h3>${escapeHtml(statusLabel(task))}</h3></div>
      <span class="status-badge ${escapeHtml(statusClass(task))}">${escapeHtml(statusLabel(task))}</span>
      ${failureAnalysisReportLinks(reports)}
      <p>${escapeHtml(taskSummaryDetail(task, reports))}</p>
    </header>
    ${businessExecutionList(reports.filter(report => !deploymentCategory(report)), externalAttempts.filter(attempt => !deploymentCategory(attempt)))}
    ${options.includeTimeline === false ? '' : `<section class="business-milestones">
      <div class="business-summary-section-head"><span class="section-label">${escapeHtml(tr(timelineReports.some(deploymentCategory) ? 'businessTimeline' : 'taskTimeline'))}</span><strong>${events.length}</strong></div>
      <ol class="business-timeline">${businessTimelineHtml(events)}</ol>
    </section>`}
  </section>`;
}

function businessSummaryTimeline(task, reports, externalAttempts, scheduledJobs, executions, steps = [], pytestSummary = null, options = {}) {
  reports = reportsWithRegisteredArtifacts(reports, externalAttempts);
  const rounds = pytestSummary?.rounds || [];
  const feature = task.testType === 'feature';
  const collectionOnly = command => /(?:^|[\s"'])--(?:collect-only|co)(?=$|[\s"'=])/.test(String(command || ''));
  // Design receipts can contain "pytest" in their Skill name or file path.
  // Keep them in the trajectory without inventing a business test execution.
  const runReports = feature ? reports.filter(report => (
    !['workflow-progress', 'workflow-result'].includes(String(report.reportType || '').toLowerCase())
    && (isReportedTestResult(report) || !(report.artifacts || []).some(artifact => artifact.kind === 'feature-test-plan'))
    && !collectionOnly(report.primaryExecution?.command)
  )) : reports;
  const runAttempts = feature ? (externalAttempts || []).filter(attempt => !collectionOnly(attempt.command)) : externalAttempts;
  const runExecutions = feature ? (executions || []).filter(execution => !collectionOnly(execution.command)) : executions;
  const runs = testRoundRuns(businessTestRuns(runReports, runAttempts, runExecutions, steps), rounds);
  if (!runs.length && !rounds.length) {
    if (task.testType === 'feature' && !options.timelineOnly) {
      return `<section class="business-summary summary-only feature-test-summary-empty">
        <header class="business-summary-head"><h3>${escapeHtml(tr('featureSummaryUnexecuted'))}</h3>
        <p>${escapeHtml(tr('featureSummaryAwaitingResults'))}</p></header></section>`;
    }
    return generalTaskSummaryTimeline(task, reports, externalAttempts, scheduledJobs, executions, options);
  }
  const events = [];
  const requestDocument = testRequestDocumentEvent(task, executions);
  if (requestDocument) {
    events.push({
      ...requestDocument,
      sortOrder: 0,
      title: tr('requestReceived'),
      tone: 'info',
    });
  }
  runs.forEach((run, index) => {
    if (!run.startedAt) return;
    events.push({
      at: run.startedAt,
      sortOrder: 30,
      title: tr('testExecutionStarted'),
      detail: businessRegressionTitle(run, index),
      tone: 'info',
      skillIds: run.skillIds,
    });
  });
  const deploymentReports = businessTimelineReports(reports)
    .filter((report) => deploymentCategory(report));
  for (const report of deploymentReports) {
    events.push({
      at: report.observedAt || report.publishedAt,
      sortOrder: 20,
      title: deploymentTimelineTitle(report),
      detail: report.summary,
      status: normalizedExecutionStatus(report.status),
      skillIds: [report.skillId],
    });
  }

  const deploymentReportSkills = new Set(deploymentReports.map((report) => report.skillId));
  for (const execution of executions || []) {
    const deploymentSkillIds = executionSkillIds(execution).filter((skillId) => deploymentCategory({ skillId }));
    if (!deploymentSkillIds.length || deploymentSkillIds.some((skillId) => deploymentReportSkills.has(skillId))) continue;
    events.push({
      at: execution.finishedAt || execution.startedAt,
      sortOrder: 20,
      title: tr(deploymentCategory({ skillId: deploymentSkillIds[0] })),
      detail: trf('exitCodeSummary', { code: execution.exitCode == null ? '-' : execution.exitCode }),
      status: normalizedExecutionStatus(execution.status, execution.exitCode),
      skillIds: deploymentSkillIds,
    });
  }

  runs.forEach((run, index) => {
    const rerun = run.stepRun ? run.stepRun.runKind === 'rerun' : index > 0;
    if (run.finishedAt) {
      events.push({
        at: run.finishedAt,
        sortOrder: 50,
        title: tr(rerun ? 'rerunCompleted' : 'initialCompleted'),
        detail: testRunSummary(run),
        status: run.status,
        skillIds: run.skillIds,
      });
    }
  });

  events.push(...scheduledFollowUpTimelineEvents(reports, externalAttempts, scheduledJobs));

  const latestAnalysisReports = new Map();
  for (const report of [...(reports || [])].sort((left, right) => (
    Date.parse(left.publishedAt || 0) - Date.parse(right.publishedAt || 0)
  ))) {
    if (isFailureAnalysisReport(report)) latestAnalysisReports.set(report.reportKey, report);
  }
  const analysisReports = [...latestAnalysisReports.values()];
  const analysisReportScopes = new Set();
  for (const report of analysisReports) {
    const at = failureAnalysisTime(report);
    const scope = failureAnalysisContext(runs, rounds, report);
    analysisReportScopes.add(scope.key);
    events.push({
      at,
      sortOrder: 60,
      title: failureAnalysisTitle(scope.runIndex, true, runs, scope.round),
      detail: failureAnalysisSummary(report),
      status: normalizedExecutionStatus(report.status),
      skillIds: [report.skillId],
    });
  }
  const analysisExecutions = (executions || []).filter(isFailureAnalysisExecution).sort((left, right) => (
    Date.parse(left.startedAt || left.finishedAt || 0) - Date.parse(right.startedAt || right.finishedAt || 0)
  ));
  const latestAnalysisExecution = analysisExecutions[analysisExecutions.length - 1];
  const fallbackAnalysisExecutions = new Map();
  for (const execution of analysisExecutions) {
    const scope = failureAnalysisContext(runs, rounds, execution);
    if (!analysisReportScopes.has(scope.key) && !fallbackAnalysisExecutions.has(scope.key)) {
      fallbackAnalysisExecutions.set(scope.key, { execution, scope });
    }
  }
  for (const { execution, scope } of fallbackAnalysisExecutions.values()) {
    events.push({
      at: execution.startedAt || execution.finishedAt,
      sortOrder: 60,
      title: failureAnalysisTitle(scope.runIndex, false, runs, scope.round),
      detail: tr('failureAnalysisUnreported'),
      tone: 'info',
      skillIds: ['analyze-failures'],
    });
  }

  const terminalRuns = runs.filter((run) => run.finishedAt && !['pending', 'running'].includes(run.status))
    .sort((left, right) => Date.parse(left.finishedAt) - Date.parse(right.finishedAt));
  const latestCompletedRun = terminalRuns[terminalRuns.length - 1];
  const taskIsActive = ACTIVE_STATUSES.includes(task.status);
  if (latestCompletedRun && businessRunsFinished(runs, rounds)) {
    const countsComplete = rounds.length || pytestSummary?.available ? pytestSummary?.complete === true : true;
    const final = !taskIsActive && countsComplete;
    const at = [latestCompletedRun.finishedAt, task.lastFinishedAt, task.updatedAt].filter(Boolean)
      .sort((left, right) => Date.parse(left) - Date.parse(right)).at(-1);
    events.push({
      at: taskIsActive ? latestCompletedRun.finishedAt : at,
      sortOrder: 100,
      title: tr(final ? 'finalResult' : 'currentResult'),
      detail: taskIsActive ? testRunSummary(latestCompletedRun) : businessFinalSummary(runs),
      status: !taskIsActive && pytestSummary?.available ? finalPytestStatus(pytestSummary) : latestCompletedRun.status,
      skillIds: latestCompletedRun.skillIds,
    });
  }

  events.sort((left, right) => {
    const timeDifference = Date.parse(left.at || 0) - Date.parse(right.at || 0);
    return timeDifference || left.sortOrder - right.sortOrder;
  });
  if (rounds.length) return testRoundSummary(task, pytestSummary, runs, reports, events, options);
  if (options.timelineOnly) return businessTimelinePageHtml(events);
  const stage = businessSummaryStage(task, runs, analysisReports, latestAnalysisExecution, pytestSummary);
  const resultStatistics = stage.title === tr('finalResult') ? pytestResultSummaryHtml(pytestSummary, runs) : '';
  if (resultStatistics) stage.status = finalPytestStatus(pytestSummary);
  const stageStatus = reportStatusPresentation(stage.status);
  return `<section class="business-summary summary-only">
    <header class="business-summary-head">
      <div><span class="section-label">${escapeHtml(tr('currentStage'))}</span><h3>${escapeHtml(stage.title)}</h3></div>
      <span class="report-status tone-${escapeHtml(stageStatus.tone)}">${escapeHtml(stageStatus.label)}</span>
      ${failureAnalysisReportLinks(reports)}
      ${resultStatistics || `<p>${escapeHtml(stage.detail)}</p>`}
      ${resultStatistics ? `<details class="business-final-detail" data-detail-key="final-conclusion"><summary>${escapeHtml(tr('fullResultDetail'))}</summary><p>${escapeHtml(stage.detail)}</p></details>` : ''}
    </header>
    <section class="business-regressions">
      <div class="business-summary-section-head"><span class="section-label">${escapeHtml(tr('regressionRounds'))}</span><strong>${businessRegressionRounds(runs).length}</strong></div>
      ${runs.length ? `<div class="business-regression-list">${businessRegressionListHtml(runs)}</div>` : `<div class="business-summary-empty">${escapeHtml(tr('noPytestRuns'))}</div>`}
    </section>
    ${options.includeTimeline === false ? '' : businessTimelineSectionHtml(events)}
  </section>`;
}

function businessSummaryPage(task, reports, externalAttempts, scheduledJobs, executions, steps = [], pytestSummary = null) {
  return businessSummaryTimeline(task, reports, externalAttempts, scheduledJobs, executions, steps, pytestSummary, { includeTimeline: false });
}

function businessTimelinePage(task, reports, externalAttempts, scheduledJobs, executions, steps = [], pytestSummary = null) {
  return businessSummaryTimeline(task, reports, externalAttempts, scheduledJobs, executions, steps, pytestSummary, { timelineOnly: true });
}

function skillReportList(reports, steps = []) {
  if (!reports.length) return '';
  const runById = new Map(steps.flatMap(step => (step.runs || []).map(run => [run.id, run])));
  const groups = cards?.groupReports?.(reports, {
    rerunKeys: new Set(reports.filter(report => isRerunReport(report, runById)).map(report => report.reportKey || report.id)),
    rerunTitle: tr('rerunResults'), rerunSummary: count => trf('rerunReportsCombined', { count }),
    roundTitle: ({ kind, number }) => kind === 'initial' ? tr('initialRegression')
      : number ? `${tr('regressionRerun')} #${number}` : tr('rerunResults'),
  })
    || reports.map(report => ({ report, relatedReports: [] }));
  return `<section class="business-reports">
    <div class="business-reports-heading"><span class="section-label">${escapeHtml(tr('structuredReports'))}</span><strong>${groups.length}</strong></div>
    <div class="business-report-list">${groups.map(({ report, relatedReports }) => {
    const status = reportStatusPresentation(report.status);
    const card = cards?.definition(report.reportType)
      || { id: 'business', labels: { zh: '业务结果', en: 'Business result' } };
    const observed = report.observedAt
      ? `<span>${escapeHtml(tr('reportObservedAt'))} <time>${escapeHtml(formatTime(report.observedAt))}</time></span>`
      : '';
    const metrics = (report.metrics || []).length
      ? `<div class="report-metrics">${report.metrics.map((metric) => `<div class="report-metric tone-${escapeHtml(metric.tone || 'neutral')}"><span>${escapeHtml(metric.label)}</span><strong>${escapeHtml(reportDisplayValue(metric.value))}</strong></div>`).join('')}</div>`
      : '';
    const analysisLinks = failureAnalysisReportLinks([report, ...relatedReports]);
    return `<article class="business-report report-card-${escapeHtml(card.id)} report-status-${escapeHtml(report.status)}" data-report-key="${escapeHtml(report.reportKey || report.id || '')}">
      <header class="business-report-head">
        <div><div class="report-card-kicker"><span class="report-card-type">${escapeHtml(card.labels[state.lang])}</span>${report.skillId ? `<span class="report-skill">${escapeHtml(report.skillId)} <code>v${Number(report.skillVersion || 0)}</code></span>` : ''}</div><h3>${escapeHtml(report.title)}</h3></div>
        <span class="report-status tone-${escapeHtml(status.tone)}">${escapeHtml(status.label)}</span>
      </header>
      ${analysisLinks}
      <p class="business-report-summary">${escapeHtml(report.summary)}</p>
      ${metrics}
      ${reportGroupArtifactLinks(report, relatedReports, analysisLinks ? ['pytest-html'] : null)}
      ${reportExecutionDetails(report)}
      <div class="report-sections">${(report.sections || []).map(skillReportSection).join('')}</div>
      ${relatedReportDetails(relatedReports, report.reportKey || report.id)}
      ${report.presentationGroup ? '' : `<details class="report-raw"><summary>${escapeHtml(tr('reportRawPayload'))}</summary><pre>${escapeHtml(JSON.stringify(report, null, 2))}</pre></details>`}
      <div class="business-report-meta">${report.presentationGroup ? '' : `<span>${escapeHtml(tr('reportRevision'))} #${Number(report.revision || 0)}</span>`}${observed}<span>${escapeHtml(tr('reportPublishedAt'))} <time>${escapeHtml(formatTime(report.publishedAt))}</time></span></div>
    </article>`;
  }).join('')}</div>
  </section>`;
}

function reportGroupArtifactLinks(report, relatedReports, kinds = null) {
  const members = [report, ...relatedReports];
  const tagged = field => members.flatMap(member => (member[field] || []).filter(artifact => !kinds || kinds.includes(artifact.kind)).map(artifact => ({
    ...artifact, reportKey: member.reportKey, executionStatus: artifact.executionStatus || member.status,
  })));
  const managed = tagged('artifacts');
  const managedKeys = new Set(managed.map(reportArtifactIdentity));
  const seenUrls = new Set();
  const unique = artifacts => artifacts.filter(artifact => {
    if (!artifact.url) return true;
    if (seenUrls.has(artifact.url)) return false;
    seenUrls.add(artifact.url);
    return true;
  });
  return reportArtifactLinks(unique(managed), unique(tagged('registeredArtifacts')
    .filter(artifact => !managedKeys.has(reportArtifactIdentity(artifact)))),
  relatedReports.length ? '' : report.status, tagged('artifactDeclarations'));
}

function relatedReportDetails(reports, groupKey = '') {
  if (!reports.length) return '';
  return `<details data-detail-key="related:${escapeHtml(groupKey)}" class="report-section report-related"><summary>${escapeHtml(tr('reportRelatedDetails'))} (${reports.length})</summary>
    <div class="report-section-body">${reports.map(report => `<details class="report-section" data-related-report-key="${escapeHtml(report.reportKey)}" data-detail-key="report:${escapeHtml(report.reportKey)}">
      <summary><span>${escapeHtml(report.title)}</span><code>${escapeHtml(reportStatusPresentation(report.status).label)}</code></summary>
      <div class="report-section-body"><p>${escapeHtml(report.summary)}</p><p>${escapeHtml(reportMetricSummary(report))}</p>
      ${reportExecutionDetails(report)}${(report.sections || []).map(skillReportSection).join('')}
      <details class="report-raw"><summary>${escapeHtml(tr('reportRawPayload'))}</summary><pre>${escapeHtml(JSON.stringify(report, null, 2))}</pre></details></div>
    </details>`).join('')}</div></details>`;
}

function reportExecutionDetails(report) {
  const execution = report.primaryExecution;
  if (!execution?.command) return '';
  const fields = [
    ['runtimeWorkingDir', execution.workingDirectory],
    ['commandPath', execution.commandPath],
    ['exitCode', execution.exitCode],
    ['startedAtShort', execution.startedAt ? formatTime(execution.startedAt) : ''],
    ['finishedAtShort', execution.finishedAt ? formatTime(execution.finishedAt) : ''],
  ].filter(([, value]) => value != null && value !== '');
  return `<details class="report-section report-execution" data-detail-key="execution:${escapeHtml(report.reportKey || report.id || '')}"><summary>${escapeHtml(tr('reportExecution'))}</summary><div class="report-section-body">
    <pre class="business-command">${escapeHtml(execution.command)}</pre>
    <dl class="report-fields">${fields.map(([key, value]) => `<div><dt>${escapeHtml(tr(key))}</dt><dd><code>${escapeHtml(String(value))}</code></dd></div>`).join('')}</dl>
  </div></details>`;
}

function reportCoversExecution(report, attempt) {
  const id = report.executionEvidence?.externalAttemptId;
  if (id) return id === attempt.id;
  const execution = report.primaryExecution;
  if (execution?.commandPath && execution.commandPath === attempt.commandPath) return true;
  return Boolean(execution?.startedAt && attempt.startedAt
    && execution.startedAt === attempt.startedAt && execution.command === attempt.command);
}

function businessReportPage(reports, externalAttempts, steps = []) {
  reports = reportsWithRegisteredArtifacts(reports, externalAttempts);
  const unreported = externalAttempts.filter(attempt => !reports.some(report => reportCoversExecution(report, attempt)));
  const executions = businessExecutionList([], unreported);
  const reportList = skillReportList(reports, steps);
  if (!executions && !reportList) {
    return `<div class="empty-state">${escapeHtml(tr('noBusinessReports'))}</div>`;
  }
  const remaining = executions
    ? `<section class="unreported-executions"><h3>${escapeHtml(tr('unreportedExecutions'))}</h3>${executions}</section>`
    : '';
  return `<div class="business-report-page">${reportList}${remaining}</div>`;
}

function shortHash(value) {
  const hash = String(value || '');
  return hash ? hash.slice(0, 12) : '-';
}

function skillChipsHtml(skills, showEmpty = false) {
  if (!skills?.length) {
    return showEmpty ? `<span class="attribution-empty">${escapeHtml(tr('noAttributedSkills'))}</span>` : '';
  }
  return skills.map((skill) => `<span class="attribution-chip" title="${escapeHtml(`${tr('contentHash')}: ${skill.contentHash || '-'}`)}"><strong>${escapeHtml(skill.skillId)}</strong><code>v${Number(skill.version || 0)} · ${escapeHtml(shortHash(skill.contentHash))}</code></span>`).join('');
}

function skillAttributionBlock(execution) {
  const skills = execution.skills || [];
  const history = execution.skillAttributionHistory || [];
  const unresolved = execution.unresolvedSkillIds || [];
  const chips = skillChipsHtml(skills, true);
  const unresolvedNotice = unresolved.length
    ? `<div class="attribution-warning"><span>${escapeHtml(tr('unresolvedSkills'))}</span><code>${escapeHtml(unresolved.join(', '))}</code></div>`
    : '';
  const historyRows = history.map((item) => `<li>
    <span class="attribution-action ${escapeHtml(item.action)}">${escapeHtml(tr(item.action))}</span>
    <code>${escapeHtml(item.skillId)} · v${Number(item.version)} · ${escapeHtml(shortHash(item.contentHash))}</code>
    <span>${escapeHtml(tr(item.source === 'runtime' ? 'runtimeDeclared' : 'operatorCorrection'))}</span>
    <time>${escapeHtml(formatTime(item.ts))}</time>
    <p>${escapeHtml(item.reason || '-')}</p>
  </li>`).join('');
  return `<section class="skill-attribution">
    <div class="attribution-head"><span>${escapeHtml(tr('attributedSkills'))}</span><button class="button secondary small" data-action="correct-execution-skills" data-id="${escapeHtml(execution.id)}">${escapeHtml(tr('correctAttribution'))}</button></div>
    <div class="attribution-chips">${chips}</div>
    ${unresolvedNotice}
    ${historyRows ? `<details><summary>${escapeHtml(tr('attributionHistory'))} (${history.length})</summary><ol class="attribution-history">${historyRows}</ol></details>` : ''}
  </section>`;
}

function groupedBy(items, keyFor) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFor(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()];
}

function commandExecutionRun(execution) {
  const runtimeDirectory = execution.workingDirectoryReported
    ? execution.workingDirectory
    : tr('runtimeDirUnreported');
  return `<article class="execution-item command-run">
    <div class="execution-head">
      <div><code>${escapeHtml(execution.runtimeItemId || execution.id)}</code><span>${escapeHtml(execution.status || '-')}</span></div>
      <time>${escapeHtml(formatTime(execution.finishedAt || execution.startedAt))}</time>
    </div>
    <div class="execution-meta">
      <span>${escapeHtml(tr('attempt'))} #${Number(execution.attemptNo || 0)} <code>${escapeHtml(execution.attemptId)}</code></span>
      <span>${escapeHtml(tr('exitCode'))} <code>${execution.exitCode == null ? '-' : Number(execution.exitCode)}</code></span>
      <span>${escapeHtml(tr('runtimeWorkingDir'))} <code>${escapeHtml(runtimeDirectory || '-')}</code></span>
    </div>
    ${skillAttributionBlock(execution)}
    <details class="command-output"><summary>${escapeHtml(tr('commandOutput'))}</summary><pre>${escapeHtml(execution.output || '-')}</pre></details>
    <details><summary>${escapeHtml(tr('payload'))}</summary><pre>${escapeHtml(JSON.stringify(execution.rawEvent || {}, null, 2))}</pre></details>
  </article>`;
}

function executionCommandGroup(executions) {
  const primary = executions[0];
  const repeated = executions.length > 1
    ? `<span class="command-repeat">${escapeHtml(tr('repeatedRuns'))} × ${executions.length}</span>`
    : '';
  return `<section class="execution-command-group">
    <div class="command-group-head"><span>${escapeHtml(tr('fullCommand'))}</span>${repeated}</div>
    ${executionCommandDetails(primary.command, 'execution-command', primary.id)}
    <div class="execution-run-list">${executions.map(commandExecutionRun).join('')}</div>
  </section>`;
}

function executionTurnGroup(executions) {
  const primary = executions[0];
  const commandGroups = groupedBy(
    executions,
    (execution) => String(execution.command || '').trim() || execution.id,
  );
  const configuredDirectories = [...new Set(executions
    .map((execution) => execution.configuredWorkingDirectory)
    .filter(Boolean))];
  return `<section class="execution-turn-group">
    <header class="execution-turn-head">
      <div><span>TURN #${Number(primary.turnSequence || 0)}</span><code>${escapeHtml(primary.turnId)}</code><strong>${executions.length} ${escapeHtml(tr('executionRuns'))}</strong></div>
      <p>${escapeHtml(primary.turnInput || '-')}</p>
      ${configuredDirectories.length ? `<div class="execution-turn-directory"><span>${escapeHtml(tr('configuredWorkingDir'))}</span><code>${escapeHtml(configuredDirectories.join('\n'))}</code></div>` : ''}
    </header>
    <div class="execution-command-list">${commandGroups.map(executionCommandGroup).join('')}</div>
  </section>`;
}

function executionList(executions) {
  if (!executions.length) return `<div class="empty-state">${escapeHtml(tr('noExecutions'))}</div>`;
  const turns = groupedBy(executions, (execution) => execution.turnId || execution.id);
  return `<div class="execution-turn-list">${turns.map(executionTurnGroup).join('')}</div>`;
}

function skillInvocationList(invocations) {
  if (!invocations.length) return `<div class="empty-state">${escapeHtml(tr('noSkillInvocations'))}</div>`;
  return `<div class="execution-list skill-invocation-list">${invocations.map((invocation) => `
    <article class="execution-item skill-invocation-item">
      <div class="execution-head">
        <div><code>${escapeHtml(invocation.id)}</code><span class="status-badge ${escapeHtml(invocation.status)}">${escapeHtml(tr(invocation.status))}</span></div>
        <time>${escapeHtml(formatTime(invocation.finishedAt || invocation.startedAt))}</time>
      </div>
      <div class="execution-meta">
        <span>${escapeHtml(tr('attempt'))} <code>${escapeHtml(invocation.attemptId || '-')}</code></span>
        <span>${escapeHtml(tr('exitCode'))} <code>${invocation.exitCode == null ? '-' : Number(invocation.exitCode)}</code></span>
        ${invocation.signal ? `<span>${escapeHtml(tr('signal'))} <code>${escapeHtml(invocation.signal)}</code></span>` : ''}
        ${invocation.commandName ? `<span>${escapeHtml(tr('fullCommand'))} <code>${escapeHtml(invocation.commandName)}</code></span>` : ''}
      </div>
      <div class="attribution-chips">${skillChipsHtml(invocation.skills, true)}</div>
    </article>`).join('')}</div>`;
}

function agentRecordsList(worklogEvents, executions, invocations = []) {
  return `<div class="agent-records">
    <section class="agent-record-section">
      <header class="agent-record-section-head"><h3>${escapeHtml(tr('worklog'))}</h3></header>
      <div class="event-list">${worklogEventList(worklogEvents)}</div>
    </section>
    <section class="agent-record-section">
      <header class="agent-record-section-head"><h3>${escapeHtml(tr('skillInvocations'))}</h3></header>
      ${skillInvocationList(invocations)}
    </section>
    <section class="agent-record-section">
      <header class="agent-record-section-head"><h3>${escapeHtml(tr('commands'))}</h3></header>
      ${executionList(executions)}
    </section>
  </div>`;
}

function externalAttemptExitCode(attempt) {
  const value = attempt?.result?.exitCode;
  if (value == null || !Number.isInteger(Number(value))) return null;
  return Number(value);
}

function externalAttemptTiming(attempt) {
  const meta = attempt?.result?.meta || {};
  const startedAt = meta.started_at || meta.startedAt || attempt.startedAt || '';
  const finishedAt = meta.ended_at || meta.endedAt || meta.finished_at || meta.finishedAt
    || (attempt?.result?.terminal ? (attempt.finishedAt || attempt.lastCheckedAt || '') : '');
  const platformConfirmedAt = attempt.lastCheckedAt || attempt.finishedAt || '';
  return { startedAt, finishedAt, platformConfirmedAt };
}

function timestampsDiffer(left, right) {
  if (!left || !right) return false;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) return Math.abs(leftMs - rightMs) >= 1000;
  return String(left) !== String(right);
}

function trackingTime(label, value) {
  if (!value) return '';
  return `<span>${escapeHtml(label)}</span><time datetime="${escapeHtml(value)}">${escapeHtml(formatTimelineTime(value))}</time>`;
}

function scheduledJobPresentation(job, externalAttemptsById) {
  const externalAttempt = externalAttemptsById.get(job.externalAttemptId);
  const backgroundFinishedBeforeCheck = job.status === 'cancelled'
    && job.lastError === TERMINAL_BACKGROUND_SCHEDULE_MESSAGE
    && EXTERNAL_ATTEMPT_TERMINAL_STATUSES.has(externalAttempt?.status);
  if (backgroundFinishedBeforeCheck) {
    return {
      badgeClass: 'completed',
      statusLabel: tr('checkNotNeeded'),
      detailLabel: tr('scheduleOutcome'),
      detail: tr('backgroundAlreadyFinished'),
    };
  }
  return {
    badgeClass: job.status,
    statusLabel: tr(job.status),
    detailLabel: tr('attemptError'),
    detail: job.lastError,
  };
}

function backgroundTrackingList(externalAttempts, scheduledJobs) {
  if (!externalAttempts.length && !scheduledJobs.length) {
    return `<div class="empty-state">${escapeHtml(tr('noBackground'))}</div>`;
  }
  const externalAttemptsById = new Map(externalAttempts.map((attempt) => [attempt.id, attempt]));
  const jobsByExternalAttempt = new Map();
  const unlinkedJobs = [];
  scheduledJobs.forEach((job) => {
    if (!externalAttemptsById.has(job.externalAttemptId)) {
      unlinkedJobs.push(job);
      return;
    }
    const jobs = jobsByExternalAttempt.get(job.externalAttemptId) || [];
    jobs.push(job);
    jobsByExternalAttempt.set(job.externalAttemptId, jobs);
  });

  const scheduledJobHtml = (job) => {
    const presentation = scheduledJobPresentation(job, externalAttemptsById);
    const primaryTimeLabel = job.finishedAt
      ? tr(job.status === 'cancelled' ? 'scheduleResolvedAt' : 'scheduledFinishedAt')
      : tr('scheduledDueAt');
    const primaryTime = job.finishedAt || job.dueAt;
    return `
    <article class="execution-item tracking-item tracking-schedule-item">
      <div class="execution-head">
        <div><strong>${escapeHtml(tr('scheduledCheck'))}</strong><code>${escapeHtml(job.id)}</code><span class="status-badge ${escapeHtml(presentation.badgeClass)}">${escapeHtml(presentation.statusLabel)}</span></div>
        <div class="tracking-primary-time">${trackingTime(primaryTimeLabel, primaryTime)}</div>
      </div>
      <div class="execution-meta">
        ${job.externalAttemptId ? `<span>${escapeHtml(tr('linkedBackground'))} <code>${escapeHtml(job.externalAttemptId)}</code></span>` : ''}
        <span>${escapeHtml(tr('generation'))} #${Number(job.generation || 0)}.${Number(job.sequence || 0)}</span>
        <span>${escapeHtml(tr('scheduleAttempts'))} ${Number(job.attemptCount || 0)} / ${Number(job.maxAttempts || 0)}</span>
        ${job.finishedAt && job.dueAt ? `<span>${escapeHtml(tr('scheduledDueAt'))} <time datetime="${escapeHtml(job.dueAt)}">${escapeHtml(formatTimelineTime(job.dueAt))}</time></span>` : ''}
        ${job.commandId ? `<span>COMMAND <code>${escapeHtml(job.commandId)}</code></span>` : ''}
      </div>
      ${job.skills?.length ? `<div class="attribution-chips">${skillChipsHtml(job.skills)}</div>` : ''}
      ${presentation.detail ? `<div class="execution-context"><span>${escapeHtml(presentation.detailLabel)}</span><p>${escapeHtml(presentation.detail)}</p></div>` : ''}
    </article>`;
  };

  const attempts = externalAttempts.map((attempt) => {
    const exitCode = externalAttemptExitCode(attempt);
    const timing = externalAttemptTiming(attempt);
    const primaryTimeLabel = timing.finishedAt ? tr('processFinishedAt') : tr('processStartedAt');
    const primaryTime = timing.finishedAt || timing.startedAt;
    const platformConfirmation = timestampsDiffer(timing.finishedAt, timing.platformConfirmedAt)
      ? `<span>${escapeHtml(tr('platformConfirmedAt'))} <time datetime="${escapeHtml(timing.platformConfirmedAt)}">${escapeHtml(formatTimelineTime(timing.platformConfirmedAt))}</time></span>`
      : '';
    const executionTitle = isPytestCommand(attempt.command) ? tr('backgroundPytestExecution') : tr('externalExecution');
    const archiveStatus = attempt.archiveStatus === 'archived' ? tr('logArchived') : (attempt.archiveStatus || 'pending');
    const linkedJobs = (jobsByExternalAttempt.get(attempt.id) || []).map(scheduledJobHtml).join('');
    return `
    <section class="tracking-chain">
      <article class="execution-item tracking-item tracking-attempt-item">
        <div class="execution-head">
          <div><strong>${escapeHtml(executionTitle)}</strong><code>${escapeHtml(attempt.id)}</code><span class="status-badge ${escapeHtml(attempt.status)}">${escapeHtml(tr(attempt.status))}</span></div>
          <div class="tracking-primary-time">${trackingTime(primaryTimeLabel, primaryTime)}</div>
        </div>
        <div class="execution-meta">
          <span>${escapeHtml(tr('generation'))} #${Number(attempt.generation || 0)}</span>
          <span>${escapeHtml(tr('pid'))} <code>${attempt.pid == null ? '-' : Number(attempt.pid)}</code></span>
          <span>${escapeHtml(tr('exitCode'))} <code>${exitCode == null ? '-' : exitCode}</code></span>
          <span>${escapeHtml(tr('interval'))} ${Number(attempt.checkIntervalSeconds || 0)}s</span>
          <span>${escapeHtml(tr('archivePreservation'))} <code>${escapeHtml(archiveStatus)}</code></span>
          ${timing.finishedAt && timing.startedAt ? `<span>${escapeHtml(tr('processStartedAt'))} <time datetime="${escapeHtml(timing.startedAt)}">${escapeHtml(formatTimelineTime(timing.startedAt))}</time></span>` : ''}
          ${platformConfirmation}
        </div>
        ${attempt.skills?.length ? `<div class="attribution-chips">${skillChipsHtml(attempt.skills)}</div>` : ''}
        <div class="execution-context tracking-paths">
          <span>${escapeHtml(tr('commandPath'))}</span><code>${escapeHtml(attempt.commandPath || '-')}</code>
          <span>${escapeHtml(tr('logPath'))}</span><code>${escapeHtml(attempt.logPath || '-')}</code>
          <span>${escapeHtml(tr('donePath'))}</span><code>${escapeHtml(attempt.donePath || '-')}</code>
          <span>${escapeHtml(tr('statePath'))}</span><code>${escapeHtml(attempt.statePath || '-')}</code>
        </div>
        ${attempt.command ? `<div class="command-audit">${executionCommandDetails(attempt.command, 'business-command', attempt.id)}</div>` : ''}
        ${attempt.archivedLogSha256 ? `<div class="execution-context"><span>${escapeHtml(tr('archiveBytes'))}</span><code>${Number(attempt.archivedLogBytes || 0)}</code><span>${escapeHtml(tr('archiveSha256'))}</span><code>${escapeHtml(attempt.archivedLogSha256)}</code></div>` : ''}
        ${attempt.archiveError ? `<div class="execution-context"><span>${escapeHtml(tr('archiveError'))}</span><p>${escapeHtml(attempt.archiveError)}</p></div>` : ''}
        <a class="button secondary small tracking-log-link" target="_blank" rel="noopener" href="/api/sessions/${encodeURIComponent(state.currentTaskId)}/external-attempts/${encodeURIComponent(attempt.id)}/log">${escapeHtml(tr('viewFullLog'))}</a>
        ${attempt.lastObservation ? `<div class="execution-context"><span>${escapeHtml(tr('lastObservation'))}</span><p>${escapeHtml(attempt.lastObservation)}</p></div>` : ''}
      </article>
      ${linkedJobs}
    </section>`;
  }).join('');
  const jobs = unlinkedJobs.map(scheduledJobHtml).join('');
  return `<div class="execution-list tracking-list">${attempts}${jobs}</div>`;
}

const INLINE_ATTEMPT_OUTPUT_MAX_BYTES = 5 * 1024 * 1024;

function attemptOutputUrl(attemptId, stream, taskId = state.currentTaskId) {
  return `/api/sessions/${encodeURIComponent(taskId)}/attempts/${encodeURIComponent(attemptId)}/${stream}`;
}

function terminalViewer({ outputKind, stream, streamLabel, status, url }) {
  const outputAttribute = outputKind === 'external'
    ? 'data-external-output="log"'
    : `data-attempt-output="${stream}"`;
  return `<section class="attempt-terminal hidden" ${outputAttribute}>
    <div class="attempt-terminal-head">
      <div class="terminal-title">
        <i class="terminal-session-dot" aria-hidden="true"></i>
        <strong>${escapeHtml(streamLabel)}</strong>
        <span class="attempt-live-status" data-attempt-live-status>${escapeHtml(status || '-')}</span>
      </div>
      <a class="terminal-raw-link" target="_blank" rel="noopener" href="${escapeHtml(url)}">${escapeHtml(tr('openRawOutput'))}</a>
    </div>
    <div class="attempt-terminal-host hidden" data-terminal-host role="region" aria-label="${escapeHtml(streamLabel)}"></div>
    <pre class="attempt-terminal-fallback" data-terminal-fallback tabindex="0"></pre>
  </section>`;
}

function attemptOutputControl(attempt, stream) {
  const available = Boolean(attempt[`${stream}Available`]);
  if (!available) return '';
  const bytes = Math.max(0, Number(attempt[`${stream}Bytes`] || 0));
  const url = attemptOutputUrl(attempt.id, stream);
  const streamLabel = tr(stream === 'stdout' ? 'sessionStdout' : 'sessionStderr');
  if (bytes > INLINE_ATTEMPT_OUTPUT_MAX_BYTES) {
    return `<a class="button secondary small" target="_blank" rel="noopener" href="${escapeHtml(url)}">${escapeHtml(tr('openRawOutput'))} · ${escapeHtml(streamLabel)} · ${escapeHtml(formatBytes(bytes))}</a>`;
  }
  return `<div class="attempt-output-control">
    <button class="terminal-stream-toggle" type="button" data-action="view-attempt-output" data-output-kind="attempt" data-id="${escapeHtml(attempt.id)}" data-stream="${stream}" data-view-label="${escapeHtml(tr('viewInlineOutput'))}" data-hide-label="${escapeHtml(tr('hideInlineOutput'))}" aria-expanded="false">${escapeHtml(tr('viewInlineOutput'))} · ${escapeHtml(streamLabel)} · ${escapeHtml(formatBytes(bytes))}</button>
    ${terminalViewer({ outputKind: 'attempt', stream, streamLabel, status: attempt.status, url })}
  </div>`;
}

function attemptList(attempts) {
  if (!attempts.length) return `<div class="empty-state">${escapeHtml(tr('noAttempts'))}</div>`;
  return attempts.map((attempt) => `
    <article class="execution-item">
      <div class="execution-head">
        <div><code>${escapeHtml(attempt.id)}</code><span>${escapeHtml(attempt.status || '-')}</span></div>
        <time>${escapeHtml(formatTime(attempt.finishedAt || attempt.startedAt))}</time>
      </div>
      <div class="execution-meta">
        <span>TURN #${Number(attempt.turnSequence || 0)} <code>${escapeHtml(attempt.turnId)}</code></span>
        <span>${escapeHtml(tr('attempt'))} #${Number(attempt.attemptNo || 0)}</span>
        <span>${escapeHtml(tr('pid'))} <code>${attempt.pid == null ? '-' : Number(attempt.pid)}</code></span>
        <span>${escapeHtml(tr('exitCode'))} <code>${attempt.exitCode == null ? '-' : Number(attempt.exitCode)}</code></span>
        <span>${escapeHtml(tr('signal'))} <code>${escapeHtml(attempt.signal || '-')}</code></span>
      </div>
      <div class="execution-context"><span>${escapeHtml(tr('turnInput'))}</span><p>${escapeHtml(attempt.turnInput || '-')}</p></div>
      ${attempt.error && (!attempt.stdoutAvailable || Number(attempt.stdoutBytes || 0) > INLINE_ATTEMPT_OUTPUT_MAX_BYTES)
        ? `<div class="command-audit"><span>${escapeHtml(tr('attemptError'))}</span><pre>${escapeHtml(attempt.error)}</pre></div>`
        : ''}
      <div class="attempt-output-links">
        ${attemptOutputControl(attempt, 'stdout')}
        ${attemptOutputControl(attempt, 'stderr')}
      </div>
    </article>`).join('');
}

function externalOutputUrl(attemptId, taskId = state.currentTaskId) {
  return `/api/sessions/${encodeURIComponent(taskId)}/external-attempts/${encodeURIComponent(attemptId)}/log`;
}

function externalOutputControl(attempt) {
  const bytes = Math.max(0, Number(attempt.archivedLogBytes || 0));
  const url = externalOutputUrl(attempt.id);
  const streamLabel = `${tr('backgroundOutput')} · ${attempt.label || attempt.id}`;
  if (bytes > INLINE_ATTEMPT_OUTPUT_MAX_BYTES) {
    return `<a class="button secondary small" target="_blank" rel="noopener" href="${escapeHtml(url)}">${escapeHtml(tr('openRawOutput'))} · ${escapeHtml(streamLabel)} · ${escapeHtml(formatBytes(bytes))}</a>`;
  }
  return `<div class="attempt-output-control">
    <button class="terminal-stream-toggle" type="button" data-action="view-attempt-output" data-output-kind="external" data-id="${escapeHtml(attempt.id)}" data-stream="log" data-view-label="${escapeHtml(tr('viewInlineOutput'))}" data-hide-label="${escapeHtml(tr('hideInlineOutput'))}" aria-expanded="false">${escapeHtml(tr('viewInlineOutput'))} · ${escapeHtml(streamLabel)}${bytes ? ` · ${escapeHtml(formatBytes(bytes))}` : ''}</button>
    ${terminalViewer({ outputKind: 'external', stream: 'log', streamLabel, status: attempt.status, url })}
  </div>`;
}

function externalTerminalList(attempts) {
  return attempts.map((attempt) => {
    const exitCode = externalAttemptExitCode(attempt);
    return `
    <article class="execution-item tracking-item">
      <div class="execution-head">
        <div><strong>${escapeHtml(tr('backgroundOutput'))}</strong><code>${escapeHtml(attempt.id)}</code><span class="status-badge ${escapeHtml(attempt.status)}">${escapeHtml(attempt.status)}</span></div>
        <time>${escapeHtml(formatTime(attempt.finishedAt || attempt.lastCheckedAt || attempt.startedAt))}</time>
      </div>
      <div class="execution-meta">
        <span>${escapeHtml(tr('pid'))} <code>${attempt.pid == null ? '-' : Number(attempt.pid)}</code></span>
        <span>${escapeHtml(tr('exitCode'))} <code>${exitCode == null ? '-' : exitCode}</code></span>
        <span>${escapeHtml(tr('archivePreservation'))} <code>${escapeHtml(attempt.archiveStatus || 'pending')}</code></span>
      </div>
      ${attempt.command ? `<div class="command-audit">${executionCommandDetails(attempt.command, 'business-command', attempt.id)}</div>` : ''}
      <div class="attempt-output-links">${externalOutputControl(attempt)}</div>
    </article>`;
  }).join('');
}

function taskTerminalList(attempts, externalAttempts) {
  if (!attempts.length && !externalAttempts.length) {
    return `<div class="empty-state">${escapeHtml(tr('noAttempts'))}</div>`;
  }
  return `<div class="execution-list task-terminal-list">${attemptList(attempts)}${externalTerminalList(externalAttempts)}</div>`;
}

return { taskTerminalList, businessSummaryTimeline, businessSummaryPage, businessTimelinePage, businessReportPage, agentRecordsList, backgroundTrackingList };
}
