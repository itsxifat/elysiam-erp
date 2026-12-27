import { Inject, Injectable } from '@nestjs/common';
import type {
  CustomerReturnOpenInput,
  ExchangeAttachInput,
  ExchangeOpenInput,
} from '@elysium/contracts/takebacks';
import { withOrg, type Tx } from '@elysium/db';
import {
  add,
  assertDoorKeepsAPiece,
  assertExchangeAttachable,
  assertScannedPiecesCounted,
  assertTakebackOpenable,
  businessDate,
  customerReturnMovesOrder,
  defaultReturnCharge,
  exchangeAttachableDiscount,
  exchangeLeftover,
  isReturnReasonCode,
  mayLeaveAttachLeftover,
  orderCustomerReturnDraft,
  orderExchangeAttachedDraft,
  orderExchangeDoorDraft,
  orderExchangeReceivedDraft,
  orderExchangeSwapDraft,
  planCustomerReturn,
  planExchange,
  planExchangeAttach,
  planExchangeDoor,
  poisha,
  receiveTakeback,
  sub,
  swapExchange,
  takaText,
  TakebackError,
  ZERO,
  type AccountSubtype,
  type OrderStatus,
  type Poisha,
  type PostingAccount,
  type TakebackLineState,
  type TakebackPlan,
} from '@elysium/domain';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { emit } from '../../platform/events/outbox.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { IAM_API, type IamApi } from '../iam/iam.api.js';
import { INVENTORY_API, type InventoryApi } from '../inventory/inventory.api.js';
import { LEDGER_API, type LedgerApi } from '../ledger/ledger.api.js';
import { AdvancesService } from './advances.service.js';
import { assertTakebackRole, BuyerCreditService } from './buyer-credit.service.js';
import { CustomersService } from './customers.service.js';
import { mapOrderErrors, OrdersError } from './orders.errors.js';
import * as repo from './orders.repository.js';
import { deskActScopeSql, orderScopeSql } from './orders.scope.js';
import { OwnershipGate } from './ownership.gate.js';
import { CourierBookingRegistry } from './ports/courier-booking.port.js';
import { PROMO_PORT, type PromoPort } from './ports/promo.port.js';
import {
  ExchangeSwapRegistry,
  type ExchangeSwap,
  type ExchangeSwapHandler,
} from './ports/exchange-swap.port.js';
import { TakebackStationRegistry } from './ports/takeback-station.port.js';
import { ParcelCollectionRegistry } from './ports/parcel-collection.port.js';
import { orderLevelDiscount } from './revenue.js';
import * as takebacks from './takebacks.repository.js';
import { TransitionsService } from './transitions.service.js';

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/** What a courier pickup that cannot be asked of the courier here says (D-1058). */
const BY_HAND =
  'This courier cannot be asked for a pickup from here. Book the pickup in the courier’s own panel.';

/** A take-back as the return station reads it (M59): the pieces by SKU, never a price or cost. */
export interface StationTakeback {
  readonly id: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly kind: string;
  readonly status: string;
  readonly how: string;
  readonly returnReason: string;
  /** An exchange's order (D-1056): its rider brings these pieces, once it is delivered. */
  readonly exchangeOrderId: string | null;
  readonly exchangeOrderNo: string | null;
  /** An exchange swapped: its parcel was delivered, so its rider has the pieces. */
  readonly swapped: boolean;
  readonly lines: readonly {
    /** The take-back's order, or its exchange order for a piece refused at the door (D-1072). */
    readonly orderId: string;
    readonly skuId: string;
    readonly skuCode: string;
    readonly qty: number;
    readonly receivedQty: number | null;
  }[];
}

/** What the return station hands over when a take-back's pieces are in (D-1054). */
export interface TakebackReceiptInput {
  readonly lines: readonly {
    readonly skuId: string;
    readonly sellableQty: number;
    readonly damagedQty: number;
  }[];
  readonly damagedLocationId?: string | undefined;
}

export interface TakebackReceived {
  readonly takebackId: string;
  readonly orderStatus: string;
  readonly journalId: string | null;
  readonly refundId: string | null;
  readonly allBack: boolean;
  readonly owedPoisha: string;
}

/**
 * Customer returns after delivery (M59, D-1054).
 *
 * The buyer calls, and only an agent opens one (the owner, 2026-12-07: nothing is offered to the
 * buyer). The agent names the pieces, why, how they come back (the courier fetches them, the buyer
 * sends them, or they are in hand), the charge the buyer bears (the delivery charge unless the
 * agent says otherwise) and whether what is owed is refunded or kept as credit. Opening posts
 * nothing: the brand owes nothing until the pieces are in its hands.
 *
 * The receipt is the hub's, at the return station, as a courier return's is: the pieces back on
 * the shelf at their dispatch cost, the journal (`orderCustomerReturnDraft`), the lines' counts,
 * the buyer's lifetime value, the reason, the credit owed (`BuyerCreditService.creditOnReceipt`)
 * and, when every delivered piece is back, the order moved to `returned` through the machine's
 * `customer_return` row. One transaction.
 */
@Injectable()
export class TakebacksService implements ExchangeSwapHandler {
  constructor(
    @Inject(INVENTORY_API) private readonly inventory: InventoryApi,
    @Inject(LEDGER_API) private readonly ledger: LedgerApi,
    @Inject(IAM_API) private readonly iam: IamApi,
    private readonly transitions: TransitionsService,
    private readonly customers: CustomersService,
    private readonly credit: BuyerCreditService,
    private readonly audit: AuditService,
    private readonly courier: CourierBookingRegistry,
    private readonly gate: OwnershipGate,
    private readonly station: TakebackStationRegistry,
    private readonly advances: AdvancesService,
    private readonly swaps: ExchangeSwapRegistry,
    @Inject(PROMO_PORT) private readonly promo: PromoPort,
    private readonly collections: ParcelCollectionRegistry,
  ) {}

  /** What an order's offers give off its goods: none of it can be an old exchange's credit. */
  private async offerGoods(tx: Tx, orgId: string, orderId: string): Promise<Poisha> {
    const offers = await this.promo.appliedOnOrder(tx, orgId, orderId);
    return poisha(offers.reduce((total, offer) => total + BigInt(offer.discountPoisha), 0n));
  }

  onModuleInit(): void {
    this.swaps.register(this);
  }

  // --- reading ---------------------------------------------------------------------------

  /** The order page's returns card: whether one may be opened, and every take-back so far. */
  async forOrder(context: ActiveContext, request: object, orderId: string) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const order = await repo.orderByIdInScope(
          tx,
          context.orgId,
          orderId,
          orderScopeSql(context, request),
        );
        if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
        return this.orderView(tx, context.orgId, order);
      }),
    );
  }

  // --- the agent -------------------------------------------------------------------------

  /** Open a customer return on a delivered order, after the buyer's call (D-1054). */
  async openCustomerReturn(
    context: ActiveContext,
    request: AuditableRequest,
    orderId: string,
    input: CustomerReturnOpenInput,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const order = await this.lockForAct(tx, context, request, orderId);
        const lines = await repo.orderLines(tx, context.orgId, order.id);
        assertTakebackOpenable({
          status: order.status as OrderStatus,
          deliveredPieces: lines.reduce((sum, line) => sum + line.delivered_qty, 0),
          openTakeback:
            (await takebacks.openTakebackOfOrder(tx, context.orgId, order.id)) !== undefined,
          reviewOpen: await this.reviewOpen(tx, context.orgId, order.id),
        });
        if (!isReturnReasonCode(input.returnReason)) {
          throw new OrdersError(
            'ORDER_RETURN_REASON_REQUIRED',
            'Choose why the buyer is returning the pieces.',
          );
        }
        const states = lineStates(lines);
        const orderDiscountPoisha = poisha(orderLevelDiscount(order, lines));
        const collectionDifferencePoisha = await this.collectionDifference(
          tx,
          context.orgId,
          order,
        );
        const requested = input.lines.map((line) => ({
          orderLineId: line.orderLineId,
          qty: line.qty,
        }));
        // The pieces' value first, for the charge the agent left out: the delivery charge (D-1054).
        const { paidValuePoisha } = planCustomerReturn({
          lines: states,
          requested,
          orderDiscountPoisha,
          chargePoisha: ZERO,
          collectionDifferencePoisha,
        });
        const chargePoisha =
          input.chargePoisha === undefined
            ? defaultReturnCharge({
                deliveryChargePoisha: poisha(BigInt(order.delivery_charge_poisha)),
                valuePoisha: paidValuePoisha,
              })
            : poisha(BigInt(input.chargePoisha));
        const plan = planCustomerReturn({
          lines: states,
          requested,
          orderDiscountPoisha,
          chargePoisha,
          collectionDifferencePoisha,
        });
        const takebackId = await takebacks.insertTakeback(tx, {
          orgId: context.orgId,
          orderId: order.id,
          customerId: order.customer_id,
          kind: 'customer_return',
          how: input.how,
          returnReason: input.returnReason,
          note: input.note ?? null,
          chargePoisha: plan.chargePoisha,
          refundChoice: input.refundChoice,
          courierRequestState: input.how === 'courier_pickup' ? 'queued' : null,
          openedBy: context.userId,
        });
        for (const line of plan.lines) {
          await takebacks.insertTakebackLine(tx, {
            orgId: context.orgId,
            takebackId,
            orderLineId: line.orderLineId,
            skuId: line.skuId,
            qty: line.qty,
          });
        }
        if (input.how === 'courier_pickup') {
          await this.askCourier(tx, context, order.id, takebackId);
        }
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'create',
          action: 'order.customer_return_opened',
          entityType: 'order',
          entityId: order.id,
          after: {
            takebackId,
            how: input.how,
            returnReason: input.returnReason,
            refundChoice: input.refundChoice,
            chargePoisha: plan.chargePoisha.toString(),
            valuePoisha: plan.valuePoisha.toString(),
            collectionSharePoisha: plan.collectionSharePoisha.toString(),
            pieces: plan.lines.reduce((sum, line) => sum + line.qty, 0),
          },
          request,
        });
        await emit(
          tx,
          'order.takeback_opened',
          { id: order.id, orderNo: order.order_no, takebackId, at: new Date().toISOString() },
          { orgId: context.orgId },
        );
        return this.orderView(tx, context.orgId, order);
      }),
    );
  }

  /** The buyer kept the pieces after all: the take-back closes with nothing booked. */
  async cancel(
    context: ActiveContext,
    request: AuditableRequest,
    takebackId: string,
    reason: string,
  ) {
    return this.actOnOpen(context, request, takebackId, async (tx, order, takeback) => {
      if (takeback.kind !== 'customer_return') {
        // An exchange is called off by cancelling its order before it is delivered (D-1056).
        throw new OrdersError(
          'TAKEBACK_NOT_ALLOWED',
          `To call this exchange off, cancel its order ${takeback.exchange_order_no ?? ''} before it is delivered.`.replace(
            '  ',
            ' ',
          ),
        );
      }
      // D-1071: every piece back and the bag closed at the hub, the station receives them; an
      // inspection short of that is cancelled with the return.
      const inspection = await this.station.inspectionOf(tx, {
        orgId: context.orgId,
        orderId: order.id,
        takebackId,
        lines: (await takebacks.takebackLines(tx, context.orgId, [takebackId])).map((line) => ({
          skuId: line.sku_id,
          qty: line.qty,
        })),
      });
      if (inspection.state === 'finished') {
        throw new OrdersError(
          'TAKEBACK_NOT_ALLOWED',
          'The return station has scanned every piece back and closed the bag. Receive them there.',
        );
      }
      if (
        !(await takebacks.closeTakeback(tx, {
          orgId: context.orgId,
          id: takebackId,
          status: 'cancelled',
          by: context.userId,
          note: reason,
        }))
      ) {
        throw new OrdersError('TAKEBACK_CLOSED', 'This return changed while you looked at it.');
      }
      if (inspection.state === 'unfinished') {
        await this.station.cancelInspection(tx, context, request, {
          orderId: order.id,
          takebackId,
          piecesScanned: inspection.piecesScanned,
        });
      }
      await this.audit.record(tx, {
        orgId: context.orgId,
        actorUserId: context.userId,
        operation: 'update',
        action: 'order.customer_return_cancelled',
        entityType: 'order',
        entityId: order.id,
        before: { takebackId, status: 'open' },
        after: {
          takebackId,
          status: 'cancelled',
          reason,
          // The pieces the hub had scanned in stay on its table, out of stock (D-1071).
          ...(inspection.state === 'unfinished'
            ? { inspection: 'cancelled', piecesScanned: inspection.piecesScanned }
            : {}),
        },
        request,
      });
    });
  }

  /** Refund or credit, changed while the pieces are still on their way. */
  async setRefundChoice(
    context: ActiveContext,
    request: AuditableRequest,
    takebackId: string,
    choice: 'refund' | 'credit',
  ) {
    return this.actOnOpen(context, request, takebackId, async (tx, order, takeback) => {
      if (takeback.refund_choice === choice) return;
      // An exchange's leftover, like a customer return's credit, is given at the receipt.
      if (
        !(await takebacks.setRefundChoice(tx, { orgId: context.orgId, id: takebackId, choice }))
      ) {
        throw new OrdersError('TAKEBACK_CLOSED', 'This return changed while you looked at it.');
      }
      await this.audit.record(tx, {
        orgId: context.orgId,
        actorUserId: context.userId,
        operation: 'update',
        action: 'order.customer_return_refund_choice',
        entityType: 'order',
        entityId: order.id,
        before: { takebackId, refundChoice: takeback.refund_choice },
        after: { takebackId, refundChoice: choice },
        request,
      });
    });
  }

  /** The pickup's consignment ID, when it was booked in the courier's own panel (D-1058). */
  async setPickup(
    context: ActiveContext,
    request: AuditableRequest,
    takebackId: string,
    consignmentNo: string | null,
  ) {
    return this.actOnOpen(context, request, takebackId, async (tx, order, takeback) => {
      if (
        !(await takebacks.setPickupConsignment(tx, {
          orgId: context.orgId,
          id: takebackId,
          consignmentNo,
        }))
      ) {
        throw new OrdersError('TAKEBACK_CLOSED', 'This return changed while you looked at it.');
      }
      await this.audit.record(tx, {
        orgId: context.orgId,
        actorUserId: context.userId,
        operation: 'update',
        action: 'order.customer_return_pickup',
        entityType: 'order',
        entityId: order.id,
        before: { takebackId, consignmentNo: takeback.pickup_consignment_no },
        after: { takebackId, consignmentNo },
        request,
      });
    });
  }

  /** Ask the courier for the pickup again, after it refused or the request failed (D-1058). */
  async askPickupAgain(context: ActiveContext, request: AuditableRequest, takebackId: string) {
    return this.actOnOpen(context, request, takebackId, async (tx, order, takeback) => {
      if (takeback.how !== 'courier_pickup') {
        throw new OrdersError(
          'TAKEBACK_NOT_ALLOWED',
          'Only a return the courier fetches is asked of the courier.',
        );
      }
      if (
        takeback.courier_request_state === 'queued' ||
        takeback.courier_request_state === 'requested'
      ) {
        throw new OrdersError(
          'TAKEBACK_NOT_ALLOWED',
          'The courier has already been asked for this pickup.',
        );
      }
      await takebacks.setCourierRequest(tx, {
        orgId: context.orgId,
        id: takebackId,
        state: 'queued',
      });
      await this.askCourier(tx, context, order.id, takebackId);
      await this.audit.record(tx, {
        orgId: context.orgId,
        actorUserId: context.userId,
        operation: 'update',
        action: 'order.customer_return_pickup_requested',
        entityType: 'order',
        entityId: order.id,
        before: { takebackId, courierRequestState: takeback.courier_request_state },
        after: { takebackId },
        request,
      });
    });
  }

  // --- courier exchange (D-1056) ----------------------------------------------------------

  /**
   * An exchange's plan, on the original order the caller locked (its own route's gate asked): what
   * may come back and the credit it gives, fixed now because the new order is priced with it.
   */
  async planExchangeIn(
    tx: Tx,
    context: ActiveContext,
    order: repo.OrderRow,
    input: Pick<ExchangeOpenInput, 'returnLines' | 'returnReason'>,
  ): Promise<TakebackPlan> {
    assertTakebackRole(context);
    const lines = await repo.orderLines(tx, context.orgId, order.id);
    assertTakebackOpenable({
      status: order.status as OrderStatus,
      deliveredPieces: lines.reduce((sum, line) => sum + line.delivered_qty, 0),
      openTakeback:
        (await takebacks.openTakebackOfOrder(tx, context.orgId, order.id)) !== undefined,
      reviewOpen: await this.reviewOpen(tx, context.orgId, order.id),
    });
    if (!isReturnReasonCode(input.returnReason)) {
      throw new OrdersError(
        'ORDER_RETURN_REASON_REQUIRED',
        'Choose why the buyer is exchanging the pieces.',
      );
    }
    return planExchange({
      lines: lineStates(lines),
      requested: input.returnLines.map((line) => ({
        orderLineId: line.orderLineId,
        qty: line.qty,
      })),
      orderDiscountPoisha: poisha(orderLevelDiscount(order, lines)),
      collectionDifferencePoisha: await this.collectionDifference(tx, context.orgId, order),
    });
  }

  /** The exchange's take-back, once its order exists: nothing posts until that is delivered. */
  async recordExchangeOpened(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    order: repo.OrderRow,
    exchangeOrder: { readonly id: string; readonly orderNo: string },
    plan: TakebackPlan,
    input: Pick<ExchangeOpenInput, 'returnReason' | 'note' | 'refundChoice'>,
  ): Promise<string> {
    const takebackId = await takebacks.insertTakeback(tx, {
      orgId: context.orgId,
      orderId: order.id,
      customerId: order.customer_id,
      kind: 'exchange',
      how: 'exchange_parcel',
      returnReason: input.returnReason,
      note: input.note ?? null,
      chargePoisha: 0n,
      refundChoice: input.refundChoice,
      courierRequestState: null,
      exchangeOrderId: exchangeOrder.id,
      creditPoisha: plan.paidValuePoisha,
      openedBy: context.userId,
    });
    for (const line of plan.lines) {
      await takebacks.insertTakebackLine(tx, {
        orgId: context.orgId,
        takebackId,
        orderLineId: line.orderLineId,
        skuId: line.skuId,
        qty: line.qty,
      });
    }
    await this.audit.record(tx, {
      orgId: context.orgId,
      actorUserId: context.userId,
      operation: 'create',
      action: 'order.exchange_opened',
      entityType: 'order',
      entityId: order.id,
      after: {
        takebackId,
        exchangeOrderId: exchangeOrder.id,
        exchangeOrderNo: exchangeOrder.orderNo,
        returnReason: input.returnReason,
        refundChoice: input.refundChoice,
        valuePoisha: plan.valuePoisha.toString(),
        collectionSharePoisha: plan.collectionSharePoisha.toString(),
        creditPoisha: plan.paidValuePoisha.toString(),
        pieces: plan.lines.reduce((sum, line) => sum + line.qty, 0),
      },
      request,
    });
    await emit(
      tx,
      'order.takeback_opened',
      { id: order.id, orderNo: order.order_no, takebackId, at: new Date().toISOString() },
      { orgId: context.orgId },
    );
    return takebackId;
  }

  // --- an exchange made the old way (D-1070) -----------------------------------------------

  /**
   * The buyer's orders placed after this one that are no exchange order yet: the ones an agent may
   * have sent out as its exchange before M59, each with what it carries and, when it cannot be
   * attached, why. Selling prices only.
   */
  async exchangeCandidates(context: ActiveContext, request: object, orderId: string) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const orgId = context.orgId;
        const scope = orderScopeSql(context, request);
        const order = await repo.orderByIdInScope(tx, orgId, orderId, scope);
        if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
        const rows = await repo.exchangeCandidates(
          tx,
          orgId,
          { id: order.id, customerId: order.customer_id, createdAt: order.created_at },
          orderScopeSql(context, request),
        );
        const items = [];
        for (const row of rows) {
          const lines = await repo.orderLines(tx, orgId, row.id);
          let refusal: string | null = null;
          try {
            assertExchangeAttachable({
              original: originalFacts(order),
              candidate: {
                id: row.id,
                orderNo: row.order_no,
                customerId: order.customer_id,
                createdAt: new Date(row.created_at),
                status: row.status as OrderStatus,
                exchangeOfOrderId: null,
                advancePaidPoisha: poisha(BigInt(row.advance_paid_poisha)),
                liveTakeback: await takebacks.hasLiveTakeback(tx, orgId, row.id),
                reviewOpen: await this.reviewOpen(tx, orgId, row.id),
                ...(await this.handedOverFacts(tx, orgId, row, lines)),
              },
            });
          } catch (error) {
            if (!(error instanceof TakebackError)) throw error;
            refusal = error.message;
          }
          // D-1072: what the courier owes for its parcel, the door's default for what was collected.
          const parcel = await this.collections.collectionOf(tx, {
            orgId,
            orderId: row.id,
            lock: false,
          });
          items.push({
            id: row.id,
            orderNo: row.order_no,
            status: row.status,
            createdAt: iso(row.created_at),
            deliveredAt: iso(row.delivered_at),
            itemsPoisha: row.items_poisha,
            discountPoisha: row.discount_poisha,
            /**
             * The discount typed on the order as a whole, its offers' left out (ledger audit W3):
             * what can have been the exchange's credit.
             */
            orderDiscountPoisha: exchangeAttachableDiscount({
              orderDiscountPoisha: poisha(orderLevelDiscount(row, lines)),
              offerDiscountPoisha: await this.offerGoods(tx, orgId, row.id),
            }).toString(),
            deliveryChargePoisha: row.delivery_charge_poisha,
            codAmountPoisha: row.cod_amount_poisha,
            notes: row.notes,
            /** Who handles it (D-710): attaching it is their act too, so the page asks first. */
            assignedTo: row.assigned_to,
            lines: lines.map((line) => ({
              orderLineId: line.id,
              skuId: line.sku_id,
              skuCode: line.sku_code,
              productName: line.product_name,
              qty: line.qty,
              deliveredQty: line.delivered_qty,
              returnedQty: line.returned_qty,
              unitPricePoisha: line.unit_price_poisha,
              discountPoisha: line.discount_poisha,
            })),
            courierOwedPoisha: parcel === null ? null : parcel.owedPoisha.toString(),
            courierSettled: parcel?.settled ?? false,
            refusal,
          });
        }
        return { orderId: order.id, items };
      }),
    );
  }

  /**
   * Attach an order sent out as this order's exchange before M59 (D-1070). The agent then raised
   * the new pieces as an ordinary order (B) and took the old pieces' value off it as an order
   * discount, so the old pieces came back to an order still `delivered`, which the return station
   * refuses, and a new exchange would owe the buyer the credit a second time.
   *
   * In one transaction, B locked first and then this order (A), the order B's own delivery locks
   * them in:
   *
   * 1. **The plan**, as a new exchange's (`planExchangeIn`): the old pieces and the credit P, what
   *    the buyer paid for them. Then the part U of B's order discount that was that credit
   *    (`planExchangeAttach`, all it can be unless the agent says less).
   * 2. **B becomes the exchange order**: `exchange_of_order_id`, its discount less U and its advance
   *    U, its COD unchanged; the exchange's take-back opens on A, as a new exchange's does.
   * 3. **Delivered already** (or called partly delivered by its courier with every piece kept,
   *    which `handedOver` makes delivered first, D-1073), B swaps now, as its delivery would have (`beforeDelivery`): A becomes
   *    `exchange`, the old pieces' sale reversed into P and their cost to Goods in transit. B's
   *    delivery journal booked its sale net of U and applied no advance, so
   *    `orderExchangeAttachedDraft` books the difference (Dr Customer advance U / Cr Sales revenue
   *    U) and the take-back records the leftover P − U (`afterDelivery`), the buyer's once the old
   *    pieces are received at the return station. **On its way**, B swaps at its delivery like any
   *    exchange order.
   */
  async attachExchange(
    context: ActiveContext,
    request: AuditableRequest,
    orderId: string,
    input: ExchangeAttachInput,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        assertTakebackRole(context);
        const orgId = context.orgId;
        const scope = deskActScopeSql(context, request);
        const attachable = async (original: repo.OrderRow, exchange: repo.OrderRow) =>
          assertExchangeAttachable({
            original: originalFacts(original),
            candidate: {
              id: exchange.id,
              orderNo: exchange.order_no,
              customerId: exchange.customer_id,
              createdAt: new Date(exchange.created_at),
              status: exchange.status as OrderStatus,
              exchangeOfOrderId: exchange.exchange_of_order_id,
              advancePaidPoisha: poisha(BigInt(exchange.advance_paid_poisha)),
              liveTakeback: await takebacks.hasLiveTakeback(tx, orgId, exchange.id),
              reviewOpen: await this.reviewOpen(tx, orgId, exchange.id),
              ...(await this.handedOverFacts(
                tx,
                orgId,
                exchange,
                await repo.orderLines(tx, orgId, exchange.id),
              )),
            },
          });
        // Refused on what is read before any lock (ledger audit): two requests naming the same
        // two orders the other way round are told why instead of deadlocking on the locks below.
        const peeked = await repo.orderByIdInScope(tx, orgId, orderId, scope);
        if (peeked === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
        const peekedExchange = await repo.orderByIdInScope(tx, orgId, input.exchangeOrderId, scope);
        if (peekedExchange === undefined) {
          throw new OrdersError('ORDER_NOT_FOUND', 'No such exchange order.');
        }
        await attachable(peeked, peekedExchange);
        // D-1072: settled at the door. B's parcel is locked before the orders, as the courier's
        // webhook, statement import and reviews lock a parcel before its order.
        const askedDoor = isDoorSettlement(input);
        const parcel = askedDoor
          ? await this.collections.collectionOf(tx, { orgId, orderId: input.exchangeOrderId })
          : null;
        const locked = await repo.lockOrderInScope(tx, orgId, input.exchangeOrderId, scope);
        if (locked === undefined) {
          throw new OrdersError('ORDER_NOT_FOUND', 'No such exchange order.');
        }
        const order = await repo.lockOrderInScope(tx, orgId, orderId, scope);
        if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
        await this.gate.check(tx, context, request, order, 'exchange');
        await this.gate.check(tx, context, request, locked, 'exchange');
        await attachable(order, locked);
        await this.assertHubPiecesCounted(tx, orgId, order, locked, input);
        const candidate = await this.handedOver(tx, context, request, order, locked);
        const plan = await this.planExchangeIn(tx, context, order, input);
        // Nothing but what the courier owes collected and no piece of B back: D-1070's attach.
        const atDoor =
          askedDoor &&
          ((input.exchangeReturnLines?.length ?? 0) > 0 ||
            (input.collectedPoisha !== undefined &&
              BigInt(input.collectedPoisha) !== (parcel?.owedPoisha ?? 0n)));
        if (atDoor) {
          await this.settleAtDoor(tx, context, request, order, candidate, plan, input, parcel);
          const fresh = await repo.orderById(tx, orgId, order.id);
          return this.orderView(tx, orgId, fresh ?? order);
        }
        const candidateLines = await repo.orderLines(tx, orgId, candidate.id);
        const attach = planExchangeAttach({
          creditPoisha: plan.paidValuePoisha,
          orderDiscountPoisha: poisha(orderLevelDiscount(candidate, candidateLines)),
          offerDiscountPoisha: await this.offerGoods(tx, orgId, candidate.id),
          creditUsedPoisha:
            input.creditUsedPoisha === undefined
              ? undefined
              : poisha(BigInt(input.creditUsedPoisha)),
        });
        // Ledger audit W1: something left for the buyer is money the brand pays or credits, and
        // an old exchange's difference may have been settled by hand then. A supervisor's call.
        if (
          attach.leftoverPoisha > 0n &&
          !mayLeaveAttachLeftover(context.roles, context.isSuperAdmin)
        ) {
          throw new OrdersError(
            'FORBIDDEN',
            `Attaching ${candidate.order_no} leaves the buyer ${takaText(attach.leftoverPoisha)}. An admin or a branch manager attaches an exchange that leaves the buyer something.`,
          );
        }
        if (
          !(await repo.attachAsExchangeOrder(tx, {
            orgId,
            orderId: candidate.id,
            exchangeOfOrderId: order.id,
            creditPoisha: attach.creditUsedPoisha,
          }))
        ) {
          throw new OrdersError('TAKEBACK_CLOSED', `${candidate.order_no} changed; open it again.`);
        }
        const takebackId = await this.recordExchangeOpened(
          tx,
          context,
          request,
          order,
          { id: candidate.id, orderNo: candidate.order_no },
          plan,
          input,
        );
        await this.audit.record(tx, {
          orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'order.exchange_attached',
          entityType: 'order',
          entityId: candidate.id,
          before: {
            exchangeOfOrderId: null,
            status: candidate.status,
            discountPoisha: candidate.discount_poisha,
            advancePaidPoisha: candidate.advance_paid_poisha,
          },
          after: {
            exchangeOfOrderId: order.id,
            originalOrderNo: order.order_no,
            takebackId,
            discountPoisha: (
              BigInt(candidate.discount_poisha) - attach.creditUsedPoisha
            ).toString(),
            advancePaidPoisha: attach.creditUsedPoisha.toString(),
            creditPoisha: plan.paidValuePoisha.toString(),
            creditUsedPoisha: attach.creditUsedPoisha.toString(),
            leftoverPoisha: attach.leftoverPoisha.toString(),
            swappedNow: candidate.status === 'delivered',
          },
          request,
        });
        if (candidate.status === 'delivered') {
          const exchangeOrder = await repo.orderById(tx, orgId, candidate.id);
          if (exchangeOrder === undefined) throw new Error('the order attached here is gone');
          const at = new Date();
          const swap = await this.beforeDelivery(tx, context, request, exchangeOrder, at);
          if (swap === null) {
            throw new OrdersError(
              'TAKEBACK_CLOSED',
              'This exchange changed while it was attached.',
            );
          }
          if (attach.creditUsedPoisha > 0n) {
            const accounts = await this.accounts(tx, orgId, ['customer_advance', 'sales_revenue']);
            const posted = await this.ledger.post(
              tx,
              { orgId, userId: context.userId },
              orderExchangeAttachedDraft({
                takebackId,
                occurredAt: at,
                customerAdvance: accounts('customer_advance'),
                salesRevenue: accounts('sales_revenue'),
                creditUsedPoisha: attach.creditUsedPoisha,
                branchId: exchangeOrder.branch_id,
                memo: `Order ${exchangeOrder.order_no} attached as the exchange of ${order.order_no}`,
              }),
            );
            if (!posted.created) {
              throw new OrdersError('TAKEBACK_CLOSED', 'This exchange was already attached.');
            }
            // Its delivery added its sale net of U to the buyer's lifetime value; now it is all.
            await this.customers.applyStats(tx, orgId, exchangeOrder.customer_id, {
              ltvPoisha: attach.creditUsedPoisha,
            });
          }
          // As if its delivery had applied U of its advance: the leftover is P − U.
          await this.afterDelivery(tx, context, exchangeOrder, swap, attach.creditUsedPoisha);
        }
        await emit(
          tx,
          'order.exchange_attached',
          {
            id: candidate.id,
            orderNo: candidate.order_no,
            originalOrderId: order.id,
            takebackId,
            at: new Date().toISOString(),
            deliveredAt: iso(candidate.delivered_at),
          },
          { orgId },
        );
        const fresh = await repo.orderById(tx, orgId, order.id);
        return this.orderView(tx, orgId, fresh ?? order);
      }),
    );
  }

  /** An order's pieces and collection for the attach's check (D-1073). */
  private async handedOverFacts(
    tx: Tx,
    orgId: string,
    order: { readonly id: string; readonly status: string },
    lines: readonly repo.OrderLineRow[],
  ) {
    return {
      orderedPieces: lines.reduce((sum, line) => sum + line.qty, 0),
      deliveredPieces: lines.reduce((sum, line) => sum + line.delivered_qty, 0),
      returnedPieces: lines.reduce((sum, line) => sum + line.returned_qty, 0),
      collectionDifferencePoisha:
        order.status === 'partially_delivered'
          ? await this.collectionDifference(tx, orgId, order)
          : ZERO,
    };
  }

  /**
   * Every piece the hub scanned into the exchange order's own return is one this attach takes back
   * (D-1073, ledger audit C1): one of its pieces refused at the door, or the original's old piece of
   * the same item, which that return took for its own (W2). The exchange's inspection expects both.
   */
  private async assertHubPiecesCounted(
    tx: Tx,
    orgId: string,
    order: repo.OrderRow,
    exchangeOrder: repo.OrderRow,
    input: ExchangeAttachInput,
  ): Promise<void> {
    const scanned = await this.station.unreceivedPieces(tx, { orgId, orderId: exchangeOrder.id });
    if (scanned.length === 0) return;
    const lines = [
      ...(await repo.orderLines(tx, orgId, order.id)),
      ...(await repo.orderLines(tx, orgId, exchangeOrder.id)),
    ];
    const skuOf = new Map(lines.map((line) => [line.id, line.sku_id]));
    assertScannedPiecesCounted({
      orderNo: exchangeOrder.order_no,
      scanned,
      takenBack: [...input.returnLines, ...(input.exchangeReturnLines ?? [])].flatMap((entry) => {
        const skuId = skuOf.get(entry.orderLineId);
        return skuId === undefined ? [] : [{ skuId, qty: entry.qty }];
      }),
    });
  }

  /**
   * The exchange order as the attach takes it (D-1073). A courier calls an exchange parcel partly
   * delivered when it hands it over (its rider brings the old pieces back), and before outcome
   * reviews that word was booked, with every piece kept. `assertExchangeAttachable` checked just
   * that, and that its whole COD was collected, so its books are a full delivery's already: it becomes `delivered` here, posting nothing
   * and keeping its delivery date, and the attach goes on as with any delivered exchange order.
   */
  private async handedOver(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    original: repo.OrderRow,
    exchangeOrder: repo.OrderRow,
  ): Promise<repo.OrderRow> {
    if (exchangeOrder.status !== 'partially_delivered') return exchangeOrder;
    const moved = await this.transitions.move(
      tx,
      context,
      request,
      exchangeOrder,
      'exchange_delivered',
      {
        reason: `Handed over as the exchange of ${original.order_no}; the courier called it partly delivered.`,
      },
    );
    return moved.order;
  }

  /**
   * An exchange settled at the door (D-1072), in the attach's transaction: B's parcel, then B, then
   * A locked, both checked attachable and A's pieces planned (`planExchangeIn`). B was delivered and
   * its buyer kept a mix: some of A's pieces and some of B's came back in its rider's bag, and the
   * rider collected `collectedPoisha` (B's COD cut at the courier by phone).
   *
   * One take-back carries both orders' pieces, so the station opens the bag as one return. Then, by
   * `planExchangeDoor`: B's typed discount becomes its advance (`attached`, as D-1070), A's pieces
   * swap (`swapped`), B's refused pieces reverse on B (`refused`), and what the rider did not collect
   * is the credit spent, or a short collection (`door`), with what the courier owes for the parcel
   * lowered to what its rider collected. The leftover is the buyer's at the station receipt.
   */
  private async settleAtDoor(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    order: repo.OrderRow,
    candidate: repo.OrderRow,
    plan: TakebackPlan,
    input: ExchangeAttachInput,
    parcel: Awaited<ReturnType<ParcelCollectionRegistry['collectionOf']>>,
  ): Promise<void> {
    const orgId = context.orgId;
    const no = candidate.order_no;
    if (candidate.status !== 'delivered') {
      throw new OrdersError(
        'TAKEBACK_NOT_ALLOWED',
        `${no} is ${candidate.status.replaceAll('_', ' ')}, so nothing has happened at its door yet. Attach it without the door's pieces or collection: its delivery swaps it.`,
      );
    }
    // Ledger audit W2: each order's pieces would sit in the other's branch at the receipt.
    if (candidate.branch_id !== order.branch_id) {
      throw new OrdersError(
        'TAKEBACK_NOT_ALLOWED',
        `${no} and ${order.order_no} are of different branches, so the door cannot be settled here. Ask accounts.`,
      );
    }
    const owed = parcel?.owedPoisha ?? 0n;
    if (input.collectedPoisha !== undefined) {
      if (parcel === null) {
        throw new OrdersError(
          'TAKEBACK_NOT_ALLOWED',
          `${no} has no courier parcel, so what its rider collected is not changed here.`,
        );
      }
      if (parcel.settled && BigInt(input.collectedPoisha) !== owed) {
        throw new OrdersError(
          'TAKEBACK_NOT_ALLOWED',
          `${no}'s courier statement is already imported, so what its rider collected is on it. Ask accounts to correct it.`,
        );
      }
    }
    // A difference a statement or a review booked on B is its own; the door adds none on top.
    if ((await this.collectionDifference(tx, orgId, candidate)) !== 0n) {
      throw new OrdersError(
        'TAKEBACK_NOT_ALLOWED',
        `${no} already has a short or over collection booked, so its door cannot be settled on top of it. Ask accounts to look at it.`,
      );
    }
    const bLines = await repo.orderLines(tx, orgId, candidate.id);
    const lineById = new Map(bLines.map((line) => [line.id, line]));
    const refusedAsked = input.exchangeReturnLines ?? [];
    const oldSkus = new Set(plan.lines.map((line) => line.skuId));
    for (const entry of refusedAsked) {
      const line = lineById.get(entry.orderLineId);
      if (line === undefined) {
        throw new OrdersError('TAKEBACK_LINES_INVALID', `One of those pieces is not on ${no}.`);
      }
      if (oldSkus.has(line.sku_id)) {
        throw new OrdersError(
          'TAKEBACK_LINES_INVALID',
          `${line.sku_code} came back from both orders, and the return station cannot tell those pieces apart. Settle this exchange with accounts.`,
        );
      }
    }
    assertDoorKeepsAPiece({
      orderNo: no,
      heldPieces: bLines.reduce((sum, line) => sum + line.delivered_qty, 0),
      refusedPieces: refusedAsked.reduce((sum, entry) => sum + entry.qty, 0),
    });
    const bDiscount = poisha(orderLevelDiscount(candidate, bLines));
    const typed = exchangeAttachableDiscount({
      orderDiscountPoisha: bDiscount,
      offerDiscountPoisha: await this.offerGoods(tx, orgId, candidate.id),
    });
    const used =
      input.creditUsedPoisha === undefined ? typed : poisha(BigInt(input.creditUsedPoisha));
    if (used > typed) {
      throw new OrdersError(
        'BUYER_CREDIT_INVALID',
        'The credit used cannot be more than the discount typed on the exchange order.',
      );
    }
    // B's refused pieces, worth what its delivery booked once U1 is its advance (D-1060's rule).
    const refusedPlan =
      refusedAsked.length === 0
        ? null
        : planCustomerReturn({
            lines: lineStates(bLines),
            requested: refusedAsked.map((entry) => ({
              orderLineId: entry.orderLineId,
              qty: entry.qty,
            })),
            orderDiscountPoisha: sub(bDiscount, used),
            chargePoisha: ZERO,
          });
    const collected = input.collectedPoisha === undefined ? owed : BigInt(input.collectedPoisha);
    const door = planExchangeDoor({
      oldPaidPoisha: plan.paidValuePoisha,
      refusedValuePoisha: refusedPlan?.paidValuePoisha ?? ZERO,
      typedDiscountPoisha: typed,
      creditUsedPoisha: used,
      courierOwedPoisha: poisha(owed),
      collectedPoisha: poisha(collected),
    });
    // D-1070's W1, and a collection lowered: money the brand pays, credits, loses or no longer
    // expects from its courier. A supervisor's call.
    if (
      (door.leftoverPoisha > 0n || door.shortPoisha > 0n || door.uncollectedPoisha > 0n) &&
      !mayLeaveAttachLeftover(context.roles, context.isSuperAdmin)
    ) {
      throw new OrdersError(
        'FORBIDDEN',
        `Settling ${no} at the door changes what the buyer or the courier owes. An admin or a branch manager settles it.`,
      );
    }
    if (
      !(await repo.attachAsExchangeOrder(tx, {
        orgId,
        orderId: candidate.id,
        exchangeOfOrderId: order.id,
        creditPoisha: door.creditUsedPoisha,
      }))
    ) {
      throw new OrdersError('TAKEBACK_CLOSED', `${no} changed; open it again.`);
    }
    const takebackId = await this.recordExchangeOpened(
      tx,
      context,
      request,
      order,
      { id: candidate.id, orderNo: no },
      {
        ...plan,
        lines: [...plan.lines, ...(refusedPlan?.lines ?? [])],
        valuePoisha: add(plan.valuePoisha, refusedPlan?.valuePoisha ?? ZERO),
        paidValuePoisha: door.creditPoisha,
        owedPoisha: door.creditPoisha,
      },
      input,
    );
    const at = new Date();
    const exchangeOrder = await repo.orderById(tx, orgId, candidate.id);
    if (exchangeOrder === undefined) throw new Error('the order attached here is gone');
    const swap = await this.beforeDelivery(tx, context, request, exchangeOrder, at, {
      originalCreditPoisha: plan.paidValuePoisha,
    });
    if (swap === null) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This exchange changed while it was settled.');
    }
    const accounts = await this.accounts(tx, orgId, [
      'customer_advance',
      'sales_revenue',
      'sales_discounts',
      'goods_in_transit',
      'cogs',
      'courier_receivable',
    ]);
    const memo = `Order ${no}: the exchange of ${order.order_no} settled at the door`;
    const post = async (draft: Parameters<LedgerApi['post']>[2]) => {
      const posted = await this.ledger.post(tx, { orgId, userId: context.userId }, draft);
      if (!posted.created) {
        throw new OrdersError('TAKEBACK_CLOSED', 'This exchange was already settled.');
      }
    };
    if (door.creditUsedPoisha > 0n) {
      await post(
        orderExchangeAttachedDraft({
          takebackId,
          occurredAt: at,
          customerAdvance: accounts('customer_advance'),
          salesRevenue: accounts('sales_revenue'),
          creditUsedPoisha: door.creditUsedPoisha,
          branchId: exchangeOrder.branch_id,
          memo,
        }),
      );
      await this.customers.applyStats(tx, orgId, exchangeOrder.customer_id, {
        ltvPoisha: door.creditUsedPoisha,
      });
    }
    let refusedValue: Poisha = ZERO;
    if (refusedPlan !== null) {
      // B's lines as they stand after the attach: its discount less U1, as `refusedPlan` read it.
      const freshLines = await repo.orderLines(tx, orgId, exchangeOrder.id);
      const refused = swapExchange({
        lines: lineStates(freshLines),
        takeback: refusedPlan.lines.map((line) => ({
          orderLineId: line.orderLineId,
          qty: line.qty,
        })),
        orderDiscountPoisha: poisha(orderLevelDiscount(exchangeOrder, freshLines)),
        creditPoisha: refusedPlan.paidValuePoisha,
      });
      refusedValue = refused.valuePoisha;
      if (refused.valuePoisha > 0n || refused.costPoisha > 0n) {
        await post(
          orderExchangeSwapDraft({
            takebackId,
            event: 'refused',
            occurredAt: at,
            salesRevenue: accounts('sales_revenue'),
            ...(refused.collectionSharePoisha === 0n
              ? {}
              : { salesDiscounts: accounts('sales_discounts') }),
            customerAdvance: accounts('customer_advance'),
            goodsInTransit: accounts('goods_in_transit'),
            cogs: accounts('cogs'),
            valuePoisha: refused.valuePoisha,
            creditPoisha: refused.creditPoisha,
            costPoisha: refused.costPoisha,
            branchId: exchangeOrder.branch_id,
            memo: `Order ${no}: pieces refused at the door of the exchange of ${order.order_no}`,
          }),
        );
      }
      for (const line of refused.lines) {
        await repo.setLineFulfilment(tx, {
          orgId,
          orderId: exchangeOrder.id,
          skuId: line.skuId,
          deliveredQty: line.deliveredQty,
          returnedQty: line.returnedQty,
        });
      }
      await this.customers.applyStats(tx, orgId, exchangeOrder.customer_id, {
        ltvPoisha: sub(ZERO, refused.valuePoisha),
      });
    }
    if (door.uncollectedPoisha > 0n || door.advanceSpentPoisha !== 0n) {
      await post(
        orderExchangeDoorDraft({
          takebackId,
          occurredAt: at,
          courierReceivable: accounts('courier_receivable'),
          courierId: parcel?.courierId ?? exchangeOrder.courier_id ?? '',
          customerAdvance: accounts('customer_advance'),
          ...(door.shortPoisha > 0n ? { salesDiscounts: accounts('sales_discounts') } : {}),
          uncollectedPoisha: door.uncollectedPoisha,
          advanceSpentPoisha: door.advanceSpentPoisha,
          shortPoisha: door.shortPoisha,
          branchId: exchangeOrder.branch_id,
          memo: `${memo}: the rider collected ${takaText(poisha(collected))}`,
        }),
      );
    }
    if (door.uncollectedPoisha > 0n) {
      if (parcel === null) throw new Error('a collection was lowered on an order with no parcel');
      await this.collections.lower(tx, {
        orgId,
        consignmentId: parcel.consignmentId,
        amountPoisha: door.uncollectedPoisha,
        effectiveOn: businessDate(at),
        reason: `Exchange of ${order.order_no} settled at the door: the rider collected ${takaText(poisha(collected))}.`,
        createdBy: context.userId,
      });
    }
    // Recorded, not yet the buyer's: credited (or refunded) at the station receipt (D-1068).
    if (
      !(await takebacks.setLeftover(tx, {
        orgId,
        id: swap.takebackId,
        leftoverPoisha: door.leftoverPoisha,
      }))
    ) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This exchange changed while it was settled.');
    }
    await this.audit.record(tx, {
      orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'order.exchange_settled_at_door',
      entityType: 'order',
      entityId: candidate.id,
      before: {
        exchangeOfOrderId: null,
        status: candidate.status,
        discountPoisha: candidate.discount_poisha,
        advancePaidPoisha: candidate.advance_paid_poisha,
        courierOwedPoisha: owed.toString(),
      },
      after: {
        exchangeOfOrderId: order.id,
        originalOrderNo: order.order_no,
        takebackId,
        originalPieces: plan.lines.reduce((sum, line) => sum + line.qty, 0),
        refusedPieces: refusedPlan?.lines.reduce((sum, line) => sum + line.qty, 0) ?? 0,
        collectedPoisha: collected.toString(),
        creditPoisha: door.creditPoisha.toString(),
        creditUsedPoisha: door.creditUsedPoisha.toString(),
        refusedValuePoisha: refusedValue.toString(),
        uncollectedPoisha: door.uncollectedPoisha.toString(),
        shortPoisha: door.shortPoisha.toString(),
        leftoverPoisha: door.leftoverPoisha.toString(),
      },
      request,
    });
    await emit(
      tx,
      'order.exchange_attached',
      {
        id: candidate.id,
        orderNo: no,
        originalOrderId: order.id,
        takebackId,
        at: at.toISOString(),
        deliveredAt: iso(candidate.delivered_at),
      },
      { orgId },
    );
  }

  /**
   * The swap (D-1056), in the exchange order's delivery transaction, before its own journal: the
   * original locked after it (the exchange order, then the original, then the take-back), the
   * old pieces' sale reversed into the credit the exchange opened with, their cost moved from COGS
   * to Goods in transit (they are with the rider), the lines' counts and the buyer's figures moved
   * and a delivered original made `exchange`.
   */
  async beforeDelivery(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    exchangeOrder: repo.OrderRow,
    at: Date,
    /**
     * D-1072: the credit for the original's pieces alone, when the take-back's credit also holds
     * the exchange parcel's refused pieces (they reverse on `refused`). Left out, all of it.
     */
    options: { readonly originalCreditPoisha?: Poisha } = {},
  ): Promise<ExchangeSwap | null> {
    const orgId = context.orgId;
    const peek = await takebacks.takebackOfExchangeOrder(tx, orgId, exchangeOrder.id);
    // An exchange order of the immediate route (before D-1059) was funded when it was raised.
    if (peek === undefined) return null;
    if (peek.status === 'called_off') {
      // Only an outcome review could deliver a parcel that came back, and an exchange order is
      // never reviewed (D-1046, `hasLiveTakeback`): refused rather than spend an unfunded credit.
      throw new OrdersError(
        'TAKEBACK_CLOSED',
        `This exchange was called off when ${exchangeOrder.order_no} turned back, so it cannot be delivered now. Ask accounts to look at it.`,
      );
    }
    if (peek.status !== 'open' || peek.swapped_at !== null) return null;
    const order = await repo.orderForUpdate(tx, orgId, peek.order_id);
    if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
    const takeback = await takebacks.takebackById(tx, orgId, peek.id, { forUpdate: true });
    if (takeback?.status !== 'open' || takeback.swapped_at !== null) return null;
    const [lines, allLines] = await Promise.all([
      repo.orderLines(tx, orgId, order.id),
      takebacks.takebackLines(tx, orgId, [takeback.id]),
    ]);
    // The original's old pieces; the exchange parcel's own refused at the door are `refused`'s.
    const ownLines = allLines.filter((line) => line.order_id === order.id);
    const swapped = swapExchange({
      lines: lineStates(lines),
      takeback: ownLines.map((line) => ({ orderLineId: line.order_line_id, qty: line.qty })),
      orderDiscountPoisha: poisha(orderLevelDiscount(order, lines)),
      creditPoisha: options.originalCreditPoisha ?? poisha(BigInt(takeback.credit_poisha ?? '0')),
    });
    const memo = `Order ${order.order_no} exchanged through ${exchangeOrder.order_no}`;
    let journalId: string | null = null;
    if (swapped.valuePoisha > 0n || swapped.creditPoisha > 0n || swapped.costPoisha > 0n) {
      const accounts = await this.accounts(tx, orgId, [
        'sales_revenue',
        'sales_discounts',
        'customer_advance',
        'goods_in_transit',
        'cogs',
      ]);
      const posted = await this.ledger.post(
        tx,
        { orgId, userId: context.userId },
        orderExchangeSwapDraft({
          takebackId: takeback.id,
          occurredAt: at,
          salesRevenue: accounts('sales_revenue'),
          ...(swapped.collectionSharePoisha === 0n
            ? {}
            : { salesDiscounts: accounts('sales_discounts') }),
          customerAdvance: accounts('customer_advance'),
          goodsInTransit: accounts('goods_in_transit'),
          cogs: accounts('cogs'),
          valuePoisha: swapped.valuePoisha,
          creditPoisha: swapped.creditPoisha,
          costPoisha: swapped.costPoisha,
          branchId: order.branch_id,
          memo,
        }),
      );
      if (!posted.created) {
        throw new OrdersError('TAKEBACK_CLOSED', 'This exchange was already swapped.');
      }
      journalId = posted.journalId;
    }
    for (const line of swapped.lines) {
      await repo.setLineFulfilment(tx, {
        orgId,
        orderId: order.id,
        skuId: line.skuId,
        deliveredQty: line.deliveredQty,
        returnedQty: line.returnedQty,
      });
    }
    // The buyer's lifetime value loses the old pieces; the new order's delivery adds the new.
    await this.customers.applyStats(tx, orgId, order.customer_id, {
      ltvPoisha: sub(ZERO, swapped.valuePoisha),
    });
    if (!(await takebacks.markSwapped(tx, { orgId, id: takeback.id, journalId, at }))) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This exchange changed while it was swapped.');
    }
    if (order.status === 'delivered') {
      await this.transitions.move(tx, context, request, order, 'exchange', {
        // The agent's note, as a return's reason row keeps the inspector's (D-234).
        reason: takeback.note ?? `Exchanged through ${exchangeOrder.order_no}`,
        returnReason: takeback.return_reason,
        occurredAt: at,
        exchangeSwap: true,
      });
    } else {
      // A `returned` or `exchange` original keeps its status; the reason it has stands (D-234).
      await takebacks.recordCustomerReturnReason(tx, {
        orgId,
        orderId: order.id,
        reasonCode: takeback.return_reason,
        note: takeback.note,
        businessDate: businessDate(at),
        recordedBy: context.userId,
      });
    }
    await this.audit.record(tx, {
      orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'order.exchange_swapped',
      entityType: 'order',
      entityId: order.id,
      before: { takebackId: takeback.id, orderStatus: order.status },
      after: {
        takebackId: takeback.id,
        exchangeOrderId: exchangeOrder.id,
        journalId,
        valuePoisha: swapped.valuePoisha.toString(),
        creditPoisha: swapped.creditPoisha.toString(),
        pieces: ownLines.reduce((sum, line) => sum + line.qty, 0),
      },
      request,
    });
    await emit(
      tx,
      'order.exchange_swapped',
      {
        id: order.id,
        orderNo: order.order_no,
        takebackId: takeback.id,
        exchangeOrderId: exchangeOrder.id,
        at: at.toISOString(),
        deliveredAt: iso(order.delivered_at),
      },
      { orgId },
    );
    // The exchange's share of B's advance, while B's verified advances are all still held.
    return {
      takebackId: takeback.id,
      exchangeCreditPoisha: await this.advances.otherCreditOf(tx, orgId, exchangeOrder),
    };
  }

  /**
   * After the exchange order's delivery applied its advance (D-1056): what it did not spend of the
   * exchange's credit, and any part that never fitted on it, is the buyer's balance, refunded or
   * kept as the agent chose. Customer advance then holds exactly that (the swap credited the whole
   * credit, the delivery debited what it spent).
   */
  async afterDelivery(
    tx: Tx,
    context: ActiveContext,
    _exchangeOrder: repo.OrderRow,
    swap: ExchangeSwap,
    appliedPoisha: bigint,
  ): Promise<void> {
    const orgId = context.orgId;
    const takeback = await takebacks.takebackById(tx, orgId, swap.takebackId, { forUpdate: true });
    if (takeback?.status !== 'open' || takeback.swapped_at === null) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This exchange changed while it was swapped.');
    }
    const credit = poisha(BigInt(takeback.credit_poisha ?? '0'));
    const { leftoverPoisha } = exchangeLeftover({
      creditPoisha: credit,
      exchangeCreditPoisha: poisha(swap.exchangeCreditPoisha),
      appliedPoisha: poisha(appliedPoisha),
    });
    // Recorded, not yet the buyer's: it is credited (or refunded) once the old pieces reach the
    // return station, as a customer return's is (D-1054; ledger audit W3). Until then it sits in
    // Customer advance beside the buyers' balances, on the take-back.
    if (!(await takebacks.setLeftover(tx, { orgId, id: takeback.id, leftoverPoisha }))) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This exchange changed while it was swapped.');
    }
  }

  /**
   * The exchange order was cancelled, or refused and is coming back, before it was delivered
   * (D-1056): the exchange is called off. The original is untouched and nothing was posted; the
   * new order's credit was never funded, so its own ending leaves nothing in Customer advance.
   */
  async callOff(
    tx: Tx,
    context: ActiveContext,
    exchangeOrder: repo.OrderRow,
    to: string,
    at: Date,
  ): Promise<void> {
    const orgId = context.orgId;
    const takeback = await takebacks.takebackOfExchangeOrder(tx, orgId, exchangeOrder.id, {
      forUpdate: true,
    });
    if (takeback?.status !== 'open' || takeback.swapped_at !== null) return;
    if (
      !(await takebacks.closeTakeback(tx, {
        orgId,
        id: takeback.id,
        status: 'called_off',
        by: context.userId,
      }))
    ) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This exchange changed while it was called off.');
    }
    await this.audit.record(tx, {
      orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'order.exchange_called_off',
      entityType: 'order',
      entityId: takeback.order_id,
      before: { takebackId: takeback.id, status: 'open' },
      after: {
        takebackId: takeback.id,
        status: 'called_off',
        exchangeOrderId: exchangeOrder.id,
        exchangeOrderStatus: to,
      },
    });
    await emit(
      tx,
      'order.exchange_called_off',
      {
        id: takeback.order_id,
        orderNo: takeback.order_no,
        takebackId: takeback.id,
        exchangeOrderId: exchangeOrder.id,
        at: at.toISOString(),
      },
      { orgId },
    );
  }

  /**
   * The old pieces in the exchange rider's bag, at the station (D-1057): back on the shelf at their
   * dispatch cost out of Goods in transit, where the swap put them, and any that did not come back
   * a claim on the courier (D-1030's rule). The money was settled by the swap; this moves stock.
   */
  private async receiveExchange(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    order: repo.OrderRow,
    takeback: takebacks.TakebackRow,
    input: TakebackReceiptInput,
  ): Promise<TakebackReceived> {
    const orgId = context.orgId;
    if (takeback.swapped_at === null) {
      throw new OrdersError(
        'TAKEBACK_NOT_ALLOWED',
        `Exchange parcel ${takeback.exchange_order_no ?? ''} is not delivered yet, so its rider does not have the old pieces.`,
      );
    }
    const occurredAt = new Date();
    const memo = `Order ${order.order_no} exchange: old pieces back`;
    const [lines, ownLines] = await Promise.all([
      repo.orderLines(tx, orgId, order.id),
      takebacks.takebackLines(tx, orgId, [takeback.id]),
    ]);
    // D-1072: an exchange settled at the door also brings back pieces of its exchange order, at
    // that order's dispatch cost. A SKU is on one side only (the door refuses one on both).
    const exchangeOrder =
      takeback.exchange_order_id === null
        ? undefined
        : await repo.orderById(tx, orgId, takeback.exchange_order_id);
    const exchangeLines =
      exchangeOrder !== undefined && ownLines.some((line) => line.order_id === exchangeOrder.id)
        ? await repo.orderLines(tx, orgId, exchangeOrder.id)
        : [];
    const lineOfSku = new Map(ownLines.map((line) => [line.sku_id, line]));
    const costsOf = (orderLines: readonly repo.OrderLineRow[], ofOrderId: string) =>
      orderLines
        .filter((line) => lineOfSku.get(line.sku_id)?.order_id === ofOrderId)
        .map(
          (line) => [line.sku_id, poisha(BigInt(line.dispatch_unit_cost_poisha ?? '0'))] as const,
        );
    const costOf = new Map([
      ...costsOf(lines, order.id),
      ...(exchangeOrder === undefined ? [] : costsOf(exchangeLines, exchangeOrder.id)),
    ]);
    const got = new Map<string, { sellable: number; damaged: number }>();
    for (const entry of input.lines) {
      const own = lineOfSku.get(entry.skuId);
      if (
        own === undefined ||
        !Number.isSafeInteger(entry.sellableQty) ||
        !Number.isSafeInteger(entry.damagedQty) ||
        entry.sellableQty < 0 ||
        entry.damagedQty < 0
      ) {
        throw new OrdersError(
          'TAKEBACK_LINES_INVALID',
          'One of those items is not part of this exchange.',
        );
      }
      const before = got.get(entry.skuId) ?? { sellable: 0, damaged: 0 };
      const after = {
        sellable: before.sellable + entry.sellableQty,
        damaged: before.damaged + entry.damagedQty,
      };
      if (after.sellable + after.damaged > own.qty) {
        throw new OrdersError(
          'TAKEBACK_LINES_INVALID',
          'More pieces of one item came back than this exchange expects.',
        );
      }
      got.set(entry.skuId, after);
    }
    const batch = (condition: 'sellable' | 'damaged', ofOrderId: string) =>
      [...got]
        .filter(([skuId]) => lineOfSku.get(skuId)?.order_id === ofOrderId)
        .map(([skuId, counts]) => ({
          skuId,
          qty: condition === 'sellable' ? counts.sellable : counts.damaged,
          dispatchUnitCostPoisha: costOf.get(skuId) ?? ZERO,
        }))
        .filter((entry) => entry.qty > 0);
    let receivedCost: Poisha = ZERO;
    // The original's pieces under the original, the exchange parcel's under the parcel (D-1072).
    const sides = [
      { of: order, scope: '' },
      ...(exchangeLines.length === 0 || exchangeOrder === undefined
        ? []
        : [{ of: exchangeOrder, scope: ':exchange' }]),
    ];
    for (const side of sides) {
      for (const condition of ['sellable', 'damaged'] as const) {
        const entries = batch(condition, side.of.id);
        if (entries.length === 0) continue;
        const locationId =
          condition === 'sellable'
            ? await this.transitions.locationFor(tx, context, side.of)
            : await this.damagedShelf(tx, context, input.damagedLocationId);
        const moved = await this.inventory.receiveCustomerReturn(
          tx,
          { orgId, userId: context.userId },
          {
            orderId: side.of.id,
            locationId,
            occurredAt,
            lines: entries,
            memo,
            dedupeScope: `order_takeback:${takeback.id}:${condition}${side.scope}`,
          },
        );
        const value = poisha(BigInt(moved.valuePoisha));
        if (value > 0n && moved.movementIds.length === 0) {
          throw new OrdersError('TAKEBACK_CLOSED', 'These pieces are already back in stock.');
        }
        receivedCost = add(receivedCost, value);
      }
    }
    let missingCost: Poisha = ZERO;
    const missingWords: string[] = [];
    for (const line of ownLines) {
      const counts = got.get(line.sku_id);
      const gone = line.qty - (counts === undefined ? 0 : counts.sellable + counts.damaged);
      if (gone <= 0) continue;
      missingCost = add(missingCost, poisha(BigInt(gone) * (costOf.get(line.sku_id) ?? ZERO)));
      missingWords.push(`${String(gone)} × ${line.sku_code}`);
    }
    let journalId: string | null = null;
    if (receivedCost > 0n || missingCost > 0n) {
      // Other receivables carries no party, so the claim names its courier in the memo.
      const courier =
        exchangeOrder?.courier_id === null || exchangeOrder === undefined
          ? undefined
          : (await repo.couriersByIds(tx, orgId, [exchangeOrder.courier_id]))[0];
      const accounts = await this.accounts(tx, orgId, [
        'inventory',
        'goods_in_transit',
        ...(missingCost > 0n ? (['other_receivable'] as const) : []),
      ]);
      const posted = await this.ledger.post(
        tx,
        { orgId, userId: context.userId },
        orderExchangeReceivedDraft({
          takebackId: takeback.id,
          occurredAt,
          inventory: accounts('inventory'),
          goodsInTransit: accounts('goods_in_transit'),
          ...(missingCost > 0n ? { otherReceivable: accounts('other_receivable') } : {}),
          receivedCostPoisha: receivedCost,
          missingCostPoisha: missingCost,
          branchId: order.branch_id,
          memo,
          claimMemo:
            missingWords.length === 0
              ? null
              : `Courier claim${courier === undefined ? '' : ` (${courier.name})`}: not in exchange parcel ${takeback.exchange_order_no ?? ''}: ${missingWords.join(', ')}`.slice(
                  0,
                  500,
                ),
        }),
      );
      if (!posted.created) {
        throw new OrdersError('TAKEBACK_CLOSED', 'This exchange has already been received.');
      }
      journalId = posted.journalId;
    }
    for (const line of ownLines) {
      const counts = got.get(line.sku_id);
      await takebacks.setLineReceived(tx, {
        orgId,
        takebackId: takeback.id,
        orderLineId: line.order_line_id,
        receivedQty: counts === undefined ? 0 : counts.sellable + counts.damaged,
      });
    }
    if (
      !(await takebacks.markTakebackReceived(tx, {
        orgId,
        id: takeback.id,
        by: context.userId,
        valuePoisha: BigInt(takeback.credit_poisha ?? '0'),
        owedPoisha: BigInt(takeback.leftover_poisha ?? '0'),
        chargePoisha: 0n,
        journalId,
      }))
    ) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This exchange changed while it was received.');
    }
    // The leftover the swap recorded is the buyer's now, as the agent chose (ledger audit W3).
    const leftover = BigInt(takeback.leftover_poisha ?? '0');
    const refundId = await this.credit.creditOnReceipt(tx, {
      orgId,
      customerId: takeback.customer_id,
      takebackId: takeback.id,
      owedPoisha: leftover,
      refundChoice: takeback.refund_choice === 'refund' ? 'refund' : 'credit',
      by: context.userId,
      ...(takeback.exchange_order_id === null
        ? {}
        : { exchangeOrderId: takeback.exchange_order_id }),
    });
    await this.audit.record(tx, {
      orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'order.exchange_received',
      entityType: 'order',
      entityId: order.id,
      before: { takebackId: takeback.id, status: 'open' },
      after: {
        takebackId: takeback.id,
        status: 'received',
        journalId,
        pieces: [...got.values()].reduce((sum, c) => sum + c.sellable + c.damaged, 0),
        ...(missingWords.length === 0 ? {} : { missing: missingWords.join(', ') }),
      },
      request,
    });
    // D-1064: the order screens and the hub hear it, as for a customer return's receipt.
    await emit(
      tx,
      'order.takeback_received',
      {
        id: order.id,
        orderNo: order.order_no,
        takebackId: takeback.id,
        at: occurredAt.toISOString(),
        deliveredAt: iso(order.delivered_at),
      },
      { orgId },
    );
    return {
      takebackId: takeback.id,
      orderStatus: order.status,
      journalId,
      refundId,
      allBack: missingWords.length === 0,
      owedPoisha: leftover.toString(),
    };
  }

  // --- the hub ---------------------------------------------------------------------------

  /** The open take-back of an order, for the return station (D-1054). */
  async openForStation(
    tx: Tx,
    orgId: string,
    orderId: string,
  ): Promise<StationTakeback | undefined> {
    const row =
      (await takebacks.openTakebackOfOrder(tx, orgId, orderId)) ??
      (await this.openExchangeByItsOrder(tx, orgId, orderId));
    return row === undefined ? undefined : this.stationView(tx, orgId, row);
  }

  /**
   * An exchange opened at the station by its order's (B's) label (D-1057): while B is on its way
   * (the station refuses it, with the reason), and once B is delivered whole (its rider's bag
   * holds the old pieces). A partly delivered B's own label opens B's courier return; the old
   * pieces are then opened by the original's number or label.
   */
  private async openExchangeByItsOrder(
    tx: Tx,
    orgId: string,
    exchangeOrderId: string,
  ): Promise<takebacks.TakebackRow | undefined> {
    const row = await takebacks.takebackOfExchangeOrder(tx, orgId, exchangeOrderId);
    if (row?.status !== 'open') return undefined;
    if (row.swapped_at === null) return row;
    const exchangeOrder = await repo.orderById(tx, orgId, exchangeOrderId);
    return exchangeOrder?.status === 'delivered' ? row : undefined;
  }

  /** One take-back as the station reads it, whatever its status. */
  async forStation(
    tx: Tx,
    orgId: string,
    takebackId: string,
  ): Promise<StationTakeback | undefined> {
    const row = await takebacks.takebackById(tx, orgId, takebackId);
    return row === undefined ? undefined : this.stationView(tx, orgId, row);
  }

  /**
   * The pieces are in (D-1054), in the caller's transaction: the return station's, which locked
   * the order first, as every receipt does. The order, then the take-back: the agent's routes
   * lock in the same order, so a cancel racing a receipt waits for it and is then told.
   */
  async receive(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    takebackId: string,
    input: TakebackReceiptInput,
  ): Promise<TakebackReceived> {
    const orgId = context.orgId;
    const peek = await takebacks.takebackById(tx, orgId, takebackId);
    if (peek === undefined) throw new OrdersError('TAKEBACK_NOT_FOUND', 'No such return.');
    const order = await repo.orderForUpdate(tx, orgId, peek.order_id);
    if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
    const takeback = await takebacks.takebackById(tx, orgId, takebackId, { forUpdate: true });
    if (takeback?.status !== 'open') {
      throw new OrdersError(
        'TAKEBACK_CLOSED',
        `This return is already ${takeback?.status ?? 'gone'}.`,
      );
    }
    if (takeback.kind === 'exchange') {
      return this.receiveExchange(tx, context, request, order, takeback, input);
    }
    const occurredAt = new Date();
    const memo = `Order ${order.order_no} customer return`;
    const [lines, ownLines] = await Promise.all([
      repo.orderLines(tx, orgId, order.id),
      takebacks.takebackLines(tx, orgId, [takebackId]),
    ]);

    // The station counts by SKU; the take-back by order line. An order has one line per SKU.
    const lineOfSku = new Map(ownLines.map((line) => [line.sku_id, line.order_line_id]));
    const damagedOf = new Map<string, number>();
    const received: { orderLineId: string; qty: number }[] = [];
    for (const entry of input.lines) {
      const orderLineId = lineOfSku.get(entry.skuId);
      if (
        orderLineId === undefined ||
        !Number.isSafeInteger(entry.sellableQty) ||
        !Number.isSafeInteger(entry.damagedQty) ||
        entry.sellableQty < 0 ||
        entry.damagedQty < 0
      ) {
        throw new OrdersError(
          'TAKEBACK_LINES_INVALID',
          'One of those items is not part of this return.',
        );
      }
      received.push({ orderLineId, qty: entry.sellableQty + entry.damagedQty });
      damagedOf.set(entry.skuId, (damagedOf.get(entry.skuId) ?? 0) + entry.damagedQty);
    }
    const receipt = receiveTakeback({
      lines: lineStates(lines),
      takeback: ownLines.map((line) => ({ orderLineId: line.order_line_id, qty: line.qty })),
      received,
      orderDiscountPoisha: poisha(orderLevelDiscount(order, lines)),
      chargePoisha: poisha(BigInt(takeback.charge_poisha)),
      // What the buyer never paid is never owed back (D-1060).
      collectionDifferencePoisha: await this.collectionDifference(tx, orgId, order),
    });

    // The pieces back on the shelf at their dispatch cost, the damaged ones on the damaged shelf.
    const sellable: { skuId: string; qty: number; dispatchUnitCostPoisha: Poisha }[] = [];
    const damaged: { skuId: string; qty: number; dispatchUnitCostPoisha: Poisha }[] = [];
    for (const line of receipt.lines) {
      const hurt = Math.min(damagedOf.get(line.skuId) ?? 0, line.qty);
      if (line.qty - hurt > 0) {
        sellable.push({
          skuId: line.skuId,
          qty: line.qty - hurt,
          dispatchUnitCostPoisha: line.dispatchUnitCostPoisha,
        });
      }
      if (hurt > 0) {
        damaged.push({
          skuId: line.skuId,
          qty: hurt,
          dispatchUnitCostPoisha: line.dispatchUnitCostPoisha,
        });
      }
    }
    let costPoisha: Poisha = ZERO;
    const batches = [
      {
        condition: 'sellable',
        lines: sellable,
        locationId:
          sellable.length === 0 ? null : await this.transitions.locationFor(tx, context, order),
      },
      {
        condition: 'damaged',
        lines: damaged,
        locationId:
          damaged.length === 0
            ? null
            : await this.damagedShelf(tx, context, input.damagedLocationId),
      },
    ];
    for (const batch of batches) {
      if (batch.locationId === null) continue;
      const moved = await this.inventory.receiveCustomerReturn(
        tx,
        { orgId, userId: context.userId },
        {
          orderId: order.id,
          locationId: batch.locationId,
          occurredAt,
          lines: batch.lines,
          memo,
          dedupeScope: `order_takeback:${takebackId}:${batch.condition}`,
        },
      );
      const value = poisha(BigInt(moved.valuePoisha));
      if (value > 0n && moved.movementIds.length === 0) {
        // The take-back's status guards its receipt, so only a replay can find these written.
        throw new OrdersError('TAKEBACK_CLOSED', 'These pieces are already back in stock.');
      }
      costPoisha = add(costPoisha, value);
    }

    // The journal: the movements' own value, so the two cannot disagree (as the exchange's).
    let journalId: string | null = null;
    if (receipt.valuePoisha > 0n || costPoisha > 0n) {
      const accounts = await this.accounts(tx, orgId, [
        'sales_revenue',
        'sales_discounts',
        'customer_advance',
        'delivery_charge_income',
        'inventory',
        'cogs',
      ]);
      const posted = await this.ledger.post(
        tx,
        { orgId, userId: context.userId },
        orderCustomerReturnDraft({
          takebackId,
          occurredAt,
          salesRevenue: accounts('sales_revenue'),
          ...(receipt.collectionSharePoisha === 0n
            ? {}
            : { salesDiscounts: accounts('sales_discounts') }),
          customerAdvance: accounts('customer_advance'),
          deliveryIncome: accounts('delivery_charge_income'),
          inventory: accounts('inventory'),
          cogs: accounts('cogs'),
          valuePoisha: receipt.valuePoisha,
          collectionSharePoisha: receipt.collectionSharePoisha,
          chargePoisha: receipt.chargePoisha,
          costPoisha,
          branchId: order.branch_id,
          memo,
        }),
      );
      if (!posted.created) {
        throw new OrdersError('TAKEBACK_CLOSED', 'This return has already been received.');
      }
      journalId = posted.journalId;
    }

    for (const line of receipt.lines) {
      await repo.setLineFulfilment(tx, {
        orgId,
        orderId: order.id,
        skuId: line.skuId,
        deliveredQty: line.deliveredQty,
        returnedQty: line.returnedQty,
      });
    }
    const got = new Map<string, number>();
    for (const entry of received) {
      got.set(entry.orderLineId, (got.get(entry.orderLineId) ?? 0) + entry.qty);
    }
    for (const line of ownLines) {
      await takebacks.setLineReceived(tx, {
        orgId,
        takebackId,
        orderLineId: line.order_line_id,
        receivedQty: got.get(line.order_line_id) ?? 0,
      });
    }
    // The buyer's lifetime value loses what they gave back; their returned count stays a count
    // of parcels that came back undelivered (D-1054).
    await this.customers.applyStats(tx, orgId, order.customer_id, {
      ltvPoisha: sub(ZERO, receipt.valuePoisha),
    });
    await takebacks.recordCustomerReturnReason(tx, {
      orgId,
      orderId: order.id,
      reasonCode: takeback.return_reason,
      note: takeback.note,
      businessDate: businessDate(occurredAt),
      recordedBy: context.userId,
    });
    if (
      !(await takebacks.markTakebackReceived(tx, {
        orgId,
        id: takebackId,
        by: context.userId,
        // What the buyer paid for the pieces: what the return card shows as their value.
        valuePoisha: receipt.paidValuePoisha,
        owedPoisha: receipt.owedPoisha,
        chargePoisha: receipt.chargePoisha,
        journalId,
      }))
    ) {
      throw new OrdersError('TAKEBACK_CLOSED', 'This return changed while it was received.');
    }
    const refundId = await this.credit.creditOnReceipt(tx, {
      orgId,
      // The buyer who gave the pieces back (W1): a buyer change is refused while it is open.
      customerId: takeback.customer_id,
      takebackId,
      owedPoisha: receipt.owedPoisha,
      refundChoice: takeback.refund_choice === 'refund' ? 'refund' : 'credit',
      by: context.userId,
    });
    let orderStatus = order.status;
    if (customerReturnMovesOrder(order.status as OrderStatus, receipt.allBack)) {
      const moved = await this.transitions.move(tx, context, request, order, 'customer_return', {
        occurredAt,
        takebackReceipt: true,
      });
      orderStatus = moved.result.to;
    }
    await this.audit.record(tx, {
      orgId,
      actorUserId: context.userId,
      operation: 'update',
      action: 'order.customer_return_received',
      entityType: 'order',
      entityId: order.id,
      before: { takebackId, status: 'open', orderStatus: order.status },
      after: {
        takebackId,
        status: 'received',
        orderStatus,
        journalId,
        refundId,
        valuePoisha: receipt.valuePoisha.toString(),
        collectionSharePoisha: receipt.collectionSharePoisha.toString(),
        chargePoisha: receipt.chargePoisha.toString(),
        owedPoisha: receipt.owedPoisha.toString(),
        pieces: received.reduce((sum, entry) => sum + entry.qty, 0),
      },
      request,
    });
    await emit(
      tx,
      'order.takeback_received',
      {
        id: order.id,
        orderNo: order.order_no,
        takebackId,
        at: occurredAt.toISOString(),
        deliveredAt: iso(order.delivered_at),
      },
      { orgId },
    );
    return {
      takebackId,
      orderStatus,
      journalId,
      refundId,
      allBack: receipt.allBack,
      owedPoisha: receipt.owedPoisha.toString(),
    };
  }

  /** The courier's answer to a pickup request, from its job (D-1058). */
  async recordPickupOutcome(
    tx: Tx,
    orgId: string,
    takebackId: string,
    outcome: {
      readonly state: 'requested' | 'refused' | 'failed';
      readonly ref?: string | null;
      readonly message?: string | null;
    },
  ): Promise<boolean> {
    const before = await takebacks.takebackById(tx, orgId, takebackId);
    const message =
      outcome.message === undefined || outcome.message === null
        ? null
        : outcome.message.slice(0, 500);
    const written = await takebacks.setCourierRequest(tx, {
      orgId,
      id: takebackId,
      state: outcome.state,
      ref: outcome.ref ?? null,
      message,
    });
    if (written && before !== undefined) {
      // The courier's answer, on the record like the agent's ask (ledger audit note).
      await this.audit.record(tx, {
        orgId,
        actorUserId: 'system:courier',
        operation: 'update',
        action: 'order.customer_return_pickup_answered',
        entityType: 'order',
        entityId: before.order_id,
        before: { takebackId, courierRequestState: before.courier_request_state },
        after: {
          takebackId,
          courierRequestState: outcome.state,
          ref: outcome.ref ?? null,
          message,
        },
      });
    }
    return written;
  }

  /** Whether an order has a take-back open or received: M58 leaves such an order alone. */
  async hasLiveTakeback(tx: Tx, orgId: string, orderId: string): Promise<boolean> {
    return takebacks.hasLiveTakeback(tx, orgId, orderId);
  }

  // --- the pieces ------------------------------------------------------------------------

  /**
   * An act on an open take-back: its order locked in the desk's act scope and past the owner's
   * gate, then the take-back itself, so a receipt at the station (which locks the order first)
   * and an agent's change never both go through.
   */
  private async actOnOpen(
    context: ActiveContext,
    request: AuditableRequest,
    takebackId: string,
    act: (tx: Tx, order: repo.OrderRow, takeback: takebacks.TakebackRow) => Promise<void>,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const peek = await takebacks.takebackById(tx, context.orgId, takebackId);
        if (peek === undefined) throw new OrdersError('TAKEBACK_NOT_FOUND', 'No such return.');
        const order = await this.lockForAct(tx, context, request, peek.order_id).catch(
          (error: unknown) => {
            // A take-back of an order out of the caller's scope does not exist for them.
            if (error instanceof OrdersError && error.code === 'ORDER_NOT_FOUND') {
              throw new OrdersError('TAKEBACK_NOT_FOUND', 'No such return.');
            }
            throw error;
          },
        );
        const takeback = await takebacks.takebackById(tx, context.orgId, takebackId, {
          forUpdate: true,
        });
        if (takeback?.status !== 'open') {
          throw new OrdersError(
            'TAKEBACK_CLOSED',
            `This return is already ${takeback?.status.replaceAll('_', ' ') ?? 'gone'}.`,
          );
        }
        await act(tx, order, takeback);
        return this.orderView(tx, context.orgId, order);
      }),
    );
  }

  private async lockForAct(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    orderId: string,
  ): Promise<repo.OrderRow> {
    assertTakebackRole(context);
    const order = await repo.lockOrderInScope(
      tx,
      context.orgId,
      orderId,
      deskActScopeSql(context, request),
    );
    if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
    await this.gate.check(tx, context, request, order, 'takeback');
    return order;
  }

  /** Queue the courier's pickup request, or mark it to be booked by hand (D-1058). */
  private async askCourier(
    tx: Tx,
    context: ActiveContext,
    orderId: string,
    takebackId: string,
  ): Promise<void> {
    const port = this.courier.current();
    const asked =
      port?.requestReturnPickup === undefined
        ? ({ queued: false, message: BY_HAND } as const)
        : await port.requestReturnPickup(
            tx,
            { orgId: context.orgId, userId: context.userId },
            { orderId, takebackId },
          );
    if (!asked.queued) {
      await takebacks.setCourierRequest(tx, {
        orgId: context.orgId,
        id: takebackId,
        state: 'refused',
        message: asked.message.slice(0, 500),
      });
    }
  }

  /**
   * What the order's collections left in Sales discounts and its received take-backs have not
   * taken back (D-1060): a rider's short collection (debit) or over-collection (credit), as the
   * delivery, a partial return or a review booked it. Read through the ledger's API, never its
   * tables (invariant 12). Only these journals touch Sales discounts on an order.
   */
  private async collectionDifference(
    tx: Tx,
    orgId: string,
    order: { readonly id: string },
  ): Promise<Poisha> {
    const journals = [
      ...(await this.ledger.liveJournalsOf(tx, orgId, { type: 'order', id: order.id })),
    ];
    for (const row of await takebacks.takebacksOfOrder(tx, orgId, order.id)) {
      // An exchange's swap took its share back as it happened (D-1056), before its receipt.
      if (row.status !== 'received' && row.swapped_at === null) continue;
      const own = await this.ledger.liveJournalsOf(tx, orgId, {
        type: 'order_takeback',
        id: row.id,
      });
      // A door's `refused` and `door` are its exchange order's (D-1072, ledger audit W1).
      journals.push(...own.filter((journal) => !EXCHANGE_ORDER_EVENTS.has(journal.event)));
    }
    // The door of the exchange this order went out as: its pieces refused there and its short.
    const asExchange = await takebacks.takebackOfExchangeOrder(tx, orgId, order.id);
    if (asExchange !== undefined && asExchange.swapped_at !== null) {
      const door = await this.ledger.liveJournalsOf(tx, orgId, {
        type: 'order_takeback',
        id: asExchange.id,
      });
      journals.push(...door.filter((journal) => EXCHANGE_ORDER_EVENTS.has(journal.event)));
    }
    let difference = 0n;
    for (const journal of journals) {
      for (const line of await this.ledger.journalLines(tx, orgId, journal.id)) {
        if (line.subtype === 'sales_discounts') difference += line.debitPoisha - line.creditPoisha;
      }
    }
    return poisha(difference);
  }

  private async reviewOpen(tx: Tx, orgId: string, orderId: string): Promise<boolean> {
    const port = this.courier.current();
    if (port?.reviewOpen === undefined) return false;
    return port.reviewOpen(tx, orgId, orderId);
  }

  /** The damaged shelf named, if it is one, else the brand's (§7). */
  private async damagedShelf(
    tx: Tx,
    context: ActiveContext,
    named: string | undefined,
  ): Promise<string> {
    if (named === undefined) return this.transitions.damagedLocation(tx, context);
    const place = await repo.locationKind(tx, context.orgId, named);
    if (place?.kind !== 'damaged') {
      throw new OrdersError('STOCK_LOCATION_INVALID', 'That is not a damaged-stock location.');
    }
    return named;
  }

  private async accounts(
    tx: Tx,
    orgId: string,
    subtypes: readonly AccountSubtype[],
  ): Promise<(subtype: AccountSubtype) => PostingAccount> {
    const found = await this.transitions.accountsFor(tx, orgId, subtypes);
    return (subtype) => {
      const account = found.get(subtype);
      if (account === undefined) {
        throw new OrdersError(
          'LEDGER_ACCOUNT_NOT_FOUND',
          `This organization has no ${subtype} account.`,
        );
      }
      return account;
    };
  }

  private async stationView(
    tx: Tx,
    orgId: string,
    row: takebacks.TakebackRow,
  ): Promise<StationTakeback> {
    const lines = await takebacks.takebackLines(tx, orgId, [row.id]);
    return {
      id: row.id,
      orderId: row.order_id,
      orderNo: row.order_no,
      kind: row.kind,
      status: row.status,
      how: row.how,
      returnReason: row.return_reason,
      exchangeOrderId: row.exchange_order_id,
      exchangeOrderNo: row.exchange_order_no,
      swapped: row.swapped_at !== null,
      lines: lines.map((line) => ({
        orderId: line.order_id,
        skuId: line.sku_id,
        skuCode: line.sku_code,
        qty: line.qty,
        receivedQty: line.received_qty,
      })),
    };
  }

  /** The order page's returns card: what may be opened, and each take-back with its pieces. */
  private async orderView(tx: Tx, orgId: string, order: repo.OrderRow) {
    const [rows, lines, names, balance] = await Promise.all([
      takebacks.takebacksOfOrder(tx, orgId, order.id),
      repo.orderLines(tx, orgId, order.id),
      this.iam.nameBook(tx, orgId),
      takebacks.creditBalance(tx, orgId, order.customer_id),
    ]);
    const [ownLines, refundRows] = await Promise.all([
      takebacks.takebackLines(
        tx,
        orgId,
        rows.map((row) => row.id),
      ),
      takebacks.refunds(tx, orgId, { customerId: order.customer_id, limit: 50 }),
    ]);
    let refusal: string | null = null;
    try {
      assertTakebackOpenable({
        status: order.status as OrderStatus,
        deliveredPieces: lines.reduce((sum, line) => sum + line.delivered_qty, 0),
        openTakeback: rows.some((row) => row.status === 'open'),
        reviewOpen: await this.reviewOpen(tx, orgId, order.id),
      });
    } catch (error) {
      if (!(error instanceof TakebackError)) throw error;
      refusal = error.message;
    }
    const name = (id: string | null) => (id === null ? null : { id, name: names.get(id) ?? null });
    return {
      orderId: order.id,
      canOpen: refusal === null,
      refusal,
      deliveryChargePoisha: order.delivery_charge_poisha,
      /** D-1060: the collections' shortfall (or excess) the return page's figures take off. */
      collectionDifferencePoisha: (await this.collectionDifference(tx, orgId, order)).toString(),
      buyerCreditPoisha: balance.toString(),
      lines: lines
        .filter((line) => line.delivered_qty > 0)
        .map((line) => ({
          orderLineId: line.id,
          skuId: line.sku_id,
          skuCode: line.sku_code,
          productName: line.product_name,
          deliveredQty: line.delivered_qty,
        })),
      items: rows.map((row) => {
        const refund = refundRows.find((entry) => entry.takeback_id === row.id);
        return {
          id: row.id,
          kind: row.kind,
          status: row.status,
          how: row.how,
          returnReason: row.return_reason,
          note: row.note,
          chargePoisha: row.charge_poisha,
          refundChoice: row.refund_choice,
          courierRequest:
            row.courier_request_state === null
              ? null
              : {
                  state: row.courier_request_state,
                  ref: row.courier_request_ref,
                  message: row.courier_request_message,
                },
          pickupConsignmentNo: row.pickup_consignment_no,
          valuePoisha: row.value_poisha,
          owedPoisha: row.owed_poisha,
          journalId: row.journal_id,
          exchangeOrderId: row.exchange_order_id,
          exchangeOrderNo: row.exchange_order_no,
          creditPoisha: row.credit_poisha,
          swappedAt: iso(row.swapped_at),
          leftoverPoisha: row.leftover_poisha,
          refund:
            refund === undefined
              ? null
              : { id: refund.id, status: refund.status, amountPoisha: refund.amount_poisha },
          openedBy: name(row.opened_by),
          openedAt: iso(row.opened_at),
          closedBy: name(row.closed_by),
          closedAt: iso(row.closed_at),
          lines: ownLines
            .filter((line) => line.takeback_id === row.id)
            .map((line) => ({
              orderLineId: line.order_line_id,
              // D-1072: a piece of the exchange parcel itself, refused at the door.
              fromExchangeOrder: line.order_id !== row.order_id,
              skuId: line.sku_id,
              skuCode: line.sku_code,
              productName: line.product_name,
              qty: line.qty,
              receivedQty: line.received_qty,
            })),
        };
      }),
    };
  }
}

/** The original order of an exchange being attached (D-1070), as the domain's check reads it. */
function originalFacts(order: repo.OrderRow) {
  return {
    id: order.id,
    orderNo: order.order_no,
    customerId: order.customer_id,
    createdAt: new Date(order.created_at),
  };
}

/** The order's lines as the take-back rules read them; the dispatch cost stays server-side. */
function lineStates(lines: readonly repo.OrderLineRow[]): TakebackLineState[] {
  return lines.map((line) => ({
    orderLineId: line.id,
    skuId: line.sku_id,
    qty: line.qty,
    deliveredQty: line.delivered_qty,
    returnedQty: line.returned_qty,
    unitPricePoisha: poisha(BigInt(line.unit_price_poisha)),
    lineDiscountPoisha: poisha(BigInt(line.discount_poisha)),
    dispatchUnitCostPoisha: poisha(BigInt(line.dispatch_unit_cost_poisha ?? '0')),
  }));
}

/**
 * Whether an attach asks for the door (D-1072): pieces of the exchange order back, or what its
 * rider collected. The attach then reads the parcel first and decides with what the courier owes.
 */
function isDoorSettlement(input: ExchangeAttachInput): boolean {
  return (input.exchangeReturnLines?.length ?? 0) > 0 || input.collectedPoisha !== undefined;
}

/**
 * The journals of an exchange's take-back that are its exchange order's own (D-1072): the pieces
 * of it refused at the door and what its rider did not collect. Its collection difference counts
 * them; the original's does not.
 */
const EXCHANGE_ORDER_EVENTS: ReadonlySet<string> = new Set(['refused', 'door']);
