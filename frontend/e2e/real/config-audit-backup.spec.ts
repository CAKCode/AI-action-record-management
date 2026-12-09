import { test, expect } from './fixtures';
import { readFileSync } from 'node:fs';

test('23 real UI export downloads a portable bundle and UI import adds a Task', async ({ page, platform }) => {
  await platform.createTask('e2e-export-source', { enabled: false });
  await platform.login(page);
  await page.locator('.topbar-actions .toolbar-menu summary').click();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出', exact: true }).click();
  const download = await downloading;
  const text = readFileSync((await download.path())!, 'utf8');
  const bundle = JSON.parse(text);
  expect(bundle.format).toBe('codex-ops-bundle');
  expect(bundle.sessions.some((value: any) => value.id === 'e2e-export-source')).toBe(true);
  expect(text).not.toContain(platform.environment.CODEX_DESK_AUTH_PASSWORD);
  const source = bundle.sessions.find((value: any) => value.id === 'e2e-export-source');
  const imported = { ...bundle, skills: [], sessions: [{ ...source, id: 'e2e-ui-imported', name: 'E2E UI Imported' }] };
  await page.locator('input[type=file][accept*="json"]').setInputFiles({ name: 'bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(imported)) });
  await expect.poll(async () => (await page.request.get('/api/sessions/e2e-ui-imported')).status()).toBe(200);
  await page.goto('/#/tasks?task=e2e-ui-imported');
  await expect(page.locator('.task-detail-modal')).toContainText('E2E UI Imported');
  expect((await page.request.post('/api/import', { data: { bundle: { format: 'invalid' } } })).status()).toBe(400);
});

test('23 replace import rejects active execution and retains its data', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-import-active', { objective: 'E2E_HOLD' });
  await platform.login(page);
  expect((await page.request.post(`/api/sessions/${task.id}/run`, { data: {} })).status()).toBe(202);
  try {
    await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}`)).json()).status).toBe('running');
    const response = await page.request.post('/api/import', { data: { mode: 'replace', bundle: { format: 'codex-ops-bundle', version: 4, skills: [], sessions: [] } } });
    expect(response.status()).toBe(409);
    expect((await page.request.get(`/api/sessions/${task.id}`)).status()).toBe(200);
  } finally {
    await page.request.post(`/api/sessions/${task.id}/stop`);
    await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}`)).json()).status, { timeout: 15000 }).toBe('stopped');
  }
});

test('24 real user actions produce auditable actor and request identity and paged filters', async ({ page, platform }) => {
  await platform.login(page);
  const created = await page.request.post('/api/sessions', { headers: { 'X-Request-Id': 'e2e-audit-request' },
    data: { id: 'e2e-audit', name: 'E2E audit', objective: 'Audit evidence', workingDir: platform.workspace } });
  expect(created.status()).toBe(201);
  await page.goto('/#/audit');
  await page.getByRole('textbox', { name: '任务 ID', exact: true }).fill('e2e-audit');
  await page.getByRole('textbox', { name: '事件类型', exact: true }).fill('session.created');
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(page.locator('#view-audit .audit-event')).toHaveCount(1);
  await expect(page.locator('#view-audit .audit-event')).toContainText('user:检查员');
  await expect(page.locator('#view-audit .audit-event')).toContainText('e2e-audit-request');
  await platform.seed(`for(let i=0;i<53;i++)store.appendAuditEvent({taskId:'e2e-audit',kind:'e2e.marker',message:'Marker '+i,actor:'e2e'});`);
  await page.getByRole('textbox', { name: '事件类型', exact: true }).fill('e2e.marker');
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(page.locator('#view-audit .audit-event')).toHaveCount(50);
  await page.getByRole('button', { name: '更早记录', exact: true }).click();
  await expect(page.locator('#view-audit .audit-event')).toHaveCount(3);
});

test('25 real database backup and recovery checkpoint verify and detect damaged copies', async ({ page, platform }) => {
  await platform.login(page);
  const response = await page.request.post('/api/backups');
  expect(response.status()).toBe(201);
  const { backup, auditRecorded } = await response.json();
  expect(auditRecorded).toBe(true);
  expect((await (await page.request.post(`/api/backups/${backup.id}/verify`)).json()).ok).toBe(true);
  await platform.seed(`fs.appendFileSync(path.join(process.env.CODEX_DESK_DATA_DIR,'backups',${JSON.stringify(backup.id)},'database.db'),'corrupt-copy');`);
  expect((await (await page.request.post(`/api/backups/${backup.id}/verify`)).json()).ok).toBe(false);
  let checkpointResponse = await page.request.post('/api/recovery-checkpoints');
  if (checkpointResponse.status() === 409) {
    expect((await checkpointResponse.json()).error).toContain('Platform activity prevents maintenance');
    await expect.poll(async () => {
      const archives = (await (await page.request.get('/api/health')).json()).externalLogArchives;
      return archives.pending + archives.archiving + archives.verifying;
    }, { timeout: 20000 }).toBe(0);
    checkpointResponse = await page.request.post('/api/recovery-checkpoints');
  }
  expect(checkpointResponse.status()).toBe(201);
  const { checkpoint } = await checkpointResponse.json();
  expect((await (await page.request.post(`/api/recovery-checkpoints/${checkpoint.id}/verify`)).json()).ok).toBe(true);
  const dashboard = await (await page.request.get('/api/dashboard?taskLimit=1')).json();
  expect(dashboard.runtime.ready).toBe(true);
});
