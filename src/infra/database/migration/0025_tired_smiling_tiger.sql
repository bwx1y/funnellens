CREATE TYPE "public"."ai_attempt_status" AS ENUM('SUCCESS', 'FAILED', 'RECONCILE_REQUIRED');--> statement-breakpoint
CREATE TYPE "public"."daily_refresh_kind" AS ENUM('ADS_METRICS', 'LP_EVENTS');--> statement-breakpoint
CREATE TYPE "public"."plan_code" AS ENUM('STARTER', 'GROWTH', 'AGENCY', 'TRIAL');--> statement-breakpoint
CREATE TYPE "public"."quota_grant_source" AS ENUM('INCLUDED', 'TOPUP', 'ADDON', 'COMPENSATION', 'MIGRATION');--> statement-breakpoint
CREATE TYPE "public"."quota_resource" AS ENUM('AUDIENCE_UNIT', 'CREATIVE_SLOT');--> statement-breakpoint
CREATE TYPE "public"."reservation_state" AS ENUM('PENDING', 'DISPATCHED', 'SETTLED', 'RELEASED', 'RECONCILE_REQUIRED');--> statement-breakpoint
CREATE TYPE "public"."subscription_state" AS ENUM('TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'EXPIRED', 'CANCELED');--> statement-breakpoint
CREATE TYPE "public"."usage_ledger_type" AS ENUM('GRANT', 'RESERVE', 'CONSUME', 'RELEASE', 'REVOKE', 'EXPIRE');--> statement-breakpoint
CREATE TABLE "cost_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"workspace_id" uuid,
	"logical_job_id" varchar(255) NOT NULL,
	"attempt_no" integer DEFAULT 1 NOT NULL,
	"model_id" varchar(100) NOT NULL,
	"prompt_version" varchar(50) DEFAULT 'v1' NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"thinking_tokens" integer DEFAULT 0 NOT NULL,
	"status" "ai_attempt_status" NOT NULL,
	"cost_microusd" integer DEFAULT 0 NOT NULL,
	"provider_response_id" varchar(255),
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "creative_analysis_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"content_fingerprint" varchar(255) NOT NULL,
	"analysis_type" varchar(100) NOT NULL,
	"policy_version" varchar(50) NOT NULL,
	"creative_id" uuid,
	"result_ref" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "daily_refresh_state" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" "daily_refresh_kind" NOT NULL,
	"cycle_start_at" timestamp with time zone NOT NULL,
	"next_eligible_at" timestamp with time zone NOT NULL,
	"last_success_at" timestamp with time zone,
	"active_job_id" varchar(255),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_code" "plan_code" NOT NULL,
	"version" varchar(50) NOT NULL,
	"price_idr" integer NOT NULL,
	"entitlements" jsonb NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quota_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"resource" "quota_resource" NOT NULL,
	"grant_key" varchar(200) NOT NULL,
	"total" integer NOT NULL,
	"consumed" integer DEFAULT 0 NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	"revoked" integer DEFAULT 0 NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"subscription_id" uuid,
	"source" "quota_grant_source" NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quota_grants_grant_key_unique" UNIQUE("grant_key"),
	CONSTRAINT "quota_grants_positive_total" CHECK ("quota_grants"."total" >= 0),
	CONSTRAINT "quota_grants_positive_consumed" CHECK ("quota_grants"."consumed" >= 0),
	CONSTRAINT "quota_grants_positive_reserved" CHECK ("quota_grants"."reserved" >= 0),
	CONSTRAINT "quota_grants_positive_revoked" CHECK ("quota_grants"."revoked" >= 0),
	CONSTRAINT "quota_grants_capacity_bound" CHECK ("quota_grants"."consumed" + "quota_grants"."reserved" + "quota_grants"."revoked" <= "quota_grants"."total"),
	CONSTRAINT "quota_grants_valid_window" CHECK ("quota_grants"."expires_at" > "quota_grants"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "quota_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"resource" "quota_resource" NOT NULL,
	"logical_job_id" varchar(255) NOT NULL,
	"state" "reservation_state" DEFAULT 'PENDING' NOT NULL,
	"reserved_units" integer NOT NULL,
	"settled_units" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"dispatched_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quota_reservations_logical_job_id_unique" UNIQUE("logical_job_id")
);
--> statement-breakpoint
CREATE TABLE "reservation_allocations" (
	"reservation_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"reserved_qty" integer NOT NULL,
	"settled_qty" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "reservation_allocations_reservation_id_grant_id_pk" PRIMARY KEY("reservation_id","grant_id")
);
--> statement-breakpoint
CREATE TABLE "subscription_addons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"subscription_id" uuid,
	"sku" varchar(100) NOT NULL,
	"quantity" integer DEFAULT 1 NOT NULL,
	"active_from" timestamp with time zone NOT NULL,
	"active_to" timestamp with time zone NOT NULL,
	"verified_payment_ref" varchar(200) NOT NULL,
	"amount_idr" integer NOT NULL,
	"state" varchar(50) DEFAULT 'ACTIVE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_addons_verified_payment_ref_unique" UNIQUE("verified_payment_ref")
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"plan_version_id" uuid NOT NULL,
	"state" "subscription_state" DEFAULT 'TRIALING' NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"provider_ref" varchar(200),
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_key" varchar(255) NOT NULL,
	"organization_id" uuid NOT NULL,
	"workspace_id" uuid,
	"resource" "quota_resource" NOT NULL,
	"type" "usage_ledger_type" NOT NULL,
	"quantity" integer NOT NULL,
	"grant_id" uuid,
	"reservation_id" uuid,
	"actor" varchar(100) DEFAULT 'system' NOT NULL,
	"reason" text NOT NULL,
	"policy_version" varchar(50) DEFAULT 'v1' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_ledger_event_key_unique" UNIQUE("event_key")
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(200) NOT NULL,
	"billing_email" varchar(200),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
ALTER TABLE "cost_ledger" ADD CONSTRAINT "cost_ledger_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_ledger" ADD CONSTRAINT "cost_ledger_workspace_id_tenants_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "creative_analysis_versions" ADD CONSTRAINT "creative_analysis_versions_workspace_id_tenants_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_refresh_state" ADD CONSTRAINT "daily_refresh_state_workspace_id_tenants_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quota_grants" ADD CONSTRAINT "quota_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quota_reservations" ADD CONSTRAINT "quota_reservations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quota_reservations" ADD CONSTRAINT "quota_reservations_workspace_id_tenants_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservation_allocations" ADD CONSTRAINT "reservation_allocations_reservation_id_quota_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."quota_reservations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservation_allocations" ADD CONSTRAINT "reservation_allocations_grant_id_quota_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."quota_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_addons" ADD CONSTRAINT "subscription_addons_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_addons" ADD CONSTRAINT "subscription_addons_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_workspace_id_tenants_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "creative_version_fingerprint_idx" ON "creative_analysis_versions" USING btree ("workspace_id","content_fingerprint","analysis_type","policy_version");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_refresh_workspace_kind_idx" ON "daily_refresh_state" USING btree ("workspace_id","kind");--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;