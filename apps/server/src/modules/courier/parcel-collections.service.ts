import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { Tx } from '@elysium/db';

import {
  ParcelCollectionRegistry,
  type ParcelCollection,
} from '../orders/ports/parcel-collection.port.js';
import * as courierRepo from './courier.repository.js';
import * as reviewsRepo from './reviews.repository.js';

/**
 * What the courier owes for an order's parcel, for an exchange settled at the door (D-1072), and
 * lowering it by an adjustment beside the delivery's figure (M58's `collection_adjustments`, never
 * an edit), so the statement import and the COD reconciliation expect what the rider collected.
 */
@Injectable()
export class ParcelCollectionsService implements ParcelCollection, OnModuleInit {
  constructor(private readonly registry: ParcelCollectionRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collectionOf(
    tx: Tx,
    input: Parameters<ParcelCollection['collectionOf']>[1],
  ): ReturnType<ParcelCollection['collectionOf']> {
    const found = await courierRepo.consignmentByOrder(tx, input.orgId, input.orderId);
    if (found === undefined) return null;
    // The parcel first, as the webhook, the statement import and a review take it.
    const parcel =
      input.lock === false
        ? found
        : await courierRepo.consignmentForUpdate(tx, input.orgId, found.id);
    if (parcel === undefined) return null;
    return {
      consignmentId: parcel.id,
      courierId: parcel.courier_id,
      owedPoisha: await reviewsRepo.owedFor(tx, input.orgId, parcel.id),
      // Posted, or matched on a statement not posted yet (ledger audit C1, as M58's reviews):
      // its approval relieves the figure it matched, so nothing may change it underneath.
      settled:
        parcel.settlement_id !== null ||
        (await courierRepo.hasMatchedStatement(tx, input.orgId, parcel.id)),
    };
  }

  async lower(tx: Tx, input: Parameters<ParcelCollection['lower']>[1]): Promise<void> {
    if (input.amountPoisha <= 0n) {
      throw new Error('a parcel’s collection is lowered by a positive amount');
    }
    await reviewsRepo.insertAdjustment(tx, {
      orgId: input.orgId,
      consignmentId: input.consignmentId,
      reviewId: null,
      amountPoisha: -input.amountPoisha,
      effectiveOn: input.effectiveOn,
      reason: input.reason.slice(0, 500),
      createdBy: input.createdBy,
    });
  }
}
