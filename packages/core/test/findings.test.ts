import { describe, expect, it } from "vitest";
import { FindingSchema, estimateCostUsd, sumUsage, type Usage } from "../src/index.ts";

const base = {
  layer: "concept" as const,
  severity: "warning" as const,
  file: "src/a.ts",
  title: "Bypasses repository layer",
  body: "Is this intentional?",
  evidence: [{ file: "src/a.ts", line: 3 }],
};

describe("FindingSchema", () => {
  it("accepts a concept finding with evidence", () => {
    expect(FindingSchema.safeParse({ id: "F1", ...base }).success).toBe(true);
  });
  it("rejects an unknown severity", () => {
    expect(FindingSchema.safeParse({ id: "F1", ...base, severity: "critical" }).success).toBe(false);
  });
  it("rejects a missing title", () => {
    const { title: _t, ...rest } = base;
    expect(FindingSchema.safeParse({ id: "F1", ...rest }).success).toBe(false);
  });
});

describe("cost", () => {
  const prices = { m: { input: 2, cachedInput: 0.5, output: 8 } };
  const u = { provider: "openai" as const, model: "m", role: "verify", inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 };
  it("bills cached input at the cached rate", () => {
    expect(estimateCostUsd(u, prices)).toBeCloseTo(2.2, 10);
  });
  it("prices unknown models at 0", () => {
    expect(estimateCostUsd({ ...u, model: "nope" }, prices)).toBe(0);
  });
  it("sums usage by role", () => {
    const a: Usage = { ...u, costUsd: 1 };
    const b: Usage = { ...u, role: "analysis", costUsd: 0.5 };
    const s = sumUsage([a, a, b]);
    expect(s.totalCostUsd).toBeCloseTo(2.5, 10);
    expect(s.byRole["verify"]).toEqual({ calls: 2, costUsd: 2 });
    expect(s.byRole["analysis"]).toEqual({ calls: 1, costUsd: 0.5 });
  });
});
