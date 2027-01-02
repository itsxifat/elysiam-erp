import { randomUUID } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { withOrg, type Tx } from '@elysium/db';
import { businessDate } from '@elysium/domain';
import { favourites } from '@elysium/domain/crm';
import { sql } from 'drizzle-orm';

import { AuditService } from '../../platform/audit/audit.service.js';
import { scopeHasNoRowDimension, scopeOf, scopeWhere } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { CATALOG_API, type CatalogApi } from '../catalog/catalog.api.js';
import { EXPORT_ROW_LIMIT } from './buyers.service.js';
import * as repo from './customer-list.repository.js';
import { toCustomerView, type CustomerView } from './customers.service.js';
import {
  CSV_CONTENT_TYPE,
  takaCell,
  toCsv,
  toXlsx,
  XLSX_CONTENT_TYPE,
  type TabularCell,
  type TabularColumn,
} from './export/tabular.js';
import { mapOrderErrors, OrdersError } from './orders.errors.js';
import type { CustomerExportQuery, CustomerQuery } from './orders.schemas.js';
import { NOTIFY_PORT, type NotifyPort } from './ports/notify.port.js';

/**
 * The Customers list: search, the sizes people bought, and the file a campaign is built from
 * (M16, D-1079).
 *
 * The page is `read Customer`, as it always was. The file is `export BuyerExport`, audited and
 * capped like the buyer list's (D-148), and leaves out numbers that asked for no more offers,
 * for the reason the re-engagement list does (D-208): once downloaded, nothing else can.
 */

export interface SizeBought {
  readonly label: string;
  readonly units: number;
}

/** Everything of the customer but the email: that is read one customer at a time (D-893). */
export interface CustomerListItem extends Omit<CustomerView, 'email'> {
  /** Sizes of the pieces they bought and kept, most bought first. */
  readonly sizes: readonly SizeBought[];
}

const EXPORT_COLUMNS: readonly TabularColumn[] = [
  { header: 'Name', kind: 'text' },
  { header: 'Phone', kind: 'phone' },
  { header: 'Sizes bought', kind: 'text' },
  { header: 'Orders', kind: 'number' },
  { header: 'Delivered orders', kind: 'number' },
  { header: 'Lifetime value (Tk)', kind: 'text' },
  { header: 'Last order (Asia/Dhaka)', kind: 'date' },
];

function exportCells(item: CustomerListItem): TabularCell[] {
  return [
    item.name,
    item.phone,
    // `XL (3), L (1)`: pieces, not orders.
    item.sizes.map((size) => `${size.label} (${String(size.units)})`).join(', '),
    item.stats.orders,
    item.stats.delivered,
    takaCell(item.stats.ltvPoisha),
    item.stats.lastOrderAt === null ? null : businessDate(new Date(item.stats.lastOrderAt)),
  ];
}

@Injectable()
export class CustomerListService {
  constructor(
    private readonly audit: AuditService,
    @Inject(CATALOG_API) private readonly catalog: CatalogApi,
    @Inject(NOTIFY_PORT) private readonly notify: NotifyPort,
  ) {}

  /**
   * §6 gives sales `read Customer` at `own` scope: "customers of own orders".
   *
   * A customer row has no `created_by` of its own that means anything useful — the agent who
   * first took their call is not who owns the relationship — so the scope is applied through the
   * orders the caller owns. That is why the filter is an EXISTS over `sales.orders` rather than a
   * column on `sales.customers`: the scope is a fact about the orders, and mapping it onto a
   * customer column would have made "own" either meaningless or wrong.
   *
   * As in `CustomersService.assertVisible`: a caller whose cell is `org` must still see a buyer
   * who has not ordered yet.
   */
  private reach(request: object): repo.CustomerListReach {
    const orderScope = scopeWhere(request, {
      createdBy: sql`o.created_by`,
      assignedTo: sql`o.assigned_to`,
      branchId: sql`o.branch_id`,
    });
    const customers =
      scopeOf(request).kind === 'all'
        ? sql`true`
        : sql`(
            exists (
              select 1 from sales.orders o
              where o.org_id = c.org_id and o.customer_id = c.id and ${orderScope}
            )
            or not exists (
              select 1 from sales.orders o
              where o.org_id = c.org_id and o.customer_id = c.id
            )
          )`;
    return { customers, orders: orderScope };
  }

  /** The sizes the filter offers: every size the brand's variants carry. */
  async sizes(context: ActiveContext, request: object) {
    scopeHasNoRowDimension(request, 'The sizes a brand sells name no customer and no order.');
    return withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => ({
      items: await this.catalog.sizes(tx, context.orgId),
    }));
  }

  /**
   * A size matches over every piece the buyer received from the brand, whoever sold it, as the
   * profile's favourite sizes do (D-208); pieces on the way, only from orders the caller reaches.
   */
  async list(context: ActiveContext, request: object, query: CustomerQuery) {
    const reach = this.reach(request);
    return withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
      const filters = await this.filters(tx, context.orgId, query, []);
      const [rows, total] = await Promise.all([
        repo.customerRows(tx, context.orgId, filters, reach, {
          limit: query.limit,
          offset: query.offset,
        }),
        repo.customerCount(tx, context.orgId, filters, reach),
      ]);
      return {
        items: await this.withSizes(tx, context.orgId, rows.map(toCustomerView), reach),
        total,
      };
    });
  }

  /** Every match as a file. Refused above the cap, never truncated (D-148). */
  async export(
    context: ActiveContext,
    request: object,
    query: CustomerExportQuery,
  ): Promise<{ bytes: Buffer; filename: string; contentType: string; rows: number }> {
    const reach = this.reach(request);
    const items = await mapOrderErrors(async () =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const optedOut = await this.notify.optedOutPhones(tx, context.orgId);
        const filters = await this.filters(tx, context.orgId, query, optedOut);
        const total = await repo.customerCount(tx, context.orgId, filters, reach);
        if (total > EXPORT_ROW_LIMIT) {
          throw new OrdersError(
            'VALIDATION_FAILED',
            `That filter matches ${String(total)} customers; narrow it below ${String(EXPORT_ROW_LIMIT)} to export.`,
          );
        }
        const rows = await repo.customerRows(tx, context.orgId, filters, reach, null);
        await this.audit.record(tx, {
          orgId: context.orgId,
          actorUserId: context.userId,
          operation: 'create',
          action: 'customers.exported',
          entityType: 'buyer_export',
          entityId: randomUUID(),
          // The filters and the count, never the rows. What was searched for is often a name or
          // a number (invariant 10), so only that there was a search.
          after: {
            format: query.format,
            rows: rows.length,
            filters: { sizes: query.sizes ?? null, searched: query.q !== undefined },
          },
        });
        return this.withSizes(tx, context.orgId, rows.map(toCustomerView), reach);
      }),
    );

    // Built after the commit, for the reason `BuyersService.export` gives.
    const cells = items.map(exportCells);
    const bytes =
      query.format === 'xlsx'
        ? toXlsx('Customers', EXPORT_COLUMNS, cells)
        : toCsv(EXPORT_COLUMNS, cells);
    return {
      bytes,
      filename: `customers-${businessDate(new Date())}.${query.format}`,
      contentType: query.format === 'xlsx' ? XLSX_CONTENT_TYPE : CSV_CONTENT_TYPE,
      rows: items.length,
    };
  }

  private async filters(
    tx: Tx,
    orgId: string,
    query: Pick<CustomerQuery, 'q' | 'sizes'>,
    excludePhones: readonly string[],
  ): Promise<repo.CustomerListFilters> {
    return {
      q: query.q,
      sizeSkuIds:
        query.sizes === undefined ? null : await this.catalog.skuIdsBySizes(tx, orgId, query.sizes),
      excludePhones,
    };
  }

  private async withSizes(
    tx: Tx,
    orgId: string,
    customers: readonly CustomerView[],
    reach: repo.CustomerListReach,
  ): Promise<CustomerListItem[]> {
    const bought = await repo.piecesBoughtBySku(
      tx,
      orgId,
      customers.map((customer) => customer.id),
      reach,
    );
    const facets = await this.catalog.skuFacets(tx, orgId, [
      ...new Set(bought.map((row) => row.sku_id)),
    ]);
    const sizeOf = new Map(facets.map((facet) => [facet.skuId, facet.sizeLabel]));
    const byCustomer = new Map<string, { key: string | null; units: number }[]>();
    for (const row of bought) {
      const pieces = byCustomer.get(row.customer_id) ?? [];
      pieces.push({ key: sizeOf.get(row.sku_id) ?? null, units: row.units });
      byCustomer.set(row.customer_id, pieces);
    }
    return customers.map(({ email: _email, ...customer }) => ({
      ...customer,
      sizes: favourites(byCustomer.get(customer.id) ?? [], Number.MAX_SAFE_INTEGER).map(
        ({ key, units }) => ({ label: key, units }),
      ),
    }));
  }
}
