import {
  COURIER_BOOKING_POLICIES,
  EXCHANGE_BOOKING_POLICIES,
  workflowSettingsSchema,
  type CourierBookingPolicy,
  type ExchangeBookingPolicy,
} from '@elysium/contracts';
import { Button, controlClassName, Select } from '@elysium/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';

import { backfillReviews } from '../orders/reviews-api.js';
import { ApiError } from '../../api.js';
import { useAbility } from '../../auth/session.js';
import { useT } from '../../i18n/locale.js';
import '../../i18n/reviews.js';
import '../../i18n/workflow.js';
import {
  getWorkflowSettings,
  saveWorkflowSettings,
  type WorkflowSettings,
} from '../orders/workflow-api.js';
import { Loadable, SettingsPage } from './parts.js';

/**
 * Settings → Order workflow (M41, D-715): auto-assign on or off (off until the brand turns it
 * on), how long an offer waits for an answer, and the most open orders one person holds before
 * they are offered no more. The org admin changes it; a branch manager reads it.
 */

const SETTINGS_KEY = ['orders', 'workflow-settings'] as const;

export function WorkflowSettingsPage() {
  const query = useQuery({ queryKey: SETTINGS_KEY, queryFn: getWorkflowSettings });
  const t = useT();
  return (
    <SettingsPage tab="/settings/order-workflow">
      <div className="max-w-2xl space-y-1">
        <h2 className="text-base font-semibold tracking-tight">{t('wf.settings.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('wf.settings.subtitle')}</p>
      </div>
      <Loadable query={query}>{(settings) => <WorkflowForm settings={settings} />}</Loadable>
    </SettingsPage>
  );
}

function WorkflowForm({ settings }: { readonly settings: WorkflowSettings }) {
  const t = useT();
  const id = useId();
  const ability = useAbility();
  const queryClient = useQueryClient();
  const mayEdit = ability.can('update', 'OrderWorkflow');
  const [autoAssign, setAutoAssign] = useState(settings.autoAssign);
  const [offerSeconds, setOfferSeconds] = useState(String(settings.offerSeconds));
  const [maxOpen, setMaxOpen] = useState(String(settings.maxOpen));
  const [courierBooking, setCourierBooking] = useState<CourierBookingPolicy>(
    settings.courierBooking,
  );
  const [exchangeBooking, setExchangeBooking] = useState<ExchangeBookingPolicy>(
    settings.exchangeBooking ?? 'by_hand',
  );
  const [notReceivedHours, setNotReceivedHours] = useState(String(settings.notReceivedHours));
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const [reviewsEnabled, setReviewsEnabled] = useState(settings.reviewsEnabled);
  const [reviewsAutoAssign, setReviewsAutoAssign] = useState(settings.reviewsAutoAssign);
  const [reviewDueHours, setReviewDueHours] = useState(String(settings.reviewDueHours));
  const backfill = useMutation({
    mutationFn: backfillReviews,
    onSuccess: (result) => {
      setMessage({
        tone: 'ok',
        text: t('rv.settings.backfilled')
          .replace('{opened}', String(result.opened))
          .replace('{skipped}', String(result.skipped)),
      });
      void queryClient.invalidateQueries({ queryKey: ['orders', 'reviews'] });
    },
    onError: (error) => setMessage({ tone: 'error', text: error.message }),
  });

  const save = useMutation({
    mutationFn: (input: WorkflowSettings) => saveWorkflowSettings(input),
    onSuccess: async () => {
      setMessage({ tone: 'ok', text: t('wf.saved') });
      await queryClient.invalidateQueries({ queryKey: ['orders'] });
    },
    onError: (error) =>
      setMessage({
        tone: 'error',
        text: error instanceof ApiError ? error.message : t('wf.failed'),
      }),
  });

  return (
    <form
      className="max-w-2xl space-y-5 rounded-lg border border-border bg-card p-5"
      data-testid="workflow-settings"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = workflowSettingsSchema.safeParse({
          autoAssign,
          offerSeconds: Number(offerSeconds),
          maxOpen: Number(maxOpen),
          reviewsEnabled,
          reviewsAutoAssign,
          reviewDueHours: Number(reviewDueHours),
          courierBooking,
          exchangeBooking,
          notReceivedHours: Number(notReceivedHours),
        });
        if (!parsed.success) {
          setMessage({ tone: 'error', text: parsed.error.issues[0]?.message ?? t('wf.failed') });
          return;
        }
        save.mutate({
          ...parsed.data,
          reviewsEnabled,
          reviewsAutoAssign,
          reviewDueHours: Number(reviewDueHours),
          courierBooking,
          exchangeBooking,
          notReceivedHours: parsed.data.notReceivedHours ?? settings.notReceivedHours,
        });
      }}
    >
      <label className="flex items-start gap-3 text-sm" htmlFor={`${id}-auto`}>
        <input
          id={`${id}-auto`}
          type="checkbox"
          checked={autoAssign}
          disabled={!mayEdit}
          className="mt-0.5 size-4 shrink-0 rounded-sm border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
          onChange={(event) => setAutoAssign(event.target.checked)}
        />
        <span className="space-y-0.5">
          <span className="block font-medium">{t('wf.settings.autoAssign')}</span>
          <span className="block text-muted-foreground">{t('wf.settings.autoAssignHint')}</span>
        </span>
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block space-y-1.5 text-sm" htmlFor={`${id}-seconds`}>
          <span className="font-medium">{t('wf.settings.offerSeconds')}</span>
          <input
            id={`${id}-seconds`}
            inputMode="numeric"
            value={offerSeconds}
            disabled={!mayEdit}
            aria-describedby={`${id}-seconds-hint`}
            className={`${controlClassName} w-full tabular-nums`}
            onChange={(event) => setOfferSeconds(event.target.value)}
          />
          <span id={`${id}-seconds-hint`} className="block text-xs text-muted-foreground">
            {t('wf.settings.offerSecondsHint')}
          </span>
        </label>
        <label className="block space-y-1.5 text-sm" htmlFor={`${id}-max`}>
          <span className="font-medium">{t('wf.settings.maxOpen')}</span>
          <input
            id={`${id}-max`}
            inputMode="numeric"
            value={maxOpen}
            disabled={!mayEdit}
            aria-describedby={`${id}-max-hint`}
            className={`${controlClassName} w-full tabular-nums`}
            onChange={(event) => setMaxOpen(event.target.value)}
          />
          <span id={`${id}-max-hint`} className="block text-xs text-muted-foreground">
            {t('wf.settings.maxOpenHint')}
          </span>
        </label>
      </div>
      <div className="grid gap-4 border-t border-border pt-5 sm:grid-cols-2">
        <div className="space-y-1.5 text-sm">
          <label className="block font-medium" htmlFor={`${id}-booking`}>
            {t('wf.settings.booking')}
          </label>
          <Select
            id={`${id}-booking`}
            value={courierBooking}
            disabled={!mayEdit}
            aria-describedby={`${id}-booking-hint`}
            options={COURIER_BOOKING_POLICIES.map((policy) => ({
              value: policy,
              label: t(`wf.settings.booking.${policy}`),
            }))}
            onValueChange={(value) => setCourierBooking(value as CourierBookingPolicy)}
          />
          <span id={`${id}-booking-hint`} className="block text-xs text-muted-foreground">
            {t('wf.settings.bookingHint')}
          </span>
        </div>
        {/* M59 (D-1053): Steadfast's API has no exchange, so an exchange is booked in its panel. */}
        <div className="space-y-1.5 text-sm">
          <label className="block font-medium" htmlFor={`${id}-exchange`}>
            {t('wf.settings.exchangeBooking')}
          </label>
          <Select
            id={`${id}-exchange`}
            value={exchangeBooking}
            disabled={!mayEdit}
            aria-describedby={`${id}-exchange-hint`}
            options={EXCHANGE_BOOKING_POLICIES.map((policy) => ({
              value: policy,
              label: t(`wf.settings.exchangeBooking.${policy}`),
            }))}
            onValueChange={(value) => setExchangeBooking(value as ExchangeBookingPolicy)}
          />
          <span id={`${id}-exchange-hint`} className="block text-xs text-muted-foreground">
            {t('wf.settings.exchangeBookingHint')}
          </span>
        </div>
        <label className="block space-y-1.5 text-sm" htmlFor={`${id}-received`}>
          <span className="font-medium">{t('wf.settings.notReceived')}</span>
          <input
            id={`${id}-received`}
            inputMode="numeric"
            value={notReceivedHours}
            disabled={!mayEdit}
            aria-describedby={`${id}-received-hint`}
            className={`${controlClassName} w-full tabular-nums`}
            onChange={(event) => setNotReceivedHours(event.target.value)}
          />
          <span id={`${id}-received-hint`} className="block text-xs text-muted-foreground">
            {t('wf.settings.notReceivedHint')}
          </span>
        </label>
      </div>
      <fieldset className="space-y-3 border-t border-border pt-4" disabled={!mayEdit}>
        <legend>{t('rv.settings.reviews')}</legend>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={reviewsEnabled}
            onChange={(e) => setReviewsEnabled(e.target.checked)}
          />
          {t('rv.settings.reviewsEnabled')}
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={reviewsAutoAssign}
            onChange={(e) => setReviewsAutoAssign(e.target.checked)}
          />
          {t('rv.settings.reviewsAuto')}
        </label>
        <label className="block text-sm">
          {t('rv.settings.reviewDue')}
          <input
            type="number"
            min="1"
            max="168"
            className={controlClassName}
            value={reviewDueHours}
            onChange={(e) => setReviewDueHours(e.target.value)}
          />
        </label>
        {mayEdit && (
          <Button
            type="button"
            variant="outline"
            disabled={backfill.isPending}
            onClick={() => backfill.mutate()}
          >
            {t('rv.settings.backfill')}
          </Button>
        )}
      </fieldset>
      {mayEdit ? (
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? t('wf.saving') : t('wf.save')}
        </Button>
      ) : (
        <p className="text-sm text-muted-foreground">{t('wf.settings.denied')}</p>
      )}
      {message === null ? null : (
        <p
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={message.tone === 'error' ? 'text-sm text-destructive' : 'text-sm text-success'}
        >
          {message.text}
        </p>
      )}
    </form>
  );
}
