import {integer, pgTable, text, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {TenantEntity} from "@db/schema/core/tenant.entity";
import {aiAttemptStatusEnum} from "@db/schema/enums";

export const CostLedgerEntity = pgTable("cost_ledger", {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => OrganizationEntity.id, {onDelete: "cascade"}).notNull(),
    workspaceId: uuid("workspace_id").references(() => TenantEntity.id, {onDelete: "cascade"}),
    logicalJobId: varchar("logical_job_id", {length: 255}).notNull(),
    attemptNo: integer("attempt_no").default(1).notNull(),
    modelId: varchar("model_id", {length: 100}).notNull(),
    promptVersion: varchar("prompt_version", {length: 50}).default("v1").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    thinkingTokens: integer("thinking_tokens").default(0).notNull(),
    status: aiAttemptStatusEnum("status").notNull(),
    costMicroUsd: integer("cost_microusd").default(0).notNull(),
    providerResponseId: varchar("provider_response_id", {length: 255}),
    latencyMs: integer("latency_ms").default(0).notNull(),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
});
