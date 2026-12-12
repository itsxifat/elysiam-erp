import type { Tx } from '@elysium/db';
import type { AccountSubtype, JournalDraft, PostingAccount } from '@elysium/domain';

/**
 * The ledger's service interface for other modules (invariant 12).
 *
 * Every module that moves money — supply, delivery, POS, payroll, payouts —
 * posts through this and never touches `ledger.*` tables itself. The call
 * joins the caller's own `withOrg()` transaction, so the business change and
 * its journal commit together or not at all.
 *
 * `post` and `reverse` write no audit row: the caller writes one, in the same
 * transaction, for the business event it posted (`AuditService.record`). Cash
 * in, period close and reopen do; every future caller must too (audit N9).
 */

/** Who is posting, for `created_by` and the audit trail. */
export interface LedgerActor {
  readonly orgId: string;
  readonly userId: string;
}

export interface PostResult {
  readonly journalId: string;
  /** False when the idempotency key had already been posted: nothing was written. */
  readonly created: boolean;
  readonly businessDate: string;
}

/**
 * A wallet account, with whether it is still in use.
 *
 * `isActive` is carried rather than filtered out in the query, because the caller owes
 * two different answers: "no such wallet in this brand" is a wrong request, and "that
 * wallet is deactivated" is a right request about a closed account. A lookup that
 * filtered would collapse them into the first.
 */
export interface WalletAccount extends PostingAccount {
  readonly isActive: boolean;
}

/**
 * A wallet a person may be offered to pay from: its account id and its name, nothing else
 * (D-396). No balance, no code, no branch — the caller is a module whose users hold no
 * `read Wallet`, and a picker needs only enough to choose.
 */
export interface WalletChoice {
  readonly accountId: string;
  readonly name: string;
}

export interface LedgerApi {
  /**
   * Post a journal built by a posting rule in `packages/domain/src/posting`.
   *
   * Idempotent: the same key posted again returns the first journal and
   * writes nothing. The same key with *different* content is refused with
   * `IDEMPOTENCY_CONFLICT` (D-082). Refuses a closed period (`PERIOD_CLOSED`),
   * an inactive or foreign account, and anything `validateJournalDraft`
   * refuses. The database checks balance again at commit.
   */
  post(tx: Tx, actor: LedgerActor, draft: JournalDraft): Promise<PostResult>;

  /** Whether a posting date falls in or before a closed accounting period. */
  isPeriodClosed(tx: Tx, orgId: string, at: Date): Promise<boolean>;

  /**
   * Undo a posted journal with a reversal journal dated today (Asia/Dhaka),
   * the only correction the ledger allows (invariant 2). Reversing twice
   * returns the first reversal; a reversal cannot itself be reversed.
   */
  reverse(
    tx: Tx,
    actor: LedgerActor,
    journalId: string,
    reason: string,
    at?: Date,
  ): Promise<PostResult>;

  /**
   * One of the chart's system accounts, by subtype (§7, D-084).
   *
   * Here rather than copied into each caller: resolving a subtype means reading
   * `ledger.accounts`, and a module that queries that table itself is a module that
   * will still be querying it the day the chart grows a second account per subtype
   * (invariant 12). Null when the org's chart has no such account, which means the
   * chart is broken — the template seeds all forty-one — so the caller says so rather
   * than posting the value somewhere else.
   */
  accountBySubtype(tx: Tx, orgId: string, subtype: AccountSubtype): Promise<PostingAccount | null>;

  /**
   * A wallet account by id, for a module paying money out of one.
   *
   * Restricted to the `wallet_*` subtypes here rather than checked by the caller: the id
   * arrives in a request body, and an unrestricted lookup would let somebody name
   * `sales_revenue` and have it credited. Null means "no such wallet", which is a
   * different answer from the posting rule's refusal — that one means the code chose
   * wrong, this one means the request did.
   */
  walletAccountById(tx: Tx, orgId: string, id: string): Promise<WalletAccount | null>;

  /**
   * The org's active wallet accounts, as id and name, in chart order (D-396).
   *
   * Exactly the set `walletAccountById` accepts as active, so a picker built from this offers
   * nothing the paying module would then refuse as "no such wallet" or "deactivated". For a
   * module that pays out of a wallet on behalf of a role that may not read wallets — HR's
   * payroll — which is why it carries no balance.
   */
  activeWallets(tx: Tx, orgId: string): Promise<readonly WalletChoice[]>;

  /**
   * Σ debit − Σ credit on `courier_receivable`, per courier party, as of a business date.
   *
   * Derived on every read from `ledger.journal_lines`, never from a maintained column: a
   * `receivable_poisha` on the courier drifts the first time a journal posts by a path
   * that forgot to update it, and nobody finds out until a courier disputes a statement.
   * Keyed by `party_id`, which is `sales.couriers.id` — the same party §7's delivery and
   * settlement journals name.
   */
  courierReceivables(tx: Tx, orgId: string, asOf: string): Promise<ReadonlyMap<string, bigint>>;

  /**
   * One journal's lines with each account's subtype, in line order, or nothing for a
   * journal that is not this org's. For a module that has to read back what it posted —
   * M14a's reconciliation compares the opening journal with what was imported.
   */
  journalLines(tx: Tx, orgId: string, journalId: string): Promise<readonly JournalLineView[]>;

  /**
   * A source's journals that have not been reversed, oldest first, with each one's event (the
   * key's last part). M58's outcome review reverses an order's live delivery bookings before it
   * posts its own (D-1041); reading them here keeps it off `ledger.journals` (invariant 12).
   */
  liveJournalsOf(
    tx: Tx,
    orgId: string,
    source: { readonly type: string; readonly id: string },
  ): Promise<readonly LiveJournal[]>;

  /**
   * Σ debit and Σ credit per account and party on the given subtypes, for lines dated on
   * or before `asOf`. Derived from `ledger.journal_lines` on every read, like every
   * balance in this module.
   */
  balancesAsOf(
    tx: Tx,
    orgId: string,
    asOf: string,
    subtypes: readonly AccountSubtype[],
  ): Promise<readonly AccountPartyBalance[]>;
}

export interface LiveJournal {
  readonly id: string;
  readonly event: string;
  readonly businessDate: string;
}

export interface JournalLineView {
  readonly accountId: string;
  readonly subtype: string;
  readonly partyType: string | null;
  readonly partyId: string | null;
  readonly debitPoisha: bigint;
  readonly creditPoisha: bigint;
}

export interface AccountPartyBalance {
  readonly accountId: string;
  readonly subtype: string;
  readonly partyId: string | null;
  readonly debitPoisha: bigint;
  readonly creditPoisha: bigint;
}

/** The Nest injection token for `LedgerApi`. */
export const LEDGER_API = Symbol('LedgerApi');
