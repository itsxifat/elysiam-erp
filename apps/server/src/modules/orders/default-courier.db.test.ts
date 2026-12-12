import { randomUUID } from 'node:crypto';

import { withOrg, withSystem } from '@elysium/db';
import { poisha } from '@elysium/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { attachScope } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { ORG_A, startHttpHarness, type HttpHarness } from '../../testing/http-harness.js';
import { printLabelsForTest } from '../../testing/labels.js';
import { INVENTORY_API, type InventoryApi } from '../inventory/inventory.api.js';
import { seedProductWithSkus, warehouseId } from '../inventory/inventory.testing.js';
import { ORDERS_API, type OrdersApi } from './orders.api.js';
import { OrdersModule } from './orders.module.js';
import { OrdersService } from './orders.service.js';
import { applyOrderMigrations, ownRiderCourier, seedCustomer } from './orders.testing.js';

/**
 * The brand's default courier is §9's, its delivery zones' (D-913), against real Postgres.
 *
 * 1. **A delivery that names no courier** is posted against the order's zone's default courier,
 *    else the one courier the zones name, never against whichever party sorts first by code.
 *    Settings → Couriers makes a Carrybee party when Carrybee is added, and `carrybee` sorts
 *    before `own_rider`: the old fallback moved every such delivery's courier receivable onto
 *    Carrybee, for cash Carrybee never collected.
 * 2. **Two people making two couriers the default at once** are served one after the other.
 *    Without the zones locked first, the second update skipped the zones that already named its
 *    courier in its snapshot and left the zones split, with no default at all.
 */

const SYSTEM_USER = 'usr_default_courier_test';

let harness: HttpHarness;
let orders: OrdersService;
let ordersApi: OrdersApi;
let inventory: InventoryApi;

beforeAll(async () => {
  harness = await startHttpHarness('orders-default-courier', { extraModules: [OrdersModule] });
  await applyOrderMigrations();
  orders = harness.app.get(OrdersService);
  ordersApi = harness.app.get<OrdersApi>(ORDERS_API);
  inventory = harness.app.get<InventoryApi>(INVENTORY_API);
}, 420_000);

afterAll(async () => {
  await harness?.close();
}, 60_000);

function request(): AuditableRequest {
  const value = {} as AuditableRequest;
  attachScope(value, 'update', 'Order', { kind: 'all' });
  return value;
}

function context(): ActiveContext {
  return {
    orgId: ORG_A,
    userId: SYSTEM_USER,
    isSuperAdmin: false,
    roles: ['org_admin'],
    branchIds: [],
    branchIdsByRole: {},
    requestId: 'default-courier-test',
  };
}

async function party(code: string, name: string): Promise<string> {
  return withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, async (tx) => {
    const row = await ordersApi.ensureCourierParty(tx, ORG_A, { code, name });
    return row.id;
  });
}

async function setZones(byCode: Readonly<Record<string, string | null>>): Promise<void> {
  await withSystem(
    async (tx) => {
      for (const [code, courierId] of Object.entries(byCode)) {
        await tx.execute(sql`
          update sales.delivery_zones set default_courier_id = ${courierId}::uuid
          where org_id = ${ORG_A} and code = ${code}
        `);
      }
    },
    { orgId: ORG_A },
  );
}

async function zones(): Promise<Record<string, string | null>> {
  const rows = await withSystem(
    async (tx) => [
      ...(await tx.execute<{ code: string; default_courier_id: string | null }>(sql`
        select code, default_courier_id from sales.delivery_zones
        where org_id = ${ORG_A} order by code
      `)),
    ],
    { orgId: ORG_A },
  );
  return Object.fromEntries(rows.map((row) => [row.code, row.default_courier_id]));
}

/** A shipped order that names no courier, in this zone (or none): an older order, say. */
async function shippedWithNoCourier(zoneCode: string | null): Promise<string> {
  const location = await warehouseId(ORG_A);
  const { skus } = await seedProductWithSkus(ORG_A, `dflt${randomUUID().slice(0, 6)}`, 1);
  const skuId = skus[0]?.id ?? '';
  const actor = { orgId: ORG_A, userId: SYSTEM_USER };
  await withOrg(actor, (tx) =>
    inventory.receiveSupply(tx, actor, {
      supplyId: randomUUID(),
      supplierId: randomUUID(),
      locationId: location,
      branchId: null,
      occurredAt: new Date(),
      lines: [{ skuId, qty: 1, unitCostPoisha: poisha(40_000n) }],
    }),
  );
  const customerId = await seedCustomer(ORG_A, {
    phoneE164: '+8801712345601',
    name: 'Nusrat Jahan',
  });
  const created = await orders.create(context(), request(), {
    channel: 'phone',
    customerId,
    locationId: location,
    courierId: await ownRiderCourier(ORG_A),
    deliveryChargePoisha: '6000',
    lines: [{ skuId, qty: 1, unitPricePoisha: '150000' }],
  });
  await orders.confirm(context(), request(), created.id);
  // The hub's order of work (D-928): its label printed and the order packed before the Ship.
  await printLabelsForTest({ orgId: ORG_A, orderId: created.id, userId: SYSTEM_USER });
  await orders.transition(context(), request(), created.id, 'pack');
  await orders.transition(context(), request(), created.id, 'ship');
  await withSystem(
    (tx) =>
      tx.execute(sql`
        update sales.orders
        set courier_id = null,
            delivery_zone_id = (select id from sales.delivery_zones
                                where org_id = ${ORG_A} and code = ${zoneCode})
        where org_id = ${ORG_A} and id = ${created.id}
      `),
    { orgId: ORG_A },
  );
  return created.id;
}

/** The party the delivery's courier receivable was debited against. */
async function receivableParty(orderId: string): Promise<string | null | undefined> {
  const rows = await withSystem(
    async (tx) =>
      tx.execute<{ party_id: string | null }>(sql`
        select l.party_id from ledger.journal_lines l
        join ledger.journals j on j.org_id = l.org_id and j.id = l.journal_id
        join ledger.accounts a on a.org_id = l.org_id and a.id = l.account_id
        where l.org_id = ${ORG_A} and j.source_id = ${orderId}
          and a.subtype = 'courier_receivable' and l.debit_poisha > 0
      `),
    { orgId: ORG_A },
  );
  return rows[0]?.party_id;
}

describe('a delivery that names no courier', () => {
  it('is posted against §9’s default, not against Carrybee added beside it', async () => {
    const ownRider = await ownRiderCourier(ORG_A);
    // Added in Settings → Couriers without the default switch, only so it can be chosen.
    const carrybee = await party('carrybee', 'Carrybee');
    expect((await zones()).inside_dhaka).toBe(ownRider);

    // Its own zone names the own rider.
    const inZone = await shippedWithNoCourier('inside_dhaka');
    await orders.transition(context(), request(), inZone, 'deliver');
    expect(await receivableParty(inZone)).toBe(ownRider);

    // Its zone names none (saved without a default): the courier the other zones name.
    await setZones({ outside_dhaka: null });
    const zoneWithout = await shippedWithNoCourier('outside_dhaka');
    await orders.transition(context(), request(), zoneWithout, 'deliver');
    expect(await receivableParty(zoneWithout)).toBe(ownRider);
    expect(await receivableParty(zoneWithout)).not.toBe(carrybee);
    await setZones({ outside_dhaka: ownRider });
  });

  it('is refused, not guessed, when nothing names one courier', async () => {
    const ownRider = await ownRiderCourier(ORG_A);
    const orderId = await shippedWithNoCourier(null);
    await setZones({ inside_dhaka: null, dhaka_suburbs: null, outside_dhaka: null });
    try {
      await expect(orders.transition(context(), request(), orderId, 'deliver')).rejects.toThrow(
        /names no courier/,
      );
      expect(await receivableParty(orderId)).toBeUndefined();
    } finally {
      await setZones({ inside_dhaka: ownRider, dhaka_suburbs: ownRider, outside_dhaka: ownRider });
    }
  });
});

describe('making a courier the default', () => {
  it('serves two changes at once one after the other, so the zones are never left split', async () => {
    const pathao = await party('pathao', 'Pathao');
    const steadfast = await party('steadfast', 'Steadfast');
    const carrybee = await party('carrybee', 'Carrybee');
    await setZones({ inside_dhaka: pathao, dhaka_suburbs: steadfast, outside_dhaka: steadfast });

    // A makes Carrybee the default and holds its transaction open.
    let changed!: () => void;
    const aChanged = new Promise<void>((resolve) => (changed = resolve));
    let release!: () => void;
    const aMayCommit = new Promise<void>((resolve) => (release = resolve));
    const first = withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, async (tx) => {
      await ordersApi.setDefaultCourier(tx, ORG_A, carrybee);
      changed();
      await aMayCommit;
    });
    await aChanged;

    // B makes Pathao the default meanwhile: inside_dhaka already names Pathao in its snapshot.
    const second = withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, (tx) =>
      ordersApi.setDefaultCourier(tx, ORG_A, pathao),
    );
    // Until B is waiting on A's locks (or a few seconds, which would only weaken the test).
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const waiting = await withSystem(
        async (tx) =>
          (
            await tx.execute<{ waiting: number }>(sql`
              select count(*)::int as waiting from pg_locks l
              join pg_stat_activity s on s.pid = l.pid
              where not l.granted and s.datname = current_database()
            `)
          )[0]?.waiting ?? 0,
        { orgId: ORG_A },
      );
      if (waiting > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    release();
    await first;
    const { before } = await second;

    // B came second and saw A's change: every zone is Pathao's, and Pathao is the default.
    expect(new Set(before.map((zone) => zone.courierId))).toEqual(new Set([carrybee]));
    expect(new Set(Object.values(await zones()))).toEqual(new Set([pathao]));
    const state = await withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, (tx) =>
      ordersApi.defaultCourierState(tx, ORG_A),
    );
    expect(state).toMatchObject({ courierId: pathao, mixed: false });

    const ownRider = await ownRiderCourier(ORG_A);
    await setZones({ inside_dhaka: ownRider, dhaka_suburbs: ownRider, outside_dhaka: ownRider });
    await clearBrandDefault();
  });

  it('says when the active zones name different couriers', async () => {
    const ownRider = await ownRiderCourier(ORG_A);
    const pathao = await party('pathao', 'Pathao');
    await setZones({ inside_dhaka: pathao });
    const state = await withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, (tx) =>
      ordersApi.defaultCourierState(tx, ORG_A),
    );
    expect(state).toEqual({ courierId: null, mixed: true, activeZones: 3 });
    await setZones({ inside_dhaka: ownRider });
  });
});

describe('a brand whose zones name no courier (D-952)', () => {
  it('keeps the default chosen in Settings → Couriers, and gives it to each new order', async () => {
    const ownRider = await ownRiderCourier(ORG_A);
    const steadfast = await party('steadfast', 'Steadfast');
    // Elysiam's case: no active zone at all.
    await setZonesActive(false);
    try {
      const { brandDefaultBefore } = await withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, (tx) =>
        ordersApi.setDefaultCourier(tx, ORG_A, steadfast),
      );
      expect(brandDefaultBefore).toBeNull();
      const state = await withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, (tx) =>
        ordersApi.defaultCourierState(tx, ORG_A),
      );
      // Was `null` with "this brand has no active delivery zone": the refusal the owner saw.
      expect(state).toEqual({ courierId: steadfast, mixed: false, activeZones: 0 });

      // Zones back, naming no courier: a new order is given the brand's default, not none.
      await setZonesActive(true);
      await setZones({ inside_dhaka: null, dhaka_suburbs: null, outside_dhaka: null });
      const orderId = await newOrderWithoutCourier();
      expect(await orderCourier(orderId)).toBe(steadfast);

      // A zone saved naming another courier: the zones decide now, and the chosen default is
      // forgotten, so the screen and new orders never name different couriers.
      await orders.upsertZone(context(), request(), {
        code: 'inside_dhaka',
        nameEn: 'Inside Dhaka',
        chargePoisha: '6000',
        defaultCourierId: ownRider,
      });
      const kept = await withOrg({ orgId: ORG_A, userId: SYSTEM_USER }, (tx) =>
        ordersApi.defaultCourierState(tx, ORG_A),
      );
      expect(kept.courierId).not.toBe(steadfast);
      expect(await newOrderWithoutCourier().then(orderCourier)).toBe(ownRider);
    } finally {
      await setZonesActive(true);
      await setZones({ inside_dhaka: ownRider, dhaka_suburbs: ownRider, outside_dhaka: ownRider });
      await clearBrandDefault();
    }
  });
});

describe('an address written as one line, with the zone picked (D-953)', () => {
  it('saves the order with no district or thana, at the picked zone’s charge', async () => {
    const location = await warehouseId(ORG_A);
    const { skus } = await seedProductWithSkus(ORG_A, `d953${randomUUID().slice(0, 6)}`, 1);
    const skuId = skus[0]?.id ?? '';
    const actor = { orgId: ORG_A, userId: SYSTEM_USER };
    await withOrg(actor, (tx) =>
      inventory.receiveSupply(tx, actor, {
        supplyId: randomUUID(),
        supplierId: randomUUID(),
        locationId: location,
        branchId: null,
        occurredAt: new Date(),
        lines: [{ skuId, qty: 1, unitCostPoisha: poisha(40_000n) }],
      }),
    );
    const zone = await withSystem(
      async (tx) =>
        (
          await tx.execute<{ id: string; charge_poisha: string }>(sql`
            select id, charge_poisha::text from sales.delivery_zones
            where org_id = ${ORG_A} and code = 'outside_dhaka'
          `)
        )[0],
      { orgId: ORG_A },
    );
    expect(zone).toBeDefined();

    const created = await orders.create(context(), request(), {
      channel: 'phone',
      customer: { phone: '01712345953', name: 'Sadia Islam' },
      shipTo: { addressLine: 'House 12, Road 5, Uttara Sector 7, Dhaka' },
      deliveryZoneId: zone?.id ?? '',
      locationId: location,
      lines: [{ skuId, qty: 1, unitPricePoisha: '150000' }],
    });

    const row = await withSystem(
      async (tx) =>
        (
          await tx.execute<{
            ship_district_id: number | null;
            ship_thana_id: number | null;
            ship_address_line: string;
            delivery_zone_id: string | null;
            delivery_charge_poisha: string;
          }>(sql`
            select ship_district_id, ship_thana_id, ship_address_line, delivery_zone_id,
                   delivery_charge_poisha::text
            from sales.orders where org_id = ${ORG_A} and id = ${created.id}
          `)
        )[0],
      { orgId: ORG_A },
    );
    expect(row).toMatchObject({
      ship_district_id: null,
      ship_thana_id: null,
      ship_address_line: 'House 12, Road 5, Uttara Sector 7, Dhaka',
      delivery_zone_id: zone?.id,
      delivery_charge_poisha: zone?.charge_poisha,
    });

    // What a courier is sent: the one line, with no district or thana to refuse it over.
    const snapshot = await withOrg(actor, (tx) => ordersApi.bookingSnapshot(tx, ORG_A, created.id));
    expect(snapshot).toMatchObject({
      district: '',
      thana: '',
      addressLine: 'House 12, Road 5, Uttara Sector 7, Dhaka',
    });
  });

  it('refuses a district without its thana', async () => {
    await expect(
      orders.create(context(), request(), {
        channel: 'phone',
        customer: { phone: '01712345954', name: 'Rafiq Ahmed' },
        shipTo: { addressLine: 'House 3, Road 1', districtId: 1 },
        deliveryChargePoisha: '6000',
        lines: [{ skuId: randomUUID(), qty: 1 }],
      }),
    ).rejects.toThrow(/thana/);
  });
});

async function clearBrandDefault(): Promise<void> {
  await withSystem(
    (tx) =>
      tx.execute(sql`
        delete from org.settings where org_id = ${ORG_A} and key = 'orders.default_courier'
      `),
    { orgId: ORG_A },
  );
}

async function setZonesActive(active: boolean): Promise<void> {
  await withSystem(
    (tx) =>
      tx.execute(
        sql`update sales.delivery_zones set is_active = ${active} where org_id = ${ORG_A}`,
      ),
    { orgId: ORG_A },
  );
}

async function orderCourier(orderId: string): Promise<string | null | undefined> {
  const rows = await withSystem(
    async (tx) =>
      tx.execute<{ courier_id: string | null }>(sql`
        select courier_id from sales.orders where org_id = ${ORG_A} and id = ${orderId}
      `),
    { orgId: ORG_A },
  );
  return rows[0]?.courier_id;
}

/** A new order taken with no courier named, as the desk and the website take one. */
async function newOrderWithoutCourier(): Promise<string> {
  const location = await warehouseId(ORG_A);
  const { skus } = await seedProductWithSkus(ORG_A, `dnew${randomUUID().slice(0, 6)}`, 1);
  const skuId = skus[0]?.id ?? '';
  const actor = { orgId: ORG_A, userId: SYSTEM_USER };
  await withOrg(actor, (tx) =>
    inventory.receiveSupply(tx, actor, {
      supplyId: randomUUID(),
      supplierId: randomUUID(),
      locationId: location,
      branchId: null,
      occurredAt: new Date(),
      lines: [{ skuId, qty: 1, unitCostPoisha: poisha(40_000n) }],
    }),
  );
  const customerId = await seedCustomer(ORG_A, {
    phoneE164: '+8801712345601',
    name: 'Nusrat Jahan',
  });
  const created = await orders.create(context(), request(), {
    channel: 'phone',
    customerId,
    locationId: location,
    deliveryChargePoisha: '6000',
    lines: [{ skuId, qty: 1, unitPricePoisha: '150000' }],
  });
  return created.id;
}
