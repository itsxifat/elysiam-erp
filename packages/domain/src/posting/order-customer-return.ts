import { businessDate } from '../dates/index.js';
import {
  idempotencyKey,
  LedgerError,
  type JournalDraft,
  type JournalLineDraft,
} from '../ledger/index.js';
import { poisha, sub, ZERO, type Poisha } from '../money/index.js';
import { assertSubtype, lineBranch, type PostingAccount } from './supply-received.js';

/**
 * A customer return's receipt (M59, D-1054): pieces a delivered order's buyer gave back, in the
 * brand's hands at the return station.
 *
 *     Dr Sales revenue            N          the pieces' value as their delivery booked it
 *       Cr Sales discounts        S          their share of a short collection (D-1060)
 *       Cr Customer advance       N − S − C  owed to the buyer: refunded or kept as credit
 *       Cr Delivery charge income C          the return's charge, which the buyer bears
 *     Dr Inventory                           the pieces at their dispatch cost: back on the shelf
 *       Cr COGS
 *
 * **Sales discounts** takes back the pieces' share of what the delivery booked there when the rider
 * collected less than the COD (D-1060): the buyer never paid it, so they are never owed it. An
 * over-collection is a negative share, a debit to the same account, and the buyer gets it back.
 *
 * The delivery's own journal is untouched. The courier collected what it collected, the advance
 * it applied stays applied (the buyer paid in full), and the courier's statement is still the
 * check on its receivable. This journal takes back the part of the sale the buyer returned, as
 * D-1028's correction does for a partly delivered parcel, and owes the buyer the difference.
 *
 * **Customer advance** rather than Other payables: what the brand owes a buyer is buyer credit,
 * which a later order spends as its advance or accounts refunds (D-1055). Both are already how
 * Customer advance is relieved (the delivery journal, `customerAdvanceDraft`'s refund).
 *
 * **Delivery charge income** for the charge: the buyer pays it out of what they are owed, as they
 * would pay a delivery charge, and the courier's charge for the pickup is an expense booked from
 * its statement like any other (§7's courier settlement).
 *
 * Keyed on the take-back, `order_takeback:<id>:received`: one receipt per take-back, so a retry
 * of the same receipt posts nothing, and a second take-back of the same order posts its own.
 */
export interface OrderCustomerReturnInput {
  readonly takebackId: string;
  readonly occurredAt: Date;
  readonly salesRevenue: PostingAccount;
  /** Needed when `collectionSharePoisha` is not zero. */
  readonly salesDiscounts?: PostingAccount | undefined;
  readonly customerAdvance: PostingAccount;
  readonly deliveryIncome: PostingAccount;
  readonly inventory: PostingAccount;
  readonly cogs: PostingAccount;
  /** N: the net value the delivery booked for the pieces that came back. */
  readonly valuePoisha: Poisha;
  /** S: the pieces' share of the order's collection difference (D-1060), signed; no more than N. */
  readonly collectionSharePoisha: Poisha;
  /** C: the return's charge, no more than N − S. */
  readonly chargePoisha: Poisha;
  /** Σ pieces back × their dispatch cost. */
  readonly costPoisha: Poisha;
  readonly branchId: string | null;
  readonly memo: string | null;
}

function line(
  account: PostingAccount,
  branchId: string | null,
  side: 'debit' | 'credit',
  amount: Poisha,
  memo: string | null,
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

export function orderCustomerReturnDraft(input: OrderCustomerReturnInput): JournalDraft {
  assertSubtype(input.salesRevenue, 'sales_revenue', 'Sales');
  assertSubtype(input.customerAdvance, 'customer_advance', 'What the buyer is owed');
  assertSubtype(input.deliveryIncome, 'delivery_charge_income', 'The return charge');
  assertSubtype(input.inventory, 'inventory', 'Returned stock');
  assertSubtype(input.cogs, 'cogs', 'Cost of goods sold');
  for (const [what, amount] of [
    ['The pieces’ value', input.valuePoisha],
    ['The return charge', input.chargePoisha],
    ['The dispatch cost', input.costPoisha],
  ] as const) {
    if (amount < 0n) {
      throw new LedgerError('POSTING_INPUT_INVALID', `${what} cannot be negative.`);
    }
  }
  const share = input.collectionSharePoisha;
  if (share > input.valuePoisha) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'The pieces’ share of a short collection cannot be more than they are worth.',
    );
  }
  if (share !== 0n) {
    if (input.salesDiscounts === undefined) {
      throw new LedgerError(
        'POSTING_INPUT_INVALID',
        'A short or over collection is taken back through Sales discounts (D-1060).',
      );
    }
    assertSubtype(input.salesDiscounts, 'sales_discounts', 'The collection difference');
  }
  const paid = sub(input.valuePoisha, share);
  if (input.chargePoisha > paid) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'The return charge cannot be more than the buyer paid for the pieces that came back.',
    );
  }

  const owed = sub(paid, input.chargePoisha);
  // Widened before negating, as the delivery's own difference line does.
  const raw: bigint = share;
  const magnitude = poisha(raw > 0n ? raw : -raw);
  const lines = [
    line(input.salesRevenue, input.branchId, 'debit', input.valuePoisha, null),
    input.salesDiscounts === undefined
      ? null
      : line(
          input.salesDiscounts,
          input.branchId,
          share > 0n ? 'credit' : 'debit',
          magnitude,
          'Returned pieces’ share of the collection difference.',
        ),
    line(
      input.customerAdvance,
      input.branchId,
      'credit',
      owed,
      'Owed to the buyer for pieces they returned.',
    ),
    line(input.deliveryIncome, input.branchId, 'credit', input.chargePoisha, 'Return charge.'),
    line(input.inventory, input.branchId, 'debit', input.costPoisha, null),
    line(input.cogs, input.branchId, 'credit', input.costPoisha, null),
  ].filter((entry): entry is JournalLineDraft => entry !== null);

  if (lines.length === 0) {
    // Pieces carried at no price and no cost: the movements are the record, and a journal of
    // zero cannot exist. The caller skips the post.
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      'Those pieces carry no value, so taking them back posts nothing.',
    );
  }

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
