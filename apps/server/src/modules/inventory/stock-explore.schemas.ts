import {
  STOCK_EXPLORE_SORTS,
  STOCK_STATES,
  type StockDimension,
  type StockExploreSort,
  type StockSplit,
} from '@elysium/domain';
import { z } from 'zod';

/** What the detailed stock view may be asked (D-1076). */

const id = z.string().uuid('That is not a valid id.');
const ATTRIBUTE = /^attribute:([0-9a-f-]{36})$/i;

function attributeOf(text: string): { kind: 'attribute'; attributeId: string } | null {
  const attributeId = ATTRIBUTE.exec(text)?.[1];
  return attributeId !== undefined && id.safeParse(attributeId).success
    ? { kind: 'attribute', attributeId }
    : null;
}

const by = z.string().transform((text, context): StockDimension => {
  if (text === 'category' || text === 'product' || text === 'variant' || text === 'location') {
    return { kind: text };
  }
  const attribute = attributeOf(text);
  if (attribute !== null) return attribute;
  context.addIssue({
    code: 'custom',
    message: 'Group by category, product, variant, location or attribute:<id>.',
  });
  return z.NEVER;
});

const across = z.string().transform((text, context): StockSplit => {
  if (text === 'location') return { kind: 'location' };
  const attribute = attributeOf(text);
  if (attribute !== null) return attribute;
  context.addIssue({ code: 'custom', message: 'Split by location or attribute:<id>.' });
  return z.NEVER;
});

const sort = z
  .string()
  .regex(/^[A-Za-z]{1,32}:(asc|desc)$/, 'Sort is a column and asc or desc.')
  .transform((text, context) => {
    const [column, direction] = text.split(':');
    if (!STOCK_EXPLORE_SORTS.includes(column as StockExploreSort)) {
      context.addIssue({ code: 'custom', message: 'There is no such column to sort by.' });
      return z.NEVER;
    }
    return { by: column as StockExploreSort, direction: direction as 'asc' | 'desc' };
  });

export const stockExploreQuerySchema = z
  .object({
    by: by.optional(),
    across: across.optional(),
    /** Part of a SKU code, a barcode or a product's name. */
    q: z.string().trim().min(1).max(80).optional(),
    /** A category and everything under it. */
    categoryId: id.optional(),
    productId: id.optional(),
    locationId: id.optional(),
    /** Variants with this attribute value: everything in size M. */
    valueId: id.optional(),
    state: z.enum(STOCK_STATES).optional(),
    /** The days "sold" and "came back" cover, and the pace days of stock is worked out at. */
    days: z.coerce.number().int().min(1).max(365).default(30),
    sort: sort.optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export type StockExploreQuery = z.infer<typeof stockExploreQuerySchema>;
