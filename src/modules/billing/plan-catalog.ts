export const PLAN_V1 = {
    STARTER: {
        priceIdr: 149_000,
        workspaces: 1,
        audienceUnits: 1000,
        creativeSlots: 10,
        multiClient: false,
        maxDailyLogicalCallsPerWorkspace: 2,
    },
    GROWTH: {
        priceIdr: 299_000,
        workspaces: 1,
        audienceUnits: 4500,
        creativeSlots: 25,
        multiClient: false,
        maxDailyLogicalCallsPerWorkspace: 2,
    },
    AGENCY: {
        priceIdr: 449_000,
        workspaces: 4,
        audienceUnits: 4000,
        creativeSlots: 40,
        multiClient: true,
        maxDailyLogicalCallsPerWorkspace: 2,
    },
    TRIAL: {
        priceIdr: 0,
        workspaces: 1,
        audienceUnits: 100,
        creativeSlots: 3,
        multiClient: false,
        maxDailyLogicalCallsPerWorkspace: 2,
    },
} as const;

export type PlanCode = keyof typeof PLAN_V1;

export const ADDONS_V1 = {
    AUDIENCE_TOPUP: {
        priceIdr: 59_000,
        units: 1000,
        validDays: 30,
        recurring: false,
    },
    AGENCY_WORKSPACE: {
        priceIdr: 99_000,
        workspaces: 1,
        units: 1000,
        creatives: 10,
        recurring: true,
    },
} as const;

export type AddonSku = keyof typeof ADDONS_V1;

export const ANALYSIS_POLICY_V1 = {
    version: "v1",
    minInboundBubbles: 2,
    refreshIntervalSeconds: 86_400,
    metrics: {maxInput: 4000, maxOutputIncludingThinking: 800},
    creative: {maxInput: 5000, maxOutputIncludingThinking: 400},
    audience: {inputPerUnit: 1500, outputPerUnit: 300},
} as const;

/**
 * Calculates audience quota units required for given token counts.
 * Uses MAX of ceiling divisions: Math.max(1, ceil(input / 1500), ceil(output / 300)).
 */
export function unitsFor(inputTokens: number, outputAndThinkingTokens: number): number {
    for (const n of [inputTokens, outputAndThinkingTokens]) {
        if (!Number.isSafeInteger(n) || n < 0) {
            throw new Error("INVALID_TOKEN_COUNT");
        }
    }
    return Math.max(
        1,
        Math.ceil(inputTokens / ANALYSIS_POLICY_V1.audience.inputPerUnit),
        Math.ceil(outputAndThinkingTokens / ANALYSIS_POLICY_V1.audience.outputPerUnit)
    );
}

/**
 * Baseline simulation cost per 1M tokens in microUSD.
 * Input: $0.25 / 1M = 0.25 microUSD/token.
 * Output: $1.50 / 1M = 1.50 microUSD/token.
 */
export function estimateCostMicroUsd(inputTokens: number, outputTokens: number, thinkingTokens = 0): number {
    const inputMicro = Math.round(inputTokens * 0.25);
    const outputMicro = Math.round((outputTokens + thinkingTokens) * 1.5);
    return inputMicro + outputMicro;
}
