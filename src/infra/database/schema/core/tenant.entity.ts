import {pgTable, text, uuid, varchar} from "drizzle-orm/pg-core";
import {relations} from "drizzle-orm";
import {UserEntity} from "@db/schema/core/user.entity";
import {WaSessionEntity} from "@db/schema/wa/wa-session.entity";
import {OrganizationEntity} from "@db/schema/core/organization.entity";

export const TenantEntity = pgTable("tenants", {
    id: uuid("id").defaultRandom().primaryKey(),
    name: varchar("name", {length: 200}).notNull(),
    address: text("address"),
    organizationId: uuid("organization_id").references(() => OrganizationEntity.id, {onDelete: "set null"}),
})

export const TenantRelationship = relations(TenantEntity, ({one, many}) => ({
    organization: one(OrganizationEntity, {
        fields: [TenantEntity.organizationId],
        references: [OrganizationEntity.id],
    }),
    users: many(UserEntity),
    waSession: many(WaSessionEntity)
}));