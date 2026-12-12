import type { MessageKey } from '@elysium/i18n';
import {
  Button,
  DateTime,
  EmptyState,
  ErrorState,
  Money,
  PermissionGate,
  Skeleton,
  StatusBadge,
  buttonVariants,
} from '@elysium/ui';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import {
  ArrowLeft,
  ArrowLeftRight,
  ClipboardList,
  FileText,
  PackageOpen,
  Pencil,
  Tag,
  Undo2,
} from 'lucide-react';
import { lazy, Suspense, useMemo } from 'react';

import { ApiError } from '../../api.js';
import { useAbility } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import { useStaffNames } from '../../staff-names.js';
import '../../i18n/workflow.js';
import '../../i18n/order-edit.js';
import '../../i18n/takebacks.js';
import {
  documentUrl,
  getOrder,
  listAgents,
  listAreas,
  type OrderDetail,
  type TimelineEntry,
} from './api.js';
import { AdvancesPanel } from './advances-panel.js';
import { DeliveryRecordPanel } from '../courier/delivery-record.js';
import { CallsPanel } from './calls-panel.js';
import { OrderPeople } from '../people/order-people.js';
import { OrderReviewHistory } from './review-queue.js';
import { OwnerGuardProvider, OwnershipBanner } from './owner-guard.js';
import { OrderActions } from './order-actions.js';
import { ParcelPanel } from './parcel-panel.js';
import { WebsitePanel } from './website-panel.js';
import { PackingPanel, ReturnPanel } from './packing-panel.js';
import { OrderPrintsPanel } from '../labels/order-prints-panel.js';
import { useOrdersT, type OrdersMessageKey } from './messages.js';
import { OrderStatusBadge } from './parts.js';
import { DEFAULT_ORDER_SEARCH } from './search.js';
import { ordersPath } from './paths.js';
import { useMayWorkTakebacks } from './takeback-roles.js';
import { ProductImage } from '../../ui/product-image.js';

const TrackingPanel = lazy(() =>
  import('./tracking-panel.js').then((module) => ({ default: module.TrackingPanel })),
);
// M59: returns after delivery and the buyer's credit, in a chunk of their own.
const TakebacksPanel = lazy(() =>
  import('./takebacks-panel.js').then((module) => ({ default: module.TakebacksPanel })),
);
const OrderCreditPanel = lazy(() =>
  import('./takebacks-panel.js').then((module) => ({ default: module.OrderCreditPanel })),
);

/**
 * One order: who, where, what, how much, how risky, and its timeline (M11 Build list:
 * "order detail with a timeline (status history plus audit)").
 *
 * The timeline is the server's merge of the order's own status history and the audit
 * trail's actions on it — who claimed it, who edited it, when the courier booking was
 * queued. Action, actor and time only: the audit payloads are `read AuditLog`, org_admin's
 * alone, and the server does not send them here.
 *
 * The actions shown are the ones the caller's §6 grant and §9's table both allow — the table
 * as the server sends it (`transitions`, D-392), so the console keeps no copy of it; the
 * server re-checks every one, and a refusal is shown in words rather than swallowed.
 */
export function OrderDetailPage() {
  const ability = useAbility();
  const t = useOrdersT();
  return (
    <PermissionGate
      allowed={ability.can('read', 'Order')}
      explain={{ title: t('orders.deniedTitle'), detail: t('orders.deniedDetail') }}
    >
      <Detail />
    </PermissionGate>
  );
}

function Detail() {
  const t = useOrdersT();
  // `strict: false` for the reason `ordersPath` exists: see `paths.ts`.
  const params = useParams({ strict: false }) as unknown as { orderId?: string };
  const orderId = params.orderId ?? '';

  const order = useQuery({
    queryKey: ['orders', 'detail', orderId],
    queryFn: () => getOrder(orderId),
    enabled: orderId !== '',
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });

  return (
    <div className="space-y-5">
      <Link
        to={ordersPath('/orders')}
        search={DEFAULT_ORDER_SEARCH as never}
        className="-mb-2 inline-flex items-center gap-1.5 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        {t('orders.detail.back')}
      </Link>
      {order.isPending ? (
        <div className="space-y-3" aria-busy="true">
          <span className="sr-only">{t('orders.loading')}</span>
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : order.isError ? (
        order.error instanceof ApiError && order.error.status === 404 ? (
          <EmptyState
            title={t('orders.detail.notFound')}
            detail={t('orders.detail.notFoundDetail')}
          />
        ) : (
          <ErrorState
            title={t('orders.errorTitle')}
            detail={t('orders.errorDetail')}
            action={
              <Button variant="outline" size="sm" onClick={() => void order.refetch()}>
                {t('orders.retry')}
              </Button>
            }
          />
        )
      ) : (
        <Loaded order={order.data} />
      )}
    </div>
  );
}

function Loaded({ order }: { readonly order: OrderDetail }) {
  const t = useOrdersT();
  const tw = useT();
  const { locale } = useLocale();
  const ability = useAbility();

  const agents = useQuery({
    queryKey: ['orders', 'agents'],
    queryFn: listAgents,
    staleTime: 5 * 60_000,
  });
  const areas = useQuery({
    queryKey: ['orders', 'areas'],
    queryFn: listAreas,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const names = useMemo(
    () => new Map((agents.data?.items ?? []).map((agent) => [agent.userId, agent.name])),
    [agents.data],
  );
  // An intake order is created by the site key, not by a person (`intake:<key>`), and is
  // named as the channel it came through rather than shown as an opaque id.
  // An owner is named only to another owner; everyone else reads "Owner" (D-473).
  const owners = new Map((order.owners ?? []).map((owner) => [owner.userId, owner.name]));
  // D-898: anyone else (a super admin, a leaver, a role outside the desk) by name, never the id.
  const staff = useStaffNames([
    order.assignedTo,
    order.createdBy,
    ...order.timeline.map((entry) => entry.actorUserId),
  ]);
  const nameOf = (userId: string | null): string =>
    userId === null
      ? t('orders.timeline.system')
      : owners.has(userId)
        ? (owners.get(userId) ?? t('orders.timeline.owner'))
        : (names.get(userId) ??
          staff(userId) ??
          (userId.startsWith('intake:')
            ? t('orders.channel.landing_page')
            : // M34: a website checkout, and the gateway that validated a payment.
              userId.startsWith('storefront:')
              ? t('orders.channel.website')
              : userId.startsWith('gateway:')
                ? t('orders.timeline.gateway')
                : userId.startsWith('system:')
                  ? t('orders.timeline.system')
                  : tw('wf.someone')));

  const area = areas.data?.areas.find((entry) => entry.thanaId === order.shipTo.thanaId);
  const zone = areas.data?.zones.find((entry) => entry.id === order.deliveryZoneId);

  const mayUpdate = ability.can('update', 'Order');
  const mayWorkTakebacks = useMayWorkTakebacks();
  const source = order.source ?? {};
  const sourceEntries = Object.entries(source).filter(([, value]) => typeof value === 'string');

  return (
    // M41 (D-710): every desk action below asks "go ahead?" first on somebody else's order.
    <OwnerGuardProvider order={order} ownerName={nameOf(order.assignedTo)}>
      <div className="space-y-6">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h1 className="flex items-center gap-3 text-lg font-semibold tracking-tight">
              <span className="tabular-nums">{order.orderNo}</span>
              <OrderStatusBadge status={order.status} />
              {/* M59 (D-1056): an order raised to exchange a delivered order's pieces. */}
              {order.exchangeOf == null ? null : (
                <StatusBadge tone="info">{tw('tb.detail.exchange')}</StatusBadge>
              )}
              {order.hubStage == null ? null : (
                <span data-testid="hub-stage">
                  <StatusBadge tone="info">
                    {tw('wf.stage')}: {tw(`wf.hub.${order.hubStage}` as MessageKey)}
                  </StatusBadge>
                </span>
              )}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t(`orders.channel.${order.channel}` as OrdersMessageKey)} ·{' '}
              <DateTime value={order.timestamps.createdAt} /> · {t('orders.detail.assigned')}:{' '}
              {order.assignedTo === null ? t('orders.detail.unassigned') : nameOf(order.assignedTo)}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {/* M50 (D-921 to D-924): edit before packing, change a packed order, return items. */}
            {mayUpdate && ['pending', 'confirmed', 'on_hold', 'packed'].includes(order.status) ? (
              <Link
                to={ordersPath(`/orders/${order.id}/edit`)}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                <Pencil aria-hidden="true" />
                {order.status === 'packed' ? tw('oe.detail.change') : tw('oe.detail.edit')}
              </Link>
            ) : null}
            {mayUpdate && order.status === 'shipped' ? (
              <Link
                to={ordersPath(`/orders/${order.id}/return`)}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                <PackageOpen aria-hidden="true" />
                {tw('oe.detail.return')}
              </Link>
            ) : null}
            {/* M59 (D-1054): the buyer called to give back pieces they received. */}
            {mayUpdate &&
            mayWorkTakebacks &&
            ['delivered', 'partially_delivered'].includes(order.status) ? (
              <Link
                to={ordersPath(`/orders/${order.id}/customer-return`)}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                <Undo2 aria-hidden="true" />
                {tw('tb.detail.customerReturn')}
              </Link>
            ) : null}
            {/* M59 (D-1056): the buyer called to swap pieces; booked as a courier exchange. */}
            {mayUpdate &&
            mayWorkTakebacks &&
            ability.can('create', 'Order') &&
            ['delivered', 'partially_delivered'].includes(order.status) ? (
              <Link
                to={ordersPath(`/orders/${order.id}/exchange`)}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                <ArrowLeftRight aria-hidden="true" />
                {tw('tb.detail.exchange')}
              </Link>
            ) : null}
            <OrderActions
              order={order}
              mayUpdate={mayUpdate}
              mayOpenReturns={ability.can('read', 'PackingTerminal')}
            />
            <a
              href={documentUrl(order.id, 'invoice')}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <FileText aria-hidden="true" />
              {t('orders.detail.printInvoice')}
            </a>
            <a
              href={documentUrl(order.id, 'packing_slip')}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <ClipboardList aria-hidden="true" />
              {t('orders.detail.printSlip')}
            </a>
            <a
              href={documentUrl(order.id, 'label')}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Tag aria-hidden="true" />
              {t('orders.detail.printLabel')}
            </a>
          </div>
        </header>

        <OwnershipBanner order={order} nameOf={nameOf} />
        <OrderReviewHistory orderId={order.id} />

        {order.exchangeOf == null && (order.exchangedBy ?? []).length === 0 ? null : (
          <p className="flex flex-wrap gap-3 text-sm" data-testid="exchange-links">
            {order.exchangeOf == null ? null : (
              <Link
                to={ordersPath(`/orders/${order.exchangeOf.id}`)}
                className="rounded-sm text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {tw('tb.detail.exchangeOf').replace('{no}', order.exchangeOf.orderNo)}
              </Link>
            )}
            {(order.exchangedBy ?? []).map((exchange) => (
              <Link
                key={exchange.id}
                to={ordersPath(`/orders/${exchange.id}`)}
                className="inline-flex items-center gap-1.5 rounded-sm text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {tw('tb.detail.exchangedBy').replace('{no}', exchange.orderNo)}
                <OrderStatusBadge status={exchange.status} />
              </Link>
            ))}
          </p>
        )}

        {order.replaces == null && order.replacedBy == null ? null : (
          <p className="flex flex-wrap gap-3 text-sm">
            {order.replaces == null ? null : (
              <Link
                to={ordersPath(`/orders/${order.replaces.id}`)}
                className="rounded-sm text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {tw('oe.detail.replaces').replace('{no}', order.replaces.orderNo)}
              </Link>
            )}
            {order.replacedBy == null ? null : (
              <Link
                to={ordersPath(`/orders/${order.replacedBy.id}`)}
                className="rounded-sm text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {tw('oe.detail.replacedBy').replace('{no}', order.replacedBy.orderNo)}
              </Link>
            )}
          </p>
        )}

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="space-y-5">
            <section className="grid gap-5 rounded-lg border border-border bg-card p-5 sm:grid-cols-2">
              {/*
               * M48 (D-878): the buyer (their profile, M16) apart from the parcel's recipient,
               * each with M47's Call; the desk's buyer check and a supervisor's Change buyer.
               */}
              <OrderPeople order={order} />
              <div>
                <h2 className="text-xs font-medium text-muted-foreground">
                  {t('orders.detail.shipTo')}
                </h2>
                <p className="mt-1 text-sm">{order.shipTo.addressLine}</p>
                <p className="text-sm text-muted-foreground">
                  {[
                    order.shipTo.area,
                    area === undefined ? null : `${area.thanaEn}, ${area.districtEn}`,
                  ]
                    .filter((part) => part !== null && part !== '')
                    .join(', ')}
                </p>
                {zone === undefined ? null : (
                  <p className="text-xs text-muted-foreground">
                    {t('orders.desk.zone')}: {zone.nameEn}
                  </p>
                )}
              </div>
            </section>

            <section className="rounded-lg border border-border bg-card p-5">
              <h2 className="mb-3 text-base font-semibold tracking-tight">
                {t('orders.detail.lines')}
              </h2>
              <table className="w-full text-sm">
                <caption className="sr-only">{t('orders.detail.lines')}</caption>
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="pb-2 font-medium">{t('orders.desk.items')}</th>
                    <th className="pb-2 text-right font-medium">{t('orders.desk.qty')}</th>
                    <th className="pb-2 text-right font-medium">{t('orders.desk.unitPrice')}</th>
                    <th className="pb-2 text-right font-medium">{t('orders.desk.lineTotal')}</th>
                  </tr>
                </thead>
                <tbody>
                  {order.lines.map((line) => (
                    <tr key={line.id} className="border-b border-border last:border-b-0">
                      <td className="py-2.5">
                        <span className="flex items-center gap-3">
                          <ProductImage skuId={line.skuId} alt={line.productName} />
                          <span className="min-w-0">
                            <span className="block font-medium tabular-nums">{line.skuCode}</span>
                            <span className="block text-xs text-muted-foreground">
                              {line.productName}
                            </span>
                          </span>
                        </span>
                      </td>
                      <td className="text-right tabular-nums">{line.qty}</td>
                      <td className="text-right">
                        <Money poisha={line.unitPricePoisha} locale={locale} />
                      </td>
                      <td className="text-right">
                        <Money
                          poisha={(
                            BigInt(line.unitPricePoisha) * BigInt(line.qty) -
                            BigInt(line.discountPoisha)
                          ).toString()}
                          locale={locale}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section className="rounded-lg border border-border bg-card p-5">
              <h2 className="mb-4 text-base font-semibold tracking-tight">
                {t('orders.detail.timeline')}
              </h2>
              {/* A vertical line of events, newest last: what happened, then when and by whom. */}
              <ol className="relative ml-1.5 space-y-5 border-l border-border pl-5">
                {order.timeline.map((entry) => (
                  <li key={entry.id} className="relative">
                    <span
                      aria-hidden="true"
                      className="absolute top-1.5 -left-6 size-2 rounded-full bg-muted-foreground ring-4 ring-card"
                    />
                    <div className="text-sm">
                      <TimelineText entry={entry} />
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      <DateTime value={entry.at} /> · {t('orders.timeline.by')}{' '}
                      {nameOf(entry.actorUserId)}
                    </p>
                  </li>
                ))}
              </ol>
            </section>
          </div>

          <aside className="space-y-4">
            <section className="space-y-3 rounded-lg border border-border bg-card p-5">
              <h2 className="text-base font-semibold tracking-tight">
                {t('orders.detail.amounts')}
              </h2>
              <dl className="space-y-1.5 text-sm">
                <Row label={t('orders.desk.itemsTotal')} poisha={order.amounts.itemsPoisha} />
                <Row label={t('orders.desk.discountTotal')} poisha={order.amounts.discountPoisha} />
                {(order.appliedOffers ?? []).length === 0 ? null : (
                  <div className="text-xs text-muted-foreground">
                    <dt className="sr-only">{tw('oe.detail.offers')}</dt>
                    <dd>
                      {tw('oe.detail.offers')}:{' '}
                      {(order.appliedOffers ?? []).map((offer) => offer.title).join(', ')}
                    </dd>
                  </div>
                )}
                <Row
                  label={t('orders.desk.deliveryTotal')}
                  poisha={order.amounts.deliveryChargePoisha}
                />
                <Row label={t('orders.detail.advance')} poisha={order.amounts.advancePaidPoisha} />
                <div className="mt-1 flex items-baseline justify-between border-t border-border pt-3">
                  <dt className="font-medium">{t('orders.desk.cod')}</dt>
                  <dd className="text-xl font-semibold">
                    <Money poisha={order.amounts.codAmountPoisha} locale={locale} />
                  </dd>
                </div>
              </dl>
            </section>

            <CallsPanel order={order} nameOf={nameOf} />

            <DeliveryRecordPanel phone={order.shipTo.phone} />

            <ParcelPanel order={order} mayUpdate={mayUpdate} />

            <AdvancesPanel order={order} />
            <Suspense fallback={null}>
              <OrderCreditPanel order={order} />
              <TakebacksPanel order={order} />
            </Suspense>

            <WebsitePanel orderId={order.id} channel={order.channel} />

            <PackingPanel orderId={order.id} />
            <ReturnPanel orderId={order.id} />
            <OrderPrintsPanel orderId={order.id} />
            {/* M54: what the ad platforms were told of this order (read Tracking). */}
            <Suspense fallback={null}>
              <TrackingPanel orderId={order.id} />
            </Suspense>

            {order.notes === null && sourceEntries.length === 0 ? null : (
              <section className="space-y-3 rounded-lg border border-border bg-card p-5 text-sm">
                {order.notes === null ? null : (
                  <div>
                    <h2 className="text-xs font-medium text-muted-foreground">
                      {t('orders.detail.notes')}
                    </h2>
                    <p>{order.notes}</p>
                  </div>
                )}
                {sourceEntries.length === 0 ? null : (
                  <div>
                    <h2 className="text-xs font-medium text-muted-foreground">
                      {t('orders.detail.source')}
                    </h2>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs">
                      {sourceEntries.map(([key, value]) => (
                        <div key={key} className="contents">
                          <dt className="text-muted-foreground">{key}</dt>
                          <dd className="break-all">{String(value)}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </section>
            )}
          </aside>
        </div>
      </div>
    </OwnerGuardProvider>
  );
}

function Row({ label, poisha }: { readonly label: string; readonly poisha: string }) {
  const { locale } = useLocale();
  return (
    <div className="flex items-baseline justify-between">
      <dt className="text-muted-foreground">{label}</dt>
      <dd>
        <Money poisha={poisha} locale={locale} />
      </dd>
    </div>
  );
}

/** M41's activities on an order (D-710 to D-719), in the workflow section. */
const WORKFLOW_ACTIVITY: Readonly<Record<string, MessageKey>> = {
  'order.released': 'wf.tl.released',
  'order.acted_over_owner': 'wf.tl.actedOver',
  'order.call_logged': 'wf.tl.call',
  'order.offered': 'wf.tl.offered',
  'order.offer_accepted': 'wf.tl.accepted',
  'order.offer_declined': 'wf.tl.declined',
  'order.offer_expired': 'wf.tl.expired',
  'order.slip_printed': 'wf.tl.printed',
};

const ACTIVITY: Readonly<Record<string, OrdersMessageKey>> = {
  'order.claimed': 'orders.timeline.claimed',
  'order.assigned': 'orders.timeline.assigned',
  'order.edited': 'orders.timeline.edited',
  'order.advance_received': 'orders.timeline.advance',
  'order.advance_claimed': 'orders.timeline.advanceClaimed',
  'order.advance_verified': 'orders.timeline.advanceVerified',
  'order.advance_rejected': 'orders.timeline.advanceRejected',
  'order.advance_refunded': 'orders.timeline.advanceRefunded',
  'order.advance_voided': 'orders.timeline.advanceVoided',
  'intake.order_received': 'orders.timeline.intake',
  'courier.booking.queued': 'orders.timeline.courier',
  'courier.handover.confirmed': 'orders.timeline.handover',
  'courier.status.set_manually': 'orders.timeline.courierStatus',
};

function TimelineText({ entry }: { readonly entry: TimelineEntry }) {
  const t = useOrdersT();
  const tw = useT();
  if (entry.kind === 'status') {
    if (entry.from === null) return <span>{t('orders.timeline.created')}</span>;
    return (
      <span className="inline-flex items-center gap-1.5">
        {t('orders.timeline.moved')} <OrderStatusBadge status={entry.to} />
        {entry.reason === null ? null : (
          <span className="text-muted-foreground">({entry.reason})</span>
        )}
      </span>
    );
  }
  const key = ACTIVITY[entry.action];
  const workflow = WORKFLOW_ACTIVITY[entry.action];
  if (key === undefined && workflow !== undefined) return <span>{tw(workflow)}</span>;
  return (
    <span>{key === undefined ? `${t('orders.timeline.other')}: ${entry.action}` : t(key)}</span>
  );
}
