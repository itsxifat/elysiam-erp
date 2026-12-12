import { Inject, Injectable } from '@nestjs/common';
import type { BuyerRefundPayInput, BuyerRefundsQuery } from '@elysium/contracts/takebacks';
import { withOrg, type Tx } from '@elysium/db';
import { sql, type SQL } from 'drizzle-orm';
import {
  acceptsAdvanceClaim,
  assertCreditUse,
  buyerCreditRoom,
  buyerCreditSpent,
  buyerRefundDraft,
  mayWorkTakebacks,
  normalizeTransactionRef,
  poisha,
  type AccountSubtype,
  type OrderStatus,
  type PostingAccount,
} from '@elysium/domain';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { scopeWhere } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { IAM_API, type IamApi } from '../iam/iam.api.js';
import { LEDGER_API, type LedgerApi } from '../ledger/ledger.api.js';
import { CustomersService } from './customers.service.js';
import { mapOrderErrors, OrdersError } from './orders.errors.js';
import * as repo from './orders.repository.js';
import { deskActScopeSql } from './orders.scope.js';
import { OwnershipGate } from './ownership.gate.js';
import { CourierBookingRegistry } from './ports/courier-booking.port.js';
import * as takebacks from './takebacks.repository.js';

/** The order desk's, never the hub's nor marketing's (ledger audit W5). */
export function assertTakebackRole(context: ActiveContext): void {
  if (!mayWorkTakebacks(context.roles, context.isSuperAdmin)) {
    throw new OrdersError(
      'FORBIDDEN',
      'Customer returns and buyer credit are worked by the order desk: sales, a branch manager or an admin.',
    );
  }
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/**
 * What the brand owes a buyer, and how it is spent or paid back (M59, D-1055).
 *
 * A customer return's receipt leaves the buyer owed the pieces' value less the return charge, in
 * Customer advance. That is buyer credit: a balance per buyer, never below zero, moved only beside
 * an append-only entry that explains it (the database checks the two agree at commit). Three
 * people touch it, and the split is the control, as for an advance (D-013):
 *
 * - **The agent** puts credit on a later order (its advance, so its COD falls), takes it off
 *   again before the parcel moves, asks accounts to refund some of it, or cancels a refund that
 *   is not paid yet (the buyer would rather keep it as credit).
 * - **Accounts** pays a refund from the wallet the money left: Dr Customer advance / Cr Wallet,
 *   the same as an advance's refund (D-232), with no approval. The money was already the buyer's,
 *   and the take-back that owed it was the agent's decision on the record.
 * - **The order's own transitions** end it: a delivery spends what it applied, a cancel or a
 *   return gives back what it did not. Never forfeited, never paid out by an order's ending.
 */
@Injectable()
export class BuyerCreditService {
  constructor(
    @Inject(LEDGER_API) private readonly ledger: LedgerApi,
    @Inject(IAM_API) private readonly iam: IamApi,
    private readonly audit: AuditService,
    private readonly courier: CourierBookingRegistry,
    private readonly gate: OwnershipGate,
    private readonly customers: CustomersService,
  ) {}

  // --- reading ---------------------------------------------------------------------------

  /** A buyer's credit: the balance, its latest moves and their refunds. */
  async creditOf(context: ActiveContext, request: object, customerId: string) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        await this.customers.assertVisible(tx, context, request, customerId);
        return this.creditView(tx, context.orgId, customerId);
      }),
    );
  }

  // --- the agent -------------------------------------------------------------------------

  /** Put some of the buyer's credit on their order as its advance: the COD falls by as much. */
  async useOnOrder(
    context: ActiveContext,
    request: AuditableRequest,
    orderId: string,
    amountPoisha: bigint,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const order = await this.lockForCredit(tx, context, request, orderId);
        const balance = await takebacks.creditBalance(tx, context.orgId, order.customer_id);
        assertCreditUse({
          amountPoisha: poisha(amountPoisha),
          balancePoisha: poisha(balance),
          roomPoisha: buyerCreditRoom({
            netItemsPoisha: poisha(BigInt(order.items_poisha) - BigInt(order.discount_poisha)),
            deliveryChargePoisha: poisha(BigInt(order.delivery_charge_poisha)),
            advancePaidPoisha: poisha(BigInt(order.advance_paid_poisha)),
          }),
        });
        const taken = await takebacks.takeCredit(tx, {
          orgId: context.orgId,
          customerId: order.customer_id,
          amountPoisha,
        });
        if (!taken) {
          throw new OrdersError(
            'BUYER_CREDIT_INVALID',
            'The buyer’s credit changed while you looked at it. Reload and try again.',
          );
        }
        await takebacks.insertCreditEntry(tx, {
          orgId: context.orgId,
          customerId: order.customer_id,
          kind: 'applied',
          amountPoisha: -amountPoisha,
          orderId: order.id,
          by: context.userId,
        });
        if (
          !(await takebacks.applyBuyerCredit(tx, { orgId: context.orgId, orderId, amountPoisha }))
        ) {
          throw new OrdersError(
            'ORDER_TOTAL_INVALID',
            'That is more credit than this order will now collect.',
          );
        }
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'order.buyer_credit_used',
          entityType: 'order',
          entityId: order.id,
          before: { codAmountPoisha: order.cod_amount_poisha },
          after: { amountPoisha: amountPoisha.toString(), customerId: order.customer_id },
          request,
        });
        return this.orderCreditView(tx, context.orgId, order.id);
      }),
    );
  }

  /** Take credit back off the order before the parcel moves: the COD rises again. */
  async removeFromOrder(
    context: ActiveContext,
    request: AuditableRequest,
    orderId: string,
    amountPoisha: bigint,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const order = await this.lockForCredit(tx, context, request, orderId);
        if (
          !(await takebacks.removeBuyerCredit(tx, { orgId: context.orgId, orderId, amountPoisha }))
        ) {
          throw new OrdersError(
            'BUYER_CREDIT_INVALID',
            'This order does not hold that much of the buyer’s credit.',
          );
        }
        await takebacks.addCredit(tx, {
          orgId: context.orgId,
          customerId: order.customer_id,
          amountPoisha,
        });
        await takebacks.insertCreditEntry(tx, {
          orgId: context.orgId,
          customerId: order.customer_id,
          kind: 'released',
          amountPoisha,
          orderId: order.id,
          by: context.userId,
        });
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'order.buyer_credit_removed',
          entityType: 'order',
          entityId: order.id,
          before: { codAmountPoisha: order.cod_amount_poisha },
          after: { amountPoisha: amountPoisha.toString(), customerId: order.customer_id },
          request,
        });
        return this.orderCreditView(tx, context.orgId, order.id);
      }),
    );
  }

  /** Ask accounts to pay some of the buyer's credit back (D-1055). */
  async requestRefund(
    context: ActiveContext,
    request: AuditableRequest,
    customerId: string,
    amountPoisha: bigint,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        assertTakebackRole(context);
        await this.customers.assertVisible(tx, context, request, customerId);
        const refundId = await this.moveToRefund(tx, {
          orgId: context.orgId,
          customerId,
          takebackId: null,
          amountPoisha,
          by: context.userId,
        });
        if (refundId === null) {
          throw new OrdersError(
            'BUYER_CREDIT_INVALID',
            'The buyer does not have that much credit.',
          );
        }
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'create',
          action: 'customer.credit_refund_requested',
          entityType: 'customer',
          entityId: customerId,
          after: { refundId, amountPoisha: amountPoisha.toString() },
          request,
        });
        return this.creditView(tx, context.orgId, customerId);
      }),
    );
  }

  /** A refund not paid after all: its amount goes back on the buyer's credit. */
  async cancelRefund(
    context: ActiveContext,
    request: AuditableRequest,
    refundId: string,
    reason: string,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        assertTakebackRole(context);
        const peek = await takebacks.refundById(tx, context.orgId, refundId);
        if (peek === undefined) throw new OrdersError('BUYER_REFUND_NOT_FOUND', 'No such refund.');
        await this.customers.assertVisible(tx, context, request, peek.customer_id);
        const refund = await takebacks.refundById(tx, context.orgId, refundId, { forUpdate: true });
        if (refund?.status !== 'requested') {
          throw new OrdersError(
            'BUYER_REFUND_CLOSED',
            `This refund is already ${refund?.status ?? 'gone'}.`,
          );
        }
        if (
          !(await takebacks.markRefundCancelled(tx, {
            orgId: context.orgId,
            id: refundId,
            by: context.userId,
          }))
        ) {
          throw new OrdersError(
            'BUYER_REFUND_CLOSED',
            'This refund changed while you looked at it.',
          );
        }
        const amount = BigInt(refund.amount_poisha);
        await takebacks.addCredit(tx, {
          orgId: context.orgId,
          customerId: refund.customer_id,
          amountPoisha: amount,
        });
        await takebacks.insertCreditEntry(tx, {
          orgId: context.orgId,
          customerId: refund.customer_id,
          kind: 'refund_cancelled',
          amountPoisha: amount,
          refundId,
          by: context.userId,
        });
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'buyer_refund.cancelled',
          entityType: 'customer',
          entityId: refund.customer_id,
          before: { refundId, status: 'requested' },
          after: { refundId, status: 'cancelled', reason, amountPoisha: refund.amount_poisha },
          request,
        });
        return this.creditView(tx, context.orgId, refund.customer_id);
      }),
    );
  }

  // --- accounts --------------------------------------------------------------------------

  /** Refunds for accounts to pay: the requested ones first. */
  async refundQueue(context: ActiveContext, request: object, query: BuyerRefundsQuery) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const [rows, names] = await Promise.all([
          takebacks.refunds(tx, context.orgId, {
            status: query.status,
            limit: query.limit,
            scope: refundScope(request),
          }),
          this.iam.nameBook(tx, context.orgId),
        ]);
        return { items: rows.map((row) => refundView(row, names)) };
      }),
    );
  }

  /** The money went back to the buyer: Dr Customer advance / Cr Wallet (D-1055). */
  async payRefund(
    context: ActiveContext,
    request: AuditableRequest,
    refundId: string,
    input: BuyerRefundPayInput,
  ) {
    return mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const refund = await takebacks.refundById(tx, context.orgId, refundId, {
          forUpdate: true,
          scope: refundScope(request),
        });
        if (refund === undefined) {
          throw new OrdersError('BUYER_REFUND_NOT_FOUND', 'No such refund.');
        }
        if (refund.status !== 'requested') {
          throw new OrdersError('BUYER_REFUND_CLOSED', `This refund is already ${refund.status}.`);
        }
        // An exchange's leftover is paid once its old pieces are at the return station (ledger
        // audit W3): a customer return owes nothing before its receipt, and a bag that arrives
        // short is a claim on the courier, not cash already paid out.
        if (refund.takeback_id !== null) {
          const takeback = await takebacks.takebackById(tx, context.orgId, refund.takeback_id);
          if (takeback?.kind === 'exchange' && takeback.status === 'open') {
            throw new OrdersError(
              'TAKEBACK_NOT_ALLOWED',
              `The old pieces of ${takeback.order_no} have not reached the return station yet: pay this refund once they are received there.`,
            );
          }
        }
        const refundRef =
          input.refundRef === undefined ? null : normalizeTransactionRef(input.refundRef);
        if (input.refundRef !== undefined && refundRef === null) {
          throw new OrdersError('ADVANCE_INVALID', 'That does not look like a transaction id.');
        }
        const wallet = await this.walletAccount(tx, context.orgId, input.walletAccountId);
        const posted = await this.ledger.post(
          tx,
          { orgId: context.orgId, userId: context.userId },
          buyerRefundDraft({
            refundId,
            occurredAt: new Date(),
            customerAdvance: await this.account(tx, context.orgId, 'customer_advance'),
            wallet,
            amountPoisha: poisha(BigInt(refund.amount_poisha)),
            branchId: null,
            memo: `Refund to ${refund.customer_name}${refund.order_no === null ? '' : ` (order ${refund.order_no})`}`.slice(
              0,
              500,
            ),
          }),
        );
        if (!posted.created) {
          throw new OrdersError('IDEMPOTENCY_CONFLICT', 'This refund has already been posted.');
        }
        const marked = await takebacks.markRefundPaid(tx, {
          orgId: context.orgId,
          id: refundId,
          by: context.userId,
          walletAccountId: wallet.accountId,
          journalId: posted.journalId,
          refundRef,
        });
        if (!marked) {
          throw new OrdersError(
            'BUYER_REFUND_CLOSED',
            'This refund changed while you looked at it.',
          );
        }
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'update',
          action: 'buyer_refund.paid',
          entityType: 'customer',
          entityId: refund.customer_id,
          before: { refundId, status: 'requested' },
          after: {
            refundId,
            status: 'paid',
            amountPoisha: refund.amount_poisha,
            walletAccountId: wallet.accountId,
            journalId: posted.journalId,
          },
          request,
        });
        const [paid, names] = await Promise.all([
          takebacks.refundById(tx, context.orgId, refundId),
          this.iam.nameBook(tx, context.orgId),
        ]);
        if (paid === undefined) throw new Error('a paid refund could not be read back');
        return refundView(paid, names);
      }),
    );
  }

  // --- inside other transactions ---------------------------------------------------------

  /**
   * A take-back's receipt owes the buyer `owed` (D-1054): it goes on their credit, and into a
   * refund for accounts when the agent chose a refund. Returns the refund's id, if one was made.
   */
  async creditOnReceipt(
    tx: Tx,
    input: {
      readonly orgId: string;
      readonly customerId: string;
      readonly takebackId: string;
      readonly owedPoisha: bigint;
      readonly refundChoice: 'refund' | 'credit';
      readonly by: string;
      /**
       * M59 (D-1056): an exchange's leftover, what its parcel's delivery did not spend of the
       * credit, entered against the exchange order.
       */
      readonly exchangeOrderId?: string;
    },
  ): Promise<string | null> {
    if (input.owedPoisha <= 0n) return null;
    const credited = await takebacks.insertCreditEntry(tx, {
      orgId: input.orgId,
      customerId: input.customerId,
      kind: input.exchangeOrderId === undefined ? 'return_credit' : 'exchange_leftover',
      amountPoisha: input.owedPoisha,
      takebackId: input.takebackId,
      ...(input.exchangeOrderId === undefined ? {} : { orderId: input.exchangeOrderId }),
      by: input.by,
    });
    if (!credited) {
      // The take-back's status guards its receipt, so a second credit cannot reach here.
      throw new OrdersError('TAKEBACK_CLOSED', 'This return has already been received.');
    }
    await takebacks.addCredit(tx, {
      orgId: input.orgId,
      customerId: input.customerId,
      amountPoisha: input.owedPoisha,
    });
    if (input.refundChoice !== 'refund') return null;
    const refundId = await this.moveToRefund(tx, {
      orgId: input.orgId,
      customerId: input.customerId,
      takebackId: input.takebackId,
      amountPoisha: input.owedPoisha,
      by: input.by,
    });
    if (refundId === null) throw new Error('credit just added could not be moved to a refund');
    return refundId;
  }

  /** `apply_advances`' part for credit: what the delivery applied spends the credit first. */
  async spendOnDelivery(
    tx: Tx,
    orgId: string,
    order: repo.OrderRow,
    appliedPoisha: bigint,
  ): Promise<void> {
    const credit = BigInt(order.buyer_credit_poisha);
    if (credit === 0n) return;
    await takebacks.setBuyerCreditSpent(tx, {
      orgId,
      orderId: order.id,
      spentPoisha: buyerCreditSpent({
        appliedPoisha: poisha(appliedPoisha),
        buyerCreditPoisha: poisha(credit),
      }),
    });
  }

  /**
   * Pieces of a partly delivered order came back (ledger audit W4): the credit its delivery spent
   * on them goes back on the buyer's balance, in the same transaction as the journal that puts it
   * back in Customer advance (`orderPartialReturnDraft`'s credit line).
   */
  async releaseOnPartialReturn(
    tx: Tx,
    orgId: string,
    order: repo.OrderRow,
    amountPoisha: bigint,
    by: string,
  ): Promise<void> {
    if (amountPoisha <= 0n) return;
    if (!(await takebacks.unspendBuyerCredit(tx, { orgId, orderId: order.id, amountPoisha }))) {
      throw new OrdersError(
        'BUYER_CREDIT_INVALID',
        'This order spent less buyer credit than is being given back.',
      );
    }
    await takebacks.addCredit(tx, { orgId, customerId: order.customer_id, amountPoisha });
    await takebacks.insertCreditEntry(tx, {
      orgId,
      customerId: order.customer_id,
      kind: 'released',
      amountPoisha,
      orderId: order.id,
      by,
    });
  }

  /** `settle_advances`' part for credit: an order that ended gives back what it did not spend. */
  async releaseOnEnding(tx: Tx, orgId: string, order: repo.OrderRow, by: string): Promise<void> {
    if (BigInt(order.buyer_credit_poisha) === 0n) return;
    const released = await takebacks.releaseUnspentCredit(tx, { orgId, orderId: order.id });
    if (released === 0n) return;
    await takebacks.addCredit(tx, {
      orgId,
      customerId: order.customer_id,
      amountPoisha: released,
    });
    await takebacks.insertCreditEntry(tx, {
      orgId,
      customerId: order.customer_id,
      kind: 'released',
      amountPoisha: released,
      orderId: order.id,
      by,
    });
  }

  /** The buyer's credit and its moves, as the order page and the buyer's page show it. */
  async creditView(tx: Tx, orgId: string, customerId: string) {
    const [balance, entries, refunds, names] = await Promise.all([
      takebacks.creditBalance(tx, orgId, customerId),
      takebacks.creditEntries(tx, orgId, customerId, 50),
      takebacks.refunds(tx, orgId, { customerId, limit: 20 }),
      this.iam.nameBook(tx, orgId),
    ]);
    return {
      customerId,
      balancePoisha: balance.toString(),
      entries: entries.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        amountPoisha: entry.amount_poisha,
        orderId: entry.order_id,
        orderNo: entry.order_no,
        takebackId: entry.takeback_id,
        refundId: entry.refund_id,
        by: { id: entry.created_by, name: names.get(entry.created_by) ?? null },
        at: iso(entry.created_at),
      })),
      refunds: refunds.map((row) => refundView(row, names)),
    };
  }

  // --- the pieces ------------------------------------------------------------------------

  /** Credit moved into a refund for accounts to pay, or null when the buyer has not that much. */
  private async moveToRefund(
    tx: Tx,
    input: {
      readonly orgId: string;
      readonly customerId: string;
      readonly takebackId: string | null;
      readonly amountPoisha: bigint;
      readonly by: string;
    },
  ): Promise<string | null> {
    if (
      !(await takebacks.takeCredit(tx, {
        orgId: input.orgId,
        customerId: input.customerId,
        amountPoisha: input.amountPoisha,
      }))
    ) {
      return null;
    }
    const refundId = await takebacks.insertRefund(tx, {
      orgId: input.orgId,
      customerId: input.customerId,
      takebackId: input.takebackId,
      amountPoisha: input.amountPoisha,
      by: input.by,
    });
    await takebacks.insertCreditEntry(tx, {
      orgId: input.orgId,
      customerId: input.customerId,
      kind: 'refund_requested',
      amountPoisha: -input.amountPoisha,
      refundId,
      by: input.by,
    });
    return refundId;
  }

  /**
   * The order, locked in the desk's act scope and past the owner's gate, while its COD is still
   * ours to change: before the parcel moves and with no booking holding the old figure (D-236).
   */
  private async lockForCredit(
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
    // Credit is the buyer's advance: the owner's work, as recording an advance is (D-710).
    await this.gate.check(tx, context, request, order, 'advance');
    // M59 (D-1056): an exchange order's advance is the exchange's own credit, spent and left over
    // by its delivery; buyer credit beside it would make that split ambiguous.
    if (order.exchange_of_order_id !== null) {
      throw new OrdersError(
        'BUYER_CREDIT_INVALID',
        'This is an exchange order: it already carries the exchange’s credit. Use the buyer’s other credit on a separate order.',
      );
    }
    if (!acceptsAdvanceClaim(order.status as OrderStatus)) {
      throw new OrdersError(
        'BUYER_CREDIT_INVALID',
        `Credit is used only before an order is sent; this one is ${order.status.replaceAll('_', ' ')}.`,
      );
    }
    const courier = this.courier.current();
    if (courier !== undefined && (await courier.hasLiveParcel(tx, context.orgId, order.id))) {
      throw new OrdersError(
        'ADVANCE_PARCEL_IN_FLIGHT',
        'This parcel is booked with the COD the courier was given. Cancel the booking first, then use the credit.',
      );
    }
    return order;
  }

  private async orderCreditView(tx: Tx, orgId: string, orderId: string) {
    const order = await repo.orderById(tx, orgId, orderId);
    if (order === undefined) throw new OrdersError('ORDER_NOT_FOUND', 'No such order.');
    return {
      orderId: order.id,
      buyerCreditPoisha: order.buyer_credit_poisha,
      advancePaidPoisha: order.advance_paid_poisha,
      codAmountPoisha: order.cod_amount_poisha,
      balancePoisha: (await takebacks.creditBalance(tx, orgId, order.customer_id)).toString(),
    };
  }

  private async walletAccount(tx: Tx, orgId: string, id: string): Promise<PostingAccount> {
    const account = await repo.accountById(tx, orgId, id);
    if (!account?.subtype.startsWith('wallet_')) {
      throw new OrdersError(
        'LEDGER_ACCOUNT_NOT_FOUND',
        'That is not an active wallet of this brand.',
      );
    }
    return {
      accountId: account.id,
      subtype: account.subtype as AccountSubtype,
      branchId: account.branch_id,
    };
  }

  private async account(tx: Tx, orgId: string, subtype: AccountSubtype): Promise<PostingAccount> {
    const row = await repo.accountBySubtype(tx, orgId, subtype);
    if (row === undefined) {
      throw new OrdersError(
        'LEDGER_ACCOUNT_NOT_FOUND',
        `This organization has no ${subtype} account.`,
      );
    }
    return { accountId: row.id, subtype, branchId: row.branch_id };
  }
}

/**
 * Accounts' row scope over a refund: the branch of the order its take-back came from. A refund
 * asked from the buyer's page has no order, so a branch-scoped caller does not see it (fail
 * closed); accounts' own grant is the whole brand.
 */
function refundScope(request: object): SQL {
  return scopeWhere(request, { branchId: sql`o.branch_id` });
}

function refundView(row: takebacks.RefundRow, names: ReadonlyMap<string, string>) {
  return {
    id: row.id,
    customer: { id: row.customer_id, name: row.customer_name, phone: row.customer_phone },
    takebackId: row.takeback_id,
    orderId: row.order_id,
    orderNo: row.order_no,
    amountPoisha: row.amount_poisha,
    status: row.status,
    requestedBy: { id: row.requested_by, name: names.get(row.requested_by) ?? null },
    requestedAt: iso(row.requested_at),
    walletAccountId: row.wallet_account_id,
    journalId: row.journal_id,
    refundRef: row.refund_ref,
    closedBy:
      row.closed_by === null ? null : { id: row.closed_by, name: names.get(row.closed_by) ?? null },
    closedAt: iso(row.closed_at),
  };
}
