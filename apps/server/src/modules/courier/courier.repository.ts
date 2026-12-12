import type { Tx } from '@elysium/db';
import { scannedOrderParts } from '@elysium/domain/packing';
import { sql, type SQL } from 'drizzle-orm';

/**
 * Every query the courier module runs (architecture §5, §9).
 *
 * Raw SQL, parameterized, in one file, as every other module's repository is. The rule it
 * exists to make checkable is the tenancy one: every statement here filters on `org_id`
 * even though RLS already does, because a statement that forgot would be a statement
 * relying on a policy for correctness rather than for defence — and the day somebody runs
 * one of these as `erp_owner` in a script, the policy is what is missing.
 *
 * Nothing here reads another module's tables, and `../module-boundaries.test.ts` is what
 * keeps that true rather than remembered — this module is the one it holds to no debt at
 * all. The three reads a reader will look for
 * — `ledger.accounts` for a posting account, `sales.orders` for an address to send the
 * courier, and `sales.couriers` for the courier's own name — are on ports
 * (`ledger-read.port.ts`, `orders.port.ts`) precisely so they are not here. The last of
 * those was eight joins until it was not: the claim in this paragraph was false for as
 * long as nothing checked it.
 *
 * `org.organizations` is read directly and is not an exception: §5 makes it global, the
 * row every module resolves a brand from, and no module owns it.
 */

export interface CourierAccountRow extends Record<string, unknown> {
  readonly id: string;
  readonly courier_id: string;
  readonly provider_code: string;
  readonly label: string;
  readonly mode: 'sandbox' | 'live';
  readonly base_url: string | null;
  readonly credentials: Buffer | null;
  readonly credentials_key_id: string | null;
  readonly credentials_fingerprint: string | null;
  readonly webhook_secret: Buffer | null;
  readonly supports_webhook: boolean;
  readonly poll_after_hours: number;
  readonly settlement_wallet_id: string | null;
  readonly verified: boolean;
  readonly is_active: boolean;
}

/**
 * The account's own columns. The courier's code is not among them.
 *
 * M10 owns the party row and M12 owns the account, so the two *can* disagree — an org
 * that registered its courier as `own_rider` and then attached Steadfast credentials to
 * it. A screen shows both, which means the code has to be fetched; it is fetched through
 * `OrdersPort.courierParties`, because joining `sales.couriers` from here is reading
 * another module's table (invariant 12).
 */
const ACCOUNT_COLUMNS = sql`
  a.id, a.courier_id, a.provider_code, a.label, a.mode, a.base_url,
  a.credentials, a.credentials_key_id, a.credentials_fingerprint, a.webhook_secret,
  a.supports_webhook, a.poll_after_hours, a.settlement_wallet_id, a.verified, a.is_active
`;

export async function accountById(
  tx: Tx,
  orgId: string,
  id: string,
): Promise<CourierAccountRow | undefined> {
  const rows = await tx.execute<CourierAccountRow>(sql`
    select ${ACCOUNT_COLUMNS}
    from courier.courier_accounts a
    where a.org_id = ${orgId} and a.id = ${id}
  `);
  return rows[0];
}

export async function accountByCourier(
  tx: Tx,
  orgId: string,
  courierId: string,
): Promise<CourierAccountRow | undefined> {
  const rows = await tx.execute<CourierAccountRow>(sql`
    select ${ACCOUNT_COLUMNS}
    from courier.courier_accounts a
    where a.org_id = ${orgId} and a.courier_id = ${courierId}
  `);
  return rows[0];
}

export async function listAccounts(
  tx: Tx,
  orgId: string,
  options: { includeInactive: boolean },
): Promise<CourierAccountRow[]> {
  const rows = await tx.execute<CourierAccountRow>(sql`
    select ${ACCOUNT_COLUMNS}
    from courier.courier_accounts a
    where a.org_id = ${orgId}
      and (${options.includeInactive} or a.is_active)
    order by a.label
  `);
  return [...rows];
}

/** When each account last received a webhook it accepted (D-918), by account id. */
export async function lastWebhookTimes(tx: Tx, orgId: string): Promise<Map<string, string>> {
  const rows = await tx.execute<{ courier_account_id: string; at: string }>(sql`
    select courier_account_id, max(received_at)::text as at
    from courier.webhook_deliveries
    where org_id = ${orgId}
    group by courier_account_id
  `);
  return new Map(rows.map((row) => [row.courier_account_id, new Date(row.at).toISOString()]));
}

export interface NewCourierAccount {
  readonly orgId: string;
  readonly courierId: string;
  readonly providerCode: string;
  readonly label: string;
  readonly mode: 'sandbox' | 'live';
  readonly baseUrl: string | null;
  readonly credentials: Buffer | null;
  readonly credentialsKeyId: string | null;
  readonly credentialsFingerprint: string | null;
  readonly webhookSecret: Buffer | null;
  readonly supportsWebhook: boolean;
  readonly pollAfterHours: number;
  readonly settlementWalletId: string | null;
  readonly verified: boolean;
  readonly isActive: boolean;
}

/**
 * Insert or update the org's one account for a courier.
 *
 * An upsert on `(org_id, courier_id)` rather than an insert that fails, because setting up
 * a courier is a form somebody re-submits — new keys arrive, a webhook secret is rotated,
 * the sandbox becomes live — and each of those is an update to the same account. The
 * credential columns are only overwritten when new ones were supplied, so re-saving the
 * form to change a label does not wipe the keys.
 *
 * With no new keys, an existing account is updated by a plain UPDATE first. Postgres checks a
 * CHECK constraint on the row an INSERT proposes before ON CONFLICT turns it into an update,
 * so an active account re-saved without keys (Advanced's Save, D-913) would otherwise break
 * `courier_accounts_active_has_credentials` on a row that is never inserted.
 */
export async function upsertAccount(tx: Tx, input: NewCourierAccount): Promise<string> {
  if (input.credentials === null) {
    const updated = await tx.execute<{ id: string }>(sql`
      update courier.courier_accounts set
        provider_code = ${input.providerCode},
        label = ${input.label},
        mode = ${input.mode},
        base_url = ${input.baseUrl},
        webhook_secret = coalesce(${input.webhookSecret}::bytea, webhook_secret),
        supports_webhook = ${input.supportsWebhook},
        poll_after_hours = ${input.pollAfterHours},
        settlement_wallet_id = ${input.settlementWalletId}::uuid,
        verified = ${input.verified},
        is_active = ${input.isActive},
        updated_at = now()
      where org_id = ${input.orgId} and courier_id = ${input.courierId}
      returning id
    `);
    const id = updated[0]?.id;
    if (id !== undefined) return id;
  }
  const rows = await tx.execute<{ id: string }>(sql`
    insert into courier.courier_accounts
      (org_id, courier_id, provider_code, label, mode, base_url, credentials,
       credentials_key_id, credentials_fingerprint, webhook_secret, supports_webhook,
       poll_after_hours, settlement_wallet_id, verified, is_active)
    values (
      ${input.orgId}, ${input.courierId}, ${input.providerCode}, ${input.label},
      ${input.mode}, ${input.baseUrl}, ${input.credentials}, ${input.credentialsKeyId},
      ${input.credentialsFingerprint}, ${input.webhookSecret}, ${input.supportsWebhook},
      ${input.pollAfterHours}, ${input.settlementWalletId}::uuid, ${input.verified},
      ${input.isActive}
    )
    on conflict (org_id, courier_id) do update set
      provider_code = excluded.provider_code,
      label = excluded.label,
      mode = excluded.mode,
      base_url = excluded.base_url,
      credentials = coalesce(excluded.credentials, courier.courier_accounts.credentials),
      credentials_key_id = coalesce(excluded.credentials_key_id, courier.courier_accounts.credentials_key_id),
      credentials_fingerprint = coalesce(excluded.credentials_fingerprint, courier.courier_accounts.credentials_fingerprint),
      webhook_secret = coalesce(excluded.webhook_secret, courier.courier_accounts.webhook_secret),
      supports_webhook = excluded.supports_webhook,
      poll_after_hours = excluded.poll_after_hours,
      settlement_wallet_id = excluded.settlement_wallet_id,
      verified = excluded.verified,
      is_active = excluded.is_active,
      updated_at = now()
    returning id
  `);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('courier account upsert returned no id');
  return id;
}

export interface ConsignmentRow extends Record<string, unknown> {
  readonly id: string;
  /** Who queued it: a person, or `system:…` (D-1024's `REBOOK_BY`). */
  readonly created_by: string;
  readonly org_id: string;
  readonly order_id: string;
  readonly courier_account_id: string;
  readonly courier_id: string;
  readonly branch_id: string | null;
  readonly consignment_no: string | null;
  readonly tracking_code: string | null;
  readonly reference: string;
  readonly booking_state: 'pending' | 'booked' | 'failed' | 'cancelled';
  readonly booking_attempts: number;
  readonly booking_failure_code: string | null;
  readonly booking_failure_message: string | null;
  readonly status: string;
  readonly raw_status: string | null;
  readonly cod_amount_poisha: string;
  readonly collected_poisha: string | null;
  readonly booked_at: string | null;
  readonly handover_confirmed_at: string | null;
  readonly handover_confirmed_by: string | null;
  readonly delivered_at: string | null;
  readonly returned_at: string | null;
  readonly last_status_at: string | null;
  readonly last_polled_at: string | null;
  readonly settlement_id: string | null;
  readonly settled_at: string | null;
  /** M15: the order's zone when the parcel was booked. */
  readonly delivery_zone_id: string | null;
  /** M15: when the status last actually changed, for the stuck-parcel queue. */
  readonly status_changed_at: string | null;
}

const CONSIGNMENT_COLUMNS = sql`
  id, org_id, order_id, courier_account_id, courier_id, branch_id, consignment_no,
  tracking_code, reference, booking_state, booking_attempts, booking_failure_code,
  booking_failure_message, status, raw_status, cod_amount_poisha, collected_poisha,
  booked_at, handover_confirmed_at, handover_confirmed_by, delivered_at, returned_at,
  last_status_at, last_polled_at, settlement_id, settled_at, delivery_zone_id,
  status_changed_at, created_by
`;

export async function consignmentById(
  tx: Tx,
  orgId: string,
  id: string,
): Promise<ConsignmentRow | undefined> {
  const rows = await tx.execute<ConsignmentRow>(sql`
    select ${CONSIGNMENT_COLUMNS} from courier.consignments
    where org_id = ${orgId} and id = ${id}
  `);
  return rows[0];
}

/*
 * A note on timestamps.
 *
 * Every `*_at` on these row types is a **string**, not a `Date`. `tx.execute` runs raw SQL, so
 * the driver hands back PostgreSQL's own text for a `timestamptz` rather than the `Date`
 * Drizzle's query builder would map it to. Typing them as `Date` compiled perfectly and threw
 * `toISOString is not a function` at the first caller — so they are strings here and are
 * converted where a caller genuinely needs an instant.
 */

/**
 * The consignment, locked for this transaction.
 *
 * Every path that changes one takes this first, for the reason
 * `TransitionsService.orderForUpdate` takes its own: a webhook and a poll arriving at the
 * same second both read `shipped`, both decide to deliver, and both perform their effects
 * before one of their updates loses. The dedupe index catches the second *insert*, but by
 * then the second transition has already been attempted — and the attempt is what posts a
 * journal. The lock makes read-decide-write one unit.
 */
export async function consignmentForUpdate(
  tx: Tx,
  orgId: string,
  id: string,
): Promise<ConsignmentRow | undefined> {
  const rows = await tx.execute<ConsignmentRow>(sql`
    select ${CONSIGNMENT_COLUMNS} from courier.consignments
    where org_id = ${orgId} and id = ${id}
    for update
  `);
  return rows[0];
}

export async function consignmentByNumber(
  tx: Tx,
  orgId: string,
  courierAccountId: string,
  consignmentNo: string,
): Promise<ConsignmentRow | undefined> {
  const rows = await tx.execute<ConsignmentRow>(sql`
    select ${CONSIGNMENT_COLUMNS} from courier.consignments
    where org_id = ${orgId}
      and courier_account_id = ${courierAccountId}
      and consignment_no = ${consignmentNo}
    for update
  `);
  return rows[0];
}

/** The live parcel for an order, if it has one. */
export async function consignmentByOrder(
  tx: Tx,
  orgId: string,
  orderId: string,
): Promise<ConsignmentRow | undefined> {
  const rows = await tx.execute<ConsignmentRow>(sql`
    select ${CONSIGNMENT_COLUMNS} from courier.consignments
    where org_id = ${orgId} and order_id = ${orderId}
    order by created_at desc, id desc
    limit 1
  `);
  return rows[0];
}

/**
 * The orders whose parcels carry this code as the courier's consignment number or tracking
 * code (M35b: the packing scanner, D-554), newest first. Case-insensitive, as couriers print
 * them either way.
 */
export async function ordersByParcelCode(tx: Tx, orgId: string, code: string): Promise<string[]> {
  const rows = await tx.execute<{ order_id: string }>(sql`
    select order_id from courier.consignments
    where org_id = ${orgId}
      and (lower(consignment_no) = lower(${code}) or lower(tracking_code) = lower(${code}))
    order by created_at desc
    limit 5
  `);
  return [...rows].map((row) => row.order_id);
}

export interface NewConsignment {
  readonly orgId: string;
  readonly orderId: string;
  readonly courierAccountId: string;
  readonly courierId: string;
  readonly branchId: string | null;
  readonly reference: string;
  readonly codAmountPoisha: bigint;
  readonly createdBy: string;
  /** M15: the order's zone, for the performance report. Null when the order has none. */
  readonly deliveryZoneId?: string | null;
}

export async function insertConsignment(tx: Tx, input: NewConsignment): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into courier.consignments
      (org_id, order_id, courier_account_id, courier_id, branch_id, reference,
       booking_state, status, cod_amount_poisha, created_by, delivery_zone_id)
    values (
      ${input.orgId}, ${input.orderId}, ${input.courierAccountId}, ${input.courierId},
      ${input.branchId}::uuid, ${input.reference}, 'pending', 'booked',
      ${input.codAmountPoisha.toString()}, ${input.createdBy}, ${input.deliveryZoneId ?? null}::uuid
    )
    returning id
  `);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('consignment insert returned no id');
  return id;
}

/**
 * Record a successful booking.
 *
 * Conditional on the row still being `pending` or already `booked` with this same
 * consignment number, which makes the write idempotent: a job that booked the parcel,
 * lost its acknowledgement and ran again gets the same number back from the courier
 * (§9's idempotency) and this update becomes a no-op rather than a second `booked_at`.
 */
export async function markBooked(
  tx: Tx,
  input: {
    orgId: string;
    consignmentId: string;
    consignmentNo: string;
    trackingCode: string | null;
    rawStatus: string | null;
    status: string;
    at: Date;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.consignments set
      booking_state = 'booked',
      consignment_no = ${input.consignmentNo},
      tracking_code = ${input.trackingCode},
      raw_status = coalesce(${input.rawStatus}, raw_status),
      status = ${input.status}::courier.parcel_status,
      booked_at = coalesce(booked_at, ${input.at.toISOString()}::timestamptz),
      last_status_at = coalesce(last_status_at, ${input.at.toISOString()}::timestamptz),
      status_changed_at = coalesce(status_changed_at, ${input.at.toISOString()}::timestamptz),
      booking_failure_code = null,
      booking_failure_message = null,
      updated_at = now()
    where org_id = ${input.orgId}
      and id = ${input.consignmentId}
      and (booking_state = 'pending'
           or (booking_state = 'booked' and consignment_no = ${input.consignmentNo}))
    returning id
  `);
  return rows.length > 0;
}

/**
 * A failed booking given the consignment the courier already holds for it (D-1026): a person
 * read the number off the courier's panel. Only a `failed` row, and the trigger of 0050 still
 * refuses it when the order has another live parcel; the unique index refuses a number another
 * consignment of this account carries.
 */
export async function linkFailedConsignment(
  tx: Tx,
  input: {
    orgId: string;
    consignmentId: string;
    consignmentNo: string;
    rawStatus: string;
    status: string;
    at: Date;
    /**
     * M59 (D-1053): an exchange booked by hand carries the COD the person typed into the
     * courier's panel from the order as it is now, so the row takes the order's COD.
     */
    codAmountPoisha?: bigint;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.consignments set
      booking_state = 'booked',
      consignment_no = ${input.consignmentNo},
      cod_amount_poisha = coalesce(${input.codAmountPoisha?.toString() ?? null}::bigint, cod_amount_poisha),
      raw_status = ${input.rawStatus},
      status = ${input.status}::courier.parcel_status,
      booked_at = ${input.at.toISOString()}::timestamptz,
      last_status_at = ${input.at.toISOString()}::timestamptz,
      status_changed_at = ${input.at.toISOString()}::timestamptz,
      booking_failure_code = null,
      booking_failure_message = null,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.consignmentId} and booking_state = 'failed'
    returning id
  `);
  return rows.length > 0;
}

/**
 * The COD each consignment of this order on this account sent its courier (D-1026's link). An
 * exchange's booking left to be done by hand (M59, D-1053) sent the courier nothing.
 */
export async function orderConsignmentCods(
  tx: Tx,
  orgId: string,
  orderId: string,
  courierAccountId: string,
): Promise<string[]> {
  const rows = await tx.execute<{ cod_amount_poisha: string }>(sql`
    select cod_amount_poisha::text as cod_amount_poisha from courier.consignments
    where org_id = ${orgId} and order_id = ${orderId} and courier_account_id = ${courierAccountId}
      and not (booking_state = 'failed' and booking_failure_code is not distinct from 'EXCHANGE_BY_HAND')
  `);
  return rows.map((row) => row.cod_amount_poisha);
}

/** Whether a consignment of this courier account already carries this number (D-1026). */
export async function consignmentNoTaken(
  tx: Tx,
  orgId: string,
  courierAccountId: string,
  consignmentNo: string,
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from courier.consignments
    where org_id = ${orgId} and courier_account_id = ${courierAccountId}
      and consignment_no = ${consignmentNo}
    limit 1
  `);
  return rows.length > 0;
}

/**
 * Whether the order had a consignment before this one (D-1026): an earlier booking may have
 * reached the courier, so this one asks the courier before sending the parcel again.
 */
export async function hasEarlierConsignment(
  tx: Tx,
  orgId: string,
  orderId: string,
  consignmentId: string,
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from courier.consignments
    where org_id = ${orgId} and order_id = ${orderId} and id <> ${consignmentId}
    limit 1
  `);
  return rows.length > 0;
}

/**
 * An attempt is about to call the courier (D-1026): counted **before** the call, in its own
 * short transaction, so a retry knows the courier may have the parcel even when the attempt
 * never reported back (a worker killed mid-call by a deploy, an expired job, a failure after the
 * courier answered). Steadfast makes a second parcel for a repeated invoice, so a retry that
 * believed nothing was sent would book the order twice.
 */
export async function markAttemptStarted(
  tx: Tx,
  orgId: string,
  consignmentId: string,
): Promise<void> {
  await tx.execute(sql`
    update courier.consignments set booking_attempts = booking_attempts + 1, updated_at = now()
    where org_id = ${orgId} and id = ${consignmentId}
  `);
}

/**
 * Record an attempt that did not work.
 *
 * `booking_attempts` counts every attempt that reached the call, successful or not
 * (`markAttemptStarted`, D-1026), so the dead-letter alert can say how hard we tried. `failed` is only set by the dead-letter
 * handler: an attempt that will be retried leaves the row `pending`, because a row
 * marked `failed` between retries would show an order as un-bookable while a retry was
 * still queued.
 */
export async function recordBookingAttempt(
  tx: Tx,
  input: {
    orgId: string;
    consignmentId: string;
    code: string;
    message: string;
    exhausted: boolean;
  },
): Promise<void> {
  await tx.execute(sql`
    update courier.consignments set
      booking_failure_code = ${input.code},
      booking_failure_message = ${input.message},
      booking_state = case when ${input.exhausted} then 'failed'::courier.booking_state
                           else booking_state end,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.consignmentId}
  `);
}

export async function markCancelled(tx: Tx, orgId: string, consignmentId: string): Promise<void> {
  await tx.execute(sql`
    update courier.consignments set
      booking_state = 'cancelled',
      status_changed_at = case when status <> 'cancelled' then now() else status_changed_at end,
      status = 'cancelled',
      updated_at = now()
    where org_id = ${orgId} and id = ${consignmentId}
  `);
}

/**
 * Where the courier says the parcel is. Tracking only — no money.
 *
 * Split from {@link recordConsignmentOutcome} deliberately. This half is true whatever the
 * order is doing, so it is written for every event the courier sends; the money half is only
 * true once §7's journal exists, and writing the two together was a real defect — see the
 * comment on `recordConsignmentOutcome`.
 */
export async function applyConsignmentStatus(
  tx: Tx,
  input: {
    orgId: string;
    consignmentId: string;
    /** What the consignment should hold now: `trackingStatusAfter(current, incoming)`. */
    status: string;
    rawStatus: string;
    /**
     * False when the courier's word was not taken — an `unknown` word, or a finished
     * parcel's courier talking again. The raw word then stays on the event row only, so the
     * consignment's `raw_status` keeps describing the status it actually holds.
     */
    rawApplies: boolean;
    /**
     * True when this event moved the order. The status is then written whatever the clock
     * says: the order's journal has posted, and a parcel left reading an older status would
     * drop out of settlement matching (ledger audit M1).
     */
    authoritative?: boolean;
    occurredAt: Date;
  },
): Promise<void> {
  const at = input.occurredAt.toISOString();
  const authoritative = input.authoritative === true;
  /*
   * M15's rules, in one statement so a concurrent writer cannot interleave between them:
   *
   * - an event **older** than the last status change does not move the status. Couriers
   *   deliver out of order, and a late `in_transit` must not undo an `out_for_delivery`;
   * - `status_changed_at` moves only when the status does — it is the stuck-parcel clock;
   * - `last_status_at` is the latest moment the courier said anything, never moving back.
   */
  await tx.execute(sql`
    update courier.consignments set
      status_changed_at = case
        when (${authoritative} or status_changed_at is null or ${at}::timestamptz >= status_changed_at)
             and status <> ${input.status}::courier.parcel_status
          then greatest(coalesce(status_changed_at, ${at}::timestamptz), ${at}::timestamptz)
        else status_changed_at end,
      raw_status = case
        when ${input.rawApplies}
             and (${authoritative} or status_changed_at is null or ${at}::timestamptz >= status_changed_at)
          then ${input.rawStatus}
        else raw_status end,
      status = case
        when ${authoritative} or status_changed_at is null or ${at}::timestamptz >= status_changed_at
          then ${input.status}::courier.parcel_status
        else status end,
      last_status_at = greatest(coalesce(last_status_at, ${at}::timestamptz), ${at}::timestamptz),
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.consignmentId}
  `);
}

/**
 * What the courier collected, and when the parcel arrived or came back.
 *
 * **Called only after the order's transition has actually run**, because these three columns
 * are the money half of a consignment. `settlementCandidates` reports `collected_poisha` as
 * what the courier owes us for this parcel, and the matching debit on `courier_receivable`
 * comes from §7's delivery journal — which only exists if the transition happened. Writing
 * the figure without the journal makes the consignment a matchable settlement candidate whose
 * credit has no debit behind it, which drives the courier's balance negative and shows up
 * only as a variance in the reconciliation report. That is precisely what happens for a
 * `delivered` event arriving at an order that is not `shipped`: a late webhook after a return,
 * or a parcel whose order never shipped.
 *
 * `coalesce(collected_poisha, …)` rather than an overwrite, and migration 0051 refuses the
 * overwrite as well: the figure is what the journal debited, so a later event that changed it
 * would leave the matcher comparing a statement against a number the ledger does not hold —
 * a mismatch on every line of an otherwise perfect statement.
 */
export async function recordConsignmentOutcome(
  tx: Tx,
  input: {
    orgId: string;
    consignmentId: string;
    occurredAt: Date;
    collectedPoisha: bigint | null;
    delivered: boolean;
    returned: boolean;
  },
): Promise<void> {
  await tx.execute(sql`
    update courier.consignments set
      collected_poisha = coalesce(collected_poisha, ${input.collectedPoisha === null ? null : input.collectedPoisha.toString()}),
      delivered_at = case when ${input.delivered} then coalesce(delivered_at, ${input.occurredAt.toISOString()}::timestamptz) else delivered_at end,
      returned_at = case when ${input.returned} then coalesce(returned_at, ${input.occurredAt.toISOString()}::timestamptz) else returned_at end,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.consignmentId}
  `);
}

export async function confirmHandover(
  tx: Tx,
  input: { orgId: string; consignmentId: string; at: Date; by: string },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.consignments set
      handover_confirmed_at = ${input.at.toISOString()}::timestamptz,
      handover_confirmed_by = ${input.by},
      updated_at = now()
    where org_id = ${input.orgId}
      and id = ${input.consignmentId}
      and handover_confirmed_at is null
    returning id
  `);
  return rows.length > 0;
}

/**
 * The order's live parcel gets its handover, once, without waiting on its row (D-903): the ship
 * holds the order's lock, and the courier's status path takes the parcel's row before the order's,
 * so waiting here could deadlock with it. `recorded`; `locked` (another transaction has the row
 * now; the caller records it later); or `none` (no live parcel, or its handover is already set).
 */
export async function recordHandoverNow(
  tx: Tx,
  input: { orgId: string; orderId: string; at: Date; by: string },
): Promise<'recorded' | 'locked' | 'none'> {
  // The order's live parcel (0050: one at most), picked first and only then locked, never waited
  // for: `no key update` does not collide with the key-share lock a child row's insert takes.
  const live = await tx.execute<{ id: string; handover_confirmed_at: string | null }>(sql`
    select id, handover_confirmed_at from courier.consignments
    where org_id = ${input.orgId} and order_id = ${input.orderId}
      and booking_state in ('pending', 'booked')
      and status not in ('delivered', 'partial_delivered', 'returned_to_merchant', 'cancelled')
    order by created_at desc
    limit 1
  `);
  const parcel = live[0];
  if (parcel?.handover_confirmed_at !== null) return 'none';
  const updated = await tx.execute<{ id: string }>(sql`
    update courier.consignments set
      handover_confirmed_at = ${input.at.toISOString()}::timestamptz,
      handover_confirmed_by = ${input.by},
      updated_at = now()
    where id = (
      select id from courier.consignments
      where org_id = ${input.orgId} and id = ${parcel.id} and handover_confirmed_at is null
      for no key update skip locked
    )
    returning id
  `);
  return updated.length > 0 ? 'recorded' : 'locked';
}

export async function markPolled(
  tx: Tx,
  orgId: string,
  consignmentId: string,
  at: Date,
): Promise<void> {
  await tx.execute(sql`
    update courier.consignments set last_polled_at = ${at.toISOString()}::timestamptz
    where org_id = ${orgId} and id = ${consignmentId}
  `);
}

/**
 * Parcels §20's poll should ask about: active, booked, and quiet for too long.
 *
 * "Quiet" is measured against `last_status_at` **and** `last_polled_at`, because a parcel
 * the courier has nothing new to say about would otherwise be polled every thirty minutes
 * forever — and §20 says the poll "respects courier rate limits". Ordered oldest-first so
 * a backlog drains rather than starving its own tail.
 *
 * ## Parcels on their way to the courier's hub are asked about every quarter hour (D-975)
 *
 * A parcel handed over in the last `AWAITING_HUB_WINDOW_HOURS` whose courier has never said it
 * has it (Steadfast's `in_review`, a `hold` before pickup) is due after
 * `AWAITING_HUB_POLL_MINUTES` of quiet rather than the account's hours: the moment the hub scans
 * it (`in_review` → `pending`) is the one the owner watches, and the hourly window plus the
 * half-hourly cron showed it a median two hours after handover. They come first in the batch,
 * so a backlog of quiet parcels further along never delays them. The webhook, when the courier
 * is pointed at it, is still how a status arrives at once; this is the backstop.
 */
export const AWAITING_HUB_POLL_MINUTES = 15;
export const AWAITING_HUB_WINDOW_HOURS = 48;

export async function staleConsignments(
  tx: Tx,
  orgId: string,
  limit: number,
): Promise<ConsignmentRow[]> {
  const quietSince = sql`coalesce(c.last_polled_at, c.last_status_at, c.booked_at)`;
  const awaitingHub = sql`(c.handover_confirmed_at is not null
      and c.handover_confirmed_at > now() - make_interval(hours => ${AWAITING_HUB_WINDOW_HOURS})
      and ${NOT_YET_WITH_COURIER}
      and not ${COURIER_SAID_IT_HAD_IT})`;
  const rows = await tx.execute<ConsignmentRow>(sql`
    select ${CONSIGNMENT_COLUMNS} from courier.consignments c
    where c.org_id = ${orgId}
      and c.booking_state = 'booked'
      and c.consignment_no is not null
      and c.status not in ('delivered', 'partial_delivered', 'returned_to_merchant', 'cancelled')
      and (
        ${quietSince} < now() - make_interval(hours => (
            select poll_after_hours from courier.courier_accounts
            where org_id = c.org_id and id = c.courier_account_id
          ))
        or (${awaitingHub}
            and ${quietSince} < now() - make_interval(mins => ${AWAITING_HUB_POLL_MINUTES}))
      )
    order by ${awaitingHub} desc, ${quietSince}
    limit ${limit}
  `);
  return [...rows];
}

export interface NewConsignmentEvent {
  readonly orgId: string;
  readonly consignmentId: string;
  readonly source: 'webhook' | 'poll' | 'manual';
  readonly status: string;
  readonly rawStatus: string;
  readonly occurredAt: Date;
  readonly businessDate: string;
  readonly dedupeKey: string;
  readonly payload: unknown;
  readonly webhookDeliveryId: string | null;
  readonly appliedTrigger: string | null;
  readonly orderFromStatus: string | null;
  readonly orderToStatus: string | null;
}

/**
 * Record one courier event, or recognise it as one we already have.
 *
 * `on conflict do nothing` on the dedupe index, and the boolean it returns is **the**
 * answer to acceptance check 3: `false` means this exact event has been seen, so the
 * caller returns without transitioning anything and without posting anything. The
 * duplicate never reaches the state machine at all, which matters beyond correctness —
 * a second attempt would be refused by the machine, but the refusal would be logged as a
 * failure and eventually dead-letter a perfectly healthy webhook.
 */
export async function insertConsignmentEvent(
  tx: Tx,
  input: NewConsignmentEvent,
): Promise<{ id: string } | undefined> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into courier.consignment_events
      (org_id, consignment_id, source, status, raw_status, occurred_at, business_date,
       dedupe_key, payload, webhook_delivery_id, applied_trigger, order_from_status,
       order_to_status)
    values (
      ${input.orgId}, ${input.consignmentId}, ${input.source}::courier.consignment_event_source,
      ${input.status}::courier.parcel_status, ${input.rawStatus},
      ${input.occurredAt.toISOString()}::timestamptz,
      ${input.businessDate}, ${input.dedupeKey}, ${JSON.stringify(input.payload ?? {})}::jsonb,
      ${input.webhookDeliveryId}::uuid, ${input.appliedTrigger}, ${input.orderFromStatus},
      ${input.orderToStatus}
    )
    on conflict (org_id, dedupe_key) do nothing
    returning id
  `);
  return rows[0];
}

export interface ConsignmentEventRow extends Record<string, unknown> {
  readonly id: string;
  readonly source: string;
  readonly status: string;
  readonly raw_status: string;
  readonly occurred_at: string;
  readonly business_date: string;
  readonly applied_trigger: string | null;
  readonly order_from_status: string | null;
  readonly order_to_status: string | null;
}

/** The tracking timeline for one parcel, oldest first (M12's tracking bullet). */
export async function consignmentTimeline(
  tx: Tx,
  orgId: string,
  consignmentId: string,
): Promise<ConsignmentEventRow[]> {
  const rows = await tx.execute<ConsignmentEventRow>(sql`
    select id, source, status, raw_status, occurred_at, business_date, applied_trigger,
           order_from_status, order_to_status
    from courier.consignment_events
    where org_id = ${orgId} and consignment_id = ${consignmentId}
    order by occurred_at, created_at
  `);
  return [...rows];
}

/**
 * Store a webhook body we have verified, or recognise a retransmission.
 *
 * Returns the row id and whether it is new. A retransmission returns the original's id
 * with `created: false`, so the caller answers 200 — a courier that got a 4xx for
 * sending the same body twice would keep sending it, faster.
 */
export async function insertWebhookDelivery(
  tx: Tx,
  input: {
    orgId: string;
    courierAccountId: string;
    providerCode: string;
    bodyHash: string;
    body: unknown;
    headers: Record<string, string>;
  },
): Promise<{ id: string; created: boolean }> {
  const inserted = await tx.execute<{ id: string }>(sql`
    insert into courier.webhook_deliveries
      (org_id, courier_account_id, provider_code, body_hash, body, headers)
    values (
      ${input.orgId}, ${input.courierAccountId}, ${input.providerCode}, ${input.bodyHash},
      ${JSON.stringify(input.body)}::jsonb, ${JSON.stringify(input.headers)}::jsonb
    )
    on conflict (org_id, courier_account_id, body_hash) do nothing
    returning id
  `);
  const id = inserted[0]?.id;
  if (id !== undefined) return { id, created: true };

  const existing = await tx.execute<{ id: string }>(sql`
    select id from courier.webhook_deliveries
    where org_id = ${input.orgId}
      and courier_account_id = ${input.courierAccountId}
      and body_hash = ${input.bodyHash}
  `);
  const found = existing[0]?.id;
  if (found === undefined) throw new Error('webhook delivery neither inserted nor found');
  return { id: found, created: false };
}

export async function markWebhookProcessed(
  tx: Tx,
  input: { orgId: string; id: string; eventCount: number; error: string | null },
): Promise<void> {
  await tx.execute(sql`
    update courier.webhook_deliveries set
      processed_at = now(), event_count = ${input.eventCount}, process_error = ${input.error}
    where org_id = ${input.orgId} and id = ${input.id} and processed_at is null
  `);
}

export interface NewReturnReceipt {
  readonly orgId: string;
  readonly consignmentId: string;
  readonly orderId: string;
  readonly branchId: string | null;
  readonly locationId: string;
  readonly damagedLocationId: string | null;
  readonly receivedAt: Date;
  readonly businessDate: string;
  readonly receivedBy: string;
  readonly reason: string;
  readonly inspectionNote: string | null;
}

export async function insertReturnReceipt(tx: Tx, input: NewReturnReceipt): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into courier.return_receipts
      (org_id, consignment_id, order_id, branch_id, location_id, damaged_location_id,
       received_at, business_date, received_by, reason, inspection_note)
    values (
      ${input.orgId}, ${input.consignmentId}, ${input.orderId}, ${input.branchId}::uuid,
      ${input.locationId}, ${input.damagedLocationId}::uuid,
      ${input.receivedAt.toISOString()}::timestamptz,
      ${input.businessDate}, ${input.receivedBy}, ${input.reason}, ${input.inspectionNote}
    )
    returning id
  `);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('return receipt insert returned no id');
  return id;
}

export async function insertReturnReceiptLines(
  tx: Tx,
  orgId: string,
  receiptId: string,
  lines: readonly { skuId: string; sellableQty: number; damagedQty: number }[],
): Promise<void> {
  for (const line of lines) {
    await tx.execute(sql`
      insert into courier.return_receipt_lines
        (org_id, receipt_id, sku_id, sellable_qty, damaged_qty)
      values (${orgId}, ${receiptId}, ${line.skuId}, ${line.sellableQty}, ${line.damagedQty})
    `);
  }
}

export async function setReturnReceiptJournal(
  tx: Tx,
  orgId: string,
  receiptId: string,
  journalId: string | null,
): Promise<void> {
  await tx.execute(sql`
    update courier.return_receipts set journal_id = ${journalId}::uuid, updated_at = now()
    where org_id = ${orgId} and id = ${receiptId}
  `);
}

export async function returnReceiptFor(
  tx: Tx,
  orgId: string,
  consignmentId: string,
): Promise<{ id: string } | undefined> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from courier.return_receipts
    where org_id = ${orgId} and consignment_id = ${consignmentId}
  `);
  return rows[0];
}

/**
 * The consignments a statement could be settling: this courier's, delivered or returned,
 * and not yet settled.
 *
 * `returned_to_merchant` is included and it is easy to leave out. A returned parcel owes
 * us nothing, but the courier still charges a return fee — §7 books it to Return charges
 * against the receivable — so a candidate set of delivered parcels only would make every
 * return line in the statement an `unmatched` exception a person had to clear by hand.
 *
 * `receivable_poisha` is `collected_poisha` and not `cod_amount_poisha`. §7's delivery
 * journal debits courier receivable with what the courier *reported collecting*, so this
 * is the figure the statement must agree with; comparing against what we asked for would
 * flag every haggled-down delivery.
 */
export interface SettlementCandidateRow extends Record<string, unknown> {
  readonly consignment_id: string;
  readonly order_id: string;
  readonly order_no: string;
  readonly consignment_no: string;
  readonly receivable_poisha: string;
  readonly settled: boolean;
}

/** Lock only the statement's parcels, in a stable order, before reading their receivables.
 * The next query gets a fresh snapshot if a review committed while we waited. */
export async function lockStatementParcels(
  tx: Tx,
  orgId: string,
  courierId: string,
  lines: readonly { consignmentNo: string; reference: string | null }[],
): Promise<void> {
  const numbers = lines.map((line) => line.consignmentNo.trim().toLowerCase()).filter(Boolean);
  const references = lines.map((line) => line.reference?.trim().toLowerCase()).filter(Boolean);
  await tx.execute(sql`
    select id from courier.consignments where org_id = ${orgId} and courier_id = ${courierId}
    and (lower(trim(consignment_no)) in (select jsonb_array_elements_text(${JSON.stringify(numbers)}::jsonb))
      or lower(trim(reference)) in (select jsonb_array_elements_text(${JSON.stringify(references)}::jsonb)))
    order by id for update
  `);
}

export async function hasMatchedStatement(
  tx: Tx,
  orgId: string,
  consignmentId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    select 1 from courier.settlement_lines l join courier.settlements s
      on s.org_id = l.org_id and s.id = l.settlement_id
    where l.org_id = ${orgId} and l.consignment_id = ${consignmentId}
      and l.match = 'matched' and s.status <> 'rejected' limit 1
  `);
  return rows.length > 0;
}

export async function settlementCandidates(
  tx: Tx,
  orgId: string,
  courierId: string,
): Promise<SettlementCandidateRow[]> {
  const rows = await tx.execute<SettlementCandidateRow>(sql`
    select c.id as consignment_id,
           c.order_id,
           c.reference as order_no,
           coalesce(c.consignment_no, '') as consignment_no,
           -- M58 (D-1041): the delivery's figure plus what reviews adjusted it by, a paid return's
           -- charge included.
           (coalesce(c.collected_poisha, 0) + coalesce((
             select sum(a.amount_poisha) from courier.collection_adjustments a
             where a.org_id = c.org_id and a.consignment_id = c.id), 0))::text as receivable_poisha,
           (c.settlement_id is not null) as settled
    from courier.consignments c
    where c.org_id = ${orgId}
      and c.courier_id = ${courierId}
      -- Or a delivery/return that has been booked, whatever the tracking status reads: the
      -- receivable exists once the journal does, and a candidate keyed on tracking alone drops
      -- a posted delivery out of matching the day the tracking lags (M15 ledger audit M1).
      and (c.status in ('delivered', 'partial_delivered', 'returned_to_merchant')
           or c.delivered_at is not null or c.returned_at is not null
           -- M58: a paid return on a parcel the courier called cancelled is owed too.
           or exists (select 1 from courier.collection_adjustments a
                      where a.org_id = c.org_id and a.consignment_id = c.id))
    order by c.delivered_at nulls last, c.returned_at nulls last
  `);
  return [...rows];
}

export interface NewSettlement {
  readonly orgId: string;
  readonly courierAccountId: string;
  readonly courierId: string;
  readonly branchId: string | null;
  readonly reference: string | null;
  readonly settlementDate: string;
  readonly fileObjectId: string | null;
  readonly walletId: string;
  readonly fileGrossPoisha: bigint;
  readonly fileChargesPoisha: bigint;
  readonly fileNetPoisha: bigint;
  readonly fileRowCount: number;
  readonly matchedGrossPoisha: bigint;
  readonly matchedChargesPoisha: bigint;
  readonly matchedDeliveryChargesPoisha: bigint;
  readonly matchedReturnChargesPoisha: bigint;
  readonly matchedOtherChargesPoisha: bigint;
  readonly matchedNetPoisha: bigint;
  readonly matchedRowCount: number;
  readonly exceptionCount: number;
  readonly importedBy: string;
  /** M15: how the statement arrived. An API batch carries its fingerprint. */
  readonly source?: 'upload' | 'api';
  readonly sourceFingerprint?: string | null;
}

export async function insertSettlement(tx: Tx, input: NewSettlement): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into courier.settlements
      (org_id, courier_account_id, courier_id, branch_id, reference, settlement_date,
       file_object_id, wallet_id, file_gross_poisha, file_charges_poisha, file_net_poisha,
       file_row_count, matched_gross_poisha, matched_charges_poisha,
       matched_delivery_charges_poisha, matched_return_charges_poisha,
       matched_other_charges_poisha, matched_net_poisha, matched_row_count,
       exception_count, imported_by, source, source_fingerprint)
    values (
      ${input.orgId}, ${input.courierAccountId}, ${input.courierId}, ${input.branchId}::uuid,
      ${input.reference}, ${input.settlementDate}, ${input.fileObjectId}::uuid,
      ${input.walletId}, ${input.fileGrossPoisha.toString()},
      ${input.fileChargesPoisha.toString()}, ${input.fileNetPoisha.toString()},
      ${input.fileRowCount}, ${input.matchedGrossPoisha.toString()},
      ${input.matchedChargesPoisha.toString()},
      ${input.matchedDeliveryChargesPoisha.toString()},
      ${input.matchedReturnChargesPoisha.toString()},
      ${input.matchedOtherChargesPoisha.toString()}, ${input.matchedNetPoisha.toString()},
      ${input.matchedRowCount}, ${input.exceptionCount}, ${input.importedBy},
      ${input.source ?? 'upload'}, ${input.sourceFingerprint ?? null}
    )
    returning id
  `);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('settlement insert returned no id');
  return id;
}

export async function insertSettlementLines(
  tx: Tx,
  orgId: string,
  settlementId: string,
  lines: readonly {
    rowNo: number;
    consignmentNo: string;
    reference: string | null;
    match: string;
    consignmentId: string | null;
    orderId: string | null;
    codCollectedPoisha: bigint;
    deliveryChargePoisha: bigint;
    returnChargePoisha: bigint;
    otherChargePoisha: bigint;
    netPoisha: bigint;
    expectedPoisha: bigint | null;
    note: string | null;
  }[],
): Promise<void> {
  for (const line of lines) {
    await tx.execute(sql`
      insert into courier.settlement_lines
        (org_id, settlement_id, row_no, consignment_no, reference, match, consignment_id,
         order_id, cod_collected_poisha, delivery_charge_poisha, return_charge_poisha,
         other_charge_poisha, net_poisha, expected_poisha, note)
      values (
        ${orgId}, ${settlementId}, ${line.rowNo}, ${line.consignmentNo}, ${line.reference},
        ${line.match}::courier.settlement_match, ${line.consignmentId}::uuid,
        ${line.orderId}::uuid, ${line.codCollectedPoisha.toString()},
        ${line.deliveryChargePoisha.toString()}, ${line.returnChargePoisha.toString()},
        ${line.otherChargePoisha.toString()}, ${line.netPoisha.toString()},
        ${line.expectedPoisha === null ? null : line.expectedPoisha.toString()}, ${line.note}
      )
    `);
  }
}

export interface SettlementRow extends Record<string, unknown> {
  readonly id: string;
  readonly courier_account_id: string;
  readonly courier_id: string;
  readonly branch_id: string | null;
  readonly reference: string | null;
  readonly settlement_date: string;
  readonly posting_business_date: string | null;
  readonly deferred_from_closed_period: boolean;
  readonly status: 'imported' | 'pending_approval' | 'posted' | 'rejected';
  readonly file_object_id: string | null;
  readonly wallet_id: string;
  readonly file_gross_poisha: string;
  readonly file_charges_poisha: string;
  readonly file_net_poisha: string;
  readonly file_row_count: number;
  readonly matched_gross_poisha: string;
  readonly matched_charges_poisha: string;
  readonly matched_delivery_charges_poisha: string;
  readonly matched_return_charges_poisha: string;
  readonly matched_other_charges_poisha: string;
  readonly matched_net_poisha: string;
  readonly matched_row_count: number;
  readonly exception_count: number;
  readonly approval_request_id: string | null;
  readonly charges_journal_id: string | null;
  readonly cash_journal_id: string | null;
  readonly imported_by: string;
  readonly posted_at: string | null;
  readonly rejected_reason: string | null;
  readonly source: 'upload' | 'api';
}

const SETTLEMENT_COLUMNS = sql`
  id, courier_account_id, courier_id, branch_id, reference, settlement_date,
  posting_business_date, deferred_from_closed_period, status, file_object_id, wallet_id,
  file_gross_poisha::text, file_charges_poisha::text, file_net_poisha::text, file_row_count,
  matched_gross_poisha::text, matched_charges_poisha::text,
  matched_delivery_charges_poisha::text, matched_return_charges_poisha::text,
  matched_other_charges_poisha::text, matched_net_poisha::text, matched_row_count,
  exception_count, approval_request_id, charges_journal_id, cash_journal_id, imported_by,
  posted_at, rejected_reason, source
`;

export async function settlementById(
  tx: Tx,
  orgId: string,
  id: string,
): Promise<SettlementRow | undefined> {
  const rows = await tx.execute<SettlementRow>(sql`
    select ${SETTLEMENT_COLUMNS} from courier.settlements
    where org_id = ${orgId} and id = ${id}
  `);
  return rows[0];
}

export async function settlementForUpdate(
  tx: Tx,
  orgId: string,
  id: string,
): Promise<SettlementRow | undefined> {
  const rows = await tx.execute<SettlementRow>(sql`
    select ${SETTLEMENT_COLUMNS} from courier.settlements
    where org_id = ${orgId} and id = ${id}
    for update
  `);
  return rows[0];
}

export async function listSettlements(tx: Tx, orgId: string, where: SQL): Promise<SettlementRow[]> {
  const rows = await tx.execute<SettlementRow>(sql`
    select ${SETTLEMENT_COLUMNS} from courier.settlements
    where org_id = ${orgId} and ${where}
    order by settlement_date desc, created_at desc
    limit 200
  `);
  return [...rows];
}

export interface SettlementLineRow extends Record<string, unknown> {
  readonly id: string;
  readonly row_no: number;
  readonly consignment_no: string;
  readonly reference: string | null;
  readonly match: string;
  readonly consignment_id: string | null;
  readonly order_id: string | null;
  readonly cod_collected_poisha: string;
  readonly delivery_charge_poisha: string;
  readonly return_charge_poisha: string;
  readonly other_charge_poisha: string;
  readonly net_poisha: string;
  readonly expected_poisha: string | null;
  readonly note: string | null;
}

export async function settlementLines(
  tx: Tx,
  orgId: string,
  settlementId: string,
  options: { exceptionsOnly: boolean } = { exceptionsOnly: false },
): Promise<SettlementLineRow[]> {
  const rows = await tx.execute<SettlementLineRow>(sql`
    select id, row_no, consignment_no, reference, match, consignment_id, order_id,
           cod_collected_poisha::text, delivery_charge_poisha::text,
           return_charge_poisha::text, other_charge_poisha::text, net_poisha::text,
           expected_poisha::text, note
    from courier.settlement_lines
    where org_id = ${orgId} and settlement_id = ${settlementId}
      and (${!options.exceptionsOnly} or match <> 'matched')
    order by row_no
  `);
  return [...rows];
}

export async function attachSettlementApproval(
  tx: Tx,
  input: { orgId: string; settlementId: string; approvalRequestId: string },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.settlements set
      status = 'pending_approval',
      approval_request_id = ${input.approvalRequestId},
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.settlementId} and status = 'imported'
    returning id
  `);
  return rows.length > 0;
}

/**
 * Mark a settlement posted, with the journals and D-037's resolved date.
 *
 * Conditional on `status = 'pending_approval'`, which is what makes the executor safe to
 * run twice: an approval decided twice (it cannot be, but the executor is also called on
 * auto-approval) finds the row already `posted` and writes nothing. The journals
 * themselves are idempotent on their keys, so the second pass posts nothing either.
 */
export async function markSettlementPosted(
  tx: Tx,
  input: {
    orgId: string;
    settlementId: string;
    postingBusinessDate: string;
    deferred: boolean;
    chargesJournalId: string | null;
    cashJournalId: string | null;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.settlements set
      status = 'posted',
      posting_business_date = ${input.postingBusinessDate},
      deferred_from_closed_period = ${input.deferred},
      charges_journal_id = ${input.chargesJournalId}::uuid,
      cash_journal_id = ${input.cashJournalId}::uuid,
      posted_at = now(),
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.settlementId}
      and status = 'pending_approval'
    returning id
  `);
  return rows.length > 0;
}

export async function markSettlementRejected(
  tx: Tx,
  input: { orgId: string; settlementId: string; reason: string },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.settlements set
      status = 'rejected', rejected_reason = ${input.reason}, updated_at = now()
    where org_id = ${input.orgId} and id = ${input.settlementId}
      and status in ('imported', 'pending_approval')
    returning id
  `);
  return rows.length > 0;
}

/**
 * Link the matched consignments to the settlement that closed them.
 *
 * Conditional on `settlement_id is null`, so a consignment another settlement already
 * claimed is skipped rather than overwritten — migration 0051 refuses the overwrite too.
 * Returns how many were linked, which the caller compares against the matched row count:
 * a difference means somebody settled one of these between the import and the approval,
 * and the posting must not stand.
 *
 * A statement per consignment rather than one `where id = any(…)`, because building the
 * array would mean interpolating ids into SQL — which the repository rule forbids
 * outright, and rightly: the exception for "they are only uuids" is how the habit starts.
 * A settlement is a few hundred rows inside one transaction, so the round trips are not
 * the thing that makes this slow.
 */
export async function linkSettledConsignments(
  tx: Tx,
  input: { orgId: string; settlementId: string; consignmentIds: readonly string[]; at: Date },
): Promise<number> {
  let linked = 0;
  for (const consignmentId of input.consignmentIds) {
    const rows = await tx.execute<{ id: string }>(sql`
      update courier.consignments set
        settlement_id = ${input.settlementId}, settled_at = ${input.at.toISOString()}::timestamptz, updated_at = now()
      where org_id = ${input.orgId} and id = ${consignmentId} and settlement_id is null
      returning id
    `);
    linked += rows.length;
  }
  return linked;
}

/**
 * The COD reconciliation report's rows: delivered, settled and outstanding, by courier
 * (§7's reports).
 *
 * Per consignment rather than per courier, because "outstanding" has to be attributable:
 * a courier balance that is ৳40,000 too high is a question about *which parcels*, and a
 * report that gave only the total would send somebody through a month of statements by
 * hand. The caller aggregates and ages it.
 *
 * ## The date filter
 *
 * A parcel is in the report when the later-of-nothing — its delivery date, or its return date
 * when it was never delivered — is on or before `asOf`, computed in Asia/Dhaka (invariant 8).
 * A parcel with neither is excluded.
 *
 * The first version read `delivered_at is null or (delivered_at …) <= asOf`, which let *every*
 * returned parcel through whatever `asOf` was: a report re-run for last March counted parcels
 * that came back in September. The money columns were unaffected — a returned parcel's
 * collection is zero — but `deliveredCount` was inflated, which is exactly the kind of wrong
 * number that makes somebody stop trusting a reconciliation.
 */
export interface ReconciliationRow extends Record<string, unknown> {
  readonly consignment_id: string;
  readonly courier_id: string;
  readonly order_id: string;
  readonly order_no: string;
  readonly consignment_no: string | null;
  readonly status: string;
  readonly delivered_on: string | null;
  readonly collected_poisha: string;
  readonly settled: boolean;
  readonly settlement_id: string | null;
  readonly settled_on: string | null;
  readonly settled_charges_poisha: string;
  readonly settled_net_poisha: string;
}

export async function reconciliation(
  tx: Tx,
  orgId: string,
  options: { courierId?: string | undefined; asOf: string; branchWhere: SQL },
): Promise<ReconciliationRow[]> {
  const rows = await tx.execute<ReconciliationRow>(sql`
    select c.id as consignment_id,
           c.courier_id,
           c.order_id,
           c.reference as order_no,
           c.consignment_no,
           c.status::text as status,
           coalesce((c.delivered_at at time zone 'Asia/Dhaka')::date, adj.first_day)::text as delivered_on,
           -- M58: what the courier owes now, reviews' adjustments included.
           (coalesce(c.collected_poisha, 0) + coalesce(adj.amount, 0))::text as collected_poisha,
           (c.settlement_id is not null) as settled,
           c.settlement_id,
           s.posting_business_date::text as settled_on,
           coalesce(l.delivery_charge_poisha + l.return_charge_poisha + l.other_charge_poisha, 0)::text
             as settled_charges_poisha,
           coalesce(l.net_poisha, 0)::text as settled_net_poisha
    from courier.consignments c
    left join lateral (
      select sum(amount_poisha) as amount, min(effective_day) as first_day
      from (
        select a.amount_poisha, coalesce(a.effective_on,
          ((case when r.status_before = 'shipped' then r.courier_reported_at else a.created_at end) at time zone 'Asia/Dhaka')::date
        ) as effective_day
        from courier.collection_adjustments a
        left join courier.outcome_reviews r on r.org_id = a.org_id and r.id = a.review_id
        where a.org_id = c.org_id and a.consignment_id = c.id
      ) changes where effective_day <= ${options.asOf}::date
    ) adj on true
    left join courier.settlements s on s.org_id = c.org_id and s.id = c.settlement_id
    left join courier.settlement_lines l
           on l.org_id = c.org_id and l.settlement_id = c.settlement_id
          and l.consignment_id = c.id and l.match = 'matched'
    where c.org_id = ${orgId}
      and (c.delivered_at is not null
        or c.status in ('delivered', 'partial_delivered', 'returned_to_merchant')
        or adj.amount is not null)
      -- On or before asOf, in Asia/Dhaka. See the note above the function.
      and least(
            coalesce(
              (c.delivered_at at time zone 'Asia/Dhaka')::date,
              (c.returned_at at time zone 'Asia/Dhaka')::date
            ),
            adj.first_day
          ) <= ${options.asOf}::date
      and (${options.courierId ?? null}::uuid is null or c.courier_id = ${options.courierId ?? null}::uuid)
      and ${options.branchWhere}
    order by c.courier_id, c.delivered_at nulls last
    limit 5000
  `);
  return [...rows];
}

// --- M15 ------------------------------------------------------------------------

/**
 * The org's zone → courier rules, in the order `selectCourier` reads them.
 *
 * Every rule, active or not: the booking path filters on `is_active` through the domain,
 * and the console shows the switched-off ones so a person can see what was turned off.
 */
export interface SelectionRuleRow extends Record<string, unknown> {
  readonly id: string;
  readonly priority: number;
  readonly delivery_zone_id: string | null;
  readonly min_cod_poisha: string | null;
  readonly max_cod_poisha: string | null;
  readonly courier_id: string;
  readonly is_active: boolean;
  readonly note: string | null;
  readonly created_by: string;
  readonly updated_at: string;
}

export async function listSelectionRules(tx: Tx, orgId: string): Promise<SelectionRuleRow[]> {
  const rows = await tx.execute<SelectionRuleRow>(sql`
    select id, priority, delivery_zone_id, min_cod_poisha::text, max_cod_poisha::text,
           courier_id, is_active, note, created_by, updated_at
    from courier.selection_rules
    where org_id = ${orgId}
    order by priority, id
  `);
  return [...rows];
}

/**
 * Replace the org's rule set with `rules`, in the caller's transaction.
 *
 * A delete and an insert per rule rather than a diff, because the set is what an operator
 * edits and saves: a diff would need rule identity to survive the form, and the audit row
 * the caller writes in the same transaction already holds the set before and after.
 */
export async function replaceSelectionRules(
  tx: Tx,
  orgId: string,
  rules: readonly {
    priority: number;
    deliveryZoneId: string | null;
    minCodPoisha: bigint | null;
    maxCodPoisha: bigint | null;
    courierId: string;
    isActive: boolean;
    note: string | null;
  }[],
  createdBy: string,
): Promise<void> {
  await tx.execute(sql`delete from courier.selection_rules where org_id = ${orgId}`);
  for (const rule of rules) {
    await tx.execute(sql`
      insert into courier.selection_rules
        (org_id, priority, delivery_zone_id, min_cod_poisha, max_cod_poisha, courier_id,
         is_active, note, created_by)
      values (
        ${orgId}, ${rule.priority}, ${rule.deliveryZoneId}::uuid,
        ${rule.minCodPoisha === null ? null : rule.minCodPoisha.toString()}::bigint,
        ${rule.maxCodPoisha === null ? null : rule.maxCodPoisha.toString()}::bigint,
        ${rule.courierId}, ${rule.isActive}, ${rule.note}, ${createdBy}
      )
    `);
  }
}

/**
 * Couriers with an active account, and the provider each is booked through.
 *
 * The raw material for "can this courier take a parcel now"; the caller adds whether the
 * provider's adapter exists and is switched on, which is process configuration rather than
 * a row.
 */
export async function activeAccountProviders(
  tx: Tx,
  orgId: string,
): Promise<{ courier_id: string; provider_code: string }[]> {
  const rows = await tx.execute<{ courier_id: string; provider_code: string }>(sql`
    select courier_id, provider_code from courier.courier_accounts
    where org_id = ${orgId} and is_active
  `);
  return [...rows];
}

/**
 * Candidates for the stuck-parcel queue (M15).
 *
 * Three ways onto the list, and the SQL returns the union so the service can name the reason:
 *
 * - **stale**: booked with the courier, not finished, and the status last *changed* on or
 *   before `cutoff` (an Asia/Dhaka date, invariant 8). The M12 fallback columns stand in for
 *   a row written before `status_changed_at` existed.
 * - **unknown word**: the courier's latest event on an active parcel mapped to `unknown`, or
 *   the parcel itself holds `unknown` (an M12-era row). Listed at once, whatever its age — an
 *   unmapped word is the exact case where a delivered parcel sits at `shipped` with its COD
 *   unbooked, and waiting N days to mention it is N days of cash nobody is chasing.
 * - **booking failed**: every retry spent. The parcel never reached the courier, and the
 *   order will not move until somebody rebooks it.
 *
 * The courier's name is not selected here: `sales.couriers` is M10's table, so the
 * service names the rows through `OrdersPort.courierParties` (invariant 12).
 */
export interface StuckRow extends Record<string, unknown> {
  readonly id: string;
  readonly order_id: string;
  readonly order_no: string;
  readonly courier_id: string;
  readonly provider_code: string;
  readonly branch_id: string | null;
  readonly consignment_no: string | null;
  readonly tracking_code: string | null;
  readonly booking_state: string;
  readonly booking_failure_code: string | null;
  readonly status: string;
  readonly raw_status: string | null;
  readonly cod_amount_poisha: string;
  readonly booked_at: string | null;
  readonly since_at: string;
  readonly since_on: string;
  readonly last_polled_at: string | null;
  readonly last_event_status: string | null;
  readonly last_event_raw: string | null;
  readonly last_event_at: string | null;
  readonly escalation_count: number;
  readonly last_escalation_note: string | null;
  readonly last_escalation_at: string | null;
  readonly delivered_at: string | null;
  readonly has_return_receipt: boolean;
  /** D-903: when the order shipped and the parcel went to the courier; null before. */
  readonly handed_over_at: string | null;
  /** D-903: flagged by the sweep, and still with no word of the courier having it. */
  readonly not_received: boolean;
}

const ACTIVE_PARCEL = sql`c.booking_state = 'booked'
  and c.status not in ('delivered', 'partial_delivered', 'returned_to_merchant', 'cancelled')`;

/** D-903: a status that says nothing about the courier having the parcel (`NOT_YET_WITH_COURIER`). */
const NOT_YET_WITH_COURIER = sql`c.status in ('booked', 'pickup_pending', 'hold')`;

/** D-903: a word from the courier, stored as meaning it has the parcel (`LEFT_THE_MERCHANT`). */
const COURIER_SAID_IT_HAD_IT = sql`exists (
  select 1 from courier.consignment_events ev
  where ev.org_id = c.org_id and ev.consignment_id = c.id
    and ev.status in ('picked_up', 'in_transit', 'out_for_delivery', 'delivered',
                      'partial_delivered', 'return_in_transit', 'returned_to_merchant'))`;

/** The marker on the automatic escalation the not-received sweep writes once per parcel. */
export const NOT_RECEIVED_BY = 'system:not_received';

/**
 * D-903: the sweep found this parcel not received (its automatic escalation), and its status
 * still says nothing of the courier having it. The stuck queue lists exactly these, so the list
 * and the supervisors' alert agree: the sweep, which asks the courier first, is the one judge.
 */
const NOT_RECEIVED_LISTED = sql`(${ACTIVE_PARCEL} and ${NOT_YET_WITH_COURIER}
  and not ${COURIER_SAID_IT_HAD_IT}
  and exists (
    select 1 from courier.consignment_escalations ne
    where ne.org_id = c.org_id and ne.consignment_id = c.id and ne.created_by = ${NOT_RECEIVED_BY}))`;

/**
 * The brand's hours for a parcel to reach its courier (D-903), `orders.not_received_hours` in
 * `org.settings` (global, §5; Settings → Order workflow writes it). Null when never chosen.
 */
export async function notReceivedHoursSetting(tx: Tx, orgId: string): Promise<number | null> {
  const rows = await tx.execute<{ value: unknown }>(sql`
    select value from org.settings where org_id = ${orgId} and key = 'orders.not_received_hours'
  `);
  const value = rows[0]?.value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/** A parcel the not-received sweep looks at (D-903). */
export interface NotReceivedCandidate extends Record<string, unknown> {
  readonly id: string;
  readonly order_id: string;
  readonly branch_id: string | null;
  readonly provider_code: string;
  readonly handover_confirmed_at: string;
}

/**
 * The parcels handed over before `before` whose status still says nothing of the courier having
 * them, no word of the courier's ever stored as having them, and not flagged yet (D-903): the
 * sweep's candidates, oldest handover first, a bounded batch. The sweep asks the courier about
 * each before it judges.
 */
export async function notReceivedCandidates(
  tx: Tx,
  orgId: string,
  before: Date,
  limit: number,
): Promise<NotReceivedCandidate[]> {
  const rows = await tx.execute<NotReceivedCandidate>(sql`
    select c.id, c.order_id, c.branch_id, a.provider_code, c.handover_confirmed_at
    from courier.consignments c
    join courier.courier_accounts a on a.org_id = c.org_id and a.id = c.courier_account_id
    where c.org_id = ${orgId}
      and ${ACTIVE_PARCEL}
      and ${NOT_YET_WITH_COURIER}
      and c.handover_confirmed_at <= ${before.toISOString()}::timestamptz
      and not ${COURIER_SAID_IT_HAD_IT}
      and not exists (
        select 1 from courier.consignment_escalations e
        where e.org_id = c.org_id and e.consignment_id = c.id and e.created_by = ${NOT_RECEIVED_BY}
      )
    -- The least recently asked first, so parcels asked about and not flagged (a courier that
    -- did not answer, one it had and held) never keep the newer ones out of the batch.
    order by c.last_polled_at nulls first, c.handover_confirmed_at, c.id
    limit ${limit}
  `);
  return [...rows];
}

/** One parcel as the sweep judges it after asking the courier: its state and every word (D-903). */
export async function notReceivedFacts(
  tx: Tx,
  orgId: string,
  consignmentId: string,
): Promise<
  | {
      readonly booking_state: string;
      readonly status: string;
      readonly raw_status: string | null;
      readonly handover_confirmed_at: string | null;
      /** Flagged already (another sweep got here first). */
      readonly flagged: boolean;
      readonly events: readonly { readonly status: string; readonly rawStatus: string | null }[];
    }
  | undefined
> {
  // Locked to the end of the flag's transaction: a courier's word arriving meanwhile, or a second
  // sweep, waits, then sees this one's flag (the sweep locks nothing else, so no cycle).
  const rows = await tx.execute<{
    booking_state: string;
    status: string;
    raw_status: string | null;
    handover_confirmed_at: string | null;
    flagged: boolean;
  }>(sql`
    select c.booking_state::text as booking_state, c.status::text as status, c.raw_status,
           c.handover_confirmed_at,
           exists (
             select 1 from courier.consignment_escalations e
             where e.org_id = c.org_id and e.consignment_id = c.id
               and e.created_by = ${NOT_RECEIVED_BY}
           ) as flagged
    from courier.consignments c where c.org_id = ${orgId} and c.id = ${consignmentId}
    for no key update of c
  `);
  const row = rows[0];
  if (row === undefined) return undefined;
  const words = await tx.execute<{ status: string; raw_status: string | null }>(sql`
    select status::text as status, raw_status from courier.consignment_events
    where org_id = ${orgId} and consignment_id = ${consignmentId}
  `);
  return {
    ...row,
    events: words.map((word) => ({ status: word.status, rawStatus: word.raw_status })),
  };
}

const STUCK_CLOCK = sql`coalesce(c.status_changed_at, c.last_status_at, c.booked_at, c.created_at)`;

export async function stuckCandidates(
  tx: Tx,
  orgId: string,
  options: {
    cutoffDate: string;
    courierId?: string | undefined;
    branchWhere: SQL;
    limit: number;
  },
): Promise<StuckRow[]> {
  const rows = await tx.execute<StuckRow>(sql`
    select c.id, c.order_id, c.reference as order_no, c.courier_id,
           a.provider_code, c.branch_id, c.consignment_no, c.tracking_code,
           c.booking_state::text as booking_state, c.booking_failure_code,
           c.status::text as status, c.raw_status, c.cod_amount_poisha::text,
           c.booked_at,
           ${STUCK_CLOCK} as since_at,
           (${STUCK_CLOCK} at time zone 'Asia/Dhaka')::date::text as since_on,
           c.last_polled_at,
           le.status::text as last_event_status, le.raw_status as last_event_raw,
           le.occurred_at as last_event_at,
           c.delivered_at,
           exists (
             select 1 from courier.return_receipts r
             where r.org_id = c.org_id and r.consignment_id = c.id
           ) as has_return_receipt,
           coalesce(esc.count, 0)::int as escalation_count,
           esc.last_note as last_escalation_note, esc.last_at as last_escalation_at,
           c.handover_confirmed_at as handed_over_at,
           ${NOT_RECEIVED_LISTED} as not_received
    from courier.consignments c
    join courier.courier_accounts a on a.org_id = c.org_id and a.id = c.courier_account_id
    left join lateral (
      select ev.status, ev.raw_status, ev.occurred_at
      from courier.consignment_events ev
      where ev.org_id = c.org_id and ev.consignment_id = c.id
      order by ev.occurred_at desc, ev.created_at desc
      limit 1
    ) le on true
    left join lateral (
      select count(*) as count,
             (array_agg(e.note order by e.created_at desc))[1] as last_note,
             max(e.created_at) as last_at
      from courier.consignment_escalations e
      where e.org_id = c.org_id and e.consignment_id = c.id
    ) esc on true
    where c.org_id = ${orgId}
      and (${options.courierId ?? null}::uuid is null or c.courier_id = ${options.courierId ?? null}::uuid)
      and ${options.branchWhere}
      and (
        (${ACTIVE_PARCEL}
          and (${STUCK_CLOCK} at time zone 'Asia/Dhaka')::date <= ${options.cutoffDate}::date)
        or (${ACTIVE_PARCEL} and (c.status = 'unknown' or le.status = 'unknown'))
        -- D-903: the sweep asked the courier and found the parcel never reached it.
        or ${NOT_RECEIVED_LISTED}
        -- A failed booking, unless the order has been booked since (D-1026): that one is the
        -- order's parcel and the failure is history.
        or (c.booking_state = 'failed' and not exists (
              select 1 from courier.consignments later
              where later.org_id = c.org_id and later.order_id = c.order_id
                and later.created_at > c.created_at
                and later.booking_state in ('pending', 'booked')
            ))
        -- The courier says delivered but no delivery was booked: a partial delivery the courier
        -- gave no figure for, or one that reached an order not at shipped. Terminal to the
        -- courier, so no other clause would ever list it (M15 ledger audit M2).
        or (c.booking_state = 'booked' and c.status in ('delivered', 'partial_delivered')
            and c.delivered_at is null
            -- M58: an outcome review is waiting on it, or recorded that nothing was delivered.
            and not exists (
              select 1 from courier.outcome_reviews ov
              where ov.org_id = c.org_id and ov.order_id = c.order_id and ov.status <> 'withdrawn'
            ))
        -- The courier says it returned the parcel and the warehouse has not received it within
        -- the threshold: goods, and their cost, still in transit on our books.
        or (c.booking_state = 'booked' and c.status = 'returned_to_merchant'
            and not exists (
              select 1 from courier.return_receipts r
              where r.org_id = c.org_id and r.consignment_id = c.id
            )
            and (${STUCK_CLOCK} at time zone 'Asia/Dhaka')::date <= ${options.cutoffDate}::date)
      )
    -- A parcel the courier never received first (D-903): the urgent one, and never the one a
    -- long list of older parcels pushes past the limit.
    order by ${NOT_RECEIVED_LISTED} desc, since_at
    limit ${options.limit}
  `);
  return [...rows];
}

/** The consignments a bulk re-poll may ask about: this org's, booked, not finished. */
export async function pollableConsignments(
  tx: Tx,
  orgId: string,
  ids: readonly string[],
  branchWhere: SQL,
): Promise<{ id: string; branch_id: string | null }[]> {
  const found: { id: string; branch_id: string | null }[] = [];
  // One statement per id, for the reason `linkSettledConsignments` gives: an id list built
  // into SQL is interpolation, which the repository rule forbids outright.
  for (const id of ids) {
    const rows = await tx.execute<{ id: string; branch_id: string | null }>(sql`
      select c.id, c.branch_id from courier.consignments c
      where c.org_id = ${orgId} and c.id = ${id}
        and c.consignment_no is not null
        and ${ACTIVE_PARCEL}
        and ${branchWhere}
    `);
    if (rows[0] !== undefined) found.push(rows[0]);
  }
  return found;
}

export async function insertEscalation(
  tx: Tx,
  input: { orgId: string; consignmentId: string; note: string; createdBy: string },
): Promise<{ id: string; created_at: string }> {
  const rows = await tx.execute<{ id: string; created_at: string }>(sql`
    insert into courier.consignment_escalations (org_id, consignment_id, note, created_by)
    values (${input.orgId}, ${input.consignmentId}, ${input.note}, ${input.createdBy})
    returning id, created_at
  `);
  const row = rows[0];
  if (row === undefined) throw new Error('escalation insert returned no row');
  return row;
}

export interface EscalationRow extends Record<string, unknown> {
  readonly id: string;
  readonly note: string;
  readonly created_by: string;
  readonly created_at: string;
}

export async function escalationsFor(
  tx: Tx,
  orgId: string,
  consignmentId: string,
): Promise<EscalationRow[]> {
  const rows = await tx.execute<EscalationRow>(sql`
    select id, note, created_by, created_at from courier.consignment_escalations
    where org_id = ${orgId} and consignment_id = ${consignmentId}
    order by created_at
  `);
  return [...rows];
}

/**
 * One row per parcel booked in the window, for the performance report.
 *
 * The window is on `booked_at` as a timestamptz range built from Asia/Dhaka midnights, so
 * the `(org_id, booked_at)` index serves it; wrapping the column in a date conversion would
 * make the same filter a scan.
 */
export interface PerformanceSourceRow extends Record<string, unknown> {
  readonly courier_id: string;
  readonly delivery_zone_id: string | null;
  readonly status: string;
  readonly booked_on: string;
  readonly delivered_on: string | null;
}

export async function performanceSource(
  tx: Tx,
  orgId: string,
  options: { from: string; to: string; courierId?: string | undefined; branchWhere: SQL },
): Promise<PerformanceSourceRow[]> {
  const rows = await tx.execute<PerformanceSourceRow>(sql`
    select c.courier_id, c.delivery_zone_id,
           c.status::text as status,
           (c.booked_at at time zone 'Asia/Dhaka')::date::text as booked_on,
           (c.delivered_at at time zone 'Asia/Dhaka')::date::text as delivered_on
    from courier.consignments c
    where c.org_id = ${orgId}
      and c.booking_state in ('booked', 'cancelled')
      and c.booked_at >= (${options.from}::date)::timestamp at time zone 'Asia/Dhaka'
      and c.booked_at < ((${options.to}::date + 1)::timestamp at time zone 'Asia/Dhaka')
      and (${options.courierId ?? null}::uuid is null or c.courier_id = ${options.courierId ?? null}::uuid)
      and ${options.branchWhere}
    limit 100000
  `);
  return [...rows];
}

/** A page of parcels for the console's list, newest first, with the courier's name. */
export interface ParcelListRow extends Record<string, unknown> {
  readonly id: string;
  readonly order_id: string;
  readonly order_no: string;
  readonly courier_id: string;
  readonly branch_id: string | null;
  readonly consignment_no: string | null;
  readonly tracking_code: string | null;
  readonly booking_state: string;
  readonly status: string;
  readonly raw_status: string | null;
  readonly cod_amount_poisha: string;
  readonly collected_poisha: string | null;
  readonly booked_at: string | null;
  readonly status_changed_at: string | null;
  readonly has_return_receipt: boolean;
  /** The adapter's own sentence (never the courier's body, invariant 10), for a failed booking. */
  readonly booking_failure_message: string | null;
  /** M59 (D-1053): `EXCHANGE_BY_HAND` marks an exchange waiting to be booked in the panel. */
  readonly booking_failure_code: string | null;
}

export async function listParcels(
  tx: Tx,
  orgId: string,
  options: {
    q?: string | undefined;
    statuses?: readonly string[] | undefined;
    bookingState?: string | undefined;
    courierId?: string | undefined;
    orderId?: string | undefined;
    awaitingReturn?: boolean | undefined;
    branchWhere: SQL;
    limit: number;
    offset: number;
  },
): Promise<ParcelListRow[]> {
  // `%` and `_` in what a person typed are literal characters, not wildcards.
  const pattern =
    options.q === undefined ? null : `%${options.q.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;
  // D-912: a label scanned into the search types the order's digits; `reference` is its number.
  const scanned = options.q === undefined ? null : scannedOrderParts(options.q);
  const statuses =
    options.statuses === undefined || options.statuses.length === 0
      ? sql`true`
      : sql`c.status::text in (${sql.join(
          options.statuses.map((status) => sql`${status}`),
          sql`, `,
        )})`;
  const rows = await tx.execute<ParcelListRow>(sql`
    select c.id, c.order_id, c.reference as order_no, c.courier_id,
           c.branch_id, c.consignment_no, c.tracking_code,
           c.booking_state::text as booking_state, c.status::text as status, c.raw_status,
           c.cod_amount_poisha::text, c.collected_poisha::text, c.booked_at,
           c.status_changed_at, c.booking_failure_message, c.booking_failure_code,
           exists (
             select 1 from courier.return_receipts r
             where r.org_id = c.org_id and r.consignment_id = c.id
           ) as has_return_receipt
    from courier.consignments c
    where c.org_id = ${orgId}
      and (${pattern}::text is null
           or c.reference ilike ${pattern} or c.consignment_no ilike ${pattern}
           or c.tracking_code ilike ${pattern}
           or ${
             scanned === null
               ? sql`false`
               : sql`(split_part(c.reference, '-', 2) = ${scanned.period}
                      and split_part(c.reference, '-', 3) = ${scanned.counter})`
           })
      and ${statuses}
      and (${options.bookingState ?? null}::text is null
           or c.booking_state::text = ${options.bookingState ?? null})
      and (${options.courierId ?? null}::uuid is null or c.courier_id = ${options.courierId ?? null}::uuid)
      and (${options.orderId ?? null}::uuid is null or c.order_id = ${options.orderId ?? null}::uuid)
      and (${options.awaitingReturn !== true}
           or not exists (
             select 1 from courier.return_receipts r
             where r.org_id = c.org_id and r.consignment_id = c.id
           ))
      and ${options.branchWhere}
    order by c.created_at desc
    limit ${options.limit} offset ${options.offset}
  `);
  return [...rows];
}

/** Parcels for a label sheet: the courier's number, name and our reference. */
export interface LabelRow extends Record<string, unknown> {
  readonly id: string;
  readonly order_id: string;
  readonly order_no: string;
  readonly courier_id: string;
  readonly branch_id: string | null;
  readonly consignment_no: string | null;
  readonly tracking_code: string | null;
  readonly booking_state: string;
  readonly cod_amount_poisha: string;
}

export async function labelRows(
  tx: Tx,
  orgId: string,
  ids: readonly string[],
): Promise<LabelRow[]> {
  const found: LabelRow[] = [];
  for (const id of ids) {
    const rows = await tx.execute<LabelRow>(sql`
      select c.id, c.order_id, c.reference as order_no, c.courier_id, c.branch_id,
             c.consignment_no,
             c.tracking_code, c.booking_state::text as booking_state,
             c.cod_amount_poisha::text
      from courier.consignments c
        where c.org_id = ${orgId} and c.id = ${id}
    `);
    if (rows[0] !== undefined) found.push(rows[0]);
  }
  return found;
}

/** The org's name for a label's sender block. `org.organizations` is global (§5). */
export async function orgDisplayName(tx: Tx, orgId: string): Promise<string> {
  const rows = await tx.execute<{ display_name: string | null; legal_name: string | null }>(sql`
    select display_name, legal_name from org.organizations where id = ${orgId}
  `);
  return rows[0]?.display_name ?? rows[0]?.legal_name ?? '';
}

/**
 * The newest parcel booked for an order number, for the public tracking page.
 *
 * Matched on `reference`, which is the order number the courier echoes (M12 writes it on
 * every consignment), so the page can find an order without reading `sales.orders` — the
 * orders module does not yet expose a lookup by number. An order that has not been booked
 * with a courier therefore reads as "not found", which is the same answer as a wrong number
 * and leaks nothing; the page's wording says a new order may not be trackable yet.
 */
export interface TrackingRow extends Record<string, unknown> {
  readonly order_id: string;
  readonly courier_id: string;
  readonly status: string;
  readonly tracking_code: string | null;
  readonly last_status_at: string | null;
}

export async function trackingByReference(
  tx: Tx,
  orgId: string,
  orderNo: string,
): Promise<TrackingRow | undefined> {
  const rows = await tx.execute<TrackingRow>(sql`
    select c.order_id, c.courier_id, c.status::text as status, c.tracking_code,
           c.last_status_at
    from courier.consignments c
    where c.org_id = ${orgId} and c.reference = ${orderNo}
    order by c.created_at desc
    limit 1
  `);
  return rows[0];
}

/** An active organization by its public slug. `org.organizations` is global (§5). */
export async function organizationBySlug(tx: Tx, slug: string): Promise<string | undefined> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from org.organizations where slug = ${slug} and is_active
  `);
  return rows[0]?.id;
}

/** A settlement already imported under this fingerprint, or this courier reference. */
export async function existingSettlementFor(
  tx: Tx,
  orgId: string,
  courierAccountId: string,
  match: { fingerprint: string; reference: string | null },
): Promise<{ id: string; source_fingerprint: string | null } | undefined> {
  const rows = await tx.execute<{ id: string; source_fingerprint: string | null }>(sql`
    select id, source_fingerprint from courier.settlements
    where org_id = ${orgId} and courier_account_id = ${courierAccountId}
      -- A rejected batch is not an import: re-fetching after a rejection is the fix (M4).
      and status <> 'rejected'
      and (source_fingerprint = ${match.fingerprint}
           or (${match.reference}::text is not null and reference = ${match.reference}))
    order by (source_fingerprint = ${match.fingerprint}) desc nulls last
    limit 1
  `);
  return rows[0];
}

export interface FetchOutcome {
  readonly reference: string | null;
  readonly settlementDate: string;
  readonly fingerprint: string;
  readonly outcome: 'created' | 'duplicate' | 'refused';
  /** The refusal's code, from `packages/contracts/src/errors.ts`. Never a message. */
  readonly code: string | null;
  readonly settlementId: string | null;
}

export async function insertFetchRun(
  tx: Tx,
  input: {
    orgId: string;
    courierAccountId: string;
    sinceDate: string;
    startedAt: Date;
    finishedAt: Date;
    outcomes: readonly FetchOutcome[];
    error: string | null;
  },
): Promise<string> {
  const count = (outcome: FetchOutcome['outcome']) =>
    input.outcomes.filter((entry) => entry.outcome === outcome).length;
  const rows = await tx.execute<{ id: string }>(sql`
    insert into courier.settlement_fetch_runs
      (org_id, courier_account_id, since_date, started_at, finished_at, statements_seen,
       statements_created, statements_duplicate, statements_refused, outcomes, error)
    values (
      ${input.orgId}, ${input.courierAccountId}, ${input.sinceDate},
      ${input.startedAt.toISOString()}::timestamptz, ${input.finishedAt.toISOString()}::timestamptz,
      ${input.outcomes.length}, ${count('created')}, ${count('duplicate')}, ${count('refused')},
      ${JSON.stringify(input.outcomes)}::jsonb, ${input.error}
    )
    returning id
  `);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('fetch run insert returned no id');
  return id;
}

export interface FetchRunRow extends Record<string, unknown> {
  readonly id: string;
  readonly courier_account_id: string;
  readonly since_date: string;
  readonly started_at: string;
  readonly finished_at: string;
  readonly statements_seen: number;
  readonly statements_created: number;
  readonly statements_duplicate: number;
  readonly statements_refused: number;
  readonly outcomes: unknown;
  readonly error: string | null;
}

export async function recentFetchRuns(
  tx: Tx,
  orgId: string,
  limit: number,
): Promise<FetchRunRow[]> {
  const rows = await tx.execute<FetchRunRow>(sql`
    select id, courier_account_id, since_date::text, started_at, finished_at, statements_seen,
           statements_created, statements_duplicate, statements_refused, outcomes, error
    from courier.settlement_fetch_runs
    where org_id = ${orgId}
    order by started_at desc
    limit ${limit}
  `);
  return [...rows];
}

/** The newest statement date a fetch has imported for this account, or null. */
export async function latestFetchedStatementDate(
  tx: Tx,
  orgId: string,
  courierAccountId: string,
): Promise<string | null> {
  const rows = await tx.execute<{ latest: string | null }>(sql`
    select max(settlement_date)::text as latest from courier.settlements
    where org_id = ${orgId} and courier_account_id = ${courierAccountId} and source = 'api'
  `);
  return rows[0]?.latest ?? null;
}

// --- automatic re-booking (D-1024) ---------------------------------------------------------------

/** The actor of a booking the sweep queued again: its failure does not alert again. */
export const REBOOK_BY = 'system:courier_rebook';
/** How long after an order's first booking the sweep keeps trying. */
export const REBOOK_WINDOW_HOURS = 24;
/** How long a failed booking rests before the sweep tries it again. */
export const REBOOK_AFTER_MINUTES = 10;
/**
 * At most this many automatic re-bookings of one order (about an hour): Steadfast's
 * `create_order` is taken to be idempotent on the invoice but that is not verified against the
 * live API (ledger audit W4), so a courier that did take a timed-out parcel is asked few times.
 */
export const MAX_REBOOKS = 4;
/**
 * The dead letter's own words (`reportBookingFailed`'s default): every retry spent on the courier
 * not answering. A courier's refusal shares the code `COURIER_BOOKING_FAILED` but carries the
 * adapter's sentence, and is never booked again by itself (ledger audit W1).
 */
export const DEAD_LETTER_MESSAGE = 'Every booking attempt failed.';

/**
 * Orders whose latest booking spent every retry on the courier not answering (the dead letter's
 * `COURIER_BOOKING_FAILED`; a courier's refusal keeps its own code and needs a person), the first
 * booking less than `REBOOK_WINDOW_HOURS` ago. Oldest first.
 */
export async function rebookCandidates(
  tx: Tx,
  orgId: string,
  limit: number,
): Promise<{ order_id: string }[]> {
  const rows = await tx.execute<{ order_id: string }>(sql`
    select c.order_id from courier.consignments c
    where c.org_id = ${orgId}
      and c.booking_state = 'failed'
      and c.booking_failure_code = 'COURIER_BOOKING_FAILED'
      and c.booking_failure_message = ${DEAD_LETTER_MESSAGE}
      and c.updated_at < now() - make_interval(mins => ${REBOOK_AFTER_MINUTES})
      and (
        select count(*) from courier.consignments again
        where again.org_id = c.org_id and again.order_id = c.order_id
          and again.created_by = ${REBOOK_BY}
      ) < ${MAX_REBOOKS}
      and not exists (
        select 1 from courier.consignments later
        where later.org_id = c.org_id and later.order_id = c.order_id
          and later.created_at > c.created_at
      )
      and (
        select min(first.created_at) from courier.consignments first
        where first.org_id = c.org_id and first.order_id = c.order_id
      ) > now() - make_interval(hours => ${REBOOK_WINDOW_HOURS})
    order by c.updated_at
    limit ${limit}
  `);
  return [...rows];
}

/** Whether the sweep will try this order again: re-bookings left, inside the window (D-1024). */
export async function rebookWillRetry(tx: Tx, orgId: string, orderId: string): Promise<boolean> {
  const rows = await tx.execute<{ again: boolean }>(sql`
    select (
      count(*) filter (where c.created_by = ${REBOOK_BY}) < ${MAX_REBOOKS}
      and min(c.created_at) > now() - make_interval(hours => ${REBOOK_WINDOW_HOURS})
    ) as again
    from courier.consignments c
    where c.org_id = ${orgId} and c.order_id = ${orderId}
  `);
  return rows[0]?.again === true;
}
