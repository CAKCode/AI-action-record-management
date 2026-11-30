import { Progress } from 'antd';
import type { Task, RunProgress } from '../api/types';
import { progressView } from '../features/tasks/model';
import { usePreferences } from '../app/preferences';

const OUTCOME_COLORS = { passed: '#48d6ad', failed: '#ef776d', skipped: '#cba6f7', pending: '#737d78' };

function outcomeGradient(completed: number, counts: { passed: number; failed: number; skipped: number }) {
  const outcomes = (['passed', 'failed', 'skipped'] as const).map(key => ({
    count: Number.isFinite(counts[key]) ? Math.max(0, counts[key]) : 0, color: OUTCOME_COLORS[key],
  }));
  const classified = outcomes.reduce((sum, outcome) => sum + outcome.count, 0);
  const denominator = Math.max(completed, classified, 1);
  outcomes.push({ count: Math.max(0, completed - classified), color: OUTCOME_COLORS.pending });
  let offset = 0;
  const stops = outcomes.filter(outcome => outcome.count > 0).flatMap(outcome => {
    const start = offset;
    offset += outcome.count / denominator * 100;
    return [`${outcome.color} ${start}%`, `${outcome.color} ${offset}%`];
  });
  return stops.length ? `linear-gradient(to right, ${stops.join(', ')})` : OUTCOME_COLORS.pending;
}

function ProgressRun({ label, run }: { label: string; run?: RunProgress }) {
  const { t } = usePreferences();
  const view = progressView(run);
  const text = view.kind === 'unavailable' ? t('taskCaseProgressUnavailable')
    : view.kind === 'total-unknown' ? t('taskCaseProgressTotalUnknown', { completed: view.completed })
    : view.kind === 'incomplete' ? t('taskCaseProgressIncomplete', { completed: view.completed, total: view.total })
    : t('taskCaseProgressCount', { completed: view.kind === 'result-unknown' ? 0 : view.completed, total: view.total });
  if (view.kind !== 'known' && view.kind !== 'result-unknown') return <section className="task-progress-run task-progress-run-empty" aria-label={label}><span>{label}</span><strong>{text}</strong></section>;
  const value = view.kind === 'known' ? view : { total: view.total, completed: 0, passed: 0, failed: 0, skipped: 0 };
  const status = run?.status || 'partial';
  return <section className={`task-progress-run ${status}`} aria-label={label}>
    <div className="task-progress-head"><span>{label}</span><strong>{text}</strong></div>
    <Progress className="task-progress-track outcome-progress" percent={value.total ? value.completed / value.total * 100 : 0}
      showInfo={false} status="normal" size={['100%', 7]} railColor="#303739"
      aria-label={t('taskCaseProgress')} aria-valuenow={value.completed} aria-valuemin={0} aria-valuemax={value.total}
      aria-valuetext={`${text}; ${t('taskCasePassed', { count: value.passed })}; ${t('taskCaseFailed', { count: value.failed })}; ${t('taskCaseSkipped', { count: value.skipped })}`}
      styles={{ track: { background: outcomeGradient(value.completed, value) } }} />
    {view.kind === 'result-unknown' ? <div className="task-progress-meta">{t('taskCaseProgressUnknown', { total: value.total })}</div>
      : <div className="task-progress-meta"><span className="task-progress-pass">{t('taskCasePassed', { count: value.passed })}</span>
      <span className="task-progress-fail">{t('taskCaseFailed', { count: value.failed })}</span>
      {value.skipped > 0 && <span className="task-progress-skip">{t('taskCaseSkipped', { count: value.skipped })}</span>}</div>}
  </section>;
}

export function TaskProgress({ task, compact = false }: { task: Task; compact?: boolean }) {
  const { t } = usePreferences();
  const runs = task.testProgress?.runs;
  const rounds = task.testProgress?.rounds;
  const diagnostic = task.testProgress?.liveProgress;
  const available = rounds?.length || runs?.initial?.available || runs?.rerun1?.available;
  const diagnosticStatus = diagnostic?.status || '';
  const hasDiagnostic = ['pending', 'refreshing', 'partial', 'error'].includes(diagnosticStatus);
  if (compact && !available && !hasDiagnostic) return null;
  return <div className={`task-progress${available ? '' : ' task-progress-empty'}`}>
    {available ? <div className="task-progress-runs">{rounds?.length ? rounds.map(round => <ProgressRun key={round.id}
      label={round.kind === 'initial' ? t('taskInitialProgress') : t('taskRerunProgress', { number: round.number })} run={round.progress} />)
      : <><ProgressRun label={t('taskInitialProgress')} run={runs?.initial} /><ProgressRun label={t('taskRerun1Progress')} run={runs?.rerun1} /></>}</div>
      : <><span>{t('taskCaseProgress')}</span><strong>{t('taskCaseProgressUnavailable')}</strong></>}
    {hasDiagnostic && <div className={`task-progress-diagnostic ${diagnosticStatus}`} role="status">
      {t(diagnosticStatus === 'pending' ? 'taskProgressPending' : diagnosticStatus === 'error' ? 'taskProgressError'
        : diagnosticStatus === 'partial' ? 'taskProgressPartial' : 'taskProgressRefreshing', { count: diagnostic?.pendingReports || 0 })}
      {diagnostic?.code && diagnosticStatus !== 'pending' && <> <code>{t('taskProgressDiagnosticCode', { code: diagnostic.code })}</code></>}
    </div>}
  </div>;
}
