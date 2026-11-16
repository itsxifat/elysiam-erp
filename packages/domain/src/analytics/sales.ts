import type { IsoDate } from '../dates/index.js';

/**
 * Sales: what the staff sold each day (D-1032).
 *
 * An order is sold on the Asia/Dhaka day it was first confirmed (invariant 8), by the person
 * who confirmed it, at its goods value after discounts and without the delivery charge: the
 * same measure as delivered revenue (D-255), so the two compare like for like. It counts only
 * while it is not cancelled, so an order cancelled a week later drops out of the day it was
 * sold on. A return does not take it out: the sale was made, and the return shows in the
 * return rate and in delivered revenue.
 *
 * Delivered revenue is the other side of the same orders: the money, on the day the parcel
 * reached the buyer. Sales say what the desk did today; delivered revenue says what came in.
 *
 * The rows arrive already summed per day and confirmer (the orders module owns the orders,
 * invariant 12); this folds them into the period's total, each day and each person, exactly
 * in integers (invariant 1).
 */

export interface SalesRow {
  readonly businessDate: IsoDate;
  /** Who confirmed the orders; null where no confirmer was recorded (an imported order). */
  readonly userId: string | null;
  readonly orders: number;
  readonly valuePoisha: bigint;
}

export interface SalesFigure {
  readonly orders: number;
  readonly valuePoisha: bigint;
}

export const NO_SALES: SalesFigure = { orders: 0, valuePoisha: 0n };

export interface SalesSummary {
  readonly total: SalesFigure;
  /** Every day asked for, in the order asked, zeros included. */
  readonly byDay: readonly (SalesFigure & { readonly date: IsoDate })[];
  /** Each confirmer, the highest value first (then by user id, so the order is stable). */
  readonly byUser: readonly (SalesFigure & { readonly userId: string })[];
  /** Orders with no recorded confirmer: in the total, in no one's row. */
  readonly unattributed: SalesFigure;
}

function add(a: SalesFigure, b: SalesFigure): SalesFigure {
  return { orders: a.orders + b.orders, valuePoisha: a.valuePoisha + b.valuePoisha };
}

/**
 * The period's sales from per-day, per-confirmer rows. A row dated outside `days` is left
 * out of everything, so the total is always the sum of the days and of the people.
 */
export function summariseSales(rows: readonly SalesRow[], days: readonly IsoDate[]): SalesSummary {
  const wanted = new Set<string>(days);
  const byDate = new Map<string, SalesFigure>();
  const byUser = new Map<string, SalesFigure>();
  let total = NO_SALES;
  let unattributed = NO_SALES;
  for (const row of rows) {
    if (!wanted.has(row.businessDate)) continue;
    const figure: SalesFigure = { orders: row.orders, valuePoisha: row.valuePoisha };
    total = add(total, figure);
    byDate.set(row.businessDate, add(byDate.get(row.businessDate) ?? NO_SALES, figure));
    if (row.userId === null) unattributed = add(unattributed, figure);
    else byUser.set(row.userId, add(byUser.get(row.userId) ?? NO_SALES, figure));
  }
  return {
    total,
    byDay: days.map((date) => ({ date, ...(byDate.get(date) ?? NO_SALES) })),
    byUser: [...byUser.entries()]
      .map(([userId, figure]) => ({ userId, ...figure }))
      .sort((a, b) =>
        a.valuePoisha === b.valuePoisha
          ? a.userId.localeCompare(b.userId)
          : a.valuePoisha > b.valuePoisha
            ? -1
            : 1,
      ),
    unattributed,
  };
}
