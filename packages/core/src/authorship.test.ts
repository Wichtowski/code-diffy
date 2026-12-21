import assert from "node:assert/strict";
import { test } from "node:test";
import { detectAuthors, resolveAuthorship, type Commit } from "./authorship.ts";

const human: Commit = { author: "Ada", email: "ada@example.com", message: "fix: thing" };
const claude: Commit = { author: "Ada", email: "ada@example.com", message: "feat: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" };
const codex: Commit = { author: "Ada", email: "ada@example.com", message: "fix: y\n\nCo-authored-by: Codex <noreply@openai.com>" };

test("a Claude co-author trailer marks the change as anthropic and names the model", () => {
  const d = detectAuthors({ commits: [claude] });
  assert.deepEqual(d.families, ["anthropic"]);
  assert.deepEqual(d.models, ["claude-opus-5-5"]);
  assert.equal(d.evidence.length, 1);
});

test("the Devin bot as author marks cognition", () => {
  assert.deepEqual(detectAuthors({ commits: [{ author: "devin-ai-integration[bot]", email: "x@users.noreply.github.com", message: "feat" }] }).families, ["cognition"]);
});

test("a codex/ branch marks openai when commits carry no markers", () => {
  const d = detectAuthors({ commits: [human], branch: "codex/fix-x" });
  assert.deepEqual(d.families, ["openai"]);
  assert.equal(d.evidence.length, 1);
});

test("commits from two AIs give both families in order of first appearance", () => {
  assert.deepEqual(detectAuthors({ commits: [claude, codex] }).families, ["anthropic", "openai"]);
});

test("a Copilot commit takes the family of the model it names, else other", () => {
  const named: Commit = { author: "Copilot", email: "x", message: "feat\n\nModel: claude-sonnet-5.5" };
  const plain: Commit = { author: "Copilot", email: "x", message: "feat" };
  assert.deepEqual(detectAuthors({ commits: [named] }).families, ["anthropic"]);
  assert.deepEqual(detectAuthors({ commits: [plain] }).families, ["other"]);
});

test("a PR body generated with Claude Code marks anthropic", () => {
  assert.deepEqual(detectAuthors({ commits: [human], pr: { body: "🤖 Generated with [Claude Code](https://claude.com/claude-code)" } }).families, ["anthropic"]);
});

test("plain human commits give no families", () => {
  assert.deepEqual(detectAuthors({ commits: [human] }), { families: [], models: [], evidence: [] });
});

test("resolveAuthorship prefers detected, then project, then picked", () => {
  const none = { families: [], models: [], evidence: [] };
  assert.equal(resolveAuthorship(none, ["openai"]).source, "project");
  assert.equal(resolveAuthorship(none, undefined, ["google"]).source, "picked");
  assert.deepEqual(resolveAuthorship(none, ["openai"], ["google"]).families, ["openai"]);
  assert.equal(resolveAuthorship(none, [], []).source, "unknown");
  const det = resolveAuthorship({ families: ["anthropic"], models: [], evidence: ["e"] }, ["openai"]);
  assert.equal(det.source, "detected");
  assert.deepEqual(det.families, ["anthropic"]);
});
