import {jsonb, pgTable, timestamp, uniqueIndex, uuid, varchar} from "drizzle-orm/pg-core";
import {TenantEntity} from "@db/schema/core/tenant.entity";

export const CreativeVersionEntity = pgTable("creative_analysis_versions", {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").references(() => TenantEntity.id, {onDelete: "cascade"}).notNull(),
    contentFingerprint: varchar("content_fingerprint", {length: 255}).notNull(),
    analysisType: varchar("analysis_type", {length: 100}).notNull(),
    policyVersion: varchar("policy_version", {length: 50}).notNull(),
    creativeId: uuid("creative_id"),
    resultRef: jsonb("result_ref").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
}, (table) => [
    uniqueIndex("creative_version_fingerprint_idx").on(
        table.workspaceId,
        table.contentFingerprint,
        table.analysisType,
        table.policyVersion
    ),
]);
