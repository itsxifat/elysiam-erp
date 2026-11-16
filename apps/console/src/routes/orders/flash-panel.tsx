import { Button, Money, StatusBadge } from '@elysium/ui';
import { BadgePercent, Zap } from 'lucide-react';
import { useId } from 'react';

import { useLocale, useT } from '../../i18n/locale.js';
import '../../i18n/order-edit.js';
import type { FlashRow, OfferRow } from './edit-api.js';

/** A sale's end, in Dhaka time, the way the desk reads a time. */
const ENDS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dhaka',
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

/**
 * How many offers and flash prices the basket qualifies for that are not applied (D-1036): the
 * owner's "let staff know automatically after adding products which offer and discount to
 * apply". Counted from the server's quote, so it is what the save would accept.
 */
export function unappliedCount(input: {
  readonly offers: readonly OfferRow[];
  readonly flash: readonly FlashRow[];
  readonly selected: readonly string[];
}): number {
  const discounts = input.offers.filter(
    (offer) => offer.qualifies && !input.selected.includes(offer.discountId),
  ).length;
  const flash = input.flash.filter((row) => row.covers && !row.applied).length;
  return discounts + flash;
}

/** The one-line notice above the offers, while something qualifies and is not applied. */
export function OffersNotice({ count }: { readonly count: number }) {
  const t = useT();
  if (count === 0) return null;
  return (
    <p
      role="status"
      className="flex items-center gap-2 rounded-md border border-success/40 bg-success-subtle px-3 py-2 text-sm font-medium text-success-subtle-foreground"
    >
      <BadgePercent aria-hidden="true" className="size-4 shrink-0" />
      {count === 1 ? t('oe.offers.noticeOne') : t('oe.offers.notice').replace('{n}', String(count))}
    </p>
  );
}

/**
 * The flash prices the lines could have (D-1036): each with its sale, the price against the
 * shelf price, what is left and when it ends, and a button to use it or take it off. The server
 * prices a chosen line at the sale and takes its units with the order, as the website does.
 */
export function FlashPanel({
  rows,
  onToggle,
}: {
  readonly rows: readonly FlashRow[];
  readonly onToggle: (skuId: string, use: boolean) => void;
}) {
  const t = useT();
  const { locale } = useLocale();
  const ids = useId();
  if (rows.length === 0) return null;
  return (
    <section
      aria-labelledby={`${ids}-title`}
      className="space-y-3 rounded-lg border border-border bg-card p-5"
    >
      <div className="space-y-1">
        <h2
          id={`${ids}-title`}
          className="flex items-center gap-2 text-base font-semibold tracking-tight"
        >
          <Zap aria-hidden="true" className="size-4" />
          {t('oe.flash.title')}
        </h2>
        <p className="text-xs text-muted-foreground">{t('oe.flash.caption')}</p>
      </div>
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.skuId} className="space-y-2 rounded-md border border-border p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="block font-medium tabular-nums">{row.skuCode}</span>
                {row.title === '' ? null : (
                  <span className="block text-xs text-muted-foreground">{row.title}</span>
                )}
              </span>
              {row.applied ? (
                <StatusBadge tone="success">{t('oe.flash.applied')}</StatusBadge>
              ) : null}
            </div>
            <p className="flex flex-wrap items-baseline gap-1.5">
              <span className="font-semibold">
                <Money poisha={row.salePricePoisha} locale={locale} />
              </span>
              <span className="text-xs text-muted-foreground">
                {t('oe.flash.was')} <Money poisha={row.shelfPricePoisha} locale={locale} />
              </span>
            </p>
            <p className="text-xs text-muted-foreground">
              {row.covers
                ? row.unitsLeft === null
                  ? null
                  : t('oe.flash.left').replace('{n}', String(row.unitsLeft))
                : t('oe.flash.short').replace('{n}', String(row.unitsLeft ?? 0))}
              {row.endsAt === null ? null : (
                <>
                  {row.covers && row.unitsLeft !== null ? ' · ' : row.covers ? '' : ' '}
                  {t('oe.flash.ends').replace('{when}', ENDS.format(new Date(row.endsAt)))}
                </>
              )}
            </p>
            {row.applied ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onToggle(row.skuId, false)}
              >
                {t('oe.flash.remove')}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={!row.covers}
                onClick={() => onToggle(row.skuId, true)}
              >
                {t('oe.flash.apply')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
