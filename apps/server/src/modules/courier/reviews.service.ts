import { Inject, Injectable, Logger } from '@nestjs/common';
import { withOrg, type Tx } from '@elysium/db';
import type { ReviewCallInput, ReviewChoicesBody, ReviewListQuery } from '@elysium/contracts';
import { defineAbilityFor } from '@elysium/contracts';
import {
  businessDate,
  isReviewOutcome,
  poisha,
  type OrderStatus,
  type ReviewKind,
  type ReviewPriceSource,
} from '@elysium/domain';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import type { ParcelStatus } from '@elysium/domain/courier';

import { sql } from 'drizzle-orm';

import { assertInScope, scopeWhere } from '../../platform/auth/scope.js';
import { emit } from '../../platform/events/outbox.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { CourierError, mapCourierErrors } from './courier.errors.js';
import * as courierRepo from './courier.repository.js';
import { ORDERS_PORT, type OrdersPort } from './ports/orders.port.js';
import { ReviewOffersService } from './review-offers.service.js';
import * as repo from './reviews.repository.js';

/**
 * M58's courier outcome reviews (D-1037 to D-1045), the courier module's half.
 *
 * A courier's partial delivery or return opens a review; a person calls the buyer and records
 * what happened at the door; saving books it through the orders module (`applyOutcomeReview`)
 * and writes what the courier owes for the parcel here, as its delivery's figure or as a
 * collection adjustment. The review has its own holder, offered like a new order (D-1043).
 */

/** Who opened a review on the courier's word, and who backfilled the old ones. */
export const REVIEW_ACTOR = 'system:outcome-review';

/** The parcel statuses that mean the parcel is coming back. */
const RETURN_WORDS: readonly ParcelStatus[] = [
  'cancelled',
  'return_in_transit',
  'returned_to_merchant',
];

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

@Injectable()
export class OutcomeReviewsService {
  private readonly logger = new Logger(OutcomeReviewsService.name);

  constructor(
    @Inject(ORDERS_PORT) private readonly orders: OrdersPort,
    private readonly offers: ReviewOffersService,
    private readonly audit: AuditService,
  ) {}

  // --- the courier's word (in the sync's transaction) ------------------------------------------

  /** Whether the brand reviews courier outcomes (D-1037): the sync then books no partial. */
  async reviewsOn(tx: Tx, orgId: string): Promise<boolean> {
    return (await this.orders.workflowSettings(tx, orgId)).reviewsEnabled;
  }

  /**
   * Whether a courier's partial on this order is held for review. Not on an order that holds an
   * advance (a website payment, a bKash advance): its delivery applies the advance by §7's rule,
   * which a review cannot yet re-price, so it books on the courier's word as before (ledger audit
   * W2; a follow-up gives advance orders their review).
   */
  async holdsPartialsFor(tx: Tx, orgId: string, orderId: string): Promise<boolean> {
    if (!(await this.reviewsOn(tx, orgId))) return false;
    const order = await this.orders.reviewOrderFacts(tx, orgId, orderId);
    return order !== undefined && BigInt(order.advancePaidPoisha) === 0n;
  }

  /** Whether the order has an open review: a person's own status then waits for it (W4). */
  async hasOpenReview(tx: Tx, orgId: string, orderId: string): Promise<boolean> {
    return (await repo.openReviewOf(tx, orgId, orderId)) !== undefined;
  }

  /**
   * A courier reported a parcel partly delivered, coming back, or delivered. Opens a review for a
   * partial on a shipped order and for a return; follows the courier's word on an open review;
   * flags a done review whose courier changed its word (D-1044). Never books anything.
   */
  async onCourierWord(
    tx: Tx,
    input: {
      readonly orgId: string;
      readonly consignmentId: string;
      readonly orderId: string;
      readonly status: ParcelStatus;
      readonly rawStatus: string;
      readonly collectedPoisha: string | null;
      readonly occurredAt: Date;
      /** Where the order stands after the courier's word was applied. */
      readonly orderStatus: OrderStatus;
    },
  ): Promise<void> {
    const partial = input.status === 'partial_delivered';
    const returning = RETURN_WORDS.includes(input.status);
    const delivered = input.status === 'delivered';
    if (!partial && !returning && !delivered) return;
    const settings = await this.orders.workflowSettings(tx, input.orgId);
    if (!settings.reviewsEnabled) return;

    const collected = input.collectedPoisha === null ? null : BigInt(input.collectedPoisha);
    const open = await repo.openReviewOf(tx, input.orgId, input.orderId, { forUpdate: true });
    if (open !== undefined) {
      if (
        open.consignment_id !== input.consignmentId ||
        new Date(open.courier_reported_at) > input.occurredAt
      )
        return;
      await repo.followCourier(tx, {
        orgId: input.orgId,
        id: open.id,
        // A delivered word keeps the review's kind: the person still says what was paid.
        kind: partial ? 'partial' : returning ? 'return' : open.kind,
        courierStatus: input.status,
        courierRawStatus: input.rawStatus,
        courierCollectedPoisha: collected,
        courierReportedAt: input.occurredAt,
      });
      await this.tellChanged(tx, input.orgId, open, 'open');
      return;
    }
    const latest = await repo.latestReviewOf(tx, input.orgId, input.orderId);
    if (latest !== undefined) {
      if (
        latest.status === 'done' &&
        latest.consignment_id === input.consignmentId &&
        new Date(latest.courier_reported_at) <= input.occurredAt &&
        latest.courier_status !== input.status
      ) {
        if (await repo.flagCourierChanged(tx, input.orgId, latest.id)) {
          await this.audit.record(tx, {
            orgId: input.orgId,
            actorUserId: REVIEW_ACTOR,
            operation: 'update',
            action: 'outcome_review.courier_changed',
            entityType: 'outcome_review',
            entityId: latest.id,
            before: { courierStatus: latest.courier_status },
            after: { courierStatus: input.status },
          });
          await this.tellChanged(tx, input.orgId, latest, 'done');
        }
      }
      return;
    }
    // A partial opens a review only while nothing is booked (the order is still shipped); a
    // courier's return, on the order it moved back. A delivery opens none.
    const kind: ReviewKind | null =
      partial && input.orderStatus === 'shipped'
        ? 'partial'
        : returning &&
            (input.orderStatus === 'return_in_transit' || input.orderStatus === 'returned')
          ? 'return'
          : null;
    if (kind === null) return;
    await this.open(tx, {
      orgId: input.orgId,
      orderId: input.orderId,
      consignmentId: input.consignmentId,
      kind,
      source: 'courier',
      revision: 1,
      redoOf: null,
      courierStatus: input.status,
      courierRawStatus: input.rawStatus,
      courierCollectedPoisha: collected,
      courierReportedAt: input.occurredAt,
      dueHours: settings.reviewDueHours,
    });
  }

  /** A newer courier report can update an open review without booking a delivery. */
  async holdsCourierOutcome(
    tx: Tx,
    input: {
      orgId: string;
      orderId: string;
      consignmentId: string;
      occurredAt: Date;
      status: ParcelStatus;
    },
  ): Promise<boolean> {
    const review = await repo.latestReviewOf(tx, input.orgId, input.orderId);
    return (
      review?.consignment_id === input.consignmentId &&
      (review.status === 'done' ||
        (review.status === 'open' &&
          (input.status === 'delivered' ||
            new Date(review.courier_reported_at) > input.occurredAt)))
    );
  }

  /**
   * Opens a review, or returns null when the order already has an open one or cannot be reviewed.
   * An order holding an advance is never reviewed yet (D-1046, ledger audit re-check W1): its
   * delivery applies the advance by §7's rule, which a review cannot re-price, so a review of it
   * could never be saved, and while open it would hold the order's own status (W4) for good.
   */
  private async open(
    tx: Tx,
    input: Parameters<typeof repo.insertReview>[1],
    options: { readonly offer?: boolean } = {},
  ): Promise<string | null> {
    const order = await this.orders.reviewOrderFacts(tx, input.orgId, input.orderId);
    if (order === undefined || BigInt(order.advancePaidPoisha) > 0n) return null;
    // M59 (D-1054): pieces a buyer gave back after delivery are booked on top of the delivery,
    // and a review would undo that delivery under them.
    if (await this.orders.hasLiveTakeback(tx, input.orgId, input.orderId)) return null;
    const created = await repo.insertReview(tx, input);
    if (created === undefined) return null;
    const review = await repo.reviewById(tx, input.orgId, created.id);
    if (review === undefined) return null;
    await this.audit.record(tx, {
      orgId: input.orgId,
      actorUserId: REVIEW_ACTOR,
      operation: 'create',
      action: 'outcome_review.opened',
      entityType: 'outcome_review',
      entityId: created.id,
      after: {
        orderId: input.orderId,
        kind: input.kind,
        source: input.source,
        revision: input.revision,
      },
    });
    await this.tellChanged(tx, input.orgId, review, 'open');
    // A redo is the org admin's own from the start; anything else is offered.
    if (options.offer !== false) await this.offers.queueDispatch(tx, input.orgId, created.id);
    return created.id;
  }

  // --- the return station (D-1042) ------------------------------------------------------------

  /**
   * M58 (D-1042): why a bag for this order cannot be received yet, or null. While a courier's
   * partial is held for review nothing is booked, so which pieces the station should expect is
   * not known: the bag waits, and the review is raised to the top of the queue, in its own
   * transaction so the station's refusal does not roll the flag back. An order already booked (on
   * the courier's word, before reviews) is received as D-1028 receives it; a return-only review
   * never blocks.
   */
  async pendingAtStation(tx: Tx, orgId: string, orderId: string): Promise<string | null> {
    const open = await repo.openReviewOf(tx, orgId, orderId);
    if (open?.kind !== 'partial') return null;
    const order = await this.orders.reviewOrderFacts(tx, orgId, orderId);
    if (order?.status !== 'shipped') return null;
    await withOrg({ orgId, userId: REVIEW_ACTOR }, async (own) => {
      if (await repo.markUrgent(own, orgId, open.id))
        await this.tellChanged(own, orgId, open, 'open');
    });
    return `The sales desk has not reviewed ${open.order_no} yet: the courier said it was partly delivered, and which pieces the buyer kept is not known. Put the bag aside; the review is now at the top of the queue.`;
  }

  /** The station took back a piece of a reviewed order (D-1028): the review was wrong about it. */
  async noteTakeBack(tx: Tx, orgId: string, orderId: string): Promise<void> {
    const latest = await repo.latestReviewOf(tx, orgId, orderId);
    if (latest?.status !== 'done') return;
    if (await repo.markContradicted(tx, orgId, latest.id)) {
      await this.audit.record(tx, {
        orgId,
        actorUserId: REVIEW_ACTOR,
        operation: 'update',
        action: 'outcome_review.contradicted',
        entityType: 'outcome_review',
        entityId: latest.id,
        after: { contradicted: true },
      });
      await this.tellChanged(tx, orgId, latest, 'done');
    }
  }

  // --- the screens ----------------------------------------------------------------------------

  async list(context: ActiveContext, request: object, query: ReviewListQuery) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const page = await repo.listReviews(tx, context.orgId, {
          scope: scopeWhere(request, {
            branchId: sql`c.branch_id`,
            createdBy: sql`null::text`,
            assignedTo: sql`r.assigned_to`,
          }),
          status: query.status,
          assignedTo: query.who === 'mine' ? context.userId : undefined,
          waiting: query.who === 'waiting',
          orderId: query.orderId,
          limit: query.pageSize,
          offset: (query.page - 1) * query.pageSize,
        });
        const items = [];
        for (const row of page.rows) {
          const order = await this.orders.reviewOrderFacts(tx, context.orgId, row.order_id);
          if (order === undefined) continue;
          items.push({ ...toReviewSummary(row), buyer: order.shipName, orderStatus: order.status });
        }
        return { items, total: page.total, page: query.page, pageSize: query.pageSize };
      }),
    );
  }

  /** Everything the review screen shows. */
  async detail(context: ActiveContext, request: object, reviewId: string) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const review = await repo.reviewById(tx, context.orgId, reviewId);
        if (review === undefined) throw notFound();
        const order = await this.orders.reviewOrderFacts(tx, context.orgId, review.order_id);
        if (order === undefined) throw notFound();
        assertInScope(request, {
          branchId: order.branchId,
          createdBy: null,
          assignedTo: review.assigned_to,
        });
        return this.view(tx, context, review, order);
      }),
    );
  }

  /** The reviews of one order, newest first (the order page). */
  async ofOrder(context: ActiveContext, request: object, orderId: string) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const order = await this.orders.reviewOrderFacts(tx, context.orgId, orderId);
        if (order === undefined) throw notFound();
        assertInScope(request, { branchId: order.branchId, createdBy: null, assignedTo: null });
        const rows = await repo.reviewsOfOrder(tx, context.orgId, orderId);
        return { items: rows.map(toReviewSummary) };
      }),
    );
  }

  /** Take a review nobody holds. The loser of a race is told who has it. */
  async claim(context: ActiveContext, request: AuditableRequest, reviewId: string) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const review = await this.locked(tx, context, request, reviewId, true);
        if (review.source === 'redo') {
          throw new CourierError('FORBIDDEN', 'A reopened review stays with the org admin.');
        }
        if (review.assigned_to === context.userId) return { claimed: true };
        if ((await repo.claimReview(tx, context.orgId, reviewId, context.userId)) === undefined) {
          throw new CourierError(
            'REVIEW_HELD_BY_OTHER',
            `Someone else is reviewing ${review.order_no}.`,
          );
        }
        await this.offers.withdrawFor(tx, context.orgId, reviewId);
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'outcome_review.claimed',
          entityType: 'outcome_review',
          entityId: reviewId,
          before: { assignedTo: null },
          after: { assignedTo: context.userId },
          request,
        });
        await this.tellChanged(
          tx,
          context.orgId,
          { ...review, assigned_to: context.userId },
          'open',
        );
        return { claimed: true };
      }),
    );
  }

  /** The holder lets go, or a supervisor hands the review to someone (or back to the queue). */
  async assign(
    context: ActiveContext,
    request: AuditableRequest,
    reviewId: string,
    userId: string | null,
    supervisor: boolean,
  ) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const review = await this.locked(tx, context, request, reviewId, true);
        if (!supervisor && !(review.assigned_to === context.userId && userId === null)) {
          throw new CourierError('FORBIDDEN', 'Only a supervisor hands a review to someone else.');
        }
        // Only to someone who works reviews in this brand (ledger audit N6).
        if (userId !== null && !(await this.offers.isReviewer(tx, context.orgId, userId))) {
          throw new CourierError('FORBIDDEN', 'That person does not work reviews in this brand.');
        }
        if (review.source === 'redo') {
          throw new CourierError('FORBIDDEN', 'A reopened review stays with the org admin.');
        }
        await repo.setAssignee(tx, context.orgId, reviewId, userId);
        await this.offers.withdrawFor(tx, context.orgId, reviewId);
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: userId === null ? 'outcome_review.released' : 'outcome_review.assigned',
          entityType: 'outcome_review',
          entityId: reviewId,
          before: { assignedTo: review.assigned_to },
          after: { assignedTo: userId },
          request,
        });
        await this.tellChanged(tx, context.orgId, { ...review, assigned_to: userId }, 'open');
        if (userId === null) await this.offers.queueDispatch(tx, context.orgId, reviewId);
        return { assignedTo: userId };
      }),
    );
  }

  /** One call to the buyer about the review. Taking an unheld review on the way. */
  async logCall(
    context: ActiveContext,
    request: AuditableRequest,
    reviewId: string,
    input: ReviewCallInput,
    acknowledged: boolean,
  ) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const review = await this.locked(tx, context, request, reviewId, acknowledged);
        await this.takeIfFree(tx, context, request, review);
        const call = await repo.recordCall(tx, {
          orgId: context.orgId,
          reviewId,
          outcome: input.outcome,
          callBackAt: input.callBackAt === undefined ? null : new Date(input.callBackAt),
          note: input.note ?? null,
          calledBy: context.userId,
        });
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'create',
          action: 'outcome_review.call',
          entityType: 'outcome_review',
          entityId: reviewId,
          after: { outcome: input.outcome, callBackAt: input.callBackAt ?? null },
          request,
        });
        await this.tellChanged(tx, context.orgId, review, 'open');
        return { id: call.id, calledAt: iso(call.called_at) };
      }),
    );
  }

  /** The figures as the person has them: offers, totals and what saving would do. Reads only. */
  async quote(context: ActiveContext, request: object, reviewId: string, body: ReviewChoicesBody) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const review = await repo.reviewById(tx, context.orgId, reviewId);
        if (review === undefined) throw notFound();
        const order = await this.orders.reviewOrderFacts(tx, context.orgId, review.order_id);
        if (order === undefined) throw notFound();
        assertInScope(request, { branchId: order.branchId, createdBy: null, assignedTo: null });
        const previous = await repo.latestReviewOf(tx, context.orgId, review.order_id, 'done');
        return this.orders.reviewQuote(
          tx,
          context,
          {
            ...choicesInput(review, body),
            previousOutcome: isReviewOutcome(previous?.outcome) ? previous.outcome : null,
          },
          defineAbilityFor(context).can('read', 'LandingPage'),
        );
      }),
    );
  }

  /**
   * Save the review (D-1041): booked through the orders module, then what the courier owes for
   * the parcel written here, the review closed with its lines, and its offers withdrawn.
   */
  async save(
    context: ActiveContext,
    request: AuditableRequest,
    reviewId: string,
    body: ReviewChoicesBody,
    acknowledged: boolean,
  ) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        // Use the webhook's lock order: parcel, review, order. A statement import locks the
        // same parcel before it reads the collection and keeps it until its lines are written.
        const existing = await repo.reviewById(tx, context.orgId, reviewId);
        if (existing === undefined) throw notFound();
        const consignment = await courierRepo.consignmentForUpdate(
          tx,
          context.orgId,
          existing.consignment_id,
        );
        if (consignment === undefined) throw notFound();
        const review = await this.locked(tx, context, request, reviewId, acknowledged);
        const current = await repo.consignmentOfOrder(tx, context.orgId, review.order_id);
        if (current?.consignment_id !== consignment.id) {
          throw new CourierError(
            'REVIEW_CLOSED',
            'This review belongs to an earlier parcel for the order.',
          );
        }
        if (
          consignment.settlement_id !== null ||
          (await courierRepo.hasMatchedStatement(tx, context.orgId, consignment.id))
        ) {
          throw new CourierError(
            'SETTLEMENT_FROZEN',
            'Accounts has already matched this parcel to a statement. Resolve the statement before changing its collection.',
          );
        }
        if (!isReviewOutcome(body.outcome))
          throw new CourierError('CONSIGNMENT_EVENT_INVALID', 'Choose what happened.');
        const previous = await repo.latestReviewOf(tx, context.orgId, review.order_id, 'done');
        const applied = await this.orders.applyOutcomeReview(tx, context, request, {
          ...choicesInput(review, body),
          revision: review.revision,
          reportedAt: new Date(review.courier_reported_at),
          previousOutcome: isReviewOutcome(previous?.outcome) ? previous.outcome : null,
          courierId: review.courier_id,
        });

        // What the courier owes for the parcel: the delivery's own figure on a first delivery,
        // otherwise an adjustment from what it owed to what the buyer paid.
        const owedNow = applied.booking === 'none' ? 0n : BigInt(applied.totals.totalPaidPoisha);
        if (
          applied.path === 'first' &&
          applied.booking === 'delivery' &&
          consignment?.collected_poisha == null
        ) {
          await courierRepo.recordConsignmentOutcome(tx, {
            orgId: context.orgId,
            consignmentId: review.consignment_id,
            occurredAt: applied.effectiveAt,
            collectedPoisha: owedNow,
            delivered: true,
            returned: false,
          });
        } else {
          const owed = await repo.owedFor(tx, context.orgId, review.consignment_id);
          await repo.insertAdjustment(tx, {
            orgId: context.orgId,
            consignmentId: review.consignment_id,
            reviewId,
            amountPoisha: owedNow - owed,
            effectiveOn: businessDate(applied.effectiveAt),
            reason: `Outcome review of ${review.order_no}: the buyer paid ${owedNow.toString()} poisha`,
            createdBy: context.userId,
          });
        }

        const done = await repo.finishReview(tx, {
          orgId: context.orgId,
          id: reviewId,
          outcome: body.outcome,
          deliveryPaidPoisha: BigInt(body.deliveryPaidPoisha),
          offerDiscountPoisha: BigInt(applied.totals.offerDiscountPoisha),
          typedDiscountPoisha: BigInt(body.typedDiscountPoisha),
          totalPaidPoisha: BigInt(applied.totals.totalPaidPoisha),
          discountIds: body.discountIds,
          returnReason: body.returnReason,
          note: body.note,
          statusBefore: applied.from,
          statusAfter: applied.to,
          journalId: applied.journalId,
          doneBy: context.userId,
          lines: body.lines.map((line) => ({
            skuId: line.skuId,
            keptQty: line.keptQty,
            priceSource: line.priceSource,
            unitPricePoisha: BigInt(line.unitPricePoisha),
          })),
        });
        if (!done) throw new CourierError('REVIEW_CLOSED', 'This review is already done.');
        await this.offers.withdrawFor(tx, context.orgId, reviewId);
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'outcome_review.done',
          entityType: 'outcome_review',
          entityId: reviewId,
          before: { status: 'open', orderStatus: applied.from },
          after: {
            status: 'done',
            outcome: body.outcome,
            orderStatus: applied.to,
            totalPaidPoisha: applied.totals.totalPaidPoisha.toString(),
            journalId: applied.journalId,
          },
          request,
        });
        const after = await repo.reviewById(tx, context.orgId, reviewId);
        if (after === undefined) throw notFound();
        await this.tellChanged(tx, context.orgId, after, 'done');
        const order = await this.orders.reviewOrderFacts(tx, context.orgId, review.order_id);
        if (order === undefined) throw notFound();
        return this.view(tx, context, after, order);
      }),
    );
  }

  /** An org admin redoes the order's done review: a new revision, opened for them (D-1041). */
  async redo(context: ActiveContext, request: AuditableRequest, orderId: string) {
    return mapCourierErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        if (!context.isSuperAdmin && !context.roles.includes('org_admin')) {
          throw new CourierError('FORBIDDEN', 'Only an org admin redoes a review.');
        }
        const order = await this.orders.reviewOrderFacts(tx, context.orgId, orderId);
        if (order === undefined) throw notFound();
        assertInScope(request, { branchId: order.branchId, createdBy: null, assignedTo: null });
        const latest = await repo.latestReviewOf(tx, context.orgId, orderId);
        if (latest?.status === 'open') return { reviewId: latest.id };
        if (BigInt(order.advancePaidPoisha) > 0n) {
          throw new CourierError(
            'REVIEW_ADVANCE_ORDER',
            'This order holds an advance, so it is not reviewed yet: its delivery is booked on the courier’s word. Ask accounts about it.',
          );
        }
        if (await this.orders.hasLiveTakeback(tx, context.orgId, orderId)) {
          throw new CourierError(
            'CONFLICT',
            'The buyer has returned pieces of this order after delivery, so it is not reviewed again. Ask accounts about it.',
          );
        }
        const consignment = await repo.consignmentOfOrder(tx, context.orgId, orderId);
        if (consignment === undefined) throw notFound();
        const settings = await this.orders.workflowSettings(tx, context.orgId);
        const id = await this.open(
          tx,
          {
            orgId: context.orgId,
            orderId,
            consignmentId: consignment.consignment_id,
            kind:
              latest?.kind ?? (consignment.status === 'partial_delivered' ? 'partial' : 'return'),
            source: latest === undefined ? 'backfill' : 'redo',
            revision: (latest?.revision ?? 0) + 1,
            redoOf: latest?.id ?? null,
            courierStatus: latest?.courier_status ?? consignment.status,
            courierRawStatus:
              latest?.courier_raw_status ?? consignment.raw_status ?? consignment.status,
            courierCollectedPoisha:
              latest?.courier_collected_poisha != null
                ? BigInt(latest.courier_collected_poisha)
                : consignment.collected_poisha === null
                  ? null
                  : BigInt(consignment.collected_poisha),
            courierReportedAt: new Date(
              latest?.courier_reported_at ?? consignment.last_status_at ?? new Date(),
            ),
            dueHours: settings.reviewDueHours,
          },
          { offer: false },
        );
        if (id === null)
          throw new CourierError('REVIEW_CLOSED', 'This order already has an open review.');
        await repo.setAssignee(tx, context.orgId, id, context.userId);
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'create',
          action: 'outcome_review.redo',
          entityType: 'outcome_review',
          entityId: id,
          after: { orderId, redoOf: latest?.id ?? null },
          request,
        });
        return { reviewId: id };
      }),
    );
  }

  /**
   * D-1045: a review for every parcel a courier reported partly delivered or coming back that has
   * none yet. Idempotent: an order with any review is left alone. Each opened as if the courier
   * had just said it, offered like any other.
   */
  async backfill(orgId: string): Promise<{ opened: number; skipped: number }> {
    return withOrg({ orgId, userId: REVIEW_ACTOR }, async (tx) => {
      const settings = await this.orders.workflowSettings(tx, orgId);
      let opened = 0;
      let skipped = 0;
      for (const candidate of await repo.backfillCandidates(tx, orgId)) {
        const order = await this.orders.reviewOrderFacts(tx, orgId, candidate.order_id);
        const status = order?.status;
        const partial = candidate.status === 'partial_delivered';
        const reviewable = partial
          ? status === 'shipped' ||
            status === 'partially_delivered' ||
            status === 'returned' ||
            status === 'delivered'
          : status === 'return_in_transit' || status === 'returned';
        if (order === undefined || !reviewable) {
          skipped += 1;
          continue;
        }
        const id = await this.open(tx, {
          orgId,
          orderId: candidate.order_id,
          consignmentId: candidate.consignment_id,
          kind: partial ? 'partial' : 'return',
          source: 'backfill',
          revision: 1,
          redoOf: null,
          courierStatus: candidate.status,
          courierRawStatus: candidate.raw_status ?? candidate.status,
          courierCollectedPoisha:
            candidate.collected_poisha === null ? null : BigInt(candidate.collected_poisha),
          courierReportedAt: new Date(candidate.last_status_at ?? new Date()),
          dueHours: settings.reviewDueHours,
        });
        if (id === null) skipped += 1;
        else opened += 1;
      }
      this.logger.log({ orgId, opened, skipped }, 'outcome reviews backfilled');
      return { opened, skipped };
    });
  }

  // --- helpers --------------------------------------------------------------------------------

  /**
   * The review, locked, in the caller's write scope, open, and theirs to act on: held by them,
   * held by nobody, or held by someone they acknowledged (as M41's orders, D-710).
   */
  private async locked(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    reviewId: string,
    acknowledged: boolean,
  ): Promise<repo.ReviewRow> {
    const review = await repo.reviewById(tx, context.orgId, reviewId, { forUpdate: true });
    if (review === undefined) throw notFound();
    const order = await this.orders.reviewOrderFacts(tx, context.orgId, review.order_id);
    if (order === undefined) throw notFound();
    // Reviews are the sales desk's work (D-1043): taking, calling and saving one needs the sales
    // or org admin role, whatever else holds `update Order` (warehouse, branch managers; W1).
    if (!mayWorkReviews(context)) {
      throw new CourierError('FORBIDDEN', 'Outcome reviews are worked by the sales desk.');
    }
    const holder = review.assigned_to;
    // Scoped by branch; who holds it is the gate below, never a 404 (as M41's colleagues, D-725).
    assertInScope(request, {
      branchId: order.branchId,
      createdBy: null,
      assignedTo: context.userId,
    });
    if (review.status !== 'open') {
      throw new CourierError(
        'REVIEW_CLOSED',
        review.status === 'done'
          ? 'This review is already done. An org admin can redo it.'
          : 'This review was withdrawn.',
      );
    }
    if (review.source === 'redo' && !context.isSuperAdmin && !context.roles.includes('org_admin')) {
      throw new CourierError('FORBIDDEN', 'Only an org admin can work a reopened review.');
    }
    if (holder !== null && holder !== context.userId) {
      if (!acknowledged) {
        throw new CourierError(
          'REVIEW_HELD_BY_OTHER',
          'Someone else is reviewing this order. Acknowledge them to act anyway; they will be told.',
        );
      }
      await this.audit.record(tx, {
        orgId: context.orgId,
        actorUserId: context.userId,
        operation: 'update',
        action: 'outcome_review.acted_over_holder',
        entityType: 'outcome_review',
        entityId: review.id,
        after: { holder },
        request,
      });
    }
    return review;
  }

  private async takeIfFree(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    review: repo.ReviewRow,
  ): Promise<void> {
    if (review.assigned_to !== null) return;
    if ((await repo.claimReview(tx, context.orgId, review.id, context.userId)) === undefined)
      return;
    await this.offers.withdrawFor(tx, context.orgId, review.id);
    await this.audit.record(tx, {
      orgId: context.orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'outcome_review.claimed',
      entityType: 'outcome_review',
      entityId: review.id,
      before: { assignedTo: null },
      after: { assignedTo: context.userId },
      request,
    });
  }

  private async view(
    tx: Tx,
    context: ActiveContext,
    review: repo.ReviewRow,
    order: NonNullable<Awaited<ReturnType<OrdersPort['reviewOrderFacts']>>>,
  ) {
    const [prices, calls, lines, history, owed, statementAmountPoisha] = await Promise.all([
      this.orders.reviewPriceOptions(tx, context.orgId, review.order_id),
      repo.callsOf(tx, context.orgId, review.id),
      repo.linesOf(tx, context.orgId, review.id),
      repo.reviewsOfOrder(tx, context.orgId, review.order_id),
      repo.owedFor(tx, context.orgId, review.consignment_id),
      repo.statementAmountFor(tx, context.orgId, review.consignment_id),
    ]);
    return {
      review: toReviewSummary(review),
      order: {
        id: order.id,
        orderNo: order.orderNo,
        status: order.status,
        buyer: order.shipName,
        phone: order.shipPhoneE164,
        codAmountPoisha: order.codAmountPoisha,
        deliveryChargePoisha: order.deliveryChargePoisha,
        advancePaidPoisha: order.advancePaidPoisha,
        assignedTo: order.assignedTo,
      },
      lines: prices,
      recorded: lines.map((line) => ({
        skuId: line.sku_id,
        keptQty: line.kept_qty,
        priceSource: line.price_source as ReviewPriceSource,
        unitPricePoisha: line.unit_price_poisha,
      })),
      calls: calls.map((call) => ({
        id: call.id,
        outcome: call.outcome,
        callBackAt: iso(call.call_back_at),
        note: call.note,
        calledBy: call.called_by,
        calledAt: iso(call.called_at),
      })),
      history: history.map(toReviewSummary),
      courierOwesPoisha: owed.toString(),
      statementAmountPoisha,
      canAct:
        review.status === 'open' &&
        (review.assigned_to === null || review.assigned_to === context.userId),
    };
  }

  private async tellChanged(
    tx: Tx,
    orgId: string,
    review: Pick<repo.ReviewRow, 'id' | 'order_id' | 'order_no' | 'assigned_to'>,
    status: 'open' | 'done' | 'withdrawn',
  ): Promise<void> {
    await emit(
      tx,
      'outcome_review.changed',
      {
        reviewId: review.id,
        orderId: review.order_id,
        orderNo: review.order_no,
        status,
        assignedTo: review.assigned_to,
      },
      { orgId },
    );
  }
}

/** Who may take, call about and save a review: sales and org admins (D-1043). */
function mayWorkReviews(context: ActiveContext): boolean {
  return (
    context.isSuperAdmin || context.roles.some((role) => role === 'sales' || role === 'org_admin')
  );
}

function notFound(): CourierError {
  return new CourierError('REVIEW_NOT_FOUND', 'No such review.');
}

function choicesInput(review: repo.ReviewRow, body: ReviewChoicesBody) {
  return {
    orderId: review.order_id,
    kind: review.kind,
    outcome: body.outcome,
    choices: body.lines.map((line) => ({
      skuId: line.skuId,
      keptQty: line.keptQty,
      priceSource: line.priceSource,
      unitPricePoisha: poisha(BigInt(line.unitPricePoisha)),
    })),
    discountIds: body.discountIds,
    typedDiscountPoisha: BigInt(body.typedDiscountPoisha),
    deliveryPaidPoisha: BigInt(body.deliveryPaidPoisha),
    returnReason: body.returnReason,
    note: body.note,
  };
}

export function toReviewSummary(row: repo.ReviewRow) {
  const now = Date.now();
  return {
    id: row.id,
    orderId: row.order_id,
    orderNo: row.order_no,
    consignmentNo: row.consignment_no,
    kind: row.kind,
    status: row.status,
    source: row.source,
    revision: row.revision,
    courier: {
      status: row.courier_status,
      rawStatus: row.courier_raw_status,
      collectedPoisha: row.courier_collected_poisha,
      reportedAt: iso(row.courier_reported_at),
      changedAt: iso(row.courier_changed_at),
    },
    openedAt: iso(row.opened_at),
    dueAt: iso(row.due_at),
    overdue: row.status === 'open' && new Date(row.due_at).getTime() <= now,
    urgentAt: iso(row.urgent_at),
    assignedTo: row.assigned_to,
    assignedAt: iso(row.assigned_at),
    calls: {
      attempts: row.call_attempts,
      lastOutcome: row.last_call_outcome,
      lastAt: iso(row.last_call_at),
      callBackAt: iso(row.call_back_at),
    },
    outcome: row.outcome,
    deliveryPaidPoisha: row.delivery_paid_poisha,
    totalPaidPoisha: row.total_paid_poisha,
    returnReason: row.return_reason,
    note: row.note,
    statusBefore: row.status_before,
    statusAfter: row.status_after,
    doneBy: row.done_by,
    doneAt: iso(row.done_at),
    contradictedAt: iso(row.contradicted_at),
  };
}
