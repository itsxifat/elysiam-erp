import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { validateJournalDraft, type JournalDraft } from '../ledger/index.js';
import { poisha } from '../money/index.js';
import {
  exchangeLeftover,
  planExchange,
  swapExchange,
  type TakebackLineState,
} from '../orders/takeback.js';
import { applicableAdvance, computePartialDelivery } from '../orders/totals.js';
import { orderDeliveredDraft } from './order-delivered.js';
import { orderExchangeReceivedDraft, orderExchangeSwapDraft } from './order-exchange.js';
import type { PostingAccount } from './supply-received.js';

/**
 * M59's courier exchange (D-1056): the swap on the exchange parcel's delivery and the old pieces'
 * receipt at the station. Each balances for random inputs and has a worked example; the whole
 * exchange (A delivered, the swap, B delivered, the receipt) is proved against the books it
 * changes: Customer advance holds only the leftover, the old pieces' cost ends on a shelf or in a
 * courier claim, and the trial balance stays at zero.
 */

const TAKEBACK_ID = '8c3d4e5f-6071-4283-94a5-b6c7d8e9f0a1';
const ORDER_A = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7fa';
const ORDER_B = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7fb';
const COURIER_ID = '11111111-2222-3333-4444-555555555557';
const AT = new Date('2026-12-07T19:30:00Z');

let nextAccount = 0;
const accountIds = new Map<string, string>();
function accountIdFor(subtype: string): string {
  const existing = accountIds.get(subtype);
  if (existing !== undefined) return existing;
  nextAccount += 1;
  const id = `dddddddd-0000-4000-8000-${String(nextAccount).padStart(12, '0')}`;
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
  inventory: account('inventory'),
  customerAdvance: account('customer_advance'),
  salesDiscounts: account('sales_discounts'),
  otherReceivable: account('other_receivable'),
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

function totals(draft: JournalDraft): { debits: bigint; credits: bigint } {
  return {
    debits: draft.lines.reduce((sum, line) => sum + BigInt(line.debitPoisha), 0n),
    credits: draft.lines.reduce((sum, line) => sum + BigInt(line.creditPoisha), 0n),
  };
}

const swap = (input: { value: bigint; credit: bigint; cost: bigint }): JournalDraft =>
  orderExchangeSwapDraft({
    takebackId: TAKEBACK_ID,
    occurredAt: AT,
    salesRevenue: A.salesRevenue,
    salesDiscounts: A.salesDiscounts,
    customerAdvance: A.customerAdvance,
    goodsInTransit: A.goodsInTransit,
    cogs: A.cogs,
    valuePoisha: poisha(input.value),
    creditPoisha: poisha(input.credit),
    costPoisha: poisha(input.cost),
    branchId: null,
    memo: 'Order ELY-2612-00042 exchange',
  });

const received = (input: { got: bigint; missing: bigint }): JournalDraft =>
  orderExchangeReceivedDraft({
    takebackId: TAKEBACK_ID,
    occurredAt: AT,
    inventory: A.inventory,
    goodsInTransit: A.goodsInTransit,
    otherReceivable: A.otherReceivable,
    receivedCostPoisha: poisha(input.got),
    missingCostPoisha: poisha(input.missing),
    branchId: null,
    memo: 'Order ELY-2612-00042 exchange: old pieces back',
    claimMemo: 'Courier claim: 1 × KUR-M',
  });

describe('orderExchangeSwapDraft (D-1056)', () => {
  it('worked example: a Tk 1,100 shirt swapped for Tk 1,100 of credit, cost Tk 800', () => {
    const draft = swap({ value: 110_000n, credit: 110_000n, cost: 80_000n });
    validateJournalDraft(draft);
    expect(draft.idempotencyKey).toBe(`order_takeback:${TAKEBACK_ID}:swapped`);
    expect(net([draft], 'sales_revenue')).toBe(110_000n);
    expect(net([draft], 'customer_advance')).toBe(-110_000n);
    // With the rider, not on a shelf: the receipt moves it to Inventory.
    expect(net([draft], 'goods_in_transit')).toBe(80_000n);
    expect(net([draft], 'cogs')).toBe(-80_000n);
    expect(net([draft], 'inventory')).toBe(0n);
    expect(draft.lines.some((line) => line.accountId === accountIdFor('sales_discounts'))).toBe(
      false,
    );
  });

  it('worked example: Tk 100 of a short collection stays the buyer’s loss, Tk 1,000 credit', () => {
    const draft = swap({ value: 110_000n, credit: 100_000n, cost: 80_000n });
    validateJournalDraft(draft);
    expect(net([draft], 'sales_discounts')).toBe(-10_000n);
    expect(net([draft], 'customer_advance')).toBe(-100_000n);
  });

  it('worked example: an over-collection is given back with the credit', () => {
    const draft = swap({ value: 110_000n, credit: 115_000n, cost: 0n });
    validateJournalDraft(draft);
    expect(net([draft], 'sales_discounts')).toBe(5_000n);
    expect(net([draft], 'customer_advance')).toBe(-115_000n);
    expect(net([draft], 'cogs')).toBe(0n);
  });

  it('refuses negative amounts, a journal of nothing, a wrong account and a missing discounts account', () => {
    expect(() => swap({ value: -1n, credit: 0n, cost: 0n })).toThrow(/negative/);
    expect(() => swap({ value: 0n, credit: 0n, cost: 0n })).toThrow(/posts nothing/);
    expect(() =>
      orderExchangeSwapDraft({
        takebackId: TAKEBACK_ID,
        occurredAt: AT,
        salesRevenue: A.salesRevenue,
        customerAdvance: A.customerAdvance,
        goodsInTransit: A.goodsInTransit,
        cogs: A.cogs,
        valuePoisha: poisha(10_000n),
        creditPoisha: poisha(9_000n),
        costPoisha: poisha(0n),
        branchId: null,
        memo: null,
      }),
    ).toThrow(/Sales discounts/);
    expect(() =>
      orderExchangeSwapDraft({
        takebackId: TAKEBACK_ID,
        occurredAt: AT,
        salesRevenue: A.salesRevenue,
        customerAdvance: A.customerAdvance,
        goodsInTransit: A.inventory,
        cogs: A.cogs,
        valuePoisha: poisha(10_000n),
        creditPoisha: poisha(10_000n),
        costPoisha: poisha(1n),
        branchId: null,
        memo: null,
      }),
    ).toThrow();
  });

  it('balances for any amounts', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 50_000_000n }),
        fc.bigInt({ min: 0n, max: 50_000_000n }),
        fc.bigInt({ min: 0n, max: 50_000_000n }),
        (value, credit, cost) => {
          fc.pre(value + credit + cost > 0n);
          const draft = swap({ value, credit, cost });
          validateJournalDraft(draft);
          const { debits, credits } = totals(draft);
          expect(debits).toBe(credits);
          expect(net([draft], 'customer_advance')).toBe(-credit);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('orderExchangeReceivedDraft (D-1056)', () => {
  it('worked example: the shirt back on the shelf at Tk 800', () => {
    const draft = received({ got: 80_000n, missing: 0n });
    validateJournalDraft(draft);
    expect(draft.idempotencyKey).toBe(`order_takeback:${TAKEBACK_ID}:received`);
    expect(net([draft], 'inventory')).toBe(80_000n);
    expect(net([draft], 'goods_in_transit')).toBe(-80_000n);
    expect(net([draft], 'other_receivable')).toBe(0n);
  });

  it('worked example: one of two Tk 400 pieces missing is a claim on the courier', () => {
    const draft = received({ got: 40_000n, missing: 40_000n });
    validateJournalDraft(draft);
    expect(net([draft], 'inventory')).toBe(40_000n);
    expect(net([draft], 'other_receivable')).toBe(40_000n);
    expect(net([draft], 'goods_in_transit')).toBe(-80_000n);
    const claim = draft.lines.find((line) => line.accountId === accountIdFor('other_receivable'));
    expect(claim?.memo).toBe('Courier claim: 1 × KUR-M');
  });

  it('refuses nothing, a negative amount and a missing piece with no claim account', () => {
    expect(() => received({ got: 0n, missing: 0n })).toThrow(/no cost/);
    expect(() => received({ got: -1n, missing: 1n })).toThrow(/negative/);
    expect(() =>
      orderExchangeReceivedDraft({
        takebackId: TAKEBACK_ID,
        occurredAt: AT,
        inventory: A.inventory,
        goodsInTransit: A.goodsInTransit,
        receivedCostPoisha: poisha(0n),
        missingCostPoisha: poisha(5n),
        branchId: null,
        memo: null,
        claimMemo: null,
      }),
    ).toThrow(/Other receivables/);
  });

  it('balances for any amounts, and empties Goods in transit of exactly what the swap put there', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 50_000_000n }),
        fc.bigInt({ min: 0n, max: 50_000_000n }),
        (got, missing) => {
          fc.pre(got + missing > 0n);
          const draft = received({ got, missing });
          validateJournalDraft(draft);
          const { debits, credits } = totals(draft);
          expect(debits).toBe(credits);
          expect(net([draft], 'goods_in_transit')).toBe(-(got + missing));
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('a whole courier exchange against the books (D-1056)', () => {
  it('leaves only the leftover in Customer advance, the old pieces on a shelf or claimed, and balances', () => {
    const line = fc.record({
      qty: fc.integer({ min: 1, max: 3 }),
      unit: fc.bigInt({ min: 1n, max: 300_000n }),
      cost: fc.bigInt({ min: 0n, max: 300_000n }),
      backShare: fc.integer({ min: 0, max: 100 }),
      missingShare: fc.integer({ min: 0, max: 100 }),
    });
    fc.assert(
      fc.property(
        fc.array(line, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 50 }),
        fc.bigInt({ min: 0n, max: 20_000n }),
        fc.integer({ min: 0, max: 100 }),
        // B: its new pieces' value, charge, cost, and how much of B was delivered.
        fc.bigInt({ min: 1n, max: 900_000n }),
        fc.bigInt({ min: 0n, max: 20_000n }),
        fc.bigInt({ min: 0n, max: 500_000n }),
        fc.integer({ min: 1, max: 100 }),
        (raw, orderDiscountShare, deliveryA, shortShare, newItems, deliveryB, costB, bShare) => {
          const lines: TakebackLineState[] = raw.map((entry, index) => ({
            orderLineId: `00000000-0000-4000-8000-00000000001${index}`,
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
              qty: Math.max(1, Math.floor((entry.qty * entry.backShare) / 100)),
            }))
            .filter((_entry, index) => (raw[index]?.backShare ?? 0) > 0);
          fc.pre(back.length > 0);
          const gross = lines.reduce(
            (sum, entry) => sum + BigInt(entry.unitPricePoisha) * BigInt(entry.qty),
            0n,
          );
          const orderDiscount = poisha((gross * BigInt(orderDiscountShare)) / 100n);

          // A delivered in full, its rider collecting part of the COD short.
          const aTotals = computePartialDelivery({
            lines: lines.map((entry) => ({ ...entry })),
            orderDiscountPoisha: orderDiscount,
            deliveryChargePoisha: poisha(deliveryA),
          });
          const aCost = lines.reduce(
            (sum, entry) => sum + BigInt(entry.dispatchUnitCostPoisha) * BigInt(entry.qty),
            0n,
          );
          const aDue = BigInt(aTotals.deliveredNetItemsPoisha) + deliveryA;
          const short = (aDue * BigInt(shortShare)) / 200n;
          fc.pre(aDue > 0n || aCost > 0n);
          const aDelivered = orderDeliveredDraft({
            orderId: ORDER_A,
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
            netItemsPoisha: aTotals.deliveredNetItemsPoisha,
            deliveryChargePoisha: poisha(deliveryA),
            advanceAppliedPoisha: poisha(0n),
            collectedPoisha: poisha(aDue - short),
            costPoisha: poisha(aCost),
            differenceReason: 'haggled',
            branchId: null,
            memo: null,
          });

          // The exchange opens: its credit is fixed now, and B is priced with it.
          let plan: ReturnType<typeof planExchange> | null;
          try {
            plan = planExchange({
              lines,
              requested: back,
              orderDiscountPoisha: orderDiscount,
              collectionDifferencePoisha: poisha(net([aDelivered], 'sales_discounts')),
            });
          } catch {
            plan = null;
          }
          fc.pre(plan !== null);
          const credit = plan.paidValuePoisha;
          const bCredit = applicableAdvance({
            netItemsPoisha: poisha(newItems),
            deliveryChargePoisha: poisha(deliveryB),
            creditPoisha: credit,
          }).appliedPoisha;

          // B delivered (in part, maybe): the swap first, then B's own journal.
          const swapped = swapExchange({
            lines,
            takeback: back,
            orderDiscountPoisha: orderDiscount,
            creditPoisha: credit,
          });
          fc.pre(swapped.valuePoisha > 0n || swapped.creditPoisha > 0n || swapped.costPoisha > 0n);
          const swapJournal = swap({
            value: swapped.valuePoisha,
            credit: swapped.creditPoisha,
            cost: swapped.costPoisha,
          });
          const bNet = (newItems * BigInt(bShare)) / 100n;
          const bApplied = applicableAdvance({
            netItemsPoisha: poisha(bNet),
            deliveryChargePoisha: poisha(deliveryB),
            creditPoisha: bCredit,
          }).appliedPoisha;
          const bDue = bNet + deliveryB - BigInt(bApplied);
          const bCostDelivered = (costB * BigInt(bShare)) / 100n;
          fc.pre(bNet + deliveryB > 0n || bCostDelivered > 0n);
          const bDelivered = orderDeliveredDraft({
            orderId: ORDER_B,
            occurredAt: AT,
            partial: bShare < 100,
            courierReceivable: A.courierReceivable,
            courierId: COURIER_ID,
            salesRevenue: A.salesRevenue,
            deliveryIncome: A.deliveryIncome,
            cogs: A.cogs,
            goodsInTransit: A.goodsInTransit,
            customerAdvance: A.customerAdvance,
            salesDiscounts: A.salesDiscounts,
            netItemsPoisha: poisha(bNet),
            deliveryChargePoisha: poisha(deliveryB),
            advanceAppliedPoisha: bApplied,
            collectedPoisha: poisha(bDue),
            costPoisha: poisha(bCostDelivered),
            differenceReason: null,
            branchId: null,
            memo: null,
          });
          const leftover = exchangeLeftover({
            creditPoisha: credit,
            exchangeCreditPoisha: bCredit,
            appliedPoisha: bApplied,
          }).leftoverPoisha;

          // The bag at the station: some old pieces missing.
          let missingCost = 0n;
          for (const [index, entry] of back.entries()) {
            const share = raw[lines.findIndex((l) => l.orderLineId === entry.orderLineId)];
            const gone = Math.floor((entry.qty * (share?.missingShare ?? 0)) / 100);
            missingCost +=
              BigInt(gone) *
              BigInt(
                lines.find((l) => l.orderLineId === back[index]?.orderLineId)
                  ?.dispatchUnitCostPoisha ?? 0n,
              );
          }
          const gotCost = BigInt(swapped.costPoisha) - missingCost;
          const books = [aDelivered, swapJournal, bDelivered];
          if (swapped.costPoisha > 0n) {
            const receipt = received({ got: gotCost, missing: missingCost });
            validateJournalDraft(receipt);
            books.push(receipt);
          }
          for (const draft of books) {
            const { debits, credits } = totals(draft);
            expect(debits).toBe(credits);
          }

          // Customer advance: only what B's delivery left of the credit, the buyer's balance.
          expect(net(books, 'customer_advance')).toBe(-BigInt(leftover));
          expect(leftover).toBeGreaterThanOrEqual(0n);
          // The old pieces' cost: on a shelf or claimed, out of COGS and out of transit.
          expect(net(books, 'inventory')).toBe(gotCost);
          expect(net(books, 'other_receivable')).toBe(missingCost);
          expect(net(books, 'cogs')).toBe(aCost - BigInt(swapped.costPoisha) + bCostDelivered);
          expect(net(books, 'goods_in_transit')).toBe(-(aCost + bCostDelivered));
          // Sales: A's kept pieces and B's delivered ones.
          expect(net(books, 'sales_revenue')).toBe(
            -(BigInt(aTotals.deliveredNetItemsPoisha) - BigInt(swapped.valuePoisha)) - bNet,
          );
          // A's short collection: what the old pieces' credit did not give back stays a discount.
          expect(net(books, 'sales_discounts')).toBe(short - BigInt(swapped.collectionSharePoisha));
        },
      ),
      { numRuns: 200 },
    );
  });
});
