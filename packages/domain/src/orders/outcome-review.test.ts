import { describe, expect, it } from 'vitest';

import { poisha, ZERO } from '../money/index.js';
import { orderStatsContribution } from './buyers.js';
import {
  reachedAfterReview,
  reviewDifferenceReason,
  statsChange,
  reviewPlan,
  reviewTotals,
  type ReviewInput,
  type ReviewOrderLine,
} from './outcome-review.js';
import { OrderError } from './state.js';

/** M58: what a review may say about an order, what it comes to, and what saving it does. */

const line = (skuId: string, qty: number, price: number, discount = 0): ReviewOrderLine => ({
  skuId,
  qty,
  unitPricePoisha: poisha(price),
  lineDiscountPoisha: poisha(discount),
  deliveredQty: 0,
  returnedQty: 0,
});

/** Two pieces of A at ৳500 (৳100 off the line), one of B at ৳800, ৳80 delivery, ৳100 off the order. */
function review(overrides: Partial<ReviewInput> = {}): ReviewInput {
  return {
    kind: 'partial',
    orderStatus: 'shipped',
    outcome: 'took_all',
    lines: [line('a', 2, 50000, 10000), line('b', 1, 80000)],
    choices: [
      { skuId: 'a', keptQty: 2, priceSource: 'order', unitPricePoisha: poisha(50000) },
      { skuId: 'b', keptQty: 1, priceSource: 'order', unitPricePoisha: poisha(80000) },
    ],
    orderDiscountPoisha: poisha(10000),
    deliveryChargePoisha: poisha(8000),
    deliveryPaidPoisha: poisha(8000),
    offerDiscountPoisha: ZERO,
    typedDiscountPoisha: ZERO,
    advancePaidPoisha: ZERO,
    returnReason: null,
    note: null,
    ...overrides,
  };
}

const refused = (input: ReviewInput, pattern: RegExp) => {
  expect(() => reviewTotals(input)).toThrow(OrderError);
  expect(() => reviewTotals(input)).toThrow(pattern);
};

describe('what a review may say (M58)', () => {
  it('took everything at the order’s terms books the order as it stands', () => {
    // Items 1,000 + 800 − 100 (line) = 1,700, less 100 off the order = 1,600; with the charge, 1,680.
    const totals = reviewTotals(review());
    expect(totals.bookedNetPoisha).toBe(160000n);
    expect(totals.pricedPoisha).toBe(160000n);
    expect(totals.goodsPoisha).toBe(160000n);
    expect(totals.totalPaidPoisha).toBe(168000n);
    expect(totals.goodsDifferencePoisha).toBe(0n);
  });

  it('took some: the kept pieces carry their line discount’s share at the order’s price', () => {
    const totals = reviewTotals(
      review({
        outcome: 'took_some',
        choices: [{ skuId: 'a', keptQty: 1, priceSource: 'order', unitPricePoisha: poisha(50000) }],
        returnReason: 'size_issue',
      }),
    );
    // One A: 500 − 50 (half the line's 100) − 26.47 (its share of the order discount).
    expect(totals.pricedPoisha).toBe(42353n);
    expect(totals.keptUnits).toBe(1);
    expect(totals.totalPaidPoisha).toBe(50353n);
  });

  it('replaces the original order discount when a new offer applies', () => {
    const totals = reviewTotals(review({ offerDiscountPoisha: poisha(15000) }));
    expect(totals.pricedPoisha).toBe(170000n);
    expect(totals.goodsPoisha).toBe(155000n);
  });

  it('a re-priced line drops its old discount: the typed price is what each piece cost', () => {
    const totals = reviewTotals(
      review({
        outcome: 'took_some',
        choices: [{ skuId: 'a', keptQty: 2, priceSource: 'typed', unitPricePoisha: poisha(55000) }],
        returnReason: 'other',
      }),
    );
    expect(totals.pricedPoisha).toBe(110000n);
  });

  it('a paid return collects the charge paid and nothing else', () => {
    const plan = reviewPlan(
      review({
        outcome: 'paid_return',
        choices: [],
        deliveryPaidPoisha: poisha(5000),
        returnReason: 'changed_mind',
      }),
    );
    expect(plan.trigger).toBe('start_paid_return');
    expect(plan.booking).toBe('paid_return');
    expect(plan.totals.totalPaidPoisha).toBe(5000n);
    expect(plan.totals.bookedNetPoisha).toBe(0n);
  });

  it('refuses counts and outcomes that disagree', () => {
    refused(
      review({
        outcome: 'took_all',
        choices: [{ skuId: 'a', keptQty: 1, priceSource: 'order', unitPricePoisha: poisha(50000) }],
      }),
      /every piece is kept/,
    );
    refused(review({ outcome: 'took_some', returnReason: 'other' }), /at least one given back/);
    refused(
      review({
        outcome: 'paid_return',
        choices: [],
        deliveryPaidPoisha: ZERO,
        returnReason: 'other',
      }),
      /what the buyer paid for delivery/,
    );
    refused(
      review({
        outcome: 'returned',
        choices: [],
        deliveryPaidPoisha: poisha(8000),
        returnReason: 'other',
      }),
      /no delivery charge/,
    );
    refused(
      review({
        choices: [{ skuId: 'a', keptQty: 3, priceSource: 'order', unitPricePoisha: poisha(50000) }],
      }),
      /than were sent/,
    );
    refused(
      review({
        choices: [{ skuId: 'zz', keptQty: 1, priceSource: 'order', unitPricePoisha: poisha(1) }],
      }),
      /not on this order/,
    );
  });

  it('a return report can be corrected when the buyer actually kept the items', () => {
    expect(reviewPlan(review({ kind: 'return', orderStatus: 'return_in_transit' })).trigger).toBe(
      'review_deliver',
    );
    expect(
      reviewPlan(
        review({
          kind: 'return',
          outcome: 'returned',
          choices: [],
          deliveryPaidPoisha: ZERO,
          returnReason: 'refused',
        }),
      ).trigger,
    ).toBe('start_return');
  });

  it('books a paid return first when the courier already started the return', () => {
    const plan = reviewPlan(
      review({
        kind: 'return',
        orderStatus: 'return_in_transit',
        unbookedReturn: true,
        outcome: 'paid_return',
        choices: [],
        returnReason: 'other',
        advancePaidPoisha: poisha(10000),
      }),
    );
    expect(plan).toMatchObject({
      path: 'first',
      toStatus: 'return_in_transit',
      trigger: null,
      booking: 'paid_return',
    });
  });

  it('asks for a return reason and for a note on a charge above the order’s', () => {
    refused(
      review({ outcome: 'paid_return', choices: [], deliveryPaidPoisha: poisha(8000) }),
      /return reason/,
    );
    refused(
      review({
        outcome: 'paid_return',
        choices: [],
        deliveryPaidPoisha: poisha(9000),
        returnReason: 'other',
      }),
      /more for delivery than the order charged/,
    );
    expect(
      reviewTotals(
        review({
          outcome: 'paid_return',
          choices: [],
          deliveryPaidPoisha: poisha(9000),
          returnReason: 'other',
          note: 'return fee',
        }),
      ).totalPaidPoisha,
    ).toBe(9000n);
  });

  it('refuses discounts above the kept pieces', () => {
    refused(review({ offerDiscountPoisha: poisha(200000) }), /more than the kept pieces are worth/);
  });

  it('applies the advance against the reviewed price and leaves any unused amount in credit', () => {
    const totals = reviewTotals(
      review({
        choices: [
          { skuId: 'a', keptQty: 2, priceSource: 'typed', unitPricePoisha: poisha(1000) },
          { skuId: 'b', keptQty: 1, priceSource: 'typed', unitPricePoisha: poisha(1000) },
        ],
        advancePaidPoisha: poisha(100000),
      }),
    );
    expect(totals.advanceAppliedPoisha).toBe(11000n);
    expect(totals.totalPaidPoisha).toBe(0n);
  });

  it('pieces already back cannot be kept, and a received parcel keeps only what was booked', () => {
    refused(
      review({
        orderStatus: 'partially_delivered',
        lines: [
          { ...line('a', 2, 50000), deliveredQty: 2, returnedQty: 1 },
          { ...line('b', 1, 80000), deliveredQty: 1 },
        ],
      }),
      /did not come back to the return station/,
    );
    refused(
      review({
        orderStatus: 'returned',
        outcome: 'took_some',
        lines: [
          { ...line('a', 2, 50000), deliveredQty: 0, returnedQty: 1 },
          { ...line('b', 1, 80000), deliveredQty: 0, returnedQty: 1 },
        ],
        choices: [{ skuId: 'a', keptQty: 1, priceSource: 'order', unitPricePoisha: poisha(50000) }],
        returnReason: 'other',
      }),
      /claimed from the courier/,
    );
  });

  it('refuses an order with no courier outcome', () => {
    refused(review({ orderStatus: 'confirmed' }), /no courier outcome/);
  });
});

describe('what saving a review does (D-1041)', () => {
  it('a shipped order is delivered by the review itself', () => {
    expect(reviewPlan(review()).trigger).toBe('deliver');
    expect(
      reviewPlan(
        review({
          outcome: 'took_some',
          choices: [
            { skuId: 'b', keptQty: 1, priceSource: 'order', unitPricePoisha: poisha(80000) },
          ],
          returnReason: 'other',
        }),
      ).trigger,
    ).toBe('deliver_partially');
  });

  it('a booked order is corrected, moving only when the truth is elsewhere', () => {
    const booked = {
      orderStatus: 'partially_delivered' as const,
      lines: [
        { ...line('a', 2, 50000, 10000), deliveredQty: 2 },
        { ...line('b', 1, 80000), deliveredQty: 1 },
      ],
    };
    expect(reviewPlan(review({ ...booked })).trigger).toBe('review_deliver');
    const stays = reviewPlan(
      review({
        ...booked,
        outcome: 'took_some',
        choices: [{ skuId: 'b', keptQty: 1, priceSource: 'order', unitPricePoisha: poisha(80000) }],
        returnReason: 'other',
      }),
    );
    expect(stays.path).toBe('correction');
    expect(stays.trigger).toBeNull();
    expect(stays.toStatus).toBe('partially_delivered');
    const back = reviewPlan(
      review({
        ...booked,
        outcome: 'paid_return',
        choices: [],
        deliveryPaidPoisha: poisha(8000),
        returnReason: 'other',
      }),
    );
    expect(back.trigger).toBe('review_return');
    expect(back.toStatus).toBe('return_in_transit');
  });

  it('a received order stays received; only its money moves', () => {
    const plan = reviewPlan(
      review({
        orderStatus: 'returned',
        outcome: 'paid_return',
        lines: [
          { ...line('a', 2, 50000), returnedQty: 2 },
          { ...line('b', 1, 80000), returnedQty: 1 },
        ],
        choices: [],
        deliveryPaidPoisha: poisha(8000),
        returnReason: 'other',
      }),
    );
    expect(plan.toStatus).toBe('returned');
    expect(plan.trigger).toBeNull();
    expect(plan.booking).toBe('paid_return');
  });

  it('names the review, the re-priced items and the offers on the Sales discounts line', () => {
    expect(
      reviewDifferenceReason({
        orderNo: 'ELY-2611-00001',
        offerNames: ['Eid 10%'],
        repricedSkus: ['ELY-A-1'],
        typedDiscountPoisha: poisha(500),
      }),
    ).toBe(
      'Outcome review of ELY-2611-00001; re-priced ELY-A-1; offers: Eid 10%; discount given on the call',
    );
  });
});

describe('the buyer’s counters after a correction (D-1041)', () => {
  it('a partial on the courier’s word that was a paid return counts a return, not a delivery', () => {
    const before = orderStatsContribution({
      reached: new Set(['pending', 'confirmed', 'shipped', 'partially_delivered', 'returned']),
      deliveredNetPoisha: 0n,
    });
    const reached = reachedAfterReview({
      reached: new Set(['pending', 'confirmed', 'shipped', 'partially_delivered', 'returned']),
      toStatus: 'returned',
      outcome: 'paid_return',
    });
    const after = orderStatsContribution({ reached, deliveredNetPoisha: 0n });
    expect(statsChange(before, after)).toEqual({
      orders: 0,
      delivered: -1,
      returned: 1,
      cancelled: 0,
      ltvPoisha: 0n,
    });
  });

  it('a partial that was a full delivery keeps one delivery and moves the lifetime value', () => {
    const reached = reachedAfterReview({
      reached: new Set(['shipped', 'partially_delivered']),
      toStatus: 'delivered',
      outcome: 'took_all',
    });
    expect([...reached].sort()).toEqual(['delivered', 'shipped']);
    const change = statsChange(
      orderStatsContribution({
        reached: new Set(['shipped', 'partially_delivered']),
        deliveredNetPoisha: 100n,
      }),
      orderStatsContribution({ reached, deliveredNetPoisha: 150n }),
    );
    expect(change).toEqual({ orders: 0, delivered: 0, returned: 0, cancelled: 0, ltvPoisha: 50n });
  });
});
