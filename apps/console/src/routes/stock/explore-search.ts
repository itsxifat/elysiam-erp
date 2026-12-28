import { z } from 'zod';

import type { StockGroupRow } from './api.js';

/**
 * The detailed stock view's choices as they stand in the URL (D-1076), and what they mean. Pure,
 * and apart from the page, because these are the parts that can be wrong without looking wrong.
 *
 * Every field falls back rather than throws: a link somebody edited shows the plain view.
 */

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const id = z.string().uuid().optional().catch(undefined);

export const exploreSearchSchema = z.object({
  by: z
    .string()
    .regex(new RegExp(`^(category|product|variant|location|attribute:${UUID})$`, 'i'))
    .catch('category'),
  across: z
    .string()
    .regex(new RegExp(`^(location|attribute:${UUID})$`, 'i'))
    .optional()
    .catch(undefined),
  show: z.enum(['available', 'onHand', 'sold']).catch('available'),
  state: z.enum(['in', 'low', 'out', 'soon', 'idle']).optional().catch(undefined),
  // A number in the address bar arrives as one; the server takes either.
  days: z.coerce
    .string()
    .pipe(z.enum(['7', '30', '90']))
    .catch('30'),
  category: id,
  location: id,
  product: id,
  value: id,
  // A search for digits (a barcode) arrives as a number too.
  q: z.coerce.string().trim().min(1).max(80).optional().catch(undefined),
  sort: z
    .string()
    .regex(/^[A-Za-z]{1,32}:(asc|desc)$/)
    .optional()
    .catch(undefined),
  page: z.coerce.number().int().min(1).max(10_000).catch(1),
  pageSize: z.coerce.number().int().min(10).max(200).catch(50),
});

export type ExploreSearch = z.infer<typeof exploreSearchSchema>;

/** The sort in force, as the table's header shows it: none asked for is the most pieces first. */
export function chosenSort(search: ExploreSearch): string | undefined {
  if (search.sort !== undefined) return search.sort;
  if (search.by.startsWith('attribute:')) return undefined;
  return search.across === undefined || search.show === 'onHand' ? 'onHand:desc' : undefined;
}

/** What the server is asked. */
export function exploreParams(search: ExploreSearch): Record<string, string | number | undefined> {
  return {
    by: search.by,
    across: search.across,
    state: search.state,
    days: search.days,
    categoryId: search.category,
    locationId: search.location,
    productId: search.product,
    valueId: search.value,
    q: search.q,
    sort: search.sort,
    page: search.by === 'category' ? undefined : search.page,
    pageSize: search.pageSize,
  };
}

/**
 * Looking inside a row: a category's products, a product's variants, the products that come in a
 * size, a location's categories. Null for a row with nothing further in it (a variant, "Not
 * set"). What was already narrowed stays.
 */
export function drillInto(
  search: ExploreSearch,
  row: Pick<StockGroupRow, 'id' | 'own' | 'productId'>,
  open: (patch: Partial<ExploreSearch>) => void,
): (() => void) | null {
  if (row.id === null || row.own || search.by === 'variant') return null;
  const into = row.id;
  if (search.by === 'category') {
    return () => open({ category: into, by: 'product', sort: undefined });
  }
  if (search.by === 'product') {
    return () => open({ product: into, by: 'variant', sort: undefined });
  }
  if (search.by === 'location') {
    return () =>
      open({
        location: into,
        by: 'category',
        sort: undefined,
        ...(search.across === 'location' ? { across: undefined } : {}),
      });
  }
  return () => open({ value: into, by: 'product', sort: undefined });
}

/** The tree's rows that show: those whose every parent is open. Other groupings have no parents. */
export function visibleRows(
  rows: readonly StockGroupRow[],
  open: ReadonlySet<string>,
): { readonly rows: readonly StockGroupRow[]; readonly open: ReadonlySet<string> } {
  const shown = new Set<string>();
  const visible = rows.filter((row) => {
    const show = row.parentKey === null || (shown.has(row.parentKey) && open.has(row.parentKey));
    if (show) shown.add(row.key);
    return show;
  });
  return { rows: visible, open };
}
