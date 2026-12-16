// On the throwaway stack: invite → join → Read-only → disable (ADR-0011); DNS records, Auto Scaling groups and
// alarm email (ADR-0012). Every account here lives only in the test stack's temporary database.
import type { Page } from '@playwright/test';
import { totp } from '../../apps/hc-api/src/auth/crypto.ts';
import { choose, test, expect, open, uid } from './helpers.ts';

const csrf = { 'x-hc-csrf': '1' };
const main = (page: Page) => page.getByRole('main');
const confirm = (page: Page, label: string) => page.locator('[data-hc-confirm]').getByRole('button', { name: label }).click();

test('users: invite a Read-only user → they join and sign in → changes are refused → disable signs them out', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const name = `demo${uid()}`;
  const password = 'interview-day-passphrase-42';
  await open(page, 'users');
  await main(page).getByRole('button', { name: 'Invite user' }).click();
  const dlg = page.getByRole('dialog', { name: 'Invite user' });
  await dlg.getByLabel('Username').fill(name);
  await dlg.getByRole('button', { name: 'Create invite link' }).click();
  const link = (await dlg.locator('[data-invite-link]').innerText()).trim();
  expect(link).toMatch(/#\/join\/[\w-]{40,}$/);
  await dlg.getByRole('button', { name: 'Done' }).click();
  await expect(main(page).getByText(name)).toBeVisible(); // in Open invites

  // The invited person, in their own browser: no cookie of ours.
  const ctx = await browser.newContext();
  const them = await ctx.newPage();
  try {
    await them.goto(link.replace(/^https?:\/\/[^/]+/, ''));
    await expect(them.getByText(`invited you as ${name}`, { exact: false })).toBeVisible();
    await them.getByLabel('Password', { exact: true }).fill(password);
    await them.getByLabel('Password again').fill(password);
    await them.getByRole('button', { name: 'Set password and join' }).click();
    await expect(them.getByText('You\'re in')).toBeVisible();
    await them.reload(); // the same link again, freshly loaded
    await expect(them.getByText(/used, expired or revoked/)).toBeVisible(); // works once
    await them.goto('/#/overview');
    await them.getByLabel('Username').fill(name);
    await them.getByLabel('Password').fill(password);
    await them.getByLabel('Password').press('Enter');
    await expect(them.getByText('Set up your authenticator')).toBeVisible();
    const { secret } = await (await them.request.get('/api/v1/auth/totp/setup')).json();
    await them.locator('input[autocomplete="one-time-code"]').fill(totp(secret));
    await them.locator('input[autocomplete="one-time-code"]').press('Enter');
    await expect(them.getByText('Read-only access.')).toBeVisible();

    const refused = await them.request.post('/api/v1/vpcs', { headers: csrf, data: { name: 'nope', cidr: '10.99.0.0/16' } });
    expect(refused.status()).toBe(403);
    expect((await refused.json()).error).toMatch(/Read-only/);
    expect((await them.request.get('/api/v1/vpcs')).status()).toBe(200);

    // The admin kicks them out: their next request lands on the sign-in page.
    await open(page, 'users');
    await main(page).getByRole('button', { name: `Disable ${name}` }).click();
    await confirm(page, 'Disable');
    await expect(page.getByText(`${name} is disabled and signed out`)).toBeVisible();
    await them.reload();
    await expect(them.getByText('Sign in to HomeCloud')).toBeVisible();
    await main(page).getByRole('button', { name: `Delete ${name}` }).click();
    await page.locator('[data-hc-confirm] input').fill(name);
    await confirm(page, 'Delete user');
  } finally { await ctx.close(); }
});

test('dns: type first, then the name, then where it points; the record lists and deletes', async ({ page }) => {
  const label = `printer-${uid()}`;
  await open(page, 'dns');
  await main(page).getByRole('button', { name: 'Create record' }).click();
  const dlg = page.getByRole('dialog', { name: 'Create record' });
  await expect(dlg.getByText('AWS: Route 53 Alias record')).toBeVisible();
  await dlg.getByRole('button', { name: 'A', exact: true }).click();
  await dlg.getByLabel('Record name').fill(`${label}`);
  await dlg.getByLabel('IPv4 addresses').fill('192.168.1.300');
  await expect(dlg.getByText('An IPv4 address like 192.168.1.20.').first()).toBeVisible();
  await dlg.getByLabel('IPv4 addresses').fill('192.168.1.20');
  await dlg.getByRole('button', { name: 'Create record' }).click();
  await expect(page.getByText(`Created ${label}.home.internal`)).toBeVisible();
  await expect(main(page).getByText(`${label}.home.internal`)).toBeVisible();
  await main(page).getByRole('button', { name: `Delete ${label}.home.internal` }).click();
  await confirm(page, 'Delete record');
  await expect(main(page).getByText(`${label}.home.internal`)).toHaveCount(0);
});

test('auto scaling: a group for a service brings it to the minimum, shows activity, pauses', async ({ page }) => {
  test.setTimeout(90_000);
  const vpcs = (await (await page.request.get('/api/v1/vpcs')).json()) as { cidr: string }[];
  const used = new Set(vpcs.map((v) => v.cidr.split('.')[1]));
  let b = 70; while (used.has(String(b))) b++;
  const vpc = await (await page.request.post('/api/v1/vpcs', { headers: csrf, data: { name: `asg-${uid()}`, cidr: `10.${b}.0.0/16` } })).json();
  const sub = await (await page.request.post('/api/v1/subnets', { headers: csrf, data: { vpcId: vpc.id, name: 'public', cidr: `10.${b}.1.0/24`, type: 'public' } })).json();
  await expect.poll(async () => ((await (await page.request.get('/api/v1/subnets')).json()) as { id: string; state: string }[]).find((s) => s.id === sub.id)?.state, { timeout: 15_000 }).toBe('available');
  const svcName = `shop-${uid()}`;
  const svc = await (await page.request.post('/api/v1/services', { headers: csrf, data: { name: svcName, image: 'traefik/whoami:v1.10.3', size: 't.nano', subnetId: sub.id, port: 80, desiredCount: 1 } })).json();

  await open(page, 'scaling');
  await main(page).getByRole('button', { name: 'Create group' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create Auto Scaling group' });
  await choose(dlg.getByLabel('Service'), svc.id);
  await expect(dlg.getByLabel('Group name')).toHaveValue(`${svcName}-asg`);
  await dlg.getByLabel('Minimum copies').fill('2');
  await dlg.getByLabel('Maximum copies').fill('1');
  await expect(dlg.getByText('Minimum can\'t be above maximum.').first()).toBeVisible();
  await dlg.getByLabel('Maximum copies').fill('4');
  await dlg.getByRole('button', { name: 'Create group' }).click();
  await expect(page.getByText(`Created ${svcName}-asg`)).toBeVisible();
  await expect(main(page).getByText(new RegExp(`${svcName}: 1 → 2 copies \\(below the minimum of 2\\)`)).first()).toBeVisible();
  await main(page).getByRole('button', { name: 'Activity' }).last().click();
  await expect(main(page).getByText(/CreateAutoScalingGroup: .* 2–4 copies, CPU target 50 %/)).toBeVisible();
  await main(page).getByRole('button', { name: `Pause ${svcName}-asg` }).click();
  await expect(main(page).getByRole('button', { name: `Resume ${svcName}-asg` })).toBeVisible();
});

test('alarm email: addresses are checked, turned on, and a test email goes out through SES', async ({ page }) => {
  await open(page, 'settings');
  const section = main(page).locator('section, div').filter({ hasText: 'Alarm email' }).filter({ has: page.getByRole('button', { name: 'Send test email' }) }).last();
  await section.getByLabel('From (verified in SES)').fill('alerts@');
  await expect(section.getByText('An email address like you@example.com.').first()).toBeVisible();
  await section.getByLabel('From (verified in SES)').fill('alerts@example.com');
  await section.getByLabel('To (you)').fill('me@example.com');
  const on = section.getByRole('button', { name: 'Turn on' });
  if (await on.isVisible()) await on.click();
  await expect(section.getByText('on', { exact: true })).toBeVisible();
  await section.getByRole('button', { name: 'Send test email' }).click();
  await expect(page.getByText('Test email sent to me@example.com')).toBeVisible();
});

test('KMS key choice: a SecureString parameter is encrypted with the key picked in the form', async ({ page }) => {
  const alias = `team-${uid()}`;
  expect((await page.request.post('/api/v1/kms/keys', { headers: csrf, data: { alias, description: 'e2e key' } })).status()).toBe(200);
  const name = `/kms-${uid()}/token`;
  await open(page, 'parameters');
  await main(page).getByRole('button', { name: 'Create parameter' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create parameter' });
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByRole('button', { name: 'SecureString' }).click();
  await expect(dlg.getByLabel('KMS key')).toHaveAttribute('value', 'alias/homecloud-default'); // the default is preselected
  await choose(dlg.getByLabel('KMS key'), `alias/${alias}`);
  await expect(dlg.locator("span.font-mono", { hasText: new RegExp(`^alias/${alias}$`) }).first()).toBeVisible(); // in the Summary
  await dlg.getByLabel('Value').fill('not-a-real-token');
  await dlg.getByRole('button', { name: 'Create parameter' }).click();
  await expect(page.getByText(`Created ${name}`)).toBeVisible();
  const p = await (await page.request.get(`/api/v1/parameters/item?name=${encodeURIComponent(name)}`)).json();
  expect(p.kmsKey).toBe(`alias/${alias}`);
});
