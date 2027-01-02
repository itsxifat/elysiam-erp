import { withSystem } from '@elysium/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  APP_DOMAIN,
  ORG_A,
  ORG_B,
  ORIGIN,
  startHttpHarness,
  type HttpHarness,
  type RoleClient,
} from '../../testing/http-harness.js';
import { applyOrderMigrations, seedCustomer, seedOrder } from './orders.testing.js';

/**
 * The Customers list's size filter and its file, over HTTP against real Postgres (D-1079).
 *
 * Every fixture buyer is there to be let in or left out by one rule: a size kept, on its way,
 * refused, returned later, cancelled, in the other size list, or bought by somebody who opted
 * out. The phones are test values for this suite, not anybody's.
 */

let harness: HttpHarness;
let admin: RoleClient;
let marketing: RoleClient;
let sales: RoleClient;

const OTHER_AGENT = 'usr_sizes_other_agent';
const buyers: Record<string, string> = {};
const sku: Record<string, string> = {};

/** Two size lists: shirts `M L XXL` and women's `M`, trousers `32`; a belt with no size. */
async function seedSizes(): Promise<void> {
  await withSystem(
    async (tx) => {
      const one = async (query: ReturnType<typeof sql>) =>
        (await tx.execute<{ id: string }>(query))[0]?.id ?? '';
      const attribute = (code: string, kind: string, position: number) =>
        one(sql`
          insert into catalog.attributes (org_id, code, name, kind, position)
          values (${ORG_A}, ${code}, ${code}, ${kind}::catalog.attribute_kind, ${position})
          returning id`);
      const value = (attributeId: string, code: string, label: string, position: number) =>
        one(sql`
          insert into catalog.attribute_values (org_id, attribute_id, code, label, position)
          values (${ORG_A}, ${attributeId}, ${code}, ${label}, ${position}) returning id`);
      const productId = await one(sql`
        insert into catalog.products (org_id, sequence, name, slug, status)
        values (${ORG_A}, 9501, 'Size Fixture', 'size-fixture', 'active') returning id`);
      const variant = async (name: string, attributeId?: string, valueId?: string) => {
        const id = await one(sql`
          insert into catalog.skus (org_id, product_id, code, variant_key, price_poisha, status)
          values (${ORG_A}, ${productId}, ${`SIZ-FIX-9501-${name}`}, ${name}, 100000, 'active')
          returning id`);
        if (attributeId !== undefined && valueId !== undefined) {
          await tx.execute(sql`
            insert into catalog.sku_values (org_id, sku_id, attribute_id, value_id)
            values (${ORG_A}, ${id}, ${attributeId}, ${valueId})`);
        }
        sku[name] = id;
      };

      const shirts = await attribute('SZSHIRT', 'size', 1);
      const women = await attribute('SZWOMEN', 'size', 2);
      const trousers = await attribute('SZTROUS', 'size', 3);
      const colour = await attribute('SZCOLOUR', 'colour', 0);
      await variant('M', shirts, await value(shirts, 'M', 'M', 0));
      await variant('L', shirts, await value(shirts, 'L', 'L', 1));
      await variant('XXL', shirts, await value(shirts, 'XXL', '2XL', 2));
      await variant('WM', women, await value(women, 'M', 'M', 0));
      await variant('32', trousers, await value(trousers, '32', '32', 0));
      await variant('BELT');
      // A colour whose code is also a size, and a size no variant carries.
      await variant('COL', colour, await value(colour, 'L', 'Lilac', 0));
      await value(shirts, '5XL', '5XL', 3);
    },
    { orgId: ORG_A },
  );
}

async function buyer(name: string, phoneE164: string): Promise<string> {
  const id = await seedCustomer(ORG_A, { phoneE164, name });
  buyers[name] = id;
  return id;
}

/** One order of one line each: `[sku, qty, delivered, returned]`. */
async function bought(
  customerId: string,
  status: string,
  lines: readonly (readonly [string, number, number, number])[],
  createdBy = OTHER_AGENT,
  branchId: string | null = null,
): Promise<void> {
  await seedOrder(ORG_A, {
    customerId,
    status,
    createdBy,
    branchId,
    assignedTo: createdBy,
    lines: lines.map(([name, qty, deliveredQty, returnedQty]) => ({
      skuId: sku[name] ?? '',
      skuCode: `SIZ-FIX-9501-${name}`,
      productName: 'Size Fixture',
      qty,
      unitPricePoisha: 100_000n,
      deliveredQty,
      returnedQty,
    })),
  });
}

beforeAll(async () => {
  harness = await startHttpHarness('orders-customer-list');
  await applyOrderMigrations();
  await seedSizes();
  admin = await harness.asRole('org_admin', ORG_A);
  marketing = await harness.asRole('marketing', ORG_A);
  sales = await harness.asRole('sales', ORG_A);

  await bought(await buyer('Kept M', '+8801700000501'), 'delivered', [['M', 1, 1, 0]]);
  await bought(buyers['Kept M'] ?? '', 'delivered', [
    ['L', 3, 3, 0],
    ['BELT', 1, 1, 0],
  ]);
  await bought(await buyer('Coming L', '+8801700000502'), 'shipped', [['L', 2, 0, 0]]);
  await bought(await buyer('Women M', '+8801700000503'), 'delivered', [['WM', 1, 1, 0]]);
  await bought(await buyer('Kept XXL', '+8801700000504'), 'partially_delivered', [
    ['XXL', 1, 1, 0],
    ['32', 1, 0, 1],
  ]);
  // Left out of M and L: refused, returned later, cancelled, a colour, no size at all.
  await bought(await buyer('Refused M', '+8801700000505'), 'returned', [['M', 1, 0, 1]]);
  await bought(await buyer('Coming back M', '+8801700000506'), 'return_in_transit', [
    ['M', 1, 0, 0],
  ]);
  await bought(await buyer('Swapped L', '+8801700000507'), 'exchange', [['L', 1, 0, 1]]);
  await bought(await buyer('Cancelled L', '+8801700000508'), 'cancelled', [['L', 1, 0, 0]]);
  await bought(await buyer('Lilac', '+8801700000509'), 'delivered', [['COL', 1, 1, 0]]);
  await buyer('No orders', '+8801700000510');
  // In, but asked for no more offers.
  await bought(await buyer('Quiet L', '+8801700000511'), 'delivered', [['L', 1, 1, 0]]);
  await withSystem(
    (tx) =>
      tx.execute(sql`
        insert into notify.opt_outs (org_id, phone, channel, created_by)
        values (${ORG_A}, '01700000511', 'sms', 'usr_sizes_test')
      `),
    { orgId: ORG_A },
  );
  // The sales agent's own buyer, in L.
  await bought(await buyer('Mine L', '+8801700000512'), 'pending', [['L', 1, 0, 0]], sales.userId);
}, 420_000);

afterAll(async () => {
  await harness?.close();
}, 60_000);

interface Listed {
  readonly total: number;
  readonly items: readonly {
    readonly name: string;
    readonly sizes: readonly { readonly label: string; readonly units: number }[];
  }[];
}

async function list(actor: RoleClient, query: string): Promise<Listed> {
  const response = await actor.client.request('GET', `/v1/customers?limit=100&${query}`);
  expect(response.statusCode).toBe(200);
  return JSON.parse(response.body) as Listed;
}
const names = (listed: Listed) => listed.items.map((item) => item.name).sort();

/** A raw GET, for the file. */
const download = (actor: RoleClient, url: string) =>
  harness.server.inject({
    method: 'GET',
    url,
    headers: { host: APP_DOMAIN, origin: ORIGIN, cookie: actor.client.cookieHeader() },
  });

describe('the size filter', () => {
  it('offers each size the variants carry once, in the brand’s order', async () => {
    const response = await sales.client.request('GET', '/v1/customers/sizes');
    expect(response.statusCode).toBe(200);
    const mine = ['M', 'L', 'XXL', '32', '5XL'];
    const { items } = JSON.parse(response.body) as { items: { code: string; label: string }[] };
    // `M` is in two lists and `5XL` on no variant; `L` the colour is not a size.
    expect(items.filter((size) => mine.includes(size.code))).toEqual([
      { code: 'M', label: 'M' },
      { code: 'L', label: 'L' },
      { code: 'XXL', label: '2XL' },
      { code: '32', label: '32' },
    ]);
  });

  it('keeps who kept the size or has it on the way, and nobody else', async () => {
    const medium = await list(marketing, 'sizes=M');
    expect(names(medium)).toEqual(['Kept M', 'Women M']);
    expect(medium.total).toBe(2);
    expect(names(await list(marketing, 'sizes=L'))).toEqual([
      'Coming L',
      'Kept M',
      'Mine L',
      'Quiet L',
    ]);
    // Refused at the door, though the rest of the parcel was kept.
    expect(names(await list(marketing, 'sizes=32'))).toEqual([]);
  });

  it('takes several sizes as any of them, each customer once', async () => {
    const both = ['Coming L', 'Kept M', 'Kept XXL', 'Mine L', 'Quiet L', 'Women M'];
    const listed = await list(marketing, 'sizes=M,L,XXL');
    expect(names(listed)).toEqual(both);
    expect(listed.total).toBe(both.length);
    expect(names(await list(marketing, 'sizes=m&sizes=L&sizes=XXL'))).toEqual(both);
  });

  it('counts every match, whatever the page, and narrows with the search', async () => {
    const response = await marketing.client.request('GET', '/v1/customers?sizes=M,L&limit=2');
    const page = JSON.parse(response.body) as Listed;
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(5);
    expect(names(await list(marketing, 'sizes=M,L&q=Women'))).toEqual(['Women M']);
  });

  it('shows the sizes each customer bought, most pieces first', async () => {
    const byName = new Map(
      (await list(marketing, '')).items.map((item) => [item.name, item.sizes]),
    );
    expect(byName.get('Kept M')).toEqual([
      { label: 'L', units: 3 },
      { label: 'M', units: 1 },
    ]);
    expect(byName.get('Kept XXL')).toEqual([{ label: '2XL', units: 1 }]);
    expect(byName.get('Refused M')).toEqual([]);
    expect(byName.get('No orders')).toEqual([]);
  });

  it('matches nobody for a size the brand does not have, and refuses what is not a code', async () => {
    expect((await list(marketing, 'sizes=9XL')).total).toBe(0);
    const bad = await marketing.client.request('GET', '/v1/customers?sizes=M%7CL');
    expect(bad.statusCode).toBe(400);
  });

  it('keeps a sales agent to the buyers of their own orders', async () => {
    const mine = await list(sales, 'sizes=L');
    expect(names(mine)).toEqual(['Mine L']);
    expect(mine.total).toBe(1);
  });

  it('tells a sales agent nothing of what a colleague is still selling the same buyer', async () => {
    // The agent sold them a belt. A colleague delivered them an XXL, and has an L on the way.
    const shared = await buyer('Shared', '+8801700000521');
    await bought(shared, 'delivered', [['BELT', 1, 1, 0]], sales.userId);
    await bought(shared, 'delivered', [['XXL', 2, 1, 1]]);
    await bought(shared, 'confirmed', [['L', 1, 0, 0]]);

    const seen = (listed: Listed) => listed.items.find((item) => item.name === 'Shared')?.sizes;
    // Ordered two, kept one: one piece.
    expect(seen(await list(sales, ''))).toEqual([{ label: '2XL', units: 1 }]);
    expect(names(await list(sales, 'sizes=XXL'))).toEqual(['Shared']);
    expect(names(await list(sales, 'sizes=L'))).toEqual(['Mine L']);
    // Who reaches the whole brand sees both.
    expect(seen(await list(marketing, 'q=Shared'))).toEqual([
      { label: '2XL', units: 1 },
      { label: 'L', units: 1 },
    ]);
  });

  it('keeps the reach the list had: a buyer nobody sold to, and a branch’s own', async () => {
    expect(names(await list(sales, 'q=No orders'))).toEqual(['No orders']);
    expect(names(await list(sales, 'q=Kept M'))).toEqual([]);

    const [branch] = await withSystem(
      (tx) =>
        tx.execute<{ id: string }>(sql`
          insert into org.branches (org_id, name, code, kind)
          values (${ORG_A}, 'Sizes Branch', 'SZB', 'showroom') returning id
        `),
      { orgId: ORG_A },
    );
    const id = branch?.id ?? '';
    await bought(
      await buyer('Branch 5', '+8801700000522'),
      'shipped',
      [['M', 1, 0, 0]],
      OTHER_AGENT,
      id,
    );
    const manager = await harness.asRole('branch_manager', ORG_A, { branchIds: [id] });
    const mine = await list(manager, 'sizes=M');
    expect(names(mine)).toEqual(['Branch 5']);
    expect(mine.total).toBe(1);
    expect((await download(manager, '/v1/customers/export')).statusCode).toBe(403);
  });

  it('never lists emails: those are read one customer at a time', async () => {
    const { items } = await list(admin, 'q=Kept M');
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0] ?? {})).not.toContain('email');
  });

  it('shows another brand nothing of this one', async () => {
    const other = await harness.asRole('marketing', ORG_B);
    expect(names(await list(other, 'sizes=M,L,XXL'))).toEqual([]);
    const sizes = await other.client.request('GET', '/v1/customers/sizes');
    expect(sizes.body).not.toContain('2XL');
  });
});

describe('the file', () => {
  it('holds the filtered customers, without those who opted out', async () => {
    const csv = await download(marketing, '/v1/customers/export?format=csv&sizes=L');
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toMatch(/^text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/customers-.*\.csv/);
    expect(Number(csv.headers['x-row-count'])).toBe(4);
    const lines = csv.rawPayload.toString('utf8').trimEnd().split('\r\n');
    expect(lines[0]).toContain('Name,Phone,Sizes bought,Orders');
    expect(lines).toHaveLength(5);
    expect(lines.find((line) => line.startsWith('Kept M'))).toContain(
      'Kept M,+8801700000501,"L (3), M (1)",',
    );
    expect(lines.join()).not.toContain('+8801700000511');

    const xlsx = await download(marketing, '/v1/customers/export?format=xlsx&sizes=L');
    expect(xlsx.statusCode).toBe(200);
    expect(Number(xlsx.headers['x-row-count'])).toBe(4);
    expect(xlsx.rawPayload.subarray(0, 2).toString('latin1')).toBe('PK');
  });

  it('is audited with its filters and count, never a name or a number', async () => {
    await download(admin, '/v1/customers/export?format=csv&sizes=M,L&q=0170000050');
    const rows = await withSystem(
      (tx) =>
        tx.execute<{ after: unknown }>(sql`
          select after from audit.audit_log
          where org_id = ${ORG_A} and action = 'customers.exported'
            and actor_user_id = ${admin.userId}
        `),
      { orgId: ORG_A },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.after).toMatchObject({
      format: 'csv',
      rows: 3,
      filters: { sizes: ['M', 'L'], searched: true },
    });
    expect(JSON.stringify(rows[0]?.after)).not.toMatch(/8801|0170|Kept/);
  });

  it('is behind export BuyerExport: a sales agent sees the list but takes no file', async () => {
    expect((await sales.client.request('GET', '/v1/customers')).statusCode).toBe(200);
    expect((await download(sales, '/v1/customers/export?format=csv')).statusCode).toBe(403);
  });
});
