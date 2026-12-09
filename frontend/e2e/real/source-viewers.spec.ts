import { test, expect } from './fixtures';

test('04-06-27 a real independent Session seals source, exposes its viewer and restores before deletion', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-source', { workspaceMode: 'session-clone' });
  const source = await platform.seed<any>(`const fixture=require('./test/fixtures/platform-e2e-data.cjs');fixture.freezeSource('e2e-source');await fixture.publishResult('e2e-source');fixture.createRuntime('e2e-source');return store.getSession('e2e-source');`);
  await platform.login(page);
  expect((await page.request.post(`/api/sessions/${task.id}/complete`)).status()).toBe(200);
  const archived = await (await page.request.get(`/api/sessions/${task.id}`)).json();
  expect(archived.archiveState).toBe('archived');
  await page.goto(`/source-viewer.html?task=${task.id}`);
  await expect(page.locator('#info')).toContainText(source.sourceCommit);
  await expect(page.getByRole('link', { name: 'case.py', exact: true })).toBeVisible();
  const file = await page.request.get(`/api/sessions/${task.id}/source/file?path=case.py`);
  expect(file.status()).toBe(200);
  expect(await file.text()).toContain('def test_case');
  expect((await page.request.get(`/api/sessions/${task.id}/source/file?path=../../outside`)).status()).toBe(404);
  expect((await page.request.post(`/api/sessions/${task.id}/restore`)).status()).toBe(200);
  expect((await (await page.request.get(`/api/sessions/${task.id}`)).json()).status).toBe('waiting_input');
  await page.request.post(`/api/sessions/${task.id}/run`, { data: { input: 'E2E_HOLD' } });
  await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}`)).json()).status).toBe('running');
  expect(await platform.seed(`return Boolean(fs.statSync(path.join(store.getSession('e2e-source').sourceRoot,'case.py')).mode & 0o200);`)).toBe(true);
  await page.request.post(`/api/sessions/${task.id}/stop`);
  await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}`)).json()).status, { timeout: 15000 }).toBe('stopped');
  expect((await page.request.delete(`/api/sessions/${task.id}`)).status()).toBe(200);
  expect(await platform.seed(`return fs.existsSync(${JSON.stringify(source.sessionRoot)});`)).toBe(false);
});

test('27 the real report viewer loads its authenticated report iframe', async ({ page, platform }) => {
  await platform.createTask('e2e-report-viewer');
  const result = await platform.seed<any>(`return require('./test/fixtures/platform-e2e-data.cjs').publishResult('e2e-report-viewer');`);
  await platform.login(page);
  const artifact = `/api/sessions/e2e-report-viewer/skill-reports/${result.report.id}/artifacts/${result.report.artifacts[0].id}`;
  await page.goto(`/report-viewer.html?artifact=${encodeURIComponent(artifact)}&title=E2E-report.html`);
  await expect(page).toHaveTitle('E2E-report.html');
  await expect(page.frameLocator('#report').getByRole('heading', { name: 'E2E pytest report' })).toBeVisible();
});
