import { Injectable } from '@nestjs/common';
import type { Tx } from '@elysium/db';

/**
 * Other work a person holds, shown on the team board beside their open orders (M58, D-1043).
 *
 * Courier outcome reviews are the courier module's, and it reads orders through `ORDERS_API`, so
 * it cannot be imported here: it registers its loads at startup, as it registers its booking port
 * (`courier-booking.port.ts`). Unregistered is none.
 */
export interface BoardLoads {
  /** Open reviews each person holds, and how many open ones nobody holds yet. */
  reviewLoads(
    tx: Tx,
    orgId: string,
  ): Promise<{ readonly held: ReadonlyMap<string, number>; readonly waiting: number }>;
}

@Injectable()
export class BoardLoadsRegistry {
  private source: BoardLoads | null = null;

  register(source: BoardLoads): void {
    this.source = source;
  }

  async reviewLoads(tx: Tx, orgId: string): ReturnType<BoardLoads['reviewLoads']> {
    return this.source === null
      ? { held: new Map(), waiting: 0 }
      : this.source.reviewLoads(tx, orgId);
  }
}
