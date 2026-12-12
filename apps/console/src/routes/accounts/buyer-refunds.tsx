import {
  Button,
  DateTime,
  Dialog,
  EmptyState,
  ErrorState,
  Money,
  Select,
  Skeleton,
  controlClassName,
} from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';

import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/takebacks.js';
import { ordersPath } from '../orders/paths.js';
import { buyerRefunds, payBuyerRefund, type BuyerRefundRow } from '../orders/takebacks-api.js';
import { dhakaToday, listWallets } from './api.js';

/**
 * Accounts → Advances → Buyer refunds (M59, D-1055): what a buyer is owed for pieces they gave
 * back, or credit an agent asked to refund. Accounts sends the money first, then records the
 * wallet it left: Dr Customer advance / Cr Wallet, once. Paid and cancelled ones are on the
 * buyer's page; an agent cancels a refund there, not here.
 */

const control = `${controlClassName} w-full disabled:opacity-50`;

export function BuyerRefunds({ onDone }: { readonly onDone: (notice: string) => void }) {
  const t = useT();
  const { locale } = useLocale();
  const [paying, setPaying] = useState<BuyerRefundRow | null>(null);
  const queue = useQuery({
    queryKey: ['accounts', 'buyer-refunds', 'requested'],
    queryFn: () => buyerRefunds('requested'),
  });
  const items = queue.data?.items ?? [];

  if (queue.isPending) return <Skeleton className="h-40 w-full" />;
  if (queue.isError) {
    return (
      <ErrorState
        title={t('tb.failed')}
        detail={queue.error.message}
        action={
          <Button size="sm" variant="outline" onClick={() => void queue.refetch()}>
            {t('orders.retry')}
          </Button>
        }
      />
    );
  }
  if (items.length === 0) {
    return <EmptyState title={t('tb.refunds.empty')} detail={t('tb.refunds.emptyDetail')} />;
  }
  return (
    <>
      <div className="overflow-x-auto rounded-lg border border-border" data-testid="buyer-refunds">
        <table className="w-full text-sm">
          <caption className="sr-only">{t('tb.refunds.tab')}</caption>
          <thead>
            <tr className="border-b border-border bg-muted text-left text-xs text-muted-foreground">
              <th scope="col" className="px-3 py-2">
                {t('tb.col.buyer')}
              </th>
              <th scope="col" className="px-3 py-2">
                {t('tb.col.order')}
              </th>
              <th scope="col" className="px-3 py-2 text-right">
                {t('tb.col.amount')}
              </th>
              <th scope="col" className="px-3 py-2">
                {t('tb.col.by')}
              </th>
              <th scope="col" className="px-3 py-2">
                {t('tb.col.when')}
              </th>
              <th scope="col" className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <tr key={row.id} className="h-row border-b border-border last:border-0">
                <td className="px-3">
                  <span className="font-medium">{row.customer.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground tabular-nums">
                    {row.customer.phone}
                  </span>
                </td>
                <td className="px-3 tabular-nums">
                  {row.orderId === null || row.orderNo === null ? (
                    '—'
                  ) : (
                    <Link
                      to={ordersPath(`/orders/${row.orderId}`)}
                      className="underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {row.orderNo}
                    </Link>
                  )}
                </td>
                <td className="px-3 text-right">
                  <Money poisha={row.amountPoisha} locale={locale} />
                </td>
                <td className="px-3">{row.requestedBy.name ?? '—'}</td>
                <td className="px-3 text-xs text-muted-foreground">
                  <DateTime value={row.requestedAt} />
                </td>
                <td className="px-3 text-right">
                  <Button size="sm" variant="outline" onClick={() => setPaying(row)}>
                    {t('tb.refunds.pay')}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {paying === null ? null : (
        <PayDialog
          row={paying}
          onClose={() => setPaying(null)}
          onPaid={() => {
            setPaying(null);
            onDone(t('tb.refunds.done'));
          }}
        />
      )}
    </>
  );
}

function PayDialog({
  row,
  onClose,
  onPaid,
}: {
  readonly row: BuyerRefundRow;
  readonly onClose: () => void;
  readonly onPaid: () => void;
}) {
  const t = useT();
  const { locale } = useLocale();
  const id = useId();
  const queryClient = useQueryClient();
  const [walletAccountId, setWallet] = useState('');
  const [refundRef, setRefundRef] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const wallets = useQuery({
    queryKey: ['accounts', 'wallets', dhakaToday()],
    queryFn: () => listWallets(),
  });
  const active = (wallets.data?.items ?? []).filter((wallet) => wallet.isActive);
  const pay = useMutation({
    mutationFn: () =>
      payBuyerRefund(row.id, {
        walletAccountId,
        ...(refundRef.trim() === '' ? {} : { refundRef: refundRef.trim() }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['accounts'] });
      await queryClient.invalidateQueries({ queryKey: ['customers', 'credit'] });
      await queryClient.invalidateQueries({ queryKey: ['orders'] });
      onPaid();
    },
    onError: (error) => setProblem(`${t('tb.failed')} ${error.message}`),
  });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('tb.refunds.payTitle')}
      description={t('tb.refunds.payDetail')}
      closeLabel={t('tb.refunds.close')}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('tb.refunds.close')}
          </Button>
          <Button
            disabled={walletAccountId === '' || pay.isPending}
            onClick={() => {
              setProblem(null);
              pay.mutate();
            }}
          >
            {t('tb.refunds.pay')}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="flex items-center justify-between gap-2">
          <span>
            {row.customer.name}
            <span className="ml-2 text-muted-foreground tabular-nums">{row.customer.phone}</span>
          </span>
          <Money poisha={row.amountPoisha} locale={locale} />
        </p>
        <div className="space-y-1.5">
          <label className="block font-medium" htmlFor={`${id}-wallet`}>
            {t('tb.refunds.wallet')}
          </label>
          <Select
            id={`${id}-wallet`}
            value={walletAccountId}
            placeholder={t('tb.refunds.pickWallet')}
            onValueChange={setWallet}
            options={active.map((wallet) => ({
              value: wallet.ledgerAccountId,
              label: `${wallet.code} · ${wallet.name}`,
            }))}
          />
        </div>
        <label className="block space-y-1.5" htmlFor={`${id}-ref`}>
          <span className="font-medium">{t('tb.refunds.ref')}</span>
          <input
            id={`${id}-ref`}
            value={refundRef}
            maxLength={40}
            className={control}
            onChange={(event) => setRefundRef(event.target.value)}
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
