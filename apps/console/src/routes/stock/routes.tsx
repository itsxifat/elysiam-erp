import { createRoute, lazyRouteComponent, type AnyRoute } from '@tanstack/react-router';

import { z } from 'zod';

import { tableSearchSchema } from '../../lib/table-search.js';

/**
 * `/stock`'s search: the table's own, plus a category (plan `catalog-stock-ux`). `type`
 * stays the location and `status=low` the low-stock switch, so old links still work.
 */
export const stockSearchSchema = tableSearchSchema.extend({
  category: z.string().uuid().optional().catch(undefined),
});

/**
 * M07's four stock routes, as a factory the router calls.
 *
 * A factory rather than four `createRoute` calls inside `router.tsx`, for the reason
 * M06's catalog routes give: `router.tsx` is edited concurrently by other milestones in
 * this working tree and a second write would silently discard the first. M07's
 * INTEGRATION section hands the integrator the two lines that call this; every route
 * below is defined here, in a file this milestone owns.
 *
 * Every screen is `lazyRouteComponent`, per `.claude/rules/frontend.md`: the initial
 * route bundle has a 250 KB gzipped budget (M05 check 5), and an ERP that eagerly
 * imports twenty module screens spends it before the first one renders.
 *
 * `/stock` carries `validateSearch` because its filters are in the URL, and that makes
 * them a public interface the moment they are in the address bar: `?page=-4` has to
 * degrade to the default view rather than reach the API as a 400 that reads like a
 * server fault.
 *
 * The literal children are declared before nothing — there is no `/stock/$id` — so the
 * order here is only about reading. Generic in the root route with an **inferred**
 * return type: annotating it `AnyRoute[]` would widen the whole router's type and lose
 * `navigate({ search })`'s types on every screen, which is the mistake M06 names.
 */
export function stockRoutes<TRoot extends AnyRoute>(rootRoute: TRoot) {
  const levels = createRoute({
    getParentRoute: () => rootRoute,
    path: '/stock',
    validateSearch: stockSearchSchema,
    component: lazyRouteComponent(() => import('./stock-levels.js'), 'StockLevelsPage'),
  });

  const adjustments = createRoute({
    getParentRoute: () => rootRoute,
    path: '/stock/adjustments',
    component: lazyRouteComponent(() => import('./adjustments.js'), 'StockAdjustmentsPage'),
  });

  const transfers = createRoute({
    getParentRoute: () => rootRoute,
    path: '/stock/transfers',
    component: lazyRouteComponent(() => import('./transfers.js'), 'StockTransfersPage'),
  });

  const counts = createRoute({
    getParentRoute: () => rootRoute,
    path: '/stock/counts',
    component: lazyRouteComponent(() => import('./counts.js'), 'StockCountsPage'),
  });

  // M38a: stock the brand already holds when it starts, and its window (D-602).
  const inHand = createRoute({
    getParentRoute: () => rootRoute,
    path: '/stock/in-hand',
    component: lazyRouteComponent(() => import('./stock-in-hand.js'), 'StockInHandPage'),
  });

  // D-1076: the detailed view. It reads its filters from the URL itself, with its own schema, so
  // they travel in its chunk: the first download has no room left for them (M05 check 5).
  const explore = createRoute({
    getParentRoute: () => rootRoute,
    path: '/stock/explore',
    component: lazyRouteComponent(() => import('./stock-explore.js'), 'StockExplorePage'),
  });

  return [levels, adjustments, transfers, counts, inHand, explore] as const;
}
