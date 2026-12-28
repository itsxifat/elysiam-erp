import { randomUUID } from 'node:crypto';

import { findCostFields } from '@elysium/contracts';
import { withOrg, withSystem } from '@elysium/db';
import { poisha } from '@elysium/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  ORG_A,
  ORG_B,
  startHttpHarness,
  type HttpHarness,
  type RoleClient,
} from '../../testing/http-harness.js';
import { INVENTORY_API, type InventoryApi } from './inventory.api.js';
import { InventoryModule } from './inventory.module.js';
import {
  applyInventoryMigrations,
  makeLocation,
  seedProductWithSkus,
  warehouseId,
} from './inventory.testing.js';

/**
 * The detailed stock view over HTTP, on real Postgres (D-1076): stock received, dispatched,
 * returned and moved through the inventory module, read back by category, product, size and
 * location. The grouping itself is the domain's (`explore.test.ts`); this holds the queries, the
 * scope, the cost rule and the agreement with the books.
 */

const ACTOR = { orgId: ORG_A, userId: 'usr_stock_explore' };
const DAY = 24 * 60 * 60 * 1000;

let harness: HttpHarness;
let api: InventoryApi;
let admin: RoleClient;
let sales: RoleClient;
let adminB: RoleClient;
let hub = '';
let shop = '';
let size = '';
let sizeS = '';
let sizeM = '';
let parent = '';
let shirts: { category: string; product: string; small: string; medium: string; code: string };
let caps: { category: string; product: string; plain: string };
let damaged = '';

interface Figures {
  variants: number;
  products: number;
  inStock: number;
  out: number;
  low: number;
  onHand: number;
  reserved: number;
  available: number;
  unsellable: number;
  sold: number;
  returned: number;
  daysLeft: number | null;
  lastSoldOn: string | null;
  stockValuePoisha?: string;
  retailValuePoisha: string;
}
interface Answer {
  total: Figures;
  columns: { key: string; label: string | null }[];
  rows: {
    key: string;
    id: string | null;
    label: string | null;
    detail: string | null;
    depth: number;
    hasChildren: boolean;
    figures: Figures;
    cells: Record<string, { onHand: number; available: number; sold: number }>;
  }[];
  rowsTotal: number;
  filters: {
    categories: { id: string }[];
    attributes: { id: string; name: string; values: { id: string; label: string }[] }[];
    locations: { id: string }[];
    productName: string | null;
  };
}

async function explore(query: string, viewer: RoleClient = admin): Promise<Answer> {
  const response = await viewer.client.request('GET', `/v1/inventory/stock/explore${query}`);
  expect(response.statusCode, response.body).toBe(200);
  return JSON.parse(response.body) as Answer;
}

const rowOf = (answer: Answer, key: string) => {
  const found = answer.rows.find((row) => row.key === key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
};

beforeAll(async () => {
  harness = await startHttpHarness('stock-explore-e2e', { extraModules: [InventoryModule] });
  await applyInventoryMigrations();
  api = harness.app.get<InventoryApi>(INVENTORY_API);
  admin = await harness.asRole('org_admin', ORG_A);
  sales = await harness.asRole('sales', ORG_A);
  adminB = await harness.asRole('org_admin', ORG_B);
  hub = await warehouseId(ORG_A);
  shop = await makeLocation(ORG_A, { code: 'XPL-SHOP', name: 'Explore shop', kind: 'warehouse' });
  const transit = await makeLocation(ORG_A, {
    code: 'XPL-TR',
    name: 'On the road',
    kind: 'in_transit',
  });

  const shirtSeed = await seedProductWithSkus(ORG_A, 'xpshirt', 2);
  const capSeed = await seedProductWithSkus(ORG_A, 'xpcap', 1);
  const small = shirtSeed.skus[0]!;
  const medium = shirtSeed.skus[1]!;
  const plain = capSeed.skus[0]!;

  await withSystem(
    async (tx) => {
      const one = async (query: ReturnType<typeof sql>) =>
        (await tx.execute<{ id: string }>(query))[0]?.id ?? '';
      const categoryOf = (product: string) =>
        one(sql`select category_id as id from catalog.products where id = ${product}`);
      const shirtCategory = await categoryOf(shirtSeed.productId);
      const capCategory = await categoryOf(capSeed.productId);
      // Shirts sit under a parent of their own; the maintained path follows.
      parent = await one(sql`
        insert into catalog.categories (org_id, name, slug, code)
        values (${ORG_A}, 'Explore men', 'xp-men', 'XPMEN') returning id`);
      await tx.execute(sql`
        update catalog.categories set parent_id = ${parent} where id = ${shirtCategory}`);
      size = await one(sql`
        insert into catalog.attributes (org_id, code, name, kind)
        values (${ORG_A}, 'XPS', 'Explore size', 'size') returning id`);
      const value = (code: string, position: number) =>
        one(sql`
          insert into catalog.attribute_values (org_id, attribute_id, code, label, position)
          values (${ORG_A}, ${size}, ${code}, ${code}, ${position}) returning id`);
      sizeS = await value('S', 1);
      sizeM = await value('M', 2);
      await value('XL', 3);
      for (const [skuId, valueId] of [
        [small.id, sizeS],
        [medium.id, sizeM],
      ] as const) {
        await tx.execute(sql`
          insert into catalog.sku_values (org_id, sku_id, attribute_id, value_id)
          values (${ORG_A}, ${skuId}, ${size}, ${valueId})`);
      }
      shirts = {
        category: shirtCategory,
        product: shirtSeed.productId,
        small: small.id,
        medium: medium.id,
        code: small.code,
      };
      caps = { category: capCategory, product: capSeed.productId, plain: plain.id };
    },
    { orgId: ORG_A },
  );

  const receive = (skuId: string, qty: number, cost: number, locationId: string) =>
    withOrg(ACTOR, (tx) =>
      api.receiveSupply(tx, ACTOR, {
        supplyId: randomUUID(),
        supplierId: randomUUID(),
        locationId,
        branchId: null,
        occurredAt: new Date(Date.now() - 60 * DAY),
        lines: [{ skuId, qty, unitCostPoisha: poisha(cost) }],
      }),
    );
  const dispatch = (skuId: string, qty: number, daysAgo: number, orderId = randomUUID()) =>
    withOrg(ACTOR, (tx) =>
      api.dispatch(tx, ACTOR, {
        orderId,
        locationId: hub,
        branchId: null,
        occurredAt: new Date(Date.now() - daysAgo * DAY),
        lines: [{ skuId, qty }],
      }),
    );
  // Small: 20 at the hub at ৳400, 6 sold this week and 4 forty days ago; medium: 5 at the shop.
  await receive(small.id, 20, 40_000, hub);
  await receive(medium.id, 5, 50_000, shop);
  await dispatch(small.id, 6, 2);
  await dispatch(small.id, 4, 40);
  await receive(plain.id, 3, 10_000, transit);

  // Belts: 40 at the hub and 10 at the shop. 30 sent out, 5 back on the shelf and 15 back
  // damaged; the till sold 4 and took 1 back.
  const beltSeed = await seedProductWithSkus(ORG_A, 'xret', 1);
  const belt = beltSeed.skus[0]!.id;
  damaged = await makeLocation(ORG_A, { code: 'XPL-DM', name: 'Broken', kind: 'damaged' });
  await receive(belt, 40, 20_000, hub);
  await receive(belt, 10, 20_000, shop);
  const orderId = randomUUID();
  await dispatch(belt, 30, 5, orderId);
  const back = (qty: number, locationId: string) =>
    withOrg(ACTOR, (tx) =>
      api.receiveCustomerReturn(tx, ACTOR, {
        orderId,
        locationId,
        occurredAt: new Date(Date.now() - DAY),
        lines: [{ skuId: belt, qty, dispatchUnitCostPoisha: poisha(20_000) }],
        dedupeScope: `stock-explore:${locationId}`,
      }),
    );
  await back(5, hub);
  await back(15, damaged);
  const occurredAt = new Date(Date.now() - DAY);
  const sold = await withOrg(ACTOR, (tx) =>
    api.sellAtPos(tx, ACTOR, {
      saleId: randomUUID(),
      locationId: shop,
      occurredAt,
      lines: [{ skuId: belt, qty: 4 }],
    }),
  );
  await withOrg(ACTOR, (tx) =>
    api.receivePosReturn(tx, ACTOR, {
      returnId: randomUUID(),
      locationId: shop,
      occurredAt,
      lines: [{ ...sold.lines[0]!, qty: 1, lineNo: 1 }],
    }),
  );
}, 420_000);

afterAll(async () => {
  await harness?.close();
}, 60_000);

describe('the detailed stock view', () => {
  it('rolls each category up into the one above it', async () => {
    const answer = await explore('?q=Product xp');
    expect(rowOf(answer, parent)).toMatchObject({ depth: 0, hasChildren: true });
    expect(rowOf(answer, parent).figures).toEqual(rowOf(answer, shirts.category).figures);
    expect(rowOf(answer, shirts.category)).toMatchObject({
      depth: 1,
      figures: {
        products: 1,
        variants: 2,
        onHand: 15,
        available: 15,
        sold: 6,
        returned: 0,
        // 15 left at 6 a month.
        daysLeft: 75,
        stockValuePoisha: String(10 * 40_000 + 5 * 50_000),
        retailValuePoisha: String(15 * 150_000),
      },
    });
    // In transit is on hand, and nothing anybody can sell.
    expect(rowOf(answer, caps.category).figures).toMatchObject({
      onHand: 3,
      available: 0,
      unsellable: 3,
      out: 1,
    });
    expect(answer.total).toMatchObject({ variants: 3, products: 2, onHand: 18, available: 15 });
  });

  it('opens a category with everything under it, by product, size and location', async () => {
    const products = await explore(`?by=product&categoryId=${parent}`);
    expect(products.rows).toHaveLength(1);
    expect(products.rows[0]).toMatchObject({ key: shirts.product, figures: { onHand: 15 } });

    const sizes = await explore(`?by=attribute:${size}&categoryId=${parent}&across=location`);
    expect(sizes.rows.map((row) => [row.label, row.figures.onHand])).toEqual([
      ['S', 10],
      ['M', 5],
    ]);
    expect(sizes.columns.map((column) => column.key).sort()).toEqual([hub, shop].sort());
    expect(rowOf(sizes, sizeS).cells).toEqual({ [hub]: { onHand: 10, available: 10, sold: 6 } });

    const places = await explore(`?by=location&categoryId=${parent}`);
    expect(rowOf(places, shop)).toMatchObject({ label: 'Explore shop', figures: { onHand: 5 } });

    const variants = await explore(`?by=variant&productId=${shirts.product}&valueId=${sizeM}`);
    expect(variants.rows.map((row) => row.key)).toEqual([shirts.medium]);
    expect(variants.rows[0]?.detail).toMatch(/^M · TEST-XPSHIRT-02$/);
    expect(variants.filters.productName).toBe('Product xpshirt');
  });

  it('counts sales over the days asked for, and says when each last sold', async () => {
    const month = await explore(`?by=variant&q=${shirts.code}`);
    expect(month.rows[0]?.figures).toMatchObject({ sold: 6, daysLeft: 50 });
    const quarter = await explore(`?by=variant&q=${shirts.code}&days=90`);
    expect(quarter.rows[0]?.figures).toMatchObject({ sold: 10, daysLeft: 90 });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' });
    expect(month.rows[0]?.figures.lastSoldOn).toBe(today.format(new Date(Date.now() - 2 * DAY)));
  });

  it('counts orders and the till, sent and returned, and paces by what can be sold again', async () => {
    const belt = await explore('?by=variant&q=Product xret');
    expect(belt.rows).toHaveLength(1);
    expect(belt.rows[0]?.figures).toMatchObject({
      onHand: 37,
      available: 22,
      unsellable: 15,
      sold: 34,
      returned: 21,
      // 34 sold, 6 of them back on a shelf: 28 gone in 30 days, 22 left.
      daysLeft: 23,
      stockValuePoisha: String(37 * 20_000),
    });

    const places = await explore('?by=location&q=Product xret');
    expect(rowOf(places, hub).figures).toMatchObject({ onHand: 15, sold: 30, returned: 5 });
    expect(rowOf(places, shop).figures).toMatchObject({ onHand: 7, sold: 4, returned: 1 });
    // The broken ones are there, and are not a stock-out.
    expect(rowOf(places, damaged).figures).toMatchObject({
      onHand: 15,
      available: 0,
      sold: 0,
      returned: 15,
      out: 0,
      daysLeft: null,
    });
    const broken = await explore(`?by=variant&q=Product xret&locationId=${damaged}`);
    expect(broken.total).toMatchObject({ onHand: 15, out: 0 });
  });

  it('is the staff’s: a reseller, who may read stock, is refused', async () => {
    const reseller = await harness.asRole('reseller', ORG_A);
    const stock = await reseller.client.request('GET', '/v1/inventory/stock');
    expect(stock.statusCode, stock.body).toBe(200);
    const view = await reseller.client.request('GET', '/v1/inventory/stock/explore');
    expect(view.statusCode, view.body).toBe(403);
    expect(view.body).not.toContain('retailValuePoisha');
  });

  it('narrows to what is out, and to what is not selling, at one location too', async () => {
    const idle = await explore('?by=variant&q=Product xp&state=idle');
    expect(idle.rows.map((row) => row.key)).toEqual([shirts.medium]);
    const out = await explore('?by=variant&q=Product xp&state=out');
    expect(out.rows.map((row) => row.key)).toEqual([caps.plain]);
    // Only what the shop ever held is the shop's.
    const atShop = await explore(`?by=variant&q=Product xp&locationId=${shop}`);
    expect(atShop.rows.map((row) => row.key)).toEqual([shirts.medium]);
  });

  it('agrees with the brand’s stock valuation, however it is grouped', async () => {
    const valuation = await admin.client.request('GET', '/v1/inventory/valuation');
    const books = JSON.parse(valuation.body) as { units: number; stockValuePoisha: string };
    for (const by of ['category', 'product', 'variant', 'location', `attribute:${size}`]) {
      const { total, rows } = await explore(`?by=${by}&pageSize=200`);
      expect(total.onHand, by).toBe(books.units);
      expect(total.stockValuePoisha, by).toBe(books.stockValuePoisha);
      const top = rows.filter((row) => row.depth === 0);
      expect(
        top.reduce((sum, row) => sum + row.figures.onHand, 0),
        by,
      ).toBe(books.units);
    }
  });

  it('offers what the brand can be viewed by: only attributes and values in use', async () => {
    const { filters } = await explore('');
    const mine = filters.attributes.find((attribute) => attribute.id === size);
    expect(mine).toMatchObject({ name: 'Explore size' });
    expect(mine?.values.map((value) => value.label)).toEqual(['S', 'M']);
    expect(filters.categories.map((category) => category.id)).toContain(parent);
    expect(filters.locations.map((location) => location.id)).toContain(shop);
  });

  it('shows sales the quantities and no cost, not even through the order of the rows', async () => {
    const answer = await explore('?by=variant&q=Product xp&sort=stockValuePoisha:asc', sales);
    expect(findCostFields(answer)).toEqual([]);
    expect(answer.total.retailValuePoisha).toBe(String(18 * 150_000));
    // Ignored for them: the most pieces first, as with no sort at all.
    expect(answer.rows.map((row) => row.key)).toEqual([shirts.small, shirts.medium, caps.plain]);
    const allowed = await explore('?by=variant&q=Product xp&sort=stockValuePoisha:asc');
    expect(allowed.rows.map((row) => row.key)).toEqual([caps.plain, shirts.medium, shirts.small]);
  });

  it('shows another brand nothing of this one', async () => {
    const answer = await explore(`?by=variant&q=Product xp`, adminB);
    expect(answer.rows).toEqual([]);
    const byId = await explore(`?categoryId=${parent}`, adminB);
    expect(byId).toMatchObject({ rows: [], total: { onHand: 0, variants: 0 } });
  });

  it('refuses a grouping, a split or a sort it does not know', async () => {
    for (const query of ['?by=colour', '?across=product', '?sort=wac:asc', '?state=lots']) {
      const response = await admin.client.request('GET', `/v1/inventory/stock/explore${query}`);
      expect(response.statusCode, query).toBe(400);
    }
  });
});
