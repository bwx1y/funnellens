import {check, integer, jsonb, pgTable, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {sql} from "drizzle-orm";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {quotaGrantSourceEnum, quotaResourceEnum} from "@db/schema/enums";

export const QuotaGrantEntity = pgTable("quota_grants", {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => OrganizationEntity.id, {onDelete: "cascade"}).notNull(),
    resource: quotaResourceEnum("resource").notNull(),
    grantKey: varchar("grant_key", {length: 200}).unique().notNull(),
    total: integer("total").notNull(),
    consumed: integer("consumed").default(0).notNull(),
    reserved: integer("reserved").default(0).notNull(),
    revoked: integer("revoked").default(0).notNull(),
    startsAt: timestamp("starts_at", {withTimezone: true}).notNull(),
    expiresAt: timestamp("expires_at", {withTimezone: true}).notNull(),
    subscriptionId: uuid("subscription_id"),
    source: quotaGrantSourceEnum("source").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
}, (table) => [
    check("quota_grants_positive_total", sql`${table.total} >= 0`),
    check("quota_grants_positive_consumed", sql`${table.consumed} >= 0`),
    check("quota_grants_positive_reserved", sql`${table.reserved} >= 0`),
    check("quota_grants_positive_revoked", sql`${table.revoked} >= 0`),
    check("quota_grants_capacity_bound", sql`${table.consumed} + ${table.reserved} + ${table.revoked} <= ${table.total}`),
    check("quota_grants_valid_window", sql`${table.expiresAt} > ${table.startsAt}`),
]);
