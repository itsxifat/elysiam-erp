import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  reviewAssignSchema,
  reviewCallSchema,
  reviewChoicesSchema,
  reviewListQuerySchema,
} from '@elysium/contracts';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { RequireAbility } from '../../platform/auth/abilities.js';
import { scopeHasNoRowDimension } from '../../platform/auth/scope.js';
import { requireContext } from '../../platform/http/context.js';
import { ReviewOffersService } from './review-offers.service.js';
import { OutcomeReviewsService } from './reviews.service.js';

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
  return parsed.data;
}

const idSchema = z.string().uuid('No such review.');

/** M41's uniform header (`x-acknowledge-owner: 1`): act on a review someone else holds. */
function acknowledgedIn(headers: Readonly<Record<string, unknown>>): boolean {
  const value = headers['x-acknowledge-owner'];
  return value === '1' || value === 'true';
}
const auditable = (request: FastifyRequest): AuditableRequest =>
  request as unknown as AuditableRequest;

/**
 * M58's courier outcome reviews over HTTP (D-1037 to D-1045).
 *
 * Reading the queue and a review is `read Order`; working one (taking it, calling, pricing,
 * saving) is `update Order`, the same grant that records a delivery by hand; handing one to
 * someone, redoing a done one and the backfill are `update OrderWorkflow`, the supervisors'.
 */
@Controller('v1/courier')
export class OutcomeReviewsController {
  constructor(
    private readonly reviews: OutcomeReviewsService,
    private readonly offers: ReviewOffersService,
  ) {}

  @RequireAbility('read', 'Order')
  @Get('reviews')
  async list(@Req() request: FastifyRequest, @Query() query: unknown) {
    return this.reviews.list(requireContext(request), request, parse(reviewListQuerySchema, query));
  }

  @RequireAbility('update', 'Order')
  @Get('reviews/offers/mine')
  async myOffers(@Req() request: FastifyRequest) {
    return this.offers.mine(requireContext(request), request);
  }

  @RequireAbility('update', 'Order')
  @Post('reviews/offers/:offerId/accept')
  async acceptOffer(@Req() request: FastifyRequest, @Param('offerId') offerId: string) {
    return this.offers.accept(
      requireContext(request),
      auditable(request),
      parse(idSchema, offerId),
    );
  }

  @RequireAbility('update', 'Order')
  @Post('reviews/offers/:offerId/decline')
  async declineOffer(@Req() request: FastifyRequest, @Param('offerId') offerId: string) {
    return this.offers.decline(
      requireContext(request),
      auditable(request),
      parse(idSchema, offerId),
    );
  }

  /** D-1045: a review for every parcel reported partly delivered or coming back without one. */
  @RequireAbility('update', 'OrderWorkflow')
  @Post('reviews/backfill')
  async backfill(@Req() request: FastifyRequest) {
    scopeHasNoRowDimension(request, 'the backfill covers the whole brand, for its supervisors');
    return this.reviews.backfill(requireContext(request).orgId);
  }

  @RequireAbility('read', 'Order')
  @Get('reviews/:id')
  async detail(@Req() request: FastifyRequest, @Param('id') id: string) {
    return this.reviews.detail(requireContext(request), request, parse(idSchema, id));
  }

  @RequireAbility('update', 'Order')
  @Post('reviews/:id/claim')
  async claim(@Req() request: FastifyRequest, @Param('id') id: string) {
    return this.reviews.claim(requireContext(request), auditable(request), parse(idSchema, id));
  }

  @RequireAbility('update', 'Order')
  @Post('reviews/:id/release')
  async release(@Req() request: FastifyRequest, @Param('id') id: string) {
    return this.reviews.assign(
      requireContext(request),
      auditable(request),
      parse(idSchema, id),
      null,
      false,
    );
  }

  @RequireAbility('update', 'OrderWorkflow')
  @Post('reviews/:id/assign')
  async assign(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(reviewAssignSchema, body);
    return this.reviews.assign(
      requireContext(request),
      auditable(request),
      parse(idSchema, id),
      input.userId,
      true,
    );
  }

  @RequireAbility('update', 'Order')
  @Post('reviews/:id/calls')
  async logCall(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.reviews.logCall(
      requireContext(request),
      auditable(request),
      parse(idSchema, id),
      parse(reviewCallSchema, body),
      acknowledgedIn(request.headers),
    );
  }

  @RequireAbility('read', 'Order')
  @Post('reviews/:id/quote')
  async quote(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.reviews.quote(
      requireContext(request),
      request,
      parse(idSchema, id),
      parse(reviewChoicesSchema, body),
    );
  }

  @RequireAbility('update', 'Order')
  @Post('reviews/:id/save')
  async save(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.reviews.save(
      requireContext(request),
      auditable(request),
      parse(idSchema, id),
      parse(reviewChoicesSchema, body),
      acknowledgedIn(request.headers),
    );
  }

  @RequireAbility('read', 'Order')
  @Get('orders/:orderId/reviews')
  async ofOrder(@Req() request: FastifyRequest, @Param('orderId') orderId: string) {
    return this.reviews.ofOrder(requireContext(request), request, parse(idSchema, orderId));
  }

  /** An org admin redoes the order's done review, or opens one for an order that has none. */
  @RequireAbility('update', 'OrderWorkflow')
  @Post('orders/:orderId/reviews/redo')
  async redo(@Req() request: FastifyRequest, @Param('orderId') orderId: string) {
    return this.reviews.redo(requireContext(request), auditable(request), parse(idSchema, orderId));
  }
}
