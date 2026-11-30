import type { ReactNode } from 'react';
import { Alert, Button } from 'antd';
import { Link, useParams } from 'react-router';
import type { Dashboard, Task } from '../api/types';
import { usePreferences } from '../app/preferences';
import { HistoryRows, TaskCards } from '../features/tasks/components';
import { useTaskActions } from '../features/tasks/actions';
import { chooseNewestTask, compareNames, isActiveTask, isReviewTask, needsRecovery, sortTasks } from '../features/tasks/model';
import { AuditEvents } from '../components/AuditEvents';
import { useTaskList } from '../api/queries';

function SectionHeading({ label, title, action }: { label: string; title: string; action?: ReactNode }) {
  return <div className="section-head"><div><span className="section-label">{label}</span><h2>{title}</h2></div>{action}</div>;
}

export function Overview({ dashboard }: { dashboard?: Dashboard }) {
  const { t } = usePreferences();
  const tasks = sortTasks(dashboard?.sessions || []);
  const current = tasks.filter(task => task.status !== 'completed');
  const history = tasks.filter(task => task.status === 'completed');
  const businesses = (dashboard?.taskCatalog?.businesses.filter(item => item.current > 0).map(item => item.project)
    || [...new Set(current.map(task => task.project || 'cloudRecord'))]).sort(compareNames);
  return <section id="view-overview" className="view active">
    <div className="overview-summary"><div className="metric-grid">
      {[['current', 'currentSessions'], ['working', 'activeSessions'], ['history', 'completedSessions'], ['skills', 'skills']].map(([label, key]) =>
        <div className="metric" key={key}><span>{t(label)}</span><strong>{dashboard?.stats?.[key] || 0}</strong></div>)}
    </div><details className="overview-guide"><summary><span>{t('workbenchGuide')}</span><span aria-hidden="true">⌄</span></summary><div className="summary-copy">
      <span className="section-label">{t('executionMode')}</span><h2>{t('overviewHeadline')}</h2><p>{t('overviewDescription')}</p>
    </div></details></div>
    <section className="workspace-section"><SectionHeading label={t('businessWorkspace')} title={t('businessEntriesHeading')} />
      <div className="task-grid overview-task-grid"><div className={`overview-business-entry-list${businesses.length < 3 ? ' no-scroll' : ''}`}>
        {businesses.map(business => {
          const items = current.filter(task => (task.project || 'cloudRecord') === business);
          const cycles = new Set(items.filter(task => task.taskOrigin === 'release-cycle').map(task => task.releaseCycleId || task.releaseKey));
          const waiting = items.filter(isReviewTask).length;
          const failed = items.filter(needsRecovery).length;
          const aggregate = dashboard?.taskCatalog?.businesses.find(item => item.project === business);
          const status = (aggregate?.failed ?? failed) ? 'failed' : (aggregate?.active ?? items.filter(isActiveTask).length) ? 'running' : (aggregate?.waiting ?? waiting) ? 'waiting_review' : 'completed';
          return <Link className={`overview-business-entry ${status}`} key={business} to={`/business/${encodeURIComponent(business)}`}>
            <span className="overview-business-entry-accent" /><span className="overview-business-entry-main"><span className="section-label">{t('businessResult')}</span><strong>{business}</strong><small>{t('overviewCycleHint')}</small></span>
            <span className="overview-business-entry-metrics">{([['businessCurrentTasks', aggregate?.current ?? items.length], ['businessWaitingTasks', aggregate?.waiting ?? waiting], ['businessFailedTasks', aggregate?.failed ?? failed], ['businessVersionCycles', aggregate?.cycles ?? cycles.size]] as const).map(([key, count]) => <span key={key}><b>{count}</b><small>{t(key)}</small></span>)}</span>
            <span className="overview-business-entry-arrow">→</span>
          </Link>;
        })}
        {!businesses.length && <div className="empty-state span-all">{t('noCurrentTasks')}</div>}
      </div></div>
    </section>
    <section className="workspace-section overview-recent-tasks-section"><SectionHeading label={t('liveFloor')} title={t('recentTasksHeading')} action={<Link className="text-button" to="/tasks">{t('viewAllTasks')}</Link>} />
      <div className="task-grid overview-recent-task-grid"><TaskCards tasks={current.slice(0, 8)} /></div>
    </section>
    <div className="overview-secondary"><section className="history-section"><SectionHeading label={t('completedSessions')} title={t('recentHistory')} action={<Link className="text-button" to="/tasks?filter=history">{t('viewHistory')}</Link>} />
      <div className="history-list">{history.length ? <HistoryRows tasks={history.slice(0, 6)} /> : <div className="empty-state">{t('noHistory')}</div>}</div>
    </section><section className="audit-strip"><SectionHeading label={t('recentActivity')} title={t('recentOperations')} action={<Link className="text-button" to="/audit">{t('viewAll')}</Link>} />
      <div className="event-list compact-list"><AuditEvents events={(dashboard?.recentAudit || []).slice(0, 8)} /></div>
    </section></div>
  </section>;
}

export function BusinessPage({ tasks, catalog }: { tasks: Task[]; catalog?: Dashboard['taskCatalog'] }) {
  const { business = '' } = useParams();
  const { t } = usePreferences();
  const { openEditor } = useTaskActions();
  const query = useTaskList({ status: 'current', project: business, tag: '', testType: '', origin: '' });
  const dashboardTasks = new Map(tasks.map(task => [task.id, task]));
  const selected = sortTasks((query.data?.pages.flatMap(page => page.tasks) || tasks).map(task => dashboardTasks.has(task.id) ? chooseNewestTask(task, dashboardTasks.get(task.id)!) : task)
    .filter(task => task.status !== 'completed' && (task.project || 'cloudRecord') === business));
  const aggregate = catalog?.businesses.find(item => item.project === business);
  const standalone = selected.filter(task => task.taskOrigin !== 'release-cycle');
  const grouped = new Map<string, Task[]>();
  for (const task of selected.filter(task => task.taskOrigin === 'release-cycle')) {
    const id = task.releaseCycleId || task.releaseKey || 'cycle';
    grouped.set(id, [...(grouped.get(id) || []), task]);
  }
  const cycles = (catalog?.releaseCycles?.filter(cycle => cycle.project === business) || [...grouped].map(([id, items]) => ({
    id, name: items[0].releaseCycleName || items[0].releaseKey || id, releaseKey: items[0].releaseKey || '', current: items.length,
    feature: items.filter(task => task.testType === 'feature').length, regression: items.filter(task => task.testType !== 'feature').length,
    latestTaskAt: items[0].createdAt,
  }))).sort((left, right) => Date.parse(right.latestTaskAt) - Date.parse(left.latestTaskAt) || compareNames(left.id, right.id));
  return <section id="view-business" className="view active"><div className="business-page-shell">
    <header className="business-page-header"><div><Link className="text-button business-back-button" to="/overview">← {t('businessBackToOverview')}</Link>
      <span className="section-label">{t('businessWorkspace')}</span><h2>{business}</h2><p>{t('businessWorkspaceSubtitle')}</p>
    </div><Button type="primary" onClick={() => openEditor(null, business)}>{t('newTask')}</Button></header>
    {query.error && <Alert type="error" title={query.error.message} />}
    <div className="business-page-metrics">{([['businessCurrentTasks', aggregate?.current ?? selected.length], ['businessWaitingTasks', aggregate?.waiting ?? selected.filter(isReviewTask).length],
      ['businessFailedTasks', aggregate?.failed ?? selected.filter(needsRecovery).length], ['businessVersionCycles', aggregate?.cycles ?? cycles.length]] as const)
      .map(([key, count]) => <div key={key}><span>{t(key)}</span><strong>{count}</strong></div>)}</div>
    <section className="business-page-section"><header className="business-page-section-head"><div><span className="section-label">{t('businessCycleTasks')}</span><h3>{t('overviewCycleHint')}</h3></div><span className="overview-section-count">{cycles.length}</span></header>
      <div className="business-cycle-entry-list">{cycles.map(cycle => <Link className="business-cycle-entry" key={cycle.id} to={`/release-cycles?cycle=${encodeURIComponent(cycle.id)}`}>
        <span className="business-cycle-entry-main"><strong>{cycle.name}</strong><code>{cycle.releaseKey}</code></span>
        <span className="business-cycle-entry-meta"><span className="task-test-type feature">{t('featureTest')} {cycle.feature}</span><span className="task-test-type regression">{t('regressionTest')} {cycle.regression}</span><b>{cycle.current}</b></span><span className="business-cycle-entry-arrow">↗</span>
      </Link>)}{!cycles.length && <div className="empty-state">{t('businessNoCycles')}</div>}</div>
    </section>
    <section className="business-page-section"><header className="business-page-section-head"><div><span className="section-label">{t('businessStandaloneTasks')}</span><h3>{t('overviewStandaloneHint')}</h3></div><span className="overview-section-count">{standalone.length}</span></header>
      <div className="task-grid overview-task-group-grid">{standalone.length ? <TaskCards tasks={standalone} /> : <div className="empty-state span-all">{t('businessNoTasks')}</div>}</div>
    </section>
    {query.hasNextPage && <div className="load-more-row"><Button aria-label={t('loadMore')} disabled={query.isFetchingNextPage}
      loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t('loadMore')}</Button></div>}
  </div></section>;
}
