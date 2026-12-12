import type { MessageKey } from '@elysium/i18n';
import {
  Button,
  EmptyState,
  ErrorState,
  Money,
  PermissionGate,
  Select,
  Skeleton,
  cn,
  controlClassName,
  poishaToTaka,
  takaToPoisha,
} from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { Minus, Plus, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';

import { ApiError } from '../../api.js';
import { useAbility } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/order-edit.js';
import '../../i18n/takebacks.js';
import { getOrder, type OrderDetail } from './api.js';
import { stepPicked } from './customer-return-logic.js';
import { FieldBlock, Segmented, SummaryRow } from './customer-return.js';
import {
  addNewPiece,
  quoteExchange,
  stepNewPiece,
  type ExchangeNewLine,
} from './exchange-logic.js';
import { useOrdersT, type OrdersMessageKey } from './messages.js';
import { BackLink, OwnerGuarded } from './order-edit.js';
import { OrderProductPicker } from './order-product-picker.js';
import { useOwnerGuard } from './owner-guard.js';
import { OrderStatusBadge } from './parts.js';
import { ordersPath } from './paths.js';
import { RETURN_REASONS, type ReturnReason } from './returns-logic.js';
import { openExchange, orderTakebacks, type RefundChoice } from './takebacks-api.js';

/**
 * A courier exchange (M59, D-1053, D-1056): `/orders/$orderId/exchange`.
 *
 * The buyer called to swap pieces they received (the owner's rule: nothing is offered to the
 * buyer). The agent chooses the pieces coming back and the new pieces going out. The server
 * fixes the credit (what the buyer paid for the pieces back) and raises a confirmed order marked
 * Exchange whose COD is the new pieces and their delivery charge less that credit. It is booked
 * in the courier's own panel; when it is delivered the original's sale is swapped into the
 * credit, and its rider brings the old pieces to the return station. Nothing is booked before.
 */

/** Reasons that only describe a parcel that never reached the buyer. */
const BEFORE_DELIVERY: readonly ReturnReason[] = [
  'customer_refused',
  'customer_unreachable',
  'wrong_address',
];
const REASONS = RETURN_REASONS.filter((code) => !BEFORE_DELIVERY.includes(code));

const control = `${controlClassName} w-full disabled:opacity-50`;

export function ExchangePage() {
  const ability = useAbility();
  const t = useT();
  const params = useParams({ strict: false }) as unknown as { orderId?: string };
  const orderId = params.orderId ?? '';
  const order = useQuery({
    queryKey: ['orders', 'detail', orderId],
    queryFn: () => getOrder(orderId),
    enabled: orderId !== '',
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
  const takebacks = useQuery({
    queryKey: ['orders', 'takebacks', orderId],
    queryFn: () => orderTakebacks(orderId),
    enabled: orderId !== '',
  });
  return (
    <PermissionGate
      allowed={ability.can('create', 'Order') && ability.can('update', 'Order')}
      explain={{ title: t('orders.deniedTitle'), detail: t('orders.deniedDetail') }}
    >
      <div className="space-y-5" data-scan-capture="">
        <BackLink orderId={orderId} />
        {order.isPending || takebacks.isPending ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-8 w-64" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : order.isError || takebacks.isError ? (
          <ErrorState
            title={t('orders.errorTitle')}
            detail={(order.error ?? takebacks.error)?.message ?? ''}
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void order.refetch();
                  void takebacks.refetch();
                }}
              >
                {t('orders.retry')}
              </Button>
            }
          />
        ) : !takebacks.data.canOpen ? (
          <EmptyState title={t('tb.x.notOpen')} detail={takebacks.data.refusal ?? ''} />
        ) : (
          <OwnerGuarded order={order.data}>
            <ExchangeForm
              order={order.data}
              collectionDifferencePoisha={takebacks.data.collectionDifferencePoisha}
            />
          </OwnerGuarded>
        )}
      </div>
    </PermissionGate>
  );
}

/** What the screen shows of a new piece; the price the agent may change. */
interface PieceDetails {
  readonly name: string;
  readonly label: string;
  readonly code: string;
}

function ExchangeForm({
  order,
  collectionDifferencePoisha,
}: {
  readonly order: OrderDetail;
  readonly collectionDifferencePoisha: string;
}) {
  const t = useT();
  const o = useOrdersT();
  const { locale } = useLocale();
  const id = useId();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { guard } = useOwnerGuard();
  const held = useMemo(() => order.lines.filter((line) => line.deliveredQty > 0), [order.lines]);
  const [picked, setPicked] = useState<Record<string, number>>({});
  const [lines, setLines] = useState<ExchangeNewLine[]>([]);
  const [details, setDetails] = useState<Record<string, PieceDetails>>({});
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [returnReason, setReturnReason] = useState<ReturnReason | ''>('');
  const [chargeText, setChargeText] = useState<string | null>(null);
  const [refundChoice, setRefundChoice] = useState<RefundChoice>('credit');
  const [note, setNote] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const chargeShown = chargeText ?? poishaToTaka(order.amounts.deliveryChargePoisha);
  const typedCharge = takaToPoisha(chargeShown);
  const pricedLines = lines.map((line) => ({
    ...line,
    unitPricePoisha: takaToPoisha(prices[line.skuId] ?? '') ?? '',
  }));
  const priceInvalid =
    typedCharge === null ||
    typedCharge.startsWith('-') ||
    pricedLines.some((line) => line.unitPricePoisha === '' || line.unitPricePoisha.startsWith('-'));
  const quote = priceInvalid
    ? ({ ok: false, problem: 'price' } as const)
    : quoteExchange(
        {
          discountPoisha: order.amounts.discountPoisha,
          deliveryChargePoisha: order.amounts.deliveryChargePoisha,
          collectionDifferencePoisha,
          lines: order.lines,
        },
        picked,
        pricedLines,
        typedCharge,
      );

  const open = useMutation({
    mutationFn: (ack: boolean) =>
      openExchange(
        order.id,
        {
          returnLines: Object.entries(picked)
            .filter(([, qty]) => qty > 0)
            .map(([orderLineId, qty]) => ({ orderLineId, qty })),
          returnReason: returnReason as ReturnReason,
          ...(note.trim() === '' ? {} : { note: note.trim() }),
          lines: pricedLines.map((line) => ({
            skuId: line.skuId,
            qty: line.qty,
            unitPricePoisha: line.unitPricePoisha,
          })),
          // Always the charge the summary used, so the COD it showed is the parcel's.
          ...(typedCharge === null ? {} : { deliveryChargePoisha: typedCharge }),
          refundChoice,
        },
        ack,
      ),
    onSuccess: async (opened) => {
      await queryClient.invalidateQueries({ queryKey: ['orders'] });
      await navigate({ to: ordersPath(`/orders/${opened.exchangeOrder.id}`) });
    },
    onError: (error) =>
      setProblem(`${t('tb.failed')} ${error instanceof Error ? error.message : String(error)}`),
  });

  const ready = quote.ok && returnReason !== '' && !open.isPending;
  const quoteProblem = quote.ok
    ? null
    : quote.problem === 'price'
      ? t('tb.x.priceInvalid')
      : quote.problem === 'nothing_back'
        ? t('tb.x.nothingBack')
        : quote.problem === 'nothing_new'
          ? t('tb.x.nothingNew')
          : quote.problem === 'unpaid'
            ? t('tb.x.unpaid')
            : t('tb.new.notOnOrder');
  const money = (value: string | null) =>
    value === null ? '—' : <Money poisha={value} locale={locale} />;

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        setProblem(null);
        guard((ack) => open.mutate(ack));
      }}
    >
      <header className="space-y-1">
        <h1 className="flex flex-wrap items-center gap-3 text-lg font-semibold tracking-tight">
          {t('tb.x.title')}
          <span className="tabular-nums">{order.orderNo}</span>
          <OrderStatusBadge status={order.status} />
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">{t('tb.x.subtitle')}</p>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="space-y-5">
          <section
            aria-labelledby={`${id}-back`}
            className="space-y-3 rounded-lg border border-border bg-card p-4"
          >
            <h2 id={`${id}-back`} className="text-sm font-medium">
              {t('tb.x.back')}
            </h2>
            <ul className="divide-y divide-border rounded-md border border-border">
              {held.map((line) => {
                const count = picked[line.id] ?? 0;
                return (
                  <li
                    key={line.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{line.productName}</span>
                      <span className="text-xs text-muted-foreground">
                        {line.skuCode} · {t('tb.new.held')}:{' '}
                        <span className="tabular-nums">{String(line.deliveredQty)}</span>
                      </span>
                    </span>
                    <Stepper
                      count={count}
                      name={line.productName}
                      max={line.deliveredQty}
                      onStep={(by) => setPicked((current) => stepPicked(current, line, by))}
                    />
                  </li>
                );
              })}
            </ul>
          </section>

          <section
            aria-labelledby={`${id}-out`}
            className="space-y-3 rounded-lg border border-border bg-card p-4"
          >
            <h2 id={`${id}-out`} className="text-sm font-medium">
              {t('tb.x.out')}
            </h2>
            {lines.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('tb.x.outEmpty')}</p>
            ) : (
              <ul className="divide-y divide-border rounded-md border border-border">
                {lines.map((line) => {
                  const piece = details[line.skuId];
                  const name = `${piece?.name ?? ''} ${piece?.label ?? ''}`.trim();
                  return (
                    <li
                      key={line.skuId}
                      className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{name}</span>
                        <span className="text-xs text-muted-foreground">{piece?.code}</span>
                      </span>
                      <label className="flex items-center gap-2" htmlFor={`${id}-${line.skuId}`}>
                        <span className="text-xs text-muted-foreground">{t('tb.x.price')}</span>
                        <input
                          id={`${id}-${line.skuId}`}
                          inputMode="decimal"
                          value={prices[line.skuId] ?? ''}
                          className={cn(control, 'w-28 text-right tabular-nums')}
                          onChange={(event) =>
                            setPrices((current) => ({
                              ...current,
                              [line.skuId]: event.target.value,
                            }))
                          }
                        />
                      </label>
                      <Stepper
                        count={line.qty}
                        name={name}
                        max={null}
                        onStep={(by) =>
                          setLines((current) => stepNewPiece(current, line.skuId, by))
                        }
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`${t('tb.x.remove')}: ${name}`}
                        onClick={() =>
                          setLines((current) => stepNewPiece(current, line.skuId, -line.qty))
                        }
                      >
                        <X aria-hidden />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
            {notice === null ? null : (
              <p role="status" className="text-sm text-muted-foreground">
                {notice}
              </p>
            )}
            <OrderProductPicker
              locationId={order.locationId}
              onOrder={new Set(lines.map((line) => line.skuId))}
              onAdd={(product, variant) => {
                setLines((current) =>
                  addNewPiece(current, {
                    skuId: variant.skuId,
                    unitPricePoisha: variant.pricePoisha,
                  }),
                );
                setDetails((current) => ({
                  ...current,
                  [variant.skuId]: { name: product.name, label: variant.label, code: variant.code },
                }));
                setPrices((current) =>
                  current[variant.skuId] === undefined
                    ? { ...current, [variant.skuId]: poishaToTaka(variant.pricePoisha) }
                    : current,
                );
                setNotice(
                  t('tb.x.added').replace('{item}', `${product.name} ${variant.label}`.trim()),
                );
              }}
            />
          </section>

          <section className="grid gap-4 rounded-lg border border-border bg-card p-4 sm:grid-cols-2">
            <FieldBlock label={t('tb.new.reason')} id={`${id}-reason`}>
              <Select
                id={`${id}-reason`}
                required
                value={returnReason}
                placeholder={t('tb.new.chooseReason')}
                onValueChange={(value) => setReturnReason(value as ReturnReason | '')}
                options={REASONS.map((code) => ({
                  value: code,
                  label: o(`orders.reason.${code}` as OrdersMessageKey),
                }))}
              />
            </FieldBlock>
            <FieldBlock
              label={t('tb.x.delivery')}
              id={`${id}-charge`}
              hint={t('tb.x.deliveryHint')}
            >
              <input
                id={`${id}-charge`}
                inputMode="decimal"
                value={chargeShown}
                aria-invalid={typedCharge === null || typedCharge.startsWith('-')}
                className={cn(control, 'text-right tabular-nums')}
                onChange={(event) => setChargeText(event.target.value)}
              />
            </FieldBlock>
            <div className="sm:col-span-2">
              <Segmented
                label={t('tb.x.choice')}
                value={refundChoice}
                options={(['credit', 'refund'] as const).map((value) => ({
                  value,
                  label: t(`tb.choice.${value}` as MessageKey),
                }))}
                onChange={setRefundChoice}
              />
            </div>
            <FieldBlock label={t('tb.new.note')} id={`${id}-note`}>
              <textarea
                id={`${id}-note`}
                value={note}
                maxLength={500}
                rows={2}
                className={cn(control, 'h-auto py-2')}
                onChange={(event) => setNote(event.target.value)}
              />
            </FieldBlock>
          </section>
        </div>

        <aside
          aria-labelledby={`${id}-summary`}
          className="h-fit space-y-3 rounded-lg border border-border bg-card p-4"
        >
          <h2 id={`${id}-summary`} className="text-sm font-medium">
            {t('tb.x.summary')}
          </h2>
          <dl className="space-y-2 text-sm" data-testid="exchange-summary">
            {quote.ok && quote.shortPoisha !== '0' ? (
              <>
                <SummaryRow label={t('tb.value')}>{money(quote.valuePoisha)}</SummaryRow>
                <SummaryRow label={t('tb.new.short')}>
                  {money((-BigInt(quote.shortPoisha)).toString())}
                </SummaryRow>
              </>
            ) : null}
            <SummaryRow label={t('tb.x.credit')}>
              {money(quote.ok ? quote.creditPoisha : null)}
            </SummaryRow>
            <SummaryRow label={t('tb.x.newItems')}>
              {money(quote.ok ? quote.newItemsPoisha : null)}
            </SummaryRow>
            <SummaryRow label={t('tb.x.deliveryRow')}>
              {money(quote.ok ? quote.deliveryChargePoisha : null)}
            </SummaryRow>
            <SummaryRow label={t('tb.x.cod')} strong divided>
              {money(quote.ok ? quote.codPoisha : null)}
            </SummaryRow>
            <SummaryRow label={t('tb.x.leftover')}>
              {money(quote.ok ? quote.leftoverPoisha : null)}
            </SummaryRow>
          </dl>
          {quoteProblem === null ? null : (
            <p role="status" className="text-sm text-muted-foreground">
              {quoteProblem}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{t('tb.x.booking')}</p>
          {problem === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={!ready}>
            {t('tb.x.submit')}
          </Button>
        </aside>
      </div>
    </form>
  );
}

/** One fewer and one more, with the count between them. `max` null: no ceiling. */
function Stepper({
  count,
  name,
  max,
  onStep,
}: {
  readonly count: number;
  readonly name: string;
  readonly max: number | null;
  readonly onStep: (by: number) => void;
}) {
  const t = useT();
  return (
    <span className="flex items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`${t('tb.new.less')}: ${name}`}
        disabled={count === 0}
        onClick={() => onStep(-1)}
      >
        <Minus aria-hidden />
      </Button>
      <span className="w-6 text-center font-semibold tabular-nums" aria-live="polite">
        {String(count)}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`${t('tb.new.more')}: ${name}`}
        disabled={max !== null && count >= max}
        onClick={() => onStep(1)}
      >
        <Plus aria-hidden />
      </Button>
    </span>
  );
}
