-- Tenant isolation and integrity for M58's courier outcome reviews (D-1037 to D-1045; invariant 4).
--
-- The policy is `tenantTableSql()`'s, pasted verbatim as every tenant policy in this repo is
-- (D-048). The grants and the triggers are where the decisions are:
--
-- * `outcome_reviews` is updated while open (who holds it, its calls, the courier's word) and once
--   when it is done; a done review's outcome never changes again, only the two flags that say
--   the courier or the return station disagreed afterwards. Never deleted: a redo is a new row.
-- * `outcome_review_lines` are written with the review's outcome and never change.
-- * `outcome_review_offers` are answered once, as M41's and M42's offers (D-717, D-748).
-- * `outcome_review_calls` and `collection_adjustments` are append-only for every role.
-- * §9's order transition table learns M58's rows (D-1041), restated whole as 0041 did.

alter table "courier"."outcome_reviews" enable row level security;
--> statement-breakpoint
alter table "courier"."outcome_reviews" force row level security;
--> statement-breakpoint
drop policy if exists "outcome_reviews_org_isolation" on "courier"."outcome_reviews";
--> statement-breakpoint
create policy "outcome_reviews_org_isolation" on "courier"."outcome_reviews"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert, update on "courier"."outcome_reviews" to "erp_app";
--> statement-breakpoint

alter table "courier"."outcome_review_lines" enable row level security;
--> statement-breakpoint
alter table "courier"."outcome_review_lines" force row level security;
--> statement-breakpoint
drop policy if exists "outcome_review_lines_org_isolation" on "courier"."outcome_review_lines";
--> statement-breakpoint
create policy "outcome_review_lines_org_isolation" on "courier"."outcome_review_lines"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert on "courier"."outcome_review_lines" to "erp_app";
--> statement-breakpoint

alter table "courier"."outcome_review_offers" enable row level security;
--> statement-breakpoint
alter table "courier"."outcome_review_offers" force row level security;
--> statement-breakpoint
drop policy if exists "outcome_review_offers_org_isolation" on "courier"."outcome_review_offers";
--> statement-breakpoint
create policy "outcome_review_offers_org_isolation" on "courier"."outcome_review_offers"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert, update on "courier"."outcome_review_offers" to "erp_app";
--> statement-breakpoint

alter table "courier"."outcome_review_calls" enable row level security;
--> statement-breakpoint
alter table "courier"."outcome_review_calls" force row level security;
--> statement-breakpoint
drop policy if exists "outcome_review_calls_org_isolation" on "courier"."outcome_review_calls";
--> statement-breakpoint
create policy "outcome_review_calls_org_isolation" on "courier"."outcome_review_calls"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert on "courier"."outcome_review_calls" to "erp_app";
--> statement-breakpoint

alter table "courier"."collection_adjustments" enable row level security;
--> statement-breakpoint
alter table "courier"."collection_adjustments" force row level security;
--> statement-breakpoint
drop policy if exists "collection_adjustments_org_isolation" on "courier"."collection_adjustments";
--> statement-breakpoint
create policy "collection_adjustments_org_isolation" on "courier"."collection_adjustments"
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
--> statement-breakpoint
grant select, insert on "courier"."collection_adjustments" to "erp_app";
--> statement-breakpoint

-- Append-only, for every role including the owner the grants do not bind.
create or replace function "courier"."refuse_outcome_record_change"() returns trigger
language plpgsql as $$
begin
  raise exception 'CONFLICT: % is append-only (M58).', tg_table_name
    using errcode = 'check_violation';
end;
$$;
--> statement-breakpoint
create trigger "outcome_review_calls_append_only"
before update or delete on "courier"."outcome_review_calls"
for each row execute function "courier"."refuse_outcome_record_change"();
--> statement-breakpoint
create trigger "outcome_review_lines_append_only"
before update or delete on "courier"."outcome_review_lines"
for each row execute function "courier"."refuse_outcome_record_change"();
--> statement-breakpoint
create trigger "collection_adjustments_append_only"
before update or delete on "courier"."collection_adjustments"
for each row execute function "courier"."refuse_outcome_record_change"();
--> statement-breakpoint

-- A review's identity never changes; once done or withdrawn, its outcome is fixed and only the
-- two afterwards flags may be set.
create or replace function "courier"."assert_outcome_review_change"() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CONFLICT: an outcome review is never removed.'
      using errcode = 'check_violation';
  end if;
  if (new.id, new.org_id, new.order_id, new.consignment_id, new.revision, new.source,
      new.redo_of_review_id, new.opened_at, new.created_at)
     is distinct from
     (old.id, old.org_id, old.order_id, old.consignment_id, old.revision, old.source,
      old.redo_of_review_id, old.opened_at, old.created_at) then
    raise exception 'CONFLICT: an outcome review''s order, parcel and revision are fixed.'
      using errcode = 'check_violation';
  end if;
  if old.status <> 'open' then
    if (new.status, new.kind, new.outcome, new.delivery_paid_poisha, new.offer_discount_poisha,
        new.typed_discount_poisha, new.total_paid_poisha, new.discount_ids, new.return_reason,
        new.note, new.status_before, new.status_after, new.journal_id, new.done_by, new.done_at,
        new.assigned_to, new.assigned_at, new.call_attempts, new.courier_status,
        new.courier_raw_status, new.courier_collected_poisha, new.courier_reported_at)
       is distinct from
       (old.status, old.kind, old.outcome, old.delivery_paid_poisha, old.offer_discount_poisha,
        old.typed_discount_poisha, old.total_paid_poisha, old.discount_ids, old.return_reason,
        old.note, old.status_before, old.status_after, old.journal_id, old.done_by, old.done_at,
        old.assigned_to, old.assigned_at, old.call_attempts, old.courier_status,
        old.courier_raw_status, old.courier_collected_poisha, old.courier_reported_at) then
      raise exception 'CONFLICT: this outcome review is already %; redo it as a new review.', old.status
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger "outcome_reviews_settled_once"
before update or delete on "courier"."outcome_reviews"
for each row execute function "courier"."assert_outcome_review_change"();
--> statement-breakpoint

-- An offer is answered once, as M42's (0148).
create or replace function "courier"."assert_outcome_review_offer_change"() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CONFLICT: a review offer is never removed.'
      using errcode = 'check_violation';
  end if;
  if (new.id, new.org_id, new.review_id, new.user_id, new.offered_at, new.expires_at,
      new.created_at)
     is distinct from
     (old.id, old.org_id, old.review_id, old.user_id, old.offered_at, old.expires_at,
      old.created_at) then
    raise exception 'CONFLICT: a review offer''s person, review and deadline are fixed.'
      using errcode = 'check_violation';
  end if;
  if old.status <> 'offered' then
    raise exception 'CONFLICT: this offer was already answered.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger "outcome_review_offers_answered_once"
before update or delete on "courier"."outcome_review_offers"
for each row execute function "courier"."assert_outcome_review_offer_change"();
--> statement-breakpoint

-- §9's transition table with M58's rows (D-1041): an outcome review moves a booked order to where
-- the truth is. `shipped → return_in_transit` already stood; a paid return takes the same pair.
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
    OR (OLD.status = 'delivered'           AND NEW.status IN ('exchange', 'partially_delivered', 'return_in_transit'))
  ) THEN
    RAISE EXCEPTION
      'ORDER_TRANSITION_INVALID: order % cannot go from % to % (architecture §9)',
      OLD.order_no, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;
