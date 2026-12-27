import { Injectable } from '@nestjs/common';
import type { Tx } from '@elysium/db';

import type { AuditableRequest } from '../../../platform/audit/audit.interceptor.js';
import type { ActiveContext } from '../../../platform/http/context.js';

/**
 * How far the return station got with a take-back's pieces (M59, ledger audit W6; D-1071).
 *
 * - `none`: the station has not opened them.
 * - `unfinished`: it opened the bag but has not scanned every piece back and closed it.
 * - `finished`: every piece the return expects is scanned back and the bag is closed.
 *
 * A customer return the agent cancels books nothing. W6 refused the cancel as soon as the station
 * had opened the pieces; the owner's rule (D-1071, 2026-12-16) refuses it only once the inspection
 * is finished, when only the station's Receive may end it. An unfinished inspection is cancelled
 * with the return, in the agent's transaction, so it never stays open for good. The sessions are
 * the packing module's and packing reads orders through `ORDERS_API`, so it registers here, as
 * the handover guard does. Unregistered says `none`.
 */
export interface TakebackInspection {
  readonly state: 'none' | 'unfinished' | 'finished';
  /**
   * Pieces already scanned back at the station (accepted less taken out). A cancel leaves them on
   * the hub's table and out of stock, so the cancel and the station both record how many.
   */
  readonly piecesScanned: number;
}

const NONE: TakebackInspection = { state: 'none', piecesScanned: 0 };

export interface TakebackStation {
  inspectionOf(
    tx: Tx,
    input: {
      readonly orgId: string;
      readonly orderId: string;
      readonly takebackId: string;
      /** What the return expects back, per SKU. */
      readonly lines: readonly { readonly skuId: string; readonly qty: number }[];
    },
  ): Promise<TakebackInspection>;

  /**
   * An order's own pieces scanned back into its courier return's inspection and not received yet,
   * per SKU (accepted less taken out; D-1073). They are on the hub's table and still booked as the
   * buyer's, and once the order is no return any more nothing can receive them.
   */
  unreceivedPieces(
    tx: Tx,
    input: { readonly orgId: string; readonly orderId: string },
  ): Promise<readonly { readonly skuId: string; readonly qty: number }[]>;

  /** Cancel a cancelled take-back's unfinished inspection: its bag stops recording. */
  cancelInspection(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    input: {
      readonly orderId: string;
      readonly takebackId: string;
      readonly piecesScanned: number;
    },
  ): Promise<void>;
}

@Injectable()
export class TakebackStationRegistry {
  private station: TakebackStation | undefined;

  register(station: TakebackStation): void {
    this.station = station;
  }

  async inspectionOf(
    tx: Tx,
    input: Parameters<TakebackStation['inspectionOf']>[1],
  ): Promise<TakebackInspection> {
    return (await this.station?.inspectionOf(tx, input)) ?? NONE;
  }

  async unreceivedPieces(
    tx: Tx,
    input: Parameters<TakebackStation['unreceivedPieces']>[1],
  ): Promise<readonly { readonly skuId: string; readonly qty: number }[]> {
    return (await this.station?.unreceivedPieces(tx, input)) ?? [];
  }

  async cancelInspection(
    tx: Tx,
    context: ActiveContext,
    request: AuditableRequest,
    input: Parameters<TakebackStation['cancelInspection']>[3],
  ): Promise<void> {
    await this.station?.cancelInspection(tx, context, request, input);
  }
}
