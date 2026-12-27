import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { poisha } from '../money/index.js';
import {
  assertExchangeAttachable,
  assertScannedPiecesCounted,
  exchangeAttachableDiscount,
  mayLeaveAttachLeftover,
  planExchangeAttach,
  type ExchangeAttachFacts,
} from './takeback.js';

/**
 * D-1070: an exchange made before M59, as an ordinary order with the old pieces' value taken off as
 * an order discount, attached to the order it exchanged.
 */

const original: ExchangeAttachFacts['original'] = {
  id: 'a0000000-0000-4000-8000-000000000001',
  orderNo: 'ELY-2612-00245',
  customerId: 'c0000000-0000-4000-8000-000000000001',
  createdAt: new Date('2026-12-03T08:08:12Z'),
};

const candidate = (
  overrides: Partial<ExchangeAttachFacts['candidate']> = {},
): ExchangeAttachFacts['candidate'] => ({
  id: 'b0000000-0000-4000-8000-000000000002',
  orderNo: 'ELY-2612-00367',
  customerId: original.customerId,
  createdAt: new Date('2026-12-04T07:21:18Z'),
  status: 'delivered',
  exchangeOfOrderId: null,
  advancePaidPoisha: poisha(0n),
  liveTakeback: false,
  reviewOpen: false,
  orderedPieces: 3,
  deliveredPieces: 3,
  returnedPieces: 0,
  collectionDifferencePoisha: poisha(0n),
  ...overrides,
});

const attachable =
  (overrides: Partial<ExchangeAttachFacts['candidate']> = {}) =>
  () =>
    assertExchangeAttachable({ original, candidate: candidate(overrides) });

describe('assertExchangeAttachable (D-1070)', () => {
  it('takes the same buyer’s later order, delivered or on its way', () => {
    for (const status of [
      'pending',
      'confirmed',
      'on_hold',
      'packed',
      'shipped',
      'delivered',
    ] as const) {
      expect(attachable({ status })).not.toThrow();
    }
  });

  it('refuses the order itself, another buyer’s and one placed before', () => {
    expect(attachable({ id: original.id })).toThrow(/its own exchange/);
    expect(attachable({ customerId: 'c0000000-0000-4000-8000-000000000009' })).toThrow(
      /another buyer/,
    );
    expect(attachable({ createdAt: new Date('2026-12-01T00:00:00Z') })).toThrow(/placed before/);
  });

  it('refuses an exchange order already, and one ended or coming back', () => {
    expect(attachable({ exchangeOfOrderId: original.id })).toThrow(/already an exchange/);
    for (const status of ['cancelled', 'returned', 'return_in_transit', 'exchange'] as const) {
      expect(attachable({ status })).toThrow(/not an exchange that reached/);
    }
  });

  // D-1073: ELY-2612-00170, an exchange parcel its courier called partly delivered on handing it over.
  it('takes one the courier called partly delivered when every piece of it was kept', () => {
    expect(attachable({ status: 'partially_delivered' })).not.toThrow();
    expect(
      attachable({ status: 'partially_delivered', deliveredPieces: 2, returnedPieces: 1 }),
    ).toThrow(/1 piece of ELY-2612-00367 already came back/);
    expect(attachable({ status: 'partially_delivered', deliveredPieces: 2 })).toThrow(
      /2 of its 3 pieces kept/,
    );
    // A rider who collected another amount may have taken a refused piece back (ledger audit W1).
    for (const difference of [49_900n, -100n]) {
      expect(
        attachable({
          status: 'partially_delivered',
          collectionDifferencePoisha: poisha(difference),
        }),
      ).toThrow(/did not collect its COD exactly/);
    }
    // Its counts say nothing before a delivery: a parcel on its way has none kept yet.
    expect(attachable({ status: 'shipped', deliveredPieces: 0 })).not.toThrow();
    // An open review still goes first: a person is asking the buyer what they kept.
    expect(attachable({ status: 'partially_delivered', reviewOpen: true })).toThrow(
      /being reviewed/,
    );
  });

  it('wants the pieces the hub already scanned back counted as back at the door', () => {
    const check = (
      scanned: { skuId: string; qty: number }[],
      takenBack: { skuId: string; qty: number }[],
    ) => {
      return () => assertScannedPiecesCounted({ orderNo: 'ELY-2612-00367', scanned, takenBack });
    };
    expect(check([], [])).not.toThrow();
    expect(check([{ skuId: 'x', qty: 1 }], [])).toThrow(/already scanned 1 piece of ELY/);
    expect(check([{ skuId: 'x', qty: 2 }], [{ skuId: 'x', qty: 1 }])).toThrow(/1 piece/);
    // Another item does not stand in for it; more than was scanned is the agent's own count.
    expect(check([{ skuId: 'x', qty: 1 }], [{ skuId: 'y', qty: 3 }])).toThrow(/1 piece/);
    expect(check([{ skuId: 'x', qty: 1 }], [{ skuId: 'x', qty: 2 }])).not.toThrow();
  });

  it('refuses an order holding money of its own, a take-back of its own or an open review', () => {
    expect(attachable({ advancePaidPoisha: poisha(5_000n) })).toThrow(/advance or buyer credit/);
    expect(attachable({ liveTakeback: true })).toThrow(/of its own/);
    expect(attachable({ reviewOpen: true })).toThrow(/being reviewed/);
  });
});

describe('planExchangeAttach (D-1070)', () => {
  it('worked example: Tk 1,497 off ELY-2612-00367 is the whole credit, nothing left over', () => {
    expect(
      planExchangeAttach({
        creditPoisha: poisha(149_700n),
        orderDiscountPoisha: poisha(149_700n),
      }),
    ).toEqual({
      creditUsedPoisha: 149_700n,
      leftoverPoisha: 0n,
      discountLeftPoisha: 0n,
    });
  });

  it('worked example: Tk 650 off a Tk 1,800 order for a Tk 650 shirt; the buyer paid the rest', () => {
    expect(
      planExchangeAttach({ creditPoisha: poisha(65_000n), orderDiscountPoisha: poisha(65_000n) }),
    ).toEqual({ creditUsedPoisha: 65_000n, leftoverPoisha: 0n, discountLeftPoisha: 0n });
  });

  it('worked example: a discount smaller than the credit leaves the rest to the buyer', () => {
    expect(
      planExchangeAttach({ creditPoisha: poisha(65_000n), orderDiscountPoisha: poisha(55_000n) }),
    ).toEqual({ creditUsedPoisha: 55_000n, leftoverPoisha: 10_000n, discountLeftPoisha: 0n });
  });

  it('worked example: the agent says part of the discount was a discount', () => {
    expect(
      planExchangeAttach({
        creditPoisha: poisha(49_900n),
        orderDiscountPoisha: poisha(59_900n),
        creditUsedPoisha: poisha(49_900n),
      }),
    ).toEqual({ creditUsedPoisha: 49_900n, leftoverPoisha: 0n, discountLeftPoisha: 10_000n });
  });

  it('refuses more than the discount, more than the credit, and a negative amount', () => {
    expect(() =>
      planExchangeAttach({
        creditPoisha: poisha(100n),
        orderDiscountPoisha: poisha(50n),
        creditUsedPoisha: poisha(60n),
      }),
    ).toThrow(/discount/);
    expect(() =>
      planExchangeAttach({
        creditPoisha: poisha(40n),
        orderDiscountPoisha: poisha(50n),
        creditUsedPoisha: poisha(45n),
      }),
    ).toThrow(/paid for the pieces/);
    expect(() =>
      planExchangeAttach({
        creditPoisha: poisha(40n),
        orderDiscountPoisha: poisha(50n),
        creditUsedPoisha: poisha(-1n),
      }),
    ).toThrow(/negative/);
  });

  it('never spends more than either, and what is used and left add up', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 90_000_000n }),
        fc.bigInt({ min: 0n, max: 90_000_000n }),
        fc.option(fc.bigInt({ min: 0n, max: 90_000_000n }), { nil: undefined }),
        (credit, discount, asked) => {
          const most = credit < discount ? credit : discount;
          let plan: ReturnType<typeof planExchangeAttach>;
          try {
            plan = planExchangeAttach({
              creditPoisha: poisha(credit),
              orderDiscountPoisha: poisha(discount),
              creditUsedPoisha: asked === undefined ? undefined : poisha(asked),
            });
          } catch {
            expect(asked !== undefined && asked > most).toBe(true);
            return;
          }
          expect(plan.creditUsedPoisha).toBe(asked ?? most);
          expect(plan.creditUsedPoisha <= most).toBe(true);
          expect(plan.creditUsedPoisha + plan.leftoverPoisha).toBe(credit);
          expect(plan.creditUsedPoisha + plan.discountLeftPoisha).toBe(discount);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('what an offer gave is never the exchange’s credit (ledger audit W3)', () => {
  it('takes the typed part of the order discount only', () => {
    // Items Tk 2,000, an automatic offer of Tk 200 and Tk 1,000 typed for the exchange: the
    // discount is Tk 1,200, of which Tk 1,000 can be the credit. Credit Tk 1,500: Tk 500 left.
    expect(
      planExchangeAttach({
        creditPoisha: poisha(150_000n),
        orderDiscountPoisha: poisha(120_000n),
        offerDiscountPoisha: poisha(20_000n),
      }),
    ).toEqual({
      creditUsedPoisha: 100_000n,
      leftoverPoisha: 50_000n,
      discountLeftPoisha: 20_000n,
    });
    expect(() =>
      planExchangeAttach({
        creditPoisha: poisha(150_000n),
        orderDiscountPoisha: poisha(120_000n),
        offerDiscountPoisha: poisha(20_000n),
        creditUsedPoisha: poisha(100_001n),
      }),
    ).toThrow(/its offers give stays theirs/);
  });

  it('is never below nothing', () => {
    expect(
      exchangeAttachableDiscount({
        orderDiscountPoisha: poisha(10_000n),
        offerDiscountPoisha: poisha(30_000n),
      }),
    ).toBe(0n);
  });

  it('keeps the offers’ redemptions whole: what stays a discount is never below them', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 90_000_000n }),
        fc.bigInt({ min: 0n, max: 90_000_000n }),
        fc.bigInt({ min: 0n, max: 90_000_000n }),
        (credit, discount, offers) => {
          const plan = planExchangeAttach({
            creditPoisha: poisha(credit),
            orderDiscountPoisha: poisha(discount),
            offerDiscountPoisha: poisha(offers),
          });
          expect(plan.discountLeftPoisha >= (offers < discount ? offers : discount)).toBe(true);
          expect(plan.creditUsedPoisha + plan.leftoverPoisha).toBe(credit);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('who may leave the buyer something (ledger audit W1)', () => {
  it('is a supervisor, not an agent alone', () => {
    expect(mayLeaveAttachLeftover(['org_admin'], false)).toBe(true);
    expect(mayLeaveAttachLeftover(['branch_manager'], false)).toBe(true);
    expect(mayLeaveAttachLeftover([], true)).toBe(true);
    expect(mayLeaveAttachLeftover(['sales'], false)).toBe(false);
    expect(mayLeaveAttachLeftover(['warehouse', 'accounts'], false)).toBe(false);
  });
});
