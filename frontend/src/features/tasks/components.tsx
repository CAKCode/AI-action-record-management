import { Button, Listy } from 'antd';
import type { Task } from '../../api/types';
import { usePreferences } from '../../app/preferences';
import { TaskStatus } from '../../components/TaskStatus';
import { TaskProgress } from '../../components/TaskProgress';
import { useTaskActions } from './actions';
import { isActiveTask, isTaskDeleting, needsRecovery, statusKey } from './model';

export function Classification({ task, showProject = true }: { task: Task; showProject?: boolean }) {
  const { t } = usePreferences();
  const origin = task.taskOrigin === 'release-cycle' ? 'release-cycle' : 'standalone';
  const kind = task.testType === 'feature' ? 'feature' : 'regression';
  return <span className="task-classification">
    {showProject && <span className="task-project-badge">{task.project || 'cloudRecord'}</span>}
    <span className={`task-origin-badge ${origin}`}>{t(origin === 'release-cycle' ? 'releaseCycleTask' : 'standaloneTask')}</span>
    <span className={`task-test-type ${kind}`}>{t(kind === 'feature' ? 'featureTest' : 'regressionTest')}</span>
    {(task.tags || []).map(tag => <span className="task-tag" key={tag}>{tag}</span>)}
  </span>;
}

export function TaskButtons({ task }: { task: Task }) {
  const { t } = usePreferences();
  const actions = useTaskActions();
  if (isTaskDeleting(task)) return <div className="card-actions"><Button size="small" onClick={() => actions.openTask(task)}>{t('viewProgress')}</Button></div>;
  const recovery = !isActiveTask(task) && task.status !== 'completed' && !['waiting_review', 'waiting_input'].includes(task.status) && needsRecovery(task);
  return <div className="card-actions">
    <Button size="small" onClick={() => actions.openTask(task, 'business-reports')}>{t('taskReports')}</Button>
    <Button size="small" onClick={() => actions.openTask(task, 'task-terminal')}>{t('terminal')}</Button>
    {isActiveTask(task) ? <Button danger size="small" loading={actions.busy.has(task.id)} disabled={task.status === 'stopping'}
      onClick={() => void actions.operate(task, 'stop').catch(() => {})}>{t('stop')}</Button>
      : <Button type="primary" size="small" loading={actions.busy.has(task.id)} disabled={recovery && task.enabled === false}
        onClick={() => recovery ? void actions.run(task).then(updated => actions.openTask(updated)).catch(() => {}) : actions.openTask(task)}>
        {t(recovery ? 'recover' : ['waiting_review', 'waiting_input'].includes(task.status) ? 'reviewTask' : 'start')}</Button>}
  </div>;
}

export function TaskCard({ task, layout = 'grid' }: { task: Task; layout?: 'grid' | 'list' }) {
  const { t, locale } = usePreferences();
  const { openTask } = useTaskActions();
  const grid = layout === 'grid';
  return <article className={`task-card${grid ? ' task-card-grid' : ''} ${statusKey(task)}`}>
    {grid && <button type="button" className="card-hit" aria-label={`${t('open')} ${task.name}`} onClick={() => openTask(task)} />}
    {grid && <div className="task-card-overline"><span className="task-project-badge">{task.project || 'cloudRecord'}</span><TaskStatus task={task} /></div>}
    <div className="task-row-main"><div className="task-card-head"><div className="task-identity">
      <span className="session-symbol">S</span><div><h3><button className="task-title-button" onClick={() => openTask(task)}>{task.name}</button></h3><code>{task.id}</code></div>
    </div></div>
      <Classification task={task} showProject={!grid} />
      <TaskProgress task={task} compact={!grid} />
      {task.deletion?.error && <p role="status">{task.deletion.error}</p>}
      {!grid && <details className="task-description"><summary><span className="task-objective-label">{t('taskObjective')}</span>
        <span className="task-objective-preview">{task.objective || task.summary || '-'}</span><span className="objective-expand">{t('expandObjective')}</span><span className="objective-collapse">{t('collapseObjective')}</span>
      </summary><p className="task-objective">{task.objective || task.summary || '-'}</p></details>}
    </div>
    <div className="task-row-status">{!grid && <TaskStatus task={task} />}<dl className="session-meta">
      <div><dt>{t('workspace')}</dt><dd>{task.workingDir || '.'}</dd></div><div><dt>{t('runCount')}</dt><dd>{task.runCount || 0}</dd></div>
      {(grid || task.nextScheduledAt) && <div><dt>{t('nextCheck')}</dt><dd>{task.nextScheduledAt ? new Date(task.nextScheduledAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US') : '-'}</dd></div>}
    </dl></div>
    <TaskButtons task={task} />
  </article>;
}

export function TaskCards({ tasks, layout = 'grid' }: { tasks: Task[]; layout?: 'grid' | 'list' }) {
  const { t } = usePreferences();
  if (!tasks.length) return <div className="empty-state span-all">{t('noCurrentTasks')}</div>;
  return <Listy className="task-component-list" items={tasks} rowKey={task => `${task.id}:${task.createdAt}`} virtual={false} rowHoverable={false}
    styles={{ root: { display: 'contents', font: 'inherit' }, item: { display: 'contents' } }} itemRender={task => <TaskCard task={task} layout={layout} />} />;
}

export function HistoryRow({ task }: { task: Task }) {
  const { locale } = usePreferences();
  const { openTask } = useTaskActions();
  const finished = task.archivedAt || task.lastFinishedAt;
  return <button className="history-row" onClick={() => openTask(task)}><span className="history-mark">S</span>
    <span className="history-main"><strong>{task.name}</strong><small>{task.summary || task.objective || '-'}</small><Classification task={task} /></span>
    <span className="history-session">{task.id}</span><span className="history-time">{finished ? new Date(finished).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US') : '-'}</span><TaskStatus task={task} />
  </button>;
}

export function HistoryRows({ tasks }: { tasks: Task[] }) {
  return <Listy className="task-component-list" items={tasks} rowKey={task => `${task.id}:${task.createdAt}`} virtual={false} rowHoverable={false}
    styles={{ root: { display: 'contents', font: 'inherit' }, item: { display: 'contents' } }} itemRender={task => <HistoryRow task={task} />} />;
}
