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
  if (tab === 'business-summary') {
    const [steps, externalAttempts, scheduledJobs, reports, executions, pytestSummary] = await Promise.all([
      list<BusinessRecord>(`${root}/steps`), list<Execution>(`${root}/external-attempts?limit=500&offset=0`),
      list<BusinessRecord>(`${root}/scheduled-jobs?limit=500&offset=0`), optional<BusinessRecord>(`${root}/skill-reports?history=1&limit=500&offset=0`),
      list<Execution>(`${root}/executions?limit=500&offset=0`),
      api<BusinessRecord>(`${root}/pytest-summary`, { signal, acceptedStatuses: [404] }).catch(error => { if (error.name === 'AbortError') throw error; return null; }),
    ]);
    return { ...empty(), steps, externalAttempts, scheduledJobs, reports, executions, pytestSummary: pytestSummary && !('error' in pytestSummary) ? pytestSummary : null };
  }
  if (tab === 'business-reports') {
    const [externalAttempts, reports, steps] = await Promise.all([list<Execution>(`${root}/external-attempts?limit=500&offset=0`),
      optional<BusinessRecord>(`${root}/skill-reports?limit=500&offset=0`), list<BusinessRecord>(`${root}/steps`)]);
    return { ...empty(), externalAttempts, reports, steps };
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
    const [externalAttempts, scheduledJobs] = await Promise.all([list<Execution>(`${root}/external-attempts?limit=50&offset=0`), list<BusinessRecord>(`${root}/scheduled-jobs?limit=50&offset=0`)]);
    return { ...empty(), externalAttempts, scheduledJobs };
  }
  return empty();
}
