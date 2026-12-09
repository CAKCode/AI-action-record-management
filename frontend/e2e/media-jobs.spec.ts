import { test, expect } from '@playwright/test';
import { makeTask, mockWorkbench } from './fixtures';

test('accepted cleanup can close, reopen, pause, resume and cancel without submitting twice', async ({ page }) => {
  const task = makeTask(), endpoint = `/api/sessions/${task.id}/test-media`;
  let status = '';
  const actions: string[] = [];
  const job = () => ({ id: 'media-job', status, prepared: true, totalFiles: 1000, deletedFiles: 20,
    failedFiles: 0, remainingFiles: 980, reclaimedBytes: 20, remainingBytes: 980, error: '', updatedAt: status });
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === `${endpoint}?scope=task`) {
      await route.fulfill({ json: { scope: 'task', token: 'a'.repeat(64), canDelete: !status || status === 'cancelled',
        fileCount: status ? 980 : 1000, bytes: 1000, reclaimableBytes: 1000, ...(status && status !== 'cancelled' ? { cleaning: true, job: job() } : {}) } });
      return true;
    }
    if (request.path === endpoint && request.method === 'DELETE') {
      expect(request.headers.prefer).toBe('respond-async');
      expect(request.headers['idempotency-key']).toBeTruthy();
      status = 'running';
      await route.fulfill({ status: 202, json: { accepted: true, job: job() } });
      return true;
    }
    if (request.path === `${endpoint}/jobs/media-job`) {
      await route.fulfill({ json: { job: job() } });
      return true;
    }
    if (request.path.startsWith(`${endpoint}/jobs/media-job/`)) {
      const action = request.path.split('/').at(-1)!;
      actions.push(action);
      status = ({ pause: 'paused', resume: 'running', cancel: 'cancelled' } as Record<string, string>)[action];
      await route.fulfill({ json: { job: job() } });
      return true;
    }
    return false;
  });
  await page.goto(`/#/tasks?task=${task.id}`);
  await page.locator('.task-detail-modal .detail-tools summary').click();
  const open = () => page.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  await open();
  let dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await dialog.getByRole('button', { name: '确认删除全部媒体', exact: true }).click();
  await expect(dialog).toContainText('后台清理中');
  await expect(dialog).toContainText('可以关闭窗口');
  await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
  await expect(dialog).toBeHidden();
  await open();
  dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(dialog).toContainText('已删除 20 个，剩余 980 个');
  await dialog.getByRole('button', { name: '暂停清理', exact: true }).click();
  await expect(dialog).toContainText('媒体清理已暂停');
  await dialog.getByRole('button', { name: '继续清理', exact: true }).click();
  await expect(dialog).toContainText('后台清理中');
  await dialog.getByRole('button', { name: '取消剩余清理', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeEnabled();
  expect(actions).toEqual(['pause', 'resume', 'cancel']);
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test('a lost acceptance response discovers the same background job through its preview', async ({ page }) => {
  const task = makeTask(), endpoint = `/api/sessions/${task.id}/test-media`;
  let accepted = false;
  const job = { id: 'accepted-job', status: 'running', prepared: true, totalFiles: 4, deletedFiles: 1,
    failedFiles: 0, remainingFiles: 3, reclaimedBytes: 1, remainingBytes: 3, error: '', updatedAt: 'running' };
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === `${endpoint}?scope=task`) {
      await route.fulfill({ json: { scope: 'task', token: 'b'.repeat(64), canDelete: !accepted, fileCount: accepted ? 3 : 4,
        bytes: 4, reclaimableBytes: 4, ...(accepted ? { cleaning: true, job } : {}) } });
      return true;
    }
    if (request.path === endpoint && request.method === 'DELETE') { accepted = true; await route.abort('connectionreset'); return true; }
    if (request.path === `${endpoint}/jobs/accepted-job`) { await route.fulfill({ json: { job } }); return true; }
    return false;
  });
  await page.goto(`/#/tasks?task=${task.id}`);
  await page.locator('.task-detail-modal .detail-tools summary').click();
  await page.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await dialog.getByRole('button', { name: '确认删除全部媒体', exact: true }).click();
  await expect(dialog).toContainText('已删除 1 个，剩余 3 个');
  await expect(dialog.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeDisabled();
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
});

test('refresh and polling discover a cleanup resumed by another client', async ({ page }) => {
  const task = makeTask(), endpoint = `/api/sessions/${task.id}/test-media`;
  let status = 'paused', reads = 0, id = 'shared-job';
  const job = () => ({ id, status, prepared: true, totalFiles: 100, deletedFiles: 20,
    failedFiles: 0, remainingFiles: 80, reclaimedBytes: 20, remainingBytes: 80, error: '', updatedAt: status });
  const fixture = await mockWorkbench(page, async (route, request) => {
    if (request.path === `${endpoint}?scope=task`) {
      const active = !['cancelled', 'completed'].includes(status);
      await route.fulfill({ json: { scope: 'task', token: 'c'.repeat(64), canDelete: !active, cleaning: active,
        fileCount: 80, bytes: 80, reclaimableBytes: 80, ...(active ? { job: job() } : {}) } });
      return true;
    }
    if (request.path.startsWith(`${endpoint}/jobs/`)) {
      reads++;
      const requested = request.path.split('/').at(-1)!;
      await route.fulfill({ json: { job: { ...job(), id: requested, status: requested === id ? status : 'cancelled' } } });
      return true;
    }
    return false;
  });
  await page.goto(`/#/tasks?task=${task.id}`);
  await page.locator('.task-detail-modal .detail-tools summary').click();
  await page.getByRole('button', { name: '删除媒体产物', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /删除媒体产物/ });
  await expect(dialog).toContainText('媒体清理已暂停');
  await expect.poll(() => reads).toBeGreaterThan(0);
  status = 'running';
  await dialog.locator('.test-media-summary').getByRole('button').click();
  await expect(dialog).toContainText('后台清理中');
  status = 'paused';
  await expect(dialog).toContainText('媒体清理已暂停');
  status = 'running';
  await expect(dialog).toContainText('后台清理中');
  status = 'cancelled';
  await expect(dialog.getByRole('button', { name: '确认删除全部媒体', exact: true })).toBeEnabled();
  id = 'another-client-job';
  status = 'paused';
  await dialog.locator('.test-media-summary').getByRole('button').click();
  await expect(dialog).toContainText('媒体清理已暂停');
  expect(fixture.errors).toEqual([]);
});
