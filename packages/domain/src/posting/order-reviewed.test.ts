import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { toIsoDate } from '../dates/index.js';
import {
  reverseDraft,
  validateJournalDraft,
  type JournalDraft,
  type JournalLineDraft,
} from '../ledger/index.js';
import { poisha, ZERO } from '../money/index.js';
import {
  reviewPlan,
  reviewTotals,
  type ReviewInput,
  type ReviewLineChoice,
  type ReviewOrderLine,
} from '../orders/outcome-review.js';
import { partialReturnAmounts } from '../orders/return-split.js';
import { computePartialDelivery } from '../orders/totals.js';
import { deliveryPostsNothing, orderDeliveredDraft } from './order-delivered.js';
import { orderPaidReturnDraft } from './order-paid-return.js';
import { orderPartialReturnDraft } from './order-partial-return.js';
import { orderReturnDraft } from './order-return.js';
import { orderReviewedDraft, reviewedPostsNothing } from './order-reviewed.js';
import type { PostingAccount } from './supply-received.js';

/**
 * M58's journals (D-1040, D-1041): each balances for random inputs, each has a worked example, and
 * the correction is proved against the books it corrects. An order booked on a courier's word
 * (every piece kept, at the courier's figure), with or without D-1028's take-back at the station,
 * then corrected by a review, leaves every account exactly where booking the review's truth in the
 * first place would have.
 */

const ORDER_ID = '7f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7f0';
const COURIER_ID = '11111111-2222-3333-4444-555555555557';
const AT = new Date('2026-11-18T06:00:00Z');

let nextAccount = 0;
const accountIds = new Map<string, string>();
function accountIdFor(subtype: string): string {
  const existing = accountIds.get(subtype);
  if (existing !== undefined) return existing;
  nextAccount += 1;
  const id = `cccccccc-0000-4000-8000-${String(nextAccount).padStart(12, '0')}`;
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
  otherPayable: account('other_payable'),
  otherReceivable: account('other_receivable'),
};
const SUBTYPES = [
  'courier_receivable',
  'sales_revenue',
  'delivery_charge_income',
  'cogs',
  'goods_in_transit',
  'inventory',
  'sales_discounts',
  'other_receivable',
] as const;

/** Debits less credits on one account, across drafts. */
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

function balanced(draft: JournalDraft): boolean {
  const debit = draft.lines.reduce((total, line) => total + BigInt(line.debitPoisha), 0n);
  const credit = draft.lines.reduce((total, line) => total + BigInt(line.creditPoisha), 0n);
  return debit === credit && debit > 0n;
}

let nextJournal = 0;
/** A draft as the ledger would hold it, so it can be reversed. */
function posted(draft: JournalDraft): {
  id: string;
  reversesJournalId: null;
  lines: readonly JournalLineDraft[];
} {
  nextJournal += 1;
  return {
    id: `dddddddd-0000-4000-8000-${String(nextJournal).padStart(12, '0')}`,
    reversesJournalId: null,
    lines: draft.lines,
  };
}
const reverse = (draft: JournalDraft) =>
  reverseDraft(posted(draft), { businessDate: toIsoDate('2026-11-18'), reason: 'Outcome review' });

const accounts = {
  courierReceivable: A.courierReceivable,
  courierId: COURIER_ID,
  salesRevenue: A.salesRevenue,
  deliveryIncome: A.deliveryIncome,
  cogs: A.cogs,
  goodsInTransit: A.goodsInTransit,
  customerAdvance: A.customerAdvance,
  salesDiscounts: A.salesDiscounts,
};

describe('a paid return (D-1040)', () => {
  it('books the charge the rider collected as delivery income owed by the courier', () => {
    const draft = orderPaidReturnDraft({
      orderId: ORDER_ID,
      occurredAt: AT,
      courierReceivable: A.courierReceivable,
      courierId: COURIER_ID,
      deliveryIncome: A.deliveryIncome,
      amountPoisha: poisha(8000),
      branchId: null,
      memo: 'ELY-2611-00088',
    });
    expect(() => validateJournalDraft(draft)).not.toThrow();
    expect(draft.idempotencyKey).toBe(`order:${ORDER_ID}:paid_return`);
    expect(draft.businessDate).toBe('2026-11-18');
    expect(net([draft], 'courier_receivable')).toBe(8000n);
    expect(net([draft], 'delivery_charge_income')).toBe(-8000n);
    expect(draft.lines[0]?.partyId).toBe(COURIER_ID);
  });

  it('refuses nothing paid', () => {
    expect(() =>
      orderPaidReturnDraft({
        orderId: ORDER_ID,
        occurredAt: AT,
        courierReceivable: A.courierReceivable,
        courierId: COURIER_ID,
        deliveryIncome: A.deliveryIncome,
        amountPoisha: ZERO,
        branchId: null,
        memo: null,
      }),
    ).toThrow(/posts nothing/);
  });

  it('property: balances for any positive charge', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000_000 }), (amount) => {
        const draft = orderPaidReturnDraft({
          orderId: ORDER_ID,
          occurredAt: AT,
          courierReceivable: A.courierReceivable,
          courierId: COURIER_ID,
          deliveryIncome: A.deliveryIncome,
          amountPoisha: poisha(amount),
          branchId: null,
          memo: null,
        });
        expect(balanced(draft)).toBe(true);
        expect(() => validateJournalDraft(draft)).not.toThrow();
      }),
    );
  });
});

describe('a review corrects an order booked on the courier’s word (D-1041)', () => {
  /**
   * ELY-2611-00088: one piece at ৳650, ৳80 delivery, dispatched at ৳370. Steadfast said
   * "partially delivered" with the full ৳730; the buyer gave the piece back and paid the ৳80.
   */
  it('worked example: a single piece booked as sold becomes a paid return', () => {
    const booked = orderDeliveredDraft({
      orderId: ORDER_ID,
      occurredAt: new Date('2026-11-10T09:55:21Z'),
      partial: true,
      ...accounts,
      netItemsPoisha: poisha(65000),
      deliveryChargePoisha: poisha(8000),
      advanceAppliedPoisha: ZERO,
      collectedPoisha: poisha(73000),
      costPoisha: poisha(37000),
      branchId: null,
      memo: null,
    });
    const reviewed = orderReviewedDraft({
      orderId: ORDER_ID,
      occurredAt: AT,
      revision: 1,
      ...accounts,
      inventory: A.inventory,
      otherReceivable: A.otherReceivable,
      delivery: null,
      paidReturnPoisha: poisha(8000),
      backCostPoisha: ZERO,
      missingCostPoisha: ZERO,
      branchId: null,
      memo: 'ELY-2611-00088',
    });
    expect(reviewed.idempotencyKey).toBe(`order:${ORDER_ID}:reviewed_1`);
    expect(() => validateJournalDraft(reviewed)).not.toThrow();
    const books = [booked, reverse(booked), reviewed];
    expect(net(books, 'courier_receivable')).toBe(8000n);
    expect(net(books, 'delivery_charge_income')).toBe(-8000n);
    expect(net(books, 'sales_revenue')).toBe(0n);
    expect(net(books, 'cogs')).toBe(0n);
    // The delivery's credit is undone: the handover's ৳370 debit stands again, so the piece is
    // in transit for the return station to receive.
    expect(net(books, 'goods_in_transit')).toBe(0n);
    const received = orderReturnDraft({
      orderId: ORDER_ID,
      occurredAt: AT,
      inventory: A.inventory,
      goodsInTransit: A.goodsInTransit,
      valuePoisha: poisha(37000),
      branchId: null,
      memo: null,
    });
    // With the handover's ৳370 debit, the receipt clears goods in transit.
    expect(net([...books, received], 'goods_in_transit')).toBe(-37000n);
    expect(net([...books, received], 'inventory')).toBe(37000n);
  });

  /**
   * Two pieces at ৳700 on "2 for ৳1,200" (৳200 off the order), ৳80 delivery. The buyer kept one,
   * so the offer is gone: the kept piece is ৳700 and the rider collected ৳780. The booked terms
   * give the kept piece ৳600, so ৳100 more than the terms is a credit to Sales discounts.
   */
  it('worked example: a lost bundle offer charges the kept piece its regular price', () => {
    const lines: ReviewOrderLine[] = [
      {
        skuId: 'a',
        qty: 1,
        unitPricePoisha: poisha(70000),
        lineDiscountPoisha: ZERO,
        deliveredQty: 0,
        returnedQty: 0,
      },
      {
        skuId: 'b',
        qty: 1,
        unitPricePoisha: poisha(70000),
        lineDiscountPoisha: ZERO,
        deliveredQty: 0,
        returnedQty: 0,
      },
    ];
    const input: ReviewInput = {
      kind: 'partial',
      orderStatus: 'shipped',
      outcome: 'took_some',
      lines,
      choices: [
        { skuId: 'a', keptQty: 1, priceSource: 'regular', unitPricePoisha: poisha(70000) },
        { skuId: 'b', keptQty: 0, priceSource: 'order', unitPricePoisha: poisha(70000) },
      ],
      orderDiscountPoisha: poisha(20000),
      deliveryChargePoisha: poisha(8000),
      deliveryPaidPoisha: poisha(8000),
      offerDiscountPoisha: ZERO,
      typedDiscountPoisha: ZERO,
      advancePaidPoisha: ZERO,
      returnReason: 'changed_mind',
      note: null,
    };
    const plan = reviewPlan(input);
    expect(plan.path).toBe('first');
    expect(plan.trigger).toBe('deliver_partially');
    expect(plan.totals.bookedNetPoisha).toBe(60000n);
    expect(plan.totals.goodsPoisha).toBe(70000n);
    expect(plan.totals.totalPaidPoisha).toBe(78000n);
    expect(plan.totals.goodsDifferencePoisha).toBe(-10000n);
    const draft = orderDeliveredDraft({
      orderId: ORDER_ID,
      occurredAt: AT,
      partial: true,
      ...accounts,
      netItemsPoisha: plan.totals.bookedNetPoisha,
      deliveryChargePoisha: plan.totals.deliveryPaidPoisha,
      advanceAppliedPoisha: plan.totals.advanceAppliedPoisha,
      collectedPoisha: plan.totals.totalPaidPoisha,
      costPoisha: poisha(40000),
      differenceReason: 'Outcome review; re-priced a',
      branchId: null,
      memo: null,
    });
    expect(net([draft], 'courier_receivable')).toBe(78000n);
    expect(net([draft], 'sales_revenue')).toBe(-60000n);
    expect(net([draft], 'delivery_charge_income')).toBe(-8000n);
    expect(net([draft], 'sales_discounts')).toBe(-10000n);
  });

  it('refuses a review that books nothing', () => {
    expect(
      reviewedPostsNothing({
        delivery: null,
        paidReturnPoisha: ZERO,
        backCostPoisha: ZERO,
        missingCostPoisha: ZERO,
      }),
    ).toBe(true);
    expect(() =>
      orderReviewedDraft({
        orderId: ORDER_ID,
        occurredAt: AT,
        revision: 1,
        ...accounts,
        inventory: A.inventory,
        otherReceivable: A.otherReceivable,
        delivery: null,
        paidReturnPoisha: ZERO,
        backCostPoisha: ZERO,
        missingCostPoisha: ZERO,
        branchId: null,
        memo: null,
      }),
    ).toThrow(/books nothing/);
  });
});

// --- the property --------------------------------------------------------------

interface Scenario {
  readonly lines: readonly (ReviewOrderLine & { readonly unitCost: number })[];
  readonly orderDiscount: number;
  readonly charge: number;
  readonly courierCollected: number;
  readonly choices: readonly ReviewLineChoice[];
  readonly offerShare: number;
  readonly typedShare: number;
  readonly deliveryPaid: number;
  /** Whether the parcel reached the station before the review (D-1028's take-back) or after. */
  readonly stationFirst: boolean;
}

const scenario: fc.Arbitrary<Scenario> = fc
  .array(
    fc.record({
      qty: fc.integer({ min: 1, max: 3 }),
      price: fc.integer({ min: 0, max: 300_000 }),
      discountShare: fc.integer({ min: 0, max: 50 }),
      unitCost: fc.integer({ min: 0, max: 200_000 }),
      keptQty: fc.integer({ min: 0, max: 3 }),
      typed: fc.option(fc.integer({ min: 0, max: 400_000 }), { nil: null }),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .chain((raw) =>
    fc.record({
      raw: fc.constant(raw),
      orderDiscountShare: fc.integer({ min: 0, max: 40 }),
      charge: fc.integer({ min: 0, max: 15_000 }),
      courierCollected: fc.integer({ min: 0, max: 1_500_000 }),
      offerShare: fc.integer({ min: 0, max: 30 }),
      typedShare: fc.integer({ min: 0, max: 30 }),
      deliveryPaid: fc.integer({ min: 0, max: 20_000 }),
      stationFirst: fc.boolean(),
    }),
  )
  .map((value) => {
    const lines = value.raw.map((line, index) => {
      const gross = line.price * line.qty;
      return {
        skuId: `sku-${String(index)}`,
        qty: line.qty,
        unitPricePoisha: poisha(line.price),
        lineDiscountPoisha: poisha(Math.floor((gross * line.discountShare) / 100)),
        deliveredQty: 0,
        returnedQty: 0,
        unitCost: line.unitCost,
      };
    });
    const netLines = lines.reduce(
      (total, line) =>
        total + Number(line.unitPricePoisha) * line.qty - Number(line.lineDiscountPoisha),
      0,
    );
    const choices = value.raw.map((line, index) => ({
      skuId: `sku-${String(index)}`,
      keptQty: Math.min(line.keptQty, line.qty),
      priceSource: line.typed === null ? ('order' as const) : ('typed' as const),
      unitPricePoisha: poisha(line.typed ?? line.price),
    }));
    return {
      lines,
      orderDiscount: Math.floor((netLines * value.orderDiscountShare) / 100),
      charge: value.charge,
      courierCollected: value.courierCollected,
      choices,
      offerShare: value.offerShare,
      typedShare: value.typedShare,
      deliveryPaid: value.deliveryPaid,
      stationFirst: value.stationFirst,
    };
  });

function reviewOf(s: Scenario, orderStatus: ReviewInput['orderStatus']): ReviewInput | null {
  const kept = s.choices.reduce((total, choice) => total + choice.keptQty, 0);
  const ordered = s.lines.reduce((total, line) => total + line.qty, 0);
  const outcome =
    kept === ordered
      ? 'took_all'
      : kept > 0
        ? 'took_some'
        : s.deliveryPaid > 0
          ? 'paid_return'
          : 'returned';
  // Price the kept pieces once to size the discounts within them.
  const base: ReviewInput = {
    kind: 'partial',
    orderStatus,
    outcome,
    lines: s.lines.map((line) => ({
      ...line,
      deliveredQty:
        orderStatus === 'returned'
          ? (s.choices.find((c) => c.skuId === line.skuId)?.keptQty ?? 0)
          : orderStatus === 'shipped'
            ? 0
            : line.qty,
      returnedQty:
        orderStatus === 'returned'
          ? line.qty - (s.choices.find((c) => c.skuId === line.skuId)?.keptQty ?? 0)
          : 0,
    })),
    choices: s.choices,
    orderDiscountPoisha: poisha(s.orderDiscount),
    deliveryChargePoisha: poisha(s.charge),
    deliveryPaidPoisha: poisha(s.deliveryPaid),
    offerDiscountPoisha: ZERO,
    typedDiscountPoisha: ZERO,
    advancePaidPoisha: ZERO,
    returnReason: 'changed_mind',
    note: 'property',
  };
  const priced = reviewTotals(base).pricedPoisha;
  return {
    ...base,
    offerDiscountPoisha: poisha(Math.floor((Number(priced) * s.offerShare) / 100)),
    typedDiscountPoisha: poisha(Math.floor((Number(priced) * s.typedShare) / 100)),
  };
}

const costOf = (s: Scenario, pick: (line: Scenario['lines'][number], kept: number) => number) =>
  poisha(
    s.lines.reduce((total, line) => {
      const kept = s.choices.find((choice) => choice.skuId === line.skuId)?.keptQty ?? 0;
      return total + pick(line, kept) * line.unitCost;
    }, 0),
  );

/** The review's own delivery, or its paid return, as the first booking. */
function truthBooking(s: Scenario, input: ReviewInput): JournalDraft[] {
  const plan = reviewPlan(input);
  const totals = plan.totals;
  if (plan.booking === 'delivery') {
    const delivery = {
      netItemsPoisha: totals.bookedNetPoisha,
      deliveryChargePoisha: totals.deliveryPaidPoisha,
      advanceAppliedPoisha: totals.advanceAppliedPoisha,
      collectedPoisha: totals.totalPaidPoisha,
      costPoisha: costOf(s, (_line, kept) => kept),
    };
    if (deliveryPostsNothing(delivery)) return [];
    return [
      orderDeliveredDraft({
        orderId: ORDER_ID,
        occurredAt: AT,
        partial: true,
        ...accounts,
        ...delivery,
        differenceReason: 'review',
        branchId: null,
        memo: null,
      }),
    ];
  }
  if (plan.booking === 'paid_return') {
    return [
      orderPaidReturnDraft({
        orderId: ORDER_ID,
        occurredAt: AT,
        courierReceivable: A.courierReceivable,
        courierId: COURIER_ID,
        deliveryIncome: A.deliveryIncome,
        amountPoisha: totals.deliveryPaidPoisha,
        branchId: null,
        memo: null,
      }),
    ];
  }
  return [];
}

/** The not-kept pieces received from transit at the station. */
function stationFromTransit(s: Scenario): JournalDraft[] {
  const value = costOf(s, (line, kept) => line.qty - kept);
  if (value <= 0n) return [];
  return [
    orderReturnDraft({
      orderId: ORDER_ID,
      occurredAt: AT,
      inventory: A.inventory,
      goodsInTransit: A.goodsInTransit,
      valuePoisha: value,
      branchId: null,
      memo: null,
    }),
  ];
}

describe('property: the courier’s word, corrected, lands where the truth does (D-1041)', () => {
  it('every account agrees, with the station before or after the review', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        const first = reviewOf(s, 'shipped');
        if (first === null) return;
        let truth: JournalDraft[];
        try {
          truth = [...truthBooking(s, first), ...stationFromTransit(s)];
        } catch {
          // The review itself refused (discounts above the goods): nothing to compare.
          return;
        }

        // The courier's word: every piece kept, at the courier's figure, with the order's charge.
        const allNet = computePartialDelivery({
          lines: s.lines.map((line) => ({ ...line, deliveredQty: line.qty })),
          orderDiscountPoisha: poisha(s.orderDiscount),
        }).deliveredNetItemsPoisha;
        const courierDelivery = {
          netItemsPoisha: allNet,
          deliveryChargePoisha: poisha(s.charge),
          advanceAppliedPoisha: ZERO,
          collectedPoisha: poisha(s.courierCollected),
          costPoisha: costOf(s, (line) => line.qty),
        };
        const booked: JournalDraft[] = deliveryPostsNothing(courierDelivery)
          ? []
          : [
              orderDeliveredDraft({
                orderId: ORDER_ID,
                occurredAt: AT,
                partial: true,
                ...accounts,
                ...courierDelivery,
                differenceReason: 'courier',
                branchId: null,
                memo: null,
              }),
            ];

        const notKeptCost = costOf(s, (line, kept) => line.qty - kept);
        const corrected: JournalDraft[] = [...booked];
        let backCost = ZERO;
        if (s.stationFirst) {
          // D-1028: the pieces not kept come back and their sale is taken back.
          const amounts = partialReturnAmounts({
            lines: s.lines.map((line) => ({
              skuId: line.skuId,
              qty: line.qty,
              unitPricePoisha: line.unitPricePoisha,
              lineDiscountPoisha: line.lineDiscountPoisha,
              deliveredBefore: line.qty,
              deliveredAfter: s.choices.find((c) => c.skuId === line.skuId)?.keptQty ?? 0,
            })),
            orderDiscountPoisha: poisha(s.orderDiscount),
            deliveryChargePoisha: poisha(s.charge),
            advancePoisha: ZERO,
          });
          const before = amounts.netBeforePoisha;
          const after = amounts.netAfterPoisha;
          if (before !== after || notKeptCost > 0n) {
            const takeBack = orderPartialReturnDraft({
              orderId: ORDER_ID,
              occurredAt: AT,
              salesRevenue: A.salesRevenue,
              salesDiscounts: A.salesDiscounts,
              inventory: A.inventory,
              cogs: A.cogs,
              otherPayable: A.otherPayable,
              netBeforePoisha: before,
              netAfterPoisha: after,
              advanceReleasedPoisha: ZERO,
              costPoisha: notKeptCost,
              branchId: null,
              memo: null,
            });
            corrected.push(takeBack, reverse(takeBack));
            backCost = notKeptCost;
          }
        }
        for (const draft of booked) corrected.push(reverse(draft));

        const review = reviewOf(s, s.stationFirst ? 'returned' : 'partially_delivered');
        if (review === null) return;
        const plan = reviewPlan(review);
        const totals = plan.totals;
        const reviewedInput = {
          orderId: ORDER_ID,
          occurredAt: AT,
          revision: 1,
          ...accounts,
          inventory: A.inventory,
          otherReceivable: A.otherReceivable,
          delivery:
            plan.booking === 'delivery'
              ? {
                  netItemsPoisha: totals.bookedNetPoisha,
                  deliveryChargePoisha: totals.deliveryPaidPoisha,
                  advanceAppliedPoisha: totals.advanceAppliedPoisha,
                  collectedPoisha: totals.totalPaidPoisha,
                  costPoisha: costOf(s, (_line, kept) => kept),
                  differenceReason: 'review',
                }
              : null,
          paidReturnPoisha: plan.booking === 'paid_return' ? totals.deliveryPaidPoisha : ZERO,
          backCostPoisha: backCost,
          missingCostPoisha: ZERO,
          branchId: null,
          memo: null,
        };
        if (!reviewedPostsNothing(reviewedInput)) {
          const draft = orderReviewedDraft(reviewedInput);
          expect(balanced(draft)).toBe(true);
          expect(() => validateJournalDraft(draft)).not.toThrow();
          corrected.push(draft);
        }
        // Reviewed first: the pieces not kept come home from transit afterwards.
        if (!s.stationFirst) corrected.push(...stationFromTransit(s));

        for (const subtype of SUBTYPES) {
          expect(net(corrected, subtype), subtype).toBe(net(truth, subtype));
        }
        // And the courier owes what the buyer paid.
        expect(net(corrected, 'courier_receivable')).toBe(BigInt(totals.totalPaidPoisha));
      }),
      { numRuns: 400 },
    );
  });

  it('property: every review booking balances and never collects below zero', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        const input = reviewOf(s, 'shipped');
        if (input === null) return;
        let plan;
        try {
          plan = reviewPlan(input);
        } catch {
          return;
        }
        expect(plan.totals.totalPaidPoisha >= 0n).toBe(true);
        for (const draft of truthBooking(s, input)) expect(balanced(draft)).toBe(true);
      }),
    );
  });
});
