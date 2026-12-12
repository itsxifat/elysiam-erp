-- Tenant isolation and integrity for M59's take-backs and buyer credit (D-1054 to D-1057;
-- invariant 4).
--
-- The policy is `tenantTableSql()`'s, pasted verbatim as every tenant policy in this repo is
-- (D-048). The grants and the triggers are where the decisions are:
--
-- * `order_takebacks` change while open (the charge, the refund choice, the courier's answer)
--   and once when they close; a closed one never changes again. Never deleted.
-- * `order_takeback_lines` are written when the take-back opens and get their received count
--   once, at the receipt.
-- * `buyer_credit_entries` are append-only for every role, and each one moves its buyer's
--   balance in the same transaction: a deferred trigger holds the balance to the entries' sum.
-- * `buyer_refunds` are requested, then paid or cancelled, once.
-- * The return station's sessions learn take-backs, and §9's transition table its new row.

alter table "sales"."order_takebacks" enable row level security;
--> statement-breakpoint
alter table "sales"."order_takebacks" force row level security;
--> statement-breakpoint
drop policy if exists "order_takebacks_org_isolation" on "sales"."order_takebacks";
--> statement-breakpoint
create policy "order_takebacks_org_isolation" on "sales"."order_takebacks"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert, update on "sales"."order_takebacks" to "erp_app";
--> statement-breakpoint

alter table "sales"."order_takeback_lines" enable row level security;
--> statement-breakpoint
alter table "sales"."order_takeback_lines" force row level security;
--> statement-breakpoint
drop policy if exists "order_takeback_lines_org_isolation" on "sales"."order_takeback_lines";
--> statement-breakpoint
create policy "order_takeback_lines_org_isolation" on "sales"."order_takeback_lines"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert, update on "sales"."order_takeback_lines" to "erp_app";
--> statement-breakpoint

alter table "sales"."buyer_credit_balances" enable row level security;
--> statement-breakpoint
alter table "sales"."buyer_credit_balances" force row level security;
--> statement-breakpoint
drop policy if exists "buyer_credit_balances_org_isolation" on "sales"."buyer_credit_balances";
--> statement-breakpoint
create policy "buyer_credit_balances_org_isolation" on "sales"."buyer_credit_balances"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert, update on "sales"."buyer_credit_balances" to "erp_app";
--> statement-breakpoint

alter table "sales"."buyer_credit_entries" enable row level security;
--> statement-breakpoint
alter table "sales"."buyer_credit_entries" force row level security;
--> statement-breakpoint
drop policy if exists "buyer_credit_entries_org_isolation" on "sales"."buyer_credit_entries";
--> statement-breakpoint
create policy "buyer_credit_entries_org_isolation" on "sales"."buyer_credit_entries"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert on "sales"."buyer_credit_entries" to "erp_app";
--> statement-breakpoint

alter table "sales"."buyer_refunds" enable row level security;
--> statement-breakpoint
alter table "sales"."buyer_refunds" force row level security;
--> statement-breakpoint
drop policy if exists "buyer_refunds_org_isolation" on "sales"."buyer_refunds";
--> statement-breakpoint
create policy "buyer_refunds_org_isolation" on "sales"."buyer_refunds"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert, update on "sales"."buyer_refunds" to "erp_app";
--> statement-breakpoint

-- A take-back's identity never changes; once closed it never changes at all. While open, what
-- the receipt writes (its value, what is owed, its journal) is written only with `received`.
create or replace function "sales"."assert_order_takeback_change"() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CONFLICT: a take-back is never removed.'
      using errcode = 'check_violation';
  end if;
  if (new.id, new.org_id, new.order_id, new.customer_id, new.exchange_order_id, new.kind,
      new.opened_by, new.opened_at, new.created_at)
     is distinct from
     (old.id, old.org_id, old.order_id, old.customer_id, old.exchange_order_id, old.kind,
      old.opened_by, old.opened_at, old.created_at) then
    raise exception 'CONFLICT: a take-back''s order, buyer and kind are fixed.'
      using errcode = 'check_violation';
  end if;
  if old.status <> 'open' then
    raise exception 'CONFLICT: this take-back is already %.', old.status
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger "order_takebacks_closed_once"
before update or delete on "sales"."order_takebacks"
for each row execute function "sales"."assert_order_takeback_change"();
--> statement-breakpoint

-- A line's pieces are what the take-back opened with; the receipt counts them once, while the
-- take-back is still open.
create or replace function "sales"."assert_order_takeback_line_change"() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CONFLICT: a take-back''s pieces are never removed.'
      using errcode = 'check_violation';
  end if;
  if (new.org_id, new.takeback_id, new.order_line_id, new.sku_id, new.qty)
     is distinct from
     (old.org_id, old.takeback_id, old.order_line_id, old.sku_id, old.qty) then
    raise exception 'CONFLICT: a take-back''s pieces are fixed when it opens.'
      using errcode = 'check_violation';
  end if;
  if old.received_qty is not null then
    raise exception 'CONFLICT: these pieces were already received.'
      using errcode = 'check_violation';
  end if;
  if not exists (
    select 1 from sales.order_takebacks t
     where t.org_id = new.org_id and t.id = new.takeback_id and t.status = 'open'
  ) then
    raise exception 'CONFLICT: pieces are received only while their take-back is open.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger "order_takeback_lines_received_once"
before update or delete on "sales"."order_takeback_lines"
for each row execute function "sales"."assert_order_takeback_line_change"();
--> statement-breakpoint

-- Pieces are added only to an open take-back, and only of its own order.
create or replace function "sales"."assert_order_takeback_line_insert"() returns trigger
language plpgsql as $$
begin
  if not exists (
    select 1
      from sales.order_takebacks t
      join sales.order_lines l on l.org_id = t.org_id and l.order_id = t.order_id
     where t.org_id = new.org_id and t.id = new.takeback_id and t.status = 'open'
       and l.id = new.order_line_id and l.sku_id = new.sku_id
  ) then
    raise exception 'CONFLICT: a take-back''s pieces are lines of its own order, while it is open.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger "order_takeback_lines_own_order"
before insert on "sales"."order_takeback_lines"
for each row execute function "sales"."assert_order_takeback_line_insert"();
--> statement-breakpoint

-- Buyer credit entries are append-only for every role (the grant already says so for the app).
create or replace function "sales"."refuse_buyer_credit_entry_change"() returns trigger
language plpgsql as $$
begin
  raise exception 'CONFLICT: a buyer credit entry is never changed or removed.'
    using errcode = 'check_violation';
end;
$$;
--> statement-breakpoint
create trigger "buyer_credit_entries_append_only"
before update or delete on "sales"."buyer_credit_entries"
for each row execute function "sales"."refuse_buyer_credit_entry_change"();
--> statement-breakpoint

-- The balance is what the entries add up to, at every commit (D-1055): the service moves both
-- in one transaction, and this is the floor under anything that moves only one.
create or replace function "sales"."assert_buyer_credit_balanced"() returns trigger
language plpgsql as $$
declare
  entries bigint;
  balance bigint;
begin
  select coalesce(sum(e.amount_poisha), 0) into entries
    from sales.buyer_credit_entries e
   where e.org_id = new.org_id and e.customer_id = new.customer_id;
  select coalesce(max(b.balance_poisha), 0) into balance
    from sales.buyer_credit_balances b
   where b.org_id = new.org_id and b.customer_id = new.customer_id;
  if entries <> balance then
    raise exception 'BUYER_CREDIT_UNBALANCED: a buyer''s credit balance (%) is not what its entries add up to (%).',
      balance, entries
      using errcode = 'check_violation';
  end if;
  return null;
end;
$$;
--> statement-breakpoint
create constraint trigger "buyer_credit_entries_balanced"
after insert on "sales"."buyer_credit_entries"
deferrable initially deferred
for each row execute function "sales"."assert_buyer_credit_balanced"();
--> statement-breakpoint
create constraint trigger "buyer_credit_balances_balanced"
after insert or update of balance_poisha on "sales"."buyer_credit_balances"
deferrable initially deferred
for each row execute function "sales"."assert_buyer_credit_balanced"();
--> statement-breakpoint

-- A refund's buyer and amount are fixed; it is paid or cancelled once.
create or replace function "sales"."assert_buyer_refund_change"() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CONFLICT: a refund is never removed.'
      using errcode = 'check_violation';
  end if;
  if (new.id, new.org_id, new.customer_id, new.takeback_id, new.amount_poisha,
      new.requested_by, new.requested_at, new.created_at)
     is distinct from
     (old.id, old.org_id, old.customer_id, old.takeback_id, old.amount_poisha,
      old.requested_by, old.requested_at, old.created_at) then
    raise exception 'CONFLICT: a refund''s buyer and amount are fixed.'
      using errcode = 'check_violation';
  end if;
  if old.status <> 'requested' then
    raise exception 'CONFLICT: this refund is already %.', old.status
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger "buyer_refunds_closed_once"
before update or delete on "sales"."buyer_refunds"
for each row execute function "sales"."assert_buyer_refund_change"();
--> statement-breakpoint

-- 0166's session triggers, with M59's take-backs (D-1057). A take-back's inspection opens while
-- its take-back is open, on that take-back's own order, and completes only with it received;
-- the courier's return of the order's own parcel is as before.
create or replace function packing.assert_session_change() returns trigger
language plpgsql as $$
declare
  order_status text;
  takeback_status text;
begin
  if (new.id, new.org_id, new.order_id, new.order_no, new.video_required, new.started_by,
      new.started_at, new.created_at, new.kind, new.takeback_id)
     is distinct from
     (old.id, old.org_id, old.order_id, old.order_no, old.video_required, old.started_by,
      old.started_at, old.created_at, old.kind, old.takeback_id) then
    raise exception 'CONFLICT: a packing session''s order and opening are fixed.';
  end if;
  if old.status = 'completed' then
    raise exception 'CONFLICT: a completed packing session does not change.';
  end if;
  if new.status = 'completed' then
    if new.takeback_id is not null then
      select t.status into takeback_status
        from sales.order_takebacks t
       where t.org_id = new.org_id and t.id = new.takeback_id;
      if takeback_status is distinct from 'received' then
        raise exception 'CONFLICT: a take-back''s inspection completes only with it received.';
      end if;
      return new;
    end if;
    select o.status::text into order_status
      from sales.orders o
     where o.org_id = new.org_id and o.id = new.order_id;
    if new.kind = 'pack' and order_status is distinct from 'packed' then
      raise exception 'CONFLICT: a packing session completes only with its order packed.';
    end if;
    if new.kind = 'return' and order_status is distinct from 'returned' then
      raise exception 'CONFLICT: a return inspection completes only with its order returned.';
    end if;
  end if;
  return new;
end;
$$;
--> statement-breakpoint

create or replace function packing.assert_session_insert() returns trigger
language plpgsql as $$
declare
  order_status text;
begin
  if new.status <> 'open' then
    raise exception 'CONFLICT: a packing session opens before it completes.';
  end if;
  if new.takeback_id is not null then
    if not exists (
      select 1 from sales.order_takebacks t
       where t.org_id = new.org_id and t.id = new.takeback_id
         and t.order_id = new.order_id and t.status = 'open'
    ) then
      raise exception 'CONFLICT: a take-back is inspected while it is open, on its own order.';
    end if;
    return new;
  end if;
  select o.status::text into order_status
    from sales.orders o
   where o.org_id = new.org_id and o.id = new.order_id;
  if new.kind = 'pack' and order_status is distinct from 'confirmed' then
    raise exception 'CONFLICT: only a confirmed order is packed.';
  end if;
  if new.kind = 'return'
     and (order_status is null or order_status not in ('return_in_transit', 'partially_delivered')) then
    raise exception 'CONFLICT: only a parcel on its way back is received as a return.';
  end if;
  return new;
end;
$$;
--> statement-breakpoint

-- §9's transition table with M59's row (D-1054): every delivered piece given back by the buyer
-- makes a delivered order `returned`.
CREATE OR REPLACE FUNCTION "sales"."assert_order_transition"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  IF NOT (
       (OLD.status = 'pending'             AND NEW.status IN ('confirmed', 'cancelled'))
    OR (OLD.status = 'confirmed'           AND NEW.status IN ('on_hold', 'packed', 'cancelled', 'shipped'))
    OR (OLD.status = 'on_hold'             AND NEW.status = 'confirmed')
    OR (OLD.status = 'packed'              AND NEW.status IN ('cancelled', 'shipped'))
    OR (OLD.status = 'shipped'             AND NEW.status IN ('delivered', 'partially_delivered', 'return_in_transit'))
    OR (OLD.status = 'return_in_transit'   AND NEW.status IN ('returned', 'delivered', 'partially_delivered'))
    OR (OLD.status = 'partially_delivered' AND NEW.status IN ('returned', 'delivered', 'return_in_transit'))
    OR (OLD.status = 'delivered'           AND NEW.status IN ('exchange', 'partially_delivered', 'return_in_transit', 'returned'))
  ) THEN
    RAISE EXCEPTION
      'ORDER_TRANSITION_INVALID: order % cannot go from % to % (architecture §9)',
      OLD.order_no, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;
