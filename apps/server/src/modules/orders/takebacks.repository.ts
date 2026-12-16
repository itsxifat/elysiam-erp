import type { Tx } from '@elysium/db';
import { sql, type SQL } from 'drizzle-orm';

/**
 * Take-backs, buyer credit and its refunds (M59, D-1054 to D-1059), in SQL.
 *
 * Every move of a buyer's balance is an atomic conditional UPDATE beside the append-only entry
 * that explains it, never a read then a write (the database checks the two agree at commit).
 */

export interface TakebackRow extends Record<string, unknown> {
  readonly id: string;
  readonly order_id: string;
  readonly order_no: string;
  readonly customer_id: string;
  readonly exchange_order_id: string | null;
  readonly kind: string;
  readonly status: string;
  readonly how: string;
  readonly return_reason: string;
  readonly note: string | null;
  readonly charge_poisha: string;
  readonly refund_choice: string;
  readonly courier_request_state: string | null;
  readonly courier_request_ref: string | null;
  readonly courier_request_message: string | null;
  readonly pickup_consignment_no: string | null;
  readonly value_poisha: string | null;
  readonly owed_poisha: string | null;
  readonly journal_id: string | null;
  /** Part B (D-1056): the exchange order's number, its swap and the credit it carries. */
  readonly exchange_order_no: string | null;
  readonly swapped_at: Date | string | null;
  readonly swap_journal_id: string | null;
  readonly credit_poisha: string | null;
  readonly leftover_poisha: string | null;
  readonly opened_by: string;
  readonly opened_at: Date | string;
  readonly closed_by: string | null;
  readonly closed_at: Date | string | null;
}

export interface TakebackLineRow extends Record<string, unknown> {
  readonly takeback_id: string;
  /**
   * The order the line is of: the take-back's own, or for an exchange settled at the door
   * (D-1072) its exchange order, whose refused pieces came back in the same bag.
   */
  readonly order_id: string;
  readonly order_line_id: string;
  readonly sku_id: string;
  readonly sku_code: string;
  readonly product_name: string;
  readonly qty: number;
  readonly received_qty: number | null;
}

const TAKEBACK_COLUMNS = sql`t.id, t.order_id, o.order_no, t.customer_id, t.exchange_order_id,
  t.kind, t.status, t.how, t.return_reason, t.note, t.charge_poisha::text as charge_poisha,
  t.refund_choice, t.courier_request_state, t.courier_request_ref, t.courier_request_message,
  t.pickup_consignment_no, t.value_poisha::text as value_poisha, t.owed_poisha::text as owed_poisha,
  t.journal_id,
  (select x.order_no from sales.orders x
    where x.org_id = t.org_id and x.id = t.exchange_order_id) as exchange_order_no,
  t.swapped_at, t.swap_journal_id, t.credit_poisha::text as credit_poisha,
  t.leftover_poisha::text as leftover_poisha,
  t.opened_by, t.opened_at, t.closed_by, t.closed_at`;

export async function insertTakeback(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly orderId: string;
    readonly customerId: string;
    readonly kind: 'customer_return' | 'exchange';
    readonly how: string;
    readonly returnReason: string;
    readonly note: string | null;
    readonly chargePoisha: bigint;
    readonly refundChoice: 'refund' | 'credit';
    readonly courierRequestState: 'queued' | null;
    readonly exchangeOrderId?: string | null;
    /** An exchange's credit, fixed as it opens (D-1056). */
    readonly creditPoisha?: bigint | null;
    readonly openedBy: string;
  },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into sales.order_takebacks
      (org_id, order_id, customer_id, exchange_order_id, kind, how, return_reason, note,
       charge_poisha, refund_choice, courier_request_state, credit_poisha, opened_by)
    values (${input.orgId}, ${input.orderId}, ${input.customerId},
            ${input.exchangeOrderId ?? null}::uuid, ${input.kind}, ${input.how},
            ${input.returnReason}, ${input.note}, ${input.chargePoisha.toString()}::bigint,
            ${input.refundChoice}, ${input.courierRequestState},
            ${input.creditPoisha?.toString() ?? null}::bigint, ${input.openedBy})
    returning id
  `);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('a take-back was not written');
  return id;
}

export async function insertTakebackLine(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly takebackId: string;
    readonly orderLineId: string;
    readonly skuId: string;
    readonly qty: number;
  },
): Promise<void> {
  await tx.execute(sql`
    insert into sales.order_takeback_lines (org_id, takeback_id, order_line_id, sku_id, qty)
    values (${input.orgId}, ${input.takebackId}, ${input.orderLineId}, ${input.skuId}, ${input.qty})
  `);
}

export async function takebackById(
  tx: Tx,
  orgId: string,
  id: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<TakebackRow | undefined> {
  const rows = await tx.execute<TakebackRow>(sql`
    select ${TAKEBACK_COLUMNS}
    from sales.order_takebacks t
    join sales.orders o on o.org_id = t.org_id and o.id = t.order_id
    where t.org_id = ${orgId} and t.id = ${id}
    ${options.forUpdate === true ? sql`for update of t` : sql``}
  `);
  return rows[0];
}

/** The order's open take-back: there is at most one (a partial unique index). */
export async function openTakebackOfOrder(
  tx: Tx,
  orgId: string,
  orderId: string,
): Promise<TakebackRow | undefined> {
  const rows = await tx.execute<TakebackRow>(sql`
    select ${TAKEBACK_COLUMNS}
    from sales.order_takebacks t
    join sales.orders o on o.org_id = t.org_id and o.id = t.order_id
    where t.org_id = ${orgId} and t.order_id = ${orderId} and t.status = 'open'
  `);
  return rows[0];
}

/** The exchange an exchange order carries (D-1056), whatever its status; at most one. */
export async function takebackOfExchangeOrder(
  tx: Tx,
  orgId: string,
  exchangeOrderId: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<TakebackRow | undefined> {
  const rows = await tx.execute<TakebackRow>(sql`
    select ${TAKEBACK_COLUMNS}
    from sales.order_takebacks t
    join sales.orders o on o.org_id = t.org_id and o.id = t.order_id
    where t.org_id = ${orgId} and t.exchange_order_id = ${exchangeOrderId}
    ${options.forUpdate === true ? sql`for update of t` : sql``}
  `);
  return rows[0];
}

/** An exchange's swap (D-1056): once, while open, with the journal it posted. */
export async function markSwapped(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly journalId: string | null;
    readonly at: Date;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.order_takebacks set
      swapped_at = ${input.at.toISOString()}::timestamptz,
      swap_journal_id = ${input.journalId}::uuid, updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
      and kind = 'exchange' and swapped_at is null
    returning id
  `);
  return rows.length === 1;
}

/** What the exchange parcel's delivery left of the credit, once, after the swap. */
export async function setLeftover(
  tx: Tx,
  input: { readonly orgId: string; readonly id: string; readonly leftoverPoisha: bigint },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.order_takebacks set
      leftover_poisha = ${input.leftoverPoisha.toString()}::bigint, updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
      and swapped_at is not null and leftover_poisha is null
    returning id
  `);
  return rows.length === 1;
}

/** Every take-back of an order, newest first. */
export async function takebacksOfOrder(
  tx: Tx,
  orgId: string,
  orderId: string,
): Promise<TakebackRow[]> {
  return tx.execute<TakebackRow>(sql`
    select ${TAKEBACK_COLUMNS}
    from sales.order_takebacks t
    join sales.orders o on o.org_id = t.org_id and o.id = t.order_id
    where t.org_id = ${orgId} and t.order_id = ${orderId}
    order by t.opened_at desc, t.id desc
  `);
}

/**
 * Whether an order has a take-back that is open or was received (M58 leaves it alone, D-1054), as
 * the original or as an exchange's order (D-1056): a review of either would undo what the swap
 * counted.
 */
export async function hasLiveTakeback(tx: Tx, orgId: string, orderId: string): Promise<boolean> {
  const rows = await tx.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from sales.order_takebacks t
      where t.org_id = ${orgId} and t.status in ('open', 'received')
        and (t.order_id = ${orderId} or t.exchange_order_id = ${orderId})
    ) as found
  `);
  return rows[0]?.found === true;
}

export async function takebackLines(
  tx: Tx,
  orgId: string,
  takebackIds: readonly string[],
): Promise<TakebackLineRow[]> {
  if (takebackIds.length === 0) return [];
  return tx.execute<TakebackLineRow>(sql`
    select l.takeback_id, ol.order_id, l.order_line_id, l.sku_id, ol.sku_code, ol.product_name,
           l.qty, l.received_qty
    from sales.order_takeback_lines l
    join sales.order_lines ol on ol.org_id = l.org_id and ol.id = l.order_line_id
    where l.org_id = ${orgId} and l.takeback_id = any (${sql.param([...takebackIds])}::uuid[])
    order by ol.sku_code
  `);
}

export async function setLineReceived(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly takebackId: string;
    readonly orderLineId: string;
    readonly receivedQty: number;
  },
): Promise<void> {
  await tx.execute(sql`
    update sales.order_takeback_lines set received_qty = ${input.receivedQty}
    where org_id = ${input.orgId} and takeback_id = ${input.takebackId}
      and order_line_id = ${input.orderLineId}
  `);
}

/** Close an open take-back without a receipt: the agent's cancel, or an exchange called off. */
export async function closeTakeback(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly status: 'cancelled' | 'called_off';
    readonly by: string;
    readonly note?: string | null;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.order_takebacks set
      status = ${input.status}, closed_by = ${input.by}, closed_at = now(),
      note = coalesce(${input.note ?? null}, note), updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
    returning id
  `);
  return rows.length === 1;
}

export async function markTakebackReceived(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly by: string;
    readonly valuePoisha: bigint;
    readonly owedPoisha: bigint;
    readonly chargePoisha: bigint;
    readonly journalId: string | null;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.order_takebacks set
      status = 'received', closed_by = ${input.by}, closed_at = now(),
      value_poisha = ${input.valuePoisha.toString()}::bigint,
      owed_poisha = ${input.owedPoisha.toString()}::bigint,
      charge_poisha = ${input.chargePoisha.toString()}::bigint,
      journal_id = ${input.journalId}::uuid, updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
    returning id
  `);
  return rows.length === 1;
}

export async function setRefundChoice(
  tx: Tx,
  input: { readonly orgId: string; readonly id: string; readonly choice: 'refund' | 'credit' },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.order_takebacks set refund_choice = ${input.choice}, updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
    returning id
  `);
  return rows.length === 1;
}

/** The courier's answer to a pickup request, while the take-back is still open. */
export async function setCourierRequest(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly state: 'queued' | 'requested' | 'refused' | 'failed';
    readonly ref?: string | null;
    readonly message?: string | null;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.order_takebacks set
      courier_request_state = ${input.state},
      courier_request_ref = coalesce(${input.ref ?? null}, courier_request_ref),
      courier_request_message = ${input.message ?? null}, updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
      and how = 'courier_pickup'
    returning id
  `);
  return rows.length === 1;
}

export async function setPickupConsignment(
  tx: Tx,
  input: { readonly orgId: string; readonly id: string; readonly consignmentNo: string | null },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.order_takebacks set pickup_consignment_no = ${input.consignmentNo},
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
    returning id
  `);
  return rows.length === 1;
}

/** The reason row a return keeps (D-234), once per order: the first take-back's reason stands. */
export async function recordCustomerReturnReason(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly orderId: string;
    readonly reasonCode: string;
    readonly note: string | null;
    readonly businessDate: string;
    readonly recordedBy: string;
  },
): Promise<void> {
  await tx.execute(sql`
    insert into sales.order_returns
      (org_id, order_id, kind, reason_code, note, business_date, recorded_by)
    values (${input.orgId}, ${input.orderId}, 'customer_return', ${input.reasonCode},
            ${input.note}, ${input.businessDate}::date, ${input.recordedBy})
    on conflict do nothing
  `);
}

// --- buyer credit (D-1055) ---------------------------------------------------------------

export type CreditEntryKind =
  | 'return_credit'
  | 'exchange_leftover'
  | 'applied'
  | 'released'
  | 'refund_requested'
  | 'refund_cancelled';

export async function creditBalance(tx: Tx, orgId: string, customerId: string): Promise<bigint> {
  const rows = await tx.execute<{ balance: string }>(sql`
    select balance_poisha::text as balance from sales.buyer_credit_balances
    where org_id = ${orgId} and customer_id = ${customerId}
  `);
  return BigInt(rows[0]?.balance ?? '0');
}

/**
 * What ties money to a buyer record (ledger audit W2): their credit balance, refunds waiting for
 * accounts and customer returns still open. A record holding any of these is not merged away.
 */
export async function creditHoldOf(
  tx: Tx,
  orgId: string,
  customerId: string,
): Promise<{ balancePoisha: bigint; requestedRefunds: number; openTakebacks: number }> {
  const rows = await tx.execute<{ balance: string; refunds: number; takebacks: number }>(sql`
    select
      coalesce((select balance_poisha from sales.buyer_credit_balances
                where org_id = ${orgId} and customer_id = ${customerId}), 0)::text as balance,
      (select count(*)::int from sales.buyer_refunds
        where org_id = ${orgId} and customer_id = ${customerId} and status = 'requested') as refunds,
      (select count(*)::int from sales.order_takebacks
        where org_id = ${orgId} and customer_id = ${customerId} and status = 'open') as takebacks
  `);
  const row = rows[0];
  return {
    balancePoisha: BigInt(row?.balance ?? '0'),
    requestedRefunds: row?.refunds ?? 0,
    openTakebacks: row?.takebacks ?? 0,
  };
}

/** Raise a buyer's balance, creating it at the first credit. */
export async function addCredit(
  tx: Tx,
  input: { readonly orgId: string; readonly customerId: string; readonly amountPoisha: bigint },
): Promise<void> {
  await tx.execute(sql`
    insert into sales.buyer_credit_balances (org_id, customer_id, balance_poisha)
    values (${input.orgId}, ${input.customerId}, ${input.amountPoisha.toString()}::bigint)
    on conflict (org_id, customer_id) do update
      set balance_poisha = sales.buyer_credit_balances.balance_poisha + excluded.balance_poisha,
          updated_at = now()
  `);
}

/** Take from a buyer's balance, or nothing when they do not hold that much. */
export async function takeCredit(
  tx: Tx,
  input: { readonly orgId: string; readonly customerId: string; readonly amountPoisha: bigint },
): Promise<boolean> {
  const amount = input.amountPoisha.toString();
  const rows = await tx.execute<{ customer_id: string }>(sql`
    update sales.buyer_credit_balances
       set balance_poisha = balance_poisha - ${amount}::bigint, updated_at = now()
     where org_id = ${input.orgId} and customer_id = ${input.customerId}
       and balance_poisha >= ${amount}::bigint
    returning customer_id
  `);
  return rows.length === 1;
}

/** An entry explaining a balance move. A take-back's receipt credits once (`on conflict`). */
export async function insertCreditEntry(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly customerId: string;
    readonly kind: CreditEntryKind;
    /** Signed: positive raises the balance. */
    readonly amountPoisha: bigint;
    readonly orderId?: string | null;
    readonly takebackId?: string | null;
    readonly refundId?: string | null;
    readonly by: string;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into sales.buyer_credit_entries
      (org_id, customer_id, kind, amount_poisha, order_id, takeback_id, refund_id, created_by)
    values (${input.orgId}, ${input.customerId}, ${input.kind},
            ${input.amountPoisha.toString()}::bigint, ${input.orderId ?? null}::uuid,
            ${input.takebackId ?? null}::uuid, ${input.refundId ?? null}::uuid, ${input.by})
    on conflict do nothing
    returning id
  `);
  return rows.length === 1;
}

export interface CreditEntryRow extends Record<string, unknown> {
  readonly id: string;
  readonly kind: string;
  readonly amount_poisha: string;
  readonly order_id: string | null;
  readonly order_no: string | null;
  readonly takeback_id: string | null;
  readonly refund_id: string | null;
  readonly created_by: string;
  readonly created_at: Date | string;
}

export async function creditEntries(
  tx: Tx,
  orgId: string,
  customerId: string,
  limit: number,
): Promise<CreditEntryRow[]> {
  return tx.execute<CreditEntryRow>(sql`
    select e.id, e.kind, e.amount_poisha::text as amount_poisha, e.order_id,
           coalesce(o.order_no, tko.order_no) as order_no, e.takeback_id, e.refund_id,
           e.created_by, e.created_at
    from sales.buyer_credit_entries e
    left join sales.orders o on o.org_id = e.org_id and o.id = e.order_id
    left join sales.order_takebacks t on t.org_id = e.org_id and t.id = e.takeback_id
    left join sales.orders tko on tko.org_id = t.org_id and tko.id = t.order_id
    where e.org_id = ${orgId} and e.customer_id = ${customerId}
    order by e.created_at desc, e.id desc
    limit ${limit}
  `);
}

// --- refunds -------------------------------------------------------------------------------

export interface RefundRow extends Record<string, unknown> {
  readonly id: string;
  readonly customer_id: string;
  readonly customer_name: string;
  readonly customer_phone: string;
  readonly takeback_id: string | null;
  readonly order_id: string | null;
  readonly order_no: string | null;
  readonly amount_poisha: string;
  readonly status: string;
  readonly requested_by: string;
  readonly requested_at: Date | string;
  readonly wallet_account_id: string | null;
  readonly journal_id: string | null;
  readonly refund_ref: string | null;
  readonly closed_by: string | null;
  readonly closed_at: Date | string | null;
}

const REFUND_COLUMNS = sql`r.id, r.customer_id, c.name as customer_name,
  c.phone_e164 as customer_phone, r.takeback_id, t.order_id, o.order_no,
  r.amount_poisha::text as amount_poisha, r.status, r.requested_by, r.requested_at,
  r.wallet_account_id, r.journal_id, r.refund_ref, r.closed_by, r.closed_at`;

const REFUND_FROM = sql`sales.buyer_refunds r
  join sales.customers c on c.org_id = r.org_id and c.id = r.customer_id
  left join sales.order_takebacks t on t.org_id = r.org_id and t.id = r.takeback_id
  left join sales.orders o on o.org_id = t.org_id and o.id = t.order_id`;

export async function insertRefund(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly customerId: string;
    readonly takebackId: string | null;
    readonly amountPoisha: bigint;
    readonly by: string;
  },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into sales.buyer_refunds (org_id, customer_id, takeback_id, amount_poisha, requested_by)
    values (${input.orgId}, ${input.customerId}, ${input.takebackId}::uuid,
            ${input.amountPoisha.toString()}::bigint, ${input.by})
    returning id
  `);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('a refund was not written');
  return id;
}

export async function refundById(
  tx: Tx,
  orgId: string,
  id: string,
  options: { readonly forUpdate?: boolean; readonly scope?: SQL } = {},
): Promise<RefundRow | undefined> {
  const rows = await tx.execute<RefundRow>(sql`
    select ${REFUND_COLUMNS} from ${REFUND_FROM}
    where r.org_id = ${orgId} and r.id = ${id}
      ${options.scope === undefined ? sql`` : sql`and ${options.scope}`}
    ${options.forUpdate === true ? sql`for update of r` : sql``}
  `);
  return rows[0];
}

export async function refunds(
  tx: Tx,
  orgId: string,
  filter: {
    readonly status?: string | undefined;
    readonly customerId?: string | undefined;
    readonly limit: number;
    /** The caller's row scope, over the take-back's order (`o`). */
    readonly scope?: SQL;
  },
): Promise<RefundRow[]> {
  return tx.execute<RefundRow>(sql`
    select ${REFUND_COLUMNS} from ${REFUND_FROM}
    where r.org_id = ${orgId}
      ${filter.scope === undefined ? sql`` : sql`and ${filter.scope}`}
      ${filter.status === undefined ? sql`` : sql`and r.status = ${filter.status}`}
      ${filter.customerId === undefined ? sql`` : sql`and r.customer_id = ${filter.customerId}`}
    order by (r.status = 'requested') desc, r.requested_at desc, r.id desc
    limit ${filter.limit}
  `);
}

export async function markRefundPaid(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly by: string;
    readonly walletAccountId: string;
    readonly journalId: string;
    readonly refundRef: string | null;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.buyer_refunds set
      status = 'paid', wallet_account_id = ${input.walletAccountId}, journal_id = ${input.journalId},
      refund_ref = ${input.refundRef}, closed_by = ${input.by}, closed_at = now(),
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'requested'
    returning id
  `);
  return rows.length === 1;
}

export async function markRefundCancelled(
  tx: Tx,
  input: { readonly orgId: string; readonly id: string; readonly by: string },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.buyer_refunds set
      status = 'cancelled', closed_by = ${input.by}, closed_at = now(), updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'requested'
    returning id
  `);
  return rows.length === 1;
}

// --- credit on an order --------------------------------------------------------------------

/**
 * Put credit on an order as its advance: the advance rises, the COD falls by the same amount,
 * never below zero, and only before the parcel moves (as `applyAdvance`).
 */
export async function applyBuyerCredit(
  tx: Tx,
  input: { readonly orgId: string; readonly orderId: string; readonly amountPoisha: bigint },
): Promise<boolean> {
  const amount = input.amountPoisha.toString();
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.orders set
      advance_paid_poisha = advance_paid_poisha + ${amount}::bigint,
      buyer_credit_poisha = buyer_credit_poisha + ${amount}::bigint,
      cod_amount_poisha = cod_amount_poisha - ${amount}::bigint,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.orderId}
      and cod_amount_poisha >= ${amount}::bigint
      and status in ('pending', 'confirmed', 'on_hold', 'packed')
    returning id
  `);
  return rows.length > 0;
}

/** Take credit back off an order before the parcel moves: the COD rises again. */
export async function removeBuyerCredit(
  tx: Tx,
  input: { readonly orgId: string; readonly orderId: string; readonly amountPoisha: bigint },
): Promise<boolean> {
  const amount = input.amountPoisha.toString();
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.orders set
      advance_paid_poisha = advance_paid_poisha - ${amount}::bigint,
      buyer_credit_poisha = buyer_credit_poisha - ${amount}::bigint,
      cod_amount_poisha = cod_amount_poisha + ${amount}::bigint,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.orderId}
      and buyer_credit_poisha - buyer_credit_spent_poisha >= ${amount}::bigint
      and status in ('pending', 'confirmed', 'on_hold', 'packed')
    returning id
  `);
  return rows.length > 0;
}

/** What a delivery spent of the order's credit. */
export async function setBuyerCreditSpent(
  tx: Tx,
  input: { readonly orgId: string; readonly orderId: string; readonly spentPoisha: bigint },
): Promise<void> {
  await tx.execute(sql`
    update sales.orders set buyer_credit_spent_poisha = ${input.spentPoisha.toString()}::bigint,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.orderId}
  `);
}

/**
 * Pieces of a partly delivered order came back (ledger audit W4): the credit the smaller delivery
 * no longer uses leaves the order, which then carries and spent that much less. The advance column
 * and the COD stay as the order was delivered with them (as an ended order's release). False when
 * the order spent less credit than that.
 */
export async function unspendBuyerCredit(
  tx: Tx,
  input: { readonly orgId: string; readonly orderId: string; readonly amountPoisha: bigint },
): Promise<boolean> {
  const amount = input.amountPoisha.toString();
  const rows = await tx.execute<{ id: string }>(sql`
    update sales.orders set
      buyer_credit_poisha = buyer_credit_poisha - ${amount}::bigint,
      buyer_credit_spent_poisha = buyer_credit_spent_poisha - ${amount}::bigint,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.orderId}
      and buyer_credit_spent_poisha >= ${amount}::bigint
    returning id
  `);
  return rows.length === 1;
}

/**
 * An ended order's unspent credit leaves it: its credit column falls to what was spent, so a
 * second ending finds nothing to give back. The advance column and the COD stay as the order
 * ended with them. Returns the amount released (zero when there was none).
 */
export async function releaseUnspentCredit(
  tx: Tx,
  input: { readonly orgId: string; readonly orderId: string },
): Promise<bigint> {
  const rows = await tx.execute<{ released: string }>(sql`
    with before as (
      select buyer_credit_poisha - buyer_credit_spent_poisha as unspent
      from sales.orders where org_id = ${input.orgId} and id = ${input.orderId}
      for update
    )
    update sales.orders o set
      buyer_credit_poisha = o.buyer_credit_spent_poisha, updated_at = now()
    from before
    where o.org_id = ${input.orgId} and o.id = ${input.orderId} and before.unspent > 0
    returning before.unspent::text as released
  `);
  return BigInt(rows[0]?.released ?? '0');
}
