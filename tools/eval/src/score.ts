import type { Finding, ReviewOutcome } from "@diffy/core";

export type ExpectedItem = { layer: "line" | "concept"; file: string; lineRange: [number, number]; keywords: string[] };
export type ExpectedPr = { id: string; expected: ExpectedItem[]; maxFalsePositives: number; expectFanout?: boolean };
export type PrScore = { caught: number; missed: string[]; falsePositives: Finding[]; fanoutOk: boolean | null; pass: boolean };

const TOLERANCE = 3;

function matches(e: ExpectedItem, f: Finding): boolean {
  if (f.file !== e.file) return false;
  const lines = [f.line, ...f.evidence.filter((x) => x.file === e.file).map((x) => x.line)].filter((n): n is number => typeof n === "number");
  const inRange = lines.some((n) => n >= e.lineRange[0] - TOLERANCE && n <= e.lineRange[1] + TOLERANCE);
  if (!inRange) return false;
  const text = `${f.title} ${f.body}`.toLowerCase();
  return f.layer === e.layer || e.keywords.some((k) => text.includes(k.toLowerCase()));
}

/** One-to-one matching of findings to planted issues; unmatched warning/risk findings are false positives. */
export function scorePr(e: ExpectedPr, outcome: ReviewOutcome): PrScore {
  const used = new Set<Finding>();
  const missed: string[] = [];
  for (const item of e.expected) {
    const hit = outcome.findings.find((f) => !used.has(f) && matches(item, f));
    if (hit) used.add(hit);
    else missed.push(`${item.layer} ${item.file}:${item.lineRange.join("-")} (${item.keywords[0] ?? ""})`);
  }
  const falsePositives = outcome.findings.filter((f) => !used.has(f) && f.severity !== "info");
  const fanoutOk = e.expectFanout === undefined ? null : (outcome.plan?.mode === "fanout") === e.expectFanout;
  return { caught: used.size, missed, falsePositives, fanoutOk, pass: missed.length === 0 && falsePositives.length <= e.maxFalsePositives && fanoutOk !== false };
}
