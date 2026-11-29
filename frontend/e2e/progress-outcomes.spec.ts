import { test, expect } from '@playwright/test';
import { mockWorkbench } from './fixtures';

test('Pass/Fail/Skip segments grow with real counts and stay colored at completion', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0] = { ...fixture.tasks[0], status: 'running', testProgress: { runs: {
    initial: { available: true, status: 'running', total: 100, completed: 40, passed: 20, failed: 10, skipped: 10 },
    rerun1: { available: true, status: 'running', total: 10, completed: 2, passed: 1, failed: 1, skipped: 0 },
  } } };
  fixture.tasks.push({ ...fixture.tasks[0], id: 'row-two', name: '列表状态保留', objective: '保留已展开的任务目标', testProgress: undefined });
  await page.goto('/#/tasks');
  const objective = page.locator('#view-tasks .task-description').nth(1);
  await objective.locator('summary').click();
  await expect(objective).toHaveAttribute('open', '');
  await expect(page.locator('#view-tasks .task-card').first()).toHaveCSS('border-bottom-width', '1px');
  const bars = page.getByRole('progressbar');
  const initial = bars.nth(0);
  const rerun = bars.nth(1);
  await expect(initial).toHaveAttribute('aria-valuenow', '40');
  await expect(initial).toHaveAttribute('aria-valuemax', '100');
  await expect(rerun).toHaveAttribute('aria-valuenow', '2');
  await expect(rerun).toHaveAttribute('aria-valuemax', '10');
  const track = initial.locator('.ant-progress-track');
  await expect.poll(() => track.evaluate(element => (element as HTMLElement).style.width)).toBe('40%');
  const background = await track.evaluate(element => getComputedStyle(element).backgroundImage);
  expect(background).toContain('rgb(72, 214, 173) 50%');
  expect(background).toContain('rgb(239, 119, 109) 75%');
  expect(background).toContain('rgb(203, 166, 247) 100%');
  await page.screenshot({ path: 'test-results/progress-outcomes-running.png', fullPage: true });
  fixture.tasks[0].testProgress!.runs!.initial = { available: true, status: 'running', total: 100, completed: 70, passed: 40, failed: 20, skipped: 10 };
  await expect(initial).toHaveAttribute('aria-valuenow', '70');
  await expect.poll(() => track.evaluate(element => (element as HTMLElement).style.width)).toBe('70%');
  await expect(rerun).toHaveAttribute('aria-valuenow', '2');
  await expect(objective).toHaveAttribute('open', '');
  fixture.tasks[0].testProgress!.runs!.initial = { available: true, status: 'completed', total: 100, completed: 100, passed: 80, failed: 15, skipped: 5 };
  await expect(initial).toHaveAttribute('aria-valuenow', '100');
  await expect(initial).toHaveAttribute('aria-valuetext', /Pass 80; Fail 15; Skip 5/);
  await expect.poll(() => track.evaluate(element => (element as HTMLElement).style.width)).toBe('100%');
  const completed = await track.evaluate(element => getComputedStyle(element).backgroundImage);
  expect(completed).toContain('rgb(72, 214, 173) 80%');
  expect(completed).toContain('rgb(239, 119, 109) 95%');
  expect(completed).toContain('rgb(203, 166, 247) 100%');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: 'test-results/progress-outcomes-completed-mobile.png', fullPage: true });
  expect(fixture.errors).toEqual([]);
});

test('collection fixes the total before HTML exists and pending groups do not hide progressive outcomes', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0] = { ...fixture.tasks[0], status: 'waiting_scheduled', activeExternalAttempts: 2, testProgress: {
    runs: { initial: { available: true, resultKnown: false, status: 'unknown', total: 8495, completed: 0, passed: 0, failed: 0, skipped: 0 } },
    liveProgress: { status: 'pending', pendingReports: 8, code: 'LIVE_PROGRESS_WAITING_FOR_REPORTS' },
  } };
  await page.goto('/#/tasks');
  const card = page.locator('#view-tasks .task-card').first();
  const bar = card.getByRole('progressbar');
  const track = bar.locator('.ant-progress-track');
  // 采集总数独立于 HTML 是否已生成，初始应显示真实分母及空进度条。
  await expect(bar).toHaveAttribute('aria-valuemax', '8495');
  await expect(bar).toHaveAttribute('aria-valuenow', '0');
  await expect(track).toHaveCSS('width', '0px');
  await expect(card.getByRole('status')).toContainText('8 份报告待生成');
  await expect(card).not.toContainText('不可读');
  // 部分 HTML 开始更新，串行分组仍待生成，进度继续增长且分母保持不变。
  fixture.tasks[0].testProgress = {
    runs: { initial: { available: true, resultKnown: true, status: 'running', total: 8495, completed: 4000, passed: 3000, failed: 500, skipped: 500 } },
    liveProgress: { status: 'pending', pendingReports: 2, code: 'LIVE_PROGRESS_WAITING_FOR_REPORTS' },
  };
  await expect(bar).toHaveAttribute('aria-valuenow', '4000');
  await expect(bar).toHaveAttribute('aria-valuemax', '8495');
  await expect(card.getByRole('status')).toContainText('2 份报告待生成');
  await expect(bar).toHaveAttribute('aria-valuetext', /Pass 3000; Fail 500; Skip 500/);
  fixture.tasks[0].testProgress!.runs!.initial = { available: true, resultKnown: true, status: 'running', total: 8495, completed: 5000, passed: 3800, failed: 600, skipped: 600 };
  await expect(bar).toHaveAttribute('aria-valuenow', '5000');
  await expect(bar).toHaveAttribute('aria-valuemax', '8495');
  await expect.poll(() => track.evaluate(element => Number.parseFloat((element as HTMLElement).style.width))).toBeCloseTo(5000 / 8495 * 100, 3);
  // 全部报告就绪后取消待生成提示，完成态继续保留各结果颜色。
  fixture.tasks[0].testProgress = {
    runs: { initial: { available: true, resultKnown: true, status: 'failed', total: 8495, completed: 8495, passed: 7000, failed: 795, skipped: 700 } },
    liveProgress: { status: 'ready', pendingReports: 0 },
  };
  await expect(bar).toHaveAttribute('aria-valuenow', '8495');
  await expect.poll(() => track.evaluate(element => (element as HTMLElement).style.width)).toBe('100%');
  await expect(card.getByRole('status')).toHaveCount(0);
  const background = await track.evaluate(element => getComputedStyle(element).backgroundImage);
  for (const color of ['rgb(72, 214, 173)', 'rgb(239, 119, 109)', 'rgb(203, 166, 247)']) expect(background).toContain(color);
  expect(fixture.errors).toEqual([]);
});

test('a peer without a collected total never produces a false overall 100 percent', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0] = { ...fixture.tasks[0], status: 'waiting_scheduled', activeExternalAttempts: 2, testProgress: {
    runs: { initial: { available: true, resultKnown: true, totalKnown: false, total: 10, completed: 10, passed: 10 } },
    liveProgress: { status: 'pending', pendingReports: 1 },
  } };
  await page.goto('/#/tasks');
  const card = page.locator('#view-tasks .task-card').first();
  // 一路完成，另一路总数未采集时，不能把已知子集的完成率当作整轮进度。
  await expect(card).toContainText('已完成 10 个，总数待采集');
  await expect(card.getByRole('progressbar')).toHaveCount(0);
  fixture.tasks[0].testProgress!.runs!.initial = { available: true, resultKnown: true, totalKnown: true, total: 20, completed: 10, passed: 10 };
  await expect(card.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '20');
  await expect(card.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '10');
  await expect.poll(() => card.locator('.ant-progress-track').evaluate(element => (element as HTMLElement).style.width)).toBe('50%');
  expect(fixture.errors).toEqual([]);
});
