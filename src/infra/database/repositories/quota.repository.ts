import {DatabaseRepository} from "./base.repository";
import {and, eq, gt, lte, sql} from "drizzle-orm";
import {QuotaGrantEntity} from "@db/schema/billing/quota-grant.entity";
import {QuotaReservationEntity} from "@db/schema/billing/quota-reservation.entity";
import {ReservationAllocationEntity} from "@db/schema/billing/reservation-allocation.entity";
import {UsageLedgerEntity} from "@db/schema/billing/usage-ledger.entity";
import {CostLedgerEntity} from "@db/schema/billing/cost-ledger.entity";
import {estimateCostMicroUsd} from "@/modules/billing/plan-catalog";

export interface ReserveParams {
    organizationId: string;
    workspaceId: string;
    resource: "AUDIENCE_UNIT" | "CREATIVE_SLOT";
    logicalJobId: string;
    units: number;
    leaseMinutes?: number;
    metadata?: Record<string, unknown>;
}

export interface SettleParams {
    logicalJobId: string;
    actualUnits: number;
    actor?: string;
    reason?: string;
}

export interface CostRecordParams {
    organizationId: string;
    workspaceId?: string;
    logicalJobId: string;
    attemptNo?: number;
    modelId: string;
    promptVersion?: string;
    inputTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    status: "SUCCESS" | "FAILED" | "RECONCILE_REQUIRED";
    providerResponseId?: string;
    latencyMs?: number;
    errorMessage?: string;
}

export class QuotaRepository extends DatabaseRepository {
    async getQuotaSummary(organizationId: string, resource: "AUDIENCE_UNIT" | "CREATIVE_SLOT", now = new Date()) {
        const grants = await this.database.query.QuotaGrantEntity.findMany({
            where: and(
                eq(QuotaGrantEntity.organizationId, organizationId),
                eq(QuotaGrantEntity.resource, resource),
                lte(QuotaGrantEntity.startsAt, now),
                gt(QuotaGrantEntity.expiresAt, now)
            ),
            orderBy: [QuotaGrantEntity.expiresAt],
        });

        let included = 0;
        let topupActive = 0;
        let consumed = 0;
        let reserved = 0;
        let available = 0;

        const topupGrants: Array<{id: string; total: number; available: number; expiresAt: Date}> = [];

        for (const g of grants) {
            const avail = Math.max(0, g.total - g.consumed - g.reserved - g.revoked);
            if (g.source === "INCLUDED") {
                included += g.total;
            } else {
                topupActive += g.total;
                topupGrants.push({
                    id: g.id,
                    total: g.total,
                    available: avail,
                    expiresAt: g.expiresAt,
                });
            }
            consumed += g.consumed;
            reserved += g.reserved;
            available += avail;
        }

        return {
            resource,
            included,
            topupActive,
            consumed,
            reserved,
            available,
            topupGrants,
        };
    }

    async grant(data: {
        organizationId: string;
        resource: "AUDIENCE_UNIT" | "CREATIVE_SLOT";
        grantKey: string;
        total: number;
        startsAt: Date;
        expiresAt: Date;
        source: "INCLUDED" | "TOPUP" | "ADDON" | "COMPENSATION" | "MIGRATION";
        subscriptionId?: string;
        metadata?: Record<string, unknown>;
    }) {
        return await this.database.transaction(async (tx) => {
            const existing = await tx.query.QuotaGrantEntity.findFirst({
                where: eq(QuotaGrantEntity.grantKey, data.grantKey),
            });
            if (existing) return existing;

            const [grant] = await tx.insert(QuotaGrantEntity).values({
                organizationId: data.organizationId,
                resource: data.resource,
                grantKey: data.grantKey,
                total: data.total,
                startsAt: data.startsAt,
                expiresAt: data.expiresAt,
                source: data.source,
                subscriptionId: data.subscriptionId,
                metadata: data.metadata,
            }).returning();

            await tx.insert(UsageLedgerEntity).values({
                eventKey: `grant:${grant.id}`,
                organizationId: data.organizationId,
                resource: data.resource,
                type: "GRANT",
                quantity: data.total,
                grantId: grant.id,
                reason: `Quota grant from ${data.source}`,
            });

            return grant;
        });
    }

    async reserve(params: ReserveParams): Promise<
        | {ok: true; reservationId: string; reservedUnits: number}
        | {ok: false; reason: "QUOTA_EXHAUSTED"; required: number; available: number}
    > {
        const now = new Date();
        const leaseExpiresAt = new Date(now.getTime() + (params.leaseMinutes ?? 5) * 60_000);

        return await this.database.transaction(async (tx) => {
            // Check existing reservation for this logical job (idempotent reserve)
            const existing = await tx.query.QuotaReservationEntity.findFirst({
                where: eq(QuotaReservationEntity.logicalJobId, params.logicalJobId),
            });
            if (existing) {
                if (existing.state === "PENDING" || existing.state === "DISPATCHED") {
                    return {ok: true, reservationId: existing.id, reservedUnits: existing.reservedUnits};
                }
            }

            // Fetch eligible grants ordered by expiration
            const grants = await tx.query.QuotaGrantEntity.findMany({
                where: and(
                    eq(QuotaGrantEntity.organizationId, params.organizationId),
                    eq(QuotaGrantEntity.resource, params.resource),
                    lte(QuotaGrantEntity.startsAt, now),
                    gt(QuotaGrantEntity.expiresAt, now)
                ),
                orderBy: [QuotaGrantEntity.expiresAt, QuotaGrantEntity.id],
            });

            let totalAvailable = 0;
            const allocations: Array<{grantId: string; units: number}> = [];
            let remainingToReserve = params.units;

            for (const g of grants) {
                const grantAvail = Math.max(0, g.total - g.consumed - g.reserved - g.revoked);
                totalAvailable += grantAvail;

                if (remainingToReserve > 0 && grantAvail > 0) {
                    const take = Math.min(grantAvail, remainingToReserve);
                    allocations.push({grantId: g.id, units: take});
                    remainingToReserve -= take;
                }
            }

            if (remainingToReserve > 0) {
                return {
                    ok: false,
                    reason: "QUOTA_EXHAUSTED",
                    required: params.units,
                    available: totalAvailable,
                };
            }

            // Insert reservation
            const [reservation] = await tx.insert(QuotaReservationEntity).values({
                organizationId: params.organizationId,
                workspaceId: params.workspaceId,
                resource: params.resource,
                logicalJobId: params.logicalJobId,
                state: "DISPATCHED",
                reservedUnits: params.units,
                leaseExpiresAt,
                dispatchedAt: now,
                metadata: params.metadata,
            }).returning();

            // Reserve in grants and save allocations
            for (const alloc of allocations) {
                await tx.update(QuotaGrantEntity)
                    .set({reserved: sql`${QuotaGrantEntity.reserved} + ${alloc.units}`})
                    .where(eq(QuotaGrantEntity.id, alloc.grantId));

                await tx.insert(ReservationAllocationEntity).values({
                    reservationId: reservation.id,
                    grantId: alloc.grantId,
                    reservedQty: alloc.units,
                });
            }

            // Write ledger
            await tx.insert(UsageLedgerEntity).values({
                eventKey: `reserve:${reservation.id}`,
                organizationId: params.organizationId,
                workspaceId: params.workspaceId,
                resource: params.resource,
                type: "RESERVE",
                quantity: params.units,
                reservationId: reservation.id,
                reason: `Quota reservation for job ${params.logicalJobId}`,
            });

            return {ok: true, reservationId: reservation.id, reservedUnits: params.units};
        });
    }

    async settle(params: SettleParams) {
        return await this.database.transaction(async (tx) => {
            const reservation = await tx.query.QuotaReservationEntity.findFirst({
                where: eq(QuotaReservationEntity.logicalJobId, params.logicalJobId),
            });

            if (!reservation) {
                throw new Error(`Reservation for job ${params.logicalJobId} not found`);
            }

            if (reservation.state === "SETTLED") {
                return reservation;
            }

            const allocations = await tx.query.ReservationAllocationEntity.findMany({
                where: eq(ReservationAllocationEntity.reservationId, reservation.id),
            });

            const now = new Date();
            const actualUnits = Math.min(params.actualUnits, reservation.reservedUnits);
            let remainingToSettle = actualUnits;

            for (const alloc of allocations) {
                const settleForGrant = Math.min(alloc.reservedQty, remainingToSettle);
                const releaseForGrant = alloc.reservedQty - settleForGrant;
                remainingToSettle -= settleForGrant;

                await tx.update(QuotaGrantEntity)
                    .set({
                        reserved: sql`${QuotaGrantEntity.reserved} - ${alloc.reservedQty}`,
                        consumed: sql`${QuotaGrantEntity.consumed} + ${settleForGrant}`,
                    })
                    .where(eq(QuotaGrantEntity.id, alloc.grantId));

                await tx.update(ReservationAllocationEntity)
                    .set({settledQty: settleForGrant})
                    .where(and(
                        eq(ReservationAllocationEntity.reservationId, reservation.id),
                        eq(ReservationAllocationEntity.grantId, alloc.grantId)
                    ));

                if (releaseForGrant > 0) {
                    await tx.insert(UsageLedgerEntity).values({
                        eventKey: `release:${reservation.id}:${alloc.grantId}`,
                        organizationId: reservation.organizationId,
                        workspaceId: reservation.workspaceId,
                        resource: reservation.resource,
                        type: "RELEASE",
                        quantity: releaseForGrant,
                        grantId: alloc.grantId,
                        reservationId: reservation.id,
                        reason: `Unused units released from reservation ${reservation.logicalJobId}`,
                    });
                }
            }

            await tx.update(QuotaReservationEntity).set({
                state: "SETTLED",
                settledUnits: actualUnits,
                settledAt: now,
            }).where(eq(QuotaReservationEntity.id, reservation.id));

            await tx.insert(UsageLedgerEntity).values({
                eventKey: `consume:${reservation.id}`,
                organizationId: reservation.organizationId,
                workspaceId: reservation.workspaceId,
                resource: reservation.resource,
                type: "CONSUME",
                quantity: actualUnits,
                reservationId: reservation.id,
                reason: params.reason ?? `Units consumed for job ${params.logicalJobId}`,
            });

            return reservation;
        });
    }

    async release(logicalJobId: string, reason: string) {
        return await this.database.transaction(async (tx) => {
            const reservation = await tx.query.QuotaReservationEntity.findFirst({
                where: eq(QuotaReservationEntity.logicalJobId, logicalJobId),
            });

            if (!reservation || reservation.state === "RELEASED" || reservation.state === "SETTLED") {
                return reservation;
            }

            const allocations = await tx.query.ReservationAllocationEntity.findMany({
                where: eq(ReservationAllocationEntity.reservationId, reservation.id),
            });

            for (const alloc of allocations) {
                await tx.update(QuotaGrantEntity)
                    .set({reserved: sql`${QuotaGrantEntity.reserved} - ${alloc.reservedQty}`})
                    .where(eq(QuotaGrantEntity.id, alloc.grantId));
            }

            await tx.update(QuotaReservationEntity).set({
                state: "RELEASED",
            }).where(eq(QuotaReservationEntity.id, reservation.id));

            await tx.insert(UsageLedgerEntity).values({
                eventKey: `release_full:${reservation.id}`,
                organizationId: reservation.organizationId,
                workspaceId: reservation.workspaceId,
                resource: reservation.resource,
                type: "RELEASE",
                quantity: reservation.reservedUnits,
                reservationId: reservation.id,
                reason,
            });

            return reservation;
        });
    }

    async recordCostAttempt(params: CostRecordParams) {
        const costMicroUsd = estimateCostMicroUsd(
            params.inputTokens,
            params.outputTokens,
            params.thinkingTokens ?? 0
        );

        const [attempt] = await this.database.insert(CostLedgerEntity).values({
            organizationId: params.organizationId,
            workspaceId: params.workspaceId,
            logicalJobId: params.logicalJobId,
            attemptNo: params.attemptNo ?? 1,
            modelId: params.modelId,
            promptVersion: params.promptVersion ?? "v1",
            inputTokens: params.inputTokens,
            outputTokens: params.outputTokens,
            thinkingTokens: params.thinkingTokens ?? 0,
            status: params.status,
            costMicroUsd,
            providerResponseId: params.providerResponseId,
            latencyMs: params.latencyMs ?? 0,
            errorMessage: params.errorMessage,
        }).returning();

        return attempt;
    }

    async getUsageHistory(organizationId: string, limit = 50, offset = 0) {
        return await this.database.query.UsageLedgerEntity.findMany({
            where: eq(UsageLedgerEntity.organizationId, organizationId),
            orderBy: [sql`${UsageLedgerEntity.createdAt} DESC`],
            limit,
            offset,
        });
    }
}
