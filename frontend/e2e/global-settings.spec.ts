import { test, expect, type Page } from '@playwright/test';
import { mockWorkbench } from './fixtures';

interface Server {
  name: string; type: string; url: string; tokenEnv: string; enabled: boolean; editable: boolean;
  credentialMode: string; credentialConfigured: boolean;
}

async function settingsFixture(page: Page, initialServers: Server[] = [], failMcp = false) {
  const variables = new Map<string, string>();
  let environmentVersion = 0;
  let mcpVersion = initialServers.length ? 'initial-mcp' : 'missing';
  const servers = [...initialServers];
  const environment = () => ({ version: environmentVersion, variables: [...variables].map(([name, value]) =>
    ({ name, hasValue: Boolean(value), updatedAt: '2026-12-04T06:00:00Z' })) });
  const mcp = () => ({ version: mcpVersion, servers: servers.map(server => ({ ...server,
    credentialConfigured: server.credentialMode === 'helper' || Boolean(variables.get(server.tokenEnv)) })) });
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (!request.path.startsWith('/api/global-settings/')) return false;
    const body = request.body as { name: string; value?: string; version: number | string; url: string; tokenEnv: string };
    if (request.path === '/api/global-settings/environment' && request.method === 'GET') {
      await route.fulfill({ json: environment() }); return true;
    }
    if (request.path.startsWith('/api/global-settings/environment')) {
      if (body.version !== environmentVersion) { await route.fulfill({ status: 409, json: { error: 'Global configuration changed' } }); return true; }
      const name = request.method === 'POST' ? body.name : decodeURIComponent(request.path.split('/').at(-1)!);
      if (request.method === 'DELETE') variables.delete(name);
      else if (body.value !== undefined) variables.set(name, body.value);
      environmentVersion += 1; await route.fulfill({ json: environment() }); return true;
    }
    if (request.path === '/api/global-settings/mcp' && request.method === 'GET') {
      await route.fulfill({ json: mcp() }); return true;
    }
    if (request.path === '/api/global-settings/mcp' && request.method === 'POST') {
      if (failMcp) { await route.fulfill({ status: 503, json: { error: 'Native MCP configuration unavailable' } }); return true; }
      if (!variables.get(body.tokenEnv)) { await route.fulfill({ status: 400, json: { error: 'Configure the global variable first' } }); return true; }
      const existing = servers.findIndex(server => server.name === body.name);
      const server = { name: body.name, type: 'http', url: body.url, tokenEnv: body.tokenEnv, enabled: true,
        editable: true, credentialMode: 'environment', credentialConfigured: true };
      if (existing < 0) servers.push(server); else servers[existing] = server;
      mcpVersion = `mcp-${environmentVersion}-${fixture.requests.length}`;
      await route.fulfill({ json: mcp() }); return true;
    }
    if (request.path.endsWith('/check')) {
      await route.fulfill({ json: { state: 'healthy', code: 'mcp_tools_available', toolCount: 10, durationMs: 20 } }); return true;
    }
    return false;
  });
  return { ...fixture, variables, servers, externalUpdate(name: string, value: string) {
    variables.set(name, value); environmentVersion += 1;
  } };
}

test('global environment can be added, edited, preserved and deleted without returning secret values', async ({ page }) => {
  const fixture = await settingsFixture(page);
  await page.goto('/#/overview');
  await page.getByRole('link', { name: '全局配置', exact: true }).click();
  await expect(page.getByRole('heading', { name: '全局配置', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '添加环境变量', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('变量名', { exact: true }).fill('CONNECTION_TOKEN');
  await editor.getByLabel('变量值', { exact: true }).fill('ui-private-global-fixture');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  const row = page.getByRole('row').filter({ has: page.getByText('CONNECTION_TOKEN', { exact: true }) });
  await expect(row.getByText('已设置', { exact: true })).toBeVisible();
  expect(await page.content()).not.toContain('ui-private-global-fixture');
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('ui-private-global-fixture');
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor.getByLabel('变量名', { exact: true })).toBeDisabled();
  await expect(editor.getByLabel('变量值', { exact: true })).toHaveValue('');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(fixture.variables.get('CONNECTION_TOKEN')).toBe('ui-private-global-fixture');
  expect(fixture.requests.filter(request => request.method === 'PUT').at(-1)?.body).not.toHaveProperty('value');
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByLabel('将值设为空字符串', { exact: true }).check();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(fixture.variables.get('CONNECTION_TOKEN')).toBe('');
  await expect(row.getByText('空值', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByLabel('变量值', { exact: true }).fill('updated-private-global-fixture');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(fixture.variables.get('CONNECTION_TOKEN')).toBe('updated-private-global-fixture');

  await page.getByRole('tab', { name: '全局应用连接', exact: true }).click();
  await page.getByRole('button', { name: '快捷接入', exact: true }).click();
  await expect(editor.getByLabel('MCP 服务名', { exact: true })).toHaveValue('connection');
  await expect(editor.getByLabel('Token 环境变量名', { exact: true })).toHaveValue('CONNECTION_TOKEN');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  const application = page.getByRole('row').filter({ has: page.getByText('connection', { exact: true }) });
  await application.getByRole('button', { name: '检查状态', exact: true }).click();
  await expect(application.getByText('检查通过', { exact: true })).toBeVisible();
  await application.getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByLabel('MCP 地址', { exact: true }).fill('https://second.example.com/mcp');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(fixture.servers[0].url).toBe('https://second.example.com/mcp');
  const registration = fixture.requests.filter(request => request.method === 'POST' && request.path === '/api/global-settings/mcp').at(-1)!;
  expect(JSON.stringify(registration.body)).not.toContain('private-global-fixture');
  expect(registration.body).toHaveProperty('tokenEnv', 'CONNECTION_TOKEN');
  await page.getByRole('tab', { name: '环境变量', exact: true }).click();
  await row.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(fixture.variables.has('CONNECTION_TOKEN')).toBe(false);
  expect(fixture.errors).toEqual([]);
});

test('a new machine uses the Connection template once and stores the PAT only as a shared environment variable', async ({ page }) => {
  const fixture = await settingsFixture(page);
  await page.goto('/#/settings');
  await page.getByRole('tab', { name: '全局应用连接', exact: true }).click();
  await page.getByRole('button', { name: '快捷接入', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('Token 值（可选）', { exact: true }).fill('new-machine-private-fixture');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(fixture.variables.get('CONNECTION_TOKEN')).toBe('new-machine-private-fixture');
  expect(fixture.servers[0].tokenEnv).toBe('CONNECTION_TOKEN');
  const writes = fixture.requests.filter(request => request.method === 'POST');
  expect(writes.map(request => request.path)).toEqual(['/api/global-settings/environment', '/api/global-settings/mcp']);
  expect(JSON.stringify(writes[1].body)).not.toContain('new-machine-private-fixture');
  expect(JSON.stringify(writes)).not.toContain('/home/jenkins');
  expect(await page.content()).not.toContain('new-machine-private-fixture');
  await page.reload();
  await expect(page.getByText('CONNECTION_TOKEN', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '全局应用连接', exact: true }).click();
  await expect(page.getByText('connection', { exact: true })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

test('existing custom global authentication cannot be silently replaced by the quick template', async ({ page }) => {
  const original = { name: 'connection', type: 'http', url: 'https://existing.example.com/mcp', tokenEnv: '',
    enabled: true, editable: false, credentialMode: 'helper', credentialConfigured: true };
  const fixture = await settingsFixture(page, [original]);
  await page.goto('/#/settings');
  await page.getByRole('tab', { name: '全局应用连接', exact: true }).click();
  await expect(page.getByRole('button', { name: '编辑', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '快捷接入', exact: true }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await editor.getByLabel('MCP 服务名', { exact: true }).fill('connection-new');
  await editor.getByLabel('Token 值（可选）', { exact: true }).fill('independent-new-machine-fixture');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(fixture.servers[0]).toEqual(original);
  expect(fixture.servers).toHaveLength(2);
  expect(fixture.errors).toEqual([]);
});

test('a partial quick setup reports that the environment was saved without retrying the MCP write automatically', async ({ page }) => {
  const fixture = await settingsFixture(page, [], true);
  await page.goto('/#/settings');
  await page.getByRole('tab', { name: '全局应用连接', exact: true }).click();
  await page.getByRole('button', { name: '快捷接入', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('Token 值（可选）', { exact: true }).fill('partially-saved-private-fixture');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('Native MCP configuration unavailable', { exact: true })).toBeVisible();
  await expect(page.getByText('环境变量已保存，但应用接入未完成。请按提示修正后重试，其他配置未被回滚。', { exact: true })).toBeVisible();
  await expect(editor).toBeVisible();
  expect(fixture.variables.get('CONNECTION_TOKEN')).toBe('partially-saved-private-fixture');
  expect(fixture.requests.filter(request => request.method === 'POST' && request.path === '/api/global-settings/mcp')).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test('background refresh cannot turn an old environment edit into an overwrite of a newer value', async ({ page }) => {
  const fixture = await settingsFixture(page);
  fixture.externalUpdate('CONNECTION_TOKEN', 'initial-private-fixture');
  await page.goto('/#/settings');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('变量值', { exact: true }).fill('stale-editor-private-fixture');
  fixture.externalUpdate('CONNECTION_TOKEN', 'newer-private-fixture');
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/global-settings/environment');
  await page.getByRole('button', { name: '刷新列表', exact: true }).evaluate(element => (element as HTMLButtonElement).click());
  await refreshed;
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('Global configuration changed', { exact: true })).toBeVisible();
  await expect(editor).toBeVisible();
  expect(fixture.variables.get('CONNECTION_TOKEN')).toBe('newer-private-fixture');
  expect(fixture.requests.filter(request => request.method === 'PUT').at(-1)?.body).toHaveProperty('version', 1);
  expect(fixture.errors).toEqual([]);
});

test('a newer global environment revision invalidates the previously displayed connection check', async ({ page }) => {
  const fixture = await settingsFixture(page, [{ name: 'connection', type: 'http',
    url: 'https://agent-connector.example.com/mcp', tokenEnv: 'CONNECTION_TOKEN',
    enabled: true, editable: true, credentialMode: 'environment', credentialConfigured: true }]);
  fixture.externalUpdate('CONNECTION_TOKEN', 'first-check-private-fixture');
  await page.goto('/#/settings');
  await page.getByRole('tab', { name: '全局应用连接', exact: true }).click();
  await page.getByRole('button', { name: '检查状态', exact: true }).click();
  await expect(page.getByText('检查通过', { exact: true })).toBeVisible();
  fixture.externalUpdate('CONNECTION_TOKEN', 'updated-check-private-fixture');
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect(page.getByText('检查通过', { exact: true })).toHaveCount(0);
  await expect(page.getByText('尚未检查', { exact: true })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

test('global settings remain usable on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await settingsFixture(page, [{ name: 'connection', type: 'http',
    url: 'https://agent-connector.example.com/very/long/application/mcp', tokenEnv: 'CONNECTION_TOKEN',
    enabled: true, editable: true, credentialMode: 'environment', credentialConfigured: false }]);
  await page.goto('/#/settings');
  await page.getByRole('tab', { name: '全局应用连接', exact: true }).click();
  await expect(page.getByText('connection', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: '快捷接入', exact: true }).click();
  await expect(page.getByRole('dialog').getByLabel('MCP 地址', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(fixture.errors).toEqual([]);
});
