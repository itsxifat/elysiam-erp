import { z } from 'zod';

import { CALL_OUTCOME_VALUES } from './workflow.js';

/**
 * M58: courier outcome reviews (D-1037 to D-1045). What the review screen sends.
 *
 * Amounts are integer poisha as decimal strings, as everywhere money crosses the wire, with a
 * ceiling so a typo is a message rather than a crore.
 */
const uuid = z.string().uuid('No such record.');

const poishaString = z
  .string()
  .regex(/^\d+$/, 'An amount is a whole number of poisha.')
  .refine(
    (value) => BigInt(value) <= 1_000_000_000n,
    'That amount is above the ceiling; check it.',
  );

export const REVIEW_OUTCOME_VALUES = ['took_all', 'took_some', 'paid_return', 'returned'] as const;
export const REVIEW_PRICE_SOURCE_VALUES = ['order', 'regular', 'flash', 'typed'] as const;
export const REVIEW_STATUS_VALUES = ['open', 'done', 'withdrawn'] as const;

/** What the person recorded: the outcome, each line's kept pieces and price, the charge paid. */
export const reviewChoicesSchema = z
  .object({
    outcome: z.enum(REVIEW_OUTCOME_VALUES),
    lines: z
      .array(
        z
          .object({
            skuId: uuid,
            keptQty: z.number().int().min(0).max(1000),
            priceSource: z.enum(REVIEW_PRICE_SOURCE_VALUES),
            unitPricePoisha: poishaString,
          })
          .strict(),
      )
      .max(100),
    discountIds: z.array(uuid).max(10).default([]),
    typedDiscountPoisha: poishaString.default('0'),
    deliveryPaidPoisha: poishaString,
    returnReason: z.string().trim().max(40).nullable().default(null),
    note: z.string().trim().max(500).nullable().default(null),
  })
  .strict()
  .refine(
    (input) => new Set(input.lines.map((line) => line.skuId)).size === input.lines.length,
    'Each item once.',
  );
export type ReviewChoicesBody = z.infer<typeof reviewChoicesSchema>;

/** A call to the buyer about a review, as M41's verification attempt. */
export const reviewCallSchema = z
  .object({
    outcome: z.enum(CALL_OUTCOME_VALUES),
    callBackAt: z.string().datetime({ offset: true }).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine(
    (input) => (input.outcome === 'call_back') === (input.callBackAt !== undefined),
    'A call-back needs a time, and only a call-back has one.',
  );
export type ReviewCallInput = z.infer<typeof reviewCallSchema>;

/** A supervisor hands a review to someone, or back to the queue with null. */
export const reviewAssignSchema = z.object({ userId: z.string().min(1).nullable() }).strict();
export type ReviewAssignInput = z.infer<typeof reviewAssignSchema>;

/** The Reviews queue. */
export const reviewListQuerySchema = z
  .object({
    status: z.enum(REVIEW_STATUS_VALUES).default('open'),
    /** `mine`: held by the caller; `waiting`: held by nobody; `all`: every one. */
    who: z.enum(['mine', 'waiting', 'all']).default('all'),
    orderId: uuid.optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type ReviewListQuery = z.infer<typeof reviewListQuerySchema>;
