import { Button, Input, Label, StatusBadge, poishaToTaka } from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Check, Copy } from 'lucide-react';
import { useId, useState } from 'react';

import { ApiError } from '../../api.js';
import { useT } from '../../i18n/locale.js';
import '../../i18n/takebacks.js';
import {
  bookParcel,
  confirmHandover,
  linkConsignment,
  parcelsForOrder,
  type ParcelRow,
} from '../courier/api.js';
import { courierPath } from '../courier/courier-nav.js';
import { BOOKING_TONE, PARCEL_TONE } from '../courier/courier-ui.js';
import { useCourierT, type CourierMessageKey } from '../courier/messages.js';
import type { OrderDetail } from './api.js';
import { useOrdersT } from './messages.js';

/**
 * The order's parcel, on the order detail (D-392).
 *
 * The courier half of working an order, beside the order half: book the parcel with the
 * order's courier when the brand books by hand (§9's `manual` policy), see where the courier
 * says it is, open its tracking, and confirm a rider took it — which ships the order when it
 * is still waiting to ship (D-391). Read through `GET /v1/courier/parcels?orderId=`, the
 * courier module's own list in the caller's row scope, rather than through the order: the
 * consignment is the courier module's row (invariant 12).
 */

/** The order's parcels, shared by the panel and the lifecycle buttons (one cached query). */
export function useOrderParcels(orderId: string) {
  return useQuery({
    queryKey: ['courier', 'order-parcels', orderId],
    queryFn: () => parcelsForOrder(orderId),
  });
}

/** The parcel a courier holds for this order, pending or booked, or null (`hasLiveParcel`). */
export function liveParcelOf(items: readonly ParcelRow[]): ParcelRow | null {
  return (
    items.find((parcel) => parcel.bookingState === 'pending' || parcel.bookingState === 'booked') ??
    null
  );
}

/** Statuses from which a parcel can still be booked or handed over. */
const BEFORE_SHIPMENT: readonly string[] = ['confirmed', 'packed'];

export function ParcelPanel({
  order,
  mayUpdate,
}: {
  readonly order: OrderDetail;
  readonly mayUpdate: boolean;
}) {
  const t = useOrdersT();
  const ct = useCourierT();
  const tt = useT();
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<string | null>(null);
  const [consignmentNo, setConsignmentNo] = useState('');
  const linkId = useId();

  const parcels = useOrderParcels(order.id);

  const refresh = async () => {
    setProblem(null);
    await queryClient.invalidateQueries({ queryKey: ['courier'] });
    await queryClient.invalidateQueries({ queryKey: ['orders'] });
  };
  const failed = (error: unknown) =>
    setProblem(error instanceof ApiError ? error.message : t('orders.errorDetail'));

  const book = useMutation({
    mutationFn: () => bookParcel(order.id),
    onSuccess: refresh,
    onError: failed,
  });
  // D-1026: the parcel the courier already holds for a failed booking, by its consignment id.
  const link = useMutation({
    mutationFn: (consignmentId: string) => linkConsignment(consignmentId, consignmentNo),
    onSuccess: async () => {
      setConsignmentNo('');
      await refresh();
    },
    onError: failed,
  });
  const handover = useMutation({
    mutationFn: (consignmentId: string) => confirmHandover(consignmentId),
    onSuccess: refresh,
    onError: failed,
  });

  const current = (parcels.data?.items ?? []).filter(
    (parcel) => parcel.bookingState !== 'cancelled',
  );
  // D-1026: once a booking is live, the attempts that failed before it are history, not news.
  const items =
    liveParcelOf(current) === null
      ? current
      : current.filter((parcel) => parcel.bookingState !== 'failed');
  const waiting = BEFORE_SHIPMENT.includes(order.status);
  // An order with no courier is booked with the brand's default (D-952); with none, the server's
  // refusal names the fix and shows below.
  // D-1024: a booking that failed can be booked again (a new consignment); the system also books
  // a timed-out one again every quarter hour for a day.
  const allFailed = items.length > 0 && items.every((parcel) => parcel.bookingState === 'failed');
  const mayBook = mayUpdate && waiting && (items.length === 0 || allFailed);
  // The newest failed booking takes the consignment id (the list is newest first).
  const failedLatest = allFailed ? (items[0] ?? null) : null;
  // M59 (D-1053): an exchange waits to be booked in the courier's own panel, never again here.
  const exchangeByHand = failedLatest?.bookingFailureCode === 'EXCHANGE_BY_HAND';
  const linkValid = /^[A-Za-z0-9-]{1,64}$/.test(consignmentNo.trim());

  return (
    <section
      aria-labelledby="order-parcel-heading"
      className="space-y-2 rounded-lg border border-border bg-card p-4"
    >
      <h2 id="order-parcel-heading" className="text-sm font-medium">
        {t('orders.parcel.heading')}
      </h2>
      {parcels.isPending ? (
        <p className="text-sm text-muted-foreground">{t('orders.loading')}</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('orders.parcel.none')}</p>
      ) : (
        <ul className="space-y-3">
          {items.map((parcel) => (
            <li key={parcel.id} className="space-y-1.5 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{parcel.courierName}</span>
                {parcel.bookingState === 'booked' ? (
                  <StatusBadge tone={PARCEL_TONE[parcel.status]}>
                    {ct(`courier.status.${parcel.status}` as CourierMessageKey)}
                  </StatusBadge>
                ) : parcel.bookingFailureCode === 'EXCHANGE_BY_HAND' ? (
                  // Not a failure: waiting to be booked in the courier's panel (D-1053).
                  <StatusBadge tone="info">{tt('tb.parcel.badge')}</StatusBadge>
                ) : (
                  <StatusBadge tone={BOOKING_TONE[parcel.bookingState]}>
                    {ct(`courier.booking.${parcel.bookingState}` as CourierMessageKey)}
                  </StatusBadge>
                )}
              </div>
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('orders.parcel.consignment')}: {parcel.consignmentNo ?? '—'}
              </p>
              {order.exchangeOf != null &&
              order.status === 'shipped' &&
              HELD_ON_EXCHANGE.includes(parcel.status) ? (
                // M59 (D-1068): the courier's partial, and its word after it, wait for a person.
                <p
                  role="status"
                  className="rounded-md bg-warning-subtle px-2 py-1 text-xs text-warning-subtle-foreground"
                >
                  {tt('tb.parcel.partialHeld')}
                </p>
              ) : null}
              {parcel.bookingState === 'failed' &&
              parcel.bookingFailureMessage !== null &&
              parcel.bookingFailureCode !== 'EXCHANGE_BY_HAND' ? (
                <p className="text-xs text-destructive-text">{parcel.bookingFailureMessage}</p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Link
                  to={courierPath(`/courier/parcels/${parcel.id}`)}
                  className="text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {t('orders.parcel.tracking')}
                </Link>
                {mayUpdate && waiting && parcel.bookingState === 'booked' ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={handover.isPending}
                    onClick={() => handover.mutate(parcel.id)}
                  >
                    {t('orders.parcel.handover')}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {mayBook && exchangeByHand ? <ExchangeBooking order={order} /> : null}
      {mayBook && allFailed && !exchangeByHand ? (
        <p className="text-xs text-muted-foreground">{ct('courier.booking.autoRetry')}</p>
      ) : null}
      {mayBook && failedLatest !== null ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (linkValid && !link.isPending) link.mutate(failedLatest.id);
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={`${linkId}-no`} className="text-xs">
              {ct('courier.booking.linkLabel')}
            </Label>
            <Input
              id={`${linkId}-no`}
              value={consignmentNo}
              inputMode="numeric"
              autoComplete="off"
              className="h-8 w-40 tabular-nums"
              onChange={(event) => setConsignmentNo(event.target.value)}
            />
          </div>
          <Button size="sm" type="submit" disabled={!linkValid || link.isPending}>
            {ct('courier.booking.linkSave')}
          </Button>
        </form>
      ) : null}
      {mayBook && !exchangeByHand ? (
        <Button size="sm" variant="outline" disabled={book.isPending} onClick={() => book.mutate()}>
          {allFailed ? ct('courier.booking.retry') : t('orders.parcel.book')}
        </Button>
      ) : null}
      {problem === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
    </section>
  );
}

/**
 * M59 (D-1053): Steadfast's API has no exchange, so an exchange order is booked in its panel,
 * marked Exchange, from these details; the consignment ID it gives is entered below and checked
 * with the courier. The COD is the order's as it is now: what the rider must collect.
 */
/** What a courier says on a shipped exchange order that books nothing until a person acts. */
const HELD_ON_EXCHANGE: readonly string[] = [
  'partial_delivered',
  'return_in_transit',
  'returned_to_merchant',
  'cancelled',
];

function ExchangeBooking({ order }: { readonly order: OrderDetail }) {
  const t = useT();
  const original = order.exchangeOf?.orderNo ?? '';
  const address = [order.shipTo.addressLine, order.shipTo.area]
    .filter((part): part is string => part !== null && part !== '')
    .join(', ');
  const rows: readonly { readonly label: string; readonly value: string }[] = [
    { label: t('tb.parcel.invoice'), value: order.orderNo },
    { label: t('tb.parcel.recipient'), value: order.shipTo.name },
    { label: t('tb.parcel.phone'), value: order.shipTo.phone },
    { label: t('tb.parcel.address'), value: address },
    { label: t('tb.parcel.cod'), value: poishaToTaka(order.amounts.codAmountPoisha) },
    { label: t('tb.parcel.note'), value: t('tb.parcel.noteText').replace('{no}', original) },
  ];
  return (
    <div
      className="space-y-2 rounded-md border border-border bg-muted px-3 py-2"
      data-testid="exchange-booking"
    >
      <p className="text-sm font-medium">{t('tb.parcel.title')}</p>
      <p className="text-xs text-muted-foreground">{t('tb.parcel.detail')}</p>
      <dl className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1 text-sm">
        {rows.map((row) => (
          <CopyRow key={row.label} label={row.label} value={row.value} />
        ))}
      </dl>
    </div>
  );
}

function CopyRow({ label, value }: { readonly label: string; readonly value: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words tabular-nums">{value}</dd>
      <dd>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={`${t('tb.parcel.copy')}: ${label}`}
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          <span className="sr-only" aria-live="polite">
            {copied ? t('tb.parcel.copied') : ''}
          </span>
        </Button>
      </dd>
    </>
  );
}
