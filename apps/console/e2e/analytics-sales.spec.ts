import { mkdirSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

/**
 * Sales beside delivered revenue, in a real browser (D-1032).
 *
 * The API is stubbed at the network boundary; `analytics.e2e.test.ts` holds the server's half on
 * real Postgres (what counts as a sale, a cancellation wiping it, the edited and exchanged
 * orders). What this proves is the screens: the analytics page leads with today's sales and the
 * period's, then sales by staff and by day (newest first), and the overview's Sales card carries
 * today's figure, in light and dark. Screenshots go to `docs/review/daily-sales/`.
 */

const API = 'http://localhost:3000';
const ORG = '11111111-1111-4111-8111-111111111111';
const SHOTS = '../../docs/review/daily-sales';

const STAFF = [
  { userId: 'usr_nusrat', name: 'Nusrat Jahan', share: 5n },
  { userId: 'usr_karim', name: 'Karim Uddin', share: 3n },
  { userId: 'usr_tania', name: 'Tania Akter', share: 2n },
] as const;

/** Today in Dhaka, as the console computes it. */
function dhakaToday(): string {
  return new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
}

function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (
    let at = new Date(`${from}T00:00:00Z`);
    at <= new Date(`${to}T00:00:00Z`);
    at.setUTCDate(at.getUTCDate() + 1)
  ) {
    out.push(at.toISOString().slice(0, 10));
  }
  return out;
}

/** A day's figures, fixed by its date so every load and both themes agree. */
function dayFigures(date: string) {
  const n = BigInt(Number(date.slice(8, 10)));
  const salesOrders = Number(18n + ((n * 7n) % 13n));
  const salesPoisha = BigInt(salesOrders) * (165_000n + ((n * 3_100n) % 40_000n));
  const ordersDelivered = Number(9n + ((n * 5n) % 11n));
  const deliveredRevenuePoisha = BigInt(ordersDelivered) * (158_000n + ((n * 2_300n) % 30_000n));
  return { salesOrders, salesPoisha, ordersDelivered, deliveredRevenuePoisha };
}

function dashboard(from: string, to: string) {
  const today = dhakaToday();
  const period = days(from, to);
  const series = period.map((date) => {
    const day = dayFigures(date);
    return {
      date,
      ordersConfirmed: day.salesOrders + 2,
      ordersDelivered: day.ordersDelivered,
      deliveredRevenuePoisha: day.deliveredRevenuePoisha.toString(),
      salesOrders: day.salesOrders,
      salesPoisha: day.salesPoisha.toString(),
      spendPoisha: '1500000',
    };
  });
  const sum = (pick: (point: (typeof series)[number]) => bigint) =>
    series.reduce((total, point) => total + pick(point), 0n);
  const salesPoisha = sum((point) => BigInt(point.salesPoisha));
  const salesOrders = Number(sum((point) => BigInt(point.salesOrders)));
  const revenue = sum((point) => BigInt(point.deliveredRevenuePoisha));
  const delivered = Number(sum((point) => BigInt(point.ordersDelivered)));
  const shares = STAFF.reduce((total, person) => total + person.share, 0n);
  const todays = dayFigures(today);
  return {
    from,
    to,
    coverage: { days: period.length, computedDays: period.length, computedAt: null },
    totals: {
      ordersPlaced: salesOrders + 40,
      ordersConfirmed: salesOrders + 2 * period.length,
      ordersDelivered: delivered,
      ordersReturned: Math.round(delivered / 9),
      ordersCancelled: 2 * period.length,
      deliveredRevenuePoisha: revenue.toString(),
      grossProfitPoisha: ((revenue * 38n) / 100n).toString(),
      returnRateBps: '1100',
      salesOrders,
      salesPoisha: salesPoisha.toString(),
      spendPoisha: (1_500_000n * BigInt(period.length)).toString(),
      pickupCount: 120,
      aovPoisha: (revenue / BigInt(Math.max(delivered, 1))).toString(),
      deliverySuccessBps: '8420',
      cpoPoisha: '45000',
      cpdoPoisha: '81000',
      roasBps: '52000',
      pickupMeanSeconds: 95,
    },
    today: {
      date: today,
      salesOrders: todays.salesOrders,
      salesPoisha: todays.salesPoisha.toString(),
    },
    series,
    byChannel: [],
    byBranch: [],
    byCampaign: [],
    agents: STAFF.map((person) => ({
      userId: person.userId,
      name: person.name,
      employeeCode: null,
      ordersConfirmed: Math.round((salesOrders * Number(person.share)) / Number(shares)),
      ordersDelivered: Math.round((delivered * Number(person.share)) / Number(shares)),
      deliveredRevenuePoisha: ((revenue * person.share) / shares).toString(),
      salesOrders: Math.round((salesOrders * Number(person.share)) / Number(shares)),
      salesPoisha: ((salesPoisha * person.share) / shares).toString(),
      pickupCount: 40,
      pickupMeanSeconds: 80 + Number(person.share) * 10,
    })),
    topSkus: [],
    cashPoisha: '48250000',
    cashAsOf: today,
    stockValuePoisha: '912000000',
  };
}

async function stubApi(page: Page): Promise<void> {
  await page.route(`${API}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const cors = {
      'access-control-allow-origin': request.headers().origin ?? '*',
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type,x-csrf-token,x-terminal-device',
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
        userId: 'usr_test',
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
    if (path === '/v1/analytics/dashboard') {
      return json(dashboard(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? ''));
    }
    if (path === '/v1/analytics/insights') {
      return json({ month: url.searchParams.get('month'), items: [] });
    }
    if (path === '/v1/analytics/narrative') {
      return json({ enabled: false, month: url.searchParams.get('month') });
    }
    if (path === '/v1/approvals') return json({ rows: [], nextCursor: null });
    return json({ items: [] });
  });
}

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((running) => running.effect?.getComputedTiming().iterations !== Infinity)
        .map((running) => running.finished.catch(() => undefined)),
    ),
  );
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

test.use({ viewport: { width: 1440, height: 1000 } });

test.describe('sales beside delivered revenue (D-1032)', () => {
  test('the analytics page leads with today’s sales, then by staff and by day', async ({
    page,
  }) => {
    await stubApi(page);
    await page.goto('/analytics');

    const today = dhakaToday();
    const todays = dayFigures(today);
    await expect(page.getByText('Sales today', { exact: true })).toBeVisible();
    await expect(
      page.getByText(`${String(todays.salesOrders)} orders confirmed today`),
    ).toBeVisible();
    await expect(page.getByText('Delivered revenue', { exact: true }).first()).toBeVisible();

    const staff = page.getByRole('region', { name: 'Sales by staff' });
    await expect(staff.getByRole('row').nth(1)).toContainText('Nusrat Jahan');
    await expect(staff.getByRole('columnheader', { name: 'Orders sold' })).toBeVisible();

    const byDay = page.getByRole('region', { name: 'Sales by day' });
    // The newest day first.
    await expect(byDay.locator('tbody tr').first().locator('time')).toHaveAttribute(
      'datetime',
      today,
    );
    await expect(byDay.locator('tbody tr').first()).toContainText(String(todays.salesOrders));
    await expect(page.getByRole('img', { name: 'Delivered revenue by day' })).toBeVisible();
    await shoot(page, 'a-analytics-light');

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await expect(page.getByText('Sales today', { exact: true })).toBeVisible();
    await expect(byDay.locator('tbody tr').first()).toBeVisible();
    await expect(page.getByRole('img', { name: 'Delivered revenue by day' })).toBeVisible();
    await shoot(page, 'b-analytics-dark');
  });

  test('the overview’s Sales card carries today’s figure', async ({ page }) => {
    await stubApi(page);
    await page.goto('/');
    const todays = dayFigures(dhakaToday());
    await expect(page.getByText('Sales', { exact: true }).first()).toBeVisible();
    await expect(
      page.getByText(`${String(todays.salesOrders)} orders confirmed today`),
    ).toBeVisible();
    await expect(page.getByRole('img', { name: 'Delivered revenue by day' })).toBeVisible();
    await shoot(page, 'c-overview-light');
  });
});
