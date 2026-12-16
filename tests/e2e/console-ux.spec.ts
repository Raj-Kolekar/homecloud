// 2026-12-10 owner feedback: custom dashboards, chart tooltip with every series (pin), logs that open like CloudWatch,
// Maximize as a centered window, AWS-style boxes (move, content floor), Summary on create forms, light-mode buttons.
import { choose, test, expect, open, uid } from './helpers.ts';

test('custom dashboards: create from a template, add / edit / remove a widget, rename, delete', async ({ page }) => {
  const name = `Shop ${uid()}`;
  await open(page, 'metrics/custom');
  await page.getByRole('button', { name: 'Create dashboard' }).first().click();
  const create = page.getByRole('dialog', { name: 'Create dashboard' });
  await expect(create.getByRole('button', { name: 'Create dashboard' }).first()).toBeDisabled();
  await create.getByLabel('Name').fill(name);
  await create.getByText('Containers', { exact: true }).click();
  await create.getByRole('button', { name: 'Create dashboard' }).first().click();

  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.locator('[data-panel-id^="dash:"]')).toHaveCount(2);

  await page.getByRole('button', { name: 'Add widget' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add widget' });
  await add.getByRole('button', { name: 'My own query' }).click();
  await expect(add.getByRole('button', { name: 'Add widget' }).first()).toBeDisabled();
  await add.getByLabel('Query').fill('max(hc_host_cpu_percent)');
  await add.getByLabel('Title').fill('Shop CPU');
  await add.getByRole('button', { name: 'Add widget' }).first().click();
  await expect(page.locator('[data-panel-id^="dash:"]')).toHaveCount(3);

  await page.getByRole('button', { name: 'Edit Shop CPU' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit Shop CPU' });
  await edit.getByLabel('Title').fill('Shop CPU busy');
  await edit.getByRole('button', { name: 'Save widget' }).first().click();
  await expect(edit).toHaveCount(0);
  await expect(page.locator('[data-panel-id^="dash:"]').getByText('Shop CPU busy', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Remove Shop CPU busy' }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.locator('[data-panel-id^="dash:"]')).toHaveCount(2);

  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill(`${name} prod`);
  await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).first().click();
  await expect(page.getByRole('heading', { name: `${name} prod` })).toBeVisible();

  await page.getByRole('button', { name: 'Delete' }).click();
  await page.locator('[data-hc-confirm] input').fill(`${name} prod`);
  await page.locator('[data-hc-confirm]').getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(/#\/metrics\/custom$/);
  await expect(page.getByText(`${name} prod`)).toHaveCount(0);
});

test('chart tooltip lists every series and can be pinned', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hover tooltips are a mouse feature');
  await open(page, 'metrics/explore');
  await choose(page.getByRole('combobox').first(), { label: 'Container CPU' });
  const chart = page.locator('.cursor-crosshair').last();
  await expect(chart).toBeVisible();
  const box = (await chart.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  const tip = page.locator('[data-chart-tip]');
  await expect(tip).toBeVisible();
  await expect(tip.locator('.truncate')).toHaveCount(14);
  await expect(tip).not.toContainText('more');
  await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await page.mouse.move(5, 5);
  await expect(tip).toContainText('pinned');
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
});

test('logs: a line opens to the full event, JSON pretty-printed', async ({ page }) => {
  await open(page, 'logs');
  const row = page.locator('button[aria-expanded]').filter({ hasText: 'req-1' }).first();
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await row.click();
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('pre').filter({ hasText: '"reqId": "req-1"' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
  await row.click();
  await expect(page.locator('pre').filter({ hasText: '"reqId": "req-1"' })).toHaveCount(0);
});

test('maximize opens a centered window, Esc closes it', async ({ page, isMobile }) => {
  await open(page, 'metrics');
  await page.getByRole('button', { name: 'Maximize Laptop CPU' }).click();
  const dlg = page.getByRole('dialog', { name: 'Laptop CPU' });
  await expect(dlg).toBeVisible();
  const b = (await dlg.boundingBox())!;
  const vw = page.viewportSize()!.width;
  if (!isMobile) expect(b.width, 'narrower than the screen').toBeLessThan(vw);
  expect(Math.abs(b.x - (vw - b.x - b.width)), 'centered').toBeLessThan(4);
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
});

test('boxes: move with the grip (keyboard), resize never hides content, Reset clears both', async ({ page, isMobile }) => {
  test.skip(isMobile, 'one column on phones');
  await open(page, 'hardware');
  await page.getByRole('button', { name: 'Move CPU' }).focus();
  await page.keyboard.press('ArrowRight');
  const order = await page.evaluate(() => JSON.parse(localStorage.getItem('hc-panel-order:hardware:tiles') ?? '[]') as string[]);
  expect(order.slice(0, 2)).toEqual(['hardware:RAM', 'hardware:CPU']);

  const grip = page.getByRole('button', { name: 'Resize CPU' });
  await grip.focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press('Shift+ArrowUp');
  const body = page.locator('[data-panel-id="hardware:CPU"] .pb-3');
  const fits = await body.evaluate((e) => e.scrollHeight <= e.clientHeight + 1);
  expect(fits, 'content still fits').toBe(true);

  await page.getByRole('button', { name: 'Reset to default layout' }).click();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('hardware:')))).toEqual([]);
});

test('create forms show a Summary next to the main button; light-mode primary text is white', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the Summary sits in the page on phones');
  await open(page, 'vpcs');
  await page.getByRole('button', { name: 'Create VPC' }).first().click();
  const aside = page.getByRole('complementary', { name: 'Summary' });
  await expect(aside).toBeVisible();
  await expect(aside.getByRole('button', { name: 'Create VPC' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).first().click();

  await page.evaluate(() => { localStorage.setItem('hc-theme', 'light'); document.documentElement.dataset.theme = 'light'; });
  const color = await page.getByRole('button', { name: 'Create VPC' }).first().evaluate((e) => getComputedStyle(e).color);
  expect(color).toBe('rgb(255, 255, 255)');
  await page.evaluate(() => { localStorage.removeItem('hc-theme'); });
});

test('copy buttons say Copied; Check again shows it is working and when it checked', async ({ page, context, isMobile }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  await open(page, 'logs');
  await page.locator('button[aria-expanded]').filter({ hasText: 'req-1' }).first().click();
  const copy = page.getByRole('button', { name: 'Copy', exact: true });
  await copy.click();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(page.getByText('Log line copied')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeVisible({ timeout: 4000 });

  test.skip(isMobile, 'same AWS page on phones');
  await open(page, 'aws');
  const check = page.getByRole('button', { name: /Check again|Checking/ });
  await check.click();
  await expect(page.getByText(/^checked \d/)).toBeVisible();
});
