-- D-1072: an exchange settled at the door. The buyer of an exchange may give back, beside the
-- original's old pieces, pieces of the exchange parcel itself, refused at the door and in the same
-- rider's bag. They are lines of the exchange's take-back too, so the return station opens the whole
-- bag as one return. 0187's rule, with the exchange order's lines allowed for an exchange.
create or replace function "sales"."assert_order_takeback_line_insert"() returns trigger
language plpgsql as $$
begin
  if not exists (
    select 1
      from sales.order_takebacks t
      join sales.order_lines l
        on l.org_id = t.org_id
       and (l.order_id = t.order_id
            or (t.kind = 'exchange' and l.order_id = t.exchange_order_id))
     where t.org_id = new.org_id and t.id = new.takeback_id and t.status = 'open'
       and l.id = new.order_line_id and l.sku_id = new.sku_id
  ) then
    raise exception 'CONFLICT: a take-back''s pieces are lines of its own order or its exchange order, while it is open.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
