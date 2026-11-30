import {integer, jsonb, pgTable, timestamp, uuid, varchar} from "drizzle-orm/pg-core";
import {planCodeEnum} from "@db/schema/enums";

export const PlanVersionEntity = pgTable("plan_versions", {
    id: uuid("id").defaultRandom().primaryKey(),
    planCode: planCodeEnum("plan_code").notNull(),
    version: varchar("version", {length: 50}).notNull(),
    priceIdr: integer("price_idr").notNull(),
    entitlements: jsonb("entitlements").notNull().$type<{
        workspaces: number;
        audienceUnits: number;
        creativeSlots: number;
        multiClient: boolean;
        maxDailyLogicalCallsPerWorkspace: number;
    }>(),
    publishedAt: timestamp("published_at", {withTimezone: true}).defaultNow().notNull(),
});
