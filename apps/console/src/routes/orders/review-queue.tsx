import { Button, DateTime, Money, StatusBadge, buttonVariants } from '@elysium/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useAbility } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/reviews.js';
import { useStaffNames } from '../../staff-names.js';
import { OrdersNav } from './parts.js';
import { ordersPath } from './paths.js';
import { listReviews, reviewsOfOrder, REVIEWS_KEY, type ReviewSummary } from './reviews-api.js';

export function ReviewBadges({ review }: { review: ReviewSummary }) {
  const t = useT();
  return (
    <span className="inline-flex flex-wrap gap-1">
      {review.urgentAt && <StatusBadge tone="danger">{t('rv.badge.urgent')}</StatusBadge>}
      {review.overdue && <StatusBadge tone="warning">{t('rv.badge.overdue')}</StatusBadge>}
      {review.courier.changedAt && (
        <StatusBadge tone="warning">{t('rv.badge.courierChanged')}</StatusBadge>
      )}
      {review.contradictedAt && (
        <StatusBadge tone="warning">{t('rv.badge.contradicted')}</StatusBadge>
      )}
    </span>
  );
}

export function ReviewQueue() {
  const t = useT();
  const { locale } = useLocale();
  const read = useAbility().can('read', 'Order');
  const [filter, setFilter] = useState<'all' | 'mine' | 'waiting' | 'done'>('all');
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: [...REVIEWS_KEY, 'queue', filter, page],
    queryFn: () =>
      listReviews({
        status: filter === 'done' ? 'done' : 'open',
        who: filter === 'done' ? 'all' : filter,
        page,
        pageSize: 30,
      }),
    enabled: read,
    refetchInterval: 30000,
  });
  const staff = useStaffNames((query.data?.items ?? []).map((row) => row.assignedTo));
  if (!read) return <p>{t('rv.deniedDetail')}</p>;
  return (
    <div className="space-y-4">
      <OrdersNav />
      <h1 className="text-2xl font-semibold">{t('rv.queue.caption')}</h1>
      <div className="flex flex-wrap gap-2" role="group" aria-label={t('rv.queue.filter')}>
        {(['all', 'mine', 'waiting', 'done'] as const).map((value) => (
          <Button
            key={value}
            size="sm"
            variant={filter === value ? 'primary' : 'outline'}
            aria-pressed={filter === value}
            onClick={() => {
              setFilter(value);
              setPage(1);
            }}
          >
            {t(`rv.queue.${value}`)}
          </Button>
        ))}
      </div>
      {query.isError && <p role="alert">{query.error.message}</p>}
      {query.isPending && <p>{t('rv.loading')}</p>}
      {query.data?.items.length === 0 && <p>{t('rv.queue.empty')}</p>}
      <ul className="divide-y divide-border rounded-lg border border-border">
        {query.data?.items.map((row) => (
          <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div>
              <Link
                className="font-semibold underline"
                to={ordersPath(`/orders/reviews/${row.id}`)}
              >
                {row.orderNo}
              </Link>{' '}
              · {row.buyer}
              <p className="text-sm">
                {t(`rv.kind.${row.kind}`)}{' '}
                {row.courier.collectedPoisha !== null && (
                  <Money locale={locale} poisha={row.courier.collectedPoisha} />
                )}
              </p>
              <ReviewBadges review={row} />
            </div>
            <div className="text-sm">
              {row.assignedTo ? (staff(row.assignedTo) ?? t('rv.someone')) : t('rv.queue.waiting')}
              {row.calls.callBackAt && (
                <p>
                  {t('rv.queue.col.callBack')} <DateTime value={row.calls.callBackAt} />
                </p>
              )}
              {row.outcome && <p>{t(`rv.outcome.${row.outcome}`)}</p>}
            </div>
          </li>
        ))}
      </ul>
      {(query.data?.total ?? 0) > 30 && (
        <div className="flex gap-2">
          <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
            {t('rv.queue.previous')}
          </Button>
          <Button
            disabled={page * 30 >= (query.data?.total ?? 0)}
            onClick={() => setPage(page + 1)}
          >
            {t('rv.queue.next')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function OrderReviewHistory({ orderId }: { orderId: string }) {
  const t = useT();
  const q = useQuery({
    queryKey: [...REVIEWS_KEY, 'order', orderId],
    queryFn: () => reviewsOfOrder(orderId),
  });
  if (!q.data?.items.length) return null;
  return (
    <section className="space-y-2 rounded-lg border border-border bg-card p-4">
      <h2 className="font-semibold">{t('rv.history.title')}</h2>
      {q.data.items.map((r) => (
        <div key={r.id} className="flex flex-wrap items-center gap-3">
          <Link
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
            to={ordersPath(`/orders/reviews/${r.id}`)}
          >
            {r.status === 'open' ? t('rv.banner.open') : t('rv.history.view')} ·{' '}
            {t('rv.badge.revision').replace('{n}', String(r.revision))}
          </Link>
          {t(`rv.status.${r.status}`)}
          <ReviewBadges review={r} />
        </div>
      ))}
    </section>
  );
}
