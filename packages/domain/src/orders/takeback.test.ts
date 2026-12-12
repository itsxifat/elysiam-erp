import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { poisha } from '../money/index.js';
import {
  assertCreditUse,
  assertTakebackOpenable,
  buyerCreditRoom,
  buyerCreditSpent,
  buyerCreditUnspent,
  customerReturnMovesOrder,
  defaultReturnCharge,
  exchangeCollection,
  exchangeLeftover,
  mayWorkTakebacks,
  planCustomerReturn,
  planExchange,
  receiveTakeback,
  splitReleasedAdvance,
  swapExchange,
  TakebackError,
  type TakebackLineState,
  type TakebackOrderFacts,
} from './takeback.js';
import { computePartialDelivery } from './totals.js';

/**
 * M59's take-backs (D-1054, D-1055): what an agent may open, what the pieces are worth, what the
 * receipt owes the buyer, and how credit is spent and given back. Worked examples by hand, then
 * properties for the rules that must hold for any order.
 */

const L1 = '00000000-0000-4000-8000-000000000001';
const L2 = '00000000-0000-4000-8000-000000000002';

function lineOf(input: {
  id: string;
  sku: string;
  qty: number;
  unit: bigint;
  discount?: bigint;
  delivered?: number;
  returned?: number;
  cost?: bigint;
}): TakebackLineState {
  return {
    orderLineId: input.id,
    skuId: input.sku,
    qty: input.qty,
    deliveredQty: input.delivered ?? input.qty,
    returnedQty: input.returned ?? 0,
    unitPricePoisha: poisha(input.unit),
    lineDiscountPoisha: poisha(input.discount ?? 0n),
    dispatchUnitCostPoisha: poisha(input.cost ?? 0n),
  };
}

function codeOf(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    if (error instanceof TakebackError) return error.code;
    throw error;
  }
  return undefined;
}

// Two kurtis at Tk 650, Tk 100 off the whole order, Tk 130 delivery, each costing Tk 320.
const KURTIS = [lineOf({ id: L1, sku: 'kurti', qty: 2, unit: 65_000n, cost: 32_000n })];
const ORDER_DISCOUNT = poisha(10_000n);

describe('opening a take-back (D-1054)', () => {
  const ok: TakebackOrderFacts = {
    status: 'delivered',
    deliveredPieces: 2,
    openTakeback: false,
    reviewOpen: false,
  };

  it('opens on a delivered order, and on a returned or exchanged one that still has pieces out', () => {
    expect(() => assertTakebackOpenable({ ...ok, status: 'delivered' })).not.toThrow();
    expect(() => assertTakebackOpenable({ ...ok, status: 'returned' })).not.toThrow();
    expect(() => assertTakebackOpenable({ ...ok, status: 'exchange' })).not.toThrow();
  });

  it('refuses every other status, an order with nothing out, an open review or take-back', () => {
    for (const status of ['pending', 'confirmed', 'shipped', 'return_in_transit'] as const) {
      expect(codeOf(() => assertTakebackOpenable({ ...ok, status }))).toBe('TAKEBACK_NOT_ALLOWED');
    }
    expect(() => assertTakebackOpenable({ ...ok, status: 'partially_delivered' })).toThrow(
      /still coming back/,
    );
    expect(() => assertTakebackOpenable({ ...ok, status: 'returned', deliveredPieces: 0 })).toThrow(
      /holds no pieces/,
    );
    expect(() => assertTakebackOpenable({ ...ok, reviewOpen: true })).toThrow(/reviewed/);
    expect(() => assertTakebackOpenable({ ...ok, openTakeback: true })).toThrow(/already open/);
  });
});

describe('planCustomerReturn (D-1054)', () => {
  it('worked example: one kurti of two comes back, the buyer bears the Tk 130 charge', () => {
    // The Tk 100 order discount is Tk 50 a kurti, so the delivery booked each at Tk 600.
    const plan = planCustomerReturn({
      lines: KURTIS,
      requested: [{ orderLineId: L1, qty: 1 }],
      orderDiscountPoisha: ORDER_DISCOUNT,
      chargePoisha: poisha(13_000n),
    });
    expect(plan.lines).toEqual([{ orderLineId: L1, skuId: 'kurti', qty: 1 }]);
    expect(plan.valuePoisha).toBe(60_000n);
    expect(plan.chargePoisha).toBe(13_000n);
    expect(plan.owedPoisha).toBe(47_000n);
  });

  it('adds up a line named twice before checking it against what the buyer holds', () => {
    expect(
      codeOf(() =>
        planCustomerReturn({
          lines: KURTIS,
          requested: [
            { orderLineId: L1, qty: 2 },
            { orderLineId: L1, qty: 1 },
          ],
          orderDiscountPoisha: ORDER_DISCOUNT,
          chargePoisha: poisha(0n),
        }),
      ),
    ).toBe('TAKEBACK_LINES_INVALID');
  });

  it('refuses no pieces, a line not on the order, a fraction, and a charge above the value', () => {
    const plan =
      (requested: { orderLineId: string; qty: number }[], charge = 0n) =>
      () =>
        planCustomerReturn({
          lines: KURTIS,
          requested,
          orderDiscountPoisha: ORDER_DISCOUNT,
          chargePoisha: poisha(charge),
        });
    expect(codeOf(plan([]))).toBe('TAKEBACK_LINES_INVALID');
    expect(codeOf(plan([{ orderLineId: L2, qty: 1 }]))).toBe('TAKEBACK_LINES_INVALID');
    expect(codeOf(plan([{ orderLineId: L1, qty: 0 }]))).toBe('TAKEBACK_LINES_INVALID');
    expect(codeOf(plan([{ orderLineId: L1, qty: 1.5 }]))).toBe('TAKEBACK_LINES_INVALID');
    expect(codeOf(plan([{ orderLineId: L1, qty: 1 }], 60_001n))).toBe('TAKEBACK_CHARGE_INVALID');
    expect(codeOf(plan([{ orderLineId: L1, qty: 1 }], -1n))).toBe('TAKEBACK_CHARGE_INVALID');
    expect(codeOf(plan([{ orderLineId: L1, qty: 1 }], 60_000n))).toBeUndefined();
  });

  it('only takes back pieces still delivered: one returned before is not the buyer’s to give', () => {
    const lines = [
      lineOf({ id: L1, sku: 'kurti', qty: 2, unit: 65_000n, delivered: 1, returned: 1 }),
    ];
    expect(
      codeOf(() =>
        planCustomerReturn({
          lines,
          requested: [{ orderLineId: L1, qty: 2 }],
          orderDiscountPoisha: ORDER_DISCOUNT,
          chargePoisha: poisha(0n),
        }),
      ),
    ).toBe('TAKEBACK_LINES_INVALID');
  });
});

describe('defaultReturnCharge (D-1054)', () => {
  it('is the delivery charge, or the pieces’ value when that is less', () => {
    expect(
      defaultReturnCharge({ deliveryChargePoisha: poisha(12_000n), valuePoisha: poisha(150_000n) }),
    ).toBe(12_000n);
    expect(
      defaultReturnCharge({ deliveryChargePoisha: poisha(12_000n), valuePoisha: poisha(8_000n) }),
    ).toBe(8_000n);
    expect(
      defaultReturnCharge({ deliveryChargePoisha: poisha(0n), valuePoisha: poisha(8_000n) }),
    ).toBe(0n);
  });

  it('never exceeds either figure', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 9n }),
        fc.bigInt({ min: 0n, max: 10n ** 9n }),
        (charge, value) => {
          const got = defaultReturnCharge({
            deliveryChargePoisha: poisha(charge),
            valuePoisha: poisha(value),
          });
          expect(got <= charge && got <= value).toBe(true);
          expect(got === charge || got === value).toBe(true);
        },
      ),
    );
  });

  it('refuses a negative delivery charge', () => {
    expect(() =>
      defaultReturnCharge({ deliveryChargePoisha: poisha(-1n), valuePoisha: poisha(10n) }),
    ).toThrow(TakebackError);
  });
});

describe('receiveTakeback (D-1054)', () => {
  const receive = (
    received: { orderLineId: string; qty: number }[],
    charge = 13_000n,
    collectionDifference = 0n,
  ) =>
    receiveTakeback({
      lines: KURTIS,
      takeback: [{ orderLineId: L1, qty: 2 }],
      received,
      orderDiscountPoisha: ORDER_DISCOUNT,
      chargePoisha: poisha(charge),
      collectionDifferencePoisha: poisha(collectionDifference),
    });

  it('worked example: both kurtis back, every piece back, Tk 1,070 owed', () => {
    const receipt = receive([{ orderLineId: L1, qty: 2 }]);
    expect(receipt.valuePoisha).toBe(120_000n);
    expect(receipt.chargePoisha).toBe(13_000n);
    expect(receipt.owedPoisha).toBe(107_000n);
    expect(receipt.costPoisha).toBe(64_000n);
    expect(receipt.allBack).toBe(true);
    expect(receipt.lines).toEqual([
      expect.objectContaining({ orderLineId: L1, qty: 2, deliveredQty: 0, returnedQty: 2 }),
    ]);
  });

  it('takes fewer than the return named: the buyer kept one after all', () => {
    const receipt = receive([{ orderLineId: L1, qty: 1 }]);
    expect(receipt.valuePoisha).toBe(60_000n);
    expect(receipt.owedPoisha).toBe(47_000n);
    expect(receipt.allBack).toBe(false);
    expect(receipt.lines[0]).toMatchObject({ deliveredQty: 1, returnedQty: 1 });
  });

  it('caps the charge at what came back', () => {
    const receipt = receive([{ orderLineId: L1, qty: 1 }], 70_000n);
    expect(receipt.chargePoisha).toBe(60_000n);
    expect(receipt.owedPoisha).toBe(0n);
  });

  /*
   * D-1060: the rider collected Tk 200 less than the COD, booked to Sales discounts. The buyer
   * never paid it, so they are never owed it: half of it goes with one kurti of two, all of what
   * is left with the last.
   */
  it('worked example: a Tk 200 short collection is the buyer’s, by value', () => {
    const one = receive([{ orderLineId: L1, qty: 1 }], 13_000n, 20_000n);
    expect(one.valuePoisha).toBe(60_000n);
    expect(one.collectionSharePoisha).toBe(10_000n);
    expect(one.paidValuePoisha).toBe(50_000n);
    expect(one.owedPoisha).toBe(37_000n);
    const both = receive([{ orderLineId: L1, qty: 2 }], 13_000n, 20_000n);
    expect(both.collectionSharePoisha).toBe(20_000n);
    expect(both.owedPoisha).toBe(87_000n);
  });

  it('gives an over-collection back, and never owes below nothing on a large shortfall', () => {
    const over = receive([{ orderLineId: L1, qty: 1 }], 13_000n, -5_000n);
    expect(over.collectionSharePoisha).toBe(-2_500n);
    expect(over.owedPoisha).toBe(49_500n);
    // Collected nothing at all for the pieces and the delivery charge: nothing is owed back.
    const nothing = receive([{ orderLineId: L1, qty: 2 }], 13_000n, 133_000n);
    expect(nothing.collectionSharePoisha).toBe(120_000n);
    expect(nothing.chargePoisha).toBe(0n);
    expect(nothing.owedPoisha).toBe(0n);
  });

  it('refuses nothing back, a line the return does not name, and more than it names', () => {
    expect(codeOf(() => receive([{ orderLineId: L1, qty: 0 }]))).toBe('TAKEBACK_NOTHING_BACK');
    expect(codeOf(() => receive([]))).toBe('TAKEBACK_NOTHING_BACK');
    expect(codeOf(() => receive([{ orderLineId: L2, qty: 1 }]))).toBe('TAKEBACK_LINES_INVALID');
    expect(codeOf(() => receive([{ orderLineId: L1, qty: 3 }]))).toBe('TAKEBACK_LINES_INVALID');
  });

  it('moves only a delivered order with every piece back', () => {
    expect(customerReturnMovesOrder('delivered', true)).toBe(true);
    expect(customerReturnMovesOrder('delivered', false)).toBe(false);
    expect(customerReturnMovesOrder('returned', true)).toBe(false);
    expect(customerReturnMovesOrder('exchange', true)).toBe(false);
  });

  const orderLine = fc.record({
    qty: fc.integer({ min: 1, max: 5 }),
    unit: fc.bigInt({ min: 0n, max: 500_000n }),
    discountShare: fc.integer({ min: 0, max: 100 }),
    cost: fc.bigInt({ min: 0n, max: 400_000n }),
  });

  /*
   * Two take-backs off one order, one after the other, give back exactly what the delivery
   * booked for every piece: before less after telescopes, whatever the order discount's
   * rounding did. And each receipt owes the buyer its value less its charge, never below zero.
   */
  it('two take-backs give back exactly the delivered value, and never owe more than was paid', () => {
    fc.assert(
      fc.property(
        fc.array(orderLine, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 100 }),
        fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 4, maxLength: 4 }),
        fc.bigInt({ min: 0n, max: 300_000n }),
        fc.bigInt({ min: -50_000n, max: 3_000_000n }),
        (raw, orderDiscountShare, firstShares, charge, difference) => {
          let lines = raw.map((entry, index) => {
            const gross = entry.unit * BigInt(entry.qty);
            return lineOf({
              id: `00000000-0000-4000-8000-00000000000${index + 1}`,
              sku: `sku-${index}`,
              qty: entry.qty,
              unit: entry.unit,
              discount: (gross * BigInt(entry.discountShare)) / 200n,
              cost: entry.cost,
            });
          });
          const netLines = lines.reduce(
            (total, line) =>
              total + line.unitPricePoisha * BigInt(line.qty) - (line.lineDiscountPoisha ?? 0n),
            0n,
          );
          const orderDiscount = poisha((netLines * BigInt(orderDiscountShare)) / 100n);
          const booked = computePartialDelivery({
            lines: lines.map((line) => ({ ...line, deliveredQty: line.qty })),
            orderDiscountPoisha: orderDiscount,
          }).deliveredNetItemsPoisha;

          const first = lines
            .map((line, index) => ({
              orderLineId: line.orderLineId,
              qty: Math.floor((line.qty * (firstShares[index] ?? 0)) / 100),
            }))
            .filter((entry) => entry.qty > 0);
          let total = 0n;
          let paid = 0n;
          // What the collections left in Sales discounts, less what earlier receipts took back.
          let left = difference;
          const takeAll = (wanted: { orderLineId: string; qty: number }[]) => {
            const receipt = receiveTakeback({
              lines,
              takeback: wanted,
              received: wanted,
              orderDiscountPoisha: orderDiscount,
              chargePoisha: poisha(charge),
              collectionDifferencePoisha: poisha(left),
            });
            expect(receipt.chargePoisha <= receipt.paidValuePoisha).toBe(true);
            expect(receipt.owedPoisha + receipt.chargePoisha).toBe(receipt.paidValuePoisha);
            expect(receipt.paidValuePoisha + receipt.collectionSharePoisha).toBe(
              receipt.valuePoisha,
            );
            expect(receipt.owedPoisha >= 0n).toBe(true);
            expect(receipt.collectionSharePoisha <= receipt.valuePoisha).toBe(true);
            total += receipt.valuePoisha;
            paid += receipt.paidValuePoisha;
            left -= receipt.collectionSharePoisha;
            const after = new Map(receipt.lines.map((line) => [line.orderLineId, line]));
            lines = lines.map((line) => {
              const moved = after.get(line.orderLineId);
              return moved === undefined
                ? line
                : { ...line, deliveredQty: moved.deliveredQty, returnedQty: moved.returnedQty };
            });
            return receipt;
          };
          if (first.length > 0) {
            const receipt = takeAll(first);
            expect(receipt.allBack).toBe(lines.every((line) => line.deliveredQty === 0));
          }
          const rest = lines
            .filter((line) => line.deliveredQty > 0)
            .map((line) => ({ orderLineId: line.orderLineId, qty: line.deliveredQty }));
          if (rest.length > 0) expect(takeAll(rest).allBack).toBe(true);
          expect(total).toBe(booked);
          // Every piece back: the buyer is owed, with the charges, exactly what they paid for the
          // items — nothing of a shortfall, all of an over-collection — and never below nothing.
          expect(paid).toBe(booked - (difference < booked ? difference : booked));
        },
      ),
    );
  });
});

describe('buyer credit (D-1055)', () => {
  it('worked example: Tk 470 of credit on a Tk 1,430 order with Tk 300 prepaid', () => {
    const room = buyerCreditRoom({
      netItemsPoisha: poisha(130_000n),
      deliveryChargePoisha: poisha(13_000n),
      advancePaidPoisha: poisha(30_000n),
    });
    expect(room).toBe(113_000n);
    expect(() =>
      assertCreditUse({
        amountPoisha: poisha(47_000n),
        balancePoisha: poisha(47_000n),
        roomPoisha: room,
      }),
    ).not.toThrow();
    // Delivered: Tk 1,430 payable, Tk 770 advance (300 + 470) applied, the credit first.
    expect(
      buyerCreditSpent({ appliedPoisha: poisha(77_000n), buyerCreditPoisha: poisha(47_000n) }),
    ).toBe(47_000n);
  });

  it('refuses nothing, more than the buyer has and more than the order costs', () => {
    const use = (amount: bigint, balance: bigint, room: bigint) => () =>
      assertCreditUse({
        amountPoisha: poisha(amount),
        balancePoisha: poisha(balance),
        roomPoisha: poisha(room),
      });
    expect(codeOf(use(0n, 10n, 10n))).toBe('BUYER_CREDIT_INVALID');
    expect(codeOf(use(11n, 10n, 20n))).toBe('BUYER_CREDIT_INVALID');
    expect(codeOf(use(11n, 20n, 10n))).toBe('BUYER_CREDIT_INVALID');
    expect(codeOf(use(10n, 10n, 10n))).toBeUndefined();
    expect(
      buyerCreditRoom({
        netItemsPoisha: poisha(100n),
        deliveryChargePoisha: poisha(0n),
        advancePaidPoisha: poisha(150n),
      }),
    ).toBe(0n);
  });

  it('a partial delivery spends what it applied; the rest goes back when the order ends', () => {
    expect(
      buyerCreditSpent({ appliedPoisha: poisha(20_000n), buyerCreditPoisha: poisha(47_000n) }),
    ).toBe(20_000n);
    expect(
      buyerCreditUnspent({
        buyerCreditPoisha: poisha(47_000n),
        buyerCreditSpentPoisha: poisha(20_000n),
      }),
    ).toBe(27_000n);
    expect(
      codeOf(() =>
        buyerCreditUnspent({ buyerCreditPoisha: poisha(1n), buyerCreditSpentPoisha: poisha(2n) }),
      ),
    ).toBe('BUYER_CREDIT_INVALID');
  });

  it('spent and given back always add up to the credit, and neither is negative', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        (applied, credit) => {
          const spent = buyerCreditSpent({
            appliedPoisha: poisha(applied),
            buyerCreditPoisha: poisha(credit),
          });
          const back = buyerCreditUnspent({
            buyerCreditPoisha: poisha(credit),
            buyerCreditSpentPoisha: spent,
          });
          return spent >= 0n && back >= 0n && spent <= applied && spent + back === credit;
        },
      ),
    );
  });
});

describe('who works take-backs (W5)', () => {
  it('is the order desk, never the hub nor marketing alone', () => {
    expect(mayWorkTakebacks(['sales'], false)).toBe(true);
    expect(mayWorkTakebacks(['branch_manager'], false)).toBe(true);
    expect(mayWorkTakebacks(['org_admin'], false)).toBe(true);
    expect(mayWorkTakebacks(['warehouse'], false)).toBe(false);
    expect(mayWorkTakebacks(['marketing', 'accounts'], false)).toBe(false);
    expect(mayWorkTakebacks(['warehouse', 'sales'], false)).toBe(true);
    expect(mayWorkTakebacks([], true)).toBe(true);
  });
});

describe('splitReleasedAdvance (W4)', () => {
  it('gives back credit first, then cash, and always the whole release', () => {
    const split = (released: bigint, spent: bigint) =>
      splitReleasedAdvance({ releasedPoisha: poisha(released), creditSpentPoisha: poisha(spent) });
    expect(split(50_000n, 30_000n)).toEqual({ creditPoisha: 30_000n, cashPoisha: 20_000n });
    expect(split(20_000n, 30_000n)).toEqual({ creditPoisha: 20_000n, cashPoisha: 0n });
    expect(split(50_000n, 0n)).toEqual({ creditPoisha: 0n, cashPoisha: 50_000n });
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        (released, spent) => {
          const got = split(released, spent);
          expect(got.creditPoisha + got.cashPoisha).toBe(released);
          expect(got.creditPoisha <= spent && got.creditPoisha >= 0n).toBe(true);
        },
      ),
    );
  });
});

describe('a courier exchange (D-1056)', () => {
  it('worked example: one kurti of two back, its credit fixed at Tk 600, no charge', () => {
    // Tk 1,300 less Tk 100 off the order: the kurti that comes back was booked at Tk 600.
    const plan = planExchange({
      lines: KURTIS,
      requested: [{ orderLineId: L1, qty: 1 }],
      orderDiscountPoisha: ORDER_DISCOUNT,
    });
    expect(plan.valuePoisha).toBe(60_000n);
    expect(plan.paidValuePoisha).toBe(60_000n);
    expect(plan.chargePoisha).toBe(0n);
    expect(plan.owedPoisha).toBe(60_000n);
  });

  it('worked example: a Tk 200 short collection takes its share off the credit (D-1060)', () => {
    const plan = planExchange({
      lines: KURTIS,
      requested: [{ orderLineId: L1, qty: 2 }],
      orderDiscountPoisha: ORDER_DISCOUNT,
      collectionDifferencePoisha: poisha(20_000n),
    });
    expect(plan.valuePoisha).toBe(120_000n);
    expect(plan.paidValuePoisha).toBe(100_000n);
  });

  it('refuses pieces the buyer paid nothing for, and pieces the buyer does not hold', () => {
    const free = [lineOf({ id: L1, sku: 'gift', qty: 1, unit: 0n, cost: 5_000n })];
    expect(
      codeOf(() =>
        planExchange({
          lines: free,
          requested: [{ orderLineId: L1, qty: 1 }],
          orderDiscountPoisha: poisha(0n),
        }),
      ),
    ).toBe('TAKEBACK_NOTHING_BACK');
    expect(
      codeOf(() =>
        planExchange({
          lines: KURTIS,
          requested: [{ orderLineId: L1, qty: 3 }],
          orderDiscountPoisha: ORDER_DISCOUNT,
        }),
      ),
    ).toBe('TAKEBACK_LINES_INVALID');
  });

  it('worked example: the swap takes both kurtis back at Tk 1,200 and Tk 640 cost', () => {
    const swap = swapExchange({
      lines: KURTIS,
      takeback: [{ orderLineId: L1, qty: 2 }],
      orderDiscountPoisha: ORDER_DISCOUNT,
      creditPoisha: poisha(100_000n),
    });
    expect(swap.valuePoisha).toBe(120_000n);
    expect(swap.costPoisha).toBe(64_000n);
    expect(swap.collectionSharePoisha).toBe(20_000n);
    expect(swap.allBack).toBe(true);
    expect(swap.lines[0]).toMatchObject({ deliveredQty: 0, returnedQty: 2 });
  });

  it('the leftover is the credit less what the new parcel spent of its exchange credit', () => {
    // Tk 600 of credit, Tk 500 of it fitted on the new order, the delivery applied Tk 450.
    expect(
      exchangeLeftover({
        creditPoisha: poisha(60_000n),
        exchangeCreditPoisha: poisha(50_000n),
        appliedPoisha: poisha(45_000n),
      }),
    ).toEqual({ spentPoisha: 45_000n, leftoverPoisha: 15_000n });
    // A verified bKash payment on top is applied after the credit, never before it.
    expect(
      exchangeLeftover({
        creditPoisha: poisha(60_000n),
        exchangeCreditPoisha: poisha(60_000n),
        appliedPoisha: poisha(80_000n),
      }),
    ).toEqual({ spentPoisha: 60_000n, leftoverPoisha: 0n });
    expect(
      codeOf(() =>
        exchangeLeftover({
          creditPoisha: poisha(10_000n),
          exchangeCreditPoisha: poisha(20_000n),
          appliedPoisha: poisha(0n),
        }),
      ),
    ).toBe('BUYER_CREDIT_INVALID');
  });

  it('what the rider collects: new + charge − credit, never below nothing', () => {
    expect(
      exchangeCollection({
        newNetItemsPoisha: poisha(90_000n),
        deliveryChargePoisha: poisha(13_000n),
        creditPoisha: poisha(60_000n),
      }),
    ).toEqual({ codPoisha: 43_000n, creditUsedPoisha: 60_000n, leftoverPoisha: 0n });
    expect(
      exchangeCollection({
        newNetItemsPoisha: poisha(40_000n),
        deliveryChargePoisha: poisha(13_000n),
        creditPoisha: poisha(60_000n),
      }),
    ).toEqual({ codPoisha: 0n, creditUsedPoisha: 53_000n, leftoverPoisha: 7_000n });
  });

  it('property: the credit is split between the rider and the balance, never lost or doubled', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 50_000n }),
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        (items, charge, credit, extra) => {
          const at = exchangeCollection({
            newNetItemsPoisha: poisha(items),
            deliveryChargePoisha: poisha(charge),
            creditPoisha: poisha(credit),
          });
          expect(at.codPoisha + at.creditUsedPoisha).toBe(items + charge);
          expect(at.creditUsedPoisha + at.leftoverPoisha).toBe(credit);
          expect(at.codPoisha >= 0n && at.leftoverPoisha >= 0n).toBe(true);
          // Delivered whole, with any verified payment on top: the credit used is spent, the
          // rest is the buyer's.
          const after = exchangeLeftover({
            creditPoisha: poisha(credit),
            exchangeCreditPoisha: at.creditUsedPoisha,
            appliedPoisha: poisha(at.creditUsedPoisha + extra),
          });
          expect(after.leftoverPoisha).toBe(at.leftoverPoisha);
          expect(after.spentPoisha + after.leftoverPoisha).toBe(credit);
        },
      ),
    );
  });
});
