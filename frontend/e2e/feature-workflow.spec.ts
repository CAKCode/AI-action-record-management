import { test, expect } from '@playwright/test';
import { mockWorkbench } from './fixtures';
import fixture from '../../test/fixtures/feature-workflow.cjs';

test('Feature summary retains its registered map while timeline restores its original event view after reload', async ({ page }) => {
  const artifact = '/api/sessions/fixture-task/skill-reports/plan-report/artifacts/plan-artifact';
  const plan = fixture.plan();
  plan.requirements[0].points[0].title = '<img src=x onerror="window.featureInjected=true">';
  const workflow = { revision: 7, configuration: { ...plan, branch: 'temp/3.19.1-cloud-recording' }, baseline: null,
    stages: [{ key: 'analysis', status: 'succeeded' }, { key: 'test-plan', status: 'succeeded', evidence: {
      artifact: { url: artifact, fileName: 'feature-test-plan.json' }, pointCount: 2 } },
    { key: 'cases', status: 'running' }, { key: 'delivery', status: 'pending' }] };
  const platform = await mockWorkbench(page, async (route, request) => {
    if (request.path.endsWith('/feature-workflow')) { await route.fulfill({ json: workflow }); return true; }
    if (request.path === artifact) { await route.fulfill({ json: plan }); return true; }
    return false;
  });
  platform.tasks[0].testType = 'feature';
  await page.goto('/#/tasks?task=fixture-task');
  const panel = page.getByTestId('feature-workflow');
  await expect(panel).toHaveCount(0);
  await expect(page.locator('.feature-test-summary-empty')).toContainText('尚未执行测试');
  const card = page.getByTestId('feature-workflow-summary');
  await expect(card.getByRole('img', { name: '测试点导图' })).toBeVisible();
  await expect(card).toContainText('temp/3.19.1-cloud-recording');
  await expect(card).toContainText('尚未登记交付 Commit');
  await expect(card.locator('[data-summary-stage]')).toHaveCount(4);
  await card.getByRole('button', { name: '放大查看测试点导图' }).click();
  await expect(page.getByTestId('feature-plan-viewer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('feature-plan-viewer')).toHaveCount(0);
  await page.getByRole('tab', { name: '业务轨迹', exact: true }).click();
  await expect(page.getByTestId('report-content').locator('.business-timeline-page')).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(card).toHaveCount(0);
  const beforeReload = platform.requests.length;
  await page.reload();
  await expect(page.getByTestId('report-content').locator('.business-timeline-page')).toBeVisible();
  await expect(page.locator('.feature-workflow')).toHaveCount(0);
  expect(platform.requests.slice(beforeReload).some(request => request.path.endsWith('/feature-workflow'))).toBe(false);
  await page.getByRole('tab', { name: '任务摘要', exact: true }).click();
  await expect(card).toContainText('尚未推送');
  await card.getByRole('button', { name: '放大查看测试点导图' }).click();
  const viewer = page.getByTestId('feature-plan-viewer');
  await expect(viewer.getByRole('img', { name: '测试点导图' })).toBeVisible();
  const point = viewer.getByRole('button', { name: /P1 <img/ });
  await point.click();
  await expect(viewer.locator('.feature-plan-inspector')).toContainText('查询结果与本次输入一致');
  await expect(viewer.locator('.feature-plan-inspector')).toContainText('test_config.py::test_update');
  await viewer.screenshot({ path: test.info().outputPath('test-point-map.png') });
  expect(await page.evaluate(() => (window as any).featureInjected)).toBeUndefined();
  expect(await viewer.locator('img').count()).toBe(0);
  await viewer.getByRole('button', { name: '收起测试点', exact: true }).click();
  await expect(point).toHaveCount(0);
  await viewer.getByRole('button', { name: '全部展开', exact: true }).click();
  await expect(point).toBeVisible();
  await viewer.getByRole('textbox', { name: '搜索测试点' }).fill('非法输入');
  await expect(viewer.locator('rect[fill="#66501f"]')).toHaveCount(1);
  await expect(viewer.getByRole('link', { name: '下载测试点文件' })).toHaveAttribute('href', artifact);
  await page.reload();
  await expect(card.getByRole('button', { name: '放大查看测试点导图' })).toBeVisible();
  expect(platform.errors).toEqual([]);
});

test('named Case designs stay in the summary map and Case list while the timeline keeps its original events', async ({ page }) => {
  const artifact = '/api/sessions/fixture-task/skill-reports/case-plan-report/artifacts/case-plan-artifact';
  const plan = fixture.casePlan();
  const stages = ['analysis', 'case-design', 'test-plan', 'cases', 'review', 'validation', 'delivery'].map((key, index) => ({
    key, status: index < 3 ? 'succeeded' : 'pending',
    startedAt: index < 3 ? '2026-12-08T01:00:00Z' : undefined,
    finishedAt: index < 3 ? '2026-12-08T01:01:00Z' : undefined,
    evidence: key === 'case-design' ? { cases: plan.cases, caseCount: 2 } : key === 'test-plan'
      ? { artifact: { url: artifact, fileName: 'feature-test-plan.json' }, pointCount: 2, caseCount: 2 } : undefined,
  }));
  const platform = await mockWorkbench(page, async (route, request) => {
    if (request.path.split('?')[0].endsWith('/skill-reports')) {
      await route.fulfill({ json: [{ id: 'design-receipt', reportKey: 'design', reportType: 'business-result',
        status: 'succeeded', summary: '2个测试点与2个设计Case，尚未执行业务测试', publishedAt: '2026-12-08T01:01:00Z',
        primaryExecution: { command: 'codex-skill-use write-readable-pytest-cases -- python3 generate_plan.py', status: 'succeeded', exitCode: 0 },
        artifacts: [{ key: 'plan', kind: 'feature-test-plan', fileName: 'feature-test-plan.json', url: artifact }] }] });
      return true;
    }
    if (request.path.endsWith('/feature-workflow')) {
      await route.fulfill({ json: { workflowVersion: 2, revision: 5, configuration: { ...plan, branch: 'temp/3.19.1-cloud-recording' }, stages } });
      return true;
    }
    if (request.path === artifact) { await route.fulfill({ json: plan }); return true; }
    return false;
  });
  platform.tasks[0].testType = 'feature';
  await page.goto('/#/tasks?task=fixture-task');
  await expect(page.getByTestId('feature-workflow')).toHaveCount(0);
  await expect(page.locator('.feature-test-summary-empty')).toContainText('尚未执行测试');
  const card = page.getByTestId('feature-workflow-summary');
  await expect(card.getByRole('img', { name: '测试点导图' })).toBeVisible();
  await expect(card.locator('[data-feature-stage]')).toHaveCount(0);
  await expect(card.locator('[data-summary-stage]')).toHaveCount(7);
  await expect(card).toContainText('尚未登记交付 Commit');
  await card.getByRole('button', { name: '放大查看测试点导图' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('feature-plan-viewer').getByRole('button', { name: /C1 更新后查询新配置/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('feature-plan-viewer')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 850 });
  await card.screenshot({ path: test.info().outputPath('summary-map-card-mobile.png') });
  expect(await card.evaluate(element => element.getBoundingClientRect().width <= element.parentElement!.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await card.getByRole('button', { name: '预览 Case 清单', exact: true }).click();
  const list = page.getByTestId('feature-case-list');
  await expect(list).toContainText('test_update_reject');
  await expect(list).toContainText('test_config.py');
  await list.getByRole('textbox', { name: '搜索 Case 名称、函数或测试点' }).fill('test_update_reject');
  await expect(list.locator('tbody tr')).toHaveCount(1);
  await list.getByText('步骤与预期', { exact: true }).last().click();
  await expect(list).toContainText('更新被拒绝');
  await list.screenshot({ path: test.info().outputPath('named-case-list.png') });
  await page.locator('.ant-modal').last().locator('.ant-modal-close').click();
  await card.getByRole('button', { name: '放大查看测试点导图' }).click();
  const viewer = page.getByTestId('feature-plan-viewer');
  await viewer.getByRole('button', { name: /C1 更新后查询新配置.*test_update/ }).click();
  await expect(viewer.locator('.feature-plan-inspector')).toContainText('test_config.py::test_update');
  await viewer.screenshot({ path: test.info().outputPath('named-case-map.png') });
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await page.getByRole('tab', { name: '业务轨迹', exact: true }).click();
  const timeline = page.getByTestId('report-content').locator('.business-timeline-page');
  await expect(timeline).toBeVisible();
  await expect(timeline).toContainText('2个测试点与2个设计Case');
  await expect(page.locator('.feature-workflow')).toHaveCount(0);
  expect(platform.errors).toEqual([]);
});

test('Feature summary shows pending delivery and map while regression summaries keep their result view', async ({ page }) => {
  const platform = await mockWorkbench(page);
  await page.goto('/#/tasks?task=fixture-task');
  await expect(page.getByRole('tab', { name: '任务摘要', exact: true })).toBeVisible();
  await expect(page.getByTestId('feature-workflow-summary')).toHaveCount(0);
  expect(platform.requests.some(request => request.path.endsWith('/feature-workflow'))).toBe(false);
  platform.tasks[0].testType = 'feature';
  await page.reload();
  await expect(page.locator('.feature-test-summary-empty')).toContainText('尚未执行测试');
  await expect.poll(() => platform.requests.filter(request => request.path.endsWith('/feature-workflow')).length).toBeGreaterThan(0);
  const card = page.getByTestId('feature-workflow-summary');
  await expect(card).toContainText('Feature 流程');
  await expect(card).toContainText('尚未登记交付分支');
  await expect(card).toContainText('尚未登记交付 Commit');
  await expect(card).toContainText('测试点文件登记后显示导图预览');
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(page.getByTestId('feature-workflow')).toHaveCount(0);
  expect(platform.errors).toEqual([]);
});

test('Feature summary embeds its map and copies full delivery values alongside actual test results', async ({ page }) => {
  const artifact = '/api/sessions/fixture-task/skill-reports/plan-report/artifacts/plan-artifact';
  const plan = fixture.casePlan(), branch = 'temp/3.19.1-cloud-recording', commit = 'a1234567890bcdef1234567890abcdef123456789';
  const baselineCommit = 'b'.repeat(40), testedCommit = 'c'.repeat(40);
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value: string) => {
    (window as unknown as { featureCopiedText: string }).featureCopiedText = value;
  } } }));
  const stages = ['analysis', 'case-design', 'test-plan', 'cases', 'review', 'validation', 'delivery'].map(key => ({
    key, status: 'succeeded', evidence: key === 'test-plan' ? { artifact: { url: artifact, fileName: 'feature-test-plan.json' } }
      : key === 'delivery' ? { branch, commit, remoteCommit: commit } : key === 'validation' ? { commit: testedCommit } : undefined,
  }));
  const counts = { total: 3, passed: 1, failed: 1, error: 0, skipped: 1 };
  const platform = await mockWorkbench(page, async (route, request) => {
    if (request.path.endsWith('/feature-workflow')) {
      await route.fulfill({ json: { revision: 10, configuration: { ...plan, branch }, baseline: { baseBranch: 'test/3.19.0-cloudrecord', baseCommit: baselineCommit }, stages } });
      return true;
    }
    if (request.path === artifact) { await route.fulfill({ json: plan }); return true; }
    if (request.path.split('?')[0].endsWith('/skill-reports')) {
      await route.fulfill({ json: [{ id: 'result', reportKey: 'result', stepRunId: 'run', reportType: 'test-result', status: 'partial', title: '聚焦验证',
        primaryExecution: { command: 'python3 -m pytest test_config.py', status: 'failed', exitCode: 1 },
        artifacts: [{ id: 'html', key: 'html', kind: 'pytest-html', fileName: 'result.html', url: '/reports/result.html' }] }] });
      return true;
    }
    if (request.path.endsWith('/steps')) {
      await route.fulfill({ json: [{ id: 'scope', ordinal: 1, label: '聚焦验证', runs: [{ id: 'run', runKind: 'initial', runNumber: 1, status: 'failed',
        startedAt: '2026-12-08T01:01:00Z', finishedAt: '2026-12-08T01:02:00Z' }] }] });
      return true;
    }
    if (request.path.endsWith('/pytest-summary')) {
      await route.fulfill({ json: { available: true, complete: true, final: counts, rounds: [{ id: 'round', kind: 'initial', number: 0,
        complete: true, status: 'failed', counts, groups: [{ id: 'run', label: '聚焦验证', status: 'failed' }] }] } });
      return true;
    }
    return false;
  });
  platform.tasks[0].testType = 'feature';
  platform.tasks[0].sourceCommit = baselineCommit;
  await page.goto('/#/tasks?task=fixture-task');
  const card = page.getByTestId('feature-workflow-summary');
  await expect(card).toContainText('Feature 流程');
  await expect(card).toContainText('已推送并核对远端');
  await expect(card.locator('[data-summary-stage]')).toHaveCount(7);
  await expect(card.getByTestId('feature-summary-commit')).toContainText(commit);
  await expect(card).not.toContainText(baselineCommit);
  await expect(card).not.toContainText(testedCommit);
  await card.getByRole('button', { name: '复制分支', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { featureCopiedText: string }).featureCopiedText)).toBe(branch);
  await card.getByRole('button', { name: '复制 Commit', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { featureCopiedText: string }).featureCopiedText)).toBe(commit);
  await expect(card.getByRole('img', { name: '测试点导图' })).toBeVisible();
  const results = page.getByTestId('report-content');
  await expect(results.locator('.final-result-primary')).toContainText('Pass');
  await expect(results.locator('.final-result-primary')).toContainText('Fail');
  await expect(results.locator('.final-result-primary')).toContainText('Skip');
  await expect(results.locator('a[href*="result.html"]')).toBeVisible();
  await card.screenshot({ path: test.info().outputPath('feature-workflow-delivery-summary.png') });
  await page.getByRole('tab', { name: '业务轨迹', exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator('.feature-workflow')).toHaveCount(0);
  await expect(page.getByTestId('report-content').locator('.business-timeline-page')).toBeVisible();
  expect(platform.errors).toEqual([]);
});

test('standalone plan previews reject arbitrary URLs and remain usable on narrow screens', async ({ page }) => {
  const artifact = '/api/sessions/fixture-task/skill-reports/plan-report/artifacts/plan-artifact';
  const platform = await mockWorkbench(page, async (route, request) => {
    if (request.path === artifact) { await route.fulfill({ json: fixture.plan() }); return true; }
    return false;
  });
  await page.goto('/#/test-plan?artifact=https://example.invalid/private.json');
  await expect(page.getByText('请选择当前平台已登记的测试点文件。')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto('/#/test-plan?artifact=' + encodeURIComponent(artifact));
  const viewer = page.getByTestId('feature-plan-viewer');
  await expect(viewer.getByRole('img', { name: '测试点导图' })).toBeVisible();
  await viewer.getByRole('button', { name: '适应窗口' }).click();
  await viewer.getByRole('button', { name: /P2 非法输入/ }).click();
  await expect(viewer.locator('.feature-plan-inspector')).toContainText('原配置不变');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(platform.errors).toEqual([]);
});
