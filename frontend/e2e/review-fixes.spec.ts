import {test,expect} from '@playwright/test';
import {makeTask,mockWorkbench} from './fixtures';

test('Unicode credentials authenticate through the bootstrap before loading the workbench',async({page})=>{
  let authenticated=false;
  const expected=`Basic ${Buffer.from('用户é:密码🔑','utf8').toString('base64')}`;
  const fixture=await mockWorkbench(page,async(route,request)=>{
    if(request.path!=='/api/auth/session')return false;
    if(request.method==='POST')authenticated=request.headers.authorization===expected;
    await route.fulfill({contentType:'application/json',headers:{'x-codex-auth-required':'1'},body:JSON.stringify({ok:authenticated})});
    return true;
  });
  await page.goto('/');
  await expect(page).toHaveTitle('AI质量平台');
  await expect(page.locator('#bootstrap h1')).toHaveText('AI质量平台');
  await page.locator('#bootLogin input[name=user]').fill('用户é');
  await page.locator('#bootLogin input[name=pass]').fill('密码🔑');
  await page.locator('#bootLogin button').click();
  await expect(page.getByRole('heading',{name:'持久任务总览',exact:true})).toBeVisible();
  await expect(page.locator('.brand-title')).toHaveText('AI质量平台');
  expect(authenticated).toBe(true);expect(fixture.errors).toEqual([]);
});

test('Tasks after row 500 remain reachable and server filtering can find an older business immediately',async({page})=>{
  test.setTimeout(60000);
  const tasks=Array.from({length:501},(_,index)=>makeTask({id:`paged-${index}`,name:`分页任务 ${index}`,
    project:index===500?'older-business':'newer-business',tags:[],createdAt:new Date(Date.UTC(2030,0,1)-index*1000).toISOString()}));
  const fixture=await mockWorkbench(page,async(route,request)=>{
    const json=(value:unknown)=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if(request.path.startsWith('/api/dashboard?')){
      await json({sessions:tasks.slice(0,100),stats:{currentSessions:501},runtime:{ready:true},recentAudit:[],
        taskCatalog:{projects:['newer-business','older-business'],tags:[],businesses:[
          {project:'newer-business',current:500,waiting:500,failed:0,active:0,cycles:0},
          {project:'older-business',current:1,waiting:1,failed:0,active:0,cycles:0}]}});return true;
    }
    if(request.path.startsWith('/api/sessions?')){
      const query=new URL('http://fixture'+request.path).searchParams;
      const matching=tasks.filter(task=>!query.get('project')||task.project===query.get('project'));
      const cursor=query.get('cursor');
      const offset=cursor?matching.findIndex(task=>task.id===JSON.parse(cursor)[4])+1:Number(query.get('offset')||0);
      await json(matching.slice(offset,offset+100));return true;
    }
    return false;
  });
  await page.goto('/#/tasks');
  await expect(page.getByRole('button',{name:'分页任务 0',exact:true})).toBeVisible();
  for(let index=1;index<=5;index++){
    await page.getByRole('button',{name:'加载更多',exact:true}).click();
    await expect(page.getByRole('button',{name:`分页任务 ${Math.min(index*100,500)}`,exact:true})).toBeVisible();
  }
  await expect(page.getByRole('button',{name:'加载更多',exact:true})).toHaveCount(0);
  await page.getByRole('link',{name:'older-business 1',exact:true}).click();
  await expect(page.locator('#view-business')).toBeVisible();
  await expect(page.getByRole('button',{name:'分页任务 500',exact:true})).toBeVisible();
  await expect.poll(()=>fixture.requests.some(request=>request.path.includes('project=older-business'))).toBe(true);
  expect(fixture.errors).toEqual([]);
});

for (const view of ['tasks', 'business'] as const) test(`${view} keeps page order and removes overlapping cards while new Tasks arrive`, async ({ page }) => {
  test.setTimeout(60000);
  const tasks = Array.from({ length: 101 }, (_, index) => makeTask({ id: `stable-${index}`, name: `稳定分页 ${index}`,
    project: 'stable-business', tags: [], createdAt: new Date(Date.UTC(2030, 0, 1) - index * 1000).toISOString() }));
  let cursorSeen = false;
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.path.startsWith('/api/dashboard?')) {
      await json({ sessions: tasks.slice(0, 100), stats: {}, runtime: { ready: true }, recentAudit: [] }); return true;
    }
    if (request.path.startsWith('/api/sessions?')) {
      const params = new URL(request.path, 'http://fixture').searchParams;
      const cursor = params.get('cursor');
      if (!cursor) { await json(tasks.slice(0, 100)); return true; }
      cursorSeen = true;
      expect(params.has('offset')).toBe(false);
      const boundary = tasks.findIndex(task => task.id === JSON.parse(cursor)[4]);
      // An overlapping response must still produce only one card per Task.
      await json([tasks[boundary], ...tasks.slice(boundary + 1)]); return true;
    }
    return false;
  });
  await page.goto(view === 'tasks' ? '/#/tasks' : '/#/business/stable-business');
  const content = page.locator(view === 'tasks' ? '#view-tasks' : '#view-business');
  await expect(content.locator('.task-card')).toHaveCount(100);
  tasks.unshift(makeTask({ id: 'stable-new', name: '刚新增的任务', project: 'stable-business', tags: [], createdAt: '2031-01-01T00:00:00.000Z' }));
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await expect(content.locator('.task-card')).toHaveCount(101);
  await expect(content.getByRole('button', { name: '稳定分页 99', exact: true })).toHaveCount(1);
  await expect(content.getByRole('button', { name: '稳定分页 100', exact: true })).toHaveCount(1);
  await expect(content.locator('.task-card').first().getByRole('button', { name: '稳定分页 0', exact: true })).toBeVisible();
  expect(cursorSeen).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test('business names agree across entries and sidebar and the cycle directory includes unloaded pages', async ({ page }) => {
  const tasks = Array.from({ length: 100 }, (_, index) => makeTask({ id: `cycle-entry-${index}`, name: `周期任务 ${index}`,
    project: 'cloudRecord', tags: [], taskOrigin: 'release-cycle', releaseCycleId: 'recent-cycle', releaseCycleName: '最近周期' }));
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.path.startsWith('/api/dashboard?')) {
      await json({ sessions: tasks, stats: {}, runtime: { ready: true }, recentAudit: [], taskCatalog: {
        projects: ['cloudRecord', 'QA/CallCenter'], tags: [], businesses: [
          { project: 'cloudRecord', current: 105, waiting: 105, failed: 0, active: 0, cycles: 2 },
          { project: 'QA/CallCenter', current: 1, waiting: 1, failed: 0, active: 0, cycles: 0 }],
        releaseCycles: [
          { id: 'older-cycle', project: 'cloudRecord', name: '较早周期', releaseKey: 'v1.0.0', current: 1, feature: 1, regression: 0, latestTaskAt: '2029-01-01T00:00:00.000Z' },
          { id: 'recent-cycle', project: 'cloudRecord', name: '最近周期', releaseKey: 'v2.0.0', current: 104, feature: 2, regression: 102, latestTaskAt: '2030-01-01T00:00:00.000Z' }],
      } }); return true;
    }
    if (request.path.startsWith('/api/sessions?')) { await json(tasks); return true; }
    return false;
  });
  await page.goto('/#/overview');
  await expect(page.locator('.overview-business-entry-main strong')).toHaveText(['QA/CallCenter', 'cloudRecord']);
  await expect(page.locator('.business-nav-name')).toHaveText(['QA/CallCenter', 'cloudRecord']);
  await page.getByRole('link', { name: 'cloudRecord 105', exact: true }).click();
  const entries = page.locator('.business-cycle-entry');
  await expect(entries).toHaveCount(2);
  await expect(entries.locator('strong')).toHaveText(['最近周期', '较早周期']);
  await expect(entries.first().locator('.task-test-type.feature')).toHaveText('Feature 测试 2');
  await expect(entries.first().locator('.task-test-type.regression')).toHaveText('回归测试 102');
  await expect(entries.first().locator('b')).toHaveText('104');
  await expect(entries.last().locator('b')).toHaveText('1');
  expect(fixture.requests.filter(request => request.path.startsWith('/api/sessions?'))).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test('cycle Task paging uses a cursor and deduplicates boundary cards when new Tasks arrive', async ({ page }) => {
  const cycle = { id: 'cursor-cycle', name: '稳定分页周期', releaseKey: 'cursor-cycle', status: 'active', createdAt: '2026-11-30T00:00:00.000Z', schedules: [] };
  const tasks = Array.from({ length: 101 }, (_, index) => makeTask({ id: `cycle-page-${index}`, name: `周期分页 ${index}`,
    createdAt: new Date(Date.UTC(2030, 0, 1) - index * 1000).toISOString(), taskOrigin: 'release-cycle', releaseCycleId: cycle.id }));
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ json: value });
    if (request.path === '/api/release-cycles') { await json([cycle]); return true; }
    if (request.path.startsWith('/api/release-cycles/cursor-cycle/analysis?')) { await json({ trend: [] }); return true; }
    if (request.path.startsWith('/api/release-cycles/cursor-cycle/tasks?')) {
      const params = new URL(request.path, 'http://fixture').searchParams;
      expect(params.has('offset')).toBe(false);
      const cursor = params.get('cursor');
      if (!cursor) await json(tasks.slice(0, 100));
      else { const boundary = tasks.findIndex(task => task.id === JSON.parse(cursor)[4]); await json(tasks.slice(boundary)); }
      return true;
    }
    return false;
  });
  await page.goto('/#/release-cycles?cycle=cursor-cycle');
  const cards = page.locator('.release-cycle-task-list .task-card');
  await expect(cards).toHaveCount(100);
  tasks.unshift(makeTask({ id: 'new-cycle-task', name: '新插入周期任务', createdAt: '2031-01-01T00:00:00.000Z' }));
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await expect(cards).toHaveCount(101);
  await expect(page.getByRole('button', { name: '周期分页 99', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '周期分页 100', exact: true })).toHaveCount(1);
  expect(fixture.errors).toEqual([]);
});

test('a lost cycle run response can be confirmed after reload without creating another Task', async ({ page }) => {
  const cycle = { id: 'retry-cycle', name: '执行确认周期', releaseKey: 'retry-cycle', status: 'active', createdAt: '2026-11-30T00:00:00.000Z', schedules: [] };
  const keys: string[] = [];
  const accepted = new Map<string, ReturnType<typeof makeTask>>();
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === '/api/release-cycles') { await route.fulfill({ json: [cycle] }); return true; }
    if (request.path === '/api/release-cycles/retry-cycle/tasks' && request.method === 'POST') {
      const key = request.headers['idempotency-key']; keys.push(key);
      if (!accepted.has(key)) { const task = makeTask({ id: `accepted-${accepted.size}`, name: '已接收的周期任务' }); accepted.set(key, task); fixture.tasks.push(task); }
      if (keys.length === 1) await route.abort('failed');
      else await route.fulfill({ json: accepted.get(key) });
      return true;
    }
    return false;
  });
  await page.goto('/#/release-cycles');
  await page.getByRole('button', { name: '立即执行', exact: true }).click();
  await expect(page.getByRole('button', { name: '确认上次执行', exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '确认上次执行', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: '已接收的周期任务', exact: true })).toBeVisible();
  expect(keys).toHaveLength(2); expect(keys[0]).toBe(keys[1]); expect(accepted.size).toBe(1);
  expect(fixture.errors).toEqual([]);
});
