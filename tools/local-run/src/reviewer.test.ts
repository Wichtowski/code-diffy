import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewedByLine, type Availability, type Commit } from "@diffy/core";
import { pickReviewer, readCommits } from "./reviewer.ts";

const up = (name: Availability["name"]): Availability => ({ name, installed: true, loggedIn: true, version: "9.9.9" });
const down = (name: Availability["name"], reason: string): Availability => ({ name, installed: true, loggedIn: false, version: "9.9.9", reason });
const claudeCommit: Commit = { author: "Ada", email: "a@x", message: "feat\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" };
const plain: Commit = { author: "Ada", email: "a@x", message: "feat" };

test("Claude-written commits are reviewed by Codex when both CLIs are logged in", () => {
  const r = pickReviewer({ env: {}, commits: [claudeCommit], reviewer: "auto", availability: [up("claude-code"), up("codex")] });
  assert.equal(r.reviewer?.cli, "codex");
  assert.equal(r.authorship.source, "detected");
  assert.deepEqual(r.authorship.families, ["anthropic"]);
});

test("with only Claude Code logged in, Claude-written code gets a labelled same-family review", () => {
  const r = pickReviewer({ env: {}, commits: [claudeCommit], reviewer: "auto", availability: [up("claude-code"), down("codex", "Codex is not logged in")] });
  assert.equal(r.reviewer?.cli, "claude-code");
  assert.equal(r.reviewer?.sameFamily, true);
});

test("forcing a CLI that is not available is an error naming it", () => {
  const r = pickReviewer({ env: {}, commits: [plain], reviewer: "devin", availability: [up("codex"), down("devin", "Devin is not logged in")] });
  assert.match(r.error ?? "", /Devin is not available: Devin is not logged in/);
  assert.equal(r.reviewer, null);
});

test("a picked family is used when nothing is detected, and steers the reviewer away from it", () => {
  const r = pickReviewer({ env: {}, commits: [plain], writtenWith: ["openai"], reviewer: "auto", availability: [up("claude-code"), up("codex")] });
  assert.equal(r.authorship.source, "picked");
  assert.equal(r.reviewer?.cli, "claude-code");
});

test("the project's setting is used when nothing is detected or picked", () => {
  const r = pickReviewer({ env: {}, commits: [plain], projectWrittenWith: ["anthropic"], reviewer: "auto", availability: [up("claude-code"), up("codex")] });
  assert.equal(r.authorship.source, "project");
  assert.equal(r.reviewer?.cli, "codex");
});

test("Copilot is not picked unless DIFFY_COPILOT=1", () => {
  const r = pickReviewer({ env: {}, commits: [claudeCommit], reviewer: "auto", availability: [up("claude-code"), up("copilot")] });
  assert.equal(r.reviewer?.cli, "claude-code");
});

test("no CLI available gives no reviewer and no error (the API path decides)", () => {
  const r = pickReviewer({ env: {}, commits: [plain], reviewer: "auto", availability: [] });
  assert.equal(r.reviewer, null);
  assert.equal(r.error, undefined);
});

test("readCommits returns authors and full messages with trailers", async () => {
  const repo = mkdtempSync(join(tmpdir(), "diffy-commits-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "a@x" } }).toString().trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a"), "1");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "a"), "2");
  git("commit", "-q", "-am", "one\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>");
  writeFileSync(join(repo, "a"), "3");
  git("commit", "-q", "-am", "two");
  const commits = await readCommits(repo, base, git("rev-parse", "HEAD"));
  assert.equal(commits.length, 2);
  assert.equal(commits[0]!.author, "Ada");
  assert.ok(commits.some((c) => c.message.includes("noreply@anthropic.com")));
  assert.ok(commits.every((c) => /^[0-9a-f]{40}$/.test(c.sha ?? "")));
});

test("reviewedByLine names the reviewer, the authors and where the authorship came from", () => {
  const reviewer = { cli: "codex" as const, family: "openai" as const, models: { small: "a", medium: "b", large: "gpt-6.2-astra" }, sameFamily: false, authorsKnown: true };
  const authorship = { families: ["anthropic" as const], models: [], source: "detected" as const, evidence: ["e1", "e2"] };
  assert.equal(reviewedByLine(reviewer, authorship), "reviewed by Codex (openai gpt-6.2-astra) · code by anthropic (detected: 2 markers)");
  assert.equal(reviewedByLine({ ...reviewer, sameFamily: true }, { ...authorship, families: ["openai"] }), "reviewed by Codex (openai gpt-6.2-astra) · code by openai (detected: 2 markers) · same family");
  assert.equal(reviewedByLine({ ...reviewer, authorsKnown: false }, { families: [], models: [], source: "unknown", evidence: [] }), "reviewed by Codex (openai gpt-6.2-astra) · author unknown");
  assert.equal(reviewedByLine(reviewer, { families: ["google"], models: [], source: "picked", evidence: [] }), "reviewed by Codex (openai gpt-6.2-astra) · code by google (picked)");
});

test("a broken DIFFY_CLI_MODELS is reported and the default models still review", () => {
  const r = pickReviewer({ env: { DIFFY_CLI_MODELS: "{oops" }, commits: [], reviewer: "auto", availability: [up("codex")] });
  assert.match(r.warnings.join(), /DIFFY_CLI_MODELS is not valid JSON/);
  assert.equal(r.reviewer?.cli, "codex");
});
