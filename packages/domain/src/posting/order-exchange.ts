import { businessDate } from '../dates/index.js';
import {
  idempotencyKey,
  LedgerError,
  type JournalDraft,
  type JournalLineDraft,
} from '../ledger/index.js';
import { add, sub, ZERO, type Poisha } from '../money/index.js';
import { assertSubtype, lineBranch, type PostingAccount } from './supply-received.js';

/**
 * A courier exchange (M59, D-1056): the buyer of a delivered order (A) keeps some pieces' worth as
 * credit towards a new parcel (B), whose rider hands B over and takes A's old pieces back. Steadfast
 * books it as one parcel marked Exchange (D-1053), so the brand learns of the swap only when B is
 * delivered, and nothing posts on A before that: a B refused at the door leaves A exactly as it was.
 *
 * Two journals, both keyed on the take-back that carries the exchange.
 *
 * **The swap**, in B's delivery transaction and before B's own delivery journal:
 *
 *     Dr Sales revenue        N        the old pieces' value as A's delivery booked it
 *       Cr Sales discounts    N − P    their share of A's short collection (D-1060), signed
 *       Cr Customer advance   P        the credit: what the buyer paid for them
 *     Dr Goods in transit              the old pieces at their dispatch cost: with B's rider now
 *       Cr COGS
 *
 * The credit `P` was fixed when the exchange opened (B's COD was priced with it), so the swap
 * credits exactly what B's delivery then spends as its advance; any part B's delivery does not use
 * stays in Customer advance as the buyer's credit (`BuyerCreditService`). Goods in transit, not
 * Inventory: the pieces are on a rider's bike, not on a shelf, and §7's return receipt is the
 * journal that moves stock from transit to a shelf.
 *
 * **The receipt** at the return station, when the rider's bag is opened:
 *
 *     Dr Inventory                      the pieces that came back, at their dispatch cost
 *     Dr Other receivables              the pieces that did not: a claim on the courier (D-1030)
 *       Cr Goods in transit             everything the swap put there
 */

export interface OrderExchangeSwapInput {
  /** The take-back carrying the exchange. `order_takeback:<id>:swapped`. */
  readonly takebackId: string;
  /**
   * `swapped` (the default): the original's old pieces. `refused` (D-1072): the exchange parcel's
   * own pieces the buyer gave back at the door, the same reversal on the parcel's sale.
   */
  readonly event?: 'swapped' | 'refused' | undefined;
  readonly occurredAt: Date;
  readonly salesRevenue: PostingAccount;
  /** Needed when the credit is not the pieces' whole value. */
  readonly salesDiscounts?: PostingAccount | undefined;
  readonly customerAdvance: PostingAccount;
  readonly goodsInTransit: PostingAccount;
  readonly cogs: PostingAccount;
  /** N: what A's delivery booked for the old pieces. */
  readonly valuePoisha: Poisha;
  /** P: the exchange's credit, fixed when it opened. */
  readonly creditPoisha: Poisha;
  /** Σ old pieces × their dispatch cost. */
  readonly costPoisha: Poisha;
  readonly branchId: string | null;
  readonly memo: string | null;
}

function line(
  account: PostingAccount,
  branchId: string | null,
  side: 'debit' | 'credit',
  amount: Poisha,
  memo: string | null = null,
): JournalLineDraft | null {
  if (amount === ZERO) return null;
  return {
    accountId: account.accountId,
    debitPoisha: side === 'debit' ? amount : ZERO,
    creditPoisha: side === 'credit' ? amount : ZERO,
    branchId: lineBranch(account, branchId),
    partyType: null,
    partyId: null,
    memo,
  };
}

function present(lines: readonly (JournalLineDraft | null)[]): JournalLineDraft[] {
  return lines.filter((entry): entry is JournalLineDraft => entry !== null);
}

export function orderExchangeSwapDraft(input: OrderExchangeSwapInput): JournalDraft {
  assertSubtype(input.salesRevenue, 'sales_revenue', 'The reversed sale');
  assertSubtype(input.customerAdvance, 'customer_advance', 'The buyer’s credit');
  assertSubtype(input.goodsInTransit, 'goods_in_transit', 'The old pieces with the rider');
  assertSubtype(input.cogs, 'cogs', 'Cost of goods sold');
  if (input.valuePoisha < 0n || input.creditPoisha < 0n || input.costPoisha < 0n) {
    throw new LedgerError('POSTING_INPUT_INVALID', 'An exchange cannot carry negative amounts.');
  }
  if (input.valuePoisha === 0n && input.creditPoisha === 0n && input.costPoisha === 0n) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'Those pieces carry no value and no cost, so the swap posts nothing.',
    );
  }
  // Signed: a short collection left part of N in Sales discounts (the buyer never paid it), an
  // over-collection paid more than N (a debit, given back with the credit).
  const share = sub(input.valuePoisha, input.creditPoisha);
  if (share !== 0n) {
    if (input.salesDiscounts === undefined) {
      throw new LedgerError(
        'POSTING_INPUT_INVALID',
        'The credit differs from the pieces’ value, so the swap needs the Sales discounts account.',
      );
    }
    assertSubtype(input.salesDiscounts, 'sales_discounts', 'The short collection’s share');
  }
  const lines = present([
    line(input.salesRevenue, input.branchId, 'debit', input.valuePoisha),
    share > 0n && input.salesDiscounts !== undefined
      ? line(
          input.salesDiscounts,
          input.branchId,
          'credit',
          share,
          'Their share of a short collection.',
        )
      : null,
    share < 0n && input.salesDiscounts !== undefined
      ? line(
          input.salesDiscounts,
          input.branchId,
          'debit',
          sub(ZERO, share),
          'Their share of an over-collection.',
        )
      : null,
    line(input.customerAdvance, input.branchId, 'credit', input.creditPoisha),
    line(input.goodsInTransit, input.branchId, 'debit', input.costPoisha),
    line(input.cogs, input.branchId, 'credit', input.costPoisha),
  ]);
  const event = input.event ?? 'swapped';
  return {
    businessDate: businessDate(input.occurredAt),
    sourceType: 'order_takeback',
    sourceId: input.takebackId.toLowerCase(),
    event,
    idempotencyKey: idempotencyKey('order_takeback', input.takebackId, event),
    memo: input.memo,
    reversesJournalId: null,
    lines,
  };
}

export interface OrderExchangeAttachedInput {
  /** The take-back carrying the exchange. `order_takeback:<id>:attached`. */
  readonly takebackId: string;
  readonly occurredAt: Date;
  readonly customerAdvance: PostingAccount;
  readonly salesRevenue: PostingAccount;
  /** U: the part of the exchange order's discount that was the exchange's credit. */
  readonly creditUsedPoisha: Poisha;
  readonly branchId: string | null;
  readonly memo: string | null;
}

/**
 * An exchange made the old way, attached after its exchange order was delivered (D-1070):
 *
 *     Dr Customer advance     U    the credit the swap put there, spent by B
 *       Cr Sales revenue      U    B's new pieces, which its delivery booked net of U
 *
 * B's delivery posted before it was an exchange order: its revenue net of a discount U that was
 * really the exchange's credit, and no advance applied. Attached, B's discount falls by U and its
 * advance rises by U (its COD unchanged), so this is the difference between the delivery journal
 * B would have had and the one it got. With the swap (which credits the whole credit P) and this,
 * Customer advance holds P − U, the leftover the take-back records; the old pieces' revenue went
 * out and B's came in, so net sales move only by the leftover the buyer is still owed.
 */
export function orderExchangeAttachedDraft(input: OrderExchangeAttachedInput): JournalDraft {
  assertSubtype(input.customerAdvance, 'customer_advance', 'The buyer’s credit');
  assertSubtype(input.salesRevenue, 'sales_revenue', 'The exchange order’s sale');
  if (input.creditUsedPoisha <= 0n) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'No credit was spent by the exchange order, so attaching it posts nothing.',
    );
  }
  const lines = present([
    line(input.customerAdvance, input.branchId, 'debit', input.creditUsedPoisha),
    line(input.salesRevenue, input.branchId, 'credit', input.creditUsedPoisha),
  ]);
  return {
    businessDate: businessDate(input.occurredAt),
    sourceType: 'order_takeback',
    sourceId: input.takebackId.toLowerCase(),
    event: 'attached',
    idempotencyKey: idempotencyKey('order_takeback', input.takebackId, 'attached'),
    memo: input.memo,
    reversesJournalId: null,
    lines,
  };
}

export interface OrderExchangeDoorInput {
  /** The take-back carrying the exchange. `order_takeback:<id>:door`. */
  readonly takebackId: string;
  readonly occurredAt: Date;
  readonly courierReceivable: PostingAccount;
  /** The courier the exchange parcel went with: `courier_receivable` is a party subtype (§7). */
  readonly courierId: string;
  readonly customerAdvance: PostingAccount;
  /** Needed when there is a short collection. */
  readonly salesDiscounts?: PostingAccount | undefined;
  /** U2: what the courier owes for the parcel less what its rider collected. */
  readonly uncollectedPoisha: Poisha;
  /** Signed: the credit spent on U2 (Dr), or U1 no piece paid for, put back (Cr). */
  readonly advanceSpentPoisha: Poisha;
  /** What neither covered: Dr Sales discounts. */
  readonly shortPoisha: Poisha;
  readonly branchId: string | null;
  readonly memo: string | null;
}

/**
 * An exchange settled at the door (D-1072): its parcel's COD was cut at the courier by phone, so
 * the rider collected U2 less than the parcel's delivery booked as owed by the courier. That was the
 * exchange's credit, spent from Customer advance, and what the credit cannot cover is a short
 * collection, as any rider's shortfall is:
 *
 *     Dr Customer advance            the credit spent (signed: a credit line when the parcel's
 *                                    discount gave more than the pieces back are worth)
 *     Dr Sales discounts             the short collection, if any
 *       Cr Courier receivable  U2    the courier owes what the rider collected (party: courier)
 *
 * The courier module lowers what it expects for the parcel by U2 in the same transaction, so its
 * statement matches.
 */
export function orderExchangeDoorDraft(input: OrderExchangeDoorInput): JournalDraft {
  assertSubtype(input.courierReceivable, 'courier_receivable', 'The courier balance');
  assertSubtype(input.customerAdvance, 'customer_advance', 'The buyer’s credit');
  if (input.uncollectedPoisha < 0n || input.shortPoisha < 0n) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'A door settlement cannot carry negative amounts.',
    );
  }
  if (add(input.advanceSpentPoisha, input.shortPoisha) !== input.uncollectedPoisha) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'The credit spent and the short collection must add up to what the rider did not collect.',
    );
  }
  if (input.uncollectedPoisha === 0n && input.advanceSpentPoisha === 0n) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'The rider collected what the courier owes, so the door posts nothing.',
    );
  }
  if (input.shortPoisha > 0n) {
    if (input.salesDiscounts === undefined) {
      throw new LedgerError(
        'POSTING_INPUT_INVALID',
        'There is a short collection, so the door needs the Sales discounts account.',
      );
    }
    assertSubtype(input.salesDiscounts, 'sales_discounts', 'The short collection');
  }
  const receivable: JournalLineDraft | null =
    input.uncollectedPoisha === 0n
      ? null
      : {
          accountId: input.courierReceivable.accountId,
          debitPoisha: ZERO,
          creditPoisha: input.uncollectedPoisha,
          branchId: lineBranch(input.courierReceivable, input.branchId),
          partyType: 'courier',
          partyId: input.courierId,
          memo: 'Not collected at the door: the exchange’s credit.',
        };
  const lines = present([
    input.advanceSpentPoisha > 0n
      ? line(input.customerAdvance, input.branchId, 'debit', input.advanceSpentPoisha)
      : line(input.customerAdvance, input.branchId, 'credit', sub(ZERO, input.advanceSpentPoisha)),
    input.salesDiscounts === undefined
      ? null
      : line(
          input.salesDiscounts,
          input.branchId,
          'debit',
          input.shortPoisha,
          'Short collection at the exchange’s door.',
        ),
    receivable,
  ]);
  return {
    businessDate: businessDate(input.occurredAt),
    sourceType: 'order_takeback',
    sourceId: input.takebackId.toLowerCase(),
    event: 'door',
    idempotencyKey: idempotencyKey('order_takeback', input.takebackId, 'door'),
    memo: input.memo,
    reversesJournalId: null,
    lines,
  };
}

export interface OrderExchangeReceivedInput {
  /** The take-back carrying the exchange. `order_takeback:<id>:received`. */
  readonly takebackId: string;
  readonly occurredAt: Date;
  readonly inventory: PostingAccount;
  readonly goodsInTransit: PostingAccount;
  /** Needed when a piece is missing. */
  readonly otherReceivable?: PostingAccount | undefined;
  /** Σ pieces back × their dispatch cost: what the movements put on the shelves. */
  readonly receivedCostPoisha: Poisha;
  /** Σ pieces not in the bag × their dispatch cost: claimed from the courier. */
  readonly missingCostPoisha: Poisha;
  readonly branchId: string | null;
  readonly memo: string | null;
  /** What is missing and from which courier, for whoever settles the claim. */
  readonly claimMemo: string | null;
}

export function orderExchangeReceivedDraft(input: OrderExchangeReceivedInput): JournalDraft {
  assertSubtype(input.inventory, 'inventory', 'The old pieces back on the shelf');
  assertSubtype(input.goodsInTransit, 'goods_in_transit', 'The old pieces with the rider');
  if (input.receivedCostPoisha < 0n || input.missingCostPoisha < 0n) {
    throw new LedgerError('POSTING_INPUT_INVALID', 'A receipt cannot carry negative amounts.');
  }
  const total = add(input.receivedCostPoisha, input.missingCostPoisha);
  if (total === 0n) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'Those pieces are carried at no cost, so their receipt posts nothing.',
    );
  }
  if (input.missingCostPoisha > 0n) {
    if (input.otherReceivable === undefined) {
      throw new LedgerError(
        'POSTING_INPUT_INVALID',
        'A piece is missing, so the receipt needs the Other receivables account for the claim.',
      );
    }
    assertSubtype(input.otherReceivable, 'other_receivable', 'The courier claim');
  }
  const lines = present([
    line(input.inventory, input.branchId, 'debit', input.receivedCostPoisha),
    input.otherReceivable === undefined
      ? null
      : line(
          input.otherReceivable,
          input.branchId,
          'debit',
          input.missingCostPoisha,
          input.claimMemo,
        ),
    line(input.goodsInTransit, input.branchId, 'credit', total),
  ]);
  return {
    businessDate: businessDate(input.occurredAt),
    sourceType: 'order_takeback',
    sourceId: input.takebackId.toLowerCase(),
    event: 'received',
    idempotencyKey: idempotencyKey('order_takeback', input.takebackId, 'received'),
    memo: input.memo,
    reversesJournalId: null,
    lines,
  };
}
