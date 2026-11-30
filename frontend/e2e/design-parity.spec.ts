import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mockWorkbench } from './fixtures';

async function visualStyle(page: Page, selector: string) {
  return page.locator(selector).first().evaluate(element => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return {
      color: style.color, background: style.background, borderColor: style.borderColor,
      borderRadius: style.borderRadius, fontFamily: style.fontFamily, fontSize: style.fontSize,
      padding: style.padding, gap: style.gap, columns: style.gridTemplateColumns,
      width: Math.round(rect.width),
    };
  });
}

for (const width of [1440, 390]) {
  test(`React preserves the original workbench design at ${width}px`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 1000 });
    const original = await context.newPage();
    await original.setViewportSize({ width, height: 1000 });
    const legacy = await mockWorkbench(original);
    const current = await mockWorkbench(page);
    for (const fixture of [legacy, current]) fixture.tasks[0].testProgress = {
      runs: { initial: { available: true, status: 'running', totalKnown: true, resultKnown: true, complete: true, total: 100, completed: 27, passed: 25, failed: 2, percent: 27 } },
    };
    await original.goto('/index.html');
    await page.goto('/');
    await expect(original.locator('#overviewRecentTaskGrid .task-card')).toHaveCount(1);
    await expect(page.locator('.overview-recent-task-grid .task-card')).toHaveCount(1);
    await Promise.all([original.evaluate(() => document.fonts.ready), page.evaluate(() => document.fonts.ready)]);
    for (const selector of ['body', '.sidebar', '.sidebar .brand-mark', '.sidebar .nav-item.active', '.topbar h1', '.metric', '.overview-guide', '.workspace-section', '.overview-business-entry', '.task-card-grid', '.status-badge', '.task-classification']) {
      expect(await visualStyle(page, selector), selector).toEqual(await visualStyle(original, selector));
    }
    await expect(page.locator('.outcome-progress')).toHaveAttribute('aria-valuenow', '27');
    expect((await page.locator('.outcome-progress').boundingBox())?.height).toBe(7);
    // Keep every navigation entry reachable on narrow screens, as in the original.
    await expect(page.getByRole('link', { name: '任务 Session', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: `test-results/workbench-design-${width}.png`, fullPage: true });
    await original.screenshot({ path: `test-results/workbench-original-${width}.png`, fullPage: true });
    await page.getByRole('link', { name: '任务 Session', exact: true }).click();
    await original.locator('.nav-item[data-view="tasks"]').click();
    await expect(page.locator('#view-tasks .task-card')).toHaveCount(1);
    await expect(original.locator('#view-tasks')).toBeVisible();
    for (const selector of ['.task-list-toolbar', '.task-card', '.session-symbol', '.task-description', '.task-row-status', '.session-meta']) {
      expect(await visualStyle(page, `#view-tasks ${selector}`), selector).toEqual(await visualStyle(original, `#view-tasks ${selector}`));
    }
    await page.getByRole('link', { name: 'Skills', exact: true }).click();
    await original.locator('.nav-item[data-view="skills"]').click();
    await expect(page.locator('.skill-card')).toHaveCount(1);
    await expect(original.locator('#view-skills')).toBeVisible();
    for (const selector of ['.skill-grid', '.skill-card', '.skill-glyph', '.skill-meta']) {
      expect(await visualStyle(page, selector), selector).toEqual(await visualStyle(original, selector));
    }
    await page.getByRole('link', { name: '运行库存', exact: true }).click();
    await original.locator('.nav-item[data-view="runtime"]').click();
    await expect(original.locator('#view-runtime')).toBeVisible();
    await expect(page.locator('.protection-card')).toHaveCount(4);
    for (const selector of ['.inventory-summary-band', '#bridgeInventoryMetrics', '.task-storage-section', '.protection-card']) {
      expect(await visualStyle(page, selector), selector).toEqual(await visualStyle(original, selector));
    }
    await page.getByRole('link', { name: '版本周期', exact: true }).click();
    await original.locator('.nav-item[data-view="release-cycles"]').click();
    await expect(original.locator('#view-release-cycles')).toBeVisible();
    expect(await visualStyle(page, '.release-cycle-grid')).toEqual(await visualStyle(original, '.release-cycle-grid'));
    await page.getByRole('link', { name: '任务 Session', exact: true }).click();
    await original.locator('.nav-item[data-view="tasks"]').click();
    await page.locator('#view-tasks .task-title-button').click();
    await original.locator('#view-tasks .task-title-button').click();
    await expect(page.locator('.task-detail-head')).toBeVisible();
    await expect(original.locator('#taskDetailModal')).toBeVisible();
    for (const selector of ['.task-detail-head', '.detail-title-line h2', '.detail-subline', '.detail-actions']) {
      expect(await visualStyle(page, selector), selector).toEqual(await visualStyle(original, selector));
    }
    const dialog = await page.locator('.task-detail-modal .ant-modal-container').boundingBox();
    const previous = await original.locator('#taskDetailModal .modal-card').boundingBox();
    expect(dialog?.width).toBe(previous?.width);
    expect(dialog?.height).toBe(previous?.height);
    expect(dialog?.y).toBe(previous?.y);
    await page.screenshot({ path: `test-results/workbench-detail-${width}.png` });
    expect(current.errors).toEqual([]);
    expect(legacy.errors).toEqual([]);
    await original.close();
  });
}
