import {pgEnum} from "drizzle-orm/pg-core";

export const userRoleEnum = pgEnum("role", ["ADMIN", "VIEWER"]);

export const userTokenTypeEnum = pgEnum("token_type", [
    "EMAIL_VERIFICATION",
    "PASSWORD_RESET",
]);

export const waSessionStatusEnum = pgEnum("session-status", [
    "created",
    "initializing",
    "qr_ready",
    "authenticating",
    "ready",
    "disconnected",
    "action_required",
    "failed",
]);

export const leadTemperatureEnum = pgEnum("lead_temperature", [
    "COLD",
    "WARM",
    "HOT",
]);

export const leadStageEnum = pgEnum("lead_stage", [
    "CHAT_STARTED",
    "REPLIED",
    "QUALIFIED",
    "CLOSING",
    "CLOSED",
]);

export const waChannelEnum = pgEnum("wa_channel", ["OPENWA", "CLOUD"]);

export const explanationStateEnum = pgEnum("explanation_state", [
    "PENDING",
    "READY",
    "FALLBACK",
    "UNAVAILABLE",
]);

export const messageDirectionEnum = pgEnum("message_direction", [
    "INBOUND",
    "OUTBOUND",
]);

export const insightLevelEnum = pgEnum("insight_level", [
    "account",
    "campaign",
    "adset",
    "ad",
]);

export const alertLevelEnum = pgEnum("alert_level", [
    "INFO",
    "WARNING",
    "CRITICAL",
]);

export const alertStatusEnum = pgEnum("alert_status", [
    "ACTIVE",
    "DONE",
    "SNOOZED",
]);

export const syncRunStatusEnum = pgEnum("sync_run_status", [
    "RUNNING",
    "SUCCESS",
    "FAILED",
]);

export const planCodeEnum = pgEnum("plan_code", [
    "STARTER",
    "GROWTH",
    "AGENCY",
    "TRIAL",
]);

export const subscriptionStateEnum = pgEnum("subscription_state", [
    "TRIALING",
    "ACTIVE",
    "PAST_DUE",
    "SUSPENDED",
    "EXPIRED",
    "CANCELED",
]);

export const quotaResourceEnum = pgEnum("quota_resource", [
    "AUDIENCE_UNIT",
    "CREATIVE_SLOT",
]);

export const quotaGrantSourceEnum = pgEnum("quota_grant_source", [
    "INCLUDED",
    "TOPUP",
    "ADDON",
    "COMPENSATION",
    "MIGRATION",
]);

export const reservationStateEnum = pgEnum("reservation_state", [
    "PENDING",
    "DISPATCHED",
    "SETTLED",
    "RELEASED",
    "RECONCILE_REQUIRED",
]);

export const usageLedgerTypeEnum = pgEnum("usage_ledger_type", [
    "GRANT",
    "RESERVE",
    "CONSUME",
    "RELEASE",
    "REVOKE",
    "EXPIRE",
]);

export const dailyRefreshKindEnum = pgEnum("daily_refresh_kind", [
    "ADS_METRICS",
    "LP_EVENTS",
]);

export const aiAttemptStatusEnum = pgEnum("ai_attempt_status", [
    "SUCCESS",
    "FAILED",
    "RECONCILE_REQUIRED",
]);
