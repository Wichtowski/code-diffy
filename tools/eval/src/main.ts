import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { diffyPaths, loadOrgConfig, sumUsage, type ReviewOutcome } from "@diffy/core";
import { runLocal } from "@diffy/local-run";
import { scorePr, type ExpectedPr } from "./score.ts";

// Spends real model tokens on every PR × run. Runs are recorded in the store (dashboard: project local/azulejo-api).
const ROOT = resolve(import.meta.dirname, "../../..");
const { values } = parseArgs({ args: process.argv.slice(2).filter((a) => a !== "--"), options: { only: { type: "string" }, runs: { type: "string", default: "1" } } });
const runs = Math.max(1, Number(values.runs));
const expected = (parseYaml(readFileSync(join(ROOT, "demo/expected.yaml"), "utf8")) as ExpectedPr[]).filter((e) => !values.only || e.id === values.only);
if (!expected.length) throw new Error(`no demo PR matches --only ${values.only}`);

const outDir = join(ROOT, ".diffy/eval");
mkdirSync(outDir, { recursive: true });
const previous = readdirSync(outDir).filter((f) => f.endsWith(".json")).sort().at(-1);
if (previous) console.log(`previous run ${previous}: $${(JSON.parse(readFileSync(join(outDir, previous), "utf8")) as { totalCostUsd: number }).totalCostUsd.toFixed(2)}`);

const repo = join(ROOT, ".diffy/eval-repo/azulejo-api");
execFileSync(join(ROOT, "demo/scripts/build-pr-repo.sh"), [repo, ...expected.map((e) => e.id)], { stdio: ["ignore", "ignore", "inherit"] });
loadOrgConfig(process.env).warnings.forEach((w) => console.warn(`[diffy] ${w}`));
if (!existsSync(repo)) throw new Error("demo repo build failed");

const rows: { id: string; run: number; score: ReturnType<typeof scorePr>; costUsd: number; status: string; mode?: string; error?: string }[] = [];
for (const e of expected) {
  for (let run = 1; run <= runs; run++) {
    process.stdout.write(`${e.id} run ${run}/${runs} … `);
    try {
      const outcome: ReviewOutcome = await runLocal({ repo, base: "main", head: `demo/${e.id}`, workdir: diffyPaths(process.env).workdir });
      const score = scorePr(e, outcome);
      const costUsd = sumUsage(outcome.usage).totalCostUsd;
      rows.push({ id: e.id, run, score, costUsd, status: outcome.status, mode: outcome.plan?.mode });
      console.log(`${score.pass ? "PASS" : "FAIL"} ${score.caught}/${e.expected.length} caught, ${score.falsePositives.length} FP, $${costUsd.toFixed(2)}`);
    } catch (err) {
      rows.push({ id: e.id, run, score: { caught: 0, missed: e.expected.map((x) => x.file), falsePositives: [], parallelOk: null, pass: false }, costUsd: 0, status: "error", error: (err as Error).message });
      console.log(`ERROR ${(err as Error).message}`);
    }
  }
}

console.log("\nid                    caught   FP  parallel  pass  cost");
for (const e of expected) {
  const r = rows.filter((x) => x.id === e.id);
  const mean = (f: (x: (typeof r)[number]) => number) => r.reduce((n, x) => n + f(x), 0) / r.length;
  const fan = e.expectParallel === undefined ? "    -    " : r.every((x) => x.score.parallelOk) ? "    ok   " : "   miss  ";
  console.log(`${e.id.padEnd(22)}${mean((x) => x.score.caught).toFixed(1).padStart(4)}/${e.expected.length}  ${mean((x) => x.score.falsePositives.length).toFixed(1).padStart(4)} ${fan} ${String(r.filter((x) => x.score.pass).length).padStart(2)}/${r.length}  $${mean((x) => x.costUsd).toFixed(2)}`);
}
const totalCostUsd = rows.reduce((n, x) => n + x.costUsd, 0);
console.log(`\ntotal: ${rows.filter((x) => x.score.pass).length}/${rows.length} passed · $${totalCostUsd.toFixed(2)}`);
const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ totalCostUsd, rows }, null, 2));
console.log(`written ${file} · runs are visible in the dashboard under local/azulejo-api`);
