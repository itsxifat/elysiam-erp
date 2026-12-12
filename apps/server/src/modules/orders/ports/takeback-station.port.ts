import { Injectable } from '@nestjs/common';
import type { Tx } from '@elysium/db';

/**
 * Whether the return station has started on a take-back's pieces (M59, ledger audit W6).
 *
 * A customer return the agent cancels books nothing. Once the station has opened its pieces
 * (a session exists, perhaps with scans and a camera recording) they are in the hub, and a cancel
 * would leave them there unbooked, the buyer never credited and the session open for good. The
 * sessions are the packing module's and packing reads orders through `ORDERS_API`, so it
 * registers here, as the handover guard does. Unregistered says no.
 */
export interface TakebackStation {
  hasStarted(
    tx: Tx,
    input: { readonly orgId: string; readonly orderId: string; readonly takebackId: string },
  ): Promise<boolean>;
}

@Injectable()
export class TakebackStationRegistry {
  private station: TakebackStation | undefined;

  register(station: TakebackStation): void {
    this.station = station;
  }

  async hasStarted(tx: Tx, input: Parameters<TakebackStation['hasStarted']>[1]): Promise<boolean> {
    return (await this.station?.hasStarted(tx, input)) ?? false;
  }
}
