import type { MessageKey } from '@elysium/i18n';
import {
  Button,
  Input,
  Label,
  Monogram,
  Popover,
  PopoverContent,
  PopoverTrigger,
  cn,
} from '@elysium/ui';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Delete, Phone, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

import { ApiError } from '../../api.js';
import { useAbility } from '../../auth/session.js';
import { useT } from '../../i18n/locale.js';
import '../../i18n/people.js';
import {
  MY_PHONE_KEY,
  myPhone,
  placeCall,
  suggestCustomers,
  TELEPHONY_KEY,
  type CallTarget,
  type PhoneSuggestion,
} from './api.js';
import { useOpenCallerPanel } from './caller-panel-store.js';
import { useTelT } from './messages.js';
import {
  dialableNumber,
  expectRingBack,
  forgetRingBack,
  matchedDigits,
  nationalDigits,
} from './phone-store.js';

/**
 * The dial pad (D-1075): call any Bangladeshi mobile from anywhere in the ERP, by typing it,
 * pasting it or pressing the keys. While it is typed, the customers it could be are offered, by
 * part of the number (its beginning, its last four digits) or of their name, and picking one
 * fills the number in; nothing is dialled until Call is pressed. The call itself is the same
 * click-to-call as every Call button (D-834): the person's own phone rings first.
 *
 * In the top bar for a person with an extension, so it is one press away on every screen, and on
 * the Calls page for everyone who may call, where a person without one is told what is missing.
 */

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '0'] as const;
/** The server answers nothing for less, so nothing is asked (`dialSearch`). */
const MIN_TYPED = 2;
const DEBOUNCE_MS = 180;

/** What is on the pad: kept while it is closed, so a number half typed is not lost to a click. */
interface Draft {
  readonly typed: string;
  readonly chosen: PhoneSuggestion | null;
}
const EMPTY: Draft = { typed: '', chosen: null };

export function DialPadButton({ place }: { readonly place: 'topbar' | 'page' }) {
  const t = useTelT();
  const ability = useAbility();
  const allowed = ability.can('create', 'PhoneCall');
  // The phone dock keeps this same answer fresh.
  const mine = useQuery({
    queryKey: MY_PHONE_KEY,
    queryFn: myPhone,
    enabled: allowed,
    staleTime: 60_000,
  });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY);

  // The call is on its way: the caller panel opens beside the page, and the pad makes room.
  const panel = useOpenCallerPanel();
  const [panelSeen, setPanelSeen] = useState(panel);
  if (panel !== panelSeen) {
    setPanelSeen(panel);
    if (panel !== null && open) setOpen(false);
  }

  const extension = mine.data?.phone?.extension ?? null;
  if (!allowed || (place === 'topbar' && extension === null)) return null;
  const trigger =
    place === 'topbar' ? (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t('tel.dial.open')}
        title={t('tel.dial.open')}
      >
        <Phone aria-hidden="true" />
      </Button>
    ) : (
      <Button variant="primary">
        <Phone aria-hidden="true" />
        {t('tel.dial.open')}
      </Button>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        aria-label={t('tel.dial.title')}
        className="w-[min(22rem,calc(100vw-2rem))] p-4"
      >
        <DialPad
          draft={draft}
          setDraft={setDraft}
          hasExtension={mine.data === undefined || extension !== null}
        />
      </PopoverContent>
    </Popover>
  );
}

function useDebounced(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

/** The pad itself (exported for its test). */
export function DialPad({
  draft,
  setDraft,
  hasExtension,
}: {
  readonly draft: Draft;
  readonly setDraft: (next: Draft) => void;
  readonly hasExtension: boolean;
}) {
  const t = useTelT();
  const ids = useId();
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [active, setActive] = useState(-1);
  const { typed, chosen } = draft;

  const term = useDebounced(typed.trim());
  const searching = chosen === null && typed.trim().length >= MIN_TYPED;
  const found = useQuery({
    queryKey: [...TELEPHONY_KEY, 'suggest', term],
    queryFn: () => suggestCustomers(term),
    enabled: searching && term.length >= MIN_TYPED,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    // A list of names and numbers is not worth keeping once the pad moved on.
    gcTime: 60_000,
  });
  const items = searching ? (found.data?.items ?? []) : [];
  const settled = term === typed.trim() && !found.isFetching;

  const number = chosen === null ? dialableNumber(typed) : nationalDigits(chosen.phone);
  // A whole number typed by hand that is one customer's is a call to that customer.
  const exact = items.filter((item) => nationalDigits(item.phone) === number);
  const party = chosen ?? (exact.length === 1 ? (exact[0] ?? null) : null);

  const call = useMutation({
    mutationFn: ({ target }: { target: CallTarget; phone: string; label: string }) =>
      placeCall(target),
    // Armed before the request, as the Call button does: the phone may ring before the answer.
    onMutate: ({ phone, label }) => expectRingBack(phone, label),
    onError: (_error, { phone }) => forgetRingBack(phone),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: TELEPHONY_KEY }),
  });

  const type = (text: string) => {
    setDraft({ typed: text, chosen: null });
    setActive(-1);
    call.reset();
  };
  const choose = (item: PhoneSuggestion) => {
    setDraft({ typed: nationalDigits(item.phone), chosen: item });
    setActive(-1);
    call.reset();
    input.current?.focus();
  };
  const press = () => {
    if (number === null || call.isPending) return;
    call.mutate({
      target: party === null ? { phone: number } : { customerId: party.customerId, phone: number },
      phone: number,
      label: party?.name ?? number,
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && items.length > 0) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      // Past either end the highlight comes off, so Enter calls what is typed.
      const next = active + step;
      setActive(next < -1 ? items.length - 1 : next >= items.length ? -1 : next);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const picked = items[active];
      if (picked !== undefined) choose(picked);
      else press();
    }
  };

  const says =
    chosen !== null
      ? chosen.name
      : !searching || items.length > 0
        ? ''
        : !settled
          ? t('tel.dial.searching')
          : t(number === null ? 'tel.dial.noneName' : 'tel.dial.none');
  const listId = `${ids}-customers`;
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor={`${ids}-number`}>{t('tel.dial.input')}</Label>
        <div className="relative">
          <Input
            id={`${ids}-number`}
            ref={input}
            role="combobox"
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? `${ids}-customer-${String(active)}` : undefined}
            aria-describedby={`${ids}-who`}
            autoComplete="off"
            inputMode="tel"
            placeholder={t('tel.dial.placeholder')}
            className="w-full pr-8 text-base tabular-nums"
            value={typed}
            onChange={(event) => type(event.target.value)}
            onKeyDown={onKeyDown}
          />
          {typed === '' ? null : (
            <button
              type="button"
              aria-label={t('tel.dial.clear')}
              onClick={() => {
                type('');
                input.current?.focus();
              }}
              className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
        <p
          id={`${ids}-who`}
          role="status"
          className={cn('text-xs text-muted-foreground', says === '' && 'sr-only')}
        >
          {says}
        </p>
      </div>

      {items.length === 0 ? null : (
        <ul
          id={listId}
          role="listbox"
          aria-label={t('tel.dial.suggestions')}
          className="max-h-48 overflow-y-auto rounded-md border border-border p-1"
        >
          {items.map((item, index) => (
            <Suggestion
              key={`${item.customerId}:${item.phone}`}
              id={`${ids}-customer-${String(index)}`}
              item={item}
              typed={typed}
              active={index === active}
              onChoose={() => choose(item)}
            />
          ))}
        </ul>
      )}

      <div role="group" aria-label={t('tel.dial.keys')} className="grid grid-cols-3 gap-1.5">
        {KEYS.map((key) => (
          <Button
            key={key}
            type="button"
            variant="outline"
            className="h-11 text-lg font-medium tabular-nums"
            // The field keeps the focus, so keys and keyboard can be mixed.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => type(`${typed}${key}`)}
          >
            {key}
          </Button>
        ))}
        <Button
          type="button"
          variant="outline"
          className="h-11"
          aria-label={t('tel.dial.backspace')}
          disabled={typed === ''}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => type(typed.slice(0, -1))}
        >
          <Delete aria-hidden="true" />
        </Button>
      </div>

      <Button
        type="button"
        variant="primary"
        className="h-11 w-full"
        disabled={number === null || call.isPending || !hasExtension}
        onClick={press}
      >
        <Phone aria-hidden="true" />
        <span className="truncate">
          {call.isPending
            ? t('tel.calling')
            : number === null
              ? t('tel.call')
              : t('tel.dial.call', { name: party?.name ?? number })}
        </span>
      </Button>

      {!hasExtension ? (
        <p className="text-xs text-muted-foreground">{t('tel.dial.noExtension')}</p>
      ) : call.isSuccess ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t('tel.ringingYou')}
        </p>
      ) : call.isError ? (
        <p role="alert" className="text-xs text-destructive">
          {call.error instanceof ApiError ? call.error.message : t('tel.failed')}
        </p>
      ) : typed !== '' && number === null ? (
        <p className="text-xs text-muted-foreground">{t('tel.dial.incomplete')}</p>
      ) : null}
    </div>
  );
}

/** One customer's number, with the part that was typed standing out. */
function Suggestion({
  id,
  item,
  typed,
  active,
  onChoose,
}: {
  readonly id: string;
  readonly item: PhoneSuggestion;
  readonly typed: string;
  readonly active: boolean;
  readonly onChoose: () => void;
}) {
  const t = useTelT();
  const appT = useT();
  const node = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (active) node.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const digits = matchedDigits(nationalDigits(item.phone), typed);
  return (
    <li
      ref={node}
      id={id}
      role="option"
      aria-selected={active}
      onMouseDown={(event) => {
        event.preventDefault();
        onChoose();
      }}
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground',
        active && 'bg-accent text-accent-foreground',
      )}
    >
      <Monogram name={item.name} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{item.name}</span>
        <span className="block truncate text-xs text-muted-foreground tabular-nums">
          {digits.before}
          <span className="font-semibold text-foreground">{digits.match}</span>
          {digits.after}
          {item.relation === 'own'
            ? null
            : ` · ${appT(`people.relation.${item.relation}` as MessageKey)}`}
        </span>
      </span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {item.orders === 0
          ? t('tel.dial.noOrders')
          : item.orders === 1
            ? t('tel.dial.oneOrder')
            : t('tel.dial.orders', { count: item.orders })}
      </span>
    </li>
  );
}
