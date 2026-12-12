import { poisha } from '@elysium/domain/money';
import {
  TakebackError,
  exchangeCollection,
  planExchange,
  type TakebackLineState,
} from '@elysium/domain/takeback';

import { orderLevelDiscount, type ReturnableOrder } from './customer-return-logic.js';

/**
 * The exchange page's figures (M59, D-1056), worked out by the domain's own `planExchange` and
 * `exchangeCollection`: the functions the server runs when the exchange opens, so the credit the
 * page shows is the one the server fixes and the COD is the exchange parcel's. Pure, for the tests.
 *
 * Only the brand's automatic offers can make the server's COD differ (the new order is priced like
 * any order); the exchange order's own page then shows what it is.
 */

/** A new piece, as the agent priced it. */
export interface ExchangeNewLine {
  readonly skuId: string;
  readonly qty: number;
  readonly unitPricePoisha: string;
  readonly discountPoisha: string;
}

export type ExchangeQuote =
  | {
      readonly ok: true;
      /** What A's delivery booked for the pieces coming back. */
      readonly valuePoisha: string;
      /** Their share of a short collection: what the buyer never paid for them (D-1060). */
      readonly shortPoisha: string;
      /** P: the credit, what the buyer paid for them. */
      readonly creditPoisha: string;
      readonly newItemsPoisha: string;
      readonly deliveryChargePoisha: string;
      /** What the exchange parcel's rider collects. */
      readonly codPoisha: string;
      readonly creditUsedPoisha: string;
      /** What the buyer is owed once the parcel is delivered, as credit or a refund. */
      readonly leftoverPoisha: string;
    }
  | {
      readonly ok: false;
      readonly problem: 'nothing_back' | 'nothing_new' | 'unpaid' | 'lines' | 'price';
    };

/** Σ qty × price − discount over the new pieces, or null when a figure is not a price. */
export function newItemsTotal(lines: readonly ExchangeNewLine[]): bigint | null {
  let total = 0n;
  for (const line of lines) {
    if (!Number.isInteger(line.qty) || line.qty < 1) return null;
    const unit = BigInt(line.unitPricePoisha);
    const discount = BigInt(line.discountPoisha);
    if (unit < 0n || discount < 0n || discount > unit * BigInt(line.qty)) return null;
    total += unit * BigInt(line.qty) - discount;
  }
  return total;
}

export function quoteExchange(
  order: ReturnableOrder,
  picked: Readonly<Record<string, number>>,
  newLines: readonly ExchangeNewLine[],
  deliveryChargePoisha: string,
): ExchangeQuote {
  const requested = Object.entries(picked)
    .filter(([, qty]) => qty > 0)
    .map(([orderLineId, qty]) => ({ orderLineId, qty }));
  if (requested.length === 0) return { ok: false, problem: 'nothing_back' };
  if (newLines.length === 0) return { ok: false, problem: 'nothing_new' };
  const newItems = newItemsTotal(newLines);
  const charge = BigInt(deliveryChargePoisha);
  if (newItems === null || charge < 0n) return { ok: false, problem: 'price' };
  const lines: TakebackLineState[] = order.lines.map((line) => ({
    orderLineId: line.id,
    skuId: line.skuId,
    qty: line.qty,
    deliveredQty: line.deliveredQty,
    returnedQty: line.returnedQty,
    unitPricePoisha: poisha(BigInt(line.unitPricePoisha)),
    lineDiscountPoisha: poisha(BigInt(line.discountPoisha)),
    dispatchUnitCostPoisha: poisha(0n),
  }));
  try {
    const plan = planExchange({
      lines,
      requested,
      orderDiscountPoisha: orderLevelDiscount(order),
      collectionDifferencePoisha: poisha(BigInt(order.collectionDifferencePoisha)),
    });
    const collection = exchangeCollection({
      newNetItemsPoisha: poisha(newItems),
      deliveryChargePoisha: poisha(charge),
      creditPoisha: plan.paidValuePoisha,
    });
    return {
      ok: true,
      valuePoisha: plan.valuePoisha.toString(),
      shortPoisha: plan.collectionSharePoisha.toString(),
      creditPoisha: plan.paidValuePoisha.toString(),
      newItemsPoisha: newItems.toString(),
      deliveryChargePoisha: charge.toString(),
      codPoisha: collection.codPoisha.toString(),
      creditUsedPoisha: collection.creditUsedPoisha.toString(),
      leftoverPoisha: collection.leftoverPoisha.toString(),
    };
  } catch (error) {
    if (!(error instanceof TakebackError)) throw error;
    return {
      ok: false,
      problem: error.code === 'TAKEBACK_NOTHING_BACK' ? 'unpaid' : 'lines',
    };
  }
}

/** A new piece added from the picker: one more of a SKU already chosen, or a new row. */
export function addNewPiece(
  lines: readonly ExchangeNewLine[],
  piece: { readonly skuId: string; readonly unitPricePoisha: string },
): ExchangeNewLine[] {
  const found = lines.find((line) => line.skuId === piece.skuId);
  if (found !== undefined) {
    return lines.map((line) => (line === found ? { ...line, qty: line.qty + 1 } : line));
  }
  return [
    ...lines,
    { skuId: piece.skuId, qty: 1, unitPricePoisha: piece.unitPricePoisha, discountPoisha: '0' },
  ];
}

/** One more or fewer of a new piece; at none the row goes. */
export function stepNewPiece(
  lines: readonly ExchangeNewLine[],
  skuId: string,
  by: number,
): ExchangeNewLine[] {
  return lines.flatMap((line) => {
    if (line.skuId !== skuId) return [line];
    const qty = line.qty + by;
    return qty < 1 ? [] : [{ ...line, qty }];
  });
}
