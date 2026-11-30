import type { ReactNode } from 'react';
import { renderHook, waitFor, act, cleanup } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { publishTask, publishTaskPatch, queryClient, removeTask, useDashboard, useTaskList } from './queries';
import type { Dashboard, Task } from './types';

const task: Task = { id: 'paged-task', name: 'Paged task', createdAt: '2026-11-24T00:00:00.000Z', version: 2, status: 'waiting_review' };
const snapshot = (tasks: Task[]): Dashboard => ({ sessions: tasks, stats: {}, runtime: {}, recentAudit: [] });
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;

beforeEach(() => { queryClient.clear(); sessionStorage.clear(); queryClient.setQueryData(['dashboard', 100], snapshot([task])); });
afterEach(() => { cleanup(); queryClient.clear(); vi.unstubAllGlobals(); });

for (const scenario of ['updated', 'deleted', 'replaced'] as const) test(`loading more Tasks cannot undo a Task that was ${scenario} while its request was pending`, async () => {
  let respond!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>(resolve => { respond = resolve; }));
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useDashboard(200), { wrapper });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const latest: Task = scenario === 'replaced' ? { ...task, createdAt: '2026-11-24T01:00:00.000Z', version: 1, status: 'idle' }
    : { ...task, version: 5, status: 'running' };
  act(() => { if (scenario === 'deleted') removeTask(task.id, task.createdAt); else publishTask(latest); });
  respond(new Response(JSON.stringify(snapshot([task])), { headers: { 'content-type': 'application/json' } }));
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.sessions).toEqual(scenario === 'deleted' ? [] : [latest]);
});

test('an older cached page or detail cannot replace fresher progress at the same Task version', async () => {
  const fresh = { ...task, version: 5, testProgress: { runs: { initial: { available: true, completed: 27 } } } };
  const stale = { ...fresh, testProgress: { runs: { initial: { available: true, completed: 20 } } } };
  const now = Date.now();
  queryClient.setQueryData(['dashboard', 100], snapshot([fresh]), { updatedAt: now });
  queryClient.setQueryData(['dashboard', 200], snapshot([stale]), { updatedAt: now - 1000 });
  queryClient.setQueryData(['task', task.id], stale);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(snapshot([task])), { headers: { 'content-type': 'application/json' } })));
  const { result } = renderHook(() => useDashboard(300), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.sessions).toEqual([fresh]);
});

for (const version of [task.version, task.version + 1]) test(`CLI status patches preserve each view's progress (version=${version})`, () => {
  const dashboardTask = { ...task, testProgress: { runs: { initial: { available: true, completed: 27 } } }, activeExternalAttempts: 2 };
  const detailTask = { ...task, testProgress: { runs: { initial: { available: true, completed: 20 } } } };
  queryClient.setQueryData(['dashboard', 100], snapshot([dashboardTask]));
  queryClient.setQueryData(['task', task.id], detailTask);
  const patch = { id: task.id, createdAt: task.createdAt, version, status: 'running' as const, executionMode: 'interactive' };
  publishTaskPatch(patch);
  expect(queryClient.getQueryData<Dashboard>(['dashboard', 100])?.sessions).toEqual([{ ...dashboardTask, ...patch }]);
  expect(queryClient.getQueryData<Task>(['task', task.id])).toEqual({ ...detailTask, ...patch });
});

test('a CLI status patch cannot make an older page the source of progress for a newly loaded page', async () => {
  const fresh = { ...task, testProgress: { runs: { initial: { available: true, completed: 27 } } } };
  const stale = { ...task, testProgress: { runs: { initial: { available: true, completed: 20 } } } };
  const now = Date.now();
  queryClient.setQueryData(['dashboard', 100], snapshot([fresh]), { updatedAt: now });
  queryClient.setQueryData(['dashboard', 200], snapshot([stale]), { updatedAt: now - 1000 });
  queryClient.setQueryData(['task', task.id], stale);
  const patch = { id: task.id, createdAt: task.createdAt, version: 3, status: 'running' as const };
  publishTaskPatch(patch);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(snapshot([task])), { headers: { 'content-type': 'application/json' } })));
  const { result } = renderHook(() => useDashboard(300), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.sessions).toEqual([{ ...fresh, ...patch }]);
});

for (const scenario of ['older-version', 'recreated', 'deleted'] as const) test(`a late CLI status patch cannot change a Task that is ${scenario}`, () => {
  const current = { ...task, ...(scenario === 'older-version' ? { version: 5 } : { createdAt: '2026-11-24T01:00:00.000Z' }) };
  if (scenario === 'deleted') removeTask(task.id, task.createdAt);
  else {
    queryClient.setQueryData(['dashboard', 100], snapshot([current]));
    queryClient.setQueryData(['task', task.id], current);
  }
  publishTaskPatch({ id: task.id, createdAt: task.createdAt, version: 3, status: 'running', executionMode: 'interactive' });
  expect(queryClient.getQueryData<Dashboard>(['dashboard', 100])?.sessions).toEqual(scenario === 'deleted' ? [] : [current]);
  expect(queryClient.getQueryData<Task>(['task', task.id])).toEqual(scenario === 'deleted' ? undefined : current);
});

test('explicit progress changes from a new run still replace the previous run counts', () => {
  queryClient.setQueryData(['dashboard', 100], snapshot([{ ...task, testProgress: { runs: { initial: { available: true, completed: 100 } } } }]));
  publishTaskPatch({ id: task.id, createdAt: task.createdAt, version: 3, status: 'running',
    testProgress: { runs: { initial: { available: true, completed: 0 } } } });
  expect(queryClient.getQueryData<Dashboard>(['dashboard', 100])?.sessions[0].testProgress?.runs?.initial?.completed).toBe(0);
});

test('pagination retains the raw cursor when its boundary Task is deleted during a request', async () => {
  const page = [...Array.from({ length: 99 }, (_, index) => ({ ...task, id: `page-${index}`, name: `任务 ${index}` })), task];
  const older = { ...task, id: 'older-task', createdAt: '2026-11-23T00:00:00.000Z' };
  let respond!: (response: Response) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { respond = resolve; }))
    .mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify([older]), { headers: { 'content-type': 'application/json' } })));
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useTaskList({ status: 'current', project: '', tag: '', testType: '', origin: '' }), { wrapper });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  act(() => removeTask(task.id, task.createdAt));
  respond(new Response(JSON.stringify(page), { headers: { 'content-type': 'application/json' } }));
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.pages[0].tasks).toHaveLength(99);
  expect(result.current.hasNextPage).toBe(true);
  await act(async () => { await result.current.fetchNextPage(); });
  const params = new URL(String(fetch.mock.calls[1][0]), 'http://fixture').searchParams;
  expect(JSON.parse(params.get('cursor')!)).toEqual([task.createdAt, -1, -1, -1, task.id]);
  expect(params.has('offset')).toBe(false);
  await waitFor(() => expect(result.current.data?.pages[1]?.tasks).toEqual([older]));
  expect(result.current.hasNextPage).toBe(false);
});

test('Task updates and deletion preserve the page cursor', async () => {
  const page = Array.from({ length: 100 }, (_, index) => ({ ...task, id: `page-${index}` }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(page), { headers: { 'content-type': 'application/json' } })));
  const { result } = renderHook(() => useTaskList({ status: 'current', project: '', tag: '', testType: '', origin: '' }), { wrapper });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  const cursor = result.current.data?.pages[0].nextCursor;
  const last = page[99];
  act(() => publishTask({ ...last, version: 3, status: 'running' }));
  act(() => publishTaskPatch({ id: last.id, createdAt: last.createdAt, version: 4, status: 'waiting_input' }));
  await waitFor(() => expect(result.current.data?.pages[0].tasks.at(-1)?.status).toBe('waiting_input'));
  act(() => removeTask(last.id, last.createdAt));
  await waitFor(() => expect(result.current.data?.pages[0].tasks).toHaveLength(99));
  expect(result.current.data?.pages[0].nextCursor).toBe(cursor);
  expect(result.current.hasNextPage).toBe(true);
});
