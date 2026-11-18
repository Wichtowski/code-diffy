#!/usr/bin/env -S npx tsx
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadOrgConfig, reviewModeLabel, SEVERITY_ICON, SEVERITY_LABEL, sumUsage } from "@diffy/core";
import { runLocal } from "./run.ts";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: { repo: { type: "string" }, base: { type: "string", default: "main" }, head: { type: "string", default: "HEAD" }, json: { type: "boolean", default: false } },
});
if (!values.repo) {
  console.error("usage: pnpm local-run --repo <path> [--base main] [--head HEAD] [--json]   (spends model tokens)");
  process.exit(2);
}

loadOrgConfig(process.env).warnings.forEach((w) => console.warn(`[diffy] ${w}`));
// pnpm runs this from tools/local-run; resolve --repo against where the user typed the command.
const repo = resolve(process.env.INIT_CWD ?? process.cwd(), values.repo);
const outcome = await runLocal({ repo, base: values.base!, head: values.head! });
if (values.json) {
  console.log(JSON.stringify(outcome, null, 2));
} else {
  console.log(`\nstatus: ${outcome.status}${outcome.note ? ` — ${outcome.note}` : ""}`);
  if (outcome.plan) {
    console.log(`plan: ${reviewModeLabel(outcome.plan.mode, outcome.plan.units.length)} — ${outcome.plan.rationale}`);
    for (const u of outcome.plan.units) console.log(`  ${u.ok ? "✓" : "✗"} ${u.id} [${u.tier}] ${u.question} (${u.skills.join(", ")})`);
  }
  if (outcome.skillsUsed.length) console.log(`skills loaded: ${outcome.skillsUsed.join(", ")}`);
  for (const layer of ["concept", "line"] as const) {
    const fs = outcome.findings.filter((f) => f.layer === layer);
    if (!fs.length) continue;
    console.log(`\n${layer === "concept" ? "Questions about the approach" : "Line-level"}:`);
    for (const f of fs) console.log(`  ${SEVERITY_ICON[f.severity]} ${SEVERITY_LABEL[f.severity]}: ${f.title}  ${f.file}${f.line ? `:${f.line}` : ""}${f.skill ? `  [${f.skill}]` : ""}\n     ${f.body.replace(/\n/g, "\n     ")}`);
  }
  if (outcome.notReviewed.length) console.log(`\nnot reviewed: ${outcome.notReviewed.join(", ")}`);
  console.log(`\ncost: $${sumUsage(outcome.usage).totalCostUsd.toFixed(2)} · ${Math.round(outcome.durationMs / 1000)}s · see it in the dashboard (pnpm dashboard)`);
}
