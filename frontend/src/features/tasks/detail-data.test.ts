import { afterEach, expect, test, vi } from 'vitest';
import { loadDetail } from './detail-data';

afterEach(() => vi.unstubAllGlobals());

test.each(['business-summary', 'business-reports'] as const)('%s preserves statistics failures instead of presenting a final result', async tab => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
    url.includes('/pytest-summary') ? { error: 'Statistics temporarily unavailable' } : [],
  ), { status: url.includes('/pytest-summary') ? 503 : 200, headers: { 'content-type': 'application/json' } })));
  await expect(loadDetail('incomplete-task', tab, 0, new AbortController().signal))
    .rejects.toMatchObject({ status: 503, message: 'Statistics temporarily unavailable' });
});

test('a missing legacy statistics endpoint remains compatible', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
    url.includes('/pytest-summary') ? { error: 'Not found' } : [],
  ), { status: url.includes('/pytest-summary') ? 404 : 200, headers: { 'content-type': 'application/json' } })));
  const detail = await loadDetail('legacy-task', 'business-summary', 0, new AbortController().signal);
  expect(detail.pytestSummary).toBeNull();
});

test.each([new TypeError('Network unavailable'), new DOMException('Cancelled', 'AbortError')])('statistics transport errors propagate: %s', async error => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/pytest-summary')) throw error;
    return new Response('[]', { headers: { 'content-type': 'application/json' } });
  }));
  await expect(loadDetail('transport-task', 'business-summary', 0, new AbortController().signal)).rejects.toBe(error);
});

test('business traces read all pages and request first/latest report revisions', async () => {
  const reports = [...Array.from({ length: 500 }, (_, index) => ({ id: `report-${index}` })), { id: 'early-deployment' }];
  const executions = Array.from({ length: 501 }, (_, index) => ({ id: `command-${index}` }));
  const requests: URL[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const parsed = new URL(url, 'http://fixture'); requests.push(parsed);
    const offset = Number(parsed.searchParams.get('offset') || 0);
    const data = parsed.pathname.endsWith('/skill-reports') ? reports.slice(offset, offset + 500)
      : parsed.pathname.endsWith('/executions') ? executions.slice(offset, offset + 500)
        : parsed.pathname.endsWith('/pytest-summary') ? { available: false } : [];
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  }));
  const result = await loadDetail('trace-task', 'business-reports', 0, new AbortController().signal);
  expect(result.reports).toHaveLength(501);
  expect(result.reports.at(-1)?.id).toBe('early-deployment');
  expect(result.executions).toHaveLength(501);
  const reportRequests = requests.filter(url => url.pathname.endsWith('/skill-reports'));
  expect(reportRequests.map(url => url.searchParams.get('offset'))).toEqual(['0', '500']);
  expect(reportRequests.every(url => url.searchParams.get('view') === 'timeline' && !url.searchParams.has('history'))).toBe(true);
});

test('background pages pin old running work and paginate terminal history without duplicate records', async () => {
  const requests: URL[] = [];
  const running = { id: 'old-running', status: 'running' };
  const histories = Array.from({ length: 65 }, (_, index) => ({ id: `finished-${index}`, status: 'succeeded' }));
  const jobs = Array.from({ length: 65 }, (_, index) => ({ id: `job-${index}`, status: 'completed' }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const parsed = new URL(url, 'http://fixture'); requests.push(parsed);
    const status = parsed.searchParams.get('status') || '';
    const offset = Number(parsed.searchParams.get('offset') || 0), limit = Number(parsed.searchParams.get('limit'));
    const values = parsed.pathname.endsWith('/external-attempts') ? status === 'running' ? [running] : histories
      : status.includes('pending') ? [{ id: 'active-check', status: 'pending' }] : jobs;
    return new Response(JSON.stringify(values.slice(offset, offset + limit)), { headers: { 'content-type': 'application/json' } });
  }));
  const first = await loadDetail('background-task', 'background', 0, new AbortController().signal);
  expect(first.externalAttempts[0].id).toBe(running.id);
  expect(first.externalAttempts).toHaveLength(51); expect(first.hasOlder).toBe(true);
  const second = await loadDetail('background-task', 'background', 50, new AbortController().signal);
  expect(second.externalAttempts.map(value => value.id)).toEqual([running.id, ...histories.slice(50).map(value => value.id)]);
  expect(second.scheduledJobs.map(value => value.id)).toEqual(['active-check', ...jobs.slice(50).map(value => value.id)]);
  expect(second.hasOlder).toBe(false);
  expect(requests.some(url => url.searchParams.get('offset') === '50')).toBe(true);
});

test('a background execution that finishes during loading appears once with its terminal status', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const parsed = new URL(url, 'http://fixture');
    const data = parsed.pathname.endsWith('/external-attempts')
      ? [{ id: 'just-finished', status: parsed.searchParams.get('status') === 'running' ? 'running' : 'succeeded' }] : [];
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  }));
  const result = await loadDetail('background-task', 'background', 0, new AbortController().signal);
  expect(result.externalAttempts).toEqual([{ id: 'just-finished', status: 'succeeded' }]);
});
