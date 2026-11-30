import { lazy, Suspense, useMemo, useState } from 'react';
import { Segmented, Spin } from 'antd';
import { Link } from 'react-router';
import { usePreferences } from '../../app/preferences';
import { cycleTrend } from './trend';
import type { CycleAnalysis } from './trend';
const TrendChart = lazy(() => import('./TrendChart').then(module => ({ default: module.TrendChart })));

export function Analysis({ analysis }: { analysis?: CycleAnalysis | null }) {
  const { t, locale } = usePreferences();
  const [selectedType, setSelectedType] = useState<string | null>(null);
  const points = useMemo(() => cycleTrend(analysis), [analysis]);
  const types = (['regression', 'feature'] as const).filter(kind => points.some(point => (point.testType || 'regression') === kind));
  const selected = types.includes(selectedType as 'regression' | 'feature') ? selectedType! : types[0];
  const trend = useMemo(() => points.filter(point => (point.testType || 'regression') === selected), [points, selected]);
  const hasResults = trend.some(point => point.finalCounts);
  const date = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
  const taskTime = (value?: string) => value && Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : '—';
  return <section className="release-analysis-card">
    <div className="analysis-trend-toolbar"><div className="analysis-trend-heading"><h3>{t('finalTrend')}</h3>
      <div className="analysis-trend-coverage">{t('analysisTaskCount', {count:trend.length})}</div></div>
      {!!types.length && <Segmented aria-label={t('taskTestType')} value={selected} onChange={setSelectedType} options={types.map(kind => ({ value:kind,
        label:`${t(kind === 'feature' ? 'featureTest' : 'regressionTest')} (${points.filter(point => (point.testType || 'regression') === kind).length})` }))} />}
    </div>
    {trend.length ? <><div className="analysis-trend-figure">
      {hasResults ? <Suspense fallback={<Spin />}><TrendChart trend={trend} /></Suspense>
        : <div className="analysis-chart-empty"><strong>{t('analysisNoFinalResults')}</strong></div>}
      </div>
      <details className="analysis-task-details"><summary>{t('analysisTaskDetails')}<span>{trend.length}</span></summary><div className="release-analysis-table-wrap"><table className="release-analysis-table"><thead><tr>
        {[t('analysisTask'),t('analysisScheduled'),t('resultTotal'),'Pass','Fail','Error'].map(label => <th key={label}>{label}</th>)}
      </tr></thead><tbody>{trend.map((point,index) => <tr key={point.taskId}>
        <td><Link to={`/tasks?task=${encodeURIComponent(point.taskId)}&tab=business-summary`}><span className="analysis-task-sequence">#{index+1}</span>{point.name || point.taskId}</Link></td>
        <td>{taskTime(point.scheduledFor)}</td>
        {(['total','passed','failed','error'] as const).map(key => <td key={key} className={`analysis-value-${key}`}>{point.finalCounts?.[key].toLocaleString() ?? '—'}</td>)}
      </tr>)}</tbody></table></div></details></> : <p className="inline-note">{t('analysisNoChartTasks')}</p>}
  </section>;
}
