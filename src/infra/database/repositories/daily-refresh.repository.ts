import {DatabaseRepository} from "./base.repository";
import {and, eq} from "drizzle-orm";
import {DailyRefreshEntity} from "@db/schema/billing/daily-refresh.entity";

export class DailyRefreshRepository extends DatabaseRepository {
    async checkAndClaim(workspaceId: string, kind: "ADS_METRICS" | "LP_EVENTS", cycleSeconds = 86_400): Promise<{
        eligible: boolean;
        nextEligibleAt: Date;
    }> {
        const now = new Date();
        const nextEligibleAt = new Date(now.getTime() + cycleSeconds * 1000);

        return await this.database.transaction(async (tx) => {
            const current = await tx.query.DailyRefreshEntity.findFirst({
                where: and(
                    eq(DailyRefreshEntity.workspaceId, workspaceId),
                    eq(DailyRefreshEntity.kind, kind)
                ),
            });

            if (!current) {
                await tx.insert(DailyRefreshEntity).values({
                    workspaceId,
                    kind,
                    cycleStartAt: now,
                    nextEligibleAt,
                    lastSuccessAt: now,
                });
                return {eligible: true, nextEligibleAt};
            }

            if (current.nextEligibleAt.getTime() > now.getTime()) {
                return {eligible: false, nextEligibleAt: current.nextEligibleAt};
            }

            await tx.update(DailyRefreshEntity)
                .set({
                    cycleStartAt: now,
                    nextEligibleAt,
                    updatedAt: now,
                })
                .where(eq(DailyRefreshEntity.id, current.id));

            return {eligible: true, nextEligibleAt};
        });
    }

    async getStatus(workspaceId: string) {
        return await this.database.query.DailyRefreshEntity.findMany({
            where: eq(DailyRefreshEntity.workspaceId, workspaceId),
        });
    }
}
