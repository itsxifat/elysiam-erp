import { describe, expect, it } from 'vitest';

import {
  everyHeldPiece,
  quoteAttach,
  quoteDoor,
  type DoorParcel,
} from './attach-exchange-logic.js';
import type { ReturnableOrder } from './customer-return-logic.js';

const LINE = '0b8f8a52-6a41-4a3f-9d3e-5f3a6f1b0a01';

/** Three half-sleeve shirts at Tk 499, Tk 100 delivery, all delivered. */
const ORDER: ReturnableOrder = {
  discountPoisha: '0',
  deliveryChargePoisha: '10000',
  collectionDifferencePoisha: '0',
  lines: [
    {
      id: LINE,
      skuId: 'sku-shirt-xl',
      qty: 3,
      deliveredQty: 3,
      returnedQty: 0,
      unitPricePoisha: '49900',
      discountPoisha: '0',
    },
  ],
};

describe('quoteAttach (D-1070)', () => {
  it('all three back against an order discount of all three: nothing is left for the buyer', () => {
    expect(quoteAttach(ORDER, { [LINE]: 3 }, '149700')).toEqual({
      ok: true,
      valuePoisha: '149700',
      shortPoisha: '0',
      creditPoisha: '149700',
      creditUsedPoisha: '149700',
      leftoverPoisha: '0',
      discountLeftPoisha: '0',
    });
  });

  it('a discount smaller than the credit: the rest is the buyer’s', () => {
    expect(quoteAttach(ORDER, { [LINE]: 3 }, '100000')).toMatchObject({
      ok: true,
      creditUsedPoisha: '100000',
      leftoverPoisha: '49700',
      discountLeftPoisha: '0',
    });
  });

  it('a discount larger than the credit: the rest stays a discount', () => {
    expect(quoteAttach(ORDER, { [LINE]: 1 }, '60000')).toMatchObject({
      ok: true,
      creditPoisha: '49900',
      creditUsedPoisha: '49900',
      leftoverPoisha: '0',
      discountLeftPoisha: '10100',
    });
  });

  it('takes the agent’s figure, and refuses one above the discount or the credit', () => {
    expect(quoteAttach(ORDER, { [LINE]: 1 }, '49900', '40000')).toMatchObject({
      ok: true,
      creditUsedPoisha: '40000',
      leftoverPoisha: '9900',
      discountLeftPoisha: '9900',
    });
    expect(quoteAttach(ORDER, { [LINE]: 1 }, '30000', '30001')).toEqual({
      ok: false,
      problem: 'over_discount',
    });
    expect(quoteAttach(ORDER, { [LINE]: 1 }, '60000', '50000')).toEqual({
      ok: false,
      problem: 'over_credit',
    });
  });

  it('asks for the order and the pieces first', () => {
    expect(quoteAttach(ORDER, { [LINE]: 3 }, null)).toEqual({ ok: false, problem: 'no_order' });
    expect(quoteAttach(ORDER, {}, '149700')).toEqual({ ok: false, problem: 'nothing_back' });
    expect(quoteAttach(ORDER, { [LINE]: 4 }, '149700')).toEqual({ ok: false, problem: 'lines' });
  });
});

describe('everyHeldPiece', () => {
  it('chooses every piece the buyer holds and none they do not', () => {
    expect(
      everyHeldPiece([
        { id: 'a', deliveredQty: 3 },
        { id: 'b', deliveredQty: 0 },
      ]),
    ).toEqual({ a: 3 });
  });
});

describe('quoteDoor (D-1072)', () => {
  // ELY-2612-00018: 0160-XL and 0295-XL at Tk 499; -00377: 0221-XL and 0224-XL at Tk 499, its COD
  // booked as Tk 1,098 and cut to Tk 100 at the courier.
  const A1 = '0b8f8a52-6a41-4a3f-9d3e-5f3a6f1b0a11';
  const A2 = '0b8f8a52-6a41-4a3f-9d3e-5f3a6f1b0a12';
  const B1 = '0b8f8a52-6a41-4a3f-9d3e-5f3a6f1b0a21';
  const B2 = '0b8f8a52-6a41-4a3f-9d3e-5f3a6f1b0a22';
  const shirt = (id: string, skuId: string) => ({
    id,
    skuId,
    qty: 1,
    deliveredQty: 1,
    returnedQty: 0,
    unitPricePoisha: '49900',
    discountPoisha: '0',
  });
  const original: ReturnableOrder = {
    discountPoisha: '0',
    deliveryChargePoisha: '8000',
    collectionDifferencePoisha: '0',
    lines: [shirt(A1, '0160-xl'), shirt(A2, '0295-xl')],
  };
  const parcel: DoorParcel = {
    discountPoisha: '0',
    orderDiscountPoisha: '0',
    courierOwedPoisha: '109800',
    lines: [shirt(B1, '0221-xl'), shirt(B2, '0224-xl')].map(({ id, ...line }) => ({
      ...line,
      orderLineId: id,
    })),
  };

  it('one shirt back from each, Tk 100 collected: nothing either way', () => {
    expect(
      quoteDoor(original, { [A1]: 1 }, parcel, { [B2]: 1 }, { collectedPoisha: '10000' }),
    ).toEqual({
      ok: true,
      oldPaidPoisha: '49900',
      refusedValuePoisha: '49900',
      creditPoisha: '99800',
      creditUsedPoisha: '0',
      uncollectedPoisha: '99800',
      shortPoisha: '0',
      leftoverPoisha: '0',
    });
  });

  it('the whole COD collected: the buyer is owed both shirts', () => {
    expect(quoteDoor(original, { [A1]: 1 }, parcel, { [B2]: 1 })).toMatchObject({
      ok: true,
      uncollectedPoisha: '0',
      leftoverPoisha: '99800',
    });
  });

  it('names what cannot be settled at the door', () => {
    expect(quoteDoor(original, {}, parcel, { [B2]: 1 })).toEqual({
      ok: false,
      problem: 'nothing_back',
    });
    expect(quoteDoor(original, { [A1]: 1 }, null, {})).toEqual({ ok: false, problem: 'no_order' });
    expect(quoteDoor(original, { [A1]: 1 }, parcel, { [B1]: 1, [B2]: 1 })).toEqual({
      ok: false,
      problem: 'all_new',
    });
    expect(quoteDoor(original, { [A1]: 1 }, parcel, {}, { collectedPoisha: '109801' })).toEqual({
      ok: false,
      problem: 'over_collected',
    });
    const sameItem: DoorParcel = {
      ...parcel,
      lines: parcel.lines.map((line) =>
        line.orderLineId === B2 ? { ...line, skuId: '0160-xl' } : line,
      ),
    };
    expect(quoteDoor(original, { [A1]: 1 }, sameItem, { [B2]: 1 })).toEqual({
      ok: false,
      problem: 'same_item',
    });
  });
});
