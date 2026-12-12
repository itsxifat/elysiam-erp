import { add, allocate, mulQty, sub, sum, ZERO, type Poisha } from '../money/index.js';
import type { BuyerStatsDelta } from './buyers.js';
import { OrderError, transitionFor, type OrderStatus, type OrderTrigger } from './state.js';
import { applicableAdvance, computePartialDelivery } from './totals.js';

/**
 * A courier outcome review (M58, D-1037 to D-1045).
 *
 * Steadfast says "partially delivered" whenever its rider collected anything, most often only the
 * delivery charge with every piece coming back, and "cancelled" when nothing was collected. Its
 * partial carries the full COD as the amount (D-1031). So a courier's partial or return opens a
 * review: a person calls the buyer and records what really happened at the door, and that is what
 * is booked.
 *
 * Four outcomes:
 *
 * - **took_all**: every piece kept, at whatever price the buyer paid in the end;
 * - **took_some**: some pieces kept, priced again (an offer the kept pieces no longer qualify
 *   for falls away, a flash price or a typed price may apply);
 * - **paid_return**: every piece back, the buyer paid (part of) the delivery charge;
 * - **returned**: every piece back, nothing paid.
 *
 * What is booked follows §7's own rules:
 *
 * - kept pieces are revenue at the order's own terms (`computePartialDelivery`), and the
 *   difference between that and what the buyer paid for them goes to Sales discounts with the
 *   reason (the existing collection-difference rule, D-924);
 * - the delivery charge the buyer paid is delivery income (D-1039), never Sales discounts;
 * - the advance is applied as the delivery journal applies it (`applicableAdvance`), so what the
 *   rider collected plus the advance is what the journal holds.
 *
 * Pure: the server supplies the order's lines, the prices it checked and the offers' discount.
 */

export const REVIEW_KINDS = ['partial', 'return'] as const;
/** What the courier said: a partial delivery, or the parcel coming back. */
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_OUTCOMES = ['took_all', 'took_some', 'paid_return', 'returned'] as const;
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];

export function isReviewOutcome(value: unknown): value is ReviewOutcome {
  return typeof value === 'string' && (REVIEW_OUTCOMES as readonly string[]).includes(value);
}

/**
 * Where a kept line's unit price came from. `order` keeps the line's own price and its own
 * discount; any other source is the price the buyer paid for each piece, before offers.
 */
export const REVIEW_PRICE_SOURCES = ['order', 'regular', 'flash', 'typed'] as const;
export type ReviewPriceSource = (typeof REVIEW_PRICE_SOURCES)[number];

/** The statuses a review can be saved on. A pending, confirmed, packed or cancelled order has no courier outcome. */
export const REVIEWABLE_STATUSES: readonly OrderStatus[] = [
  'shipped',
  'partially_delivered',
  'delivered',
  'return_in_transit',
  'returned',
];

/** An order line as it stands. */
export interface ReviewOrderLine {
  readonly skuId: string;
  readonly qty: number;
  readonly unitPricePoisha: Poisha;
  readonly lineDiscountPoisha: Poisha;
  /** As booked now: zero on a shipped order. */
  readonly deliveredQty: number;
  /** Already back at the return station. */
  readonly returnedQty: number;
}

/** What the person recorded for one line. */
export interface ReviewLineChoice {
  readonly skuId: string;
  readonly keptQty: number;
  readonly priceSource: ReviewPriceSource;
  /**
   * The price of one kept piece before offers. For `order` it must be the line's own price (the
   * server checks); the line's own discount then follows the kept pieces.
   */
  readonly unitPricePoisha: Poisha;
}

export interface ReviewInput {
  readonly kind: ReviewKind;
  readonly orderStatus: OrderStatus;
  /** The parcel is on its way back and has no previous booking to reverse. */
  readonly unbookedReturn?: boolean;
  readonly outcome: ReviewOutcome;
  readonly lines: readonly ReviewOrderLine[];
  readonly choices: readonly ReviewLineChoice[];
  /** The order-level discount the order carries (its whole discount less its lines' own). */
  readonly orderDiscountPoisha: Poisha;
  /** The order's delivery charge. */
  readonly deliveryChargePoisha: Poisha;
  /** What the buyer paid for delivery at the door. */
  readonly deliveryPaidPoisha: Poisha;
  /** What the chosen offers take off the kept pieces, as the promo engine priced them. */
  readonly offerDiscountPoisha: Poisha;
  /** The person's own discount on the kept pieces, beside the offers. */
  readonly typedDiscountPoisha: Poisha;
  /** The order's advance column: verified advances and any exchange credit. */
  readonly advancePaidPoisha: Poisha;
  /** A return reason code, when anything was not kept. Checked against the list by the caller. */
  readonly returnReason: string | null;
  /** The person's note. Required for a delivery charge above the order's. */
  readonly note: string | null;
}

export interface ReviewTotals {
  readonly keptUnits: number;
  readonly orderedUnits: number;
  /** The kept pieces at the order's own terms: what §7 books as revenue. Zero when nothing was kept. */
  readonly bookedNetPoisha: Poisha;
  /** The kept pieces at the chosen prices, including any original discounts kept. */
  readonly pricedPoisha: Poisha;
  readonly offerDiscountPoisha: Poisha;
  readonly typedDiscountPoisha: Poisha;
  /** What the buyer paid for the kept pieces. */
  readonly goodsPoisha: Poisha;
  readonly deliveryPaidPoisha: Poisha;
  /** The advance as the delivery journal applies it. */
  readonly advanceAppliedPoisha: Poisha;
  /** What the rider collected: goods + delivery − advance. The parcel's collected amount. */
  readonly totalPaidPoisha: Poisha;
  /**
   * Booked terms less what was paid for the goods: positive is a discount the buyer got, negative
   * is more than the order's terms (a lost offer). Sales discounts, with the reason.
   */
  readonly goodsDifferencePoisha: bigint;
}

const MAX_NOTE = 500;

function assertPieces(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new OrderError('ORDER_LINES_INVALID', `${what} must be a whole number of pieces.`);
  }
}

/** Kept pieces on a line, from the person's choices (zero for a line they did not mention). */
function keptOf(choices: readonly ReviewLineChoice[], skuId: string): ReviewLineChoice | undefined {
  return choices.find((choice) => choice.skuId === skuId);
}

/**
 * Refuse an outcome that cannot be true of this order, with the reason a person can act on.
 *
 * - each kept count is a whole number no larger than the pieces that did not come back (and, on
 *   an order already received, no larger than the pieces booked as kept: a piece the station
 *   counted missing was claimed from the courier, D-1030);
 * - the outcome agrees with the counts;
 * - prices and discounts are not negative, and the discounts are not worth more than the goods;
 * - anything not kept names a return reason; a charge above the order's needs a note.
 */
export function assertReviewOutcome(input: ReviewInput): void {
  if (!REVIEWABLE_STATUSES.includes(input.orderStatus)) {
    throw new OrderError(
      'ORDER_TRANSITION_INVALID',
      `An order that is ${input.orderStatus} has no courier outcome to review.`,
    );
  }
  const known = new Set(input.lines.map((line) => line.skuId));
  const seen = new Set<string>();
  for (const choice of input.choices) {
    if (!known.has(choice.skuId)) {
      throw new OrderError('ORDER_LINES_INVALID', 'One of those items is not on this order.');
    }
    if (seen.has(choice.skuId)) {
      throw new OrderError('ORDER_LINES_INVALID', 'Each item is recorded once.');
    }
    seen.add(choice.skuId);
    assertPieces(choice.keptQty, 'A kept count');
    if (choice.unitPricePoisha < 0n) {
      throw new OrderError('ORDER_TOTAL_INVALID', 'A price cannot be negative.');
    }
  }
  for (const line of input.lines) {
    assertPieces(line.qty, 'A quantity');
    assertPieces(line.deliveredQty, 'A delivered count');
    assertPieces(line.returnedQty, 'A returned count');
    const kept = keptOf(input.choices, line.skuId)?.keptQty ?? 0;
    const notBack = line.qty - line.returnedQty;
    if (kept > notBack) {
      throw new OrderError(
        'ORDER_LINES_INVALID',
        line.returnedQty > 0
          ? 'More pieces are marked kept than did not come back to the return station.'
          : 'More pieces are marked kept than were sent.',
      );
    }
    if (input.orderStatus === 'returned' && kept > line.deliveredQty) {
      throw new OrderError(
        'ORDER_LINES_INVALID',
        'This parcel was already received: a piece it did not bring back was claimed from the courier, so it cannot be marked kept now.',
      );
    }
  }
  for (const [what, amount] of [
    ['The delivery charge paid', input.deliveryPaidPoisha],
    ['The offers', input.offerDiscountPoisha],
    ['The discount', input.typedDiscountPoisha],
    ['The order discount', input.orderDiscountPoisha],
    ['The delivery charge', input.deliveryChargePoisha],
    ['The advance', input.advancePaidPoisha],
  ] as const) {
    if (amount < 0n) {
      throw new OrderError('ORDER_TOTAL_INVALID', `${what} cannot be negative.`);
    }
  }

  const kept = input.choices.reduce((total, choice) => total + choice.keptQty, 0);
  const ordered = input.lines.reduce((total, line) => total + line.qty, 0);
  switch (input.outcome) {
    case 'took_all':
      if (kept !== ordered) {
        throw new OrderError(
          'ORDER_LINES_INVALID',
          'Took everything means every piece is kept. Mark the pieces that came back, or choose another outcome.',
        );
      }
      break;
    case 'took_some':
      if (kept === 0 || kept >= ordered) {
        throw new OrderError(
          'ORDER_LINES_INVALID',
          'Took some means at least one piece kept and at least one given back.',
        );
      }
      break;
    case 'paid_return':
      if (kept !== 0) {
        throw new OrderError('ORDER_LINES_INVALID', 'Returned everything means no piece is kept.');
      }
      if (input.deliveryPaidPoisha <= 0n) {
        throw new OrderError(
          'ORDER_TOTAL_INVALID',
          'Enter what the buyer paid for delivery, or choose returned with nothing paid.',
        );
      }
      break;
    case 'returned':
      if (kept !== 0) {
        throw new OrderError('ORDER_LINES_INVALID', 'Returned everything means no piece is kept.');
      }
      if (input.deliveryPaidPoisha !== 0n) {
        throw new OrderError(
          'ORDER_TOTAL_INVALID',
          'Nothing paid means no delivery charge either. Choose returned with the charge paid.',
        );
      }
      break;
  }
  if (kept < ordered && (input.returnReason === null || input.returnReason.trim() === '')) {
    throw new OrderError(
      'ORDER_RETURN_REASON_REQUIRED',
      'Say why the buyer gave pieces back: choose a return reason.',
    );
  }
  const note = input.note?.trim() ?? '';
  if (input.deliveryPaidPoisha > input.deliveryChargePoisha && note === '') {
    throw new OrderError(
      'ORDER_REASON_REQUIRED',
      'The buyer paid more for delivery than the order charged. Say why in the note.',
    );
  }
  if (note.length > MAX_NOTE) {
    throw new OrderError('ORDER_REASON_REQUIRED', 'Keep the note under 500 characters.');
  }
}

/** The kept pieces at the order's own terms, as §7's partial delivery prices them. */
function bookedNet(input: ReviewInput, keptQty: (skuId: string) => number): Poisha {
  if (!input.lines.some((line) => keptQty(line.skuId) > 0)) return ZERO;
  return computePartialDelivery({
    lines: input.lines.map((line) => ({
      qty: line.qty,
      unitPricePoisha: line.unitPricePoisha,
      lineDiscountPoisha: line.lineDiscountPoisha,
      deliveredQty: keptQty(line.skuId),
    })),
    orderDiscountPoisha: input.orderDiscountPoisha,
    deliveryChargePoisha: ZERO,
  }).deliveredNetItemsPoisha;
}

/** What the review comes to. Checks the outcome first. */
export function reviewTotals(input: ReviewInput): ReviewTotals {
  assertReviewOutcome(input);
  const keptQty = (skuId: string) => keptOf(input.choices, skuId)?.keptQty ?? 0;
  const keptUnits = input.lines.reduce((total, line) => total + keptQty(line.skuId), 0);
  const orderedUnits = input.lines.reduce((total, line) => total + line.qty, 0);

  const priced = input.lines.map((line) => {
    const choice = keptOf(input.choices, line.skuId);
    const kept = choice?.keptQty ?? 0;
    if (choice === undefined || kept === 0) return ZERO;
    if (choice.priceSource !== 'order') return mulQty(choice.unitPricePoisha, kept);
    // The line's own discount follows its pieces, as §7 splits it.
    const [share = ZERO] = allocate(line.lineDiscountPoisha, [kept, line.qty - kept]);
    return sub(mulQty(line.unitPricePoisha, kept), share);
  });
  const bookedNetPoisha = bookedNet(input, keptQty);

  if (keptUnits === 0) {
    /*
     * A return: no goods, no offers. The charge paid at the door is all the rider collected. An
     * advance is not applied here: a return settles it by the brand's policy (D-232), whose keep
     * cap is lowered by the charge paid at the door so the charge is not taken twice.
     */
    return {
      keptUnits,
      orderedUnits,
      bookedNetPoisha: ZERO,
      pricedPoisha: ZERO,
      offerDiscountPoisha: ZERO,
      typedDiscountPoisha: ZERO,
      goodsPoisha: ZERO,
      deliveryPaidPoisha: input.deliveryPaidPoisha,
      advanceAppliedPoisha: ZERO,
      totalPaidPoisha: input.deliveryPaidPoisha,
      goodsDifferencePoisha: 0n,
    };
  }

  // Keep the original order discount only on pieces kept at the order's terms, unless
  // the reviewer applies a new offer. Split it exactly as the delivery journal does.
  const keptAtOrderPrice = (skuId: string): number => {
    const choice = keptOf(input.choices, skuId);
    return choice?.priceSource === 'order' ? choice.keptQty : 0;
  };
  const originalShare =
    input.offerDiscountPoisha > 0n || input.orderDiscountPoisha === 0n
      ? ZERO
      : sub(
          sum(priced.filter((_, index) => keptAtOrderPrice(input.lines[index]!.skuId) > 0)),
          bookedNet(input, keptAtOrderPrice),
        );
  const pricedPoisha = sub(sum(priced), originalShare);
  const discounts = add(input.offerDiscountPoisha, input.typedDiscountPoisha);
  if (discounts > pricedPoisha) {
    throw new OrderError(
      'ORDER_TOTAL_INVALID',
      'The offers and the discount are more than the kept pieces are worth.',
    );
  }
  const goodsPoisha = sub(pricedPoisha, discounts);
  const { appliedPoisha: advanceAppliedPoisha } = applicableAdvance({
    netItemsPoisha: goodsPoisha,
    deliveryChargePoisha: input.deliveryPaidPoisha,
    creditPoisha: input.advancePaidPoisha,
  });
  const owed = sub(add(goodsPoisha, input.deliveryPaidPoisha), advanceAppliedPoisha);
  return {
    keptUnits,
    orderedUnits,
    bookedNetPoisha,
    pricedPoisha,
    offerDiscountPoisha: input.offerDiscountPoisha,
    typedDiscountPoisha: input.typedDiscountPoisha,
    goodsPoisha,
    deliveryPaidPoisha: input.deliveryPaidPoisha,
    advanceAppliedPoisha,
    totalPaidPoisha: owed,
    goodsDifferencePoisha: BigInt(bookedNetPoisha) - BigInt(goodsPoisha),
  };
}

/**
 * What saving a review does to the order (D-1041).
 *
 * - **first**: the order is still `shipped` (a courier's partial, nothing booked). The review is
 *   the delivery: `deliver`, `deliver_partially`, `start_paid_return` or `start_return`, through
 *   the existing rows, with the review's figures.
 * - **correction**: the order was booked already, on a courier's word or by an earlier review.
 *   Its delivery bookings are reversed and the review's booking posted in their place; the status
 *   moves by one of the review rows, or stays.
 *
 * `trigger` is null when the status stays where it is.
 */
export interface ReviewPlan {
  readonly path: 'first' | 'correction';
  readonly toStatus: OrderStatus;
  readonly trigger: OrderTrigger | null;
  readonly kept: readonly { readonly skuId: string; readonly keptQty: number }[];
  readonly totals: ReviewTotals;
  /** What the booking is: a delivery of the kept pieces, the charge on a return, or nothing. */
  readonly booking: 'delivery' | 'paid_return' | 'none';
}

export function reviewPlan(input: ReviewInput): ReviewPlan {
  const totals = reviewTotals(input);
  const kept = input.lines.map((line) => ({
    skuId: line.skuId,
    keptQty: keptOf(input.choices, line.skuId)?.keptQty ?? 0,
  }));
  const booking: ReviewPlan['booking'] =
    totals.keptUnits > 0 ? 'delivery' : totals.deliveryPaidPoisha > 0n ? 'paid_return' : 'none';

  if (input.orderStatus === 'shipped') {
    const trigger: OrderTrigger =
      totals.keptUnits === totals.orderedUnits
        ? 'deliver'
        : totals.keptUnits > 0
          ? 'deliver_partially'
          : booking === 'paid_return'
            ? 'start_paid_return'
            : 'start_return';
    const row = transitionFor('shipped', trigger);
    if (row === undefined) throw new OrderError('ORDER_TRANSITION_INVALID', 'No such move.');
    return { path: 'first', toStatus: row.to, trigger, kept, totals, booking };
  }

  if (input.orderStatus === 'return_in_transit' && input.unbookedReturn && booking !== 'delivery') {
    return { path: 'first', toStatus: 'return_in_transit', trigger: null, kept, totals, booking };
  }

  // Where the truth leaves the order. A received order stays received: everything that was
  // coming back is back, and what is kept only moves the money.
  const toStatus: OrderStatus =
    input.orderStatus === 'returned'
      ? 'returned'
      : totals.keptUnits === totals.orderedUnits
        ? 'delivered'
        : totals.keptUnits > 0
          ? 'partially_delivered'
          : 'return_in_transit';
  if (toStatus === input.orderStatus) {
    return { path: 'correction', toStatus, trigger: null, kept, totals, booking };
  }
  const trigger: OrderTrigger =
    toStatus === 'delivered'
      ? 'review_deliver'
      : toStatus === 'partially_delivered'
        ? 'review_deliver_partially'
        : 'review_return';
  if (transitionFor(input.orderStatus, trigger) === undefined) {
    throw new OrderError(
      'ORDER_TRANSITION_INVALID',
      `An order that is ${input.orderStatus} cannot be corrected to ${toStatus}.`,
    );
  }
  const path =
    input.orderStatus === 'return_in_transit' && input.unbookedReturn ? 'first' : 'correction';
  return { path, toStatus, trigger, kept, totals, booking };
}

/**
 * The reason line Sales discounts carries for a review's difference: which prices and offers.
 * Plain English for the account ledger; built from the server's own words for each line.
 */
export function reviewDifferenceReason(input: {
  readonly orderNo: string;
  readonly offerNames: readonly string[];
  readonly repricedSkus: readonly string[];
  readonly typedDiscountPoisha: Poisha;
}): string {
  const parts = [`Outcome review of ${input.orderNo}`];
  if (input.repricedSkus.length > 0) parts.push(`re-priced ${input.repricedSkus.join(', ')}`);
  if (input.offerNames.length > 0) parts.push(`offers: ${input.offerNames.join(', ')}`);
  if (input.typedDiscountPoisha > 0n) parts.push('discount given on the call');
  return parts.join('; ').slice(0, MAX_NOTE);
}

/**
 * The statuses an order would have reached had the review's truth been booked from the start, for
 * moving the buyer's counters from what the courier's word counted (`orderStatsContribution`).
 * Everything after the handover is replaced: delivered, partly delivered or coming back, by what
 * was kept, and returned when the parcel is already home.
 */
export function reachedAfterReview(input: {
  readonly reached: ReadonlySet<OrderStatus>;
  readonly toStatus: OrderStatus;
  readonly outcome: ReviewOutcome;
}): Set<OrderStatus> {
  const outcomes: readonly OrderStatus[] = [
    'delivered',
    'partially_delivered',
    'return_in_transit',
    'returned',
  ];
  const reached = new Set([...input.reached].filter((status) => !outcomes.includes(status)));
  reached.add(
    input.outcome === 'took_all'
      ? 'delivered'
      : input.outcome === 'took_some'
        ? 'partially_delivered'
        : 'return_in_transit',
  );
  if (input.toStatus === 'returned') reached.add('returned');
  return reached;
}

/** What moves a buyer's counters from one contribution to another: `after − before`. */
export function statsChange(before: BuyerStatsDelta, after: BuyerStatsDelta): BuyerStatsDelta {
  return {
    orders: after.orders - before.orders,
    delivered: after.delivered - before.delivered,
    returned: after.returned - before.returned,
    cancelled: after.cancelled - before.cancelled,
    ltvPoisha: after.ltvPoisha - before.ltvPoisha,
  };
}
