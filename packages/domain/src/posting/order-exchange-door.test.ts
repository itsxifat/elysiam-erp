import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { validateJournalDraft, type JournalDraft } from '../ledger/index.js';
import { poisha } from '../money/index.js';
import {
  planCustomerReturn,
  planExchange,
  planExchangeDoor,
  swapExchange,
  type TakebackLineState,
} from '../orders/takeback.js';
import { orderDeliveredDraft } from './order-delivered.js';
import {
  orderExchangeAttachedDraft,
  orderExchangeDoorDraft,
  orderExchangeSwapDraft,
} from './order-exchange.js';
import type { PostingAccount } from './supply-received.js';

/**
 * D-1072: an exchange settled at the door. Two deliveries booked as sold in full, then the door:
 * the original's pieces back (`swapped`), the parcel's typed discount as credit (`attached`), the
 * parcel's refused pieces back (`refused`) and what its rider did not collect (`door`). The books
 * land on the pieces the buyer kept: Customer advance holds only the leftover, the courier owes
 * what the riders collected, COGS is the kept pieces' cost, and Sales discounts only a short
 * collection.
 */

const TAKEBACK_ID = '9d4e5f60-7182-4394-a5b6-c7d8e9f0a1b3';
const ORDER_A = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7a1';
const ORDER_B = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7a2';
const COURIER_ID = '11111111-2222-3333-4444-555555555559';
const AT = new Date('2026-12-16T09:30:00Z');

let nextAccount = 0;
const accountIds = new Map<string, string>();
function accountIdFor(subtype: string): string {
  const existing = accountIds.get(subtype);
  if (existing !== undefined) return existing;
  nextAccount += 1;
  const id = `eeeeeeee-0000-4000-8000-${String(nextAccount).padStart(12, '0')}`;
  accountIds.set(subtype, id);
  return id;
}
const account = (subtype: PostingAccount['subtype']): PostingAccount => ({
  accountId: accountIdFor(subtype),
  subtype,
  branchId: null,
});

const A = {
  courierReceivable: account('courier_receivable'),
  salesRevenue: account('sales_revenue'),
  deliveryIncome: account('delivery_charge_income'),
  cogs: account('cogs'),
  goodsInTransit: account('goods_in_transit'),
  customerAdvance: account('customer_advance'),
  salesDiscounts: account('sales_discounts'),
};

function net(drafts: readonly JournalDraft[], subtype: string): bigint {
  const id = accountIdFor(subtype);
  let total = 0n;
  for (const draft of drafts) {
    for (const line of draft.lines) {
      if (line.accountId === id) total += BigInt(line.debitPoisha) - BigInt(line.creditPoisha);
    }
  }
  return total;
}

function delivered(
  orderId: string,
  input: { net: bigint; delivery: bigint; collected: bigint; cost: bigint },
): JournalDraft {
  return orderDeliveredDraft({
    orderId,
    occurredAt: AT,
    partial: false,
    courierReceivable: A.courierReceivable,
    courierId: COURIER_ID,
    salesRevenue: A.salesRevenue,
    deliveryIncome: A.deliveryIncome,
    cogs: A.cogs,
    goodsInTransit: A.goodsInTransit,
    customerAdvance: A.customerAdvance,
    salesDiscounts: A.salesDiscounts,
    netItemsPoisha: poisha(input.net),
    deliveryChargePoisha: poisha(input.delivery),
    advanceAppliedPoisha: poisha(0n),
    collectedPoisha: poisha(input.collected),
    costPoisha: poisha(input.cost),
    differenceReason: null,
    branchId: null,
    memo: null,
  });
}

function swap(event: 'swapped' | 'refused', value: bigint, credit: bigint, cost: bigint) {
  return orderExchangeSwapDraft({
    takebackId: TAKEBACK_ID,
    event,
    occurredAt: AT,
    salesRevenue: A.salesRevenue,
    salesDiscounts: A.salesDiscounts,
    customerAdvance: A.customerAdvance,
    goodsInTransit: A.goodsInTransit,
    cogs: A.cogs,
    valuePoisha: poisha(value),
    creditPoisha: poisha(credit),
    costPoisha: poisha(cost),
    branchId: null,
    memo: null,
  });
}

function door(plan: ReturnType<typeof planExchangeDoor>): JournalDraft {
  return orderExchangeDoorDraft({
    takebackId: TAKEBACK_ID,
    occurredAt: AT,
    courierReceivable: A.courierReceivable,
    courierId: COURIER_ID,
    customerAdvance: A.customerAdvance,
    salesDiscounts: A.salesDiscounts,
    uncollectedPoisha: plan.uncollectedPoisha,
    advanceSpentPoisha: plan.advanceSpentPoisha,
    shortPoisha: plan.shortPoisha,
    branchId: null,
    memo: null,
  });
}

function lineStates(
  prefix: string,
  lines: readonly { qty: number; unit: bigint; cost: bigint }[],
): TakebackLineState[] {
  return lines.map((line, index) => ({
    orderLineId: `00000000-0000-4000-8000-0000000${prefix}${String(index).padStart(4, '0')}`,
    skuId: `${prefix}-${String(index)}`,
    qty: line.qty,
    deliveredQty: line.qty,
    returnedQty: 0,
    unitPricePoisha: poisha(line.unit),
    lineDiscountPoisha: poisha(0n),
    dispatchUnitCostPoisha: poisha(line.cost),
  }));
}

describe('orderExchangeDoorDraft (D-1072)', () => {
  it('worked example: ELY-2612-00018 and 00377 settle to the two shirts kept and Tk 1,178', () => {
    // A: 0160-XL and 0295-XL at Tk 499, Tk 80 delivery, Tk 300 cost each; Tk 1,078 collected.
    // B: 0221-XL and 0224-XL at Tk 499, Tk 100 delivery, booked as Tk 1,098 collected.
    // Door: 0160 (old) and 0224 (new) back; the rider collected Tk 100.
    const plan = planExchangeDoor({
      oldPaidPoisha: poisha(49_900n),
      refusedValuePoisha: poisha(49_900n),
      typedDiscountPoisha: poisha(0n),
      courierOwedPoisha: poisha(109_800n),
      collectedPoisha: poisha(10_000n),
    });
    const books = [
      delivered(ORDER_A, { net: 99_800n, delivery: 8_000n, collected: 107_800n, cost: 60_000n }),
      delivered(ORDER_B, { net: 99_800n, delivery: 10_000n, collected: 109_800n, cost: 60_000n }),
      swap('swapped', 49_900n, 49_900n, 30_000n),
      swap('refused', 49_900n, 49_900n, 30_000n),
      door(plan),
    ];
    for (const draft of books) validateJournalDraft(draft);
    expect(books[3]?.idempotencyKey).toBe(`order_takeback:${TAKEBACK_ID}:refused`);
    expect(books[4]?.idempotencyKey).toBe(`order_takeback:${TAKEBACK_ID}:door`);
    expect(net(books, 'customer_advance')).toBe(0n);
    // The couriers owe what the riders collected: Tk 1,078 and Tk 100.
    expect(net(books, 'courier_receivable')).toBe(117_800n);
    // Two shirts sold, Tk 998, and two deliveries, Tk 180.
    expect(net(books, 'sales_revenue')).toBe(-99_800n);
    expect(net(books, 'delivery_charge_income')).toBe(-18_000n);
    expect(net(books, 'sales_discounts')).toBe(0n);
    expect(net(books, 'cogs')).toBe(60_000n);
    // The deliveries took all four out of transit; the two coming back are in it again.
    expect(net(books, 'goods_in_transit')).toBe(-120_000n + 60_000n);
    // The courier line names its courier.
    const receivable = books[4]?.lines.find(
      (line) => line.accountId === A.courierReceivable.accountId,
    );
    expect(receivable).toMatchObject({ partyType: 'courier', partyId: COURIER_ID });
  });

  it('refuses amounts that do not add up, a short with no account, and nothing to post', () => {
    const base = {
      takebackId: TAKEBACK_ID,
      occurredAt: AT,
      courierReceivable: A.courierReceivable,
      courierId: COURIER_ID,
      customerAdvance: A.customerAdvance,
      salesDiscounts: A.salesDiscounts,
      branchId: null,
      memo: null,
    };
    expect(() =>
      orderExchangeDoorDraft({
        ...base,
        uncollectedPoisha: poisha(100n),
        advanceSpentPoisha: poisha(60n),
        shortPoisha: poisha(30n),
      }),
    ).toThrow(/add up/);
    expect(() =>
      orderExchangeDoorDraft({
        ...base,
        salesDiscounts: undefined,
        uncollectedPoisha: poisha(100n),
        advanceSpentPoisha: poisha(60n),
        shortPoisha: poisha(40n),
      }),
    ).toThrow(/Sales discounts/);
    expect(() =>
      orderExchangeDoorDraft({
        ...base,
        uncollectedPoisha: poisha(0n),
        advanceSpentPoisha: poisha(0n),
        shortPoisha: poisha(0n),
      }),
    ).toThrow(/posts nothing/);
  });

  it('lands on the kept pieces for any mix at the door', () => {
    const piece = fc.record({
      qty: fc.integer({ min: 1, max: 3 }),
      unit: fc.bigInt({ min: 1n, max: 300_000n }),
      cost: fc.bigInt({ min: 0n, max: 300_000n }),
    });
    fc.assert(
      fc.property(
        fc.array(piece, { minLength: 1, maxLength: 3 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 3, maxLength: 3 }),
        fc.array(piece, { minLength: 1, maxLength: 3 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 3, maxLength: 3 }),
        fc.integer({ min: 0, max: 100 }),
        fc.bigInt({ min: 0n, max: 20_000n }),
        fc.bigInt({ min: 0n, max: 20_000n }),
        fc.integer({ min: 0, max: 100 }),
        (aRaw, aBackRaw, bRaw, bBackRaw, discountPercent, deliveryA, deliveryB, collectPercent) => {
          const aLines = lineStates('a', aRaw);
          const bLines = lineStates('b', bRaw);
          const aBack = aLines.map((line, index) => Math.min(line.qty, aBackRaw[index] ?? 0));
          if (!aBack.some((qty) => qty > 0)) aBack[0] = 1;
          const bBack = bLines.map((line, index) => Math.min(line.qty, bBackRaw[index] ?? 0));
          const gross = (lines: readonly TakebackLineState[], counts?: readonly number[]) =>
            lines.reduce(
              (sum, line, index) =>
                sum +
                BigInt(counts === undefined ? line.qty : (counts[index] ?? 0)) *
                  line.unitPricePoisha,
              0n,
            );
          const costOf = (lines: readonly TakebackLineState[], counts?: readonly number[]) =>
            lines.reduce(
              (sum, line, index) =>
                sum +
                BigInt(counts === undefined ? line.qty : (counts[index] ?? 0)) *
                  line.dispatchUnitCostPoisha,
              0n,
            );
          const aGross = gross(aLines);
          const bGross = gross(bLines);
          // The parcel the old way: a typed discount up to its goods, its COD booked as collected.
          const typed = (bGross * BigInt(discountPercent)) / 100n;
          const owed = bGross - typed + deliveryB;
          const collected = (owed * BigInt(collectPercent)) / 100n;

          const aPlan = planExchange({
            lines: aLines,
            requested: aLines
              .map((line, index) => ({ orderLineId: line.orderLineId, qty: aBack[index] ?? 0 }))
              .filter((entry) => entry.qty > 0),
            orderDiscountPoisha: poisha(0n),
          });
          const aSwap = swapExchange({
            lines: aLines,
            takeback: aPlan.lines,
            orderDiscountPoisha: poisha(0n),
            creditPoisha: aPlan.paidValuePoisha,
          });
          // U1 = all of the typed discount: B's order discount is then nothing.
          const refused = bLines
            .map((line, index) => ({ orderLineId: line.orderLineId, qty: bBack[index] ?? 0 }))
            .filter((entry) => entry.qty > 0);
          const bPlan =
            refused.length === 0
              ? null
              : planCustomerReturn({
                  lines: bLines,
                  requested: refused,
                  orderDiscountPoisha: poisha(0n),
                  chargePoisha: poisha(0n),
                });
          const bSwap =
            bPlan === null
              ? null
              : swapExchange({
                  lines: bLines,
                  takeback: bPlan.lines,
                  orderDiscountPoisha: poisha(0n),
                  creditPoisha: bPlan.paidValuePoisha,
                });
          const plan = planExchangeDoor({
            oldPaidPoisha: aPlan.paidValuePoisha,
            refusedValuePoisha: bPlan?.paidValuePoisha ?? poisha(0n),
            typedDiscountPoisha: poisha(typed),
            courierOwedPoisha: poisha(owed),
            collectedPoisha: poisha(collected),
          });
          const books: JournalDraft[] = [
            delivered(ORDER_A, {
              net: aGross,
              delivery: deliveryA,
              collected: aGross + deliveryA,
              cost: costOf(aLines),
            }),
          ];
          // A parcel given away whole, delivered free and costing nothing has no delivery journal.
          if (owed > 0n || costOf(bLines) > 0n) {
            books.push(
              delivered(ORDER_B, {
                net: bGross - typed,
                delivery: deliveryB,
                collected: owed,
                cost: costOf(bLines),
              }),
            );
          }
          if (aSwap.valuePoisha > 0n || aSwap.costPoisha > 0n) {
            books.push(swap('swapped', aSwap.valuePoisha, aSwap.creditPoisha, aSwap.costPoisha));
          }
          if (plan.creditUsedPoisha > 0n) {
            books.push(
              orderExchangeAttachedDraft({
                takebackId: TAKEBACK_ID,
                occurredAt: AT,
                customerAdvance: A.customerAdvance,
                salesRevenue: A.salesRevenue,
                creditUsedPoisha: plan.creditUsedPoisha,
                branchId: null,
                memo: null,
              }),
            );
          }
          if (bSwap !== null && (bSwap.valuePoisha > 0n || bSwap.costPoisha > 0n)) {
            books.push(swap('refused', bSwap.valuePoisha, bSwap.creditPoisha, bSwap.costPoisha));
          }
          if (plan.uncollectedPoisha > 0n || plan.advanceSpentPoisha !== 0n) books.push(door(plan));
          for (const draft of books) validateJournalDraft(draft);

          const keptGross = aGross - gross(aLines, aBack) + bGross - gross(bLines, bBack);
          // Customer advance holds the leftover only; the couriers owe what was collected.
          expect(net(books, 'customer_advance')).toBe(0n - plan.leftoverPoisha);
          expect(net(books, 'courier_receivable')).toBe(aGross + deliveryA + collected);
          // The kept pieces are sold at their price, their cost in COGS; Sales discounts hold
          // only the short collection.
          expect(net(books, 'sales_revenue')).toBe(-keptGross);
          expect(net(books, 'cogs')).toBe(
            costOf(aLines) - costOf(aLines, aBack) + costOf(bLines) - costOf(bLines, bBack),
          );
          expect(net(books, 'sales_discounts')).toBe(plan.shortPoisha);
          // What the buyer paid, less what they are owed back, is what their kept pieces and the
          // two deliveries earned, less the brand's loss.
          expect(aGross + deliveryA + collected - plan.leftoverPoisha).toBe(
            keptGross + deliveryA + deliveryB - plan.shortPoisha,
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});
