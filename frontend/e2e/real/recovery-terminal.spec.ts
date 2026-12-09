import { test, expect } from './fixtures';

test('05 real accepted run survives a lost response and reload without a second Turn', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-lost-run');
  await platform.login(page);
  const keys: string[] = [];
  await page.route(`**/api/sessions/${task.id}/run`, async route => {
    keys.push(route.request().postDataJSON().idempotencyKey);
    const response = await route.fetch();
    if (keys.length === 1) await route.abort('connectionreset');
    else await route.fulfill({ response });
  });
  await page.goto(`/#/tasks?task=${task.id}`);
  let detail = page.locator('.task-detail-modal');
  await detail.getByText('下一步指令', { exact: true }).click();
  await detail.getByRole('button', { name: '启动任务', exact: true }).click();
  await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}`)).json()).status).toBe('waiting_review');
  await page.reload();
  detail = page.locator('.task-detail-modal');
  await detail.getByText('下一步指令', { exact: true }).click();
  await detail.getByRole('button', { name: '继续任务', exact: true }).click();
  await expect.poll(() => keys.length).toBe(2);
  expect(keys[1]).toBe(keys[0]);
  expect((await (await page.request.get(`/api/sessions/${task.id}/turns`)).json())).toHaveLength(1);
});

test('18 real CLI WebSocket echoes input and archived replay does not start another process', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-cli');
  const runtime = await platform.seed<any>(`store.updateSession({...store.getSession(${JSON.stringify(task.id)}),status:'waiting_review'});return require('./test/fixtures/platform-e2e-data.cjs').createRuntime(${JSON.stringify(task.id)});`);
  await platform.login(page);
  const received: string[] = [];
  const urls: string[] = [];
  page.on('websocket', socket => {
    urls.push(socket.url());
    socket.on('framereceived', frame => received.push(String(frame.payload)));
  });
  await page.goto(`/#/tasks?task=${task.id}&tab=task-terminal`);
  const detail = page.locator('.task-detail-modal');
  await detail.getByRole('button', { name: '重新连接', exact: true }).click();
  await expect.poll(() => received.join('')).toContain('E2E interactive CLI ready');
  const unlock = detail.getByRole('switch');
  await expect(unlock).toBeEnabled();
  await unlock.check();
  await detail.getByTestId('codex-terminal').locator('textarea').pressSequentially('hello');
  await expect.poll(() => received.join('')).toContain('E2E echo:');
  await detail.getByRole('button', { name: 'Ctrl+C', exact: true }).click();
  await expect.poll(() => received.join('')).toContain('E2E interrupted');
  // 保留当前终端进程，刷新页面后应直接恢复最新画面。
  const startsBeforeReload = await platform.seed<number>(`return fs.readFileSync(${JSON.stringify(runtime.targets.codexHome + '/e2e-cli-starts.ndjson')},'utf8').trim().split(${JSON.stringify('\n')}).length;`);
  received.length = 0;
  await page.reload();
  await expect.poll(() => received.join('')).toContain('"screen":');
  await expect(detail.getByTestId('codex-terminal').locator('.xterm-screen')).toContainText('E2E interrupted');
  expect(await platform.seed(`return fs.readFileSync(${JSON.stringify(runtime.targets.codexHome + '/e2e-cli-starts.ndjson')},'utf8').trim().split(${JSON.stringify('\n')}).length;`)).toBe(startsBeforeReload);
  // 隐藏后恢复页面，应协商续传并保留当前画面。
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(() => urls.some(url => new URL(url).searchParams.has('resumeStreamId'))).toBe(true);
  await expect(detail.locator('.terminal-toolbar')).toContainText('已连接');
  const complete = await page.request.post(`/api/sessions/${task.id}/complete`);
  expect(complete.status()).toBe(200);
  const starts = await platform.seed<number>(`return fs.readFileSync(${JSON.stringify(runtime.targets.codexHome + '/e2e-cli-starts.ndjson')},'utf8').trim().split(${JSON.stringify('\n')}).length;`);
  received.length = 0;
  await page.reload();
  await expect.poll(() => received.join('')).toContain('E2E interactive CLI ready');
  await expect(detail.getByRole('switch')).toBeDisabled();
  expect(await platform.seed(`return fs.readFileSync(${JSON.stringify(runtime.targets.codexHome + '/e2e-cli-starts.ndjson')},'utf8').trim().split(${JSON.stringify('\n')}).length;`)).toBe(starts);
  expect(urls.some(url => new URL(url).searchParams.get('taskCreatedAt') === task.createdAt)).toBe(true);
});
