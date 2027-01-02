import {
  Button,
  DataTable,
  DateTime,
  Money,
  Monogram,
  PermissionGate,
  SearchInput,
  buttonVariants,
  dataTableColumns,
  type DataTableColumn,
} from '@elysium/ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Download } from 'lucide-react';
import { useMemo } from 'react';

import { useAbility } from '../../auth/session.js';
import { useSchemaSearch } from '../orders/paths.js';
import {
  customersExportUrl,
  listCustomers,
  listCustomerSizes,
  type CustomerFilters,
  type CustomerRow,
} from './api.js';
import { CustomersHeader, customersPath, useTableLabels } from './customers-nav.js';
import { useCustomersT } from './messages.js';
import { CUSTOMER_PAGE_SIZE, customerSearchSchema, type CustomerSearch } from './routes.js';

/**
 * Every buyer the caller can reach, searchable by name or number (M16) and narrowed to those who
 * bought any of the chosen sizes (D-1079).
 *
 * `read Customer`, with the server's §6 scope: a sales agent sees the buyers of their own
 * orders and anybody nobody has ordered for yet. The file of what the filters leave is
 * `export BuyerExport`, so only a role that holds it is shown the download.
 */
export function CustomersPage() {
  const ability = useAbility();
  const t = useCustomersT();
  return (
    <PermissionGate
      allowed={ability.can('read', 'Customer')}
      explain={{ title: t('customers.deniedTitle'), detail: t('customers.deniedDetail') }}
    >
      <Customers />
    </PermissionGate>
  );
}

function Customers() {
  const t = useCustomersT();
  const mayExport = useAbility().can('export', 'BuyerExport');
  const [search, setSearch] = useSchemaSearch(customerSearchSchema);
  const filters: CustomerFilters = { q: search.q, sizes: search.sizes };

  const customers = useQuery({
    queryKey: ['customers', 'list', search],
    queryFn: () =>
      listCustomers(filters, CUSTOMER_PAGE_SIZE, (search.page - 1) * CUSTOMER_PAGE_SIZE),
  });

  function update(patch: Partial<CustomerSearch>) {
    const next: Record<string, unknown> = { ...search, ...patch, page: patch.page ?? 1 };
    if (next.q === undefined || next.q === '') delete next.q;
    if (next.sizes === undefined) delete next.sizes;
    setSearch(customerSearchSchema.parse(next));
  }

  const columns = useMemo<readonly DataTableColumn<CustomerRow>[]>(() => {
    const column = dataTableColumns<CustomerRow>();
    return column.columns([
      column.accessor('name', {
        header: t('customers.col.name'),
        cell: (cell) => (
          <Link
            to={customersPath(`/customers/${cell.row.original.id}`)}
            className="inline-flex items-center gap-2.5 font-medium underline-offset-4 hover:text-primary hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <Monogram name={cell.getValue()} size="sm" className="rounded-full" />
            {cell.getValue()}
          </Link>
        ),
      }),
      column.accessor('phone', {
        header: t('customers.col.phone'),
        cell: (cell) => (
          <span className="text-muted-foreground tabular-nums">{cell.getValue()}</span>
        ),
      }),
      column.accessor((row) => row.sizes, {
        id: 'sizes',
        header: t('customers.col.sizes'),
        cell: (cell) => {
          const sizes = cell.getValue();
          return sizes.length === 0
            ? '—'
            : sizes.map((size) => `${size.label} (${String(size.units)})`).join(', ');
        },
      }),
      column.accessor((row) => row.stats.orders, {
        id: 'orders',
        header: t('customers.col.orders'),
        meta: { numeric: true },
      }),
      column.accessor((row) => row.stats.delivered, {
        id: 'delivered',
        header: t('customers.col.delivered'),
        meta: { numeric: true },
      }),
      column.accessor((row) => row.stats.ltvPoisha, {
        id: 'ltv',
        header: t('customers.col.ltv'),
        meta: { numeric: true },
        cell: (cell) => <Money poisha={cell.getValue()} />,
      }),
      column.accessor((row) => row.stats.lastOrderAt, {
        id: 'last',
        header: t('customers.col.lastOrder'),
        cell: (cell) => {
          const value = cell.getValue();
          return value === null ? (
            '—'
          ) : (
            <DateTime value={value} dateOnly className="text-muted-foreground" />
          );
        },
      }),
    ]);
  }, [t]);

  const items = customers.data?.items ?? [];
  const total = customers.data?.total ?? null;
  const labels = useTableLabels(t('customers.emptyTitle'), t('customers.emptyDetail'), search.page);

  return (
    <div className="space-y-6">
      <CustomersHeader
        title={t('customers.title')}
        caption={t('customers.subtitle')}
        actions={
          <>
            <span
              className="text-sm text-muted-foreground tabular-nums"
              role="status"
              data-testid="customer-count"
            >
              {t('customers.lapsed.count')}: {total === null ? '—' : String(total)}
            </span>
            {mayExport
              ? (['csv', 'xlsx'] as const).map((format) => (
                  <a
                    key={format}
                    href={customersExportUrl(filters, format)}
                    title={t('customers.export.hint')}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  >
                    <Download aria-hidden="true" />
                    {t(
                      format === 'csv'
                        ? 'customers.lapsed.exportCsv'
                        : 'customers.lapsed.exportXlsx',
                    )}
                  </a>
                ))
              : null}
          </>
        }
      />
      <SizeFilter chosen={search.sizes ?? []} onChange={(sizes) => update({ sizes })} />
      <DataTable
        columns={columns}
        data={items}
        getRowId={(row) => row.id}
        page={{
          page: search.page,
          pageSize: CUSTOMER_PAGE_SIZE,
          total,
          hasNext: total !== null && search.page * CUSTOMER_PAGE_SIZE < total,
        }}
        onPageChange={(page) => update({ page })}
        sort={null}
        onSortChange={() => undefined}
        loading={customers.isPending}
        error={customers.error}
        onRetry={() => void customers.refetch()}
        caption={t('customers.title')}
        labels={labels}
        toolbar={
          <SearchInput
            aria-label={t('customers.search')}
            placeholder={t('customers.search')}
            defaultValue={search.q ?? ''}
            onChange={(event) => {
              const value = event.target.value.trim();
              // The server needs two characters; one would only flash an error.
              if (value.length === 1) return;
              update({ q: value === '' ? undefined : value });
            }}
          />
        }
      />
    </div>
  );
}

/** The brand's own sizes as toggles; any of those pressed matches. */
function SizeFilter({
  chosen,
  onChange,
}: {
  readonly chosen: readonly string[];
  readonly onChange: (sizes: string[] | undefined) => void;
}) {
  const t = useCustomersT();
  const sizes = useQuery({
    queryKey: ['customers', 'sizes'],
    queryFn: listCustomerSizes,
    staleTime: 300_000,
  });
  const offered = sizes.data?.items ?? [];
  if (offered.length === 0) return null;

  return (
    <div className="space-y-1.5">
      <div
        role="group"
        aria-label={t('customers.sizes')}
        className="flex flex-wrap items-center gap-1.5"
      >
        <span className="text-sm text-muted-foreground">{t('customers.sizes')}</span>
        {offered.map(({ code, label }) => {
          const on = chosen.includes(code);
          return (
            <Button
              key={code}
              size="sm"
              variant={on ? 'primary' : 'outline'}
              aria-pressed={on}
              onClick={() => {
                const next = on ? chosen.filter((other) => other !== code) : [...chosen, code];
                onChange(next.length === 0 ? undefined : next);
              }}
            >
              {label}
            </Button>
          );
        })}
        {chosen.length === 0 ? null : (
          <Button size="sm" variant="ghost" onClick={() => onChange(undefined)}>
            {t('customers.sizes.clear')}
          </Button>
        )}
      </div>
      {chosen.length === 0 ? null : (
        <p className="text-xs text-muted-foreground">{t('customers.sizes.help')}</p>
      )}
    </div>
  );
}
