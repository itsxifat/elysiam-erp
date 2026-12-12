import { add, divideRounded, poisha, sub, ZERO, type Poisha } from '../money/index.js';
import type { OrderStatus } from './state.js';
import {
  computeExchangeReturn,
  type ExchangeLineState,
  type ExchangeReturnLine,
} from './totals.js';

/**
 * Take-backs: pieces a delivered order's buyer gives back after delivery (M59, D-1054 to D-1059).
 *
 * Only an agent opens one, after the buyer calls (the owner, 2026-12-07): nothing is offered to
 * the buyer anywhere. A take-back names the pieces coming back and posts nothing until they are
 * in the brand's hands; its receipt at the return station is the business event.
 *
 * **What the pieces are worth** is what their delivery booked for them, by the delivery's own
 * rule: the net item value of the pieces delivered before the receipt less that of the pieces
 * still delivered after it, both through `computePartialDelivery` with the order-level discount
 * (`computeExchangeReturn`, D-1034, the same rule as D-1028). Before less after telescopes, so two
 * take-backs off one order give back exactly what was booked, to the poisha.
 *
 * **What the buyer paid for them** (D-1060) is that value less the pieces' share of what the order's
 * collections left in Sales discounts: a rider who collected less than the COD (a haggle, a short
 * note, an outcome review's price) booked the difference there, so the buyer never paid it and is
 * never owed it. The share is by value, all of what is left on the return that brings the last
 * piece back, and never more than the pieces are worth (what a shortfall took off the delivery
 * charge stays a discount). An over-collection is the same with the sign turned: the buyer paid
 * more and gets their share of it back.
 *
 * **The charge** is the return's delivery charge, which the buyer bears (the owner). It defaults to
 * the order's delivery charge, is never above what the buyer paid for the pieces (a buyer is never
 * asked to pay to give something back), and at the receipt it is capped again at what actually
 * came back.
 */

export const TAKEBACK_KINDS = ['customer_return', 'exchange'] as const;
export type TakebackKind = (typeof TAKEBACK_KINDS)[number];

/** How a customer return's pieces come back. An exchange's come with the new parcel's rider. */
export const CUSTOMER_RETURN_HOWS = ['courier_pickup', 'customer_sends', 'in_hand'] as const;
export type CustomerReturnHow = (typeof CUSTOMER_RETURN_HOWS)[number];

/** What the brand does with what it owes the buyer (D-1055): pay it back, or keep it as credit. */
export const REFUND_CHOICES = ['refund', 'credit'] as const;
export type RefundChoice = (typeof REFUND_CHOICES)[number];

export const TAKEBACK_STATUSES = ['open', 'received', 'cancelled', 'called_off'] as const;

/**
 * Who works customer returns and buyer credit (ledger audit W5): the order desk, an org admin,
 * sales or a branch manager (in their branch, by the route's scope). Never the hub nor marketing:
 * warehouse's `update Order` is for packing and shipping, marketing's `update Customer` for
 * campaigns, and neither may lower a COD with credit or move a balance into a refund. A super
 * admin always may. The station's receipt is the hub's, by its own route.
 */
export const TAKEBACK_ROLES = ['org_admin', 'sales', 'branch_manager'] as const;

export function mayWorkTakebacks(roles: readonly string[], isSuperAdmin: boolean): boolean {
  return isSuperAdmin || roles.some((role) => (TAKEBACK_ROLES as readonly string[]).includes(role));
}
export type TakebackStatus = (typeof TAKEBACK_STATUSES)[number];

export type TakebackErrorCode =
  | 'TAKEBACK_NOT_ALLOWED'
  | 'TAKEBACK_LINES_INVALID'
  | 'TAKEBACK_CHARGE_INVALID'
  | 'TAKEBACK_NOTHING_BACK'
  | 'BUYER_CREDIT_INVALID';

export class TakebackError extends Error {
  constructor(
    readonly code: TakebackErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TakebackError';
  }
}

/**
 * The order statuses a take-back is opened on (D-1054). `returned` and `exchange` only while the
 * buyer still holds pieces: a partly delivered order whose rest came home, or an exchanged one.
 * Never `partially_delivered`: the courier is still bringing the rest back and an outcome review
 * may still correct what was kept, so a take-back waits for that return to be received.
 */
export const TAKEBACK_ORDER_STATUSES: readonly OrderStatus[] = [
  'delivered',
  'returned',
  'exchange',
];

export interface TakebackOrderFacts {
  readonly status: OrderStatus;
  /** Σ delivered pieces: what the buyer holds. */
  readonly deliveredPieces: number;
  /** A take-back of this order is open (one at a time, D-1054). */
  readonly openTakeback: boolean;
  /** An outcome review of this order is open (M58): it may still change what was kept. */
  readonly reviewOpen: boolean;
}

/** Whether a take-back may be opened on this order, or why not. */
export function assertTakebackOpenable(facts: TakebackOrderFacts): void {
  if (facts.status === 'partially_delivered') {
    throw new TakebackError(
      'TAKEBACK_NOT_ALLOWED',
      'Part of this parcel is still coming back with the courier. Receive that return first.',
    );
  }
  if (!TAKEBACK_ORDER_STATUSES.includes(facts.status)) {
    throw new TakebackError(
      'TAKEBACK_NOT_ALLOWED',
      `Only a delivered order can be taken back, and this one is ${facts.status.replaceAll('_', ' ')}.`,
    );
  }
  if (facts.deliveredPieces <= 0) {
    throw new TakebackError('TAKEBACK_NOT_ALLOWED', 'The buyer holds no pieces of this order.');
  }
  if (facts.reviewOpen) {
    throw new TakebackError(
      'TAKEBACK_NOT_ALLOWED',
      'This order’s courier outcome is being reviewed. Finish the review first.',
    );
  }
  if (facts.openTakeback) {
    throw new TakebackError(
      'TAKEBACK_NOT_ALLOWED',
      'A return or exchange of this order is already open. Finish or cancel it first.',
    );
  }
}

/** An order line as a take-back sees it: `computeExchangeReturn`'s line, with its id. */
export interface TakebackLineState extends ExchangeLineState {
  readonly orderLineId: string;
}

/** Pieces of one order line. */
export interface TakebackQty {
  readonly orderLineId: string;
  readonly qty: number;
}

/** A take-back's line as it is stored: the order line, its SKU and how many pieces. */
export interface TakebackLine {
  readonly orderLineId: string;
  readonly skuId: string;
  readonly qty: number;
}

const MAX_QTY = 100_000;

/** Sum the pieces per order line, refusing anything that is not a whole positive count. */
function aggregate(entries: readonly TakebackQty[], allowZero: boolean): Map<string, number> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    const min = allowZero ? 0 : 1;
    if (!Number.isSafeInteger(entry.qty) || entry.qty < min || entry.qty > MAX_QTY) {
      throw new TakebackError('TAKEBACK_LINES_INVALID', 'A take-back counts whole pieces.');
    }
    totals.set(entry.orderLineId, (totals.get(entry.orderLineId) ?? 0) + entry.qty);
  }
  return totals;
}

/** What the pieces are worth as their delivery booked them, and what they cost to dispatch. */
function valueOf(
  lines: readonly TakebackLineState[],
  back: ReadonlyMap<string, number>,
  orderDiscountPoisha: Poisha,
): { readonly lines: readonly ExchangeReturnLine[]; valuePoisha: Poisha; costPoisha: Poisha } {
  const returning = lines
    .map((line) => ({ skuId: line.skuId, qty: back.get(line.orderLineId) ?? 0 }))
    .filter((entry) => entry.qty > 0);
  const totals = computeExchangeReturn({ lines, returning, orderDiscountPoisha });
  return { lines: totals.lines, valuePoisha: totals.netItemsPoisha, costPoisha: totals.costPoisha };
}

/**
 * The pieces' share of the order's collection difference `D` (D-1060): what its collections left in
 * Sales discounts, a debit when the buyer paid less than the pieces were worth. By value against
 * every piece the buyer still holds, `D` whole when these are the last, and never above `N` (the
 * buyer is never owed less than nothing). Signed: an over-collection gives a negative share.
 */
function collectionShare(input: {
  readonly lines: readonly TakebackLineState[];
  readonly valuePoisha: Poisha;
  readonly allBack: boolean;
  readonly orderDiscountPoisha: Poisha;
  readonly collectionDifferencePoisha: Poisha;
}): Poisha {
  const difference = input.collectionDifferencePoisha;
  if (difference === 0n) return ZERO;
  let share: bigint = difference;
  if (!input.allBack) {
    const held = new Map(
      input.lines
        .filter((line) => line.deliveredQty > 0)
        .map((line) => [line.orderLineId, line.deliveredQty]),
    );
    const heldValue =
      held.size === 0 ? 0n : valueOf(input.lines, held, input.orderDiscountPoisha).valuePoisha;
    if (heldValue > 0n) share = divideRounded(difference * input.valuePoisha, heldValue);
  }
  return poisha(share > input.valuePoisha ? input.valuePoisha : share);
}

/** Whether these pieces coming back would leave the buyer holding none of the order. */
function wouldBeAllBack(
  lines: readonly TakebackLineState[],
  back: ReadonlyMap<string, number>,
): boolean {
  return lines.every((line) => line.deliveredQty - (back.get(line.orderLineId) ?? 0) <= 0);
}

export interface TakebackPlan {
  readonly lines: readonly TakebackLine[];
  /** The pieces' value if every one comes back (N at the open). */
  readonly valuePoisha: Poisha;
  /** Their share of the order's collection difference (D-1060); negative for an over-collection. */
  readonly collectionSharePoisha: Poisha;
  /** N − share: what the buyer paid for them. */
  readonly paidValuePoisha: Poisha;
  readonly chargePoisha: Poisha;
  /** What the brand will owe the buyer if every piece comes back: paid − charge. */
  readonly owedPoisha: Poisha;
}

/**
 * A customer return as the agent opens it (D-1054): the pieces, no more of a line than the buyer
 * holds, and the charge, never above what the pieces are worth.
 */
export function planCustomerReturn(input: {
  readonly lines: readonly TakebackLineState[];
  readonly requested: readonly TakebackQty[];
  readonly orderDiscountPoisha: Poisha;
  readonly chargePoisha: Poisha;
  /** What the order's collections left in Sales discounts (D-1060); zero when it paid in full. */
  readonly collectionDifferencePoisha?: Poisha;
}): TakebackPlan {
  const wanted = aggregate(input.requested, false);
  if (wanted.size === 0) {
    throw new TakebackError('TAKEBACK_LINES_INVALID', 'Choose at least one piece coming back.');
  }
  const byId = new Map(input.lines.map((line) => [line.orderLineId, line]));
  const lines: TakebackLine[] = [];
  for (const [orderLineId, qty] of wanted) {
    const line = byId.get(orderLineId);
    if (line === undefined) {
      throw new TakebackError('TAKEBACK_LINES_INVALID', 'One of those items is not on this order.');
    }
    if (qty > line.deliveredQty) {
      throw new TakebackError(
        'TAKEBACK_LINES_INVALID',
        'More pieces of one item are coming back than the buyer holds.',
      );
    }
    lines.push({ orderLineId, skuId: line.skuId, qty });
  }
  if (input.chargePoisha < 0n) {
    throw new TakebackError('TAKEBACK_CHARGE_INVALID', 'A return charge cannot be negative.');
  }
  const { valuePoisha } = valueOf(input.lines, wanted, input.orderDiscountPoisha);
  const collectionSharePoisha = collectionShare({
    lines: input.lines,
    valuePoisha,
    allBack: wouldBeAllBack(input.lines, wanted),
    orderDiscountPoisha: input.orderDiscountPoisha,
    collectionDifferencePoisha: input.collectionDifferencePoisha ?? ZERO,
  });
  const paidValuePoisha = sub(valuePoisha, collectionSharePoisha);
  if (input.chargePoisha > paidValuePoisha) {
    throw new TakebackError(
      'TAKEBACK_CHARGE_INVALID',
      'The return charge cannot be more than the buyer paid for the pieces coming back.',
    );
  }
  return {
    lines,
    valuePoisha,
    collectionSharePoisha,
    paidValuePoisha,
    chargePoisha: input.chargePoisha,
    owedPoisha: sub(paidValuePoisha, input.chargePoisha),
  };
}

/**
 * The return charge when the agent names none (D-1054, the owner: the buyer bears the delivery
 * charge): the order's delivery charge, never above what the buyer paid for the pieces coming back
 * (`valuePoisha` is a plan's `paidValuePoisha`).
 */
export function defaultReturnCharge(input: {
  readonly deliveryChargePoisha: Poisha;
  readonly valuePoisha: Poisha;
}): Poisha {
  if (input.deliveryChargePoisha < 0n) {
    throw new TakebackError('TAKEBACK_CHARGE_INVALID', 'A delivery charge cannot be negative.');
  }
  return input.deliveryChargePoisha < input.valuePoisha
    ? input.deliveryChargePoisha
    : input.valuePoisha;
}

export interface TakebackReceiptLine extends ExchangeReturnLine {
  readonly orderLineId: string;
}

export interface TakebackReceipt {
  /** The lines that got pieces back, with their delivered and returned counts after. */
  readonly lines: readonly TakebackReceiptLine[];
  /** Σ pieces back × their dispatch cost: what goes back on the shelf. */
  readonly costPoisha: Poisha;
  /** N: the value the delivery booked for the pieces that came back. */
  readonly valuePoisha: Poisha;
  /** S: their share of the order's collection difference (D-1060), signed. */
  readonly collectionSharePoisha: Poisha;
  /** N − S: what the buyer paid for them. */
  readonly paidValuePoisha: Poisha;
  /** C: the charge, capped at N − S. */
  readonly chargePoisha: Poisha;
  /** N − S − C: what the brand now owes the buyer. */
  readonly owedPoisha: Poisha;
  /** Every delivered piece of the order is back. */
  readonly allBack: boolean;
}

/**
 * A take-back's receipt (D-1054): what came back of each of its lines, none of a line it does not
 * name and no more than it names. Fewer is fine (the buyer kept one after all); nothing at all is
 * refused, because that take-back is cancelled rather than received.
 */
export function receiveTakeback(input: {
  /** The order's lines as they are now. */
  readonly lines: readonly TakebackLineState[];
  /** The take-back's own lines. */
  readonly takeback: readonly TakebackQty[];
  readonly received: readonly TakebackQty[];
  readonly orderDiscountPoisha: Poisha;
  /** The charge the take-back was opened with. */
  readonly chargePoisha: Poisha;
  /**
   * What the order's collections left in Sales discounts before this receipt (D-1060): Σ debit −
   * credit over its live journals and its earlier take-backs'. Zero when it was paid in full.
   */
  readonly collectionDifferencePoisha: Poisha;
}): TakebackReceipt {
  const named = aggregate(input.takeback, false);
  const got = aggregate(input.received, true);
  for (const [orderLineId, qty] of got) {
    const limit = named.get(orderLineId);
    if (limit === undefined) {
      throw new TakebackError(
        'TAKEBACK_LINES_INVALID',
        'One of those items is not part of this return.',
      );
    }
    if (qty > limit) {
      throw new TakebackError(
        'TAKEBACK_LINES_INVALID',
        'More pieces of one item came back than this return expects.',
      );
    }
  }
  const back = new Map([...got].filter(([, qty]) => qty > 0));
  if (back.size === 0) {
    throw new TakebackError(
      'TAKEBACK_NOTHING_BACK',
      'Nothing came back. Cancel the return instead of receiving it.',
    );
  }
  const byId = new Map(input.lines.map((line) => [line.orderLineId, line]));
  for (const [orderLineId, qty] of back) {
    const line = byId.get(orderLineId);
    if (line === undefined || qty > line.deliveredQty) {
      // The take-back was checked against the order when it opened; only a change since (an
      // outcome review that should have been refused) can bring this here.
      throw new TakebackError(
        'TAKEBACK_LINES_INVALID',
        'The order no longer has those pieces delivered. Ask accounts to look at it.',
      );
    }
  }
  if (input.chargePoisha < 0n) {
    throw new TakebackError('TAKEBACK_CHARGE_INVALID', 'A return charge cannot be negative.');
  }
  const totals = valueOf(input.lines, back, input.orderDiscountPoisha);
  const collectionSharePoisha = collectionShare({
    lines: input.lines,
    valuePoisha: totals.valuePoisha,
    allBack: wouldBeAllBack(input.lines, back),
    orderDiscountPoisha: input.orderDiscountPoisha,
    collectionDifferencePoisha: input.collectionDifferencePoisha,
  });
  const paidValuePoisha = sub(totals.valuePoisha, collectionSharePoisha);
  const chargePoisha = input.chargePoisha > paidValuePoisha ? paidValuePoisha : input.chargePoisha;
  const skuToLine = new Map(input.lines.map((line) => [line.skuId, line.orderLineId]));
  const lines = totals.lines.map((line) => ({
    ...line,
    orderLineId: skuToLine.get(line.skuId) ?? '',
  }));
  const after = new Map(lines.map((line) => [line.orderLineId, line.deliveredQty]));
  const allBack = input.lines.every(
    (line) => (after.get(line.orderLineId) ?? line.deliveredQty) === 0,
  );
  return {
    lines,
    costPoisha: totals.costPoisha,
    valuePoisha: totals.valuePoisha,
    collectionSharePoisha,
    paidValuePoisha,
    chargePoisha,
    owedPoisha: sub(paidValuePoisha, chargePoisha),
    allBack,
  };
}

/**
 * Whether a customer return's receipt moves the order (D-1054): a delivered order whose every
 * piece is back becomes `returned`. Some kept leaves it as it is, and a `returned` or `exchange`
 * order stays where it is (both are terminal).
 */
export function customerReturnMovesOrder(status: OrderStatus, allBack: boolean): boolean {
  return status === 'delivered' && allBack;
}

// --- courier exchange (D-1056) -----------------------------------------------------------

/**
 * An exchange as the agent opens it (D-1056): the old pieces, valued as a customer return's are
 * (D-1060 included), with no charge, because the buyer pays the new parcel's delivery charge
 * instead. Its credit is what the buyer paid for them, fixed now: the new order's COD is priced
 * with it. Pieces the buyer paid nothing for give no credit, and their exchange is refused: the
 * new pieces are then an order of their own.
 */
export function planExchange(input: {
  readonly lines: readonly TakebackLineState[];
  readonly requested: readonly TakebackQty[];
  readonly orderDiscountPoisha: Poisha;
  readonly collectionDifferencePoisha?: Poisha;
}): TakebackPlan {
  const plan = planCustomerReturn({ ...input, chargePoisha: ZERO });
  if (plan.paidValuePoisha <= 0n) {
    throw new TakebackError(
      'TAKEBACK_NOTHING_BACK',
      'The buyer paid nothing for those pieces, so an exchange gives no credit. Raise the new pieces as their own order.',
    );
  }
  return plan;
}

export interface ExchangeSwap {
  /** The lines that give pieces back, with their delivered and returned counts after the swap. */
  readonly lines: readonly TakebackReceiptLine[];
  /** Σ old pieces × their dispatch cost: what moves from COGS to Goods in transit. */
  readonly costPoisha: Poisha;
  /** N: the value A's delivery booked for them. */
  readonly valuePoisha: Poisha;
  /** P: the exchange's credit, as it opened. */
  readonly creditPoisha: Poisha;
  /** N − P: their share of A's collection difference, signed (D-1060). */
  readonly collectionSharePoisha: Poisha;
  /** No delivered piece of A is left with the buyer. */
  readonly allBack: boolean;
}

/**
 * The swap (D-1056): the exchange parcel was delivered, so every old piece the exchange names is
 * with its rider. What A's delivery booked for them and what they cost to dispatch, by the receipt's
 * own rule (before less after, D-1034), and the credit the exchange opened with.
 */
export function swapExchange(input: {
  readonly lines: readonly TakebackLineState[];
  readonly takeback: readonly TakebackQty[];
  readonly orderDiscountPoisha: Poisha;
  readonly creditPoisha: Poisha;
}): ExchangeSwap {
  if (input.creditPoisha < 0n) {
    throw new TakebackError('BUYER_CREDIT_INVALID', 'An exchange’s credit cannot be negative.');
  }
  const receipt = receiveTakeback({
    lines: input.lines,
    takeback: input.takeback,
    received: input.takeback,
    orderDiscountPoisha: input.orderDiscountPoisha,
    chargePoisha: ZERO,
    collectionDifferencePoisha: ZERO,
  });
  return {
    lines: receipt.lines,
    costPoisha: receipt.costPoisha,
    valuePoisha: receipt.valuePoisha,
    creditPoisha: input.creditPoisha,
    collectionSharePoisha: sub(receipt.valuePoisha, input.creditPoisha),
    allBack: receipt.allBack,
  };
}

/**
 * What the exchange parcel's delivery left of the credit (D-1056). The delivery applies an order's
 * advance up to what it delivered, credit that is not a verified payment first (D-233), and an
 * exchange order's only such credit is the exchange's (buyer credit is refused on it). Whatever it
 * did not spend, and whatever never fitted on the new order, is the buyer's: on their balance.
 */
export function exchangeLeftover(input: {
  /** P: the swap credited this to Customer advance. */
  readonly creditPoisha: Poisha;
  /** The part of P the new order carries in its advance column (at most P). */
  readonly exchangeCreditPoisha: Poisha;
  /** What the new order's delivery applied of its advance. */
  readonly appliedPoisha: Poisha;
}): { readonly spentPoisha: Poisha; readonly leftoverPoisha: Poisha } {
  if (input.creditPoisha < 0n || input.exchangeCreditPoisha < 0n || input.appliedPoisha < 0n) {
    throw new TakebackError('BUYER_CREDIT_INVALID', 'Credit cannot be negative.');
  }
  if (input.exchangeCreditPoisha > input.creditPoisha) {
    throw new TakebackError(
      'BUYER_CREDIT_INVALID',
      'The exchange order carries more credit than the exchange gave.',
    );
  }
  const spent =
    input.appliedPoisha < input.exchangeCreditPoisha
      ? input.appliedPoisha
      : input.exchangeCreditPoisha;
  return { spentPoisha: spent, leftoverPoisha: sub(input.creditPoisha, spent) };
}

/**
 * What the new order collects at the door (D-1056): the new pieces and their delivery charge less
 * the credit, never below nothing. The rest of the credit, if any, is the buyer's balance.
 */
export function exchangeCollection(input: {
  readonly newNetItemsPoisha: Poisha;
  readonly deliveryChargePoisha: Poisha;
  readonly creditPoisha: Poisha;
}): {
  readonly codPoisha: Poisha;
  readonly creditUsedPoisha: Poisha;
  readonly leftoverPoisha: Poisha;
} {
  if (input.newNetItemsPoisha < 0n || input.deliveryChargePoisha < 0n || input.creditPoisha < 0n) {
    throw new TakebackError('BUYER_CREDIT_INVALID', 'An exchange cannot carry negative amounts.');
  }
  const payable = add(input.newNetItemsPoisha, input.deliveryChargePoisha);
  const used = input.creditPoisha < payable ? input.creditPoisha : payable;
  return {
    codPoisha: sub(payable, used),
    creditUsedPoisha: used,
    leftoverPoisha: sub(input.creditPoisha, used),
  };
}

// --- buyer credit (D-1055) ---------------------------------------------------------------

/**
 * How much more credit an order can take: what it would collect at the door now. Credit raises
 * the order's advance and lowers its COD, and §9's COD may not go negative.
 */
export function buyerCreditRoom(input: {
  readonly netItemsPoisha: Poisha;
  readonly deliveryChargePoisha: Poisha;
  readonly advancePaidPoisha: Poisha;
}): Poisha {
  const payable = add(input.netItemsPoisha, input.deliveryChargePoisha);
  return payable > input.advancePaidPoisha ? sub(payable, input.advancePaidPoisha) : ZERO;
}

/** An amount of credit an agent puts on an order: positive, held by the buyer, room for it. */
export function assertCreditUse(input: {
  readonly amountPoisha: Poisha;
  readonly balancePoisha: Poisha;
  readonly roomPoisha: Poisha;
}): void {
  if (input.amountPoisha <= 0n) {
    throw new TakebackError('BUYER_CREDIT_INVALID', 'Use a positive amount of credit.');
  }
  if (input.amountPoisha > input.balancePoisha) {
    throw new TakebackError('BUYER_CREDIT_INVALID', 'The buyer does not have that much credit.');
  }
  if (input.amountPoisha > input.roomPoisha) {
    throw new TakebackError(
      'BUYER_CREDIT_INVALID',
      'That is more credit than this order costs. Use no more than it would collect.',
    );
  }
}

/**
 * What a delivery spends of an order's buyer credit (D-1055). The delivery applies the order's
 * advance up to what it is worth (`applicableAdvance`), and an advance that is not a verified
 * payment (the credit) is applied first (D-233), so the credit is spent before any payment is.
 */
/**
 * Pieces of a partly delivered order came back and some of the advance no longer applies (D-1028).
 * The delivery spent the order's credit first (`buyerCreditSpent`), and the cash advances' rows
 * only ever grow what they applied, so the released part is credit first, back on the buyer's
 * balance, and only what is left is cash owed in Other payables (ledger audit W4).
 */
export function splitReleasedAdvance(input: {
  readonly releasedPoisha: Poisha;
  readonly creditSpentPoisha: Poisha;
}): { readonly creditPoisha: Poisha; readonly cashPoisha: Poisha } {
  const released = input.releasedPoisha < 0n ? 0n : input.releasedPoisha;
  const spent = input.creditSpentPoisha < 0n ? 0n : input.creditSpentPoisha;
  const credit = released < spent ? released : spent;
  return { creditPoisha: poisha(credit), cashPoisha: poisha(released - credit) };
}

export function buyerCreditSpent(input: {
  readonly appliedPoisha: Poisha;
  readonly buyerCreditPoisha: Poisha;
}): Poisha {
  if (input.appliedPoisha < 0n || input.buyerCreditPoisha < 0n) {
    throw new TakebackError('BUYER_CREDIT_INVALID', 'Credit cannot be negative.');
  }
  return input.appliedPoisha < input.buyerCreditPoisha
    ? input.appliedPoisha
    : input.buyerCreditPoisha;
}

/** What goes back to the buyer's balance when an order that holds credit ends unspent. */
export function buyerCreditUnspent(input: {
  readonly buyerCreditPoisha: Poisha;
  readonly buyerCreditSpentPoisha: Poisha;
}): Poisha {
  if (input.buyerCreditSpentPoisha > input.buyerCreditPoisha) {
    throw new TakebackError('BUYER_CREDIT_INVALID', 'An order spent more credit than it held.');
  }
  return input.buyerCreditPoisha === input.buyerCreditSpentPoisha
    ? ZERO
    : sub(input.buyerCreditPoisha, input.buyerCreditSpentPoisha);
}
