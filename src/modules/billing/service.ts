import {BillingRepository} from "@db/repositories/billing.repository";
import {QuotaRepository} from "@db/repositories/quota.repository";
import {DailyRefreshRepository} from "@db/repositories/daily-refresh.repository";
import {ConflictError, NotFoundError} from "@shared/errors";
import {ADDONS_V1, PLAN_V1, type PlanCode} from "./plan-catalog";

export class BillingService {
    constructor(
        private readonly billingRepo = new BillingRepository(),
        private readonly quotaRepo = new QuotaRepository(),
        private readonly dailyRefreshRepo = new DailyRefreshRepository()
    ) {}

    async getEntitlements(tenantId: string) {
        const org = await this.billingRepo.resolveOrganizationForTenant(tenantId);
        let sub = await this.billingRepo.findActiveSubscription(org.id);

        if (!sub) {
            // Provision default trial for new orgs
            const now = new Date();
            const periodEnd = new Date(now.getTime() + 14 * 24 * 3600 * 1000);
            const {subscription, planVersion} = await this.billingRepo.createSubscription({
                organizationId: org.id,
                planCode: "TRIAL",
                state: "TRIALING",
                periodStart: now,
                periodEnd,
            });

            // Grant initial trial quota
            await this.quotaRepo.grant({
                organizationId: org.id,
                resource: "AUDIENCE_UNIT",
                grantKey: `initial:aud:${subscription.id}`,
                total: planVersion.entitlements.audienceUnits,
                startsAt: now,
                expiresAt: periodEnd,
                source: "INCLUDED",
                subscriptionId: subscription.id,
            });

            await this.quotaRepo.grant({
                organizationId: org.id,
                resource: "CREATIVE_SLOT",
                grantKey: `initial:cr:${subscription.id}`,
                total: planVersion.entitlements.creativeSlots,
                startsAt: now,
                expiresAt: periodEnd,
                source: "INCLUDED",
                subscriptionId: subscription.id,
            });

            sub = {...subscription, planVersion};
        }

        const addons = await this.billingRepo.getActiveAddons(org.id);
        const additionalWorkspaces = addons
            .filter((a) => a.sku === "AGENCY_WORKSPACE")
            .reduce((sum, a) => sum + a.quantity, 0);

        const totalWorkspacesLimit = sub.planVersion.entitlements.workspaces + additionalWorkspaces;

        return {
            organizationId: org.id,
            plan: sub.planVersion.planCode,
            planVersion: sub.planVersion.version,
            status: sub.state,
            period: {
                start: sub.periodStart.toISOString(),
                end: sub.periodEnd.toISOString(),
            },
            workspace: {
                limit: totalWorkspacesLimit,
                active: 1, // Current workspace count
            },
            featureAvailability: {
                funnel: true,
                audience: true,
                creative: true,
            },
        };
    }

    async getUsage(tenantId: string) {
        const org = await this.billingRepo.resolveOrganizationForTenant(tenantId);
        const entitlements = await this.getEntitlements(tenantId);

        const [audienceSummary, creativeSummary] = await Promise.all([
            this.quotaRepo.getQuotaSummary(org.id, "AUDIENCE_UNIT"),
            this.quotaRepo.getQuotaSummary(org.id, "CREATIVE_SLOT"),
        ]);

        return {
            plan: entitlements.plan,
            planVersion: entitlements.planVersion,
            status: entitlements.status,
            period: entitlements.period,
            workspace: entitlements.workspace,
            audience: {
                included: audienceSummary.included,
                topupActive: audienceSummary.topupActive,
                consumed: audienceSummary.consumed,
                reserved: audienceSummary.reserved,
                available: audienceSummary.available,
                topupGrants: audienceSummary.topupGrants.map((g) => ({
                    total: g.total,
                    available: g.available,
                    expiresAt: g.expiresAt.toISOString(),
                })),
                scope: "ORGANIZATION_SHARED",
            },
            creative: {
                included: creativeSummary.included,
                consumed: creativeSummary.consumed,
                reserved: creativeSummary.reserved,
                available: creativeSummary.available,
            },
            byWorkspace: [
                {
                    workspaceId: tenantId,
                    audienceConsumed: audienceSummary.consumed,
                },
            ],
            featureAvailability: entitlements.featureAvailability,
        };
    }

    async getUsageHistory(tenantId: string, limit = 50, offset = 0) {
        const org = await this.billingRepo.resolveOrganizationForTenant(tenantId);
        return await this.quotaRepo.getUsageHistory(org.id, limit, offset);
    }

    async getAnalysisStatus(tenantId: string) {
        const records = await this.dailyRefreshRepo.getStatus(tenantId);
        const adsRecord = records.find((r) => r.kind === "ADS_METRICS");
        const lpRecord = records.find((r) => r.kind === "LP_EVENTS");

        return {
            workspaceId: tenantId,
            adsMetrics: {
                lastSuccessAt: adsRecord?.lastSuccessAt?.toISOString() ?? null,
                nextEligibleAt: adsRecord?.nextEligibleAt?.toISOString() ?? null,
                status: !adsRecord || adsRecord.nextEligibleAt <= new Date() ? "READY" : "COOLDOWN",
            },
            lpEvents: {
                lastSuccessAt: lpRecord?.lastSuccessAt?.toISOString() ?? null,
                nextEligibleAt: lpRecord?.nextEligibleAt?.toISOString() ?? null,
                status: !lpRecord || lpRecord.nextEligibleAt <= new Date() ? "READY" : "COOLDOWN",
            },
        };
    }

    async requestEligibleRefresh(tenantId: string, kind: "ADS_METRICS" | "LP_EVENTS") {
        const result = await this.dailyRefreshRepo.checkAndClaim(tenantId, kind);
        if (!result.eligible) {
            throw new ConflictError(
                `Refresh belum dapat dilakukan. Siklus berikutnya pada ${result.nextEligibleAt.toISOString()}`,
                "REFRESH_NOT_ELIGIBLE"
            );
        }

        return {
            enqueued: true,
            workspaceId: tenantId,
            kind,
            nextRefreshAt: result.nextEligibleAt.toISOString(),
        };
    }

    async processPaymentWebhook(params: {
        verifiedPaymentRef: string;
        tenantId?: string;
        organizationId?: string;
        sku: "AUDIENCE_TOPUP" | "AGENCY_WORKSPACE";
        amountIdr: number;
    }) {
        let orgId = params.organizationId;
        if (!orgId && params.tenantId) {
            const org = await this.billingRepo.resolveOrganizationForTenant(params.tenantId);
            orgId = org.id;
        }

        if (!orgId) {
            throw new NotFoundError("Organization not found for payment");
        }

        const now = new Date();

        if (params.sku === "AUDIENCE_TOPUP") {
            const skuConfig = ADDONS_V1.AUDIENCE_TOPUP;
            const expiresAt = new Date(now.getTime() + skuConfig.validDays * 24 * 3600 * 1000);

            const grant = await this.quotaRepo.grant({
                organizationId: orgId,
                resource: "AUDIENCE_UNIT",
                grantKey: `topup:${params.verifiedPaymentRef}`,
                total: skuConfig.units,
                startsAt: now,
                expiresAt,
                source: "TOPUP",
                metadata: {paymentRef: params.verifiedPaymentRef, amountIdr: params.amountIdr},
            });

            return {success: true, type: "TOPUP", grantId: grant.id, units: skuConfig.units};
        }

        return {success: true, type: "ADDON"};
    }
}
