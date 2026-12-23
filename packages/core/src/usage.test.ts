import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCost, sumUsage, type Usage } from "./usage.ts";

const api = (costUsd: number): Usage => ({ provider: "openai", model: "m", role: "r", inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, costUsd });
const sub = (): Usage => ({ provider: "codex", model: "gpt-6-luna", role: "r", inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, costUsd: 0, billing: "subscription" });

test("formatCost prints dollars for API calls", () => {
  assert.equal(formatCost([]), "$0.00");
  assert.equal(formatCost([api(0.25), api(0.5)]), "$0.75");
});

test("formatCost says subscription instead of $0.00 when every call was on a subscription", () => {
  assert.equal(formatCost([sub()]), "subscription");
});

test("formatCost shows both when API and subscription calls are mixed", () => {
  assert.equal(formatCost([api(0.4), sub()]), "$0.40 + subscription");
});

test("sumUsage counts subscription calls", () => {
  assert.equal(sumUsage([api(1), sub(), sub()]).subscriptionCalls, 2);
});
