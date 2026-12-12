import { REVIEW_PRICE_SOURCE_VALUES } from '@elysium/contracts';
import { Button, controlClassName, poishaToTaka, takaToPoisha } from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useT } from '../../i18n/locale.js';
import '../../i18n/reviews.js';
import { useScanHandler } from '../../lib/scanner.js';
import { OffersPanel } from './offers-panel.js';
import { Total, useSettled } from './order-edit.js';
import { RETURN_REASONS } from './returns-logic.js';
import {
  quoteReview,
  saveReview,
  REVIEWS_KEY,
  type ReviewChoices,
  type ReviewDetail,
  type ReviewLine,
  type ReviewOutcome,
  type ReviewPriceSource,
} from './reviews-api.js';

const outcomes: readonly ReviewOutcome[] = ['took_all', 'took_some', 'paid_return', 'returned'];

interface LineDraft {
  qty: number;
  source: ReviewPriceSource;
  typed: string;
}

function priceFor(line: ReviewLine, source: ReviewPriceSource, typed: string): string | null {
  if (source === 'typed') return takaToPoisha(typed);
  if (source === 'flash') return line.flashPricePoisha;
  return source === 'regular' ? line.regularPricePoisha : line.orderPricePoisha;
}

export function ReviewEditor({
  data,
  guard,
}: {
  data: ReviewDetail;
  guard: (action: (ack: boolean) => void) => void;
}) {
  const t = useT();
  const cache = useQueryClient();
  const { order, review, lines } = data;
  const fullReturnDefault =
    review.source === 'backfill' && order.status === 'returned' && review.kind === 'partial';
  const [outcome, setOutcome] = useState<ReviewOutcome | ''>(
    fullReturnDefault ? 'paid_return' : '',
  );
  const [drafts, setDrafts] = useState<Record<string, LineDraft>>(() =>
    Object.fromEntries(
      lines.map((l) => [
        l.skuId,
        {
          qty: Math.min(l.deliveredQty, l.qty - l.returnedQty),
          source: 'order',
          typed: poishaToTaka(l.orderPricePoisha),
        },
      ]),
    ),
  );
  const [fee, setFee] = useState(poishaToTaka(order.deliveryChargePoisha));
  const [discount, setDiscount] = useState('0');
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const returned = outcome === 'paid_return' || outcome === 'returned';
  const patch = (id: string, change: Partial<LineDraft>) =>
    setDrafts((old) => ({ ...old, [id]: { ...old[id]!, ...change } }));
  useScanHandler((code) => {
    if (outcome !== 'took_some') return;
    const scanned = code.trim().toLowerCase();
    const line = lines.find(
      (l) => l.skuCode.toLowerCase() === scanned || l.barcode?.toLowerCase() === scanned,
    );
    if (line)
      patch(line.skuId, {
        qty: Math.min(line.qty - line.returnedQty, (drafts[line.skuId]?.qty ?? 0) + 1),
      });
  });
  const choices: ReviewChoices['lines'] = [];
  let validPrices = true;
  for (const line of lines) {
    const draft = drafts[line.skuId];
    if (!draft) continue;
    const keptQty = returned ? 0 : outcome === 'took_all' ? line.qty : draft.qty;
    const priceSource = keptQty === 0 ? 'order' : draft.source;
    const price = priceFor(line, priceSource, draft.typed);
    if (price === null || !/^\d+$/.test(price)) {
      validPrices = false;
      continue;
    }
    choices.push({ skuId: line.skuId, keptQty, priceSource, unitPricePoisha: price });
  }
  const deliveryPaidPoisha = outcome === 'returned' ? '0' : takaToPoisha(fee);
  const typedDiscountPoisha = returned ? '0' : takaToPoisha(discount);
  const valid =
    outcome !== '' &&
    validPrices &&
    deliveryPaidPoisha !== null &&
    /^\d+$/.test(deliveryPaidPoisha) &&
    typedDiscountPoisha !== null &&
    /^\d+$/.test(typedDiscountPoisha);
  const body: ReviewChoices | null = valid
    ? {
        outcome,
        lines: choices,
        discountIds: returned ? [] : selected,
        deliveryPaidPoisha,
        typedDiscountPoisha,
        returnReason: outcome === 'took_all' ? null : reason || null,
        note: note.trim() || null,
      }
    : null;
  const serialized = body === null ? null : JSON.stringify(body);
  const settled = useSettled(serialized, 250);
  const quote = useQuery({
    queryKey: [...REVIEWS_KEY, 'quote', review.id, settled],
    queryFn: () => quoteReview(review.id, JSON.parse(settled!) as ReviewChoices),
    enabled: settled !== null,
    retry: false,
  });
  const current = settled === serialized && serialized !== null ? quote.data : undefined;
  const save = useMutation({
    mutationFn: ({ choices, ack }: { choices: ReviewChoices; ack: boolean }) =>
      saveReview(review.id, choices, ack),
    onSuccess: async (detail) => {
      cache.setQueryData([...REVIEWS_KEY, 'detail', review.id], detail);
      await cache.invalidateQueries({ queryKey: ['orders'] });
    },
  });
  const unapplied =
    current !== undefined &&
    !returned &&
    selected.some((id) => !current.applied.some((a) => a.discountId === id));
  return (
    <section className="space-y-4" data-scan-capture="">
      <fieldset className="space-y-2 rounded-lg border border-border bg-card p-4">
        <legend className="font-semibold">{t('rv.outcome.legend')}</legend>
        {outcomes.map((o) => (
          <label key={o} className="flex items-center gap-2">
            <input
              type="radio"
              name="outcome"
              checked={outcome === o}
              disabled={
                (o === 'took_all' && lines.some((l) => l.returnedQty > 0)) ||
                ((o === 'took_all' || o === 'took_some') &&
                  order.status === 'returned' &&
                  lines.every((l) => l.deliveredQty === 0))
              }
              onChange={() => setOutcome(o)}
            />
            {t(`rv.outcome.${o}`)}
          </label>
        ))}
        {fullReturnDefault && <p className="text-sm">{t('rv.outcome.prefilled')}</p>}
      </fieldset>
      {outcome !== '' && (
        <>
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="space-y-3 rounded-lg border border-border bg-card p-4">
              {!returned && (
                <>
                  <h2 className="font-semibold">{t('rv.lines.title')}</h2>
                  {lines.map((line) => {
                    const draft = drafts[line.skuId];
                    if (!draft) return null;
                    return (
                      <fieldset key={line.skuId} className="space-y-2 border-t border-border pt-2">
                        <legend>
                          {line.productName} · {line.skuCode}
                        </legend>
                        <p className="text-xs">
                          {t('rv.lines.ordered')} {line.qty} · {t('rv.lines.back')}{' '}
                          {line.returnedQty}
                        </p>
                        <label>
                          {t('rv.lines.kept')}
                          <input
                            type="number"
                            className={controlClassName}
                            min={0}
                            max={line.qty - line.returnedQty}
                            value={outcome === 'took_all' ? line.qty : draft.qty}
                            disabled={outcome === 'took_all'}
                            onChange={(e) =>
                              patch(line.skuId, {
                                qty: Math.min(
                                  line.qty - line.returnedQty,
                                  Math.max(0, Math.trunc(Number(e.target.value))),
                                ),
                              })
                            }
                          />
                        </label>
                        <label>
                          {t('rv.lines.price')}
                          <select
                            className={controlClassName}
                            value={draft.source}
                            onChange={(e) => {
                              const source = REVIEW_PRICE_SOURCE_VALUES.find(
                                (value) => value === e.target.value,
                              );
                              if (source !== undefined) patch(line.skuId, { source });
                            }}
                          >
                            {REVIEW_PRICE_SOURCE_VALUES.filter(
                              (s) => s !== 'flash' || line.flashPricePoisha !== null,
                            ).map((s) => (
                              <option key={s} value={s}>
                                {t(`rv.price.${s}`)}{' '}
                                {s === 'typed'
                                  ? ''
                                  : poishaToTaka(priceFor(line, s, draft.typed) ?? '0')}
                              </option>
                            ))}
                          </select>
                        </label>
                        {draft.source === 'typed' && (
                          <label>
                            {t('rv.lines.typedOf').replace('{item}', line.productName)}
                            <input
                              className={controlClassName}
                              inputMode="decimal"
                              value={draft.typed}
                              onChange={(e) => patch(line.skuId, { typed: e.target.value })}
                            />
                          </label>
                        )}
                      </fieldset>
                    );
                  })}
                  <label className="block">
                    {t('rv.money.typedDiscount')}
                    <input
                      inputMode="decimal"
                      className={controlClassName}
                      value={discount}
                      onChange={(e) => setDiscount(e.target.value)}
                    />
                  </label>
                </>
              )}
              <label className="block">
                {t('rv.money.delivery')}
                <input
                  inputMode="decimal"
                  className={controlClassName}
                  disabled={outcome === 'returned'}
                  value={outcome === 'returned' ? '0' : fee}
                  onChange={(e) => setFee(e.target.value)}
                />
              </label>
              {outcome !== 'took_all' && (
                <label className="block">
                  {t('rv.reason.label')}
                  <select
                    className={controlClassName}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  >
                    <option value="">{t('rv.reason.choose')}</option>
                    {RETURN_REASONS.map((r) => (
                      <option key={r} value={r}>
                        {t(`orders.reason.${r}`)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="block">
                {t('rv.note.label')}
                <textarea
                  className={controlClassName}
                  value={note}
                  maxLength={500}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
            </div>
            <div className="space-y-4">
              {!returned && (
                <OffersPanel
                  offers={current?.offers}
                  applied={current?.applied ?? []}
                  selected={selected}
                  onChange={setSelected}
                  updating={quote.isFetching}
                  failed={false}
                />
              )}
              <section className="space-y-3 rounded-lg border border-border bg-card p-4">
                <h2 className="font-semibold">{t('rv.sum.title')}</h2>
                <dl className="space-y-1 text-sm">
                  <Total label={t('rv.sum.kept')} poisha={current?.totals.pricedPoisha} />
                  <Total
                    label={t('rv.sum.offers')}
                    poisha={current?.totals.offerDiscountPoisha}
                    minus
                  />
                  <Total
                    label={t('rv.sum.discount')}
                    poisha={current?.totals.typedDiscountPoisha}
                    minus
                  />
                  <Total label={t('rv.sum.delivery')} poisha={current?.totals.deliveryPaidPoisha} />
                  <Total
                    label={t('rv.sum.advance')}
                    poisha={current?.totals.advanceAppliedPoisha}
                    minus
                  />
                  <Total label={t('rv.sum.buyerPaid')} poisha={current?.totals.totalPaidPoisha} />
                  <Total label={t('rv.sum.cod')} poisha={order.codAmountPoisha} />
                  <Total
                    label={t('rv.sum.courier')}
                    poisha={review.courier.collectedPoisha ?? undefined}
                  />
                  {review.courier.collectedPoisha !== null && current && (
                    <Total
                      label={t('rv.sum.difference')}
                      poisha={(
                        BigInt(current.totals.totalPaidPoisha) -
                        BigInt(review.courier.collectedPoisha)
                      ).toString()}
                    />
                  )}
                </dl>
                {current && (
                  <p className="text-sm">
                    {current.plan.path === 'correction' && t('rv.plan.correction')}{' '}
                    {t(
                      current.plan.booking === 'none'
                        ? 'rv.plan.none'
                        : current.plan.booking === 'paid_return'
                          ? 'rv.plan.paidReturn'
                          : 'rv.plan.sale',
                    )}{' '}
                    {t('rv.plan.station').replace(
                      '{n}',
                      String(
                        current.totals.orderedUnits -
                          current.totals.keptUnits -
                          lines.reduce((n, l) => n + l.returnedQty, 0),
                      ),
                    )}
                  </p>
                )}
                {!valid && <p role="alert">{t('rv.money.invalid')}</p>}
                {serialized === settled && quote.error && <p role="alert">{quote.error.message}</p>}
                {unapplied && <p role="alert">{t('rv.offersUnapplied')}</p>}
                {save.error && <p role="alert">{save.error.message}</p>}
                <Button
                  disabled={!current || quote.isFetching || unapplied || save.isPending}
                  onClick={() => {
                    if (body && current) guard((ack) => save.mutate({ choices: body, ack }));
                  }}
                >
                  {t(save.isPending ? 'rv.saving' : 'rv.save')}
                </Button>
              </section>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
