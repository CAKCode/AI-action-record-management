import { QueryClient, useQuery, useInfiniteQuery } from '@tanstack/react-query';
import type { InfiniteData } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api } from './client';
import type { Dashboard, Task, TaskPatch } from './types';
import { chooseNewestTask, dashboardPollDelay, mergeTaskSnapshot } from '../features/tasks/model';
import { reconcileIntents, reconcilePersistedIntents } from './task-operations';
import type { TaskFilters } from '../features/tasks/model';
import taskOrder from '../../../public/task-order.js';

interface TaskPage { tasks: Task[]; nextCursor?: string }

export const queryClient = new QueryClient({ defaultOptions: {
  queries: { retry: 1, staleTime: 1000, refetchOnWindowFocus: true, refetchIntervalInBackground: false },
  mutations: { retry: false },
} });

function latestCachedTasks() {
  const latest = new Map<string, Task>();
  const remember = (task: Task) => latest.set(task.id, chooseNewestTask(latest.get(task.id), task));
  for (const [, data] of queryClient.getQueriesData<InfiniteData<TaskPage>>({ queryKey: ['task-list'] })) {
    for (const task of data?.pages.flatMap(page => page.tasks) || []) remember(task);
  }
  const dashboards = queryClient.getQueriesData<Dashboard>({ queryKey: ['dashboard'] })
    .sort(([left], [right]) => (queryClient.getQueryState(left)?.dataUpdatedAt || 0) - (queryClient.getQueryState(right)?.dataUpdatedAt || 0));
  for (const [, dashboard] of dashboards) {
    for (const task of dashboard?.sessions || []) remember(task);
  }
  for (const [, task] of queryClient.getQueriesData<Task>({ queryKey: ['task'] })) {
    // Progress can change without a Task version increment. Prefer the newest
    // dashboard's progress unless the detail cache has a newer Task revision.
    if (task) latest.set(task.id, chooseNewestTask(task, latest.get(task.id) || task));
  }
  return [...latest.values()];
}

export function publishTask(task: Task) {
  queryClient.setQueriesData<InfiniteData<TaskPage>>({ queryKey: ['task-list'] }, current => current ? { ...current,
    pages: current.pages.map(page => ({ ...page, tasks: page.tasks.map(value => value.id === task.id ? chooseNewestTask(value, task) : value) })) } : current);
  queryClient.setQueryData<Task>(['task', task.id], current => chooseNewestTask(current, task));
  queryClient.setQueriesData<Dashboard>({ queryKey: ['dashboard'] }, current => {
    if (!current) return current;
    const existing = current.sessions.find(value => value.id === task.id);
    return { ...current, sessions: existing ? current.sessions.map(value => value.id === task.id ? chooseNewestTask(value, task) : value)
      : [task, ...current.sessions] };
  });
}

export function publishTaskPatch(patch: TaskPatch) {
  const merge = (current: Task) => current.id === patch.id && current.createdAt === patch.createdAt && current.version <= patch.version
    ? { ...current, ...patch } : current;
  const detailKey = ['task', patch.id];
  queryClient.setQueriesData<InfiniteData<TaskPage>>({ queryKey: ['task-list'] }, current => current ? { ...current,
    pages: current.pages.map(page => ({ ...page, tasks: page.tasks.map(merge) })) } : current);
  queryClient.setQueryData<Task>(detailKey, current => current ? merge(current) : current,
    { updatedAt: queryClient.getQueryState(detailKey)?.dataUpdatedAt });
  for (const [key, dashboard] of queryClient.getQueriesData<Dashboard>({ queryKey: ['dashboard'] })) {
    if (!dashboard) continue;
    const sessions = dashboard.sessions.map(merge);
    if (sessions.every((task, index) => task === dashboard.sessions[index])) continue;
    // A status notification is not a new progress snapshot. Preserve each
    // view's counts and fetch time so older pages cannot become the newest.
    queryClient.setQueryData(key, { ...dashboard, sessions }, { updatedAt: queryClient.getQueryState(key)?.dataUpdatedAt });
  }
}

export function removeTask(id: string, createdAt: string) {
  queryClient.setQueriesData<InfiniteData<TaskPage>>({ queryKey: ['task-list'] }, current => current ? { ...current,
    pages: current.pages.map(page => ({ ...page, tasks: page.tasks.filter(task => task.id !== id || task.createdAt !== createdAt) })) } : current);
  queryClient.setQueriesData<Dashboard>({ queryKey: ['dashboard'] }, current => current ? ({ ...current,
    sessions: current.sessions.filter(task => task.id !== id || task.createdAt !== createdAt) }) : current);
  const current = queryClient.getQueryData<Task>(['task', id]);
  if (current?.createdAt === createdAt) queryClient.removeQueries({ queryKey: ['task', id], exact: true });
}

export function useDashboard(limit: number) {
  const failures = useRef(0);
  const reconciled = useRef(false);
  const key = ['dashboard', limit];
  const query = useQuery({ queryKey: key, retry: false,
    queryFn: async ({ signal }) => {
      // Changing the page limit creates a new query key. Reconcile against all
      // cached views so an in-flight page cannot undo a CLI update or deletion.
      const before = latestCachedTasks();
      const atRequest = new Map(before.map(task => [task.id, { createdAt: task.createdAt, version: task.version }]));
      let incoming: Dashboard;
      try {
        incoming = await api<Dashboard>(`/api/dashboard?taskLimit=${limit}`, { signal, timeoutMs: 8000 });
        failures.current = 0;
      } catch (error) {
        if (!signal.aborted) failures.current += 1;
        throw error;
      }
      const current = latestCachedTasks();
      incoming.sessions = mergeTaskSnapshot(current, incoming.sessions || [], atRequest);
      reconcileIntents(incoming.sessions);
      return incoming;
    },
    refetchInterval: query => failures.current ? Math.min(30000, 1000 * 2 ** Math.min(5, failures.current)) : dashboardPollDelay(query.state.data?.sessions || []),
  });
  const hasSnapshot = Boolean(query.data);
  useEffect(() => {
    if (!query.data || reconciled.current) return;
    reconciled.current = true;
    const controller = new AbortController();
    void reconcilePersistedIntents(query.data.sessions, controller.signal);
    return () => controller.abort();
  }, [hasSnapshot]);
  return query;
}

export function useTask(id: string | null) {
  return useQuery({ queryKey: ['task', id], enabled: Boolean(id),
    queryFn: async ({ signal }) => {
      const incoming = await api<Task>(`/api/sessions/${encodeURIComponent(id!)}`, { signal, timeoutMs: 8000 });
      return chooseNewestTask(queryClient.getQueryData<Task>(['task', id]), incoming);
    }, refetchInterval: query => query.state.data && query.state.data.status !== 'completed' ? 2000 : false,
  });
}

export const refreshTasks = () => Promise.all([
  queryClient.invalidateQueries({ queryKey: ['dashboard'] }),
  queryClient.invalidateQueries({ queryKey: ['task'] }),
  queryClient.invalidateQueries({ queryKey: ['task-list'] }),
  queryClient.invalidateQueries({ queryKey: ['cycle-tasks'] }),
  queryClient.invalidateQueries({ queryKey: ['cycle-analysis'] }),
]);

export function useTaskList(filter: TaskFilters) {
  return useInfiniteQuery({ queryKey: ['task-list', filter], initialPageParam: '',
    queryFn: async ({ signal, pageParam }) => {
      const before = new Map(latestCachedTasks().map(task => [task.id, task.createdAt]));
      const query = new URLSearchParams({ view: filter.status, project: filter.project, tag: filter.tag,
        testType: filter.testType, origin: filter.origin, limit: '100' });
      if (pageParam) query.set('cursor', pageParam);
      const incoming = await api<Task[]>(`/api/sessions?${query}`, { signal, timeoutMs: 8000 });
      const latest = new Map(latestCachedTasks().map(task => [task.id, task]));
      return { nextCursor: incoming.length === 100 ? taskOrder.taskCursor(incoming[incoming.length - 1]) : undefined,
        tasks: incoming.flatMap(task => !latest.has(task.id) && before.get(task.id) === task.createdAt ? []
          : [chooseNewestTask(latest.get(task.id), task)]) };
    },
    getNextPageParam: page => page.nextCursor,
    refetchInterval: query => dashboardPollDelay(query.state.data?.pages.flatMap(page => page.tasks) || []),
  });
}
