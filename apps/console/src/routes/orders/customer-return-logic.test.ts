import { describe, expect, it } from 'vitest';

import {
  lineForScan,
  orderLevelDiscount,
  quoteCustomerReturn,
  stepPicked,
  type ReturnableOrder,
} from './customer-return-logic.js';

const LINE_A = '0b8f8a52-6a41-4a3f-9d3e-5f3a6f1b0a01';
const LINE_B = '0b8f8a52-6a41-4a3f-9d3e-5f3a6f1b0a02';

/** Two shirts at Tk 1,500 and a cap at Tk 500, Tk 60 delivery, everything delivered. */
const ORDER: ReturnableOrder = {
  discountPoisha: '0',
  deliveryChargePoisha: '6000',
  collectionDifferencePoisha: '0',
  lines: [
    {
      id: LINE_A,
      skuId: 'sku-shirt',
      qty: 2,
      deliveredQty: 2,
      returnedQty: 0,
      unitPricePoisha: '150000',
      discountPoisha: '0',
    },
    {
      id: LINE_B,
      skuId: 'sku-cap',
      qty: 1,
      deliveredQty: 1,
      returnedQty: 0,
      unitPricePoisha: '50000',
      discountPoisha: '0',
    },
  ],
};

describe('quoteCustomerReturn', () => {
  it('charges the delivery charge by default and owes the rest', () => {
    expect(quoteCustomerReturn(ORDER, { [LINE_A]: 1 }, null)).toEqual({
      ok: true,
      valuePoisha: '150000',
      shortPoisha: '0',
      paidPoisha: '150000',
      defaultChargePoisha: '6000',
      chargePoisha: '6000',
      owedPoisha: '144000',
    });
  });

  it('never owes what the rider did not collect, as the server books it (D-1060)', () => {
    // Tk 200 short on Tk 3,500 of items: a shirt's share is Tk 1,500 / 3,500 of it.
    const short: ReturnableOrder = { ...ORDER, collectionDifferencePoisha: '20000' };
    expect(quoteCustomerReturn(short, { [LINE_A]: 1 }, null)).toEqual({
      ok: true,
      valuePoisha: '150000',
      shortPoisha: '8571',
      paidPoisha: '141429',
      defaultChargePoisha: '6000',
      chargePoisha: '6000',
      owedPoisha: '135429',
    });
    // Every piece back carries all of it.
    expect(quoteCustomerReturn(short, { [LINE_A]: 2, [LINE_B]: 1 }, '0')).toMatchObject({
      ok: true,
      shortPoisha: '20000',
      owedPoisha: '330000',
    });
    // A charge above what was paid for the cap (Tk 500 less its Tk 28.57) is refused.
    expect(quoteCustomerReturn(short, { [LINE_B]: 1 }, '47144')).toEqual({
      ok: false,
      problem: 'charge_too_high',
    });
  });

  it('takes the agent’s charge, and refuses one above the pieces’ value', () => {
    expect(quoteCustomerReturn(ORDER, { [LINE_B]: 1 }, '0')).toMatchObject({
      ok: true,
      chargePoisha: '0',
      owedPoisha: '50000',
    });
    expect(quoteCustomerReturn(ORDER, { [LINE_B]: 1 }, '50001')).toEqual({
      ok: false,
      problem: 'charge_too_high',
    });
  });

  it('never charges more than the pieces are worth by default', () => {
    const cheap: ReturnableOrder = { ...ORDER, deliveryChargePoisha: '90000' };
    expect(quoteCustomerReturn(cheap, { [LINE_B]: 1 }, null)).toMatchObject({
      ok: true,
      chargePoisha: '50000',
      owedPoisha: '0',
    });
  });

  it('shares an order-level discount across the pieces as the server does', () => {
    // Tk 350 off the order: the shirts carry 300 of it and the cap 50, by value.
    const discounted: ReturnableOrder = { ...ORDER, discountPoisha: '35000' };
    expect(orderLevelDiscount(discounted)).toBe(35_000n);
    expect(quoteCustomerReturn(discounted, { [LINE_A]: 2 }, '0')).toMatchObject({
      ok: true,
      valuePoisha: '270000',
    });
  });

  it('says when nothing is picked or a line has fewer pieces than asked', () => {
    expect(quoteCustomerReturn(ORDER, {}, null)).toEqual({ ok: false, problem: 'nothing' });
    expect(quoteCustomerReturn(ORDER, { [LINE_B]: 2 }, null)).toEqual({
      ok: false,
      problem: 'lines',
    });
  });
});

describe('picking pieces', () => {
  it('steps within what the buyer holds', () => {
    const line = { id: LINE_A, deliveredQty: 2 };
    let picked = stepPicked({}, line, 1);
    picked = stepPicked(picked, line, 1);
    picked = stepPicked(picked, line, 1);
    expect(picked[LINE_A]).toBe(2);
    expect(stepPicked(picked, line, -5)[LINE_A]).toBe(0);
  });

  it('finds a scanned piece’s line until all of that SKU is picked', () => {
    expect(lineForScan(ORDER.lines, {}, 'sku-shirt')).toBe(LINE_A);
    expect(lineForScan(ORDER.lines, { [LINE_A]: 2 }, 'sku-shirt')).toBeNull();
    expect(lineForScan(ORDER.lines, {}, 'sku-unknown')).toBeNull();
  });
});
