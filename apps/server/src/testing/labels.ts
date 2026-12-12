import { withGlobal, withSystem } from '@elysium/db';
import { sql } from 'drizzle-orm';

/**
 * Test-only: an order's labels printed, as "Ready for label" and a printer would leave them, so
 * the hub's order of work (D-928) lets a Pack through. Every lot at the order's current lot count
 * gets one printed label carrying a consignment number: the order's own when its parcel has one,
 * else a stand-in, because `assertLabelsPrinted` asks only that a label was printed with a number
 * (a "Not booked" label is not the order's label).
 *
 * Tests written before the order of work (347834ca, 2026-11-01) confirmed and shipped straight
 * away; this is what stands between their confirm and the Pack a person now does first. The
 * printing itself is the packing module's own tests' business (`labels.e2e.test.ts`).
 *
 * `userId` names who printed it; a test's own stand-in user is added to `iam.users` when missing
 * (the label desk and printer name their creator).
 */
export async function printLabelsForTest(input: {
  readonly orgId: string;
  readonly orderId: string;
  readonly userId: string;
}): Promise<void> {
  await withGlobal(async (tx) => {
    await tx.execute(sql`
      insert into iam.users (id, email, name, email_verified)
      values (${input.userId}, ${`${input.userId}@labels.example.invalid`}, 'Label desk', true)
      on conflict (id) do nothing
    `);
  });
  await withSystem(
    async (tx) => {
      const terminalId = await testLabelDesk(tx, input.orgId, input.userId);
      const printerId = await testLabelPrinter(tx, input.orgId, terminalId, input.userId);
      const [order] = await tx.execute<{
        order_no: string;
        consignment_no: string | null;
        lot_count: number | null;
      }>(sql`
        select o.order_no,
               (select c.consignment_no from courier.consignments c
                 where c.org_id = o.org_id and c.order_id = o.id and c.consignment_no is not null
                 order by c.created_at desc limit 1) as consignment_no,
               (select l.lot_count from packing.order_lots l
                 where l.org_id = o.org_id and l.order_id = o.id) as lot_count
          from sales.orders o
         where o.org_id = ${input.orgId} and o.id = ${input.orderId}
      `);
      if (order === undefined) throw new Error(`printLabelsForTest: no order ${input.orderId}`);
      const lotCount = order.lot_count ?? 1;
      const consignmentNo = order.consignment_no ?? `TEST-${order.order_no}`;
      for (let lot = 1; lot <= lotCount; lot += 1) {
        await tx.execute(sql`
          insert into packing.print_jobs
            (org_id, order_id, order_no, document, lot_no, lot_count, printer_id, terminal_id,
             source, requested_by, consignment_no, state, printed_at)
          values (${input.orgId}, ${input.orderId}, ${order.order_no}, 'label', ${lot},
                  ${lotCount}, ${printerId}, ${terminalId}, 'manual', ${input.userId},
                  ${consignmentNo}, 'printed', now())
        `);
      }
    },
    { orgId: input.orgId },
  );
}

type Tx = Parameters<Parameters<typeof withSystem>[0]>[0];

const DESK_NAME = 'Test label desk';

async function testLabelDesk(tx: Tx, orgId: string, userId: string): Promise<string> {
  const [found] = await tx.execute<{ id: string }>(sql`
    select id from packing.terminals where org_id = ${orgId} and name = ${DESK_NAME}
  `);
  if (found !== undefined) return found.id;
  const [made] = await tx.execute<{ id: string }>(sql`
    insert into packing.terminals (org_id, kind, name, created_by, updated_by)
    values (${orgId}, 'label', ${DESK_NAME}, ${userId}, ${userId})
    on conflict do nothing
    returning id
  `);
  if (made !== undefined) return made.id;
  const [raced] = await tx.execute<{ id: string }>(sql`
    select id from packing.terminals where org_id = ${orgId} and name = ${DESK_NAME}
  `);
  if (raced === undefined) throw new Error('printLabelsForTest: no label desk');
  return raced.id;
}

async function testLabelPrinter(
  tx: Tx,
  orgId: string,
  terminalId: string,
  userId: string,
): Promise<string> {
  const [found] = await tx.execute<{ id: string }>(sql`
    select id from packing.printers where org_id = ${orgId} and terminal_id = ${terminalId}
    order by created_at limit 1
  `);
  if (found !== undefined) return found.id;
  const [made] = await tx.execute<{ id: string }>(sql`
    insert into packing.printers
      (org_id, terminal_id, name, connection, language, medium, width_um, height_um,
       documents, created_by, updated_by)
    values (${orgId}, ${terminalId}, 'Test label printer', 'browser', 'pdf', '4x6',
            101600, 152400, array['label']::text[], ${userId}, ${userId})
    returning id
  `);
  if (made === undefined) throw new Error('printLabelsForTest: no printer');
  return made.id;
}
