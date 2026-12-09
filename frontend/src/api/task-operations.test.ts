import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import type { Task } from './types';
const task: Task = { id: 'intent-task', name: 'Intent', createdAt: '2026-11-24T00:00:00.000Z', status: 'waiting_review', version: 3 };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => { sessionStorage.clear(); vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); });

test('accepted deletion returns immediately and a separate observer keeps its identity until completion', async () => {
    const generationId = '11111111-1111-4111-8111-111111111111';
    const fetch = vi.fn().mockResolvedValueOnce(json({ ok: true, accepted: true, deleted: false }, 202))
      .mockResolvedValueOnce(json({ ok: true, accepted: true, deleted: false }))
      .mockResolvedValueOnce(json({ ok: true, deleted: true }));
    vi.stubGlobal('fetch', fetch);
    const { requestTaskOperation, pollTaskDeletions } = await import('./task-operations');
    expect(await requestTaskOperation({ ...task, generationId }, 'delete')).toMatchObject({ accepted: true, deleted: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].headers.get('Prefer')).toBe('respond-async');
    expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toContain('delete');
    await pollTaskDeletions(new AbortController().signal);
    expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toContain('delete');
    expect(await pollTaskDeletions(new AbortController().signal)).toMatchObject([{ deleted: true }]);
    expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toBeNull();
    expect(fetch.mock.calls.slice(1).every(call => call[0].endsWith('/deletion'))).toBe(true);
    expect(new Set(fetch.mock.calls.map(call => call[1].headers.get('Idempotency-Key'))).size).toBe(1);
    expect(fetch.mock.calls.every(call => call[1].headers.get('X-Task-Generation') === generationId)).toBe(true);
});

test('deletion observation resumes after reload and network failure, then reports a confirmed failure', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({ accepted: true, deleted: false }, 202))
    .mockRejectedValueOnce(new TypeError('Offline'))
    .mockResolvedValueOnce(json({ deleted: false, failed: true, error: 'Original files need recovery',
      task: { ...task, deletion: { state: 'recovering' } } }));
  vi.stubGlobal('fetch', fetch);
  const first = await import('./task-operations');
  await first.requestTaskOperation(task, 'delete');
  const key = fetch.mock.calls[0][1].headers.get('Idempotency-Key');
  vi.resetModules();
  const reloaded = await import('./task-operations');
  expect(await reloaded.pollTaskDeletions(new AbortController().signal)).toEqual([]);
  expect(reloaded.hasPendingTaskDeletions()).toBe(true);
  expect(await reloaded.pollTaskDeletions(new AbortController().signal)).toMatchObject([
    { failed: true, error: 'Original files need recovery', taskCreatedAt: task.createdAt },
  ]);
  expect(reloaded.hasPendingTaskDeletions()).toBe(false);
  expect(fetch.mock.calls.slice(1).every(call => call[1].headers.get('Idempotency-Key') === key)).toBe(true);
  expect(sessionStorage.getItem('codex-task-operation-intents-v1')).toBeNull();
});

test('run and lifecycle requests include the server generation identity', async () => {
  const current = { ...task, generationId: '11111111-1111-4111-8111-111111111111' };
  const fetch = vi.fn().mockImplementation(async () => json({ ...current, status: 'completed' }));
  vi.stubGlobal('fetch', fetch);
  const { queueTaskRun, requestTaskOperation } = await import('./task-operations');
  await queueTaskRun(current, 'next instruction');
  await requestTaskOperation(current, 'complete');
  expect(fetch.mock.calls.every(call => call[1].headers.get('X-Task-Generation') === current.generationId)).toBe(true);
});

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

for (const status of [500, 502, 503, 504]) test(`HTTP ${status} retains the run key across polling and reload`, async () => {
  vi.stubGlobal('crypto', webcrypto);
  const fetch = vi.fn().mockResolvedValueOnce(json({ error: 'Upstream outcome is unknown' }, status))
    .mockResolvedValueOnce(json({ ...task, status: 'waiting_review', version: 8 }));
  vi.stubGlobal('fetch', fetch);
  const first = await import('./task-operations');
  await expect(first.queueTaskRun(task, 'private regression prompt')).rejects.toMatchObject({ status });
  expect(sessionStorage.getItem('codex-task-run-intents-v1')).not.toBeNull();
  vi.resetModules();
  const restored = await import('./task-operations');
  const observed = { ...task, version: 8, updatedAt: '2026-11-30T12:00:00.000Z' };
  restored.reconcileIntents([observed]);
  await restored.queueTaskRun(observed, 'private regression prompt');
  expect(JSON.parse(fetch.mock.calls[0][1].body).idempotencyKey).toBe(JSON.parse(fetch.mock.calls[1][1].body).idempotencyKey);
  expect(sessionStorage.getItem('codex-task-run-intents-v1')).toBeNull();
});

test('HTTP 502 verifies a completed operation without resending it', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({ error: 'Bad gateway' }, 502))
    .mockResolvedValueOnce(json({ ...task, status: 'completed' }));
  vi.stubGlobal('fetch', fetch);
  const { requestTaskOperation } = await import('./task-operations');
  expect(await requestTaskOperation(task, 'complete')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].method).toBeUndefined();
});

test('a definite rejection releases the run key', async () => {
  const fetch = vi.fn().mockResolvedValue(json({ error: 'Disabled Task' }, 409));
  vi.stubGlobal('fetch', fetch);
  const { queueTaskRun } = await import('./task-operations');
  await expect(queueTaskRun(task, 'run')).rejects.toMatchObject({ status: 409 });
  expect(sessionStorage.getItem('codex-task-run-intents-v1')).toBeNull();
});

test('a browser without WebCrypto preserves its key across a reload without persisting input', async () => {
  vi.stubGlobal('crypto', {});
  const fetch = vi.fn().mockResolvedValueOnce(json({ error: 'Bad gateway' }, 502))
    .mockResolvedValueOnce(json({ ...task, status: 'queued' }));
  vi.stubGlobal('fetch', fetch);
  const first = await import('./task-operations');
  await first.queueTaskRun(task, 'private prompt').catch(() => {});
  const stored = sessionStorage.getItem('codex-task-run-intents-v1');
  expect(stored).not.toBeNull();
  expect(stored).not.toContain('private prompt');
  vi.resetModules();
  const restored = await import('./task-operations');
  await restored.queueTaskRun(task, 'private prompt');
  expect(JSON.parse(fetch.mock.calls[0][1].body).idempotencyKey).toBe(JSON.parse(fetch.mock.calls[1][1].body).idempotencyKey);
});
