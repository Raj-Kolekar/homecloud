// Console regression suite (npm run e2e). Starts its own throwaway stack: tests/e2e/server.ts (real hc-api, fake Docker,
// temp DB) + the Vite dev server. Never touches the real HomeCloud on this laptop.
// On this PC it uses the installed Microsoft Edge (no browser download); CI uses Playwright's Chromium.
import { defineConfig, devices } from '@playwright/test';

const API = 'http://127.0.0.1:3102';
const WEB = 'http://127.0.0.1:5199';
const CI = !!process.env.CI;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 45_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  workers: 1,
  retries: CI ? 1 : 0,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: WEB,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...(CI ? {} : { channel: 'msedge' }),
  },
  projects: [
    { name: 'laptop', use: { viewport: { width: 1366, height: 768 } } },
    { name: 'phone', use: { ...devices['Pixel 7'], ...(CI ? {} : { channel: 'msedge' }) } },
  ],
  webServer: [
    { command: 'node tests/e2e/server.ts', url: `${API}/healthz`, reuseExistingServer: false, timeout: 30_000, stdout: 'ignore', stderr: 'pipe' },
    {
      command: 'npm run dev -w @homecloud/console -- --port 5199 --strictPort --host 127.0.0.1',
      url: WEB, reuseExistingServer: false, timeout: 60_000, env: { HC_API: API }, stdout: 'ignore', stderr: 'pipe',
    },
  ],
});
