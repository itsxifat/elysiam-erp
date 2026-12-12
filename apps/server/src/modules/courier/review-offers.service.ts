import { Inject, Injectable, Logger } from '@nestjs/common';
import { withGlobal, withOrg, type Tx } from '@elysium/db';
import { pickAssignee, presenceState, type AssignmentCandidate } from '@elysium/domain/assignment';
import { sql } from 'drizzle-orm';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { scopeHasNoRowDimension } from '../../platform/auth/scope.js';
import { emit } from '../../platform/events/outbox.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { enqueue } from '../../platform/jobs/enqueue.js';
import { lockSelfForAssignment } from '../iam/iam.api.js';
import { TEAM_API, type TeamApi } from '../team/team.api.js';
import { CourierError, mapCourierErrors } from './courier.errors.js';
import { COURIER_QUEUES } from './courier.queues.js';
import { ORDERS_PORT, type OrdersPort } from './ports/orders.port.js';
import * as repo from './reviews.repository.js';

/**
 * Courier outcome reviews offered to active people (M58, D-1043), as M42's conversation offers
 * (D-748): its own table and jobs, M41's picking rule (`pickAssignee`, kind `review`), the brand's
 * offer countdown, and one difference: the order's own agent, who sold it and knows the buyer, is
 * offered it first when they are eligible.
 */

export const REVIEW_OFFER_ACTOR = 'system:auto-assign';
/** Who may be offered a review: the people who take orders and call buyers. */
const REVIEW_ROLES: readonly string[] = ['sales', 'org_admin'];
const PICK_ATTEMPTS = 3;
const SWEEP_BATCH = 50;

const iso = (value: Date | string): string => new Date(value).toISOString();

@Injectable()
export class ReviewOffersService {
  private readonly logger = new Logger(ReviewOffersService.name);

  constructor(
    @Inject(TEAM_API) private readonly team: TeamApi,
    @Inject(ORDERS_PORT) private readonly orders: OrdersPort,
    private readonly audit: AuditService,
  ) {}

  /** Ask the worker to offer this review (or, with null, every waiting one) after commit. */
  async queueDispatch(tx: Tx, orgId: string, reviewId: string | null): Promise<void> {
    const settings = await this.orders.workflowSettings(tx, orgId);
    if (!settings.reviewsEnabled || !settings.reviewsAutoAssign) return;
    await enqueue(tx, COURIER_QUEUES.reviewOfferDispatch, { reviewId }, { orgId, ref: reviewId });
  }

  /** The review was taken another way or done: its live offer ends. */
  async withdrawFor(tx: Tx, orgId: string, reviewId: string): Promise<void> {
    for (const offer of await repo.withdrawOffersOf(tx, orgId, reviewId)) {
      await this.tellClosed(tx, orgId, offer, 'withdrawn');
    }
  }

  /** Whether a person is an active member of the brand who works reviews (sales, org admin). */
  async isReviewer(tx: Tx, orgId: string, userId: string): Promise<boolean> {
    const members = await this.team.members(tx, orgId);
    return members.some(
      (member) =>
        member.userId === userId && member.roles.some((role) => REVIEW_ROLES.includes(role)),
    );
  }

  /** The caller's live review offers, with what the dock's card shows. */
  async mine(context: ActiveContext, request: object) {
    scopeHasNoRowDimension(
      request,
      'an offer is addressed to the caller by id; the review is shown only to them',
    );
    return withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
      const rows = await repo.offerCardsFor(tx, context.orgId, context.userId);
      return {
        items: rows.map((row) => ({
          id: row.id,
          reviewId: row.review_id,
          orderId: row.order_id,
          orderNo: row.order_no,
          kind: row.kind,
          courierCollectedPoisha: row.courier_collected_poisha,
          offeredAt: iso(row.offered_at),
          expiresAt: iso(row.expires_at),
        })),
      };
    });
  }

  async accept(context: ActiveContext, request: AuditableRequest, offerId: string) {
    scopeHasNoRowDimension(request, 'an offer is the caller’s own by its user id');
    return mapCourierErrors(async () => {
      const outcome = await withOrg(
        { orgId: context.orgId, userId: context.userId },
        async (tx) => {
          await lockSelfForAssignment(tx, context.orgId, context.userId);
          const offer = await repo.offerById(tx, context.orgId, offerId);
          if (offer?.user_id !== context.userId) return undefined;
          // The review first, then its offer, as a take and a dispatch lock them.
          const review = await repo.reviewById(tx, context.orgId, offer.review_id, {
            forUpdate: true,
          });
          const taken = await repo.acceptOffer(tx, {
            orgId: context.orgId,
            offerId,
            userId: context.userId,
          });
          if (taken === undefined) {
            if (
              offer.status === 'offered' &&
              (review?.status !== 'open' || review.assigned_to !== null)
            ) {
              const closed = await repo.closeOffer(tx, {
                orgId: context.orgId,
                offerId,
                status: 'withdrawn',
              });
              if (closed !== undefined)
                await this.tellClosed(tx, context.orgId, closed, 'withdrawn');
            }
            return undefined;
          }
          await this.audit.record(tx, {
            orgId: context.orgId,
            actorUserId: context.userId,
            operation: 'update',
            action: 'outcome_review.offer_accepted',
            entityType: 'outcome_review',
            entityId: taken.review_id,
            before: { assignedTo: null, offer: offerId },
            after: { assignedTo: context.userId, offer: offerId },
            request,
          });
          await emit(
            tx,
            'outcome_review.offer_closed',
            { offerId, reviewId: taken.review_id, userId: context.userId, outcome: 'accepted' },
            { orgId: context.orgId },
          );
          if (review !== undefined) {
            await emit(
              tx,
              'outcome_review.changed',
              {
                reviewId: review.id,
                orderId: review.order_id,
                orderNo: review.order_no,
                status: 'open',
                assignedTo: context.userId,
              },
              { orgId: context.orgId },
            );
          }
          return taken;
        },
      );
      if (outcome === undefined) {
        throw new CourierError(
          'REVIEW_OFFER_GONE',
          'This offer has ended: it ran out, or the review was taken.',
        );
      }
      return { accepted: true, reviewId: outcome.review_id };
    });
  }

  async decline(context: ActiveContext, request: AuditableRequest, offerId: string) {
    scopeHasNoRowDimension(request, 'an offer is the caller’s own by its user id');
    return mapCourierErrors(async () => {
      const closed = await withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const offer = await repo.closeOffer(tx, {
          orgId: context.orgId,
          offerId,
          status: 'declined',
          userId: context.userId,
        });
        if (offer === undefined) return undefined;
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'outcome_review.offer_declined',
          entityType: 'outcome_review',
          entityId: offer.review_id,
          before: { offer: offerId, status: 'offered' },
          after: { offer: offerId, status: 'declined' },
          request,
        });
        await this.tellClosed(tx, context.orgId, offer, 'declined');
        await this.queueDispatch(tx, context.orgId, offer.review_id);
        return offer;
      });
      if (closed === undefined)
        throw new CourierError('REVIEW_OFFER_GONE', 'This offer has already ended.');
      return { declined: true, reviewId: closed.review_id };
    });
  }

  // --- the worker -----------------------------------------------------------------------------

  async dispatch(orgId: string, reviewId: string | null): Promise<number> {
    if (reviewId !== null) {
      return withOrg({ orgId, userId: REVIEW_OFFER_ACTOR }, async (tx) =>
        (await this.dispatchIn(tx, orgId, reviewId)) ? 1 : 0,
      );
    }
    const waiting = await withOrg({ orgId, userId: REVIEW_OFFER_ACTOR }, async (tx) => {
      const settings = await this.orders.workflowSettings(tx, orgId);
      return settings.reviewsEnabled && settings.reviewsAutoAssign
        ? repo.waitingReviews(tx, orgId, SWEEP_BATCH)
        : [];
    });
    let offered = 0;
    for (const id of waiting) {
      const done = await withOrg({ orgId, userId: REVIEW_OFFER_ACTOR }, (tx) =>
        this.dispatchIn(tx, orgId, id),
      );
      if (done) offered += 1;
    }
    return offered;
  }

  async expire(orgId: string, offerId: string): Promise<boolean> {
    return withOrg({ orgId, userId: REVIEW_OFFER_ACTOR }, async (tx) => {
      const offer = await repo.offerById(tx, orgId, offerId);
      if (offer?.status !== 'offered') return false;
      await repo.reviewById(tx, orgId, offer.review_id, { forUpdate: true });
      const closed = await repo.closeOffer(tx, {
        orgId,
        offerId,
        status: 'expired',
        onlyIfOverdue: true,
      });
      if (closed === undefined) return false;
      await this.recordExpiry(tx, orgId, closed);
      await this.queueDispatch(tx, orgId, closed.review_id);
      return true;
    });
  }

  /** Every minute: lapse what ran out and offer what waits; withdraw everything when off. */
  async sweep(): Promise<{
    readonly brands: number;
    readonly expired: number;
    readonly offered: number;
  }> {
    const orgIds = await withGlobal(async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        select id from org.organizations where is_active order by slug
      `);
      return [...rows].map((row) => row.id);
    });
    let expired = 0;
    let offered = 0;
    let brands = 0;
    for (const orgId of orgIds) {
      try {
        const facts = await withOrg({ orgId, userId: REVIEW_OFFER_ACTOR }, async (tx) => {
          const settings = await this.orders.workflowSettings(tx, orgId);
          return {
            on: settings.reviewsEnabled && settings.reviewsAutoAssign,
            open: await repo.openOffers(tx, orgId, 200),
            overdue: await repo.overdueOffers(tx, orgId, 200),
          };
        });
        if (!facts.on) {
          for (const row of facts.open) {
            await withOrg({ orgId, userId: REVIEW_OFFER_ACTOR }, async (tx) => {
              await repo.reviewById(tx, orgId, row.review_id, { forUpdate: true });
              const closed = await repo.closeOffer(tx, {
                orgId,
                offerId: row.id,
                status: 'withdrawn',
              });
              if (closed !== undefined) await this.tellClosed(tx, orgId, closed, 'withdrawn');
            });
          }
          continue;
        }
        for (const row of facts.overdue) {
          if (await this.expire(orgId, row.id)) expired += 1;
        }
        brands += 1;
        offered += await this.dispatch(orgId, null);
      } catch (error) {
        this.logger.error({ err: String(error), orgId }, 'review offer sweep failed');
      }
    }
    return { brands, expired, offered };
  }

  /** Offer one review to the right person, in the caller's transaction. True when offered. */
  async dispatchIn(tx: Tx, orgId: string, reviewId: string): Promise<boolean> {
    const settings = await this.orders.workflowSettings(tx, orgId);
    if (!settings.reviewsEnabled || !settings.reviewsAutoAssign) return false;
    const review = await repo.reviewById(tx, orgId, reviewId, { forUpdate: true });
    if (review?.status !== 'open' || review.assigned_to !== null || review.source === 'redo') {
      return false;
    }
    if ((await repo.liveOfferFor(tx, orgId, reviewId)) !== undefined) return false;
    for (const row of await repo.overdueOffersOf(tx, orgId, reviewId)) {
      const closed = await repo.closeOffer(tx, {
        orgId,
        offerId: row.id,
        status: 'expired',
        onlyIfOverdue: true,
      });
      if (closed !== undefined) await this.recordExpiry(tx, orgId, closed);
    }

    const now = await transactionNow(tx);
    const [members, loads, lastOffered, busy, declined, order] = await Promise.all([
      this.team.members(tx, orgId),
      repo.openLoads(tx, orgId),
      repo.lastOfferedAt(tx, orgId),
      repo.offeredUsers(tx, orgId),
      repo.declinedBy(tx, orgId, reviewId),
      this.orders.reviewOrderFacts(tx, orgId, review.order_id),
    ]);
    const excluded = new Set(declined);
    const candidates: AssignmentCandidate[] = members
      .filter((member) => member.roles.some((role) => REVIEW_ROLES.includes(role)))
      .map((member) => {
        const reading = presenceState(member.presence, now);
        return {
          userId: member.userId,
          presence: reading.state,
          paused: reading.paused,
          workTypes: member.workTypes,
          openLoad: loads.get(member.userId) ?? 0,
          maxLoad: settings.maxOpen,
          lastOfferedAt: lastOffered.get(member.userId) ?? null,
          hasLiveOffer: busy.has(member.userId),
        };
      });

    for (let attempt = 0; attempt < PICK_ATTEMPTS; attempt += 1) {
      // The order's own agent first, when they may take it now (D-1043).
      const owner = order?.assignedTo ?? null;
      const ownerPick =
        owner === null || excluded.has(owner)
          ? null
          : pickAssignee({
              kind: 'review',
              candidates: candidates.filter((candidate) => candidate.userId === owner),
              declinedBy: excluded,
            });
      const picked =
        ownerPick ?? pickAssignee({ kind: 'review', candidates, declinedBy: excluded });
      if (picked === null) return false;
      const offer = await repo.insertOffer(tx, {
        orgId,
        reviewId,
        userId: picked,
        seconds: settings.offerSeconds,
      });
      if (offer === undefined) {
        excluded.add(picked);
        continue;
      }
      await this.audit.record(tx, {
        orgId,
        actorUserId: REVIEW_OFFER_ACTOR,
        operation: 'create',
        action: 'outcome_review.offered',
        entityType: 'outcome_review',
        entityId: reviewId,
        after: { offer: offer.id, userId: picked, expiresAt: iso(offer.expires_at) },
      });
      await emit(
        tx,
        'outcome_review.offered',
        {
          offerId: offer.id,
          reviewId,
          orderId: review.order_id,
          orderNo: review.order_no,
          userId: picked,
          expiresAt: iso(offer.expires_at),
        },
        { orgId },
      );
      await enqueue(
        tx,
        COURIER_QUEUES.reviewOfferExpire,
        { offerId: offer.id },
        { orgId, ref: offer.id, startAfter: settings.offerSeconds + 1 },
      );
      return true;
    }
    return false;
  }

  private async recordExpiry(tx: Tx, orgId: string, closed: repo.ReviewOfferRow): Promise<void> {
    await this.audit.record(tx, {
      orgId,
      actorUserId: REVIEW_OFFER_ACTOR,
      operation: 'update',
      action: 'outcome_review.offer_expired',
      entityType: 'outcome_review',
      entityId: closed.review_id,
      before: { offer: closed.id, status: 'offered' },
      after: { offer: closed.id, status: 'expired', userId: closed.user_id },
    });
    await this.tellClosed(tx, orgId, closed, 'expired');
  }

  private async tellClosed(
    tx: Tx,
    orgId: string,
    offer: repo.ReviewOfferRow,
    outcome: 'declined' | 'expired' | 'withdrawn',
  ): Promise<void> {
    await emit(
      tx,
      'outcome_review.offer_closed',
      { offerId: offer.id, reviewId: offer.review_id, userId: offer.user_id, outcome },
      { orgId },
    );
  }
}

async function transactionNow(tx: Tx): Promise<Date> {
  const [row] = await tx.execute<{ now: Date | string }>(sql`select now() as now`);
  if (row === undefined) throw new Error('the database did not say what time it is');
  return new Date(row.now);
}
