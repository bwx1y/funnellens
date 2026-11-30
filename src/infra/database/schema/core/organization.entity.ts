import {pgTable, text, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {relations} from "drizzle-orm";
import {TenantEntity} from "@db/schema/core/tenant.entity";

export const OrganizationEntity = pgTable("organizations", {
    id: uuid("id").defaultRandom().primaryKey(),
    name: varchar("name", {length: 200}).notNull(),
    billingEmail: varchar("billing_email", {length: 200}),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", {withTimezone: true}).defaultNow().notNull(),
});

export const OrganizationRelationship = relations(OrganizationEntity, ({many}) => ({
    tenants: many(TenantEntity),
}));
