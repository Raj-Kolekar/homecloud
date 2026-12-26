// Flows, including regressions for bugs found by the owner:
//  - the Create subnet CIDR field was reset while typing (suggestion re-applied on every refresh)
//  - disabled buttons gave no reason; invalid fields weren't marked
import { choose, test, expect, open, overflow, uid } from './helpers.ts';
import type { Page } from '@playwright/test';

/** A /16 no existing VPC uses (the stack is shared by all tests of a run). */
async function freshBlock(page: Page): Promise<string> {
  const vpcs = (await (await page.request.get('/api/v1/vpcs')).json()) as { cidr: string }[];
  const used = new Set(vpcs.map((v) => v.cidr.split('.')[1]));
  for (let b = 50; b < 250; b++) if (!used.has(String(b))) return `10.${b}.0.0/16`;
  throw new Error('no free test block');
}

async function createVpc(page: Page, name: string, cidr: string) {
  await open(page, 'vpcs');
  await page.getByRole('button', { name: 'Create VPC' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create VPC' });
  await dlg.getByLabel('Name').fill(name);
  await dlg.getByLabel('Address block (CIDR)').fill(cidr);
  await dlg.getByRole('button', { name: 'Create VPC' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

test('Create VPC explains a bad name and offers a fix', async ({ page }) => {
  await open(page, 'vpcs');
  await page.getByRole('button', { name: 'Create VPC' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Create VPC' });
  const submit = dlg.getByRole('button', { name: 'Create VPC' });

  await dlg.getByLabel('Name').fill('Test VPC');
  await expect(dlg.getByRole('alert')).toContainText('Use dashes instead of spaces');
  await expect(dlg.getByRole('status')).toContainText('Name:');
  await expect(submit).toBeDisabled();
  await expect(dlg.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');

  await dlg.getByRole('button', { name: 'Use “test-vpc”' }).click();
  await expect(dlg.getByLabel('Name')).toHaveValue('test-vpc');
  await expect(dlg.getByRole('alert')).toHaveCount(0);

  await dlg.getByLabel('Address block (CIDR)').fill('');
  await expect(dlg.getByRole('status')).toContainText('Address block: Enter a CIDR');
  await dlg.getByLabel('Address block (CIDR)').fill('192.168.1.0/24');
  await expect(dlg.getByRole('status')).toContainText('Address block:');
  await expect(submit).toBeDisabled();
});

test('Create subnet: typing is never overwritten, overlaps are explained', async ({ page, api }) => {
  const name = `vpc-${uid()}`;
  const block = await freshBlock(page);
  const prefix = block.split('.').slice(0, 2).join('.');
  await createVpc(page, name, block);

  await page.getByRole('button', { name: 'Create subnet' }).click();
  const dlg = page.getByRole('dialog', { name: 'Create subnet' });
  const cidr = dlg.getByLabel('Address block (CIDR)');
  await expect(cidr).toHaveValue(`${prefix}.1.0/24`); // suggestion arrives once
  await cidr.fill(`${prefix}.7.0/24`);
  await page.waitForTimeout(4000); // several background refreshes happen meanwhile
  await expect(cidr).toHaveValue(`${prefix}.7.0/24`);

  await dlg.getByLabel('Name').fill('app');
  await dlg.getByRole('button', { name: 'Create subnet' }).click();
  await expect(page.getByText('app', { exact: true }).first()).toBeVisible();

  await page.getByRole('button', { name: 'Create subnet' }).click();
  const dlg2 = page.getByRole('dialog', { name: 'Create subnet' });
  await dlg2.getByLabel('Name').fill('clash');
  await dlg2.getByLabel('Address block (CIDR)').fill(`${prefix}.7.128/25`);
  await expect(dlg2.getByRole('status')).toContainText('Overlaps subnet app');
  await expect(dlg2.getByRole('button', { name: 'Create subnet' })).toBeDisabled();

  api.reset();
  await page.waitForTimeout(5000);
  expect(api.count(/next-subnet/), 'next-subnet must be fetched once per panel, not on every refresh').toBeLessThanOrEqual(1);
});

test('Security group rule form explains a bad port', async ({ page }) => {
  const name = `vpc-${uid()}`;
  const prefix = (await freshBlock(page)).split('.').slice(0, 2).join('.');
  await createVpc(page, name, `${prefix}.0.0/16`);
  await page.getByRole('button', { name: 'Create subnet' }).click();
  const dlg = page.getByRole('dialog', { name: 'Create subnet' });
  await dlg.getByLabel('Name').fill('data');
  await dlg.getByRole('button', { name: 'Create subnet' }).click();
  await expect(page.getByText('available').first()).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: /^Security groups/ }).last().click();
  await page.getByRole('button', { name: 'Create security group' }).click();
  const sg = page.getByRole('dialog', { name: 'Create security group' });
  await sg.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('db-sg').first()).toBeVisible();

  const port = page.getByLabel('Port or range');
  await port.fill('70000');
  await expect(page.getByRole('status').filter({ hasText: 'Ports go from 1 to 65535' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add rule' })).toBeDisabled();
  await port.fill('5432');
  await expect(page.getByRole('button', { name: 'Add rule' })).toBeEnabled();
  await page.getByRole('button', { name: 'Add rule' }).click();
  await expect(page.getByRole('cell', { name: '5432' })).toBeVisible();

  // The form is empty again: the rule just added must not come straight back as "This rule already exists".
  await expect(port).toHaveValue('');
  const dup = page.getByText('This rule already exists.');
  await expect(dup).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add rule' })).toBeDisabled();
  // Typed again on purpose: said once, and gone as soon as the port changes.
  await port.fill('5432');
  await expect(dup).toBeVisible();
  await port.fill('54321');
  await expect(dup).toHaveCount(0);
  await port.fill('443');
  await port.press('Enter');
  await expect(page.getByRole('cell', { name: '443', exact: true })).toBeVisible();
  await expect(port).toHaveValue('');
  // "All traffic" has no port box: the form goes back to TCP with an empty port.
  await page.getByRole('button', { name: 'All traffic' }).click();
  await page.getByRole('button', { name: 'Add rule' }).click();
  await expect(page.getByRole('cell', { name: 'ALL', exact: true })).toBeVisible();
  await expect(page.getByLabel('Protocol')).toHaveAttribute('value', 'tcp');
  await expect(dup).toHaveCount(0);
});

test('VPC page fits the screen; reachability shows only the answer for what is selected', async ({ page, api }) => {
  const name = `vpc-${uid()}`;
  await createVpc(page, name, await freshBlock(page));
  await page.getByRole('button', { name: 'Create subnet' }).click();
  const dlg = page.getByRole('dialog', { name: 'Create subnet' });
  await dlg.getByLabel('Name').fill('private');
  await dlg.getByRole('button', { name: 'Create subnet' }).click();
  await expect(page.getByText('available').first()).toBeVisible({ timeout: 15_000 });
  expect(await overflow(page), 'elements outside the screen').toEqual([]);

  await page.getByRole('button', { name: 'Create subnet' }).click();
  await dlg.getByLabel('Name').fill('data');
  await dlg.getByRole('button', { name: 'Create subnet' }).click();
  await expect(page.getByText('available')).toHaveCount(2, { timeout: 15_000 });

  await page.getByRole('button', { name: 'Reachability' }).click();
  const run = page.getByRole('button', { name: 'Run check' }), answer = page.getByRole('status').filter({ hasText: '→' });
  const to = page.locator('label').filter({ hasText: /^To/ }).getByRole('combobox');
  await run.click();
  await expect(answer).toHaveText(/→ the internet: reachable/);
  await run.click(); // the same check again replaces the answer, it doesn't pile up
  await expect(answer).toHaveCount(1);
  await choose(to, { index: 1 });
  await expect(answer, 'another target: the old answer is gone').toHaveCount(0);
  await run.click();
  await expect(answer).toHaveText(/:5432: reachable/);
  await page.getByLabel('Port', { exact: true }).fill('80');
  await expect(answer, 'another port: the old answer is gone').toHaveCount(0);
  await page.getByLabel('Port', { exact: true }).press('Enter');
  await expect(answer).toHaveText(/:80: reachable/);
  await expect(answer).toHaveCount(1);

  // The check itself fails: plain words, not "blocked" and not an exception.
  await page.route('**/api/v1/reachability', (r) => r.fulfill({ json: { ok: false, from: 'private', to: 'the internet', port: null, reachable: false, reason: 'Docker took too long to answer.', durationMs: 900, steps: [] } }));
  await choose(to, 'internet');
  await run.click();
  await expect(answer).toHaveText(/could not check/);
  await page.unroute('**/api/v1/reachability');
  await page.route('**/api/v1/reachability', (r) => r.fulfill({ status: 429, json: { error: 'Three reachability checks are already waiting. Try again in a few seconds.' } }));
  await run.click();
  await expect(page.getByText('Three reachability checks are already waiting')).toBeVisible();
  await expect(answer).toHaveText(/→ the internet: could not check/);
  expect(await overflow(page), 'elements outside the screen').toEqual([]);
  expect(api.errors.filter((e) => !/429/.test(e)), 'no errors in the browser console').toEqual([]);
});
