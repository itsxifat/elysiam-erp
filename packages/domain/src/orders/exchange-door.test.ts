import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { poisha } from '../money/index.js';
import {
  assertDoorKeepsAPiece,
  planExchangeAttach,
  planExchangeDoor,
  TakebackError,
} from './takeback.js';

/**
 * D-1072: an exchange settled at the door. The buyer's credit is what they paid for every piece
 * back, both orders'; the parcel's typed discount and what its rider did not collect were that
 * credit; what is left is theirs, and what the credit cannot cover is a short collection.
 */

const tk = (taka: number) => poisha(BigInt(taka) * 100n);

describe('planExchangeDoor', () => {
  it('settles the owner’s case to nothing either way (ELY-2612-00018 / 00377)', () => {
    // 0160-XL back from the original (Tk 499 paid), 0224-XL refused from the parcel (Tk 499
    // booked), no discount on the parcel, its COD cut from Tk 1,098 to Tk 100 by phone.
    const plan = planExchangeDoor({
      oldPaidPoisha: tk(499),
      refusedValuePoisha: tk(499),
      typedDiscountPoisha: tk(0),
      courierOwedPoisha: tk(1098),
      collectedPoisha: tk(100),
    });
    expect(plan).toEqual({
      creditUsedPoisha: tk(0),
      creditPoisha: tk(998),
      uncollectedPoisha: tk(998),
      advanceSpentPoisha: tk(998),
      shortPoisha: tk(0),
      leftoverPoisha: tk(0),
    });
  });

  it('leaves the buyer what they overpaid when the rider took the whole COD', () => {
    const plan = planExchangeDoor({
      oldPaidPoisha: tk(499),
      refusedValuePoisha: tk(499),
      typedDiscountPoisha: tk(0),
      courierOwedPoisha: tk(1098),
      collectedPoisha: tk(1098),
    });
    expect(plan.leftoverPoisha).toBe(tk(998));
    expect(plan.advanceSpentPoisha).toBe(tk(0));
    expect(plan.shortPoisha).toBe(tk(0));
  });

  it('books a short collection when the buyer kept more than the credit paid for', () => {
    // Both old pieces kept, one new refused, the rider took only the delivery charge.
    const plan = planExchangeDoor({
      oldPaidPoisha: tk(0),
      refusedValuePoisha: tk(499),
      typedDiscountPoisha: tk(0),
      courierOwedPoisha: tk(1098),
      collectedPoisha: tk(100),
    });
    expect(plan.leftoverPoisha).toBe(tk(0));
    expect(plan.advanceSpentPoisha).toBe(tk(499));
    expect(plan.shortPoisha).toBe(tk(499));
  });

  it('spends a discount-type parcel’s whole discount, and the kept old piece makes up for the refused new one', () => {
    // Old way with a discount: credit for two old pieces typed as Tk 1,000 off two new ones.
    // One old piece came back, one new refused (worth Tk 500 once the discount is its advance).
    const plan = planExchangeDoor({
      oldPaidPoisha: tk(500),
      refusedValuePoisha: tk(500),
      typedDiscountPoisha: tk(1000),
      courierOwedPoisha: tk(100),
      collectedPoisha: tk(100),
    });
    expect(plan.creditUsedPoisha).toBe(tk(1000));
    expect(plan.leftoverPoisha).toBe(tk(0));
    expect(plan.shortPoisha).toBe(tk(0));
  });

  it('puts back the discount no piece paid for as a short collection', () => {
    const plan = planExchangeDoor({
      oldPaidPoisha: tk(500),
      refusedValuePoisha: tk(0),
      typedDiscountPoisha: tk(1000),
      courierOwedPoisha: tk(100),
      collectedPoisha: tk(100),
    });
    expect(plan.advanceSpentPoisha).toBe(tk(-500));
    expect(plan.shortPoisha).toBe(tk(500));
    expect(plan.leftoverPoisha).toBe(tk(0));
  });

  it('refuses a collection above what the courier owes, and a credit above the discount', () => {
    const base = {
      oldPaidPoisha: tk(499),
      refusedValuePoisha: tk(0),
      typedDiscountPoisha: tk(100),
      courierOwedPoisha: tk(100),
      collectedPoisha: tk(100),
    };
    expect(() => planExchangeDoor({ ...base, collectedPoisha: tk(101) })).toThrow(TakebackError);
    expect(() => planExchangeDoor({ ...base, creditUsedPoisha: tk(101) })).toThrow(TakebackError);
    expect(() => planExchangeDoor({ ...base, oldPaidPoisha: tk(-1) })).toThrow(TakebackError);
  });

  it('nets Customer advance to the leftover, never a leftover and a short together', () => {
    const amount = fc.bigInt({ min: 0n, max: 5_000_000n });
    fc.assert(
      fc.property(
        amount,
        amount,
        amount,
        fc.option(fc.bigInt({ min: 0n, max: 5_000_000n }), { nil: undefined }),
        amount,
        amount,
        (oldPaid, refused, typed, usedRaw, owed, collectedRaw) => {
          const used = usedRaw === undefined || usedRaw > typed ? undefined : usedRaw;
          const collected = collectedRaw > owed ? owed : collectedRaw;
          const plan = planExchangeDoor({
            oldPaidPoisha: poisha(oldPaid),
            refusedValuePoisha: poisha(refused),
            typedDiscountPoisha: poisha(typed),
            creditUsedPoisha: used === undefined ? undefined : poisha(used),
            courierOwedPoisha: poisha(owed),
            collectedPoisha: poisha(collected),
          });
          // The swaps credit P_A + N_B, the attach debits U1, the door debits what it spent.
          const advance = oldPaid + refused - plan.creditUsedPoisha - plan.advanceSpentPoisha;
          expect(advance).toBe(plan.leftoverPoisha);
          expect(plan.leftoverPoisha >= 0n).toBe(true);
          expect(plan.shortPoisha >= 0n).toBe(true);
          expect(plan.leftoverPoisha > 0n && plan.shortPoisha > 0n).toBe(false);
          expect(plan.advanceSpentPoisha + plan.shortPoisha).toBe(plan.uncollectedPoisha);
          expect(plan.uncollectedPoisha).toBe(owed - collected);
          expect(plan.leftoverPoisha <= plan.creditPoisha).toBe(true);
          // What the buyer ends up owed: what they paid for the pieces back, less what the
          // discount and the rider already gave them, never below nothing.
          const owedToBuyer = oldPaid + refused - plan.creditUsedPoisha - (owed - collected);
          expect(plan.leftoverPoisha).toBe(owedToBuyer > 0n ? owedToBuyer : 0n);
        },
      ),
    );
  });

  it('agrees with D-1070’s attach when nothing else happened at the door', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        (credit, typed, owed) => {
          const attach = planExchangeAttach({
            creditPoisha: poisha(credit),
            orderDiscountPoisha: poisha(typed),
          });
          const door = planExchangeDoor({
            oldPaidPoisha: poisha(credit),
            refusedValuePoisha: poisha(0n),
            typedDiscountPoisha: poisha(typed),
            creditUsedPoisha: attach.creditUsedPoisha,
            courierOwedPoisha: poisha(owed),
            collectedPoisha: poisha(owed),
          });
          expect(door.leftoverPoisha).toBe(attach.leftoverPoisha);
          expect(door.shortPoisha).toBe(0n);
          expect(door.advanceSpentPoisha).toBe(0n);
        },
      ),
    );
  });
});

describe('assertDoorKeepsAPiece', () => {
  it('lets a door keep one piece of the parcel, and refuses one that keeps none', () => {
    expect(() =>
      assertDoorKeepsAPiece({ orderNo: 'ELY-2612-00377', heldPieces: 2, refusedPieces: 1 }),
    ).not.toThrow();
    expect(() =>
      assertDoorKeepsAPiece({ orderNo: 'ELY-2612-00377', heldPieces: 2, refusedPieces: 0 }),
    ).not.toThrow();
    expect(() =>
      assertDoorKeepsAPiece({ orderNo: 'ELY-2612-00377', heldPieces: 2, refusedPieces: 2 }),
    ).toThrow(/Every piece of ELY-2612-00377/);
  });
});
