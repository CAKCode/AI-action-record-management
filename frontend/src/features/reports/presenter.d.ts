import type { Task, AuditEvent, Execution } from '../../api/types';

export type BusinessRecord = Record<string, unknown>;
export function createReportPresenter(context: { locale: string; taskId: string; translate: (key: string) => string; executions?: Execution[] }): {
  taskTerminalList(attempts: Execution[], externalAttempts: Execution[]): string;
  businessSummaryTimeline(task: Task, reports: BusinessRecord[], externalAttempts: Execution[], scheduledJobs: BusinessRecord[], executions: Execution[], steps: BusinessRecord[], pytestSummary?: BusinessRecord | null): string;
  businessSummaryPage(task: Task, reports: BusinessRecord[], externalAttempts: Execution[], scheduledJobs: BusinessRecord[], executions: Execution[], steps: BusinessRecord[], pytestSummary?: BusinessRecord | null): string;
  businessTimelinePage(task: Task, reports: BusinessRecord[], externalAttempts: Execution[], scheduledJobs: BusinessRecord[], executions: Execution[], steps: BusinessRecord[], pytestSummary?: BusinessRecord | null): string;
  businessReportPage(reports: BusinessRecord[], externalAttempts: Execution[], steps: BusinessRecord[]): string;
  agentRecordsList(events: AuditEvent[], executions: Execution[], invocations: BusinessRecord[]): string;
  backgroundTrackingList(externalAttempts: Execution[], scheduledJobs: BusinessRecord[]): string;
};
