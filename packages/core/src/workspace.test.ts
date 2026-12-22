import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "./workspace.ts";

test("git never runs hooks, even from a checked-out PR in the main worktree", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "diffy-ws-"));
  try {
    const repo = join(tmp, "r");
    const canary = join(tmp, "hook-ran");
    const sh = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    sh("commit", "-q", "--allow-empty", "-m", "c1");
    sh("switch", "-q", "-c", "evil");
    mkdirSync(join(repo, ".hooks"));
    writeFileSync(join(repo, ".hooks/post-checkout"), `#!/bin/sh\ntouch ${canary}\n`);
    chmodSync(join(repo, ".hooks/post-checkout"), 0o755);
    sh("add", ".");
    sh("commit", "-q", "-m", "hook");
    // The user has the PR checked out (its hooks are now in the main worktree) and reviews something.
    sh("config", "core.hooksPath", ".hooks");

    await git(repo, ["worktree", "add", "--detach", "--quiet", join(tmp, "wt"), "main"]);
    assert.ok(existsSync(join(tmp, "wt")));
    assert.equal(existsSync(canary), false, "the commit's post-checkout hook ran");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
