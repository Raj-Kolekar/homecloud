// Phase 3 flows: launch/stop/start/terminate an instance, create + scale + deploy + roll back a service,
// and a launch over the workload limit explained before you press the button.
import { test, expect, open, overflow, uid } from './helpers.ts';
import type { Page } from '@playwright/test';

const csrf = { 'x-hc-csrf': '1' };

/** A VPC with a public and a private subnet, ready to use (made through the API). */
async function network(page: Page) {
  const vpcs = (await (await page.request.get('/api/v1/vpcs')).json()) as { cidr: string }[];
  const used = new Set(vpcs.map((v) => v.cidr.split('.')[1]));
  let b = 50; while (used.has(String(b))) b++;
  const vpc = await (await page.request.post('/api/v1/vpcs', { headers: csrf, data: { name: `c-${uid()}`, cidr: `10.${b}.0.0/16` } })).json();
  const pub = await (await page.request.post('/api/v1/subnets', { headers: csrf, data: { vpcId: vpc.id, name: 'public', cidr: `10.${b}.1.0/24`, type: 'public' } })).json();
  const priv = await (await page.request.post('/api/v1/subnets', { headers: csrf, data: { vpcId: vpc.id, name: 'private', cidr: `10.${b}.2.0/24`, type: 'private' } })).json();
  await expect.poll(async () => ((await (await page.request.get('/api/v1/subnets')).json()) as { id: string; state: string }[])
    .filter((s) => s.id === pub.id || s.id === priv.id).every((s) => s.state === 'available'), { timeout: 15_000 }).toBe(true);
  return { vpc, pub, priv };
}

test('instance: launch with a fixable name, stop, start, terminate', async ({ page }) => {
  await network(page);
  await open(page, 'instances');
  await page.getByRole('main').getByRole('button', { name: 'Launch instance' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Launch instance' });
  const name = `web ${uid()}`;
  await dlg.getByLabel('Name').fill(name);
  await expect(dlg.getByRole('alert')).toContainText('Use dashes instead of spaces');
  await expect(dlg.getByRole('button', { name: 'Launch', exact: true })).toBeDisabled();
  await dlg.getByRole('button', { name: /^Use “/ }).click();
  const fixed = name.replace(' ', '-');
  await dlg.getByRole('button', { name: /nginx/ }).first().click();
  await dlg.getByRole('button', { name: /t\.micro/ }).click();
  await dlg.getByRole('button', { name: 'Launch', exact: true }).click();

  await expect(page.getByRole('heading', { name: fixed })).toBeVisible();
  await expect(page.getByText('running', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByText('stopped', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByText('running', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await page.getByRole('main').getByRole('button', { name: 'Logs' }).click();
  await expect(page.getByText(/log line from/)).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Events' }).click();
  await expect(page.getByText('RunInstance')).toBeVisible();

  await page.getByRole('button', { name: 'Terminate' }).click();
  const confirm = page.getByRole('dialog').filter({ hasText: `Terminate ${fixed}?` });
  await confirm.getByRole('textbox').fill(fixed);
  await confirm.getByRole('button', { name: 'Terminate' }).click();
  await expect(page.getByText('terminated', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  expect(await overflow(page)).toEqual([]);
});

test('service: create, scale 1 → 3, deploy a new image, roll back', async ({ page }) => {
  test.setTimeout(180_000);
  await network(page);
  const name = `svc-${uid()}`;
  await open(page, 'services');
  await page.getByRole('main').getByRole('button', { name: 'Create service' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create service' });
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByRole('button', { name: 'Create service' }).click();

  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByText('1 of 1 copy healthy · revision 1')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('link', { name: new RegExp(`/svc/${name}/`) })).toBeVisible();

  await page.getByLabel('Copies wanted').fill('3');
  await page.getByRole('button', { name: 'Scale to 3' }).click();
  await expect(page.getByText('3 of 3 copies healthy · revision 1')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'Deploy & roll back' }).click();
  await page.getByRole('main').getByRole('button', { name: /nginx/ }).first().click();
  await page.getByRole('button', { name: 'Deploy revision 2' }).click();
  await expect(page.getByText(/revision 2/).first()).toBeVisible();
  await expect(page.getByText('3 of 3 copies healthy · revision 2')).toBeVisible({ timeout: 60_000 }); // ~8 ticks + drains; slower when the laptop is busy
  await page.getByRole('button', { name: 'Roll back to revision 1' }).click();
  await expect(page.getByText('3 of 3 copies healthy · revision 3')).toBeVisible({ timeout: 60_000 });
  expect(await overflow(page)).toEqual([]);

  // clean up so later tests have room
  await page.getByRole('button', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog').filter({ hasText: `Delete service ${name}?` });
  await confirm.getByRole('textbox').fill(name);
  await confirm.getByRole('button', { name: 'Delete service' }).click();
  await expect(page.getByRole('heading', { name: 'Services' })).toBeVisible();
});

test('quota: a size that would pass the workload limit is marked and explained before launch', async ({ page }) => {
  const { priv } = await network(page);
  const q = await (await page.request.get('/api/v1/quota')).json();
  // fill the limit with t.medium (1 GB) instances until less than 1 GB is free
  const made: string[] = [];
  for (let free = q.free.memBytes; free >= 1024 ** 3; free -= 1024 ** 3) {
    const r = await (await page.request.post('/api/v1/instances', { headers: csrf, data: { name: `fill-${uid()}`, image: 'busybox:1.37', size: 't.medium', subnetId: priv.id } })).json();
    made.push(r.id);
  }
  await open(page, 'instances');
  await page.getByRole('main').getByRole('button', { name: 'Launch instance' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Launch instance' });
  await dlg.getByLabel('Name').fill(`big-${uid()}`);
  const medium = dlg.getByRole('button', { name: /t\.medium/ });
  await expect(medium).toContainText("won't fit");
  await medium.click();
  await expect(dlg.getByRole('status')).toContainText('Size: Not enough memory: this needs 1 GB');
  await expect(dlg.getByRole('button', { name: 'Launch', exact: true })).toBeDisabled();

  // the server says the same if asked directly
  const res = await page.request.post('/api/v1/instances', { headers: csrf, data: { name: `big-${uid()}`, image: 'busybox:1.37', size: 't.medium', subnetId: priv.id } });
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toMatch(/^Not enough memory: this needs 1 GB/);
  for (const id of made) await page.request.delete(`/api/v1/instances/${id}`, { headers: csrf });
});
