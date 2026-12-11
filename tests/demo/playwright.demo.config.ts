// The recorded product walkthrough (LinkedIn demo): npx playwright test -c tests/demo/playwright.demo.config.ts
// Same throwaway stack as tests/e2e (fake Docker/AWS/Garage/metrics, temp DB), in demo mode (HC_DEMO=1: friendly
// names, a host that moves). Never touches the real HomeCloud. The video lands in test-results/demo-*/video.webm.
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const API = 'http://127.0.0.1:3102';
const WEB = 'http://127.0.0.1:5199';

export default defineConfig({
  testDir: '.',
  timeout: 12 * 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [['list']],
  outputDir: `${ROOT}test-results/demo`,
  use: {
    baseURL: WEB,
    channel: 'msedge',
    viewport: { width: 1440, height: 810 },
    colorScheme: 'dark',
    video: { mode: 'on', size: { width: 1440, height: 810 } },
  },
  webServer: [
    { command: 'node tests/e2e/server.ts', cwd: ROOT, url: `${API}/healthz`, reuseExistingServer: false, timeout: 30_000, env: { HC_DEMO: '1', HC_MEMINFO_TEXT: 'MemTotal: 4718592 kB\nMemAvailable: 2306867 kB\n' }, stdout: 'ignore', stderr: 'pipe' },
    {
      command: 'npm run dev -w @homecloud/console -- --port 5199 --strictPort --host 127.0.0.1',
      cwd: ROOT, url: WEB, reuseExistingServer: false, timeout: 60_000, env: { HC_API: API }, stdout: 'ignore', stderr: 'pipe',
    },
  ],
});
