import type { Task, RunProgress } from '../../api/types';

export const ACTIVE_STATUSES = new Set(['queued', 'running', 'recovering', 'stopping', 'waiting_scheduled']);
export const REVIEW_STATUSES = new Set(['waiting_review', 'waiting_input']);
export const isActiveTask = (task?: Task | null) => Boolean(task && ACTIVE_STATUSES.has(task.status));
export const isReviewTask = (task: Task) => REVIEW_STATUSES.has(task.status);
export const needsRecovery = (task: Task) => ['failed', 'interrupted', 'stopped'].includes(task.status) || task.recoveryState === 'recoverable';
export const statusKey = (task: Task) => task.enabled === false && !isActiveTask(task) ? 'disabled'
  : task.recoveryState === 'recoverable' && task.status !== 'running' ? 'recoverable' : task.status || 'idle';

export function chooseNewestTask(current: Task | undefined, incoming: Task): Task {
  if (!current) return incoming;
  if (current.createdAt && incoming.createdAt && current.createdAt !== incoming.createdAt) {
    return current.createdAt > incoming.createdAt ? current : incoming;
  }
  return Number(current.version || 0) > Number(incoming.version || 0) ? current : incoming;
}

export function mergeTaskSnapshot(current: Task[], incoming: Task[], atRequest: Map<string, Pick<Task, 'createdAt' | 'version'>>) {
  const latest = new Map(current.map(task => [task.id, task]));
  const received = new Set(incoming.map(task => task.id));
  const merged = incoming.flatMap(task => {
    if (!latest.has(task.id) && atRequest.get(task.id)?.createdAt === task.createdAt) return [];
    return [chooseNewestTask(latest.get(task.id), task)];
  });
  for (const task of current) {
    const previous = atRequest.get(task.id);
    if (!received.has(task.id) && (!previous || previous.createdAt !== task.createdAt || previous.version !== task.version)) merged.push(task);
  }
  return merged;
}

export interface TaskFilters {
  status: 'current' | 'running' | 'history';
  project: string;
  tag: string;
  testType: string;
  origin: string;
}

function taskVersionTuple(task: Task) {
  const tagged = task.tags?.find(tag => /^version:\d+\.\d+\.\d+/i.test(tag));
  for (const value of [tagged, task.releaseKey, task.releaseCycleName, task.name, task.id]) {
    const match = String(value || '').match(/(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)(?=$|[^\d])/i);
    if (match) return match.slice(1).map(Number);
  }
  return null;
}

export function sortTasks(tasks: Task[]) {
  return [...tasks].sort((left, right) => {
    const created = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    if (created) return created;
    const leftVersion = taskVersionTuple(left), rightVersion = taskVersionTuple(right);
    if (leftVersion && rightVersion) {
      for (let index = 0; index < 3; index++) if (leftVersion[index] !== rightVersion[index]) return rightVersion[index] - leftVersion[index];
    } else if (leftVersion || rightVersion) return leftVersion ? -1 : 1;
    return left.id.localeCompare(right.id);
  });
}

export function filterTasks(tasks: Task[], filter: TaskFilters) {
  return sortTasks(tasks.filter(task => {
    if (filter.status === 'history' && task.status !== 'completed') return false;
    if (filter.status === 'running' && !isActiveTask(task)) return false;
    if (filter.status === 'current' && task.status === 'completed') return false;
    return (!filter.project || (task.project || 'cloudRecord') === filter.project)
      && (!filter.tag || task.tags?.includes(filter.tag))
      && (!filter.testType || (task.testType || 'regression') === filter.testType)
      && (!filter.origin || (task.taskOrigin || 'standalone') === filter.origin);
  }));
}

export function progressView(progress?: RunProgress) {
  if (!progress?.available) return { kind: 'unavailable' as const };
  const total = Math.max(0, Number(progress.total || 0));
  const completed = Math.min(total, Math.max(0, Number(progress.completed || 0)));
  if (progress.totalKnown === false) return { kind: 'total-unknown' as const, completed: Math.max(0, Number(progress.completed || 0)) };
  if (progress.complete === false) return { kind: 'incomplete' as const, completed, total };
  if (progress.resultKnown === false || progress.status === 'unknown') return { kind: 'result-unknown' as const, total };
  return { kind: 'known' as const, completed, total,
    percent: Math.min(100, Math.max(0, Number(progress.percent || (total ? Math.round(completed / total * 100) : 0)))),
    passed: Number(progress.passed || 0), failed: Number(progress.failed || 0), skipped: Number(progress.skipped || 0) };
}

export function dashboardPollDelay(tasks: Task[]) {
  if (tasks.some(task => isActiveTask(task) || Number(task.activeExternalAttempts || 0) > 0)) return 2000;
  if (tasks.some(task => Number(task.activeScheduledJobs || 0) > 0)) return 10000;
  return tasks.some(task => [task.testProgress?.runs?.initial, task.testProgress?.runs?.rerun1]
    .some(run => run?.available && !['completed', 'unavailable'].includes(run.status || ''))) ? 5000 : 10000;
}

export function slugify(value: string) {
  return value.normalize('NFKD').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 64) || `task-${Date.now().toString(36)}`;
}
