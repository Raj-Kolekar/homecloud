// Every page: renders, no JavaScript errors, nothing sticks out of the screen, and no request loops.
import { test, expect, open, overflow } from './helpers.ts';

const PAGES = ['overview', 'hardware', 'vpcs', 'subnets', 'sgs', 'instances', 'services', 'images', 'dns', 'settings', 'audit',
  // Phase 5-8 pages (added 2026-12-10)
  'volumes', 'logs', 'metrics', 'metrics/custom', 'metrics/explore', 'alarms', 'stacks', 'aws', 'backups', 'updates',
  // Phase 9 + costs (added 2026-12-12)
  'assistant', 'costs',
  // Phase 10 (added 2026-12-12)
  'users', 'scaling'];

for (const view of PAGES) {
  test(`${view}: renders cleanly`, async ({ page, api }) => {
    await open(page, view);
    await page.waitForTimeout(1500);
    expect(await overflow(page), 'elements outside the screen').toEqual([]);
    expect(api.errors.filter((e) => !/Failed to load resource/.test(e)), 'console errors').toEqual([]);
  });

  // The Phase 2 bug: a polling effect that re-ran on every response made ~70 requests per second.
  // Normal polling here is every 5-15 s plus the live stream, so 8 s idle should stay well under 15 requests.
  test(`${view}: no request storm while idle`, async ({ page, api }) => {
    await open(page, view);
    await page.waitForTimeout(1500);
    api.reset();
    await page.waitForTimeout(8000);
    expect(api.count(), `requests in 8 s idle on ${view}`).toBeLessThan(15);
  });
}
