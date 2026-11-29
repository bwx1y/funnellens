import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import {app} from "@/index";
import {db} from "@db/index";
import {TenantRepository} from "@db/repositories/tenant.repository";
import {UserRepository} from "@db/repositories/user.repository";
import {BillingRepository} from "@db/repositories/billing.repository";
import {QuotaRepository} from "@db/repositories/quota.repository";
import {DailyRefreshRepository} from "@db/repositories/daily-refresh.repository";
import {CreativeVersionRepository} from "@db/repositories/creative-version.repository";
import {AnalysisAdmissionService} from "@/modules/billing/admission.service";
import {BillingService} from "@/modules/billing/service";
import {TenantEntity} from "@db/schema/core/tenant.entity";
import {UserEntity} from "@db/schema/core/user.entity";
import {OrganizationEntity} from "@db/schema/core/organization.entity";
import {JwtUtil} from "@shared/jwt";
import {readData} from "../helpers";
import {eq} from "drizzle-orm";

describe("Subscription Entitlements, Rate Limiting & Analysis Quota (Spec v1.0)", () => {
    const tenantRepo = new TenantRepository();
    const userRepo = new UserRepository();
    const billingRepo = new BillingRepository();
    const quotaRepo = new QuotaRepository();
    const dailyRefreshRepo = new DailyRefreshRepository();
    const admission = new AnalysisAdmissionService();
    const billingService = new BillingService();

    const u = Date.now().toString();
    let tenantId: string;
    let token: {key: string};
    let orgId: string;

    beforeAll(async () => {
        const tenant = await tenantRepo.create({name: `Quota Test ${u}`});
        tenantId = tenant.id;

        const user = await userRepo.create({
            fullName: "Quota Tester",
            email: `quota-${u}@test.com`,
            hashPassword: "hash",
            role: "ADMIN",
            tenantId,
        });

        token = await new JwtUtil().register({id: user.id, tenant: tenantId, role: "ADMIN"});
        const org = await billingRepo.resolveOrganizationForTenant(tenantId);
        orgId = org.id;
    });

    afterAll(async () => {
        await db.delete(UserEntity).where(eq(UserEntity.tenantId, tenantId));
        await db.delete(TenantEntity).where(eq(TenantEntity.id, tenantId));
        await db.delete(OrganizationEntity).where(eq(OrganizationEntity.id, orgId));
    });

    it("Q01/Q02: Provisions trial entitlements and checks baseline quota (100 units, 3 creatives)", async () => {
        const entitlements = await billingService.getEntitlements(tenantId);
        expect(entitlements.plan).toBe("TRIAL");
        expect(entitlements.status).toBe("TRIALING");
        expect(entitlements.workspace.limit).toBe(1);

        const usage = await billingService.getUsage(tenantId);
        expect(usage.audience.included).toBe(100);
        expect(usage.audience.available).toBe(100);
        expect(usage.audience.consumed).toBe(0);
        expect(usage.creative.included).toBe(3);
        expect(usage.creative.available).toBe(3);
    });

    it("Q02 & Q06: Reserves, settles, and releases quota atomically", async () => {
        const jobId = `job_test_${Date.now()}`;
        // Reserve 3 units
        const reserveRes = await quotaRepo.reserve({
            organizationId: orgId,
            workspaceId: tenantId,
            resource: "AUDIENCE_UNIT",
            logicalJobId: jobId,
            units: 3,
        });

        expect(reserveRes.ok).toBe(true);

        // Usage while reserved
        let usage = await billingService.getUsage(tenantId);
        expect(usage.audience.reserved).toBe(3);
        expect(usage.audience.available).toBe(97);

        // Settle actual 2 units (release 1 unit)
        await quotaRepo.settle({
            logicalJobId: jobId,
            actualUnits: 2,
        });

        usage = await billingService.getUsage(tenantId);
        expect(usage.audience.consumed).toBe(2);
        expect(usage.audience.reserved).toBe(0);
        expect(usage.audience.available).toBe(98);
    });

    it("Q07: Blocks reservation when quota is exhausted", async () => {
        // Attempt to reserve more than available (98 units available)
        const reserveRes = await quotaRepo.reserve({
            organizationId: orgId,
            workspaceId: tenantId,
            resource: "AUDIENCE_UNIT",
            logicalJobId: `overflow_${Date.now()}`,
            units: 150,
        });

        expect(reserveRes.ok).toBe(false);
        if (!reserveRes.ok) {
            expect(reserveRes.reason).toBe("QUOTA_EXHAUSTED");
            expect(reserveRes.required).toBe(150);
            expect(reserveRes.available).toBe(98);
        }
    });

    it("Q08: Releases reservation when job fails before or during dispatch", async () => {
        const failJobId = `fail_job_${Date.now()}`;
        await quotaRepo.reserve({
            organizationId: orgId,
            workspaceId: tenantId,
            resource: "AUDIENCE_UNIT",
            logicalJobId: failJobId,
            units: 5,
        });

        let usage = await billingService.getUsage(tenantId);
        expect(usage.audience.reserved).toBe(5);

        // Release on failure
        await quotaRepo.release(failJobId, "Network failure");

        usage = await billingService.getUsage(tenantId);
        expect(usage.audience.reserved).toBe(0);
        expect(usage.audience.consumed).toBe(2); // Still 2 from earlier test
        expect(usage.audience.available).toBe(98);
    });

    it("Q12: Top-up grant is idempotent and increments available quota", async () => {
        const paymentRef = `pay_ref_${Date.now()}`;

        // First payment webhook
        const res1 = await billingService.processPaymentWebhook({
            verifiedPaymentRef: paymentRef,
            tenantId,
            sku: "AUDIENCE_TOPUP",
            amountIdr: 59_000,
        });
        expect(res1.success).toBe(true);

        // Duplicate payment webhook with same payment reference
        const res2 = await billingService.processPaymentWebhook({
            verifiedPaymentRef: paymentRef,
            tenantId,
            sku: "AUDIENCE_TOPUP",
            amountIdr: 59_000,
        });
        expect(res2.success).toBe(true);

        const usage = await billingService.getUsage(tenantId);
        expect(usage.audience.topupActive).toBe(1000);
        expect(usage.audience.available).toBe(1098);
        expect(usage.audience.topupGrants.length).toBe(1);
    });

    it("Q18 & Q19: Enforces 24-hour daily refresh per workspace and feature", async () => {
        // First claim succeeds
        const first = await dailyRefreshRepo.checkAndClaim(tenantId, "ADS_METRICS");
        expect(first.eligible).toBe(true);

        // Second immediate claim is blocked with cooldown timestamp
        const second = await dailyRefreshRepo.checkAndClaim(tenantId, "ADS_METRICS");
        expect(second.eligible).toBe(false);
        expect(second.nextEligibleAt.getTime()).toBeGreaterThan(Date.now());

        // LP_EVENTS is independent from ADS_METRICS
        const lpFirst = await dailyRefreshRepo.checkAndClaim(tenantId, "LP_EVENTS");
        expect(lpFirst.eligible).toBe(true);
    });

    it("Q20: Deduplicates creative analysis by content fingerprint (0 slots consumed on duplicate)", async () => {
        const fingerprint = `fp_${Date.now()}`;
        const jobId1 = `cr_job_1_${Date.now()}`;

        // First analysis reserves 1 slot
        const outcome1 = await admission.reserveCreative(tenantId, jobId1, fingerprint);
        expect(outcome1.reused).toBe(false);

        // Save result
        const creativeVersionRepo = new CreativeVersionRepository();
        await creativeVersionRepo.save({
            workspaceId: tenantId,
            contentFingerprint: fingerprint,
            analysisType: "tagging",
            resultRef: {tags: [{tagType: "format", tagValue: "image"}]},
        });

        // Second analysis with identical fingerprint reuses without reservation
        const jobId2 = `cr_job_2_${Date.now()}`;
        const outcome2 = await admission.reserveCreative(tenantId, jobId2, fingerprint);
        expect(outcome2.reused).toBe(true);
    });

    it("API: GET /api/billing/entitlements returns plan capabilities", async () => {
        const res = await app.handle(new Request("http://localhost/api/billing/entitlements", {
            headers: {authorization: `Bearer ${token.key}`},
        }));

        expect(res.status).toBe(200);
        const data = await readData<any>(res);
        expect(data.plan).toBe("TRIAL");
        expect(data.featureAvailability.audience).toBe(true);
    });

    it("API: GET /api/billing/usage returns real-time quota envelope", async () => {
        const res = await app.handle(new Request("http://localhost/api/billing/usage", {
            headers: {authorization: `Bearer ${token.key}`},
        }));

        expect(res.status).toBe(200);
        const data = await readData<any>(res);
        expect(data.audience.included).toBe(100);
        expect(data.audience.scope).toBe("ORGANIZATION_SHARED");
        expect(Array.isArray(data.byWorkspace)).toBe(true);
    });

    it("API: GET /api/billing/status returns 24h refresh freshness", async () => {
        const res = await app.handle(new Request("http://localhost/api/billing/status", {
            headers: {authorization: `Bearer ${token.key}`},
        }));

        expect(res.status).toBe(200);
        const data = await readData<any>(res);
        expect(data.adsMetrics.status).toBe("COOLDOWN");
    });

    it("API: POST /api/billing/refresh returns 409 when in cooldown", async () => {
        const res = await app.handle(new Request("http://localhost/api/billing/refresh", {
            method: "POST",
            headers: {
                authorization: `Bearer ${token.key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({kind: "ADS_METRICS"}),
        }));

        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.error.code).toBe("REFRESH_NOT_ELIGIBLE");
    });
});
