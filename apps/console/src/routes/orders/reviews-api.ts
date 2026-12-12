import type { ReviewChoicesBody } from '@elysium/contracts';

import { api } from '../../api.js';
import type { OrderStatus } from './api.js';
import type { AppliedOffer, OfferRow } from './edit-api.js';
import { ackHeaders } from './owner-ack.js';
import type { CallOutcome } from './workflow-api.js';

/**
 * M58's courier outcome reviews (D-1037 to D-1045), typed to what `reviews.controller.ts` and
 * `review-offers.service.ts` return. Hand-written for the reason the rest of the orders client
 * gives. **Every amount is a decimal string of poisha.**
 *
 * Small on purpose: the work dock imports the offer calls from here, and the dock is loaded on
 * every screen.
 */

export type ReviewKind = 'partial' | 'return';
export type ReviewStatus = 'open' | 'done' | 'withdrawn';
export type ReviewOutcome = 'took_all' | 'took_some' | 'paid_return' | 'returned';
export type ReviewPriceSource = 'order' | 'regular' | 'flash' | 'typed';
/** Where a review came from: a courier's word, the backfill, or an org admin's redo. */
export type ReviewSource = 'courier' | 'backfill' | 'redo';

export interface ReviewSummary {
  readonly id: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly consignmentNo: string | null;
  readonly kind: ReviewKind;
  readonly status: ReviewStatus;
  readonly source: ReviewSource;
  readonly revision: number;
  readonly courier: {
    /** The parcel status the courier reported (`partial_delivered`, `cancelled`, …). */
    readonly status: string;
    /** The courier's own word for it. */
    readonly rawStatus: string;
    readonly collectedPoisha: string | null;
    readonly reportedAt: string | null;
    /** Set when the courier changed its word after the review was done (D-1044). */
    readonly changedAt: string | null;
  };
  readonly openedAt: string | null;
  readonly dueAt: string | null;
  readonly overdue: boolean;
  /** The return station is waiting on this review (D-1042). */
  readonly urgentAt: string | null;
  readonly assignedTo: string | null;
  readonly assignedAt: string | null;
  readonly calls: {
    readonly attempts: number;
    readonly lastOutcome: CallOutcome | null;
    readonly lastAt: string | null;
    readonly callBackAt: string | null;
  };
  readonly outcome: ReviewOutcome | null;
  readonly deliveryPaidPoisha: string | null;
  readonly totalPaidPoisha: string | null;
  readonly returnReason: string | null;
  readonly note: string | null;
  readonly statusBefore: OrderStatus | null;
  readonly statusAfter: OrderStatus | null;
  readonly doneBy: string | null;
  readonly doneAt: string | null;
  /** The station took back a piece this review called kept (D-1028). */
  readonly contradictedAt: string | null;
}

/** A row of the Reviews queue. */
export interface ReviewRow extends ReviewSummary {
  readonly buyer: string;
  readonly orderStatus: OrderStatus;
}

/** One order line, with the prices a review may choose for its kept pieces. */
export interface ReviewLine {
  readonly skuId: string;
  readonly skuCode: string;
  readonly barcode: string | null;
  readonly productName: string;
  readonly qty: number;
  readonly deliveredQty: number;
  readonly returnedQty: number;
  readonly orderPricePoisha: string;
  readonly lineDiscountPoisha: string;
  readonly regularPricePoisha: string;
  readonly flashPricePoisha: string | null;
  readonly flashTitle: string | null;
}

export interface RecordedLine {
  readonly skuId: string;
  readonly keptQty: number;
  readonly priceSource: ReviewPriceSource;
  readonly unitPricePoisha: string;
}

export interface ReviewCall {
  readonly id: string;
  readonly outcome: CallOutcome;
  readonly callBackAt: string | null;
  readonly note: string | null;
  readonly calledBy: string;
  readonly calledAt: string | null;
}

export interface ReviewDetail {
  readonly review: ReviewSummary;
  readonly order: {
    readonly id: string;
    readonly orderNo: string;
    readonly status: OrderStatus;
    readonly buyer: string;
    readonly phone: string;
    readonly codAmountPoisha: string;
    readonly deliveryChargePoisha: string;
    readonly advancePaidPoisha: string;
    readonly assignedTo: string | null;
  };
  readonly lines: readonly ReviewLine[];
  readonly recorded: readonly RecordedLine[];
  readonly calls: readonly ReviewCall[];
  /** Every review of the order, newest first. */
  readonly history: readonly ReviewSummary[];
  readonly courierOwesPoisha: string;
  readonly statementAmountPoisha: string | null;
  /** Open, and held by the caller or by nobody. */
  readonly canAct: boolean;
}

/** What the screen sends: the outcome, each line's kept pieces and price, the charge paid. */
export type ReviewChoices = ReviewChoicesBody;

export interface ReviewTotals {
  readonly keptUnits: number;
  readonly orderedUnits: number;
  readonly bookedNetPoisha: string;
  readonly pricedPoisha: string;
  readonly offerDiscountPoisha: string;
  readonly typedDiscountPoisha: string;
  readonly goodsPoisha: string;
  readonly deliveryPaidPoisha: string;
  readonly advanceAppliedPoisha: string;
  readonly totalPaidPoisha: string;
  readonly goodsDifferencePoisha: string;
}

export interface ReviewPlanView {
  readonly path: 'first' | 'correction';
  readonly toStatus: OrderStatus;
  readonly booking: 'delivery' | 'paid_return' | 'none';
}

export interface ReviewQuote {
  readonly offers: readonly OfferRow[];
  readonly applied: readonly AppliedOffer[];
  readonly totals: ReviewTotals;
  readonly plan: ReviewPlanView;
}

/** A review offered to the caller, for the work dock's card. */
export interface ReviewOfferCard {
  readonly id: string;
  readonly reviewId: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly kind: ReviewKind;
  readonly courierCollectedPoisha: string | null;
  readonly offeredAt: string;
  readonly expiresAt: string;
}

export const REVIEWS_KEY = ['orders', 'reviews'] as const;

// --- the queue and a review ---------------------------------------------------------

export const listReviews = (input: {
  readonly status: ReviewStatus;
  readonly who: 'mine' | 'waiting' | 'all';
  readonly page: number;
  readonly pageSize: number;
}) => {
  const search = new URLSearchParams({
    status: input.status,
    who: input.who,
    page: String(input.page),
    pageSize: String(input.pageSize),
  });
  return api.get<{ items: ReviewRow[]; total: number; page: number; pageSize: number }>(
    `/v1/courier/reviews?${search.toString()}`,
  );
};

export const getReview = (id: string) =>
  api.get<ReviewDetail>(`/v1/courier/reviews/${encodeURIComponent(id)}`);

export const quoteReview = (id: string, body: ReviewChoices) =>
  api.post<ReviewQuote>(`/v1/courier/reviews/${encodeURIComponent(id)}/quote`, body);

export const saveReview = (id: string, body: ReviewChoices, ack?: boolean) =>
  api.post<ReviewDetail>(
    `/v1/courier/reviews/${encodeURIComponent(id)}/save`,
    body,
    ackHeaders(ack),
  );

export const claimReview = (id: string) =>
  api.post<{ claimed: boolean }>(`/v1/courier/reviews/${encodeURIComponent(id)}/claim`);

export const releaseReview = (id: string) =>
  api.post<{ assignedTo: null }>(`/v1/courier/reviews/${encodeURIComponent(id)}/release`);

/** A supervisor hands a review to someone, or back to the queue with null. */
export const assignReview = (id: string, userId: string | null) =>
  api.post<{ assignedTo: string | null }>(`/v1/courier/reviews/${encodeURIComponent(id)}/assign`, {
    userId,
  });

export const logReviewCall = (
  id: string,
  input: { outcome: CallOutcome; callBackAt?: string; note?: string },
  ack?: boolean,
) =>
  api.post<{ id: string; calledAt: string }>(
    `/v1/courier/reviews/${encodeURIComponent(id)}/calls`,
    input,
    ackHeaders(ack),
  );

// --- an order's reviews -------------------------------------------------------------

export const reviewsOfOrder = (orderId: string) =>
  api.get<{ items: ReviewSummary[] }>(`/v1/courier/orders/${encodeURIComponent(orderId)}/reviews`);

/** An org admin redoes the order's done review: a new revision, theirs (D-1041). */
export const redoReview = (orderId: string) =>
  api.post<{ reviewId: string }>(`/v1/courier/orders/${encodeURIComponent(orderId)}/reviews/redo`);

/** D-1045: a review for every parcel already reported partly delivered or coming back. */
export const backfillReviews = () =>
  api.post<{ opened: number; skipped: number }>('/v1/courier/reviews/backfill');

// --- offers -------------------------------------------------------------------------

export const myReviewOffers = () =>
  api.get<{ items: ReviewOfferCard[] }>('/v1/courier/reviews/offers/mine');
export const acceptReviewOffer = (offerId: string) =>
  api.post<{ accepted: boolean; reviewId: string }>(
    `/v1/courier/reviews/offers/${encodeURIComponent(offerId)}/accept`,
  );
export const declineReviewOffer = (offerId: string) =>
  api.post<unknown>(`/v1/courier/reviews/offers/${encodeURIComponent(offerId)}/decline`);
