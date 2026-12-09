import { test, expect } from './fixtures';

test('08 a stale media preview rejects deletion and a fresh confirmation removes only current cache files', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-stale-media');
  const file = await platform.seed<string>(`const dir=path.join(process.env.CODEX_DESK_DATA_DIR,'sessions','e2e-stale-media','skill-report-artifacts','.playback-cache');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'v1-'+ 'a'.repeat(64)+'.mp4');fs.writeFileSync(file,'first');fs.writeFileSync(path.join(dir,'keep.log'),'retained');return file;`);
  await platform.login(page);
  await page.goto(`/#/tasks?task=${task.id}`);
  await page.locator('.task-detail-modal .detail-tools summary').click();
  await page.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(dialog).toContainText('共 1 个媒体文件');
  await platform.seed(`fs.writeFileSync(${JSON.stringify(file)},'changed since preview');`);
  const staleToken = await platform.seed<string>(`return getDatabase().prepare('SELECT token FROM task_media_previews WHERE task_id=?').get(${JSON.stringify(task.id)}).token;`);
  const legacy = await page.request.delete(`/api/sessions/${task.id}/test-media`, {
    headers: { 'X-Task-Created-At': task.createdAt }, data: { scope: 'task', token: staleToken },
  });
  expect(legacy.status()).toBe(409);
  const rejected = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${task.id}/test-media`) && response.request().method() === 'DELETE');
  await dialog.getByRole('button', { name: '确认删除全部媒体', exact: true }).click();
  const accepted = await rejected;
  expect(accepted.status()).toBe(202);
  const { job } = await accepted.json();
  await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}/test-media/jobs/${job.id}`)).json()).job)
    .toMatchObject({ status: 'failed', errorStatus: 409, deletedFiles: 0 });
  expect(await platform.seed(`return fs.existsSync(${JSON.stringify(file)});`)).toBe(true);
  await expect(dialog.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '确认删除全部媒体', exact: true }).click();
  await expect(dialog).toContainText('暂无可清理的测试媒体');
  expect(await platform.seed(`return fs.readFileSync(path.join(path.dirname(${JSON.stringify(file)}),'keep.log'),'utf8');`)).toBe('retained');
});

test('17 real background history pages keep the registered live process visible until it is stopped', async ({ page, platform }) => {
  const task = await platform.createTask('e2e-background-pages');
  const active = await platform.seed<any>(`const directory=path.join(process.env.CODEX_TASK_WORKSPACE_ROOTS,'task','e2e-background-pages');fs.mkdirSync(directory,{recursive:true});
    for(let i=0;i<52;i++){const base=path.join(directory,'history-'+i);fs.writeFileSync(base+'.log','History '+i);fs.writeFileSync(base+'.done','0');fs.writeFileSync(base+'.state','finished');fs.writeFileSync(base+'.meta','{}');store.registerExternalAttempt({taskId:'e2e-background-pages',label:'History '+i,logPath:base+'.log',workingDirectory:directory});}store.reconcileExternalAttempts('e2e-background-pages');
    for(;;){const jobs=store.claimExternalAttemptArchives('e2e-history',10,{taskId:'e2e-background-pages'});if(!jobs.length)break;for(const job of jobs)await store.processExternalAttemptArchive(job.id,'e2e-history');}
    const {spawn}=require('child_process');const child=spawn('/bin/sleep',['60'],{detached:true,stdio:'ignore',env:{PATH:process.env.PATH,CODEX_TASK_ID:'e2e-background-pages'}});child.unref();const log=path.join(directory,'active.log');fs.writeFileSync(log,'E2E live background log');return store.registerExternalAttempt({taskId:'e2e-background-pages',label:'E2E active background',pid:child.pid,logPath:log,workingDirectory:directory});`);
  await platform.login(page);
  try {
    await page.goto(`/#/tasks?task=${task.id}&tab=background`);
    const content = page.getByTestId('report-content');
    await expect(content.locator('.tracking-attempt-item').filter({ hasText: active.id })).toBeVisible();
    await page.getByRole('button', { name: '更早记录', exact: true }).click();
    await expect(content.locator('.tracking-attempt-item').filter({ hasText: active.id })).toBeVisible();
    const rows = await (await page.request.get(`/api/sessions/${task.id}/external-attempts?status=running`)).json();
    expect(rows).toHaveLength(1);
    expect(rows[0].processGroupId).toBe(rows[0].pid);
  } finally {
    await page.request.post(`/api/sessions/${task.id}/stop`);
    await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}/external-attempts?status=running`)).json()).length, { timeout: 15000 }).toBe(0);
  }
});

test('26 global Codex configuration and a runtime MCP error stay independent of platform availability', async ({ page, platform }) => {
  const config = '[mcp_servers.connection]\ncommand="stdio-helper"\nhttp_headers_helper="user-helper"\n';
  await platform.seed(`fs.writeFileSync(path.join(process.env.SOURCE_CODEX_HOME,'config.toml'),${JSON.stringify(config)});`);
  try {
    const task = await platform.createTask('e2e-mcp-error', { objective: 'E2E_MCP_ERROR' });
    await platform.login(page);
    expect((await page.request.post('/api/runtime/sync')).status()).toBe(200);
    await page.request.post(`/api/sessions/${task.id}/run`, { data: {} });
    await expect.poll(async () => (await (await page.request.get(`/api/sessions/${task.id}`)).json()).status).toBe('failed');
    const failed = await (await page.request.get(`/api/sessions/${task.id}`)).json();
    expect(failed.lastError).toContain('http_headers_helper');
    expect((await (await page.request.get('/api/dashboard?taskLimit=1')).json()).runtime.ready).toBe(true);
    expect(await platform.seed(`return fs.readFileSync(path.join(process.env.SOURCE_CODEX_HOME,'config.toml'),'utf8');`)).toBe(config);
    expect((await page.request.post('/api/sessions', { data: { id: 'e2e-after-mcp', name: 'Available', objective: 'Still usable', workingDir: platform.workspace } })).status()).toBe(201);
  } finally { await platform.seed(`fs.rmSync(path.join(process.env.SOURCE_CODEX_HOME,'config.toml'),{force:true});`); }
});

test('27 real artifact Range reads, viewed state, traversal and cross-Task access enforce boundaries', async ({ page, browser, platform }) => {
  const task = await platform.createTask('e2e-resource');
  await platform.createTask('e2e-resource-other');
  const value = await platform.seed<any>(`const result=await require('./test/fixtures/platform-e2e-data.cjs').publishResult('e2e-resource');const resource=getDatabase().prepare("SELECT * FROM skill_report_artifact_resources WHERE task_id='e2e-resource' AND media_type='video/mp4'").get();return {result,resource};`);
  await platform.login(page);
  const { resource } = value;
  const url = `/api/sessions/${task.id}/skill-reports/${resource.report_id}/artifacts/${resource.artifact_id}/resources/${resource.id}`;
  const range = await page.request.get(url, { headers: { Range: 'bytes=0-3' } });
  expect(range.status()).toBe(206);
  expect(await range.text()).toBe('0123');
  expect(range.headers()['content-range']).toMatch(/^bytes 0-3\//);
  expect((await page.request.head(url)).status()).toBe(200);
  expect((await page.request.get(url, { headers: { Range: 'bytes=999999-' } })).status()).toBe(416);
  expect((await page.request.get(url.replace(task.id, 'e2e-resource-other'))).status()).toBe(404);
  expect([400, 404]).toContain((await page.request.get(url.replace(resource.id, encodeURIComponent('../' + resource.id)))).status());
  const anonymous = await browser.newContext();
  try { expect((await anonymous.request.get('http://127.0.0.1:18184' + url)).status()).toBe(401); }
  finally { await anonymous.close(); }
  const views = `/api/sessions/${task.id}/skill-reports/${resource.report_id}/artifacts/${resource.artifact_id}/viewed-media`;
  expect((await page.request.post(views, { data: { mediaKey: 'video:one' } })).status()).toBe(201);
  expect((await (await page.request.get(views)).json()).mediaKeys).toContain('video:one');
});
