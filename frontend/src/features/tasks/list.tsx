import { useMemo } from 'react';
import { Alert, Button, Select, Spin } from 'antd';
import type { Task } from '../../api/types';
import { usePreferences } from '../../app/preferences';
import { useTaskActions } from './actions';
import { chooseNewestTask, compareNames, filterTasks } from './model';
import type { TaskFilters } from './model';
import { useTaskFilters } from './filters';
import { HistoryRows, TaskCards } from './components';
import { useTaskList } from '../../api/queries';

export function TasksPage({ tasks, projects: knownProjects, tags: knownTags }: { tasks: Task[]; projects?: string[]; tags?: string[] }) {
  const { t } = usePreferences();
  const { openEditor } = useTaskActions();
  const [filter, setFilter] = useTaskFilters();
  const query = useTaskList(filter);
  const dashboardTasks = new Map(tasks.map(task => [task.id, task]));
  const loaded = (query.data?.pages.flatMap(page => page.tasks) || tasks).map(task => dashboardTasks.has(task.id)
    ? chooseNewestTask(task, dashboardTasks.get(task.id)!) : task);
  const visible = useMemo(() => filterTasks(loaded, filter), [loaded, filter]);
  const projects = [...(knownProjects || new Set(tasks.map(task => task.project || 'cloudRecord')))].sort(compareNames);
  const tags = knownTags || [...new Set(tasks.flatMap(task => task.tags || []))].sort();
  const select = (field: keyof TaskFilters, label: string, values: { value: string; label: string }[]) => <label className="task-filter-field"><span>{label}</span><Select
    aria-label={label} placeholder={t({ project: 'allProjects', tag: 'allTags', testType: 'allTestTypes', origin: 'allTaskOrigins' }[field as 'project' | 'tag' | 'testType' | 'origin'])} allowClear showSearch value={filter[field] || undefined}
    options={values} onChange={value => setFilter({ ...filter, [field]: value || '' })} /></label>;
  return <section id="view-tasks" className="view active">
    <div className="section-toolbar task-list-toolbar"><div className="segmented" aria-label={t('navTasks')}>
      {(['current', 'running', 'history'] as const).map(status => <button key={status} className={filter.status === status ? 'active' : ''} aria-pressed={filter.status === status}
        onClick={() => setFilter({ ...filter, status })}>{t({ current: 'filterCurrent', running: 'filterRunning', history: 'filterHistory' }[status])}</button>)}
    </div><div className="task-classification-filters">
      {select('project', t('taskProjectFilter'), projects.map(value => ({ value, label: value })))}
      {select('tag', t('taskTagFilter'), tags.map(value => ({ value, label: value })))}
      {select('testType', t('taskTestTypeFilter'), [{ value: 'feature', label: t('featureTest') }, { value: 'regression', label: t('regressionTest') }])}
      {select('origin', t('taskOriginFilter'), [{ value: 'standalone', label: t('standaloneTask') }, { value: 'release-cycle', label: t('releaseCycleTask') }])}
    </div><Button type="primary" onClick={() => openEditor()}>{t('newTask')}</Button></div>
    <div className="task-list-caption"><span>{t('taskListDescription')}</span><span>{t('taskListCount', { count: visible.length })}</span></div>
    {query.error && <Alert type="error" title={query.error.message} />}
    {query.isPending && <Spin />}
    <div className={`task-grid large${filter.status === 'history' ? ' history-mode' : ''}`}>
      {!visible.length ? <div className="empty-state">{t(filter.status === 'history' ? 'noHistory' : 'noCurrentTasks')}</div>
        : filter.status === 'history' ? <HistoryRows tasks={visible} /> : <TaskCards tasks={visible} layout="list" />}
    </div>
    {query.hasNextPage && <div className="load-more-row"><Button aria-label={t('loadMore')} disabled={query.isFetchingNextPage}
      loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t('loadMore')}</Button></div>}
  </section>;
}
