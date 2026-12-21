import type { CliName } from "./model/provider.ts";

export type Usage = {
  provider: "openai" | "anthropic" | "google" | "azure" | "other" | CliName;
  model: string;
  role: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** "subscription": a local CLI on the user's plan (costUsd is 0). Absent means API billing. */
  billing?: "api" | "subscription";
};

export type PriceTable = Record<string, { input: number; cachedInput: number; output: number }>;

const warned = new Set<string>();

export function estimateCostUsd(u: Omit<Usage, "costUsd">, prices: PriceTable): number {
  const p = prices[u.model];
  if (!p) {
    if (!warned.has(u.model)) {
      warned.add(u.model);
      console.warn(`[diffy] no price configured for model ${u.model}; counting its cost as $0`);
    }
    return 0;
  }
  const cached = Math.min(u.cachedInputTokens, u.inputTokens);
  const uncached = u.inputTokens - cached;
  return (uncached * p.input + cached * p.cachedInput + u.outputTokens * p.output) / 1_000_000;
}

export function sumUsage(items: Usage[]): { totalCostUsd: number; subscriptionCalls: number; byRole: Record<string, { calls: number; costUsd: number }> } {
  const byRole: Record<string, { calls: number; costUsd: number }> = {};
  let totalCostUsd = 0;
  let subscriptionCalls = 0;
  for (const u of items) {
    totalCostUsd += u.costUsd;
    if (u.billing === "subscription") subscriptionCalls += 1;
    const r = (byRole[u.role] ??= { calls: 0, costUsd: 0 });
    r.calls += 1;
    r.costUsd += u.costUsd;
  }
  return { totalCostUsd, subscriptionCalls, byRole };
}

/** "$1.23", "subscription" when every call ran on a CLI subscription, or "$0.40 + subscription" when mixed. */
export function formatCost(items: Usage[]): string {
  const { totalCostUsd, subscriptionCalls } = sumUsage(items);
  const dollars = `$${totalCostUsd.toFixed(2)}`;
  if (subscriptionCalls === 0) return dollars;
  return subscriptionCalls === items.length ? "subscription" : `${dollars} + subscription`;
}
