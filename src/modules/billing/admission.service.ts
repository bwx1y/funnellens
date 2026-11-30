import {BillingRepository} from "@db/repositories/billing.repository";
import {QuotaRepository} from "@db/repositories/quota.repository";
import {DailyRefreshRepository} from "@db/repositories/daily-refresh.repository";
import {CreativeVersionRepository} from "@db/repositories/creative-version.repository";
import {ConflictError, ForbiddenError} from "@shared/errors";
import {unitsFor, ANALYSIS_POLICY_V1} from "./plan-catalog";
import type {AIResponse} from "@infra/ai/types";
import {logger} from "@shared/logger";

export class AnalysisAdmissionService {
    constructor(
        private readonly billingRepo = new BillingRepository(),
        private readonly quotaRepo = new QuotaRepository(),
        private readonly dailyRefreshRepo = new DailyRefreshRepository(),
        private readonly creativeVersionRepo = new CreativeVersionRepository()
    ) {}

    /**
     * Preflights and atomically reserves Audience Analysis units.
     */
    async reserveAudience(tenantId: string, logicalJobId: string, inputTokens = 1500, outputTokens = 300) {
        const org = await this.billingRepo.resolveOrganizationForTenant(tenantId);
        const sub = await this.billingRepo.findActiveSubscription(org.id);

        if (!sub || (sub.state !== "ACTIVE" && sub.state !== "TRIALING")) {
            throw new ForbiddenError("Subscription inactive or expired", "PLAN_INACTIVE");
        }

        const requiredUnits = unitsFor(inputTokens, outputTokens);
        const reserveResult = await this.quotaRepo.reserve({
            organizationId: org.id,
            workspaceId: tenantId,
            resource: "AUDIENCE_UNIT",
            logicalJobId,
            units: requiredUnits,
        });

        if (!reserveResult.ok) {
            throw new ConflictError(
                `Kuota analisis percakapan tidak mencukupi (dibutuhkan ${requiredUnits}, tersedia ${reserveResult.available})`,
                "ANALYSIS_QUOTA_EXHAUSTED"
            );
        }

        return {
            orgId: org.id,
            reservationId: reserveResult.reservationId,
            reservedUnits: reserveResult.reservedUnits,
        };
    }

    /**
     * Checks dedup and reserves Creative Analysis slot.
     */
    async reserveCreative(tenantId: string, logicalJobId: string, contentFingerprint: string, analysisType = "tagging") {
        const existing = await this.creativeVersionRepo.findExisting(
            tenantId,
            contentFingerprint,
            analysisType,
            ANALYSIS_POLICY_V1.version
        );

        if (existing) {
            return {reused: true as const, existing};
        }

        const org = await this.billingRepo.resolveOrganizationForTenant(tenantId);
        const sub = await this.billingRepo.findActiveSubscription(org.id);

        if (!sub || (sub.state !== "ACTIVE" && sub.state !== "TRIALING")) {
            throw new ForbiddenError("Subscription inactive or expired", "PLAN_INACTIVE");
        }

        const reserveResult = await this.quotaRepo.reserve({
            organizationId: org.id,
            workspaceId: tenantId,
            resource: "CREATIVE_SLOT",
            logicalJobId,
            units: 1,
        });

        if (!reserveResult.ok) {
            throw new ConflictError(
                "Kuota creative slots tidak mencukupi",
                "CREATIVE_QUOTA_EXHAUSTED"
            );
        }

        return {
            reused: false as const,
            orgId: org.id,
            reservationId: reserveResult.reservationId,
            reservedUnits: 1,
        };
    }

    /**
     * Verifies daily 24h refresh slot per workspace.
     */
    async checkDailyRefresh(tenantId: string, kind: "ADS_METRICS" | "LP_EVENTS") {
        const result = await this.dailyRefreshRepo.checkAndClaim(tenantId, kind);
        if (!result.eligible) {
            throw new ConflictError(
                `Refresh belum dapat dilakukan. Siklus berikutnya pada ${result.nextEligibleAt.toISOString()}`,
                "REFRESH_NOT_ELIGIBLE"
            );
        }
        return result;
    }

    /**
     * Metered execution wrapper: executes the AI call, settles quota or releases on failure,
     * and records provider attempt telemetry.
     */
    async executeMetered<T>(params: {
        tenantId: string;
        logicalJobId: string;
        resource: "AUDIENCE_UNIT" | "CREATIVE_SLOT";
        modelId?: string;
        run: () => Promise<AIResponse<T>>;
    }): Promise<AIResponse<T>> {
        const start = Date.now();
        const org = await this.billingRepo.resolveOrganizationForTenant(params.tenantId);
        const modelId = params.modelId ?? "gemini-2.5-flash";

        try {
            const response = await params.run();
            const latencyMs = Date.now() - start;

            const promptTokens = response.usage?.promptTokens ?? (params.resource === "AUDIENCE_UNIT" ? 1500 : 500);
            const completionTokens = response.usage?.completionTokens ?? (params.resource === "AUDIENCE_UNIT" ? 300 : 100);

            const actualUnits = params.resource === "AUDIENCE_UNIT"
                ? unitsFor(promptTokens, completionTokens)
                : 1;

            await this.quotaRepo.settle({
                logicalJobId: params.logicalJobId,
                actualUnits,
            });

            await this.quotaRepo.recordCostAttempt({
                organizationId: org.id,
                workspaceId: params.tenantId,
                logicalJobId: params.logicalJobId,
                modelId,
                inputTokens: promptTokens,
                outputTokens: completionTokens,
                status: "SUCCESS",
                latencyMs,
            });

            return response;
        } catch (error) {
            const latencyMs = Date.now() - start;
            logger.warn({err: error, logicalJobId: params.logicalJobId}, "Metered AI call failed, releasing reservation");

            await this.quotaRepo.release(
                params.logicalJobId,
                error instanceof Error ? error.message : "Inference execution error"
            );

            await this.quotaRepo.recordCostAttempt({
                organizationId: org.id,
                workspaceId: params.tenantId,
                logicalJobId: params.logicalJobId,
                modelId,
                inputTokens: 0,
                outputTokens: 0,
                status: "FAILED",
                latencyMs,
                errorMessage: error instanceof Error ? error.message : String(error),
            });

            throw error;
        }
    }
}
