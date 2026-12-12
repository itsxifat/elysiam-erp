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
import { Minus, Plus } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';

import { ApiError } from '../../api.js';
import { useAbility } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/order-edit.js';
import '../../i18n/takebacks.js';
import { useScanHandler } from '../../lib/scanner.js';
import { getOrder, type OrderDetail } from './api.js';
import { pickProducts } from './edit-api.js';
import { lineForScan, quoteCustomerReturn, stepPicked } from './customer-return-logic.js';
import { useOrdersT, type OrdersMessageKey } from './messages.js';
import { BackLink, OwnerGuarded } from './order-edit.js';
import { useOwnerGuard } from './owner-guard.js';
import { OrderStatusBadge } from './parts.js';
import { ordersPath } from './paths.js';
import { RETURN_REASONS, type ReturnReason } from './returns-logic.js';
import {
  CUSTOMER_RETURN_HOW,
  openCustomerReturn,
  orderTakebacks,
  type CustomerReturnHow,
  type RefundChoice,
} from './takebacks-api.js';

/**
 * A customer return (M59, D-1054): `/orders/$orderId/customer-return`.
 *
 * The owner's rule: the buyer never returns anything by themselves. They call, and the agent
 * opens the return here: which pieces, why, how they come back, the charge the buyer bears (the
 * delivery charge unless agreed otherwise) and whether they get credit or a refund. Nothing is
 * booked until the return station receives the pieces, so the figures below are what the buyer
 * will be owed when every piece is back, worked out by the server's own function.
 */

/** Reasons that only describe a parcel that never reached the buyer. */
const BEFORE_DELIVERY: readonly ReturnReason[] = [
  'customer_refused',
  'customer_unreachable',
  'wrong_address',
];
const REASONS = RETURN_REASONS.filter((code) => !BEFORE_DELIVERY.includes(code));

const control = `${controlClassName} w-full disabled:opacity-50`;

export function CustomerReturnPage() {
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
      allowed={ability.can('update', 'Order')}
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
          <EmptyState title={t('tb.new.notOpen')} detail={takebacks.data.refusal ?? ''} />
        ) : (
          <OwnerGuarded order={order.data}>
            <ReturnForm
              order={order.data}
              collectionDifferencePoisha={takebacks.data.collectionDifferencePoisha}
            />
          </OwnerGuarded>
        )}
      </div>
    </PermissionGate>
  );
}

function ReturnForm({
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
  const [returnReason, setReturnReason] = useState<ReturnReason | ''>('');
  const [how, setHow] = useState<CustomerReturnHow>('customer_sends');
  const [chargeText, setChargeText] = useState<string | null>(null);
  const [refundChoice, setRefundChoice] = useState<RefundChoice | null>(null);
  const [note, setNote] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const typedCharge = chargeText === null ? null : takaToPoisha(chargeText);
  const chargeInvalid =
    chargeText !== null && (typedCharge === null || typedCharge.startsWith('-'));
  const quote = quoteCustomerReturn(
    {
      discountPoisha: order.amounts.discountPoisha,
      deliveryChargePoisha: order.amounts.deliveryChargePoisha,
      collectionDifferencePoisha,
      lines: order.lines,
    },
    picked,
    chargeInvalid ? null : typedCharge,
  );
  const chargeShown =
    chargeText ??
    poishaToTaka(quote.ok ? quote.defaultChargePoisha : order.amounts.deliveryChargePoisha);

  async function pickByCode(raw: string) {
    const code = raw.trim();
    if (code === '') return;
    let skuId = held.find((line) => line.skuCode.toUpperCase() === code.toUpperCase())?.skuId;
    if (skuId === undefined) {
      try {
        const page = await pickProducts(code, 0, order.locationId);
        skuId = page.items.find((item) => item.matchedSkuId !== null)?.matchedSkuId ?? undefined;
      } catch {
        skuId = undefined;
      }
    }
    const lineId = skuId === undefined ? null : lineForScan(held, picked, skuId);
    const line = held.find((entry) => entry.id === lineId);
    if (line === undefined) {
      setNotice(t('tb.new.notOnOrder'));
      return;
    }
    setNotice(null);
    setPicked((current) => stepPicked(current, line, 1));
  }
  useScanHandler((code) => void pickByCode(code));

  const open = useMutation({
    mutationFn: (ack: boolean) =>
      openCustomerReturn(
        order.id,
        {
          lines: Object.entries(picked)
            .filter(([, qty]) => qty > 0)
            .map(([orderLineId, qty]) => ({ orderLineId, qty })),
          returnReason: returnReason as ReturnReason,
          how,
          refundChoice: refundChoice ?? 'credit',
          ...(chargeText === null || typedCharge === null ? {} : { chargePoisha: typedCharge }),
          ...(note.trim() === '' ? {} : { note: note.trim() }),
        },
        ack,
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['orders'] });
      await navigate({ to: ordersPath(`/orders/${order.id}`) });
    },
    onError: (error) =>
      setProblem(`${t('tb.failed')} ${error instanceof Error ? error.message : String(error)}`),
  });

  const ready =
    quote.ok && !chargeInvalid && returnReason !== '' && refundChoice !== null && !open.isPending;
  const quoteProblem = chargeInvalid
    ? t('tb.new.chargeInvalid')
    : quote.ok
      ? null
      : quote.problem === 'charge_too_high'
        ? t('tb.new.chargeTooHigh')
        : quote.problem === 'nothing'
          ? t('tb.new.nothing')
          : t('tb.new.notOnOrder');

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
          {t('tb.new.title')}
          <span className="tabular-nums">{order.orderNo}</span>
          <OrderStatusBadge status={order.status} />
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">{t('tb.new.subtitle')}</p>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="space-y-5">
          <section
            aria-labelledby={`${id}-pieces`}
            className="space-y-3 rounded-lg border border-border bg-card p-4"
          >
            <h2 id={`${id}-pieces`} className="text-sm font-medium">
              {t('tb.new.pieces')}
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
                    <span className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-label={`${t('tb.new.less')}: ${line.productName}`}
                        disabled={count === 0}
                        onClick={() => setPicked((current) => stepPicked(current, line, -1))}
                      >
                        <Minus aria-hidden />
                      </Button>
                      <span
                        className="w-6 text-center font-semibold tabular-nums"
                        aria-live="polite"
                      >
                        {String(count)}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-label={`${t('tb.new.more')}: ${line.productName}`}
                        disabled={count >= line.deliveredQty}
                        onClick={() => setPicked((current) => stepPicked(current, line, 1))}
                      >
                        <Plus aria-hidden />
                      </Button>
                    </span>
                  </li>
                );
              })}
            </ul>
            {notice === null ? null : (
              <p role="status" className="text-sm text-muted-foreground">
                {notice}
              </p>
            )}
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
              label={t('tb.new.charge')}
              id={`${id}-charge`}
              hint={t('tb.new.chargeHint')}
            >
              <input
                id={`${id}-charge`}
                inputMode="decimal"
                value={chargeShown}
                aria-invalid={chargeInvalid || (!quote.ok && quote.problem === 'charge_too_high')}
                className={cn(control, 'text-right tabular-nums')}
                onChange={(event) => setChargeText(event.target.value)}
              />
            </FieldBlock>
            <div className="space-y-1.5 sm:col-span-2">
              <Segmented
                label={t('tb.new.how')}
                value={how}
                options={CUSTOMER_RETURN_HOW.map((value) => ({
                  value,
                  label: t(`tb.how.${value}` as MessageKey),
                }))}
                onChange={setHow}
              />
              <p className="text-xs text-muted-foreground">
                {t(`tb.new.howHint.${how}` as MessageKey)}
              </p>
            </div>
            <div className="sm:col-span-2">
              <Segmented
                label={t('tb.choice.label')}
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
            {t('tb.new.summary')}
          </h2>
          <dl className="space-y-2 text-sm">
            <SummaryRow label={t('tb.value')}>
              {quote.ok ? <Money poisha={quote.valuePoisha} locale={locale} /> : '—'}
            </SummaryRow>
            {quote.ok && quote.shortPoisha !== '0' ? (
              <SummaryRow label={t('tb.new.short')}>
                <Money poisha={(-BigInt(quote.shortPoisha)).toString()} locale={locale} />
              </SummaryRow>
            ) : null}
            <SummaryRow label={t('tb.charge')}>
              {quote.ok ? <Money poisha={quote.chargePoisha} locale={locale} /> : '—'}
            </SummaryRow>
            <SummaryRow label={t('tb.owed')} strong divided>
              {quote.ok ? <Money poisha={quote.owedPoisha} locale={locale} /> : '—'}
            </SummaryRow>
          </dl>
          {quoteProblem === null ? null : (
            <p role="status" className="text-sm text-muted-foreground">
              {quoteProblem}
            </p>
          )}
          {refundChoice === null && quote.ok ? (
            <p className="text-sm text-muted-foreground">{t('tb.new.choose')}</p>
          ) : null}
          {problem === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={!ready}>
            {t('tb.new.submit')}
          </Button>
        </aside>
      </div>
    </form>
  );
}

export function FieldBlock({
  label,
  id,
  hint,
  children,
}: {
  readonly label: string;
  readonly id: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-xs font-medium text-muted-foreground">
        {label}
      </label>
      {children}
      {hint === undefined ? null : <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function SummaryRow({
  label,
  strong = false,
  divided = false,
  children,
}: {
  readonly label: string;
  readonly strong?: boolean;
  /** A hairline above the row, for the total. On the row itself: a `<dl>` holds only `<div>` groups. */
  readonly divided?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-3',
        divided && 'border-t border-border pt-2',
      )}
    >
      <dt className={strong ? 'font-medium' : 'text-muted-foreground'}>{label}</dt>
      <dd className={cn('text-right tabular-nums', strong && 'font-semibold')}>{children}</dd>
    </div>
  );
}

/** A choice of a few, as one row of buttons: a radio group a keyboard moves through. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: T | null;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <p id={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </p>
      <div
        role="radiogroup"
        aria-labelledby={id}
        className="inline-flex flex-wrap gap-0.5 rounded-lg bg-muted p-0.5"
      >
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            className={cn(
              'motion-safe:duration-fast h-8 rounded-md px-3 text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-safe:transition-colors',
              value === option.value && 'bg-background font-medium text-foreground',
            )}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
