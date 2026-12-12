ALTER TABLE "sales"."order_takebacks" ADD COLUMN "swapped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD COLUMN "swap_journal_id" uuid;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD COLUMN "credit_poisha" bigint;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD COLUMN "leftover_poisha" bigint;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_org_id_swap_journal_id_fk" FOREIGN KEY ("org_id","swap_journal_id") REFERENCES "ledger"."journals"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_swap" CHECK (("sales"."order_takebacks"."kind" = 'exchange') = ("sales"."order_takebacks"."credit_poisha" is not null)
          and ("sales"."order_takebacks"."swapped_at" is null or "sales"."order_takebacks"."kind" = 'exchange')
          and ("sales"."order_takebacks"."swap_journal_id" is null or "sales"."order_takebacks"."swapped_at" is not null)
          and ("sales"."order_takebacks"."leftover_poisha" is null or "sales"."order_takebacks"."swapped_at" is not null)
          and ("sales"."order_takebacks"."credit_poisha" is null or "sales"."order_takebacks"."credit_poisha" between 0 and 9000000000000000)
          and ("sales"."order_takebacks"."leftover_poisha" is null
               or ("sales"."order_takebacks"."leftover_poisha" >= 0 and "sales"."order_takebacks"."leftover_poisha" <= "sales"."order_takebacks"."credit_poisha")));--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_exchange_states" CHECK (("sales"."order_takebacks"."status" <> 'called_off' or ("sales"."order_takebacks"."kind" = 'exchange' and "sales"."order_takebacks"."swapped_at" is null))
          and ("sales"."order_takebacks"."kind" <> 'exchange' or "sales"."order_takebacks"."status" <> 'received' or "sales"."order_takebacks"."swapped_at" is not null)
          and ("sales"."order_takebacks"."kind" <> 'exchange' or "sales"."order_takebacks"."charge_poisha" = 0));--> statement-breakpoint

-- Part B (D-1056): 0187's rule, with the exchange's swap. A take-back's identity never changes (an
-- exchange's credit is part of it: its new order was priced with it), and once closed it never
-- changes at all. The swap is written once (its time and journal), and what the exchange parcel's
-- delivery left of the credit once after it.
create or replace function "sales"."assert_order_takeback_change"() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'CONFLICT: a take-back is never removed.'
      using errcode = 'check_violation';
  end if;
  if (new.id, new.org_id, new.order_id, new.customer_id, new.exchange_order_id, new.kind,
      new.credit_poisha, new.opened_by, new.opened_at, new.created_at)
     is distinct from
     (old.id, old.org_id, old.order_id, old.customer_id, old.exchange_order_id, old.kind,
      old.credit_poisha, old.opened_by, old.opened_at, old.created_at) then
    raise exception 'CONFLICT: a take-back''s order, buyer, kind and credit are fixed.'
      using errcode = 'check_violation';
  end if;
  if old.status <> 'open' then
    raise exception 'CONFLICT: this take-back is already %.', old.status
      using errcode = 'check_violation';
  end if;
  if old.swapped_at is not null
     and (new.swapped_at, new.swap_journal_id) is distinct from (old.swapped_at, old.swap_journal_id) then
    raise exception 'CONFLICT: this exchange was already swapped.'
      using errcode = 'check_violation';
  end if;
  if old.leftover_poisha is not null and new.leftover_poisha is distinct from old.leftover_poisha then
    raise exception 'CONFLICT: this exchange''s leftover credit is already on the buyer''s balance.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
