import { formatCount, type StockExploreKey } from '@elysium/i18n';
import {
  Button,
  DataTable,
  DateTime,
  FilterChips,
  Label,
  Money,
  PermissionGate,
  SearchInput,
  Select,
  StatusBadge,
  cn,
  dataTableColumns,
  type ActiveFilter,
  type DataTableColumn,
} from '@elysium/ui';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';

import { useAbility } from '../../auth/session.js';
import { useT } from '../../i18n/locale.js';
import '../../i18n/stock-explore.js';
import { formatSort, parseSort } from '../../lib/table-search.js';
import { ProductImage } from '../../ui/product-image.js';
import {
  exploreStock,
  type StockCell,
  type StockExplore,
  type StockFigures,
  type StockGroupRow,
  type StockState,
} from './api.js';
import {
  chosenSort,
  drillInto,
  exploreSearchSchema,
  exploreParams,
  visibleRows,
  type ExploreSearch,
} from './explore-search.js';
import { useStockT } from './messages.js';
import { StockHeader } from './stock-nav.js';

/**
 * The detailed stock view (D-1076): the same stock, looked at any way round. Grouped by category
 * (a tree, each category with everything below it), product, variant, location or any attribute
 * the brand uses; split across the locations or an attribute's values; narrowed by category,
 * place, size or colour, and by how the stock stands (low, out, running out, not selling).
 *
 * Pressing a row's name looks inside it: a category shows its products, a product its variants, a
 * size the products that come in it, a location its categories. Every choice is in the URL, so a
 * view is a link and Back returns to the one before.
 *
 * On hand agrees with the Stock page and the books. Cost columns are built from the caller's
 * ability, as the Stock page builds them (invariant 5).
 */

const STATES: readonly (StockState | 'all')[] = ['all', 'in', 'low', 'out', 'soon', 'idle'];
const DAYS = ['7', '30', '90'] as const;
/** Under this many days of stock left, the figure is a warning. */
const SOON = 14;
const TOTAL_KEY = 'total';

type Fill = Readonly<Record<string, string | number>>;

function useExploreT(): (key: StockExploreKey, values?: Fill) => string {
  const t = useT();
  return (key, values) => {
    let text: string = t(key);
    for (const [name, value] of Object.entries(values ?? {})) {
      text = text.split(`{${name}}`).join(String(value));
    }
    return text;
  };
}

/** The view's choices, read from the URL and written back; a change starts at the first page. */
function useExploreSearch() {
  const raw: unknown = useSearch({ strict: false });
  const navigate = useNavigate();
  const search = exploreSearchSchema.parse(raw ?? {});
  const go = (next: ExploreSearch, replace: boolean) => {
    void navigate({
      to: '.',
      search: Object.fromEntries(
        Object.entries(next).filter(([, value]) => value !== undefined),
      ) as never,
      replace,
    });
  };
  return {
    search,
    /** A filter, a sort or a page: the same view, adjusted. */
    set: (patch: Partial<ExploreSearch>) => go({ ...search, page: 1, ...patch }, true),
    /** Another view: Back comes back to this one. */
    open: (patch: Partial<ExploreSearch>) => go({ ...search, page: 1, ...patch }, false),
  };
}

export function StockExplorePage() {
  const ability = useAbility();
  const st = useStockT();
  return (
    <PermissionGate
      allowed={ability.can('read', 'Stock')}
      explain={{ title: st('stock.deniedTitle'), detail: st('stock.deniedDetail') }}
    >
      <Explorer />
    </PermissionGate>
  );
}

function Explorer() {
  const x = useExploreT();
  const mayReadCost = useAbility().can('read', 'Cost');
  const { search, set, open } = useExploreSearch();
  const params = exploreParams(search);
  const answer = useQuery({
    queryKey: ['stock', 'explore', params],
    queryFn: () => exploreStock(params),
    // The table stays while the next view is fetched, rather than blinking to a skeleton.
    placeholderData: keepPreviousData,
  });
  const data = answer.data;
  return (
    <div className="space-y-6">
      <StockHeader title={x('sx.title')} description={x('sx.help')} />
      <Figures total={data?.total} days={search.days} mayReadCost={mayReadCost} />
      <StateButtons
        value={search.state}
        onChange={(state) => set({ state, sort: state === 'soon' ? 'daysLeft:asc' : undefined })}
      />
      <Filters search={search} data={data} set={set} open={open} />
      <Groups
        // Another grouping is another table: its own columns, shown and hidden afresh.
        key={`${search.by}:${search.across ?? ''}`}
        search={search}
        data={data}
        loading={answer.isPending}
        error={answer.isError ? answer.error : null}
        onRetry={() => void answer.refetch()}
        mayReadCost={mayReadCost}
        set={set}
        open={open}
      />
    </div>
  );
}

// --- the figures --------------------------------------------------------------------------------

const pieces = (count: number | undefined): string | undefined =>
  count === undefined ? undefined : formatCount(count);

function Figures({
  total,
  days,
  mayReadCost,
}: {
  readonly total: StockFigures | undefined;
  readonly days: string;
  readonly mayReadCost: boolean;
}) {
  const x = useExploreT();
  const items: readonly { label: string; value: ReactNode; hint?: string }[] = [
    {
      label: x('sx.fig.onHand'),
      value: pieces(total?.onHand),
      hint:
        total === undefined
          ? ''
          : x('sx.fig.onHandHint', {
              variants: formatCount(total.variants),
              products: formatCount(total.products),
            }),
    },
    {
      label: x('sx.fig.available'),
      value: pieces(total?.available),
      hint:
        total === undefined
          ? ''
          : total.unsellable === 0
            ? x('sx.fig.availableHint', { reserved: formatCount(total.reserved) })
            : x('sx.fig.availableAway', {
                reserved: formatCount(total.reserved),
                away: formatCount(total.unsellable),
              }),
    },
    {
      label: x('sx.fig.out'),
      value: pieces(total?.out),
      hint: total === undefined ? '' : x('sx.fig.outHint', { low: formatCount(total.low) }),
    },
    {
      label: x('sx.fig.sold', { days }),
      value: pieces(total?.sold),
      hint:
        total === undefined ? '' : x('sx.fig.soldHint', { returned: formatCount(total.returned) }),
    },
    {
      label: x('sx.fig.retail'),
      value:
        total === undefined ? undefined : (
          <Money poisha={total.retailValuePoisha} align="start" compact />
        ),
    },
    ...(mayReadCost
      ? [
          {
            label: x('sx.fig.value'),
            value:
              total?.stockValuePoisha === undefined ? undefined : (
                <Money poisha={total.stockValuePoisha} align="start" compact />
              ),
          },
        ]
      : []),
  ];
  return (
    <dl
      aria-label={x('sx.title')}
      className={cn(
        'grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-3',
        mayReadCost ? 'xl:grid-cols-6' : 'lg:grid-cols-5',
      )}
    >
      {items.map((item, index) => (
        // Without cost there are five: the last one fills its row, on a phone and on a tablet.
        <div
          key={item.label}
          className={cn(
            'bg-card px-5 py-4',
            index === 4 && !mayReadCost && 'col-span-2 lg:col-span-1',
          )}
        >
          <dt className="text-xs text-muted-foreground">{item.label}</dt>
          <dd className="mt-1 text-xl font-medium tabular-nums">{item.value ?? '—'}</dd>
          {item.hint === undefined ? null : (
            <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">{item.hint}</dd>
          )}
        </div>
      ))}
    </dl>
  );
}

// --- which stock --------------------------------------------------------------------------------

function StateButtons({
  value,
  onChange,
}: {
  readonly value: StockState | undefined;
  readonly onChange: (state: StockState | undefined) => void;
}) {
  const x = useExploreT();
  const now = value ?? 'all';
  return (
    <div className="space-y-1.5">
      <div role="group" aria-label={x('sx.state')} className="flex flex-wrap gap-1.5">
        {STATES.map((state) => (
          <Button
            key={state}
            size="sm"
            variant={state === now ? 'primary' : 'outline'}
            aria-pressed={state === now}
            onClick={() => onChange(state === 'all' ? undefined : state)}
          >
            {x(`sx.state.${state}`)}
          </Button>
        ))}
      </div>
      {value === undefined ? null : (
        <p className="text-xs text-muted-foreground">{x(`sx.state.${value}.help`)}</p>
      )}
    </div>
  );
}

// --- the filters --------------------------------------------------------------------------------

interface Setters {
  readonly set: (patch: Partial<ExploreSearch>) => void;
  readonly open: (patch: Partial<ExploreSearch>) => void;
}

function Filters({
  search,
  data,
  set,
  open,
}: {
  readonly search: ExploreSearch;
  readonly data: StockExplore | undefined;
} & Setters) {
  const x = useExploreT();
  const t = useT();
  const ids = useId();
  const filters = data?.filters;
  const attributes = filters?.attributes ?? [];
  const attributeOptions = attributes.map((attribute) => ({
    value: `attribute:${attribute.id}`,
    label: attribute.name,
  }));
  const categoryOptions = [
    { value: '', label: x('sx.anyCategory') },
    ...(filters?.categories ?? []).map((category) => ({
      value: category.id,
      // Nested categories indent with no-break spaces, which the list keeps.
      label: `${'\u00a0\u00a0'.repeat(category.depth)}${category.name}`,
    })),
  ];
  const locationOptions = [
    { value: '', label: x('sx.anyLocation') },
    ...(filters?.locations ?? [])
      .filter((location) => location.isActive || location.id === search.location)
      .map((location) => ({ value: location.id, label: location.name })),
  ];
  const valueOptions = [
    { value: '', label: x('sx.anyValue') },
    ...attributes.flatMap((attribute) =>
      attribute.values.map((value) => ({
        value: value.id,
        label: `${attribute.name}: ${value.label}`,
      })),
    ),
  ];
  const nameOf = (options: readonly { value: string; label: string }[], value: string) =>
    (options.find((option) => option.value === value)?.label ?? '…').trim();

  const chips: ActiveFilter[] = [];
  const chip = (key: 'location' | 'value' | 'product' | 'q', label: string, value: string) =>
    chips.push({ key, label, value, onRemove: () => set({ [key]: undefined }) });
  if (search.product !== undefined) {
    chip('product', x('sx.product'), filters?.productName ?? '…');
  }
  if (search.value !== undefined) {
    chip('value', x('sx.value'), nameOf(valueOptions, search.value));
  }
  if (search.location !== undefined) {
    chip('location', x('sx.by.location'), nameOf(locationOptions, search.location));
  }
  if (search.q !== undefined) chip('q', x('sx.searchChip'), search.q);

  const field = (id: string, label: string, control: ReactNode) => (
    <div className="space-y-1">
      <Label htmlFor={`${ids}-${id}`} className="text-xs text-muted-foreground">
        {label}
      </Label>
      {control}
    </div>
  );
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        {field(
          'by',
          x('sx.by'),
          <Select
            id={`${ids}-by`}
            value={search.by}
            options={[
              ...(['category', 'product', 'variant', 'location'] as const).map((by) => ({
                value: by,
                label: x(`sx.by.${by}`),
              })),
              ...attributeOptions,
            ]}
            onValueChange={(by) =>
              open({ by, sort: undefined, ...(by === search.across ? { across: undefined } : {}) })
            }
          />,
        )}
        {field(
          'across',
          x('sx.across'),
          <Select
            id={`${ids}-across`}
            value={search.across ?? ''}
            options={[
              { value: '', label: x('sx.across.none') },
              { value: 'location', label: x('sx.by.location') },
              ...attributeOptions,
            ].filter((option) => option.value !== search.by)}
            onValueChange={(across) => open({ across: across === '' ? undefined : across })}
          />,
        )}
        {search.across === undefined
          ? null
          : field(
              'show',
              x('sx.show'),
              <Select
                id={`${ids}-show`}
                value={search.show}
                options={(['available', 'onHand', 'sold'] as const).map((show) => ({
                  value: show,
                  label: x(`sx.show.${show}`),
                }))}
                onValueChange={(show) => set({ show: show as ExploreSearch['show'] })}
              />,
            )}
        {field(
          'days',
          x('sx.days'),
          <Select
            id={`${ids}-days`}
            value={search.days}
            options={DAYS.map((days) => ({ value: days, label: x(`sx.days.${days}`) }))}
            onValueChange={(days) => set({ days: days as ExploreSearch['days'] })}
          />,
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SearchBox value={search.q} onSearch={(q) => set({ q })} />
        <Select
          variant="filter"
          aria-label={x('sx.anyCategory')}
          value={search.category ?? ''}
          options={categoryOptions}
          onValueChange={(category) => set({ category: category === '' ? undefined : category })}
        />
        <Select
          variant="filter"
          aria-label={x('sx.anyLocation')}
          value={search.location ?? ''}
          options={locationOptions}
          onValueChange={(location) => set({ location: location === '' ? undefined : location })}
        />
        {valueOptions.length < 2 ? null : (
          <Select
            variant="filter"
            aria-label={x('sx.anyValue')}
            value={search.value ?? ''}
            options={valueOptions}
            onValueChange={(value) => set({ value: value === '' ? undefined : value })}
          />
        )}
      </div>
      <Trail search={search} data={data} open={open} />
      <FilterChips
        filters={chips}
        removeLabel={t('common.removeFilter')}
        clearAllLabel={t('common.clearFilters')}
        onClearAll={() =>
          set({ product: undefined, value: undefined, location: undefined, q: undefined })
        }
      />
    </div>
  );
}

/** The search box: the view follows a moment after the typing stops. */
function SearchBox({
  value,
  onSearch,
}: {
  readonly value: string | undefined;
  readonly onSearch: (q: string | undefined) => void;
}) {
  const x = useExploreT();
  const t = useT();
  const [text, setText] = useState(value ?? '');
  // Cleared or changed elsewhere (a chip, Back): the box says what the view does.
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    if ((value ?? '') !== text.trim()) setText(value ?? '');
  }
  const wanted = text.trim() === '' ? undefined : text.trim();
  useEffect(() => {
    if (wanted === value) return;
    const timer = window.setTimeout(() => onSearch(wanted), 300);
    return () => window.clearTimeout(timer);
  });
  return (
    <SearchInput
      aria-label={x('sx.search')}
      placeholder={x('sx.search')}
      value={text}
      maxLength={80}
      onChange={(event) => setText(event.target.value)}
      onClear={() => setText('')}
      clearLabel={t('common.removeFilter')}
    />
  );
}

/** The chosen category and those above it, each a step back up. */
function Trail({
  search,
  data,
  open,
}: {
  readonly search: ExploreSearch;
  readonly data: StockExplore | undefined;
  readonly open: Setters['open'];
}) {
  const x = useExploreT();
  if (search.category === undefined || data === undefined) return null;
  const byId = new Map(data.filters.categories.map((category) => [category.id, category]));
  const steps: { id: string; name: string }[] = [];
  let at = byId.get(search.category);
  while (at !== undefined && steps.length < 12) {
    steps.unshift({ id: at.id, name: at.name });
    at = at.parentId === null ? undefined : byId.get(at.parentId);
  }
  if (steps.length === 0) return null;
  return (
    <nav aria-label={x('sx.trail')}>
      <ol className="flex flex-wrap items-center gap-1.5 text-sm">
        <li>
          <NameButton onClick={() => open({ category: undefined, by: 'category' })}>
            {x('sx.anyCategory')}
          </NameButton>
        </li>
        {steps.map((step, index) => (
          <li key={step.id} className="flex items-center gap-1.5">
            <ChevronRight aria-hidden="true" className="size-3.5 text-muted-foreground" />
            {index === steps.length - 1 ? (
              <span aria-current="true" className="font-medium">
                {step.name}
              </span>
            ) : (
              <NameButton onClick={() => open({ category: step.id, by: 'category' })}>
                {step.name}
              </NameButton>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function NameButton({
  onClick,
  label,
  children,
}: {
  readonly onClick: () => void;
  readonly label?: string;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      {...(label === undefined ? {} : { title: label })}
      className="max-w-72 truncate rounded-sm text-left font-medium text-foreground underline-offset-4 hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {children}
    </button>
  );
}

// --- the table ----------------------------------------------------------------------------------

function Groups({
  search,
  data,
  loading,
  error,
  onRetry,
  mayReadCost,
  set,
  open,
}: {
  readonly search: ExploreSearch;
  readonly data: StockExplore | undefined;
  readonly loading: boolean;
  readonly error: unknown;
  readonly onRetry: () => void;
  readonly mayReadCost: boolean;
} & Setters) {
  const x = useExploreT();
  const st = useStockT();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const rows = data?.rows ?? [];
  const parents = rows.filter((row) => row.hasChildren).map((row) => row.key);
  // One category chosen: it opens by itself, since it is the only thing to look at.
  const only = rows.filter((row) => row.depth === 0);
  const shown = visibleRows(
    rows,
    only.length === 1 && only[0] !== undefined ? new Set([...expanded, only[0].key]) : expanded,
  );
  const split = data !== undefined && data.columns.length > 0;

  const columns = useMemo<readonly DataTableColumn<StockGroupRow>[]>(() => {
    const column = dataTableColumns<StockGroupRow>();
    const nameOf = (row: StockGroupRow): string => {
      if (row.key === TOTAL_KEY) return x('sx.total');
      if (row.own) return x('sx.own', { name: row.label ?? '' });
      if (row.label !== null) return row.label;
      return x(search.by === 'category' ? 'sx.none.category' : 'sx.none.value');
    };
    const groupName = search.by.startsWith('attribute:')
      ? (data?.filters.attributes.find(({ id }) => search.by === `attribute:${id}`)?.name ?? '')
      : x(`sx.by.${search.by as 'category'}`);
    const name = column.accessor('label', {
      header: groupName,
      meta: { sortable: true },
      cell: (cell) => (
        <GroupName
          row={cell.row.original}
          name={nameOf(cell.row.original)}
          tree={search.by === 'category'}
          expanded={shown.open.has(cell.row.original.key)}
          onToggle={() =>
            setExpanded((current) => {
              const next = new Set(current);
              const { key } = cell.row.original;
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })
          }
          onOpen={drillInto(search, cell.row.original, open)}
        />
      ),
    });
    const number = (
      id: string,
      header: string,
      value: (figures: StockFigures) => ReactNode,
      sortable = true,
    ) =>
      column.accessor((row) => row.figures.onHand, {
        id,
        header,
        meta: { numeric: true, sortable },
        cell: (cell) => {
          const shownValue = value(cell.row.original.figures);
          return typeof shownValue === 'number' ? formatCount(shownValue) : shownValue;
        },
      });

    if (split) {
      const inCell = (cell: StockCell | undefined) => cell?.[search.show];
      return column.columns([
        name,
        number(search.show, x(`sx.show.${search.show}`), (figures) => (
          <span className="font-medium">{formatCount(figures[search.show])}</span>
        )),
        // Nothing is available where nothing is sold from: damaged and in transit would be a
        // column of zeros.
        ...data.columns
          .filter((of) => of.sellable || search.show !== 'available')
          .map((of) =>
            column.accessor((row) => inCell(row.cells[of.key]) ?? null, {
              id: `cell-${of.key}`,
              header: of.label ?? x('sx.none.value'),
              meta: { numeric: true },
              cell: (cell) => {
                const value = cell.getValue();
                if (value === null) return <span className="text-muted-foreground">—</span>;
                // Stocked here before and none left: the hole in the size run.
                return value === 0 && search.show !== 'sold' ? (
                  <span className="font-medium text-destructive">0</span>
                ) : (
                  formatCount(value)
                );
              },
            }),
          ),
      ]);
    }

    const single = search.by === 'variant';
    return column.columns([
      name,
      number('onHand', x('sx.col.onHand'), (figures) => figures.onHand),
      column.accessor('shareBps', {
        id: 'share',
        header: x('sx.col.share'),
        cell: (cell) => <Share bps={cell.getValue()} />,
      }),
      number('reserved', x('sx.col.reserved'), (figures) => figures.reserved),
      ...((data?.total.unsellable ?? 0) > 0
        ? [number('away', x('sx.col.away'), (figures) => figures.unsellable, false)]
        : []),
      number('available', x('sx.col.available'), (figures) => (
        <span className="font-medium">{formatCount(figures.available)}</span>
      )),
      ...(single
        ? [
            column.display({
              id: 'status',
              header: x('sx.col.status'),
              cell: (cell) => <Standing figures={cell.row.original.figures} />,
            }),
          ]
        : [
            ...(search.by === 'product'
              ? []
              : [number('products', x('sx.col.products'), (figures) => figures.products, false)]),
            number('variants', x('sx.col.variants'), (figures) => figures.variants),
            number('low', x('sx.col.low'), (figures) => figures.low),
            number('out', x('sx.col.out'), (figures) => (
              <span className={cn(figures.out > 0 && 'text-destructive')}>
                {formatCount(figures.out)}
              </span>
            )),
          ]),
      number('sold', x('sx.col.sold'), (figures) => figures.sold),
      number('returned', x('sx.col.returned'), (figures) => figures.returned),
      number('daysLeft', x('sx.col.daysLeft'), (figures) => <DaysLeft figures={figures} />),
      column.display({
        id: 'lastSold',
        header: x('sx.col.lastSold'),
        cell: (cell) => {
          const on = cell.row.original.figures.lastSoldOn;
          return on === null ? (
            <span className="text-muted-foreground">{x('sx.notInYear')}</span>
          ) : (
            <DateTime value={on} dateOnly />
          );
        },
      }),
      number('retailValuePoisha', x('sx.col.retail'), (figures) => (
        <Money poisha={figures.retailValuePoisha} />
      )),
      ...(mayReadCost
        ? [
            number('stockValuePoisha', x('sx.col.value'), (figures) =>
              figures.stockValuePoisha === undefined ? (
                '—'
              ) : (
                <Money poisha={figures.stockValuePoisha} />
              ),
            ),
          ]
        : []),
    ]);
  }, [data, mayReadCost, open, search, shown.open, split, x]);

  const pages = data === undefined ? 1 : Math.max(1, Math.ceil(data.rowsTotal / data.pageSize));
  const whole = search.by === 'category';
  const total: StockGroupRow | null =
    split && rows.length > 1
      ? {
          key: TOTAL_KEY,
          id: null,
          label: null,
          detail: null,
          depth: 0,
          parentKey: null,
          hasChildren: false,
          own: false,
          skuId: null,
          productId: null,
          figures: data.total,
          shareBps: 10_000,
          cells: data.totalCells,
        }
      : null;
  const detailed = search.by === 'variant' || search.by === 'product';
  return (
    <DataTable
      columns={columns}
      data={total === null ? shown.rows : [...shown.rows, total]}
      getRowId={(row) => row.key}
      page={{
        page: search.page,
        pageSize: search.pageSize,
        total: data?.rowsTotal ?? null,
        // Categories come whole: a tree cut into pages would lose its parents.
        hasNext: !whole && search.page < pages,
      }}
      onPageChange={(page) => set({ page })}
      sort={parseSort(chosenSort(search))}
      onSortChange={(sort) => set({ sort: formatSort(sort) })}
      loading={loading}
      error={error}
      onRetry={onRetry}
      caption={x('sx.caption')}
      initialColumnVisibility={{
        reserved: false,
        returned: false,
        away: false,
        lastSold: detailed,
        retailValuePoisha: false,
        share: !detailed,
      }}
      labels={{
        columns: st('stock.columns'),
        previous: st('stock.previous'),
        next: st('stock.next'),
        emptyTitle: x('sx.emptyTitle'),
        emptyDetail: x('sx.emptyDetail'),
        errorTitle: x('sx.errorTitle'),
        errorDetail: x('sx.errorDetail'),
        retry: st('stock.retry'),
        pageStatus: x('sx.pageStatus', { page: search.page, pages: whole ? 1 : pages }),
        sortAscending: st('stock.sortAscending'),
        sortDescending: st('stock.sortDescending'),
      }}
      toolbar={
        parents.length === 0 ? (
          <span />
        ) : (
          <>
            <Button size="sm" variant="ghost" onClick={() => setExpanded(new Set(parents))}>
              <ChevronsUpDown aria-hidden="true" />
              {x('sx.expandAll')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setExpanded(new Set())}>
              <ChevronsDownUp aria-hidden="true" />
              {x('sx.collapseAll')}
            </Button>
          </>
        )
      }
    />
  );
}

/** How far a name steps in; a deeper category stays at this step. */
const DEEPEST = 5;

/** A row's name: its place in the tree, its picture, and the way inside. */
function GroupName({
  row,
  name,
  tree,
  expanded,
  onToggle,
  onOpen,
}: {
  readonly row: StockGroupRow;
  readonly name: string;
  readonly tree: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** Null when there is nothing further in. */
  readonly onOpen: (() => void) | null;
}) {
  const x = useExploreT();
  if (row.key === TOTAL_KEY) return <span className="font-semibold">{name}</span>;
  const words = (
    <span className="min-w-0">
      {row.detail !== null && row.productId !== null ? (
        // A variant: its product's page is the next step.
        <Link
          to="/catalog/$productId"
          params={{ productId: row.productId }}
          className="block max-w-72 truncate rounded-sm font-medium text-foreground underline-offset-4 hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {name}
        </Link>
      ) : onOpen === null ? (
        <span className={cn(row.id === null || row.own ? 'text-muted-foreground' : 'font-medium')}>
          {name}
        </span>
      ) : (
        <NameButton onClick={onOpen} label={x('sx.look', { name })}>
          {name}
        </NameButton>
      )}
      {row.detail === null || row.productId === null ? null : (
        <span className="block max-w-72 truncate text-xs text-muted-foreground">{row.detail}</span>
      )}
    </span>
  );
  return (
    <span className="flex items-center gap-2">
      {Array.from({ length: Math.min(row.depth, DEEPEST) }, (_, level) => (
        <span key={level} aria-hidden="true" className="w-4 shrink-0" />
      ))}
      {!tree ? null : row.hasChildren ? (
        <Button
          size="icon-sm"
          variant="ghost"
          className="size-6"
          aria-expanded={expanded}
          aria-label={x(expanded ? 'sx.collapse' : 'sx.expand', { name })}
          onClick={onToggle}
        >
          {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
        </Button>
      ) : (
        <span aria-hidden="true" className="size-6 shrink-0" />
      )}
      {row.skuId === null ? null : <ProductImage skuId={row.skuId} alt={name} size="xs" />}
      {words}
    </span>
  );
}

/** A row's part of all the pieces: a bar to compare by, the percentage to read. */
function Share({ bps }: { readonly bps: number }) {
  const tenths = Math.round(bps / 10);
  return (
    <span className="flex items-center gap-2">
      <progress
        aria-hidden="true"
        value={bps}
        max={10_000}
        className="h-1.5 w-20 appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary"
      />
      <span className="w-12 text-right text-xs text-muted-foreground tabular-nums">
        {`${String(Math.trunc(tenths / 10))}.${String(tenths % 10)}%`}
      </span>
    </span>
  );
}

function DaysLeft({ figures }: { readonly figures: StockFigures }) {
  const { daysLeft, available } = figures;
  if (daysLeft === null || available <= 0) return <span className="text-muted-foreground">—</span>;
  return (
    <span className={cn(daysLeft <= SOON && 'font-medium text-destructive')}>
      {daysLeft > 999 ? '999+' : daysLeft}
    </span>
  );
}

/** A variant's stock in a word. */
function Standing({ figures }: { readonly figures: StockFigures }) {
  const x = useExploreT();
  if (figures.out > 0) return <StatusBadge tone="danger">{x('sx.state.out')}</StatusBadge>;
  if (figures.low > 0) return <StatusBadge tone="warning">{x('sx.state.low')}</StatusBadge>;
  return figures.inStock > 0 ? (
    <StatusBadge tone="success">{x('sx.state.in')}</StatusBadge>
  ) : (
    <span className="text-muted-foreground">—</span>
  );
}
