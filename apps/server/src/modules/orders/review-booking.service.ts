import { Inject, Injectable } from '@nestjs/common';
import type { Tx } from '@elysium/db';
import {
  allocate,
  assertReviewOutcome,
  isReturnReasonCode,
  mulQty,
  poisha,
  reviewDifferenceReason,
  reviewPlan,
  sub,
  type OrderStatus,
  type ReviewInput,
  type ReviewKind,
  type ReviewLineChoice,
  type ReviewOutcome,
  type ReviewPlan,
  type ReviewTotals,
} from '@elysium/domain';
import { planFlashLines } from '@elysium/domain/promo';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { emit } from '../../platform/events/outbox.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { CATALOG_API, type CatalogApi } from '../catalog/catalog.api.js';
import { LEDGER_API, type LedgerApi } from '../ledger/ledger.api.js';
import { OrdersError } from './orders.errors.js';
import * as repo from './orders.repository.js';
import * as takebacks from './takebacks.repository.js';
import {
  assertAllChosenApply,
  assertMayApplyOffers,
  toAppliedView,
  toOfferView,
} from './orders.service.js';
import { PROMO_PORT, type PromoPort } from './ports/promo.port.js';
import { orderLevelDiscount } from './revenue.js';
import { TransitionsService } from './transitions.service.js';

/**
 * The orders half of M58's courier outcome review (D-1037 to D-1045): what the review screen
 * prices, and what saving a review books.
 *
 * The review itself (who holds it, the calls, the courier's word) belongs to the courier module;
 * the order, its lines, its offers and its journals belong here, so the courier module asks this
 * through the orders API (invariant 12). All arithmetic is the domain's (`reviewPlan`).
 */

export interface ReviewChoicesInput {
  readonly orderId: string;
  readonly kind: ReviewKind;
  readonly outcome: ReviewOutcome;
  readonly choices: readonly ReviewLineChoice[];
  readonly discountIds: readonly string[];
  readonly typedDiscountPoisha: bigint;
  readonly deliveryPaidPoisha: bigint;
  readonly returnReason: string | null;
  readonly note: string | null;
  readonly previousOutcome: ReviewOutcome | null;
}

export interface ReviewPriceOption {
  readonly skuId: string;
  readonly skuCode: string;
  readonly barcode: string | null;
  readonly productName: string;
  readonly qty: number;
  readonly deliveredQty: number;
  readonly returnedQty: number;
  readonly orderPricePoisha: string;
  readonly lineDiscountPoisha: string;
  /** The catalogue's selling price now. */
  readonly regularPricePoisha: string;
  /** A running flash sale's price, when one covers this SKU now. */
  readonly flashPricePoisha: string | null;
  readonly flashTitle: string | null;
}

export interface ReviewTotalsView {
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

export interface AppliedReview {
  readonly path: ReviewPlan['path'];
  readonly from: OrderStatus;
  readonly to: OrderStatus;
  readonly booking: ReviewPlan['booking'];
  readonly journalId: string | null;
  readonly effectiveAt: Date;
  readonly totals: ReviewTotals;
  readonly offerNames: readonly string[];
}

export function totalsView(totals: ReviewTotals): ReviewTotalsView {
  return {
    keptUnits: totals.keptUnits,
    orderedUnits: totals.orderedUnits,
    bookedNetPoisha: totals.bookedNetPoisha.toString(),
    pricedPoisha: totals.pricedPoisha.toString(),
    offerDiscountPoisha: totals.offerDiscountPoisha.toString(),
    typedDiscountPoisha: totals.typedDiscountPoisha.toString(),
    goodsPoisha: totals.goodsPoisha.toString(),
    deliveryPaidPoisha: totals.deliveryPaidPoisha.toString(),
    advanceAppliedPoisha: totals.advanceAppliedPoisha.toString(),
    totalPaidPoisha: totals.totalPaidPoisha.toString(),
    goodsDifferencePoisha: totals.goodsDifferencePoisha.toString(),
  };
}

@Injectable()
export class ReviewBookingService {
  constructor(
    private readonly transitions: TransitionsService,
    @Inject(PROMO_PORT) private readonly promo: PromoPort,
    @Inject(CATALOG_API) private readonly catalog: CatalogApi,
    @Inject(LEDGER_API) private readonly ledger: LedgerApi,
    private readonly audit: AuditService,
  ) {}

  /** Each line with the prices a review may choose for it: the order's, the regular, a flash. */
  async priceOptions(tx: Tx, orgId: string, orderId: string): Promise<ReviewPriceOption[]> {
    const lines = await repo.orderLines(tx, orgId, orderId);
    if (lines.length === 0) return [];
    const ids = lines.map((line) => line.sku_id);
    const [skus, flash] = await Promise.all([
      this.catalog.stickerData(tx, orgId, ids),
      this.promo.liveFlashOffers(tx, orgId, ids, new Date()),
    ]);
    const skuById = new Map(skus.map((sku) => [sku.skuId, sku]));
    const plans =
      flash.length === 0
        ? []
        : planFlashLines(
            lines.map((line) => ({
              skuId: line.sku_id,
              qty: 1,
              shelfPricePoisha: poisha(
                BigInt(skuById.get(line.sku_id)?.pricePoisha ?? line.unit_price_poisha),
              ),
            })),
            flash,
            new Date(),
          );
    return lines.map((line, index) => {
      const plan = plans[index];
      const offer = plan?.offer ?? plan?.best?.offer ?? null;
      return {
        skuId: line.sku_id,
        skuCode: line.sku_code,
        barcode: skuById.get(line.sku_id)?.barcode ?? null,
        productName: line.product_name,
        qty: line.qty,
        deliveredQty: line.delivered_qty,
        returnedQty: line.returned_qty,
        orderPricePoisha: line.unit_price_poisha,
        lineDiscountPoisha: line.discount_poisha,
        regularPricePoisha: skuById.get(line.sku_id)?.pricePoisha ?? line.unit_price_poisha,
        flashPricePoisha: offer === null ? null : offer.salePricePoisha.toString(),
        flashTitle: offer === null ? null : (offer.title ?? null),
      };
    });
  }

  /**
   * The review's figures as they stand: the offers the kept pieces qualify for, the chosen ones'
   * discount, and the domain's totals and plan. Reads only.
   */
  async quote(tx: Tx, context: ActiveContext, input: ReviewChoicesInput, showCodes: boolean) {
    const order = await repo.orderById(tx, context.orgId, input.orderId);
    if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
    const priced = await this.price(tx, context, order, input);
    return {
      offers: priced.offers.map((offer) => toOfferView(offer, showCodes)),
      applied: priced.applied.map((entry) => toAppliedView(entry, showCodes)),
      totals: totalsView(priced.plan.totals),
      plan: {
        path: priced.plan.path,
        toStatus: priced.plan.toStatus,
        booking: priced.plan.booking,
      },
    };
  }

  /**
   * Save a review's outcome on the order (D-1041): the first booking of a shipped order through
   * §9's own rows, or a correction of a booked one. Locks the order; the caller holds the review.
   */
  async apply(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    input: ReviewChoicesInput & {
      readonly revision: number;
      /** The courier's report, for dating a first booking; a correction is dated now. */
      readonly reportedAt: Date;
      /** The parcel's courier: the party a correction books the receivable against (N2). */
      readonly courierId?: string;
    },
  ): Promise<AppliedReview> {
    const order = await repo.orderForUpdate(tx, context.orgId, input.orderId);
    if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
    // M59 (D-1054): a customer return booked on top of the delivery; a review would undo it.
    if (await takebacks.hasLiveTakeback(tx, context.orgId, order.id)) {
      throw new OrdersError(
        'ORDER_TRANSITION_INVALID',
        'The buyer has returned pieces of this order after delivery, so its delivery is not corrected by a review. Ask accounts to look at it.',
      );
    }
    const priced = await this.price(tx, context, order, input);
    assertAllChosenApply(input.discountIds, { applied: priced.applied });
    const plan = priced.plan;
    const from = order.status as OrderStatus;
    const offerNames = priced.applied.map((entry) => entry.title);
    const differenceReason = reviewDifferenceReason({
      orderNo: order.order_no,
      offerNames,
      repricedSkus: priced.repriced,
      typedDiscountPoisha: plan.totals.typedDiscountPoisha,
    });
    const reason = `Outcome review: ${input.outcome.replace('_', ' ')}${
      input.note === null || input.note.trim() === '' ? '' : ` (${input.note.trim()})`
    }`.slice(0, 500);
    const returnReason = isReturnReasonCode(input.returnReason) ? input.returnReason : null;
    const publish = (at: Date) =>
      emit(
        tx,
        'order.delivery_reviewed',
        {
          id: order.id,
          orderNo: order.order_no,
          status: plan.toStatus,
          previousStatus: from,
          at: at.toISOString(),
          revision: input.revision,
          goodsPoisha: plan.totals.goodsPoisha.toString(),
          deliveredAt:
            order.delivered_at !== null
              ? new Date(order.delivered_at).toISOString()
              : plan.booking === 'delivery'
                ? at.toISOString()
                : null,
        },
        { orgId: context.orgId },
      );

    if (plan.path === 'first') {
      const at =
        plan.booking !== 'none' &&
        (await this.ledger.isPeriodClosed(tx, context.orgId, input.reportedAt))
          ? new Date()
          : input.reportedAt;
      const trigger = plan.trigger;
      if (trigger === null) {
        // The courier already started the return. The review supplies the first booking.
        const journalId =
          plan.booking === 'paid_return'
            ? await this.transitions.postPaidReturn(tx, context, order, {
                occurredAt: at,
                paidReturn: { amountPoisha: plan.totals.deliveryPaidPoisha.toString() },
              })
            : null;
        await publish(at);
        return {
          path: plan.path,
          from,
          to: plan.toStatus,
          booking: plan.booking,
          journalId,
          effectiveAt: at,
          totals: plan.totals,
          offerNames,
        };
      }
      const delivers = plan.booking === 'delivery';
      const moved = await this.transitions.move(tx, context, request, order, trigger, {
        reason,
        returnReason,
        occurredAt: at,
        reviewed: true,
        ...(delivers
          ? {
              deliver: {
                collectedPoisha: plan.totals.totalPaidPoisha.toString(),
                differenceReason,
                deliveryChargePoisha: plan.totals.deliveryPaidPoisha.toString(),
                advanceAppliedPoisha: plan.totals.advanceAppliedPoisha,
                lines: plan.kept.map((line) => ({ skuId: line.skuId, deliveredQty: line.keptQty })),
                occurredAt: at,
              },
            }
          : {}),
        ...(trigger === 'start_paid_return'
          ? { paidReturn: { amountPoisha: plan.totals.deliveryPaidPoisha.toString() } }
          : {}),
      });
      await publish(at);
      return {
        path: plan.path,
        from,
        to: moved.result.to,
        booking: plan.booking,
        journalId: moved.journalId,
        effectiveAt: at,
        totals: plan.totals,
        offerNames,
      };
    }

    // A correction (D-1041): dated today, by a review row or in place.
    const at = new Date();
    const review = {
      revision: input.revision,
      courierId: input.courierId ?? null,
      previousOutcome: input.previousOutcome,
      outcome: input.outcome,
      kept: plan.kept,
      totals: plan.totals,
      booking: plan.booking,
      differenceReason,
      reason,
    };
    if (plan.trigger !== null) {
      const moved = await this.transitions.move(tx, context, request, order, plan.trigger, {
        reason,
        returnReason,
        occurredAt: at,
        reviewed: true,
        review,
      });
      await publish(at);
      return {
        path: plan.path,
        from,
        to: moved.result.to,
        booking: plan.booking,
        journalId: moved.journalId,
        effectiveAt: at,
        totals: plan.totals,
        offerNames,
      };
    }
    const journalId = await this.transitions.correctDelivery(
      tx,
      context,
      order,
      review,
      plan.toStatus,
      at,
    );
    await publish(at);
    await this.audit.record(tx, {
      orgId: context.orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'order.delivery_reviewed',
      entityType: 'order',
      entityId: order.id,
      before: { status: from },
      after: {
        status: from,
        outcome: input.outcome,
        totalPaidPoisha: plan.totals.totalPaidPoisha.toString(),
        revision: input.revision,
      },
      request,
    });
    return {
      path: plan.path,
      from,
      to: from,
      booking: plan.booking,
      journalId,
      effectiveAt: at,
      totals: plan.totals,
      offerNames,
    };
  }

  /** The domain's plan, with the chosen offers priced by the engine on the kept pieces. */
  private async price(
    tx: Tx,
    context: ActiveContext,
    order: repo.OrderRow,
    input: ReviewChoicesInput,
  ) {
    // Choosing an offer is the editor's grant (read LandingPage), here as on the desk (W1).
    if (input.discountIds.length > 0) assertMayApplyOffers(context);
    // A return reason is one of the fixed list (D-234), never free text (ledger audit N4).
    if (input.returnReason !== null && !isReturnReasonCode(input.returnReason)) {
      throw new OrdersError(
        'ORDER_RETURN_REASON_REQUIRED',
        'Choose a return reason from the list.',
      );
    }
    // An order holding an advance is not re-priced by a review yet (ledger audit W2): its delivery
    // applies the advance by §7's rule. Its partials book on the courier's word; a review of it may
    // record only a return. A follow-up gives advance orders a review of their own.
    if (
      BigInt(order.advance_paid_poisha) > 0n &&
      input.choices.some((choice) => choice.keptQty > 0)
    ) {
      throw new OrdersError(
        'ORDER_TRANSITION_INVALID',
        'This order holds an advance, so a review cannot record kept pieces on it yet. Ask accounts to book it.',
      );
    }
    const lines = await repo.orderLines(tx, context.orgId, order.id);
    const lineOf = new Map(lines.map((line) => [line.sku_id, line]));
    const repriced: string[] = [];
    for (const choice of input.choices) {
      const line = lineOf.get(choice.skuId);
      if (line === undefined) {
        throw new OrdersError('ORDER_LINES_INVALID', 'One of those items is not on this order.');
      }
      // `order` keeps the line's own price and discount; anything else is the person's price
      // (D-1033), recorded with where it came from.
      if (
        choice.priceSource === 'order' &&
        BigInt(choice.unitPricePoisha) !== BigInt(line.unit_price_poisha)
      ) {
        throw new OrdersError(
          'ORDER_LINES_INVALID',
          `${line.sku_code}'s order price is not the price given; choose another price source.`,
        );
      }
      if (choice.priceSource !== 'order' && choice.keptQty > 0) repriced.push(line.sku_code);
    }
    const base: ReviewInput = {
      kind: input.kind,
      orderStatus: order.status as OrderStatus,
      unbookedReturn:
        order.status === 'return_in_transit' &&
        order.delivered_at === null &&
        BigInt(order.return_charge_paid_poisha) === 0n &&
        input.previousOutcome === null,
      outcome: input.outcome,
      lines: lines.map((line) => ({
        skuId: line.sku_id,
        qty: line.qty,
        unitPricePoisha: poisha(BigInt(line.unit_price_poisha)),
        lineDiscountPoisha: poisha(BigInt(line.discount_poisha)),
        deliveredQty: line.delivered_qty,
        returnedQty: line.returned_qty,
      })),
      choices: input.choices,
      orderDiscountPoisha: poisha(orderLevelDiscount(order, lines)),
      deliveryChargePoisha: poisha(BigInt(order.delivery_charge_poisha)),
      deliveryPaidPoisha: poisha(input.deliveryPaidPoisha),
      offerDiscountPoisha: poisha(0n),
      typedDiscountPoisha: poisha(input.typedDiscountPoisha),
      advancePaidPoisha: poisha(BigInt(order.advance_paid_poisha)),
      returnReason: input.returnReason,
      note: input.note,
    };
    assertReviewOutcome(base);
    if (!input.choices.some((choice) => choice.keptQty > 0)) {
      return { plan: reviewPlan(base), offers: [], applied: [], repriced };
    }
    const basket = {
      channel: order.channel,
      customerId: order.customer_id,
      excludeOrderId: order.id,
      now: new Date(),
      lines: input.choices.flatMap((choice) => {
        if (choice.keptQty === 0) return [];
        const line = lineOf.get(choice.skuId);
        if (line === undefined) return [];
        const gross = mulQty(poisha(BigInt(choice.unitPricePoisha)), choice.keptQty);
        const [lineDiscount = poisha(0n)] =
          choice.priceSource === 'order'
            ? allocate(poisha(BigInt(line.discount_poisha)), [
                choice.keptQty,
                line.qty - choice.keptQty,
              ])
            : [];
        const net = sub(gross, lineDiscount);
        return [{ skuId: choice.skuId, qty: choice.keptQty, netPoisha: net.toString() }];
      }),
      // Offers are priced after the person's own discount, as on the desk.
      orderDiscountPoisha: input.typedDiscountPoisha.toString(),
      deliveryChargePoisha: input.deliveryPaidPoisha.toString(),
    };
    const [offers, chosen] = await Promise.all([
      this.promo.offersForOrder(tx, context.orgId, basket),
      this.promo.quoteChosen(tx, context.orgId, { ...basket, discountIds: input.discountIds }),
    ]);
    const plan = reviewPlan({
      ...base,
      offerDiscountPoisha: poisha(BigInt(chosen.discountPoisha)),
    });
    return { plan, offers, applied: chosen.applied, repriced };
  }
}
