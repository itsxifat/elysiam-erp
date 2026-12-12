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
  buyerCreditRefundSchema,
  buyerCreditUseSchema,
  buyerRefundCancelSchema,
  buyerRefundPaySchema,
  buyerRefundsQuerySchema,
  customerReturnOpenSchema,
  exchangeAttachSchema,
  takebackCancelSchema,
  takebackPickupSchema,
  takebackRefundChoiceSchema,
} from '@elysium/contracts/takebacks';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';

import type { AuditableRequest } from '../../platform/audit/audit.interceptor.js';
import { RequireAbility } from '../../platform/auth/abilities.js';
import { requireContext } from '../../platform/http/context.js';
import { BuyerCreditService } from './buyer-credit.service.js';
import { orderIdSchema } from './orders.schemas.js';
import { TakebacksService } from './takebacks.service.js';

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
  return parsed.data;
}

const auditable = (request: FastifyRequest): AuditableRequest =>
  request as unknown as AuditableRequest;

/**
 * Customer returns after delivery, buyer credit and its refunds over HTTP (M59, D-1054, D-1055).
 *
 * Every route is a person's act at the brand; nothing here is offered to the buyer (the owner,
 * 2026-12-07). The grants are the control, as for advances (D-013):
 *
 * * **`update Order`** opens and changes a customer return, and puts the buyer's credit on an
 *   order or takes it off, on an order the caller may work (row scope, the owner's gate). None of
 *   these posts anything.
 * * **`update Customer`** asks accounts to refund some of a buyer's credit, or cancels a refund
 *   not paid yet; **`read Customer`** reads the credit.
 * * **`create Wallet`** sees the refunds and pays them: money leaving a wallet, against the
 *   journal posted with it (D-099), and `create Wallet` is accounts' (and super_admin's).
 *
 * The receipt is the return station's (`packing`), through `ORDERS_API`.
 */
@Controller('v1')
export class TakebacksController {
  constructor(
    private readonly takebacks: TakebacksService,
    private readonly credit: BuyerCreditService,
  ) {}

  @RequireAbility('read', 'Order')
  @Get('orders/:id/takebacks')
  async forOrder(@Req() request: FastifyRequest, @Param('id') id: string) {
    return this.takebacks.forOrder(requireContext(request), request, parse(orderIdSchema, id));
  }

  /** D-1070: the buyer's later orders this order's exchange may have been sent out as. */
  @RequireAbility('read', 'Order')
  @Get('orders/:id/exchange-candidates')
  async exchangeCandidates(@Req() request: FastifyRequest, @Param('id') id: string) {
    return this.takebacks.exchangeCandidates(
      requireContext(request),
      request,
      parse(orderIdSchema, id),
    );
  }

  /**
   * D-1070: attach an order sent out as this order's exchange before M59. It changes the other
   * order's money (its discount becomes the exchange's credit), hence `update Order` and the
   * owner's gate on both orders.
   */
  @RequireAbility('update', 'Order')
  @Post('orders/:id/exchange-attach')
  async attachExchange(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.takebacks.attachExchange(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      parse(exchangeAttachSchema, body),
    );
  }

  @RequireAbility('update', 'Order')
  @Post('orders/:id/customer-returns')
  async open(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.takebacks.openCustomerReturn(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      parse(customerReturnOpenSchema, body),
    );
  }

  @RequireAbility('update', 'Order')
  @Post('order-takebacks/:id/cancel')
  async cancel(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.takebacks.cancel(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      parse(takebackCancelSchema, body).reason,
    );
  }

  @RequireAbility('update', 'Order')
  @Post('order-takebacks/:id/refund-choice')
  async refundChoice(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.takebacks.setRefundChoice(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      parse(takebackRefundChoiceSchema, body).refundChoice,
    );
  }

  /** The pickup's consignment ID, when it was booked in the courier's own panel (D-1058). */
  @RequireAbility('update', 'Order')
  @Post('order-takebacks/:id/pickup')
  async pickup(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.takebacks.setPickup(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      parse(takebackPickupSchema, body).consignmentNo,
    );
  }

  /** Ask the courier for the pickup again, after it refused or the request failed. */
  @RequireAbility('update', 'Order')
  @Post('order-takebacks/:id/pickup-request')
  async pickupRequest(@Req() request: FastifyRequest, @Param('id') id: string) {
    return this.takebacks.askPickupAgain(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
    );
  }

  // --- buyer credit (D-1055) ---------------------------------------------------------------

  @RequireAbility('read', 'Customer')
  @Get('customers/:id/credit')
  async creditOf(@Req() request: FastifyRequest, @Param('id') id: string) {
    return this.credit.creditOf(requireContext(request), request, parse(orderIdSchema, id));
  }

  @RequireAbility('update', 'Customer')
  @Post('customers/:id/credit/refunds')
  async requestRefund(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.credit.requestRefund(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      BigInt(parse(buyerCreditRefundSchema, body).amountPoisha),
    );
  }

  @RequireAbility('update', 'Order')
  @Post('orders/:id/buyer-credit')
  async useCredit(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.credit.useOnOrder(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      BigInt(parse(buyerCreditUseSchema, body).amountPoisha),
    );
  }

  @RequireAbility('update', 'Order')
  @Post('orders/:id/buyer-credit/remove')
  async removeCredit(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.credit.removeFromOrder(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      BigInt(parse(buyerCreditUseSchema, body).amountPoisha),
    );
  }

  @RequireAbility('create', 'Wallet')
  @Get('buyer-refunds')
  async refunds(@Req() request: FastifyRequest, @Query() query: unknown) {
    return this.credit.refundQueue(
      requireContext(request),
      request,
      parse(buyerRefundsQuerySchema, query ?? {}),
    );
  }

  @RequireAbility('create', 'Wallet')
  @Post('buyer-refunds/:id/pay')
  async pay(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.credit.payRefund(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      parse(buyerRefundPaySchema, body),
    );
  }

  @RequireAbility('update', 'Customer')
  @Post('buyer-refunds/:id/cancel')
  async cancelRefund(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.credit.cancelRefund(
      requireContext(request),
      auditable(request),
      parse(orderIdSchema, id),
      parse(buyerRefundCancelSchema, body).reason,
    );
  }
}
