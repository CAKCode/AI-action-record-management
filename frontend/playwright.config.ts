import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

export default defineConfig({
  testDir: './e2e',
  testIgnore: ['**/real/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 30000,
  expect: { timeout: 8000 },
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:18183', headless: true, viewport: { width: 1440, height: 1000 },
    launchOptions: { executablePath: process.env.CHROMIUM_BINARY || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), args: ['--no-sandbox', '--disable-dev-shm-usage'], env: { ...process.env, TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp' } },
    screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  webServer: { command: 'node ../bin/frontend-preview.cjs', url: 'http://127.0.0.1:18183', reuseExistingServer: false,
    timeout: 60000, gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 } },
});
