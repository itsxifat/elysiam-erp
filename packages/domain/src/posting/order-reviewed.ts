import { businessDate } from '../dates/index.js';
import {
  idempotencyKey,
  LedgerError,
  type JournalDraft,
  type JournalLineDraft,
} from '../ledger/index.js';
import { ZERO, type Poisha } from '../money/index.js';
import { deliveryPostsNothing, orderDeliveredDraft } from './order-delivered.js';
import { paidReturnLines } from './order-paid-return.js';
import { assertSubtype, lineBranch, type PostingAccount } from './supply-received.js';

/**
 * An outcome review's booking in place of an earlier one (M58, D-1041).
 *
 * An order booked on a courier's word, or by a review someone later redid, is corrected the way
 * §7 corrects anything: its delivery bookings (the delivery, any take-back of D-1028, any earlier
 * review) are **reversed**, each by the ledger's own reversal pointing at it, and this journal
 * posts what the review says in their place. One journal, so the pieces only balance together:
 *
 * - **the kept pieces' delivery**, exactly as §7's delivery rule books it (`orderDeliveredDraft`'s
 *   lines): Dr Courier receivable (what the rider collected), Dr Customer advance, Dr or Cr Sales
 *   discounts (the difference), Cr Sales revenue (the kept pieces at the order's terms), Cr
 *   Delivery charge income (the charge paid, D-1039), Dr COGS / Cr Goods in transit;
 * - or, with nothing kept, **the charge a returning buyer paid** (`paidReturnLines`);
 * - **pieces already back** that a reversed take-back had moved from COGS to Inventory: Dr
 *   Inventory / Cr Goods in transit, since they are back on the shelf and were never sold;
 * - **pieces of a received parcel neither kept nor back**: a claim on the courier, Dr Other
 *   receivables / Cr Goods in transit (D-1030).
 *
 * Pieces neither kept nor back on a parcel still coming home need no line: the reversed delivery
 * already put them back in Goods in transit, where the station's receipt takes them from.
 *
 * Keyed `order:<id>:reviewed_<n>`, n the review's revision, so a redone review posts again.
 */
export interface OrderReviewedDelivery {
  /** The kept pieces at the order's own terms. */
  readonly netItemsPoisha: Poisha;
  /** The delivery charge the buyer paid (D-1039). */
  readonly deliveryChargePoisha: Poisha;
  readonly advanceAppliedPoisha: Poisha;
  readonly collectedPoisha: Poisha;
  /** The kept pieces at their dispatch cost. */
  readonly costPoisha: Poisha;
  readonly differenceReason: string | null;
}

export interface OrderReviewedInput {
  readonly orderId: string;
  readonly occurredAt: Date;
  /** The review's revision, from 1. */
  readonly revision: number;

  readonly courierReceivable: PostingAccount;
  readonly courierId: string;
  readonly salesRevenue: PostingAccount;
  readonly deliveryIncome: PostingAccount;
  readonly cogs: PostingAccount;
  readonly goodsInTransit: PostingAccount;
  readonly inventory: PostingAccount;
  readonly otherReceivable: PostingAccount;
  readonly customerAdvance?: PostingAccount | undefined;
  readonly salesDiscounts?: PostingAccount | undefined;

  /** The kept pieces' delivery; null when nothing was kept. */
  readonly delivery: OrderReviewedDelivery | null;
  /** The delivery charge a returning buyer paid; zero unless nothing was kept. */
  readonly paidReturnPoisha: Poisha;
  /** Pieces back on the shelf that a reversed take-back had booked, at their dispatch cost. */
  readonly backCostPoisha: Poisha;
  /** Pieces of a received parcel neither kept nor back, at their dispatch cost. */
  readonly missingCostPoisha: Poisha;

  readonly branchId: string | null;
  readonly memo: string | null;
}

function pair(
  debit: PostingAccount,
  credit: PostingAccount,
  amount: Poisha,
  branchId: string | null,
  memo: string | null,
): JournalLineDraft[] {
  return [
    {
      accountId: debit.accountId,
      debitPoisha: amount,
      creditPoisha: ZERO,
      branchId: lineBranch(debit, branchId),
      partyType: null,
      partyId: null,
      memo,
    },
    {
      accountId: credit.accountId,
      debitPoisha: ZERO,
      creditPoisha: amount,
      branchId: lineBranch(credit, branchId),
      partyType: null,
      partyId: null,
      memo: null,
    },
  ];
}

/** Whether the review books nothing at all: nothing kept, nothing paid, nothing to move. */
export function reviewedPostsNothing(
  input: Pick<
    OrderReviewedInput,
    'delivery' | 'paidReturnPoisha' | 'backCostPoisha' | 'missingCostPoisha'
  >,
): boolean {
  return (
    (input.delivery === null || deliveryPostsNothing(input.delivery)) &&
    input.paidReturnPoisha <= 0n &&
    input.backCostPoisha <= 0n &&
    input.missingCostPoisha <= 0n
  );
}

export function orderReviewedDraft(input: OrderReviewedInput): JournalDraft {
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
    throw new LedgerError('POSTING_INPUT_INVALID', 'A review revision counts from 1.');
  }
  assertSubtype(input.inventory, 'inventory', 'Returned stock');
  assertSubtype(input.goodsInTransit, 'goods_in_transit', 'Stock with the courier');
  assertSubtype(input.otherReceivable, 'other_receivable', 'The courier claim');
  for (const [what, amount] of [
    ['The charge paid on a return', input.paidReturnPoisha],
    ['The pieces back', input.backCostPoisha],
    ['The pieces missing', input.missingCostPoisha],
  ] as const) {
    if (amount < 0n) throw new LedgerError('POSTING_INPUT_INVALID', `${what} cannot be negative.`);
  }
  if (input.delivery !== null && input.paidReturnPoisha > 0n) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'A review either delivers the kept pieces or books the charge on a return, never both.',
    );
  }
  if (reviewedPostsNothing(input)) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'This review books nothing, so there is no journal to post.',
    );
  }

  const event = `reviewed_${String(input.revision)}`;
  const lines: JournalLineDraft[] = [];
  if (input.delivery !== null && !deliveryPostsNothing(input.delivery)) {
    lines.push(
      ...orderDeliveredDraft({
        orderId: input.orderId,
        occurredAt: input.occurredAt,
        partial: true,
        courierReceivable: input.courierReceivable,
        courierId: input.courierId,
        salesRevenue: input.salesRevenue,
        deliveryIncome: input.deliveryIncome,
        cogs: input.cogs,
        goodsInTransit: input.goodsInTransit,
        customerAdvance: input.customerAdvance,
        salesDiscounts: input.salesDiscounts,
        netItemsPoisha: input.delivery.netItemsPoisha,
        deliveryChargePoisha: input.delivery.deliveryChargePoisha,
        advanceAppliedPoisha: input.delivery.advanceAppliedPoisha,
        collectedPoisha: input.delivery.collectedPoisha,
        costPoisha: input.delivery.costPoisha,
        differenceReason: input.delivery.differenceReason,
        branchId: input.branchId,
        memo: input.memo,
      }).lines,
    );
  }
  if (input.paidReturnPoisha > 0n) {
    lines.push(
      ...paidReturnLines({
        courierReceivable: input.courierReceivable,
        courierId: input.courierId,
        deliveryIncome: input.deliveryIncome,
        amountPoisha: input.paidReturnPoisha,
        branchId: input.branchId,
      }),
    );
  }
  if (input.backCostPoisha > 0n) {
    lines.push(
      ...pair(
        input.inventory,
        input.goodsInTransit,
        input.backCostPoisha,
        input.branchId,
        'Pieces back at the return station: never sold.',
      ),
    );
  }
  if (input.missingCostPoisha > 0n) {
    lines.push(
      ...pair(
        input.otherReceivable,
        input.goodsInTransit,
        input.missingCostPoisha,
        input.branchId,
        'Courier claim: pieces neither kept by the buyer nor returned.',
      ),
    );
  }

  return {
    businessDate: businessDate(input.occurredAt),
    sourceType: 'order',
    sourceId: input.orderId.toLowerCase(),
    event,
    idempotencyKey: idempotencyKey('order', input.orderId, event),
    memo: input.memo,
    reversesJournalId: null,
    lines,
  };
}
