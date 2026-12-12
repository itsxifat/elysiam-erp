import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { Tx } from '@elysium/db';

import { BoardLoadsRegistry, type BoardLoads } from '../orders/ports/board-loads.port.js';
import * as repo from './reviews.repository.js';

/**
 * This module's answer to the team board's "what else does each person hold?" (M58, D-1043): the
 * open outcome reviews each holds and the ones waiting for someone. The orders module cannot read
 * `courier.*` (invariant 12), so this registers itself in its registry at startup.
 */
@Injectable()
export class ReviewBoardBinding implements BoardLoads, OnModuleInit {
  constructor(private readonly registry: BoardLoadsRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async reviewLoads(tx: Tx, orgId: string) {
    const [held, waiting] = await Promise.all([
      repo.openLoads(tx, orgId),
      repo.waitingReviewCount(tx, orgId),
    ]);
    return { held, waiting };
  }
}
