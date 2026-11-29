import { test, expect, type WebSocketRoute } from '@playwright/test';
import { mockWorkbench } from './fixtures';

test('interactive CLI remains stable through Task updates, uses native input and resumes after pagehide', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0].executionMode = 'interactive';
  const messages: Record<string, unknown>[] = [];
  const connections: string[] = [];
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    connections.push(socket.url());
    socket.onMessage(data => messages.push(JSON.parse(String(data))));
    socket.send(JSON.stringify({ type: 'status', state: 'connected' }));
    socket.send(Buffer.from('CLI ready\r\n'));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const detail = page.locator('.task-detail-modal');
  const host = detail.getByTestId('codex-terminal');
  await expect(host.locator('.xterm')).toHaveCount(1);
  await expect.poll(() => connections.length).toBe(1);
  const unlock = detail.getByRole('switch');
  await expect(unlock).toHaveAttribute('aria-checked', 'false');
  await unlock.click();
  await host.locator('textarea').pressSequentially('test input');
  await host.locator('textarea').press('Enter');
  await host.locator('textarea').press('Control+c');
  await expect.poll(() => messages.filter(message => message.type === 'input').map(message => message.data).join('')).toContain('test input\r\u0003');
  fixture.tasks[0] = { ...fixture.tasks[0], status: 'running', version: 4 };
  await expect(detail.locator('.terminal-toolbar')).toContainText('已连接');
  await expect.poll(() => fixture.requests.filter(request => request.path === '/api/sessions/fixture-task').length).toBeGreaterThan(1);
  expect(connections).toHaveLength(1);
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect.poll(() => messages.filter(message => message.type === 'resize').length).toBeGreaterThan(0);
  expect(connections).toHaveLength(1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(() => connections.length).toBe(2);
  await detail.getByRole('button', { name: '关闭', exact: true }).click();
  expect(messages.filter(message => message.type === 'terminate')).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test('managed stdout stays read-only and reconnects from the consumed byte offset', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith('/api/sessions/fixture-task/attempts?')) return false;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: 'attempt-1', status: 'running', stdoutFormat: 'raw', stdoutBytes: 0 }]) });
    return true;
  });
  fixture.tasks[0].status = 'running';
  const connections: string[] = [];
  const messages: unknown[] = [];
  await page.routeWebSocket('**/attempts/attempt-1/stdout/live?*', socket => {
    connections.push(socket.url()); socket.onMessage(data => messages.push(data));
    const offset = Number(new URL(socket.url()).searchParams.get('offset'));
    socket.send(JSON.stringify({ type: 'ready', offset }));
    if (!offset) { socket.send(Buffer.from('managed output\r\n')); socket.close({ code: 1011, reason: 'test reconnect' }); }
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const detail = page.locator('.task-detail-modal');
  await expect(detail.getByRole('switch')).toBeDisabled();
  await expect.poll(() => connections.length).toBe(2);
  expect(new URL(connections[1]).searchParams.get('offset')).toBe(String(Buffer.byteLength('managed output\r\n')));
  await expect(detail.getByTestId('codex-terminal').locator('.xterm')).toHaveCount(1);
  expect(messages).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test('archive playback takes no slot and explicit reconnect starts the restored CLI', async ({ page }) => {
  let restoreAttempts = 0;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.endsWith('/restore')) return false;
    expect(request.body).toEqual({ connectCli: true });
    expect(request.headers['x-task-created-at']).toBe(fixture.tasks[0].createdAt);
    expect(request.headers['idempotency-key']).toBeTruthy();
    if (++restoreAttempts === 1) {
      await route.fulfill({ status: 503, json: { error: 'Pod pool is full' } });
      return true;
    }
    Object.assign(fixture.tasks[0], { status: 'waiting_input', version: 4 });
    await route.fulfill({ json: fixture.tasks[0] });
    return true;
  });
  fixture.tasks[0].status = 'completed';
  let connections = 0;
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    connections++;
    socket.send(Buffer.from(connections === 1 ? 'Archived CLI transcript\r\n' : 'Interactive CLI\r\n'));
    socket.send(JSON.stringify({ type: 'status', state: connections === 1 ? 'ended' : 'connected' }));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const detail = page.locator('.task-detail-modal');
  await expect(detail.getByRole('switch')).toBeDisabled();
  await expect(detail.locator('.terminal-toolbar')).toContainText('回放结束');
  expect(fixture.requests.some(r => r.path.endsWith('/restore'))).toBe(false);
  const restore = detail.getByRole('button', { name: '恢复并重新连接 CLI' });
  await restore.click();
  await expect(detail.getByText('Pod pool is full')).toBeVisible();
  await expect(detail.getByRole('switch')).toBeDisabled();
  expect(connections).toBe(1);
  await restore.click();
  await expect(detail.getByRole('switch')).toBeEnabled();
  await expect.poll(() => connections).toBe(2);
  expect(fixture.errors).toEqual([]);
});

test('CLI status updates preserve fresher dashboard progress while its refresh is pending', async ({ page }) => {
  let dashboardRequests = 0;
  let completed = 27;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const progress = (completed: number) => ({ runs: { initial: { available: true, resultKnown: true,
    status: 'running', total: 100, completed, passed: completed, failed: 0, skipped: 0 } } });
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith('/api/dashboard?')) return false;
    dashboardRequests++;
    if (dashboardRequests > 1) await gate;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sessions: [
      { ...fixture.tasks[0], testProgress: progress(completed) },
    ], stats: {}, runtime: { ready: true }, recentAudit: [] }) });
    return true;
  });
  fixture.tasks[0] = { ...fixture.tasks[0], executionMode: 'interactive', testProgress: progress(20) };
  let cli!: WebSocketRoute;
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    cli = socket;
    socket.send(JSON.stringify({ type: 'status', state: 'connected' }));
  });
  try {
    await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
    const dashboardProgress = page.locator('#view-tasks .task-progress-run').first().getByRole('progressbar');
    await expect(dashboardProgress).toHaveAttribute('aria-valuenow', '27');
    await expect.poll(() => Boolean(cli)).toBe(true);
    // CLI 通知没有进度字段，不能将详情中的旧计数带回任务列表。
    fixture.tasks[0] = { ...fixture.tasks[0], version: 4, status: 'running' };
    cli.send(JSON.stringify({ type: 'task', task: { id: fixture.tasks[0].id, createdAt: fixture.tasks[0].createdAt,
      version: 4, status: 'running', executionMode: 'interactive' } }));
    await expect.poll(() => dashboardRequests).toBeGreaterThan(1);
    await expect(dashboardProgress).toHaveAttribute('aria-valuenow', '27');
    completed = 28; release();
    await expect(dashboardProgress).toHaveAttribute('aria-valuenow', '28');
    expect(fixture.errors).toEqual([]);
  } finally { release(); }
});

for (const entry of ['existing', 'reconnect', 'probe', 'missed-handoff'] as const) test(`scheduled CLI handoff follows managed stdout and locks input (${entry})`, async ({ page }) => {
  let runtimeReleased = false;
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === '/api/sessions/fixture-task/codex-terminal') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ running: entry === 'probe' && !runtimeReleased }) });
      return true;
    }
    if (!request.path.startsWith('/api/sessions/fixture-task/attempts?')) return false;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify([
      { id: runtimeReleased ? 'scheduled-attempt' : 'old-attempt', status: runtimeReleased ? 'running' : 'succeeded', stdoutFormat: 'raw', stdoutBytes: 0 },
    ]) });
    return true;
  });
  if (entry === 'existing') fixture.tasks[0].executionMode = 'interactive';
  const managed: string[] = [];
  const inputs: unknown[] = [];
  let cli!: WebSocketRoute;
  let cliConnections = 0;
  await page.routeWebSocket('**/attempts/*/stdout/live?*', socket => {
    managed.push(socket.url());
    socket.onMessage(data => inputs.push(data));
    socket.send(JSON.stringify({ type: 'ready', offset: 0 }));
  });
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    cli = socket; cliConnections++;
    socket.send(JSON.stringify({ type: 'status', state: 'connected' }));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const detail = page.locator('.task-detail-modal');
  if (entry === 'reconnect' || entry === 'missed-handoff') {
    await expect.poll(() => managed.length).toBe(1);
    await detail.getByRole('button', { name: '重新连接', exact: true }).click();
  }
  await expect.poll(() => Boolean(cli)).toBe(true);
  fixture.tasks[0] = { ...fixture.tasks[0], status: 'waiting_input', version: 4, executionMode: 'interactive', interactiveCli: { running: true } };
  cli.send(JSON.stringify({ type: 'task', task: fixture.tasks[0] }));
  await detail.getByRole('switch').click();
  await expect(detail.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  // 原生 CLI 先退出，后端清理完成后才发布所有权交接；期间不能再次连接 CLI。
  if (entry !== 'missed-handoff') {
    cli.send(JSON.stringify({ type: 'status', state: 'ended', reason: 'scheduled_handoff' }));
    await expect(detail.locator('.terminal-toolbar')).toContainText('定时续行即将开始');
  }
  expect(cliConnections).toBe(1);
  expect(managed.some(url => url.includes('/scheduled-attempt/'))).toBe(false);
  runtimeReleased = true;
  fixture.tasks[0] = { ...fixture.tasks[0], status: 'running', version: 5, executionMode: '', interactiveCli: null };
  cli.send(JSON.stringify({ type: 'task', task: fixture.tasks[0] }));
  await expect.poll(() => managed.some(url => url.includes('/scheduled-attempt/'))).toBe(true);
  await expect(detail.getByRole('switch')).toBeDisabled();
  await expect(detail.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  // 即使交接通知漏收，下一轮结束后也应继续展示其只读输出。
  fixture.tasks[0] = { ...fixture.tasks[0], status: 'waiting_review', version: 6 };
  await expect(detail.locator('.task-detail-head .status-badge.waiting_review')).toBeVisible();
  await expect(detail.getByRole('switch')).toBeDisabled();
  expect(inputs).toEqual([]);
  expect(cliConnections).toBe(1);
  expect(fixture.errors).toEqual([]);
});
