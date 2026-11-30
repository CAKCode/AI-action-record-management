import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import type { Task } from './types';
const task: Task = { id: 'intent-task', name: 'Intent', createdAt: '2026-11-24T00:00:00.000Z', status: 'waiting_review', version: 3 };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => { sessionStorage.clear(); vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); });

test('an unknown run outcome retries with one idempotency key and never stores prompt text', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('Network interrupted')).mockResolvedValueOnce(json({ ...task, status: 'queued' }));
  vi.stubGlobal('fetch', fetch);
  const { queueTaskRun } = await import('./task-operations');
  await expect(queueTaskRun(task, 'private task input')).rejects.toThrow('Network interrupted');
  expect(sessionStorage.getItem('codex-task-run-intents-v1')).not.toContain('private task input');
  await queueTaskRun(task, 'private task input');
  const first = JSON.parse(fetch.mock.calls[0][1].body), second = JSON.parse(fetch.mock.calls[1][1].body);
  expect(first.idempotencyKey).toBe(second.idempotencyKey);
  expect(sessionStorage.getItem('codex-task-run-intents-v1')).toBeNull();
});

test('Task generation replacement cannot reuse a previous run intent', async () => {
  const fetch = vi.fn().mockRejectedValue(new TypeError('offline')); vi.stubGlobal('fetch', fetch);
  const { queueTaskRun } = await import('./task-operations');
  await queueTaskRun(task, 'same prompt').catch(() => {});
  await queueTaskRun({ ...task, createdAt: '2026-11-24T01:00:00.000Z' }, 'same prompt').catch(() => {});
  expect(JSON.parse(fetch.mock.calls[0][1].body).idempotencyKey).not.toBe(JSON.parse(fetch.mock.calls[1][1].body).idempotencyKey);
});

test('a completed operation is reconciled after transport failure instead of sent twice', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('connection reset')).mockResolvedValueOnce(json({ ...task, status: 'completed' })); vi.stubGlobal('fetch', fetch);
  const { requestTaskOperation } = await import('./task-operations');
  expect(await requestTaskOperation(task, 'complete')).toBeNull();
  expect(fetch.mock.calls).toHaveLength(2); expect(fetch.mock.calls[1][1].method).toBeUndefined();
  expect(fetch.mock.calls[0][1].headers.get('X-Task-Created-At')).toBe(task.createdAt);
  expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toBeNull();
});

test('an unresolved operation retains its key for retry and a known rejection clears it', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(json({ ok: true })); vi.stubGlobal('fetch', fetch);
  const { requestTaskOperation } = await import('./task-operations');
  await requestTaskOperation(task, 'stop').catch(() => {});
  expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toContain('stop');
  await requestTaskOperation(task, 'stop');
  expect(fetch.mock.calls[0][1].headers.get('Idempotency-Key')).toBe(fetch.mock.calls[2][1].headers.get('Idempotency-Key'));
  expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toBeNull();
  fetch.mockResolvedValueOnce(json({ ok: false }));
  await expect(requestTaskOperation(task, 'stop')).rejects.toMatchObject({ status: 409 });
  expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toBeNull();
});

test('persisted intents validate their shape and discard plaintext and unexpected fields', async () => {
  const { normalizeRunIntent, normalizeOperationIntent } = await import('./task-operations');
  const run = { taskId: task.id, inputHash: 'a'.repeat(64), input: 'secret', idempotencyKey: 'retry-key', extra: true,
    baseline: { createdAt: task.createdAt, version: 3, status: task.status, updatedAt: '' } };
  expect(normalizeRunIntent(run)).not.toHaveProperty('input');
  expect(normalizeRunIntent(run)).not.toHaveProperty('extra');
  expect(normalizeRunIntent({ ...run, inputHash: 'bad' })).toBeNull();
  expect(normalizeRunIntent({ ...run, baseline: { ...run.baseline, version: -1 } })).toBeNull();
  expect(normalizeRunIntent({ ...run, baseline: { ...run.baseline, createdAt: 'x'.repeat(129) } })).toBeNull();
  expect(normalizeOperationIntent({ taskId: task.id, operation: 'delete', idempotencyKey: 'key', taskCreatedAt: task.createdAt, input: 'secret' })).not.toHaveProperty('input');
  expect(normalizeOperationIntent({ taskId: '../escape', operation: 'delete', idempotencyKey: 'key', taskCreatedAt: task.createdAt })).toBeNull();
});

test('an invisible deleted task is reconciled after a browser reload using a read request', async () => {
  sessionStorage.setItem('codex-task-operation-intents-v1', JSON.stringify([{ taskId: task.id, operation: 'delete', idempotencyKey: 'reload-key', taskCreatedAt: task.createdAt }]));
  const fetch = vi.fn().mockResolvedValue(json({ error: 'Not found' }, 404)); vi.stubGlobal('fetch', fetch);
  const { reconcilePersistedIntents } = await import('./task-operations');
  await reconcilePersistedIntents([], new AbortController().signal);
  expect(fetch.mock.calls).toHaveLength(1);
  expect(fetch.mock.calls[0][1].method).toBeUndefined();
  expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toBeNull();
});

test('a run retry after reload reuses the persisted input hash and key without storing the prompt', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('response lost')).mockResolvedValueOnce(json({ ...task, status: 'queued' }));
  vi.stubGlobal('fetch', fetch);
  const first = await import('./task-operations');
  await first.queueTaskRun(task, 'private prompt after reload').catch(() => {});
  const stored = sessionStorage.getItem('codex-task-run-intents-v1');
  expect(stored).not.toBeNull();
  expect(stored).not.toContain('private prompt after reload');
  vi.resetModules();
  const restored = await import('./task-operations');
  restored.reconcileIntents([task]);
  expect(sessionStorage.getItem('codex-task-run-intents-v1')).not.toBeNull();
  await restored.queueTaskRun(task, 'private prompt after reload');
  expect(JSON.parse(fetch.mock.calls[0][1].body).idempotencyKey).toBe(JSON.parse(fetch.mock.calls[1][1].body).idempotencyKey);
});
