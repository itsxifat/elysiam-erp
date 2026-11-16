import type { Tx } from '@elysium/db';
import type { Poisha } from '@elysium/domain';
import type { FlashOffer } from '@elysium/domain/promo';

import type { ActiveContext } from '../../../platform/http/context.js';
import type {
  AppliedDiscountView,
  AppliedOnOrder,
  DiscountQuote,
  FlashClaimLine,
  OfferView,
  OffersInput,
} from '../../promo/promo.api.js';

/**
 * What the order desk needs from promo codes (M16; invariant 12).
 *
 * Declared here, in the consumer: this module states exactly
 * what it asks for, and `orders.module.ts` binds it to `PROMO_API` with `useExisting`.
 * Nothing here knows how a code is stored or priced.
 *
 * **The order never carries a client's discount.** A caller sends a code *word* on order
 * create. The server prices it against the lines it has itself priced, folds the result
 * into the order's discount, writes the order, and redeems — all in one transaction, so
 * a code that ran out between pricing and redeeming rolls the order back rather than
 * leaving it with a discount it was never entitled to. The `promoCodeId` that order
 * create used to accept from the client is gone (D-204).
 */

/** A code priced for one order and not yet spent; handed back unchanged to redeem it. */
export interface PricedPromo {
  readonly codeId: string;
  readonly customerId: string | null;
  readonly discountPoisha: Poisha;
  readonly deliveryDiscountPoisha: Poisha;
}

export interface PromoPort {
  /** What the code is worth for these lines. Claims nothing; throws when it does not apply. */
  priceForOrder(
    tx: Tx,
    context: ActiveContext,
    input: {
      readonly code: string;
      readonly customerId: string | null;
      readonly channel: string;
      /** Each line's net after its own typed discount, and its units (M35a). */
      readonly lines: readonly {
        readonly skuId: string;
        readonly netPoisha: string;
        readonly qty?: number;
      }[];
      /** The agent's typed order discount, spread over the lines first (`promoBasis`, W3). */
      readonly orderDiscountPoisha?: string;
      readonly deliveryChargePoisha: string;
    },
  ): Promise<PricedPromo>;

  /** Take the use and record it against the order just written, same transaction. */
  redeemForOrder(
    tx: Tx,
    context: ActiveContext,
    priced: PricedPromo,
    orderId: string,
  ): Promise<{ readonly redemptionId: string }>;

  /** Give the use back when the order is cancelled before it ships. Once, however often. */
  releaseForOrder(tx: Tx, orgId: string, orderId: string): Promise<boolean>;

  /**
   * Give the order's flash-sale units back (M35a, D-542): all of them on a cancel, or each
   * line's undelivered units when a return is received. Once, however often; nothing to do
   * for an order that claimed none.
   */
  releaseFlashUnits(
    tx: Tx,
    orgId: string,
    orderId: string,
    returned?: readonly { readonly orderLineId: string; readonly qty: number }[],
  ): Promise<number>;

  /**
   * The switched-on flash offers on these SKUs that have not ended (D-542), for the desk's and
   * the editor's flash prices (D-1036). Which one prices a line is `planFlashLines`.
   */
  liveFlashOffers(
    tx: Tx,
    orgId: string,
    skuIds: readonly string[],
    now: Date,
  ): Promise<readonly FlashOffer[]>;

  /**
   * Take the flash units the order's lines were priced with, all or nothing, after the lines
   * exist (D-542). Refuses with `FLASH_SALE_UNAVAILABLE` when the units ran out since.
   */
  claimFlashUnits(
    tx: Tx,
    orgId: string,
    input: { readonly orderId: string; readonly lines: readonly FlashClaimLine[] },
  ): Promise<{ readonly claimIds: readonly string[] }>;

  /** Discounts applied and flash claims held on this order (M35a): an edit keeps its price. */
  holdsOnOrder(
    tx: Tx,
    orgId: string,
    orderId: string,
  ): Promise<{ readonly appliedDiscounts: number; readonly flashClaims: number }>;

  /**
   * A personal single-use code for a buyer's occasion (M16 check 2), in the caller's
   * transaction — the CRM's greeting, its code and the record that it went out commit
   * together.
   */
  issueOccasionCode(
    tx: Tx,
    orgId: string,
    input: {
      readonly customerId: string;
      readonly occasion: 'birthday' | 'anniversary';
      readonly kind: 'percent' | 'flat';
      readonly valueBps: number;
      readonly valuePoisha: bigint;
      readonly validFrom: string;
      readonly validTo: string;
      readonly actorUserId: string;
    },
  ): Promise<{ readonly codeId: string; readonly code: string }>;

  /**
   * M48 (D-885): a merged buyer's personal codes become the kept record's, in the caller's
   * transaction. Redemptions are history and stay where they were recorded. The codes moved.
   */
  moveCustomerCodes(
    tx: Tx,
    orgId: string,
    fromCustomerId: string,
    toCustomerId: string,
  ): Promise<number>;

  /**
   * M50 (D-921): every live offer for this buyer, each with what it gives the edited basket or
   * why it does not. The order's own uses are left out of the counts.
   */
  offersForOrder(tx: Tx, orgId: string, input: OffersInput): Promise<readonly OfferView[]>;

  /** M50: what the chosen offers give the basket. Claims nothing. */
  quoteChosen(
    tx: Tx,
    orgId: string,
    input: OffersInput & { readonly discountIds: readonly string[] },
  ): Promise<DiscountQuote>;

  /** M50: take a use of every discount a quote applied, against this order, in its transaction. */
  redeem(
    tx: Tx,
    orgId: string,
    input: {
      readonly orderId: string;
      readonly customerId: string | null;
      readonly applied: readonly AppliedDiscountView[];
    },
  ): Promise<{ readonly redemptionIds: readonly string[] }>;

  /** M50: the discounts applied to an order now. */
  appliedOnOrder(tx: Tx, orgId: string, orderId: string): Promise<readonly AppliedOnOrder[]>;

  /** M50: lock the order's discounts and the chosen ones, in id order, before re-pricing. */
  lockForReprice(
    tx: Tx,
    orgId: string,
    orderId: string,
    chosenIds: readonly string[],
  ): Promise<void>;
}

export const PROMO_PORT = Symbol('OrdersPromoPort');
