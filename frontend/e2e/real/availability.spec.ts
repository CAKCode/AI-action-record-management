import { test, expect } from './fixtures';

test('03-19-21 real cold inventory and health checks keep other browser requests responsive', async ({ page, platform }) => {
  await platform.createTask('e2e-slow-scan');
  await platform.seed(`const dir=path.join(process.env.CODEX_DESK_DATA_DIR,'sessions/e2e-slow-scan');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'output.log'),'scan');
    for(const name of ['slow-inventory','slow-health'])fs.writeFileSync(path.join(process.env.PLATFORM_E2E_ROOT,name),'enabled');`);
  try {
    await platform.login(page);
    await page.goto('/#/runtime');
    await expect.poll(() => platform.seed(`return fs.existsSync(path.join(process.env.PLATFORM_E2E_ROOT,'inventory-started'));`)).toBe(true);
    const first = Date.now();
    expect((await page.request.get('/api/dashboard?taskLimit=1', { timeout: 1500 })).status()).toBe(200);
    expect(Date.now() - first).toBeLessThan(1500);
    await expect.poll(() => platform.seed(`return fs.existsSync(path.join(process.env.PLATFORM_E2E_ROOT,'health-started'));`), { timeout: 35000 }).toBe(true);
    expect((await page.request.get('/api/auth/session', { timeout: 1500 })).status()).toBe(200);
    await expect(page.getByText('ok', { exact: true })).toBeVisible();
    await expect(page.locator('.task-storage-row').filter({ hasText: 'e2e-slow-scan' })).toBeVisible();
  } finally {
    await platform.seed(`for(const name of ['slow-inventory','slow-health'])fs.rmSync(path.join(process.env.PLATFORM_E2E_ROOT,name),{force:true});`);
  }
});

test('03-21 maintenance stays visible while reads work and new writes are rejected', async ({ page, platform }) => {
  await platform.login(page);
  await platform.seed(`return store.acquirePlatformMaintenance('e2e_check','e2e:maintenance');`);
  try {
    await page.reload();
    await expect(page.locator('.runtime-alert')).toContainText('platform_maintenance');
    expect((await page.request.get('/api/sessions')).status()).toBe(200);
    expect((await page.request.post('/api/sessions', { data: { id: 'e2e-blocked', name: 'Blocked', objective: 'Blocked', workingDir: platform.workspace } })).status()).toBe(503);
  } finally { await platform.seed(`return store.releasePlatformMaintenance('e2e:maintenance');`); }
  await page.reload();
  await expect(page.locator('.runtime-alert')).toHaveCount(0);
  expect((await page.request.get('/api/ready')).status()).toBe(200);
});

test('20 real paused file cleanup survives reload and resumes to completion', async ({ page, platform }) => {
  const job = await platform.seed<any>(`const task=store.saveSession('e2e-paused-files',{name:'Paused files',objective:'Files',workingDir:process.env.CODEX_TASK_WORKSPACE_ROOTS});
    const dir=path.join(process.env.CODEX_DESK_DATA_DIR,'sessions',task.id);fs.mkdirSync(dir,{recursive:true});for(let i=0;i<700;i++)fs.writeFileSync(path.join(dir,i+'.log'),'evidence');
    return getDatabase().transaction(()=>{store.deleteSession(task.id);const job=store.listTaskFileCleanups(task.id)[0];if(!job)throw new Error('Cleanup fixture must have remaining files');return store.setTaskFileCleanupPaused(job.id,true);}).immediate();`);
  await page.clock.install();
  await platform.login(page);
  await page.goto('/#/runtime');
  await expect(page.getByRole('button', { name: '恢复清理', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: '恢复清理', exact: true })).toBeVisible();
  const current = await (await page.request.get('/api/runtime/file-cleanups')).json();
  expect(current.find((value: any) => value.id === job.id).paused).toBe(true);
  await page.getByRole('button', { name: '恢复清理', exact: true }).click();
  await expect.poll(async () => (await (await page.request.get('/api/runtime/file-cleanups')).json()).some((value: any) => value.id === job.id), { timeout: 15000 }).toBe(false);
  expect((await page.request.get('/api/sessions/e2e-paused-files')).status()).toBe(404);
});
