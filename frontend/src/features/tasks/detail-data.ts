import { api } from '../../api/client';
import type { AuditEvent, Execution, TaskTab } from '../../api/types';
import type { BusinessRecord } from '../reports/presenter';

export interface DetailData {
  steps: BusinessRecord[]; reports: BusinessRecord[]; externalAttempts: Execution[]; scheduledJobs: BusinessRecord[];
  attempts: Execution[]; executions: Execution[]; events: AuditEvent[]; invocations: BusinessRecord[]; pytestSummary: BusinessRecord | null; hasOlder: boolean;
}
const empty = (): DetailData => ({ steps: [], reports: [], externalAttempts: [], scheduledJobs: [], attempts: [], executions: [], events: [], invocations: [], pytestSummary: null, hasOlder: false });

export async function loadDetail(taskId: string, tab: TaskTab, offset: number, signal: AbortSignal): Promise<DetailData> {
  const root = `/api/sessions/${encodeURIComponent(taskId)}`;
  const list = <T>(url: string) => api<T[]>(url, { signal });
  const optional = async <T>(url: string) => { const value = await api<T[] | { error: string }>(url, { signal, acceptedStatuses: [404] }); return Array.isArray(value) ? value : []; };
  const allPages = async <T extends { id?: string }>(path: string, optionalEndpoint = false): Promise<T[]> => {
    const values = new Map<string, T>();
    for (let pageOffset = 0; ; pageOffset += 500) {
      const url = `${root}/${path}${path.includes('?') ? '&' : '?'}limit=500&offset=${pageOffset}`;
      const page = await (optionalEndpoint ? optional<T>(url) : list<T>(url));
      page.forEach((value, index) => values.set(value.id || `${pageOffset + index}`, value));
      if (page.length < 500) return [...values.values()];
    }
  };
  if (tab === 'business-summary' || tab === 'business-reports') {
    const [steps, externalAttempts, scheduledJobs, reports, executions, pytestSummary] = await Promise.all([
      list<BusinessRecord>(`${root}/steps`), allPages<Execution>('external-attempts'),
      allPages<BusinessRecord>('scheduled-jobs'), allPages<BusinessRecord>('skill-reports?view=timeline', true),
      allPages<Execution>('executions'),
      api<BusinessRecord>(`${root}/pytest-summary`, { signal, acceptedStatuses: [404] }).catch(error => { if (error.name === 'AbortError') throw error; return null; }),
    ]);
    return { ...empty(), steps, externalAttempts, scheduledJobs, reports, executions, pytestSummary: pytestSummary && !('error' in pytestSummary) ? pytestSummary : null };
  }
  if (tab === 'operations') {
    const events = await list<AuditEvent>(`/api/audit?sessionId=${encodeURIComponent(taskId)}&limit=51&offset=${offset}`);
    return { ...empty(), hasOlder: events.length > 50, events: events.slice(0, 50) };
  }
  if (tab === 'agent-records') {
    const [events, invocations, executions, attempts] = await Promise.all([list<AuditEvent>(`${root}/worklogs?limit=51&offset=${offset}`),
      optional<BusinessRecord>(`${root}/skill-invocations?limit=51&offset=${offset}`), list<Execution>(`${root}/executions?limit=51&offset=${offset}`), list<Execution>(`${root}/attempts?limit=51&offset=${offset}`)]);
    return { ...empty(), hasOlder: events.length > 50 || invocations.length > 50 || executions.length > 50 || attempts.length > 50, attempts: attempts.slice(0, 50),
      events: events.slice(-50), invocations: invocations.slice(0, 50), executions: executions.slice(0, 50) };
  }
  if (tab === 'background') {
    const [running, activeJobs, attempts, jobs] = await Promise.all([
      allPages<Execution>('external-attempts?status=running'),
      allPages<BusinessRecord>('scheduled-jobs?status=pending,leased,dispatched'),
      list<Execution>(`${root}/external-attempts?status=succeeded,failed,lost,cancelled&limit=51&offset=${offset}`),
      list<BusinessRecord>(`${root}/scheduled-jobs?status=completed,failed,cancelled&limit=51&offset=${offset}`),
    ]);
    // A process may finish between the active and history reads. Its terminal
    // record wins without displaying the same execution twice.
    const merge = <T extends { id?: string }>(active: T[], history: T[]) =>
      [...new Map([...active, ...history].map((value, index) => [value.id || String(index), value])).values()];
    return { ...empty(), hasOlder: attempts.length > 50 || jobs.length > 50,
      externalAttempts: merge(running, attempts.slice(0, 50)), scheduledJobs: merge(activeJobs, jobs.slice(0, 50)) };
  }
  return empty();
}
