import type { Tx } from '@elysium/db';
import { sql, type SQL } from 'drizzle-orm';

/**
 * M58's courier outcome reviews, their calls, lines and offers, and the collection adjustments
 * (D-1037 to D-1045). Raw SQL lives here only, parameterised (tenancy rules).
 */

export interface ReviewRow extends Record<string, unknown> {
  readonly id: string;
  readonly order_id: string;
  readonly consignment_id: string;
  readonly kind: 'partial' | 'return';
  readonly status: 'open' | 'done' | 'withdrawn';
  readonly source: 'courier' | 'backfill' | 'redo';
  readonly revision: number;
  readonly redo_of_review_id: string | null;
  readonly courier_status: string;
  readonly courier_raw_status: string;
  readonly courier_collected_poisha: string | null;
  readonly courier_reported_at: Date | string;
  readonly courier_changed_at: Date | string | null;
  readonly opened_at: Date | string;
  readonly due_at: Date | string;
  readonly urgent_at: Date | string | null;
  readonly assigned_to: string | null;
  readonly assigned_at: Date | string | null;
  readonly call_attempts: number;
  readonly last_call_outcome: string | null;
  readonly last_call_at: Date | string | null;
  readonly call_back_at: Date | string | null;
  readonly outcome: string | null;
  readonly delivery_paid_poisha: string | null;
  readonly offer_discount_poisha: string | null;
  readonly typed_discount_poisha: string | null;
  readonly total_paid_poisha: string | null;
  readonly discount_ids: string[];
  readonly return_reason: string | null;
  readonly note: string | null;
  readonly status_before: string | null;
  readonly status_after: string | null;
  readonly journal_id: string | null;
  readonly done_by: string | null;
  readonly done_at: Date | string | null;
  readonly contradicted_at: Date | string | null;
  /** The consignment's number and our reference (the order number), for lists. */
  readonly consignment_no: string | null;
  readonly order_no: string;
  readonly courier_id: string;
}

const REVIEW_COLUMNS = sql`
  r.id, r.order_id, r.consignment_id, r.kind, r.status, r.source, r.revision, r.redo_of_review_id,
  r.courier_status, r.courier_raw_status, r.courier_collected_poisha::text as courier_collected_poisha,
  r.courier_reported_at, r.courier_changed_at, r.opened_at, r.due_at, r.urgent_at, r.assigned_to,
  r.assigned_at, r.call_attempts, r.last_call_outcome, r.last_call_at, r.call_back_at, r.outcome,
  r.delivery_paid_poisha::text as delivery_paid_poisha,
  r.offer_discount_poisha::text as offer_discount_poisha,
  r.typed_discount_poisha::text as typed_discount_poisha,
  r.total_paid_poisha::text as total_paid_poisha, r.discount_ids, r.return_reason, r.note,
  r.status_before, r.status_after, r.journal_id, r.done_by, r.done_at, r.contradicted_at,
  c.consignment_no, c.reference as order_no, c.courier_id
`;

export async function reviewById(
  tx: Tx,
  orgId: string,
  id: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<ReviewRow | undefined> {
  const rows = await tx.execute<ReviewRow>(sql`
    select ${REVIEW_COLUMNS}
    from courier.outcome_reviews r
    join courier.consignments c on c.org_id = r.org_id and c.id = r.consignment_id
    where r.org_id = ${orgId} and r.id = ${id}
    ${options.forUpdate === true ? sql`for update of r` : sql``}
  `);
  return rows[0];
}

/** The order's open review, if any (at most one, by index). */
export async function openReviewOf(
  tx: Tx,
  orgId: string,
  orderId: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<ReviewRow | undefined> {
  const rows = await tx.execute<ReviewRow>(sql`
    select ${REVIEW_COLUMNS}
    from courier.outcome_reviews r
    join courier.consignments c on c.org_id = r.org_id and c.id = r.consignment_id
    where r.org_id = ${orgId} and r.order_id = ${orderId} and r.status = 'open'
    ${options.forUpdate === true ? sql`for update of r` : sql``}
  `);
  return rows[0];
}

/** The order's latest review by revision, open or not. */
export async function latestReviewOf(
  tx: Tx,
  orgId: string,
  orderId: string,
  status?: 'done',
): Promise<ReviewRow | undefined> {
  const rows = await tx.execute<ReviewRow>(sql`
    select ${REVIEW_COLUMNS}
    from courier.outcome_reviews r
    join courier.consignments c on c.org_id = r.org_id and c.id = r.consignment_id
    where r.org_id = ${orgId} and r.order_id = ${orderId}
    ${status === 'done' ? sql`and r.status = 'done'` : sql``}
    order by r.revision desc limit 1
  `);
  return rows[0];
}

/** Every review of an order, newest first (the order page's history). */
export async function reviewsOfOrder(tx: Tx, orgId: string, orderId: string): Promise<ReviewRow[]> {
  return tx.execute<ReviewRow>(sql`
    select ${REVIEW_COLUMNS}
    from courier.outcome_reviews r
    join courier.consignments c on c.org_id = r.org_id and c.id = r.consignment_id
    where r.org_id = ${orgId} and r.order_id = ${orderId}
    order by r.revision desc
  `);
}

/**
 * A new review, or nothing when the order already has an open one or this revision already
 * exists. The conflict target is left open on purpose: two openings at once (the backfill run
 * twice together, a redo beside a courier's word) can collide on either unique index, the open
 * one or `(org_id, order_id, revision)`, and Postgres skips only a named target's conflicts, so a
 * named target turned the second into a unique violation (a 500) instead of nothing.
 */
export async function insertReview(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly orderId: string;
    readonly consignmentId: string;
    readonly kind: 'partial' | 'return';
    readonly source: 'courier' | 'backfill' | 'redo';
    readonly revision: number;
    readonly redoOf: string | null;
    readonly courierStatus: string;
    readonly courierRawStatus: string;
    readonly courierCollectedPoisha: bigint | null;
    readonly courierReportedAt: Date;
    readonly dueHours: number;
  },
): Promise<{ id: string } | undefined> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into courier.outcome_reviews
      (org_id, order_id, consignment_id, kind, source, revision, redo_of_review_id, courier_status,
       courier_raw_status, courier_collected_poisha, courier_reported_at, due_at)
    values (${input.orgId}, ${input.orderId}, ${input.consignmentId}, ${input.kind},
            ${input.source}, ${input.revision}, ${input.redoOf}, ${input.courierStatus},
            ${input.courierRawStatus},
            ${input.courierCollectedPoisha === null ? null : input.courierCollectedPoisha.toString()},
            ${input.courierReportedAt.toISOString()}::timestamptz,
            now() + make_interval(hours => ${input.dueHours}))
    on conflict do nothing
    returning id
  `);
  return rows[0];
}

/** The courier said something new before the review was done: the review follows its word. */
export async function followCourier(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly kind: 'partial' | 'return';
    readonly courierStatus: string;
    readonly courierRawStatus: string;
    readonly courierCollectedPoisha: bigint | null;
    readonly courierReportedAt: Date;
  },
): Promise<void> {
  await tx.execute(sql`
    update courier.outcome_reviews set
      kind = ${input.kind}, courier_status = ${input.courierStatus},
      courier_raw_status = ${input.courierRawStatus},
      courier_collected_poisha = ${
        input.courierCollectedPoisha === null ? null : input.courierCollectedPoisha.toString()
      },
      courier_reported_at = ${input.courierReportedAt.toISOString()}::timestamptz, updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
  `);
}

/** The courier changed its word after the review was done (D-1044's flag), once. */
export async function flagCourierChanged(tx: Tx, orgId: string, id: string): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.outcome_reviews set courier_changed_at = now(), updated_at = now()
    where org_id = ${orgId} and id = ${id} and status = 'done' and courier_changed_at is null
    returning id
  `);
  return rows.length > 0;
}

/** A bag reached the return station before the review (D-1042): the review jumps the queue. */
export async function markUrgent(tx: Tx, orgId: string, id: string): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.outcome_reviews set urgent_at = now(), updated_at = now()
    where org_id = ${orgId} and id = ${id} and status = 'open' and urgent_at is null
    returning id
  `);
  return rows.length > 0;
}

/** A piece the review called kept came back anyway (D-1028 took it back), once. */
export async function markContradicted(tx: Tx, orgId: string, id: string): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.outcome_reviews set contradicted_at = now(), updated_at = now()
    where org_id = ${orgId} and id = ${id} and status = 'done' and contradicted_at is null
    returning id
  `);
  return rows.length > 0;
}

/** Take a review that nobody holds. Undefined when someone does, or it is not open. */
export async function claimReview(
  tx: Tx,
  orgId: string,
  id: string,
  userId: string,
): Promise<{ id: string } | undefined> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.outcome_reviews set assigned_to = ${userId}, assigned_at = now(), updated_at = now()
    where org_id = ${orgId} and id = ${id} and status = 'open' and assigned_to is null
    returning id
  `);
  return rows[0];
}

/** Give an open review to someone, or back to the queue with null. */
export async function setAssignee(
  tx: Tx,
  orgId: string,
  id: string,
  userId: string | null,
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.outcome_reviews set
      assigned_to = ${userId},
      assigned_at = ${userId === null ? null : sql`now()`},
      updated_at = now()
    where org_id = ${orgId} and id = ${id} and status = 'open'
    returning id
  `);
  return rows.length > 0;
}

export async function recordCall(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly reviewId: string;
    readonly outcome: string;
    readonly callBackAt: Date | null;
    readonly note: string | null;
    readonly calledBy: string;
  },
): Promise<{ id: string; called_at: Date | string }> {
  const [row] = await tx.execute<{ id: string; called_at: Date | string }>(sql`
    insert into courier.outcome_review_calls (org_id, review_id, outcome, call_back_at, note, called_by)
    values (${input.orgId}, ${input.reviewId}, ${input.outcome},
            ${input.callBackAt === null ? null : input.callBackAt.toISOString()}::timestamptz,
            ${input.note}, ${input.calledBy})
    returning id, called_at
  `);
  if (row === undefined) throw new Error('the call was not recorded');
  await tx.execute(sql`
    update courier.outcome_reviews set
      call_attempts = call_attempts + 1, last_call_outcome = ${input.outcome},
      last_call_at = ${new Date(row.called_at).toISOString()}::timestamptz,
      call_back_at = ${input.callBackAt === null ? null : input.callBackAt.toISOString()}::timestamptz,
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.reviewId} and status = 'open'
  `);
  return row;
}

export interface CallRow extends Record<string, unknown> {
  readonly id: string;
  readonly outcome: string;
  readonly call_back_at: Date | string | null;
  readonly note: string | null;
  readonly called_by: string;
  readonly called_at: Date | string;
}

export async function callsOf(tx: Tx, orgId: string, reviewId: string): Promise<CallRow[]> {
  return tx.execute<CallRow>(sql`
    select id, outcome, call_back_at, note, called_by, called_at
    from courier.outcome_review_calls
    where org_id = ${orgId} and review_id = ${reviewId}
    order by called_at desc, id
  `);
}

export interface ReviewLineRow extends Record<string, unknown> {
  readonly sku_id: string;
  readonly kept_qty: number;
  readonly price_source: string;
  readonly unit_price_poisha: string;
}

export async function linesOf(tx: Tx, orgId: string, reviewId: string): Promise<ReviewLineRow[]> {
  return tx.execute<ReviewLineRow>(sql`
    select sku_id, kept_qty, price_source, unit_price_poisha::text as unit_price_poisha
    from courier.outcome_review_lines
    where org_id = ${orgId} and review_id = ${reviewId}
    order by created_at, sku_id
  `);
}

/** The review is done: its outcome, its lines, and what it booked. Only while open. */
export async function finishReview(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly id: string;
    readonly outcome: string;
    readonly deliveryPaidPoisha: bigint;
    readonly offerDiscountPoisha: bigint;
    readonly typedDiscountPoisha: bigint;
    readonly totalPaidPoisha: bigint;
    readonly discountIds: readonly string[];
    readonly returnReason: string | null;
    readonly note: string | null;
    readonly statusBefore: string;
    readonly statusAfter: string;
    readonly journalId: string | null;
    readonly doneBy: string;
    readonly lines: readonly {
      readonly skuId: string;
      readonly keptQty: number;
      readonly priceSource: string;
      readonly unitPricePoisha: bigint;
    }[];
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.outcome_reviews set
      status = 'done', outcome = ${input.outcome},
      delivery_paid_poisha = ${input.deliveryPaidPoisha.toString()},
      offer_discount_poisha = ${input.offerDiscountPoisha.toString()},
      typed_discount_poisha = ${input.typedDiscountPoisha.toString()},
      total_paid_poisha = ${input.totalPaidPoisha.toString()},
      discount_ids = ${JSON.stringify(input.discountIds)}::jsonb,
      return_reason = ${input.returnReason}, note = ${input.note},
      status_before = ${input.statusBefore}, status_after = ${input.statusAfter},
      journal_id = ${input.journalId}, done_by = ${input.doneBy}, done_at = now(),
      assigned_to = coalesce(assigned_to, ${input.doneBy}),
      assigned_at = coalesce(assigned_at, now()),
      updated_at = now()
    where org_id = ${input.orgId} and id = ${input.id} and status = 'open'
    returning id
  `);
  if (rows.length === 0) return false;
  for (const line of input.lines) {
    await tx.execute(sql`
      insert into courier.outcome_review_lines (org_id, review_id, sku_id, kept_qty, price_source, unit_price_poisha)
      values (${input.orgId}, ${input.id}, ${line.skuId}, ${line.keptQty}, ${line.priceSource},
              ${line.unitPricePoisha.toString()})
    `);
  }
  return true;
}

/** The order left the courier's hands another way: its open review is withdrawn. */
export async function withdrawReview(tx: Tx, orgId: string, id: string): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    update courier.outcome_reviews set status = 'withdrawn', updated_at = now()
    where org_id = ${orgId} and id = ${id} and status = 'open'
    returning id
  `);
  return rows.length > 0;
}

export interface ListFilter {
  /** The caller's row scope, rendered on `c` (the consignment) and `r` (the review). */
  readonly scope: SQL;
  readonly status: 'open' | 'done' | 'withdrawn';
  readonly assignedTo?: string | undefined;
  readonly waiting?: boolean | undefined;
  readonly orderId?: string | undefined;
  readonly limit: number;
  readonly offset: number;
}

/**
 * The Reviews queue: an urgent bag first, then overdue, then a due call-back, then the oldest.
 * Done reviews newest first.
 */
export async function listReviews(
  tx: Tx,
  orgId: string,
  filter: ListFilter,
): Promise<{ rows: ReviewRow[]; total: number }> {
  const where = sql`
    r.org_id = ${orgId} and r.status = ${filter.status} and ${filter.scope}
    ${filter.assignedTo === undefined ? sql`` : sql`and r.assigned_to = ${filter.assignedTo}`}
    ${filter.waiting === true ? sql`and r.assigned_to is null` : sql``}
    ${filter.orderId === undefined ? sql`` : sql`and r.order_id = ${filter.orderId}`}
  `;
  const order =
    filter.status === 'open'
      ? sql`order by (r.urgent_at is null), (r.due_at > now()),
                     (coalesce(r.call_back_at, 'infinity'::timestamptz) > now()), r.opened_at, r.id`
      : sql`order by coalesce(r.done_at, r.updated_at) desc, r.id`;
  const rows = await tx.execute<ReviewRow>(sql`
    select ${REVIEW_COLUMNS}
    from courier.outcome_reviews r
    join courier.consignments c on c.org_id = r.org_id and c.id = r.consignment_id
    where ${where}
    ${order}
    limit ${filter.limit} offset ${filter.offset}
  `);
  const [count] = await tx.execute<{ total: string }>(sql`
    select count(*)::text as total from courier.outcome_reviews r
    join courier.consignments c on c.org_id = r.org_id and c.id = r.consignment_id
    where ${where}
  `);
  return { rows, total: Number(count?.total ?? '0') };
}

// --- collection adjustments ------------------------------------------------------------------

export async function insertAdjustment(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly consignmentId: string;
    readonly reviewId: string | null;
    readonly amountPoisha: bigint;
    readonly effectiveOn: string;
    readonly reason: string;
    readonly createdBy: string;
  },
): Promise<void> {
  if (input.amountPoisha === 0n) return;
  await tx.execute(sql`
    insert into courier.collection_adjustments (org_id, consignment_id, review_id, amount_poisha, effective_on, reason, created_by)
    values (${input.orgId}, ${input.consignmentId}, ${input.reviewId},
            ${input.amountPoisha.toString()}, ${input.effectiveOn}::date, ${input.reason}, ${input.createdBy})
  `);
}

/** What the courier owes for a parcel now: its delivery's figure plus every adjustment. */
export async function owedFor(tx: Tx, orgId: string, consignmentId: string): Promise<bigint> {
  const [row] = await tx.execute<{ owed: string }>(sql`
    select (coalesce(c.collected_poisha, 0) + coalesce((
      select sum(a.amount_poisha) from courier.collection_adjustments a
      where a.org_id = c.org_id and a.consignment_id = c.id), 0))::text as owed
    from courier.consignments c
    where c.org_id = ${orgId} and c.id = ${consignmentId}
  `);
  return BigInt(row?.owed ?? '0');
}

/** The last statement line identified for this parcel, including amount mismatches. */
export async function statementAmountFor(
  tx: Tx,
  orgId: string,
  consignmentId: string,
): Promise<string | null> {
  const [line] = await tx.execute<{ amount: string }>(sql`
    select l.cod_collected_poisha::text as amount
    from courier.settlement_lines l
    join courier.settlements s on s.org_id = l.org_id and s.id = l.settlement_id
    where l.org_id = ${orgId} and l.consignment_id = ${consignmentId}
      and l.match in ('matched', 'amount_mismatch') and s.status <> 'rejected'
    order by s.settlement_date desc, s.created_at desc, l.row_no
    limit 1
  `);
  return line?.amount ?? null;
}

// --- offers (D-1043), as M42's conversation offers ------------------------------------------

export interface ReviewOfferRow extends Record<string, unknown> {
  readonly id: string;
  readonly review_id: string;
  readonly user_id: string;
  readonly status: string;
  readonly offered_at: Date | string;
  readonly expires_at: Date | string;
}

const OFFER_COLUMNS = sql`id, review_id, user_id, status, offered_at, expires_at`;

export async function insertOffer(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly reviewId: string;
    readonly userId: string;
    readonly seconds: number;
  },
): Promise<ReviewOfferRow | undefined> {
  const rows = await tx.execute<ReviewOfferRow>(sql`
    insert into courier.outcome_review_offers (org_id, review_id, user_id, expires_at)
    values (${input.orgId}, ${input.reviewId}, ${input.userId},
            now() + make_interval(secs => ${input.seconds}))
    on conflict do nothing
    returning ${OFFER_COLUMNS}
  `);
  return rows[0];
}

export async function offerById(
  tx: Tx,
  orgId: string,
  id: string,
): Promise<ReviewOfferRow | undefined> {
  const rows = await tx.execute<ReviewOfferRow>(sql`
    select ${OFFER_COLUMNS} from courier.outcome_review_offers where org_id = ${orgId} and id = ${id}
  `);
  return rows[0];
}

export async function liveOfferFor(
  tx: Tx,
  orgId: string,
  reviewId: string,
): Promise<ReviewOfferRow | undefined> {
  const rows = await tx.execute<ReviewOfferRow>(sql`
    select ${OFFER_COLUMNS} from courier.outcome_review_offers
    where org_id = ${orgId} and review_id = ${reviewId} and status = 'offered'
  `);
  return rows[0];
}

/** Answer an offer once. `onlyIfOverdue` for an expiry; `userId` for the person's own answer. */
export async function closeOffer(
  tx: Tx,
  input: {
    readonly orgId: string;
    readonly offerId: string;
    readonly status: 'accepted' | 'declined' | 'expired' | 'withdrawn';
    readonly userId?: string;
    readonly onlyIfOverdue?: boolean;
  },
): Promise<ReviewOfferRow | undefined> {
  const rows = await tx.execute<ReviewOfferRow>(sql`
    update courier.outcome_review_offers set status = ${input.status}, responded_at = now(), updated_at = now()
    where org_id = ${input.orgId} and id = ${input.offerId} and status = 'offered'
      ${input.userId === undefined ? sql`` : sql`and user_id = ${input.userId}`}
      ${input.onlyIfOverdue === true ? sql`and expires_at <= now()` : sql``}
    returning ${OFFER_COLUMNS}
  `);
  return rows[0];
}

/** Every live offer of a review closed as withdrawn (the review was taken or done). */
export async function withdrawOffersOf(
  tx: Tx,
  orgId: string,
  reviewId: string,
): Promise<ReviewOfferRow[]> {
  return tx.execute<ReviewOfferRow>(sql`
    update courier.outcome_review_offers set status = 'withdrawn', responded_at = now(), updated_at = now()
    where org_id = ${orgId} and review_id = ${reviewId} and status = 'offered'
    returning ${OFFER_COLUMNS}
  `);
}

/** Open reviews each person holds: their review load. */
export async function openLoads(tx: Tx, orgId: string): Promise<Map<string, number>> {
  const rows = await tx.execute<{ user_id: string; load: number }>(sql`
    select assigned_to as user_id, count(*)::int as load from courier.outcome_reviews
    where org_id = ${orgId} and status = 'open' and assigned_to is not null
    group by assigned_to
  `);
  return new Map(rows.map((row) => [row.user_id, row.load]));
}

/** Open reviews nobody holds yet: the team board's waiting count (M58). */
export async function waitingReviewCount(tx: Tx, orgId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from courier.outcome_reviews
    where org_id = ${orgId} and status = 'open' and assigned_to is null
  `);
  return rows[0]?.n ?? 0;
}

export async function lastOfferedAt(tx: Tx, orgId: string): Promise<Map<string, Date>> {
  const rows = await tx.execute<{ user_id: string; at: Date | string }>(sql`
    select user_id, max(offered_at) as at from courier.outcome_review_offers
    where org_id = ${orgId} group by user_id
  `);
  return new Map(rows.map((row) => [row.user_id, new Date(row.at)]));
}

/** Everyone holding an unanswered review offer, lapsed or not. */
export async function offeredUsers(tx: Tx, orgId: string): Promise<Set<string>> {
  const rows = await tx.execute<{ user_id: string }>(sql`
    select distinct user_id from courier.outcome_review_offers
    where org_id = ${orgId} and status = 'offered'
  `);
  return new Set(rows.map((row) => row.user_id));
}

/** Who declined this review, or let its offer run out. */
export async function declinedBy(tx: Tx, orgId: string, reviewId: string): Promise<string[]> {
  const rows = await tx.execute<{ user_id: string }>(sql`
    select distinct user_id from courier.outcome_review_offers
    where org_id = ${orgId} and review_id = ${reviewId} and status in ('declined', 'expired')
  `);
  return rows.map((row) => row.user_id);
}

export async function overdueOffersOf(
  tx: Tx,
  orgId: string,
  reviewId: string,
): Promise<ReviewOfferRow[]> {
  return tx.execute<ReviewOfferRow>(sql`
    select ${OFFER_COLUMNS} from courier.outcome_review_offers
    where org_id = ${orgId} and review_id = ${reviewId} and status = 'offered' and expires_at <= now()
  `);
}

export async function overdueOffers(
  tx: Tx,
  orgId: string,
  limit: number,
): Promise<ReviewOfferRow[]> {
  return tx.execute<ReviewOfferRow>(sql`
    select ${OFFER_COLUMNS} from courier.outcome_review_offers
    where org_id = ${orgId} and status = 'offered' and expires_at <= now()
    order by expires_at limit ${limit}
  `);
}

export async function openOffers(tx: Tx, orgId: string, limit: number): Promise<ReviewOfferRow[]> {
  return tx.execute<ReviewOfferRow>(sql`
    select ${OFFER_COLUMNS} from courier.outcome_review_offers
    where org_id = ${orgId} and status = 'offered'
    order by offered_at limit ${limit}
  `);
}

/** Open reviews nobody holds and nobody has been offered, oldest first. */
export async function waitingReviews(tx: Tx, orgId: string, limit: number): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select r.id from courier.outcome_reviews r
    where r.org_id = ${orgId} and r.status = 'open' and r.assigned_to is null
      and not exists (select 1 from courier.outcome_review_offers o
                      where o.org_id = r.org_id and o.review_id = r.id and o.status = 'offered')
    order by (r.urgent_at is null), r.opened_at, r.id
    limit ${limit}
  `);
  return rows.map((row) => row.id);
}

/** The caller's live review offers, with what the card shows. */
export async function offerCardsFor(
  tx: Tx,
  orgId: string,
  userId: string,
): Promise<
  (ReviewOfferRow & {
    order_id: string;
    order_no: string;
    kind: string;
    courier_collected_poisha: string | null;
  })[]
> {
  return tx.execute(sql`
    select o.id, o.review_id, o.user_id, o.status, o.offered_at, o.expires_at,
           r.order_id, c.reference as order_no, r.kind,
           r.courier_collected_poisha::text as courier_collected_poisha
    from courier.outcome_review_offers o
    join courier.outcome_reviews r on r.org_id = o.org_id and r.id = o.review_id
    join courier.consignments c on c.org_id = r.org_id and c.id = r.consignment_id
    where o.org_id = ${orgId} and o.user_id = ${userId} and o.status = 'offered'
      and o.expires_at > now()
    order by o.offered_at
  `);
}

/** Accept: the review is the caller's if the offer is live and nobody holds the review. */
export async function acceptOffer(
  tx: Tx,
  input: { readonly orgId: string; readonly offerId: string; readonly userId: string },
): Promise<{ review_id: string } | undefined> {
  const rows = await tx.execute<{ review_id: string }>(sql`
    with offer as (
      update courier.outcome_review_offers set status = 'accepted', responded_at = now(), updated_at = now()
      where org_id = ${input.orgId} and id = ${input.offerId} and user_id = ${input.userId}
        and status = 'offered' and expires_at > now()
        and exists (select 1 from courier.outcome_reviews r
                    where r.org_id = ${input.orgId} and r.id = review_id
                      and r.status = 'open' and r.assigned_to is null)
      returning review_id
    )
    update courier.outcome_reviews r set assigned_to = ${input.userId}, assigned_at = now(), updated_at = now()
    from offer where r.org_id = ${input.orgId} and r.id = offer.review_id
      and r.status = 'open' and r.assigned_to is null
    returning r.id as review_id
  `);
  return rows[0];
}

// --- the backfill (D-1045) --------------------------------------------------------------------

export interface BackfillCandidate extends Record<string, unknown> {
  readonly consignment_id: string;
  readonly order_id: string;
  readonly status: string;
  readonly raw_status: string | null;
  readonly collected_poisha: string | null;
  readonly last_status_at: Date | string | null;
}

/** Parcels the courier reported partly delivered or coming back, with no review yet. */
export async function backfillCandidates(tx: Tx, orgId: string): Promise<BackfillCandidate[]> {
  return tx.execute<BackfillCandidate>(sql`
    select c.id as consignment_id, c.order_id, c.status, c.raw_status,
           c.collected_poisha::text as collected_poisha, coalesce(c.status_changed_at, c.last_status_at, c.updated_at) as last_status_at
    from (
      select distinct on (order_id) *
      from courier.consignments
      where org_id = ${orgId}
      order by order_id, created_at desc, id desc
    ) c
    where c.status in ('partial_delivered', 'cancelled', 'return_in_transit', 'returned_to_merchant')
      and not exists (select 1 from courier.outcome_reviews r
                      where r.org_id = c.org_id and r.order_id = c.order_id)
    order by c.created_at, c.id
  `);
}

/** The order's live consignment (the latest), for opening a review from the order page. */
export async function consignmentOfOrder(
  tx: Tx,
  orgId: string,
  orderId: string,
): Promise<BackfillCandidate | undefined> {
  const rows = await tx.execute<BackfillCandidate>(sql`
    select c.id as consignment_id, c.order_id, c.status, c.raw_status,
           c.collected_poisha::text as collected_poisha, coalesce(c.status_changed_at, c.last_status_at, c.updated_at) as last_status_at
    from courier.consignments c
    where c.org_id = ${orgId} and c.order_id = ${orderId}
    order by c.created_at desc, c.id desc limit 1
  `);
  return rows[0];
}
