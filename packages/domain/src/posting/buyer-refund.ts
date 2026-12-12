import { businessDate } from '../dates/index.js';
import { idempotencyKey, LedgerError, type JournalDraft } from '../ledger/index.js';
import { ZERO, type Poisha } from '../money/index.js';
import { assertSubtype, lineBranch, type PostingAccount } from './supply-received.js';

/**
 * A buyer's credit paid back to them (M59, D-1055):
 *
 *     Dr Customer advance / Cr Wallet
 *
 * What a take-back owes a buyer sits in Customer advance as buyer credit until a later order
 * spends it or accounts pays it back. Paying it back is this journal, from the wallet the money
 * left (the bKash merchant number, the till, the bank), which only the person who sent it knows.
 * The same shape as an advance's refund (`customerAdvanceDraft`), keyed on the refund instead,
 * `buyer_refund:<id>:paid`: one payment per refund however often it is retried.
 */
const WALLET_SUBTYPES = ['wallet_cash', 'wallet_bank', 'wallet_bkash', 'wallet_mfs_other'] as const;

export interface BuyerRefundInput {
  readonly refundId: string;
  readonly occurredAt: Date;
  readonly customerAdvance: PostingAccount;
  readonly wallet: PostingAccount;
  readonly amountPoisha: Poisha;
  readonly branchId: string | null;
  readonly memo: string | null;
}

export function buyerRefundDraft(input: BuyerRefundInput): JournalDraft {
  assertSubtype(input.customerAdvance, 'customer_advance', 'The buyer’s credit');
  if (!(WALLET_SUBTYPES as readonly string[]).includes(input.wallet.subtype)) {
    throw new LedgerError(
      'POSTING_INPUT_INVALID',
      `A refund is paid from a wallet, not from a ${input.wallet.subtype} account.`,
    );
  }
  if (input.amountPoisha <= 0n) {
    throw new LedgerError('POSTING_INPUT_INVALID', 'A refund must be a positive amount.');
  }
  return {
    businessDate: businessDate(input.occurredAt),
    sourceType: 'buyer_refund',
    sourceId: input.refundId.toLowerCase(),
    event: 'paid',
    idempotencyKey: idempotencyKey('buyer_refund', input.refundId, 'paid'),
    memo: input.memo,
    reversesJournalId: null,
    lines: [
      {
        accountId: input.customerAdvance.accountId,
        debitPoisha: input.amountPoisha,
        creditPoisha: ZERO,
        branchId: lineBranch(input.customerAdvance, input.branchId),
        partyType: null,
        partyId: null,
        memo: null,
      },
      {
        accountId: input.wallet.accountId,
        debitPoisha: ZERO,
        creditPoisha: input.amountPoisha,
        branchId: lineBranch(input.wallet, input.branchId),
        partyType: null,
        partyId: null,
        memo: null,
      },
    ],
  };
}
