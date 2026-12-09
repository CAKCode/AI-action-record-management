import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import base from './playwright.config';
import { removeIsolatedPlatform } from '../test/fixtures/platform-e2e-files.cjs';

if (!process.env.PLATFORM_E2E_CONTEXT) {
  const root = mkdtempSync(path.join(process.platform === 'linux' ? '/tmp' : tmpdir(), 'codex-platform-e2e-'));
  process.env.PLATFORM_E2E_CONTEXT = path.join(root, 'context.json');
  process.once('exit', () => removeIsolatedPlatform(root));
}

export default defineConfig({
  ...base, testDir: './e2e/real', testIgnore: [], timeout: 60000,
  outputDir: './test-results/real',
  use: { ...base.use, baseURL: 'http://127.0.0.1:18184', actionTimeout: 10000 },
  webServer: {
    command: 'node ../test/fixtures/platform-e2e-server.cjs', url: 'http://127.0.0.1:18184/api/auth/session',
    reuseExistingServer: false, timeout: 60000, gracefulShutdown: { signal: 'SIGTERM', timeout: 15000 },
  },
});
