CREATE TABLE "courier"."collection_adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"consignment_id" uuid NOT NULL,
	"review_id" uuid,
	"amount_poisha" bigint NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_adjustments_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "collection_adjustments_amount" CHECK ("courier"."collection_adjustments"."amount_poisha" <> 0)
);
--> statement-breakpoint
CREATE TABLE "courier"."outcome_review_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"call_back_at" timestamp with time zone,
	"note" text,
	"called_by" text NOT NULL,
	"called_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outcome_review_calls_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "outcome_review_calls_outcome" CHECK ("courier"."outcome_review_calls"."outcome" in ('reached', 'no_answer', 'busy', 'wrong_number', 'call_back')),
	CONSTRAINT "outcome_review_calls_call_back" CHECK (("courier"."outcome_review_calls"."outcome" = 'call_back') = ("courier"."outcome_review_calls"."call_back_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "courier"."outcome_review_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"sku_id" uuid NOT NULL,
	"kept_qty" integer NOT NULL,
	"price_source" text NOT NULL,
	"unit_price_poisha" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outcome_review_lines_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "outcome_review_lines_kept" CHECK ("courier"."outcome_review_lines"."kept_qty" >= 0),
	CONSTRAINT "outcome_review_lines_price" CHECK ("courier"."outcome_review_lines"."unit_price_poisha" >= 0),
	CONSTRAINT "outcome_review_lines_source" CHECK ("courier"."outcome_review_lines"."price_source" in ('order', 'regular', 'flash', 'typed'))
);
--> statement-breakpoint
CREATE TABLE "courier"."outcome_review_offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"status" text DEFAULT 'offered' NOT NULL,
	"offered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outcome_review_offers_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "outcome_review_offers_status" CHECK ("courier"."outcome_review_offers"."status" in ('offered', 'accepted', 'declined', 'expired', 'withdrawn')),
	CONSTRAINT "outcome_review_offers_answered" CHECK (("courier"."outcome_review_offers"."status" = 'offered') = ("courier"."outcome_review_offers"."responded_at" is null)),
	CONSTRAINT "outcome_review_offers_expiry" CHECK ("courier"."outcome_review_offers"."expires_at" > "courier"."outcome_review_offers"."offered_at")
);
--> statement-breakpoint
CREATE TABLE "courier"."outcome_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"consignment_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"source" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"redo_of_review_id" uuid,
	"courier_status" text NOT NULL,
	"courier_raw_status" text NOT NULL,
	"courier_collected_poisha" bigint,
	"courier_reported_at" timestamp with time zone NOT NULL,
	"courier_changed_at" timestamp with time zone,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"urgent_at" timestamp with time zone,
	"assigned_to" text,
	"assigned_at" timestamp with time zone,
	"call_attempts" integer DEFAULT 0 NOT NULL,
	"last_call_outcome" text,
	"last_call_at" timestamp with time zone,
	"call_back_at" timestamp with time zone,
	"outcome" text,
	"delivery_paid_poisha" bigint,
	"offer_discount_poisha" bigint,
	"typed_discount_poisha" bigint,
	"total_paid_poisha" bigint,
	"discount_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"return_reason" text,
	"note" text,
	"status_before" text,
	"status_after" text,
	"journal_id" uuid,
	"done_by" text,
	"done_at" timestamp with time zone,
	"contradicted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outcome_reviews_org_id_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "outcome_reviews_kind" CHECK ("courier"."outcome_reviews"."kind" in ('partial', 'return')),
	CONSTRAINT "outcome_reviews_status" CHECK ("courier"."outcome_reviews"."status" in ('open', 'done', 'withdrawn')),
	CONSTRAINT "outcome_reviews_source" CHECK ("courier"."outcome_reviews"."source" in ('courier', 'backfill', 'redo')),
	CONSTRAINT "outcome_reviews_revision" CHECK ("courier"."outcome_reviews"."revision" >= 1),
	CONSTRAINT "outcome_reviews_outcome" CHECK ("courier"."outcome_reviews"."outcome" is null or "courier"."outcome_reviews"."outcome" in ('took_all', 'took_some', 'paid_return', 'returned')),
	CONSTRAINT "outcome_reviews_done_shape" CHECK (("courier"."outcome_reviews"."status" = 'done') = ("courier"."outcome_reviews"."outcome" is not null and "courier"."outcome_reviews"."done_at" is not null and "courier"."outcome_reviews"."done_by" is not null and "courier"."outcome_reviews"."total_paid_poisha" is not null and "courier"."outcome_reviews"."delivery_paid_poisha" is not null)),
	CONSTRAINT "outcome_reviews_amounts" CHECK (coalesce("courier"."outcome_reviews"."delivery_paid_poisha", 0) >= 0 and coalesce("courier"."outcome_reviews"."total_paid_poisha", 0) >= 0
          and coalesce("courier"."outcome_reviews"."offer_discount_poisha", 0) >= 0 and coalesce("courier"."outcome_reviews"."typed_discount_poisha", 0) >= 0
          and coalesce("courier"."outcome_reviews"."courier_collected_poisha", 0) >= 0),
	CONSTRAINT "outcome_reviews_call_outcome" CHECK ("courier"."outcome_reviews"."last_call_outcome" is null or "courier"."outcome_reviews"."last_call_outcome" in ('reached', 'no_answer', 'busy', 'wrong_number', 'call_back')),
	CONSTRAINT "outcome_reviews_assigned_shape" CHECK (("courier"."outcome_reviews"."assigned_to" is null) = ("courier"."outcome_reviews"."assigned_at" is null))
);
--> statement-breakpoint
ALTER TABLE "sales"."orders" ADD COLUMN "return_charge_paid_poisha" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sales"."workflow_settings" ADD COLUMN "reviews_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "sales"."workflow_settings" ADD COLUMN "reviews_auto_assign" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "sales"."workflow_settings" ADD COLUMN "review_due_hours" integer DEFAULT 24 NOT NULL;--> statement-breakpoint
ALTER TABLE "courier"."collection_adjustments" ADD CONSTRAINT "collection_adjustments_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."collection_adjustments" ADD CONSTRAINT "collection_adjustments_org_id_consignment_id_fk" FOREIGN KEY ("org_id","consignment_id") REFERENCES "courier"."consignments"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."collection_adjustments" ADD CONSTRAINT "collection_adjustments_org_id_review_id_fk" FOREIGN KEY ("org_id","review_id") REFERENCES "courier"."outcome_reviews"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_calls" ADD CONSTRAINT "outcome_review_calls_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_calls" ADD CONSTRAINT "outcome_review_calls_called_by_users_id_fk" FOREIGN KEY ("called_by") REFERENCES "iam"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_calls" ADD CONSTRAINT "outcome_review_calls_org_id_review_id_fk" FOREIGN KEY ("org_id","review_id") REFERENCES "courier"."outcome_reviews"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_lines" ADD CONSTRAINT "outcome_review_lines_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_lines" ADD CONSTRAINT "outcome_review_lines_org_id_review_id_fk" FOREIGN KEY ("org_id","review_id") REFERENCES "courier"."outcome_reviews"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_offers" ADD CONSTRAINT "outcome_review_offers_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_offers" ADD CONSTRAINT "outcome_review_offers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "iam"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_review_offers" ADD CONSTRAINT "outcome_review_offers_org_id_review_id_fk" FOREIGN KEY ("org_id","review_id") REFERENCES "courier"."outcome_reviews"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_reviews" ADD CONSTRAINT "outcome_reviews_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "org"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_reviews" ADD CONSTRAINT "outcome_reviews_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "iam"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_reviews" ADD CONSTRAINT "outcome_reviews_done_by_users_id_fk" FOREIGN KEY ("done_by") REFERENCES "iam"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_reviews" ADD CONSTRAINT "outcome_reviews_org_id_order_id_fk" FOREIGN KEY ("org_id","order_id") REFERENCES "sales"."orders"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_reviews" ADD CONSTRAINT "outcome_reviews_org_id_consignment_id_fk" FOREIGN KEY ("org_id","consignment_id") REFERENCES "courier"."consignments"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_reviews" ADD CONSTRAINT "outcome_reviews_org_id_redo_of_fk" FOREIGN KEY ("org_id","redo_of_review_id") REFERENCES "courier"."outcome_reviews"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier"."outcome_reviews" ADD CONSTRAINT "outcome_reviews_org_id_journal_id_fk" FOREIGN KEY ("org_id","journal_id") REFERENCES "ledger"."journals"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "collection_adjustments_org_idx" ON "courier"."collection_adjustments" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "collection_adjustments_org_consignment_idx" ON "courier"."collection_adjustments" USING btree ("org_id","consignment_id");--> statement-breakpoint
CREATE INDEX "outcome_review_calls_org_idx" ON "courier"."outcome_review_calls" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "outcome_review_calls_org_review_idx" ON "courier"."outcome_review_calls" USING btree ("org_id","review_id","called_at");--> statement-breakpoint
CREATE INDEX "outcome_review_calls_org_called_idx" ON "courier"."outcome_review_calls" USING btree ("org_id","called_by","called_at");--> statement-breakpoint
CREATE INDEX "outcome_review_lines_org_idx" ON "courier"."outcome_review_lines" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_review_lines_review_sku_idx" ON "courier"."outcome_review_lines" USING btree ("org_id","review_id","sku_id");--> statement-breakpoint
CREATE INDEX "outcome_review_offers_org_idx" ON "courier"."outcome_review_offers" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "outcome_review_offers_org_review_idx" ON "courier"."outcome_review_offers" USING btree ("org_id","review_id");--> statement-breakpoint
CREATE INDEX "outcome_review_offers_org_user_idx" ON "courier"."outcome_review_offers" USING btree ("org_id","user_id","offered_at");--> statement-breakpoint
CREATE INDEX "outcome_review_offers_org_offered_idx" ON "courier"."outcome_review_offers" USING btree ("org_id","offered_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_review_offers_live_review_idx" ON "courier"."outcome_review_offers" USING btree ("org_id","review_id") WHERE "courier"."outcome_review_offers"."status" = 'offered';--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_review_offers_live_user_idx" ON "courier"."outcome_review_offers" USING btree ("org_id","user_id") WHERE "courier"."outcome_review_offers"."status" = 'offered';--> statement-breakpoint
CREATE INDEX "outcome_reviews_org_idx" ON "courier"."outcome_reviews" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "outcome_reviews_org_order_idx" ON "courier"."outcome_reviews" USING btree ("org_id","order_id");--> statement-breakpoint
CREATE INDEX "outcome_reviews_org_status_due_idx" ON "courier"."outcome_reviews" USING btree ("org_id","status","due_at");--> statement-breakpoint
CREATE INDEX "outcome_reviews_org_assigned_idx" ON "courier"."outcome_reviews" USING btree ("org_id","assigned_to","status");--> statement-breakpoint
CREATE INDEX "outcome_reviews_org_done_idx" ON "courier"."outcome_reviews" USING btree ("org_id","done_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_reviews_open_order_idx" ON "courier"."outcome_reviews" USING btree ("org_id","order_id") WHERE "courier"."outcome_reviews"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "outcome_reviews_order_revision_idx" ON "courier"."outcome_reviews" USING btree ("org_id","order_id","revision");--> statement-breakpoint
ALTER TABLE "sales"."workflow_settings" ADD CONSTRAINT "workflow_settings_review_due_hours" CHECK ("sales"."workflow_settings"."review_due_hours" between 1 and 168);