import { lazy, Suspense, useMemo, useRef, useState } from 'react';
import { App as AntApp, Button, ConfigProvider, Spin, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import enUS from 'antd/locale/en_US';
import { HashRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient, useDashboard } from '../api/queries';
import { api } from '../api/client';
import { usePreferences, PreferencesProvider } from './preferences';
import { AuthGate } from './AuthGate';
import { TaskActionsProvider, useTaskActions } from '../features/tasks/actions';
import { Overview, BusinessPage } from '../pages/Overview';
import { TaskFiltersProvider } from '../features/tasks/filters';
import { compareNames, sortTasks } from '../features/tasks/model';

const TasksPage = lazy(() => import('../features/tasks/list').then(module => ({ default: module.TasksPage })));
const SkillsPage = lazy(() => import('../pages/Skills').then(module => ({ default: module.SkillsPage })));
const ReleaseCyclesPage = lazy(() => import('../pages/ReleaseCycles').then(module => ({ default: module.ReleaseCyclesPage })));
const RuntimePage = lazy(() => import('../pages/Runtime').then(module => ({ default: module.RuntimePage })));
const AuditPage = lazy(() => import('../pages/Audit').then(module => ({ default: module.AuditPage })));
const ConnectorsPage = lazy(() => import('../pages/Connectors').then(module => ({ default: module.ConnectorsPage })));
const GlobalSettingsPage = lazy(() => import('../pages/GlobalSettings').then(module => ({ default: module.GlobalSettingsPage })));
const FeatureTestPlanPage = lazy(() => import('../features/tasks/FeatureTestPlan').then(module => ({ default: module.FeatureTestPlanPage })));
const TaskDetail = lazy(() => import('../features/tasks/TaskDetail').then(module => ({ default: module.TaskDetail })));

function Workspace() {
  const { t, locale, setLocale, fontSize, setFontSize } = usePreferences();
  const importFile = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const dashboard = useDashboard(100);
  const location = useLocation();
  const { openEditor } = useTaskActions();
  const tasks = useMemo(() => sortTasks(dashboard.data?.sessions || []), [dashboard.data?.sessions]);
  const businesses = useMemo(() => [...(dashboard.data?.taskCatalog?.projects || new Set(tasks.map(task => task.project || 'cloudRecord')))].sort(compareNames), [tasks, dashboard.data?.taskCatalog]);
  const nav = [['overview', 'navOverview'], ['tasks', 'navTasks'], ['release-cycles', 'navReleaseCycles'], ['skills', 'navSkills'], ['connectors', 'navConnectors'], ['settings', 'navGlobalSettings'], ['runtime', 'navRuntime'], ['audit', 'navAudit']];
  const current = location.pathname.split('/')[1] || 'overview';
  const titles: Record<string, [string, string]> = { overview: ['overviewTitle', 'overviewSubtitle'], tasks: ['tasksTitle', 'tasksSubtitle'], business: ['businessWorkspace', 'businessWorkspaceSubtitle'],
    'release-cycles': ['releaseCyclesTitle', 'releaseCyclesSubtitle'], skills: ['skillsTitle', 'skillsSubtitle'], connectors: ['connectorsTitle', 'connectorsSubtitle'],
    settings: ['globalSettingsTitle', 'globalSettingsSubtitle'], 'test-plan': ['featurePlanMap', 'featurePlanSource'],
    runtime: ['runtimeInventoryTitle', 'storageInventorySubtitle'], audit: ['auditTitle', 'auditSubtitle'] };
  const heading = titles[current] || titles.overview;
  const { message } = AntApp.useApp();
  const exportBundle = async () => {
    try {
      const bundle = await api('/api/export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = `codex-task-sessions-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) { message.error((error as Error).message); }
  };
  const importBundle = async (file: File) => {
    if (importing) return;
    setImporting(true);
    try {
      const bundle = JSON.parse(await file.text());
      await api('/api/import', { method: 'POST', body: { bundle, mode: 'merge' } });
      message.success(t('imported')); await queryClient.invalidateQueries();
    } catch (error) { message.error((error as Error).message); }
    finally { setImporting(false); }
  };
  return <div className="app-shell workbench" data-font-size={fontSize}>
    <aside className="sidebar workbench-sidebar">
      <Link to="/overview" className="brand"><img className="brand-mark" src="/brand-icon.svg" width={38} height={38} alt="" /><span><span className="brand-title">AI质量平台</span><span className="brand-subtitle">{t('brandSubtitle')}</span></span></Link>
      <nav className="nav" aria-label="Primary">
        {nav.map(([key, label], index) => <Link key={key} to={`/${key}`} className={`nav-item${current === key ? ' active' : ''}`} aria-current={current === key ? 'page' : undefined}>
          <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={[
            'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
            'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1',
            'M4 5h16v14H4zM8 3v4M16 3v4M7 11h10M7 15h6',
            'm13 2-8 12h6l-1 8 9-13h-6z',
            'M9 7H6a5 5 0 0 0 0 10h3M15 7h3a5 5 0 0 1 0 10h-3M8 12h8',
            'M4 7h16M4 17h16M8 4v6M16 14v6',
            'M5 3h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM5 14h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2zM7 6.5h.01M7 17.5h.01M12 6.5h5M12 17.5h5',
            'M8 4H5v17h14V4h-3M9 3h6v4H9zM9 12h6M9 16h6',
          ][index]} /></svg><span>{t(label)}</span>
        </Link>)}
      </nav>
      {!!businesses.length && <div className="business-nav" aria-label="Businesses"><div className="business-nav-label">{t('businessWorkspace')}</div>
        {businesses.map(business => <Link className={`business-nav-item${location.pathname === `/business/${encodeURIComponent(business)}` ? ' active' : ''}`} key={business} to={`/business/${encodeURIComponent(business)}`}>
          <span className="business-nav-dot" /><span className="business-nav-name">{business}</span><span className="business-nav-count">{dashboard.data?.taskCatalog?.businesses.find(item => item.project === business)?.current ?? tasks.filter(task => task.status !== 'completed' && (task.project || 'cloudRecord') === business).length}</span>
        </Link>)}
      </div>}
      <div className="runtime-card"><div className="runtime-line"><span className={`runtime-dot${!dashboard.isError && dashboard.data?.runtime.ready ? ' ready' : ''}`} />
        <span>{t(dashboard.isError ? 'runtimeConnectionIssue' : dashboard.data?.runtime.ready ? 'runtimeReady' : 'runtimeMissing')}</span></div>
        <div className="runtime-meta">{dashboard.isError ? t('runtimeReconnecting') : <>Worker {Number(dashboard.data?.runtime.workerActive || 0)} {t('working')} · {Number(dashboard.data?.runtime.skillsMounted || 0)} Skills
          {dashboard.data?.apiRequests?.maxConcurrency ? ` · ${t('apiRequests')} ${dashboard.data.apiRequests.active || 0}/${dashboard.data.apiRequests.maxConcurrency}` : ''}
          {dashboard.data?.logStreams?.maxConcurrency ? ` · ${t('logStreams')} ${dashboard.data.logStreams.active || 0}/${dashboard.data.logStreams.maxConcurrency}` : ''}
          {dashboard.data?.runtime.permissionMode === 'danger-full-access' ? ` · ${t('fullAccess')}` : ''}</>}</div>
      </div>
    </aside>
    <main className="main workbench-content">
      <header className="topbar workbench-header"><div><p className="top-kicker">{current === 'overview' ? 'SESSION OPERATIONS' : current.toUpperCase()}</p><h1>{t(heading[0])}</h1><p>{t(heading[1])}</p></div>
        <div className="topbar-actions">
          <details className="toolbar-menu"><summary className="button secondary"><span>{t('workspaceTools')}</span><span aria-hidden="true">⌄</span></summary>
            <div className="toolbar-menu-panel"><div className="display-settings"><span>{t('fontSize')}</span><div className="font-size-control" role="group" aria-label={t('fontSize')}>
              {(['small', 'standard', 'large'] as const).map((value, index) => <button key={value} className={fontSize === value ? 'active' : ''} aria-pressed={fontSize === value} onClick={() => setFontSize(value)}>{['A-', 'A', 'A+'][index]}</button>)}
            </div></div>
            <Button onClick={() => setLocale(locale === 'zh' ? 'en' : 'zh')}>{locale === 'zh' ? 'English' : '中文'}</Button>
            <div className="menu-divider" /><Button onClick={() => void exportBundle()}>{t('export')}</Button><Button disabled={importing} onClick={() => importFile.current?.click()}>{t('import')}</Button>
            </div>
          </details>
          <Button onClick={() => void api('/api/runtime/sync', { method: 'POST' }).then(() => dashboard.refetch()).catch(error => message.error(error.message))}>{t('syncRuntime')}</Button>
          <Button type="primary" onClick={() => openEditor()}>{t('newTask')}</Button>
        </div>
      </header>
      {dashboard.isError && <section className="runtime-alert connection-lost" role="status"><span className="runtime-alert-marker" /><div className="runtime-alert-copy"><strong>{t('runtimeConnectionIssue')}</strong><span>{t('runtimeReconnecting')}</span></div></section>}
      {dashboard.data?.runtime.ready === false && <section className="runtime-alert" role="status"><span className="runtime-alert-marker" /><div className="runtime-alert-copy"><strong>{t('runtimePaused')}</strong><ul className="runtime-reasons">{(dashboard.data.runtime.degradedReasons || []).map((reason, index) => <li key={index}>{String(reason)}</li>)}</ul></div></section>}
        {dashboard.isPending ? <div className="loading-screen"><Spin size="large" /></div> : <Suspense fallback={<Spin size="large" />}><Routes>
          <Route path="/overview" element={<Overview dashboard={dashboard.data} />} />
          <Route path="/tasks" element={<TasksPage tasks={tasks} projects={dashboard.data?.taskCatalog?.projects} tags={dashboard.data?.taskCatalog?.tags} />} />
          <Route path="/business/:business" element={<BusinessPage tasks={tasks} catalog={dashboard.data?.taskCatalog} />} />
          <Route path="/release-cycles" element={<ReleaseCyclesPage localTasks={tasks} />} />
          <Route path="/skills" element={<SkillsPage />} />
          <Route path="/connectors" element={<ConnectorsPage />} />
          <Route path="/settings" element={<GlobalSettingsPage />} />
          <Route path="/test-plan" element={<FeatureTestPlanPage />} />
          <Route path="/runtime" element={<RuntimePage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="*" element={<Navigate to="/overview" replace />} />
        </Routes></Suspense>}
        <Suspense fallback={null}><TaskDetail /></Suspense>
        <input hidden type="file" accept="application/json,.json" ref={importFile} onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ''; if (file) void importBundle(file);
        }} />
    </main>
  </div>;
}

function ThemedApp() {
  const { locale, fontSize } = usePreferences();
  const size = { small: 16, standard: 18, large: 20 }[fontSize];
  return <ConfigProvider locale={locale === 'zh' ? zhCN : enUS} button={{ autoInsertSpace: false,
    loadingIcon: <svg className="button-loading-icon" viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" focusable="false">
      <path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg> }} theme={{ algorithm: theme.darkAlgorithm,
    token: { colorPrimary: '#48d6ad', colorLink: '#48d6ad', colorSuccess: '#48d6ad', colorWarning: '#f4b35c', colorError: '#ef776d', colorInfo: '#78a9e5',
      colorBgBase: '#0f1214', colorBgContainer: '#171b1d', colorBgElevated: '#171b1d', colorBgLayout: 'transparent',
      colorText: '#f2f4ef', colorTextBase: '#f2f4ef', colorTextSecondary: '#a5ada8', colorTextTertiary: '#737d78', colorBorder: '#323a3d', colorBorderSecondary: '#252c2e',
      borderRadius: 6, fontSize: size * .875, fontSizeSM: size * .75, controlHeight: 38, controlHeightSM: 32,
      fontFamily: '"Space Grotesk", "IBM Plex Sans", "Codex Noto CJK", "PingFang SC", sans-serif' },
    components: { Button: { primaryColor: '#071511', primaryShadow: 'none', defaultShadow: 'none', defaultBg: '#1d2224', defaultBorderColor: '#323a3d', defaultColor: '#f2f4ef', fontWeight: 720 },
      Modal: { contentBg: '#121617', headerBg: '#121617', titleFontSize: size * 1.3125 },
      Card: { headerFontSize: size * .9375, headerHeight: 50 }, Tabs: { itemColor: '#737d78', itemSelectedColor: '#f2f4ef', inkBarColor: '#48d6ad' } } }}>
    <AntApp className="workbench-ui"><AuthGate><HashRouter><TaskActionsProvider><TaskFiltersProvider><Workspace /></TaskFiltersProvider></TaskActionsProvider></HashRouter></AuthGate></AntApp>
  </ConfigProvider>;
}

export function App() {
  return <QueryClientProvider client={queryClient}><PreferencesProvider><ThemedApp /></PreferencesProvider></QueryClientProvider>;
}
