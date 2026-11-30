import {Elysia} from "elysia";
import {AuthController} from "@/modules/auth";
import {ProfileController} from "@/modules/profile";
import {UserController} from "@/modules/user";
import {WaSessionController} from "@/modules/wa/session";
import {WaWebhookController} from "@/modules/wa/webhook";
import {WaCloudController} from "@/modules/wa/cloud";
import {MetaController, MetaOAuthController} from "@/modules/meta";
import {AnalyticsController} from "@/modules/analytics";
import {AudienceController, LeadController} from "@/modules/audience";
import {CreativeController} from "@/modules/creative";
import {TrackingHealthController} from "@/modules/tracking-health";
import {AlertsController} from "@/modules/alerts";
import {InsightController} from "@/modules/insights";
import {ExplanationController} from "@/modules/explanations";
import {SearchController} from "@/modules/search";
import {ReportsController} from "@/modules/reports";
import {SettingsController} from "@/modules/settings";
import {HealthController} from "@/modules/health";
import {MetricsController} from "@/modules/metrics";
import {SourcesController} from "@/modules/sources";
import {BillingController, BillingWebhookController} from "@/modules/billing";

export const routes = new Elysia({
    prefix: "/api"
})
    .use(AuthController)
    .use(BillingController)
    .use(BillingWebhookController)
    .use(ProfileController)
    .use(UserController)
    .use(WaSessionController)
    .use(WaWebhookController)
    .use(WaCloudController)
    .use(MetaOAuthController)
    .use(MetaController)
    .use(AnalyticsController)
    .use(AudienceController)
    .use(LeadController)
    .use(CreativeController)
    .use(TrackingHealthController)
    .use(AlertsController)
    .use(InsightController)
    .use(ExplanationController)
    .use(SearchController)
    .use(ReportsController)
    .use(SettingsController)
    .use(MetricsController)
    .use(SourcesController)
    // Registered last and unauthenticated: `/api/healthz` and `/api/readyz` must answer even when
    // the auth layer or a dependency is the thing that is broken.
    .use(HealthController);