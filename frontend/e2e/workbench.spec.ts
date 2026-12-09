import { test, expect, type Locator, type Route } from '@playwright/test';
import { makeTask, mockWorkbench } from './fixtures';

test('cold runtime inventory and health checks can finish after thirty seconds', async ({ page }) => {
  await page.clock.install();
  const pending = new Map<string, Route>();
  const failed: string[] = [];
  page.on('requestfailed', request => failed.push(new URL(request.url()).pathname));
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (['/api/runtime/bridge-sessions', '/api/health'].includes(request.path)) {
      pending.set(request.path, route); return true;
    }
    return false;
  });
  await page.goto('/#/runtime');
  await expect.poll(() => pending.size).toBe(2);
  await page.clock.fastForward(35000);
  expect(failed).toEqual([]);
  await pending.get('/api/runtime/bridge-sessions')!.fulfill({ json: { summary: {}, tasks: [], sessions: [] } });
  await pending.get('/api/health')!.fulfill({ json: {
    storage: { ok: true, quickCheck: 'ok' }, state: { ok: true }, runtime: { storageCapacity: { ok: true } },
  } });
  await expect(page.getByText('ok', { exact: true })).toBeVisible();
  await expect(page.locator('.inventory-loading')).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test('runtime file cleanup pause survives refresh and can be resumed', async ({ page }) => {
  await page.clock.install();
  let paused = false;
  const id = '11111111-1111-4111-8111-111111111111';
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path.startsWith(`/api/runtime/file-cleanups/${id}/`)) {
      paused = request.path.endsWith('/pause');
      await route.fulfill({ json: { id, paused } }); return true;
    }
    if (request.path === '/api/runtime/bridge-sessions') {
      await route.fulfill({ json: { summary: {}, tasks: [], sessions: [], fileCleanups: [
        { id, taskId: 'deleted-task', paused, remainingEntries: 42, reclaimedBytes: 1024, lastError: '' },
      ] } }); return true;
    }
    return false;
  });
  await page.goto('/#/runtime');
  await page.getByRole('button', { name: '暂停清理', exact: true }).click();
  await expect(page.getByText('清理已暂停，剩余文件保留。', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: '恢复清理', exact: true })).toBeVisible();
  const scansWhilePaused = fixture.requests.filter(request => request.path === '/api/runtime/bridge-sessions').length;
  await page.clock.fastForward(10000);
  expect(fixture.requests.filter(request => request.path === '/api/runtime/bridge-sessions')).toHaveLength(scansWhilePaused);
  await page.getByRole('button', { name: '恢复清理', exact: true }).click();
  await expect(page.getByRole('button', { name: '暂停清理', exact: true })).toBeVisible();
  expect(fixture.requests.filter(request => request.method === 'POST').map(request => request.path))
    .toEqual([`/api/runtime/file-cleanups/${id}/pause`, `/api/runtime/file-cleanups/${id}/resume`]);
});

test('accepted deletion closes its confirmation, survives reload and finishes in the background', async ({ page }) => {
  let completed = false;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === '/api/sessions/fixture-task' && request.method === 'DELETE') {
      expect(request.headers.prefer).toBe('respond-async');
      fixture.tasks[0] = { ...fixture.tasks[0], version: 4, deletion: { state: 'preparing' } };
      await route.fulfill({ status: 202, json: { ok: true, accepted: true, deleted: false, task: fixture.tasks[0] } }); return true;
    }
    if (request.path === '/api/sessions/fixture-task/deletion') {
      await route.fulfill({ json: { ok: true, accepted: !completed, deleted: completed } }); return true;
    }
    return false;
  });
  await page.goto('/#/tasks?task=fixture-task&tab=business-summary');
  const detail = page.locator('.task-detail-modal');
  await openTaskTools(detail);
  await detail.getByRole('button', { name: '删除任务及产物', exact: true }).click();
  await page.locator('.ant-modal-confirm').getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => fixture.requests.filter(request => request.path.endsWith('/deletion')).length).toBeGreaterThan(0);
  await expect(page.locator('.ant-modal-confirm')).toBeHidden();
  await expect(detail).toBeHidden();
  await expect(page.locator('.task-card').getByText('删除中', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator('.task-card').getByText('删除中', { exact: true })).toBeVisible();
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
  completed = true; fixture.tasks.length = 0;
  await expect(page.locator('.task-card')).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test('a background deletion failure retains the Task and displays its recovery state', async ({ page }) => {
  let failed = false;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === '/api/sessions/fixture-task' && request.method === 'DELETE') {
      fixture.tasks[0] = { ...fixture.tasks[0], version: 4, deletion: { state: 'preparing' } };
      await route.fulfill({ status: 202, json: { accepted: true, deleted: false, task: fixture.tasks[0] } }); return true;
    }
    if (request.path.endsWith('/deletion')) {
      if (failed) fixture.tasks[0] = { ...fixture.tasks[0], version: 5,
        deletion: { state: 'recovering', error: '原文件恢复被权限阻止' } };
      await route.fulfill({ json: { deleted: false, failed, task: fixture.tasks[0], ...(failed ? { error: '原文件恢复被权限阻止' } : {}) } }); return true;
    }
    return false;
  });
  await page.goto('/#/tasks?task=fixture-task');
  const detail = page.locator('.task-detail-modal');
  await openTaskTools(detail);
  await detail.getByRole('button', { name: '删除任务及产物', exact: true }).click();
  await page.locator('.ant-modal-confirm').getByRole('button', { name: '删除', exact: true }).click();
  await expect(detail).toBeHidden();
  failed = true;
  await expect(page.locator('.task-card')).toContainText('删除失败，正在恢复原文件');
  await expect(page.locator('.task-card')).toContainText('原文件恢复被权限阻止');
  await page.reload();
  await expect(page.locator('.task-card')).toContainText('删除失败，正在恢复原文件');
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test('background history pages keep old active executions visible and refresh their terminal result', async ({ page }) => {
  let running = true;
  const history = Array.from({ length: 65 }, (_, index) => ({ id: `finished-${index}`, label: `历史后台 ${index}`, status: 'succeeded' }));
  const fixture = await mockWorkbench(page, async (route, request) => {
    const url = new URL(request.path, 'http://fixture');
    if (!url.pathname.endsWith('/external-attempts')) return false;
    const active = { id: 'old-active', label: '早期启动的后台任务', status: running ? 'running' : 'succeeded' };
    const values = url.searchParams.get('status') === 'running' ? running ? [active] : [] : [...history, ...(!running ? [active] : [])];
    const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit'));
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(values.slice(offset, offset + limit)) });
    return true;
  });
  fixture.tasks[0].activeExternalAttempts = 1;
  await page.goto('/#/tasks?task=fixture-task&tab=background');
  const detail = page.locator('.task-detail-modal'), output = detail.getByTestId('report-content');
  await expect(output.getByText('old-active', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '更早记录', exact: true }).click();
  await expect(output.getByText('finished-64', { exact: true })).toBeVisible();
  await expect(output.getByText('old-active', { exact: true })).toBeVisible();
  await expect(output.getByText('finished-0', { exact: true })).toHaveCount(0);
  running = false; fixture.tasks[0].activeExternalAttempts = 0;
  await expect(output.locator('.tracking-attempt-item').filter({ hasText: 'old-active' }).locator('.status-badge')).toHaveText('成功');
  await detail.getByRole('button', { name: '较新记录', exact: true }).click();
  await expect(output.getByText('finished-0', { exact: true })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

async function openTaskTools(detail: Locator) {
  const tools = detail.locator('.detail-tools');
  if (await tools.getAttribute('open') === null) await tools.locator('summary').click();
}

test('Task media cleanup confirms all media at once without selecting files', async ({ page }) => {
  const task = makeTask();
  const endpoint = `/api/sessions/${task.id}/test-media`;
  const token = 'a'.repeat(64);
  let remaining = 205;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === `${endpoint}?scope=task`) {
      expect(request.headers['x-task-created-at']).toBe(task.createdAt);
      await route.fulfill({ json: { scope: 'task', token, canDelete: true, fileCount: remaining,
        bytes: remaining * 1048576, reclaimableBytes: remaining * 1048576 } });
      return true;
    }
    if (request.path === endpoint && request.method === 'DELETE') {
      expect(request.headers['x-task-created-at']).toBe(task.createdAt);
      expect(request.body).toEqual({ scope: 'task', token });
      remaining = 0;
      await route.fulfill({ json: { totalFiles: 205, deletedFiles: 205, failedFiles: 0, reclaimedBytes: 205 * 1048576 } });
      return true;
    }
    return false;
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/tasks?task=${task.id}&tab=business-reports`);
  const detail = page.locator('.task-detail-modal');
  await openTaskTools(detail);
  await detail.getByRole('button', { name: '删除媒体产物' }).click();
  const cleanup = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(cleanup).toContainText('共 205 个媒体文件');
  await expect(cleanup).toContainText('预计释放 205.0 MiB');
  await expect(cleanup).toContainText('任务、日志和 pytest 报告会保留');
  await expect(cleanup.getByRole('checkbox')).toHaveCount(0);
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(0);
  await cleanup.getByRole('button', { name: '确认删除全部媒体', exact: true }).click();
  await expect(cleanup).toContainText('暂无可清理的测试媒体');
  await expect(cleanup.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeDisabled();
  await cleanup.getByRole('button', { name: '关闭', exact: true }).last().click();
  await expect(detail).toBeVisible();
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test('an ongoing Task media cleanup displays progress after reopening and prevents duplicate deletion', async ({ page }) => {
  const task = makeTask();
  const endpoint = `/api/sessions/${task.id}/test-media?scope=task`;
  let cleaning = true;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path !== endpoint) return false;
    await route.fulfill({ json: { scope: 'task', token: 'a'.repeat(64), canDelete: !cleaning, cleaning,
      fileCount: cleaning ? 80 : 0, deletedFiles: cleaning ? 20 : 100, bytes: 0, reclaimableBytes: 0 } });
    return true;
  });
  await page.goto(`/#/tasks?task=${task.id}&tab=background`);
  await openTaskTools(page.locator('.task-detail-modal'));
  await page.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(dialog).toContainText('已删除 20 个，剩余 80 个');
  await expect(dialog.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeDisabled();
  cleaning = false;
  await expect(dialog).toContainText('暂无可清理的测试媒体');
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});


test('React workbench opens every migrated page and non-terminal Task detail tabs', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '持久任务总览' })).toBeVisible();
  await page.getByRole('link', { name: '任务 Session' }).click();
  await page.locator('#view-tasks .task-grid').getByRole('button', { name: '浏览器回归任务', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (const name of ['任务摘要', '业务轨迹', 'Agent 记录', '后台与调度', '操作审计']) {
    await dialog.getByRole('tab', { name, exact: true }).click();
    await expect(dialog.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
  }
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  for (const [nav, heading] of [['版本周期', '版本周期'], ['Skills', 'Skills'], ['运行库存', '运行库存'], ['操作审计', '操作审计']]) {
    await page.getByRole('link', { name: nav, exact: true }).click();
    await expect(page.locator('.workbench-header h1')).toContainText(heading);
  }
  expect(fixture.errors).toEqual([]);
});

test('task editor preserves the complete create-and-start payload and its idempotency key', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path !== '/api/sessions/start') return false;
    const created = { ...fixture.tasks[0], id: 'new-task', name: '新建任务测试', status: 'queued' as const };
    fixture.tasks.push(created);
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(created) });
    return true;
  });
  await page.goto('/');
  await page.locator('.workbench-header').getByRole('button', { name: '新建任务', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('任务名称', { exact: true }).fill('新建任务测试');
  await dialog.getByLabel('ID', { exact: true }).fill('new-task');
  await dialog.getByLabel('任务目标 / 首次指令', { exact: true }).fill('验证完整任务创建');
  await dialog.getByRole('button', { name: '创建并启动', exact: true }).click();
  await expect.poll(() => fixture.requests.filter(value => value.path === '/api/sessions/start').length).toBe(1);
  const request = fixture.requests.find(value => value.path === '/api/sessions/start')!;
  expect(request.body).toMatchObject({ id: 'new-task', name: '新建任务测试', objective: '验证完整任务创建', project: 'cloudRecord', testType: 'regression', workspaceMode: 'shared', sourceMode: 'shared-repo', enabled: true, autoResume: true, maxRetries: 2 });
  expect(request.headers['idempotency-key']).toBeTruthy();
  expect((request.body as { idempotencyKey: string }).idempotencyKey).toBe(request.headers['idempotency-key']);
});

test('production bootstrap authenticates before requesting any React build artifact', async ({ page }) => {
  let authenticated = false;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path !== '/api/auth/session') return false;
    if (request.method === 'POST') authenticated = request.headers.authorization === `Basic ${Buffer.from('tester:password').toString('base64')}`;
    await route.fulfill({ status: request.method === 'POST' && !authenticated ? 401 : 200, contentType: 'application/json', headers: { 'x-codex-auth-required': '1' }, body: JSON.stringify({ ok: authenticated }) });
    return true;
  });
  const artifacts: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/frontend/')) artifacts.push(request.url()); });
  await page.goto('/');
  await expect(page.locator('#bootLogin')).toBeVisible();
  expect(artifacts).toEqual([]);
  await page.locator('#bootLogin input[name="user"]').fill('tester');
  await page.locator('#bootLogin input[name="pass"]').fill('password');
  await page.locator('#bootLogin button').click();
  await expect(page.getByRole('heading', { name: '持久任务总览' })).toBeVisible();
  expect(artifacts.length).toBeGreaterThan(1);
  expect(fixture.errors).toEqual([]);
});

test('Task complete, restore, reset and delete preserve generation guards and confirmations', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!['POST', 'DELETE'].includes(request.method) || !request.path.startsWith('/api/sessions/fixture-task')) return false;
    const operation = request.method === 'DELETE' ? 'delete' : request.path.split('/').at(-1);
    if (operation === 'complete') fixture.tasks[0] = { ...fixture.tasks[0], status: 'completed', version: 4 };
    if (operation === 'restore') fixture.tasks[0] = { ...fixture.tasks[0], status: 'waiting_input', version: 5 };
    if (operation === 'reset') fixture.tasks[0] = { ...fixture.tasks[0], status: 'idle', persistentSessionKey: '', version: 6 };
    if (operation === 'delete') fixture.tasks.length = 0;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(operation === 'delete' ? { ok: true } : fixture.tasks[0]) });
    return true;
  });
  await page.goto('/#/tasks?task=fixture-task');
  const detail = page.locator('.task-detail-modal');
  await expect(detail).toBeVisible();
  for (const [button, confirm, next] of [['确认完成', '确定', '恢复并继续'], ['恢复并继续', '确定', '重置上下文'], ['重置上下文', '确定', '编辑']] as const) {
    await detail.getByRole('button', { name: button, exact: true }).click();
    await page.locator('.ant-modal-confirm').getByRole('button', { name: confirm, exact: true }).click();
    if (['重置上下文', '编辑'].includes(next)) await openTaskTools(detail);
    await expect(detail.getByRole('button', { name: next, exact: true })).toBeVisible();
  }
  await openTaskTools(detail);
  await detail.getByRole('button', { name: '删除任务及产物', exact: true }).click();
  await page.locator('.ant-modal-confirm').getByRole('button', { name: '取消', exact: true }).click();
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(0);
  await openTaskTools(detail);
  await detail.getByRole('button', { name: '删除任务及产物', exact: true }).click();
  await page.locator('.ant-modal-confirm').getByRole('button', { name: '删除', exact: true }).click();
  await expect(detail).toBeHidden();
  const operations = fixture.requests.filter(request => ['POST', 'DELETE'].includes(request.method) && request.path.startsWith('/api/sessions/fixture-task'));
  expect(operations).toHaveLength(4);
  for (const request of operations) {
    expect(request.headers['x-task-created-at']).toBe('2026-11-24T00:00:00.000Z');
    expect(request.headers['idempotency-key']).toBeTruthy();
  }
  expect(fixture.errors).toEqual([]);
});

test('unsent instructions survive API authentication expiry and login', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path !== '/api/sessions/fixture-task/run') return false;
    await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Session expired' }) });
    return true;
  });
  await page.goto('/#/tasks?task=fixture-task');
  const detail = page.locator('.task-detail-modal');
  await detail.getByText('下一步指令', { exact: true }).click();
  const input = detail.getByRole('textbox', { name: '下一步指令', exact: true });
  await input.fill('保留这段尚未提交成功的指令');
  await detail.getByRole('button', { name: '继续任务', exact: true }).click();
  const login = page.getByRole('dialog').filter({ hasText: '用户名 / Username' });
  await expect(login).toBeVisible();
  await login.getByLabel('用户名 / Username').fill('tester');
  await login.getByLabel('密码 / Password').fill('password');
  await login.getByRole('button', { name: '登录 / Sign in' }).click();
  await expect(login).toBeHidden();
  await expect(input).toHaveValue('保留这段尚未提交成功的指令');
  expect(fixture.errors).toEqual([]);
});

test('task history deep links and filters survive page navigation', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks.push({ ...fixture.tasks[0], id: 'archived', name: '历史任务', status: 'completed' });
  await page.goto('/');
  await page.getByRole('link', { name: '查看历史', exact: true }).click();
  await expect(page.locator('#view-tasks .task-grid').getByRole('button', { name: /历史任务/ })).toBeVisible();
  await expect(page.locator('#view-tasks .task-grid').getByRole('button', { name: '浏览器回归任务', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Skills', exact: true }).click();
  await page.getByRole('link', { name: '任务 Session', exact: true }).click();
  await expect(page.locator('#view-tasks .task-grid').getByRole('button', { name: /历史任务/ })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

test('disabled Tasks save without starting and keep their configuration editable', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    const created = { ...fixture.tasks[0], ...request.body as object, id: 'disabled-new', status: 'idle' as const };
    if (request.path === '/api/sessions' && request.method === 'POST') {
      fixture.tasks.push(created); await route.fulfill({ contentType: 'application/json', body: JSON.stringify(created) }); return true;
    }
    if (request.path === '/api/sessions/disabled-new' && request.method === 'PUT') {
      fixture.tasks[1] = { ...fixture.tasks[1], ...request.body as object, version: 4 };
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(fixture.tasks[1]) }); return true;
    }
    return false;
  });
  await page.goto('/');
  await page.locator('.workbench-header').getByRole('button', { name: '新建任务', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '新建任务 Session', exact: true });
  await editor.getByLabel('任务名称', { exact: true }).fill('先保存配置');
  await editor.getByLabel('ID', { exact: true }).fill('disabled-new');
  await editor.getByLabel('任务目标 / 首次指令').fill('保存后再执行');
  await editor.getByRole('checkbox', { name: '启用', exact: true }).uncheck();
  await editor.locator('.ant-modal-footer button').last().click();
  const detail = page.locator('.task-detail-modal');
  await expect(detail).toBeVisible();
  expect(fixture.requests.some(value => value.path === '/api/sessions/start')).toBe(false);
  await openTaskTools(detail);
  await detail.getByRole('button', { name: '编辑', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑任务', exact: true });
  await expect(edit.getByLabel('ID', { exact: true })).toBeDisabled();
  await edit.getByLabel('任务目标 / 首次指令').fill('更新后的目标');
  await edit.locator('.ant-modal-footer button').last().click();
  await expect(edit).toBeHidden();
  expect(fixture.requests.find(value => value.method === 'PUT')?.body).toMatchObject({ id: 'disabled-new', objective: '更新后的目标', enabled: false });
  expect(fixture.errors).toEqual([]);
});

test('hidden workbench pages pause dashboard polling', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0].status = 'running';
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '持久任务总览' })).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const count = fixture.requests.filter(value => value.path.startsWith('/api/dashboard?')).length;
  await page.clock.runFor(10000);
  expect(fixture.requests.filter(value => value.path.startsWith('/api/dashboard?'))).toHaveLength(count);
  expect(fixture.errors).toEqual([]);
});

for (const destination of ['another-task', 'replacement'] as const) test(`a delayed delete response preserves ${destination} and its draft`, async ({ page }) => {
  let finishDeletion!: () => Promise<void>;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.method !== 'DELETE' || request.path !== '/api/sessions/fixture-task') return false;
    await new Promise<void>(resolve => {
      finishDeletion = async () => {
        const index = fixture.tasks.findIndex(task => task.id === 'fixture-task' && task.createdAt === '2026-11-24T00:00:00.000Z');
        if (index >= 0) fixture.tasks.splice(index, 1);
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) }); resolve();
      };
    });
    return true;
  });
  if (destination === 'another-task') fixture.tasks.push(makeTask({ id: 'second-task', name: '另一个任务' }));
  await page.goto('/#/tasks?task=fixture-task');
  const detail = page.locator('.task-detail-modal');
  await openTaskTools(detail);
  await detail.getByRole('button', { name: '删除任务及产物', exact: true }).click();
  const confirm = page.locator('.ant-modal-confirm');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => typeof finishDeletion).toBe('function');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  // Browser navigation remains available while the server finishes the request.
  if (destination === 'another-task') await page.evaluate(() => { location.hash = '/tasks?task=second-task'; });
  else fixture.tasks[0] = makeTask({ name: '重建后的任务', createdAt: '2026-11-24T02:00:00.000Z', version: 1 });
  await expect(detail).toContainText(destination === 'another-task' ? '另一个任务' : '重建后的任务');
  await detail.getByText('下一步指令', { exact: true }).click();
  const input = detail.getByRole('textbox', { name: '下一步指令', exact: true });
  await input.fill('保留新任务的草稿');
  await finishDeletion();
  await expect.poll(() => fixture.requests.filter(value => value.path.startsWith('/api/dashboard?')).length).toBeGreaterThan(1);
  await expect(detail).toBeVisible();
  await expect(input).toHaveValue('保留新任务的草稿');
  await expect(page).toHaveURL(destination === 'another-task' ? /task=second-task/ : /task=fixture-task/);
  expect(fixture.errors).toEqual([]);
});

test('bootstrap retry recovers after the module request fails once', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  let failed = false;
  await page.route(/\/frontend\/assets\/index-[^/]+\.js$/, async route => {
    if (!failed) { failed = true; await route.abort('failed'); }
    else await route.continue();
  });
  await page.goto('/');
  await expect(page.locator('#bootRetry')).toBeVisible();
  await page.locator('#bootRetry').click();
  await expect(page.getByRole('heading', { name: '持久任务总览' })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});


test('a missing Task can be closed even when opened directly on the CLI tab', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  await page.goto('/#/tasks?task=missing&tab=task-terminal');
  const detail = page.locator('.task-detail-modal');
  await expect(detail.getByText('Task not found', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(detail).toBeHidden();
  await expect(page).not.toHaveURL(/task=missing/);
  expect(fixture.errors).toEqual([]);
});

test('Task media cleanup explains which files are retained for other Tasks', async ({ page }) => {
  const task = makeTask();
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith(`/api/sessions/${task.id}/test-media`)) return false;
    await route.fulfill({ json: { scope: 'task', token: 'shared-preview', canDelete: true,
      fileCount: 0, protectedFileCount: 3, bytes: 0, reclaimableBytes: 0 } });
    return true;
  });
  await page.goto(`/#/tasks?task=${task.id}`);
  const detail = page.locator('.task-detail-modal');
  await detail.locator('.detail-tools summary').click();
  await detail.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(dialog).toContainText('3 个媒体文件被其他任务引用，将保留');
  await expect(dialog.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeDisabled();
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});
