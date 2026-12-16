import { api } from '../../api.js';
import type { OrderStatus } from './api.js';
import type { ReturnReason } from './returns-logic.js';
import { ackHeaders } from './owner-ack.js';

/**
 * Returns after delivery and buyer credit over HTTP (M59), typed to what
 * `takebacks.controller.ts` returns. Hand-written for the reason `api.ts` gives. Every amount is
 * a decimal string of poisha, and `<Money>` takes it as it is. A take-back is the owner's act
 * (D-710): the order's writes carry the go-ahead when the person gave it.
 */

export const CUSTOMER_RETURN_HOW = ['courier_pickup', 'customer_sends', 'in_hand'] as const;
export type CustomerReturnHow = (typeof CUSTOMER_RETURN_HOW)[number];
export type TakebackHow = CustomerReturnHow | 'exchange_parcel';
export type TakebackStatus = 'open' | 'received' | 'cancelled' | 'called_off';
export type RefundChoice = 'refund' | 'credit';
export type CourierRequestState = 'queued' | 'requested' | 'refused' | 'failed';
export type BuyerRefundStatus = 'requested' | 'paid' | 'cancelled';
export type CreditEntryKind =
  | 'return_credit'
  | 'exchange_leftover'
  | 'applied'
  | 'released'
  | 'refund_requested'
  | 'refund_cancelled';

interface Person {
  readonly id: string;
  readonly name: string | null;
}

export interface TakebackRow {
  readonly id: string;
  readonly kind: 'customer_return' | 'exchange';
  readonly status: TakebackStatus;
  readonly how: TakebackHow;
  readonly returnReason: ReturnReason;
  readonly note: string | null;
  readonly chargePoisha: string;
  readonly refundChoice: RefundChoice | null;
  readonly courierRequest: {
    readonly state: CourierRequestState;
    readonly ref: string | null;
    readonly message: string | null;
  } | null;
  readonly pickupConsignmentNo: string | null;
  /** Set once received: what the pieces were worth, and what the buyer is owed for them. */
  readonly valuePoisha: string | null;
  readonly owedPoisha: string | null;
  readonly journalId: string | null;
  readonly exchangeOrderId: string | null;
  /** M59 (D-1056), an exchange's: its order, the credit it opened with, when the parcel was
   * delivered and what the buyer was left of the credit then. */
  readonly exchangeOrderNo: string | null;
  readonly creditPoisha: string | null;
  readonly swappedAt: string | null;
  readonly leftoverPoisha: string | null;
  readonly refund: {
    readonly id: string;
    readonly status: BuyerRefundStatus;
    readonly amountPoisha: string;
  } | null;
  readonly openedBy: Person | null;
  readonly openedAt: string;
  readonly closedBy: Person | null;
  readonly closedAt: string | null;
  readonly lines: readonly {
    readonly orderLineId: string;
    /** D-1072: a piece of the exchange order itself, refused at its door. */
    readonly fromExchangeOrder?: boolean;
    readonly skuId: string;
    readonly skuCode: string;
    readonly productName: string;
    readonly qty: number;
  }[];
}

export interface OrderTakebacks {
  readonly orderId: string;
  readonly canOpen: boolean;
  /** Why a customer return cannot be opened now, in the server's words; null when it can. */
  readonly refusal: string | null;
  readonly deliveryChargePoisha: string;
  /** D-1060: what the rider collected short (or over) that no return has taken back yet. */
  readonly collectionDifferencePoisha: string;
  readonly buyerCreditPoisha: string;
  readonly items: readonly TakebackRow[];
}

export function orderTakebacks(orderId: string): Promise<OrderTakebacks> {
  return api.get(`/v1/orders/${orderId}/takebacks`);
}

export interface CustomerReturnInput {
  readonly lines: readonly { readonly orderLineId: string; readonly qty: number }[];
  readonly returnReason: ReturnReason;
  readonly note?: string;
  readonly how: CustomerReturnHow;
  readonly chargePoisha?: string;
  readonly refundChoice: RefundChoice;
}

export function openCustomerReturn(
  orderId: string,
  input: CustomerReturnInput,
  ack?: boolean,
): Promise<OrderTakebacks> {
  return api.post(`/v1/orders/${orderId}/customer-returns`, input, ackHeaders(ack));
}

/** M59 (D-1056): the pieces coming back, the new pieces, and their parcel's delivery charge. */
export interface ExchangeInput {
  readonly returnLines: readonly { readonly orderLineId: string; readonly qty: number }[];
  readonly returnReason: ReturnReason;
  readonly note?: string;
  readonly lines: readonly {
    readonly skuId: string;
    readonly qty: number;
    readonly unitPricePoisha?: string;
    readonly discountPoisha?: string;
  }[];
  readonly deliveryChargePoisha?: string;
  readonly refundChoice: RefundChoice;
}

export interface ExchangeOpened {
  readonly originalOrderId: string;
  readonly takebackId: string;
  readonly exchangeOrder: { readonly id: string; readonly orderNo: string };
  readonly creditPoisha: string;
  readonly creditUsedPoisha: string;
}

export function openExchange(
  orderId: string,
  input: ExchangeInput,
  ack?: boolean,
): Promise<ExchangeOpened> {
  return api.post(`/v1/orders/${orderId}/exchange`, input, ackHeaders(ack));
}

/**
 * D-1070: an order the buyer had after this one, which may have been sent as its exchange before
 * exchanges existed. `refusal` says why it cannot be attached, in the server's words.
 */
export interface ExchangeCandidate {
  readonly id: string;
  readonly orderNo: string;
  readonly status: OrderStatus;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly itemsPoisha: string;
  readonly discountPoisha: string;
  /** The discount on the order as a whole: what can have been the exchange's credit. */
  readonly orderDiscountPoisha: string;
  readonly deliveryChargePoisha: string;
  readonly codAmountPoisha: string;
  readonly notes: string | null;
  readonly assignedTo: string | null;
  readonly lines: readonly {
    readonly orderLineId: string;
    readonly skuId: string;
    readonly skuCode: string;
    readonly productName: string;
    readonly qty: number;
    readonly deliveredQty: number;
    readonly returnedQty: number;
    readonly unitPricePoisha: string;
    readonly discountPoisha: string;
  }[];
  /** D-1072: what the courier owes for its parcel now; null with no courier parcel. */
  readonly courierOwedPoisha: string | null;
  /** A courier statement has settled the parcel: what its rider collected is on it. */
  readonly courierSettled: boolean;
  readonly refusal: string | null;
}

export function exchangeCandidates(
  orderId: string,
): Promise<{ readonly orderId: string; readonly items: readonly ExchangeCandidate[] }> {
  return api.get(`/v1/orders/${orderId}/exchange-candidates`);
}

export interface ExchangeAttachInput {
  readonly exchangeOrderId: string;
  readonly returnLines: readonly { readonly orderLineId: string; readonly qty: number }[];
  readonly returnReason: ReturnReason;
  readonly note?: string;
  /** How much of its discount was the credit; left out, as much as it can be. */
  readonly creditUsedPoisha?: string;
  readonly refundChoice: RefundChoice;
  /** D-1072, settled at the door: its own pieces the buyer refused there. */
  readonly exchangeReturnLines?: readonly { readonly orderLineId: string; readonly qty: number }[];
  /** D-1072: what its rider collected, when the COD was cut at the courier by phone. */
  readonly collectedPoisha?: string;
}

export function attachExchange(
  orderId: string,
  input: ExchangeAttachInput,
  ack?: boolean,
): Promise<OrderTakebacks> {
  return api.post(`/v1/orders/${orderId}/exchange-attach`, input, ackHeaders(ack));
}

export function cancelTakeback(id: string, reason: string, ack?: boolean): Promise<OrderTakebacks> {
  return api.post(`/v1/order-takebacks/${id}/cancel`, { reason }, ackHeaders(ack));
}

export function setRefundChoice(
  id: string,
  refundChoice: RefundChoice,
  ack?: boolean,
): Promise<OrderTakebacks> {
  return api.post(`/v1/order-takebacks/${id}/refund-choice`, { refundChoice }, ackHeaders(ack));
}

export function setPickup(
  id: string,
  consignmentNo: string | null,
  ack?: boolean,
): Promise<OrderTakebacks> {
  return api.post(`/v1/order-takebacks/${id}/pickup`, { consignmentNo }, ackHeaders(ack));
}

export function askPickupAgain(id: string, ack?: boolean): Promise<OrderTakebacks> {
  return api.post(`/v1/order-takebacks/${id}/pickup-request`, {}, ackHeaders(ack));
}

// --- buyer credit (D-1055) -----------------------------------------------------------------

export interface BuyerRefundRow {
  readonly id: string;
  readonly customer: { readonly id: string; readonly name: string; readonly phone: string };
  readonly takebackId: string | null;
  readonly orderId: string | null;
  readonly orderNo: string | null;
  readonly amountPoisha: string;
  readonly status: BuyerRefundStatus;
  readonly requestedBy: Person;
  readonly requestedAt: string;
  readonly walletAccountId: string | null;
  readonly journalId: string | null;
  readonly refundRef: string | null;
  readonly closedBy: Person | null;
  readonly closedAt: string | null;
}

export interface BuyerCredit {
  readonly customerId: string;
  readonly balancePoisha: string;
  readonly entries: readonly {
    readonly id: string;
    readonly kind: CreditEntryKind;
    readonly amountPoisha: string;
    readonly orderId: string | null;
    readonly orderNo: string | null;
    readonly takebackId: string | null;
    readonly refundId: string | null;
    readonly by: Person;
    readonly at: string;
  }[];
  readonly refunds: readonly BuyerRefundRow[];
}

export interface OrderCredit {
  readonly orderId: string;
  readonly buyerCreditPoisha: string;
  readonly advancePaidPoisha: string;
  readonly codAmountPoisha: string;
  readonly balancePoisha: string;
}

export function buyerCredit(customerId: string): Promise<BuyerCredit> {
  return api.get(`/v1/customers/${customerId}/credit`);
}

export function requestBuyerRefund(customerId: string, amountPoisha: string): Promise<BuyerCredit> {
  return api.post(`/v1/customers/${customerId}/credit/refunds`, { amountPoisha });
}

export function applyCreditToOrder(
  orderId: string,
  amountPoisha: string,
  ack?: boolean,
): Promise<OrderCredit> {
  return api.post(`/v1/orders/${orderId}/buyer-credit`, { amountPoisha }, ackHeaders(ack));
}

export function removeCreditFromOrder(
  orderId: string,
  amountPoisha: string,
  ack?: boolean,
): Promise<OrderCredit> {
  return api.post(`/v1/orders/${orderId}/buyer-credit/remove`, { amountPoisha }, ackHeaders(ack));
}

export function buyerRefunds(
  status: BuyerRefundStatus,
): Promise<{ items: readonly BuyerRefundRow[] }> {
  return api.get(`/v1/buyer-refunds?status=${status}`);
}

export function payBuyerRefund(
  id: string,
  input: { readonly walletAccountId: string; readonly refundRef?: string },
): Promise<BuyerRefundRow> {
  return api.post(`/v1/buyer-refunds/${id}/pay`, input);
}

export function cancelBuyerRefund(id: string, reason: string): Promise<BuyerRefundRow> {
  return api.post(`/v1/buyer-refunds/${id}/cancel`, { reason });
}
