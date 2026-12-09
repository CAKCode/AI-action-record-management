import type { Page, Route } from '@playwright/test';
import type { Task } from '../src/api/types';
import taskOrder from '../../public/task-order.js';

export const makeTask = (overrides: Partial<Task> = {}): Task => ({ id: 'fixture-task', name: '浏览器回归任务', status: 'waiting_review',
  createdAt: '2026-11-24T00:00:00.000Z', updatedAt: '2026-11-24T01:00:00.000Z', version: 3,
  objective: '验证迁移后的任务、报告及终端行为', project: 'cloudRecord', tags: ['smoke'], testType: 'regression', workingDir: '.', enabled: true,
  persistentSessionKey: 'single:fixture-task', runCount: 1, ...overrides });

export interface MockRequest { method: string; path: string; body: unknown; headers: Record<string, string> }

export async function mockWorkbench(page: Page, custom?: (route: Route, request: MockRequest) => Promise<boolean>) {
  const requests: MockRequest[] = [];
  const tasks = [makeTask()];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    let body: unknown = null;
    try { body = request.postDataJSON(); } catch { body = request.postData(); }
    const entry = { method: request.method(), path: url.pathname + url.search, body, headers: request.headers() };
    requests.push(entry);
    if (custom && await custom(route, entry)) return;
    const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/auth/session') { await json({ ok: true }); return; }
    if (url.pathname === '/api/dashboard') {
      await json({ sessions: tasks, stats: { currentSessions: tasks.length, activeSessions: 0, completedSessions: 0, skills: 1 },
        runtime: { ready: true, workerActive: 0, skillsMounted: 1 }, recentAudit: [], taskPage: { limit: 100, total: tasks.length, hasMore: false } }); return;
    }
    if (url.pathname === '/api/sessions' && request.method() === 'GET') {
      const values = tasks.filter(task => (!url.searchParams.get('project') || task.project === url.searchParams.get('project'))
        && (!url.searchParams.get('tag') || task.tags?.includes(url.searchParams.get('tag')!))
        && (!url.searchParams.get('testType') || task.testType === url.searchParams.get('testType'))
        && (url.searchParams.get('view') === 'history' ? task.status === 'completed' : url.searchParams.get('view') === 'current' ? task.status !== 'completed' : true));
      values.sort(taskOrder.compareTasks);
      const cursor = url.searchParams.get('cursor');
      const offset = cursor ? values.findIndex(task => task.id === JSON.parse(cursor)[4]) + 1 : Number(url.searchParams.get('offset') || 0);
      await json(values.slice(offset, offset + Number(url.searchParams.get('limit') || 100))); return;
    }
    if (url.pathname === '/api/skills') { await json([{ id: 'sample', name: '示例 Skill', category: 'General', enabled: true, origin: 'managed', description: '验证 Skill 管理', tags: ['smoke'] }]); return; }
    if (url.pathname === '/api/skills/sample') { await json({ id: 'sample', name: '示例 Skill', category: 'General', enabled: true, content: '# Sample\n', tags: ['smoke'] }); return; }
    if (url.pathname === '/api/release-cycles') { await json([]); return; }
    if (url.pathname === '/api/runtime/bridge-sessions') { await json({ summary: { total: 0, reclaimable: 0 }, tasks: [], sessions: [] }); return; }
    if (url.pathname === '/api/health') { await json({ storage: { ok: true, quickCheck: 'ok' }, state: { ok: true, violations: {} }, runtime: { storageCapacity: { ok: true } }, externalLogArchives: { ok: true } }); return; }
    if (url.pathname === '/api/audit') { await json([{ id: 'event-1', kind: 'session.fixture', message: '浏览器审计记录', ts: '2026-11-24T00:00:00.000Z' }]); return; }
    const task = tasks.find(value => `/api/sessions/${value.id}` === url.pathname);
    if (task) { await json(task); return; }
    if (request.method() === 'GET' && /^\/api\/sessions\/[^/]+$/.test(url.pathname)) { await json({ error: 'Task not found' }, 404); return; }
    if (url.pathname.endsWith('/pytest-summary')) { await json({ available: false }); return; }
    if (url.pathname.endsWith('/codex-terminal')) { await json({ running: false }); return; }
    if (url.pathname.endsWith('/feature-workflow') && request.method() === 'GET') {
      await json({ revision: 0, configuration: null, baseline: null,
        stages: ['analysis', 'test-plan', 'cases', 'delivery'].map(key => ({ key, status: 'pending' })) }); return;
    }
    if (/\/api\/sessions\/[^/]+\/(?:steps|external-attempts|scheduled-jobs|skill-reports|executions|worklogs|skill-invocations|attempts)$/.test(url.pathname)) { await json([]); return; }
    errors.push(`Unmocked API request: ${entry.method} ${entry.path}`);
    await json({ error: 'Unmocked test request' }, 501);
  });
  return { requests, tasks, errors };
}
