import { Money } from '@elysium/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { BellRing } from 'lucide-react';
import { useEffect, type ComponentProps } from 'react';

import { useT } from '../i18n/locale.js';
import '../i18n/reviews.js';
import { useRealtime } from '../realtime/use-realtime.js';
import {
  acceptReviewOffer,
  declineReviewOffer,
  myReviewOffers,
  REVIEWS_KEY,
} from '../routes/orders/reviews-api.js';
import { OfferShell } from './work-dock.js';

/**
 * M58 (D-1043): the dock's courier-outcome review offers, in their own lazy chunk so the first
 * download stays inside its budget. The dock loads this only for a person who takes orders, and
 * hears how many cards it shows to keep its countdown clock running.
 */
export function ReviewOfferCards({
  now,
  locale,
  onCount,
  onAnnounce,
}: {
  readonly now: number;
  readonly locale: ComponentProps<typeof Money>['locale'];
  readonly onCount: (count: number) => void;
  /** Read out politely by the dock's live region. */
  readonly onAnnounce: (text: string) => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Offers arriving, ending, and reviews taken elsewhere: refresh the cards; say a new one.
  useRealtime({
    events: ['outcome_review.offered', 'outcome_review.offer_closed', 'outcome_review.changed'],
    onEvent: (name) => {
      void queryClient.invalidateQueries({ queryKey: REVIEWS_KEY });
      if (name === 'outcome_review.offered') onAnnounce(t('rv.dock.announce'));
    },
  });
  const offers = useQuery({
    queryKey: [...REVIEWS_KEY, 'offers', 'mine'],
    queryFn: myReviewOffers,
    refetchInterval: 15_000,
  });
  const items = offers.data?.items ?? [];
  const count = items.length;
  useEffect(() => {
    onCount(count);
  }, [count, onCount]);
  useEffect(() => () => onCount(0), [onCount]);

  return (
    <>
      {items.map((offer) => (
        <OfferShell
          key={offer.id}
          id={offer.id}
          testId="review-offer-card"
          dataLabel={offer.orderNo}
          icon={<BellRing aria-hidden="true" />}
          title={t('rv.dock.title')}
          heading={offer.orderNo}
          sub={t(offer.kind === 'partial' ? 'rv.dock.partial' : 'rv.dock.return')}
          aside={
            offer.courierCollectedPoisha === null ? (
              t('rv.dock.noAmount')
            ) : (
              <Money poisha={offer.courierCollectedPoisha} locale={locale} />
            )
          }
          detail={t('rv.dock.detail')}
          alert={{ title: t('rv.dock.title'), body: offer.orderNo }}
          offeredAt={offer.offeredAt}
          expiresAt={offer.expiresAt}
          now={now}
          refreshKey={REVIEWS_KEY}
          accept={async () => {
            const { reviewId } = await acceptReviewOffer(offer.id);
            await navigate({ to: `/orders/reviews/${reviewId}` as never });
          }}
          decline={async () => {
            await declineReviewOffer(offer.id);
          }}
        />
      ))}
    </>
  );
}
