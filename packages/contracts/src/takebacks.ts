import { z } from 'zod';

/**
 * Customer returns after delivery, buyer credit and its refunds (M59, D-1054 to D-1059): the
 * request shapes, a subpath of their own (`@elysium/contracts/takebacks`) so the console's first
 * download does not carry them. Every one of these is an agent's or an accountant's act: nothing
 * is offered to the buyer (the owner, 2026-12-07).
 */

const uuid = z.string().uuid('No such record.');

/** Integer poisha written as digits, as every amount on the wire is. */
const poishaString = z
  .string()
  .regex(/^\d{1,16}$/, 'Amounts are integer poisha written as digits.');

const positivePoisha = poishaString.refine((value) => BigInt(value) > 0n, {
  message: 'Enter an amount above zero.',
});

/** D-234's reasons (the list in `@elysium/domain`'s `RETURN_REASON_CODES`). */
const returnReason = z.string().trim().min(1).max(64);

/** How a customer return's pieces come back (D-1054). */
export const CUSTOMER_RETURN_HOW_VALUES = ['courier_pickup', 'customer_sends', 'in_hand'] as const;

/**
 * A customer return, as the agent opens it after the buyer's call: the pieces by order line, why,
 * how they come back, the charge the buyer bears (left out, the order's delivery charge) and
 * whether what is owed is refunded or kept as credit.
 */
export const customerReturnOpenSchema = z
  .object({
    lines: z
      .array(z.object({ orderLineId: uuid, qty: z.number().int().min(1).max(10_000) }).strict())
      .min(1, 'Choose at least one piece coming back.')
      .max(200),
    returnReason,
    note: z.string().trim().min(1).max(500).optional(),
    how: z.enum(CUSTOMER_RETURN_HOW_VALUES),
    chargePoisha: poishaString.optional(),
    refundChoice: z.enum(['refund', 'credit']),
  })
  .strict();
export type CustomerReturnOpenInput = z.infer<typeof customerReturnOpenSchema>;

/**
 * A courier exchange (D-1056), as the agent opens it after the buyer's call: the old pieces by
 * order line, why, the new pieces, the new parcel's delivery charge (left out, the order's), and
 * whether any credit the new parcel does not use is refunded or kept. The new order is created
 * confirmed and linked to this one; nothing posts until its rider brings the old pieces back.
 */
export const exchangeOpenSchema = z
  .object({
    returnLines: z
      .array(z.object({ orderLineId: uuid, qty: z.number().int().min(1).max(10_000) }).strict())
      .min(1, 'Choose at least one piece coming back.')
      .max(200),
    returnReason,
    note: z.string().trim().min(1).max(500).optional(),
    lines: z
      .array(
        z
          .object({
            skuId: uuid,
            qty: z.number().int().min(1).max(10_000),
            /** Left out, the SKU's price. */
            unitPricePoisha: poishaString.optional(),
            discountPoisha: poishaString.optional(),
          })
          .strict(),
      )
      .min(1, 'Choose at least one new piece.')
      .max(100),
    /** Left out, the original order's delivery charge. */
    deliveryChargePoisha: poishaString.optional(),
    refundChoice: z.enum(['refund', 'credit']),
  })
  .strict();
export type ExchangeOpenInput = z.infer<typeof exchangeOpenSchema>;

/**
 * D-1070: attach an order sent out as an exchange before M59 (the old pieces' value taken off it as
 * an order discount) to the delivered order whose pieces came back.
 */
export const exchangeAttachSchema = z
  .object({
    /** The order that went out as the exchange (B): the same buyer's, placed after this one. */
    exchangeOrderId: uuid,
    returnLines: z
      .array(z.object({ orderLineId: uuid, qty: z.number().int().min(1).max(10_000) }).strict())
      .min(1, 'Choose at least one piece that came back.')
      .max(200),
    returnReason,
    note: z.string().trim().min(1).max(500).optional(),
    /** How much of B's order discount was the exchange's credit; left out, as much as it can be. */
    creditUsedPoisha: poishaString.optional(),
    /** What happens to any credit B's discount did not use, once the old pieces are received. */
    refundChoice: z.enum(['refund', 'credit']),
    /**
     * D-1072, settled at the door: pieces of B itself the buyer refused at the door, back in the
     * same rider's bag. Lines of B.
     */
    exchangeReturnLines: z
      .array(z.object({ orderLineId: uuid, qty: z.number().int().min(1).max(10_000) }).strict())
      .max(200)
      .optional(),
    /**
     * D-1072: what B's rider collected at the door, when its COD was cut at the courier by phone;
     * left out, what the courier owes for B.
     */
    collectedPoisha: poishaString.optional(),
  })
  .strict();
export type ExchangeAttachInput = z.infer<typeof exchangeAttachSchema>;

/** Cancel an open take-back: the buyer kept the pieces after all. */
export const takebackCancelSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .strict();
export type TakebackCancelInput = z.infer<typeof takebackCancelSchema>;

/** Change refund or credit while the take-back is open. */
export const takebackRefundChoiceSchema = z
  .object({ refundChoice: z.enum(['refund', 'credit']) })
  .strict();

/** The pickup's consignment ID when it was booked in the courier's own panel (D-1058). */
export const takebackPickupSchema = z
  .object({ consignmentNo: z.string().trim().min(1).max(100).nullable() })
  .strict();

/** Use some of the buyer's credit on an order, or take it back off before the parcel moves. */
export const buyerCreditUseSchema = z.object({ amountPoisha: positivePoisha }).strict();
export type BuyerCreditUseInput = z.infer<typeof buyerCreditUseSchema>;

/** Ask accounts to refund some of a buyer's credit (D-1055). */
export const buyerCreditRefundSchema = z.object({ amountPoisha: positivePoisha }).strict();

/** Accounts' list: requested refunds first, unless asked for others. */
export const buyerRefundsQuerySchema = z
  .object({
    status: z.enum(['requested', 'paid', 'cancelled']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();
export type BuyerRefundsQuery = z.infer<typeof buyerRefundsQuerySchema>;

/** Accounts paid a refund: from this wallet, with the outgoing transaction ID if there is one. */
export const buyerRefundPaySchema = z
  .object({
    walletAccountId: uuid,
    refundRef: z.string().trim().min(1).max(40).optional(),
  })
  .strict();
export type BuyerRefundPayInput = z.infer<typeof buyerRefundPaySchema>;

/** A refund not paid after all: the amount goes back on the buyer's credit. */
export const buyerRefundCancelSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .strict();
