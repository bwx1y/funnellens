import {integer, pgTable, text, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {TenantEntity} from "@db/schema/core/tenant.entity";
import {quotaResourceEnum, usageLedgerTypeEnum} from "@db/schema/enums";

export const UsageLedgerEntity = pgTable("usage_ledger", {
    id: uuid("id").defaultRandom().primaryKey(),
    eventKey: varchar("event_key", {length: 255}).unique().notNull(),
    organizationId: uuid("organization_id").references(() => OrganizationEntity.id, {onDelete: "cascade"}).notNull(),
    workspaceId: uuid("workspace_id").references(() => TenantEntity.id, {onDelete: "cascade"}),
    resource: quotaResourceEnum("resource").notNull(),
    type: usageLedgerTypeEnum("type").notNull(),
    quantity: integer("quantity").notNull(),
    grantId: uuid("grant_id"),
    reservationId: uuid("reservation_id"),
    actor: varchar("actor", {length: 100}).default("system").notNull(),
    reason: text("reason").notNull(),
    policyVersion: varchar("policy_version", {length: 50}).default("v1").notNull(),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
});
