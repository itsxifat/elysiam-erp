import { randomUUID } from 'node:crypto';

import type { CustomerReturnOpenInput } from '@elysium/contracts/takebacks';
import { SEED_ORG_IDS, withGlobal, withOrg, withSystem } from '@elysium/db';
import { poisha } from '@elysium/domain';
import { sql, type SQL } from 'drizzle-orm';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { attachScope } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { JobsRuntime } from '../../platform/jobs/jobs.runtime.js';
import { startHttpHarness, type HttpHarness } from '../../testing/http-harness.js';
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
  applyCourierMigrations,
  makeBankWallet,
  makeCourier,
  makeLocation,
  seedShippedOrder,
} from '../courier/courier.testing.js';
import { OutcomeReviewsService } from '../courier/reviews.service.js';
import { CourierSyncService } from '../courier/sync.service.js';
import { INVENTORY_API, type InventoryApi } from '../inventory/inventory.api.js';
import {
  seedProductWithSkus,
  warehouseId,
  type SeededSku,
} from '../inventory/inventory.testing.js';
import { PACKING_QUEUE_DEFINITIONS } from '../packing/packing.queues.js';
import { ReturnStationService } from '../packing/return-station.service.js';
import { BuyerCreditService } from './buyer-credit.service.js';
import { CustomerNumbersService } from './numbers.service.js';
import { OrdersService } from './orders.service.js';
import {
  balancesBySubtype,
  ownRiderCourier,
  seedCustomer,
  stockAt,
  trialBalanceDifference,
  walletAccount,
} from './orders.testing.js';
import { ReturnReasonsService } from './returns.service.js';
import { TakebacksService } from './takebacks.service.js';

/**
 * Customer returns after delivery and buyer credit, on real Postgres (M59 Part A, D-1054 to
 * D-1058): the agent's routes, the return station's receipt and accounts' refund, each through the
 * real services, with every figure read back from the journal lines.
 *
 * 1. **A whole return kept as credit.** Opening posts nothing; the station's receipt puts the
 *    pieces back at their dispatch cost (the damaged one on the damaged shelf), takes back the
 *    sale less the delivery charge the buyer bears, and owes the rest as credit. The order is
 *    `returned`, its lines say so, the buyer's lifetime value falls. A later order spends the
 *    credit as its advance (its COD falls), and its delivery relieves Customer advance by it.
 *    Credit on an order cancelled goes back on the balance.
 * 2. **A part returned and refunded.** One piece of two, no charge: the order stays delivered,
 *    accounts pays the refund from a wallet, once.
 * 3. **What is refused.** Not delivered, more pieces than the buyer holds, a charge above the
 *    pieces' value, a second open return; a cancelled one books nothing and the station will not
 *    take it.
 * 4. **The courier's pickup** (D-1058): asked from its job; refused, the agent asks again; and an
 *    order with a customer return is never reviewed by M58.
 * 5. **Another brand** sees nothing.
 * 6. **A short collection** (D-1060): the rider brought back less than the COD, booked to Sales
 *    discounts; the buyer is never owed what they never paid, and every piece back clears it.
 * 7. **The guards** (ledger audit W1, W2, W5, W6): credit stays with its buyer through a buyer
 *    change or a merge, the hub and marketing work no returns or credit, and pieces the station
 *    has scanned back whole, the bag closed, are received there, never cancelled (D-1071).
 * 8. **Opened at the hub** (D-1071): short of every piece back and the bag closed, the agent's
 *    cancel cancels the station's inspection too: its recording stops, it takes no more scans,
 *    it is never received, and nothing is booked.
 *
 * Each money scenario has its own brand: the balances are Σ over a brand's journal lines.
 */

const ORG_CREDIT = SEED_ORG_IDS.orvo ?? '';
const ORG_REFUND = SEED_ORG_IDS['oura-lifestyle'] ?? '';
const ORG_RULES = SEED_ORG_IDS['wear-x-clothing'] ?? '';
const ORG_COURIER = SEED_ORG_IDS['elysium-lifestyle-bd'] ?? '';
const ORG_SHORT = SEED_ORG_IDS.beownz ?? '';

const AGENT = `usr_m59_agent_${randomUUID().slice(0, 6)}`;
const HUB = `usr_m59_hub_${randomUUID().slice(0, 6)}`;
const ACCOUNTANT = `usr_m59_accounts_${randomUUID().slice(0, 6)}`;
const WEBHOOK_SECRET = 'a-webhook-secret-of-sufficient-length';

const UNIT_PRICE = 150_000n;
const UNIT_COST = 40_000n;
const DELIVERY = 6_000n;

let harness: HttpHarness;
let jobs: JobsRuntime | undefined;
let orders: OrdersService;
let takebacks: TakebacksService;
let credit: BuyerCreditService;
let station: ReturnStationService;
let inventory: InventoryApi;
let reasons: ReturnReasonsService;

beforeAll(async () => {
  process.env.COURIER_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString('base64');
  resetCourierEnv();
  harness = await startHttpHarness('m59-takebacks');
  await applyCourierMigrations();
  // Queues only, no handlers: the pickup job is enqueued by the agent's act and run by hand.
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
      [AGENT, 'M59 agent'],
      [HUB, 'M59 hub'],
      [ACCOUNTANT, 'M59 accounts'],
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
  inventory = harness.app.get<InventoryApi>(INVENTORY_API);
  reasons = harness.app.get(ReturnReasonsService);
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
const accounts = (orgId: string) => context(orgId, ACCOUNTANT, ['accounts']);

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

interface Scene {
  readonly orgId: string;
  readonly location: string;
  readonly damaged: string;
  readonly customerId: string;
  readonly courierId: string;
  readonly wallet: string;
  readonly sku: SeededSku;
}

async function scene(orgId: string, slug: string): Promise<Scene> {
  const { skus } = await seedProductWithSkus(orgId, slug, 1);
  const sku = skus[0];
  if (sku === undefined) throw new Error('no SKU seeded');
  const place: Scene = {
    orgId,
    location: await warehouseId(orgId),
    damaged: await makeLocation(orgId, { code: 'DAMAGED', name: 'Damaged shelf', kind: 'damaged' }),
    customerId: await seedCustomer(orgId, { phoneE164: '+8801712345680', name: 'Sharmin Akter' }),
    courierId: await ownRiderCourier(orgId),
    wallet: await walletAccount(orgId),
    sku,
  };
  const actor = { orgId, userId: ACCOUNTANT };
  await withOrg(actor, (tx) =>
    inventory.receiveSupply(tx, actor, {
      supplyId: randomUUID(),
      supplierId: randomUUID(),
      locationId: place.location,
      branchId: null,
      occurredAt: new Date(),
      lines: [{ skuId: sku.id, qty: 20, unitCostPoisha: poisha(UNIT_COST) }],
    }),
  );
  return place;
}

async function takeOrder(place: Scene, qty: number): Promise<{ id: string; orderNo: string }> {
  const created = await orders.create(agent(place.orgId), request(), {
    channel: 'phone',
    customerId: place.customerId,
    locationId: place.location,
    courierId: place.courierId,
    deliveryChargePoisha: DELIVERY.toString(),
    lines: [{ skuId: place.sku.id, qty, unitPricePoisha: UNIT_PRICE.toString() }],
  });
  return { id: created.id, orderNo: created.orderNo };
}

async function move(
  place: Scene,
  orderId: string,
  trigger: Parameters<OrdersService['transition']>[3],
  options: Parameters<OrdersService['transition']>[4] = {},
): Promise<void> {
  if (trigger === 'ship') {
    await printLabelsForTest({ orgId: place.orgId, orderId, userId: AGENT });
    await orders.transition(agent(place.orgId), request(), orderId, 'pack', {
      courierId: place.courierId,
    });
  }
  await orders.transition(agent(place.orgId), request(), orderId, trigger, options);
}

async function delivered(place: Scene, qty: number) {
  const order = await takeOrder(place, qty);
  await move(place, order.id, 'confirm');
  await move(place, order.id, 'ship', { courierId: place.courierId });
  await move(place, order.id, 'deliver');
  return order;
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

async function orderRow(orgId: string, orderId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{
        status: string;
        cod: string;
        advance: string;
        credit: string;
        spent: string;
        delivered: number;
        returned: number;
      }>(sql`
        select o.status::text as status, o.cod_amount_poisha::text as cod,
               o.advance_paid_poisha::text as advance, o.buyer_credit_poisha::text as credit,
               o.buyer_credit_spent_poisha::text as spent,
               sum(l.delivered_qty)::int as delivered, sum(l.returned_qty)::int as returned
        from sales.orders o
        join sales.order_lines l on l.org_id = o.org_id and l.order_id = o.id
        where o.org_id = ${orgId} and o.id = ${orderId}
        group by o.id
      `),
    { orgId },
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no order');
  return row;
}

/** A journal's lines by account subtype, debit minus credit. */
async function journalBySubtype(orgId: string, sourceType: string, sourceId: string) {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ subtype: string; net: string; journals: number }>(sql`
        select a.subtype::text as subtype,
               (sum(l.debit_poisha) - sum(l.credit_poisha))::text as net,
               count(distinct j.id)::int as journals
        from ledger.journals j
        join ledger.journal_lines l on l.org_id = j.org_id and l.journal_id = j.id
        join ledger.accounts a on a.org_id = l.org_id and a.id = l.account_id
        where j.org_id = ${orgId} and j.source_type = ${sourceType} and j.source_id = ${sourceId}
        group by a.subtype
      `),
    { orgId },
  );
  return new Map(rows.map((row) => [row.subtype, BigInt(row.net)]));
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

async function ltvOf(orgId: string, customerId: string): Promise<bigint> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ ltv: string }>(sql`
        select ltv_poisha::text as ltv from sales.customers
        where org_id = ${orgId} and id = ${customerId}
      `),
    { orgId },
  );
  return BigInt(rows[0]?.ltv ?? '0');
}

/** Σ every buyer's credit balance: what Customer advance owes them, in the brand. */
async function creditOwed(orgId: string): Promise<bigint> {
  const rows = await withSystem(
    (tx) =>
      tx.execute<{ total: string }>(sql`
        select coalesce(sum(balance_poisha), 0)::text as total from sales.buyer_credit_balances
        where org_id = ${orgId}
      `),
    { orgId },
  );
  return BigInt(rows[0]?.total ?? '0');
}

const balance = (map: ReadonlyMap<string, bigint>, subtype: string) => map.get(subtype) ?? 0n;

/** The pieces in hand at the return station: opened by order number or id, counted by hand. */
async function receiveAtStation(
  place: Scene,
  opening: { readonly code: string } | { readonly orderId: string },
  pieces: number,
  damaged: number,
) {
  const opened = await station.open(hub(place.orgId), request(), opening);
  expect(opened.takeback).toMatchObject({ kind: 'customer_return', status: 'open' });
  const id = opened.session.id;
  if (opened.lots.recording === null) {
    await station.bag(hub(place.orgId), request(), id, { scanId: randomUUID(), action: 'open' });
  }
  for (let piece = 0; piece < pieces; piece += 1) {
    await station.addByHand(hub(place.orgId), request(), id, {
      scanId: randomUUID(),
      skuId: place.sku.id,
    });
  }
  return station.receive(hub(place.orgId), request(), id, {
    damaged: damaged === 0 ? [] : [{ skuId: place.sku.id, qty: damaged }],
    returnReason: 'size_issue',
    reason: 'Customer return received at the hub.',
    damagedLocationId: place.damaged,
  });
}

describe('check 1: a return in two parts, kept as credit, then spent', () => {
  /*
   *   order        2 × 150,000, delivery 6,000 → COD 306,000, delivered
   *   return 1     one piece, charge = the delivery charge 6,000 (the owner's rule), opened at the
   *                station by the order's number
   *                Dr Sales revenue 150,000 / Cr Customer advance 144,000
   *                                         / Cr Delivery charge income 6,000
   *                Dr Inventory 40,000 / Cr COGS 40,000; the order stays delivered with one piece
   *   return 2     the other piece, damaged, charge waived → the order is returned
   *                Dr Sales revenue 150,000 / Cr Customer advance 150,000
   *                Dr Inventory 40,000 / Cr COGS 40,000 (to the damaged shelf)
   *   credit       294,000; a later order 1 × 150,000 + 6,000 spends 156,000 of it
   */
  it('books each receipt, owes the buyer, and a later order spends the credit', async () => {
    const place = await scene(ORG_CREDIT, 'm59credit');
    const order = await delivered(place, 2);
    const line = await lineOf(place.orgId, order.id);
    expect(await ltvOf(place.orgId, place.customerId)).toBe(300_000n);
    const stockBefore = await stockAt(place.orgId, place.sku.id, place.location);

    const opened = await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
      lines: [{ orderLineId: line, qty: 1 }],
      returnReason: 'size_issue',
      how: 'customer_sends',
      refundChoice: 'credit',
    });
    expect(opened.canOpen).toBe(false);
    const first = opened.items[0];
    expect(first).toMatchObject({ status: 'open', chargePoisha: '6000', refundChoice: 'credit' });
    // Opening books nothing: the brand owes nothing until the pieces are in its hands.
    expect(await takebackJournals(place.orgId)).toBe(0);
    expect(await creditOwed(place.orgId)).toBe(0n);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);

    const done = await receiveAtStation(place, { code: order.orderNo }, 1, 0);
    expect(done.session.status).toBe('completed');
    expect(done.takeback).toMatchObject({ status: 'received', kind: 'customer_return' });
    // Invariant 5: no cost and no money at the station.
    expect(JSON.stringify(done).toLowerCase()).not.toMatch(/cost|poisha/);

    const journal = await journalBySubtype(place.orgId, 'order_takeback', first?.id ?? '');
    expect(balance(journal, 'sales_revenue')).toBe(150_000n);
    expect(balance(journal, 'customer_advance')).toBe(-144_000n);
    expect(balance(journal, 'delivery_charge_income')).toBe(-6_000n);
    expect(balance(journal, 'inventory')).toBe(UNIT_COST);
    expect(balance(journal, 'cogs')).toBe(-UNIT_COST);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    expect(await creditOwed(place.orgId)).toBe(144_000n);
    expect(await orderRow(place.orgId, order.id)).toMatchObject({
      status: 'delivered',
      delivered: 1,
      returned: 1,
    });
    expect(await ltvOf(place.orgId, place.customerId)).toBe(150_000n);

    // The second piece, later: damaged, and the agent waived the charge.
    const again = await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
      lines: [{ orderLineId: line, qty: 1 }],
      returnReason: 'quality_issue',
      how: 'in_hand',
      chargePoisha: '0',
      refundChoice: 'credit',
    });
    const second = again.items.find((row) => row.status === 'open');
    expect(second).toMatchObject({ chargePoisha: '0' });
    await receiveAtStation(place, { orderId: order.id }, 1, 1);
    const journal2 = await journalBySubtype(place.orgId, 'order_takeback', second?.id ?? '');
    expect(balance(journal2, 'sales_revenue')).toBe(150_000n);
    expect(balance(journal2, 'customer_advance')).toBe(-150_000n);
    expect(balance(journal2, 'delivery_charge_income')).toBe(0n);
    expect(balance(journal2, 'inventory')).toBe(UNIT_COST);

    const books = await balancesBySubtype(place.orgId);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    expect(balance(books, 'sales_revenue')).toBe(0n);
    expect(balance(books, 'cogs')).toBe(0n);
    expect(balance(books, 'delivery_charge_income')).toBe(-12_000n);
    expect(balance(books, 'customer_advance')).toBe(-294_000n);
    // Customer advance owes exactly what the buyers' credit says.
    expect(await creditOwed(place.orgId)).toBe(294_000n);

    expect(await orderRow(place.orgId, order.id)).toMatchObject({
      status: 'returned',
      delivered: 0,
      returned: 2,
    });
    expect((await stockAt(place.orgId, place.sku.id, place.location)).onHand).toBe(
      stockBefore.onHand + 1,
    );
    expect((await stockAt(place.orgId, place.sku.id, place.damaged)).onHand).toBe(1);
    expect(await ltvOf(place.orgId, place.customerId)).toBe(0n);

    const view = await takebacks.forOrder(agent(place.orgId), request(), order.id);
    expect(view.items.find((row) => row.id === first?.id)).toMatchObject({
      status: 'received',
      valuePoisha: '150000',
      owedPoisha: '144000',
      refund: null,
    });
    // The returns report counts it in a column of its own.
    const report = await reasons.report(agent(place.orgId), request(), '2026-01-01', '2099-12-31');
    expect(report.customerReturns).toBe(1);

    // A later order: the credit is its advance, so its COD falls by as much.
    const next = await takeOrder(place, 1);
    const used = await credit.useOnOrder(agent(place.orgId), request(), next.id, 156_000n);
    expect(used).toMatchObject({ codAmountPoisha: '0', buyerCreditPoisha: '156000' });
    expect(await creditOwed(place.orgId)).toBe(138_000n);
    // No more than the order will collect, and no more than the buyer has.
    expect(await refusal(credit.useOnOrder(agent(place.orgId), request(), next.id, 1n))).toMatch(
      /BUYER_CREDIT_INVALID|ORDER_TOTAL_INVALID/,
    );

    await move(place, next.id, 'confirm');
    await move(place, next.id, 'ship', { courierId: place.courierId });
    await move(place, next.id, 'deliver');
    expect(await orderRow(place.orgId, next.id)).toMatchObject({
      status: 'delivered',
      credit: '156000',
      spent: '156000',
    });
    const after = await balancesBySubtype(place.orgId);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    expect(balance(after, 'customer_advance')).toBe(-138_000n);
    expect(await creditOwed(place.orgId)).toBe(138_000n);

    // Credit on an order that is cancelled goes back on the balance, never forfeited.
    const third = await takeOrder(place, 1);
    await credit.useOnOrder(agent(place.orgId), request(), third.id, 10_000n);
    expect(await creditOwed(place.orgId)).toBe(128_000n);
    await orders.transition(agent(place.orgId), request(), third.id, 'cancel', {
      reason: 'The buyer changed their mind',
    });
    expect(await creditOwed(place.orgId)).toBe(138_000n);
    expect(await orderRow(place.orgId, third.id)).toMatchObject({ credit: '0', spent: '0' });
    expect(balance(await balancesBySubtype(place.orgId), 'customer_advance')).toBe(-138_000n);

    // Two orders racing for the same credit: exactly one gets it.
    const [left, right] = [await takeOrder(place, 1), await takeOrder(place, 1)];
    const raced = await Promise.allSettled(
      [left, right].map((each) =>
        credit.useOnOrder(agent(place.orgId), request(), each.id, 138_000n),
      ),
    );
    expect(raced.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const lost = raced.find((outcome) => outcome.status === 'rejected');
    expect(lost?.reason).toBeInstanceOf(Error);
    expect(await refusal(Promise.reject(lost?.reason as Error))).toMatch(/BUYER_CREDIT_INVALID/);
    expect(await creditOwed(place.orgId)).toBe(0n);
    const credited = [await orderRow(place.orgId, left.id), await orderRow(place.orgId, right.id)]
      .map((row) => row.credit)
      .sort();
    expect(credited).toEqual(['0', '138000']);
    expect(balance(await balancesBySubtype(place.orgId), 'customer_advance')).toBe(-138_000n);

    const ledger = await credit.creditOf(agent(place.orgId), request(), place.customerId);
    expect(ledger.balancePoisha).toBe('0');
    expect(ledger.entries.map((entry) => entry.kind).sort()).toEqual(
      ['applied', 'applied', 'applied', 'released', 'return_credit', 'return_credit'].sort(),
    );
  });
});

describe('check 2: a part returned and refunded by accounts', () => {
  it('leaves the order delivered, and accounts pays the refund once', async () => {
    const place = await scene(ORG_REFUND, 'm59refund');
    const order = await delivered(place, 2);
    await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
      lines: [{ orderLineId: await lineOf(place.orgId, order.id), qty: 1 }],
      returnReason: 'quality_issue',
      how: 'in_hand',
      chargePoisha: '0',
      refundChoice: 'refund',
    });
    await receiveAtStation(place, { orderId: order.id }, 1, 0);

    expect(await orderRow(place.orgId, order.id)).toMatchObject({
      status: 'delivered',
      delivered: 1,
      returned: 1,
    });
    // The refund waits for accounts; the credit it came from is spoken for.
    expect(await creditOwed(place.orgId)).toBe(0n);
    const queue = await credit.refundQueue(accounts(place.orgId), request(), {
      status: 'requested',
      limit: 100,
    });
    expect(queue.items).toHaveLength(1);
    const refund = queue.items[0];
    expect(refund).toMatchObject({ amountPoisha: '150000', status: 'requested' });
    expect(balance(await balancesBySubtype(place.orgId), 'customer_advance')).toBe(-150_000n);
    // Nothing is left to refund: a request above the balance is refused.
    expect(
      await refusal(credit.requestRefund(agent(place.orgId), request(), place.customerId, 1n)),
    ).toMatch(/BUYER_CREDIT_INVALID/);

    const paid = await credit.payRefund(accounts(place.orgId), request(), refund?.id ?? '', {
      walletAccountId: place.wallet,
      refundRef: 'BK7A9X2Q1',
    });
    expect(paid).toMatchObject({ status: 'paid', refundRef: 'BK7A9X2Q1' });
    const books = await balancesBySubtype(place.orgId);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    expect(balance(books, 'customer_advance')).toBe(0n);
    expect(balance(books, 'wallet_bkash')).toBe(-150_000n);
    expect(balance(books, 'sales_revenue')).toBe(-150_000n);

    expect(
      await refusal(
        credit.payRefund(accounts(place.orgId), request(), refund?.id ?? '', {
          walletAccountId: place.wallet,
        }),
      ),
    ).toMatch(/already paid/);
    expect(balance(await balancesBySubtype(place.orgId), 'wallet_bkash')).toBe(-150_000n);
  });
});

describe('D-1060: a short collection is never owed back', () => {
  /*
   *   order        2 × 150,000, delivery 6,000 → COD 306,000; the rider collected 286,000:
   *                Dr Sales discounts 20,000 on the delivery
   *   return 1     one piece, the default charge 6,000: its share of the shortfall 10,000, so the
   *                buyer paid 140,000 for it and is owed 134,000 (not 144,000)
   *                Dr Sales revenue 150,000 / Cr Sales discounts 10,000 / Cr Customer advance
   *                134,000 / Cr Delivery charge income 6,000
   *   return 2     the other piece, no charge: the rest of the shortfall, owed 140,000; Sales
   *                discounts back to 0, and the buyer is owed 274,000: the 280,000 they paid for
   *                the items less the 6,000 charge
   */
  it('takes each returned piece’s share off what the buyer is owed', async () => {
    const place = await scene(ORG_SHORT, 'm59short');
    const order = await takeOrder(place, 2);
    await move(place, order.id, 'confirm');
    await move(place, order.id, 'ship', { courierId: place.courierId });
    await move(place, order.id, 'deliver', {
      deliver: { collectedPoisha: '286000', differenceReason: 'The buyer bargained at the door.' },
    });
    expect(balance(await balancesBySubtype(place.orgId), 'sales_discounts')).toBe(20_000n);
    const line = await lineOf(place.orgId, order.id);

    const before = await takebacks.forOrder(agent(place.orgId), request(), order.id);
    expect(before.collectionDifferencePoisha).toBe('20000');
    // A charge above what the buyer paid for the piece (150,000 less its 10,000) is refused.
    expect(
      await refusal(
        takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
          lines: [{ orderLineId: line, qty: 1 }],
          returnReason: 'size_issue',
          how: 'in_hand',
          chargePoisha: '140001',
          refundChoice: 'credit',
        }),
      ),
    ).toMatch(/TAKEBACK_CHARGE_INVALID/);
    const opened = await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
      lines: [{ orderLineId: line, qty: 1 }],
      returnReason: 'size_issue',
      how: 'in_hand',
      refundChoice: 'credit',
    });
    expect(opened.items[0]).toMatchObject({ chargePoisha: '6000', status: 'open' });
    await receiveAtStation(place, { orderId: order.id }, 1, 0);
    const first = opened.items[0]?.id ?? '';
    const journal = await journalBySubtype(place.orgId, 'order_takeback', first);
    expect(balance(journal, 'sales_revenue')).toBe(150_000n);
    expect(balance(journal, 'sales_discounts')).toBe(-10_000n);
    expect(balance(journal, 'customer_advance')).toBe(-134_000n);
    expect(balance(journal, 'delivery_charge_income')).toBe(-6_000n);
    expect(await creditOwed(place.orgId)).toBe(134_000n);
    const shown = await takebacks.forOrder(agent(place.orgId), request(), order.id);
    expect(shown.items[0]).toMatchObject({ valuePoisha: '140000', owedPoisha: '134000' });
    expect(shown.collectionDifferencePoisha).toBe('10000');

    await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
      lines: [{ orderLineId: line, qty: 1 }],
      returnReason: 'size_issue',
      how: 'in_hand',
      chargePoisha: '0',
      refundChoice: 'credit',
    });
    await receiveAtStation(place, { orderId: order.id }, 1, 0);
    const books = await balancesBySubtype(place.orgId);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    expect(balance(books, 'sales_discounts')).toBe(0n);
    expect(balance(books, 'sales_revenue')).toBe(0n);
    expect(await creditOwed(place.orgId)).toBe(274_000n);
    // The 286,000 the rider collected, less the delivery charge and the return charge the
    // brand keeps.
    expect(balance(books, 'customer_advance')).toBe(-274_000n);
    expect(balance(books, 'delivery_charge_income')).toBe(-12_000n);
    expect((await orderRow(place.orgId, order.id)).status).toBe('returned');
  });
});

describe('the guards: credit stays with its buyer, the pieces at the hub', () => {
  it('refuses the hub and marketing, a cancel at the station, a buyer change and a merge', async () => {
    const place = await scene(ORG_SHORT, 'm59guards');
    const numbers = harness.app.get(CustomerNumbersService);
    const order = await delivered(place, 1);
    const line = await lineOf(place.orgId, order.id);
    const ask: CustomerReturnOpenInput = {
      lines: [{ orderLineId: line, qty: 1 }],
      returnReason: 'size_issue',
      how: 'in_hand',
      refundChoice: 'credit',
    };

    // W5: the order desk's work, not the hub's nor marketing's.
    const warehouse = context(place.orgId, HUB, ['warehouse']);
    const marketing = context(place.orgId, AGENT, ['marketing']);
    expect(
      await refusal(takebacks.openCustomerReturn(warehouse, request(), order.id, ask)),
    ).toMatch(/FORBIDDEN|order desk/);
    expect(await refusal(credit.requestRefund(marketing, request(), place.customerId, 1n))).toMatch(
      /FORBIDDEN|order desk/,
    );

    // W6, as D-1071 has it: once every piece is scanned back and the bag closed, they are
    // received there, never cancelled.
    const opened = await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, ask);
    const id = opened.items.find((row) => row.status === 'open')?.id ?? '';
    const inspection = await station.open(hub(place.orgId), request(), { orderId: order.id });
    const sessionId = inspection.session.id;
    await station.bag(hub(place.orgId), request(), sessionId, {
      scanId: randomUUID(),
      action: 'open',
    });
    await station.addByHand(hub(place.orgId), request(), sessionId, {
      scanId: randomUUID(),
      skuId: place.sku.id,
    });
    await station.bag(hub(place.orgId), request(), sessionId, {
      scanId: randomUUID(),
      action: 'close',
    });
    expect(
      await refusal(takebacks.cancel(agent(place.orgId), request(), id, 'The buyer kept it')),
    ).toMatch(/scanned every piece back and closed the bag/);
    const received = await station.receive(hub(place.orgId), request(), sessionId, {
      damaged: [],
      returnReason: 'size_issue',
      reason: 'Customer return received at the hub.',
      damagedLocationId: place.damaged,
    });
    expect(received.session.status).toBe('completed');
    const held = await credit.creditOf(agent(place.orgId), request(), place.customerId);
    expect(BigInt(held.balancePoisha) >= 144_000n).toBe(true);

    // W1: an order carrying the buyer's credit keeps its buyer.
    const other = await seedCustomer(place.orgId, {
      phoneE164: '+8801712345681',
      name: 'Nasrin Sultana',
    });
    const next = await takeOrder(place, 1);
    await credit.useOnOrder(agent(place.orgId), request(), next.id, 10_000n);
    expect(
      await refusal(
        numbers.changeBuyer(agent(place.orgId), request(), next.id, {
          customerId: other,
          reason: 'Wrong buyer picked',
        }),
      ),
    ).toMatch(/carries buyer credit/);

    // W2: a buyer holding credit is never merged away; the other way round is fine.
    expect(
      await refusal(
        numbers.merge(agent(place.orgId), request(), other, {
          otherCustomerId: place.customerId,
          reason: 'Same person',
        }),
      ),
    ).toMatch(/has buyer credit/);
    const merged = await numbers.merge(agent(place.orgId), request(), place.customerId, {
      otherCustomerId: other,
      reason: 'Same person',
    });
    expect(merged).toMatchObject({ keptId: place.customerId, mergedId: other });
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  });
});

describe('W4: credit a partial delivery no longer uses goes back on the balance', () => {
  /*
   *   credit       one piece returned in hand, kept as credit: 144,000 on the balance
   *   order        2 × 150,000, delivery 6,000, 100,000 of credit on it → COD 206,000
   *   partial      the courier's "part handed", 56,000 collected: both pieces count as kept,
   *                and the delivery spends all 100,000 of the credit
   *   station      both pieces come back: only the 6,000 trip uses the advance now, so 94,000
   *                of the credit is released, back on the balance in Customer advance, and
   *                nothing is owed in Other payables
   */
  it('releases the credit to the buyer, not to Other payables', async () => {
    const place = await scene(ORG_SHORT, 'm59w4');
    const first = await delivered(place, 1);
    await takebacks.openCustomerReturn(agent(place.orgId), request(), first.id, {
      lines: [{ orderLineId: await lineOf(place.orgId, first.id), qty: 1 }],
      returnReason: 'size_issue',
      how: 'in_hand',
      refundChoice: 'credit',
    });
    await receiveAtStation(place, { orderId: first.id }, 1, 0);

    // The order, with credit on it, shipped and then booked with the fake courier, whose
    // "part handed" names only the money: both pieces count as kept, 56,000 collected.
    const orgId = place.orgId;
    const booking = harness.app.get(BookingService);
    const sync = harness.app.get(CourierSyncService);
    const registered = harness.app.get<CourierAdapterRegistry>(COURIER_ADAPTERS).get('fake');
    if (!(registered instanceof FakeCourierAdapter)) throw new Error('no fake courier');
    const fake = registered;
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
    const order = await takeOrder(place, 2);
    await credit.useOnOrder(agent(orgId), request(), order.id, 100_000n);
    await move(place, order.id, 'confirm');
    await move(place, order.id, 'ship', { courierId: place.courierId });
    await withSystem(
      (tx) =>
        tx.execute(sql`update sales.orders set courier_id = ${courierId} where id = ${order.id}`),
      { orgId },
    );
    const reserved = await withOrg({ orgId, userId: AGENT }, (tx) =>
      booking.reserveConsignment(tx, { orgId, userId: AGENT }, { orderId: order.id }),
    );
    await booking.runBooking({
      orgId,
      payload: { consignmentId: reserved.consignmentId, orderId: order.id, actorUserId: AGENT },
    });
    const consignment = await withSystem(
      (tx) =>
        tx.execute<{ consignment_no: string }>(sql`
          select consignment_no from courier.consignments where id = ${reserved.consignmentId}
        `),
      { orgId },
    );
    const consignmentNo = consignment[0]?.consignment_no ?? '';
    fake.advance(consignmentNo, 'part_handed', { collectedPoisha: '56000' });
    const accepted = await sync.acceptWebhook({
      orgId,
      providerCode: 'fake',
      headers: { 'x-fake-courier-secret': WEBHOOK_SECRET, 'content-type': 'application/json' },
      raw: Buffer.from(JSON.stringify(fake.webhookBody(consignmentNo)), 'utf8'),
    });
    if (accepted.deliveryId === null) throw new Error('the webhook was not accepted');
    await sync.runWebhook({
      orgId,
      payload: { deliveryId: accepted.deliveryId, courierAccountId: account.id },
    });
    expect(await orderRow(orgId, order.id)).toMatchObject({
      status: 'partially_delivered',
      credit: '100000',
      spent: '100000',
    });
    const before = await credit.creditOf(agent(place.orgId), request(), place.customerId);
    const payablesBefore = balance(await balancesBySubtype(place.orgId), 'other_payable');

    const opened = await station.open(hub(place.orgId), request(), { orderId: order.id });
    if (opened.lots.recording === null) {
      await station.bag(hub(place.orgId), request(), opened.session.id, {
        scanId: randomUUID(),
        action: 'open',
      });
    }
    for (let piece = 0; piece < 2; piece += 1) {
      await station.addByHand(hub(place.orgId), request(), opened.session.id, {
        scanId: randomUUID(),
        skuId: place.sku.id,
      });
    }
    await station.receive(hub(place.orgId), request(), opened.session.id, {
      damaged: [],
      returnReason: 'size_issue',
      reason: 'Both pieces came back with the rider.',
    });

    const after = await credit.creditOf(agent(place.orgId), request(), place.customerId);
    expect(BigInt(after.balancePoisha) - BigInt(before.balancePoisha)).toBe(94_000n);
    expect(after.entries[0]).toMatchObject({ kind: 'released', amountPoisha: '94000' });
    expect(await orderRow(place.orgId, order.id)).toMatchObject({ credit: '6000', spent: '6000' });
    const books = await balancesBySubtype(place.orgId);
    expect(balance(books, 'other_payable')).toBe(payablesBefore);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
    // Customer advance holds exactly the brand's buyer credit: the balances and what open
    // orders carry unspent (this brand takes no cash advances).
    const unspent = await withSystem(
      (tx) =>
        tx.execute<{ total: string }>(sql`
          select coalesce(sum(buyer_credit_poisha - buyer_credit_spent_poisha), 0)::text as total
          from sales.orders where org_id = ${place.orgId}
        `),
      { orgId: place.orgId },
    );
    expect(-balance(books, 'customer_advance')).toBe(
      (await creditOwed(place.orgId)) + BigInt(unspent[0]?.total ?? '0'),
    );
  });
});

describe('check 3: what is refused', () => {
  it('refuses what cannot be taken back, and a cancelled return books nothing', async () => {
    const place = await scene(ORG_RULES, 'm59rules');
    const pending = await takeOrder(place, 1);
    const line = (orderId: string) => lineOf(place.orgId, orderId);
    const open = (orderId: string, qty: number, extra: Record<string, string> = {}) =>
      line(orderId).then(async (orderLineId) =>
        takebacks.openCustomerReturn(agent(place.orgId), request(), orderId, {
          lines: [{ orderLineId, qty }],
          returnReason: 'changed_mind',
          how: 'customer_sends',
          refundChoice: 'credit',
          ...extra,
        }),
      );

    expect(await refusal(open(pending.id, 1))).toMatch(/TAKEBACK_NOT_ALLOWED/);
    const order = await delivered(place, 2);
    expect(await refusal(open(order.id, 3))).toMatch(/TAKEBACK_LINES_INVALID/);
    expect(await refusal(open(order.id, 1, { chargePoisha: '150001' }))).toMatch(
      /TAKEBACK_CHARGE_INVALID/,
    );

    const first = await open(order.id, 1);
    expect(await refusal(open(order.id, 1))).toMatch(/already open/);
    const id = first.items[0]?.id ?? '';
    const cancelled = await takebacks.cancel(agent(place.orgId), request(), id, 'Kept them');
    expect(cancelled.items[0]).toMatchObject({ status: 'cancelled' });
    expect(await refusal(takebacks.cancel(agent(place.orgId), request(), id, 'Again'))).toMatch(
      /TAKEBACK_CLOSED/,
    );
    expect(await takebackJournals(place.orgId)).toBe(0);
    // Nothing open: the station will not receive a delivered order.
    expect(await refusal(station.open(hub(place.orgId), request(), { orderId: order.id }))).toMatch(
      /PACKING_NOT_RETURNABLE|delivered/,
    );
    // And another can be opened after the cancel.
    expect((await open(order.id, 2)).items.filter((row) => row.status === 'open')).toHaveLength(1);
  });

  it('falls back to a pickup booked by hand when the courier cannot be asked', async () => {
    // An own-rider order has no courier parcel: nothing is queued, and the card says why.
    const place = await scene(ORG_RULES, 'm59byhand');
    const order = await delivered(place, 1);
    const opened = await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
      lines: [{ orderLineId: await lineOf(place.orgId, order.id), qty: 1 }],
      returnReason: 'wrong_item',
      how: 'courier_pickup',
      refundChoice: 'credit',
    });
    const takeback = opened.items.find((row) => row.status === 'open');
    expect(takeback?.courierRequest).toMatchObject({ state: 'refused' });
    expect(takeback?.courierRequest?.message).toMatch(/courier’s own panel/);
    // The agent booked it in the courier's panel and writes its consignment ID down.
    const booked = await takebacks.setPickup(
      agent(place.orgId),
      request(),
      takeback?.id ?? '',
      'SF-PICKUP-1',
    );
    expect(booked.items.find((row) => row.id === takeback?.id)?.pickupConsignmentNo).toBe(
      'SF-PICKUP-1',
    );
    expect(await takebackJournals(place.orgId)).toBe(0);
  });

  it('shows another brand nothing', async () => {
    const place = await scene(ORG_RULES, 'm59other');
    const order = await delivered(place, 1);
    expect(await refusal(takebacks.forOrder(agent(ORG_CREDIT), request(), order.id))).toMatch(
      /ORDER_NOT_FOUND/,
    );
  });
});

describe('check 4: the courier fetches it (D-1058), and M58 leaves it alone', () => {
  it('asks the courier from its job, again after a refusal, and no review opens', async () => {
    const orgId = ORG_COURIER;
    const booking = harness.app.get(BookingService);
    const sync = harness.app.get(CourierSyncService);
    const registered = harness.app.get<CourierAdapterRegistry>(COURIER_ADAPTERS).get('fake');
    if (!(registered instanceof FakeCourierAdapter)) throw new Error('no fake courier');
    const fake = registered;
    fake.reset();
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

    // A parcel booked with the fake courier and delivered by its webhook.
    const shipped = await seedShippedOrder(orgId, { qty: 1 });
    await withSystem(
      (tx) =>
        tx.execute(
          sql`update sales.orders set courier_id = ${courierId} where id = ${shipped.orderId}`,
        ),
      { orgId },
    );
    const reserved = await withOrg({ orgId, userId: AGENT }, (tx) =>
      booking.reserveConsignment(tx, { orgId, userId: AGENT }, { orderId: shipped.orderId }),
    );
    await booking.runBooking({
      orgId,
      payload: {
        consignmentId: reserved.consignmentId,
        orderId: shipped.orderId,
        actorUserId: AGENT,
      },
    });
    const consignment = await withSystem(
      (tx) =>
        tx.execute<{ consignment_no: string }>(sql`
          select consignment_no from courier.consignments where id = ${reserved.consignmentId}
        `),
      { orgId },
    );
    const consignmentNo = consignment[0]?.consignment_no ?? '';
    fake.advance(consignmentNo, 'handed_to_customer');
    const accepted = await sync.acceptWebhook({
      orgId,
      providerCode: 'fake',
      headers: { 'x-fake-courier-secret': WEBHOOK_SECRET, 'content-type': 'application/json' },
      raw: Buffer.from(JSON.stringify(fake.webhookBody(consignmentNo)), 'utf8'),
    });
    if (accepted.deliveryId === null) throw new Error('the webhook was not accepted');
    await sync.runWebhook({
      orgId,
      payload: { deliveryId: accepted.deliveryId, courierAccountId: account.id },
    });
    expect((await orderRow(orgId, shipped.orderId)).status).toBe('delivered');

    fake.refuseReturnRequests = true;
    const opened = await takebacks.openCustomerReturn(agent(orgId), request(), shipped.orderId, {
      lines: [{ orderLineId: await lineOf(orgId, shipped.orderId), qty: 1 }],
      returnReason: 'wrong_item',
      how: 'courier_pickup',
      refundChoice: 'credit',
    });
    const takebackId = opened.items[0]?.id ?? '';
    expect(opened.items[0]?.courierRequest).toMatchObject({ state: 'queued' });
    // Asked of the courier from a job, enqueued with the take-back (invariant 6), never retried.
    const [job] = await withSystem((tx) =>
      tx.execute<{ n: number; retry_limit: number }>(sql`
        select count(*)::int as n, max(retry_limit)::int as retry_limit from pgboss.job
        where name = 'courier.return_request' and data->'payload'->>'takebackId' = ${takebackId}
      `),
    );
    expect(job).toEqual({ n: 1, retry_limit: 0 });
    const payload = {
      takebackId,
      orderId: shipped.orderId,
      consignmentId: reserved.consignmentId,
      actorUserId: AGENT,
    };

    await booking.runReturnRequest({ orgId, payload });
    const refused = await takebacks.forOrder(agent(orgId), request(), shipped.orderId);
    expect(refused.items[0]?.courierRequest).toMatchObject({ state: 'refused' });
    expect(refused.items[0]?.courierRequest?.message).toMatch(/refused/);

    // The courier made the pickup but its answer was lost: the job never asks a second time.
    fake.refuseReturnRequests = false;
    fake.loseNextReturnAnswers = 1;
    await takebacks.askPickupAgain(agent(orgId), request(), takebackId);
    await booking.runReturnRequest({ orgId, payload });
    const lost = await takebacks.forOrder(agent(orgId), request(), shipped.orderId);
    expect(lost.items[0]?.courierRequest).toMatchObject({ state: 'failed' });
    expect(lost.items[0]?.courierRequest?.message).toMatch(/may already exist/);
    expect(fake.returnRequests).toHaveLength(1);

    // The agent checked the panel and asks again.
    await takebacks.askPickupAgain(agent(orgId), request(), takebackId);
    await booking.runReturnRequest({ orgId, payload });
    const requested = await takebacks.forOrder(agent(orgId), request(), shipped.orderId);
    expect(requested.items[0]?.courierRequest).toMatchObject({ state: 'requested', ref: 'RR-2' });
    expect(fake.returnRequests).toEqual([
      { consignmentNo, reason: 'Customer return: wrong item' },
      { consignmentNo, reason: 'Customer return: wrong item' },
    ]);
    expect(await refusal(takebacks.askPickupAgain(agent(orgId), request(), takebackId))).toMatch(
      /already been asked/,
    );

    // M58: an order with a customer return is not reviewed, even by an admin's redo.
    const reviews = harness.app.get(OutcomeReviewsService);
    expect(await refusal(reviews.redo(agent(orgId), request(), shipped.orderId))).toMatch(
      /returned pieces of this order after delivery/,
    );

    // Once the take-back closes, a late answer from the courier changes nothing.
    await takebacks.cancel(agent(orgId), request(), takebackId, 'The buyer kept it');
    await booking.runReturnRequest({ orgId, payload });
    const closed = await takebacks.forOrder(agent(orgId), request(), shipped.orderId);
    expect(closed.items[0]).toMatchObject({ status: 'cancelled' });
    expect(fake.returnRequests).toHaveLength(2);
  });
});

describe('D-1071: opened at the hub only once every piece is back and the bag closed', () => {
  it('cancels an unfinished inspection with its return, and refuses a finished one', async () => {
    const place = await scene(ORG_RULES, 'm59hubopen');
    const order = await delivered(place, 2);
    const orderLineId = await lineOf(place.orgId, order.id);
    const openReturn = async () => {
      const view = await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
        lines: [{ orderLineId, qty: 2 }],
        returnReason: 'size_issue',
        how: 'in_hand',
        refundChoice: 'credit',
      });
      return view.items.find((row) => row.status === 'open')?.id ?? '';
    };
    const atHub = hub(place.orgId);
    const openBag = async (sessionId: string) =>
      station.bag(atHub, request(), sessionId, { scanId: randomUUID(), action: 'open' });
    const closeBag = async (sessionId: string) =>
      station.bag(atHub, request(), sessionId, { scanId: randomUUID(), action: 'close' });
    const addPieces = async (sessionId: string, pieces: number) => {
      for (let piece = 0; piece < pieces; piece += 1) {
        await station.addByHand(atHub, request(), sessionId, {
          scanId: randomUUID(),
          skuId: place.sku.id,
        });
      }
    };
    const journalsBefore = await takebackJournals(place.orgId);
    const stockBefore = await stockAt(place.orgId, place.sku.id, place.location);
    const cancelAudit = async (takebackId: string) => {
      const rows = await withSystem(
        async (tx) =>
          tx.execute<{ after: Record<string, unknown> }>(sql`
            select after from audit.audit_log
            where org_id = ${place.orgId} and action = 'order.customer_return_cancelled'
              and after ->> 'takebackId' = ${takebackId}
          `),
        { orgId: place.orgId },
      );
      return rows[0]?.after;
    };

    // The owner's case (ELY-2612-00593): the return opened on the wrong order, its bag opened at
    // the hub and every piece refused, the recording still running. The agent cancels it.
    const wrongOrder = await openReturn();
    const first = await station.open(atHub, request(), { orderId: order.id });
    await openBag(first.session.id);
    const refused = await station.scan(atHub, request(), first.session.id, {
      scanId: randomUUID(),
      code: 'NOT-A-PIECE-OF-THIS-BRAND',
    });
    expect(refused.accepted).toBe(false);
    const cancelled = await takebacks.cancel(
      agent(place.orgId),
      request(),
      wrongOrder,
      'Opened on the wrong order',
    );
    expect(cancelled.items.find((row) => row.id === wrongOrder)).toMatchObject({
      status: 'cancelled',
    });
    const after = await station.get(atHub, request(), first.session.id);
    expect(after.session.status).toBe('cancelled');
    expect(after.lots.recording).toBeNull();
    expect(after.recordings.map((row) => row.stopReason)).toEqual(['closed']);
    // A cancelled inspection takes nothing more, and is never received.
    expect(
      await refusal(
        station.scan(atHub, request(), first.session.id, { scanId: randomUUID(), code: 'X' }),
      ),
    ).toMatch(/cancelled before its pieces were all back/);
    expect(
      await refusal(
        station.receive(atHub, request(), first.session.id, {
          damaged: [],
          returnReason: 'size_issue',
          reason: 'Customer return received at the hub.',
        }),
      ),
    ).toMatch(/cancelled/);

    // Every piece in, the bag still open: not finished, so it is cancelled too.
    const bagOpen = await openReturn();
    const second = await station.open(atHub, request(), { orderId: order.id });
    expect(second.session.id).not.toBe(first.session.id);
    await openBag(second.session.id);
    await addPieces(second.session.id, 2);
    await takebacks.cancel(agent(place.orgId), request(), bagOpen, 'The buyer kept them');
    const secondAfter = await station.get(atHub, request(), second.session.id);
    expect(secondAfter.session.status).toBe('cancelled');
    // The two pieces scanned in stay on the hub's table, out of stock: both sides say how many.
    expect(secondAfter.progress.unitsBack).toBe(2);
    expect(await cancelAudit(bagOpen)).toMatchObject({ inspection: 'cancelled', piecesScanned: 2 });

    // The bag closed one piece short: not finished either.
    const short = await openReturn();
    const third = await station.open(atHub, request(), { orderId: order.id });
    await openBag(third.session.id);
    await addPieces(third.session.id, 1);
    await closeBag(third.session.id);
    await takebacks.cancel(agent(place.orgId), request(), short, 'The buyer kept them');
    expect((await station.get(atHub, request(), third.session.id)).session.status).toBe(
      'cancelled',
    );

    // Every piece back and the bag closed: opened at the hub, so only the station ends it.
    const done = await openReturn();
    const fourth = await station.open(atHub, request(), { orderId: order.id });
    await openBag(fourth.session.id);
    await addPieces(fourth.session.id, 2);
    await closeBag(fourth.session.id);
    expect(
      await refusal(takebacks.cancel(agent(place.orgId), request(), done, 'The buyer kept them')),
    ).toMatch(/TAKEBACK_NOT_ALLOWED|scanned every piece back and closed the bag/);
    expect((await station.get(atHub, request(), fourth.session.id)).session.status).toBe('open');

    // The database holds the rule too: an inspection is cancelled only with its return cancelled,
    // and a cancelled one never changes again.
    const raw = (statement: SQL) =>
      withOrg({ orgId: place.orgId, userId: HUB }, (tx) => tx.execute(statement));
    expect(
      await refusal(
        raw(sql`update packing.sessions set status = 'cancelled'
                 where org_id = ${place.orgId} and id = ${fourth.session.id}`),
      ),
    ).toMatch(/cancelled only with its return cancelled/);
    expect(
      await refusal(
        raw(sql`update packing.sessions set status = 'open'
                 where org_id = ${place.orgId} and id = ${first.session.id}`),
      ),
    ).toMatch(/cancelled return inspection does not change/);

    // The station's list says which were cancelled; none of it booked anything.
    const listed = await station.list(atHub, request(), { limit: 50 });
    const statusOf = (id: string) => listed.items.find((row) => row.id === id)?.status;
    expect([first, second, third, fourth].map((view) => statusOf(view.session.id))).toEqual([
      'cancelled',
      'cancelled',
      'cancelled',
      'open',
    ]);
    expect(await cancelAudit(wrongOrder)).toMatchObject({
      inspection: 'cancelled',
      piecesScanned: 0,
    });
    expect(await takebackJournals(place.orgId)).toBe(journalsBefore);
    expect(await stockAt(place.orgId, place.sku.id, place.location)).toEqual(stockBefore);
    expect(await trialBalanceDifference(place.orgId)).toBe(0n);
  });

  it('never opens an inspection on a return its agent is cancelling (ledger audit W1)', async () => {
    const place = await scene(ORG_RULES, 'm59hubrace');
    const order = await delivered(place, 1);
    const orderLineId = await lineOf(place.orgId, order.id);
    const view = await takebacks.openCustomerReturn(agent(place.orgId), request(), order.id, {
      lines: [{ orderLineId, qty: 1 }],
      returnReason: 'size_issue',
      how: 'in_hand',
      refundChoice: 'credit',
    });
    const takebackId = view.items.find((row) => row.status === 'open')?.id ?? '';
    // The cancel holds the take-back; the station's insert, read as open a moment before, waits
    // for it and is then refused instead of opening an inspection that would stay open for good.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cancelling = withOrg({ orgId: place.orgId, userId: AGENT }, async (tx) => {
      await tx.execute(sql`
        update sales.order_takebacks
           set status = 'cancelled', closed_by = ${AGENT}, closed_at = now(), updated_at = now()
         where org_id = ${place.orgId} and id = ${takebackId} and status = 'open'
      `);
      await held;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const opening = withOrg({ orgId: place.orgId, userId: HUB }, (tx) =>
      tx.execute(sql`
        insert into packing.sessions
          (org_id, order_id, order_no, video_required, started_by, kind, takeback_id)
        values
          (${place.orgId}, ${order.id}, ${order.orderNo}, false, ${HUB}, 'return', ${takebackId})
      `),
    );
    const refused = refusal(opening);
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await cancelling;
    expect(await refused).toMatch(/inspected while it is open/);
  });
});
