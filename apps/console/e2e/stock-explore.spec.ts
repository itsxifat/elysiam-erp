import { mkdirSync } from 'node:fs';
import path from 'node:path';

import {
  exploreStock,
  type StockDimension,
  type StockExploreSort,
  type StockFigures,
  type StockPlace,
  type StockSplit,
  type StockState,
  type StockVariant,
} from '@elysium/domain';
import { expect, test, type Page } from '@playwright/test';

/**
 * The detailed stock view in a real browser (D-1076). The API is a stub, but its answers are the
 * real rule's (`exploreStock`) over a small made-up brand, so every press here does what it does
 * on the server; the queries behind it are `stock-explore.e2e.test.ts`'s.
 */
const API = 'http://localhost:3000';
const ORG = '0a000000-0000-4000-8000-000000000001';
const SHOTS = path.resolve(import.meta.dirname, '../../../docs/review/calls-stock');

const uuid = (kind: string, n: number) =>
  `${kind}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cat = (n: number) => uuid('ca', n);
const HUB = uuid('10', 1);
const SHOP = uuid('10', 2);
const TRANSIT = uuid('10', 3);
const SIZE = uuid('a1', 1);
const WAIST = uuid('a1', 2);

const CATEGORIES = [
  { id: cat(1), parentId: null, name: 'Men', depth: 0 },
  { id: cat(2), parentId: cat(1), name: 'Shirts', depth: 1 },
  { id: cat(3), parentId: cat(2), name: 'Half shirts', depth: 2 },
  { id: cat(4), parentId: cat(2), name: 'Full shirts', depth: 2 },
  { id: cat(5), parentId: cat(1), name: 'Trousers', depth: 1 },
  { id: cat(6), parentId: null, name: 'Women', depth: 0 },
  { id: cat(7), parentId: cat(6), name: 'Kurti', depth: 1 },
  { id: cat(8), parentId: null, name: 'Accessories', depth: 0 },
];
const ATTRIBUTES = [
  {
    id: SIZE,
    name: 'Shirt size',
    values: ['S', 'M', 'L', 'XL'].map((label, n) => ({ id: uuid('5e', n + 1), label })),
  },
  {
    id: WAIST,
    name: 'Waist',
    values: ['30', '32', '34'].map((label, n) => ({ id: uuid('3a', n + 1), label })),
  },
];
const LOCATIONS = [
  { id: HUB, code: 'WH-01', name: 'Main warehouse', kind: 'warehouse', isActive: true },
  { id: SHOP, code: 'SR-01', name: 'Showroom', kind: 'showroom', isActive: true },
  { id: TRANSIT, code: 'TR-01', name: 'In transit', kind: 'in_transit', isActive: true },
];

/** Products by category, each in every size, with stock that is uneven on purpose. */
const { variants, places } = (() => {
  const madeVariants: StockVariant[] = [];
  const madePlaces: StockPlace[] = [];
  const add = (category: number, names: readonly string[], attribute: number | null) => {
    for (const name of names) {
      const product = madeVariants.length + 1;
      const values = attribute === null ? [null] : ATTRIBUTES[attribute]!.values;
      values.forEach((value, index) => {
        const n = madeVariants.length + 1;
        const seed = (n * 37) % 23;
        const skuId = uuid('5c', n);
        madeVariants.push({
          skuId,
          code: `DEM-${String(product).padStart(3, '0')}${value === null ? '' : `-${value.label}`}`,
          label: value?.label ?? '',
          productId: uuid('90', product),
          productName: name,
          categoryId: cat(category),
          onSale: true,
          pricePoisha: BigInt(79_000 + seed * 5_000),
          values: value === null ? new Map() : new Map([[ATTRIBUTES[attribute!]!.id, value.id]]),
        });
        const stock = (locationId: string, onHand: number, sold: number) =>
          madePlaces.push({
            skuId,
            locationId,
            sellable: locationId !== TRANSIT,
            onHand,
            reserved: Math.min(onHand, seed % 4),
            reorderLevel: 6,
            wacPoisha: BigInt(32_000 + seed * 2_100),
            sold,
            returned: sold > 6 ? 2 : 0,
            lastSoldOn: sold > 0 ? `2026-12-${String(5 + (seed % 20)).padStart(2, '0')}` : null,
          });
        stock(HUB, index === 0 && seed % 2 === 0 ? 0 : seed * 3, seed % 5 === 0 ? 0 : seed);
        if (seed % 3 !== 0) stock(SHOP, seed % 9, seed % 4);
        if (seed % 11 === 0) stock(TRANSIT, 5, 0);
      });
    }
  };
  add(3, ['Checked half shirt', 'Linen half shirt', 'Printed half shirt'], 0);
  add(4, ['Oxford full shirt', 'Twill full shirt'], 0);
  add(5, ['Chino trousers', 'Formal trousers'], 1);
  add(7, ['Cotton kurti', 'Embroidered kurti'], 0);
  add(8, ['Leather belt', 'Canvas tote'], null);
  return { variants: madeVariants, places: madePlaces };
})();

function dimension(text: string): StockDimension {
  return text.startsWith('attribute:')
    ? { kind: 'attribute', attributeId: text.slice('attribute:'.length) }
    : { kind: text as 'category' };
}

const poisha = (figures: StockFigures, cost: boolean) => ({
  ...figures,
  retailValuePoisha: String(figures.retailValuePoisha),
  stockValuePoisha: cost ? String(figures.stockValuePoisha) : undefined,
});

function answer(query: URLSearchParams, cost: boolean) {
  const under = (root: string): string[] => [
    root,
    ...CATEGORIES.filter((entry) => entry.parentId === root).flatMap((entry) => under(entry.id)),
  ];
  const category = query.get('categoryId');
  const branch = category === null ? null : under(category);
  const q = query.get('q')?.toLowerCase();
  const chosen = variants.filter(
    (variant) =>
      (branch === null || branch.includes(variant.categoryId ?? '')) &&
      (query.get('productId') ?? variant.productId) === variant.productId &&
      (query.get('valueId') === null ||
        [...variant.values.values()].includes(query.get('valueId') ?? '')) &&
      (q === undefined || `${variant.productName} ${variant.code}`.toLowerCase().includes(q)),
  );
  const location = query.get('locationId');
  const [column, direction] = query.get('sort')?.split(':') ?? [];
  const across = query.get('across');
  const page = Number(query.get('page') ?? 1);
  const pageSize = Number(query.get('pageSize') ?? 50);
  const days = Number(query.get('days') ?? 30);
  const result = exploreStock({
    variants: chosen,
    places: places.filter((place) => location === null || place.locationId === location),
    locations: LOCATIONS.map((entry) => ({ id: entry.id, label: entry.name, detail: entry.code })),
    categories: CATEGORIES.filter((entry) => branch === null || branch.includes(entry.id)),
    attributeValues: new Map(ATTRIBUTES.map((entry) => [entry.id, entry.values])),
    by: dimension(query.get('by') ?? 'category'),
    across: across === null ? null : (dimension(across) as StockSplit),
    state: query.get('state') as StockState | null,
    heldOnly: location !== null,
    days,
    sort:
      column === undefined
        ? null
        : { by: column as StockExploreSort, direction: direction as 'asc' | 'desc' },
    page,
    pageSize,
  });
  return {
    ...result,
    total: poisha(result.total, cost),
    rows: result.rows.map((row) => ({ ...row, figures: poisha(row.figures, cost) })),
    days,
    page,
    pageSize,
    filters: {
      categories: CATEGORIES,
      attributes: ATTRIBUTES,
      locations: LOCATIONS,
      productName: query.get('productId') === null ? null : (chosen[0]?.productName ?? null),
    },
  };
}

async function stubApi(page: Page, role = 'org_admin'): Promise<void> {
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
      case '/v1/inventory/stock/explore':
        return json(answer(url.searchParams, role === 'org_admin'));
      case '/v1/inventory/valuation':
        return json({ units: 0, stockValuePoisha: '0' });
      default:
        return json({ items: [] });
    }
  });
}

const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};
const main = (page: Page) => page.getByRole('main');
const row = (page: Page, name: string) =>
  main(page)
    .getByRole('row')
    .filter({ has: page.getByText(name, { exact: true }) });
const choose = async (page: Page, label: string, option: string) => {
  await main(page).getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
};

test.use({ viewport: { width: 1440, height: 1000 }, actionTimeout: 5_000 });

test('goes from every category to one category, one product and its variants, and back', async ({
  page,
}) => {
  await stubApi(page);
  await page.goto('/stock');
  await main(page).getByRole('link', { name: 'Detailed view' }).click();
  await expect(page.getByRole('heading', { name: 'Detailed stock view' })).toBeVisible();
  await expect(row(page, 'Men')).toBeVisible();
  // Closed to begin with: the top categories, to compare.
  await expect(row(page, 'Shirts')).toHaveCount(0);
  await shot(page, 'c-stock-by-category');
  await page.getByRole('button', { name: 'Open all' }).click();
  await expect(row(page, 'Half shirts')).toBeVisible();
  await shot(page, 'c-stock-tree');
  await page.getByRole('button', { name: 'Hide what is under Shirts' }).click();
  await expect(row(page, 'Half shirts')).toHaveCount(0);
  await expect(row(page, 'Trousers')).toBeVisible();

  await page.getByRole('button', { name: 'Shirts', exact: true }).click();
  await expect(row(page, 'Oxford full shirt')).toBeVisible();
  await expect(row(page, 'Chino trousers')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Category' })).toContainText('Men');
  await shot(page, 'c-stock-products');
  await page.getByRole('button', { name: 'Oxford full shirt' }).click();
  await expect(main(page).getByRole('row')).toHaveCount(5);
  await expect(main(page).getByRole('link', { name: 'Oxford full shirt' }).first()).toBeVisible();
  await shot(page, 'c-stock-variants');

  // Each step is a place to come back to.
  await page.goBack();
  await expect(row(page, 'Twill full shirt')).toBeVisible();
  await page.goBack();
  await expect(row(page, 'Women')).toBeVisible();
});

test('splits categories by size, and shows where a size has run out', async ({ page }) => {
  await stubApi(page);
  await page.goto('/stock/explore');
  await expect(row(page, 'Men')).toBeVisible();
  await choose(page, 'Split by', 'Shirt size');
  for (const size of ['S', 'M', 'L', 'XL', 'Not set']) {
    await expect(page.getByRole('columnheader', { name: size, exact: true })).toBeVisible();
  }
  await expect(row(page, 'All of it')).toBeVisible();
  await page.getByRole('button', { name: 'Open all' }).click();
  await shot(page, 'c-stock-split-by-size');
  await choose(page, 'Show in the split', 'Sold');
  await expect(page).toHaveURL(/show=sold/);

  await choose(page, 'Group by', 'Shirt size');
  // Its own split is dropped with it.
  await expect(page).not.toHaveURL(/across=/);
  await expect(row(page, 'XL')).toBeVisible();
});

test('narrows to what is out, running out or not selling, and to one place', async ({ page }) => {
  await stubApi(page);
  await page.goto('/stock/explore?by=variant');
  await page.getByRole('button', { name: 'Out of stock' }).click();
  const rows = main(page).getByRole('row');
  await expect(rows.nth(1)).toContainText('Out of stock');
  await expect(rows.filter({ hasText: 'In stock' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Running out' }).click();
  await expect(page.getByText('gone within 14 days')).toBeVisible();
  await expect(page).toHaveURL(/sort=daysLeft/);
  await expect(rows.nth(1)).toBeVisible();
  await shot(page, 'c-stock-running-out');
  await page.getByRole('button', { name: 'Everything' }).click();
  await choose(page, 'All locations', 'Showroom');
  await expect(page.getByRole('button', { name: 'Remove filter: Location' })).toBeVisible();

  await main(page).getByRole('searchbox').fill('linen');
  await expect(rows.filter({ hasText: 'Oxford' })).toHaveCount(0);
  await expect(rows.filter({ hasText: 'Linen half shirt' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Clear all' }).click();
  await expect(main(page).getByRole('searchbox')).toHaveValue('');
  await expect(rows.filter({ hasText: 'Oxford' }).first()).toBeVisible();
});

test('shows a role without cost no cost, and reads in the dark and on a phone', async ({
  page,
}) => {
  await stubApi(page, 'warehouse');
  await page.goto('/stock/explore');
  await expect(row(page, 'Men')).toBeVisible();
  await expect(page.getByText('at cost')).toHaveCount(0);
  await expect(main(page).getByText('Worth at selling price')).toBeVisible();
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.getByRole('button', { name: 'Open all' }).click();
  await shot(page, 'c-stock-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, 'c-stock-phone');
  // The page itself never scrolls sideways; only the table does, in its own frame.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});
