import {DatabaseRepository} from "./base.repository";
import {eq, and} from "drizzle-orm";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {SubscriptionEntity} from "@db/schema/billing/subscription.entity";
import {PlanVersionEntity} from "@db/schema/billing/plan-version.entity";
import {SubscriptionAddonEntity} from "@db/schema/billing/subscription-addon.entity";
import {TenantEntity} from "@db/schema/core/tenant.entity";
import {PLAN_V1, type PlanCode} from "@/modules/billing/plan-catalog";

export class BillingRepository extends DatabaseRepository {
    /**
     * Resolves the organization for a workspace (tenant).
     * If tenant does not have an organization yet, automatically provisions a default organization and trial subscription.
     */
    async resolveOrganizationForTenant(tenantId: string): Promise<typeof OrganizationEntity.$inferSelect> {
        const tenant = await this.database.query.TenantEntity.findFirst({
            where: eq(TenantEntity.id, tenantId),
        });

        if (!tenant) {
            throw new Error(`Tenant ${tenantId} not found`);
        }

        if (tenant.organizationId) {
            const org = await this.database.query.OrganizationEntity.findFirst({
                where: eq(OrganizationEntity.id, tenant.organizationId),
            });
            if (org) return org;
        }

        // Auto-provision organization and link tenant
        return await this.database.transaction(async (tx) => {
            const [newOrg] = await tx.insert(OrganizationEntity).values({
                name: tenant.name,
            }).returning();

            await tx.update(TenantEntity)
                .set({organizationId: newOrg.id})
                .where(eq(TenantEntity.id, tenant.id));

            return newOrg;
        });
    }

    async findActiveSubscription(organizationId: string) {
        return await this.database.query.SubscriptionEntity.findFirst({
            where: and(
                eq(SubscriptionEntity.organizationId, organizationId),
                eq(SubscriptionEntity.state, "ACTIVE")
            ),
            with: {
                planVersion: true,
            },
        }) ?? await this.database.query.SubscriptionEntity.findFirst({
            where: and(
                eq(SubscriptionEntity.organizationId, organizationId),
                eq(SubscriptionEntity.state, "TRIALING")
            ),
            with: {
                planVersion: true,
            },
        });
    }

    async getOrCreatePlanVersion(planCode: PlanCode, version = "v1") {
        const existing = await this.database.query.PlanVersionEntity.findFirst({
            where: and(
                eq(PlanVersionEntity.planCode, planCode),
                eq(PlanVersionEntity.version, version)
            ),
        });

        if (existing) return existing;

        const spec = PLAN_V1[planCode];
        const [created] = await this.database.insert(PlanVersionEntity).values({
            planCode,
            version,
            priceIdr: spec.priceIdr,
            entitlements: {
                workspaces: spec.workspaces,
                audienceUnits: spec.audienceUnits,
                creativeSlots: spec.creativeSlots,
                multiClient: spec.multiClient,
                maxDailyLogicalCallsPerWorkspace: spec.maxDailyLogicalCallsPerWorkspace,
            },
        }).returning();

        return created;
    }

    async createSubscription(data: {
        organizationId: string;
        planCode: PlanCode;
        state?: "TRIALING" | "ACTIVE";
        periodStart: Date;
        periodEnd: Date;
        providerRef?: string;
    }) {
        const planVersion = await this.getOrCreatePlanVersion(data.planCode);
        const [subscription] = await this.database.insert(SubscriptionEntity).values({
            organizationId: data.organizationId,
            planVersionId: planVersion.id,
            state: data.state ?? "ACTIVE",
            periodStart: data.periodStart,
            periodEnd: data.periodEnd,
            providerRef: data.providerRef,
        }).returning();

        return {subscription, planVersion};
    }

    async getActiveAddons(organizationId: string) {
        const now = new Date();
        return await this.database.query.SubscriptionAddonEntity.findMany({
            where: and(
                eq(SubscriptionAddonEntity.organizationId, organizationId),
                eq(SubscriptionAddonEntity.state, "ACTIVE")
            ),
        });
    }
}
