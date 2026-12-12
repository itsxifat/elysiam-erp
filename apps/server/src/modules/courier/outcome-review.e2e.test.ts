import { randomUUID } from 'node:crypto';

import { withOrg, withSystem } from '@elysium/db';
import { businessDate } from '@elysium/domain';
import { sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { attachScope } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { JobsRuntime } from '../../platform/jobs/jobs.runtime.js';
import {
  ORG_A,
  startHttpHarness,
  type HttpHarness,
  type InjectedResponse,
  type RoleClient,
} from '../../testing/http-harness.js';
import { seedProductWithSkus, warehouseId } from '../inventory/inventory.testing.js';
import {
  applyOrderMigrations,
  seedCustomer,
  seedStockLevel,
  trialBalanceDifference,
  walletAccount,
} from '../orders/orders.testing.js';
import { COURIER_API, type CourierApi } from './courier.api.js';
import { COURIER_QUEUE_DEFINITIONS } from './courier.queues.js';
import * as courierRepo from './courier.repository.js';
import {
  applyCourierMigrations,
  makeBankWallet,
  makeCourier,
  statementCsv,
} from './courier.testing.js';
import { steadfastTime } from './adapters/steadfast.adapter.js';
import { ReviewOffersService } from './review-offers.service.js';
import { runReviewsBackfill } from './reviews-admin.js';
import { backfillCandidates } from './reviews.repository.js';
import { CourierSyncService } from './sync.service.js';

/**
 * M58's courier outcome reviews (D-1037 to D-1045), over HTTP against real PostgreSQL, with the
 * courier's word arriving as webhooks the worker applies:
 *
 * - a partial opens a review and books nothing; a cancel moves the order back and opens one; a
 *   delivery opens none (check 1);
 * - a review is offered to the order's own agent when active, and on to the next on a decline
 *   (check 2);
 * - each outcome books as the plan says, and the parcel's figure is what the buyer paid (check 3);
 * - an order booked on the courier's word is corrected by reversal and re-booking, the courier
 *   owes what the buyer paid, and the trial balance stays at zero (check 4);
 * - the station waits for a partial's review (check 5); a courier's later word moves nothing and
 *   flags the review (check 6); Steadfast's clock (check 7); the backfill opens each once (check 8).
 */

const WEBHOOK_SECRET = 'a-webhook-secret-for-the-review-suite';

let harness: HttpHarness;
let jobs: JobsRuntime | undefined;
let admin: RoleClient;
let rahim: RoleClient;
let karim: RoleClient;

let location = '';
let customerId = '';
let courierId = '';
let accountId = '';
let skuA = '';
let skuB = '';

beforeAll(async () => {
  harness = await startHttpHarness('outcome-reviews');
  await applyOrderMigrations();
  await applyCourierMigrations();
  jobs = await JobsRuntime.start({
    role: 'worker',
    connectionString: harness.database.ownerUrl,
    appRole: 'erp_app',
    queues: COURIER_QUEUE_DEFINITIONS,
    logger: pino({ level: 'silent' }),
    pollingIntervalSeconds: 0.5,
  });

  location = await warehouseId(ORG_A);
  customerId = await seedCustomer(ORG_A, { phoneE164: '+8801711456789', name: 'Tanjima Yasmin' });
  const { skus } = await seedProductWithSkus(ORG_A, 'outcomereview', 2);
  skuA = skus[0]?.id ?? '';
  skuB = skus[1]?.id ?? '';
  for (const sku of [skuA, skuB]) {
    await seedStockLevel(ORG_A, {
      skuId: sku,
      locationId: location,
      qty: 100,
      unitCostPoisha: 37_000n,
    });
  }

  courierId = await makeCourier(ORG_A, 'fake', 'Fake Courier');
  accountId = await withSystem(
    async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        insert into courier.courier_accounts
          (org_id, courier_id, provider_code, label, supports_webhook, verified, is_active)
        values (${ORG_A}, ${courierId}, 'fake', 'Review courier', true, true, true)
        on conflict (org_id, courier_id) do update set label = excluded.label
        returning id
      `);
      return rows[0]?.id ?? '';
    },
    { orgId: ORG_A },
  );

  admin = await harness.asRole('org_admin', ORG_A);
  rahim = await harness.asRole('sales', ORG_A);
  karim = await harness.asRole('sales', ORG_A);
  await settings({ reviewsEnabled: true });
  const secured = await admin.client.request('POST', '/v1/courier/accounts', {
    body: {
      courierId,
      providerCode: 'fake',
      label: 'Review courier',
      webhookSecret: WEBHOOK_SECRET,
      isActive: true,
    },
  });
  expect(secured.statusCode, secured.body).toBeLessThan(300);
}, 420_000);

afterAll(async () => {
  await jobs?.stop();
  await harness?.close();
}, 60_000);

function body<T>(response: InjectedResponse): T {
  return JSON.parse(response.body) as T;
}

async function ok<T>(
  actor: RoleClient,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
): Promise<T> {
  const response = await actor.client.request(
    method,
    url,
    payload === undefined ? {} : { body: payload },
  );
  if (response.statusCode >= 300) {
    throw new Error(`${method} ${url} answered ${String(response.statusCode)}: ${response.body}`);
  }
  return body<T>(response);
}

async function settings(input: {
  reviewsEnabled: boolean;
  reviewsAutoAssign?: boolean;
  offerSeconds?: number;
}) {
  const response = await admin.client.request('PUT', '/v1/orders/workflow-settings', {
    body: {
      autoAssign: false,
      offerSeconds: input.offerSeconds ?? 45,
      maxOpen: 25,
      // Booked by hand: the suite books each parcel itself, as the booking worker would.
      courierBooking: 'manual',
      reviewsEnabled: input.reviewsEnabled,
      reviewsAutoAssign: input.reviewsAutoAssign ?? false,
    },
  });
  expect(response.statusCode, response.body).toBeLessThan(300);
}

/**
 * An order with the courier: created and confirmed through the routes, its parcel booked, and
 * the courier's pickup shipping it (D-390). Two pieces of A at ৳700 less ৳200 off the order unless
 * told otherwise, ৳80 delivery.
 */
async function shippedOrder(
  input: {
    readonly lines?: readonly { skuId: string; qty: number; unitPricePoisha: string }[];
    readonly discountPoisha?: string;
    /** Offers chosen from the desk's panel (D-1036). */
    readonly discountIds?: readonly string[];
    /** A bKash advance the desk records and accounts verifies before the confirm (M17). */
    readonly advancePoisha?: string;
    readonly owner?: RoleClient;
  } = {},
): Promise<{ id: string; parcel: string; cod: bigint }> {
  const created = await admin.client.request('POST', '/v1/orders', {
    body: {
      channel: 'phone',
      customerId,
      locationId: location,
      courierId,
      deliveryChargePoisha: '8000',
      ...(input.discountPoisha === undefined ? {} : { discountPoisha: input.discountPoisha }),
      ...(input.discountIds === undefined ? {} : { discountIds: input.discountIds }),
      lines: input.lines ?? [{ skuId: skuA, qty: 1, unitPricePoisha: '65000' }],
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const { id } = body<{ id: string }>(created);
  if (input.advancePoisha !== undefined) {
    const advance = await ok<{ id: string }>(rahim, 'POST', `/v1/orders/${id}/advances`, {
      method: 'bkash',
      transactionRef: `REV${randomUUID().slice(0, 8).toUpperCase()}`,
      amountPoisha: input.advancePoisha,
    });
    const accounts = await harness.asRole('accounts', ORG_A);
    await ok(accounts, 'POST', `/v1/order-advances/${advance.id}/verify`, {
      walletAccountId: await walletAccount(ORG_A),
    });
  }
  const {
    amounts: { codAmountPoisha },
  } = await ok<{ amounts: { codAmountPoisha: string } }>(admin, 'GET', `/v1/orders/${id}`);
  const confirmed = await admin.client.request('POST', `/v1/orders/${id}/confirm`);
  expect(confirmed.statusCode, confirmed.body).toBe(201);
  if (input.owner !== undefined) {
    const assigned = await admin.client.request('POST', `/v1/orders/${id}/assign`, {
      body: { assignedTo: input.owner.userId },
    });
    expect(assigned.statusCode, assigned.body).toBeLessThan(300);
  }
  const parcel = await withSystem(
    async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        insert into courier.consignments
          (org_id, order_id, courier_account_id, courier_id, branch_id, consignment_no,
           reference, booking_state, status, cod_amount_poisha, booked_at, created_by)
        select ${ORG_A}, o.id, ${accountId}, ${courierId}, o.branch_id,
               ${`REV-${randomUUID().slice(0, 8)}`}, o.order_no, 'booked', 'booked',
               ${codAmountPoisha}, now(), 'usr_review_test'
        from sales.orders o where o.org_id = ${ORG_A} and o.id = ${id}
        returning id
      `);
      return rows[0]?.id ?? '';
    },
    { orgId: ORG_A },
  );
  await courierSays(parcel, 'collected');
  expect(await orderStatus(id)).toBe('shipped');
  return { id, parcel, cod: BigInt(codAmountPoisha) };
}

async function courierSays(
  parcelId: string,
  state: string,
  collectedPoisha?: string,
  at = new Date(),
): Promise<void> {
  const [parcel] = await withSystem(
    async (tx) =>
      tx.execute<{ consignment_no: string }>(sql`
        select consignment_no from courier.consignments where org_id = ${ORG_A} and id = ${parcelId}
      `),
    { orgId: ORG_A },
  );
  const response = await harness.server.inject({
    method: 'POST',
    url: `/v1/courier/webhooks/${ORG_A}/fake`,
    headers: { 'content-type': 'application/json', 'x-fake-courier-secret': WEBHOOK_SECRET },
    payload: JSON.stringify({
      consignment_no: parcel?.consignment_no,
      state,
      at: at.toISOString(),
      ...(collectedPoisha === undefined ? {} : { collected_poisha: collectedPoisha }),
    }),
  });
  expect(response.statusCode, response.body).toBeLessThan(300);
  const [delivery] = await withSystem(
    async (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from courier.webhook_deliveries
        where org_id = ${ORG_A} and processed_at is null
        order by received_at desc limit 1
      `),
    { orgId: ORG_A },
  );
  if (delivery === undefined) throw new Error('the webhook stored nothing');
  await harness.app.get(CourierSyncService).runWebhook({
    orgId: ORG_A,
    payload: { deliveryId: delivery.id, courierAccountId: accountId },
  });
}

async function orderStatus(orderId: string): Promise<string> {
  return (await ok<{ status: string }>(admin, 'GET', `/v1/orders/${orderId}`)).status;
}

async function buyerDeliveryCount(): Promise<number> {
  const [buyer] = await withSystem(
    (tx) =>
      tx.execute<{ delivered_count: number }>(sql`
      select delivered_count from sales.customers
      where org_id = ${ORG_A} and id = ${customerId}
    `),
    { orgId: ORG_A },
  );
  return buyer!.delivered_count;
}

async function journalKeys(orderId: string): Promise<string[]> {
  const rows = await withSystem(
    async (tx) =>
      tx.execute<{ idempotency_key: string }>(sql`
        select idempotency_key from ledger.journals
        where org_id = ${ORG_A} and (idempotency_key like ${`order:${orderId}:%`}
          or reverses_journal_id in (select id from ledger.journals
                                     where org_id = ${ORG_A} and idempotency_key like ${`order:${orderId}:%`}))
        order by created_at, idempotency_key
      `),
    { orgId: ORG_A },
  );
  return rows.map((row) => row.idempotency_key);
}

/** Σ debit − Σ credit per subtype over the order's journals and their reversals. */
async function netBySubtype(orderId: string): Promise<Map<string, bigint>> {
  const rows = await withSystem(
    async (tx) =>
      tx.execute<{ subtype: string; net: string }>(sql`
        select a.subtype::text as subtype,
               (coalesce(sum(l.debit_poisha), 0) - coalesce(sum(l.credit_poisha), 0))::text as net
        from ledger.journal_lines l
        join ledger.journals j on j.org_id = l.org_id and j.id = l.journal_id
        join ledger.accounts a on a.org_id = l.org_id and a.id = l.account_id
        where l.org_id = ${ORG_A}
          and (j.idempotency_key like ${`order:${orderId}:%`}
               or j.reverses_journal_id in (select id from ledger.journals
                    where org_id = ${ORG_A} and idempotency_key like ${`order:${orderId}:%`}))
        group by a.subtype
      `),
    { orgId: ORG_A },
  );
  return new Map(rows.map((row) => [row.subtype, BigInt(row.net)]));
}

async function owed(parcelId: string): Promise<bigint> {
  const candidates = await withSystem(
    async (tx) => courierRepo.settlementCandidates(tx, ORG_A, courierId),
    { orgId: ORG_A },
  );
  return BigInt(
    candidates.find((row) => row.consignment_id === parcelId)?.receivable_poisha ?? '0',
  );
}

/** The database's refusal of a write, with its cause's message (the constraint or trigger). */
async function refusal(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    return `${String(error)} ${cause instanceof Error ? `${cause.message} ${String((cause as { constraint_name?: string }).constraint_name ?? '')}` : ''}`;
  }
  return 'written';
}

interface ReviewSummary {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly assignedTo: string | null;
  readonly courier: { readonly status: string; readonly changedAt: string | null };
  readonly urgentAt: string | null;
  readonly statusAfter: string | null;
  readonly totalPaidPoisha: string | null;
}

async function reviewsOf(orderId: string): Promise<ReviewSummary[]> {
  return (
    await ok<{ items: ReviewSummary[] }>(admin, 'GET', `/v1/courier/orders/${orderId}/reviews`)
  ).items;
}

async function openReview(orderId: string): Promise<ReviewSummary> {
  const open = (await reviewsOf(orderId)).find((review) => review.status === 'open');
  if (open === undefined) throw new Error('no open review');
  return open;
}

function choices(input: {
  outcome: 'took_all' | 'took_some' | 'paid_return' | 'returned';
  lines?: { skuId: string; keptQty: number; priceSource?: string; unitPricePoisha: string }[];
  deliveryPaidPoisha: string;
  typedDiscountPoisha?: string;
  returnReason?: string | null;
  note?: string | null;
}) {
  return {
    outcome: input.outcome,
    lines: (input.lines ?? []).map((line) => ({ priceSource: 'order', ...line })),
    discountIds: [],
    typedDiscountPoisha: input.typedDiscountPoisha ?? '0',
    deliveryPaidPoisha: input.deliveryPaidPoisha,
    returnReason: input.returnReason ?? (input.outcome === 'took_all' ? null : 'changed_mind'),
    note: input.note ?? null,
  };
}

describe('a courier’s word opens a review and books nothing (check 1)', () => {
  it('holds a later delivered report and ignores an older cancellation while review is open', async () => {
    const order = await shippedOrder();
    const at = new Date();
    await courierSays(order.parcel, 'part_handed', order.cod.toString(), at);
    await courierSays(order.parcel, 'called_off', undefined, new Date(at.getTime() - 60_000));
    expect((await openReview(order.id)).courier.status).toBe('partial_delivered');
    await courierSays(order.parcel, 'handed_to_customer', undefined, new Date(at.getTime() + 1000));
    expect((await openReview(order.id)).courier.status).toBe('delivered');
    expect(await orderStatus(order.id)).toBe('shipped');
    expect(await journalKeys(order.id)).toEqual([`order:${order.id}:handover`]);
  });

  it('a partial holds the order shipped with only the handover booked', async () => {
    await settings({ reviewsEnabled: true });
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    expect(await orderStatus(order.id)).toBe('shipped');
    expect(await journalKeys(order.id)).toEqual([`order:${order.id}:handover`]);
    const [review] = await reviewsOf(order.id);
    expect(review?.kind).toBe('partial');
    expect(review?.status).toBe('open');
    // The stuck list does not claim it: the review is the person waiting on it.
    const stuck = await ok<{ items: { orderId: string }[] }>(admin, 'GET', '/v1/courier/stuck');
    expect(stuck.items.some((row) => row.orderId === order.id)).toBe(false);
  });

  it('a cancel moves the order back and opens a return review; a delivery opens none', async () => {
    const back = await shippedOrder();
    await courierSays(back.parcel, 'called_off');
    expect(await orderStatus(back.id)).toBe('return_in_transit');
    expect((await reviewsOf(back.id))[0]?.kind).toBe('return');

    const delivered = await shippedOrder();
    await courierSays(delivered.parcel, 'handed_to_customer');
    expect(await orderStatus(delivered.id)).toBe('delivered');
    expect(await reviewsOf(delivered.id)).toEqual([]);
  });
});

describe('each outcome books what happened (check 3)', () => {
  it('returned everything, part of the charge paid: a paid return', async () => {
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${review.id}/save`,
      choices({ outcome: 'paid_return', deliveryPaidPoisha: '5000' }),
    );
    expect(await orderStatus(order.id)).toBe('return_in_transit');
    expect(await journalKeys(order.id)).toEqual([
      `order:${order.id}:handover`,
      `order:${order.id}:paid_return`,
    ]);
    const net = await netBySubtype(order.id);
    expect(net.get('courier_receivable')).toBe(5000n);
    expect(net.get('delivery_charge_income')).toBe(-5000n);
    expect(net.get('sales_revenue') ?? 0n).toBe(0n);
    expect(await owed(order.parcel)).toBe(5000n);
    const accounts = await harness.asRole('accounts', ORG_A);
    const report = await ok<{
      outstanding: { consignmentId: string; outstandingPoisha: string }[];
    }>(accounts, 'GET', '/v1/courier/reports/cod-reconciliation');
    expect(report.outstanding).toContainEqual(
      expect.objectContaining({
        consignmentId: order.parcel,
        outstandingPoisha: '5000',
      }),
    );
    const [row] = await withSystem(
      (tx) =>
        tx.execute<{ consignment_no: string }>(sql`
      select consignment_no from courier.consignments where org_id = ${ORG_A} and id = ${order.parcel}
    `),
      { orgId: ORG_A },
    );
    const imported = await ok<{ matchedRowCount: number; matchedGrossPoisha: string }>(
      accounts,
      'POST',
      '/v1/courier/settlements',
      {
        courierId,
        walletId: await makeBankWallet(ORG_A),
        fileName: 'fake-2026-11-18-reviews.csv',
        fileBase64: statementCsv([
          { consignmentNo: row!.consignment_no, cod: '50.00', net: '50.00' },
        ]).toString('base64'),
      },
    );
    expect(imported).toMatchObject({ matchedRowCount: 1, matchedGrossPoisha: '5000' });
    const redo = await ok<{ reviewId: string }>(
      admin,
      'POST',
      `/v1/courier/orders/${order.id}/reviews/redo`,
    );
    const refused = await admin.client.request(
      'POST',
      `/v1/courier/reviews/${redo.reviewId}/save`,
      { body: choices({ outcome: 'returned', deliveryPaidPoisha: '0' }) },
    );
    expect(refused.body).toContain('SETTLEMENT_FROZEN');
    expect(await owed(order.parcel)).toBe(5000n);

    expect(await trialBalanceDifference(ORG_A)).toBe(0n);
  });

  it('took one of two after the order’s discount fell away: the kept piece at its regular price', async () => {
    // Two pieces at ৳700 with ৳200 off the order; the buyer kept A at ৳700 and paid ৳80.
    const order = await shippedOrder({
      lines: [
        { skuId: skuA, qty: 1, unitPricePoisha: '70000' },
        { skuId: skuB, qty: 1, unitPricePoisha: '70000' },
      ],
      discountPoisha: '20000',
    });
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    const lines = [
      { skuId: skuA, keptQty: 1, priceSource: 'typed', unitPricePoisha: '70000' },
      { skuId: skuB, keptQty: 0, priceSource: 'order', unitPricePoisha: '70000' },
    ];
    const quote = await ok<{
      totals: { totalPaidPoisha: string; bookedNetPoisha: string };
      plan: { toStatus: string };
    }>(
      admin,
      'POST',
      `/v1/courier/reviews/${review.id}/quote`,
      choices({ outcome: 'took_some', lines, deliveryPaidPoisha: '8000' }),
    );
    expect(quote.totals.bookedNetPoisha).toBe('60000');
    expect(quote.totals.totalPaidPoisha).toBe('78000');
    expect(quote.plan.toStatus).toBe('partially_delivered');
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${review.id}/save`,
      choices({ outcome: 'took_some', lines, deliveryPaidPoisha: '8000' }),
    );
    expect(await orderStatus(order.id)).toBe('partially_delivered');
    const net = await netBySubtype(order.id);
    expect(net.get('courier_receivable')).toBe(78000n);
    expect(net.get('sales_revenue')).toBe(-60000n);
    expect(net.get('delivery_charge_income')).toBe(-8000n);
    // ৳100 more than the order's terms gave the kept piece: a credit to Sales discounts.
    expect(net.get('sales_discounts')).toBe(-10000n);
    expect(await owed(order.parcel)).toBe(78000n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);
  });

  it('a kept piece that lost its two-piece offer: shown not qualifying, priced regular, another offer chosen', async () => {
    // A real "10% off two pieces" offer on the order, and a flat ৳100 any one piece qualifies for.
    async function discount(payload: Record<string, unknown>): Promise<string> {
      return (await ok<{ id: string }>(admin, 'POST', '/v1/promo/codes', payload)).id;
    }
    const pair = await discount({
      method: 'automatic',
      title: `Two for less ${randomUUID().slice(0, 6)}`,
      kind: 'percent',
      valueBps: 1_000,
      minQuantity: 2,
      allowStacking: true,
    });
    const flat = await discount({
      method: 'automatic',
      title: `Hundred off ${randomUUID().slice(0, 6)}`,
      kind: 'flat',
      valuePoisha: '10000',
      allowStacking: true,
    });
    try {
      // Two pieces at the regular ৳1,500 with the pair's ৳300 off: ৳2,700 and ৳80 delivery.
      const order = await shippedOrder({
        lines: [
          { skuId: skuA, qty: 1, unitPricePoisha: '150000' },
          { skuId: skuB, qty: 1, unitPricePoisha: '150000' },
        ],
        discountIds: [pair],
      });
      expect(order.cod).toBe(278000n);
      await courierSays(order.parcel, 'part_handed', order.cod.toString());
      const review = await openReview(order.id);
      const detail = await ok<{ lines: { skuId: string; regularPricePoisha: string }[] }>(
        admin,
        'GET',
        `/v1/courier/reviews/${review.id}`,
      );
      const regular = detail.lines.find((line) => line.skuId === skuA)?.regularPricePoisha;
      expect(regular).toBe('150000');

      // The buyer kept A alone: the pair no longer qualifies, the flat offer does.
      const lines = [
        { skuId: skuA, keptQty: 1, priceSource: 'regular', unitPricePoisha: regular ?? '' },
        { skuId: skuB, keptQty: 0, priceSource: 'order', unitPricePoisha: '150000' },
      ];
      const plain = await ok<{
        offers: {
          discountId: string;
          qualifies: boolean;
          discountPoisha: string;
          reason: string | null;
        }[];
        totals: { totalPaidPoisha: string; goodsPoisha: string };
      }>(
        admin,
        'POST',
        `/v1/courier/reviews/${review.id}/quote`,
        choices({ outcome: 'took_some', lines, deliveryPaidPoisha: '8000' }),
      );
      expect(plain.offers.find((offer) => offer.discountId === pair)).toMatchObject({
        qualifies: false,
        reason: 'min_quantity_not_met',
      });
      expect(plain.offers.find((offer) => offer.discountId === flat)).toMatchObject({
        qualifies: true,
        discountPoisha: '10000',
      });
      // At the regular price with no offer: ৳1,500 and the ৳80 paid.
      expect(plain.totals.goodsPoisha).toBe('150000');
      expect(plain.totals.totalPaidPoisha).toBe('158000');

      // The pair chosen anyway: the quote gives nothing for it and the save refuses it.
      const withPair = {
        ...choices({ outcome: 'took_some', lines, deliveryPaidPoisha: '8000' }),
        discountIds: [pair],
      };
      const pairQuote = await ok<{
        applied: { discountId: string }[];
        totals: { totalPaidPoisha: string };
      }>(admin, 'POST', `/v1/courier/reviews/${review.id}/quote`, withPair);
      expect(pairQuote.applied).toEqual([]);
      expect(pairQuote.totals.totalPaidPoisha).toBe('158000');
      const refused = await admin.client.request('POST', `/v1/courier/reviews/${review.id}/save`, {
        body: withPair,
      });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.body).toContain('PROMO_NOT_APPLICABLE');
      expect(await orderStatus(order.id)).toBe('shipped');
      // The flat offer is taken.
      const chosen = {
        ...choices({ outcome: 'took_some', lines, deliveryPaidPoisha: '8000' }),
        discountIds: [flat],
      };
      const quote = await ok<{
        applied: { discountId: string }[];
        totals: { goodsPoisha: string; totalPaidPoisha: string; bookedNetPoisha: string };
      }>(admin, 'POST', `/v1/courier/reviews/${review.id}/quote`, chosen);
      expect(quote.applied.map((entry) => entry.discountId)).toEqual([flat]);
      expect(quote.totals.goodsPoisha).toBe('140000');
      expect(quote.totals.totalPaidPoisha).toBe('148000');
      // At the order's terms the piece was ৳1,500 less its ৳150 half of the pair's discount.
      expect(quote.totals.bookedNetPoisha).toBe('135000');

      await ok(admin, 'POST', `/v1/courier/reviews/${review.id}/save`, chosen);
      expect(await orderStatus(order.id)).toBe('partially_delivered');
      const net = await netBySubtype(order.id);
      expect(net.get('courier_receivable')).toBe(148000n);
      expect(net.get('sales_revenue')).toBe(-135000n);
      expect(net.get('delivery_charge_income')).toBe(-8000n);
      // ৳50 more than the order's terms gave the kept piece: a credit to Sales discounts.
      expect(net.get('sales_discounts')).toBe(-5000n);
      // The parcel's collected amount is the total paid.
      expect(await owed(order.parcel)).toBe(148000n);
      expect(await trialBalanceDifference(ORG_A)).toBe(0n);
    } finally {
      // Paused, so the suites after this one price without them.
      for (const id of [pair, flat]) {
        await admin.client.request('PATCH', `/v1/promo/codes/${id}`, {
          body: { status: 'paused' },
        });
      }
    }
  });

  it('returned with nothing paid books nothing; a full delivery reported as partial is delivered', async () => {
    const plain = await shippedOrder();
    await courierSays(plain.parcel, 'part_handed', plain.cod.toString());
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${(await openReview(plain.id)).id}/save`,
      choices({ outcome: 'returned', deliveryPaidPoisha: '0' }),
    );
    expect(await orderStatus(plain.id)).toBe('return_in_transit');
    expect(await journalKeys(plain.id)).toEqual([`order:${plain.id}:handover`]);
    expect(await owed(plain.parcel)).toBe(0n);

    const full = await shippedOrder();
    await courierSays(full.parcel, 'part_handed', full.cod.toString());
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${(await openReview(full.id)).id}/save`,
      choices({
        outcome: 'took_all',
        lines: [{ skuId: skuA, keptQty: 1, unitPricePoisha: '65000' }],
        deliveryPaidPoisha: '8000',
      }),
    );
    expect(await orderStatus(full.id)).toBe('delivered');
    // A plain delivery: ৳650 of goods at a ৳370 cost and the ৳80 charge, all collected.
    const net = await netBySubtype(full.id);
    expect(net.get('courier_receivable')).toBe(73000n);
    expect(net.get('sales_revenue')).toBe(-65000n);
    expect(net.get('delivery_charge_income')).toBe(-8000n);
    expect(net.get('cogs')).toBe(37000n);
    expect(net.get('goods_in_transit') ?? 0n).toBe(0n);
    expect(await owed(full.parcel)).toBe(73000n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);
  });

  it('refuses a second save of the same review', async () => {
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${review.id}/save`,
      choices({ outcome: 'returned', deliveryPaidPoisha: '0' }),
    );
    const again = await admin.client.request('POST', `/v1/courier/reviews/${review.id}/save`, {
      body: choices({ outcome: 'returned', deliveryPaidPoisha: '0' }),
    });
    expect(again.statusCode).toBe(409);
    expect(body<{ code: string }>(again).code).toBe('REVIEW_CLOSED');
  });
});

describe('an order booked on the courier’s word is corrected (check 4)', () => {
  it('ELY-2611-00088: one piece booked sold at the full COD becomes a paid return', async () => {
    const deliveredBefore = await buyerDeliveryCount();
    await settings({ reviewsEnabled: false });
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    expect(await orderStatus(order.id)).toBe('partially_delivered');
    expect(await owed(order.parcel)).toBe(73000n);

    await settings({ reviewsEnabled: true });
    const first = await ok<{ opened: number }>(admin, 'POST', '/v1/courier/reviews/backfill');
    expect(first.opened).toBeGreaterThan(0);
    const again = await ok<{ opened: number }>(admin, 'POST', '/v1/courier/reviews/backfill');
    expect(again.opened).toBe(0);

    const review = await openReview(order.id);
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${review.id}/save`,
      choices({ outcome: 'paid_return', deliveryPaidPoisha: '8000' }),
    );
    expect(await orderStatus(order.id)).toBe('return_in_transit');
    const keys = await journalKeys(order.id);
    expect(keys).toContain(`order:${order.id}:reviewed_1`);
    expect(keys.filter((key) => key.startsWith('journal:'))).toHaveLength(1);
    const net = await netBySubtype(order.id);
    expect(net.get('courier_receivable')).toBe(8000n);
    expect(net.get('delivery_charge_income')).toBe(-8000n);
    expect(net.get('sales_revenue') ?? 0n).toBe(0n);
    expect(net.get('cogs') ?? 0n).toBe(0n);
    // The piece is in transit again, for the station: the handover's debit stands.
    expect(net.get('goods_in_transit')).toBe(37000n);
    expect(await owed(order.parcel)).toBe(8000n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);

    expect(await buyerDeliveryCount()).toBe(deliveredBefore);
    const redo = await ok<{ reviewId: string }>(
      admin,
      'POST',
      `/v1/courier/orders/${order.id}/reviews/redo`,
    );
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${redo.reviewId}/save`,
      choices({ outcome: 'paid_return', deliveryPaidPoisha: '7000' }),
    );
    expect(await buyerDeliveryCount()).toBe(deliveredBefore);
    expect(await owed(order.parcel)).toBe(7000n);
  });

  it('an org admin redoes a done review as a second correction', async () => {
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${(await openReview(order.id)).id}/save`,
      choices({ outcome: 'returned', deliveryPaidPoisha: '0' }),
    );
    const sales = await rahim.client.request('POST', `/v1/courier/orders/${order.id}/reviews/redo`);
    expect(sales.statusCode).toBe(403);
    const { reviewId } = await ok<{ reviewId: string }>(
      admin,
      'POST',
      `/v1/courier/orders/${order.id}/reviews/redo`,
    );
    const forcedSave = await rahim.client.request('POST', `/v1/courier/reviews/${reviewId}/save`, {
      headers: { 'x-acknowledge-owner': '1' },
      body: choices({ outcome: 'paid_return', deliveryPaidPoisha: '1000' }),
    });
    expect(forcedSave.statusCode).toBe(403);
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${reviewId}/save`,
      choices({
        outcome: 'took_all',
        lines: [{ skuId: skuA, keptQty: 1, unitPricePoisha: '65000' }],
        deliveryPaidPoisha: '8000',
      }),
    );
    expect(await orderStatus(order.id)).toBe('delivered');
    expect(await owed(order.parcel)).toBe(73000n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);
  });
});

describe('an org admin opens a review for an order with none', () => {
  it('opens one, held by them', async () => {
    const order = await shippedOrder();
    const response = await admin.client.request(
      'POST',
      `/v1/courier/orders/${order.id}/reviews/redo`,
    );
    expect(response.statusCode, response.body).toBeLessThan(300);
    expect((await openReview(order.id)).assignedTo).toBe(admin.userId);
  });
});

describe('the return station and the courier’s later word (checks 5 and 6)', () => {
  it('a bag waits for its partial’s review, then expects only the piece the buyer returned', async () => {
    const order = await shippedOrder({
      lines: [
        { skuId: skuA, qty: 1, unitPricePoisha: '65000' },
        { skuId: skuB, qty: 1, unitPricePoisha: '65000' },
      ],
    });
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const warehouse = await harness.asRole('warehouse', ORG_A);
    const pending = await warehouse.client.request('POST', '/v1/packing/returns', {
      body: { orderId: order.id },
    });
    expect(pending.body).toMatch(/has not reviewed/);
    expect(pending.statusCode).toBeGreaterThanOrEqual(400);
    expect((await openReview(order.id)).urgentAt).not.toBeNull();

    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${(await openReview(order.id)).id}/save`,
      choices({
        outcome: 'took_some',
        lines: [{ skuId: skuA, keptQty: 1, unitPricePoisha: '65000' }],
        deliveryPaidPoisha: '8000',
      }),
    );
    const receipt = await ok<{ lines: { skuId: string; expected: number }[] }>(
      warehouse,
      'POST',
      '/v1/packing/returns',
      { orderId: order.id },
    );
    expect(receipt.lines.filter((line) => line.expected > 0)).toEqual([
      expect.objectContaining({ skuId: skuB, expected: 1 }),
    ]);
  });

  it('a courier’s word after the review moves nothing and flags it', async () => {
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${(await openReview(order.id)).id}/save`,
      choices({ outcome: 'paid_return', deliveryPaidPoisha: '8000' }),
    );
    const before = await journalKeys(order.id);
    await courierSays(order.parcel, 'handed_to_customer');
    expect(await journalKeys(order.id)).toEqual(before);
    expect(await orderStatus(order.id)).toBe('return_in_transit');
    expect((await reviewsOf(order.id))[0]?.courier.changedAt).not.toBeNull();
  });
});

describe('a review is offered to the active people (check 2)', () => {
  it('two staff racing to take the same review get one claim', async () => {
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    const responses = await Promise.all(
      [rahim, karim].map((actor) =>
        actor.client.request('POST', `/v1/courier/reviews/${review.id}/claim`),
      ),
    );
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    expect((await openReview(order.id)).assignedTo).toBe(
      responses[0]?.statusCode === 201 ? rahim.userId : karim.userId,
    );
  });

  it('goes to the order’s own agent first, and on to the next on a decline', async () => {
    await settings({ reviewsEnabled: true, reviewsAutoAssign: true });
    for (const actor of [rahim, karim]) {
      const beat = await actor.client.request('POST', '/v1/team/presence', {
        body: { visible: true, idleSeconds: 0 },
      });
      expect(beat.statusCode, beat.body).toBe(201);
    }
    const order = await shippedOrder({ owner: karim });
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    await harness.app.get(ReviewOffersService).dispatch(ORG_A, review.id);
    const offeredKarim = await ok<{ items: { id: string; reviewId: string }[] }>(
      karim,
      'GET',
      '/v1/courier/reviews/offers/mine',
    );
    const offer = offeredKarim.items.find((item) => item.reviewId === review.id);
    expect(offer).toBeDefined();

    await ok(karim, 'POST', `/v1/courier/reviews/offers/${offer?.id ?? ''}/decline`);
    await harness.app.get(ReviewOffersService).dispatch(ORG_A, review.id);
    const offeredRahim = await ok<{ items: { id: string; reviewId: string }[] }>(
      rahim,
      'GET',
      '/v1/courier/reviews/offers/mine',
    );
    const next = offeredRahim.items.find((item) => item.reviewId === review.id);
    expect(next).toBeDefined();
    await ok(rahim, 'POST', `/v1/courier/reviews/offers/${next?.id ?? ''}/accept`);
    expect((await openReview(order.id)).assignedTo).toBe(rahim.userId);

    // Held now: a colleague acts only with the acknowledgement.
    const blocked = await karim.client.request('POST', `/v1/courier/reviews/${review.id}/calls`, {
      body: { outcome: 'no_answer' },
    });
    expect(blocked.statusCode).toBe(409);
    expect(body<{ code: string }>(blocked).code).toBe('REVIEW_HELD_BY_OTHER');
    await settings({ reviewsEnabled: true, reviewsAutoAssign: false });
  });

  it('an offer accepted while a colleague claims the review: exactly one takes it', async () => {
    await settings({ reviewsEnabled: true, reviewsAutoAssign: true });
    for (const actor of [rahim, karim]) {
      const beat = await actor.client.request('POST', '/v1/team/presence', {
        body: { visible: true, idleSeconds: 0 },
      });
      expect(beat.statusCode, beat.body).toBe(201);
    }
    const order = await shippedOrder({ owner: karim });
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    await harness.app.get(ReviewOffersService).dispatch(ORG_A, review.id);
    const offer = (
      await ok<{ items: { id: string; reviewId: string }[] }>(
        karim,
        'GET',
        '/v1/courier/reviews/offers/mine',
      )
    ).items.find((item) => item.reviewId === review.id);
    expect(offer).toBeDefined();

    const [accepted, claimed] = await Promise.all([
      karim.client.request('POST', `/v1/courier/reviews/offers/${offer?.id ?? ''}/accept`),
      rahim.client.request('POST', `/v1/courier/reviews/${review.id}/claim`),
    ]);
    const won = [accepted, claimed].filter((response) => response.statusCode < 300);
    expect(won, `${accepted.body} ${claimed.body}`).toHaveLength(1);
    const holder = accepted.statusCode < 300 ? karim.userId : rahim.userId;
    expect((await openReview(order.id)).assignedTo).toBe(holder);
    // The offer is over either way: nothing left on karim's dock for it.
    const left = await ok<{ items: { reviewId: string }[] }>(
      karim,
      'GET',
      '/v1/courier/reviews/offers/mine',
    );
    expect(left.items.some((item) => item.reviewId === review.id)).toBe(false);
    await settings({ reviewsEnabled: true, reviewsAutoAssign: false });
  });
});

describe('Steadfast’s clock (check 7)', () => {
  it('reads a zone-less updated_at as Dhaka time', () => {
    expect(steadfastTime('2026-11-10 15:55:21').toISOString()).toBe('2026-11-10T09:55:21.000Z');
    expect(steadfastTime('2026-11-10T15:55:21Z').toISOString()).toBe('2026-11-10T15:55:21.000Z');
  });
});

it('dates a paid return today when the original report is in a closed month', async () => {
  const order = await shippedOrder();
  const accounts = await harness.asRole('accounts', ORG_A);
  await ok(accounts, 'POST', '/v1/ledger/periods/close', { month: '2025-03' });
  await courierSays(
    order.parcel,
    'part_handed',
    order.cod.toString(),
    new Date('2025-03-20T06:00:00Z'),
  );
  const review = await openReview(order.id);
  await ok(
    admin,
    'POST',
    `/v1/courier/reviews/${review.id}/save`,
    choices({ outcome: 'paid_return', deliveryPaidPoisha: '5000' }),
  );
  const [booking] = await withSystem(
    (tx) =>
      tx.execute<{ business_date: string; effective_on: string }>(sql`
      select j.business_date::text, a.effective_on::text
      from courier.collection_adjustments a
      join courier.outcome_reviews r on r.org_id = a.org_id and r.id = a.review_id
      join ledger.journals j on j.org_id = r.org_id and j.id = r.journal_id
      where a.org_id = ${ORG_A} and a.review_id = ${review.id}
    `),
    { orgId: ORG_A },
  );
  const today = businessDate(new Date());
  expect(booking).toEqual({ business_date: today, effective_on: today });
  expect(await owed(order.parcel)).toBe(5000n);
});

// --- the ledger audit's cases (W1, W3, W4) ------------------------------------------------------

/** The return station's receipt, in-process as packing books it (the station's own journey is M51's). */
async function receiveAtStation(
  parcelId: string,
  lines: readonly { skuId: string; sellableQty: number }[],
): Promise<void> {
  const context = {
    userId: admin.userId,
    orgId: ORG_A,
    roles: ['org_admin'],
    branchIds: [],
    isSuperAdmin: false,
    requestId: randomUUID(),
  } as unknown as ActiveContext;
  const request = { headers: {} } as unknown as AuditableRequest;
  attachScope(request, 'update', 'Order', { kind: 'all' });
  await withOrg({ orgId: ORG_A, userId: admin.userId }, async (tx) =>
    harness.app.get<CourierApi>(COURIER_API).receiveReturn(tx, context, request, parcelId, {
      locationId: location,
      reason: 'Received at the return station',
      returnReason: 'changed_mind',
      inspectionNote: 'outcome review suite',
      lines: lines.map((line) => ({ ...line, damagedQty: 0 })),
    }),
  );
}

describe('the ledger audit of M58', () => {
  it('W3: a returned order, its piece taken back after a booking on the courier’s word, corrects to a paid return a statement then matches', async () => {
    await settings({ reviewsEnabled: false });
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    expect(await orderStatus(order.id)).toBe('partially_delivered');
    await receiveAtStation(order.parcel, [{ skuId: skuA, sellableQty: 1 }]);
    expect(await orderStatus(order.id)).toBe('returned');
    expect((await journalKeys(order.id)).some((key) => key.endsWith(':partial_returned'))).toBe(
      true,
    );

    await settings({ reviewsEnabled: true });
    const { reviewId } = await ok<{ reviewId: string }>(
      admin,
      'POST',
      `/v1/courier/orders/${order.id}/reviews/redo`,
    );
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${reviewId}/save`,
      choices({ outcome: 'paid_return', deliveryPaidPoisha: '8000' }),
    );
    expect(await orderStatus(order.id)).toBe('returned');
    const net = await netBySubtype(order.id);
    expect(net.get('courier_receivable')).toBe(8000n);
    expect(net.get('delivery_charge_income')).toBe(-8000n);
    for (const subtype of [
      'sales_revenue',
      'sales_discounts',
      'cogs',
      'goods_in_transit',
      'inventory',
    ]) {
      expect(net.get(subtype) ?? 0n, subtype).toBe(0n);
    }
    expect(await owed(order.parcel)).toBe(8000n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);

    // The courier's statement for what the buyer really paid matches the corrected parcel.
    const [row] = await withSystem(
      (tx) =>
        tx.execute<{ consignment_no: string }>(sql`
          select consignment_no from courier.consignments where org_id = ${ORG_A} and id = ${order.parcel}
        `),
      { orgId: ORG_A },
    );
    const accounts = await harness.asRole('accounts', ORG_A);
    const imported = await ok<{
      id: string;
      matchedRowCount: number;
      matchedGrossPoisha: string;
    }>(accounts, 'POST', '/v1/courier/settlements', {
      courierId,
      walletId: await makeBankWallet(ORG_A),
      fileName: `fake-2026-11-19-corrected-${randomUUID().slice(0, 8)}.csv`,
      fileBase64: statementCsv([
        { consignmentNo: row!.consignment_no, cod: '80.00', net: '80.00' },
      ]).toString('base64'),
    });
    expect(imported).toMatchObject({ matchedRowCount: 1, matchedGrossPoisha: '8000' });

    // N3 (0184): once the settlement posts, what the courier owes for the parcel never moves.
    await withSystem(
      (tx) =>
        tx.execute(sql`
          insert into approvals.approval_thresholds (org_id, type, threshold_poisha)
          values (${ORG_A}, 'settlement_posting'::approvals.approval_type, 100000000)
          on conflict (org_id, type) do update set threshold_poisha = 100000000
        `),
      { orgId: ORG_A },
    );
    const raised = await ok<{ status: string }>(
      accounts,
      'POST',
      `/v1/courier/settlements/${imported.id}/approval`,
      {},
    );
    expect(raised.status).toBe('auto_approved');
    const [linked] = await withSystem(
      (tx) =>
        tx.execute<{ settled: boolean }>(sql`
          select settlement_id is not null as settled from courier.consignments
          where org_id = ${ORG_A} and id = ${order.parcel}
        `),
      { orgId: ORG_A },
    );
    expect(linked?.settled).toBe(true);
    expect(
      await refusal(() =>
        withSystem(
          (tx) =>
            tx.execute(sql`
              insert into courier.collection_adjustments
                (org_id, consignment_id, amount_poisha, reason, created_by)
              values (${ORG_A}, ${order.parcel}, 100, 'A late change', 'usr_review_test')
            `),
          { orgId: ORG_A },
        ),
      ),
    ).toContain('SETTLEMENT_ALREADY_POSTED');
    // 0183: the charge a buyer paid on a return is never negative.
    expect(
      await refusal(() =>
        withSystem(
          (tx) =>
            tx.execute(sql`
              update sales.orders set return_charge_paid_poisha = -1
              where org_id = ${ORG_A} and id = ${order.id}
            `),
          { orgId: ORG_A },
        ),
      ),
    ).toContain('orders_return_charge_paid_not_negative');
  });

  it('W3: on a received parcel, a piece neither kept nor back is claimed from the courier', async () => {
    await settings({ reviewsEnabled: false });
    const order = await shippedOrder({
      lines: [
        { skuId: skuA, qty: 1, unitPricePoisha: '65000' },
        { skuId: skuB, qty: 1, unitPricePoisha: '65000' },
      ],
    });
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    // Only A comes back; the booking on the courier's word counts B as kept.
    await receiveAtStation(order.parcel, [{ skuId: skuA, sellableQty: 1 }]);
    expect(await orderStatus(order.id)).toBe('returned');

    await settings({ reviewsEnabled: true });
    const { reviewId } = await ok<{ reviewId: string }>(
      admin,
      'POST',
      `/v1/courier/orders/${order.id}/reviews/redo`,
    );
    // The buyer says they kept nothing: B is with the courier, a claim at its dispatch cost.
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${reviewId}/save`,
      choices({ outcome: 'returned', deliveryPaidPoisha: '0' }),
    );
    const net = await netBySubtype(order.id);
    expect(net.get('other_receivable')).toBe(37000n);
    // A is back on the shelf, B claimed: nothing left in transit, B's cost out of inventory.
    expect(net.get('goods_in_transit') ?? 0n).toBe(0n);
    expect(net.get('inventory')).toBe(-37000n);
    expect(net.get('courier_receivable') ?? 0n).toBe(0n);
    expect(net.get('sales_revenue') ?? 0n).toBe(0n);
    expect(net.get('cogs') ?? 0n).toBe(0n);
    expect(await owed(order.parcel)).toBe(0n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);
  });

  it('W3: a parcel the courier called cancelled that the buyer kept books as its first delivery', async () => {
    await settings({ reviewsEnabled: true });
    const order = await shippedOrder();
    await courierSays(order.parcel, 'called_off');
    expect(await orderStatus(order.id)).toBe('return_in_transit');
    await ok(
      admin,
      'POST',
      `/v1/courier/reviews/${(await openReview(order.id)).id}/save`,
      choices({
        outcome: 'took_all',
        lines: [{ skuId: skuA, keptQty: 1, unitPricePoisha: '65000' }],
        deliveryPaidPoisha: '8000',
      }),
    );
    expect(await orderStatus(order.id)).toBe('delivered');
    const net = await netBySubtype(order.id);
    expect(net.get('courier_receivable')).toBe(73000n);
    expect(net.get('sales_revenue')).toBe(-65000n);
    expect(net.get('cogs')).toBe(37000n);
    expect(net.get('goods_in_transit') ?? 0n).toBe(0n);
    expect(net.get('inventory')).toBe(-37000n);
    expect(await owed(order.parcel)).toBe(73000n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);
  });

  it('W1: only the sales desk works a review; W4: a hand-set status waits for an open review', async () => {
    await settings({ reviewsEnabled: true });
    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    const warehouse = await harness.asRole('warehouse', ORG_A);
    // Warehouse holds `update Order`, so only the review's own gate stops it, at every step.
    for (const [url, payload] of [
      [`/v1/courier/reviews/${review.id}/claim`, undefined],
      [`/v1/courier/reviews/${review.id}/calls`, { outcome: 'reached' }],
      [
        `/v1/courier/reviews/${review.id}/save`,
        choices({ outcome: 'returned', deliveryPaidPoisha: '0' }),
      ],
    ] as const) {
      const refused = await warehouse.client.request(
        'POST',
        url,
        payload === undefined ? {} : { body: payload },
      );
      expect(refused.statusCode, url).toBe(403);
      expect(body<{ code: string }>(refused).code, url).toBe('FORBIDDEN');
    }

    const manual = await admin.client.request(
      'POST',
      `/v1/courier/parcels/${order.parcel}/status`,
      {
        body: {
          status: 'partial_delivered',
          rawStatus: 'Set from the order detail',
          reason: 'The buyer kept one piece',
          collectedPoisha: '8000',
        },
      },
    );
    expect(manual.statusCode).toBe(409);
    expect(body<{ code: string }>(manual).code).toBe('REVIEW_PENDING');
    expect(await orderStatus(order.id)).toBe('shipped');
  });
});

describe('who a review is offered to (check 2)', () => {
  async function beat(actor: RoleClient, idleSeconds: number): Promise<void> {
    const response = await actor.client.request('POST', '/v1/team/presence', {
      body: { visible: true, idleSeconds },
    });
    expect(response.statusCode, response.body).toBe(201);
  }
  async function offeredTo(actor: RoleClient, reviewId: string): Promise<string | undefined> {
    const mine = await ok<{ items: { id: string; reviewId: string }[] }>(
      actor,
      'GET',
      '/v1/courier/reviews/offers/mine',
    );
    return mine.items.find((item) => item.reviewId === reviewId)?.id;
  }

  it('offers the owner first though another carries fewer, passes an idle owner, and moves on when an offer runs out', async () => {
    await settings({ reviewsEnabled: true, reviewsAutoAssign: true, offerSeconds: 15 });
    // The earlier cases' staff are not taking work, so only these people can be offered anything.
    for (const actor of [rahim, karim]) {
      const pause = await actor.client.request('POST', '/v1/team/presence/pause', {
        body: { paused: true },
      });
      expect(pause.statusCode, pause.body).toBe(201);
    }
    const owner = await harness.asRole('sales', ORG_A);
    const other = await harness.asRole('sales', ORG_A);
    const third = await harness.asRole('sales', ORG_A);
    // Only ever idle: a report can never make someone look less recently active than they were.
    const idleOwner = await harness.asRole('sales', ORG_A);
    for (const actor of [owner, other]) await beat(actor, 0);
    await beat(idleOwner, 900);
    const offers = harness.app.get(ReviewOffersService);

    // The owner already holds a review; the other holds none.
    const held = await shippedOrder();
    await courierSays(held.parcel, 'part_handed', held.cod.toString());
    await ok(owner, 'POST', `/v1/courier/reviews/${(await openReview(held.id)).id}/claim`);

    // Still, the owner's own order goes to the owner first.
    const own = await shippedOrder({ owner });
    await courierSays(own.parcel, 'part_handed', own.cod.toString());
    const ownReview = await openReview(own.id);
    await offers.dispatch(ORG_A, ownReview.id);
    expect(await offeredTo(owner, ownReview.id)).toBeDefined();
    expect(await offeredTo(other, ownReview.id)).toBeUndefined();
    await ok(owner, 'POST', `/v1/courier/reviews/${ownReview.id}/claim`);

    // An idle owner is passed over for the active person with the fewest reviews.
    const idle = await shippedOrder({ owner: idleOwner });
    await courierSays(idle.parcel, 'part_handed', idle.cod.toString());
    const idleReview = await openReview(idle.id);
    await offers.dispatch(ORG_A, idleReview.id);
    expect(await offeredTo(idleOwner, idleReview.id)).toBeUndefined();
    expect(await offeredTo(owner, idleReview.id)).toBeUndefined();
    const lapsing = await offeredTo(other, idleReview.id);
    expect(lapsing).toBeDefined();

    // Nobody answers: past its deadline the offer expires and the review goes to the next person.
    await beat(third, 0);
    await new Promise((resolve) => setTimeout(resolve, 16_000));
    expect(await offers.expire(ORG_A, lapsing ?? '')).toBe(true);
    await offers.dispatch(ORG_A, idleReview.id);
    expect(await offeredTo(other, idleReview.id)).toBeUndefined();
    expect(await offeredTo(third, idleReview.id)).toBeDefined();
    await settings({ reviewsEnabled: true, reviewsAutoAssign: false });
    for (const actor of [rahim, karim]) {
      await actor.client.request('POST', '/v1/team/presence/pause', { body: { paused: false } });
    }
  }, 60_000);
});

describe('the backfill opens each review once (check 8)', () => {
  it('opens one review per returned or partial parcel, skips the rest, and twice in parallel opens nothing twice', async () => {
    // Booked on the courier's word, as before M58: reviews off while the parcels report.
    await settings({ reviewsEnabled: false });
    const partial = await shippedOrder();
    await courierSays(partial.parcel, 'part_handed', partial.cod.toString());
    const cancelled = await shippedOrder();
    await courierSays(cancelled.parcel, 'called_off');
    const comingBack = await shippedOrder();
    await courierSays(comingBack.parcel, 'coming_back');
    const backHome = await shippedOrder();
    await courierSays(backHome.parcel, 'coming_back');
    await courierSays(backHome.parcel, 'back_at_warehouse');
    // Not candidates: a delivered parcel, and an order that already has a review.
    const delivered = await shippedOrder();
    await courierSays(delivered.parcel, 'handed_to_customer');
    const reviewed = await shippedOrder();
    await courierSays(reviewed.parcel, 'part_handed', reviewed.cod.toString());
    // Elysiam's 29: a partial booked on the courier's word, its piece then received at the station.
    const received = await shippedOrder();
    await courierSays(received.parcel, 'part_handed', received.cod.toString());
    await receiveAtStation(received.parcel, [{ skuId: skuA, sellableQty: 1 }]);
    expect(await orderStatus(received.id)).toBe('returned');
    await settings({ reviewsEnabled: true });
    await ok(admin, 'POST', `/v1/courier/orders/${reviewed.id}/reviews/redo`);

    const expected = new Map([
      [partial.id, 'partial'],
      // Received at the station, the parcel's latest word is a return: a return review, which
      // still records a piece kept or a charge paid (the W3 correction above).
      [received.id, 'return'],
      [cancelled.id, 'return'],
      [comingBack.id, 'return'],
      [backHome.id, 'return'],
    ]);
    const before = await withSystem(
      async (tx) =>
        tx.execute<{ n: number }>(sql`
          select count(*)::int as n from courier.outcome_reviews
          where org_id = ${ORG_A} and source = 'backfill'
        `),
      { orgId: ORG_A },
    );

    // Two runs at once, then a third: every candidate opened exactly once between them.
    const [first, second] = await Promise.all([
      ok<{ opened: number }>(admin, 'POST', '/v1/courier/reviews/backfill'),
      ok<{ opened: number }>(admin, 'POST', '/v1/courier/reviews/backfill'),
    ]);
    const third = await ok<{ opened: number }>(admin, 'POST', '/v1/courier/reviews/backfill');
    expect(third.opened).toBe(0);
    const after = await withSystem(
      async (tx) =>
        tx.execute<{ n: number }>(sql`
          select count(*)::int as n from courier.outcome_reviews
          where org_id = ${ORG_A} and source = 'backfill'
        `),
      { orgId: ORG_A },
    );
    expect((after[0]?.n ?? 0) - (before[0]?.n ?? 0)).toBe(first.opened + second.opened);
    expect(first.opened + second.opened).toBeGreaterThanOrEqual(expected.size);

    for (const [orderId, kind] of expected) {
      const reviews = await reviewsOf(orderId);
      expect(reviews, orderId).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ kind, status: 'open' });
    }
    expect(await reviewsOf(delivered.id)).toEqual([]);
    expect(await reviewsOf(reviewed.id)).toHaveLength(1);
    // Nothing left for a backfill: every returned or partial parcel's order has its one review.
    const left = await withSystem(async (tx) => backfillCandidates(tx, ORG_A), { orgId: ORG_A });
    expect(left.filter((row) => expected.has(row.order_id))).toEqual([]);
    const twice = await withSystem(
      async (tx) =>
        tx.execute<{ order_id: string }>(sql`
          select order_id from courier.outcome_reviews
          where org_id = ${ORG_A} and revision = 1
          group by order_id having count(*) > 1
        `),
      { orgId: ORG_A },
    );
    expect([...twice]).toEqual([]);
  }, 120_000);
});

describe('the team board and staff activity count reviews', () => {
  it('shows a held review on the board, then the saved one in staff activity and the timeline', async () => {
    interface Board {
      reviewsWaiting: number;
      people: { userId: string; openReviews: number }[];
    }
    const board = async () => ok<Board>(admin, 'GET', '/v1/orders/team-board');
    const heldBy = (answer: Board, userId: string) =>
      answer.people.find((person) => person.userId === userId)?.openReviews ?? 0;
    const today = businessDate(new Date());
    const period = `from=${today}&to=${today}`;
    const reviewsDone = async () => {
      const team = await ok<{
        people: {
          person: { userId: string } | null;
          figures: { returns: { reviewsDone: number } };
        }[];
      }>(admin, 'GET', `/v1/staff-activity/team?${period}`);
      return (
        team.people.find((row) => row.person?.userId === rahim.userId)?.figures.returns
          .reviewsDone ?? 0
      );
    };

    const order = await shippedOrder();
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    const review = await openReview(order.id);
    const before = await board();
    const doneBefore = await reviewsDone();

    await ok(rahim, 'POST', `/v1/courier/reviews/${review.id}/claim`);
    const held = await board();
    expect(heldBy(held, rahim.userId)).toBe(heldBy(before, rahim.userId) + 1);
    expect(held.reviewsWaiting).toBe(before.reviewsWaiting - 1);

    await ok(
      rahim,
      'POST',
      `/v1/courier/reviews/${review.id}/save`,
      choices({ outcome: 'returned', deliveryPaidPoisha: '0' }),
    );
    expect(heldBy(await board(), rahim.userId)).toBe(heldBy(before, rahim.userId));
    expect(await reviewsDone()).toBe(doneBefore + 1);
    const timeline = await ok<{
      items: { kind: string; desk: string; ref: { id: string; label: string | null } | null }[];
    }>(admin, 'GET', `/v1/staff-activity/people/${rahim.userId}/timeline?${period}`);
    const line = timeline.items.find((item) => item.ref?.id === order.id);
    expect(line).toMatchObject({ kind: 'review.returned', desk: 'orders' });
    expect(line?.ref?.label).toMatch(/\S/);
  }, 60_000);
});

describe('the backfill command (check 8)', () => {
  it('boots the courier module on its own, opens what is left, then nothing', async () => {
    await settings({ reviewsEnabled: false });
    const partial = await shippedOrder();
    await courierSays(partial.parcel, 'part_handed', partial.cod.toString());
    await settings({ reviewsEnabled: true });
    const out: string[] = [];
    const io = { out: (text: string) => out.push(text), err: () => undefined };
    const brand = { id: ORG_A, slug: 'elysium-lifestyle-bd' };

    const first = await runReviewsBackfill(brand, io);
    expect(first.opened).toBeGreaterThanOrEqual(1);
    expect(await reviewsOf(partial.id)).toHaveLength(1);
    const second = await runReviewsBackfill(brand, io);
    expect(second.opened).toBe(0);
    expect(await reviewsOf(partial.id)).toHaveLength(1);
    expect(out).toEqual([
      `opened=${String(first.opened)} skipped=${String(first.skipped)}\n`,
      `opened=0 skipped=${String(second.skipped)}\n`,
    ]);
  }, 120_000);
});

describe('an order holding an advance keeps the courier’s word (D-1046)', () => {
  it('books its partial on the courier’s word, opens no review, and refuses a redo and kept pieces', async () => {
    await settings({ reviewsEnabled: true });
    const order = await shippedOrder({ advancePoisha: '20000' });
    // ৳650 and ৳80 delivery, less the ৳200 advance.
    expect(order.cod).toBe(53000n);
    await courierSays(order.parcel, 'part_handed', order.cod.toString());
    expect(await orderStatus(order.id)).toBe('partially_delivered');
    expect(await reviewsOf(order.id)).toEqual([]);
    const net = await netBySubtype(order.id);
    expect(net.get('customer_advance')).toBe(20000n);
    expect(net.get('courier_receivable')).toBe(53000n);
    expect(await trialBalanceDifference(ORG_A)).toBe(0n);

    // Neither the backfill nor an org admin opens one for it.
    await ok(admin, 'POST', '/v1/courier/reviews/backfill');
    expect(await reviewsOf(order.id)).toEqual([]);
    const redo = await admin.client.request('POST', `/v1/courier/orders/${order.id}/reviews/redo`);
    expect(redo.statusCode, redo.body).toBe(409);
    expect(body<{ code: string }>(redo).code).toBe('REVIEW_ADVANCE_ORDER');

    // A courier's cancel of another advance order moves it back and opens none either, so a
    // person's own status on it is not held.
    const cancelled = await shippedOrder({ advancePoisha: '20000' });
    await courierSays(cancelled.parcel, 'called_off');
    expect(await orderStatus(cancelled.id)).toBe('return_in_transit');
    expect(await reviewsOf(cancelled.id)).toEqual([]);

    // A review that exists anyway (opened before the advance was taken) cannot record kept pieces.
    const [row] = await withSystem(
      (tx) =>
        tx.execute<{ id: string }>(sql`
          insert into courier.outcome_reviews
            (org_id, order_id, consignment_id, kind, source, revision, courier_status,
             courier_raw_status, courier_reported_at, due_at)
          values (${ORG_A}, ${cancelled.id}, ${cancelled.parcel}, 'return', 'courier', 1,
                  'cancelled', 'called_off', now(), now() + interval '1 day')
          returning id
        `),
      { orgId: ORG_A },
    );
    const kept = await admin.client.request('POST', `/v1/courier/reviews/${row!.id}/quote`, {
      body: choices({
        outcome: 'took_all',
        lines: [{ skuId: skuA, keptQty: 1, unitPricePoisha: '65000' }],
        deliveryPaidPoisha: '8000',
      }),
    });
    expect(kept.statusCode, kept.body).toBe(409);
    expect(body<{ code: string }>(kept).code).toBe('ORDER_TRANSITION_INVALID');
  }, 120_000);
});
