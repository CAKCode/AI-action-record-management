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

test('task summary removes the timeline and the Business Timeline tab renders deployment events only', () => {
  const presenter=createReportPresenter({locale:'zh',taskId:'sample',translate:key=>messages.zh[key] || key});
  const task={id:'sample',status:'waiting_review',name:'发布任务',createdAt:'2026-11-25T00:00:00Z',updatedAt:'2026-11-25T00:02:00Z'} as Task;
  const reports=[{id:'deploy-version',reportKey:'deploy:version',reportType:'deployment-version',skillId:'rtsc-cicd-deploy',status:'succeeded',summary:'版本已核验',observedAt:'2026-11-25T00:01:00Z',artifacts:[{key:'deployment.html',kind:'pytest-html',fileName:'deployment.html',url:'/reports/deployment.html'}],sections:[{id:'version-info',title:'版本信息登记',kind:'table',columns:[
    {key:'component',label:'组件'}, {key:'version',label:'版本'}, {key:'commit',label:'提交'}, {key:'image',label:'镜像'}, {key:'status',label:'状态'},
  ],rows:[{component:'worker',version:'v1.2.3',commit:'abcdef123456',image:'registry/worker:v1.2.3',status:'verified'}]}]}];
  const summary=document.createElement('div'); summary.innerHTML=presenter.businessSummaryPage(task,reports,[],[],[],[],null);
  expect(summary.querySelector('.business-milestones')).toBeNull();
  expect(summary.querySelector('.business-regressions')).toBeNull();
  const timeline=document.createElement('div'); timeline.innerHTML=presenter.businessTimelinePage(task,reports,[],[],[],[],null);
  expect(timeline.querySelector('.business-timeline')).not.toBeNull();
  expect(timeline.textContent).toContain('版本已核验');
  expect(timeline.querySelector('.deployment-version-card')).toBeNull();
});

test('deployment summary hides version details while the timeline keeps the deployment event', () => {
  const presenter=createReportPresenter({locale:'zh',taskId:'deploy',translate:key=>messages.zh[key] || key});
  const task={id:'deploy',status:'waiting_review',name:'部署任务',summary:'部署完成 image=registry.example/worker:v4.1.0 commit=abcdef123456',createdAt:'2026-11-25T00:00:00Z'} as Task;
  const reports=[{id:'deploy',reportKey:'deploy',reportType:'deployment-result',skillId:'rtsc-cicd-deploy',status:'succeeded',summary:'部署完成',sections:[
    {id:'deployment-timing',kind:'fields',fields:[{label:'Project',value:'cloud-recording-edge'},{label:'HEAD',value:'abcdef123456'}]},
    {id:'target-versus-actual',kind:'table',columns:[{key:'cluster',label:'集群'},{key:'app_version',label:'AppVersion'},{key:'image',label:'镜像'},{key:'head',label:'HEAD'},{key:'status',label:'状态'}],rows:[
      {cluster:'gw51',app_version:'v4.1.0.12',image:'registry.example/worker:v4.1.0',head:'abcdef123456',status:'verified'},
    ]},
  ]}];
  const summary=document.createElement('div'); summary.innerHTML=presenter.businessSummaryPage(task,reports,[],[],[],[],null);
  expect(summary.textContent).not.toContain('registry.example/worker:v4.1.0');
  expect(summary.textContent).not.toContain('abcdef123456');
  const timeline=document.createElement('div'); timeline.innerHTML=presenter.businessTimelinePage(task,reports,[],[],[],[],null);
  expect(timeline.textContent).toContain('部署完成');
  expect(timeline.querySelector('.deployment-version-card')).toBeNull();
});

test('Feature design reports stay out of the unexecuted test summary and remain in the trajectory', () => {
  const presenter = createReportPresenter({ locale: 'zh', taskId: 'feature', translate: key => messages.zh[key] || key });
  const task = { id: 'feature', testType: 'feature', status: 'running', name: 'Feature',
    summary: '完成189个测试点，待编写Case', createdAt: '2026-12-08T01:00:00Z' } as Task;
  const reports = [{ id: 'design', reportKey: 'design', reportType: 'workflow-progress', status: 'succeeded',
    summary: '完成189个测试点，待编写Case', publishedAt: '2026-12-08T01:01:00Z',
    primaryExecution: { command: 'codex-skill-use codex-write-readable-pytest-cases -- python3 generate_plan.py', status: 'succeeded', exitCode: 0 } }];
  const summary = document.createElement('div');
  summary.innerHTML = presenter.businessSummaryPage(task, reports, [], [], [], [], null);
  expect(summary.textContent).toContain('尚未执行测试');
  expect(summary.textContent).not.toContain('189');
  expect(summary.textContent).not.toContain('待编写Case');
  expect(summary.querySelector('.business-milestones')).toBeNull();
  const timeline = document.createElement('div');
  timeline.innerHTML = presenter.businessTimelinePage(task, reports, [], [], [], [], null);
  expect(timeline.textContent).toContain('完成189个测试点');
  expect(timeline.textContent).not.toContain('首轮回归通过');
  const collection = [{ id: 'collect', command: 'codex-skill-use cloud-recording-test -- python3 -m pytest --collect-only test_config.py',
    status: 'completed', exitCode: 0, startedAt: '2026-12-08T01:02:00Z', finishedAt: '2026-12-08T01:03:00Z',
    skills: [{ skillId: 'cloud-recording-test' }] }] as Execution[];
  summary.innerHTML = presenter.businessSummaryPage(task, [], [], [], collection, [], null);
  expect(summary.textContent).toContain('尚未执行测试');
  expect(summary.textContent).not.toContain('首轮回归通过');
});

test('executed Feature and regression Tasks share identical actual counts and HTML presentation', () => {
  const presenter = createReportPresenter({ locale: 'zh', taskId: 'executed', translate: key => messages.zh[key] || key });
  const task = { id: 'executed', status: 'waiting_review', name: '执行结果', createdAt: '2026-12-08T01:00:00Z' } as Task;
  const reports = [{ id: 'result', reportKey: 'result', stepRunId: 'run', reportType: 'test-result', status: 'partial', title: '聚焦验证',
    primaryExecution: { command: 'python3 -m pytest test_config.py', status: 'failed', exitCode: 1 },
    artifacts: [{ id: 'html', key: 'html', kind: 'pytest-html', fileName: 'result.html', url: '/reports/result.html' }] }];
  const steps = [{ id: 'scope', ordinal: 1, label: '聚焦验证', runs: [{ id: 'run', runKind: 'initial', runNumber: 1, status: 'failed',
    startedAt: '2026-12-08T01:01:00Z', finishedAt: '2026-12-08T01:02:00Z' }] }];
  const counts = { total: 3, passed: 1, failed: 1, error: 0, skipped: 1 };
  const pytest = { available: true, complete: true, final: counts, rounds: [{ id: 'round', kind: 'initial', number: 0,
    complete: true, status: 'failed', counts, groups: [{ id: 'run', label: '聚焦验证', status: 'failed' }] }] };
  const feature = presenter.businessSummaryPage({ ...task, testType: 'feature' }, reports, [], [], [], steps, pytest);
  expect(feature).toEqual(presenter.businessSummaryPage({ ...task, testType: 'regression' }, reports, [], [], [], steps, pytest));
  const summary = document.createElement('div'); summary.innerHTML = feature;
  expect(summary.querySelector('.final-result-primary')?.textContent).toContain('Pass');
  expect(summary.querySelector('.final-result-primary')?.textContent).toContain('Fail');
  expect(summary.querySelector('.final-result-primary')?.textContent).toContain('Skip');
  expect(summary.querySelector('a[href*="result.html"]')).not.toBeNull();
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
