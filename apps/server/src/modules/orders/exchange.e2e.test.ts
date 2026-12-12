import { randomUUID } from 'node:crypto';

import type { ExchangeOpenInput } from '@elysium/contracts/takebacks';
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
import { BookingService, EXCHANGE_BY_HAND } from '../courier/booking.service.js';
import { resetCourierEnv } from '../courier/courier.config.js';
import { COURIER_QUEUE_DEFINITIONS, COURIER_QUEUES } from '../courier/courier.queues.js';
import { makeBankWallet, makeCourier, makeLocation } from '../courier/courier.testing.js';
import { OutcomeReviewsService } from '../courier/reviews.service.js';
import { CourierSyncService } from '../courier/sync.service.js';
import { INVENTORY_API, type InventoryApi } from '../inventory/inventory.api.js';
import {
  seedProductWithSkus,
  warehouseId,
  type SeededSku,
} from '../inventory/inventory.testing.js';
import { PACKING_QUEUE_DEFINITIONS } from '../packing/packing.queues.js';
import { PrintingService } from '../packing/printing.service.js';
import { ReturnStationService } from '../packing/return-station.service.js';
import { AdvancesService } from './advances.service.js';
import { BuyerCreditService } from './buyer-credit.service.js';
import { CustomerNumbersService } from './numbers.service.js';
import { OrdersService } from './orders.service.js';
import {
  balancesBySubtype,
  seedCustomer,
  stockAt,
  trialBalanceDifference,
  walletAccount,
} from './orders.testing.js';
import { TakebacksService } from './takebacks.service.js';

/**
 * Courier exchanges, on real Postgres (M59 Part B, D-1053, D-1056, D-1057): the agent's route,
 * the parcel booked by hand in the courier's panel, the courier's webhooks through the real sync,
 * and the return station, with every figure read back from the journal lines.
 *
 * - **Check 4.** An exchange of a delivered order creates a confirmed exchange order whose COD is
 *   `new + charge − credit`, booked by hand: no job, a failed row saying so, and its label refused
 *   until a consignment ID the courier knows is entered.
 * - **Check 5.** The courier's `delivered` webhook for the exchange moves the original to
 *   `exchange` and books the swap before the exchange's own delivery journal. Either label at the
 *   station receives the old pieces; a missing one is a claim on the courier. The trial balance is
 *   0 and Customer advance holds only the leftover, which the buyer is owed.
 * - **Check 6.** The exchange cancelled, or refused at the door, calls it off: the original's
 *   journals and status are unchanged and nothing is left in Customer advance.
 * - **Check 7.** The station refuses a delivered order with no take-back, and an exchange's bag
 *   (by either label) with the reason while its parcel is not delivered.
 *
 * Each money scenario has its own brand: the balances are Σ over a brand's journal lines.
 */

const ORG_SWAP = SEED_ORG_IDS['elysium-lifestyle-bd'] ?? '';
const ORG_SHORT = SEED_ORG_IDS.orvo ?? '';
const ORG_CANCEL = SEED_ORG_IDS['oura-lifestyle'] ?? '';
const ORG_REFUSED = SEED_ORG_IDS['wear-x-clothing'] ?? '';
const ORG_RULES = SEED_ORG_IDS.beownz ?? '';

const AGENT = `usr_m59x_agent_${randomUUID().slice(0, 6)}`;
const HUB = `usr_m59x_hub_${randomUUID().slice(0, 6)}`;
const WEBHOOK_SECRET = 'a-webhook-secret-of-sufficient-length';

const OLD_PRICE = 150_000n;
const OLD_COST = 40_000n;
const NEW_COST = 60_000n;
const DELIVERY = 6_000n;

let harness: HttpHarness;
let jobs: JobsRuntime | undefined;
let orders: OrdersService;
let takebacks: TakebacksService;
let credit: BuyerCreditService;
let station: ReturnStationService;
let printing: PrintingService;
let booking: BookingService;
let sync: CourierSyncService;
let inventory: InventoryApi;
let fake: FakeCourierAdapter;

beforeAll(async () => {
  process.env.COURIER_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString('base64');
  resetCourierEnv();
  harness = await startHttpHarness('m59-exchange');
  // Queues only, no handlers: a booking the agent's act enqueues is run by hand below.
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
      [AGENT, 'M59 exchange agent'],
      [HUB, 'M59 exchange hub'],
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
  credit = harness.app.get(BuyerCreditService);
  station = harness.app.get(ReturnStationService);
  printing = harness.app.get(PrintingService);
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

// --- the services, without HTTP ----------------------------------------------------------

function request(): AuditableRequest {
  const value = { headers: {} } as unknown as AuditableRequest;
  attachScope(value, 'update', 'Order', { kind: 'all' });
  return value;
}

/** A sales agent's `update Order`: `own`, the orders they made or hold (D-725). */
function ownRequest(userId: string): AuditableRequest {
  const value = { headers: {} } as unknown as AuditableRequest;
  attachScope(value, 'update', 'Order', {
    kind: 'some',
    anyOf: [
      { field: 'createdBy', equals: userId },
      { field: 'assignedTo', equals: userId },
    ],
  });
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
  /** What the buyer had, and gives back. */
  readonly old: SeededSku;
  /** What the exchange sends. */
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
    customerId: await seedCustomer(orgId, { phoneE164: '+8801712345681', name: 'Nusrat Jahan' }),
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

/** The newest parcel row of an order, as the courier module keeps it. */
async function parcelOf(orgId: string, orderId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{
        id: string;
        consignment_no: string | null;
        booking_state: string;
        booking_failure_code: string | null;
        booking_failure_message: string | null;
        cod_amount_poisha: string;
      }>(sql`
        select id, consignment_no, booking_state::text as booking_state, booking_failure_code,
               booking_failure_message, cod_amount_poisha::text as cod_amount_poisha
        from courier.consignments where org_id = ${orgId} and order_id = ${orderId}
        order by created_at desc limit 1
      `),
    { orgId },
  );
  return rows[0];
}

/** Jobs queued for an order's booking: a by-hand exchange queues none. */
async function bookingJobs(orderId: string): Promise<number> {
  const rows = await withSystem((tx) =>
    tx.execute<{ n: number }>(sql`
      select count(*)::int as n from pgboss.job
      where name = ${COURIER_QUEUES.book} and data->'payload'->>'orderId' = ${orderId}
    `),
  );
  return rows[0]?.n ?? 0;
}

/** The courier tells us about a parcel, through the real webhook route and sync. */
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

/** Packed and handed to the courier (its label printed with the parcel's consignment). */
async function shipped(place: Scene, orderId: string): Promise<void> {
  await printLabelsForTest({ orgId: place.orgId, orderId, userId: AGENT });
  await orders.transition(agent(place.orgId), request(), orderId, 'pack', {
    courierId: place.courierId,
  });
  await orders.transition(agent(place.orgId), request(), orderId, 'ship', {
    courierId: place.courierId,
  });
}

/** An order of `qty` old pieces, booked through the courier's API and delivered by its webhook. */
async function delivered(place: Scene, qty: number) {
  const created = await orders.create(agent(place.orgId), request(), {
    channel: 'phone',
    customerId: place.customerId,
    locationId: place.location,
    courierId: place.courierId,
    deliveryChargePoisha: DELIVERY.toString(),
    lines: [{ skuId: place.old.id, qty, unitPricePoisha: OLD_PRICE.toString() }],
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
  const parcel = await parcelOf(place.orgId, created.id);
  const consignmentNo = parcel?.consignment_no ?? '';
  expect(consignmentNo).not.toBe('');
  await shipped(place, created.id);
  await courierSays(place, consignmentNo, 'handed_to_customer');
  expect(await statusOf(place.orgId, created.id)).toBe('delivered');
  return { id: created.id, orderNo: created.orderNo, consignmentNo };
}

async function lineOf(orgId: string, orderId: string, skuId: string): Promise<string> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from sales.order_lines
        where org_id = ${orgId} and order_id = ${orderId} and sku_id = ${skuId}
      `),
    { orgId },
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no order line');
  return id;
}

async function statusOf(orgId: string, orderId: string): Promise<string> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ status: string }>(sql`
        select status::text as status from sales.orders where org_id = ${orgId} and id = ${orderId}
      `),
    { orgId },
  );
  return rows[0]?.status ?? 'missing';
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

/** Σ debit − credit of an order's own journals (its `order:<id>:…` source), by subtype. */
async function orderJournals(orgId: string, orderId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from ledger.journals
        where org_id = ${orgId} and source_type = 'order' and source_id = ${orderId}
        order by id
      `),
    { orgId },
  );
  return rows.map((row) => row.id);
}

async function takebackJournals(orgId: string): Promise<number> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ n: number }>(sql`
        select count(*)::int as n from ledger.journals
        where org_id = ${orgId} and source_type = 'order_takeback'
      `),
    { orgId },
  );
  return rows[0]?.n ?? 0;
}

async function takebackRow(orgId: string, takebackId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{
        status: string;
        credit_poisha: string | null;
        leftover_poisha: string | null;
        swapped_at: Date | null;
        swap_journal_id: string | null;
      }>(sql`
        select status, credit_poisha::text as credit_poisha,
               leftover_poisha::text as leftover_poisha, swapped_at, swap_journal_id
        from sales.order_takebacks where org_id = ${orgId} and id = ${takebackId}
      `),
    { orgId },
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no take-back');
  return row;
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

async function creditEntries(orgId: string, customerId: string) {
  return withSystem(
    (tx) =>
      tx.execute<{ kind: string; amount: string; order_id: string | null }>(sql`
        select kind, amount_poisha::text as amount, order_id from sales.buyer_credit_entries
        where org_id = ${orgId} and customer_id = ${customerId}
        order by created_at
      `),
    { orgId },
  );
}

async function refundsOf(orgId: string, customerId: string) {
  return withSystem(
    (tx) =>
      tx.execute<{ amount: string; status: string }>(sql`
        select amount_poisha::text as amount, status from sales.buyer_refunds
        where org_id = ${orgId} and customer_id = ${customerId}
      `),
    { orgId },
  );
}

/** A claim journal line on Other receivables naming the courier, from the receipt. */
async function claimMemo(orgId: string, takebackId: string): Promise<string | null> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ memo: string | null }>(sql`
        select l.memo from ledger.journals j
        join ledger.journal_lines l on l.org_id = j.org_id and l.journal_id = j.id
        join ledger.accounts a on a.org_id = l.org_id and a.id = l.account_id
        where j.org_id = ${orgId} and j.source_type = 'order_takeback'
          and j.source_id = ${takebackId}
          and j.idempotency_key = ${`order_takeback:${takebackId}:received`}
          and a.subtype = 'other_receivable'
      `),
    { orgId },
  );
  return rows[0]?.memo ?? null;
}

const balance = (map: ReadonlyMap<string, bigint>, subtype: string) => map.get(subtype) ?? 0n;

async function exchange(place: Scene, orderId: string, input: Partial<ExchangeOpenInput> = {}) {
  return orders.exchange(agent(place.orgId), request(), orderId, {
    returnLines: [{ orderLineId: await lineOf(place.orgId, orderId, place.old.id), qty: 1 }],
    returnReason: 'size_issue',
    note: 'Wrong size: wants the other one',
    lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: '100000' }],
    deliveryChargePoisha: DELIVERY.toString(),
    refundChoice: 'credit',
    ...input,
  });
}

/** The parcel booked in the courier's own panel, marked exchange: the courier holds it now. */
async function bookedInPanel(orderNo: string, codPoisha: bigint): Promise<string> {
  const parcel = await fake.createParcel({} as never, {
    reference: orderNo,
    codAmountPoisha: poisha(codPoisha),
    address: {
      recipientName: 'Nusrat Jahan',
      recipientPhoneE164: '+8801712345681',
      district: '',
      thana: '',
      area: null,
      addressLine: 'House 1, Road 1, Dhaka',
    },
    itemDescription: null,
    note: 'Exchange',
    weightGrams: null,
  });
  return parcel.consignmentNo;
}

/** The rider's bag at the return station, opened by `opening`, `pieces` of the old SKU in it. */
async function receiveBag(
  place: Scene,
  opening: { readonly code: string } | { readonly orderId: string },
  pieces: number,
  acknowledgeShort = false,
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
  const received = await station.receive(hub(place.orgId), request(), id, {
    damaged: [],
    returnReason: 'size_issue',
    reason: 'The exchange rider’s bag.',
    damagedLocationId: place.damaged,
    ...(acknowledgeShort ? { acknowledgeShort: true } : {}),
  });
  return { opened, received };
}

describe('checks 4 and 5: an exchange booked by hand, delivered, and its old pieces received', () => {
  /*
   * Hand-computed, in poisha:
   *
   *   supply        old 10 @ 40,000, new 10 @ 60,000     Dr Inventory 1,000,000
   *   order A       2 × old @ 150,000, delivery 6,000 → COD 306,000, delivered by the courier
   *                 Dr GIT 80,000 / Cr Inventory 80,000; Dr Courier receivable 306,000
   *                   / Cr Sales 300,000 / Cr Delivery income 6,000; Dr COGS 80,000 / Cr GIT 80,000
   *   exchange      1 old piece back (N = 150,000, paid in full → credit P = 150,000) for
   *                 1 × new @ 100,000 + delivery 6,000 = 106,000 → COD 0, credit used 106,000,
   *                 44,000 left over. Nothing posts.
   *   ship B        Dr GIT 60,000 / Cr Inventory 60,000
   *   swap          Dr Sales 150,000 / Cr Customer advance 150,000; Dr GIT 40,000 / Cr COGS 40,000
   *   deliver B     Dr Customer advance 106,000 / Cr Sales 100,000 / Cr Delivery income 6,000
   *                 Dr COGS 60,000 / Cr GIT 60,000
   *   leftover      44,000 on the buyer's balance (no journal: it is in Customer advance already)
   *   receipt       Dr Inventory 40,000 / Cr GIT 40,000
   *
   * Closing: Customer advance −44,000, GIT 0, Sales −250,000, Delivery income −12,000,
   * COGS 100,000, Courier receivable 306,000, Inventory 900,000; trial balance 0.
   */
  it('books by hand, swaps on the courier’s delivered, and receives by the exchange’s label', async () => {
    const place = await scene(ORG_SWAP, 'm59xswap');
    const before = await balancesBySubtype(place.orgId);
    const a = await delivered(place, 2);
    const aJournals = await orderJournals(place.orgId, a.id);
    const afterA = await balancesBySubtype(place.orgId);

    // The setting reads and saves through the real route; by hand until the brand chooses.
    const admin = await harness.asRole('org_admin', place.orgId);
    const settings = await call(admin, 'GET', '/v1/orders/workflow-settings');
    expect(settings.status, settings.text).toBe(200);
    expect(settings.body.exchangeBooking).toBe('by_hand');
    const { autoAssign, offerSeconds, maxOpen } = settings.body;
    const saved = await call(admin, 'PUT', '/v1/orders/workflow-settings', {
      autoAssign,
      offerSeconds,
      maxOpen,
      exchangeBooking: 'api',
    });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body.exchangeBooking).toBe('api');
    const back = await call(admin, 'PUT', '/v1/orders/workflow-settings', {
      autoAssign,
      offerSeconds,
      maxOpen,
      exchangeBooking: 'by_hand',
    });
    expect(back.body.exchangeBooking).toBe('by_hand');

    // Check 4: the agent's route opens it; nothing posts, A is untouched.
    const opened = await call(admin, 'POST', `/v1/orders/${a.id}/exchange`, {
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id, place.old.id), qty: 1 }],
      returnReason: 'size_issue',
      note: 'Wrong size: wants the other one',
      lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: '100000' }],
      deliveryChargePoisha: DELIVERY.toString(),
      refundChoice: 'credit',
    });
    expect(opened.status, opened.text).toBe(201);
    const b = opened.body.exchangeOrder as {
      id: string;
      orderNo: string;
      status: string;
      amounts: { codAmountPoisha: string; advancePaidPoisha: string };
    };
    const takebackId = opened.body.takebackId as string;
    expect(opened.body.creditPoisha).toBe('150000');
    expect(opened.body.creditUsedPoisha).toBe('106000');
    expect(b.status).toBe('confirmed');
    // new 100,000 + charge 6,000 − credit 150,000, never below zero.
    expect(b.amounts.codAmountPoisha).toBe('0');
    expect(b.amounts.advancePaidPoisha).toBe('106000');
    expect(await statusOf(place.orgId, a.id)).toBe('delivered');
    expect(await linesOf(place.orgId, a.id)).toEqual({ delivered: 2, returned: 0 });
    expect(await balancesBySubtype(place.orgId)).toEqual(afterA);
    expect(await takebackJournals(place.orgId)).toBe(0);

    // The two orders name each other on their pages.
    const pageA = await call(admin, 'GET', `/v1/orders/${a.id}`);
    expect(pageA.body.exchangedBy).toEqual([{ id: b.id, orderNo: b.orderNo, status: 'confirmed' }]);
    expect(pageA.body.exchangeOf).toBeNull();
    const pageB = await call(admin, 'GET', `/v1/orders/${b.id}`);
    expect(pageB.body.exchangeOf).toEqual({ id: a.id, orderNo: a.orderNo });
    expect(pageB.body.exchangedBy).toEqual([]);

    // Booked by hand: Book now leaves a failed row that says so, and no job.
    const actor = { orgId: place.orgId, userId: AGENT };
    const reserved = await withOrg(actor, (tx) =>
      booking.reserveConsignment(tx, actor, { orderId: b.id }),
    );
    expect(reserved.enqueued).toBe(false);
    const parcel = await parcelOf(place.orgId, b.id);
    expect(parcel).toMatchObject({
      booking_state: 'failed',
      booking_failure_code: EXCHANGE_BY_HAND,
      consignment_no: null,
    });
    expect(parcel?.booking_failure_message).toMatch(/panel/);
    expect(await bookingJobs(b.id)).toBe(0);
    // (The count sees a booking job: the original's, booked through the API.)
    expect(await bookingJobs(a.id)).toBeGreaterThan(0);
    // Asked again, the same row: never the API.
    const again = await withOrg(actor, (tx) =>
      booking.reserveConsignment(tx, actor, { orderId: b.id }),
    );
    expect(again).toEqual({ consignmentId: parcel?.id, enqueued: false });

    // Its label is refused until a consignment ID is entered.
    expect(
      await refusal(
        printing.print(
          agent(place.orgId),
          request(),
          { orderIds: [b.id], documents: ['label'] },
          null,
        ),
      ),
    ).toMatch(/LABEL_NOT_BOOKED|not booked/);

    // A number the courier does not know is refused; the one booked in its panel is taken.
    const parcelId = parcel?.id ?? '';
    const unknown = await call(admin, 'POST', `/v1/courier/parcels/${parcelId}/consignment`, {
      consignmentNo: 'FK-NOSUCH01',
    });
    expect(unknown.status).toBe(400);
    expect(unknown.text).toMatch(/no parcel FK-NOSUCH01/);
    const consignmentNo = await bookedInPanel(b.orderNo, 0n);
    const linked = await call(admin, 'POST', `/v1/courier/parcels/${parcelId}/consignment`, {
      consignmentNo,
    });
    expect(linked.status, linked.text).toBeLessThan(300);
    expect(await parcelOf(place.orgId, b.id)).toMatchObject({
      booking_state: 'booked',
      consignment_no: consignmentNo,
      cod_amount_poisha: '0',
    });
    // Booked, its label prints.
    const printedLabel = await printing.print(
      agent(place.orgId),
      request(),
      { orderIds: [b.id], documents: ['label'] },
      null,
    );
    expect(printedLabel.jobs).toHaveLength(1);
    expect(printedLabel.jobs[0]).toMatchObject({ orderId: b.id, document: 'label', lot: 1 });

    // Check 7: while B is out, the station refuses the old pieces by either label, saying why.
    await shipped(place, b.id);
    for (const opening of [{ orderId: a.id }, { code: a.consignmentNo }, { code: consignmentNo }]) {
      expect(await refusal(station.open(hub(place.orgId), request(), opening))).toMatch(
        new RegExp(`Exchange parcel ${b.orderNo} is not delivered yet`),
      );
    }

    // Check 5: the courier's delivered webhook for B swaps, then delivers B.
    const stockBeforeSwap = await stockAt(place.orgId, place.old.id, place.location);
    await courierSays(place, consignmentNo, 'handed_to_customer');
    expect(await statusOf(place.orgId, b.id)).toBe('delivered');
    expect(await statusOf(place.orgId, a.id)).toBe('exchange');
    expect(await linesOf(place.orgId, a.id)).toEqual({ delivered: 1, returned: 1 });
    // A's own journals are untouched: the swap is the take-back's.
    expect(await orderJournals(place.orgId, a.id)).toEqual(aJournals);
    const swapped = await takebackRow(place.orgId, takebackId);
    expect(swapped).toMatchObject({
      status: 'open',
      credit_poisha: '150000',
      leftover_poisha: '44000',
    });
    expect(swapped.swap_journal_id).not.toBeNull();
    // The swap and B's delivery are one transaction: the swap's journal, then B's delivery.
    const journals = await withSystem(
      (tx) =>
        tx.execute<{ key: string; txid: string }>(sql`
          select idempotency_key as key, created_txid::text as txid from ledger.journals
          where org_id = ${place.orgId}
            and idempotency_key in (${`order_takeback:${takebackId}:swapped`},
                                    ${`order:${b.id}:delivered`})
        `),
      { orgId: place.orgId },
    );
    expect(journals).toHaveLength(2);
    expect(new Set(journals.map((row) => row.txid)).size).toBe(1);
    // The rollup and the desk hear the swap on A's delivery day (its figures fell).
    const swapEvents = await withSystem(
      (tx) =>
        tx.execute<{
          payload: { id: string; deliveredAt: string | null; exchangeOrderId: string };
        }>(sql`
          select payload from events.outbox
          where org_id = ${place.orgId} and name = 'order.exchange_swapped'
        `),
      { orgId: place.orgId },
    );
    expect(swapEvents).toHaveLength(1);
    expect(swapEvents[0]?.payload).toMatchObject({ id: a.id, exchangeOrderId: b.id });
    expect(typeof swapEvents[0]?.payload.deliveredAt).toBe('string');
    // The leftover is recorded on the take-back, and is the buyer's only once the old pieces reach
    // the station, as a customer return's credit is (ledger audit W3).
    expect(await takebackRow(place.orgId, takebackId)).toMatchObject({ leftover_poisha: '44000' });
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);
    expect(await creditEntries(place.orgId, place.customerId)).toEqual([]);
    // The pieces are with the rider, not on the shelf yet.
    expect(await stockAt(place.orgId, place.old.id, place.location)).toEqual(stockBeforeSwap);

    // Until then the agent may still change refund or credit.
    await takebacks.setRefundChoice(agent(place.orgId), request(), takebackId, 'refund');
    await takebacks.setRefundChoice(agent(place.orgId), request(), takebackId, 'credit');
    // B's credit is the exchange's: no other credit goes on it.
    expect(await refusal(credit.useOnOrder(agent(place.orgId), request(), b.id, 1_000n))).toMatch(
      /BUYER_CREDIT_INVALID|exchange order/,
    );
    // M58: neither order is reviewed: B carries the exchange's credit as its advance, and A's
    // pieces are coming back.
    const reviews = harness.app.get(OutcomeReviewsService);
    expect(await refusal(reviews.redo(agent(place.orgId), request(), b.id))).toMatch(
      /holds an advance/,
    );
    expect(await refusal(reviews.redo(agent(place.orgId), request(), a.id))).toMatch(
      /returned pieces of this order after delivery/,
    );

    // The exchange's own label opens the original's bag.
    const { opened: bag } = await receiveBag(place, { code: consignmentNo }, 1);
    expect(bag.takeback).toMatchObject({
      kind: 'exchange',
      orderNo: a.orderNo,
      exchangeOrderNo: b.orderNo,
    });
    expect(await takebackRow(place.orgId, takebackId)).toMatchObject({ status: 'received' });
    // Received, the leftover is the buyer's, as credit (the agent's choice), and the choice is
    // fixed: a change now is made from the buyer's credit.
    expect(await creditOwed(place.orgId, place.customerId)).toBe(44_000n);
    expect(await creditEntries(place.orgId, place.customerId)).toEqual([
      { kind: 'exchange_leftover', amount: '44000', order_id: b.id },
    ]);
    expect(
      await refusal(takebacks.setRefundChoice(agent(place.orgId), request(), takebackId, 'refund')),
    ).not.toBe('not refused');
    // The order screens and the hub hear the receipt (D-1064).
    const receivedEvents = await withSystem(
      (tx) =>
        tx.execute<{ payload: { id: string; takebackId: string } }>(sql`
          select payload from events.outbox
          where org_id = ${place.orgId} and name = 'order.takeback_received'
            and payload->>'takebackId' = ${takebackId}
        `),
      { orgId: place.orgId },
    );
    expect(receivedEvents.map((row) => row.payload.id)).toEqual([a.id]);
    expect(await stockAt(place.orgId, place.old.id, place.location)).toEqual({
      onHand: stockBeforeSwap.onHand + 1,
      reserved: stockBeforeSwap.reserved,
    });

    const after = await balancesBySubtype(place.orgId);
    const moved = (subtype: string) => balance(after, subtype) - balance(before, subtype);
    expect(moved('customer_advance')).toBe(-44_000n);
    expect(moved('goods_in_transit')).toBe(0n);
    expect(moved('sales_revenue')).toBe(-250_000n);
    expect(moved('delivery_charge_income')).toBe(-12_000n);
    expect(moved('cogs')).toBe(100_000n);
    expect(moved('courier_receivable')).toBe(306_000n);
    expect(moved('inventory')).toBe(900_000n - 1_000_000n);
    expect(moved('other_receivable')).toBe(0n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    // The buyer's balance is exactly what Customer advance now owes them.
    expect(await creditOwed(place.orgId, place.customerId)).toBe(-moved('customer_advance'));
  }, 300_000);
});

describe('check 5: a piece missing from the bag, opened by the original’s label, refunded', () => {
  /*
   *   order A      2 × old @ 150,000, delivery 6,000, delivered
   *   exchange     both old pieces back (N = P = 300,000) for 1 × new @ 100,000 + 6,000
   *                → COD 0, credit used 106,000, leftover 194,000, refunded (the agent's choice)
   *   swap         Dr Sales 300,000 / Cr Customer advance 300,000; Dr GIT 80,000 / Cr COGS 80,000
   *   deliver B    Dr Customer advance 106,000 / Cr Sales 100,000 / Cr Delivery income 6,000
   *                Dr COGS 60,000 / Cr GIT 60,000
   *   receipt      1 of 2 pieces in the bag: Dr Inventory 40,000 / Dr Other receivables 40,000
   *                (a claim on the courier) / Cr GIT 80,000
   *
   * A goes to `exchange` with nothing delivered left; the buyer is owed 194,000 as a refund
   * request for accounts, which is what Customer advance holds.
   */
  it('claims the missing piece from the courier and owes the leftover as a refund', async () => {
    const place = await scene(ORG_SHORT, 'm59xshort');
    const before = await balancesBySubtype(place.orgId);
    const a = await delivered(place, 2);
    const exchanged = await exchange(place, a.id, {
      returnLines: [{ orderLineId: await lineOf(place.orgId, a.id, place.old.id), qty: 2 }],
      refundChoice: 'refund',
    });
    expect(exchanged.creditPoisha).toBe('300000');
    const b = exchanged.exchangeOrder;
    expect(b.amounts.codAmountPoisha).toBe('0');

    const actor = { orgId: place.orgId, userId: AGENT };
    const reserved = await withOrg(actor, (tx) =>
      booking.reserveConsignment(tx, actor, { orderId: b.id }),
    );
    const consignmentNo = await bookedInPanel(b.orderNo, 0n);
    await booking.linkConsignment(agent(place.orgId), request(), reserved.consignmentId, {
      consignmentNo,
    });
    await shipped(place, b.id);
    await courierSays(place, consignmentNo, 'handed_to_customer');
    expect(await statusOf(place.orgId, a.id)).toBe('exchange');
    expect(await linesOf(place.orgId, a.id)).toEqual({ delivered: 0, returned: 2 });
    // Ledger audit W3: nothing is the buyer's before the old pieces reach the station, so no
    // refund can be asked or paid for it yet, whichever way round.
    expect(await refundsOf(place.orgId, place.customerId)).toEqual([]);
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);
    expect(
      await refusal(credit.requestRefund(agent(place.orgId), request(), place.customerId, 1n)),
    ).toMatch(/BUYER_CREDIT_INVALID/);
    const accounts = context(place.orgId, `usr_m59x_accounts_${randomUUID().slice(0, 6)}`, [
      'accounts',
    ]);
    const wallet = await walletAccount(place.orgId);

    // The original's own label opens it; one piece of two is in the bag.
    const stockBefore = await stockAt(place.orgId, place.old.id, place.location);
    const opened = await station.open(hub(place.orgId), request(), { code: a.consignmentNo });
    expect(opened.takeback).toMatchObject({
      kind: 'exchange',
      orderNo: a.orderNo,
      exchangeOrderNo: b.orderNo,
    });
    const session = opened.session.id;
    if (opened.lots.recording === null) {
      await station.bag(hub(place.orgId), request(), session, {
        scanId: randomUUID(),
        action: 'open',
      });
    }
    await station.addByHand(hub(place.orgId), request(), session, {
      scanId: randomUUID(),
      skuId: place.old.id,
    });
    const receipt = {
      damaged: [] as { skuId: string; qty: number }[],
      returnReason: 'size_issue',
      reason: 'One piece missing from the rider’s bag.',
      damagedLocationId: place.damaged,
    };
    // A piece short is said, not assumed (D-939).
    expect(await refusal(station.receive(hub(place.orgId), request(), session, receipt))).not.toBe(
      'not refused',
    );
    await station.receive(hub(place.orgId), request(), session, {
      ...receipt,
      acknowledgeShort: true,
    });
    expect(await takebackRow(place.orgId, exchanged.takebackId)).toMatchObject({
      status: 'received',
    });
    expect(await stockAt(place.orgId, place.old.id, place.location)).toEqual({
      onHand: stockBefore.onHand + 1,
      reserved: stockBefore.reserved,
    });
    expect(await claimMemo(place.orgId, exchanged.takebackId)).toMatch(/Fake Courier/);

    const after = await balancesBySubtype(place.orgId);
    const moved = (subtype: string) => balance(after, subtype) - balance(before, subtype);
    expect(moved('customer_advance')).toBe(-194_000n);
    expect(moved('goods_in_transit')).toBe(0n);
    expect(moved('other_receivable')).toBe(40_000n);
    expect(moved('sales_revenue')).toBe(-100_000n);
    expect(moved('cogs')).toBe(60_000n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    // Received, the leftover goes to accounts as a refund (the agent's choice), and is paid:
    // Customer advance holds nothing for the buyer any more.
    expect(await refundsOf(place.orgId, place.customerId)).toEqual([
      { amount: '194000', status: 'requested' },
    ]);
    const [refund] = await withSystem(
      (tx) =>
        tx.execute<{ id: string }>(sql`
          select id from sales.buyer_refunds
          where org_id = ${place.orgId} and takeback_id = ${exchanged.takebackId}
        `),
      { orgId: place.orgId },
    );
    const paid = await credit.payRefund(accounts, request(), refund?.id ?? '', {
      walletAccountId: wallet,
    });
    expect(paid).toMatchObject({ status: 'paid' });
    const settled = await balancesBySubtype(place.orgId);
    expect(balance(settled, 'customer_advance') - balance(before, 'customer_advance')).toBe(0n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);
});

describe('check 6: the exchange refused calls it off', () => {
  it('cancelled before it ships: the original and Customer advance are as they were', async () => {
    const place = await scene(ORG_CANCEL, 'm59xcancel');
    const a = await delivered(place, 2);
    const aJournals = await orderJournals(place.orgId, a.id);
    const afterA = await balancesBySubtype(place.orgId);
    const exchanged = await exchange(place, a.id);
    const b = exchanged.exchangeOrder;

    await orders.transition(agent(place.orgId), request(), b.id, 'cancel', {
      reason: 'The buyer changed their mind',
    });
    expect(await statusOf(place.orgId, b.id)).toBe('cancelled');
    expect(await takebackRow(place.orgId, exchanged.takebackId)).toMatchObject({
      status: 'called_off',
      swapped_at: null,
      swap_journal_id: null,
      leftover_poisha: null,
    });
    expect(await statusOf(place.orgId, a.id)).toBe('delivered');
    expect(await linesOf(place.orgId, a.id)).toEqual({ delivered: 2, returned: 0 });
    expect(await orderJournals(place.orgId, a.id)).toEqual(aJournals);
    const after = await balancesBySubtype(place.orgId);
    expect(balance(after, 'customer_advance')).toBe(balance(afterA, 'customer_advance'));
    expect(after).toEqual(afterA);
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);
    expect(await creditEntries(place.orgId, place.customerId)).toEqual([]);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    // Called off, the station still refuses A's label (no take-back is open), and a new
    // exchange can be opened.
    expect(await refusal(station.open(hub(place.orgId), request(), { orderId: a.id }))).toMatch(
      /PACKING_NOT_RETURNABLE|delivered/,
    );
    // Left out, the exchange's delivery charge is the original's, as the page quotes it: never
    // the zone's rate of today, which differs here (A was charged below it).
    const second = await exchange(place, a.id, { deliveryChargePoisha: undefined });
    expect(second.exchangeOrder.status).toBe('confirmed');
    expect(second.exchangeOrder.amounts.deliveryChargePoisha).toBe(DELIVERY.toString());
    const [zone] = await withSystem(
      (tx) =>
        tx.execute<{ charge_poisha: string }>(sql`
          select z.charge_poisha::text from sales.orders o
          join sales.delivery_zones z on z.org_id = o.org_id and z.id = o.delivery_zone_id
          where o.org_id = ${place.orgId} and o.id = ${second.exchangeOrder.id}
        `),
      { orgId: place.orgId },
    );
    expect(zone?.charge_poisha).not.toBe(DELIVERY.toString());
  }, 300_000);

  it('refused at the door: the courier’s return calls it off, and B comes back as its own return', async () => {
    const place = await scene(ORG_REFUSED, 'm59xrefused');
    const a = await delivered(place, 1);
    const aJournals = await orderJournals(place.orgId, a.id);
    const exchanged = await exchange(place, a.id, {
      lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: '200000' }],
    });
    const b = exchanged.exchangeOrder;
    // 200,000 + 6,000 − 150,000.
    expect(b.amounts.codAmountPoisha).toBe('56000');
    const actor = { orgId: place.orgId, userId: AGENT };
    const reserved = await withOrg(actor, (tx) =>
      booking.reserveConsignment(tx, actor, { orderId: b.id }),
    );
    const consignmentNo = await bookedInPanel(b.orderNo, 56_000n);
    // The agent types the panel's ID under their own `own` scope: a colleague's is not found.
    expect(
      await refusal(
        booking.linkConsignment(
          agent(place.orgId),
          ownRequest('usr_m59x_colleague'),
          reserved.consignmentId,
          { consignmentNo },
        ),
      ),
    ).toMatch(/Not found/);
    await booking.linkConsignment(agent(place.orgId), ownRequest(AGENT), reserved.consignmentId, {
      consignmentNo,
    });
    await shipped(place, b.id);
    const shippedBalances = await balancesBySubtype(place.orgId);

    await courierSays(place, consignmentNo, 'coming_back');
    expect(await statusOf(place.orgId, b.id)).toBe('return_in_transit');
    expect(await takebackRow(place.orgId, exchanged.takebackId)).toMatchObject({
      status: 'called_off',
      swapped_at: null,
    });
    expect(await statusOf(place.orgId, a.id)).toBe('delivered');
    expect(await orderJournals(place.orgId, a.id)).toEqual(aJournals);
    const after = await balancesBySubtype(place.orgId);
    // Nothing posted for the exchange: Customer advance and the rest are where B's shipping left them.
    expect(after).toEqual(shippedBalances);
    expect(await creditOwed(place.orgId, place.customerId)).toBe(0n);

    // B's bag is B's own courier return now: its label opens B, not A's exchange.
    const opened = await station.open(hub(place.orgId), request(), { code: consignmentNo });
    expect(opened.takeback ?? null).toBeNull();
    expect(opened.session.orderId).toBe(b.id);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);
});

describe('ledger audit C1: the buyer prepays the difference, and the exchange order is delivered', () => {
  it('spends the credit and the verified advance, and owes the buyer nothing', async () => {
    // Beside check 7's brand: these figures are moves, measured from before the prepayment.
    const place = await scene(ORG_RULES, 'm59xprepaid');
    const a = await delivered(place, 1);
    // P = 150,000; a 200,000 piece and 6,000 delivery: advance 150,000, COD 56,000.
    const exchanged = await exchange(place, a.id, {
      lines: [{ skuId: place.fresh.id, qty: 1, unitPricePoisha: '200000' }],
    });
    const b = exchanged.exchangeOrder;
    const owedBefore = await creditOwed(place.orgId, place.customerId);
    const beforePrepay = await balancesBySubtype(place.orgId);

    // The buyer sends 50,000 by bKash for the difference; accounts verifies it. COD 6,000.
    const advances = harness.app.get(AdvancesService);
    const recorded = await advances.record(agent(place.orgId), request(), b.id, {
      method: 'bkash',
      transactionRef: 'M59XPREPAID1',
      amountPoisha: '50000',
    });
    await advances.verify(
      context(place.orgId, `usr_m59x_accounts_${randomUUID().slice(0, 6)}`),
      request(),
      recorded.id,
      await walletAccount(place.orgId),
    );
    const actor = { orgId: place.orgId, userId: AGENT };
    const reserved = await withOrg(actor, (tx) =>
      booking.reserveConsignment(tx, actor, { orderId: b.id }),
    );
    const consignmentNo = await bookedInPanel(b.orderNo, 6_000n);
    await booking.linkConsignment(agent(place.orgId), request(), reserved.consignmentId, {
      consignmentNo,
    });
    expect(await parcelOf(place.orgId, b.id)).toMatchObject({ cod_amount_poisha: '6000' });
    await shipped(place, b.id);
    const beforeDelivery = await balancesBySubtype(place.orgId);

    // Delivered in full: the advance is used up (`applied`) by the same delivery that swaps.
    await courierSays(place, consignmentNo, 'handed_to_customer');
    expect(await statusOf(place.orgId, b.id)).toBe('delivered');
    expect(await statusOf(place.orgId, a.id)).toBe('exchange');
    expect(await takebackRow(place.orgId, exchanged.takebackId)).toMatchObject({
      credit_poisha: '150000',
      leftover_poisha: '0',
    });
    expect(await creditOwed(place.orgId, place.customerId)).toBe(owedBefore);

    const after = await balancesBySubtype(place.orgId);
    const moved = (since: ReadonlyMap<string, bigint>, subtype: string) =>
      balance(after, subtype) - balance(since, subtype);
    // The delivery: the swap (Dr Sales 150,000 / Cr Customer advance 150,000; Dr GIT / Cr COGS
    // 40,000), then B's own (Dr Customer advance 200,000 + Dr Courier receivable 6,000 / Cr Sales
    // 200,000 + Cr Delivery income 6,000; Dr COGS / Cr GIT 60,000).
    expect(moved(beforeDelivery, 'customer_advance')).toBe(50_000n);
    expect(moved(beforeDelivery, 'sales_revenue')).toBe(-50_000n);
    expect(moved(beforeDelivery, 'delivery_charge_income')).toBe(-6_000n);
    expect(moved(beforeDelivery, 'courier_receivable')).toBe(6_000n);
    expect(moved(beforeDelivery, 'cogs')).toBe(20_000n);
    expect(moved(beforeDelivery, 'goods_in_transit')).toBe(-20_000n);
    // Over the whole: the bKash money is the brand's, and nothing is left owed to the buyer.
    expect(moved(beforePrepay, 'wallet_bkash')).toBe(50_000n);
    expect(moved(beforePrepay, 'customer_advance')).toBe(0n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);
});

describe('ledger audit W1: a courier’s partial on an exchange waits for a person', () => {
  it('books nothing on the courier’s partial or its later return, then the person’s delivered swaps', async () => {
    // Beside check 7's brand: these figures are moves.
    const place = await scene(ORG_RULES, 'm59xheld');
    const a = await delivered(place, 1);
    const exchanged = await exchange(place, a.id);
    const b = exchanged.exchangeOrder;
    const actor = { orgId: place.orgId, userId: AGENT };
    const reserved = await withOrg(actor, (tx) =>
      booking.reserveConsignment(tx, actor, { orderId: b.id }),
    );
    const consignmentNo = await bookedInPanel(b.orderNo, 0n);
    await booking.linkConsignment(agent(place.orgId), request(), reserved.consignmentId, {
      consignmentNo,
    });
    await shipped(place, b.id);
    const shippedBalances = await balancesBySubtype(place.orgId);
    const unswapped = { status: 'open', swapped_at: null };

    // The courier's "partly delivered" books nothing: its delivery would swap, which nothing
    // undoes, and the buyer may have kept the old pieces.
    await courierSays(place, consignmentNo, 'part_handed');
    expect(await statusOf(place.orgId, b.id)).toBe('shipped');
    expect(await takebackRow(place.orgId, exchanged.takebackId)).toMatchObject(unswapped);
    expect(await balancesBySubtype(place.orgId)).toEqual(shippedBalances);
    // Nor its later "coming back": the old pieces travel back under the same consignment, and
    // calling the exchange off would be for good.
    await courierSays(place, consignmentNo, 'coming_back');
    expect(await statusOf(place.orgId, b.id)).toBe('shipped');
    // A courier with a second return status (RedX's "returned", Pathao's "paid return") is held
    // as well: the first one moved the parcel's tracking off "partly delivered".
    await courierSays(place, consignmentNo, 'back_at_warehouse');
    expect(await statusOf(place.orgId, b.id)).toBe('shipped');
    expect(await statusOf(place.orgId, a.id)).toBe('delivered');
    expect(await takebackRow(place.orgId, exchanged.takebackId)).toMatchObject(unswapped);
    expect(await balancesBySubtype(place.orgId)).toEqual(shippedBalances);

    // The person called the buyer, who took the new piece: delivered, by the person's word.
    const parcel = await parcelOf(place.orgId, b.id);
    await sync.setStatusManually(agent(place.orgId), request(), parcel?.id ?? '', {
      status: 'delivered',
      rawStatus: 'Delivered (buyer confirmed on the phone)',
      reason: 'The buyer took the new piece and gave the old one to the rider.',
      collectedPoisha: '0',
    });
    expect(await statusOf(place.orgId, b.id)).toBe('delivered');
    expect(await statusOf(place.orgId, a.id)).toBe('exchange');
    expect(await takebackRow(place.orgId, exchanged.takebackId)).toMatchObject({
      status: 'open',
      leftover_poisha: '44000',
    });
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  }, 300_000);
});

describe('check 7: what the station still refuses', () => {
  it('refuses a delivered order with no take-back', async () => {
    const place = await scene(ORG_RULES, 'm59xrules');
    const a = await delivered(place, 1);
    for (const opening of [{ orderId: a.id }, { code: a.consignmentNo }]) {
      expect(await refusal(station.open(hub(place.orgId), request(), opening))).toMatch(
        /PACKING_NOT_RETURNABLE|delivered/,
      );
    }
    // And an exchange is refused on an order not delivered.
    const pending = await orders.create(agent(place.orgId), request(), {
      channel: 'phone',
      customerId: place.customerId,
      locationId: place.location,
      courierId: place.courierId,
      deliveryChargePoisha: DELIVERY.toString(),
      lines: [{ skuId: place.old.id, qty: 1, unitPricePoisha: OLD_PRICE.toString() }],
    });
    expect(await refusal(exchange(place, pending.id))).toMatch(/ORDER_|TAKEBACK_|not/);
    // A second exchange of the same piece while the first is open is refused.
    const opened = await exchange(place, a.id);
    expect(await refusal(exchange(place, a.id))).toMatch(/already open|TAKEBACK/);
    // The exchange order keeps the original's buyer: it spends their credit (D-1056); and that
    // buyer is never merged away while the exchange is open.
    const numbers = harness.app.get(CustomerNumbersService);
    const other = await seedCustomer(place.orgId, {
      phoneE164: '+8801712345682',
      name: 'Farhana Akter',
    });
    expect(
      await refusal(
        numbers.changeBuyer(agent(place.orgId), request(), opened.exchangeOrder.id, {
          customerId: other,
          reason: 'Wrong buyer picked',
        }),
      ),
    ).toMatch(/exchange order/);
    expect(
      await refusal(
        numbers.merge(agent(place.orgId), request(), other, {
          otherCustomerId: place.customerId,
          reason: 'Same person',
        }),
      ),
    ).not.toBe('not refused');
    // The original shows the exchange open.
    expect(await takebacks.forOrder(agent(place.orgId), request(), a.id)).toMatchObject({
      items: [expect.objectContaining({ kind: 'exchange', status: 'open' })],
    });
  }, 300_000);
});
