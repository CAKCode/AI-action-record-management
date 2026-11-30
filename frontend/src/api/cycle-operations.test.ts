import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const cycle = { id: 'review-cycle', createdAt: '2026-11-30T00:00:00.000Z' };
const task = { id: 'accepted-task', createdAt: cycle.createdAt, version: 1, status: 'queued', name: 'Accepted' };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => { sessionStorage.clear(); vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); });

test('a cycle run reuses its pending key across a page reload after a lost response', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('response lost')).mockResolvedValueOnce(json(task));
  vi.stubGlobal('fetch', fetch);
  let operations = await import('./cycle-operations');
  await expect(operations.queueReleaseCycleTask(cycle)).rejects.toThrow('response lost');
  expect(operations.hasPendingCycleRun(cycle)).toBe(true);
  vi.resetModules(); operations = await import('./cycle-operations');
  expect(operations.hasPendingCycleRun(cycle)).toBe(true);
  expect(await operations.queueReleaseCycleTask(cycle)).toEqual(task);
  const first = new Headers(fetch.mock.calls[0][1].headers), second = new Headers(fetch.mock.calls[1][1].headers);
  expect(first.get('Idempotency-Key')).toBe(second.get('Idempotency-Key'));
  expect(second.get('X-Release-Cycle-Created-At')).toBe(cycle.createdAt);
  expect(operations.hasPendingCycleRun(cycle)).toBe(false);
  expect(sessionStorage.getItem('codex-cycle-run-intents-v1')).toBeNull();
});

test('a gateway failure preserves an unknown run while definitive conflicts clear it', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({ error: 'Gateway failed' }, 502))
    .mockResolvedValueOnce(json({ error: 'Cycle changed' }, 409));
  vi.stubGlobal('fetch', fetch);
  const operations = await import('./cycle-operations');
  await expect(operations.queueReleaseCycleTask(cycle)).rejects.toThrow('Gateway failed');
  expect(operations.hasPendingCycleRun(cycle)).toBe(true);
  await expect(operations.queueReleaseCycleTask(cycle)).rejects.toThrow('Cycle changed');
  expect(operations.hasPendingCycleRun(cycle)).toBe(false);
});

test('a replacement cycle never reuses the old generation’s pending run key', async () => {
  const fetch = vi.fn().mockRejectedValue(new TypeError('offline'));
  vi.stubGlobal('fetch', fetch);
  const operations = await import('./cycle-operations');
  await operations.queueReleaseCycleTask(cycle).catch(() => {});
  await operations.queueReleaseCycleTask({ ...cycle, createdAt: '2026-12-01T00:00:00.000Z' }).catch(() => {});
  expect(new Headers(fetch.mock.calls[0][1].headers).get('Idempotency-Key'))
    .not.toBe(new Headers(fetch.mock.calls[1][1].headers).get('Idempotency-Key'));
});
