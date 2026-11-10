import { createRoute, lazyRouteComponent, type AnyRoute } from '@tanstack/react-router';

import type { Desk } from './api.js';

/**
 * Staff activity's routes (M57), as a factory the router calls, every screen lazy (the first
 * download's budget). The period, desk, tab and filters live in the search params so a view can
 * be shared as a link.
 */
export interface StaffSearch {
  readonly from?: string;
  readonly to?: string;
  readonly desk?: Desk;
  readonly tab?: 'overview' | 'timeline' | 'mistakes';
  readonly day?: string;
  readonly person?: string;
  readonly kind?: string;
  readonly status?: 'unreviewed' | 'confirmed' | 'dismissed';
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DESKS = new Set(['orders', 'inbox', 'calls', 'packing', 'returns']);
const TABS = new Set(['overview', 'timeline', 'mistakes']);
const STATUSES = new Set(['unreviewed', 'confirmed', 'dismissed']);

export function staffSearch(search: Record<string, unknown>): StaffSearch {
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
  const date = (value: unknown) => {
    const v = text(value);
    return v !== undefined && DATE.test(v) ? v : undefined;
  };
  const from = date(search.from);
  const to = date(search.to);
  const day = date(search.day);
  const desk = text(search.desk);
  const tab = text(search.tab);
  const person = text(search.person);
  const kind = text(search.kind);
  const status = text(search.status);
  return {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(day === undefined ? {} : { day }),
    ...(desk !== undefined && DESKS.has(desk) ? { desk: desk as Desk } : {}),
    ...(tab !== undefined && TABS.has(tab) ? { tab: tab as StaffSearch['tab'] & string } : {}),
    ...(person === undefined ? {} : { person }),
    ...(kind === undefined ? {} : { kind }),
    ...(status !== undefined && STATUSES.has(status)
      ? { status: status as StaffSearch['status'] & string }
      : {}),
  };
}

export function staffActivityRoutes<TRoot extends AnyRoute>(rootRoute: TRoot) {
  const home = createRoute({
    getParentRoute: () => rootRoute,
    path: '/staff-activity',
    validateSearch: staffSearch,
    component: lazyRouteComponent(() => import('./staff-page.js'), 'StaffActivityPage'),
  });
  const mistakes = createRoute({
    getParentRoute: () => rootRoute,
    path: '/staff-activity/mistakes',
    validateSearch: staffSearch,
    component: lazyRouteComponent(() => import('./mistakes-page.js'), 'StaffMistakesPage'),
  });
  const settings = createRoute({
    getParentRoute: () => rootRoute,
    path: '/staff-activity/settings',
    component: lazyRouteComponent(() => import('./settings-page.js'), 'StaffSettingsPage'),
  });
  const person = createRoute({
    getParentRoute: () => rootRoute,
    path: '/staff-activity/people/$userId',
    validateSearch: staffSearch,
    component: lazyRouteComponent(() => import('./person-page.js'), 'StaffPersonPage'),
  });
  return [home, mistakes, settings, person] as const;
}
