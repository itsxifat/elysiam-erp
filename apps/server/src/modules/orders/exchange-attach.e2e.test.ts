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
import { makeBankWallet, makeCourier, makeLocation } from '../courier/courier.testing.js';
import { CourierSyncService } from '../courier/sync.service.js';
import { INVENTORY_API, type InventoryApi } from '../inventory/inventory.api.js';
import {
  seedProductWithSkus,
  warehouseId,
  type SeededSku,
} from '../inventory/inventory.testing.js';
import { PACKING_QUEUE_DEFINITIONS } from '../packing/packing.queues.js';
import { ReturnStationService } from '../packing/return-station.service.js';
import { ORDERS_API, type OrdersApi } from './orders.api.js';
import { OrdersService } from './orders.service.js';
import {
  balancesBySubtype,
  seedCustomer,
  stockAt,
  trialBalanceDifference,
} from './orders.testing.js';
import { TakebacksService } from './takebacks.service.js';

/**
 * D-1070 on real Postgres: an exchange made before M59 (the new pieces sent as an ordinary order B,
 * the old pieces' value taken off it as an order discount, the old pieces back with B's rider)
 * attached to the order it exchanged, through the real route, the real courier sync and the real
 * return station, every figure read back from the journal lines.
 *
 * - **Delivered B** (ELY-2612-00245 and -00367): attaching swaps at once. A becomes `exchange`,
 *   B's discount becomes its advance with its COD unchanged, nothing is owed to the buyer, sales
 *   do not move, the old pieces go to Goods in transit and the station puts them on the shelf by
 *   A's number. The trial balance stays 0.
 * - **B on its way**, with part of its discount kept as a discount: attaching posts nothing; the
 *   courier's delivered webhook swaps it as any exchange order's, and the leftover is the buyer's
 *   credit once the station receives the old pieces.
 * - **Partly delivered by the courier's word** (D-1073, ELY-2611-01318 and -2612-00170): the word a
 *   courier gives when it hands an exchange over, booked before outcome reviews with every piece
 *   kept. Attaching makes B delivered, posts nothing for it, and swaps at once. A real partial
 *   delivery is refused.
 * - **Refused**: another buyer's order, a cancelled one, an order placed before, more credit than
 *   the discount, and attaching twice.
 *
 * Each scenario has its own brand: the balances are Σ over a brand's journal lines.
 */

const ORG_DELIVERED = SEED_ORG_IDS['elysium-lifestyle-bd'] ?? '';
const ORG_ON_ITS_WAY = SEED_ORG_IDS.orvo ?? '';
const ORG_RULES = SEED_ORG_IDS.beownz ?? '';
const ORG_PARTLY = SEED_ORG_IDS['oura-lifestyle'] ?? '';
const ORG_REAL_PARTIAL = SEED_ORG_IDS['wear-x-clothing'] ?? '';

const AGENT = `usr_d1070_agent_${randomUUID().slice(0, 6)}`;
const HUB = `usr_d1070_hub_${randomUUID().slice(0, 6)}`;
const WEBHOOK_SECRET = 'a-webhook-secret-of-sufficient-length';

const PRICE = 49_900n;
const OLD_COST = 30_000n;
const NEW_COST = 31_000n;
const DELIVERY = 10_000n;

let harness: HttpHarness;
let jobs: JobsRuntime | undefined;
let orders: OrdersService;
let ordersApi: OrdersApi;
let takebacks: TakebacksService;
let station: ReturnStationService;
let booking: BookingService;
let sync: CourierSyncService;
let inventory: InventoryApi;
let fake: FakeCourierAdapter;

beforeAll(async () => {
  process.env.COURIER_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString('base64');
  resetCourierEnv();
  harness = await startHttpHarness('d1070-exchange-attach');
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
      [AGENT, 'D-1070 agent'],
      [HUB, 'D-1070 hub'],
    ] as const) {
      await tx.execute(sql`
        insert into iam.users (id, email, name, email_verified)
        values (${id}, ${`${id}@example.invalid`}, ${name}, true)
        on conflict (id) do nothing
      `);
    }
  });
  orders = harness.app.get(OrdersService);
  ordersApi = harness.app.get<OrdersApi>(ORDERS_API);
  takebacks = harness.app.get(TakebacksService);
  station = harness.app.get(ReturnStationService);
  booking = harness.app.get(BookingService);
  sync = harness.app.get(CourierSyncService);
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

/** The refusal's words and code, whichever layer raised it. */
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
const hub = (orgId: string) => context(orgId, HUB, ['org_admin', 'warehouse']);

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
  /** The XL shirt the buyer had and sent back. */
  readonly old: SeededSku;
  /** The L shirt sent out instead. */
  readonly fresh: SeededSku;
}

async function scene(orgId: string, slug: string): Promise<Scene> {
  const { skus } = await seedProductWithSkus(orgId, slug, 2);
  const [old, fresh] = skus;
  if (old === undefined || fresh === undefined) throw new Error('no SKUs seeded');
  const courierId = await makeCourier(orgId, 'fake', 'Fake Courier');
  const account = await harness.app
    .get(CourierAccountsService)
    .upsert(context(orgId, AGENT), request(), {
      courierId,
      providerCode: 'fake',
      label: 'Fake Courier (sandbox)',
      mode: 'sandbox',
      webhookSecret: WEBHOOK_SECRET,
      pollAfterHours: 1,
      settlementWalletId: await makeBankWallet(orgId),
      isActive: true,
    });
  const place: Scene = {
    orgId,
    location: await warehouseId(orgId),
    damaged: await makeLocation(orgId, { code: 'DAMAGED', name: 'Damaged shelf', kind: 'damaged' }),
    customerId: await seedCustomer(orgId, { phoneE164: '+8801712345682', name: 'Rafiq Islam' }),
    courierId,
    accountId: account.id,
    old,
    fresh,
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
        { skuId: old.id, qty: 10, unitCostPoisha: poisha(OLD_COST) },
        { skuId: fresh.id, qty: 10, unitCostPoisha: poisha(NEW_COST) },
      ],
    }),
  );
  return place;
}

async function courierSays(
  place: Scene,
  consignmentNo: string,
  rawStatus: string,
  options: { readonly collectedPoisha?: string } = {},
) {
  fake.advance(consignmentNo, rawStatus, options);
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

/**
 * An ordinary order, booked through the courier's API, packed and handed over: as both orders of
 * an old exchange were. `discount` is the order-level discount the agent typed.
 */
async function sent(
  place: Scene,
  input: {
    readonly sku: SeededSku;
    readonly qty: number;
    readonly discount?: bigint;
    readonly customerId?: string;
  },
) {
  const created = await orders.create(agent(place.orgId), request(), {
    channel: 'phone',
    customerId: input.customerId ?? place.customerId,
    locationId: place.location,
    courierId: place.courierId,
    deliveryChargePoisha: DELIVERY.toString(),
    lines: [{ skuId: input.sku.id, qty: input.qty, unitPricePoisha: PRICE.toString() }],
    ...(input.discount === undefined ? {} : { discountPoisha: input.discount.toString() }),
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
  const consignmentNo = (await orderRow(place.orgId, created.id)).consignment_no ?? '';
  expect(consignmentNo).not.toBe('');
  await printLabelsForTest({ orgId: place.orgId, orderId: created.id, userId: AGENT });
  await orders.transition(agent(place.orgId), request(), created.id, 'pack', {
    courierId: place.courierId,
  });
  await orders.transition(agent(place.orgId), request(), created.id, 'ship', {
    courierId: place.courierId,
  });
  return { id: created.id, orderNo: created.orderNo, consignmentNo };
}

async function orderRow(orgId: string, orderId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{
        status: string;
        discount_poisha: string;
        advance_paid_poisha: string;
        cod_amount_poisha: string;
        exchange_of_order_id: string | null;
        consignment_no: string | null;
      }>(sql`
        select o.status::text as status, o.discount_poisha::text as discount_poisha,
               o.advance_paid_poisha::text as advance_paid_poisha,
               o.cod_amount_poisha::text as cod_amount_poisha, o.exchange_of_order_id,
               (select c.consignment_no from courier.consignments c
                 where c.org_id = o.org_id and c.order_id = o.id
                 order by c.created_at desc limit 1) as consignment_no
        from sales.orders o where o.org_id = ${orgId} and o.id = ${orderId}
      `),
    { orgId },
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no order');
  return row;
}

async function lineOf(orgId: string, orderId: string): Promise<string> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from sales.order_lines where org_id = ${orgId} and order_id = ${orderId}
        order by position limit 1
      `),
    { orgId },
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no order line');
  return id;
}

async function linesOf(orgId: string, orderId: string) {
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
        exchange_order_id: string;
        credit_poisha: string;
        leftover_poisha: string | null;
        swapped_at: Date | null;
      }>(sql`
        select id, status, exchange_order_id, credit_poisha::text as credit_poisha,
               leftover_poisha::text as leftover_poisha, swapped_at
        from sales.order_takebacks where org_id = ${orgId} and order_id = ${orderId}
      `),
    { orgId },
  );
  return rows;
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

async function outboxPayloads(orgId: string, name: string) {
  return withSystem(
    (tx) =>
      tx.execute<{ payload: Json }>(sql`
        select payload from events.outbox where org_id = ${orgId} and name = ${name}
      `),
    { orgId },
  );
}

/** The rider's bag at the return station, opened by an order's number or a parcel's label. */
async function receiveBag(
  place: Scene,
  opening: { readonly orderId: string } | { readonly code: string },
  pieces: number,
) {
  const opened = await station.open(hub(place.orgId), request(), opening);
  const id = opened.session.id;
  if (opened.lots.recording === null) {
    await station.bag(hub(place.orgId), request(), id, { scanId: randomUUID(), action: 'open' });
  }
  for (let piece = 0; piece < pieces; piece += 1) {
    await station.addByHand(hub(place.orgId), request(), id, {
      scanId: randomUUID(),
      skuId: place.old.id,
    });
  }
  return station.receive(hub(place.orgId), request(), id, {
    damaged: [],
    returnReason: 'size_issue',
    reason: 'The exchange rider’s bag.',
    damagedLocationId: place.damaged,
  });
}

const balance = (map: ReadonlyMap<string, bigint>, subtype: string) => map.get(subtype) ?? 0n;

describe('D-1070: an exchange order delivered before exchanges existed', () => {
  /*
   * ELY-2612-00245 and -00367, in poisha:
   *
   *   A   3 × XL @ 49,900, delivery 10,000 → COD 159,700, delivered: Sales 149,700, COGS 90,000
   *   B   3 × L @ 49,900, order discount 149,700, delivery 10,000 → COD 10,000, delivered:
   *       Sales 0, COGS 93,000
   *   attach (U = 149,700, P = 149,700):
   *       swap      Dr Sales 149,700 / Cr Customer advance 149,700; Dr GIT 90,000 / Cr COGS 90,000
   *       attached  Dr Customer advance 149,700 / Cr Sales 149,700
   *       B         discount 0, advance 149,700, COD 10,000 (unchanged)
   *   receipt  Dr Inventory 90,000 / Cr GIT 90,000
   *
   * Sales stay 149,700 and Customer advance 0: nothing is owed to the buyer.
   */
  it('swaps at once, owes nothing, and the station takes the old pieces by the original’s number', async () => {
    const place = await scene(ORG_DELIVERED, 'd1070del');
    const a = await sent(place, { sku: place.old, qty: 3 });
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const b = await sent(place, { sku: place.fresh, qty: 3, discount: 3n * PRICE });
    await courierSays(place, b.consignmentNo, 'handed_to_customer');
    expect((await orderRow(place.orgId, a.id)).status).toBe('delivered');
    expect(await orderRow(place.orgId, b.id)).toMatchObject({
      status: 'delivered',
      discount_poisha: '149700',
      cod_amount_poisha: '10000',
    });

    // Stuck, as the owner found it: the station refuses a delivered order with nothing open.
    expect(await refusal(station.open(hub(place.orgId), request(), { orderId: a.id }))).toMatch(
      /PACKING_NOT_RETURNABLE|delivered/,
    );

    const admin = await harness.asRole('org_admin', place.orgId);
    // The candidates list names B, attachable, with its order discount.
    const candidates = await call(admin, 'GET', `/v1/orders/${a.id}/exchange-candidates`);
    expect(candidates.status, candidates.text).toBe(200);
    const items = candidates.body.items as {
      id: string;
      orderDiscountPoisha: string;
      refusal: string | null;
    }[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: b.id, orderDiscountPoisha: '149700', refusal: null });

    const before = await balancesBySubtype(place.orgId);
    const stockBefore = await stockAt(place.orgId, place.old.id, place.location);
    const attached = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 3 }],
      returnReason: 'size_issue',
      note: '3 pcs half sleeve XL size shirt return',
      refundChoice: 'credit',
    });
    expect(attached.status, attached.text).toBe(201);

    // A is an exchange; B is its exchange order, its COD as the rider collected it.
    expect((await orderRow(place.orgId, a.id)).status).toBe('exchange');
    expect(await linesOf(place.orgId, a.id)).toEqual({ delivered: 0, returned: 3 });
    expect(await orderRow(place.orgId, b.id)).toMatchObject({
      status: 'delivered',
      discount_poisha: '0',
      advance_paid_poisha: '149700',
      cod_amount_poisha: '10000',
      exchange_of_order_id: a.id,
    });
    const [takeback] = await takebackOf(place.orgId, a.id);
    expect(takeback).toMatchObject({
      status: 'open',
      exchange_order_id: b.id,
      credit_poisha: '149700',
      leftover_poisha: '0',
    });
    expect(takeback?.swapped_at).not.toBeNull();
    const takebackId = takeback?.id ?? '';
    expect(await journalKeys(place.orgId, takebackId)).toEqual([
      `order_takeback:${takebackId}:attached`,
      `order_takeback:${takebackId}:swapped`,
    ]);

    // Sales do not move and nothing is owed; the XL shirts are with the rider.
    const after = await balancesBySubtype(place.orgId);
    expect(balance(after, 'sales_revenue')).toBe(balance(before, 'sales_revenue'));
    expect(balance(after, 'customer_advance')).toBe(0n);
    expect(balance(after, 'goods_in_transit') - balance(before, 'goods_in_transit')).toBe(90_000n);
    expect(balance(after, 'cogs') - balance(before, 'cogs')).toBe(-90_000n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    // The rollups hear both delivery days: A's through the swap, B's through the attach.
    const swaps = await outboxPayloads(place.orgId, 'order.exchange_swapped');
    expect(swaps.map((row) => row.payload.id)).toEqual([a.id]);
    const attaches = await outboxPayloads(place.orgId, 'order.exchange_attached');
    expect(attaches).toHaveLength(1);
    expect(attaches[0]?.payload).toMatchObject({ id: b.id, originalOrderId: a.id, takebackId });
    expect(typeof attaches[0]?.payload.deliveredAt).toBe('string');

    // The pages name each other.
    const pageB = await call(admin, 'GET', `/v1/orders/${b.id}`);
    expect(pageB.body.exchangeOf).toEqual({ id: a.id, orderNo: a.orderNo });

    // Not twice: the buyer holds none of A now, and B is an exchange order.
    const again = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 1 }],
      returnReason: 'size_issue',
      refundChoice: 'credit',
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.text).toMatch(/already an exchange order/);

    // The station opens it by the label on the rider's bag, the exchange parcel's, and puts the
    // shirts back on the shelf.
    const received = await receiveBag(place, { code: b.consignmentNo }, 3);
    expect(received.session.status).toBe('completed');
    expect(await stockAt(place.orgId, place.old.id, place.location)).toEqual({
      onHand: stockBefore.onHand + 3,
      reserved: stockBefore.reserved,
    });
    expect((await takebackOf(place.orgId, a.id))[0]?.status).toBe('received');
    const end = await balancesBySubtype(place.orgId);
    expect(balance(end, 'goods_in_transit')).toBe(balance(before, 'goods_in_transit'));
    expect(balance(end, 'inventory') - balance(before, 'inventory')).toBe(90_000n);
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);
});

describe('D-1070: an exchange order still on its way', () => {
  /*
   *   A   2 × XL @ 49,900, delivery 10,000, delivered.
   *   B   1 × L @ 49,900, order discount 49,900 (one shirt exchanged), sent out; the agent says
   *       only 40,000 of the discount was the exchange (U), so 9,900 stays a discount.
   *   attach: B discount 9,900, advance 40,000, COD 10,000 (unchanged); nothing posts.
   *   B delivered by the courier: swap P = 49,900; B's delivery spends 40,000; leftover 9,900,
   *   the buyer's credit once the old shirt is received.
   */
  it('posts nothing until the courier delivers it, then swaps; the leftover is the buyer’s', async () => {
    const place = await scene(ORG_ON_ITS_WAY, 'd1070way');
    const a = await sent(place, { sku: place.old, qty: 2 });
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const b = await sent(place, { sku: place.fresh, qty: 1, discount: PRICE });
    expect((await orderRow(place.orgId, b.id)).status).toBe('shipped');

    const before = await balancesBySubtype(place.orgId);
    const input = {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 1 }],
      returnReason: 'size_issue' as const,
      creditUsedPoisha: '40000',
      refundChoice: 'credit' as const,
    };
    // Ledger audit W1: it leaves the buyer Tk 99, so a sales agent alone cannot attach it.
    expect(
      await refusal(
        takebacks.attachExchange(context(place.orgId, AGENT, ['sales']), request(), a.id, input),
      ),
    ).toMatch(/FORBIDDEN|an admin or a branch manager/);
    expect(await takebackOf(place.orgId, a.id)).toEqual([]);

    const admin = await harness.asRole('org_admin', place.orgId);
    const attached = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, input);
    expect(attached.status, attached.text).toBe(201);
    expect(await orderRow(place.orgId, b.id)).toMatchObject({
      status: 'shipped',
      discount_poisha: '9900',
      advance_paid_poisha: '40000',
      cod_amount_poisha: '10000',
      exchange_of_order_id: a.id,
    });
    expect((await orderRow(place.orgId, a.id)).status).toBe('delivered');
    const [opened] = await takebackOf(place.orgId, a.id);
    expect(opened).toMatchObject({ status: 'open', credit_poisha: '49900', leftover_poisha: null });
    expect(opened?.swapped_at).toBeNull();
    expect(await balancesBySubtype(place.orgId)).toEqual(before);

    // Ledger audit W2: a courier's partial that reaches B's lock after the attach (the sync read B
    // before it) waits for a person, as every exchange order's does: nothing swaps.
    const actor = { orgId: place.orgId, userId: AGENT };
    const partial = await withOrg(actor, (tx) =>
      ordersApi.applyTrigger(tx, agent(place.orgId), undefined, {
        orderId: b.id,
        trigger: 'deliver_partially',
        occurredAt: new Date(),
        collectedPoisha: poisha(DELIVERY),
        deliveredLines: [{ skuId: place.fresh.id, deliveredQty: 0 }],
        fromCourier: true,
      }),
    );
    expect(partial).toBeNull();
    expect((await orderRow(place.orgId, b.id)).status).toBe('shipped');
    expect((await orderRow(place.orgId, a.id)).status).toBe('delivered');
    expect(await balancesBySubtype(place.orgId)).toEqual(before);

    // The courier delivers B: the ordinary exchange swap.
    await courierSays(place, b.consignmentNo, 'handed_to_customer');
    expect((await orderRow(place.orgId, b.id)).status).toBe('delivered');
    expect((await orderRow(place.orgId, a.id)).status).toBe('exchange');
    expect(await linesOf(place.orgId, a.id)).toEqual({ delivered: 1, returned: 1 });
    const takebackId = opened?.id ?? '';
    expect((await takebackOf(place.orgId, a.id))[0]).toMatchObject({ leftover_poisha: '9900' });
    expect(await journalKeys(place.orgId, takebackId)).toEqual([
      `order_takeback:${takebackId}:swapped`,
    ]);
    expect(balance(await balancesBySubtype(place.orgId), 'customer_advance')).toBe(-9_900n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    // Received: the leftover is the buyer's credit, and Customer advance holds exactly that.
    await receiveBag(place, { orderId: a.id }, 1);
    expect(await creditOwed(place.orgId, place.customerId)).toBe(9_900n);
    expect(balance(await balancesBySubtype(place.orgId), 'customer_advance')).toBe(-9_900n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);
});

describe('D-1073: an exchange order its courier called partly delivered', () => {
  /** Before outcome reviews (M58) a courier's partial was booked on its word, every piece kept. */
  async function reviewsOff(orgId: string) {
    const actor = { orgId, userId: AGENT };
    await withOrg(actor, (tx) =>
      tx.execute(sql`
        insert into sales.workflow_settings (org_id, reviews_enabled, updated_by)
        values (${orgId}, false, ${AGENT})
        on conflict (org_id) do update set reviews_enabled = false
      `),
    );
  }

  /** One brand for the two cases below, which compare against what was there before. */
  let shared: Promise<Scene> | undefined;
  const sharedPlace = () =>
    (shared ??= (async () => {
      const place = await scene(ORG_REAL_PARTIAL, 'd1073real');
      await reviewsOff(place.orgId);
      return place;
    })());

  async function orderEvents(orgId: string, orderId: string) {
    return withSystem(
      (tx) =>
        tx.execute<{ trigger: string; to_status: string }>(sql`
          select trigger, to_status::text as to_status from sales.order_events
          where org_id = ${orgId} and order_id = ${orderId} order by created_at, occurred_at
        `),
      { orgId },
    );
  }

  async function deliveredAt(orgId: string, orderId: string): Promise<string> {
    const rows = await withSystem(
      (tx) =>
        tx.execute<{ at: string }>(sql`
          select delivered_at::text as at from sales.orders
          where org_id = ${orgId} and id = ${orderId}
        `),
      { orgId },
    );
    return rows[0]?.at ?? '';
  }

  async function orderJournals(orgId: string, orderId: string): Promise<string[]> {
    const rows = await withSystem(
      (tx) =>
        tx.execute<{ key: string }>(sql`
          select idempotency_key as key from ledger.journals
          where org_id = ${orgId} and source_type = 'order' and source_id = ${orderId}
          order by idempotency_key
        `),
      { orgId },
    );
    return rows.map((row) => row.key);
  }

  async function buyerStats(orgId: string, customerId: string) {
    const rows = await withSystem(
      (tx) =>
        tx.execute<{ delivered: number; ltv: string }>(sql`
          select delivered_count as delivered, ltv_poisha::text as ltv from sales.customers
          where org_id = ${orgId} and id = ${customerId}
        `),
      { orgId },
    );
    return rows[0];
  }

  /*
   * ELY-2611-01318 and ELY-2612-00170, in poisha:
   *
   *   A   2 × old @ 49,900, delivery 10,000, delivered: Sales 99,800, COGS 60,000
   *   B   3 × new @ 49,900, order discount 149,700, delivery 10,000 → COD 10,000. The courier says
   *       partly delivered and collected 10,000: Sales 0, COGS 93,000, all 3 counted as kept
   *   attach (P = 99,800, U = 99,800): B delivered with nothing posted, then
   *       swap      Dr Sales 99,800 / Cr Customer advance 99,800; Dr GIT 60,000 / Cr COGS 60,000
   *       attached  Dr Customer advance 99,800 / Cr Sales 99,800
   *       B         discount 49,900 (what the third shirt was given), advance 99,800, COD 10,000
   */
  it('is delivered by the attach, swaps at once, and its bag is received', async () => {
    const place = await scene(ORG_PARTLY, 'd1073part');
    await reviewsOff(place.orgId);
    const a = await sent(place, { sku: place.old, qty: 2 });
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const b = await sent(place, { sku: place.fresh, qty: 3, discount: 3n * PRICE });
    await courierSays(place, b.consignmentNo, 'part_handed');
    expect((await orderRow(place.orgId, b.id)).status).toBe('partially_delivered');
    expect(await linesOf(place.orgId, b.id)).toEqual({ delivered: 3, returned: 0 });

    // The hub opened the rider's bag as B's own return, and could not take A's shirt into it.
    const early = await station.open(hub(place.orgId), request(), { orderId: b.id });
    await station.bag(hub(place.orgId), request(), early.session.id, {
      scanId: randomUUID(),
      action: 'open',
    });
    expect(
      await refusal(
        station.addByHand(hub(place.orgId), request(), early.session.id, {
          scanId: randomUUID(),
          skuId: place.old.id,
        }),
      ),
    ).not.toBe('not refused');
    await station.bag(hub(place.orgId), request(), early.session.id, {
      scanId: randomUUID(),
      action: 'close',
    });

    const admin = await harness.asRole('org_admin', place.orgId);
    const candidates = await call(admin, 'GET', `/v1/orders/${a.id}/exchange-candidates`);
    expect(candidates.body.items, candidates.text).toMatchObject([
      { id: b.id, status: 'partially_delivered', refusal: null, courierOwedPoisha: '10000' },
    ]);

    const before = await balancesBySubtype(place.orgId);
    const journalsBefore = await orderJournals(place.orgId, b.id);
    const deliveredBefore = await deliveredAt(place.orgId, b.id);
    const statsBefore = await buyerStats(place.orgId, place.customerId);
    const stockBefore = await stockAt(place.orgId, place.old.id, place.location);
    const attached = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 2 }],
      returnReason: 'size_issue',
      refundChoice: 'credit',
    });
    expect(attached.status, attached.text).toBe(201);

    // B is delivered on the day it was, with no journal of its own added; A is an exchange.
    expect(await orderRow(place.orgId, b.id)).toMatchObject({
      status: 'delivered',
      discount_poisha: '49900',
      advance_paid_poisha: '99800',
      cod_amount_poisha: '10000',
      exchange_of_order_id: a.id,
    });
    expect(await deliveredAt(place.orgId, b.id)).toBe(deliveredBefore);
    expect(await orderJournals(place.orgId, b.id)).toEqual(journalsBefore);
    expect((await orderEvents(place.orgId, b.id)).at(-1)).toEqual({
      trigger: 'exchange_delivered',
      to_status: 'delivered',
    });
    expect((await orderRow(place.orgId, a.id)).status).toBe('exchange');
    const [takeback] = await takebackOf(place.orgId, a.id);
    expect(takeback).toMatchObject({
      status: 'open',
      exchange_order_id: b.id,
      credit_poisha: '99800',
      leftover_poisha: '0',
    });
    const takebackId = takeback?.id ?? '';
    expect(await journalKeys(place.orgId, takebackId)).toEqual([
      `order_takeback:${takebackId}:attached`,
      `order_takeback:${takebackId}:swapped`,
    ]);
    const after = await balancesBySubtype(place.orgId);
    expect(balance(after, 'sales_revenue')).toBe(balance(before, 'sales_revenue'));
    expect(balance(after, 'courier_receivable')).toBe(balance(before, 'courier_receivable'));
    expect(balance(after, 'customer_advance')).toBe(0n);
    expect(balance(after, 'goods_in_transit') - balance(before, 'goods_in_transit')).toBe(60_000n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    // The buyer took two deliveries, before and after; what they are worth did not move.
    expect(await buyerStats(place.orgId, place.customerId)).toEqual(statsBefore);

    // The courier saying it again changes nothing.
    await courierSays(place, b.consignmentNo, 'part_handed');
    expect((await orderRow(place.orgId, b.id)).status).toBe('delivered');
    expect(await balancesBySubtype(place.orgId)).toEqual(after);

    // The label on the bag now opens the exchange's inspection, not the one opened too early.
    const received = await receiveBag(place, { code: b.consignmentNo }, 2);
    expect(received.session.id).not.toBe(early.session.id);
    expect(received.session.status).toBe('completed');
    expect((await stockAt(place.orgId, place.old.id, place.location)).onHand).toBe(
      stockBefore.onHand + 2,
    );
    expect((await takebackOf(place.orgId, a.id))[0]?.status).toBe('received');
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);
    const end = await balancesBySubtype(place.orgId);
    expect(balance(end, 'goods_in_transit')).toBe(balance(before, 'goods_in_transit'));
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);

  it('refuses one a person recorded as a real partial delivery, leaving it as it was', async () => {
    const place = await sharedPlace();
    const a = await sent(place, { sku: place.old, qty: 1 });
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const b = await sent(place, { sku: place.fresh, qty: 2, discount: PRICE });
    const actor = { orgId: place.orgId, userId: AGENT };
    await withOrg(actor, (tx) =>
      ordersApi.applyTrigger(tx, agent(place.orgId), undefined, {
        orderId: b.id,
        trigger: 'deliver_partially',
        occurredAt: new Date(),
        collectedPoisha: poisha(PRICE + DELIVERY),
        deliveredLines: [{ skuId: place.fresh.id, deliveredQty: 1 }],
      }),
    );
    expect((await orderRow(place.orgId, b.id)).status).toBe('partially_delivered');
    const before = await balancesBySubtype(place.orgId);
    const admin = await harness.asRole('org_admin', place.orgId);
    const attached = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 1 }],
      returnReason: 'size_issue',
      refundChoice: 'credit',
    });
    expect(attached.status).toBeGreaterThanOrEqual(400);
    expect(attached.text).toMatch(/1 of its 2 pieces kept/);
    expect((await orderRow(place.orgId, b.id)).status).toBe('partially_delivered');
    expect(await takebackOf(place.orgId, a.id)).toEqual([]);
    expect(await balancesBySubtype(place.orgId)).toEqual(before);

    // Ledger audit W1: every piece counted as kept, but the rider collected Tk 100 of Tk 599, so
    // the buyer may have refused one. The list says why not, and the attach refuses it.
    const short = await sent(place, { sku: place.fresh, qty: 2, discount: PRICE });
    await courierSays(place, short.consignmentNo, 'part_handed', { collectedPoisha: '10000' });
    expect(await linesOf(place.orgId, short.id)).toEqual({ delivered: 2, returned: 0 });
    const listed = await call(admin, 'GET', `/v1/orders/${a.id}/exchange-candidates`);
    const items = listed.body.items as { id: string; refusal: string | null }[];
    expect(items.find((item) => item.id === short.id)?.refusal).toMatch(/did not collect its COD/);
    const refused = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      exchangeOrderId: short.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 1 }],
      returnReason: 'size_issue',
      refundChoice: 'credit',
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toMatch(/did not collect its COD exactly/);
    expect((await orderRow(place.orgId, short.id)).status).toBe('partially_delivered');
  }, 300_000);

  // Ledger audit C1: the hub scanned one of B's own pieces into B's return and did not receive it.
  it('wants a piece of it already on the hub’s table counted, then receives it', async () => {
    const place = await sharedPlace();
    const a = await sent(place, { sku: place.old, qty: 1 });
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const b = await sent(place, { sku: place.fresh, qty: 3, discount: 3n * PRICE });
    await courierSays(place, b.consignmentNo, 'part_handed');
    const table = await station.open(hub(place.orgId), request(), { orderId: b.id });
    await station.bag(hub(place.orgId), request(), table.session.id, {
      scanId: randomUUID(),
      action: 'open',
    });
    await station.addByHand(hub(place.orgId), request(), table.session.id, {
      scanId: randomUUID(),
      skuId: place.fresh.id,
    });
    await station.bag(hub(place.orgId), request(), table.session.id, {
      scanId: randomUUID(),
      action: 'close',
    });

    const admin = await harness.asRole('org_admin', place.orgId);
    const oldBefore = await stockAt(place.orgId, place.old.id, place.location);
    const freshBefore = await stockAt(place.orgId, place.fresh.id, place.location);
    const before = await balancesBySubtype(place.orgId);
    const input = {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 1 }],
      returnReason: 'size_issue',
      refundChoice: 'credit',
    };
    const plain = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, input);
    expect(plain.status).toBeGreaterThanOrEqual(400);
    expect(plain.text).toMatch(/already scanned 1 piece/);
    expect((await orderRow(place.orgId, b.id)).status).toBe('partially_delivered');
    expect(await takebackOf(place.orgId, a.id)).toEqual([]);
    expect(await balancesBySubtype(place.orgId)).toEqual(before);

    // Counted as back at the door, it comes home in the exchange's own inspection.
    const counted = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      ...input,
      exchangeReturnLines: [{ orderLineId: await lineOf(place.orgId, b.id), qty: 1 }],
    });
    expect(counted.status, counted.text).toBe(201);
    expect((await orderRow(place.orgId, b.id)).status).toBe('delivered');
    expect(await linesOf(place.orgId, b.id)).toEqual({ delivered: 2, returned: 1 });
    const opened = await station.open(hub(place.orgId), request(), { code: b.consignmentNo });
    if (opened.lots.recording === null) {
      await station.bag(hub(place.orgId), request(), opened.session.id, {
        scanId: randomUUID(),
        action: 'open',
      });
    }
    for (const sku of [place.old, place.fresh]) {
      await station.addByHand(hub(place.orgId), request(), opened.session.id, {
        scanId: randomUUID(),
        skuId: sku.id,
      });
    }
    const received = await station.receive(hub(place.orgId), request(), opened.session.id, {
      damaged: [],
      returnReason: 'size_issue',
      reason: 'The exchange rider’s bag.',
      damagedLocationId: place.damaged,
    });
    expect(received.session.status).toBe('completed');
    expect((await stockAt(place.orgId, place.old.id, place.location)).onHand).toBe(
      oldBefore.onHand + 1,
    );
    expect((await stockAt(place.orgId, place.fresh.id, place.location)).onHand).toBe(
      freshBefore.onHand + 1,
    );
    // Transit as it was: the exchange put both pieces there and the receipt took both out.
    expect(balance(await balancesBySubtype(place.orgId), 'goods_in_transit')).toBe(
      balance(before, 'goods_in_transit'),
    );
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);

  // Ledger audit W2: a defective shirt replaced by the same item. B's return took the old one for B's.
  it('takes an old piece of the same item, already on the hub’s table, as the original’s', async () => {
    const place = await sharedPlace();
    const a = await sent(place, { sku: place.old, qty: 1 });
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const b = await sent(place, { sku: place.old, qty: 1, discount: PRICE });
    await courierSays(place, b.consignmentNo, 'part_handed');
    const table = await station.open(hub(place.orgId), request(), { orderId: b.id });
    await station.bag(hub(place.orgId), request(), table.session.id, {
      scanId: randomUUID(),
      action: 'open',
    });
    await station.addByHand(hub(place.orgId), request(), table.session.id, {
      scanId: randomUUID(),
      skuId: place.old.id,
    });
    await station.bag(hub(place.orgId), request(), table.session.id, {
      scanId: randomUUID(),
      action: 'close',
    });
    const stockBefore = await stockAt(place.orgId, place.old.id, place.location);
    const admin = await harness.asRole('org_admin', place.orgId);
    const attached = await call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
      exchangeOrderId: b.id,
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 1 }],
      returnReason: 'size_issue',
      refundChoice: 'credit',
    });
    expect(attached.status, attached.text).toBe(201);
    expect(await linesOf(place.orgId, b.id)).toEqual({ delivered: 1, returned: 0 });
    await receiveBag(place, { code: b.consignmentNo }, 1);
    expect((await stockAt(place.orgId, place.old.id, place.location)).onHand).toBe(
      stockBefore.onHand + 1,
    );
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);
});

describe('D-1070: what cannot be attached', () => {
  it('refuses another buyer’s order, a cancelled one, one placed before, and too much credit', async () => {
    const place = await scene(ORG_RULES, 'd1070rules');
    const earlier = await orders.create(agent(place.orgId), request(), {
      channel: 'phone',
      customerId: place.customerId,
      locationId: place.location,
      courierId: place.courierId,
      lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: PRICE.toString() }],
      discountPoisha: PRICE.toString(),
    });
    const a = await sent(place, { sku: place.old, qty: 1 });
    await courierSays(place, a.consignmentNo, 'handed_to_customer');
    const other = await seedCustomer(place.orgId, { phoneE164: '+8801712345683', name: 'Someone' });
    const elsewhere = await orders.create(agent(place.orgId), request(), {
      channel: 'phone',
      customerId: other,
      locationId: place.location,
      courierId: place.courierId,
      lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: PRICE.toString() }],
    });
    const cancelled = await orders.create(agent(place.orgId), request(), {
      channel: 'phone',
      customerId: place.customerId,
      locationId: place.location,
      courierId: place.courierId,
      lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: PRICE.toString() }],
    });
    await orders.transition(agent(place.orgId), request(), cancelled.id, 'cancel', {
      reason: 'Buyer changed their mind',
    });
    const b = await orders.create(agent(place.orgId), request(), {
      channel: 'phone',
      customerId: place.customerId,
      locationId: place.location,
      courierId: place.courierId,
      lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: PRICE.toString() }],
      discountPoisha: '30000',
    });

    const admin = await harness.asRole('org_admin', place.orgId);
    const attach = async (exchangeOrderId: string, extra: Json = {}) =>
      call(admin, 'POST', `/v1/orders/${a.id}/exchange-attach`, {
        exchangeOrderId,
        returnLines: [{ orderLineId: await lineOf(place.orgId, a.id), qty: 1 }],
        returnReason: 'size_issue',
        refundChoice: 'credit',
        ...extra,
      });
    expect((await attach(elsewhere.id)).text).toMatch(/another buyer/);
    expect((await attach(cancelled.id)).text).toMatch(/cancelled/);
    expect((await attach(earlier.id)).text).toMatch(/placed before/);
    expect((await attach(b.id, { creditUsedPoisha: '30001' })).text).toMatch(/discount/);
    // Nothing of any of it stayed.
    expect(await takebackOf(place.orgId, a.id)).toEqual([]);
    expect((await orderRow(place.orgId, b.id)).exchange_of_order_id).toBeNull();

    // The candidates list leaves the other buyer's and the cancelled order out, and says why not
    // for the one placed before... which it leaves out too, being earlier.
    const candidates = await call(admin, 'GET', `/v1/orders/${a.id}/exchange-candidates`);
    const ids = (candidates.body.items as { id: string }[]).map((item) => item.id);
    expect(ids).toEqual([b.id]);
  }, 300_000);
});
