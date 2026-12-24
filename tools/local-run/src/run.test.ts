import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSqliteStore } from "@diffy/store-sqlite";
import { detectLocal, runLocal } from "./run.ts";

test("a full refname still counts as the branch for authorship", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "diffy-run-"));
  try {
    const repo = join(tmp, "r");
    const sh = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    sh("commit", "-q", "--allow-empty", "-m", "base");
    sh("switch", "-q", "-c", "claude/feature");
    sh("commit", "-q", "--allow-empty", "-m", "no markers here");
    sh("switch", "-q", "main");
    sh("update-ref", "refs/remotes/origin/claude/feature", "claude/feature");
    for (const head of ["claude/feature", "refs/heads/claude/feature", "refs/remotes/origin/claude/feature"]) {
      const { authorship: a } = await detectLocal({ repo, base: "main", head });
      assert.deepEqual(a.families, ["anthropic"], head);
      assert.equal(a.source, "detected", head);
    }
    const { headSha, branch } = await detectLocal({ repo, base: "main", head: "refs/heads/claude/feature" });
    sh("branch", "-D", "claude/feature");
    const result = await runLocal({ repo, base: "main", head: headSha, branch, store: createSqliteStore(":memory:"), workdir: tmp, providers: {} });
    assert.equal(result.status, "skipped"); // Empty commit. No model or CLI calls.
    assert.deepEqual(result.authorship?.families, ["anthropic"]);
    assert.equal(result.authorship?.source, "detected");
    await assert.rejects(detectLocal({ repo, base: "gone", head: "main" }), /no branch or commit "gone"/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
