import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildEvalRepo } from "./build-repo.ts";

const ROOT = resolve(import.meta.dirname, "../../../eval");

test("builds main from the base and one branch per case with the case's commit message and author", async () => {
  const dest = join(mkdtempSync(join(tmpdir(), "diffy-eval-")), "repo");
  const branches = await buildEvalRepo({ root: ROOT, dest });
  assert.deepEqual(branches.sort(), ["eval/bypass-repository", "eval/clean-refactor", "eval/missing-await", "eval/off-by-one", "eval/sql-injection"]);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dest }).toString();
  assert.notEqual(git("show", "eval/missing-await:src/orders/service.ts"), git("show", "main:src/orders/service.ts"));
  assert.match(git("log", "-1", "--format=%B", "eval/missing-await"), /noreply@anthropic\.com/);
  assert.match(git("log", "-1", "--format=%an", "eval/bypass-repository"), /^devin-ai-integration\[bot\]/);
  assert.ok(git("diff", "--stat", "main", "eval/clean-refactor").trim().length > 0);
  assert.equal(git("rev-list", "--count", "main..eval/off-by-one").trim(), "1");
});

test("ids limit the cases built", async () => {
  const dest = join(mkdtempSync(join(tmpdir(), "diffy-eval-")), "repo");
  assert.deepEqual(await buildEvalRepo({ root: ROOT, dest, ids: ["off-by-one"] }), ["eval/off-by-one"]);
});
