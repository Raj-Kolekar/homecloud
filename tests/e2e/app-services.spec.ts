// Storage, monitoring and app-service Console flows on the throwaway test stack (fake Docker, in-memory KMS + SQS, temp DB):
// parameters, secrets, KMS, queues, topics, AppConfig, API keys, VPC endpoints, stacks, env vars and the GPU size.
import { choose, test, expect, open, overflow, uid } from './helpers.ts';
import type { Page } from '@playwright/test';

const csrf = { 'x-hc-csrf': '1' };
const main = (page: Page) => page.getByRole('main');

// Every new page: renders, no JavaScript errors, nothing sticks out, no request storm while idle.
for (const view of ['buckets', 'volumes', 'logs', 'metrics', 'alarms', 'parameters', 'secrets', 'kms', 'queues', 'topics', 'appconfig', 'templates']) {
  test(`${view}: renders cleanly, no request storm`, async ({ page, api }) => {
    await open(page, view);
    await page.waitForTimeout(1500);
    expect(await overflow(page), 'elements outside the screen').toEqual([]);
    api.reset();
    await page.waitForTimeout(8000);
    expect(api.count(), `requests in 8 s idle on ${view}`).toBeLessThan(15);
    expect(api.errors.filter((e) => !/Failed to load resource/.test(e)), 'console errors').toEqual([]);
  });
}

test('parameters: a bad name is explained; a SecureString is encrypted until you decrypt it', async ({ page }) => {
  const name = `/e2e/${uid()}`;
  await open(page, 'parameters');
  await main(page).getByRole('button', { name: 'Create parameter' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create parameter' });
  await dlg.getByLabel('Name').fill('no-slash');
  await expect(dlg.getByRole('alert').first()).toContainText('Start with "/"');
  await expect(dlg.getByRole('button', { name: 'Create parameter' })).toBeDisabled();
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByRole('button', { name: 'SecureString' }).click();
  await dlg.getByLabel('Value').fill('not-a-real-token');
  await dlg.getByRole('button', { name: 'Create parameter' }).click();
  await expect(main(page).getByRole('button', { name, exact: true })).toBeVisible();
  await main(page).getByRole('button', { name, exact: true }).click();
  const view = page.getByRole('dialog', { name });
  await expect(view.getByText(/Encrypted with/)).toBeVisible();
  await view.getByRole('button', { name: /Decrypt/ }).click();
  await expect(view.getByText('not-a-real-token')).toBeVisible();
});

test('secrets: generate, show (audited), rotate', async ({ page }) => {
  const name = `e2e-${uid()}`;
  await open(page, 'secrets');
  await main(page).getByRole('button', { name: 'Create secret' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create secret' });
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByRole('button', { name: 'Create secret' }).click();
  const row = main(page).locator('tr, .grid > div').filter({ hasText: name }).first();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Show' }).click();
  const shown = page.getByRole('dialog', { name });
  await expect(shown.locator('pre')).toHaveText(/^[A-Za-z0-9._-]{24}$/);
  const first = await shown.locator('pre').innerText();
  await shown.getByRole('button', { name: 'Close' }).last().click();
  await row.getByRole('button', { name: 'Rotate' }).click();
  await page.locator('[data-hc-confirm]').getByRole('button', { name: 'Rotate' }).click();
  await expect(page.getByText(`Rotated ${name}`)).toBeVisible();
  await row.getByRole('button', { name: 'Show' }).click();
  await expect(page.getByRole('dialog', { name }).locator('pre')).not.toHaveText(first);
  const audit = (await (await page.request.get('/api/v1/audit?q=' + encodeURIComponent(name))).json()) as { action: string }[];
  expect(audit.filter((a) => a.action === 'GetSecretValue').length).toBeGreaterThanOrEqual(2);
});

test('KMS: the default key is shown and protected', async ({ page }) => {
  await page.request.post('/api/v1/secrets', { headers: csrf, data: { name: `kms-${uid()}` } }); // makes sure the default key exists
  await open(page, 'kms');
  const row = main(page).locator('tr, .grid > div').filter({ hasText: 'alias/homecloud-default' }).first();
  await expect(row).toContainText('default');
  await expect(row).toContainText('protects API keys');
});

test('queues: create, send, poll, delete the message', async ({ page }) => {
  const q = `jobs-${uid()}`;
  await open(page, 'queues');
  await main(page).getByRole('button', { name: 'Create queue' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create queue' });
  await dlg.getByRole('button', { name: 'FIFO' }).click();
  await dlg.getByLabel('Name').fill(q);
  await expect(dlg.getByRole('alert').first()).toContainText('.fifo');
  await dlg.getByRole('button', { name: `Use “${q}.fifo”` }).click();
  await dlg.getByRole('button', { name: 'Standard' }).click();
  await dlg.getByLabel('Name').fill(q);
  await dlg.getByRole('button', { name: 'Create queue' }).click();
  await main(page).getByRole('button', { name: q, exact: true }).click();
  const con = page.getByRole('dialog', { name: q });
  await con.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(/^Sent /)).toBeVisible();
  await con.getByRole('button', { name: 'Poll for messages' }).click();
  await expect(con.locator('pre').filter({ hasText: '"job": "resize"' })).toBeVisible();
  await con.getByRole('button', { name: 'Delete (done)' }).click();
  await expect(con.locator('pre').filter({ hasText: '"job": "resize"' })).toHaveCount(0);
});

test('topics: subscribe a queue, publish, delivery recorded', async ({ page }) => {
  const q = `inbox-${uid()}`;
  const t = `alerts-${uid()}`;
  await page.request.post('/api/v1/queues', { headers: csrf, data: { name: q } });
  await open(page, 'topics');
  await main(page).getByLabel('New topic').fill(t);
  await main(page).getByRole('button', { name: 'Create topic' }).click();
  const card = main(page).getByRole('group', { name: `Topic ${t}` });
  await card.getByRole('button', { name: 'Subscribe' }).click();
  const sub = page.getByRole('dialog', { name: `Subscribe to ${t}` });
  await sub.getByRole('button', { name: 'A queue' }).click();
  await choose(sub.getByLabel('Queue'), q);
  await sub.getByRole('button', { name: 'Subscribe' }).click();
  await card.getByRole('button', { name: 'Publish' }).click();
  await page.getByRole('dialog', { name: `Publish to ${t}` }).getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByText('Published')).toBeVisible();
  await expect.poll(async () => ((await (await page.request.get('/api/v1/queues')).json()) as { name: string; visible: number }[]).find((x) => x.name === q)?.visible).toBe(1);
  await expect(card.getByText(/Last deliveries \(0 failed\)/)).toBeVisible();
});

test('AppConfig: app with a flag profile, deploy all at once, then roll back', async ({ page }) => {
  const name = `shop-${uid()}`;
  await open(page, 'appconfig');
  await main(page).getByRole('button', { name: 'Create application' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create application' });
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByRole('button', { name: 'Create application' }).click();
  const card = main(page).getByRole('group', { name: `Application ${name}` });
  await card.getByRole('button', { name: 'Profile' }).click();
  const pf = page.getByRole('dialog', { name: `New profile in ${name}` });
  await pf.getByLabel('Content (JSON)').fill('{"new-checkout": {"on": true}}');
  await expect(pf.getByRole('alert').first()).toContainText('needs "enabled"');
  await pf.getByLabel('Content (JSON)').fill('{"new-checkout": {"enabled": true}}');
  await pf.getByRole('button', { name: 'Save' }).click();
  await card.getByRole('button', { name: 'All at once' }).click();
  await expect(card.getByText('v1 live')).toBeVisible();
  // v2 turns the flag off, then roll back to v1
  await card.getByRole('button', { name: 'Edit (new version)' }).click();
  const ed = page.getByRole('dialog', { name: `${name} / flags: new version` });
  await ed.getByRole('switch', { name: 'new-checkout' }).click();
  await ed.getByRole('button', { name: 'Save' }).click();
  await card.getByRole('button', { name: 'All at once' }).click();
  await expect(card.getByText('v2 live')).toBeVisible();
  await card.getByRole('button', { name: 'Roll back' }).click();
  await expect(card.getByText('rolled back to v1')).toBeVisible();
});

test('API keys: the secret is shown once, with the hc configure command; delete', async ({ page }) => {
  await open(page, 'settings');
  const label = `cli ${uid()}`;
  await main(page).getByLabel('New key name').fill(label);
  await main(page).getByRole('button', { name: 'Create key' }).click();
  await expect(main(page).getByText('Copy the secret now')).toBeVisible();
  await expect(main(page).locator('pre').filter({ hasText: 'hc configure --endpoint' })).toBeVisible();
  await main(page).getByRole('button', { name: 'I saved it' }).click();
  await expect(main(page).getByText('Copy the secret now')).toHaveCount(0);
  await main(page).getByRole('button', { name: `Delete key ${label}` }).click();
  await page.locator('[data-hc-confirm]').getByRole('button', { name: 'Delete key' }).click();
  await expect(main(page).getByText(label)).toHaveCount(0);
});

test('VPC endpoints: toggle on a VPC page', async ({ page }) => {
  const vpcs = (await (await page.request.get('/api/v1/vpcs')).json()) as { cidr: string }[];
  const used = new Set(vpcs.map((v) => v.cidr.split('.')[1]));
  let b = 120; while (used.has(String(b))) b++;
  const vpc = await (await page.request.post('/api/v1/vpcs', { headers: csrf, data: { name: `ep-${uid()}`, cidr: `10.${b}.0.0/16` } })).json() as { id: string };
  await open(page, `vpcs/${vpc.id}`);
  await expect(main(page).getByText('VPC endpoints off')).toBeVisible();
  await main(page).getByRole('switch', { name: 'VPC endpoints' }).or(main(page).getByRole('button', { name: 'VPC endpoints' })).first().click();
  await expect(main(page).getByText('VPC endpoints on')).toBeVisible();
});

test('launch form: env variable problems and the GPU size explain themselves', async ({ page }) => {
  await open(page, 'instances');
  await main(page).getByRole('button', { name: 'Launch instance' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Launch instance' });
  await expect(dlg.getByRole('button', { name: /g\.small/ })).toContainText('GPU: set up first');
  await dlg.getByRole('button', { name: /g\.small/ }).click();
  await expect(dlg.getByRole('alert').filter({ hasText: 'ansible-playbook site.yml -K --tags gpu' }).first()).toBeVisible();
  await dlg.getByRole('button', { name: /t\.micro/ }).click();
  await dlg.getByRole('button', { name: 'Add variable' }).click();
  await dlg.getByLabel('Variable value').fill('secret:db-password');
  await expect(dlg.getByRole('alert').filter({ hasText: 'Give this variable a name.' })).toBeVisible();
  await dlg.getByLabel('Variable name').fill('DB_PASSWORD');
  await expect(dlg.getByText('Filled in from Secrets Manager when the container starts.')).toBeVisible();
});

test('stacks: sample template → preview → create → delete', async ({ page }) => {
  test.setTimeout(90_000);
  const name = `demo-${uid()}`;
  // The sample uses 10.60.0.0/16: give each run its own block.
  const vpcs = (await (await page.request.get('/api/v1/vpcs')).json()) as { cidr: string }[];
  const used = new Set(vpcs.map((v) => v.cidr.split('.')[1]));
  let b = 160; while (used.has(String(b))) b++;
  await open(page, 'templates');
  await main(page).getByRole('button', { name: 'Create stack' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create stack' });
  await dlg.getByLabel('Stack name').fill(name);
  const tpl = dlg.getByLabel('Template (YAML)');
  await tpl.fill((await tpl.inputValue()).replaceAll('10.60.', `10.${b}.`));
  await expect(dlg.getByRole('button', { name: 'Create stack' })).toBeDisabled();
  // The problem line next to the button (the Summary card also mentions the step, so match the status line).
  await expect(dlg.getByRole('status').filter({ hasText: 'Press “Check and preview”' })).toBeVisible();
  await dlg.getByRole('button', { name: 'Check and preview' }).click();
  await expect(dlg.getByText('Change set: 4 changes')).toBeVisible();
  await dlg.getByRole('button', { name: 'Create stack' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(main(page).getByText('CREATE_COMPLETE').first()).toBeVisible({ timeout: 60_000 });
  await main(page).getByRole('button', { name: 'Outputs' }).click();
  await expect(main(page).getByText(`/svc/${name}-web/`)).toBeVisible();
  await main(page).getByRole('button', { name: 'Delete' }).click();
  const c = page.locator('[data-hc-confirm]');
  await c.getByRole('textbox').fill(name);
  await c.getByRole('button', { name: 'Delete stack and its resources' }).click();
  await expect(main(page).getByText(/does not exist \(any more\)/)).toBeVisible({ timeout: 60_000 });
});
