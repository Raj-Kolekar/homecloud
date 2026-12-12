// Console regression suite (npm run e2e). Starts its own throwaway stack: tests/e2e/server.ts (real hc-api, fake Docker,
// temp DB) + the Vite dev server. Never touches the real HomeCloud on this laptop.
// On this PC it uses the installed Microsoft Edge (no browser download); CI uses Playwright's Chromium.
import { defineConfig, devices } from '@playwright/test';

// Ports can be moved (E2E_API_PORT / E2E_WEB_PORT) when another copy of the test stack is already running.
const API_PORT = Number(process.env.E2E_API_PORT ?? 3102), WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5199);
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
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
      command: `npm run dev -w @homecloud/console -- --port ${WEB_PORT} --strictPort --host 127.0.0.1`,
      url: WEB, reuseExistingServer: false, timeout: 60_000, env: { HC_API: API }, stdout: 'ignore', stderr: 'pipe',
    },
  ],
});
