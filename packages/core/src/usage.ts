import type { ApiProvider, CliName } from "./model/provider.ts";

export type Usage = {
  provider: ApiProvider | CliName;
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

export type UsageTotals = { costUsd: number; calls: number; subscriptionCalls: number };

export function sumTotals(rows: UsageTotals[]): UsageTotals {
  const total = { costUsd: 0, calls: 0, subscriptionCalls: 0 };
  for (const row of rows) {
    total.costUsd += row.costUsd;
    total.calls += row.calls;
    total.subscriptionCalls += row.subscriptionCalls;
  }
  return total;
}

export function sumUsage(items: Usage[]) {
  const byRole: Record<string, UsageTotals> = Object.create(null);
  for (const u of items) {
    const r = (byRole[u.role] ??= { calls: 0, costUsd: 0, subscriptionCalls: 0 });
    r.calls += 1;
    r.costUsd += u.costUsd;
    if (u.billing === "subscription") r.subscriptionCalls += 1;
  }
  return { ...sumTotals(Object.values(byRole)), byRole };
}

/** "$1.23", "subscription" for CLI calls, or "$0.40 + subscription" when mixed. */
export function formatCost(items: Usage[] | UsageTotals): string {
  const { costUsd, calls, subscriptionCalls } = Array.isArray(items) ? sumUsage(items) : items;
  const dollars = `$${costUsd.toFixed(2)}`;
  if (subscriptionCalls === 0) return dollars;
  return subscriptionCalls === calls ? "subscription" : `${dollars} + subscription`;
}
