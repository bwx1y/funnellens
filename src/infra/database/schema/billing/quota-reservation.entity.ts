import {integer, jsonb, pgTable, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {TenantEntity} from "@db/schema/core/tenant.entity";
import {quotaResourceEnum, reservationStateEnum} from "@db/schema/enums";

export const QuotaReservationEntity = pgTable("quota_reservations", {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => OrganizationEntity.id, {onDelete: "cascade"}).notNull(),
    workspaceId: uuid("workspace_id").references(() => TenantEntity.id, {onDelete: "cascade"}).notNull(),
    resource: quotaResourceEnum("resource").notNull(),
    logicalJobId: varchar("logical_job_id", {length: 255}).unique().notNull(),
    state: reservationStateEnum("state").default("PENDING").notNull(),
    reservedUnits: integer("reserved_units").notNull(),
    settledUnits: integer("settled_units").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {withTimezone: true}).notNull(),
    dispatchedAt: timestamp("dispatched_at", {withTimezone: true}),
    settledAt: timestamp("settled_at", {withTimezone: true}),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
});
