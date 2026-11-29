import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const upstream = process.env.FRONTEND_API_ORIGIN || 'http://127.0.0.1:8092';
const viewerAssets = ['/fonts', '/vendor', '/styles.css', '/report-viewer.html', '/report-viewer.js', '/source-viewer.html', '/source-viewer.js'];

export default defineConfig({
  plugins: [react()],
  base: '/frontend/',
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
    manifest: true,
    target: ['chrome107', 'edge107', 'firefox104', 'safari16'],
  },
  server: { proxy: { ...Object.fromEntries(viewerAssets.map(asset => [asset, upstream])), '/api': { target: upstream, ws: true } } },
  test: { env: { TZ: 'UTC' }, environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], setupFiles: ['./src/test/setup.ts'], restoreMocks: true },
});
