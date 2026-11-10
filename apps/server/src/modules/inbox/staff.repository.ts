import type { Tx } from '@elysium/db';
import { sql } from 'drizzle-orm';

/**
 * The inbox's half of staff activity (M57, D-982): messages each person sent, conversations,
 * notes, how fast they answered, the customers' waits a rule may call too long, and one
 * person's inbox timeline. Only gathering; `detectMistakes` decides.
 *
 * A **wait** is a customer's message whose previous message in the conversation was ours (or
 * none): the start of a stretch of the customer talking. It ends at the first message a person
 * sent after it (`sent_by` set; an automatic message answers nobody). A failed send is no answer.
 */

export interface Period {
  readonly from: Date;
  readonly to: Date;
}

const iso = (date: Date) => date.toISOString();

export interface SentRow extends Record<string, unknown> {
  readonly user_id: string;
  readonly messages: number;
  readonly conversations: number;
}

export async function sentCounts(tx: Tx, orgId: string, period: Period): Promise<SentRow[]> {
  const rows = await tx.execute<SentRow>(sql`
    select m.sent_by as user_id, count(*)::int as messages,
           count(distinct m.conversation_id)::int as conversations
    from inbox.messages m
    where m.org_id = ${orgId}
      and m.direction = 'outbound' and m.sent_by is not null and m.status <> 'failed'
      and m.occurred_at >= ${iso(period.from)}::timestamptz
      and m.occurred_at < ${iso(period.to)}::timestamptz
    group by 1
  `);
  return [...rows];
}

export interface NoteRow extends Record<string, unknown> {
  readonly user_id: string;
  readonly notes: number;
}

export async function noteCounts(tx: Tx, orgId: string, period: Period): Promise<NoteRow[]> {
  const rows = await tx.execute<NoteRow>(sql`
    select n.author_user_id as user_id, count(*)::int as notes
    from inbox.notes n
    where n.org_id = ${orgId}
      and n.created_at >= ${iso(period.from)}::timestamptz
      and n.created_at < ${iso(period.to)}::timestamptz
    group by 1
  `);
  return [...rows];
}

/** The waits that start in the period, with their first reply (a shared fragment). */
function waits(orgId: string, period: Period) {
  return sql`
    select i.id as message_id, i.conversation_id, i.occurred_at as inbound_at,
           c.assigned_to as holder, c.assigned_at as held_since,
           r.occurred_at as replied_at, r.sent_by as replied_by
    from inbox.messages i
    join inbox.conversations c on c.org_id = i.org_id and c.id = i.conversation_id
    left join lateral (
      select o.occurred_at, o.sent_by from inbox.messages o
      where o.org_id = i.org_id and o.conversation_id = i.conversation_id
        and o.direction = 'outbound' and o.sent_by is not null and o.status <> 'failed'
        and o.occurred_at > i.occurred_at
      order by o.occurred_at, o.id
      limit 1
    ) r on true
    where i.org_id = ${orgId}
      and i.direction = 'inbound'
      and i.occurred_at >= ${iso(period.from)}::timestamptz
      and i.occurred_at < ${iso(period.to)}::timestamptz
      and coalesce((
        select p.direction from inbox.messages p
        where p.org_id = i.org_id and p.conversation_id = i.conversation_id
          and (p.occurred_at, p.id) < (i.occurred_at, i.id)
        order by p.occurred_at desc, p.id desc
        limit 1
      ), 'outbound') = 'outbound'
  `;
}

export interface ReplyRow extends Record<string, unknown> {
  readonly user_id: string;
  readonly replies: number;
  readonly median_seconds: number | null;
}

/** Waits each person ended, and the median of them (nearest rank: `percentile_disc`). */
export async function replyCounts(tx: Tx, orgId: string, period: Period): Promise<ReplyRow[]> {
  const rows = await tx.execute<ReplyRow>(sql`
    select w.replied_by as user_id, count(*)::int as replies,
           percentile_disc(0.5) within group (
             order by floor(extract(epoch from (w.replied_at - w.inbound_at)))::int
           ) as median_seconds
    from (${waits(orgId, period)}) w
    where w.replied_by is not null
    group by 1
  `);
  return [...rows];
}

export interface WaitRow extends Record<string, unknown> {
  readonly message_id: string;
  readonly conversation_id: string;
  readonly inbound_at: Date | string;
  readonly holder: string | null;
  readonly held_since: Date | string | null;
  readonly replied_at: Date | string | null;
  readonly replied_by: string | null;
}

/**
 * Waits longer than `minutes` on the clock, or not answered yet: the only ones a rule could call
 * too long (working-hours time is never more than clock time, so none is lost).
 */
export async function longWaits(
  tx: Tx,
  orgId: string,
  period: Period,
  minutes: number,
): Promise<WaitRow[]> {
  const rows = await tx.execute<WaitRow>(sql`
    select * from (${waits(orgId, period)}) w
    where w.replied_at is null
       or w.replied_at - w.inbound_at > make_interval(mins => ${minutes})
  `);
  return [...rows];
}

export interface ExpiredOfferRow extends Record<string, unknown> {
  readonly offer_id: string;
  readonly conversation_id: string;
  readonly user_id: string;
  readonly expired_at: Date | string;
}

export async function expiredOffers(
  tx: Tx,
  orgId: string,
  period: Period,
): Promise<ExpiredOfferRow[]> {
  const rows = await tx.execute<ExpiredOfferRow>(sql`
    select f.id as offer_id, f.conversation_id, f.user_id,
           coalesce(f.responded_at, f.expires_at) as expired_at
    from inbox.conversation_offers f
    where f.org_id = ${orgId}
      and f.status = 'expired'
      and f.offered_at >= ${iso(period.from)}::timestamptz
      and f.offered_at < ${iso(period.to)}::timestamptz
  `);
  return [...rows];
}

export interface TimelineRow extends Record<string, unknown> {
  readonly id: string;
  readonly kind: string;
  readonly at: Date | string;
  readonly conversation_id: string | null;
}

/** One person's inbox: messages they sent, notes they wrote, offers they answered or let lapse. */
export async function timeline(
  tx: Tx,
  orgId: string,
  userId: string,
  period: Period,
  limit: number,
): Promise<TimelineRow[]> {
  const from = iso(period.from);
  const to = iso(period.to);
  const rows = await tx.execute<TimelineRow>(sql`
    select * from (
      select m.id::text as id, 'inbox.message_sent' as kind, m.occurred_at as at,
             m.conversation_id
      from inbox.messages m
      where m.org_id = ${orgId} and m.sent_by = ${userId} and m.direction = 'outbound'
        and m.status <> 'failed'
        and m.occurred_at >= ${from}::timestamptz and m.occurred_at < ${to}::timestamptz
      union all
      select n.id::text, 'inbox.note', n.created_at, null
      from inbox.notes n
      where n.org_id = ${orgId} and n.author_user_id = ${userId}
        and n.created_at >= ${from}::timestamptz and n.created_at < ${to}::timestamptz
      union all
      select f.id::text, 'inbox.offer_' || f.status, coalesce(f.responded_at, f.expires_at),
             f.conversation_id
      from inbox.conversation_offers f
      where f.org_id = ${orgId} and f.user_id = ${userId}
        and f.status in ('accepted', 'declined', 'expired')
        and f.offered_at >= ${from}::timestamptz and f.offered_at < ${to}::timestamptz
    ) t
    order by at desc, id
    limit ${limit}
  `);
  return [...rows];
}
