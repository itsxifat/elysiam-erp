import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { canReadCost, isPartnerOnly } from '@elysium/contracts';
import { withOrg } from '@elysium/db';
import {
  addDays,
  businessDate,
  exploreStock,
  type StockFigures,
  type StockGroupRow,
} from '@elysium/domain';
import { sql } from 'drizzle-orm';

import { scopeWhere } from '../../platform/auth/scope.js';
import type { ActiveContext } from '../../platform/http/context.js';
import { CATALOG_API, type CatalogApi } from '../catalog/catalog.api.js';
import { mapStockErrors } from './inventory.errors.js';
import * as repo from './inventory.repository.js';
import type { StockExploreQuery } from './stock-explore.schemas.js';

/** "Last sold" looks back this far: a variant that sold longer ago reads as not in a year. */
const LAST_SOLD_DAYS = 365;

/**
 * The detailed stock view (D-1076): the variants from the catalog, what each location holds and
 * sold of them, grouped by the domain (`exploreStock`). Nothing is kept: every answer is read
 * from the levels and the movements as they are.
 *
 * `stockValuePoisha` is always written and stripped by `serializeFor` for a role without `read
 * Cost`, as on the stock page. The order of the rows would still give it away, so for such a role
 * a sort by it is ignored.
 *
 * For the brand's staff alone. A reseller holds `read Stock` to see what they can sell, but this
 * view carries the brand's own selling price and pace, which are not theirs to see (§13).
 */
@Injectable()
export class StockExploreService {
  constructor(@Inject(CATALOG_API) private readonly catalog: CatalogApi) {}

  async explore(context: ActiveContext, request: object, query: StockExploreQuery) {
    if (isPartnerOnly(context)) {
      throw new ForbiddenException('The detailed stock view is for the brand’s own staff.');
    }
    const scope = scopeWhere(request, { branchId: sql`l.branch_id` });
    const mayReadCost = canReadCost(context.roles, context.isSuperAdmin);
    const today = businessDate(new Date());
    return mapStockErrors(() =>
      withOrg({ orgId: context.orgId, userId: context.userId }, async (tx) => {
        const catalog = await this.catalog.stockCatalog(tx, context.orgId, {
          q: query.q,
          categoryId: query.categoryId,
          productId: query.productId,
          valueId: query.valueId,
        });
        const narrowed = [query.q, query.categoryId, query.productId, query.valueId].some(
          (filter) => filter !== undefined,
        );
        const locations = await repo.listLocations(tx, context.orgId, {
          scope,
          includeInactive: true,
        });
        const places = await repo.stockPlaces(tx, context.orgId, {
          scope,
          locationId: query.locationId,
          skuIds: narrowed ? catalog.variants.map((variant) => variant.skuId) : undefined,
          soldSince: addDays(today, 1 - query.days),
          lookBackTo: addDays(today, 1 - Math.max(LAST_SOLD_DAYS, query.days)),
        });
        const branch = catalog.branch === null ? null : new Set(catalog.branch);
        const by = query.by ?? { kind: 'category' };
        const answer = exploreStock({
          variants: catalog.variants,
          places: places.map((row) => ({
            skuId: row.sku_id,
            locationId: row.location_id,
            sellable: row.sellable,
            onHand: row.on_hand,
            reserved: row.reserved,
            reorderLevel: row.reorder_level,
            wacPoisha: BigInt(row.wac_poisha),
            sold: row.sold,
            returned: row.returned,
            lastSoldOn: row.last_sold_on,
          })),
          locations: locations.map((row) => ({ id: row.id, label: row.name, detail: row.code })),
          categories: catalog.categories.filter((row) => branch === null || branch.has(row.id)),
          attributeValues: new Map(
            catalog.attributes.map((attribute) => [attribute.id, attribute.values]),
          ),
          by,
          across: query.across ?? null,
          state: query.state ?? null,
          heldOnly: query.locationId !== undefined,
          days: query.days,
          sort:
            query.sort === undefined || (query.sort.by === 'stockValuePoisha' && !mayReadCost)
              ? null
              : query.sort,
          page: query.page,
          pageSize: query.pageSize,
        });
        return {
          total: figures(answer.total),
          totalCells: answer.totalCells,
          columns: answer.columns,
          rows: answer.rows.map(view),
          rowsTotal: answer.rowsTotal,
          days: query.days,
          page: query.page,
          pageSize: query.pageSize,
          /** What the view can be grouped and narrowed by, so the page asks nothing else. */
          filters: {
            categories: catalog.categories,
            attributes: catalog.attributes,
            locations: locations.map((row) => ({
              id: row.id,
              code: row.code,
              name: row.name,
              kind: row.kind,
              isActive: row.is_active,
            })),
            productName:
              query.productId === undefined ? null : (catalog.variants[0]?.productName ?? null),
          },
        };
      }),
    );
  }
}

function figures(from: StockFigures) {
  return {
    ...from,
    stockValuePoisha: String(from.stockValuePoisha),
    retailValuePoisha: String(from.retailValuePoisha),
  };
}

function view(row: StockGroupRow) {
  return { ...row, figures: figures(row.figures) };
}
