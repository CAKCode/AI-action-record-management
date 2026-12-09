import { test, expect } from './fixtures';

test('09 real server pagination and an older business remain reachable beyond the dashboard window', async ({ page, platform }) => {
  await platform.seed(`for(let i=0;i<501;i++)store.saveSession('e2e-paged-'+i,{name:i===0?'E2E Old Task':'E2E page '+i,objective:'Paging',workingDir:process.env.CODEX_TASK_WORKSPACE_ROOTS,project:i===0?'e2e-old-business':'e2e-big-business'});`);
  await platform.login(page);
  const dashboard = await (await page.request.get('/api/dashboard?taskLimit=100')).json();
  expect(dashboard.sessions.some((value: any) => value.id === 'e2e-paged-0')).toBe(false);
  await page.locator('.business-nav').getByRole('link', { name: /e2e-old-business/ }).click();
  await expect(page.getByRole('button', { name: 'E2E Old Task', exact: true })).toBeVisible();
  await page.goto('/#/tasks?project=e2e-big-business');
  await expect(page.locator('#view-tasks .task-card')).toHaveCount(100);
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await expect(page.locator('#view-tasks .task-card')).toHaveCount(200);
  const ids = await page.locator('#view-tasks .task-identity code').allTextContents();
  expect(new Set(ids).size).toBe(ids.length);
  await page.reload();
  await expect(page.locator('#view-tasks .task-card')).toHaveCount(100);
  expect(page.url()).toContain('project=e2e-big-business');
});

test('09 creation time sorts first, version breaks ties and archived deep links survive refresh', async ({ page, platform }) => {
  await platform.createTask('e2e-sort-new', { name: 'E2E newer version', project: 'e2e-sort', tags: ['version:4.1.0'] });
  await platform.createTask('e2e-sort-old', { name: 'E2E older version', project: 'e2e-sort', tags: ['version:4.0.0'] });
  await platform.seed(`getDatabase().prepare("UPDATE tasks SET created_at='2026-01-01T00:00:00.000Z' WHERE id IN ('e2e-sort-new','e2e-sort-old')").run();`);
  await platform.createTask('e2e-sort-latest', { name: 'E2E newest creation', project: 'e2e-sort', tags: ['version:3.0.0'] });
  await platform.login(page);
  await page.goto('/#/tasks?project=e2e-sort');
  await expect(page.locator('#view-tasks .task-card').first()).toContainText('E2E newest creation');
  await expect(page.locator('#view-tasks .task-card').nth(1)).toContainText('E2E newer version');
  await platform.seed(`return store.updateSession({...store.getSession('e2e-sort-old'),status:'waiting_review'});`);
  expect((await page.request.post('/api/sessions/e2e-sort-old/complete')).status()).toBe(200);
  await page.goto('/#/tasks?filter=history&project=e2e-sort&task=e2e-sort-old&tab=operations');
  await expect(page.locator('.task-detail-modal')).toContainText('E2E older version');
  await page.reload();
  await expect(page.getByRole('tab', { name: '操作审计', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#view-tasks .history-row')).toHaveCount(1);
});

test('28 real navigation preserves language and font settings and fits a narrow viewport', async ({ page, platform }) => {
  await platform.login(page);
  await page.locator('.topbar-actions .toolbar-menu summary').click();
  await page.getByRole('button', { name: 'A+', exact: true }).click();
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('.app-shell')).toHaveAttribute('data-font-size', 'large');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.goto('/#/missing-page');
  await expect(page).toHaveURL(/#\/overview$/);
  await expect(page.locator('.workbench-header h1')).toBeVisible();
});
