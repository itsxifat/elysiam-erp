import { createRoute, lazyRouteComponent, type AnyRoute } from '@tanstack/react-router';

import { buyerSearchSchema, orderListSearchSchema } from './search.js';

/**
 * M11's five order routes, as a factory the router calls.
 *
 * A factory rather than `createRoute` calls in `router.tsx`, for the reason every module
 * since M06 gives: that file is edited concurrently, and a second write discards the first.
 * M11's INTEGRATION section hands the integrator the lines that call this and the path to
 * drop from the placeholder list (`/orders` is already in `NAVIGATION`).
 *
 * Every screen is `lazyRouteComponent` (`.claude/rules/frontend.md`, M05 check 5's bundle
 * budget). The literal children — `/orders/new`, `/orders/queue`, `/orders/buyers` — are
 * declared before the param route `/orders/$orderId`, so "new" is never read as an order
 * id; TanStack ranks literals first anyway, and the order is what a reader checks.
 *
 * `validateSearch` on the two lists: their filters are a public interface the moment they
 * are in the address bar, and a hand-edited one must fall back to the default view.
 */
export function ordersRoutes<TRoot extends AnyRoute>(rootRoute: TRoot) {
  const list = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders',
    validateSearch: orderListSearchSchema,
    component: lazyRouteComponent(() => import('./order-list.js'), 'OrderListPage'),
  });

  const desk = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/new',
    // M42: `?conversation=<id>` starts the form from an inbox chat; the desk reads it itself.
    component: lazyRouteComponent(() => import('./order-desk.js'), 'OrderDeskPage'),
  });

  const queue = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/queue',
    component: lazyRouteComponent(() => import('./queue.js'), 'OrderQueuePage'),
  });

  const buyers = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/buyers',
    validateSearch: buyerSearchSchema,
    component: lazyRouteComponent(() => import('./buyers.js'), 'BuyerListPage'),
  });

  // M17: returns by reason. A literal, declared before the param route like the others.
  const returns = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/returns',
    component: lazyRouteComponent(() => import('./returns.js'), 'ReturnReasonsPage'),
  });

  // M35b: scan a parcel to see what goes in it, and the phones signed in to the scanner app.
  const scan = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/scan',
    component: lazyRouteComponent(() => import('./scan.js'), 'OrderScanPage'),
  });

  // M38b's packing station and M41's hub moved to their own areas (M46, D-800): an old
  // link lands on Packaging, the open order with it.
  const packing = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/packing',
    component: lazyRouteComponent(() => import('../labels/redirects.js'), 'ToPackaging'),
  });

  const hub = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/hub',
    component: lazyRouteComponent(() => import('../labels/redirects.js'), 'ToPackaging'),
  });

  const team = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/team',
    component: lazyRouteComponent(() => import('./team-board.js'), 'TeamBoardPage'),
  });

  const reviews = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/reviews',
    component: lazyRouteComponent(() => import('./review-queue.js'), 'ReviewQueue'),
  });
  const review = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/reviews/$reviewId',
    component: lazyRouteComponent(() => import('./review-page.js'), 'ReviewPage'),
  });

  const detail = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/$orderId',
    component: lazyRouteComponent(() => import('./order-detail.js'), 'OrderDetailPage'),
  });

  // M50 (D-921 to D-924): edit an order (or change a packed one), and return items from a parcel.
  const edit = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/$orderId/edit',
    component: lazyRouteComponent(() => import('./order-edit.js'), 'OrderEditPage'),
  });

  const returnItems = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/$orderId/return',
    component: lazyRouteComponent(() => import('./order-return.js'), 'OrderReturnPage'),
  });

  // M59 (D-1054): a delivered order's customer return, opened after the buyer's call.
  const customerReturn = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/$orderId/customer-return',
    component: lazyRouteComponent(() => import('./customer-return.js'), 'CustomerReturnPage'),
  });

  // M59 (D-1056): a courier exchange of a delivered order's pieces, opened after the buyer's call.
  const exchange = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/$orderId/exchange',
    component: lazyRouteComponent(() => import('./exchange.js'), 'ExchangePage'),
  });

  // D-1070: an order sent as this one's exchange before exchanges existed, attached.
  const attachExchange = createRoute({
    getParentRoute: () => rootRoute,
    path: '/orders/$orderId/attach-exchange',
    component: lazyRouteComponent(() => import('./attach-exchange.js'), 'AttachExchangePage'),
  });

  return [
    list,
    desk,
    queue,
    buyers,
    returns,
    scan,
    packing,
    hub,
    team,
    reviews,
    review,
    detail,
    edit,
    returnItems,
    customerReturn,
    exchange,
    attachExchange,
  ] as const;
}
