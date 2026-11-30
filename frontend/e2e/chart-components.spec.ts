import { test, expect } from '@playwright/test';
import { makeTask, mockWorkbench } from './fixtures';

test('chart plots only final Total/Pass/Fail/Error and keeps Feature separate', async ({ page }) => {
  const points=[
    {taskId:'daily-1',name:'每日结果 1',scheduledFor:'2026-11-24',status:'waiting_review',testType:'regression',finalComplete:true,finalCounts:{total:8536,passed:7000,failed:412,error:1}},
    {taskId:'daily-2',name:'每日结果 2',scheduledFor:'2026-11-25',status:'waiting_review',testType:'regression',finalComplete:true,finalCounts:{total:8536,passed:7147,failed:265,error:1}},
    {taskId:'feature',name:'Feature',scheduledFor:'2026-11-25',status:'waiting_review',testType:'feature',finalComplete:true,finalCounts:{total:10,passed:9,failed:1,error:0}},
  ];
  const fixture=await mockWorkbench(page,async(route,request)=>{
    const json=(value:unknown)=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if(request.path==='/api/release-cycles'){await json([{id:'trend',name:'趋势周期',releaseKey:'v1',status:'active',createdAt:'2026-11-24T00:00:00Z'}]);return true;}
    if(request.path.startsWith('/api/release-cycles/trend/tasks?')){await json([]);return true;}
    if(request.path.startsWith('/api/release-cycles/trend/analysis?')){await json({trend:points});return true;}
    return false;
  });
  await page.goto('/#/release-cycles?cycle=trend');
  await expect(page.getByRole('radio',{name:'回归测试 (2)',exact:true})).toBeChecked();
  await expect(page.getByRole('img',{name:'最终结果趋势',exact:true})).toBeVisible();
  const charts=page.locator('.analysis-chart canvas');await expect(charts).toHaveCount(1);
  const details=page.locator('.release-analysis-card details');await details.locator('summary').click();
  await expect(details.locator('tbody tr')).toHaveCount(2);await expect(details).toContainText('7,147');await expect(details).toContainText('265');
  await expect(page.locator('.release-analysis-card')).not.toContainText('重跑后 Pass');
  await page.getByText('Feature 测试 (1)',{exact:true}).click();
  await expect(details.locator('tbody tr')).toHaveCount(1);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>charts.evaluate(element=>element.getBoundingClientRect().width<=(element.closest('.analysis-chart')?.clientWidth || 0)+1)).toBe(true);
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test('native legend selection survives repeated polling with changed chart data', async ({ page }) => {
  let analysisReads = 0;
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if (request.path === '/api/release-cycles') {
      await json([{id:'legend',name:'图例刷新回归',releaseKey:'v1',status:'active',createdAt:'2026-11-24T00:00:00Z'}]); return true;
    }
    if (request.path.startsWith('/api/release-cycles/legend/tasks?')) {
      await json([makeTask({status:'running',taskOrigin:'release-cycle',releaseCycleId:'legend'})]); return true;
    }
    if (request.path.startsWith('/api/release-cycles/legend/analysis?')) {
      analysisReads++;
      await json({trend:[0,1].map(index=>({taskId:`daily-${index}`,scheduledFor:`2026-11-${24+index}`,status:'waiting_review',testType:'regression',
        finalComplete:true,finalCounts:{total:8536,passed:7000+analysisReads+index,failed:265,error:1}}))}); return true;
    }
    return false;
  });
  await page.goto('/#/release-cycles?cycle=legend');
  const canvas = page.locator('.analysis-chart canvas');
  await expect(canvas).toHaveCount(1);
  // 使用原生图例的实际颜色定位标记，点击真实画布，并检查 Pass 曲线消失。
  const passPixels = () => canvas.evaluate(element => {
    const canvas = element as HTMLCanvasElement;
    const pixels = canvas.getContext('2d')!.getImageData(0,0,canvas.width,canvas.height).data;
    let count = 0, firstY = canvas.height, minX = canvas.width, maxX = 0;
    for (let y=0;y<canvas.height;y++) for (let x=0;x<canvas.width;x++) {
      const offset = (y*canvas.width+x)*4;
      if (pixels[offset+3]<200 || Math.abs(pixels[offset]-155)>4 || Math.abs(pixels[offset+1]-231)>4 || Math.abs(pixels[offset+2]-215)>4) continue;
      count++;
      if (firstY===canvas.height) firstY=y;
      if (y<=firstY+8) {minX=Math.min(minX,x);maxX=Math.max(maxX,x);}
    }
    const bounds = canvas.getBoundingClientRect();
    return {count,x:(minX+maxX)/2*bounds.width/canvas.width,y:(firstY+2)*bounds.height/canvas.height};
  });
  await expect.poll(async()=>(await passPixels()).count).toBeGreaterThan(0);
  const marker = await passPixels();
  await canvas.click({position:{x:marker.x,y:marker.y}});
  await expect.poll(async()=>(await passPixels()).count).toBe(0);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>canvas.evaluate(element=>element.getBoundingClientRect().width<=(element.closest('.analysis-chart')?.clientWidth || 0)+1)).toBe(true);
  await expect.poll(async()=>(await passPixels()).count).toBe(0);
  await page.setViewportSize({width:1440,height:1000});
  await expect.poll(()=>canvas.evaluate(element=>element.getBoundingClientRect().width)).toBeGreaterThan(500);
  await expect.poll(async()=>(await passPixels()).count).toBe(0);
  const before = analysisReads;
  await expect.poll(()=>analysisReads,{timeout:10000}).toBeGreaterThanOrEqual(before+2);
  await expect.poll(async()=>(await passPixels()).count).toBe(0);
  // 用户重新打开 Pass 后，下一次轮询也应保留这个选择。
  await canvas.click({position:{x:marker.x,y:marker.y}});
  await expect.poll(async()=>(await passPixels()).count).toBeGreaterThan(0);
  const restored = analysisReads;
  await expect.poll(()=>analysisReads,{timeout:10000}).toBeGreaterThan(restored);
  await expect.poll(async()=>(await passPixels()).count).toBeGreaterThan(0);
  expect(fixture.errors).toEqual([]);
});

test('six regression Tasks have six vertices using both complete and observed results', async ({ page }) => {
  const points = [
    {taskId:'initial',name:'首轮完整回归',seriesRunSequence:1,scheduledFor:'2026-11-20T12:54:00Z',finalComplete:true,finalCounts:{total:7587,passed:4486,failed:2295,error:43}},
    {taskId:'daily-20',name:'每日回归 · 11/20',seriesRunSequence:3,scheduledFor:'2026-11-20T15:00:00Z',finalComplete:true,finalCounts:{total:7587,passed:4485,failed:2296,error:43}},
    {taskId:'stopped',name:'每日回归 · 11/22',seriesRunSequence:5,scheduledFor:'2026-11-22T15:00:00Z',finalComplete:false,finalCounts:{total:7587,passed:4522,failed:2258,error:44}},
    {taskId:'daily-23',name:'每日回归 · 11/23',seriesRunSequence:6,scheduledFor:'2026-11-23T15:00:00Z',finalComplete:false,finalCounts:{total:8631,passed:6975,failed:859,error:1,unknown:0}},
    {taskId:'nolong',name:'单次提测 · 11/25',seriesRunSequence:8,scheduledFor:'2026-11-25T00:00:00Z',finalComplete:true,finalCounts:{total:8495,passed:6736,failed:649,error:1}},
    {taskId:'latest',name:'每日完整回归 · 11/25',seriesRunSequence:9,scheduledFor:'2026-11-25T15:00:00Z',finalComplete:true,finalCounts:{total:8536,passed:7147,failed:265,error:1}},
  ].map(point=>({...point,status:point.taskId==='stopped'?'stopped' as const:'waiting_review' as const,testType:'regression'}));
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if (request.path==='/api/release-cycles') {await json([{id:'six',name:'云录制 4.1.0',releaseKey:'4.1.0',status:'active',createdAt:'2026-11-20T00:00:00Z'}]);return true;}
    if (request.path.startsWith('/api/release-cycles/six/tasks?')) {await json(points.map(point=>makeTask({id:point.taskId,name:point.name,status:point.status,testType:'regression',taskOrigin:'release-cycle',releaseCycleId:'six'})));return true;}
    if (request.path.startsWith('/api/release-cycles/six/analysis?')) {await json({groups:{regression:{tasks:points}}});return true;}
    return false;
  });
  await page.goto('/#/release-cycles?cycle=six');
  const card = page.locator('.release-analysis-card');
  await expect(card.getByRole('radio',{name:'回归测试 (6)',exact:true})).toBeChecked();
  await expect(card.locator('.analysis-trend-coverage')).toContainText('6 个 Task');
  await expect(card).not.toContainText('未收齐');
  await expect(card.locator('canvas')).toHaveCount(1);
  const canvas = card.locator('canvas');
  // 根据 Pass 曲线范围逐个悬浮六个横轴位置，确认各自显示对应任务及真实结果。
  const plot = await canvas.evaluate(element=>{
    const canvas = element as HTMLCanvasElement;
    const pixels = canvas.getContext('2d')!.getImageData(0,0,canvas.width,canvas.height).data;
    let minX = canvas.width, maxX = 0;
    for (let x=0;x<canvas.width;x++) {
      for (let y=60;y<canvas.height;y++) {
        const offset = (y*canvas.width+x)*4;
        if (pixels[offset+3]>200 && [155,231,215].every((value,index)=>Math.abs(pixels[offset+index]-value)<5)) {
          minX = Math.min(minX,x); maxX = Math.max(maxX,x);
        }
      }
    }
    const bounds = canvas.getBoundingClientRect();
    return {left:bounds.left,top:bounds.top,start:(minX+3)*bounds.width/canvas.width,end:(maxX-3)*bounds.width/canvas.width,y:bounds.height/2};
  });
  for (const [index,point] of points.entries()) {
    const tooltip = page.locator('.g2-tooltip');
    await expect.poll(async()=>{
      await page.mouse.move(plot.left+plot.start+(plot.end-plot.start)*index/5,plot.top+plot.y);
      return tooltip.innerText();
    }).toContain(point.name);
    await expect(tooltip).toContainText(point.finalCounts.passed.toLocaleString());
    await expect(tooltip).not.toContainText('未收齐');
  }
  await page.mouse.move(0,0);
  await card.screenshot({path:'/tmp/chart-polish-desktop.png'});
  const details = card.locator('details'); await details.locator('summary').click();
  await expect(details.locator('tbody tr')).toHaveCount(6);
  await expect(details.locator('tbody tr').nth(2).locator('td[class*="analysis-value-"]')).toHaveText(['7,587','4,522','2,258','44']);
  await expect(details.locator('tbody tr').nth(3).locator('td[class*="analysis-value-"]')).toHaveText(['8,631','6,975','859','1']);
  await expect(details.locator('a[href*="task=latest"]')).toContainText('#6');
  await expect(page.locator('.release-cycle-task-list').filter({has:page.getByRole('heading',{name:'回归测试 任务',exact:true})}).locator('.task-card')).toHaveCount(6);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>card.locator('canvas').evaluate(element=>element.getBoundingClientRect().width<=(element.closest('.analysis-chart')?.clientWidth || 0)+1)).toBe(true);
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await details.locator('summary').click();
  await card.screenshot({path:'/tmp/chart-polish-mobile.png'});
  expect(fixture.errors).toEqual([]);
});

test('Tasks awaiting their first complete result retain a useful empty state and task details', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if (request.path==='/api/release-cycles') {await json([{id:'waiting',name:'等待结果',releaseKey:'v1',status:'active',createdAt:'2026-11-20T00:00:00Z'}]);return true;}
    if (request.path.startsWith('/api/release-cycles/waiting/tasks?')) {await json([]);return true;}
    if (request.path.startsWith('/api/release-cycles/waiting/analysis?')) {await json({trend:[{taskId:'pending',status:'waiting_review',testType:'regression',finalComplete:false,finalCounts:null}]});return true;}
    return false;
  });
  await page.goto('/#/release-cycles?cycle=waiting');
  const card = page.locator('.release-analysis-card');
  await expect(card.locator('.analysis-chart-empty')).toContainText('暂无可绘制的结果');
  await expect(card.locator('canvas')).toHaveCount(0);
  await expect(card.locator('.analysis-trend-coverage')).toContainText('1 个 Task');
  await card.locator('details > summary').click();
  await expect(card.locator('tbody tr')).toHaveCount(1);
  expect(fixture.errors).toEqual([]);
});

test('Tasks awaiting review and stopped Tasks with results are charted while polling follows status changes', async ({ page }) => {
  test.setTimeout(45000);
  const statuses = ['waiting_review','waiting_review','waiting_review','waiting_review','running','stopped'];
  const points = () => statuses.map((status,index)=>({taskId:`review-${index}`,name:`回归任务 ${index+1}`,status,
    scheduledFor:`2026-11-${20+index}`,testType:'regression',finalComplete:true,
    finalCounts:{total:100,passed:90-index,failed:10+index,error:0}}));
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if (request.path==='/api/release-cycles') {await json([{id:'review-only',name:'状态筛选回归',releaseKey:'v1',status:'active',createdAt:'2026-11-20T00:00:00Z'}]);return true;}
    if (request.path.startsWith('/api/release-cycles/review-only/tasks?')) {
      await json(points().map(point=>makeTask({id:point.taskId,name:point.name,status:point.status as 'waiting_review'|'running'|'stopped',
        taskOrigin:'release-cycle',releaseCycleId:'review-only'}))); return true;
    }
    if (request.path.startsWith('/api/release-cycles/review-only/analysis?')) {
      // groups 包含已停止与运行中的任务，前端从中补入已有结果的已停止任务。
      await json({trend:points().filter(point=>point.status==='waiting_review'),groups:{regression:{tasks:points()}}}); return true;
    }
    return false;
  });
  await page.goto('/#/release-cycles?cycle=review-only');
  const card = page.locator('.release-analysis-card');
  await expect(card.getByRole('radio',{name:'回归测试 (5)',exact:true})).toBeChecked();
  const details = card.locator('details');await details.locator('summary').click();
  await expect(details.locator('tbody tr')).toHaveCount(5);
  await expect(details.locator('a[href*="task=review-4"]')).toHaveCount(0);
  await expect(details.locator('a[href*="task=review-5"]')).toBeVisible();
  await expect(page.locator('.release-cycle-task-list .task-card')).toHaveCount(6);

  // 运行中的任务进入待确认后，下次轮询才将其数据加入图表。
  statuses[4] = 'waiting_review';
  await expect(card.getByRole('radio',{name:'回归测试 (6)',exact:true})).toBeChecked({timeout:15000});
  await expect(details.locator('tbody tr')).toHaveCount(6);
  await expect(details.locator('a[href*="task=review-4"]')).toBeVisible();

  // 待确认任务重新运行后，其旧数据退出图表；任务列表仍保留全部六个任务。
  statuses[0] = 'running';
  await expect(card.getByRole('radio',{name:'回归测试 (5)',exact:true})).toBeChecked({timeout:15000});
  await expect(details.locator('tbody tr')).toHaveCount(5);
  await expect(details.locator('a[href*="task=review-0"]')).toHaveCount(0);
  await expect(page.locator('.release-cycle-task-list .task-card')).toHaveCount(6);
  statuses.fill('running');
  await expect(card).toContainText('暂无可入图的 Task',{timeout:15000});
  await expect(card.locator('canvas')).toHaveCount(0);
  await expect(page.locator('.release-cycle-task-list .task-card')).toHaveCount(6);
  expect(fixture.errors).toEqual([]);
});
