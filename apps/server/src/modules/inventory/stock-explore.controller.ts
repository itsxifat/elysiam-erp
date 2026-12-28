import { BadRequestException, Controller, Get, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { RequireAbility } from '../../platform/auth/abilities.js';
import { requireContext } from '../../platform/http/context.js';
import { stockExploreQuerySchema } from './stock-explore.schemas.js';
import { StockExploreService } from './stock-explore.service.js';

/**
 * `GET /v1/inventory/stock/explore` (D-1076): the detailed stock view. `read Stock`, under the
 * caller's row scope as the stock page applies it; the stock value is a cost field, so a role
 * without `read Cost` never receives it (invariant 5).
 */
@Controller('v1/inventory')
export class StockExploreController {
  constructor(private readonly explorer: StockExploreService) {}

  @RequireAbility('read', 'Stock')
  @Get('stock/explore')
  async explore(@Req() request: FastifyRequest, @Query() query: unknown) {
    const parsed = stockExploreQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
    return this.explorer.explore(requireContext(request), request, parsed.data);
  }
}
