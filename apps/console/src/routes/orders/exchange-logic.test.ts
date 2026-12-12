import { describe, expect, it } from 'vitest';

import type { ReturnableOrder } from './customer-return-logic.js';
import {
  addNewPiece,
  newItemsTotal,
  quoteExchange,
  stepNewPiece,
  type ExchangeNewLine,
} from './exchange-logic.js';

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

const SHIRT_L = (unitPricePoisha: string, qty = 1): ExchangeNewLine => ({
  skuId: 'sku-shirt-l',
  qty,
  unitPricePoisha,
  discountPoisha: '0',
});

describe('quoteExchange (D-1056)', () => {
  it('a dearer piece: the rider collects the difference and the delivery charge', () => {
    // Credit Tk 1,500; a Tk 2,000 shirt and Tk 60 delivery → COD Tk 560.
    expect(quoteExchange(ORDER, { [LINE_A]: 1 }, [SHIRT_L('200000')], '6000')).toEqual({
      ok: true,
      valuePoisha: '150000',
      shortPoisha: '0',
      creditPoisha: '150000',
      newItemsPoisha: '200000',
      deliveryChargePoisha: '6000',
      codPoisha: '56000',
      creditUsedPoisha: '150000',
      leftoverPoisha: '0',
    });
  });

  it('a cheaper piece: nothing to collect, and the buyer is owed the rest', () => {
    // Credit Tk 1,500; a Tk 1,000 shirt and Tk 60 delivery → COD 0, Tk 440 left over.
    expect(quoteExchange(ORDER, { [LINE_A]: 1 }, [SHIRT_L('100000')], '6000')).toMatchObject({
      ok: true,
      codPoisha: '0',
      creditUsedPoisha: '106000',
      leftoverPoisha: '44000',
    });
  });

  it('gives only what the buyer paid for the pieces when the rider collected short (D-1060)', () => {
    // Tk 200 short on Tk 3,500 of items: a shirt's share is Tk 85.71, so the credit is Tk 1,414.29.
    const short: ReturnableOrder = { ...ORDER, collectionDifferencePoisha: '20000' };
    expect(quoteExchange(short, { [LINE_A]: 1 }, [SHIRT_L('150000')], '6000')).toMatchObject({
      ok: true,
      shortPoisha: '8571',
      creditPoisha: '141429',
      codPoisha: '14571',
    });
  });

  it('says what is missing or wrong', () => {
    expect(quoteExchange(ORDER, {}, [SHIRT_L('100000')], '6000')).toEqual({
      ok: false,
      problem: 'nothing_back',
    });
    expect(quoteExchange(ORDER, { [LINE_A]: 1 }, [], '6000')).toEqual({
      ok: false,
      problem: 'nothing_new',
    });
    expect(quoteExchange(ORDER, { [LINE_A]: 1 }, [SHIRT_L('-1')], '6000')).toEqual({
      ok: false,
      problem: 'price',
    });
    expect(quoteExchange(ORDER, { [LINE_A]: 3 }, [SHIRT_L('100000')], '6000')).toEqual({
      ok: false,
      problem: 'lines',
    });
    // A free piece gives no credit: an exchange of it is refused, as the server refuses it.
    const free: ReturnableOrder = {
      ...ORDER,
      lines: [{ ...ORDER.lines[1]!, unitPricePoisha: '0' }],
    };
    expect(quoteExchange(free, { [LINE_B]: 1 }, [SHIRT_L('100000')], '6000')).toEqual({
      ok: false,
      problem: 'unpaid',
    });
  });

  it('never collects below nothing, and the credit is always used or left over', () => {
    // Every mix of pieces back, against new pieces from free to dearer than all of them.
    for (const shirts of [1, 2]) {
      for (const caps of [0, 1]) {
        for (const unit of [0, 1, 49_999, 150_000, 200_001, 500_000]) {
          for (const qty of [1, 3]) {
            for (const charge of [0, 6_000, 13_000]) {
              const quote = quoteExchange(
                ORDER,
                { [LINE_A]: shirts, [LINE_B]: caps },
                [SHIRT_L(String(unit), qty)],
                String(charge),
              );
              if (!quote.ok) throw new Error(quote.problem);
              const payable = BigInt(unit * qty + charge);
              expect(BigInt(quote.codPoisha) >= 0n).toBe(true);
              expect(BigInt(quote.codPoisha) + BigInt(quote.creditUsedPoisha)).toBe(payable);
              expect(BigInt(quote.creditUsedPoisha) + BigInt(quote.leftoverPoisha)).toBe(
                BigInt(quote.creditPoisha),
              );
            }
          }
        }
      }
    }
  });
});

describe('the new pieces', () => {
  it('adds a piece, steps it and drops it at none', () => {
    const one = addNewPiece([], { skuId: 'sku-shirt-l', unitPricePoisha: '150000' });
    expect(one).toEqual([SHIRT_L('150000')]);
    const two = addNewPiece(one, { skuId: 'sku-shirt-l', unitPricePoisha: '150000' });
    expect(two).toEqual([SHIRT_L('150000', 2)]);
    expect(stepNewPiece(two, 'sku-shirt-l', -1)).toEqual([SHIRT_L('150000')]);
    expect(stepNewPiece(one, 'sku-shirt-l', -1)).toEqual([]);
  });

  it('totals qty × price less discount, refusing what is not a price', () => {
    expect(
      newItemsTotal([SHIRT_L('150000', 2), { ...SHIRT_L('50000'), discountPoisha: '5000' }]),
    ).toBe(345_000n);
    expect(newItemsTotal([{ ...SHIRT_L('1000'), discountPoisha: '1001' }])).toBeNull();
    expect(newItemsTotal([SHIRT_L('1000', 0)])).toBeNull();
  });
});
