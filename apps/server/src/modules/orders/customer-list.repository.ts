import type { Tx } from '@elysium/db';
import { ON_THE_WAY_STATUSES } from '@elysium/domain/crm';
import { sql, type SQL } from 'drizzle-orm';

import { CUSTOMER_COLUMNS, type CustomerRow } from './orders.repository.js';

/**
 * The Customers list, its count and its file (M16; the size filter and the export, D-1079).
 *
 * One definition of "a customer who matches" for all three, as in `buyers.repository.ts`: three
 * queries would be three chances for the number on the screen to disagree with the file.
 */

export interface CustomerListFilters {
  /** Part of a name, or of any number the person uses now (M48, D-877). */
  readonly q?: string | undefined;
  /** SKUs of the chosen sizes: only customers who bought one. Null when no size is chosen. */
  readonly sizeSkuIds: readonly string[] | null;
  /** Numbers left out: those that opted out, for the file. */
  readonly excludePhones: readonly string[];
}

/** The caller's §6 reach, decided by the service. */
export interface CustomerListReach {
  /** Over the customer `c`. */
  readonly customers: SQL;
  /** Over an order `o`: `true` for a caller who reaches the whole brand. */
  readonly orders: SQL;
}

/**
 * Pieces of line `l` of order `o` its buyer bought: see `ON_THE_WAY_STATUSES`.
 *
 * What was delivered counts for every reader, as in the profile's favourite sizes. What is still
 * on the way counts only from an order within the caller's reach: a sales agent is not told here
 * what a colleague is selling this customer.
 */
function piecesBought(reach: CustomerListReach): SQL {
  return sql`(case
    when o.status = 'cancelled' then 0
    when o.status::text = any (${sql.param([...ON_THE_WAY_STATUSES])}::text[])
      then case when ${reach.orders} then l.qty else 0 end
    else l.delivered_qty
  end)`;
}

function matchingSql(orgId: string, filters: CustomerListFilters, reach: CustomerListReach): SQL {
  const like = `%${filters.q ?? ''}%`;
  return sql`
    from sales.customers c
    where c.org_id = ${orgId}
      -- M48 (D-884): a merged record is reached through the one it joined.
      and c.merged_into_customer_id is null
      and ${
        filters.q === undefined
          ? sql`true`
          : sql`(c.name ilike ${like} or exists (
              select 1 from sales.customer_phones p
              where p.org_id = c.org_id and p.customer_id = c.id and p.retired_at is null
                and p.phone_e164 ilike ${like}))`
      }
      and ${
        filters.sizeSkuIds === null
          ? sql`true`
          : sql`c.id in (
              select o.customer_id
              from sales.order_lines l
              join sales.orders o on o.org_id = l.org_id and o.id = l.order_id
              where l.org_id = ${orgId}
                and l.sku_id in (select unnest(${sql.param([...filters.sizeSkuIds])}::uuid[]))
                and ${piecesBought(reach)} > 0)`
      }
      and c.phone_e164 <> all (${sql.param([...filters.excludePhones])}::text[])
      and ${reach.customers}`;
}

/** The page, or with `page` null every match (the file). Latest order first. */
export async function customerRows(
  tx: Tx,
  orgId: string,
  filters: CustomerListFilters,
  reach: CustomerListReach,
  page: { readonly limit: number; readonly offset: number } | null,
): Promise<CustomerRow[]> {
  const rows = await tx.execute<CustomerRow>(sql`
    select ${CUSTOMER_COLUMNS}
    ${matchingSql(orgId, filters, reach)}
    order by c.last_order_at desc nulls last, c.created_at desc, c.id
    ${page === null ? sql`` : sql`limit ${page.limit} offset ${page.offset}`}
  `);
  return [...rows];
}

export async function customerCount(
  tx: Tx,
  orgId: string,
  filters: CustomerListFilters,
  reach: CustomerListReach,
): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n ${matchingSql(orgId, filters, reach)}
  `);
  return rows[0]?.n ?? 0;
}

/** Pieces each of these customers bought, per SKU, as far as the caller may know. */
export async function piecesBoughtBySku(
  tx: Tx,
  orgId: string,
  customerIds: readonly string[],
  reach: CustomerListReach,
): Promise<{ customer_id: string; sku_id: string; units: number }[]> {
  if (customerIds.length === 0) return [];
  const rows = await tx.execute<{ customer_id: string; sku_id: string; units: number }>(sql`
    select o.customer_id, l.sku_id, sum(${piecesBought(reach)})::int as units
    from sales.orders o
    join sales.order_lines l on l.org_id = o.org_id and l.order_id = o.id
    where o.org_id = ${orgId}
      and o.customer_id in (select unnest(${sql.param([...customerIds])}::uuid[]))
    group by o.customer_id, l.sku_id
    having sum(${piecesBought(reach)}) > 0
  `);
  return [...rows];
}
