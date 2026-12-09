export type TaskStatus = 'idle' | 'queued' | 'running' | 'recovering' | 'stopping' | 'waiting_scheduled'
  | 'waiting_review' | 'waiting_input' | 'interrupted' | 'stopped' | 'failed' | 'completed';

export interface RunProgress {
  available: boolean;
  status?: string;
  total?: number;
  totalKnown?: boolean;
  completed?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  percent?: number;
  [key: string]: unknown;
}

export interface Task {
  id: string;
  name: string;
  status: TaskStatus;
  createdAt: string;
  generationId?: string;
  version: number;
  updatedAt?: string;
  objective?: string;
  notes?: string;
  summary?: string;
  project?: string;
  tags?: string[];
  testType?: 'feature' | 'regression';
  taskOrigin?: string;
  releaseCycleId?: string;
  releaseCycleName?: string;
  releaseKey?: string;
  workingDir?: string;
  workspaceMode?: 'shared' | 'session-clone';
  sourceMode?: string;
  sourceCommit?: string;
  persistentSessionKey?: string;
  bridgeSessionKey?: string;
  sessionRoot?: string;
  enabled?: boolean;
  autoResume?: boolean;
  maxRetries?: number;
  runCount?: number;
  recoveryCount?: number;
  currentPid?: number;
  currentProcessGroupId?: number;
  activeExternalAttempts?: number;
  activeScheduledJobs?: number;
  nextScheduledAt?: string;
  lastFinishedAt?: string;
  archivedAt?: string;
  scheduledFor?: string;
  archiveState?: string;
  executionMode?: string;
  interactiveCli?: Record<string, unknown> | null;
  deletion?: { state: 'preparing' | 'recovering' | 'failed'; error?: string; startedAt?: string } | null;
  testProgress?: {
    rounds?: { id: string; key: string; kind: string; number: number; progress: RunProgress }[];
    runs?: { initial?: RunProgress; rerun1?: RunProgress };
    liveProgress?: { status?: string; code?: string; pendingReports?: number };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type TaskPatch = Partial<Task> & Pick<Task, 'id' | 'createdAt' | 'version'>;

export interface AuditEvent {
  id?: string;
  kind: string;
  message: string;
  ts: string;
  level?: string;
  actor?: string;
  requestId?: string;
  sessionId?: string;
  scope?: string;
  turnId?: string;
  payload?: Record<string, unknown> | null;
}

export interface Dashboard {
  taskCatalog?: { projects: string[]; tags: string[]; businesses: { project: string; current: number; waiting: number; failed: number; active: number; cycles: number }[];
    releaseCycles?: { id: string; project: string; name: string; releaseKey: string; current: number; feature: number; regression: number; latestTaskAt: string }[] };
  sessions: Task[];
  stats: Record<string, number>;
  runtime: { ready?: boolean; degradedReasons?: unknown[]; [key: string]: unknown };
  recentAudit: AuditEvent[];
  apiRequests?: { active?: number; maxConcurrency?: number };
  logStreams?: { active?: number; maxConcurrency?: number };
  taskPage?: { limit: number; total: number; hasMore: boolean };
  [key: string]: unknown;
}

export interface Skill {
  id: string;
  name: string;
  description?: string;
  category?: string;
  tags?: string[];
  enabled: boolean;
  origin?: string;
  readOnly?: boolean;
  content?: string;
  version?: number;
  fileCount?: number;
  [key: string]: unknown;
}

export interface ReleaseCycle {
  id: string;
  name: string;
  releaseKey: string;
  project?: string;
  status: string;
  taskCount?: number;
  taskTemplate?: Record<string, unknown>;
  series?: Record<string, unknown>;
  deletion?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Execution {
  id: string;
  status: string;
  label?: string;
  pid?: number;
  processGroupId?: number;
  command?: string;
  skills?: { skillId: string; version?: number; contentHash?: string }[];
  [key: string]: unknown;
}

export type TaskTab = 'business-summary' | 'business-reports' | 'task-terminal' | 'agent-records' | 'background' | 'operations';
