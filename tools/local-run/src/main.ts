#!/usr/bin/env -S npx tsx
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CLI_NAMES, cliProviderRefusal, formatCost, loadConfig, reviewedByLine, reviewModeLabel, SEVERITY_ICON, SEVERITY_LABEL, type CliName } from "@diffy/core";
import { listReviewers } from "./reviewer.ts";
import { detectLocal, runLocal, type ReviewerChoice } from "./run.ts";

const USAGE =
  "usage: pnpm local-run --repo <path> [--base main] [--head HEAD] [--json] [--reviewer auto|api|claude-code|codex|copilot|devin] [--written-with <family,…>] [--detect-only] | --list-reviewers   (spends model tokens or subscription quota)";

/** --reviewer wins, then DIFFY_PROVIDER, then automatic selection. */
function reviewerChoice(override?: string): ReviewerChoice {
  const p = process.env.DIFFY_PROVIDER;
  const v = override ?? (!p ? "auto" : cliProviderRefusal(process.env) ? p : "api");
  if (v === "auto" || v === "api" || CLI_NAMES.includes(v as CliName)) return v as ReviewerChoice;
  console.error(`unknown reviewer ${v}\n${USAGE}`);
  process.exit(2);
}

async function main() {
  // Not node's --env-file-if-exists: its "not found" notice lands in the desktop app's progress log.
  const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      repo: { type: "string" },
      base: { type: "string", default: "main" },
      head: { type: "string", default: "HEAD" },
      branch: { type: "string" },
      json: { type: "boolean", default: false },
      reviewer: { type: "string" },
      "written-with": { type: "string" },
      "project-written-with": { type: "string" },
      "detect-only": { type: "boolean", default: false },
      "list-reviewers": { type: "boolean", default: false },
    },
  });
  if (values["list-reviewers"]) {
    console.log(JSON.stringify(await listReviewers(process.env)));
    return;
  }
  if (!values.repo) {
    console.error(USAGE);
    process.exit(2);
  }
  const families = (s: string | undefined) => (s ? s.split(",").map((f) => f.trim()).filter(Boolean) : undefined);

  // pnpm runs this from tools/local-run; resolve --repo against where the user typed the command.
  const repo = resolve(process.env.INIT_CWD ?? process.cwd(), values.repo);
  const writtenWith = families(values["written-with"]);
  const projectWrittenWith = families(values["project-written-with"]);
  const target = { repo, base: values.base, head: values.head, branch: values.branch, writtenWith, projectWrittenWith };
  if (values["detect-only"]) {
    console.log(JSON.stringify(await detectLocal(target)));
    return;
  }
  const reviewer = reviewerChoice(values.reviewer);
  if (reviewer === "api") loadConfig(process.env).warnings.forEach((w) => console.warn(`[diffy] ${w}`));
  const outcome = await runLocal({ ...target, reviewer });
  const reviewedBy = outcome.reviewer ? reviewedByLine(outcome.reviewer, outcome.authorship) : undefined;
  const costLabel = formatCost(outcome.usage);
  if (values.json) {
    console.log(JSON.stringify({ ...outcome, reviewedBy, costLabel }, null, 2));
  } else {
    if (reviewedBy) console.log(`\n${reviewedBy}`);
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
    console.log(`\ncost: ${costLabel} · ${Math.round(outcome.durationMs / 1000)}s · see it in the dashboard (pnpm dashboard)`);
  }
}

main().catch((err: unknown) => {
  // The Rust side looks for "[diffy] error: " to tell the reason from progress and warnings.
  console.error(`[diffy] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
