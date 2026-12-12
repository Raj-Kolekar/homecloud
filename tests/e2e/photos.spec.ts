// Phase 8.3 photos on the throwaway stack (fake Garage): upload, browser-made thumbnails, the viewer, versioning
// (replace → saved version → restore), delete → Recently deleted → restore.
import { deflateSync, crc32 } from 'node:zlib';
import type { Page } from '@playwright/test';
import { test, expect, open, uid } from './helpers.ts';

/** A real PNG of one colour (thumbnails are drawn by the browser, so it has to decode). */
function png(w: number, h: number, [r, g, b]: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3]!)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(Array(h).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}
const main = (page: Page) => page.getByRole('main');
const confirm = (page: Page, label: string) => page.locator('[data-hc-confirm]').getByRole('button', { name: label }).click();
const upload = async (page: Page, files: { name: string; buffer: Buffer }[]) => {
  await main(page).locator('input[type=file]').setInputFiles(files.map((f) => ({ ...f, mimeType: 'image/png' })));
  await expect(page.getByText(files.length === 1 ? `Uploaded ${files[0]!.name}` : `Uploaded ${files.length} files`)).toBeVisible({ timeout: 15_000 });
};

test('photos: gallery with thumbnails, viewer, versions restore, recently deleted', async ({ page, api, isMobile }) => {
  const name = `pics-${uid()}`;
  await open(page, 'buckets');
  await main(page).getByRole('button', { name: 'Create bucket' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create bucket' });
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByRole('button', { name: 'Create bucket' }).click();
  await expect(page).toHaveURL(new RegExp(`#/buckets/${name}`), { timeout: 10_000 }).catch(async () => { await open(page, `buckets/${name}`); });

  // Versioning on first, so replacing and deleting keep copies.
  await main(page).getByRole('radio', { name: 'Settings' }).or(main(page).getByRole('button', { name: 'Settings', exact: true })).first().click();
  await main(page).getByRole('switch', { name: 'Keep old versions' }).or(main(page).getByLabel('Keep old versions')).first().click();
  await expect(page.getByText('Versioning on: old copies are kept')).toBeVisible();
  await main(page).getByRole('radio', { name: 'Objects' }).or(main(page).getByRole('button', { name: 'Objects', exact: true })).first().click();

  // Upload two photos: a bucket of photos opens as a gallery, each with a thumbnail the browser made.
  await upload(page, [{ name: 'red.png', buffer: png(64, 48, [220, 40, 40]) }, { name: 'blue.png', buffer: png(48, 64, [40, 60, 220]) }]);
  const red = main(page).getByRole('button', { name: 'Open red.png' });
  await expect(red).toBeVisible();
  await expect.poll(async () => red.locator('img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0), { timeout: 15_000 }).toBe(true);

  // Viewer: open, next (arrow on a laptop, swipe on a phone, where the arrows are hidden), close.
  await main(page).getByRole('button', { name: 'Open blue.png' }).click();
  if (isMobile) {
    const { width, height } = page.viewportSize()!;
    await page.mouse.move(width * 0.75, height / 2); await page.mouse.down();
    await page.mouse.move(width * 0.25, height / 2, { steps: 5 }); await page.mouse.up();
  } else await page.getByRole('button', { name: 'Next photo' }).click();
  await expect(page.getByRole('button', { name: 'Versions of red.png' })).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).first().click();

  // Replace red.png → the old one becomes a saved version → restore it.
  await upload(page, [{ name: 'red.png', buffer: png(64, 48, [20, 200, 60]) }]);
  await main(page).getByRole('button', { name: 'Open red.png' }).click();
  await page.getByRole('button', { name: 'Versions of red.png' }).click();
  const versions = page.getByRole('dialog', { name: /Versions/ });
  await expect(versions.getByRole('button', { name: 'Restore' })).toHaveCount(1);
  await versions.getByRole('button', { name: 'Restore' }).click();
  await confirm(page, 'Restore');
  await expect(page.getByText('Version restored')).toBeVisible();
  await expect(versions.getByRole('button', { name: 'Restore' })).toHaveCount(2); // the replaced file was saved first
  await versions.getByRole('button', { name: 'Close' }).last().click();

  // Delete blue.png → Recently deleted (Settings) → Restore.
  await main(page).getByRole('button', { name: 'Open blue.png' }).click();
  await page.getByRole('button', { name: 'Delete blue.png' }).click();
  await confirm(page, 'Delete');
  await expect(page.getByText('Deleted blue.png')).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).first().click(); // the viewer moved on to red.png
  await main(page).getByRole('radio', { name: 'Settings' }).or(main(page).getByRole('button', { name: 'Settings', exact: true })).first().click();
  await expect(main(page).getByText('blue.png')).toBeVisible({ timeout: 10_000 });
  await main(page).getByRole('button', { name: 'Restore' }).first().click();
  await expect(page.getByText('Restored blue.png')).toBeVisible();
  await main(page).getByRole('radio', { name: 'Objects' }).or(main(page).getByRole('button', { name: 'Objects', exact: true })).first().click();
  await expect(main(page).getByRole('button', { name: 'Open blue.png' })).toBeVisible();
  expect(api.errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
});
