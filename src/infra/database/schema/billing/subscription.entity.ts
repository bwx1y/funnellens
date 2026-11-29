import {boolean, pgTable, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {relations} from "drizzle-orm";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {PlanVersionEntity} from "@db/schema/billing/plan-version.entity";
import {subscriptionStateEnum} from "@db/schema/enums";

export const SubscriptionEntity = pgTable("subscriptions", {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => OrganizationEntity.id, {onDelete: "cascade"}).notNull(),
    planVersionId: uuid("plan_version_id").references(() => PlanVersionEntity.id).notNull(),
    state: subscriptionStateEnum("state").default("TRIALING").notNull(),
    periodStart: timestamp("period_start", {withTimezone: true}).notNull(),
    periodEnd: timestamp("period_end", {withTimezone: true}).notNull(),
    providerRef: varchar("provider_ref", {length: 200}),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").default(false).notNull(),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", {withTimezone: true}).defaultNow().notNull(),
});

export const SubscriptionRelationship = relations(SubscriptionEntity, ({one}) => ({
    organization: one(OrganizationEntity, {
        fields: [SubscriptionEntity.organizationId],
        references: [OrganizationEntity.id],
    }),
    planVersion: one(PlanVersionEntity, {
        fields: [SubscriptionEntity.planVersionId],
        references: [PlanVersionEntity.id],
    }),
}));
