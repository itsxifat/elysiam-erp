CREATE TABLE "sales"."buyer_credit_balances" (
	"org_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"balance_poisha" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "buyer_credit_balances_pkey" PRIMARY KEY("org_id","customer_id"),
	CONSTRAINT "buyer_credit_balances_amount" CHECK ("sales"."buyer_credit_balances"."balance_poisha" >= 0 and "sales"."buyer_credit_balances"."balance_poisha" <= 9000000000000000)
);
--> statement-breakpoint
CREATE TABLE "sales"."buyer_credit_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_poisha" bigint NOT NULL,
	"order_id" uuid,
	"takeback_id" uuid,
	"refund_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "buyer_credit_entries_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "buyer_credit_entries_kind" CHECK ("sales"."buyer_credit_entries"."kind" in ('return_credit', 'exchange_leftover', 'applied', 'released', 'refund_requested', 'refund_cancelled')),
	CONSTRAINT "buyer_credit_entries_sign" CHECK ("sales"."buyer_credit_entries"."amount_poisha" <> 0
          and ("sales"."buyer_credit_entries"."amount_poisha" > 0) = ("sales"."buyer_credit_entries"."kind" in ('return_credit', 'exchange_leftover', 'released', 'refund_cancelled'))
          and "sales"."buyer_credit_entries"."amount_poisha" between -9000000000000000 and 9000000000000000),
	CONSTRAINT "buyer_credit_entries_source" CHECK (case "sales"."buyer_credit_entries"."kind"
            when 'return_credit' then "sales"."buyer_credit_entries"."takeback_id" is not null
            when 'exchange_leftover' then "sales"."buyer_credit_entries"."order_id" is not null
            when 'applied' then "sales"."buyer_credit_entries"."order_id" is not null
            when 'released' then "sales"."buyer_credit_entries"."order_id" is not null
            else "sales"."buyer_credit_entries"."refund_id" is not null
          end)
);
--> statement-breakpoint
CREATE TABLE "sales"."buyer_refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"takeback_id" uuid,
	"amount_poisha" bigint NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"wallet_account_id" uuid,
	"journal_id" uuid,
	"refund_ref" text,
	"closed_by" text,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "buyer_refunds_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "buyer_refunds_amount" CHECK ("sales"."buyer_refunds"."amount_poisha" > 0 and "sales"."buyer_refunds"."amount_poisha" <= 9000000000000000),
	CONSTRAINT "buyer_refunds_status" CHECK ("sales"."buyer_refunds"."status" in ('requested', 'paid', 'cancelled')),
	CONSTRAINT "buyer_refunds_paid" CHECK (("sales"."buyer_refunds"."status" = 'paid')
          = ("sales"."buyer_refunds"."wallet_account_id" is not null and "sales"."buyer_refunds"."journal_id" is not null)),
	CONSTRAINT "buyer_refunds_closed" CHECK (("sales"."buyer_refunds"."status" = 'requested') = ("sales"."buyer_refunds"."closed_at" is null and "sales"."buyer_refunds"."closed_by" is null)),
	CONSTRAINT "buyer_refunds_ref_format" CHECK ("sales"."buyer_refunds"."refund_ref" is null or "sales"."buyer_refunds"."refund_ref" ~ '^[A-Z0-9]{6,30}$')
);
--> statement-breakpoint
CREATE TABLE "sales"."order_takeback_lines" (
	"org_id" uuid NOT NULL,
	"takeback_id" uuid NOT NULL,
	"order_line_id" uuid NOT NULL,
	"sku_id" uuid NOT NULL,
	"qty" integer NOT NULL,
	"received_qty" integer,
	CONSTRAINT "order_takeback_lines_pkey" PRIMARY KEY("takeback_id","order_line_id"),
	CONSTRAINT "order_takeback_lines_qty" CHECK ("sales"."order_takeback_lines"."qty" > 0),
	CONSTRAINT "order_takeback_lines_received" CHECK ("sales"."order_takeback_lines"."received_qty" is null or ("sales"."order_takeback_lines"."received_qty" >= 0 and "sales"."order_takeback_lines"."received_qty" <= "sales"."order_takeback_lines"."qty"))
);
--> statement-breakpoint
CREATE TABLE "sales"."order_takebacks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"exchange_order_id" uuid,
	"kind" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"how" text NOT NULL,
	"return_reason" text NOT NULL,
	"note" text,
	"charge_poisha" bigint NOT NULL,
	"refund_choice" text NOT NULL,
	"courier_request_state" text,
	"courier_request_ref" text,
	"courier_request_message" text,
	"pickup_consignment_no" text,
	"value_poisha" bigint,
	"owed_poisha" bigint,
	"journal_id" uuid,
	"opened_by" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" text,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_takebacks_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "order_takebacks_kind" CHECK ("sales"."order_takebacks"."kind" in ('customer_return', 'exchange')),
	CONSTRAINT "order_takebacks_status" CHECK ("sales"."order_takebacks"."status" in ('open', 'received', 'cancelled', 'called_off')),
	CONSTRAINT "order_takebacks_how" CHECK ("sales"."order_takebacks"."how" in ('courier_pickup', 'customer_sends', 'in_hand', 'exchange_parcel')),
	CONSTRAINT "order_takebacks_kind_how" CHECK (("sales"."order_takebacks"."kind" = 'exchange') = ("sales"."order_takebacks"."how" = 'exchange_parcel')
          and ("sales"."order_takebacks"."kind" = 'exchange') = ("sales"."order_takebacks"."exchange_order_id" is not null)),
	CONSTRAINT "order_takebacks_return_reason" CHECK ("sales"."order_takebacks"."return_reason" in ('customer_refused', 'customer_unreachable', 'wrong_address', 'changed_mind', 'size_issue', 'quality_issue', 'wrong_item', 'damaged_in_transit', 'late_delivery', 'price_dispute', 'other')),
	CONSTRAINT "order_takebacks_refund_choice" CHECK ("sales"."order_takebacks"."refund_choice" in ('refund', 'credit')),
	CONSTRAINT "order_takebacks_amounts" CHECK ("sales"."order_takebacks"."charge_poisha" >= 0 and "sales"."order_takebacks"."charge_poisha" <= 9000000000000000
          and ("sales"."order_takebacks"."value_poisha" is null or "sales"."order_takebacks"."value_poisha" >= 0)
          and ("sales"."order_takebacks"."owed_poisha" is null or "sales"."order_takebacks"."owed_poisha" >= 0)),
	CONSTRAINT "order_takebacks_received" CHECK (("sales"."order_takebacks"."status" = 'received')
          = ("sales"."order_takebacks"."value_poisha" is not null and "sales"."order_takebacks"."owed_poisha" is not null)),
	CONSTRAINT "order_takebacks_closed" CHECK (("sales"."order_takebacks"."status" = 'open') = ("sales"."order_takebacks"."closed_at" is null and "sales"."order_takebacks"."closed_by" is null)),
	CONSTRAINT "order_takebacks_courier_request_state" CHECK ("sales"."order_takebacks"."courier_request_state" is null
          or "sales"."order_takebacks"."courier_request_state" in ('queued', 'requested', 'refused', 'failed')),
	CONSTRAINT "order_takebacks_courier_request_only_pickup" CHECK ("sales"."order_takebacks"."courier_request_state" is null or "sales"."order_takebacks"."how" = 'courier_pickup'),
	CONSTRAINT "order_takebacks_text_lengths" CHECK (("sales"."order_takebacks"."note" is null or char_length("sales"."order_takebacks"."note") <= 500)
          and ("sales"."order_takebacks"."courier_request_ref" is null or char_length("sales"."order_takebacks"."courier_request_ref") <= 100)
          and ("sales"."order_takebacks"."courier_request_message" is null or char_length("sales"."order_takebacks"."courier_request_message") <= 500)
          and ("sales"."order_takebacks"."pickup_consignment_no" is null or char_length("sales"."order_takebacks"."pickup_consignment_no") <= 100))
);
--> statement-breakpoint
ALTER TABLE "packing"."sessions" DROP CONSTRAINT "packing_sessions_org_order_kind_key";--> statement-breakpoint
ALTER TABLE "sales"."order_returns" DROP CONSTRAINT "order_returns_kind";--> statement-breakpoint
ALTER TABLE "sales"."orders" ADD COLUMN "buyer_credit_poisha" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sales"."orders" ADD COLUMN "buyer_credit_spent_poisha" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "packing"."sessions" ADD COLUMN "takeback_id" uuid;--> statement-breakpoint
ALTER TABLE "sales"."buyer_credit_balances" ADD CONSTRAINT "buyer_credit_balances_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_credit_balances" ADD CONSTRAINT "buyer_credit_balances_org_id_customer_id_fk" FOREIGN KEY ("org_id","customer_id") REFERENCES "sales"."customers"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_credit_entries" ADD CONSTRAINT "buyer_credit_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_credit_entries" ADD CONSTRAINT "buyer_credit_entries_org_id_customer_id_fk" FOREIGN KEY ("org_id","customer_id") REFERENCES "sales"."customers"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_credit_entries" ADD CONSTRAINT "buyer_credit_entries_org_id_order_id_fk" FOREIGN KEY ("org_id","order_id") REFERENCES "sales"."orders"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_credit_entries" ADD CONSTRAINT "buyer_credit_entries_org_id_takeback_id_fk" FOREIGN KEY ("org_id","takeback_id") REFERENCES "sales"."order_takebacks"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_credit_entries" ADD CONSTRAINT "buyer_credit_entries_org_id_refund_id_fk" FOREIGN KEY ("org_id","refund_id") REFERENCES "sales"."buyer_refunds"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_refunds" ADD CONSTRAINT "buyer_refunds_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_refunds" ADD CONSTRAINT "buyer_refunds_org_id_customer_id_fk" FOREIGN KEY ("org_id","customer_id") REFERENCES "sales"."customers"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_refunds" ADD CONSTRAINT "buyer_refunds_org_id_takeback_id_fk" FOREIGN KEY ("org_id","takeback_id") REFERENCES "sales"."order_takebacks"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_refunds" ADD CONSTRAINT "buyer_refunds_org_id_wallet_account_id_fk" FOREIGN KEY ("org_id","wallet_account_id") REFERENCES "ledger"."accounts"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."buyer_refunds" ADD CONSTRAINT "buyer_refunds_org_id_journal_id_fk" FOREIGN KEY ("org_id","journal_id") REFERENCES "ledger"."journals"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takeback_lines" ADD CONSTRAINT "order_takeback_lines_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takeback_lines" ADD CONSTRAINT "order_takeback_lines_org_id_takeback_id_fk" FOREIGN KEY ("org_id","takeback_id") REFERENCES "sales"."order_takebacks"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takeback_lines" ADD CONSTRAINT "order_takeback_lines_org_id_order_line_id_fk" FOREIGN KEY ("org_id","order_line_id") REFERENCES "sales"."order_lines"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takeback_lines" ADD CONSTRAINT "order_takeback_lines_org_id_sku_id_fk" FOREIGN KEY ("org_id","sku_id") REFERENCES "catalog"."skus"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_org_id_order_id_fk" FOREIGN KEY ("org_id","order_id") REFERENCES "sales"."orders"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_org_id_customer_id_fk" FOREIGN KEY ("org_id","customer_id") REFERENCES "sales"."customers"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_org_id_exchange_order_id_fk" FOREIGN KEY ("org_id","exchange_order_id") REFERENCES "sales"."orders"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales"."order_takebacks" ADD CONSTRAINT "order_takebacks_org_id_journal_id_fk" FOREIGN KEY ("org_id","journal_id") REFERENCES "ledger"."journals"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "buyer_credit_balances_org_idx" ON "sales"."buyer_credit_balances" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "buyer_credit_entries_org_idx" ON "sales"."buyer_credit_entries" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "buyer_credit_entries_org_customer_idx" ON "sales"."buyer_credit_entries" USING btree ("org_id","customer_id","created_at");--> statement-breakpoint
CREATE INDEX "buyer_credit_entries_org_order_idx" ON "sales"."buyer_credit_entries" USING btree ("org_id","order_id") WHERE "sales"."buyer_credit_entries"."order_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "buyer_credit_entries_takeback_once_idx" ON "sales"."buyer_credit_entries" USING btree ("org_id","takeback_id","kind") WHERE "sales"."buyer_credit_entries"."takeback_id" is not null;--> statement-breakpoint
CREATE INDEX "buyer_refunds_org_idx" ON "sales"."buyer_refunds" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "buyer_refunds_org_status_idx" ON "sales"."buyer_refunds" USING btree ("org_id","status","requested_at");--> statement-breakpoint
CREATE INDEX "buyer_refunds_org_customer_idx" ON "sales"."buyer_refunds" USING btree ("org_id","customer_id");--> statement-breakpoint
CREATE INDEX "order_takeback_lines_org_idx" ON "sales"."order_takeback_lines" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "order_takeback_lines_org_line_idx" ON "sales"."order_takeback_lines" USING btree ("org_id","order_line_id");--> statement-breakpoint
CREATE INDEX "order_takebacks_org_idx" ON "sales"."order_takebacks" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "order_takebacks_org_order_idx" ON "sales"."order_takebacks" USING btree ("org_id","order_id");--> statement-breakpoint
CREATE INDEX "order_takebacks_org_status_idx" ON "sales"."order_takebacks" USING btree ("org_id","status","opened_at");--> statement-breakpoint
CREATE INDEX "order_takebacks_org_customer_idx" ON "sales"."order_takebacks" USING btree ("org_id","customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_takebacks_one_open_idx" ON "sales"."order_takebacks" USING btree ("org_id","order_id") WHERE "sales"."order_takebacks"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "order_takebacks_exchange_order_idx" ON "sales"."order_takebacks" USING btree ("org_id","exchange_order_id") WHERE "sales"."order_takebacks"."exchange_order_id" is not null;--> statement-breakpoint
ALTER TABLE "packing"."sessions" ADD CONSTRAINT "packing_sessions_org_id_takeback_id_fk" FOREIGN KEY ("org_id","takeback_id") REFERENCES "sales"."order_takebacks"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "packing_sessions_takeback_idx" ON "packing"."sessions" USING btree ("org_id","takeback_id") WHERE "packing"."sessions"."takeback_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "packing_sessions_org_order_kind_idx" ON "packing"."sessions" USING btree ("org_id","order_id","kind") WHERE "packing"."sessions"."takeback_id" is null;--> statement-breakpoint
ALTER TABLE "sales"."order_returns" ADD CONSTRAINT "order_returns_kind" CHECK ("sales"."order_returns"."kind" in ('return', 'exchange', 'customer_return'));--> statement-breakpoint
ALTER TABLE "sales"."orders" ADD CONSTRAINT "orders_buyer_credit" CHECK ("sales"."orders"."buyer_credit_spent_poisha" >= 0
          and "sales"."orders"."buyer_credit_spent_poisha" <= "sales"."orders"."buyer_credit_poisha"
          and "sales"."orders"."buyer_credit_poisha" <= "sales"."orders"."advance_paid_poisha");--> statement-breakpoint
ALTER TABLE "packing"."sessions" ADD CONSTRAINT "packing_sessions_takeback_is_return" CHECK ("packing"."sessions"."takeback_id" is null or "packing"."sessions"."kind" = 'return');