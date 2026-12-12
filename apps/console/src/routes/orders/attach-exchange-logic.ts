import { poisha } from '@elysium/domain/money';
import {
  TakebackError,
  planExchange,
  planExchangeAttach,
  type TakebackLineState,
} from '@elysium/domain/takeback';

import { orderLevelDiscount, type ReturnableOrder } from './customer-return-logic.js';

/**
 * The attach page's figures (D-1070), worked out by the domain's own `planExchange` and
 * `planExchangeAttach`: the functions the server runs when the order is attached, so the credit,
 * the part of the exchange order's discount that was that credit, and what is left for the buyer
 * are the ones the server stores. Pure, for the tests.
 */

export type AttachQuote =
  | {
      readonly ok: true;
      /** What the original's delivery booked for the pieces coming back. */
      readonly valuePoisha: string;
      /** Their share of a short collection: what the buyer never paid for them (D-1060). */
      readonly shortPoisha: string;
      /** P: the credit, what the buyer paid for them. */
      readonly creditPoisha: string;
      /** U: the part of the exchange order's discount that was the credit. */
      readonly creditUsedPoisha: string;
      /** P − U: what the buyer is owed once the pieces are back. */
      readonly leftoverPoisha: string;
      /** What stays a discount on the exchange order. */
      readonly discountLeftPoisha: string;
    }
  | {
      readonly ok: false;
      readonly problem:
        'no_order' | 'nothing_back' | 'unpaid' | 'lines' | 'over_discount' | 'over_credit';
    };

/**
 * `creditUsedPoisha` left out: as much of the discount as the credit allows, the server's default.
 * `orderDiscountPoisha` null: no exchange order chosen yet.
 */
export function quoteAttach(
  order: ReturnableOrder,
  picked: Readonly<Record<string, number>>,
  orderDiscountPoisha: string | null,
  creditUsedPoisha?: string,
): AttachQuote {
  if (orderDiscountPoisha === null) return { ok: false, problem: 'no_order' };
  const requested = Object.entries(picked)
    .filter(([, qty]) => qty > 0)
    .map(([orderLineId, qty]) => ({ orderLineId, qty }));
  if (requested.length === 0) return { ok: false, problem: 'nothing_back' };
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
    const discount = BigInt(orderDiscountPoisha);
    if (creditUsedPoisha !== undefined) {
      const used = BigInt(creditUsedPoisha);
      if (used > discount) return { ok: false, problem: 'over_discount' };
      if (used > plan.paidValuePoisha) return { ok: false, problem: 'over_credit' };
    }
    const attach = planExchangeAttach({
      creditPoisha: plan.paidValuePoisha,
      orderDiscountPoisha: poisha(discount),
      creditUsedPoisha:
        creditUsedPoisha === undefined ? undefined : poisha(BigInt(creditUsedPoisha)),
    });
    return {
      ok: true,
      valuePoisha: plan.valuePoisha.toString(),
      shortPoisha: plan.collectionSharePoisha.toString(),
      creditPoisha: plan.paidValuePoisha.toString(),
      creditUsedPoisha: attach.creditUsedPoisha.toString(),
      leftoverPoisha: attach.leftoverPoisha.toString(),
      discountLeftPoisha: attach.discountLeftPoisha.toString(),
    };
  } catch (error) {
    if (!(error instanceof TakebackError)) throw error;
    return {
      ok: false,
      problem: error.code === 'TAKEBACK_NOTHING_BACK' ? 'unpaid' : 'lines',
    };
  }
}

/** Every piece the buyer still holds, chosen: an old exchange usually took them all back. */
export function everyHeldPiece(
  lines: readonly {
    readonly id: string;
    readonly deliveredQty: number;
  }[],
): Record<string, number> {
  const picked: Record<string, number> = {};
  for (const line of lines) if (line.deliveredQty > 0) picked[line.id] = line.deliveredQty;
  return picked;
}
