import type { MessageKey } from '@elysium/i18n';
import {
  Button,
  ConfirmDialog,
  DateTime,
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
import { useId, useMemo, useState } from 'react';

import { ApiError } from '../../api.js';
import { useAbility, useSession } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/order-edit.js';
import '../../i18n/takebacks.js';
import '../../i18n/workflow.js';
import { useStaffNames } from '../../staff-names.js';
import { getOrder, type OrderDetail } from './api.js';
import {
  everyHeldPiece,
  quoteAttach,
  quoteDoor,
  type AttachQuote,
  type DoorQuote,
} from './attach-exchange-logic.js';
import { stepPicked } from './customer-return-logic.js';
import { FieldBlock, Segmented, SummaryRow } from './customer-return.js';
import { useOrdersT, type OrdersMessageKey } from './messages.js';
import { BackLink, OwnerGuarded } from './order-edit.js';
import { useOwnerGuard } from './owner-guard.js';
import { OrderStatusBadge } from './parts.js';
import { ordersPath } from './paths.js';
import { RETURN_REASONS, type ReturnReason } from './returns-logic.js';
import {
  attachExchange,
  exchangeCandidates,
  orderTakebacks,
  type ExchangeCandidate,
  type RefundChoice,
} from './takebacks-api.js';
import { useMayLeaveAttachLeftover } from './takeback-roles.js';

/**
 * An exchange made before exchanges were in the ERP, attached (D-1070):
 * `/orders/$orderId/attach-exchange`.
 *
 * Then, the agent sent the new pieces as an ordinary order and took the old pieces' value off it
 * as an order discount; the old pieces came back to an order still Delivered, which the return
 * station refuses. Here the agent names that order and the pieces that came back. The order
 * becomes this one's exchange order: the discount that paid for the pieces becomes its credit (its
 * COD does not change), and its delivery, now if it is delivered already, moves this order to
 * Exchange so the station takes the pieces back. What the buyer paid for them beyond that discount
 * is theirs, as any exchange's leftover is.
 */

/** Reasons that only describe a parcel that never reached the buyer. */
const BEFORE_DELIVERY: readonly ReturnReason[] = [
  'customer_refused',
  'customer_unreachable',
  'wrong_address',
];
const REASONS = RETURN_REASONS.filter((code) => !BEFORE_DELIVERY.includes(code));

const control = `${controlClassName} w-full disabled:opacity-50`;

export function AttachExchangePage() {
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
  const candidates = useQuery({
    queryKey: ['orders', 'exchange-candidates', orderId],
    queryFn: () => exchangeCandidates(orderId),
    enabled: orderId !== '',
  });
  const failed = order.error ?? takebacks.error ?? candidates.error;
  return (
    <PermissionGate
      allowed={ability.can('update', 'Order')}
      explain={{ title: t('orders.deniedTitle'), detail: t('orders.deniedDetail') }}
    >
      <div className="space-y-5" data-scan-capture="">
        <BackLink orderId={orderId} />
        {order.isPending || takebacks.isPending || candidates.isPending ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-8 w-64" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : order.isError || takebacks.isError || candidates.isError ? (
          <ErrorState
            title={t('orders.errorTitle')}
            detail={failed?.message ?? ''}
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void order.refetch();
                  void takebacks.refetch();
                  void candidates.refetch();
                }}
              >
                {t('orders.retry')}
              </Button>
            }
          />
        ) : !takebacks.data.canOpen ? (
          <EmptyState title={t('tb.x.notOpen')} detail={takebacks.data.refusal ?? ''} />
        ) : candidates.data.items.length === 0 ? (
          <EmptyState title={t('tb.at.title')} detail={t('tb.at.none')} />
        ) : (
          <OwnerGuarded order={order.data}>
            <AttachForm
              order={order.data}
              collectionDifferencePoisha={takebacks.data.collectionDifferencePoisha}
              candidates={candidates.data.items}
            />
          </OwnerGuarded>
        )}
      </div>
    </PermissionGate>
  );
}

function AttachForm({
  order,
  collectionDifferencePoisha,
  candidates,
}: {
  readonly order: OrderDetail;
  readonly collectionDifferencePoisha: string;
  readonly candidates: readonly ExchangeCandidate[];
}) {
  const t = useT();
  const o = useOrdersT();
  const { locale } = useLocale();
  const id = useId();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { guard } = useOwnerGuard();
  const me = useSession().context?.userId ?? '';
  const held = useMemo(() => order.lines.filter((line) => line.deliveredQty > 0), [order.lines]);
  const attachable = candidates.filter((candidate) => candidate.refusal === null);
  const [chosenId, setChosenId] = useState<string | null>(
    attachable.length === 1 ? (attachable[0]?.id ?? null) : null,
  );
  // None chosen until the agent counts the bag (ledger audit W4): the credit is the pieces named.
  const [picked, setPicked] = useState<Record<string, number>>({});
  const mayLeaveLeftover = useMayLeaveAttachLeftover();
  const [returnReason, setReturnReason] = useState<ReturnReason | ''>('');
  const [usedText, setUsedText] = useState<string | null>(null);
  const [refundChoice, setRefundChoice] = useState<RefundChoice>('credit');
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [askOwnerOfChosen, setAskOwnerOfChosen] = useState(false);
  // D-1072: the exchange order's own pieces refused at the door, and what its rider collected.
  const [pickedNew, setPickedNew] = useState<Record<string, number>>({});
  const [collectedText, setCollectedText] = useState<string | null>(null);

  const chosen = attachable.find((candidate) => candidate.id === chosenId) ?? null;
  const staff = useStaffNames([chosen?.assignedTo]);
  const chosenOwner =
    chosen?.assignedTo == null ? '' : (staff(chosen.assignedTo) ?? t('wf.someone'));
  const chosenNeedsAck = chosen !== null && chosen.assignedTo !== null && chosen.assignedTo !== me;

  const returnable = {
    discountPoisha: order.amounts.discountPoisha,
    deliveryChargePoisha: order.amounts.deliveryChargePoisha,
    collectionDifferencePoisha,
    lines: order.lines,
  };
  const base = quoteAttach(returnable, picked, chosen?.orderDiscountPoisha ?? null);
  const typedUsed = usedText === null ? undefined : takaToPoisha(usedText);
  const usedInvalid = typedUsed === null || typedUsed?.startsWith('-') === true;
  const quote: AttachQuote | { readonly ok: false; readonly problem: 'amount' } = usedInvalid
    ? { ok: false, problem: 'amount' }
    : typedUsed === undefined
      ? base
      : quoteAttach(returnable, picked, chosen?.orderDiscountPoisha ?? null, typedUsed);
  // D-1072: the door, once a piece of the exchange order came back or its rider collected less.
  const typedCollected = collectedText === null ? undefined : takaToPoisha(collectedText);
  const collectedInvalid = typedCollected === null || typedCollected?.startsWith('-') === true;
  const atDoor =
    chosen !== null &&
    (Object.values(pickedNew).some((qty) => qty > 0) ||
      (typeof typedCollected === 'string' && typedCollected !== chosen.courierOwedPoisha));
  const collectedOption =
    typeof typedCollected === 'string' ? { collectedPoisha: typedCollected } : {};
  const doorDefault =
    atDoor && chosen !== null
      ? quoteDoor(returnable, picked, chosen, pickedNew, collectedOption)
      : null;
  const door: DoorQuote | { readonly ok: false; readonly problem: 'amount' } | null = !atDoor
    ? null
    : usedInvalid || collectedInvalid
      ? { ok: false, problem: 'amount' }
      : typeof typedUsed === 'string'
        ? quoteDoor(returnable, picked, chosen, pickedNew, {
            ...collectedOption,
            creditUsedPoisha: typedUsed,
          })
        : doorDefault;
  const usedShown =
    usedText ??
    (doorDefault?.ok === true
      ? poishaToTaka(doorDefault.creditUsedPoisha)
      : base.ok
        ? poishaToTaka(base.creditUsedPoisha)
        : '');
  const collectedShown =
    collectedText ??
    (chosen?.courierOwedPoisha == null ? '' : poishaToTaka(chosen.courierOwedPoisha));
  // D-1073: a courier calls an exchange parcel partly delivered when it hands it over.
  const calledPartly = chosen?.status === 'partially_delivered';
  const reachedBuyer = chosen?.status === 'delivered' || calledPartly;
  const newHeld = chosen?.lines.filter((line) => line.deliveredQty > 0) ?? [];

  const attach = useMutation({
    mutationFn: (ack: boolean) =>
      attachExchange(
        order.id,
        {
          exchangeOrderId: chosen?.id ?? '',
          returnLines: Object.entries(picked)
            .filter(([, qty]) => qty > 0)
            .map(([orderLineId, qty]) => ({ orderLineId, qty })),
          returnReason: returnReason as ReturnReason,
          ...(note.trim() === '' ? {} : { note: note.trim() }),
          // Always the figure the summary used, so what it showed is what is stored.
          ...(atDoor
            ? door?.ok === true
              ? { creditUsedPoisha: door.creditUsedPoisha }
              : {}
            : quote.ok
              ? { creditUsedPoisha: quote.creditUsedPoisha }
              : {}),
          refundChoice,
          ...(atDoor
            ? {
                exchangeReturnLines: Object.entries(pickedNew)
                  .filter(([, qty]) => qty > 0)
                  .map(([orderLineId, qty]) => ({ orderLineId, qty })),
                ...collectedOption,
              }
            : {}),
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

  // Money the brand pays, credits, loses or no longer expects from its courier: a supervisor's.
  const doorMoves =
    door?.ok === true &&
    (door.leftoverPoisha !== '0' || door.shortPoisha !== '0' || door.uncollectedPoisha !== '0');
  const leftoverBarred = atDoor
    ? doorMoves && !mayLeaveLeftover
    : quote.ok && quote.leftoverPoisha !== '0' && !mayLeaveLeftover;
  const ready =
    chosen !== null &&
    (atDoor ? door?.ok === true : quote.ok) &&
    !leftoverBarred &&
    returnReason !== '' &&
    !attach.isPending;
  const chosenNo = chosen?.orderNo ?? '';
  const shownProblem = atDoor
    ? door?.ok === false
      ? door.problem
      : null
    : quote.ok
      ? null
      : quote.problem;
  const quoteProblem =
    shownProblem === null
      ? null
      : shownProblem === 'no_order'
        ? t('tb.at.choose')
        : shownProblem === 'nothing_back'
          ? t('tb.x.nothingBack')
          : shownProblem === 'unpaid'
            ? t('tb.at.unpaid')
            : shownProblem === 'amount'
              ? t('tb.at.amountInvalid')
              : shownProblem === 'over_discount'
                ? t('tb.at.overDiscount').replace('{no}', chosenNo)
                : shownProblem === 'over_credit'
                  ? t('tb.at.overCredit')
                  : shownProblem === 'over_collected'
                    ? t('tb.door.overCollected')
                    : shownProblem === 'same_item'
                      ? t('tb.door.sameItem')
                      : shownProblem === 'all_new'
                        ? t('tb.door.allNew')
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
        // Both orders' handlers are asked (D-710): the original's through the page's guard, the
        // exchange order's here when it is somebody else's and the original's did not ask.
        guard((ack) => {
          if (ack || !chosenNeedsAck) attach.mutate(ack);
          else setAskOwnerOfChosen(true);
        });
      }}
    >
      <header className="space-y-1">
        <h1 className="flex flex-wrap items-center gap-3 text-lg font-semibold tracking-tight">
          {t('tb.at.title')}
          <span className="tabular-nums">{order.orderNo}</span>
          <OrderStatusBadge status={order.status} />
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">{t('tb.at.subtitle')}</p>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="space-y-5">
          <section
            aria-labelledby={`${id}-which`}
            className="space-y-3 rounded-lg border border-border bg-card p-4"
          >
            <h2 id={`${id}-which`} className="text-sm font-medium">
              {t('tb.at.which')}
            </h2>
            <ul
              role="radiogroup"
              aria-labelledby={`${id}-which`}
              className="divide-y divide-border rounded-md border border-border"
            >
              {candidates.map((candidate) => (
                <li key={candidate.id}>
                  <label
                    className={cn(
                      'flex items-start gap-3 px-3 py-2 text-sm',
                      candidate.refusal !== null && 'text-muted-foreground',
                    )}
                  >
                    <input
                      type="radio"
                      name={`${id}-candidate`}
                      value={candidate.id}
                      checked={chosenId === candidate.id}
                      disabled={candidate.refusal !== null}
                      onChange={() => {
                        setChosenId(candidate.id);
                        setUsedText(null);
                        setPickedNew({});
                        setCollectedText(null);
                      }}
                      className="mt-0.5 size-4 accent-primary"
                    />
                    <span className="min-w-0 flex-1 space-y-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-medium tabular-nums">{candidate.orderNo}</span>
                        <OrderStatusBadge status={candidate.status} />
                        <span className="text-xs text-muted-foreground">
                          <DateTime value={candidate.createdAt} />
                        </span>
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {candidate.lines
                          .map((line) => `${line.productName} (${line.skuCode}) × ${line.qty}`)
                          .join(', ')}
                      </span>
                      {candidate.notes === null || candidate.notes.trim() === '' ? null : (
                        <span className="block truncate text-xs text-muted-foreground">
                          {candidate.notes}
                        </span>
                      )}
                      {candidate.refusal === null ? null : (
                        <span className="block text-xs">{candidate.refusal}</span>
                      )}
                    </span>
                    <span className="space-y-1 text-right text-xs">
                      <span className="block text-muted-foreground">{t('tb.at.discount')}</span>
                      <span className="block font-medium tabular-nums">
                        {money(candidate.orderDiscountPoisha)}
                      </span>
                      <span className="block text-muted-foreground">
                        {t('tb.at.cod')} {money(candidate.codAmountPoisha)}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </section>

          <section
            aria-labelledby={`${id}-back`}
            className="space-y-3 rounded-lg border border-border bg-card p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id={`${id}-back`} className="text-sm font-medium">
                {t('tb.x.back')}
              </h2>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setPicked(everyHeldPiece(held))}
              >
                {t('tb.at.all')}
              </Button>
            </div>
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

          {!reachedBuyer || chosen === null ? null : (
            <section
              aria-labelledby={`${id}-door`}
              className="space-y-3 rounded-lg border border-border bg-card p-4"
              data-testid="attach-door"
            >
              <div className="space-y-1">
                <h2 id={`${id}-door`} className="text-sm font-medium">
                  {t('tb.door.title').replace('{no}', chosenNo)}
                </h2>
                <p className="text-xs text-muted-foreground">{t('tb.door.detail')}</p>
              </div>
              <ul className="divide-y divide-border rounded-md border border-border">
                {newHeld.map((line) => {
                  const count = pickedNew[line.orderLineId] ?? 0;
                  return (
                    <li
                      key={line.orderLineId}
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
                        onStep={(by) =>
                          setPickedNew((current) => ({
                            ...current,
                            [line.orderLineId]: Math.max(
                              0,
                              Math.min(line.deliveredQty, (current[line.orderLineId] ?? 0) + by),
                            ),
                          }))
                        }
                      />
                    </li>
                  );
                })}
              </ul>
              {chosen.courierOwedPoisha === null ? null : (
                <FieldBlock
                  label={t('tb.door.collected').replace('{no}', chosenNo)}
                  id={`${id}-collected`}
                  hint={chosen.courierSettled ? t('tb.door.settled') : t('tb.door.collectedHint')}
                >
                  <input
                    id={`${id}-collected`}
                    inputMode="decimal"
                    value={collectedShown}
                    disabled={chosen.courierSettled}
                    aria-invalid={collectedInvalid}
                    className={cn(control, 'max-w-48 text-right tabular-nums')}
                    onChange={(event) => setCollectedText(event.target.value)}
                  />
                </FieldBlock>
              )}
            </section>
          )}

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
              label={t('tb.at.used').replace('{no}', chosenNo)}
              id={`${id}-used`}
              hint={t('tb.at.usedHint')}
            >
              <input
                id={`${id}-used`}
                inputMode="decimal"
                value={usedShown}
                disabled={chosen === null}
                aria-invalid={usedInvalid}
                className={cn(control, 'text-right tabular-nums')}
                onChange={(event) => setUsedText(event.target.value)}
              />
            </FieldBlock>
            <div className="sm:col-span-2">
              <Segmented
                label={t('tb.at.choice')}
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
            {t('tb.at.summary')}
          </h2>
          {atDoor ? (
            <dl className="space-y-2 text-sm" data-testid="attach-summary">
              <SummaryRow label={t('tb.door.oldPaid').replace('{no}', order.orderNo)}>
                {money(door?.ok === true ? door.oldPaidPoisha : null)}
              </SummaryRow>
              <SummaryRow label={t('tb.door.newPaid').replace('{no}', chosenNo)}>
                {money(door?.ok === true ? door.refusedValuePoisha : null)}
              </SummaryRow>
              <SummaryRow label={t('tb.x.credit')} divided>
                {money(door?.ok === true ? door.creditPoisha : null)}
              </SummaryRow>
              <SummaryRow label={t('tb.at.given')}>
                {money(door?.ok === true ? (-BigInt(door.creditUsedPoisha)).toString() : null)}
              </SummaryRow>
              <SummaryRow label={t('tb.door.uncollected')}>
                {money(door?.ok === true ? (-BigInt(door.uncollectedPoisha)).toString() : null)}
              </SummaryRow>
              <SummaryRow label={t('tb.x.leftover')} strong divided>
                {money(door?.ok === true ? door.leftoverPoisha : null)}
              </SummaryRow>
              {door?.ok === true && door.shortPoisha !== '0' ? (
                <SummaryRow label={t('tb.door.short')}>{money(door.shortPoisha)}</SummaryRow>
              ) : null}
            </dl>
          ) : (
            <dl className="space-y-2 text-sm" data-testid="attach-summary">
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
              <SummaryRow label={t('tb.at.given')}>
                {money(quote.ok ? (-BigInt(quote.creditUsedPoisha)).toString() : null)}
              </SummaryRow>
              <SummaryRow label={t('tb.x.leftover')} strong divided>
                {money(quote.ok ? quote.leftoverPoisha : null)}
              </SummaryRow>
              {quote.ok && quote.discountLeftPoisha !== '0' ? (
                <SummaryRow label={t('tb.at.discountLeft').replace('{no}', chosenNo)}>
                  {money(quote.discountLeftPoisha)}
                </SummaryRow>
              ) : null}
            </dl>
          )}
          {quoteProblem === null ? null : (
            <p role="status" className="text-sm text-muted-foreground">
              {quoteProblem}
            </p>
          )}
          {atDoor ? (
            doorMoves ? (
              <p role="status" className="text-sm text-muted-foreground">
                {leftoverBarred ? t('tb.door.barred') : t('tb.door.check')}
              </p>
            ) : null
          ) : quote.ok && quote.leftoverPoisha !== '0' ? (
            <p role="status" className="text-sm text-muted-foreground">
              {leftoverBarred ? t('tb.at.leftoverBarred') : t('tb.at.leftoverCheck')}
            </p>
          ) : null}
          {!calledPartly ? null : (
            <p role="status" className="text-sm text-muted-foreground">
              {t('tb.at.partly').replaceAll('{no}', chosenNo)}
            </p>
          )}
          {chosen === null || atDoor ? null : (
            <p className="text-xs text-muted-foreground">
              {(reachedBuyer ? t('tb.at.now') : t('tb.at.later')).replace('{no}', chosen.orderNo)}{' '}
              {t('tb.at.codSame')}
            </p>
          )}
          {problem === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={!ready}>
            {t('tb.at.submit')}
          </Button>
        </aside>
      </div>
      <ConfirmDialog
        open={askOwnerOfChosen}
        onOpenChange={setAskOwnerOfChosen}
        title={`${t('wf.own.ackTitle')}: ${chosenOwner}`}
        description={t('wf.own.ackDetail')}
        confirmLabel={t('wf.own.ackGo')}
        cancelLabel={t('wf.own.ackStop')}
        closeLabel={t('wf.close')}
        onConfirm={() => {
          setAskOwnerOfChosen(false);
          attach.mutate(true);
        }}
      >
        <p className="text-sm text-muted-foreground">{chosenNo}</p>
      </ConfirmDialog>
    </form>
  );
}

/** One fewer and one more, with the count between them. */
function Stepper({
  count,
  name,
  max,
  onStep,
}: {
  readonly count: number;
  readonly name: string;
  readonly max: number;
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
        disabled={count >= max}
        onClick={() => onStep(1)}
      >
        <Plus aria-hidden />
      </Button>
    </span>
  );
}
