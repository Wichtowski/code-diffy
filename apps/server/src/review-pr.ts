// One-off review of any PR you can read, without a webhook: pnpm review-pr <owner/repo> <number> [--delta]
// Uses the same pipeline as the server, posts the review as your gh user (personal-token mode), records the run.
import { execFileSync } from "node:child_process";
import { cliProviderRefusal, createProviders, diffyPaths, loadConfig, runPipeline, sumUsage } from "@diffy/core";
import { createSqliteStore } from "@diffy/store-sqlite";
import { createGithubTokenAdapter } from "@diffy/vcs-github";

const refusal = cliProviderRefusal(process.env);
if (refusal) {
  console.error(`[diffy] ${refusal}`);
  process.exit(1);
}

const args = process.argv.slice(2).filter((a) => a !== "--");
const [projectId, num] = args;
if (!projectId?.includes("/") || !num || Number.isNaN(Number(num))) {
  console.error("usage: pnpm review-pr <owner/repo> <number> [--delta]   (spends model tokens, posts a review)");
  process.exit(2);
}
const { config: orgConfig, warnings } = loadConfig(process.env);
warnings.forEach((w) => console.warn(`[diffy] ${w}`));
const paths = diffyPaths(process.env);
const store = createSqliteStore(paths.dbPath);
const token = process.env.GITHUB_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
const vcs = createGithubTokenAdapter(token);
await store.upsertProject({ id: projectId, installationId: 0 });

console.log(`[diffy] reviewing ${projectId}#${num} …`);
const outcome = await runPipeline(
  { projectId, installationId: 0, prNumber: Number(num), mode: args.includes("--delta") ? "delta" : "full", trigger: "manual" },
  { vcs, store, providers: createProviders(process.env, orgConfig.prices), orgConfig, workdir: paths.workdir, publicUrl: process.env.DIFFY_PUBLIC_URL },
);
if (outcome === "already_running") {
  console.log("[diffy] a review of this commit is already running");
} else {
  console.log(`[diffy] ${outcome.status}${outcome.note ? ` — ${outcome.note}` : ""}: ${outcome.findings.length} findings, $${sumUsage(outcome.usage).totalCostUsd.toFixed(2)}, ${Math.round(outcome.durationMs / 1000)}s, plan ${outcome.plan?.mode ?? "-"}`);
  for (const f of outcome.findings) console.log(`  ${f.severity.padEnd(8)} ${f.layer.padEnd(7)} ${f.file}:${f.line ?? "-"}  ${f.title}`);
}
