import { describe, expect, it } from 'vitest';

import { everyHeldPiece, quoteAttach } from './attach-exchange-logic.js';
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
