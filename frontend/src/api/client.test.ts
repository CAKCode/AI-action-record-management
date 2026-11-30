import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { api, AUTH_STORAGE_KEY, ApiError } from './client';

beforeEach(() => { sessionStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

test('JSON mutations retain same-origin credentials, auth and idempotency headers', async () => {
  sessionStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ user: 'fixture', pass: 'test-only' }));
  const fetch = vi.fn().mockResolvedValue(json({ ok: true })); vi.stubGlobal('fetch', fetch);
  await api('/api/sessions/alpha/run', { method: 'POST', headers: { 'Idempotency-Key': 'one-run' }, body: { input: 'continue' } });
  const [, options] = fetch.mock.calls[0];
  expect(options.credentials).toBe('same-origin'); expect(options.headers.get('Authorization')).toBe(`Basic ${btoa('fixture:test-only')}`);
  expect(options.headers.get('Idempotency-Key')).toBe('one-run'); expect(options.body).toBe('{"input":"continue"}');
});

test('binary ZIP bodies remain binary and optional missing endpoints stay readable', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({ ok: true })).mockResolvedValueOnce(json({ error: 'Missing' }, 404)); vi.stubGlobal('fetch', fetch);
  const file = new Blob(['fixture'], { type: 'application/zip' });
  await api('/api/skills/import', { method: 'POST', headers: { 'Content-Type': file.type }, body: file });
  expect(fetch.mock.calls[0][1].body).toBe(file);
  expect(await api('/api/optional', { acceptedStatuses: [404] })).toEqual({ error: 'Missing' });
});

test('unauthorized responses request reauthentication and retain the HTTP status', async () => {
  const listener = vi.fn(); window.addEventListener('workbench:auth-required', listener);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: 'Authentication required' }, 401)));
  try { await expect(api('/api/dashboard')).rejects.toMatchObject({ status: 401 }); expect(listener).toHaveBeenCalledOnce(); }
  finally { window.removeEventListener('workbench:auth-required', listener); }
});

test('request timeout stays distinguishable from caller cancellation', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn((_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))));
  const outcome = api('/api/slow', { timeoutMs: 50 }).catch(error => error);
  await vi.advanceTimersByTimeAsync(50);
  expect(await outcome).toMatchObject({ name: 'RequestTimeoutError', status: undefined });
  const controller = new AbortController();
  const cancelled = api('/api/cancel', { signal: controller.signal }).catch(error => error);
  controller.abort();
  expect(await cancelled).toMatchObject({ name: 'AbortError' });
});

test('explicit server errors preserve payload for business handling', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ code: 'conflict', error: 'Already changing' }, 409)));
  const failure = await api('/api/conflict').catch(error => error);
  expect(failure).toBeInstanceOf(ApiError);
  if (!(failure instanceof ApiError)) throw new Error('Expected a structured API error');
  expect(failure.payload).toEqual({ code: 'conflict', error: 'Already changing' });
});

test('Unicode credentials use the same UTF-8 bytes as the server', async () => {
  sessionStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({user:'用户é',pass:'密码🔑'}));
  const fetch = vi.fn().mockResolvedValue(json({ok:true}));vi.stubGlobal('fetch',fetch);
  await api('/api/auth/session',{method:'POST'});
  const header=fetch.mock.calls[0][1].headers.get('Authorization')!;
  const bytes=Uint8Array.from(atob(header.slice(6)),value=>value.charCodeAt(0));
  expect(new TextDecoder().decode(bytes)).toBe('用户é:密码🔑');
});
