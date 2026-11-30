import {t} from "elysia";

export const BillingSchema = {
    refreshBody: t.Object({
        kind: t.Union([t.Literal("ADS_METRICS"), t.Literal("LP_EVENTS")]),
    }),
    paymentWebhookBody: t.Object({
        verifiedPaymentRef: t.String({minLength: 1}),
        sku: t.Union([t.Literal("AUDIENCE_TOPUP"), t.Literal("AGENCY_WORKSPACE")]),
        amountIdr: t.Integer({minimum: 0}),
        tenantId: t.Optional(t.String()),
        organizationId: t.Optional(t.String()),
    }),
    historyQuery: t.Object({
        limit: t.Optional(t.Numeric({minimum: 1, maximum: 100})),
        offset: t.Optional(t.Numeric({minimum: 0})),
    }),
};
