import { test, expect } from '@playwright/test';
import baseline from '../src/features/reports/fixtures/legacy-report-semantics.json' with { type: 'json' };
import { mockWorkbench } from './fixtures';

test('reports retain protected artifact links, escaped content and filename copying', async ({ page }) => {
  const report = baseline[4];
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { (window as unknown as { copied: string }).copied = text; } } }));
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.path.includes('/skill-reports?')) { await json(report.args[0]); return true; }
    if (request.path.includes('/external-attempts?')) { await json(report.args[1]); return true; }
    if (request.path.endsWith('/steps')) { await json(report.args[2] || []); return true; }
    return false;
  });
  fixture.tasks[0].id = report.context.taskId;
  await page.goto(`/#/tasks?task=${report.context.taskId}&tab=business-reports`);
  const content = page.getByTestId('report-content');
  const copy = content.locator('[data-action="copy-report-name"]').first();
  await expect(copy).toBeAttached();
  const filename = await copy.getAttribute('data-copy-text');
  await copy.scrollIntoViewIfNeeded(); await copy.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe(filename);
  const expected = report.expected.links.filter(link => decodeURIComponent(link.href || '').includes('/api/'));
  expect(expected.length).toBeGreaterThan(0);
  for (const link of expected) await expect(content.locator(`a[href=${JSON.stringify(link.href)}]`).first()).toBeAttached();
  await expect(content.locator('script')).toHaveCount(0);
  await expect.poll(() => content.evaluate(element => getComputedStyle(element).getPropertyValue('--surface').trim())).toBe('#171b1d');
  await page.screenshot({ path: 'test-results/workbench-report.png', fullPage: true });
  expect(fixture.errors).toEqual([]);
});

test('Agent commands support frozen Skill attribution correction and read-only attempt output', async ({ page }) => {
  const record = baseline[0];
  const fixture = await mockWorkbench(page, async (route, request) => {
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.path.includes('/executions?')) { await json(record.args[1]); return true; }
    if (request.path.includes('/worklogs?')) { await json(record.args[0]); return true; }
    if (request.path.includes('/skill-invocations?')) { await json(record.args[2]); return true; }
    if (request.path.includes('/attempts?')) { await json([{ id: 'attempt-1', status: 'completed', stdoutAvailable: true, stdoutBytes: 12, stderrAvailable: true, stderrBytes: 3, turnInput: 'Run the check' }]); return true; }
    if (request.path.endsWith('/skill-usage')) { await json({ skills: [{ id: 'sample', name: '冻结 Skill', version: 2, contentHash: 'frozen-hash' }] }); return true; }
    if (request.path.endsWith('/executions/execution-agent-record/skills')) { await json({ ok: true }); return true; }
    return false;
  });
  fixture.tasks[0].id = record.context.taskId;
  await page.routeWebSocket('**/attempts/attempt-1/stdout/live?*', socket => { socket.send(JSON.stringify({ type: 'ready', offset: 0, status: 'completed', outputFormat: 'raw' })); socket.send(Buffer.from('raw attempt output\r\n')); socket.send(JSON.stringify({ type: 'end', status: 'completed' })); });
  await page.goto(`/#/tasks?task=${record.context.taskId}&tab=agent-records`);
  const content = page.getByTestId('report-content');
  await content.getByRole('button', { name: '修正归因', exact: true }).click();
  const correction = page.getByRole('dialog').filter({ hasText: '冻结 Skill' });
  await correction.getByRole('checkbox', { name: /冻结 Skill/ }).check();
  await correction.getByRole('textbox').fill('根据实际调用记录补充归因');
  await correction.locator('.ant-modal-footer button').last().click();
  await expect(correction).toBeHidden();
  expect(fixture.requests.find(request => request.method === 'PUT')?.body).toMatchObject({ skillIds: ['sample'], reason: '根据实际调用记录补充归因' });
  const stdout = content.locator('[data-action="view-attempt-output"][data-stream="stdout"]');
  await stdout.scrollIntoViewIfNeeded(); await stdout.click();
  await expect(stdout).toHaveAttribute('aria-expanded', 'true');
  await expect(content.locator('.attempt-terminal .xterm')).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(content.locator('.attempt-terminal .xterm')).toHaveCount(1);
  expect(fixture.errors).toEqual([]);
});

test('locale and font preferences persist, and the workbench fits a narrow viewport', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  await page.goto('/');
  await page.getByText('工具与显示', { exact: true }).click();
  await page.getByText('A+', { exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-font-size', 'large');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('html')).toHaveAttribute('data-font-size', 'large');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: 'test-results/workbench-mobile.png', fullPage: true });
  expect(fixture.errors).toEqual([]);
});
