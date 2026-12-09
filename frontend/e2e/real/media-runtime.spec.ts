import { test, expect } from './fixtures';

test('08-27 real media deletion keeps the Task, report and case logs accessible', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-media');
  const seeded = await platform.seed<any>(`return require('./test/fixtures/platform-e2e-data.cjs').publishResult(${JSON.stringify(task.id)});`);
  await platform.login(page);
  await page.goto(`/#/tasks?task=${task.id}&tab=business-reports`);
  const detail = page.locator('.task-detail-modal');
  await detail.locator('.detail-tools summary').click();
  await detail.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  const cleanup = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(cleanup).toContainText('共 1 个媒体文件');
  await expect(cleanup.getByRole('checkbox')).toHaveCount(0);
  await cleanup.getByRole('button', { name: '确认删除全部媒体', exact: true }).click();
  await expect(cleanup).toContainText('暂无可清理的测试媒体');
  const rows = await platform.seed<any>(`return { resources:getDatabase().prepare('SELECT id,media_deleted_at FROM skill_report_artifact_resources WHERE task_id=?').all(${JSON.stringify(task.id)}),task:store.getSession(${JSON.stringify(task.id)}) };`);
  expect(rows.resources.some((row: any) => row.media_deleted_at)).toBe(true);
  expect(rows.task.id).toBe(task.id);
  const artifact = seeded.report.artifacts[0];
  const html = await page.request.get(`/api/sessions/${task.id}/skill-reports/${seeded.report.id}/artifacts/${artifact.id}`);
  expect(html.status()).toBe(200);
  expect(await html.text()).toContain('E2E pytest report');
  expect(await platform.seed(`return fs.existsSync(${JSON.stringify(seeded.logPath)});`)).toBe(true);
  expect((await page.request.get(`/api/sessions/${task.id}/external-attempts/${seeded.externalId}/log`)).status()).toBe(200);
});

test('19-21 real inventory, health and precise runtime reclaim leave Task history intact', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-runtime');
  const runtime = await platform.seed<any>(`store.updateSession({...store.getSession(${JSON.stringify(task.id)}),status:'waiting_review'});return require('./test/fixtures/platform-e2e-data.cjs').createRuntime(${JSON.stringify(task.id)});`);
  await platform.login(page);
  const complete = await page.request.post(`/api/sessions/${task.id}/complete`);
  expect(complete.status()).toBe(200);
  await page.goto('/#/runtime');
  await expect(page.getByText('ok', { exact: true })).toBeVisible();
  const row = page.locator('.inventory-row').filter({ hasText: runtime.sessionId });
  await row.getByRole('button', { name: '仅回收 Runtime', exact: true }).click();
  const confirmation = page.getByRole('dialog');
  const confirm = confirmation.locator('.ant-modal-footer button').last();
  await expect(confirm).toBeDisabled();
  await confirmation.getByRole('textbox', { name: '输入完整 Session ID' }).fill(runtime.sessionId);
  await confirm.click();
  await expect(confirmation).toBeHidden();
  await expect.poll(async () => (await (await page.request.get('/api/runtime/bridge-sessions')).json()).sessions.some((value: any) => value.sessionId === runtime.sessionId), { timeout: 15000 }).toBe(false);
  expect((await (await page.request.get(`/api/sessions/${task.id}`)).json()).status).toBe('completed');
  const restore = await page.request.post(`/api/sessions/${task.id}/restore`);
  expect(restore.status()).toBe(409);
});

test('08 media referenced by another Task remains protected in a Task-wide cleanup', async ({ page, platform }) => {
  const owner = await platform.createTask('e2e-shared-media', { workspaceMode: 'session-clone' });
  const result = await platform.seed<any>(`const fixture=require('./test/fixtures/platform-e2e-data.cjs');fixture.freezeSource('e2e-shared-media');const result=await fixture.publishResult('e2e-shared-media');store.saveSession('e2e-media-reader',{name:'Media reader',objective:'Keep shared evidence',workingDir:path.dirname(result.mediaPath)});return result;`);
  await platform.login(page);
  await page.goto(`/#/tasks?task=${owner.id}`);
  await page.locator('.task-detail-modal .detail-tools summary').click();
  await page.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(dialog).toContainText('被其他任务引用，将保留');
  await expect(dialog.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeDisabled();
  expect(await platform.seed(`return fs.existsSync(${JSON.stringify(result.mediaPath)});`)).toBe(true);
  expect((await page.request.get('/api/sessions/e2e-media-reader')).status()).toBe(200);
});
