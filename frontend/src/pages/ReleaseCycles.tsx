import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Checkbox, Col, Collapse, Form, Input, Modal, Row, Select, Space, Spin, Switch, Typography } from 'antd';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { api, ApiError, unknownOutcome } from '../api/client';
import type { ReleaseCycle, Task } from '../api/types';
import { clientKey } from '../api/task-operations';
import { publishTask, queryClient, refreshTasks } from '../api/queries';
import { useTaskActions } from '../features/tasks/actions';
import { usePreferences } from '../app/preferences';
import { dashboardPollDelay } from '../features/tasks/model';
import { TaskCards } from '../features/tasks/components';
import { Analysis } from '../features/cycles/Analysis';
import type { CycleAnalysis } from '../features/cycles/trend';

interface Schedule { enabled?: boolean; nextRunAt?: string }
interface Cycle extends ReleaseCycle { createdAt: string; closedAt?: string; schedules?: Schedule[]; workflow?: string; lastTaskAt?: string }
interface Values { id: string; name: string; releaseKey: string; project: string; taskName: string; objective: string; testType: string; workingDir: string; workspaceMode: string; scheduleEnabled: boolean; cron: string; timezone: string; overlapPolicy: string; workflow: string }
interface Deletion { deleted?: boolean; historyRetained?: boolean; retainedTasks?: number; deletedTasks?: number; totalTasks?: number; lastError?: string }

export function ReleaseCyclesPage({ localTasks = [] }: { localTasks?: Task[] }) {
  const { t } = usePreferences();
  const { message, modal } = App.useApp();
  const actions = useTaskActions();
  const [search, setSearch] = useSearchParams();
  const selected = search.get('cycle') || '';
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [form] = Form.useForm<Values>();
  const scheduleEnabled = Form.useWatch('scheduleEnabled', form);
  const createIntent = useRef<{ payload: string; key: string } | null>(null);
  const deleteIntents = useRef(new Map<string, { createdAt: string; key: string }>());
  const runIntents = useRef(new Map<string, { createdAt: string; key: string }>());
  const cycles = useQuery({ queryKey: ['cycles'], queryFn: ({ signal }) => api<Cycle[]>('/api/release-cycles', { signal }),
    refetchInterval: query => query.state.data?.some(cycle => cycle.deletion) ? 2000 : 10000 });
  const persistedCycle = cycles.data?.find(value => value.id === selected);
  const localCycleTasks = useMemo(() => localTasks.filter(task => task.taskOrigin === 'release-cycle' && (task.releaseCycleId || task.releaseKey) === selected), [localTasks, selected]);
  const cycle: Cycle | undefined = persistedCycle || (selected && localCycleTasks.length ? { id: selected, createdAt: '',
    name: String(localCycleTasks[0].releaseCycleName || localCycleTasks[0].releaseKey || selected), releaseKey: localCycleTasks[0].releaseKey || selected, status: 'unknown' } : undefined);
  const tasks = useInfiniteQuery({ queryKey: ['cycle-tasks', selected, cycle?.createdAt], enabled: Boolean(persistedCycle), initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => api<Task[]>(`/api/release-cycles/${encodeURIComponent(selected)}/tasks?limit=100&offset=${pageParam}`, { signal }),
    getNextPageParam: (page, pages) => page.length === 100 ? pages.length * 100 : undefined,
    refetchInterval: query => cycle?.deletion ? 2000 : dashboardPollDelay(query.state.data?.pages.flat() || []) });
  const cycleTasks = useMemo(() => tasks.data?.pages.flat() || localCycleTasks, [tasks.data, localCycleTasks]);
  const analysis = useQuery({ queryKey: ['cycle-analysis', selected, cycle?.createdAt], enabled: Boolean(persistedCycle),
    queryFn: ({ signal }) => api<CycleAnalysis>(`/api/release-cycles/${encodeURIComponent(selected)}/analysis?testType=all`, { signal }),
    refetchInterval: () => dashboardPollDelay(cycleTasks) });
  const previousDeletions = useRef(new Map<string, string>());
  useEffect(() => {
    if (!cycles.data) return;
    for (const [id, createdAt] of previousDeletions.current) {
      if (!cycles.data.some(value => value.id === id && value.createdAt === createdAt)) {
        void queryClient.cancelQueries({ queryKey: ['dashboard'] }).then(refreshTasks);
      }
    }
    previousDeletions.current = new Map(cycles.data.filter(value => value.deletion).map(value => [value.id, value.createdAt]));
  }, [cycles.data]);
  const select = (id: string | null) => { const next = new URLSearchParams(search); if (id) next.set('cycle', id); else next.delete('cycle'); setSearch(next); };
  const refresh = () => Promise.all([cycles.refetch(), queryClient.invalidateQueries({ queryKey: ['cycle-tasks'] }), queryClient.invalidateQueries({ queryKey: ['cycle-analysis'] })]);
  const setPaused = async (value: Cycle, paused: boolean) => {
    if (busy.has(value.id)) return;
    setBusy(previous => new Set(previous).add(value.id));
    try {
      const updated = await api<Cycle>(`/api/release-cycles/${encodeURIComponent(value.id)}/${paused ? 'pause' : 'resume'}`, {
        method: 'POST', headers: { 'X-Release-Cycle-Created-At': value.createdAt },
      });
      queryClient.setQueryData<Cycle[]>(['cycles'], current => current?.map(item => item.id === updated.id ? updated : item));
      message.success(t(paused ? 'releaseCyclePaused' : 'releaseCycleResumed'));
      await refresh();
    } catch (error) { message.error((error as Error).message); }
    finally { setBusy(previous => { const next = new Set(previous); next.delete(value.id); return next; }); }
  };
  const start = async (value: Cycle) => {
    if (busy.has(value.id)) return;
    let intent = runIntents.current.get(value.id);
    const storageKey = `codex-cycle-run:${value.id}:${value.createdAt}`;
    if (!intent || intent.createdAt !== value.createdAt) {
      let key = '';
      try { key = sessionStorage.getItem(storageKey) || ''; } catch { /* Storage is optional. */ }
      intent = { createdAt: value.createdAt, key: key || clientKey('release-cycle-run:') };
      runIntents.current.set(value.id, intent);
      try { sessionStorage.setItem(storageKey, intent.key); } catch { /* The in-memory intent handles retries. */ }
    }
    const key = intent.key;
    const clear = () => {
      if (runIntents.current.get(value.id)?.key === key) runIntents.current.delete(value.id);
      try { if (sessionStorage.getItem(storageKey) === key) sessionStorage.removeItem(storageKey); } catch { /* Optional storage. */ }
    };
    setBusy(previous => new Set(previous).add(value.id));
    try {
      const task = await api<Task>(`/api/release-cycles/${encodeURIComponent(value.id)}/tasks`, {
        method: 'POST', headers: { 'Idempotency-Key': intent.key, 'X-Release-Cycle-Created-At': value.createdAt }, body: {},
      });
      clear(); publishTask(task); actions.openTask(task);
      message.success(t('taskStarted')); await Promise.all([refresh(), refreshTasks()]);
    } catch (error) {
      if (!unknownOutcome(error) && !(error instanceof ApiError && Number(error.status) >= 500)) clear();
      message.error((error as Error).message);
    }
    finally { setBusy(previous => { const next = new Set(previous); next.delete(value.id); return next; }); }
  };
  const close = (value: Cycle) => modal.confirm({ title: t('confirmCloseReleaseCycle', { name: value.name }), okText: t('closeReleaseCycle'), cancelText: t('cancel'),
    onOk: async () => { try { await api(`/api/release-cycles/${encodeURIComponent(value.id)}/close`, { method: 'POST', headers: { 'X-Release-Cycle-Created-At': value.createdAt } }); await refresh(); } catch (error) { message.error((error as Error).message); throw error; } } });
  const reopen = (value: Cycle) => {
    let restoreSchedules = false;
    return modal.confirm({
      title: t('confirmReopenReleaseCycle', { name: value.name }),
      content: value.schedules?.length ? <Checkbox onChange={event => { restoreSchedules = event.target.checked; }}>{t('restoreReleaseCycleSchedules')}</Checkbox> : undefined,
      okText: t('reopenReleaseCycle'), cancelText: t('cancel'),
      onOk: async () => {
        try {
          await api(`/api/release-cycles/${encodeURIComponent(value.id)}/reopen`, {
            method: 'POST', headers: { 'X-Release-Cycle-Created-At': value.createdAt }, body: { restoreSchedules, closedAt: value.closedAt },
          });
          message.success(t('releaseCycleReopened'));
          await refresh();
        } catch (error) { message.error((error as Error).message); throw error; }
      },
    });
  };
  const controls = (value: Cycle) => <>
    {value.status === 'active' && <><Button size="small" type="primary" title={t('cycleManualScheduleHint')} disabled={Boolean(value.deletion) || busy.has(value.id)} onClick={() => void start(value)}>{t('runReleaseCycle')}</Button>
      <Button size="small" disabled={Boolean(value.deletion) || busy.has(value.id)} onClick={() => void setPaused(value, true)}>{t('pauseReleaseCycle')}</Button></>}
    {value.status === 'paused' && <Button size="small" type="primary" title={t('cycleResumeScheduleHint')} disabled={busy.has(value.id)} onClick={() => void setPaused(value, false)}>{t('resumeReleaseCycle')}</Button>}
    {value.status === 'closed' && <Button size="small" disabled={Boolean(value.deletion) || busy.has(value.id)} onClick={() => reopen(value)}>{t('reopenReleaseCycle')}</Button>}
    {['active', 'paused'].includes(value.status) && <Button size="small" disabled={Boolean(value.deletion) || busy.has(value.id)} onClick={() => close(value)}>{t('closeReleaseCycle')}</Button>}
  </>;
  const remove = (value: Cycle) => modal.confirm({ title: t('confirmDeleteReleaseCycle', { name: value.name }), okText: t('delete'), cancelText: t('cancel'), okButtonProps: { danger: true },
    onOk: async () => {
      let intent = deleteIntents.current.get(value.id);
      if (!intent || intent.createdAt !== value.createdAt) { intent = { createdAt: value.createdAt, key: clientKey('release-cycle-delete:') }; deleteIntents.current.set(value.id, intent); }
      setBusy(previous => new Set(previous).add(value.id));
      let committed = false;
      try {
        const result = await api<Deletion>(`/api/release-cycles/${encodeURIComponent(value.id)}`, { method: 'DELETE',
          headers: { 'Idempotency-Key': intent.key, 'X-Release-Cycle-Created-At': intent.createdAt } });
        if (result.historyRetained || Number(result.retainedTasks || 0) > 0) throw new ApiError(t('cycleDeletionLegacy'), 409);
        committed = true; deleteIntents.current.delete(value.id);
        queryClient.setQueryData<Cycle[]>(['cycles'], current => current?.flatMap(item => item.id !== value.id || item.createdAt !== value.createdAt ? [item]
          : result.deleted ? [] : [{ ...item, status: 'deleting', deletion: result as Record<string, unknown> }]));
        if (result.deleted && selected === value.id) select(null);
        message.success(t(result.deleted ? 'releaseCycleDeleted' : 'cycleDeletionStarted'));
        await queryClient.cancelQueries({ queryKey: ['dashboard'] });
        await Promise.all([refresh(), refreshTasks()]);
      } catch (error) {
        if (!committed && !unknownOutcome(error)) deleteIntents.current.delete(value.id);
        message.error(committed ? t('cycleDeletionRefreshFailed') : (error as Error).message);
        if (!committed) throw error;
      } finally { setBusy(previous => { const next = new Set(previous); next.delete(value.id); return next; }); }
    },
  });
  const save = async (values: Values) => {
    if (saving) return;
    const payload = { id: values.id.trim(), name: values.name.trim(), releaseKey: values.releaseKey.trim(), project: values.project.trim() || 'cloudRecord', workflow: values.workflow.trim() || 'full-release-regression',
      taskTemplate: { name: values.taskName.trim(), objective: values.objective.trim(), testType: values.testType,
        workingDir: values.workingDir.trim() || '.', workspaceMode: values.workspaceMode, sourceMode: values.workspaceMode === 'session-clone' ? 'session-clone' : 'shared-repo', autoResume: true, maxRetries: 2 },
      ...(values.scheduleEnabled ? { schedule: { cron: values.cron.trim(), timezone: values.timezone.trim(), overlapPolicy: values.overlapPolicy } } : {}) };
    const serialized = JSON.stringify(payload);
    if (createIntent.current?.payload !== serialized) createIntent.current = { payload: serialized, key: clientKey('release-cycle-create:') };
    setSaving(true); let committed = false;
    try {
      const saved = await api<Cycle>('/api/release-cycles', { method: 'POST', headers: { 'Idempotency-Key': createIntent.current.key }, body: payload });
      committed = true; setCreating(false); message.success(t('releaseCycleCreated'));
      await cycles.refetch(); select(saved.id);
    } catch (error) { message.error(committed ? t('cycleCreateRefreshFailed') : (error as Error).message); }
    finally { setSaving(false); }
  };
  return <section id="view-release-cycles" className="view active">
    <div className="section-toolbar"><Typography.Text type="secondary">{t('releaseCyclesNote')}</Typography.Text><Space>
      <Button loading={cycles.isFetching} onClick={() => void refresh()}>{t('refreshReleaseCycles')}</Button>
      <Button type="primary" onClick={() => { createIntent.current = null; form.resetFields(); form.setFieldsValue({ id: clientKey('cycle-') }); setCreating(true); }}>{t('newReleaseCycle')}</Button>
    </Space></div>
    {cycles.error && <Alert type="error" title={cycles.error.message} />}
    <div className="release-cycle-grid">{(cycles.data || []).map(value => {
      const schedule = value.schedules?.find(item => item.enabled) || value.schedules?.[0];
      const deletion = value.deletion as Deletion | undefined;
      return <article className={`release-cycle-card ${value.status === 'active' ? 'active' : 'closed'}`} key={`${value.id}:${value.createdAt}`}>
        <div className="task-card-overline"><span className="task-project-badge">{String(value.project || 'cloudRecord')}</span><span className={`status-badge ${deletion ? 'stopping' : value.status === 'active' ? 'running' : value.status === 'paused' ? 'waiting_input' : 'completed'}`}>{t(deletion ? 'cycleDeleting' : value.status === 'active' ? 'releaseCycleActive' : value.status === 'paused' ? 'releaseCyclePaused' : 'releaseCycleClosed')}</span></div>
        <h3>{value.name}</h3><p><code>{value.releaseKey}</code></p>
        <dl className="release-cycle-meta"><div><dt>{t('taskCountLabel')}</dt><dd>{t('releaseCycleTaskCount', { count: value.taskCount || 0 })}</dd></div>
          <div><dt>{t('nextRun')}</dt><dd>{value.status === 'active' && schedule?.enabled ? schedule.nextRunAt || '-' : '-'}</dd></div><div><dt>{t('lastRun')}</dt><dd>{value.lastTaskAt || '-'}</dd></div><div><dt>{t('cycleWorkflow')}</dt><dd>{value.workflow || '-'}</dd></div></dl>
        {deletion && <p role="status">{t('cycleDeletionProgress', { deleted: deletion.deletedTasks || 0, total: deletion.totalTasks || 0 })}{deletion.lastError && ` · ${t('cycleDeletionRetry')}`}</p>}
        <div className="release-cycle-actions"><Button size="small" aria-expanded={selected === value.id} aria-controls="releaseCycleTaskSection" onClick={() => select(selected === value.id ? null : value.id)}>{t(selected === value.id ? 'collapseReleaseCycle' : 'open')}</Button>{controls(value)}
          <Button size="small" danger disabled={Boolean(deletion) || busy.has(value.id)} onClick={() => remove(value)}>{t('deleteReleaseCycle')}</Button></div>
      </article>;
    })}{!cycles.isPending && !cycles.data?.length && <div className="empty-state span-all">{t('noReleaseCycles')}</div>}</div>
    {cycle && <section id="releaseCycleTaskSection" className="workspace-section" role="region" aria-label={cycle.name}>
      <div className="section-head"><div><span className="section-label">{t('releaseCycleTasksLabel')}</span><h2>{cycle.name} · {cycle.releaseKey}</h2></div>
        <div className="toolbar-actions"><Button onClick={() => select(null)}>{t('collapseReleaseCycle')}</Button>{controls(cycle)}
          {persistedCycle && <Button danger disabled={Boolean(cycle.deletion) || busy.has(cycle.id)} onClick={() => remove(cycle)}>{t('deleteReleaseCycle')}</Button>}</div>
      </div>
      {cycle.status === 'paused' && <Alert type="info" title={t('releaseCyclePauseHint')} />}
      {tasks.error && <Alert type="error" title={tasks.error.message} />}
      <section className="release-cycle-analysis">{Boolean(persistedCycle) && analysis.isPending && <Spin />}{analysis.error ? <Alert type="error" title={analysis.error.message} /> : <Analysis analysis={analysis.data} />}</section>
      <div className="release-cycle-task-groups">{(['feature', 'regression'] as const).map(kind => {
        const items = cycleTasks.filter(task => (task.testType || 'regression') === kind);
        return <section className="release-cycle-task-list" key={kind}><div className="release-cycle-task-list-head"><h3>{t(kind === 'feature' ? 'featureTest' : 'regressionTest')} {t('task')}</h3><span className={`task-test-type ${kind}`}>{items.length}</span></div>
          <div className="task-grid large"><TaskCards tasks={items} layout="list" /></div>
        </section>;
      })}</div>
      {tasks.hasNextPage && <div className="load-more-row"><Button loading={tasks.isFetchingNextPage} onClick={() => void tasks.fetchNextPage()}>{t('loadMore')}</Button></div>}
    </section>}
    <Modal open={creating} title={t('newReleaseCycle')} width={850} confirmLoading={saving} onCancel={() => setCreating(false)} onOk={() => form.submit()} okText={t('cycleSavedOnly')} cancelText={t('cancel')}>
      <Form form={form} layout="vertical" onFinish={save} initialValues={{ name: '', releaseKey: '', project: 'cloudRecord', testType: 'regression', taskName: t('cycleTaskNameDefault'), objective: '', workingDir: '.', workspaceMode: 'session-clone', scheduleEnabled: false, cron: '0 23 * * *', timezone: 'Asia/Shanghai', overlapPolicy: 'queue', workflow: 'full-release-regression' }}>
        <Typography.Paragraph type="secondary">{t('cycleFormNote')}</Typography.Paragraph>
        <Row gutter={16}>{(['name', 'releaseKey', 'project', 'taskName'] as const).map(name => <Col xs={24} md={12} key={name}><Form.Item name={name} label={t({ name: 'cycleName', releaseKey: 'releaseKey', project: 'taskProject', taskName: 'cycleTaskName' }[name])} rules={[{ required: name !== 'project' }]}><Input maxLength={name === 'releaseKey' ? 200 : 160} /></Form.Item></Col>)}</Row>
        <Form.Item name="objective" label={t('cycleTaskObjective')} rules={[{ required: true }]}><Input.TextArea rows={5} maxLength={524288} /></Form.Item>
        <Row gutter={16}><Col xs={24} md={12}><Form.Item name="testType" label={t('taskTestType')}><Select options={['regression', 'feature'].map(value => ({ value, label: t(value === 'feature' ? 'featureTest' : 'regressionTest') }))} /></Form.Item></Col>
          <Col xs={24} md={12}><Form.Item name="workingDir" label={t('workspace')}><Input maxLength={4096} /></Form.Item></Col></Row>
        <Form.Item name="workspaceMode" label={t('workspaceMode')}><Select options={['session-clone', 'shared'].map(value => ({ value, label: t(value === 'shared' ? 'sharedWorkspace' : 'sessionCloneWorkspace') }))} /></Form.Item>
        <Form.Item name="scheduleEnabled" valuePropName="checked" label={t('enableCycleSchedule')}><Switch /></Form.Item>
        {scheduleEnabled && <Row gutter={16}><Col span={12}><Form.Item name="cron" label={t('cycleCron')} rules={[{ required: true }]}><Input /></Form.Item></Col><Col span={12}><Form.Item name="timezone" label={t('cycleTimezone')} rules={[{ required: true }]}><Input /></Form.Item></Col>
          <Col span={24}><Form.Item name="overlapPolicy" label={t('cycleOverlap')}><Select options={['queue', 'skip', 'parallel'].map(value => ({ value, label: t(`cycleOverlap${value[0].toUpperCase()}${value.slice(1)}`) }))} /></Form.Item></Col></Row>}
        <Collapse items={[{ key: 'advanced', forceRender: true, label: t('cycleAdvanced'), children: <><Form.Item name="id" label={t('cycleId')} rules={[{ required: true }, { pattern: /^[a-z0-9][a-z0-9_-]{0,63}$/ }]}><Input maxLength={64} /></Form.Item>
          <Form.Item name="workflow" label={t('cycleWorkflow')}><Input /></Form.Item></> }]} />
      </Form>
    </Modal>
  </section>;
}
