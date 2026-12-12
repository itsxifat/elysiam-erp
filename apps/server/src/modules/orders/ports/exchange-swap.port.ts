import { Injectable } from '@nestjs/common';
import type { Tx } from '@elysium/db';

import type { AuditableRequest } from '../../../platform/audit/audit.interceptor.js';
import type { ActiveContext } from '../../../platform/http/context.js';
import type { OrderRow } from '../orders.repository.js';

/**
 * A courier exchange's two moments, heard in the exchange order's own transitions (M59, D-1056).
 *
 * The exchange order (B) moves through `TransitionsService.move` like any order, and the exchange
 * itself is the take-backs' (`TakebacksService`), which moves the original (A) through the same
 * service. The take-backs register here rather than being injected into the transitions, which
 * they already depend on. Unregistered, nothing happens: a B delivered with no swap would leave
 * its credit unfunded, so `OrdersModule` registers it on start.
 */
/** One exchange swapped, as `afterDelivery` reads it. */
export interface ExchangeSwap {
  readonly takebackId: string;
  /**
   * The exchange's share of B's advance column, read before the delivery's effects: its column
   * less the verified advances it holds then. Read after them, an advance the delivery used up
   * is `applied` and no longer held, and its money would look like exchange credit (ledger audit
   * C1).
   */
  readonly exchangeCreditPoisha: bigint;
}

export interface ExchangeSwapHandler {
  /**
   * B is being delivered, before its own delivery journal: A's old pieces are with B's rider, so
   * their sale is reversed into the buyer's credit and A moves to `exchange`. Returns the swap,
   * for `afterDelivery`, or null when B carries no exchange waiting to swap.
   */
  beforeDelivery(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    exchangeOrder: OrderRow,
    at: Date,
  ): Promise<ExchangeSwap | null>;
  /** After B's delivery applied its advance: what it left of the credit goes to the balance. */
  afterDelivery(
    tx: Tx,
    context: ActiveContext,
    exchangeOrder: OrderRow,
    swap: ExchangeSwap,
    appliedPoisha: bigint,
  ): Promise<void>;
  /** B was cancelled or is coming back undelivered: the exchange is called off, nothing posted. */
  callOff(
    tx: Tx,
    context: ActiveContext,
    exchangeOrder: OrderRow,
    to: string,
    at: Date,
  ): Promise<void>;
}

@Injectable()
export class ExchangeSwapRegistry {
  private handler: ExchangeSwapHandler | undefined;

  register(handler: ExchangeSwapHandler): void {
    this.handler = handler;
  }

  current(): ExchangeSwapHandler | undefined {
    return this.handler;
  }
}
