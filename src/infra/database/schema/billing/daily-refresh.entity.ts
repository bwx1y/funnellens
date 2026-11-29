import {pgTable, timestamp, uniqueIndex, uuid, varchar} from "drizzle-orm/pg-core";
import {TenantEntity} from "@db/schema/core/tenant.entity";
import {dailyRefreshKindEnum} from "@db/schema/enums";

export const DailyRefreshEntity = pgTable("daily_refresh_state", {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").references(() => TenantEntity.id, {onDelete: "cascade"}).notNull(),
    kind: dailyRefreshKindEnum("kind").notNull(),
    cycleStartAt: timestamp("cycle_start_at", {withTimezone: true}).notNull(),
    nextEligibleAt: timestamp("next_eligible_at", {withTimezone: true}).notNull(),
    lastSuccessAt: timestamp("last_success_at", {withTimezone: true}),
    activeJobId: varchar("active_job_id", {length: 255}),
    updatedAt: timestamp("updated_at", {withTimezone: true}).defaultNow().notNull(),
}, (table) => [
    uniqueIndex("daily_refresh_workspace_kind_idx").on(table.workspaceId, table.kind),
]);
