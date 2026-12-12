import { mkdirSync } from 'node:fs';
import path from 'node:path';

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import { enrolSecondFactor, signIn, stack, user } from './stack/helpers.js';

/**
 * M59's screens against the real stack. An agent, after the buyer called, opens a customer
 * return on a delivered order and spends the buyer's credit on a pending one. Then the agent
 * opens an exchange: the new parcel is its own order, booked by hand in the courier's panel
 * (D-1053), and a consignment ID the courier does not know is refused. An admin sees the
 * booking setting. Nothing here is offered to the buyer.
 *
 * The provisioned orders are the returns agent's own, so no go-ahead dialog stands between
 * the agent and them.
 */

const REVIEW_DIR = path.resolve(import.meta.dirname, '../../../docs/review/M59');

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(REVIEW_DIR, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(REVIEW_DIR, `${name}.png`), fullPage: true });
}

async function noBlockingViolations(page: Page, label: string): Promise<void> {
  // Motion is at most 200 ms (§24): a button just enabled is checked in its settled colours.
  await page.waitForTimeout(300);
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const blocking = result.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => ({
      page: label,
      id: violation.id,
      help: violation.help,
      nodes: violation.nodes.map((node) => node.target.join(' ')),
    }));
  expect(blocking).toEqual([]);
}

/** `a-<name>.png` in the light theme, `b-<name>.png` in the dark, each checked with axe. */
async function bothThemes(page: Page, name: string): Promise<void> {
  await noBlockingViolations(page, `${name} (light)`);
  await shot(page, `a-${name}`);
  await page.evaluate(() => localStorage.setItem('erp-theme', 'dark'));
  await page.reload();
  await page.waitForLoadState('networkidle');
  await noBlockingViolations(page, `${name} (dark)`);
  await shot(page, `b-${name}`);
  await page.evaluate(() => localStorage.setItem('erp-theme', 'light'));
  await page.reload();
  await page.waitForLoadState('networkidle');
}

/**
 * A form in both themes: a reload empties it, so it is filled again after each one. Ends in the
 * light theme with the form filled, ready to submit.
 */
async function formInBothThemes(page: Page, name: string, fill: () => Promise<void>) {
  for (const [theme, prefix] of [
    ['dark', 'b'],
    ['light', 'a'],
  ] as const) {
    await page.evaluate((value) => localStorage.setItem('erp-theme', value), theme);
    await page.reload();
    await page.waitForLoadState('networkidle');
    await fill();
    await noBlockingViolations(page, `${name} (${theme})`);
    await shot(page, `${prefix}-${name}`);
  }
}

async function chooseReason(page: Page, label: string): Promise<void> {
  // The kit's Select (D-443): its listbox is drawn in a portal.
  await page.getByRole('combobox', { name: 'Why the buyer is returning them' }).click();
  await page.getByRole('option', { name: label }).click();
}

test('a customer return, and the buyer’s credit spent on a later order', async ({ page }) => {
  await signIn(page, user('returns').email);
  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();

  // The returns card on the delivered order, then the return itself.
  await page.goto(`/orders/${stack().returnOrder.id}`);
  const card = page.getByTestId('takebacks-panel');
  await expect(
    card.getByText('Nothing has come back from the buyer since delivery.'),
  ).toBeVisible();
  await card.getByRole('link', { name: 'New customer return' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Customer return' })).toBeVisible();
  await formInBothThemes(page, 'customer-return', async () => {
    await page
      .getByRole('button', { name: /^One more: / })
      .first()
      .click();
    await chooseReason(page, 'Size or fit');
    await page.getByRole('radio', { name: 'The buyer sends it' }).click();
    await page.getByRole('radio', { name: 'Credit for a later order' }).click();
  });
  await page.getByRole('button', { name: 'Open the return' }).click();

  // Back on the order: the return waits for its pieces.
  await expect(page).toHaveURL(new RegExp(`/orders/${stack().returnOrder.id}$`));
  await expect(card.getByText('Waiting for the pieces')).toBeVisible();
  await expect(card.getByText('The buyer sends it')).toBeVisible();
  await shot(page, 'a-return-opened');

  // The buyer's Tk 500 of credit on their pending order: the rider collects that much less.
  await page.goto(`/orders/${stack().creditOrder.id}`);
  const credit = page.getByTestId('order-credit-panel');
  await expect(credit).toBeVisible();
  await expect(credit.getByLabel('Amount (Tk)')).toHaveValue('500.00');
  await credit.getByRole('button', { name: 'Use credit' }).click();
  await expect(credit.getByRole('button', { name: 'Take it off' })).toBeVisible();
  await expect(credit.getByRole('button', { name: 'Use credit' })).toHaveCount(0);
  await bothThemes(page, 'credit-used');
});

test('an exchange: its own order, booked by hand in the courier’s panel', async ({ page }) => {
  const original = stack().exchangeOrder;
  await signIn(page, user('returns').email);
  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();

  await page.goto(`/orders/${original.id}`);
  await page.getByTestId('takebacks-panel').getByRole('link', { name: 'New exchange' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Exchange' })).toBeVisible();

  // One of the two pieces back, and the buyer's other size going out at its shelf price. The
  // credit is what the buyer paid for the piece; the rider collects what it does not cover.
  const summary = page.getByTestId('exchange-summary');
  await formInBothThemes(page, 'exchange', async () => {
    await page
      .getByRole('button', { name: /^One more: / })
      .first()
      .click();
    await page.getByRole('searchbox', { name: 'Find a product' }).fill(stack().productName);
    await page
      .getByRole('button', { name: new RegExp(`^Add ${stack().productName} `) })
      .last()
      .click();
    await expect(page.getByRole('status').filter({ hasText: /^Added / })).toBeVisible();
    await chooseReason(page, 'Size or fit');
    await page.getByRole('radio', { name: 'Credit for a later order' }).click();
    await expect(summary).toContainText('Credit for the pieces back');
    await expect(summary).toContainText('The rider collects');
  });
  await page.getByRole('button', { name: 'Open the exchange' }).click();

  // The exchange order: marked, linked to the original, waiting to be booked.
  await expect(page).not.toHaveURL(new RegExp(`/orders/${original.id}`));
  await expect(page.getByTestId('exchange-links')).toContainText(`Exchange of ${original.orderNo}`);
  const parcel = page.locator('section[aria-labelledby="order-parcel-heading"]');

  // The brand books on confirmation (D-901), and the exchange order is confirmed as it opens.
  // The courier's API has no exchange: the details to copy into its panel instead, with no
  // retry offered and no failure shown.
  const box = page.getByTestId('exchange-booking');
  await expect(box.getByText('Book this exchange in the courier’s panel')).toBeVisible();
  await expect(box).toContainText(`Exchange: collect the old pieces of ${original.orderNo}.`);
  await expect(parcel.getByRole('button', { name: /Book/ })).toHaveCount(0);
  await expect(parcel.getByText('To book in the courier’s panel')).toBeVisible();
  await expect(parcel.getByText('Booking failed')).toHaveCount(0);
  await bothThemes(page, 'exchange-booking');

  // A consignment ID the courier does not have is refused, and nothing is linked.
  await parcel.getByLabel('Consignment ID from the courier').fill('FK-NOSUCH01');
  await parcel.getByRole('button', { name: 'Save consignment ID' }).click();
  await expect(parcel.getByRole('alert')).toContainText('has no parcel FK-NOSUCH01');
  await expect(box).toBeVisible();
  await shot(page, 'a-unknown-consignment');

  // The original: the exchange waits for its parcel, and the two orders point at each other.
  const exchangeId = new URL(page.url()).pathname.split('/').pop() ?? '';
  await page.goto(`/orders/${original.id}`);
  const exchangedBy = page
    .getByTestId('exchange-links')
    .getByRole('link', { name: /^Exchanged by / });
  await expect(exchangedBy).toHaveAttribute('href', new RegExp(`/orders/${exchangeId}$`));
  const card = page.getByTestId('takebacks-panel');
  await expect(card.getByText(/^Waiting for exchange parcel /)).toBeVisible();
  await bothThemes(page, 'exchange-original');
});

test('an admin chooses how exchanges are booked', async ({ page }) => {
  await signIn(page, user('returnsadmin').email);
  await enrolSecondFactor(page);
  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
  await page.goto('/settings/order-workflow');
  const setting = page.getByRole('combobox', { name: 'Book an exchange' });
  await expect(setting).toBeVisible();
  await expect(setting).toContainText('By hand, in the courier’s panel');
  await shot(page, 'a-workflow-setting');
});
