import { mkdirSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

/**
 * Attaching an exchange its courier called partly delivered, in a real browser (D-1073).
 *
 * The API is stubbed at the network boundary; `exchange-attach.e2e.test.ts` holds the server's half
 * on real Postgres. What this proves is the page: the partly delivered order can be chosen, the page
 * says what attaching it records, its door section is offered, the summary shows the credit spent,
 * and the request names the pieces and the credit. Screenshots go to `docs/review/D-1073/`.
 */

const API = 'http://localhost:3000';
const ORG = '11111111-1111-4111-8111-111111111111';
const ORIGINAL = '22222222-2222-4222-8222-222222222222';
const EXCHANGE = '33333333-3333-4333-8333-333333333333';
const SHOTS = '../../docs/review/D-1073';

const line = (id: string, code: string, name: string, price: string) => ({
  id,
  orderLineId: id,
  skuId: `sku-${id}`,
  skuCode: code,
  productName: name,
  qty: 1,
  unitPricePoisha: price,
  discountPoisha: '0',
  deliveredQty: 1,
  returnedQty: 0,
});

const OLD_LINES = [
  line('old-1', 'CASU-0266-L', 'Casual shirt', '59900'),
  line('old-2', 'CASU-0032-XL', 'Checked casual shirt', '79900'),
];
const NEW_LINES = [
  line('new-1', 'HAWA-0144-L', 'Hawaiian shirt, blue', '49900'),
  line('new-2', 'HAWA-0223-L', 'Hawaiian shirt, green', '49900'),
  line('new-3', 'HAWA-0221-L', 'Hawaiian shirt, red', '49900'),
];

const ORDER = {
  id: ORIGINAL,
  orderNo: 'DEM-2611-01318',
  status: 'delivered',
  channel: 'phone',
  createdAt: '2026-11-29T16:53:15.000Z',
  deliveredAt: '2026-12-02T07:35:43.000Z',
  assignedTo: null,
  createdBy: 'usr_admin',
  amounts: {
    itemsPoisha: '139800',
    discountPoisha: '0',
    deliveryChargePoisha: '13000',
    advancePaidPoisha: '0',
    codAmountPoisha: '152800',
  },
  lines: OLD_LINES,
  timeline: [],
  transitions: [],
};

const CANDIDATE = {
  id: EXCHANGE,
  orderNo: 'DEM-2612-00170',
  status: 'partially_delivered',
  createdAt: '2026-12-02T16:16:40.000Z',
  deliveredAt: '2026-12-05T10:59:48.000Z',
  itemsPoisha: '149700',
  discountPoisha: '149700',
  orderDiscountPoisha: '149700',
  deliveryChargePoisha: '13000',
  codAmountPoisha: '13000',
  notes: '2 full sleeve shirts coming back, exchange parcel',
  assignedTo: null,
  lines: NEW_LINES,
  courierOwedPoisha: '13000',
  courierSettled: false,
  refusal: null,
};

async function stubApi(page: Page, sent: unknown[]): Promise<void> {
  await page.route(`${API}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const cors = {
      'access-control-allow-origin': request.headers().origin ?? '*',
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type,x-csrf-token,x-terminal-device,x-owner-ack',
      'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: { ...cors, 'set-cookie': 'erp_csrf=test-csrf-token; Path=/; SameSite=Lax' },
        body: JSON.stringify(body),
      });

    if (path === '/v1/me') {
      return json({
        userId: 'usr_admin',
        orgId: ORG,
        roles: ['org_admin'],
        branchIds: [],
        isSuperAdmin: false,
        requestId: 'req_test',
      });
    }
    if (path === '/v1/me/orgs') {
      return json({
        orgs: [{ orgId: ORG, slug: 'demo', displayName: 'Demo', roles: ['org_admin'] }],
      });
    }
    if (path === '/v1/me/active-org') return json({ orgId: ORG, roles: ['org_admin'] });
    if (path === '/v1/team/me') {
      return json({ profile: { workTypes: [], hubLocationId: null }, presence: null });
    }
    if (path === `/v1/orders/${ORIGINAL}`) return json(ORDER);
    if (path === `/v1/orders/${ORIGINAL}/takebacks`) {
      return json({
        orderId: ORIGINAL,
        canOpen: true,
        refusal: null,
        deliveryChargePoisha: '13000',
        collectionDifferencePoisha: '0',
        buyerCreditPoisha: '0',
        lines: [],
        items: [],
      });
    }
    if (path === `/v1/orders/${ORIGINAL}/exchange-candidates`) {
      return json({ orderId: ORIGINAL, items: [CANDIDATE] });
    }
    if (path === `/v1/orders/${ORIGINAL}/exchange-attach`) {
      sent.push(request.postDataJSON());
      // Kept on the page: what is asserted is what it asked for.
      return json({ code: 'CONFLICT', title: 'Stub', status: 409, detail: 'Stubbed.' }, 409);
    }
    return json({ items: [] });
  });
}

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  // From the top: a full-page picture of a scrolled page draws the sticky header in its middle.
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

test.use({ viewport: { width: 1440, height: 1000 } });

test('attaches an exchange its courier called partly delivered (D-1073)', async ({ page }) => {
  const sent: unknown[] = [];
  await stubApi(page, sent);
  await page.goto(`/orders/${ORIGINAL}/attach-exchange`);

  // The only order that can be attached is chosen, and the page says what attaching it records.
  await expect(page.getByRole('radio', { name: /DEM-2612-00170/ })).toBeChecked();
  await expect(page.getByText(/The courier called DEM-2612-00170 partly delivered/)).toBeVisible();
  await expect(page.getByText(/DEM-2612-00170 reached the buyer/)).toBeVisible();
  await expect(page.getByTestId('attach-door')).toBeVisible();
  const submit = page.getByRole('button', { name: 'Attach as the exchange' });
  await expect(submit).toBeDisabled();

  await page.getByRole('button', { name: 'Every piece' }).click();
  const summary = page.getByTestId('attach-summary');
  // Both old shirts, Tk 1,398, all given already; Tk 99 of the discount stays a discount.
  await expect(summary).toContainText('1,398');
  await expect(summary).toContainText('99');
  await page.getByLabel('Why').first().click();
  await page.getByRole('option').first().click();
  await expect(submit).toBeEnabled();
  await shoot(page, 'a-attach-light');
  await submit.click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    exchangeOrderId: EXCHANGE,
    returnLines: [
      { orderLineId: 'old-1', qty: 1 },
      { orderLineId: 'old-2', qty: 1 },
    ],
    creditUsedPoisha: '139800',
    refundChoice: 'credit',
  });
  expect(sent[0]).not.toHaveProperty('exchangeReturnLines');

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(page.getByText(/The courier called DEM-2612-00170 partly delivered/)).toBeVisible();
  await shoot(page, 'b-attach-dark');
});
