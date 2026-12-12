import { businessDate } from '../dates/index.js';
import {
  idempotencyKey,
  LedgerError,
  type JournalDraft,
  type JournalLineDraft,
} from '../ledger/index.js';
import { ZERO, type Poisha } from '../money/index.js';
import { assertSubtype, lineBranch, type PostingAccount } from './supply-received.js';

/**
 * A paid return (M58, D-1040; closes D-153's follow-up).
 *
 * The buyer gave every piece back and paid the rider the delivery charge, or part of it. That is
 * how Steadfast's riders work a refusal: the charge is taken at the door and the parcel is
 * reported "partially delivered". Nothing was sold, so no revenue and no cost; the charge is
 * delivery income and the courier owes it to us:
 *
 *     Dr Courier receivable (the courier)
 *       Cr Delivery charge income
 *
 * The pieces come home through the ordinary return (`orderReturnDraft` at the station).
 *
 * `paidReturnLines` is shared with the review's correction (`orderReviewedDraft`), which books the
 * same pair when it turns an order booked on a courier's word into a paid return.
 */
export interface OrderPaidReturnInput {
  /** The order's id. `order:<uuid>:paid_return`. */
  readonly orderId: string;
  readonly occurredAt: Date;
  readonly courierReceivable: PostingAccount;
  readonly courierId: string;
  readonly deliveryIncome: PostingAccount;
  /** What the rider collected for delivery. Positive. */
  readonly amountPoisha: Poisha;
  readonly branchId: string | null;
  readonly memo: string | null;
}

export function paidReturnLines(
  input: Omit<OrderPaidReturnInput, 'orderId' | 'occurredAt' | 'memo'>,
): JournalLineDraft[] {
  assertSubtype(input.courierReceivable, 'courier_receivable', 'The courier balance');
  assertSubtype(input.deliveryIncome, 'delivery_charge_income', 'The delivery charge');
  if (input.courierId.length === 0) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'A paid return names the courier that collected it.',
    );
  }
  if (input.amountPoisha <= 0n) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'Nothing was paid for delivery, so the return posts nothing.',
    );
  }
  return [
    {
      accountId: input.courierReceivable.accountId,
      debitPoisha: input.amountPoisha,
      creditPoisha: ZERO,
      branchId: lineBranch(input.courierReceivable, input.branchId),
      partyType: 'courier',
      partyId: input.courierId,
      memo: 'Delivery charge paid on a return.',
    },
    {
      accountId: input.deliveryIncome.accountId,
      debitPoisha: ZERO,
      creditPoisha: input.amountPoisha,
      branchId: lineBranch(input.deliveryIncome, input.branchId),
      partyType: null,
      partyId: null,
      memo: null,
    },
  ];
}

export function orderPaidReturnDraft(input: OrderPaidReturnInput): JournalDraft {
  return {
    businessDate: businessDate(input.occurredAt),
    sourceType: 'order',
    sourceId: input.orderId.toLowerCase(),
    event: 'paid_return',
    idempotencyKey: idempotencyKey('order', input.orderId, 'paid_return'),
    memo: input.memo,
    reversesJournalId: null,
    lines: paidReturnLines(input),
  };
}
