import { randomUUID } from 'node:crypto';

import { SEED_ORG_IDS, withGlobal, withOrg, withSystem } from '@elysium/db';
import { poisha } from '@elysium/domain';
import { sql } from 'drizzle-orm';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { attachScope } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { JobsRuntime } from '../../platform/jobs/jobs.runtime.js';
import { startHttpHarness, type HttpHarness, type RoleClient } from '../../testing/http-harness.js';
import { printLabelsForTest } from '../../testing/labels.js';
import { CourierAccountsService } from '../courier/accounts.service.js';
import {
  COURIER_ADAPTERS,
  type CourierAdapterRegistry,
} from '../courier/adapters/courier-adapter.js';
import { FakeCourierAdapter } from '../courier/adapters/fake.adapter.js';
import { BookingService } from '../courier/booking.service.js';
import { resetCourierEnv } from '../courier/courier.config.js';
import { COURIER_QUEUE_DEFINITIONS } from '../courier/courier.queues.js';
import {
  makeBankWallet,
  makeCourier,
  makeLocation,
  statementCsv,
} from '../courier/courier.testing.js';
import { SettlementsService } from '../courier/settlements.service.js';
import { CourierSyncService } from '../courier/sync.service.js';
import { INVENTORY_API, type InventoryApi } from '../inventory/inventory.api.js';
import {
  seedProductWithSkus,
  warehouseId,
  type SeededSku,
} from '../inventory/inventory.testing.js';
import { PACKING_QUEUE_DEFINITIONS } from '../packing/packing.queues.js';
import { ReturnStationService } from '../packing/return-station.service.js';
import { OrdersService } from './orders.service.js';
import {
  balancesBySubtype,
  seedCustomer,
  stockAt,
  trialBalanceDifference,
} from './orders.testing.js';
import { TakebacksService } from './takebacks.service.js';

/**
 * An exchange settled at the door, on real Postgres (D-1072), through the attach's own route.
 *
 * The owner's case, ELY-2612-00018 and -00377: A (two XL shirts) was exchanged the old way by B (two
 * other shirts) at full price, B's COD cut from Tk 1,098 to Tk 100 at the courier by phone. At the
 * door the buyer kept one of each; the rider brought back the other two (one old, one new) in one
 * bag and collected Tk 100.
 *
 * 1. **Settled to nothing.** A becomes `exchange`, B keeps its one shirt; Customer advance holds
 *    nothing, the courier owes Tk 100 for B (a statement for Tk 100 matches with no exception), and
 *    the hub opens the whole bag by B's label as one return and puts both shirts back on the shelf.
 * 2. **The rider took the whole COD.** The buyer is owed both shirts' Tk 998, credited at the
 *    receipt.
 * 3. **What is refused.** A sales agent changing what is owed, a B not delivered, every piece of B
 *    back, a collection above what the courier owes, and one item on both sides.
 *
 * Each scenario has its own brand: the balances are Σ over a brand's journal lines.
 */

const ORG_DOOR = SEED_ORG_IDS['elysium-lifestyle-bd'] ?? '';
const ORG_FULL = SEED_ORG_IDS.orvo ?? '';
const ORG_RULES = SEED_ORG_IDS.beownz ?? '';
const ORG_SHORT = SEED_ORG_IDS['oura-lifestyle'] ?? '';

const AGENT = `usr_d1072_agent_${randomUUID().slice(0, 6)}`;
const HUB = `usr_d1072_hub_${randomUUID().slice(0, 6)}`;
const WEBHOOK_SECRET = 'a-webhook-secret-of-sufficient-length';

const PRICE = 49_900n;
const OLD_COST = 30_000n;
const NEW_COST = 31_000n;
const DELIVERY_A = 8_000n;
const DELIVERY_B = 10_000n;

let harness: HttpHarness;
let jobs: JobsRuntime | undefined;
let orders: OrdersService;
let takebacks: TakebacksService;
let station: ReturnStationService;
let booking: BookingService;
let sync: CourierSyncService;
let settlements: SettlementsService;
let inventory: InventoryApi;
let fake: FakeCourierAdapter;

beforeAll(async () => {
  process.env.COURIER_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString('base64');
  resetCourierEnv();
  harness = await startHttpHarness('d1072-exchange-door');
  jobs = await JobsRuntime.start({
    role: 'worker',
    connectionString: harness.database.ownerUrl,
    appRole: 'erp_app',
    queues: [...COURIER_QUEUE_DEFINITIONS, ...PACKING_QUEUE_DEFINITIONS],
    logger: pino({ level: 'silent' }),
    pollingIntervalSeconds: 0.5,
  });
  await withGlobal(async (tx) => {
    for (const [id, name] of [
      [AGENT, 'D-1072 agent'],
      [HUB, 'D-1072 hub'],
    ] as const) {
      await tx.execute(sql`
        insert into iam.users (id, email, name, email_verified)
        values (${id}, ${`${id}@example.invalid`}, ${name}, true)
        on conflict (id) do nothing
      `);
    }
  });
  orders = harness.app.get(OrdersService);
  takebacks = harness.app.get(TakebacksService);
  station = harness.app.get(ReturnStationService);
  booking = harness.app.get(BookingService);
  sync = harness.app.get(CourierSyncService);
  settlements = harness.app.get(SettlementsService);
  inventory = harness.app.get<InventoryApi>(INVENTORY_API);
  const registered = harness.app.get<CourierAdapterRegistry>(COURIER_ADAPTERS).get('fake');
  if (!(registered instanceof FakeCourierAdapter)) throw new Error('no fake courier');
  fake = registered;
  fake.reset();
}, 420_000);

afterAll(async () => {
  await jobs?.stop();
  await harness?.close();
}, 60_000);

function request(): AuditableRequest {
  const value = { headers: {} } as unknown as AuditableRequest;
  attachScope(value, 'update', 'Order', { kind: 'all' });
  return value;
}

function context(
  orgId: string,
  userId: string,
  roles: ActiveContext['roles'] = ['org_admin'],
): ActiveContext {
  return {
    orgId,
    userId,
    isSuperAdmin: false,
    roles,
    branchIds: [],
    branchIdsByRole: {},
    requestId: randomUUID(),
  };
}

const agent = (orgId: string) => context(orgId, AGENT);
const hub = (orgId: string) => context(orgId, HUB, ['org_admin', 'warehouse']);

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    const found: string[] = [];
    for (let current: unknown = error; current instanceof Error; current = current.cause) {
      found.push(current.message);
      const response = (current as { response?: { code?: string; detail?: string } }).response;
      if (response?.code !== undefined) found.push(response.code);
      if (response?.detail !== undefined) found.push(response.detail);
    }
    return found.join(' | ');
  }
  return 'not refused';
}

type Json = Record<string, unknown>;

async function call(
  actor: RoleClient,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: Json; text: string }> {
  const response = await actor.client.request(method, url, body === undefined ? {} : { body });
  const parsed = response.body === '' ? {} : (JSON.parse(response.body) as Json);
  return { status: response.statusCode, body: parsed, text: response.body };
}

interface Scene {
  readonly orgId: string;
  readonly location: string;
  readonly damaged: string;
  readonly customerId: string;
  readonly courierId: string;
  readonly accountId: string;
  readonly walletId: string;
  /** A's two shirts (0160-XL, 0295-XL) and B's two (0221-XL, 0224-XL). */
  readonly a1: SeededSku;
  readonly a2: SeededSku;
  readonly b1: SeededSku;
  readonly b2: SeededSku;
}

async function scene(orgId: string, slug: string): Promise<Scene> {
  const { skus } = await seedProductWithSkus(orgId, slug, 4);
  const [a1, a2, b1, b2] = skus;
  if (a1 === undefined || a2 === undefined || b1 === undefined || b2 === undefined) {
    throw new Error('no SKUs seeded');
  }
  const courierId = await makeCourier(orgId, 'fake', 'Fake Courier');
  const walletId = await makeBankWallet(orgId);
  const account = await harness.app
    .get(CourierAccountsService)
    .upsert(context(orgId, AGENT), request(), {
      courierId,
      providerCode: 'fake',
      label: 'Fake Courier (sandbox)',
      mode: 'sandbox',
      webhookSecret: WEBHOOK_SECRET,
      pollAfterHours: 1,
      settlementWalletId: walletId,
      isActive: true,
    });
  const place: Scene = {
    orgId,
    location: await warehouseId(orgId),
    damaged: await makeLocation(orgId, { code: 'DAMAGED', name: 'Damaged shelf', kind: 'damaged' }),
    customerId: await seedCustomer(orgId, { phoneE164: '+8801712345683', name: 'Sifat Rahman' }),
    courierId,
    accountId: account.id,
    walletId,
    a1,
    a2,
    b1,
    b2,
  };
  const actor = { orgId, userId: AGENT };
  await withOrg(actor, (tx) =>
    inventory.receiveSupply(tx, actor, {
      supplyId: randomUUID(),
      supplierId: randomUUID(),
      locationId: place.location,
      branchId: null,
      occurredAt: new Date(),
      lines: [
        { skuId: a1.id, qty: 10, unitCostPoisha: poisha(OLD_COST) },
        { skuId: a2.id, qty: 10, unitCostPoisha: poisha(OLD_COST) },
        { skuId: b1.id, qty: 10, unitCostPoisha: poisha(NEW_COST) },
        { skuId: b2.id, qty: 10, unitCostPoisha: poisha(NEW_COST) },
      ],
    }),
  );
  return place;
}

async function courierSays(place: Scene, consignmentNo: string, rawStatus: string) {
  fake.advance(consignmentNo, rawStatus);
  const accepted = await sync.acceptWebhook({
    orgId: place.orgId,
    providerCode: 'fake',
    headers: { 'x-fake-courier-secret': WEBHOOK_SECRET, 'content-type': 'application/json' },
    raw: Buffer.from(JSON.stringify(fake.webhookBody(consignmentNo)), 'utf8'),
  });
  if (accepted.deliveryId === null) throw new Error('the webhook was not accepted');
  await sync.runWebhook({
    orgId: place.orgId,
    payload: { deliveryId: accepted.deliveryId, courierAccountId: place.accountId },
  });
}

/** A two-shirt order, booked, packed and handed over, as both orders of an old exchange were. */
async function sent(
  place: Scene,
  skus: readonly SeededSku[],
  delivery: bigint,
  /** The order discount an agent typed: the old way's exchange credit. */
  discount?: bigint,
) {
  const created = await orders.create(agent(place.orgId), request(), {
    channel: 'phone',
    customerId: place.customerId,
    locationId: place.location,
    courierId: place.courierId,
    deliveryChargePoisha: delivery.toString(),
    lines: skus.map((sku) => ({ skuId: sku.id, qty: 1, unitPricePoisha: PRICE.toString() })),
    ...(discount === undefined ? {} : { discountPoisha: discount.toString() }),
  });
  await orders.transition(agent(place.orgId), request(), created.id, 'confirm');
  const actor = { orgId: place.orgId, userId: AGENT };
  const reserved = await withOrg(actor, (tx) =>
    booking.reserveConsignment(tx, actor, { orderId: created.id }),
  );
  await booking.runBooking({
    orgId: place.orgId,
    payload: { consignmentId: reserved.consignmentId, orderId: created.id, actorUserId: AGENT },
  });
  const consignmentNo = (await parcelOf(place.orgId, created.id)).consignment_no;
  await printLabelsForTest({ orgId: place.orgId, orderId: created.id, userId: AGENT });
  await orders.transition(agent(place.orgId), request(), created.id, 'pack', {
    courierId: place.courierId,
  });
  await orders.transition(agent(place.orgId), request(), created.id, 'ship', {
    courierId: place.courierId,
  });
  return { id: created.id, orderNo: created.orderNo, consignmentNo };
}

/** Both orders out and delivered, as the owner found them. */
async function delivered(place: Scene) {
  const a = await sent(place, [place.a1, place.a2], DELIVERY_A);
  await courierSays(place, a.consignmentNo, 'handed_to_customer');
  const b = await sent(place, [place.b1, place.b2], DELIVERY_B);
  await courierSays(place, b.consignmentNo, 'handed_to_customer');
  return { a, b };
}

async function parcelOf(orgId: string, orderId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ id: string; consignment_no: string; owed: string }>(sql`
        select c.id, c.consignment_no,
               (coalesce(c.collected_poisha, 0) + coalesce((
                 select sum(a.amount_poisha) from courier.collection_adjustments a
                 where a.org_id = c.org_id and a.consignment_id = c.id), 0))::text as owed
        from courier.consignments c where c.org_id = ${orgId} and c.order_id = ${orderId}
        order by c.created_at desc limit 1
      `),
    { orgId },
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no parcel');
  return row;
}

async function orderStatus(orgId: string, orderId: string): Promise<string> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ status: string }>(sql`
        select status::text as status from sales.orders where org_id = ${orgId} and id = ${orderId}
      `),
    { orgId },
  );
  return rows[0]?.status ?? 'none';
}

async function lineIds(orgId: string, orderId: string): Promise<Map<string, string>> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ id: string; sku_id: string }>(sql`
        select id, sku_id from sales.order_lines where org_id = ${orgId} and order_id = ${orderId}
      `),
    { orgId },
  );
  return new Map(rows.map((row) => [row.sku_id, row.id]));
}

async function counts(orgId: string, orderId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ delivered: number; returned: number }>(sql`
        select sum(delivered_qty)::int as delivered, sum(returned_qty)::int as returned
        from sales.order_lines where org_id = ${orgId} and order_id = ${orderId}
      `),
    { orgId },
  );
  return rows[0];
}

async function takebackOf(orgId: string, orderId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{
        id: string;
        status: string;
        credit_poisha: string;
        leftover_poisha: string | null;
        swapped_at: Date | null;
      }>(sql`
        select id, status, credit_poisha::text as credit_poisha,
               leftover_poisha::text as leftover_poisha, swapped_at
        from sales.order_takebacks where org_id = ${orgId} and order_id = ${orderId}
      `),
    { orgId },
  );
  return rows[0];
}

async function journalKeys(orgId: string, takebackId: string): Promise<string[]> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ key: string }>(sql`
        select idempotency_key as key from ledger.journals
        where org_id = ${orgId} and source_type = 'order_takeback' and source_id = ${takebackId}
        order by idempotency_key
      `),
    { orgId },
  );
  return rows.map((row) => row.key);
}

async function creditOwed(orgId: string, customerId: string): Promise<bigint> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ total: string }>(sql`
        select coalesce(sum(balance_poisha), 0)::text as total from sales.buyer_credit_balances
        where org_id = ${orgId} and customer_id = ${customerId}
      `),
    { orgId },
  );
  return BigInt(rows[0]?.total ?? '0');
}

/** The rider's bag at the station, opened by a label, with the pieces counted by hand. */
async function receiveBag(place: Scene, code: string, pieces: readonly SeededSku[]) {
  const opened = await station.open(hub(place.orgId), request(), { code });
  const id = opened.session.id;
  if (opened.lots.recording === null) {
    await station.bag(hub(place.orgId), request(), id, { scanId: randomUUID(), action: 'open' });
  }
  for (const piece of pieces) {
    await station.addByHand(hub(place.orgId), request(), id, {
      scanId: randomUUID(),
      skuId: piece.id,
    });
  }
  return {
    opened,
    received: await station.receive(hub(place.orgId), request(), id, {
      damaged: [],
      returnReason: 'size_issue',
      reason: 'The exchange rider’s bag.',
      damagedLocationId: place.damaged,
    }),
  };
}

const balance = (map: ReadonlyMap<string, bigint>, subtype: string) => map.get(subtype) ?? 0n;

describe('D-1072: an exchange settled at the door', () => {
  /*
   * ELY-2612-00018 and -00377, in poisha:
   *
   *   A   0160-XL, 0295-XL @ 49,900, delivery 8,000 → collected 107,800
   *   B   0221-XL, 0224-XL @ 49,900, delivery 10,000 → booked collected 109,800 (COD cut to
   *       10,000 at the courier by phone)
   *   door: 0160 (A) and 0224 (B) back, the rider collected 10,000
   *       swapped  Dr Sales 49,900 / Cr Customer advance 49,900; Dr GIT 30,000 / Cr COGS 30,000
   *       refused  Dr Sales 49,900 / Cr Customer advance 49,900; Dr GIT 31,000 / Cr COGS 31,000
   *       door     Dr Customer advance 99,800 / Cr Courier receivable 99,800
   *   receipt  Dr Inventory 61,000 / Cr GIT 61,000
   *
   * Customer advance nothing, the courier owes 10,000 for B, two shirts sold.
   */
  it('settles to nothing, matches the courier’s Tk 100, and the hub takes the whole bag', async () => {
    const place = await scene(ORG_DOOR, 'd1072door');
    const { a, b } = await delivered(place);
    expect((await parcelOf(place.orgId, b.id)).owed).toBe('109800');

    const admin = await harness.asRole('org_admin', place.orgId);
    const candidates = await call(admin, 'GET', `/v1/orders/${a.id}/exchange-candidates`);
    expect(candidates.status, candidates.text).toBe(200);
    const [candidate] = candidates.body.items as {
      id: string;
      courierOwedPoisha: string | null;
      courierSettled: boolean;
      lines: { orderLineId: string; deliveredQty: number }[];
      refusal: string | null;
    }[];
    expect(candidate).toMatchObject({
      id: b.id,
      courierOwedPoisha: '109800',
      courierSettled: false,
      refusal: null,
    });
    expect(candidate?.lines.map((line) => line.deliveredQty)).toEqual([1, 1]);

    const before = await balancesBySubtype(place.orgId);
    const stockA1 = await stockAt(place.orgId, place.a1.id, place.location);
    const stockB2 = await stockAt(place.orgId, place.b2.id, place.location);
    const aLines = await lineIds(place.orgId, a.id);
    const bLines = await lineIds(place.orgId, b.id);
    const settled = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: aLines.get(place.a1.id), qty: 1 }],
      exchangeReturnLines: [{ orderLineId: bLines.get(place.b2.id), qty: 1 }],
      collectedPoisha: '10000',
      returnReason: 'size_issue',
      note: 'Cod 100 taka exchange parcel',
      refundChoice: 'refund',
    });
    expect(settled.status, settled.text).toBe(201);

    // A is an exchange with one shirt kept; B keeps one shirt.
    expect(await orderStatus(place.orgId, a.id)).toBe('exchange');
    expect(await counts(place.orgId, a.id)).toEqual({ delivered: 1, returned: 1 });
    expect(await orderStatus(place.orgId, b.id)).toBe('delivered');
    expect(await counts(place.orgId, b.id)).toEqual({ delivered: 1, returned: 1 });
    const takeback = await takebackOf(place.orgId, a.id);
    expect(takeback).toMatchObject({
      status: 'open',
      credit_poisha: '99800',
      leftover_poisha: '0',
    });
    expect(takeback?.swapped_at).not.toBeNull();
    const takebackId = takeback?.id ?? '';
    expect(await journalKeys(place.orgId, takebackId)).toEqual([
      `order_takeback:${takebackId}:door`,
      `order_takeback:${takebackId}:refused`,
      `order_takeback:${takebackId}:swapped`,
    ]);

    // Nothing owed to the buyer; the courier owes what its rider collected.
    const after = await balancesBySubtype(place.orgId);
    expect(balance(after, 'customer_advance')).toBe(balance(before, 'customer_advance'));
    expect(balance(after, 'courier_receivable') - balance(before, 'courier_receivable')).toBe(
      -99_800n,
    );
    expect(balance(after, 'sales_revenue') - balance(before, 'sales_revenue')).toBe(99_800n);
    expect(balance(after, 'goods_in_transit') - balance(before, 'goods_in_transit')).toBe(61_000n);
    expect(balance(after, 'cogs') - balance(before, 'cogs')).toBe(-61_000n);
    expect(balance(after, 'sales_discounts')).toBe(balance(before, 'sales_discounts'));
    expect((await parcelOf(place.orgId, b.id)).owed).toBe('10000');
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    // The courier's statement for Tk 100 matches: no exception, no new difference.
    const statement = await settlements.import(agent(place.orgId), request(), {
      courierId: place.courierId,
      walletId: place.walletId,
      fileName: 'fake-2026-12-16-S9001.csv',
      fileBase64: statementCsv([
        { consignmentNo: b.consignmentNo, invoice: b.orderNo, cod: '100.00' },
      ]).toString('base64'),
    });
    expect(statement.matchedRowCount).toBe(1);
    expect(statement.exceptionCount).toBe(0);

    // The hub opens the bag by B's label as one return, lists B's refused shirt, and takes both.
    const { opened, received } = await receiveBag(place, b.consignmentNo, [place.a1, place.b2]);
    expect(opened.lines.map((line) => line.skuId).sort()).toEqual(
      [place.a1.id, place.b2.id].sort(),
    );
    expect(received.session.status).toBe('completed');
    expect((await takebackOf(place.orgId, a.id))?.status).toBe('received');
    expect(await stockAt(place.orgId, place.a1.id, place.location)).toEqual({
      onHand: stockA1.onHand + 1,
      reserved: stockA1.reserved,
    });
    expect(await stockAt(place.orgId, place.b2.id, place.location)).toEqual({
      onHand: stockB2.onHand + 1,
      reserved: stockB2.reserved,
    });
    const end = await balancesBySubtype(place.orgId);
    expect(balance(end, 'goods_in_transit')).toBe(balance(before, 'goods_in_transit'));
    expect(balance(end, 'inventory') - balance(before, 'inventory')).toBe(61_000n);
    expect(balance(end, 'customer_advance')).toBe(balance(before, 'customer_advance'));
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);

  it('owes the buyer both shirts when the rider took the whole COD', async () => {
    const place = await scene(ORG_FULL, 'd1072full');
    const { a, b } = await delivered(place);
    const aLines = await lineIds(place.orgId, a.id);
    const bLines = await lineIds(place.orgId, b.id);
    const before = await balancesBySubtype(place.orgId);
    await takebacks.attachExchange(agent(place.orgId), request(), a.id, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: aLines.get(place.a1.id) ?? '', qty: 1 }],
      exchangeReturnLines: [{ orderLineId: bLines.get(place.b2.id) ?? '', qty: 1 }],
      returnReason: 'size_issue',
      refundChoice: 'credit',
    });
    const takeback = await takebackOf(place.orgId, a.id);
    expect(takeback).toMatchObject({ credit_poisha: '99800', leftover_poisha: '99800' });
    expect(await journalKeys(place.orgId, takeback?.id ?? '')).toEqual([
      `order_takeback:${takeback?.id ?? ''}:refused`,
      `order_takeback:${takeback?.id ?? ''}:swapped`,
    ]);
    // Held for the buyer until the bag is in; the courier still owes the whole COD.
    const after = await balancesBySubtype(place.orgId);
    expect(balance(after, 'customer_advance') - balance(before, 'customer_advance')).toBe(-99_800n);
    expect((await parcelOf(place.orgId, b.id)).owed).toBe('109800');
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);
    await receiveBag(place, b.consignmentNo, [place.a1, place.b2]);
    expect(await creditOwed(place.orgId, place.customerId)).toBe(99_800n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);

  it('refuses a sales agent changing what is owed, and what the door cannot be', async () => {
    const place = await scene(ORG_RULES, 'd1072rules');
    const { a, b } = await delivered(place);
    const aLines = await lineIds(place.orgId, a.id);
    const bLines = await lineIds(place.orgId, b.id);
    const ask = {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: aLines.get(place.a1.id) ?? '', qty: 1 }],
      exchangeReturnLines: [{ orderLineId: bLines.get(place.b2.id) ?? '', qty: 1 }],
      collectedPoisha: '10000',
      returnReason: 'size_issue' as const,
      refundChoice: 'credit' as const,
    };
    const sales = context(place.orgId, AGENT, ['sales']);
    expect(await refusal(takebacks.attachExchange(sales, request(), a.id, ask))).toMatch(
      /admin or a branch manager settles it/,
    );
    expect(
      await refusal(
        takebacks.attachExchange(agent(place.orgId), request(), a.id, {
          ...ask,
          collectedPoisha: '109801',
        }),
      ),
    ).toMatch(/more than the courier owes/);
    expect(
      await refusal(
        takebacks.attachExchange(agent(place.orgId), request(), a.id, {
          ...ask,
          exchangeReturnLines: [
            { orderLineId: bLines.get(place.b1.id) ?? '', qty: 1 },
            { orderLineId: bLines.get(place.b2.id) ?? '', qty: 1 },
          ],
        }),
      ),
    ).toMatch(/Every piece of/);
    expect(
      await refusal(
        takebacks.attachExchange(agent(place.orgId), request(), a.id, {
          ...ask,
          exchangeReturnLines: [{ orderLineId: aLines.get(place.a2.id) ?? '', qty: 1 }],
        }),
      ),
    ).toMatch(/not on/);
    // Nothing of it stood: B is still nobody's exchange, and nothing posted.
    expect(await takebackOf(place.orgId, a.id)).toBeUndefined();
    expect((await parcelOf(place.orgId, b.id)).owed).toBe('109800');
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    // A B still on its way has no door yet.
    const c = await sent(place, [place.b1], DELIVERY_B);
    expect(
      await refusal(
        takebacks.attachExchange(agent(place.orgId), request(), a.id, {
          ...ask,
          exchangeOrderId: c.id,
          exchangeReturnLines: [
            { orderLineId: (await lineIds(place.orgId, c.id)).get(place.b1.id) ?? '', qty: 1 },
          ],
        }),
      ),
    ).toMatch(/nothing has happened at its door yet/);

    // One item on both sides: the station could not tell the pieces apart.
    const d = await sent(place, [place.a1, place.b1], DELIVERY_B);
    await courierSays(place, d.consignmentNo, 'handed_to_customer');
    expect(
      await refusal(
        takebacks.attachExchange(agent(place.orgId), request(), a.id, {
          ...ask,
          exchangeOrderId: d.id,
          exchangeReturnLines: [
            { orderLineId: (await lineIds(place.orgId, d.id)).get(place.a1.id) ?? '', qty: 1 },
          ],
        }),
      ),
    ).toMatch(/came back from both orders/);

    // Ledger audit C1: a statement that matched B, not posted yet, holds its figure.
    const statement = await settlements.import(agent(place.orgId), request(), {
      courierId: place.courierId,
      walletId: place.walletId,
      fileName: 'fake-2026-12-16-S9002.csv',
      fileBase64: statementCsv([
        { consignmentNo: b.consignmentNo, invoice: b.orderNo, cod: '1098.00' },
      ]).toString('base64'),
    });
    expect(statement.matchedRowCount).toBe(1);
    expect(
      await refusal(takebacks.attachExchange(agent(place.orgId), request(), a.id, ask)),
    ).toMatch(/statement is already imported/);
    expect((await parcelOf(place.orgId, b.id)).owed).toBe('109800');
  }, 300_000);

  /*
   * The old way with a discount: B took both shirts' Tk 998 off as an order discount, its COD the
   * Tk 100 delivery. At the door one shirt of each came back and the rider collected nothing.
   *
   *   swapped   Dr Sales 49,900 / Cr Customer advance 49,900
   *   attached  Dr Customer advance 99,800 / Cr Sales 99,800   (B's discount is the credit)
   *   refused   Dr Sales 49,900 / Cr Customer advance 49,900   (B's shirt at full price)
   *   door      Dr Sales discounts 10,000 / Cr Courier receivable 10,000   (the brand's loss)
   */
  it('spends a discount-type parcel’s discount and books the rider’s shortfall on the parcel', async () => {
    const place = await scene(ORG_SHORT, 'd1072short');
    const a = await sent(place, [place.a1, place.a2], DELIVERY_A);
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const b = await sent(place, [place.b1, place.b2], DELIVERY_B, 2n * PRICE);
    await courierSays(place, b.consignmentNo, 'handed_to_customer');
    expect((await parcelOf(place.orgId, b.id)).owed).toBe('10000');
    const aLines = await lineIds(place.orgId, a.id);
    const bLines = await lineIds(place.orgId, b.id);
    const before = await balancesBySubtype(place.orgId);
    await takebacks.attachExchange(agent(place.orgId), request(), a.id, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: aLines.get(place.a1.id) ?? '', qty: 1 }],
      exchangeReturnLines: [{ orderLineId: bLines.get(place.b2.id) ?? '', qty: 1 }],
      collectedPoisha: '0',
      returnReason: 'size_issue',
      refundChoice: 'credit',
    });
    const takeback = await takebackOf(place.orgId, a.id);
    expect(takeback).toMatchObject({ credit_poisha: '99800', leftover_poisha: '0' });
    const takebackId = takeback?.id ?? '';
    expect(await journalKeys(place.orgId, takebackId)).toEqual([
      `order_takeback:${takebackId}:attached`,
      `order_takeback:${takebackId}:door`,
      `order_takeback:${takebackId}:refused`,
      `order_takeback:${takebackId}:swapped`,
    ]);
    const after = await balancesBySubtype(place.orgId);
    expect(balance(after, 'customer_advance')).toBe(balance(before, 'customer_advance'));
    expect(balance(after, 'sales_discounts') - balance(before, 'sales_discounts')).toBe(10_000n);
    expect(balance(after, 'courier_receivable') - balance(before, 'courier_receivable')).toBe(
      -10_000n,
    );
    // A's two shirts sold at Tk 998 and B's at nothing: now one of each, both at Tk 499.
    expect(balance(after, 'sales_revenue')).toBe(balance(before, 'sales_revenue'));
    expect((await parcelOf(place.orgId, b.id)).owed).toBe('0');
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    // Ledger audit W1: the shortfall is the parcel's, so a later return of B's shirt bears it and
    // one of A's does not.
    const viewA = await takebacks.forOrder(agent(place.orgId), request(), a.id);
    const viewB = await takebacks.forOrder(agent(place.orgId), request(), b.id);
    expect(viewA.collectionDifferencePoisha).toBe('0');
    expect(viewB.collectionDifferencePoisha).toBe('10000');
  }, 300_000);
});
