export const AUTH_STORAGE_KEY = 'codex-tasks-auth-v1';

export class ApiError extends Error {
  status?: number;
  payload: unknown;
  constructor(message: string, status?: number, payload?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

type Credentials = { user: string; pass: string };
type RequestOptions = Omit<RequestInit, 'body'> & {
  body?: unknown;
  timeoutMs?: number;
  acceptedStatuses?: number[];
};

export function storedCredentials(): Credentials | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(AUTH_STORAGE_KEY) || 'null');
    return value?.user && value?.pass ? value : null;
  } catch { return null; }
}

export function saveCredentials(value: Credentials | null) {
  try {
    if (value) sessionStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(value));
    else sessionStorage.removeItem(AUTH_STORAGE_KEY);
  } catch { /* Cookie authentication still works when browser storage is denied. */ }
}

export function authHeader(value: Credentials | null = storedCredentials()) {
  return value ? `Basic ${btoa(Array.from(new TextEncoder().encode(`${value.user}:${value.pass}`), byte => String.fromCharCode(byte)).join(''))}` : '';
}

export async function probeSession(signal?: AbortSignal) {
  const authorization = authHeader();
  const response = await fetch('/api/auth/session', { signal, credentials: 'same-origin', headers: authorization ? { Authorization: authorization } : {} });
  const payload = await response.json();
  if (!response.ok) throw new ApiError(String(payload?.error || `HTTP ${response.status}`), response.status, payload);
  return { authenticated: payload?.ok === true || response.headers.get('x-codex-auth-required') !== '1',
    required: response.headers.get('x-codex-auth-required') === '1' };
}

export async function api<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs = 30000, acceptedStatuses = [], body, signal, ...init } = options;
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const headers = new Headers(init.headers);
  const authorization = authHeader();
  if (authorization && !headers.has('Authorization')) headers.set('Authorization', authorization);
  const binary = body instanceof Blob || body instanceof FormData || body instanceof ArrayBuffer;
  if (body !== undefined && !binary && typeof body !== 'string') headers.set('Content-Type', 'application/json');
  try {
    const response = await fetch(url, { ...init, headers, signal: controller.signal, credentials: 'same-origin',
      body: body === undefined ? undefined : binary || typeof body === 'string' ? body as BodyInit : JSON.stringify(body) });
    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json() : await response.text();
    if (response.status === 401) window.dispatchEvent(new CustomEvent('workbench:auth-required'));
    if (!response.ok && !acceptedStatuses.includes(response.status)) {
      throw new ApiError(typeof data === 'object' && data?.error ? String(data.error) : `HTTP ${response.status}`, response.status, data);
    }
    return data as T;
  } catch (error) {
    if (timedOut && (error as { name?: string } | null)?.name === 'AbortError') {
      const timeout = new ApiError('Request timed out; the operation may still have been accepted');
      timeout.name = 'RequestTimeoutError';
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function unknownOutcome(error: unknown) {
  const value = error as { name?: string; status?: number } | null;
  const status = Number(value?.status);
  return value?.name === 'RequestTimeoutError' || value?.name !== 'AbortError'
    && (!Number.isFinite(status) || status >= 500 && status < 600);
}
