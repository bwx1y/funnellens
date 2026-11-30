import {integer, pgTable, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {relations} from "drizzle-orm";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {SubscriptionEntity} from "@db/schema/billing/subscription.entity";

export const SubscriptionAddonEntity = pgTable("subscription_addons", {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => OrganizationEntity.id, {onDelete: "cascade"}).notNull(),
    subscriptionId: uuid("subscription_id").references(() => SubscriptionEntity.id, {onDelete: "cascade"}),
    sku: varchar("sku", {length: 100}).notNull(),
    quantity: integer("quantity").default(1).notNull(),
    activeFrom: timestamp("active_from", {withTimezone: true}).notNull(),
    activeTo: timestamp("active_to", {withTimezone: true}).notNull(),
    verifiedPaymentRef: varchar("verified_payment_ref", {length: 200}).unique().notNull(),
    amountIdr: integer("amount_idr").notNull(),
    state: varchar("state", {length: 50}).default("ACTIVE").notNull(),
    createdAt: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
});

export const SubscriptionAddonRelationship = relations(SubscriptionAddonEntity, ({one}) => ({
    organization: one(OrganizationEntity, {
        fields: [SubscriptionAddonEntity.organizationId],
        references: [OrganizationEntity.id],
    }),
    subscription: one(SubscriptionEntity, {
        fields: [SubscriptionAddonEntity.subscriptionId],
        references: [SubscriptionEntity.id],
    }),
}));
