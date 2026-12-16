ALTER TABLE "packing"."sessions" DROP CONSTRAINT "packing_sessions_status";--> statement-breakpoint
ALTER TABLE "packing"."sessions" ADD CONSTRAINT "packing_sessions_cancelled_takeback" CHECK ("packing"."sessions"."status" <> 'cancelled' or "packing"."sessions"."takeback_id" is not null);--> statement-breakpoint
ALTER TABLE "packing"."sessions" ADD CONSTRAINT "packing_sessions_status" CHECK ("packing"."sessions"."status" in ('open', 'completed', 'cancelled'));--> statement-breakpoint

-- Part B (D-1071): 0187's rule, with the cancelled inspection. A customer return's inspection that
-- was not finished (every piece back and the bag closed) is cancelled with the return: `open` to
-- `cancelled`, only once its take-back is cancelled, and it never changes after. The scans and the
-- recordings already refuse a session that is not open (0130, 0166).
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
  if old.status = 'cancelled' then
    raise exception 'CONFLICT: a cancelled return inspection does not change.';
  end if;
  if new.status = 'cancelled' then
    if new.completed_at is not null or new.completed_by is not null then
      raise exception 'CONFLICT: a cancelled return inspection was never completed.';
    end if;
    select t.status into takeback_status
      from sales.order_takebacks t
     where t.org_id = new.org_id and t.id = new.takeback_id;
    if takeback_status is distinct from 'cancelled' then
      raise exception 'CONFLICT: a return inspection is cancelled only with its return cancelled.';
    end if;
    return new;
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

-- Part C (D-1071, ledger audit W1): 0187's insert rule, with the take-back read under a share lock.
-- A station opening a return while its agent cancels it waits for the cancel and then sees it
-- cancelled, instead of opening an inspection on a cancelled return that would stay open for good.
create or replace function packing.assert_session_insert() returns trigger
language plpgsql as $$
declare
  order_status text;
begin
  if new.status <> 'open' then
    raise exception 'CONFLICT: a packing session opens before it completes.';
  end if;
  if new.takeback_id is not null then
    perform 1 from sales.order_takebacks t
     where t.org_id = new.org_id and t.id = new.takeback_id
       and t.order_id = new.order_id and t.status = 'open'
       for share;
    if not found then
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
