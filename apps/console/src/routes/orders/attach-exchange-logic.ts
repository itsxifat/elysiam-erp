import { poisha } from '@elysium/domain/money';
import {
  TakebackError,
  planCustomerReturn,
  planExchange,
  planExchangeAttach,
  planExchangeDoor,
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

/** The exchange order as the door reads it (D-1072): its lines and what the courier owes. */
export interface DoorParcel {
  /** Its whole discount, its lines' own included. */
  readonly discountPoisha: string;
  /** Its order discount an agent typed: what may have been the exchange's credit. */
  readonly orderDiscountPoisha: string;
  readonly courierOwedPoisha: string | null;
  readonly lines: readonly {
    readonly orderLineId: string;
    readonly skuId: string;
    readonly qty: number;
    readonly deliveredQty: number;
    readonly returnedQty: number;
    readonly unitPricePoisha: string;
    readonly discountPoisha: string;
  }[];
}

export type DoorQuote =
  | {
      readonly ok: true;
      /** What the buyer paid for the original's pieces back. */
      readonly oldPaidPoisha: string;
      /** What the exchange order's delivery booked for its pieces back. */
      readonly refusedValuePoisha: string;
      /** The buyer's credit: both. */
      readonly creditPoisha: string;
      /** The exchange order's discount that was the credit. */
      readonly creditUsedPoisha: string;
      /** What the courier owes for the parcel less what its rider collected. */
      readonly uncollectedPoisha: string;
      /** What neither covered: the brand's loss. */
      readonly shortPoisha: string;
      /** The buyer's once the bag is received. */
      readonly leftoverPoisha: string;
    }
  | {
      readonly ok: false;
      readonly problem:
        | 'no_order'
        | 'nothing_back'
        | 'unpaid'
        | 'lines'
        | 'over_discount'
        | 'over_collected'
        | 'same_item'
        | 'all_new';
    };

const picks = (picked: Readonly<Record<string, number>>) =>
  Object.entries(picked)
    .filter(([, qty]) => qty > 0)
    .map(([orderLineId, qty]) => ({ orderLineId, qty }));

/**
 * The door's figures (D-1072), by the domain's own `planExchange`, `planCustomerReturn` and
 * `planExchangeDoor`, the functions the server runs: the original's pieces back, the exchange
 * order's pieces refused at the door (worth what its delivery booked once its typed discount is the
 * credit) and what its rider collected. `collectedPoisha` left out: what the courier owes.
 */
export function quoteDoor(
  order: ReturnableOrder,
  picked: Readonly<Record<string, number>>,
  parcel: DoorParcel | null,
  pickedNew: Readonly<Record<string, number>>,
  options: { readonly creditUsedPoisha?: string; readonly collectedPoisha?: string } = {},
): DoorQuote {
  if (parcel === null) return { ok: false, problem: 'no_order' };
  const requested = picks(picked);
  if (requested.length === 0) return { ok: false, problem: 'nothing_back' };
  const refused = picks(pickedNew);
  const oldSkus = new Set(
    requested.map((entry) => order.lines.find((line) => line.id === entry.orderLineId)?.skuId),
  );
  const newLine = (id: string) => parcel.lines.find((line) => line.orderLineId === id);
  if (refused.some((entry) => oldSkus.has(newLine(entry.orderLineId)?.skuId))) {
    return { ok: false, problem: 'same_item' };
  }
  const heldNew = parcel.lines.reduce((sum, line) => sum + line.deliveredQty, 0);
  if (refused.length > 0 && refused.reduce((sum, entry) => sum + entry.qty, 0) >= heldNew) {
    return { ok: false, problem: 'all_new' };
  }
  const typed = BigInt(parcel.orderDiscountPoisha);
  const used = options.creditUsedPoisha === undefined ? typed : BigInt(options.creditUsedPoisha);
  if (used > typed) return { ok: false, problem: 'over_discount' };
  const owed = BigInt(parcel.courierOwedPoisha ?? '0');
  const collected = options.collectedPoisha === undefined ? owed : BigInt(options.collectedPoisha);
  if (collected > owed) return { ok: false, problem: 'over_collected' };
  const oldLines: TakebackLineState[] = order.lines.map((line) => ({
    orderLineId: line.id,
    skuId: line.skuId,
    qty: line.qty,
    deliveredQty: line.deliveredQty,
    returnedQty: line.returnedQty,
    unitPricePoisha: poisha(BigInt(line.unitPricePoisha)),
    lineDiscountPoisha: poisha(BigInt(line.discountPoisha)),
    dispatchUnitCostPoisha: poisha(0n),
  }));
  const newLines: TakebackLineState[] = parcel.lines.map((line) => ({
    orderLineId: line.orderLineId,
    skuId: line.skuId,
    qty: line.qty,
    deliveredQty: line.deliveredQty,
    returnedQty: line.returnedQty,
    unitPricePoisha: poisha(BigInt(line.unitPricePoisha)),
    lineDiscountPoisha: poisha(BigInt(line.discountPoisha)),
    dispatchUnitCostPoisha: poisha(0n),
  }));
  const onNewLines = parcel.lines.reduce((sum, line) => sum + BigInt(line.discountPoisha), 0n);
  const newOrderLevel = BigInt(parcel.discountPoisha) - onNewLines;
  try {
    const old = planExchange({
      lines: oldLines,
      requested,
      orderDiscountPoisha: orderLevelDiscount(order),
      collectionDifferencePoisha: poisha(BigInt(order.collectionDifferencePoisha)),
    });
    const fresh =
      refused.length === 0
        ? null
        : planCustomerReturn({
            lines: newLines,
            requested: refused,
            orderDiscountPoisha: poisha(newOrderLevel - used > 0n ? newOrderLevel - used : 0n),
            chargePoisha: poisha(0n),
          });
    const door = planExchangeDoor({
      oldPaidPoisha: old.paidValuePoisha,
      refusedValuePoisha: fresh?.paidValuePoisha ?? poisha(0n),
      typedDiscountPoisha: poisha(typed),
      creditUsedPoisha: poisha(used),
      courierOwedPoisha: poisha(owed),
      collectedPoisha: poisha(collected),
    });
    return {
      ok: true,
      oldPaidPoisha: old.paidValuePoisha.toString(),
      refusedValuePoisha: (fresh?.paidValuePoisha ?? 0n).toString(),
      creditPoisha: door.creditPoisha.toString(),
      creditUsedPoisha: door.creditUsedPoisha.toString(),
      uncollectedPoisha: door.uncollectedPoisha.toString(),
      shortPoisha: door.shortPoisha.toString(),
      leftoverPoisha: door.leftoverPoisha.toString(),
    };
  } catch (error) {
    if (!(error instanceof TakebackError)) throw error;
    return {
      ok: false,
      problem: error.code === 'TAKEBACK_NOTHING_BACK' ? 'unpaid' : 'lines',
    };
  }
}
