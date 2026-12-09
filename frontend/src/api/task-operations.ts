import { api, ApiError, unknownOutcome } from './client';
import type { Task } from './types';

export type TaskOperation = 'stop' | 'complete' | 'restore' | 'reset' | 'delete';
type Baseline = { createdAt: string; version: number | null; status: string; updatedAt: string };
type RunIntent = { taskId: string; input?: string; inputHash: string; idempotencyKey: string; baseline: Baseline };
type OperationIntent = { taskId: string; operation: TaskOperation; idempotencyKey: string; taskCreatedAt: string; taskGeneration?: string };
const RUN_KEY = 'codex-task-run-intents-v1';
const OPERATION_KEY = 'codex-task-operation-intents-v1';
const OPERATIONS = new Set<TaskOperation>(['stop', 'complete', 'restore', 'reset', 'delete']);

export function clientKey(prefix: string) {
  return `${prefix}${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`;
}

export function taskIdentityHeaders(task: Pick<Task, 'createdAt' | 'generationId'>): Record<string, string> {
  return { 'X-Task-Created-At': task.createdAt, ...(task.generationId ? { 'X-Task-Generation': task.generationId } : {}) };
}

function readStored<T>(key: string, normalize: (value: unknown) => T | null, maxBytes = 64 * 1024): T[] {
  try {
    const raw = sessionStorage.getItem(key) || '[]';
    if (raw.length > maxBytes) throw new Error('Stored intents exceed the size limit');
    const values = JSON.parse(raw);
    return Array.isArray(values) ? values.slice(-100).map(normalize).filter((value): value is T => value !== null) : [];
  } catch { try { sessionStorage.removeItem(key); } catch { /* Storage is optional. */ } return []; }
}
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const validKey = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 256;
const validBaselineText = (value: unknown) => typeof value === 'string' && value.length <= 128;

export function normalizeRunIntent(raw: unknown): RunIntent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as RunIntent;
  const snapshot = value.baseline;
  if (!validId(value.taskId) || !validKey(value.idempotencyKey) || typeof value.inputHash !== 'string' || (value.inputHash !== '' && !/^[a-f0-9]{64}$/.test(value.inputHash))
    || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const version = snapshot.version === null ? null : Number(snapshot.version);
  if (version !== null && (!Number.isSafeInteger(version) || version < 0)) return null;
  if (![snapshot.createdAt, snapshot.status, snapshot.updatedAt].every(validBaselineText)) return null;
  return { taskId: value.taskId, inputHash: value.inputHash, idempotencyKey: value.idempotencyKey,
    baseline: { createdAt: snapshot.createdAt, status: snapshot.status, updatedAt: snapshot.updatedAt, version } };
}

export function normalizeOperationIntent(raw: unknown): OperationIntent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as OperationIntent;
  if (!validId(value.taskId) || !validKey(value.idempotencyKey) || !OPERATIONS.has(value.operation)
    || !validBaselineText(value.taskCreatedAt) || value.taskGeneration !== undefined && !validBaselineText(value.taskGeneration)) return null;
  return { taskId: value.taskId, operation: value.operation, idempotencyKey: value.idempotencyKey, taskCreatedAt: value.taskCreatedAt,
    ...(value.taskGeneration ? { taskGeneration: value.taskGeneration } : {}) };
}
const runs = new Map(readStored(RUN_KEY, normalizeRunIntent, 128 * 1024).map(value => [value.taskId, value]));
const operations = new Map(readStored(OPERATION_KEY, normalizeOperationIntent)
  .map(value => [`${value.operation}:${value.taskId}`, value]));

function persist() {
  try {
    const runValues = [...runs.values()].slice(-100).map(normalizeRunIntent).filter(Boolean);
    if (runValues.length) sessionStorage.setItem(RUN_KEY, JSON.stringify(runValues)); else sessionStorage.removeItem(RUN_KEY);
    if (operations.size) sessionStorage.setItem(OPERATION_KEY, JSON.stringify([...operations.values()].slice(-100)));
    else sessionStorage.removeItem(OPERATION_KEY);
  } catch { /* A denied browser storage must not prevent normal operations. */ }
}

const baseline = (task: Task): Baseline => ({ createdAt: String(task.createdAt || ''), version: Number.isFinite(Number(task.version)) ? Number(task.version) : null,
  status: task.status, updatedAt: String(task.updatedAt || '') });

export async function queueTaskRun(task: Task, input = '') {
  let hash = '';
  if (globalThis.crypto?.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
      hash = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
    } catch { /* The server can verify the input against the persisted key. */ }
  }
  const current = runs.get(task.id);
  // Without WebCrypto, replay the stored key and let the server verify input
  // equality. A conflicting prompt is rejected without enqueuing more work.
  const sameInput = current && (current.input !== undefined ? current.input === input : !current.inputHash || Boolean(hash) && current.inputHash === hash);
  const intent = sameInput && current.baseline.createdAt === task.createdAt ? { ...current, input }
    : { taskId: task.id, input, inputHash: hash, idempotencyKey: clientKey('web-run-'), baseline: baseline(task) };
  runs.set(task.id, intent);
  if (runs.size > 100) runs.delete(runs.keys().next().value!);
  persist();
  try {
    const result = await api<Task>(`/api/sessions/${encodeURIComponent(task.id)}/run`, {
      method: 'POST', headers: taskIdentityHeaders(task), body: { input, idempotencyKey: intent.idempotencyKey },
    });
    if (runs.get(task.id)?.idempotencyKey === intent.idempotencyKey) runs.delete(task.id);
    persist();
    return result;
  } catch (error) {
    if (!unknownOutcome(error) && runs.get(task.id)?.idempotencyKey === intent.idempotencyKey) { runs.delete(task.id); persist(); }
    throw error;
  }
}

export function operationSucceeded(intent: OperationIntent, task: Task | null) {
  if (task && task.createdAt !== intent.taskCreatedAt) return intent.operation === 'delete';
  if (intent.operation === 'delete') return !task;
  if (!task) return false;
  if (intent.operation === 'complete') return task.status === 'completed';
  if (intent.operation === 'restore') return task.status === 'waiting_input';
  if (intent.operation === 'reset') return task.status === 'idle' && !task.persistentSessionKey;
  return ['stopped', 'stopping'].includes(task.status);
}

export async function requestTaskOperation(task: Task, operation: TaskOperation) {
  const key = `${operation}:${task.id}`;
  const current = operations.get(key);
  const intent: OperationIntent = current?.taskCreatedAt === task.createdAt ? current
    : { taskId: task.id, operation, taskCreatedAt: task.createdAt, taskGeneration: task.generationId, idempotencyKey: clientKey(`web-${operation}-`) };
  operations.set(key, intent);
  if (operations.size > 100) operations.delete(operations.keys().next().value!);
  persist();
  const clear = () => { if (operations.get(key)?.idempotencyKey === intent.idempotencyKey) operations.delete(key); persist(); };
  try {
    const headers = { 'Idempotency-Key': intent.idempotencyKey, ...taskIdentityHeaders(task), ...(operation === 'delete' ? { Prefer: 'respond-async' } : {}) };
    const result = await api<Task & { ok?: boolean; accepted?: boolean; deleted?: boolean; task?: Task }>(`/api/sessions/${encodeURIComponent(task.id)}${operation === 'delete' ? '' : `/${operation}`}`, {
      method: operation === 'delete' ? 'DELETE' : 'POST',
      headers,
    });
    if (operation === 'delete' && result.accepted && !result.deleted) {
      return result;
    }
    if (operation === 'stop' && result.ok !== true) throw new ApiError('Stop is not applicable to this task', 409);
    clear();
    return result;
  } catch (error) {
    if (!unknownOutcome(error)) { clear(); throw error; }
    try {
      const observed = await api<Task | { error: string }>(`/api/sessions/${encodeURIComponent(task.id)}`, { acceptedStatuses: [404], timeoutMs: 8000 });
      if (operationSucceeded(intent, 'id' in observed ? observed : null)) { clear(); return null; }
    } catch { /* Preserve the original intent until the outcome can be verified. */ }
    throw error;
  }
}

export function hasPendingTaskDeletions() {
  return [...operations.values()].some(intent => intent.operation === 'delete');
}

interface DeletionUpdate {
  taskId: string; taskCreatedAt: string; idempotencyKey: string;
  deleted: boolean; failed?: boolean; error?: string; task?: Task;
}

export async function pollTaskDeletions(signal: AbortSignal): Promise<DeletionUpdate[]> {
  const pending = [...operations.entries()].filter(([, intent]) => intent.operation === 'delete');
  const updates: DeletionUpdate[] = [];
  const worker = async () => {
    while (pending.length && !signal.aborted) {
      const [key, intent] = pending.shift()!;
      try {
        const progress = await api<{ deleted: boolean; failed?: boolean; error?: string; task?: Task }>(
          `/api/sessions/${encodeURIComponent(intent.taskId)}/deletion`, {
            signal, timeoutMs: 8000, headers: { 'Idempotency-Key': intent.idempotencyKey,
              ...taskIdentityHeaders({ createdAt: intent.taskCreatedAt, generationId: intent.taskGeneration }) },
          });
        if (operations.get(key)?.idempotencyKey !== intent.idempotencyKey) continue;
        updates.push({ ...progress, taskId: intent.taskId, taskCreatedAt: intent.taskCreatedAt, idempotencyKey: intent.idempotencyKey });
        if (progress.deleted || progress.failed) operations.delete(key);
      } catch {
        // A request can arrive before DELETE has been accepted, or lose its
        // response. Preserve its identity and resume observation on reconnect.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
  persist();
  return updates;
}

export function reconcileIntents(tasks: Task[]) {
  for (const task of tasks) {
    const intent = runs.get(task.id);
    // Polling cannot attribute a revision or status change to this request.
    // Preserve its key until an acknowledged replay or a new Task generation.
    if (intent && task.createdAt !== intent.baseline.createdAt) runs.delete(task.id);
    for (const [key, operation] of operations) if (operation.taskId === task.id && operationSucceeded(operation, task)) operations.delete(key);
  }
  persist();
}

// A paged dashboard cannot prove that a deleted or older task no longer exists.
export async function reconcilePersistedIntents(tasks: Task[], signal: AbortSignal) {
  reconcileIntents(tasks);
  const visible = new Set(tasks.map(task => task.id));
  const pending = [...operations.entries()].filter(([, intent]) => !visible.has(intent.taskId));
  const worker = async () => {
    while (pending.length && !signal.aborted) {
      const [key, intent] = pending.shift()!;
      try {
        const observed = await api<Task | { error: string }>(`/api/sessions/${encodeURIComponent(intent.taskId)}`, { signal, acceptedStatuses: [404], timeoutMs: 8000 });
        if (operationSucceeded(intent, 'id' in observed ? observed : null)
          && operations.get(key)?.idempotencyKey === intent.idempotencyKey) operations.delete(key);
      } catch { /* An unavailable server provides no evidence that an operation finished. */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
  persist();
}
