// Settings: password form explains every problem; a wrong current password is shown on that field; sessions listed.
import { test, expect, open } from './helpers.ts';

test('settings: password checks, wrong current password, this device listed', async ({ page }) => {
  await open(page, 'settings');
  await expect(page.getByText('this device', { exact: true })).toBeVisible();
  const submit = page.getByRole('button', { name: 'Change password' });
  await expect(submit).toBeDisabled();
  await expect(page.getByRole('status').filter({ hasText: 'Current password: Enter your current password.' })).toBeVisible();

  await page.getByLabel('Current password').fill('not-my-password');
  await page.getByLabel('New password', { exact: true }).fill('short');
  await expect(page.getByRole('alert').filter({ hasText: 'Use at least 12 characters (now 5)' })).toBeVisible();
  await page.getByLabel('New password', { exact: true }).fill('a calm sentence to remember');
  await page.getByLabel('Repeat new password').fill('a calm sentence to remembe');
  await expect(page.getByRole('alert').filter({ hasText: "Doesn't match the new password." })).toBeVisible();
  await page.getByLabel('Repeat new password').fill('a calm sentence to remember');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'that is not your current password' })).toBeVisible();

  await page.getByRole('button', { name: 'Light' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Dark' }).click();
});
