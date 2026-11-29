import {describe, expect, it} from "bun:test";
import {estimateCostMicroUsd, unitsFor} from "@/modules/billing/plan-catalog";

describe("Plan Catalog & Units Calculation (Spec Section 5.2)", () => {
    it("calculates exact units for baseline token combinations", () => {
        expect(unitsFor(600, 150)).toBe(1);
        expect(unitsFor(1500, 300)).toBe(1);
        expect(unitsFor(1501, 150)).toBe(2);
        expect(unitsFor(900, 301)).toBe(2);
        expect(unitsFor(2500, 400)).toBe(2);
        expect(unitsFor(4800, 650)).toBe(4);
    });

    it("throws INVALID_TOKEN_COUNT on invalid numbers", () => {
        expect(() => unitsFor(-1, 100)).toThrow("INVALID_TOKEN_COUNT");
        expect(() => unitsFor(100, -5)).toThrow("INVALID_TOKEN_COUNT");
        expect(() => unitsFor(1.5, 100)).toThrow("INVALID_TOKEN_COUNT");
    });

    it("estimates provider cost in microUSD", () => {
        // 1000 input ($0.25/1M => 250 microUSD), 200 output ($1.50/1M => 300 microUSD) -> 550
        expect(estimateCostMicroUsd(1000, 200, 0)).toBe(550);
    });
});
