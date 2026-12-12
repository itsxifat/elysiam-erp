import type { MessageKey } from '@elysium/i18n';
import {
  Button,
  DateTime,
  Dialog,
  Money,
  StatusBadge,
  cn,
  controlClassName,
  poishaToTaka,
  takaToPoisha,
} from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';

import { useAbility } from '../../auth/session.js';
import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/takebacks.js';
import { ordersPath } from '../orders/paths.js';
import { useMayWorkTakebacks } from '../orders/takeback-roles.js';
import {
  buyerCredit,
  cancelBuyerRefund,
  requestBuyerRefund,
  type BuyerRefundRow,
  type BuyerRefundStatus,
} from '../orders/takebacks-api.js';

/**
 * A buyer's credit on their profile (M59, D-1055): what the brand owes them, every move of it,
 * and its refunds. An agent asks accounts to refund some of it, or cancels a refund not paid yet;
 * accounts pays it on Accounts → Advances. Shown only once the buyer has had credit.
 */

const REFUND_TONE: Readonly<Record<BuyerRefundStatus, 'neutral' | 'success' | 'warning'>> = {
  requested: 'warning',
  paid: 'success',
  cancelled: 'neutral',
};

const control = `${controlClassName} w-full disabled:opacity-50`;

export function BuyerCreditCard({ customerId }: { readonly customerId: string }) {
  const t = useT();
  const { locale } = useLocale();
  const ability = useAbility();
  const mayWork = useMayWorkTakebacks();
  const mayAsk = ability.can('update', 'Customer') && mayWork;
  const [asking, setAsking] = useState(false);
  const [cancelling, setCancelling] = useState<BuyerRefundRow | null>(null);
  const credit = useQuery({
    queryKey: ['customers', 'credit', customerId],
    queryFn: () => buyerCredit(customerId),
  });
  const data = credit.data;
  if (data === undefined) return null;
  if (data.entries.length === 0 && data.refunds.length === 0) return null;

  return (
    <section
      className="overflow-hidden rounded-lg border border-border bg-card"
      data-testid="buyer-credit"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold">{t('tb.buyer.title')}</h2>
        <span className="flex items-center gap-3 text-sm">
          <span className="text-muted-foreground">{t('tb.buyer.balance')}</span>
          <span className="font-semibold">
            <Money poisha={data.balancePoisha} locale={locale} />
          </span>
          {mayAsk && BigInt(data.balancePoisha) > 0n ? (
            <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
              {t('tb.buyer.refund')}
            </Button>
          ) : null}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">{t('tb.buyer.title')}</caption>
          <thead>
            <tr className="border-b border-border bg-muted text-left text-xs text-muted-foreground">
              <th scope="col" className="px-4 py-2">
                {t('tb.col.when')}
              </th>
              <th scope="col" className="px-4 py-2">
                {t('tb.col.what')}
              </th>
              <th scope="col" className="px-4 py-2">
                {t('tb.col.order')}
              </th>
              <th scope="col" className="px-4 py-2">
                {t('tb.col.by')}
              </th>
              <th scope="col" className="px-4 py-2 text-right">
                {t('tb.col.amount')}
              </th>
            </tr>
          </thead>
          <tbody>
            {data.entries.map((entry) => (
              <tr key={entry.id} className="h-row border-b border-border last:border-0">
                <td className="px-4 text-xs text-muted-foreground">
                  <DateTime value={entry.at} />
                </td>
                <td className="px-4">{t(`tb.entry.${entry.kind}` as MessageKey)}</td>
                <td className="px-4 tabular-nums">
                  {entry.orderId === null || entry.orderNo === null ? (
                    '—'
                  ) : (
                    <Link
                      to={ordersPath(`/orders/${entry.orderId}`)}
                      className="underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {entry.orderNo}
                    </Link>
                  )}
                </td>
                <td className="px-4">{entry.by.name ?? '—'}</td>
                <td className="px-4 text-right">
                  <Money poisha={entry.amountPoisha} locale={locale} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.refunds.length === 0 ? null : (
        <div className="border-t border-border px-4 py-3">
          <h3 className="text-xs font-medium text-muted-foreground">{t('tb.buyer.refunds')}</h3>
          <ul className="mt-1 divide-y divide-border text-sm">
            {data.refunds.map((refund) => (
              <li
                key={refund.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="flex items-center gap-2">
                  <StatusBadge tone={REFUND_TONE[refund.status]}>
                    {t(`tb.refund.${refund.status}` as MessageKey)}
                  </StatusBadge>
                  <DateTime value={refund.requestedAt} className="text-xs text-muted-foreground" />
                  {refund.refundRef === null ? null : (
                    <span className="font-mono text-xs">{refund.refundRef}</span>
                  )}
                </span>
                <span className="flex items-center gap-2">
                  <Money poisha={refund.amountPoisha} locale={locale} />
                  {mayAsk && refund.status === 'requested' ? (
                    <Button size="sm" variant="ghost" onClick={() => setCancelling(refund)}>
                      {t('tb.buyer.cancelRefund')}
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {asking ? (
        <RefundDialog
          customerId={customerId}
          balancePoisha={data.balancePoisha}
          onClose={() => setAsking(false)}
        />
      ) : null}
      {cancelling === null ? null : (
        <CancelRefundDialog refund={cancelling} onClose={() => setCancelling(null)} />
      )}
    </section>
  );
}

function RefundDialog({
  customerId,
  balancePoisha,
  onClose,
}: {
  readonly customerId: string;
  readonly balancePoisha: string;
  readonly onClose: () => void;
}) {
  const t = useT();
  const id = useId();
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState(poishaToTaka(balancePoisha));
  const [problem, setProblem] = useState<string | null>(null);
  const typed = takaToPoisha(amount);
  const valid =
    typed !== null &&
    !typed.startsWith('-') &&
    BigInt(typed) > 0n &&
    BigInt(typed) <= BigInt(balancePoisha);
  const ask = useMutation({
    mutationFn: () => requestBuyerRefund(customerId, typed ?? '0'),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['customers', 'credit'] });
      await queryClient.invalidateQueries({ queryKey: ['accounts', 'buyer-refunds'] });
      onClose();
    },
    onError: (error) => setProblem(`${t('tb.failed')} ${error.message}`),
  });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('tb.buyer.refundTitle')}
      description={t('tb.buyer.refundDetail')}
      closeLabel={t('tb.refunds.close')}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('tb.refunds.close')}
          </Button>
          <Button
            disabled={!valid || ask.isPending}
            onClick={() => {
              setProblem(null);
              ask.mutate();
            }}
          >
            {t('tb.buyer.send')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-sm">
        <label className="block space-y-1.5" htmlFor={`${id}-amount`}>
          <span className="font-medium">{t('tb.use.amount')}</span>
          <input
            id={`${id}-amount`}
            inputMode="decimal"
            value={amount}
            className={cn(control, 'text-right tabular-nums')}
            onChange={(event) => setAmount(event.target.value)}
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

function CancelRefundDialog({
  refund,
  onClose,
}: {
  readonly refund: BuyerRefundRow;
  readonly onClose: () => void;
}) {
  const t = useT();
  const { locale } = useLocale();
  const id = useId();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const cancel = useMutation({
    mutationFn: () => cancelBuyerRefund(refund.id, reason.trim()),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['customers', 'credit'] });
      await queryClient.invalidateQueries({ queryKey: ['accounts', 'buyer-refunds'] });
      onClose();
    },
    onError: (error) => setProblem(`${t('tb.failed')} ${error.message}`),
  });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('tb.buyer.cancelRefundTitle')}
      description={t('tb.buyer.cancelRefundDetail')}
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
            {t('tb.buyer.cancelRefund')}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="flex justify-end">
          <Money poisha={refund.amountPoisha} locale={locale} />
        </p>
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
