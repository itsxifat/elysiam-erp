import { poisha, type Poisha } from '@elysium/domain/money';
import {
  TakebackError,
  defaultReturnCharge,
  planCustomerReturn,
  type TakebackLineState,
} from '@elysium/domain/takeback';

/**
 * The customer-return page's figures (M59, D-1054), worked out by the domain's own
 * `planCustomerReturn`: the same function the server runs when the return opens, over the same
 * order, so what the page says the buyer is owed is what the server stores. Pure, for the tests.
 *
 * The console has no dispatch cost (invariant 5) and needs none: only the pieces' value is shown.
 */

export interface ReturnableLine {
  readonly id: string;
  readonly skuId: string;
  readonly qty: number;
  readonly deliveredQty: number;
  readonly returnedQty: number;
  readonly unitPricePoisha: string;
  readonly discountPoisha: string;
}

export interface ReturnableOrder {
  /** The order's whole discount: its lines' own and the order-level part. */
  readonly discountPoisha: string;
  readonly deliveryChargePoisha: string;
  /**
   * What the rider collected short (positive) or over (negative) and no return has taken back
   * yet (D-1060), as the server reads it from the ledger.
   */
  readonly collectionDifferencePoisha: string;
  readonly lines: readonly ReturnableLine[];
}

/** The order-level part of the discount, as the server takes it (`orderLevelDiscount`). */
export function orderLevelDiscount(order: ReturnableOrder): Poisha {
  const onLines = order.lines.reduce((total, line) => total + BigInt(line.discountPoisha), 0n);
  const rest = BigInt(order.discountPoisha) - onLines;
  return poisha(rest > 0n ? rest : 0n);
}

export type ReturnQuote =
  | {
      readonly ok: true;
      readonly valuePoisha: string;
      /** The pieces' share of the collection difference: what the buyer never paid for them. */
      readonly shortPoisha: string;
      /** What the buyer paid for the pieces: their value less that share. */
      readonly paidPoisha: string;
      /** What the return charge is when the agent does not change it: the delivery charge. */
      readonly defaultChargePoisha: string;
      readonly chargePoisha: string;
      readonly owedPoisha: string;
    }
  | { readonly ok: false; readonly problem: 'nothing' | 'charge_too_high' | 'lines' };

/**
 * What a return of these pieces is worth, its charge and what the buyer is owed once every
 * piece is back. `chargePoisha` is the agent's figure, or null for the default.
 */
export function quoteCustomerReturn(
  order: ReturnableOrder,
  picked: Readonly<Record<string, number>>,
  chargePoisha: string | null,
): ReturnQuote {
  const requested = Object.entries(picked)
    .filter(([, qty]) => qty > 0)
    .map(([orderLineId, qty]) => ({ orderLineId, qty }));
  if (requested.length === 0) return { ok: false, problem: 'nothing' };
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
  const orderDiscountPoisha = orderLevelDiscount(order);
  const collectionDifferencePoisha = poisha(BigInt(order.collectionDifferencePoisha));
  try {
    const { paidValuePoisha } = planCustomerReturn({
      lines,
      requested,
      orderDiscountPoisha,
      chargePoisha: poisha(0n),
      collectionDifferencePoisha,
    });
    const fallback = defaultReturnCharge({
      deliveryChargePoisha: poisha(BigInt(order.deliveryChargePoisha)),
      valuePoisha: paidValuePoisha,
    });
    const plan = planCustomerReturn({
      lines,
      requested,
      orderDiscountPoisha,
      chargePoisha: chargePoisha === null ? fallback : poisha(BigInt(chargePoisha)),
      collectionDifferencePoisha,
    });
    return {
      ok: true,
      valuePoisha: plan.valuePoisha.toString(),
      shortPoisha: plan.collectionSharePoisha.toString(),
      paidPoisha: plan.paidValuePoisha.toString(),
      defaultChargePoisha: fallback.toString(),
      chargePoisha: plan.chargePoisha.toString(),
      owedPoisha: plan.owedPoisha.toString(),
    };
  } catch (error) {
    if (!(error instanceof TakebackError)) throw error;
    return {
      ok: false,
      problem: error.code === 'TAKEBACK_CHARGE_INVALID' ? 'charge_too_high' : 'lines',
    };
  }
}

/** One more or one fewer of a line, never below none nor above what the buyer holds. */
export function stepPicked(
  picked: Readonly<Record<string, number>>,
  line: Pick<ReturnableLine, 'id' | 'deliveredQty'>,
  by: number,
): Record<string, number> {
  const next = Math.max(0, Math.min(line.deliveredQty, (picked[line.id] ?? 0) + by));
  return { ...picked, [line.id]: next };
}

/** A scanned piece's line: the first delivered line of that SKU with a piece not yet picked. */
export function lineForScan(
  lines: readonly Pick<ReturnableLine, 'id' | 'skuId' | 'deliveredQty'>[],
  picked: Readonly<Record<string, number>>,
  skuId: string,
): string | null {
  const line = lines.find(
    (candidate) =>
      candidate.skuId === skuId && (picked[candidate.id] ?? 0) < candidate.deliveredQty,
  );
  return line?.id ?? null;
}
