import type { Tx } from '@elysium/db';
import type { OrderStatus, OrderTrigger, Poisha, ReturnReasonCode } from '@elysium/domain';

import type { AuditableRequest } from '../../../platform/audit/audit.interceptor.js';
import type { ActiveContext } from '../../../platform/http/context.js';
import type {
  OrdersApi,
  ReviewOrderFacts,
  ReviewPriceOption,
  WorkflowSettings,
} from '../../orders/orders.api.js';

/**
 * What this module needs from `modules/orders` (invariant 12).
 *
 * Declared here, in the *consumer*, rather than imported from the orders module, and the
 * reason is more than session mechanics. Invariant 7 says an order's status changes only
 * through the domain state machine, and the orders module is the only thing that runs it
 * — so the courier module must not move an order, must not reserve or release stock, and
 * must not post an order's revenue or return journal. Every one of those is an *effect*
 * of a transition, performed by `TransitionsService`, and this port is the whole of what
 * the courier module is allowed to ask for.
 *
 * The three methods are therefore three questions and one instruction:
 *
 * - "what do I send the courier for this order" (`bookingSnapshot`)
 * - "where is this order now" (`statusOf`)
 * - "what came back, and what did it cost when it went out" (`returnableLines`)
 * - "the courier says this happened; apply §9's trigger for it" (`applyTrigger`)
 *
 * Everything that moves — stock, journals, the status column, the audit row, the
 * `order.status_changed` event — happens inside `applyTrigger`, in the caller's
 * transaction, in the orders module. This module records what the courier said and
 * nothing else.
 *
 * ## The cost that must not come back through here
 *
 * `returnableLines` carries `dispatchUnitCostPoisha`, which is purchase cost (invariant
 * 5). It is on the port because §8 requires a return to re-enter stock at exactly the
 * cost its dispatch movement recorded, and only the orders module knows that figure. It
 * must never reach a response: nothing in this module puts it in one, and the field name
 * belongs in `COST_FIELDS` so `serializeFor` would strip it if anything ever did. The
 * INTEGRATION notes ask for that entry.
 */

/** Everything a courier needs about an order, and nothing more. */
export interface OrderBookingSnapshot {
  readonly orderId: string;
  readonly orderNo: string;
  readonly status: OrderStatus;
  readonly branchId: string | null;
  readonly locationId: string | null;
  /** The courier the desk or the zone chose. Null when nobody has. */
  readonly courierId: string | null;
  readonly codAmountPoisha: Poisha;
  readonly deliveryChargePoisha: Poisha;
  /** The address as it was snapshotted on the order, with the divisions resolved to names. */
  readonly recipientName: string;
  readonly recipientPhoneE164: string;
  readonly district: string;
  readonly thana: string;
  readonly area: string | null;
  readonly addressLine: string;
  /** For the courier's parcel description. Never an item's cost. */
  readonly itemSummary: string | null;
  readonly notes: string | null;
  /** Σ qty × weight in grams (M39b, D-645); null for the courier's default. */
  readonly weightGrams: number | null;
  /** M59 (D-1056): the order this one exchanges, by number; null for an ordinary order. */
  readonly exchangeOfOrderNo: string | null;
  /**
   * M59 (D-1053): an exchange order the brand books by hand in the courier's own panel, marked
   * Exchange (Steadfast's API has none): never sent through the API, its consignment ID entered.
   */
  readonly exchangeByHand: boolean;
}

/** One line of a parcel coming back, with what it was worth when it left. */
export interface ReturnableLine {
  readonly skuId: string;
  readonly skuCode: string;
  /** Still with the courier: dispatched less delivered and returned. What should come back. */
  readonly outstandingQty: number;
  /**
   * The most that may come back (D-1028): the outstanding pieces, and on a partly delivered order
   * also the pieces counted as kept, since a courier's partial names no pieces.
   */
  readonly returnableQty: number;
  /** §8: the cost the dispatch movement recorded. Cost — see the note above. */
  readonly dispatchUnitCostPoisha: Poisha;
}

/** What a courier status says happened, in the shape §9's triggers need. */
export interface CourierTriggerInput {
  readonly orderId: string;
  readonly trigger: OrderTrigger;
  readonly occurredAt: Date;
  /** Required by the transitions §9 marks as needing one. */
  readonly reason?: string | null;
  /** What the courier reported collecting, for the delivery journal. */
  readonly collectedPoisha?: Poisha | undefined;
  /**
   * Why the collection differs from the COD, for a delivery a person records (§7: the
   * difference goes to Sales discounts "with a reason", on the journal line's memo).
   */
  readonly differenceReason?: string | undefined;
  /** Set for a partial delivery: what actually arrived, per SKU. */
  readonly deliveredLines?: readonly { readonly skuId: string; readonly deliveredQty: number }[];
  /** Set on `receive_return`: why the parcel came back, from the fixed list (M17, D-234). */
  readonly returnReason?: ReturnReasonCode | undefined;
  /** Set on `receive_return`: where sellable and damaged units go, and what came back. */
  readonly returnReceipt?: {
    readonly locationId: string;
    readonly damagedLocationId: string | null;
    readonly lines: readonly {
      readonly skuId: string;
      readonly sellableQty: number;
      readonly damagedQty: number;
    }[];
  };
}

export interface AppliedTrigger {
  readonly from: OrderStatus;
  readonly to: OrderStatus;
  /** The Asia/Dhaka business date the transition posted on (invariant 8). */
  readonly businessDate: string;
  /** The journal the transition posted, when it posted one. */
  readonly journalId: string | null;
}

/**
 * The few order facts M15 needs beyond the booking snapshot (M15).
 *
 * A structural subset of `OrdersApi.summary`'s `OrderSummary`, declared here so this module
 * states exactly what it reads: the zone, for the selection rules and the performance
 * report; the buyer's phone, for the public tracking page's last-four check; the status, for
 * the stage a customer is shown. Nothing about money beyond the COD, and no cost.
 */
export interface OrderFacts {
  readonly orderNo: string;
  readonly status: OrderStatus;
  readonly branchId: string | null;
  readonly courierId: string | null;
  readonly deliveryZoneId: string | null;
  /** E.164. Compared on its last four digits and never returned by this module. */
  readonly customerPhoneE164: string;
  /** Decimal string, as `OrderSummary` carries it. */
  readonly codAmountPoisha: string;
}

/** A courier party, named. M10 owns the row; this module owns the account beside it. */
export interface CourierParty {
  readonly id: string;
  /** `steadfast`, `pathao`, `redx`, `own_rider`. Resolves the adapter. */
  readonly code: string;
  readonly name: string;
}

export interface OrdersPort {
  /**
   * Null when the order is not this org's.
   *
   * `forUpdate` locks the order for the caller's transaction (M17, D-231): the booking that
   * copies the COD onto a consignment must serialise with an advance verification that
   * lowers it, or the parcel goes out carrying the figure from before the advance.
   */
  bookingSnapshot(
    tx: Tx,
    orgId: string,
    orderId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<OrderBookingSnapshot | null>;

  /**
   * The courier an order would be booked with (D-952): its own, else the brand's default by §9's
   * rule. A read; null when there is none.
   */
  defaultCourierFor(tx: Tx, orgId: string, orderId: string): Promise<string | null>;

  /**
   * Give an order that names no courier the brand's default, audited, before its parcel is booked
   * (D-952). The order's courier afterwards; null when the brand has no default courier.
   */
  giveDefaultCourier(
    tx: Tx,
    actor: { readonly orgId: string; readonly userId: string; readonly requestId?: string | null },
    orderId: string,
  ): Promise<string | null>;

  /**
   * The words for the courier ids this module stores (invariant 12).
   *
   * Every consignment, account, label and settlement row carries a `courier_id`, and
   * a person reading one needs the courier's name beside it. `sales.couriers` is
   * M10's table, so this module asks for the names instead of joining them: eight
   * queries here used to reach across that boundary, which is the coupling that
   * stops M10 ever changing the shape of its own table.
   *
   * Ids this org does not have come back absent rather than as an error.
   */
  courierParties(tx: Tx, orgId: string, ids: readonly string[]): Promise<readonly CourierParty[]>;

  /**
   * The party for a courier being connected (D-913): found by its code, made when the brand
   * has none, switched back on when it was off. In the caller's transaction.
   */
  ensureCourierParty(
    tx: Tx,
    orgId: string,
    party: { readonly code: string; readonly name: string },
  ): Promise<CourierParty & { readonly created: boolean }>;

  /**
   * The brand's default courier (§9, D-913, D-952): the one every active delivery zone names,
   * which is what each new order is given; when no active zone names one, the brand's chosen
   * default, else its only courier. Null when the zones disagree or nothing names one.
   */
  defaultCourierId(tx: Tx, orgId: string): Promise<string | null>;

  /**
   * The zones' defaults summed up (D-913, D-952): the brand's default courier as
   * `defaultCourierId` answers it, whether the active zones name different ones, and how many
   * zones are active.
   */
  defaultCourierState(
    tx: Tx,
    orgId: string,
  ): Promise<{
    readonly courierId: string | null;
    readonly mixed: boolean;
    readonly activeZones: number;
  }>;

  /**
   * Every delivery zone's default courier becomes this one (D-913), the zones locked first, and
   * so does the brand's own default (D-952); the zones' defaults and the brand's before.
   */
  setDefaultCourier(
    tx: Tx,
    orgId: string,
    courierId: string,
  ): Promise<{
    readonly before: readonly {
      readonly zoneCode: string;
      readonly courierId: string | null;
      readonly isActive: boolean;
    }[];
    readonly brandDefaultBefore: string | null;
  }>;

  /**
   * M15. `OrdersApi.summary`, read through this module's own statement of what it needs.
   * Undefined when the order is not this org's.
   */
  summary(tx: Tx, orgId: string, orderId: string): Promise<OrderFacts | undefined>;

  /**
   * Just the status, the ids a consignment row needs, and who made and holds the order (an
   * agent's `own` scope, M59). Null when not found.
   */
  statusOf(
    tx: Tx,
    orgId: string,
    orderId: string,
  ): Promise<{
    readonly status: OrderStatus;
    readonly branchId: string | null;
    readonly locationId: string | null;
    readonly courierId: string | null;
    readonly createdBy: string;
    readonly assignedTo: string | null;
    /** M59: the original this order exchanges, if it is an exchange order (D-1056). */
    readonly exchangeOfOrderId: string | null;
  } | null>;

  /**
   * Where this order's stock lives: its own location, else the warehouse it was fulfilled from
   * (an order from the desk or the inbox names none). A return's sellable units go back there.
   */
  fulfilmentLocationOf(tx: Tx, orgId: string, orderId: string): Promise<string | null>;

  /** What can still come back off this order, for the returns screen. */
  returnableLines(tx: Tx, orgId: string, orderId: string): Promise<readonly ReturnableLine[]>;

  /**
   * Run §9's trigger for a courier event, with all of its effects.
   *
   * Joins the caller's transaction, so the consignment row, the event row and everything
   * the transition does commit together or not at all. Returns `null` when the machine
   * has nothing to do — the order is already in that state, which is what a duplicate
   * webhook looks like from here (acceptance check 3) — and throws
   * `ORDER_TRANSITION_INVALID` when the move is genuinely illegal.
   *
   * `request` is the HTTP request when a person caused this, and `undefined` when a job
   * did. The orders module needs it for the audit row's scope; a job has no request, and
   * passing a fabricated one would put a made-up scope on an audit entry.
   */
  applyTrigger(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest | undefined,
    input: CourierTriggerInput,
  ): Promise<AppliedTrigger | null>;

  // --- M58: courier outcome reviews (D-1037 to D-1045) ------------------------------------------

  /** The brand's order workflow: whether reviews open, are offered, and when they are overdue. */
  workflowSettings(tx: Tx, orgId: string): Promise<WorkflowSettings>;

  reviewOrderFacts(tx: Tx, orgId: string, orderId: string): Promise<ReviewOrderFacts | undefined>;

  reviewPriceOptions(tx: Tx, orgId: string, orderId: string): Promise<readonly ReviewPriceOption[]>;

  reviewQuote: OrdersApi['reviewQuote'];

  applyOutcomeReview: OrdersApi['applyOutcomeReview'];

  // --- M59: customer returns after delivery (D-1054, D-1058) -----------------------------------

  /** A take-back's status and pieces, for the pickup job and the outcome reviews. */
  takebackForStation: OrdersApi['takebackForStation'];

  /** The courier's answer to a pickup request. */
  recordTakebackPickup: OrdersApi['recordTakebackPickup'];

  /** Whether an order has a take-back open or received: no outcome review opens or corrects it. */
  hasLiveTakeback: OrdersApi['hasLiveTakeback'];
}

export const ORDERS_PORT = Symbol('OrdersPort');
