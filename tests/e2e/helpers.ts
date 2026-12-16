// Shared test helpers: signed-in page, request counting (catches polling loops), and an overflow check.
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect, type Locator, type Page } from '@playwright/test';

const TOKEN_FILE = process.env.E2E_TOKEN_FILE ?? join(tmpdir(), 'homecloud-e2e-session.txt');

export interface Api { count: (pattern?: RegExp) => number; reset: () => void; errors: string[] }

/** `page` is signed in; `api` counts /api requests and collects console errors. */
export const test = base.extend<{ api: Api }>({
  page: async ({ page, context }, use) => {
    await context.addCookies([{ name: 'hc_session', value: readFileSync(TOKEN_FILE, 'utf8').trim(), domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }]);
    await use(page);
  },
  api: async ({ page }, use) => {
    let urls: string[] = [];
    const errors: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/api/')) urls.push(r.url()); });
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await use({ count: (p) => urls.filter((u) => !p || p.test(u)).length, reset: () => { urls = []; }, errors });
  },
});
export { expect };

export async function open(page: Page, view: string) {
  await page.goto(`/#/${view}`);
  await expect(page.locator('main')).toBeVisible();
  await page.waitForLoadState('networkidle').catch(() => {});
}

/** Elements sticking out on the right (outside deliberately scrollable areas). */
export async function overflow(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('header *, main *, aside *')]
    .filter((e) => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('.overflow-x-auto'))
    .slice(0, 5).map((e) => `${e.tagName.toLowerCase()}.${String((e as HTMLElement).className).slice(0, 60)}`));
}

/** Picks from a HomeCloud dropdown (components/select.tsx), by value, by visible text or by position. */
export async function choose(field: Locator, what: string | { label: string } | { index: number }) {
  await field.click();
  const options = field.page().getByRole('option');
  await (typeof what === 'string' ? field.page().locator(`[role=option][data-value="${what}"]`) : 'label' in what ? options.filter({ hasText: what.label }).first() : options.nth(what.index)).click();
}

export const uid = () => Math.random().toString(36).slice(2, 7);
