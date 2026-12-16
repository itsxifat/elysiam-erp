import type { MessageKey } from '@elysium/i18n';
import {
  Button,
  DateTime,
  Dialog,
  Money,
  Skeleton,
  StatusBadge,
  buttonVariants,
  cn,
  controlClassName,
  poishaToTaka,
  takaToPoisha,
} from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowLeftRight, Link2, Undo2 } from 'lucide-react';
import { useId, useState } from 'react';

import { useAbility } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/takebacks.js';
import type { OrderDetail } from './api.js';
import { useOrdersT, type OrdersMessageKey } from './messages.js';
import { useOwnerGuard } from './owner-guard.js';
import { ordersPath } from './paths.js';
import {
  askPickupAgain,
  buyerCredit,
  cancelTakeback,
  orderTakebacks,
  removeCreditFromOrder,
  setPickup,
  setRefundChoice,
  applyCreditToOrder,
  type TakebackRow,
  type TakebackStatus,
} from './takebacks-api.js';
import { useMayWorkTakebacks } from './takeback-roles.js';

/**
 * The order page's half of M59 (D-1054, D-1055), loaded only with the order page:
 *
 * * **Returns after delivery**: every take-back of a delivered order, its pieces, the courier's
 *   answer to a pickup request, the pickup's consignment ID booked by hand, the buyer's choice of
 *   credit or refund, and cancel while the pieces are still with the buyer.
 * * **Buyer's credit**: on an order not sent yet, the agent puts some of the buyer's credit on it
 *   as its advance, or takes it off again.
 *
 * Every write is the owner's act and asks "go ahead?" on somebody else's order (D-710).
 */

// `exchange`: an original whose exchange parcel was delivered (D-1056) shows its exchange here.
const AFTER_DELIVERY: readonly string[] = [
  'delivered',
  'partially_delivered',
  'returned',
  'exchange',
];
/** The statuses a credit may be put on: before the parcel moves (`acceptsAdvanceClaim`). */
const BEFORE_SENDING: readonly string[] = ['pending', 'confirmed', 'on_hold'];

export const TAKEBACK_TONE: Readonly<
  Record<TakebackStatus, 'neutral' | 'success' | 'warning' | 'danger' | 'info'>
> = {
  open: 'warning',
  received: 'success',
  cancelled: 'neutral',
  called_off: 'neutral',
};

const control = `${controlClassName} w-full disabled:opacity-50`;

function failureText(t: (key: MessageKey) => string, error: unknown): string {
  return `${t('tb.failed')} ${error instanceof Error ? error.message : String(error)}`;
}

export function TakebacksPanel({ order }: { readonly order: OrderDetail }) {
  const t = useT();
  const { locale } = useLocale();
  const ability = useAbility();
  const mayWork = useMayWorkTakebacks();
  const mayUpdate = ability.can('update', 'Order') && mayWork;
  const shown = AFTER_DELIVERY.includes(order.status);
  const takebacks = useQuery({
    queryKey: ['orders', 'takebacks', order.id],
    queryFn: () => orderTakebacks(order.id),
    enabled: shown,
  });
  if (!shown) return null;
  const items = takebacks.data?.items ?? [];

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-card p-4"
      data-testid="takebacks-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{t('tb.panel.title')}</h2>
        {mayUpdate && takebacks.data?.canOpen === true ? (
          <span className="flex flex-wrap gap-2">
            <Link
              to={ordersPath(`/orders/${order.id}/customer-return`)}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Undo2 aria-hidden="true" />
              {t('tb.panel.open')}
            </Link>
            {ability.can('create', 'Order') ? (
              <Link
                to={ordersPath(`/orders/${order.id}/exchange`)}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                <ArrowLeftRight aria-hidden="true" />
                {t('tb.panel.exchange')}
              </Link>
            ) : null}
            {/* D-1070: an exchange sent out as an ordinary order before exchanges existed. */}
            <Link
              to={ordersPath(`/orders/${order.id}/attach-exchange`)}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Link2 aria-hidden="true" />
              {t('tb.panel.attach')}
            </Link>
          </span>
        ) : null}
      </div>
      {takebacks.isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : takebacks.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {failureText(t, takebacks.error)}
        </p>
      ) : (
        <>
          {items.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('tb.panel.empty')}</p>
          ) : (
            <ul className="space-y-3">
              {items.map((row) => (
                <TakebackItem key={row.id} orderId={order.id} row={row} mayUpdate={mayUpdate} />
              ))}
            </ul>
          )}
          {BigInt(takebacks.data.buyerCreditPoisha) > 0n ? (
            <p className="flex items-center justify-between gap-2 border-t border-border pt-2 text-sm">
              <span className="text-muted-foreground">{t('tb.panel.credit')}</span>
              <Money poisha={takebacks.data.buyerCreditPoisha} locale={locale} />
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

function TakebackItem({
  orderId,
  row,
  mayUpdate,
}: {
  readonly orderId: string;
  readonly row: TakebackRow;
  readonly mayUpdate: boolean;
}) {
  const t = useT();
  const o = useOrdersT();
  const { locale } = useLocale();
  const id = useId();
  const queryClient = useQueryClient();
  const { guard } = useOwnerGuard();
  const [cancelling, setCancelling] = useState(false);
  const [pickup, setPickupText] = useState(row.pickupConsignmentNo ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const open = row.status === 'open';
  const editable = open && mayUpdate;

  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSuccess: async () => {
      setProblem(null);
      await queryClient.invalidateQueries({ queryKey: ['orders', 'takebacks', orderId] });
    },
    onError: (error) => setProblem(failureText(t, error)),
  });
  const run = (work: (ack: boolean) => Promise<unknown>) =>
    guard((ack) => act.mutate(() => work(ack)));

  const pieces = row.lines.reduce((sum, line) => sum + line.qty, 0);
  const request = row.courierRequest;

  return (
    <li className="space-y-2 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{t(`tb.kind.${row.kind}` as MessageKey)}</span>
          <StatusBadge tone={TAKEBACK_TONE[row.status]}>
            {t(`tb.status.${row.status}` as MessageKey)}
          </StatusBadge>
        </span>
        <span className="text-xs text-muted-foreground">
          <DateTime value={row.openedAt} />
        </span>
      </div>
      <ul className="text-muted-foreground">
        {row.lines.map((line) => (
          <li key={line.orderLineId} className="truncate">
            <span className="tabular-nums">{`${String(line.qty)} × `}</span>
            {line.productName} <span className="text-xs">({line.skuCode})</span>
            {line.fromExchangeOrder === true && row.exchangeOrderNo !== null ? (
              <span className="text-xs">
                {' · '}
                {t('tb.door.fromParcel').replace('{no}', row.exchangeOrderNo)}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {row.kind === 'exchange' ? <ExchangeState row={row} /> : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {row.kind === 'exchange' && row.exchangeOrderId !== null ? (
          <>
            <dt className="text-muted-foreground">{t('tb.x.order')}</dt>
            <dd>
              <Link
                to={ordersPath(`/orders/${row.exchangeOrderId}`)}
                className="rounded-sm text-primary tabular-nums underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {row.exchangeOrderNo ?? row.exchangeOrderId}
              </Link>
            </dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t('tb.reason')}</dt>
        <dd>{o(`orders.reason.${row.returnReason}` as OrdersMessageKey)}</dd>
        <dt className="text-muted-foreground">{t('tb.new.how')}</dt>
        <dd>{t(`tb.how.${row.how}` as MessageKey)}</dd>
        <dt className="text-muted-foreground">{t('tb.pieces')}</dt>
        <dd className="tabular-nums">{String(pieces)}</dd>
        {row.kind === 'exchange' ? (
          <>
            <dt className="text-muted-foreground">{t('tb.x.credit')}</dt>
            <dd>
              <Money poisha={row.creditPoisha ?? '0'} locale={locale} />
            </dd>
            {row.leftoverPoisha === null ? null : (
              <>
                <dt className="text-muted-foreground">{t('tb.x.leftover')}</dt>
                <dd className="font-medium">
                  <Money poisha={row.leftoverPoisha} locale={locale} />
                </dd>
              </>
            )}
          </>
        ) : (
          <>
            <dt className="text-muted-foreground">{t('tb.charge')}</dt>
            <dd>
              <Money poisha={row.chargePoisha} locale={locale} />
            </dd>
          </>
        )}
        {row.valuePoisha === null ? null : (
          <>
            <dt className="text-muted-foreground">{t('tb.paid')}</dt>
            <dd>
              <Money poisha={row.valuePoisha} locale={locale} />
            </dd>
          </>
        )}
        {row.owedPoisha === null ? null : (
          <>
            <dt className="text-muted-foreground">{t('tb.owed')}</dt>
            <dd className="font-medium">
              <Money poisha={row.owedPoisha} locale={locale} />
            </dd>
          </>
        )}
        {row.refundChoice === null ? null : (
          <>
            <dt className="text-muted-foreground">{t('tb.choice.label')}</dt>
            <dd>
              {t(`tb.choice.${row.refundChoice}` as MessageKey)}
              {row.refund === null ? null : (
                <span className="text-muted-foreground">
                  {' · '}
                  {t(`tb.refund.${row.refund.status}` as MessageKey)}
                </span>
              )}
            </dd>
          </>
        )}
      </dl>

      {request === null || !open ? null : (
        <div
          role="status"
          className={cn(
            'space-y-1 rounded-md border px-3 py-2',
            request.state === 'refused' || request.state === 'failed'
              ? 'border-warning bg-warning-subtle text-warning-subtle-foreground'
              : 'border-border bg-muted',
          )}
        >
          <p className="font-medium">{t(`tb.courier.${request.state}` as MessageKey)}</p>
          {request.message === null ? null : <p className="text-xs">{request.message}</p>}
          {request.ref === null ? null : (
            <p className="text-xs">
              {t('tb.courier.ref')}: <span className="font-mono">{request.ref}</span>
            </p>
          )}
          {editable && (request.state === 'refused' || request.state === 'failed') ? (
            <Button
              size="sm"
              variant="outline"
              disabled={act.isPending}
              onClick={() => run((ack) => askPickupAgain(row.id, ack))}
            >
              {t('tb.courier.askAgain')}
            </Button>
          ) : null}
        </div>
      )}

      {editable && row.how === 'courier_pickup' ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const value = pickup.trim();
            run((ack) => setPickup(row.id, value === '' ? null : value, ack));
          }}
        >
          <label className="min-w-48 flex-1 space-y-1" htmlFor={`${id}-pickup`}>
            <span className="block text-xs font-medium text-muted-foreground">
              {t('tb.pickup.label')}
            </span>
            <input
              id={`${id}-pickup`}
              value={pickup}
              maxLength={100}
              className={cn(control, 'font-mono')}
              onChange={(event) => setPickupText(event.target.value)}
            />
          </label>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={act.isPending || pickup.trim() === (row.pickupConsignmentNo ?? '')}
          >
            {t('tb.pickup.save')}
          </Button>
          <p className="w-full text-xs text-muted-foreground">{t('tb.pickup.hint')}</p>
        </form>
      ) : row.pickupConsignmentNo === null ? null : (
        <p className="text-xs text-muted-foreground">
          {t('tb.pickup.label')}: <span className="font-mono">{row.pickupConsignmentNo}</span>
        </p>
      )}

      {editable ? (
        <div className="flex flex-wrap gap-2">
          {row.kind === 'customer_return' || row.swappedAt === null ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={act.isPending}
              onClick={() =>
                run((ack) =>
                  setRefundChoice(row.id, row.refundChoice === 'refund' ? 'credit' : 'refund', ack),
                )
              }
            >
              {`${t('tb.choice.change')}: ${t(
                row.refundChoice === 'refund' ? 'tb.choice.credit' : 'tb.choice.refund',
              )}`}
            </Button>
          ) : null}
          {row.kind === 'customer_return' ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={act.isPending}
              onClick={() => setCancelling(true)}
            >
              {t('tb.cancel')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {problem === null ? null : (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
      {cancelling ? (
        <CancelDialog
          onClose={() => setCancelling(false)}
          onCancel={(reason) =>
            new Promise<void>((resolve, reject) => {
              guard((ack) => {
                cancelTakeback(row.id, reason, ack)
                  .then(async () => {
                    await queryClient.invalidateQueries({
                      queryKey: ['orders', 'takebacks', orderId],
                    });
                    setCancelling(false);
                    resolve();
                  })
                  .catch(reject);
              });
            })
          }
        />
      ) : null}
    </li>
  );
}

/** Where an exchange stands (D-1056): its parcel on the way, delivered, or called off. */
function ExchangeState({ row }: { readonly row: TakebackRow }) {
  const t = useT();
  const no = row.exchangeOrderNo ?? '';
  if (row.status === 'called_off') {
    return <p className="text-muted-foreground">{t('tb.x.calledOff')}</p>;
  }
  if (row.status !== 'open') return null;
  return (
    <div role="status" className="space-y-1 rounded-md border border-border bg-muted px-3 py-2">
      <p>{row.swappedAt === null ? t('tb.x.waiting').replace('{no}', no) : t('tb.x.delivered')}</p>
      {row.swappedAt === null ? (
        <p className="text-xs text-muted-foreground">{t('tb.x.cancelHint').replace('{no}', no)}</p>
      ) : null}
    </div>
  );
}

function CancelDialog({
  onClose,
  onCancel,
}: {
  readonly onClose: () => void;
  readonly onCancel: (reason: string) => Promise<void>;
}) {
  const t = useT();
  const id = useId();
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const cancel = useMutation({
    mutationFn: () => onCancel(reason.trim()),
    onError: (error) => setProblem(failureText(t, error)),
  });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('tb.cancel.title')}
      description={t('tb.cancel.detail')}
      closeLabel={t('tb.cancel.keep')}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('tb.cancel.keep')}
          </Button>
          <Button
            variant="destructive"
            disabled={reason.trim().length < 3 || cancel.isPending}
            onClick={() => {
              setProblem(null);
              cancel.mutate();
            }}
          >
            {t('tb.cancel')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-sm">
        <label className="block space-y-1.5" htmlFor={`${id}-reason`}>
          <span className="font-medium">{t('tb.cancel.reason')}</span>
          <input
            id={`${id}-reason`}
            value={reason}
            maxLength={500}
            className={control}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        {problem === null ? null : (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** The buyer's credit on an order not sent yet: use some as its advance, or take it off. */
export function OrderCreditPanel({ order }: { readonly order: OrderDetail }) {
  const t = useT();
  const { locale } = useLocale();
  const ability = useAbility();
  const mayWork = useMayWorkTakebacks();
  const id = useId();
  const queryClient = useQueryClient();
  const { guard } = useOwnerGuard();
  const open = BEFORE_SENDING.includes(order.status);
  const mayUse = ability.can('update', 'Order') && ability.can('read', 'Customer') && mayWork;
  const credit = useQuery({
    queryKey: ['customers', 'credit', order.customer.id],
    queryFn: () => buyerCredit(order.customer.id),
    enabled: open && mayUse,
  });
  const onOrder = order.amounts.buyerCreditPoisha ?? '0';
  const balance = credit.data?.balancePoisha ?? '0';
  const room = BigInt(order.amounts.codAmountPoisha);
  const suggested = BigInt(balance) < room ? BigInt(balance) : room;
  const [amount, setAmount] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSuccess: async () => {
      setProblem(null);
      setAmount(null);
      await queryClient.invalidateQueries({ queryKey: ['orders'] });
      await queryClient.invalidateQueries({ queryKey: ['customers', 'credit'] });
    },
    onError: (error) => setProblem(failureText(t, error)),
  });

  if (!open || !mayUse) return null;
  if (credit.isPending) return null;
  if (BigInt(balance) === 0n && BigInt(onOrder) === 0n) return null;
  const typed = amount === null ? suggested.toString() : takaToPoisha(amount);
  const valid = typed !== null && !typed.startsWith('-') && BigInt(typed) > 0n;

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-card p-4"
      data-testid="order-credit-panel"
    >
      <h2 className="text-sm font-medium">{t('tb.use.title')}</h2>
      <dl className="space-y-1 text-sm">
        <div className="flex items-center justify-between gap-2">
          <dt className="text-muted-foreground">{t('tb.use.available')}</dt>
          <dd>
            <Money poisha={balance} locale={locale} />
          </dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-muted-foreground">{t('tb.use.onOrder')}</dt>
          <dd>
            <Money poisha={onOrder} locale={locale} />
          </dd>
        </div>
      </dl>
      {BigInt(balance) > 0n && room > 0n ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid) return;
            guard((ack) => act.mutate(() => applyCreditToOrder(order.id, typed, ack)));
          }}
        >
          <label className="min-w-32 flex-1 space-y-1" htmlFor={`${id}-amount`}>
            <span className="block text-xs font-medium text-muted-foreground">
              {t('tb.use.amount')}
            </span>
            <input
              id={`${id}-amount`}
              inputMode="decimal"
              value={amount ?? poishaToTaka(suggested.toString())}
              className={cn(control, 'text-right tabular-nums')}
              onChange={(event) => setAmount(event.target.value)}
            />
          </label>
          <Button type="submit" size="sm" disabled={!valid || act.isPending}>
            {t('tb.use.apply')}
          </Button>
        </form>
      ) : null}
      {BigInt(onOrder) > 0n ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={act.isPending}
          onClick={() =>
            guard((ack) => act.mutate(() => removeCreditFromOrder(order.id, onOrder, ack)))
          }
        >
          {t('tb.use.remove')}
        </Button>
      ) : null}
      <p className="text-xs text-muted-foreground">{t('tb.use.hint')}</p>
      {problem === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
    </section>
  );
}
