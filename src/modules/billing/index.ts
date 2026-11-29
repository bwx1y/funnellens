import {Elysia} from "elysia";
import {JwtUtil} from "@shared/jwt";
import {BillingService} from "./service";
import {BillingSchema} from "./schema";

const billingService = new BillingService();

export const BillingController = new Elysia({prefix: "/billing"})
    .use(JwtUtil.isAuthenticated)
    .get("/entitlements", async ({user}) => {
        return await billingService.getEntitlements(user.tenantId);
    }, {
        detail: {
            tags: ["Billing"],
            summary: "Get organization plan entitlements and workspace limits",
        },
    })
    .get("/usage", async ({user}) => {
        return await billingService.getUsage(user.tenantId);
    }, {
        detail: {
            tags: ["Billing"],
            summary: "Get organization real-time quota usage and breakdown",
        },
    })
    .get("/usage/history", async ({user, query}) => {
        const limit = query?.limit ? Number(query.limit) : 50;
        const offset = query?.offset ? Number(query.offset) : 0;
        return await billingService.getUsageHistory(user.tenantId, limit, offset);
    }, {
        query: BillingSchema.historyQuery,
        detail: {
            tags: ["Billing"],
            summary: "Get paginated usage audit ledger",
        },
    })
    .get("/status", async ({user}) => {
        return await billingService.getAnalysisStatus(user.tenantId);
    }, {
        detail: {
            tags: ["Billing"],
            summary: "Get daily analysis refresh freshness and cooldown status",
        },
    })
    .post("/refresh", async ({user, body}) => {
        return await billingService.requestEligibleRefresh(user.tenantId, body.kind);
    }, {
        body: BillingSchema.refreshBody,
        detail: {
            tags: ["Billing"],
            summary: "Request daily 24-hour analysis refresh for ads or landing page",
        },
    });

export const BillingWebhookController = new Elysia({prefix: "/webhooks"})
    .post("/payment", async ({body}) => {
        return await billingService.processPaymentWebhook(body);
    }, {
        body: BillingSchema.paymentWebhookBody,
        detail: {
            tags: ["Billing"],
            summary: "Verified payment webhook for quota grants exactly-once",
        },
    });
