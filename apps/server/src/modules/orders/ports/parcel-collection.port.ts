import { Injectable } from '@nestjs/common';
import type { Tx } from '@elysium/db';

/**
 * What a courier owes for an order's parcel, and lowering it (D-1072): an exchange settled at the
 * door whose rider collected less than the parcel's delivery booked, because its COD was cut at the
 * courier by phone.
 *
 * The parcels and their collection adjustments (M58, D-1041) are the courier module's, and the
 * courier module imports this one, so it registers here, as the handover guard does. The orders
 * module books the journal; the courier module writes the adjustment in the same transaction, so
 * the statement import expects what the rider collected. Unregistered: no parcel is known, and a
 * door settlement that changes a collection is refused.
 */
export interface ParcelCollection {
  /**
   * The order's parcel, locked first (the courier module's lock order: the parcel, then the
   * order), with what the courier owes for it now and whether a statement holds it: posted, or
   * matched on one not posted yet, whose approval relieves the figure it matched.
   */
  collectionOf(
    tx: Tx,
    input: {
      readonly orgId: string;
      readonly orderId: string;
      /** Left out, locked; false for a screen's read. */
      readonly lock?: boolean;
    },
  ): Promise<{
    readonly consignmentId: string;
    readonly courierId: string;
    readonly owedPoisha: bigint;
    readonly settled: boolean;
  } | null>;

  /** The courier owes `amountPoisha` less for the parcel (never zero), dated `effectiveOn`. */
  lower(
    tx: Tx,
    input: {
      readonly orgId: string;
      readonly consignmentId: string;
      readonly amountPoisha: bigint;
      readonly effectiveOn: string;
      readonly reason: string;
      readonly createdBy: string;
    },
  ): Promise<void>;
}

@Injectable()
export class ParcelCollectionRegistry {
  private collection: ParcelCollection | undefined;

  register(collection: ParcelCollection): void {
    this.collection = collection;
  }

  async collectionOf(
    tx: Tx,
    input: Parameters<ParcelCollection['collectionOf']>[1],
  ): ReturnType<ParcelCollection['collectionOf']> {
    return (await this.collection?.collectionOf(tx, input)) ?? null;
  }

  async lower(tx: Tx, input: Parameters<ParcelCollection['lower']>[1]): Promise<void> {
    if (this.collection === undefined) {
      throw new Error('no courier module is registered to lower a parcel’s collection');
    }
    await this.collection.lower(tx, input);
  }
}
