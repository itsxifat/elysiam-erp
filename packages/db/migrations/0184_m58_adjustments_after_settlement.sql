-- A settled parcel's collection never changes (M58, ledger audit N3).
--
-- 0051 refuses a change to `collected_poisha` once a parcel is settled. A collection adjustment
-- (0180) is the other way what a courier owes for a parcel can move, so it is refused the same
-- way at the database, whatever path writes it: the review service already refuses a parcel that
-- a statement matched, and this is the alarm if anything else does.
create or replace function "courier"."refuse_adjustment_after_settlement"() returns trigger
language plpgsql as $$
begin
  if exists (
    select 1 from "courier"."consignments" c
    where c.org_id = new.org_id and c.id = new.consignment_id and c.settlement_id is not null
  ) then
    raise exception 'SETTLEMENT_ALREADY_POSTED: this parcel is already settled, so what the courier owes for it cannot change.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger "collection_adjustments_not_after_settlement"
before insert on "courier"."collection_adjustments"
for each row execute function "courier"."refuse_adjustment_after_settlement"();
