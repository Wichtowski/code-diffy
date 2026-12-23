#!/usr/bin/env -S npx tsx
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CLI_NAMES, cliProviderRefusal, formatCost, loadConfig, reviewModeLabel, SEVERITY_ICON, SEVERITY_LABEL, type CliName } from "@diffy/core";
import { reviewedByLine } from "./reviewer.ts";
import { detectLocal, runLocal, type ReviewerChoice } from "./run.ts";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    repo: { type: "string" },
    base: { type: "string", default: "main" },
    head: { type: "string", default: "HEAD" },
    json: { type: "boolean", default: false },
    reviewer: { type: "string" },
    "written-with": { type: "string" },
    "project-written-with": { type: "string" },
    "detect-only": { type: "boolean", default: false },
  },
});
const USAGE =
  "usage: pnpm local-run --repo <path> [--base main] [--head HEAD] [--json] [--reviewer auto|api|claude-code|codex|copilot|devin] [--written-with <family,…>] [--detect-only]   (spends model tokens or subscription quota)";
if (!values.repo) {
  console.error(USAGE);
  process.exit(2);
}
const families = (s: string | undefined) => (s ? s.split(",").map((f) => f.trim()).filter(Boolean) : undefined);

/** --reviewer wins; else DIFFY_PROVIDER (auto or a CLI name → that; openai/anthropic → API keys); unset → auto. */
function reviewerChoice(): ReviewerChoice {
  const p = process.env.DIFFY_PROVIDER;
  const v = values.reviewer ?? (!p ? "auto" : cliProviderRefusal(process.env) ? p : "api");
  if (v === "auto" || v === "api" || CLI_NAMES.includes(v as CliName)) return v as ReviewerChoice;
  console.error(`unknown reviewer ${v}\n${USAGE}`);
  process.exit(2);
}

// pnpm runs this from tools/local-run; resolve --repo against where the user typed the command.
const repo = resolve(process.env.INIT_CWD ?? process.cwd(), values.repo);
const writtenWith = families(values["written-with"]);
const projectWrittenWith = families(values["project-written-with"]);
if (values["detect-only"]) {
  console.log(JSON.stringify({ authorship: await detectLocal({ repo, base: values.base!, head: values.head!, writtenWith, projectWrittenWith }) }));
  process.exit(0);
}
const reviewer = reviewerChoice();
if (reviewer === "api") loadConfig(process.env).warnings.forEach((w) => console.warn(`[diffy] ${w}`));
const outcome = await runLocal({ repo, base: values.base!, head: values.head!, reviewer, writtenWith, projectWrittenWith });
if (values.json) {
  console.log(JSON.stringify(outcome, null, 2));
} else {
  if (outcome.reviewer && outcome.authorship) console.log(`\n${reviewedByLine(outcome.reviewer, outcome.authorship)}`);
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
  console.log(`\ncost: ${formatCost(outcome.usage)} · ${Math.round(outcome.durationMs / 1000)}s · see it in the dashboard (pnpm dashboard)`);
}
