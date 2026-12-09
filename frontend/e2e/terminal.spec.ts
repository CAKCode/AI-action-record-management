import { test, expect, type WebSocketRoute } from '@playwright/test';
import { mockWorkbench } from './fixtures';

test('current screen recovery shows the latest output before allowing input', async ({ page }) => {
  const fixture = await mockWorkbench(page); fixture.tasks[0].executionMode = 'interactive';
  const offset = 3 * 1024 * 1024;
  const acknowledgements: number[] = [];
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    expect(new URL(socket.url()).searchParams.get('screen')).toBe('1');
    socket.onMessage(raw => {
      const message = JSON.parse(String(raw));
      if (message.type !== 'ack') return;
      acknowledgements.push(message.offset);
      if (message.offset === offset) {
        socket.send(Buffer.from('\r\nlive progress'));
        socket.send(JSON.stringify({ type: 'view_ready', viewId: 'screen-view' }));
      }
    });
    socket.send(JSON.stringify({ type: 'view_start', viewId: 'screen-view', streamId: 'native-cli', reset: true, offset,
      taskCreatedAt: fixture.tasks[0].createdAt, screen: { cols: 100, rows: 30, data: '\x1b[Hlatest screen' } }));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const screen = page.getByTestId('codex-terminal').locator('.xterm-screen');
  await expect(screen).toContainText('latest screen');
  await expect(screen).toContainText('live progress');
  await expect(page.locator('.terminal-toolbar')).toContainText('已连接');
  await expect(page.locator('.terminal-toolbar').getByRole('switch')).toBeEnabled();
  expect(acknowledgements[0]).toBe(offset);
  expect(fixture.errors).toEqual([]);
});

test('native CLI resume preserves its screen and receives only new output after a disconnect', async ({ page }) => {
  const fixture = await mockWorkbench(page); fixture.tasks[0].executionMode = 'interactive';
  let active!: WebSocketRoute;
  const urls: string[] = [];
  const initial = 'existing output\r\n';
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    active = socket; urls.push(socket.url());
    const round = urls.length;
    const offset = round === 1 ? 0 : Buffer.byteLength(initial);
    socket.send(JSON.stringify({ type: 'view_start', viewId: `resume-${round}`, streamId: 'same-cli', offset, reset: round === 1,
      taskCreatedAt: fixture.tasks[0].createdAt }));
    socket.send(Buffer.from(round === 1 ? initial : 'newest output\r\n'));
    socket.send(JSON.stringify({ type: 'view_ready', viewId: `resume-${round}` }));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const terminal = page.getByTestId('codex-terminal').locator('.xterm');
  await expect(terminal).toContainText('existing output');
  await expect(page.locator('.terminal-toolbar')).toContainText('已连接');
  await terminal.evaluate(element => element.setAttribute('data-original-renderer', 'true'));
  active.close({ code: 1011, reason: 'temporary interruption' });
  await expect.poll(() => urls.length).toBe(2);
  expect(new URL(urls[1]).searchParams.get('resumeStreamId')).toBe('same-cli');
  expect(new URL(urls[1]).searchParams.get('resumeOffset')).toBe(String(Buffer.byteLength(initial)));
  await expect(terminal).toHaveAttribute('data-original-renderer', 'true');
  await expect(terminal).toContainText('existing output');
  await expect(terminal).toContainText('newest output');
  expect(((await terminal.textContent()) || '').match(/existing output/g)).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test('replay ready arriving after CLI exit cannot unlock the ended view', async ({ page }) => {
  const fixture = await mockWorkbench(page); fixture.tasks[0].executionMode = 'interactive';
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    let ended = false;
    socket.onMessage(raw => {
      if (JSON.parse(String(raw)).type === 'ack' && !ended) {
        ended = true;
        socket.send(JSON.stringify({ type: 'status', state: 'ended' }));
        socket.send(JSON.stringify({ type: 'view_ready', viewId: 'ended-replay' }));
      }
    });
    socket.send(JSON.stringify({ type: 'view_start', viewId: 'ended-replay', offset: 0, taskCreatedAt: fixture.tasks[0].createdAt }));
    socket.send(Buffer.from('history\r\n'));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  await expect(page.locator('.terminal-toolbar')).toContainText('CLI 已结束');
  await expect(page.locator('.terminal-toolbar').getByRole('switch')).toBeDisabled();
});

test('native CLI reconnect creates a fresh view and acknowledges rendered output', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0].executionMode = 'interactive';
  let active!: WebSocketRoute;
  let connections = 0;
  const acknowledgements: { viewId: string; offset: number }[] = [];
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    active = socket; connections++;
    const viewId = `view-${connections}`;
    expect(new URL(socket.url()).searchParams.get('protocol')).toBe('2');
    socket.onMessage(raw => {
      const message = JSON.parse(String(raw));
      if (message.type === 'ack') acknowledgements.push(message);
    });
    socket.send(JSON.stringify({ type: 'view_start', version: 2, viewId, offset: 0, taskCreatedAt: fixture.tasks[0].createdAt }));
    socket.send(Buffer.from('replayed evidence\r\n'));
    socket.send(JSON.stringify({ type: 'view_ready', viewId }));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const screen = page.getByTestId('codex-terminal').locator('.xterm-screen');
  for (let round = 1; round <= 3; round++) {
    await expect.poll(() => connections).toBe(round);
    await expect(screen).toContainText('replayed evidence');
    expect(((await screen.textContent()) || '').match(/replayed evidence/g)).toHaveLength(1);
    await expect.poll(() => acknowledgements.some(value => value.viewId === `view-${round}` && value.offset === Buffer.byteLength('replayed evidence\r\n'))).toBe(true);
    if (round < 3) active.close({ code: 1011, reason: 'temporary network failure' });
  }
  expect(fixture.errors).toEqual([]);
});

test('temporary server unavailability retries while slow output waits for manual reconnect', async ({ page }) => {
  const fixture = await mockWorkbench(page); fixture.tasks[0].executionMode = 'interactive';
  let connections = 0;
  let active!: WebSocketRoute;
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    active = socket; connections++;
    if (connections === 1) {
      socket.send(JSON.stringify({ type: 'error', retryable: true, message: 'cleanup in progress' }));
      socket.close({ code: 1013, reason: 'temporary unavailable' });
    } else socket.send(JSON.stringify({ type: 'status', state: 'connected' }));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  await expect.poll(() => connections).toBe(2);
  active.close({ code: 4008, reason: 'slow consumer' });
  await expect(page.locator('.task-detail-modal')).toContainText('连接消费过慢');
  await expect(page.locator('.terminal-toolbar .ant-switch')).toBeDisabled();
  await page.getByRole('button', { name: '重新连接', exact: true }).click();
  await expect.poll(() => connections).toBe(3);
  expect(fixture.errors).toEqual([]);
});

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
  expect(new URL(connections[0]).searchParams.get('taskCreatedAt')).toBe(fixture.tasks[0].createdAt);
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

test('completed Task CLI replays the archive with input locked, including manual reconnect', async ({ page }) => {
  const fixture = await mockWorkbench(page);
  fixture.tasks[0].status = 'completed';
  let connections = 0;
  const messages: unknown[] = [];
  await page.routeWebSocket('**/codex-terminal/live?*', socket => {
    connections += 1; socket.onMessage(data => messages.push(data));
    socket.send(Buffer.from('Archived CLI transcript\r\n'));
    socket.send(JSON.stringify({ type: 'status', state: 'ended' }));
  });
  await page.goto('/#/tasks?task=fixture-task&tab=task-terminal');
  const detail = page.locator('.task-detail-modal');
  await expect(detail.getByRole('switch')).toBeDisabled();
  await expect(detail.locator('.terminal-toolbar')).toContainText('CLI 已结束');
  await detail.getByRole('button', { name: '重新连接', exact: true }).click();
  await expect.poll(() => connections).toBe(2);
  expect(messages.filter(value => String(value).includes('input'))).toEqual([]);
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
