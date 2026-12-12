import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { skus } from '../catalog/index.js';
import { primaryId, timestamps } from '../columns.js';
import { journals, ledgerAccounts } from '../ledger/index.js';
import { customers, orderLines, orders, sales } from '../orders/index.js';
import { organizations } from '../org/index.js';

/**
 * M59: what comes back after a delivery, and what the brand then owes the buyer (D-1054 to
 * D-1059). Every row here is an agent's or an accountant's doing: nothing is offered to the
 * customer (the owner, 2026-12-07).
 */

/** D-234's reasons, the same list `sales.order_returns` holds. */
const RETURN_REASONS = sql`('customer_refused', 'customer_unreachable', 'wrong_address', 'changed_mind', 'size_issue', 'quality_issue', 'wrong_item', 'damaged_in_transit', 'late_delivery', 'price_dispute', 'other')`;

/**
 * A take-back: delivered pieces coming back to the brand (D-1054).
 *
 * `customer_return` is the buyer giving pieces back; `exchange` (Part B) is the old pieces of an
 * exchange coming back with the new parcel's rider. Nothing posts when it opens: the pieces are
 * still with the buyer. It is received once, at the return station, which books the stock and
 * the journal; until then the agent may cancel it, and an exchange is called off when its new
 * parcel comes back.
 */
export const orderTakebacks = sales.table(
  'order_takebacks',
  {
    id: primaryId,
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id').notNull(),
    /** The order's buyer, copied: whose balance the receipt credits. */
    customerId: uuid('customer_id').notNull(),
    /** Part B: the exchange order (B) whose rider brings these pieces back. */
    exchangeOrderId: uuid('exchange_order_id'),
    kind: text('kind').notNull(),
    /** `open` → `received` | `cancelled`; an exchange's `called_off`. */
    status: text('status').notNull().default('open'),
    /** How the pieces come back. */
    how: text('how').notNull(),
    returnReason: text('return_reason').notNull(),
    note: text('note'),
    /** What the buyer bears for the return (D-1054): delivery income, deducted from what is owed. */
    chargePoisha: bigint('charge_poisha', { mode: 'bigint' }).notNull(),
    /** Refund or credit: the agent's choice, for what the receipt leaves owed (D-1055). */
    refundChoice: text('refund_choice').notNull(),
    /**
     * A courier pickup asked through the API (D-1058): `queued` (the job is out), `requested`
     * (the courier took it), `refused` (book it by hand), `failed` (no answer after the retries).
     */
    courierRequestState: text('courier_request_state'),
    courierRequestRef: text('courier_request_ref'),
    courierRequestMessage: text('courier_request_message'),
    /** The pickup's consignment ID when it was booked by hand, for reference. */
    pickupConsignmentNo: text('pickup_consignment_no'),
    /** At the receipt: N, the pieces' value as their delivery booked it, and what is owed (N − C). */
    valuePoisha: bigint('value_poisha', { mode: 'bigint' }),
    owedPoisha: bigint('owed_poisha', { mode: 'bigint' }),
    /** The receipt's journal. */
    journalId: uuid('journal_id'),
    /**
     * Part B (D-1056): when the exchange parcel was delivered and the old pieces' sale was reversed
     * (the swap). Until then the exchange posts nothing and can still be called off.
     */
    swappedAt: timestamp('swapped_at', { withTimezone: true, mode: 'date' }),
    /** The swap's journal: Dr Sales revenue / Cr Customer advance, Dr Goods in transit / Cr COGS. */
    swapJournalId: uuid('swap_journal_id'),
    /**
     * An exchange's credit for the old pieces, fixed when it opens: what the buyer paid for them
     * (N − their share of a short collection, D-1060). The new order's COD was priced with it, and
     * the swap credits exactly this to Customer advance.
     */
    creditPoisha: bigint('credit_poisha', { mode: 'bigint' }),
    /** What the exchange parcel's delivery left of that credit: on the buyer's balance. */
    leftoverPoisha: bigint('leftover_poisha', { mode: 'bigint' }),
    openedBy: text('opened_by').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    closedBy: text('closed_by'),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
    ...timestamps,
  },
  (table) => [
    unique('order_takebacks_org_id_id_key').on(table.orgId, table.id),
    index('order_takebacks_org_idx').on(table.orgId),
    index('order_takebacks_org_order_idx').on(table.orgId, table.orderId),
    index('order_takebacks_org_status_idx').on(table.orgId, table.status, table.openedAt),
    index('order_takebacks_org_customer_idx').on(table.orgId, table.customerId),
    // One take-back at a time per order: a second would count the same pieces twice.
    uniqueIndex('order_takebacks_one_open_idx')
      .on(table.orgId, table.orderId)
      .where(sql`${table.status} = 'open'`),
    uniqueIndex('order_takebacks_exchange_order_idx')
      .on(table.orgId, table.exchangeOrderId)
      .where(sql`${table.exchangeOrderId} is not null`),
    foreignKey({
      name: 'order_takebacks_org_id_order_id_fk',
      columns: [table.orgId, table.orderId],
      foreignColumns: [orders.orgId, orders.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_takebacks_org_id_customer_id_fk',
      columns: [table.orgId, table.customerId],
      foreignColumns: [customers.orgId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_takebacks_org_id_exchange_order_id_fk',
      columns: [table.orgId, table.exchangeOrderId],
      foreignColumns: [orders.orgId, orders.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_takebacks_org_id_journal_id_fk',
      columns: [table.orgId, table.journalId],
      foreignColumns: [journals.orgId, journals.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_takebacks_org_id_swap_journal_id_fk',
      columns: [table.orgId, table.swapJournalId],
      foreignColumns: [journals.orgId, journals.id],
    }).onDelete('restrict'),
    check('order_takebacks_kind', sql`${table.kind} in ('customer_return', 'exchange')`),
    check(
      'order_takebacks_status',
      sql`${table.status} in ('open', 'received', 'cancelled', 'called_off')`,
    ),
    check(
      'order_takebacks_how',
      sql`${table.how} in ('courier_pickup', 'customer_sends', 'in_hand', 'exchange_parcel')`,
    ),
    check(
      'order_takebacks_kind_how',
      sql`(${table.kind} = 'exchange') = (${table.how} = 'exchange_parcel')
          and (${table.kind} = 'exchange') = (${table.exchangeOrderId} is not null)`,
    ),
    check('order_takebacks_return_reason', sql`${table.returnReason} in ${RETURN_REASONS}`),
    check('order_takebacks_refund_choice', sql`${table.refundChoice} in ('refund', 'credit')`),
    check(
      'order_takebacks_amounts',
      sql`${table.chargePoisha} >= 0 and ${table.chargePoisha} <= 9000000000000000
          and (${table.valuePoisha} is null or ${table.valuePoisha} >= 0)
          and (${table.owedPoisha} is null or ${table.owedPoisha} >= 0)`,
    ),
    check(
      'order_takebacks_received',
      sql`(${table.status} = 'received')
          = (${table.valuePoisha} is not null and ${table.owedPoisha} is not null)`,
    ),
    // Part B (D-1056): an exchange carries its credit; only it swaps; the leftover comes after the swap.
    check(
      'order_takebacks_swap',
      sql`(${table.kind} = 'exchange') = (${table.creditPoisha} is not null)
          and (${table.swappedAt} is null or ${table.kind} = 'exchange')
          and (${table.swapJournalId} is null or ${table.swappedAt} is not null)
          and (${table.leftoverPoisha} is null or ${table.swappedAt} is not null)
          and (${table.creditPoisha} is null or ${table.creditPoisha} between 0 and 9000000000000000)
          and (${table.leftoverPoisha} is null
               or (${table.leftoverPoisha} >= 0 and ${table.leftoverPoisha} <= ${table.creditPoisha}))`,
    ),
    // An exchange is called off only before its swap, received only after it, and charges nothing
    // (the buyer pays the new parcel's delivery charge instead).
    check(
      'order_takebacks_exchange_states',
      sql`(${table.status} <> 'called_off' or (${table.kind} = 'exchange' and ${table.swappedAt} is null))
          and (${table.kind} <> 'exchange' or ${table.status} <> 'received' or ${table.swappedAt} is not null)
          and (${table.kind} <> 'exchange' or ${table.chargePoisha} = 0)`,
    ),
    check(
      'order_takebacks_closed',
      sql`(${table.status} = 'open') = (${table.closedAt} is null and ${table.closedBy} is null)`,
    ),
    check(
      'order_takebacks_courier_request_state',
      sql`${table.courierRequestState} is null
          or ${table.courierRequestState} in ('queued', 'requested', 'refused', 'failed')`,
    ),
    check(
      'order_takebacks_courier_request_only_pickup',
      sql`${table.courierRequestState} is null or ${table.how} = 'courier_pickup'`,
    ),
    check(
      'order_takebacks_text_lengths',
      sql`(${table.note} is null or char_length(${table.note}) <= 500)
          and (${table.courierRequestRef} is null or char_length(${table.courierRequestRef}) <= 100)
          and (${table.courierRequestMessage} is null or char_length(${table.courierRequestMessage}) <= 500)
          and (${table.pickupConsignmentNo} is null or char_length(${table.pickupConsignmentNo}) <= 100)`,
    ),
  ],
);

/** The pieces of one take-back, by order line (one line per SKU on an order). */
export const orderTakebackLines = sales.table(
  'order_takeback_lines',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    takebackId: uuid('takeback_id').notNull(),
    orderLineId: uuid('order_line_id').notNull(),
    skuId: uuid('sku_id').notNull(),
    /** How many the agent said are coming back. */
    qty: integer('qty').notNull(),
    /** How many the station received: null until the receipt. */
    receivedQty: integer('received_qty'),
  },
  (table) => [
    primaryKey({
      name: 'order_takeback_lines_pkey',
      columns: [table.takebackId, table.orderLineId],
    }),
    index('order_takeback_lines_org_idx').on(table.orgId),
    index('order_takeback_lines_org_line_idx').on(table.orgId, table.orderLineId),
    foreignKey({
      name: 'order_takeback_lines_org_id_takeback_id_fk',
      columns: [table.orgId, table.takebackId],
      foreignColumns: [orderTakebacks.orgId, orderTakebacks.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_takeback_lines_org_id_order_line_id_fk',
      columns: [table.orgId, table.orderLineId],
      foreignColumns: [orderLines.orgId, orderLines.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_takeback_lines_org_id_sku_id_fk',
      columns: [table.orgId, table.skuId],
      foreignColumns: [skus.orgId, skus.id],
    }).onDelete('restrict'),
    check('order_takeback_lines_qty', sql`${table.qty} > 0`),
    check(
      'order_takeback_lines_received',
      sql`${table.receivedQty} is null or (${table.receivedQty} >= 0 and ${table.receivedQty} <= ${table.qty})`,
    ),
  ],
);

/**
 * What the brand owes a buyer as credit (D-1055): never below zero, held in Customer advance.
 *
 * The balance is what `buyer_credit_entries` add up to; it moves only by an atomic conditional
 * UPDATE alongside the entry that explains it, never read then written.
 */
export const buyerCreditBalances = sales.table(
  'buyer_credit_balances',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull(),
    balancePoisha: bigint('balance_poisha', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    ...timestamps,
  },
  (table) => [
    primaryKey({
      name: 'buyer_credit_balances_pkey',
      columns: [table.orgId, table.customerId],
    }),
    index('buyer_credit_balances_org_idx').on(table.orgId),
    foreignKey({
      name: 'buyer_credit_balances_org_id_customer_id_fk',
      columns: [table.orgId, table.customerId],
      foreignColumns: [customers.orgId, customers.id],
    }).onDelete('restrict'),
    check(
      'buyer_credit_balances_amount',
      sql`${table.balancePoisha} >= 0 and ${table.balancePoisha} <= 9000000000000000`,
    ),
  ],
);

/**
 * A refund of buyer credit for accounts to pay (D-1055): `requested`, then `paid` from a wallet
 * (Dr Customer advance / Cr Wallet, `buyer_refund:<id>:paid`) or `cancelled` back to credit.
 */
export const buyerRefunds = sales.table(
  'buyer_refunds',
  {
    id: primaryId,
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull(),
    /** The take-back whose receipt asked for it, when one did. */
    takebackId: uuid('takeback_id'),
    amountPoisha: bigint('amount_poisha', { mode: 'bigint' }).notNull(),
    status: text('status').notNull().default('requested'),
    requestedBy: text('requested_by').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    walletAccountId: uuid('wallet_account_id'),
    journalId: uuid('journal_id'),
    /** The bKash / Nagad / bank transaction the money went back by, when there is one. */
    refundRef: text('refund_ref'),
    closedBy: text('closed_by'),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
    ...timestamps,
  },
  (table) => [
    unique('buyer_refunds_org_id_id_key').on(table.orgId, table.id),
    index('buyer_refunds_org_idx').on(table.orgId),
    index('buyer_refunds_org_status_idx').on(table.orgId, table.status, table.requestedAt),
    index('buyer_refunds_org_customer_idx').on(table.orgId, table.customerId),
    foreignKey({
      name: 'buyer_refunds_org_id_customer_id_fk',
      columns: [table.orgId, table.customerId],
      foreignColumns: [customers.orgId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'buyer_refunds_org_id_takeback_id_fk',
      columns: [table.orgId, table.takebackId],
      foreignColumns: [orderTakebacks.orgId, orderTakebacks.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'buyer_refunds_org_id_wallet_account_id_fk',
      columns: [table.orgId, table.walletAccountId],
      foreignColumns: [ledgerAccounts.orgId, ledgerAccounts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'buyer_refunds_org_id_journal_id_fk',
      columns: [table.orgId, table.journalId],
      foreignColumns: [journals.orgId, journals.id],
    }).onDelete('restrict'),
    check(
      'buyer_refunds_amount',
      sql`${table.amountPoisha} > 0 and ${table.amountPoisha} <= 9000000000000000`,
    ),
    check('buyer_refunds_status', sql`${table.status} in ('requested', 'paid', 'cancelled')`),
    check(
      'buyer_refunds_paid',
      sql`(${table.status} = 'paid')
          = (${table.walletAccountId} is not null and ${table.journalId} is not null)`,
    ),
    check(
      'buyer_refunds_closed',
      sql`(${table.status} = 'requested') = (${table.closedAt} is null and ${table.closedBy} is null)`,
    ),
    check(
      'buyer_refunds_ref_format',
      sql`${table.refundRef} is null or ${table.refundRef} ~ '^[A-Z0-9]{6,30}$'`,
    ),
  ],
);

/**
 * Every move of a buyer's credit, append-only (D-1055). Signed: positive raises the balance.
 *
 * `return_credit` a customer return received; `exchange_leftover` what an exchange order did not
 * use; `applied` spent on an order (taken from the balance when the order takes it); `released`
 * an order that ended without spending it; `refund_requested` moved into a refund for accounts
 * to pay; `refund_cancelled` a refund not paid, back on the balance.
 */
export const buyerCreditEntries = sales.table(
  'buyer_credit_entries',
  {
    id: primaryId,
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull(),
    kind: text('kind').notNull(),
    amountPoisha: bigint('amount_poisha', { mode: 'bigint' }).notNull(),
    orderId: uuid('order_id'),
    takebackId: uuid('takeback_id'),
    refundId: uuid('refund_id'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    unique('buyer_credit_entries_org_id_id_key').on(table.orgId, table.id),
    index('buyer_credit_entries_org_idx').on(table.orgId),
    index('buyer_credit_entries_org_customer_idx').on(
      table.orgId,
      table.customerId,
      table.createdAt,
    ),
    index('buyer_credit_entries_org_order_idx')
      .on(table.orgId, table.orderId)
      .where(sql`${table.orderId} is not null`),
    // A take-back's receipt credits once, however often it is retried.
    uniqueIndex('buyer_credit_entries_takeback_once_idx')
      .on(table.orgId, table.takebackId, table.kind)
      .where(sql`${table.takebackId} is not null`),
    foreignKey({
      name: 'buyer_credit_entries_org_id_customer_id_fk',
      columns: [table.orgId, table.customerId],
      foreignColumns: [customers.orgId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'buyer_credit_entries_org_id_order_id_fk',
      columns: [table.orgId, table.orderId],
      foreignColumns: [orders.orgId, orders.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'buyer_credit_entries_org_id_takeback_id_fk',
      columns: [table.orgId, table.takebackId],
      foreignColumns: [orderTakebacks.orgId, orderTakebacks.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'buyer_credit_entries_org_id_refund_id_fk',
      columns: [table.orgId, table.refundId],
      foreignColumns: [buyerRefunds.orgId, buyerRefunds.id],
    }).onDelete('restrict'),
    check(
      'buyer_credit_entries_kind',
      sql`${table.kind} in ('return_credit', 'exchange_leftover', 'applied', 'released', 'refund_requested', 'refund_cancelled')`,
    ),
    check(
      'buyer_credit_entries_sign',
      sql`${table.amountPoisha} <> 0
          and (${table.amountPoisha} > 0) = (${table.kind} in ('return_credit', 'exchange_leftover', 'released', 'refund_cancelled'))
          and ${table.amountPoisha} between -9000000000000000 and 9000000000000000`,
    ),
    check(
      'buyer_credit_entries_source',
      sql`case ${table.kind}
            when 'return_credit' then ${table.takebackId} is not null
            when 'exchange_leftover' then ${table.orderId} is not null
            when 'applied' then ${table.orderId} is not null
            when 'released' then ${table.orderId} is not null
            else ${table.refundId} is not null
          end`,
    ),
  ],
);
