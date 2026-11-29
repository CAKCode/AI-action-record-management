import { expect, test } from 'vitest';
import { createReportPresenter } from './presenter.js';
import cases from './fixtures/legacy-report-semantics.json';
import { messages } from '../../i18n/messages';
import type { Locale } from '../../i18n/messages';
import type { Task, Execution, AuditEvent } from '../../api/types';
import type { BusinessRecord } from './presenter';

test('round counts stay in the top card while original reports and business events remain below', () => {
  const presenter=createReportPresenter({locale:'zh',taskId:'sample',translate:key=>messages.zh[key] || key});
  const final={total:8536,passed:7147,failed:265,error:1,skipped:1119,xfailed:4};
  const reports=[{id:'report-mirror',reportKey:'sample:mirror',stepRunId:'b',reportType:'test-result',status:'partial',title:'mirror',
    primaryExecution:{command:'python3 -m pytest tests',status:'failed',exitCode:1},
    artifacts:[{id:'mirror-html',key:'mirror',kind:'pytest-html',fileName:'mirror.html',url:'/reports/mirror.html'}]},
    {id:'deploy',reportKey:'deploy',reportType:'deployment',status:'succeeded',summary:'部署成功',publishedAt:'2026-11-25T00:01:00Z'},
    {id:'analysis',reportKey:'analysis',reportType:'failure-analysis',skillId:'analyze-failures',status:'succeeded',
      summary:'失败原因已归类',publishedAt:'2026-11-25T00:05:00Z'}];
  const steps=[{id:'gw51',label:'GW51',ordinal:1,runs:[{id:'b',runKind:'rerun',runKey:'rerun-1-mirror',runNumber:3,status:'failed',
    startedAt:'2026-11-25T00:02:00Z',finishedAt:'2026-11-25T00:04:00Z'}]}];
  const jobs=[{id:'follow-up',createdAt:'2026-11-25T00:03:00Z',dueAt:'2026-11-25T00:04:00Z'}];
  const html=presenter.businessSummaryTimeline({id:'sample',status:'waiting_review',name:'提测文档 https://example.com/request.md',
    createdAt:'2026-11-25T00:00:00Z',updatedAt:'2026-11-25T00:06:00Z'} as Task,reports,[],jobs,[],steps,{
    available:true,complete:true,final,cumulative:{total:9085},rounds:[
      {id:'initial',number:0,kind:'initial',complete:true,status:'failed',counts:final,groups:[{id:'initial-a',label:'GW51',status:'failed'}]},
      {id:'rerun-1',number:1,kind:'rerun',complete:true,status:'failed',counts:{...final,total:549,passed:283},
        groups:[{id:'a',label:'normal',status:'failed'},{id:'b',label:'mirror',status:'failed'}]},
    ],
  });
  const root=document.createElement('div');root.innerHTML=html;
  expect(root.querySelector('.final-result-primary')?.textContent).toContain('8,536');
  expect(root.querySelector('.final-result-primary')?.textContent).not.toContain('9,085');
  expect(root.querySelector('.final-result-primary')?.textContent).toContain('Error');
  expect(root.querySelectorAll('.test-round-detail')).toHaveLength(2);
  expect(root.querySelectorAll('details[open]')).toHaveLength(0);
  expect(root.querySelector('.test-rounds-details .business-regression')).toBeNull();
  expect(root.querySelector('.test-rounds-details a')).toBeNull();
  expect(root.querySelector('.business-summary-head > .test-rounds-details')).not.toBeNull();
  expect([...root.querySelector('.business-summary')!.children].map(item => item.className))
    .toEqual(['business-summary-head', 'business-regressions', 'business-milestones']);
  const link=root.querySelector('.business-regressions a[href*="mirror.html"]');
  expect(link).not.toBeNull();
  expect(link?.closest('.business-rerun-group')).not.toBeNull();
  expect(link?.closest('details')).toBeNull();
  expect(root.querySelectorAll('.business-rerun-group')).toHaveLength(1);
  const timeline=root.querySelector('.business-milestones')!;
  expect(timeline.closest('details')).toBeNull();
  expect(timeline.textContent).toContain('业务轨迹');
  expect(timeline.textContent).toContain('部署成功');
  expect(timeline.textContent).toContain('失败原因已归类');
  expect(timeline.textContent).toContain('mirror · Rerun #1');
  expect([...timeline.querySelectorAll('.business-timeline-time')].map(item => item.getAttribute('datetime'))).toEqual([
    '2026-11-25T00:00:00Z', '2026-11-25T00:01:00Z', '2026-11-25T00:02:00Z', '2026-11-25T00:03:00Z',
    '2026-11-25T00:04:00Z', '2026-11-25T00:05:00Z', '2026-11-25T00:06:00Z',
  ]);
  expect(root.textContent).not.toContain('Rerun #2');
  expect(root.textContent).not.toContain('Rerun #3');
});

function semantics(html: string) {
  const root = document.createElement('div'); root.innerHTML = html;
  const text = (value: string | null | undefined) => (value || '').replace(/\s+/g, ' ').trim();
  return {
    text: text(root.textContent),
    links: [...root.querySelectorAll('a')].map(item => ({ text: text(item.textContent), href: item.getAttribute('href'), target: item.getAttribute('target') })),
    actions: [...root.querySelectorAll('[data-action]')].map(item => ({ action: item.getAttribute('data-action'), id: item.getAttribute('data-id'), text: text(item.textContent), copy: item.getAttribute('data-copy-text') })),
    details: [...root.querySelectorAll('details')].map(item => ({ summary: text(item.querySelector('summary')?.textContent), open: item.hasAttribute('open') })),
  };
}

// Preserve the original business evidence and controls. Analysis events use
// business timestamps, including reports published after a later round began.
for (const value of cases) test(`original report behavior: ${value.name}`, () => {
  const locale = value.context.locale as Locale;
  const presenter = createReportPresenter({ ...value.context, translate: key => messages[locale]?.[key] || messages.zh[key] || key });
  const args = value.args as unknown[];
  let html = '';
  if (value.function === 'businessReportPage') html = presenter.businessReportPage(args[0] as BusinessRecord[], args[1] as Execution[], args[2] as BusinessRecord[]);
  else if (value.function === 'businessSummaryTimeline') html = presenter.businessSummaryTimeline(args[0] as Task, args[1] as BusinessRecord[], args[2] as Execution[], args[3] as BusinessRecord[], args[4] as Execution[], args[5] as BusinessRecord[], args[6] as BusinessRecord);
  else if (value.function === 'agentRecordsList') html = presenter.agentRecordsList(args[0] as AuditEvent[], args[1] as Execution[], args[2] as BusinessRecord[]);
  else if (value.function === 'backgroundTrackingList') html = presenter.backgroundTrackingList(args[0] as Execution[], args[1] as BusinessRecord[]);
  else throw new Error(`Unsupported report compatibility case: ${value.function}`);
  expect(semantics(html)).toEqual(value.expected);
});
