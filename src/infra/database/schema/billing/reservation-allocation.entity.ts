import {integer, pgTable, primaryKey, uuid} from "drizzle-orm/pg-core";
import {QuotaReservationEntity} from "@db/schema/billing/quota-reservation.entity";
import {QuotaGrantEntity} from "@db/schema/billing/quota-grant.entity";

export const ReservationAllocationEntity = pgTable("reservation_allocations", {
    reservationId: uuid("reservation_id").references(() => QuotaReservationEntity.id, {onDelete: "cascade"}).notNull(),
    grantId: uuid("grant_id").references(() => QuotaGrantEntity.id, {onDelete: "cascade"}).notNull(),
    reservedQty: integer("reserved_qty").notNull(),
    settledQty: integer("settled_qty").default(0).notNull(),
}, (table) => [
    primaryKey({columns: [table.reservationId, table.grantId]}),
]);
