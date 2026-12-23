import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { CLI_NAMES, diffyPaths, formatCost, loadConfig, sumUsage, type CliName, type ReviewOutcome, type Usage } from "@diffy/core";
import { runLocal, type ReviewerChoice } from "@diffy/local-run";
import { buildEvalRepo } from "./build-repo.ts";
import { scorePr, type ExpectedPr } from "./score.ts";

// Spends model tokens or subscription quota on every case × run. Runs are recorded in the store (dashboard: project local/eval-repo).
const ROOT = resolve(import.meta.dirname, "../../..");
const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: { only: { type: "string" }, runs: { type: "string", default: "1" }, reviewer: { type: "string", default: "auto" }, "written-with": { type: "string" } },
});
const reviewer = values.reviewer as ReviewerChoice;
if (reviewer !== "auto" && reviewer !== "api" && !CLI_NAMES.includes(reviewer as CliName)) throw new Error(`unknown reviewer ${reviewer} (auto, api, ${CLI_NAMES.join(", ")})`);
const writtenWith = values["written-with"]?.split(",").map((f) => f.trim()).filter(Boolean);
const runs = Math.max(1, Number(values.runs));
const only = values.only?.split(",");
const expected = (parseYaml(readFileSync(join(ROOT, "eval/expected.yaml"), "utf8")) as ExpectedPr[]).filter((e) => !only || only.includes(e.id));
if (!expected.length) throw new Error(`no eval case matches --only ${values.only}`);

const outDir = join(ROOT, ".diffy/eval");
mkdirSync(outDir, { recursive: true });
const previous = readdirSync(outDir).filter((f) => f.endsWith(".json")).sort().at(-1);
if (previous) console.log(`previous run ${previous}: ${(JSON.parse(readFileSync(join(outDir, previous), "utf8")) as { cost?: string }).cost ?? "?"}`);

const repo = join(ROOT, ".diffy/eval-repo");
await buildEvalRepo({ root: join(ROOT, "eval"), dest: repo, ids: expected.map((e) => e.id) });
if (reviewer === "api") loadConfig(process.env).warnings.forEach((w) => console.warn(`[diffy] ${w}`));

type Row = { id: string; run: number; score: ReturnType<typeof scorePr>; costUsd: number; usage: Usage[]; status: string; reviewer: string; mode?: string; error?: string };
const rows: Row[] = [];
const reviewerOf = (o: ReviewOutcome) => (o.reviewer ? `${o.reviewer.cli}/${o.reviewer.family}${o.reviewer.sameFamily ? " (same)" : ""}` : "api");
for (const e of expected) {
  for (let run = 1; run <= runs; run++) {
    process.stdout.write(`${e.id} run ${run}/${runs} … `);
    try {
      const outcome = await runLocal({ repo, base: "main", head: `eval/${e.id}`, workdir: diffyPaths(process.env).workdir, reviewer, writtenWith });
      const score = scorePr(e, outcome);
      const costUsd = sumUsage(outcome.usage).totalCostUsd;
      rows.push({ id: e.id, run, score, costUsd, usage: outcome.usage, status: outcome.status, reviewer: reviewerOf(outcome), mode: outcome.plan?.mode });
      console.log(`${score.pass ? "PASS" : "FAIL"} ${score.caught}/${e.expected.length} caught, ${score.falsePositives.length} FP, ${reviewerOf(outcome)}, ${formatCost(outcome.usage)}`);
    } catch (err) {
      rows.push({ id: e.id, run, score: { caught: 0, missed: e.expected.map((x) => x.file), falsePositives: [], parallelOk: null, pass: false }, costUsd: 0, usage: [], status: "error", reviewer: "-", error: (err as Error).message });
      console.log(`ERROR ${(err as Error).message}`);
    }
  }
}

console.log("\nid                    caught   FP  parallel  pass  reviewer                 cost");
for (const e of expected) {
  const r = rows.filter((x) => x.id === e.id);
  const mean = (f: (x: Row) => number) => r.reduce((n, x) => n + f(x), 0) / r.length;
  const fan = e.expectParallel === undefined ? "    -    " : r.every((x) => x.score.parallelOk) ? "    ok   " : "   miss  ";
  const who = [...new Set(r.map((x) => x.reviewer))].join(", ");
  console.log(
    `${e.id.padEnd(22)}${mean((x) => x.score.caught).toFixed(1).padStart(4)}/${e.expected.length}  ${mean((x) => x.score.falsePositives.length).toFixed(1).padStart(4)} ${fan} ${String(r.filter((x) => x.score.pass).length).padStart(2)}/${r.length}  ${who.padEnd(24)} ${formatCost(r.flatMap((x) => x.usage))}`,
  );
}
const cost = formatCost(rows.flatMap((x) => x.usage));
console.log(`\ntotal: ${rows.filter((x) => x.score.pass).length}/${rows.length} passed · ${cost}`);
const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ reviewer, writtenWith, cost, totalCostUsd: rows.reduce((n, x) => n + x.costUsd, 0), rows }, null, 2));
console.log(`written ${file} · runs are visible in the dashboard under local/eval-repo`);
