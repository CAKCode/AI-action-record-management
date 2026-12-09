import { test as base, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import type { Task } from '../../src/api/types';

interface Platform {
  root: string; workspace: string; backendNode: string; environment: Record<string, string>;
  seed: <T = unknown>(source: string) => Promise<T>;
  createTask: (id: string, values?: Record<string, unknown>) => Promise<Task>;
  login: (page: Page) => Promise<void>;
}

export const test = base.extend<{ platform: Platform }>({
  platform: async ({}, use) => {
    const context = JSON.parse(readFileSync(process.env.PLATFORM_E2E_CONTEXT!, 'utf8'));
    expect(path.basename(context.root)).toMatch(/^codex-platform-e2e-/);
    for (const key of ['CODEX_DESK_DATA_DIR', 'CODEX_DESK_RUNTIME_DIR', 'CODEX_TASK_SESSIONS_DIR', 'SOURCE_CODEX_HOME',
      'CODEX_SOURCE_HOME', 'WORKSPACE_CODEX_SKILLS_DIR', 'BRIDGE_RUNTIME_ROOT', 'BRIDGE_CHATFILE_ROOT']) {
      const relative = path.relative(context.root, context.environment[key]);
      expect(relative && !relative.startsWith('..') && !path.isAbsolute(relative), `${key} must stay inside the isolated E2E root`).toBe(true);
    }
    const repository = path.resolve(import.meta.dirname, '../../..');
    const seed = async <T,>(source: string): Promise<T> => {
      const script = `const fs=require('fs'),path=require('path');const store=require('./src/store');const {getDatabase,closeDatabase}=require('./src/database');
        (async()=>{try{const value=await(async()=>{${source}})();process.stdout.write(JSON.stringify(value??null));}finally{closeDatabase()}})().catch(error=>{console.error(error.stack);process.exitCode=1});`;
      const { stdout } = await promisify(execFile)(context.backendNode, ['-e', script], { cwd: repository,
        env: context.environment, timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    };
    await use({ ...context, seed,
      async createTask(id, values = {}) {
        return seed<Task>(`return store.saveSession(${JSON.stringify(id)},${JSON.stringify({ name: id, objective: 'E2E local execution', workingDir: context.workspace, maxRetries: 0, ...values })});`);
      },
      async login(page) {
        const authorization = 'Basic ' + Buffer.from(`${context.environment.CODEX_DESK_AUTH_USER}:${context.environment.CODEX_DESK_AUTH_PASSWORD}`).toString('base64');
        const response = await page.request.post('/api/auth/session', { headers: { Authorization: authorization } });
        expect(response.status()).toBe(200);
        await page.goto('/');
        await expect(page.locator('.app-shell')).toBeVisible();
      },
    });
  },
});
export { expect };
