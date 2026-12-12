import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { validateJournalDraft, type JournalDraft } from '../ledger/index.js';
import { poisha } from '../money/index.js';
import {
  exchangeLeftover,
  planExchange,
  planExchangeAttach,
  swapExchange,
  type TakebackLineState,
} from '../orders/takeback.js';
import { applicableAdvance, computePartialDelivery } from '../orders/totals.js';
import { orderDeliveredDraft } from './order-delivered.js';
import { orderExchangeAttachedDraft, orderExchangeSwapDraft } from './order-exchange.js';
import type { PostingAccount } from './supply-received.js';

/**
 * D-1070: an exchange made before M59 (the new pieces sent as an ordinary order B, the old pieces'
 * value taken off it as an order discount) attached to the order it exchanged. The attach journal
 * balances for any amount and has a worked example; and attached after B was delivered, the books
 * land where M59's own exchange would have left them: B's discount U as its advance, swapped at its
 * delivery.
 */

const TAKEBACK_ID = '8c3d4e5f-6071-4283-94a5-b6c7d8e9f0a2';
const ORDER_A = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7f1';
const ORDER_B = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7f2';
const COURIER_ID = '11111111-2222-3333-4444-555555555558';
const AT = new Date('2026-12-12T09:30:00Z');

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
const SUBTYPES = Object.values(A).map((entry) => entry.subtype);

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

const attached = (used: bigint): JournalDraft =>
  orderExchangeAttachedDraft({
    takebackId: TAKEBACK_ID,
    occurredAt: AT,
    customerAdvance: A.customerAdvance,
    salesRevenue: A.salesRevenue,
    creditUsedPoisha: poisha(used),
    branchId: null,
    memo: 'Order ELY-2612-00367 attached as the exchange of ELY-2612-00245',
  });

describe('orderExchangeAttachedDraft (D-1070)', () => {
  it('worked example: ELY-2612-00367 took Tk 1,497 off for three returned shirts', () => {
    const draft = attached(149_700n);
    validateJournalDraft(draft);
    expect(draft.idempotencyKey).toBe(`order_takeback:${TAKEBACK_ID}:attached`);
    expect(draft.businessDate).toBe('2026-12-12');
    expect(net([draft], 'customer_advance')).toBe(149_700n);
    expect(net([draft], 'sales_revenue')).toBe(-149_700n);
    expect(draft.lines).toHaveLength(2);
  });

  it('refuses nothing to post, a negative amount and the wrong accounts', () => {
    expect(() => attached(0n)).toThrow(/posts nothing/);
    expect(() => attached(-5n)).toThrow(/posts nothing/);
    expect(() =>
      orderExchangeAttachedDraft({
        takebackId: TAKEBACK_ID,
        occurredAt: AT,
        customerAdvance: A.salesDiscounts,
        salesRevenue: A.salesRevenue,
        creditUsedPoisha: poisha(100n),
        branchId: null,
        memo: null,
      }),
    ).toThrow();
  });

  it('balances for any amount', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 90_000_000_000n }), (used) => {
        const draft = attached(used);
        validateJournalDraft(draft);
        const debits = draft.lines.reduce((sum, line) => sum + BigInt(line.debitPoisha), 0n);
        const credits = draft.lines.reduce((sum, line) => sum + BigInt(line.creditPoisha), 0n);
        expect(debits).toBe(credits);
        expect(debits).toBe(used);
      }),
      { numRuns: 300 },
    );
  });
});

describe('an exchange made the old way, attached after delivery (D-1070)', () => {
  it('worked example: 00245 and 00367 net to the old shirts in transit and nothing owed', () => {
    // A: three shirts at Tk 499, Tk 100 delivery, cost Tk 300 each. Delivered in full.
    const lines: TakebackLineState[] = [0, 1, 2].map((index) => ({
      orderLineId: `00000000-0000-4000-8000-00000000002${index}`,
      skuId: `xl-${index}`,
      qty: 1,
      deliveredQty: 1,
      returnedQty: 0,
      unitPricePoisha: poisha(49_900n),
      lineDiscountPoisha: poisha(0n),
      dispatchUnitCostPoisha: poisha(30_000n),
    }));
    const aDelivered = deliveredDraft(ORDER_A, {
      net: 149_700n,
      delivery: 10_000n,
      applied: 0n,
      collected: 159_700n,
      cost: 90_000n,
    });
    // B the old way: the same shirts in L, Tk 1,497 off, the rider collecting the Tk 100 delivery.
    const bOld = deliveredDraft(ORDER_B, {
      net: 0n,
      delivery: 10_000n,
      applied: 0n,
      collected: 10_000n,
      cost: 90_000n,
    });
    const plan = planExchange({
      lines,
      requested: lines.map((line) => ({ orderLineId: line.orderLineId, qty: 1 })),
      orderDiscountPoisha: poisha(0n),
    });
    expect(plan.paidValuePoisha).toBe(149_700n);
    const attach = planExchangeAttach({
      creditPoisha: plan.paidValuePoisha,
      orderDiscountPoisha: poisha(149_700n),
    });
    expect(attach.creditUsedPoisha).toBe(149_700n);
    expect(attach.leftoverPoisha).toBe(0n);
    const swapped = swapExchange({
      lines,
      takeback: plan.lines,
      orderDiscountPoisha: poisha(0n),
      creditPoisha: plan.paidValuePoisha,
    });
    const books = [
      aDelivered,
      bOld,
      swapDraft(swapped.valuePoisha, swapped.creditPoisha, swapped.costPoisha),
      attached(attach.creditUsedPoisha),
    ];
    // Nothing owed, Tk 1,497 of sales still stands (now B's), the XL shirts with the rider.
    expect(net(books, 'customer_advance')).toBe(0n);
    expect(net(books, 'sales_revenue')).toBe(-149_700n);
    // Each delivery took its parcel's cost out of transit (the handovers that put it there are not
    // in this example); the swap puts the XL shirts back in transit, with the rider.
    expect(net(books, 'goods_in_transit')).toBe(-90_000n - 90_000n + 90_000n);
    // Only the L shirts the buyer kept are sold.
    expect(net(books, 'cogs')).toBe(90_000n);
    expect(net(books, 'delivery_charge_income')).toBe(-20_000n);
  });

  it('lands every account where an exchange opened the M59 way would, and owes exactly the leftover', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            qty: fc.integer({ min: 1, max: 3 }),
            unit: fc.bigInt({ min: 1n, max: 300_000n }),
            cost: fc.bigInt({ min: 0n, max: 300_000n }),
            back: fc.integer({ min: 0, max: 3 }),
          }),
          { minLength: 1, maxLength: 3 },
        ),
        fc.integer({ min: 0, max: 50 }),
        fc.bigInt({ min: 0n, max: 20_000n }),
        // B: its new pieces, its order discount, delivery, cost; and how much of the credit the
        // agent says its discount was (a share of the most it can be).
        fc.bigInt({ min: 1n, max: 900_000n }),
        fc.integer({ min: 0, max: 100 }),
        fc.bigInt({ min: 0n, max: 20_000n }),
        fc.bigInt({ min: 0n, max: 500_000n }),
        fc.integer({ min: 0, max: 100 }),
        (raw, aDiscountShare, deliveryA, itemsB, bDiscountShare, deliveryB, costB, usedShare) => {
          const lines: TakebackLineState[] = raw.map((entry, index) => ({
            orderLineId: `00000000-0000-4000-8000-00000000003${index}`,
            skuId: `sku-${index}`,
            qty: entry.qty,
            deliveredQty: entry.qty,
            returnedQty: 0,
            unitPricePoisha: poisha(entry.unit),
            lineDiscountPoisha: poisha(0n),
            dispatchUnitCostPoisha: poisha(entry.cost),
          }));
          const back = raw
            .map((entry, index) => ({
              orderLineId: lines[index]?.orderLineId ?? '',
              qty: Math.min(entry.back, entry.qty),
            }))
            .filter((entry) => entry.qty > 0);
          fc.pre(back.length > 0);
          const gross = lines.reduce(
            (sum, entry) => sum + BigInt(entry.unitPricePoisha) * BigInt(entry.qty),
            0n,
          );
          const aDiscount = poisha((gross * BigInt(aDiscountShare)) / 100n);
          const aTotals = computePartialDelivery({
            lines: lines.map((entry) => ({ ...entry })),
            orderDiscountPoisha: aDiscount,
            deliveryChargePoisha: poisha(deliveryA),
          });
          const aNet = BigInt(aTotals.deliveredNetItemsPoisha);
          const aCost = lines.reduce(
            (sum, entry) => sum + BigInt(entry.dispatchUnitCostPoisha) * BigInt(entry.qty),
            0n,
          );
          fc.pre(aNet + deliveryA > 0n || aCost > 0n);
          const aDelivered = deliveredDraft(ORDER_A, {
            net: aNet,
            delivery: deliveryA,
            applied: 0n,
            collected: aNet + deliveryA,
            cost: aCost,
          });

          let plan: ReturnType<typeof planExchange> | null;
          try {
            plan = planExchange({ lines, requested: back, orderDiscountPoisha: aDiscount });
          } catch {
            plan = null;
          }
          fc.pre(plan !== null);
          const credit = plan.paidValuePoisha;
          const bDiscount = (itemsB * BigInt(bDiscountShare)) / 100n;
          const most = credit < bDiscount ? credit : bDiscount;
          const attach = planExchangeAttach({
            creditPoisha: credit,
            orderDiscountPoisha: poisha(bDiscount),
            creditUsedPoisha: poisha((most * BigInt(usedShare)) / 100n),
          });
          const used = attach.creditUsedPoisha;
          const swapped = swapExchange({
            lines,
            takeback: back,
            orderDiscountPoisha: aDiscount,
            creditPoisha: credit,
          });
          fc.pre(swapped.valuePoisha > 0n || swapped.creditPoisha > 0n || swapped.costPoisha > 0n);
          const swapJournal = swapDraft(
            swapped.valuePoisha,
            swapped.creditPoisha,
            swapped.costPoisha,
          );

          // The old way: B delivered with its whole discount and no advance, then attached.
          const bOldNet = itemsB - bDiscount;
          fc.pre(bOldNet + deliveryB > 0n || costB > 0n);
          const bOld = deliveredDraft(ORDER_B, {
            net: bOldNet,
            delivery: deliveryB,
            applied: 0n,
            collected: bOldNet + deliveryB,
            cost: costB,
          });
          const oldWay = [aDelivered, bOld, swapJournal, ...(used > 0n ? [attached(used)] : [])];

          // M59's way: B carried U as its advance and the rest of the discount, swapped at delivery.
          const bNewNet = bOldNet + BigInt(used);
          const applied = applicableAdvance({
            netItemsPoisha: poisha(bNewNet),
            deliveryChargePoisha: poisha(deliveryB),
            creditPoisha: used,
          }).appliedPoisha;
          expect(applied).toBe(used);
          const bNew = deliveredDraft(ORDER_B, {
            net: bNewNet,
            delivery: deliveryB,
            applied: BigInt(applied),
            collected: bNewNet + deliveryB - BigInt(applied),
            cost: costB,
          });
          const m59Way = [aDelivered, swapJournal, bNew];

          // The rider collected the same; every account agrees; Customer advance is the leftover.
          expect(bNewNet + deliveryB - BigInt(applied)).toBe(bOldNet + deliveryB);
          for (const subtype of SUBTYPES) {
            expect(net(oldWay, subtype)).toBe(net(m59Way, subtype));
          }
          const leftover = exchangeLeftover({
            creditPoisha: credit,
            exchangeCreditPoisha: used,
            appliedPoisha: applied,
          }).leftoverPoisha;
          expect(leftover).toBe(attach.leftoverPoisha);
          expect(net(oldWay, 'customer_advance')).toBe(-BigInt(leftover));
          const all = oldWay.flatMap((draft) => draft.lines);
          const debits = all.reduce((sum, line) => sum + BigInt(line.debitPoisha), 0n);
          const credits = all.reduce((sum, line) => sum + BigInt(line.creditPoisha), 0n);
          expect(debits).toBe(credits);
        },
      ),
      { numRuns: 300 },
    );
  });
});

function deliveredDraft(
  orderId: string,
  input: {
    readonly net: bigint;
    readonly delivery: bigint;
    readonly applied: bigint;
    readonly collected: bigint;
    readonly cost: bigint;
  },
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
    advanceAppliedPoisha: poisha(input.applied),
    collectedPoisha: poisha(input.collected),
    costPoisha: poisha(input.cost),
    differenceReason: null,
    branchId: null,
    memo: null,
  });
}

function swapDraft(value: bigint, credit: bigint, cost: bigint): JournalDraft {
  return orderExchangeSwapDraft({
    takebackId: TAKEBACK_ID,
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
