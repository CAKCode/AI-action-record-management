import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Collapse, Descriptions, Input, Modal, Space, Spin, Tabs, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { queryClient, useTask } from '../../api/queries';
import type { Task, TaskTab } from '../../api/types';
import { usePreferences } from '../../app/preferences';
import { TaskStatus } from '../../components/TaskStatus';
import { TaskProgress } from '../../components/TaskProgress';
import { AuditEvents } from '../../components/AuditEvents';
import { createReportPresenter } from '../reports/presenter.js';
import { ReportContent } from '../reports/ReportContent';
import { useTaskActions } from './actions';
import { AttributionEditor } from './AttributionEditor';
import { TestMediaCleanup } from './TestMediaCleanup';
import { Classification } from './components';
import { FeatureWorkflowSummary } from './FeatureWorkflow';
import { loadDetail } from './detail-data';
import type { DetailData } from './detail-data';
import { dashboardPollDelay, isActiveTask, isReviewTask, isTaskDeleting } from './model';

const TerminalPanel = lazy(() => import('../terminal/TerminalPanel').then(module => ({ default: module.TerminalPanel })));
const TABS: [TaskTab, string][] = [['business-summary', 'businessSummary'], ['business-reports', 'businessReports'], ['task-terminal', 'taskTerminal'],
  ['agent-records', 'agentRecords'], ['background', 'background'], ['operations', 'operations']];

function TaskMetadata({ task, data }: { task: Task; data?: DetailData }) {
  const { t } = usePreferences();
  const processes = new Map<string, { label: string; id: string; pid: number; group: number; status: string }>();
  const add = (label: string, id: string, pid: unknown, group: unknown, status: string) => {
    if (!Number.isInteger(Number(pid)) || Number(pid) < 2) return;
    const key = `${pid}:${group || pid}`;
    if (!processes.has(key)) processes.set(key, { label, id, pid: Number(pid), group: Number(group || pid), status });
  };
  add('Task Turn', task.id, task.currentPid, task.currentProcessGroupId, task.status);
  add('CLI', task.id, task.interactiveCli?.pid, task.interactiveCli?.processGroupId, task.status);
  for (const attempt of data?.attempts || []) if (attempt.status === 'running') add('Task Attempt', attempt.id, attempt.pid, attempt.processGroupId, attempt.status);
  for (const attempt of data?.externalAttempts || []) if (attempt.status === 'running') add(attempt.label || 'Background', attempt.id, attempt.pid, attempt.processGroupId, attempt.status);
  const pairs: [string, unknown][] = [['sessionId', task.id], ['taskProject', task.project || 'cloudRecord'], ['releaseKey', task.releaseKey], ['scheduledFor', task.scheduledFor],
    ['taskTags', task.tags?.join(', ')], ['workspace', task.workingDir || '.'], ['workspaceMode', task.workspaceMode], ['sourceMode', task.sourceMode], ['sourceCommit', task.sourceCommit],
    ['archiveState', task.workspaceMode === 'session-clone' ? task.archiveState : null], ['sessionRoot', task.sessionRoot], ['notes', task.notes], ['runCount', task.runCount || 0],
    ['recoveryAttempts', `${task.recoveryCount || 0} / ${task.maxRetries || 0}`], ['activeBackground', task.activeExternalAttempts], ['activeSchedules', task.activeScheduledJobs],
    ['nextCheck', task.nextScheduledAt], ['createdAt', task.createdAt], ['finishedAt', task.status === 'completed' ? task.archivedAt || task.lastFinishedAt : null]];
  return <aside className="task-context">
    <Typography.Title level={5}>{t('taskContext')}</Typography.Title><Typography.Paragraph className="pre-wrap">{task.objective || '-'}</Typography.Paragraph>
    <TaskProgress task={task} compact />
    <Descriptions column={1} size="small" items={[
      { key: 'status', label: t('status'), children: <TaskStatus task={task} /> },
      ...(processes.size ? [{ key: 'processes', label: t('processIdentity'), children: <Space orientation="vertical">{[...processes.values()].map(value => <div key={`${value.pid}:${value.group}`}>
        <Tag color={value.status === 'stopping' ? 'warning' : 'processing'}>{t(value.status === 'stopping' ? 'processStopping' : 'processRegistered')}</Tag>
        <div>{value.label} <Typography.Text code>PID {value.pid} · {t('processGroup')} {value.group}</Typography.Text></div>
      </div>)}</Space> }] : []),
      ...pairs.filter(([, value]) => value !== undefined && value !== null && value !== '').map(([key, value]) => ({ key, label: t(key), children: <span className="pre-wrap">{String(value)}</span> })),
      ...(task.sourceCommit ? [{ key: 'source', label: t('sourceMode'), children: <a target="_blank" rel="noopener" href={`/source-viewer.html?task=${encodeURIComponent(task.id)}`}>{t('viewSource')}</a> }] : []),
    ]} />
  </aside>;
}

function DetailBody({ task, tab, onTab, onClose }: { task: Task; tab: TaskTab; onTab: (tab: TaskTab) => void; onClose: () => void }) {
  const { locale, t } = usePreferences();
  const actions = useTaskActions();
  const [offset, setOffset] = useState(0);
  const [input, setInput] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [managingMedia, setManagingMedia] = useState(false);
  const data = useQuery({ queryKey: ['task-detail', task.id, task.createdAt, tab, offset], enabled: tab !== 'task-terminal',
    queryFn: ({ signal }) => loadDetail(task.id, tab, offset, signal),
    refetchInterval: query => {
      const backgroundActive = tab === 'background' && (Number(task.activeExternalAttempts || 0) > 0
        || Number(task.activeScheduledJobs || 0) > 0 || query.state.data?.externalAttempts.some(value => value.status === 'running')
        || query.state.data?.scheduledJobs.some(value => ['pending', 'leased', 'dispatched'].includes(String(value.status))));
      if (backgroundActive) return 2000;
      return offset === 0 && tab !== 'task-terminal' && (['business-summary', 'business-reports'].includes(tab) || isActiveTask(task))
        ? dashboardPollDelay([task]) : false;
    },
  });
  useEffect(() => { void queryClient.invalidateQueries({ queryKey: ['task-detail', task.id, task.createdAt] }); }, [task.id, task.createdAt, task.status]);
  const html = useMemo(() => {
    if (!data.data) return '';
    const value = data.data;
    const presenter = createReportPresenter({ locale, taskId: task.id, translate: key => t(key), executions: value.executions });
    if (tab === 'business-summary') return presenter.businessSummaryPage(task, value.reports, value.externalAttempts, value.scheduledJobs, value.executions, value.steps, value.pytestSummary);
    if (tab === 'business-reports') return presenter.businessTimelinePage(task, value.reports, value.externalAttempts, value.scheduledJobs, value.executions, value.steps, value.pytestSummary);
    if (tab === 'agent-records') return presenter.agentRecordsList(value.events, value.executions, value.invocations) + presenter.taskTerminalList(value.attempts, []);
    if (tab === 'background') return presenter.backgroundTrackingList(value.externalAttempts, value.scheduledJobs);
    return '';
  }, [data.data, tab, task, locale, t]);
  const send = async () => {
    if (isActiveTask(task) || task.enabled === false || task.status === 'completed' || actions.busy.has(task.id)) return;
    const submitted = input.trim();
    try { await actions.run(task, submitted); setInput(value => value.trim() === submitted ? '' : value); setExpanded(false); }
    catch { /* Keep the user's prompt available after a failed request. */ }
  };
  const archived = task.status === 'completed';
  const correctingExecution = data.data?.executions.find(value => value.id === correcting);
  return <>
    <header className="modal-head task-detail-head"><div><div className="detail-title-line"><h2>{task.name}</h2><TaskStatus task={task} /></div><div className="detail-subline"><code>{task.id}</code><Classification task={task} /></div></div>
    <div className="detail-actions"><Button size="small" aria-expanded={contextExpanded} onClick={() => setContextExpanded(value => !value)}>{t(contextExpanded ? 'hideTaskContext' : 'showTaskContext')}</Button>
      {archived && <Button size="small" type="primary" onClick={() => void actions.operate(task, 'restore').catch(() => {})}>{t('restoreArchived')}</Button>}
      {isReviewTask(task) && <Button size="small" type="primary" onClick={() => void actions.operate(task, 'complete').catch(() => {})}>{t('complete')}</Button>}
      {isActiveTask(task) && task.status !== 'stopping' && <Button size="small" danger onClick={() => void actions.operate(task, 'stop').catch(() => {})}>{t('stop')}</Button>}
      {!isActiveTask(task) && <details className="toolbar-menu detail-tools"><summary className="button secondary small">{t('moreActions')}<span aria-hidden="true">⌄</span></summary><div className="toolbar-menu-panel">
        {!archived && <Button size="small" onClick={() => actions.openEditor(task)}>{t('edit')}</Button>}
        {(archived || task.persistentSessionKey || task.bridgeSessionKey) && <Button size="small" onClick={() => void actions.operate(task, 'reset').catch(() => {})}>{t('resetSession')}</Button>}
        <Button size="small" onClick={() => setManagingMedia(true)}>{t('testMediaCleanup')}</Button>
        <Button size="small" danger onClick={() => void actions.operate(task, 'delete').catch(() => {})}>{t('deleteTaskArtifacts')}</Button>
      </div></details>}
      <button className="icon-button" aria-label={t('close')} onClick={onClose}>×</button>
    </div></header>
    {task.deletion?.state === 'failed' && <Alert type="error" title={t('taskDeletionFailed')} description={task.deletion.error} />}
    <div className={`task-detail-layout${contextExpanded ? ' show-context' : ''}`}>
      <TaskMetadata task={task} data={data.data} />
      <section className="task-detail-console">
        <Tabs activeKey={tab} onChange={key => { setOffset(0); onTab(key as TaskTab); }} destroyOnHidden items={TABS.map(([key, label]) => ({ key, label: t(label), children: key === tab ? <>
          {key === 'task-terminal' ? <Suspense fallback={<Spin />}><TerminalPanel task={task} /></Suspense> : <>
            {data.error && <Alert type="error" title={data.error.message} />}
            {data.isPending ? <Spin /> : <div className="task-detail-output">
              {key === 'business-summary' && task.testType === 'feature' && <FeatureWorkflowSummary task={task} />}
              {key === 'operations' ? <AuditEvents events={data.data?.events || []} />
              : <ReportContent html={html} taskId={task.id} onCorrectExecution={setCorrecting} />}</div>}
            {['operations', 'agent-records', 'background'].includes(key) && <Space className="block-gap">{offset > 0 && <Button onClick={() => setOffset(value => Math.max(0, value - 50))}>{t('newer')}</Button>}
              {data.data?.hasOlder && <Button onClick={() => setOffset(value => value + 50)}>{t('older')}</Button>}</Space>}
          </>}
        </> : null }))} />
        {!archived && tab !== 'task-terminal' && <Collapse activeKey={expanded ? ['prompt'] : []} onChange={keys => setExpanded(keys.includes('prompt'))} items={[{ key: 'prompt', label: t('nextInstruction'), children: <Space orientation="vertical" className="full-width">
          <Typography.Text type="secondary">{t(task.enabled === false ? 'disabledHint' : task.status === 'waiting_scheduled' ? 'scheduledHint' : isActiveTask(task) ? 'runningHint' : isReviewTask(task) ? 'reviewHint' : task.persistentSessionKey ? 'recoverHint' : 'waitingStart')}</Typography.Text>
          <Input.TextArea aria-label={t('nextInstruction')} rows={3} maxLength={524288} disabled={isActiveTask(task) || task.enabled === false} placeholder={t('continuePlaceholder')} value={input} onChange={event => setInput(event.target.value)} />
          <Button type="primary" loading={actions.busy.has(task.id)} disabled={isActiveTask(task) || task.enabled === false} onClick={() => void send()}>{t(isReviewTask(task) ? 'continueTask' : task.persistentSessionKey ? 'recoverTask' : 'startTask')}</Button>
        </Space> }]} />}
      </section>
    </div>
    {correctingExecution && <AttributionEditor task={task} execution={correctingExecution} onClose={() => setCorrecting(null)} />}
    {managingMedia && <TestMediaCleanup task={task} onClose={() => setManagingMedia(false)} />}
  </>;
}

export function TaskDetail() {
  const { t } = usePreferences();
  const [search, setSearch] = useSearchParams();
  const id = search.get('task');
  const query = useTask(id);
  const candidate = search.get('tab');
  const tab = TABS.some(([key]) => key === candidate) ? candidate as TaskTab : 'business-summary';
  const close = () => { const next = new URLSearchParams(search); next.delete('task'); next.delete('tab'); setSearch(next); };
  const changeTab = (value: TaskTab) => { const next = new URLSearchParams(search); next.set('tab', value); setSearch(next, { replace: true }); };
  return <Modal open={Boolean(id)} title={query.data?.name || id}
    onCancel={close} closable={!query.data} footer={null} width="min(1440px, calc(100vw - 96px))" centered transitionName="" maskTransitionName="" keyboard={tab !== 'task-terminal'} destroyOnHidden className="task-detail-modal">
    {query.error && <Alert type="error" title={query.error.message} />}
    {query.isPending ? <Spin /> : query.data && (isTaskDeleting(query.data) ? <>
      <Alert type={query.data.deletion?.state === 'recovering' ? 'warning' : 'info'} title={t(query.data.deletion?.state === 'recovering' ? 'taskDeleteRecovering' : 'taskDeleting')}
        description={query.data.deletion?.error || t('taskDeletionBackgroundHint')} />
      <Button className="block-gap" onClick={close}>{t('close')}</Button>
    </> : <DetailBody key={`${query.data.id}:${query.data.createdAt}`} task={query.data} tab={tab} onTab={changeTab} onClose={close} />)}
  </Modal>;
}
