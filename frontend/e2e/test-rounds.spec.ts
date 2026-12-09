import { test, expect } from '@playwright/test';
import { mockWorkbench } from './fixtures';

const final = {total:8536,passed:7147,failed:265,error:1,skipped:1119,xfailed:4,xpassed:0,unknown:0};
const marks=['normal','mirror','snapshot','whiteboard','sts','restful','robot','mix'];
const groups=['gw51','gw53',...marks];
const reports=groups.map(id=>({id:`report-${id}`,reportKey:`fixture:${id}`,stepRunId:id,reportType:'test-result',title:id,status:'partial',
  primaryExecution:{command:`python3 -m pytest tests/${id}.py`,status:'failed',exitCode:1},
  artifacts:[{id:`html-${id}`,key:id,kind:'pytest-html',fileName:`${id}.html`,url:`/reports/${id}.html`}]}));
const run=(id:string,index:number)=>({id,runKind:index===0?'initial':'rerun',runKey:index===0?'initial':`rerun-1-${id}`,runNumber:index,status:'failed',
  startedAt:index===0?'2026-11-24T00:00:00Z':'2026-11-24T00:30:00Z',
  finishedAt:index===0?'2026-11-24T00:20:00Z':'2026-11-24T00:50:00Z'});
const steps=[{id:'step-gw51',label:'GW51',ordinal:1,runs:[run('gw51',0),...marks.slice(0,-1).map((id,index)=>run(id,index+1))]},
  {id:'step-gw53',label:'GW53',ordinal:2,runs:[run('gw53',0),run('mix',1)]}];

test('statistics outages show an error, retain incomplete counts and recover without a false final success', async ({ page }) => {
  await page.clock.install();
  let unavailable = true;
  const counts = { total: 3, passed: 2, failed: 0, error: 0, unknown: 1 };
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path.endsWith('/steps')) {
      await route.fulfill({ json: [{ id: 'planned-step', label: 'Three planned cases', runs: [{ id: 'observed-run',
        runKind: 'initial', status: 'succeeded', finishedAt: '2026-11-24T00:20:00Z',
        result: { total: 2, passed: 2, failed: 0 } }] }] });
      return true;
    }
    if (!request.path.endsWith('/pytest-summary')) return false;
    await route.fulfill(unavailable
      ? { status: 503, json: { error: 'Statistics temporarily unavailable' } }
      : { json: { available: true, complete: false, final: counts, rounds: [{ id: 'incomplete-round',
        kind: 'initial', number: 0, status: 'succeeded', complete: false, counts,
        groups: [{ id: 'observed-run', label: 'Planned three', targetCount: 3, status: 'succeeded' }] }] } });
    return true;
  });
  await page.goto('/#/tasks?task=fixture-task&tab=business-summary');
  const content = page.getByTestId('report-content');
  await expect(page.getByRole('alert').filter({ hasText: 'Statistics temporarily unavailable' })).toBeVisible();
  await expect(content.getByRole('heading', { name: '最终结果', exact: true })).toHaveCount(0);
  unavailable = false;
  await page.clock.fastForward(11000);
  await expect(content).toContainText('结果未收齐');
  await expect(page.getByRole('alert').filter({ hasText: 'Statistics temporarily unavailable' })).toHaveCount(0);
  unavailable = true;
  await page.clock.fastForward(11000);
  await expect(page.getByRole('alert').filter({ hasText: 'Statistics temporarily unavailable' })).toBeVisible();
  await expect(content).toContainText('结果未收齐');
  await expect(content.getByRole('heading', { name: '最终结果', exact: true })).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test('empty round groups explain that execution is unnecessary without claiming test passes', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.endsWith('/pytest-summary')) return false;
    const counts = { total: 1, passed: 0, failed: 1, error: 0, unknown: 0 };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: true, complete: true, final: counts,
      rounds: [{ id: 'empty-group-round', kind: 'initial', number: 0, status: 'failed', complete: true, counts,
        groups: [{ id: 'normal', label: 'Normal', status: 'failed' },
          { id: 'empty', label: 'Mirror', status: 'succeeded', targetCount: 0, notNeeded: true }] }] }) });
    return true;
  });
  await page.goto('/#/tasks?task=fixture-task&tab=business-summary');
  const entry = page.getByTestId('report-content').locator('.business-round-entry').filter({ hasText: 'Mirror' });
  await expect(entry.locator('summary')).toContainText('无需执行');
  await entry.locator('summary').click();
  await expect(entry).toContainText('本组没有选中用例');
  await expect(entry.locator('.business-execution-meta')).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test('top card folds round counts while reports and business timeline retain their layout', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json=(value:unknown)=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if(request.path.endsWith('/steps')){await json(steps);return true;}
    if(request.path.includes('/skill-reports?')){await json(reports);return true;}
    if(request.path.includes('/external-attempts?') || request.path.includes('/scheduled-jobs?') || request.path.includes('/executions?')){await json([]);return true;}
    if (!request.path.endsWith('/pytest-summary')) return false;
    await json({available:true,complete:true,final,cumulative:{...final,total:9085},rounds:[
      {id:'initial',kind:'initial',number:0,status:'failed',complete:true,counts:final,groups:[{id:'gw51',label:'GW51',status:'failed'},{id:'gw53',label:'GW53',status:'failed'}]},
      {id:'rerun-1',kind:'rerun',number:1,status:'failed',complete:true,counts:{...final,total:549,passed:283},
        groups:marks.map(label=>({id:label,label,status:'failed'}))},
    ]});return true;
  });
  await page.goto('/#/tasks?task=fixture-task&tab=business-summary');
  const host=page.getByTestId('report-content');
  await expect(host.getByRole('heading',{name:'最终结果',exact:true})).toBeVisible();
  const primary=host.locator('.final-result-primary');
  await expect(primary).toContainText('8,536');await expect(primary).toContainText('7,147');
  await expect(primary).toContainText('265');await expect(primary).toContainText('Error');
  await expect(primary).not.toContainText('9,085');
  const details=host.locator('.test-rounds-details');await expect(details).not.toHaveAttribute('open','');
  await expect(host.locator('.business-summary-head > .test-rounds-details')).toHaveCount(1);
  await expect(details.locator('a')).toHaveCount(0);
  const roundCards = host.locator('.business-regression-list > .business-round-group');
  await expect(roundCards).toHaveCount(2);
  const initial = roundCards.filter({has: page.getByRole('heading',{name:'首轮回归',exact:true})});
  await expect(initial).toHaveCount(1);
  await expect(initial.locator('.business-round-entry')).toHaveCount(2);
  await expect(initial.locator('.business-round-counts')).toContainText('8,536');
  const firstGroup = initial.locator('.business-round-entry').first();
  await firstGroup.locator(':scope > summary').click();
  await expect(firstGroup).toContainText('python3 -m pytest tests/gw51.py');
  await expect(firstGroup).toContainText('2026/11/24 00:00:00');
  await expect(initial.locator('.business-round-entry').last()).not.toHaveAttribute('open','');
  // 移除轨迹后，首轮与重跑卡片都应铺满摘要的可用宽度。
  await expect.poll(async () => roundCards.first().evaluate(element =>
    Math.abs(element.getBoundingClientRect().width - element.parentElement!.getBoundingClientRect().width) < 2)).toBe(true);
  for(const id of groups)await expect(host.locator(`.business-regressions a[href*="title=${id}.html"]`).first()).toBeVisible();
  await expect(host.locator('.business-rerun-group')).toHaveCount(1);
  await expect(host.locator('.business-summary > .business-milestones')).toHaveCount(0);
  await page.getByRole('tab',{name:'业务轨迹',exact:true}).click();
  const timeline=host.locator('.business-timeline-page .business-milestones');
  await expect(timeline).toBeVisible();
  await expect(timeline).toContainText('业务轨迹');
  await expect(timeline.locator('.business-timeline-event')).toHaveCount(21);
  await expect(timeline).toContainText('mirror · Rerun #1');
  await expect(host).not.toContainText('Rerun #2');
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>timeline.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test('polling preserves expanded and collapsed round details when a new round is added', async ({ page }) => {
  let revision = 0;
  const counts = {total:1,passed:0,failed:1,error:0,unknown:0};
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.endsWith('/pytest-summary')) return false;
    const rounds = Array.from({length:revision+1}, (_,number) => ({id:`round-${number}`,kind:number?'rerun':'initial',
      number,complete:number===0,counts,groups:[{id:`group-${number}`,label:'GW51',status:number?'pending':'failed'}]}));
    await route.fulfill({contentType:'application/json',body:JSON.stringify({available:true,complete:false,final:counts,rounds})});
    return true;
  });
  fixture.tasks[0].status = 'running';
  await page.goto('/#/tasks?task=fixture-task&tab=business-summary');
  const fold = page.getByTestId('report-content').locator('.test-rounds-details');
  await fold.locator(':scope > summary').click();
  const initialCard = page.getByTestId('report-content').locator('[data-test-round-id="round-0"]');
  await initialCard.locator('.business-round-entry > summary').click();
  revision = 1;
  await expect(fold.locator(':scope > summary')).toContainText('2');
  await expect(fold).toHaveAttribute('open','');
  await expect(fold.locator('.test-round-detail')).toHaveCount(2);
  await expect(initialCard.locator('.business-round-entry')).toHaveAttribute('open','');
  await fold.locator(':scope > summary').click();
  revision = 2;
  await expect(fold.locator(':scope > summary')).toContainText('3');
  await expect(fold).not.toHaveAttribute('open','');
  expect(fixture.errors).toEqual([]);
});

test('parallel groups keep their planned total and become final only after every result is complete', async ({ page }) => {
  let finished = false;
  const stamp = (time: string) => `2026-11-24T${time}:00Z`;
  const counts = (total: number, passed: number, failed: number, unknown = 0) =>
    ({total,passed,failed,error:0,skipped:0,xfailed:0,xpassed:0,unknown});
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    const members = [
      {id:'gw51',runKind:'initial',runNumber:0,status:'failed',startedAt:stamp('00:00'),finishedAt:stamp('00:20')},
      {id:'normal',runKind:'rerun',runNumber:1,status:'failed',startedAt:stamp('00:30'),finishedAt:stamp('00:40')},
      {id:'mirror',runKind:'rerun',runNumber:2,status:finished?'succeeded':'pending',
        startedAt:finished?stamp('00:45'):'',finishedAt:finished?stamp('00:55'):''},
      {id:'gw53',runKind:'initial',runNumber:0,status:'failed',startedAt:stamp('00:00'),finishedAt:stamp('00:10')},
    ];
    const summary = {available:true,complete:finished,final:counts(120,finished?90:80,finished?30:40),rounds:[
      {id:'initial',kind:'initial',number:0,complete:true,targetCount:120,counts:counts(120,80,40),
        groups:members.filter(member=>member.runKind==='initial').map(member=>({...member,label:member.id}))},
      {id:'rerun-1',kind:'rerun',number:1,complete:finished,targetCount:15,
        counts:finished?counts(15,10,5):counts(15,2,1,12),
        groups:members.filter(member=>member.runKind==='rerun').map(member=>({...member,label:member.id}))},
    ]};
    if (request.path.endsWith('/steps')) {
      await json([{id:'gw51-step',label:'GW51',ordinal:1,runs:members.slice(0,3)},
        {id:'gw53-step',label:'GW53',ordinal:2,runs:members.slice(3)}]); return true;
    }
    if (request.path.includes('/external-attempts?') || request.path.includes('/scheduled-jobs?') || request.path.includes('/executions?')) { await json([]); return true; }
    if (request.path.includes('/skill-reports?')) {
      await json([
        ...members.filter(member=>member.status!=='pending').map(member=>({id:member.id,reportKey:member.id,stepRunId:member.id,
          reportType:'test-result',status:member.status,primaryExecution:{command:'python3 -m pytest tests',status:member.status},
          artifacts:[{id:`html-${member.id}`,kind:'pytest-html',fileName:`${member.id}.html`,url:`/reports/${member.id}.html`}]})),
        {id:'initial-analysis',reportKey:'initial-analysis',reportType:'failure-analysis',testRoundId:'initial',status:'succeeded',
          observedAt:stamp('00:25'),publishedAt:stamp('00:42'),summary:'initial-analysis-evidence'},
        {id:'delayed-analysis',reportKey:'delayed-analysis',reportType:'failure-analysis',status:'succeeded',
          observedAt:stamp('00:26'),publishedAt:stamp('00:44'),summary:'delayed-analysis-evidence'},
        {id:'rerun-analysis',reportKey:'rerun-analysis',reportType:'failure-analysis',status:'succeeded',
          publishedAt:stamp('00:43'),summary:'rerun-analysis-evidence'},
      ]); return true;
    }
    if (request.path.endsWith('/pytest-summary')) { await json(summary); return true; }
    return false;
  });
  await page.goto('/#/tasks?task=fixture-task&tab=business-summary');
  const host = page.getByTestId('report-content');
  await expect(host.getByRole('heading',{name:'当前结果',exact:true})).toBeVisible();
  await expect(host.locator('.business-summary > .business-milestones')).toHaveCount(0);
  const details = host.locator('.business-summary-head > .test-rounds-details');
  await details.locator(':scope > summary').click();
  const rerun = details.locator('.test-round-detail').last();
  await expect(rerun.locator('.final-result-number').first()).toContainText('15');
  await expect(rerun.locator('.final-result-other')).toContainText('12');
  await expect(rerun).toContainText('未收齐');
  await details.locator(':scope > summary').click();
  await expect(host.locator('.business-regressions a[href*="title=normal.html"]').first()).toBeVisible();
  await page.getByRole('tab',{name:'业务轨迹',exact:true}).click();
  const timeline = host.locator('.business-timeline-page .business-milestones');
  const eventTitles = timeline.locator('.business-timeline-content header > strong');
  await expect(eventTitles.filter({hasText:/^最终结果$/})).toHaveCount(0);
  const analysisTitle = (evidence: string) => timeline.locator('.business-timeline-content').filter({hasText:evidence}).locator('header > strong');
  await expect(analysisTitle('initial-analysis-evidence')).toHaveText('首轮回归 Fail 分析完成');
  await expect(analysisTitle('delayed-analysis-evidence')).toHaveText('首轮回归 Fail 分析完成');
  await expect(analysisTitle('rerun-analysis-evidence')).toHaveText('Rerun #1 Fail 分析完成');
  await page.getByRole('tab',{name:'任务摘要',exact:true}).click();
  finished = true;
  await page.reload();
  await expect(host.getByRole('heading',{name:'最终结果',exact:true})).toBeVisible();
  await expect(host.locator('.final-result-primary')).toContainText('90');
  await expect(host.locator('.business-regressions a[href*="title=mirror.html"]').first()).toBeVisible();
  await page.getByRole('tab',{name:'业务轨迹',exact:true}).click();
  const finalTimeline = host.locator('.business-timeline-page .business-milestones');
  await expect(finalTimeline.locator('.business-timeline-content header > strong').filter({hasText:/^最终结果$/})).toHaveCount(1);
  expect(fixture.errors).toEqual([]);
});
