import { test, expect } from '@playwright/test';
import { mockWorkbench } from './fixtures';

const preset = (id: string, type: string, name: string) => ({
  id, type, name, description: '', enabled: true, authorizationUrl: '', healthUrl: '',
  mcpServer: type === 'connection' ? 'connection' : '', project: 'cloud-recording-edge', version: 1, lastCheck: null,
});

test('sidebar connectors support manual login, real check results and persisted custom CRUD', async ({ page }) => {
  let connectors = [preset('cicd-sso', 'cicd-sso', 'CICD SSO'), preset('connection', 'connection', 'Connection')];
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith('/api/connectors')) return false;
    const [, , , id, action] = request.path.split('/');
    const current = connectors.find(connector => connector.id === id);
    if (request.method === 'GET') await route.fulfill({ json: connectors });
    else if (action === 'authorize') await route.fulfill({ json: { mode: 'browser', url: 'https://login.example.com/vnc.html', expiresAt: '2026-12-04T03:30:00Z' } });
    else if (action === 'complete' || action === 'check') {
      const checked = { ...current!, lastCheck: { state: 'healthy', code: 'cicd_preflight_passed', checkedAt: '2026-12-04T00:00:00Z', durationMs: 150 } };
      connectors = connectors.map(connector => connector.id === id ? checked as typeof connector : connector);
      await route.fulfill({ json: checked });
    } else if (request.method === 'DELETE') {
      connectors = connectors.filter(connector => connector.id !== id);
      await route.fulfill({ json: { ok: true } });
    } else {
      const body = request.body as ReturnType<typeof preset>;
      const saved = { ...body, version: current ? current.version + 1 : 1, lastCheck: null };
      connectors = [...connectors.filter(connector => connector.id !== id), saved];
      await route.fulfill({ json: saved, status: request.method === 'POST' ? 201 : 200 });
    }
    return true;
  });
  await page.goto('/#/overview');
  await page.getByRole('link', { name: '连接器', exact: true }).click();
  await expect(page.getByRole('heading', { name: '连接器', exact: true })).toBeVisible();
  await expect(page.getByText('尚未检查', { exact: true })).toHaveCount(2);
  const cicd = page.locator('.connector-card').filter({ has: page.getByRole('heading', { name: 'CICD SSO', exact: true }) });
  await cicd.getByRole('button', { name: '授权 / 登录', exact: true }).click();
  const login = page.getByRole('dialog');
  await expect(login.getByRole('link', { name: '打开扫码 / 登录页面', exact: true })).toHaveAttribute('href', 'https://login.example.com/vnc.html');
  await expect(login.getByLabel('现有远程浏览器密码')).toHaveCount(0);
  await expect(login.getByText(/登录链接有效期至/)).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('https://login.example.com/vnc.html');
  await login.getByRole('button', { name: '我已登录，重新检查', exact: true }).click();
  await expect(login).toBeHidden();
  await expect(cicd.getByText('检查通过', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '添加连接器', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('名称', { exact: true }).fill('内部状态服务');
  await editor.getByLabel('状态检查地址', { exact: true }).fill('http://10.90.0.184:9000/health');
  await editor.getByLabel('授权页面（可选）').fill('https://internal.example.com/login');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  const custom = page.locator('.connector-card').filter({ has: page.getByRole('heading', { name: '内部状态服务', exact: true }) });
  await expect(custom).toBeVisible();
  await page.reload();
  await expect(custom).toBeVisible();
  await custom.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('dialog').getByLabel('名称', { exact: true }).fill('更新后的服务');
  await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  const edited = page.locator('.connector-card').filter({ has: page.getByRole('heading', { name: '更新后的服务', exact: true }) });
  await expect(edited).toBeVisible();
  await edited.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(edited).toHaveCount(0);
  await expect(page.locator('.connector-card')).toHaveCount(2);
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests.filter(request => request.method === 'POST' && request.path.endsWith('/authorize'))).toHaveLength(1);
});

test('failed saves keep the form and permission errors do not show a healthy connector', async ({ page }) => {
  const checked = { ...preset('connection', 'connection', 'Connection'),
    lastCheck: { state: 'forbidden', code: 'permission_denied', checkedAt: '2026-12-04T00:00:00Z', durationMs: 20 } };
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith('/api/connectors')) return false;
    if (request.method === 'GET') await route.fulfill({ json: [checked] });
    else await route.fulfill({ status: 409, json: { error: 'Connector changed; refresh before retrying' } });
    return true;
  });
  await page.goto('/#/connectors');
  await expect(page.getByText('权限不足', { exact: true })).toBeVisible();
  await expect(page.getByText('检查通过', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('dialog').getByLabel('名称', { exact: true }).fill('保留的编辑内容');
  await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('Connector changed; refresh before retrying', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog').getByLabel('名称', { exact: true })).toHaveValue('保留的编辑内容');
  expect(fixture.errors).toEqual([]);
});

test('failed deletion keeps the connector and confirmation available for retry', async ({ page }) => {
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith('/api/connectors')) return false;
    if (request.method === 'GET') await route.fulfill({ json: [preset('connection', 'connection', 'Connection')] });
    else await route.fulfill({ status: 409, json: { error: 'Connector changed; refresh before retrying' } });
    return true;
  });
  await page.goto('/#/connectors');
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByText('Connector changed; refresh before retrying', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: '删除', exact: true })).toBeEnabled();
  await expect(page.locator('.connector-card')).toHaveCount(1);
  expect(fixture.errors).toEqual([]);
});

test('connector cards and the editor remain usable on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path !== '/api/connectors') return false;
    await route.fulfill({ json: [preset('cicd-sso', 'cicd-sso', 'CICD SSO'), preset('connection', 'connection', 'Connection')] });
    return true;
  });
  await page.goto('/#/connectors');
  await expect(page.locator('.connector-card')).toHaveCount(2);
  await expect(page.getByRole('link', { name: '连接器', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: '添加连接器', exact: true }).click();
  await expect(page.getByRole('dialog').getByLabel('状态检查地址', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test('Connection edits only its global MCP reference without introducing platform credential fields', async ({ page }) => {
  let connector = preset('connection', 'connection', 'Connection');
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith('/api/connectors')) return false;
    if (request.method === 'GET') await route.fulfill({ json: [connector] });
    else if (request.method === 'PUT') {
      connector = { ...connector, ...request.body as ReturnType<typeof preset>, version: connector.version + 1 };
      await route.fulfill({ json: connector });
    } else await route.fulfill({ status: 405, json: { error: 'Unexpected request' } });
    return true;
  });
  await page.goto('/#/connectors');
  const card = page.locator('.connector-card');
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByText('直接复用全局 MCP 与 PAT，不另存凭据。此处仅编辑卡片引用；全局配置更新后，下次检查自动生效。', { exact: true })).toBeVisible();
  await expect(editor.locator('input[type="password"]')).toHaveCount(0);
  await editor.getByLabel('全局 MCP 服务名称', { exact: true }).fill('connection-work');
  await editor.getByLabel('名称', { exact: true }).fill('已更新的全局连接器');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(card.getByRole('heading', { name: '已更新的全局连接器', exact: true })).toBeVisible();
  await expect(card.getByText('connection-work', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor.getByLabel('全局 MCP 服务名称', { exact: true })).toHaveValue('connection-work');
  expect(fixture.requests.filter(request => request.method === 'PUT').at(-1)?.body).toHaveProperty('mcpServer', 'connection-work');
  expect(fixture.requests.filter(request => request.method === 'PUT').at(-1)?.body).not.toHaveProperty('pat');
  expect(fixture.requests.filter(request => request.method === 'PUT').at(-1)?.body).not.toHaveProperty('authMode');
  expect(fixture.requests.every(request => !request.path.includes('/mcp/') && !request.path.includes('/runtime/sync'))).toBe(true);
  expect(fixture.errors).toEqual([]);
});
