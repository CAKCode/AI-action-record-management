import { expect, test } from 'vitest';
import { createReportPresenter } from './presenter.js';
import { messages } from '../../i18n/messages';
import type { Task } from '../../api/types';

const stamp = (time: string) => `2026-11-25T${time}:00Z`;
const counts = (total: number, passed: number, failed: number, unknown = 0) =>
  ({ total, passed, failed, error: 0, skipped: 0, xfailed: 0, xpassed: 0, unknown });

function fixture() {
  const initialA = { id:'a', runKind:'initial', runNumber:0, status:'failed', startedAt:stamp('00:00'), finishedAt:stamp('00:20') };
  const rerun = { id:'b', runKind:'rerun', runNumber:1, status:'running', startedAt:stamp('01:00'), finishedAt:'' };
  const initialB = { id:'c', runKind:'initial', runNumber:0, status:'failed', startedAt:stamp('00:00'), finishedAt:stamp('00:10') };
  return {
    task: { id:'round-review', status:'waiting_review', updatedAt:stamp('01:30') } as Task,
    steps: [
      { id:'gw51', label:'GW51', ordinal:1, runs:[initialA, rerun] },
      { id:'gw53', label:'GW53', ordinal:2, runs:[initialB] },
    ],
    reports: [initialA, rerun, initialB].map(run => ({ id:`report-${run.id}`, reportKey:run.id, stepRunId:run.id,
      reportType:'test-result', status:run.status, summary:`result-${run.id}`,
      primaryExecution:{ command:'python3 -m pytest tests', status:run.status } })),
    summary: { available:true, complete:false, final:counts(4,2,2), rounds:[
      { id:'initial', kind:'initial', number:0, complete:true, targetCount:4, counts:counts(4,2,2), groups:[
        { id:'a', label:'GW51', status:'failed' }, { id:'c', label:'GW53', status:'failed' },
      ] },
      { id:'rerun-1', kind:'rerun', number:1, complete:false, targetCount:2, counts:counts(2,0,0,2),
        groups:[{ id:'b', label:'normal', status:'running' }] },
    ] },
  };
}

function render(value: ReturnType<typeof fixture>, extraReports: Record<string, unknown>[] = []) {
  const presenter = createReportPresenter({ locale:'zh', taskId:value.task.id, translate:key => messages.zh[key] || key });
  const root = document.createElement('div');
  root.innerHTML = presenter.businessSummaryTimeline(value.task, [...value.reports, ...extraReports], [], [], [], value.steps, value.summary);
  return root;
}

function resultTitles(root: HTMLElement) {
  return [...root.querySelectorAll('.business-timeline-content header > strong')].map(item => item.textContent);
}

test('historical log adjustments disclose the original report and keep the result provisional', () => {
  const value = fixture();
  Object.assign(value.summary, { rawFinal: counts(8631, 6966, 859, 9), final: counts(8631, 6975, 859),
    resultAdjustments: [{ group: 'GW51 <test>', passed: 9 }] });
  const root = render(value);
  expect(root.querySelector('.final-result-count-note')?.textContent).toBe('原始报告通过 6966，未知 9。GW51 <test> 的执行日志补记通过 9。');
  expect(root.querySelector('test')).toBeNull();
  expect(root.querySelector('.business-summary-head h3')?.textContent).toBe(messages.zh.currentResult);
});

test('a completed final Step cannot finalize a different Step whose rerun is still running', () => {
  const root = render(fixture());
  expect(root.querySelector('.business-summary-head h3')?.textContent).toBe(messages.zh.currentResult);
  expect(resultTitles(root)).not.toContain(messages.zh.finalResult);
});

test('planned groups without commands or reports still prevent finalization', () => {
  const value = fixture();
  value.steps[0].runs[1].status = 'pending';
  value.summary.rounds[1].groups[0].status = 'pending';
  value.reports = value.reports.filter(report => report.stepRunId !== 'b');
  const root = render(value);
  expect(resultTitles(root)).not.toContain(messages.zh.finalResult);
  const detail = root.querySelectorAll('.test-round-detail')[1];
  expect(detail.textContent).toContain(messages.zh.roundResultsIncomplete);
  expect(detail.querySelector('.final-result-number strong')?.textContent).toBe('2');
  expect(detail.textContent).toContain(messages.zh.unknown);
});

test('finished execution with incomplete counts keeps both the top card and timeline provisional', () => {
  const value = fixture();
  value.steps[0].runs[1].status = 'failed';
  value.steps[0].runs[1].finishedAt = stamp('01:20');
  value.summary.rounds[1].groups[0].status = 'failed';
  const root = render(value);
  expect(resultTitles(root)).toContain(messages.zh.currentResult);
  expect(resultTitles(root)).not.toContain(messages.zh.finalResult);
});

test('the final event never predates the last group to finish', () => {
  const value = fixture();
  value.task.updatedAt = stamp('00:05');
  value.steps[0].runs[1].status = 'failed';
  value.steps[0].runs[1].finishedAt = stamp('01:20');
  value.reports[1].status = 'failed'; value.reports[1].primaryExecution.status = 'failed';
  value.summary.complete = true;
  value.summary.rounds[1].complete = true;
  value.summary.rounds[1].groups[0].status = 'failed';
  value.summary.rounds[1].counts = counts(2,1,1);
  const root = render(value);
  const event = [...root.querySelectorAll('.business-timeline-event')]
    .find(item => item.querySelector('header > strong')?.textContent === messages.zh.finalResult);
  expect(event?.querySelector('time')?.getAttribute('datetime')).toBe(stamp('01:20'));
});

test.each([
  { name:'timestamp fallback', registration:{}, expected:'Rerun #1' },
  { name:'explicit round', registration:{testRoundId:'initial'}, expected:messages.zh.initialRegression },
  { name:'explicit group', registration:{stepRunId:'c'}, expected:messages.zh.initialRegression },
])('analysis follows $name instead of Step array order', ({ registration, expected }) => {
  const root = render(fixture(), [{ id:'analysis', reportKey:'analysis', skillId:'analyze-failures', reportType:'failure-analysis',
    status:'succeeded', publishedAt:stamp('01:10'), summary:'analysis-evidence', ...registration }]);
  const analysis = [...root.querySelectorAll('.business-timeline-content')].find(item => item.textContent?.includes('analysis-evidence'));
  expect(analysis?.querySelector('header > strong')?.textContent).toBe(`${expected} ${messages.zh.failureAnalysisCompleted}`);
});

test('a missing start time cannot steal the association from a known rerun', () => {
  const value = fixture(); value.steps[1].runs[0].startedAt = '';
  const root = render(value, [{id:'analysis',reportKey:'analysis',reportType:'failure-analysis',status:'succeeded',
    publishedAt:stamp('01:10'),summary:'analysis-evidence'}]);
  const analysis = [...root.querySelectorAll('.business-timeline-content')].find(item => item.textContent?.includes('analysis-evidence'));
  expect(analysis?.querySelector('header > strong')?.textContent).toBe(`Rerun #1 ${messages.zh.failureAnalysisCompleted}`);
});

test('completed legacy reports remain final when case-level counting is unavailable', () => {
  const value = fixture(); value.summary.rounds = []; value.summary.available = false;
  value.steps[0].runs[1].status = 'failed'; value.steps[0].runs[1].finishedAt = stamp('01:20');
  value.reports[1].status = 'failed'; value.reports[1].primaryExecution.status = 'failed';
  expect(resultTitles(render(value))).toContain(messages.zh.finalResult);
});

test('a delayed analysis uses its business time for both round attribution and timeline placement', () => {
  const root = render(fixture(), [{id:'delayed-analysis',reportKey:'delayed-analysis',reportType:'failure-analysis',status:'succeeded',
    observedAt:stamp('00:30'),publishedAt:stamp('01:30'),summary:'delayed-analysis-evidence'}]);
  const event = [...root.querySelectorAll('.business-timeline-event')].find(item => item.textContent?.includes('delayed-analysis-evidence'));
  expect(event?.querySelector('header > strong')?.textContent).toBe(`${messages.zh.initialRegression} ${messages.zh.failureAnalysisCompleted}`);
  expect(event?.querySelector('time')?.getAttribute('datetime')).toBe(stamp('00:30'));
});
