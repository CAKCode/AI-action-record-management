import { test, expect } from '@playwright/test';
import { mockWorkbench } from './fixtures';

test('release cycle creation retains Cron settings, analytics, close and asynchronous deletion', async ({ page }) => {
  let cycles: Record<string, unknown>[] = [];
  let deletionPolls = 0;
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.path === '/api/release-cycles') {
      if (request.method === 'POST') { cycles = [{ ...request.body as object, id: 'cycle-browser', createdAt: '2026-11-24T00:00:00.000Z', status: 'active', taskCount: 1 }]; await json(cycles[0]); }
      else { if (deletionPolls && ++deletionPolls > 2) cycles = []; await json(cycles); }
      return true;
    }
    if (request.path.startsWith('/api/release-cycles/cycle-browser/tasks?')) { await json(fixture.tasks); return true; }
    if (request.path.startsWith('/api/release-cycles/cycle-browser/analysis?')) {
      await json({ trend: [{ taskId: 'fixture-task', status: 'waiting_review', finalCounts: {total:10,passed:9,failed:1,error:0},finalComplete:true }] }); return true;
    }
    if (request.path === '/api/release-cycles/cycle-browser/close') { cycles[0] = { ...cycles[0], status: 'closed' }; await json(cycles[0]); return true; }
    if (request.path === '/api/release-cycles/cycle-browser' && request.method === 'DELETE') {
      const deletion = { deleted: false, deletedTasks: 0, totalTasks: 1 }; cycles[0] = { ...cycles[0], status: 'deleting', deletion }; deletionPolls = 1;
      await json(deletion); return true;
    }
    return false;
  });
  await page.goto('/#/release-cycles');
  await page.getByRole('button', { name: '新建版本周期', exact: true }).click();
  const create = page.getByRole('dialog');
  await create.getByLabel('周期名称', { exact: true }).fill('浏览器周期');
  await create.getByLabel('提测版本', { exact: true }).fill('v1.2.3');
  await create.getByLabel('每次执行的任务指令').fill('执行冒烟并登记报告');
  await create.getByRole('switch').click();
  await create.getByRole('button', { name: '创建周期', exact: true }).click();
  const cycleDetails = page.getByRole('region', { name: '浏览器周期', exact: true });
  await expect(cycleDetails).toBeVisible();
  await expect(cycleDetails.getByRole('img', { name: '最终结果趋势' })).toBeVisible();
  await expect(cycleDetails.locator('.analysis-chart canvas')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/cycle-chart-components.png', fullPage: true });
  const request = fixture.requests.find(value => value.path === '/api/release-cycles' && value.method === 'POST')!;
  expect(request.body).toMatchObject({ releaseKey: 'v1.2.3', schedule: { cron: '0 23 * * *', timezone: 'Asia/Shanghai', overlapPolicy: 'queue' }, taskTemplate: { workspaceMode: 'session-clone', sourceMode: 'session-clone', testType: 'regression', autoResume: true } });
  expect(request.headers['idempotency-key']).toBeTruthy();
  await cycleDetails.getByRole('button', { name: '结束版本周期', exact: true }).click();
  await page.locator('.ant-modal-confirm').getByRole('button', { name: '结束版本周期', exact: true }).click();
  await expect(cycleDetails.getByRole('button', { name: '结束版本周期', exact: true })).toHaveCount(0);
  await cycleDetails.getByRole('button', { name: '删除周期及任务产物', exact: true }).click();
  await page.locator('.ant-modal-confirm').getByRole('button', { name: '删除', exact: true }).click();
  await expect(cycleDetails).toBeHidden();
  const deletion = fixture.requests.find(value => value.method === 'DELETE')!;
  expect(deletion.headers['x-release-cycle-created-at']).toBe('2026-11-24T00:00:00.000Z');
  expect(deletion.headers['idempotency-key']).toBeTruthy();
  expect(fixture.errors).toEqual([]);
});

test('Skills create, edit and toggle use complete content, and ZIP overwrite needs confirmation', async ({ page }) => {
  let content = '# Sample\n', enabled = true;
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    const skill = () => ({ id: 'sample', name: '示例 Skill', content, enabled });
    if (request.path === '/api/skills') { if (request.method === 'POST') content = String((request.body as { content: string }).content); await json(request.method === 'POST' ? skill() : [skill()]); return true; }
    if (request.path === '/api/skills/sample') { if (request.method === 'PUT') content = String((request.body as { content: string }).content); await json(skill()); return true; }
    if (request.path === '/api/skills/sample/enabled') { enabled = !enabled; await json(skill()); return true; }
    if (request.path === '/api/skills/import?overwrite=false') { await json({ error: 'Conflict' }, 409); return true; }
    if (request.path === '/api/skills/import?overwrite=true') { await json({ count: 1 }); return true; }
    return false;
  });
  await page.goto('/#/skills');
  await page.getByRole('button', { name: '新建 Skill', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Skill 名称', { exact: true }).fill('新 Skill');
  await dialog.getByLabel('ID', { exact: true }).fill('new-skill');
  await dialog.getByLabel('SKILL.md 内容').fill('# New\n真实指令内容');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(fixture.requests.find(value => value.path === '/api/skills' && value.method === 'POST')?.body).toMatchObject({ id: 'new-skill', name: '新 Skill', content: '# New\n真实指令内容', enabled: true });
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(dialog.getByLabel('SKILL.md 内容')).toHaveValue('# New\n真实指令内容');
  await dialog.getByLabel('SKILL.md 内容').fill('# Edited');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: '停用', exact: true }).click();
  await expect(page.getByRole('button', { name: '启用', exact: true })).toBeVisible();
  await page.locator('input[type="file"][accept*="zip"]').setInputFiles({ name: 'skill.zip', mimeType: 'application/zip', buffer: Buffer.from('test binary zip transport') });
  await expect(page.locator('.ant-modal-confirm')).toBeVisible();
  expect(fixture.requests.filter(value => value.path.endsWith('overwrite=true'))).toHaveLength(0);
  await page.locator('.ant-modal-confirm').getByRole('button', { name: '确定', exact: true }).click();
  await expect.poll(() => fixture.requests.filter(value => value.path.endsWith('overwrite=true')).length).toBe(1);
  expect(fixture.errors).toEqual([]);
});

test('a late Skill response preserves the active editor target and unsaved changes', async ({ page }) => {
  const first = { id: 'alpha', name: 'Alpha', enabled: true, content: '# Alpha', origin: 'managed' };
  const second = { id: 'beta', name: 'Beta', enabled: true, content: '# Beta', origin: 'managed' };
  let releaseFirst!: () => void;
  const held = new Promise<void>(resolve => { releaseFirst = resolve; });
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === '/api/skills') { await route.fulfill({ json: [first, second] }); return true; }
    if (request.path === '/api/skills/alpha') {
      await held;
      await route.fulfill({ json: first });
      return true;
    }
    if (request.path === '/api/skills/beta') { await route.fulfill({ json: second }); return true; }
    return false;
  });
  await page.goto('/#/skills');
  const firstRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/skills/alpha');
  await page.locator('.skill-card').filter({ hasText: 'Alpha' }).getByRole('button', { name: '编辑', exact: true }).click();
  await firstRequest;
  await page.locator('.skill-card').filter({ hasText: 'Beta' }).getByRole('button', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('ID', { exact: true })).toHaveValue('beta');
  await dialog.getByLabel('SKILL.md 内容').fill('# Beta unsaved edits');
  const firstResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/skills/alpha');
  releaseFirst();
  await (await firstResponse).finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(dialog.getByLabel('ID', { exact: true })).toHaveValue('beta');
  await expect(dialog.getByLabel('SKILL.md 内容')).toHaveValue('# Beta unsaved edits');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(fixture.requests.find(request => request.method === 'PUT')?.path).toBe('/api/skills/beta');
  expect(fixture.requests.find(request => request.method === 'PUT')?.body).toMatchObject({ id: 'beta', content: '# Beta unsaved edits' });
  expect(fixture.errors).toEqual([]);
});

test('runtime reclamation requires the complete Session ID and leaves Task deletion separate', async ({ page }) => {
  const id = 'session-browser-full-id';
  let reclaimed = false;
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.path === '/api/runtime/bridge-sessions') { await json({ summary: { total: 1, reclaimable: reclaimed ? 0 : 1 }, tasks: [], sessions: [{ sessionId: id, category: 'orphan', safe: true, reclaimable: !reclaimed, resources: {}, bytes: 100 }] }); return true; }
    if (request.path === `/api/runtime/bridge-sessions/${id}/reclaim`) { reclaimed = true; await json({ ok: true }); return true; }
    return false;
  });
  await page.goto('/#/runtime');
  await page.getByRole('button', { name: '仅回收 Runtime', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const confirm = dialog.locator('.ant-modal-footer button').last();
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox', { name: '输入完整 Session ID' }).fill('session-browser');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox', { name: '输入完整 Session ID' }).fill(id);
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(fixture.requests.filter(value => value.method === 'DELETE').map(value => value.path)).toEqual([`/api/runtime/bridge-sessions/${id}/reclaim`]);
  expect(fixture.errors).toEqual([]);
});

test('business cycles without a retained cycle record still expose their existing Tasks', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0] = { ...fixture.tasks[0], taskOrigin: 'release-cycle', releaseKey: 'legacy-cycle', releaseCycleName: '旧周期' };
  await page.goto('/#/release-cycles?cycle=legacy-cycle');
  const cycleDetails = page.getByRole('region', { name: '旧周期', exact: true });
  await expect(cycleDetails).toBeVisible();
  await expect(cycleDetails.getByRole('heading', { name: '回归测试 任务', exact: true })).toBeVisible();
  await expect(cycleDetails.getByRole('button', { name: '浏览器回归任务', exact: true })).toBeVisible();
  await expect(cycleDetails.getByRole('button', { name: '删除周期及任务产物', exact: true })).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test('a release cycle pauses, resumes and starts its first Task from the Web page', async ({page}) => {
  let cycle={id:'pause-browser',name:'可暂停周期',releaseKey:'v2',status:'active',createdAt:'2026-11-26T00:00:00Z',taskCount:0,
    schedules:[{enabled:true,nextRunAt:'2026-11-27T15:00:00Z'}]};
  const fixture=await mockWorkbench(page,async(route,request)=>{
    const json=(value:unknown)=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if(request.path==='/api/release-cycles'){await json([cycle]);return true;}
    if(request.path.startsWith('/api/release-cycles/pause-browser/tasks?')){await json([]);return true;}
    if(request.path.startsWith('/api/release-cycles/pause-browser/analysis?')){await json({trend:[]});return true;}
    if(request.path.endsWith('/pause')||request.path.endsWith('/resume')){
      cycle={...cycle,status:request.path.endsWith('/pause')?'paused':'active'};await json(cycle);return true;
    }
    if(request.path==='/api/release-cycles/pause-browser/tasks'&&request.method==='POST'){await json(fixture.tasks[0]);return true;}
    return false;
  });
  await page.goto('/#/release-cycles?cycle=pause-browser');
  const details=page.getByRole('region',{name:'可暂停周期',exact:true});
  await details.getByRole('button',{name:'暂停周期',exact:true}).click();
  await expect(details.getByRole('button',{name:'恢复周期',exact:true})).toBeVisible();
  await expect(details.getByRole('button',{name:'立即执行',exact:true})).toHaveCount(0);
  await expect(details).toContainText('不补跑暂停期间的任务');
  await details.getByRole('button',{name:'恢复周期',exact:true}).click();
  await expect(details.getByRole('button',{name:'立即执行',exact:true})).toBeVisible();
  await details.getByRole('button',{name:'立即执行',exact:true}).click();
  await expect(page.locator('.task-detail-modal')).toBeVisible();
  for(const action of ['pause','resume','tasks']){
    const request=fixture.requests.find(item=>item.method==='POST'&&item.path===`/api/release-cycles/pause-browser/${action}`)!;
    expect(request.headers['x-release-cycle-created-at']).toBe(cycle.createdAt);
    if(action==='tasks')expect(request.headers['idempotency-key']).toBeTruthy();
  }
  expect(fixture.errors).toEqual([]);
});

test('a closed release cycle can reopen with its original timetable', async ({page}) => {
  const closedAt = '2026-11-26T12:30:00Z';
  const nextRunAt = '2026-11-27T15:00:00Z';
  let cycle = { id: 'reopen-browser', name: '已结束的回归周期', releaseKey: 'v2', status: 'closed',
    createdAt: '2026-11-26T00:00:00Z', closedAt, taskCount: 7, schedules: [{ enabled: false, nextRunAt }] };
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.path === '/api/release-cycles') { await json([cycle]); return true; }
    if (request.path === '/api/release-cycles/reopen-browser/reopen' && request.method === 'POST') {
      cycle = { ...cycle, status: 'active', closedAt: '', schedules: [{ enabled: true, nextRunAt }] };
      await json(cycle);
      return true;
    }
    return false;
  });
  await page.goto('/#/release-cycles');
  const card = page.locator('.release-cycle-card');
  await card.getByRole('button', { name: '重新开启', exact: true }).click();
  const confirmation = page.getByRole('dialog');
  const restore = confirmation.getByRole('checkbox', { name: '恢复结束前已启用的定时计划' });
  await expect(restore).not.toBeChecked();
  await restore.check();
  await confirmation.getByRole('button', { name: '重新开启', exact: true }).click();
  await expect(card.getByText('进行中', { exact: true })).toBeVisible();
  await expect(card).toContainText(nextRunAt);
  await expect(card).toContainText('7 个 Task');
  const request = fixture.requests.find(item => item.path === '/api/release-cycles/reopen-browser/reopen');
  expect(request?.body).toEqual({ restoreSchedules: true, closedAt });
  expect(request?.headers['x-release-cycle-created-at']).toBe(cycle.createdAt);
  expect(fixture.errors).toEqual([]);
});
