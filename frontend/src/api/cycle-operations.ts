import { api, ApiError, unknownOutcome } from './client';
import type { Task } from './types';
import { clientKey } from './task-operations';

type CycleIdentity = { id: string; createdAt: string };
type RunIntent = { cycleId: string; createdAt: string; key: string };
const STORAGE_KEY = 'codex-cycle-run-intents-v1';

function readIntents(): RunIntent[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY) || '[]';
    if (raw.length > 64 * 1024) return [];
    const values: unknown = JSON.parse(raw);
    return Array.isArray(values) ? values.slice(-100).filter((value): value is RunIntent => value
      && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.cycleId)
      && typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt))
      && typeof value.key === 'string' && value.key.length > 0 && value.key.length <= 256) : [];
  } catch { return []; }
}

const intents = new Map(readIntents().map(value => [value.cycleId, value]));
function persist() {
  try {
    if (intents.size) sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...intents.values()]));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch { /* Memory still protects retries when browser storage is unavailable. */ }
}

export function hasPendingCycleRun(cycle: CycleIdentity) {
  return intents.get(cycle.id)?.createdAt === cycle.createdAt;
}

export async function queueReleaseCycleTask(cycle: CycleIdentity) {
  const current = intents.get(cycle.id);
  const intent = current?.createdAt === cycle.createdAt ? current
    : { cycleId: cycle.id, createdAt: cycle.createdAt, key: clientKey('release-cycle-run:') };
  intents.set(cycle.id, intent);
  if (intents.size > 100) intents.delete(intents.keys().next().value!);
  persist();
  const clear = () => {
    if (intents.get(cycle.id)?.key === intent.key) intents.delete(cycle.id);
    persist();
  };
  try {
    const task = await api<Task>(`/api/release-cycles/${encodeURIComponent(cycle.id)}/tasks`, {
      method: 'POST', headers: { 'Idempotency-Key': intent.key, 'X-Release-Cycle-Created-At': cycle.createdAt }, body: {},
    });
    clear();
    return task;
  } catch (error) {
    if (!unknownOutcome(error) && !(error instanceof ApiError && Number(error.status) >= 500)) clear();
    throw error;
  }
}
