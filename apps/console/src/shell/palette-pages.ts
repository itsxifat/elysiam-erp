import type { AppAbility } from '@elysium/contracts';
import type { MessageKey } from '@elysium/i18n';
import {
  ArrowLeftRight,
  Banknote,
  Boxes,
  ClipboardList,
  Cog,
  Globe,
  ListChecks,
  ListTree,
  PackagePlus,
  PackageSearch,
  ScrollText,
  Shapes,
  Target,
  Truck,
  Upload,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';

import type { ConsoleMessageKey } from '../i18n/messages.js';
import { SETTINGS_TABS } from '../routes/settings/tabs.js';
import { allowed, type Required } from './navigation.js';

/**
 * A screen inside a section, for the palette: "Transfers" under Accounts, "Stuck
 * parcels" under Couriers. The sidebar shows the sections; the palette reaches every
 * screen in one step, which is what "easy to point" means for someone who knows
 * where they are going.
 */
export interface PalettePage {
  readonly to: string;
  readonly labelKey: MessageKey;
  /** The sidebar entry it lives under, shown beside it. */
  readonly parentKey: ConsoleMessageKey;
  readonly icon: LucideIcon;
  readonly required: Required;
}

export const PALETTE_PAGES: readonly PalettePage[] = [
  // M33: the Website section's screens.
  {
    to: '/website/hero',
    labelKey: 'web.nav.hero',
    parentKey: 'nav.website',
    icon: Globe,
    required: { action: 'read', subject: 'Storefront' },
  },
  {
    to: '/website/menu',
    labelKey: 'web.nav.menu',
    parentKey: 'nav.website',
    icon: Globe,
    required: { action: 'read', subject: 'Storefront' },
  },
  {
    to: '/website/size-charts',
    labelKey: 'web.nav.sizeCharts',
    parentKey: 'nav.website',
    icon: Globe,
    required: { action: 'read', subject: 'Storefront' },
  },
  {
    to: '/website/connection',
    labelKey: 'web.nav.connection',
    parentKey: 'nav.website',
    icon: Globe,
    required: { action: 'read', subject: 'Storefront' },
  },
  // M34: the gateway, the email server and the shoppers' accounts.
  {
    to: '/website/payments',
    labelKey: 'web.nav.payments',
    parentKey: 'nav.website',
    icon: Globe,
    required: { action: 'read', subject: 'Storefront' },
  },
  {
    to: '/website/email',
    labelKey: 'web.nav.email',
    parentKey: 'nav.website',
    icon: Globe,
    required: { action: 'read', subject: 'Storefront' },
  },
  {
    to: '/website/customers',
    labelKey: 'web.nav.customers',
    parentKey: 'nav.website',
    icon: Globe,
    required: { action: 'read', subject: 'Storefront' },
  },
  {
    to: '/orders/queue',
    labelKey: 'orders.nav.queue',
    parentKey: 'nav.orders',
    icon: ListChecks,
    required: { action: 'read', subject: 'Order' },
  },
  {
    to: '/orders/buyers',
    labelKey: 'orders.nav.buyers',
    parentKey: 'nav.orders',
    icon: Users,
    required: { action: 'read', subject: 'Order' },
  },
  {
    to: '/orders/returns',
    labelKey: 'orders.nav.returns',
    parentKey: 'nav.orders',
    icon: PackageSearch,
    required: { action: 'read', subject: 'Order' },
  },
  {
    to: '/customers/lapsed',
    labelKey: 'customers.nav.lapsed',
    parentKey: 'nav.customers',
    icon: Users,
    required: { action: 'read', subject: 'Customer' },
  },
  {
    to: '/courier/stuck',
    labelKey: 'courier.nav.stuck',
    parentKey: 'nav.courier',
    icon: PackageSearch,
    required: { action: 'read', subject: 'Order' },
  },
  {
    to: '/courier/settlements',
    labelKey: 'courier.nav.settlements',
    parentKey: 'nav.courier',
    icon: Banknote,
    required: { action: 'read', subject: 'CourierSettlement' },
  },
  {
    to: '/catalog/structure',
    labelKey: 'catalog.structure',
    parentKey: 'nav.catalog',
    icon: Shapes,
    required: { action: 'read', subject: 'Catalog' },
  },
  {
    to: '/catalog/import',
    labelKey: 'catalog.import',
    parentKey: 'nav.catalog',
    icon: Upload,
    required: { action: 'read', subject: 'Catalog' },
  },
  // D-1076: the same stock by category, product, size, colour or place.
  {
    to: '/stock/explore',
    labelKey: 'nav.stockDetail',
    parentKey: 'nav.stock',
    icon: ListTree,
    required: { action: 'read', subject: 'Stock' },
  },
  {
    to: '/stock/adjustments',
    labelKey: 'stock.adjustments',
    parentKey: 'nav.stock',
    icon: Boxes,
    required: { action: 'read', subject: 'Stock' },
  },
  {
    to: '/stock/transfers',
    labelKey: 'stock.transfers',
    parentKey: 'nav.stock',
    icon: ArrowLeftRight,
    required: { action: 'read', subject: 'Stock' },
  },
  {
    to: '/stock/counts',
    labelKey: 'stock.counts',
    parentKey: 'nav.stock',
    icon: ClipboardList,
    required: { action: 'read', subject: 'Stock' },
  },
  // M38a: stock the brand already holds when it starts, and its window (D-602).
  {
    to: '/stock/in-hand',
    labelKey: 'nav.stockInHand',
    parentKey: 'nav.stock',
    icon: PackagePlus,
    required: { action: 'read', subject: 'Stock' },
  },
  {
    to: '/supply/entries',
    labelKey: 'supply.entries',
    parentKey: 'nav.supply',
    icon: Truck,
    required: { action: 'read', subject: 'Supply' },
  },
  {
    to: '/supply/payments',
    labelKey: 'supply.payments',
    parentKey: 'nav.supply',
    icon: Banknote,
    required: { action: 'read', subject: 'Supply' },
  },
  {
    to: '/accounts/transfers',
    labelKey: 'accounts.nav.transfers',
    parentKey: 'nav.accounts',
    icon: ArrowLeftRight,
    required: { action: 'read', subject: 'LedgerReport' },
  },
  {
    to: '/accounts/wallets',
    labelKey: 'accounts.nav.wallets',
    parentKey: 'nav.accounts',
    icon: Wallet,
    required: { action: 'read', subject: 'LedgerReport' },
  },
  {
    to: '/accounts/reports',
    labelKey: 'accounts.nav.reports',
    parentKey: 'nav.accounts',
    icon: ScrollText,
    required: { action: 'read', subject: 'LedgerReport' },
  },
  {
    to: '/accounts/ledger',
    labelKey: 'accounts.nav.ledger',
    parentKey: 'nav.accounts',
    icon: ScrollText,
    required: { action: 'read', subject: 'LedgerReport' },
  },
  {
    to: '/accounts/advances',
    labelKey: 'accounts.nav.advances',
    parentKey: 'nav.accounts',
    icon: Banknote,
    required: { action: 'read', subject: 'LedgerReport' },
  },
  {
    to: '/people/attendance',
    labelKey: 'hr.attendance',
    parentKey: 'nav.people',
    icon: ClipboardList,
    required: { action: 'read', subject: 'Employee' },
  },
  {
    to: '/payroll/loans',
    labelKey: 'hr.loans',
    parentKey: 'nav.payroll',
    icon: Banknote,
    required: { action: 'read', subject: 'Payroll' },
  },
  {
    to: '/performance/targets',
    labelKey: 'perf.targets',
    parentKey: 'nav.performance',
    icon: Target,
    required: { action: 'read', subject: 'Target' },
  },
  ...SETTINGS_TABS.map((tab): PalettePage => ({
    to: tab.path,
    labelKey: tab.labelKey,
    parentKey: 'nav.settings',
    icon: Cog,
    required: tab.required,
  })),
];

export function visiblePalettePages(ability: AppAbility): readonly PalettePage[] {
  return PALETTE_PAGES.filter((page) => allowed(ability, page.required));
}
