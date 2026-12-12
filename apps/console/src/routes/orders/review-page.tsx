import { Button, ConfirmDialog, DateTime, Money, controlClassName } from '@elysium/ui';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAbility, useSession } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/reviews.js';
import '../../i18n/workflow.js';
import { useStaffNames } from '../../staff-names.js';
import { OrderPhoneCalls } from '../calls/order-phone-calls.js';
import { listAgents } from './api.js';
import { ordersPath } from './paths.js';
import { ReviewEditor } from './review-editor.js';
import { ReviewBadges } from './review-queue.js';
import {
  REVIEWS_KEY,
  assignReview,
  claimReview,
  getReview,
  logReviewCall,
  redoReview,
  releaseReview,
  type ReviewDetail,
} from './reviews-api.js';
import { CALL_OUTCOMES, type CallOutcome } from './workflow-api.js';
import { localInputToIso } from './workflow-logic.js';

export function ReviewPage() {
  const { reviewId } = useParams({ strict: false });
  const read = useAbility().can('read', 'Order');
  const t = useT();
  const q = useQuery({
    queryKey: [...REVIEWS_KEY, 'detail', reviewId],
    queryFn: read && reviewId ? () => getReview(reviewId) : skipToken,
    refetchInterval: 30000,
  });
  if (!read) return <p>{t('rv.deniedDetail')}</p>;
  if (q.isError) return <p role="alert">{q.error.message}</p>;
  if (!q.data) return <p>{t('rv.loading')}</p>;
  return <ReviewDesk key={reviewId} data={q.data} />;
}

function ReviewDesk({ data }: { data: ReviewDetail }) {
  const { review, order } = data;
  const t = useT();
  const { locale } = useLocale();
  const ability = useAbility();
  const session = useSession().context;
  const cache = useQueryClient();
  const navigate = useNavigate();
  const supervisor = ability.can('update', 'OrderWorkflow');
  const admin = session !== null && (session.isSuperAdmin || session.roles.includes('org_admin'));
  const mayWork =
    ability.can('update', 'Order') &&
    review.status === 'open' &&
    (review.source !== 'redo' || admin);
  const staff = useStaffNames([
    review.assignedTo,
    review.doneBy,
    ...data.calls.map((c) => c.calledBy),
  ]);
  const [pending, setPending] = useState<((ack: boolean) => void) | null>(null);
  function guard(action: (ack: boolean) => void) {
    if (review.assignedTo && review.assignedTo !== session?.userId) setPending(() => action);
    else action(false);
  }
  const agents = useQuery({
    queryKey: ['orders', 'agents'],
    queryFn: listAgents,
    enabled: supervisor && mayWork,
  });
  const act = useMutation({
    mutationFn: async (action: () => Promise<unknown>) => {
      await action();
    },
    onSettled: () => cache.invalidateQueries({ queryKey: ['orders'] }),
  });
  const [target, setTarget] = useState('');
  return (
    <main className="mx-auto max-w-5xl space-y-5">
      <Link className="text-sm underline" to={ordersPath('/orders/reviews')}>
        {t('rv.back')}
      </Link>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('rv.titleOf').replace('{no}', order.orderNo)}</h1>
        <Link className="underline" to={ordersPath(`/orders/${order.id}`)}>
          {order.orderNo}
        </Link>{' '}
        · {order.buyer} · {order.phone}
        <p>
          {t('rv.courier.says')} {review.courier.rawStatus} ·{' '}
          {review.courier.collectedPoisha === null ? (
            t('rv.courier.noAmount')
          ) : (
            <Money poisha={review.courier.collectedPoisha} locale={locale} />
          )}{' '}
          {review.courier.reportedAt && <DateTime value={review.courier.reportedAt} />}
        </p>
        {data.statementAmountPoisha !== null && (
          <p>
            {t('rv.courier.statement')}{' '}
            <Money poisha={data.statementAmountPoisha} locale={locale} />
          </p>
        )}
        <ReviewBadges review={review} />
      </header>
      {review.status === 'open' && (
        <section className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-4">
          <h2 className="font-semibold">
            {review.assignedTo === null
              ? t('rv.holder.nobody')
              : review.assignedTo === session?.userId
                ? t('rv.holder.mine')
                : t('rv.holder.other').replace(
                    '{name}',
                    staff(review.assignedTo) ?? t('rv.someone'),
                  )}
          </h2>
          {mayWork && review.assignedTo === null && (
            <Button
              disabled={act.isPending}
              onClick={() => act.mutate(() => claimReview(review.id))}
            >
              {t('rv.take')}
            </Button>
          )}
          {mayWork && review.source !== 'redo' && review.assignedTo === session?.userId && (
            <Button
              variant="outline"
              disabled={act.isPending}
              onClick={() => act.mutate(() => releaseReview(review.id))}
            >
              {t('rv.release')}
            </Button>
          )}
          {mayWork && review.source !== 'redo' && supervisor && (
            <>
              <select
                className={controlClassName}
                aria-label={t('rv.handPerson')}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
              >
                <option value="">{t('rv.handChoose')}</option>
                <option value="queue">{t('rv.handQueue')}</option>
                {agents.data?.items
                  .filter((a) =>
                    a.roles.some((r) =>
                      ['sales', 'org_admin', 'branch_manager', 'warehouse'].includes(r),
                    ),
                  )
                  .map((a) => (
                    <option key={a.userId} value={a.userId}>
                      {a.name}
                    </option>
                  ))}
              </select>
              <Button
                variant="outline"
                disabled={!target || act.isPending}
                onClick={() =>
                  act.mutate(() => assignReview(review.id, target === 'queue' ? null : target))
                }
              >
                {t('rv.hand')}
              </Button>
            </>
          )}
        </section>
      )}
      <ReviewCalls data={data} mayWork={mayWork} guard={guard} />
      {mayWork && <ReviewEditor data={data} guard={guard} />}
      {review.status === 'open' && !mayWork && <p>{t('rv.readOnly')}</p>}
      {review.status === 'withdrawn' && <p>{t('rv.withdrawn')}</p>}
      {review.status === 'done' && (
        <section className="space-y-2 rounded-lg border border-border p-4">
          <h2 className="font-semibold">{t('rv.done.title')}</h2>
          {review.outcome && <p>{t(`rv.outcome.${review.outcome}`)}</p>}
          {review.totalPaidPoisha !== null && (
            <p>
              {t('rv.sum.buyerPaid')} <Money poisha={review.totalPaidPoisha} locale={locale} />
            </p>
          )}
          {review.deliveryPaidPoisha !== null && (
            <p>
              {t('rv.sum.delivery')} <Money poisha={review.deliveryPaidPoisha} locale={locale} />
            </p>
          )}
          {data.recorded
            .filter((l) => l.keptQty > 0)
            .map((l) => (
              <p key={l.skuId}>
                {data.lines.find((x) => x.skuId === l.skuId)?.productName} · {l.keptQty} ×{' '}
                <Money poisha={l.unitPricePoisha} locale={locale} />
              </p>
            ))}
          {review.returnReason && (
            <p>
              {t('rv.done.reason')} · {review.returnReason}
            </p>
          )}
          {review.note && <p>{review.note}</p>}
          {review.doneAt && (
            <p>
              {t('rv.done.by')} {staff(review.doneBy) ?? t('rv.someone')} ·{' '}
              <DateTime value={review.doneAt} />
            </p>
          )}
          {admin && data.history[0]?.id === review.id && (
            <Button
              variant="outline"
              disabled={act.isPending}
              onClick={() =>
                act.mutate(async () => {
                  const next = await redoReview(order.id);
                  await navigate({ to: ordersPath(`/orders/reviews/${next.reviewId}`) });
                })
              }
            >
              {t('rv.done.redo')}
            </Button>
          )}
          {data.history[0] && data.history[0].id !== review.id && (
            <Link className="underline" to={ordersPath(`/orders/reviews/${data.history[0].id}`)}>
              {t('rv.done.newer')}
            </Link>
          )}
        </section>
      )}
      {act.error && <p role="alert">{act.error.message}</p>}
      <ConfirmDialog
        closeLabel={t('rv.close')}
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        title={t('rv.ack.title')}
        description={t('rv.ack.detail')}
        confirmLabel={t('rv.ack.go')}
        cancelLabel={t('rv.ack.stop')}
        onConfirm={() => {
          pending?.(true);
          setPending(null);
        }}
      />
    </main>
  );
}

function ReviewCalls({
  data,
  mayWork,
  guard,
}: {
  data: ReviewDetail;
  mayWork: boolean;
  guard: (action: (ack: boolean) => void) => void;
}) {
  const t = useT();
  const cache = useQueryClient();
  const [outcome, setOutcome] = useState<CallOutcome>('reached');
  const [callback, setCallback] = useState('');
  const [note, setNote] = useState('');
  const at = localInputToIso(callback);
  const save = useMutation({
    mutationFn: (ack: boolean) =>
      logReviewCall(
        data.review.id,
        { outcome, ...(outcome === 'call_back' && at ? { callBackAt: at } : {}), note },
        ack,
      ),
    onSuccess: async () => {
      setNote('');
      await cache.invalidateQueries({ queryKey: REVIEWS_KEY });
    },
  });
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4">
      <h2 className="font-semibold">{t('rv.calls.title')}</h2>
      <OrderPhoneCalls
        orderId={data.order.id}
        orderNo={data.order.orderNo}
        phone={data.order.phone}
        callable={false}
      />
      {mayWork && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            guard((ack) => save.mutate(ack));
          }}
        >
          <label>
            {t('wf.calls.outcome')}
            <select
              className={controlClassName}
              value={outcome}
              onChange={(e) => setOutcome(e.target.value as CallOutcome)}
            >
              {CALL_OUTCOMES.map((o) => (
                <option key={o} value={o}>
                  {t(`wf.outcome.${o}`)}
                </option>
              ))}
            </select>
          </label>
          {outcome === 'call_back' && (
            <label>
              {t('wf.calls.callBackAt')}
              <input
                className={controlClassName}
                type="datetime-local"
                required
                value={callback}
                onChange={(e) => setCallback(e.target.value)}
              />
            </label>
          )}
          <label>
            {t('wf.calls.note')}
            <input
              className={controlClassName}
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <Button
            type="submit"
            variant="outline"
            disabled={save.isPending || (outcome === 'call_back' && !at)}
          >
            {t('wf.calls.log')}
          </Button>
        </form>
      )}
      {save.error && <p role="alert">{save.error.message}</p>}
      {data.calls.map((c) => (
        <p className="text-sm" key={c.id}>
          {t(`wf.outcome.${c.outcome}`)} {c.calledAt && <DateTime value={c.calledAt} />} {c.note}{' '}
          {c.callBackAt && (
            <>
              <span>{t('wf.calls.callBack')} </span>
              <DateTime value={c.callBackAt} />
            </>
          )}
        </p>
      ))}
    </section>
  );
}
