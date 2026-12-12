import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { enrolSecondFactor, signIn, stack, user } from './stack/helpers.js';

test('open a historical partial, call the buyer, and book only the delivery charge', async ({
  page,
}) => {
  const directory = path.resolve(import.meta.dirname, '../../../docs/review/M58');
  mkdirSync(directory, { recursive: true });
  await signIn(page, user('reviewadmin').email);
  await enrolSecondFactor(page);
  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
  await page.goto('/settings/order-workflow');
  await page.getByRole('button', { name: 'Open reviews for parcels already reported' }).click();
  await expect(page.getByRole('status').filter({ hasText: /opened, .*skipped/ })).toBeVisible();
  await page.goto('/orders/reviews');
  await page.getByRole('link', { name: stack().reviewOrder.orderNo }).click();
  await page.getByRole('button', { name: 'Take', exact: true }).click();
  await expect(page.getByText('You are reviewing this order')).toBeVisible();
  await page.getByRole('button', { name: 'Log call' }).click();
  await expect(page.locator('p').filter({ hasText: /^Reached/ })).toBeVisible();
  await page.getByRole('radio', { name: 'Returned everything, paid the delivery charge' }).check();
  await page.getByLabel('Delivery charge paid', { exact: true }).fill('40');
  await page
    .getByRole('combobox', { name: 'Return reason', exact: true })
    .selectOption('customer_refused');
  const save = page.getByRole('button', { name: 'Save review' });
  await expect(save).toBeEnabled();
  await page.screenshot({ path: path.join(directory, 'a-paid-return.png'), fullPage: true });
  await save.click();
  await expect(page.getByRole('heading', { name: 'What was recorded' })).toBeVisible();
  await page.reload();
  const recorded = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'What was recorded' }) });
  await expect(recorded).toContainText('Returned everything, paid the delivery charge');
  await expect(recorded).toContainText('40');
  await page.screenshot({ path: path.join(directory, 'b-recorded.png'), fullPage: true });
});
