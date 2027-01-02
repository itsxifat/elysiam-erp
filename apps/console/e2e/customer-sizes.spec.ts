import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

/**
 * Customers narrowed by the sizes they bought, and the file of them (D-1079), in a real browser
 * over a stubbed API. What each size matches is `customer-list.e2e.test.ts`'s, on real Postgres;
 * this is what the screen asks for and offers.
 */
const API = 'http://localhost:3000';
const ORG = '0a000000-0000-4000-8000-000000000001';
const SHOTS = path.resolve(import.meta.dirname, '../../../docs/review/customer-sizes');

const SIZES = ['32', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL'];
const CUSTOMERS = [
  ['Demo Buyer Rahima', { XL: 3, L: 1 }],
  ['Demo Buyer Karim', { M: 2 }],
  ['Demo Buyer Nadia', { XXL: 1, '3XL': 1 }],
  ['Demo Buyer Sohel', { '32': 2, L: 1 }],
  ['Demo Buyer Tania', {}],
] as const;

/** Every query the list was asked with, latest last. */
async function stubApi(page: Page, role: string): Promise<URLSearchParams[]> {
  const asked: URLSearchParams[] = [];
  await page.route(`${API}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const cors = {
      'access-control-allow-origin': request.headers().origin ?? 'http://localhost:5163',
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type,x-csrf-token',
      'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const json = (body: unknown) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { ...cors, 'set-cookie': 'erp_csrf=test-csrf-token; Path=/; SameSite=Lax' },
        body: JSON.stringify(body),
      });
    switch (url.pathname) {
      case '/v1/me':
        return json({
          userId: 'usr_demo',
          orgId: ORG,
          roles: [role],
          branchIds: [],
          isSuperAdmin: false,
          requestId: 'req_test',
        });
      case '/v1/me/orgs':
        return json({ orgs: [{ orgId: ORG, slug: 'demo', displayName: 'Demo', roles: [role] }] });
      case '/v1/me/active-org':
        return json({ orgId: ORG, roles: [role] });
      case '/v1/team/me':
        return json({ profile: { workTypes: [], hubLocationId: null }, presence: null });
      case '/v1/telephony/me':
        return json({ phone: null });
      case '/v1/customers/sizes':
        return json({ items: SIZES.map((size) => ({ code: size, label: size })) });
      case '/v1/customers': {
        asked.push(url.searchParams);
        const sizes = url.searchParams.get('sizes')?.split(',');
        const items = CUSTOMERS.filter(
          ([, bought]) => sizes === undefined || sizes.some((size) => size in bought),
        ).map(([name, bought], index) => ({
          id: `c0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
          phone: `+880198000000${String(index + 1)}`,
          name,
          birthday: null,
          anniversary: null,
          stats: {
            orders: 2,
            delivered: 1,
            returned: 0,
            cancelled: 0,
            ltvPoisha: '215000',
            firstOrderAt: '2026-11-02T06:00:00.000Z',
            lastOrderAt: '2026-12-20T06:00:00.000Z',
          },
          sizes: Object.entries(bought).map(([label, units]) => ({ label, units })),
        }));
        return json({ items, total: items.length });
      }
      default:
        return json({ items: [] });
    }
  });
  return asked;
}

const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};
const main = (page: Page) => page.getByRole('main');
const size = (page: Page, label: string) =>
  main(page)
    .getByRole('group', { name: 'Bought size' })
    .getByRole('button', { name: label, exact: true });
const exportLink = (page: Page, name: string) => main(page).getByRole('link', { name });

test.use({ viewport: { width: 1440, height: 900 }, actionTimeout: 5_000 });

test('narrows to any of the sizes pressed, and the file is asked for with the same ones', async ({
  page,
}) => {
  const asked = await stubApi(page, 'marketing');
  await page.goto('/customers');
  const count = page.getByTestId('customer-count');
  await expect(count).toHaveText('Total: 5');
  await expect(main(page).getByRole('cell', { name: 'XL (3), L (1)' })).toBeVisible();
  await shot(page, 'a-all');

  await size(page, 'M').click();
  await expect(count).toHaveText('Total: 1');
  await size(page, 'XXL').click();
  await expect(count).toHaveText('Total: 2');
  await expect(size(page, 'M')).toHaveAttribute('aria-pressed', 'true');
  await expect(main(page).getByText(/Returned and cancelled pieces do not count/)).toBeVisible();
  expect(asked.at(-1)?.get('sizes')).toBe('M,XXL');
  await shot(page, 'b-two-sizes');

  for (const [name, format] of [
    ['Export CSV', 'csv'],
    ['Export Excel', 'xlsx'],
  ] as const) {
    const href = new URL((await exportLink(page, name).getAttribute('href')) ?? '');
    expect(href.pathname).toBe('/v1/customers/export');
    expect(Object.fromEntries(href.searchParams)).toEqual({ sizes: 'M,XXL', format });
  }

  await page.getByRole('button', { name: 'Clear sizes' }).click();
  await expect(count).toHaveText('Total: 5');
  expect(new URL(page.url()).searchParams.has('sizes')).toBe(false);
});

test('keeps the sizes in the address, a number among them, on a phone too', async ({ page }) => {
  const asked = await stubApi(page, 'org_admin');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/customers');
  await size(page, '32').click();
  await expect(page.getByTestId('customer-count')).toHaveText('Total: 1');
  await page.reload();
  await expect(size(page, '32')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('customer-count')).toHaveText('Total: 1');
  expect(asked.at(-1)?.get('sizes')).toBe('32');
  const wider = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(wider).toBe(false);
  await shot(page, 'c-phone');
});

test('a sales agent filters, and is offered no file', async ({ page }) => {
  await stubApi(page, 'sales');
  await page.goto('/customers');
  await size(page, 'L').click();
  await expect(page.getByTestId('customer-count')).toHaveText('Total: 2');
  await expect(exportLink(page, 'Export CSV')).toHaveCount(0);
  await expect(exportLink(page, 'Export Excel')).toHaveCount(0);
});
