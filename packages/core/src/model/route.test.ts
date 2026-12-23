import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CATALOGUE } from "./catalogue.ts";
import { chooseReviewer, parsePreference } from "./route.ts";

const base = { authorModels: [] as string[], preference: parsePreference({}), catalogue: DEFAULT_CATALOGUE };

test("Claude-written code goes to Codex when both are available", () => {
  const r = chooseReviewer({ ...base, authors: ["anthropic"], available: ["claude-code", "codex"] });
  assert.equal(r?.cli, "codex");
  assert.equal(r?.family, "openai");
  assert.equal(r?.sameFamily, false);
  assert.equal(r?.authorsKnown, true);
});

test("with only the author's family available, the review is labelled same family", () => {
  const r = chooseReviewer({ ...base, authors: ["openai"], available: ["codex"] });
  assert.equal(r?.cli, "codex");
  assert.equal(r?.sameFamily, true);
  assert.equal(r?.models.large, "gpt-6.2-astra");
});

test("a same-family review avoids the exact model that wrote the code for medium and large", () => {
  const r = chooseReviewer({ ...base, authors: ["openai"], authorModels: ["gpt-6.2-astra"], available: ["codex"] });
  assert.equal(r?.models.large, "gpt-6.2-sol");
  assert.equal(r?.models.small, "gpt-6-luna");
});

test("two author families send the review to a third", () => {
  const r = chooseReviewer({ ...base, authors: ["anthropic", "openai"], available: ["claude-code", "codex", "devin"] });
  assert.equal(r?.cli, "devin");
  assert.equal(r?.family, "cognition");
  assert.equal(r?.sameFamily, false);
});

test("a multi-family CLI supplies the first family that did not write the code", () => {
  const r = chooseReviewer({ ...base, authors: ["anthropic"], available: ["claude-code", "copilot"] });
  assert.equal(r?.cli, "copilot");
  assert.equal(r?.family, "openai");
});

test("unknown authors take the first CLI by preference and claim nothing", () => {
  const r = chooseReviewer({ ...base, authors: [], available: ["claude-code", "codex"] });
  assert.equal(r?.cli, "codex");
  assert.equal(r?.authorsKnown, false);
  assert.equal(r?.sameFamily, false);
});

test("no available CLI gives null", () => {
  assert.equal(chooseReviewer({ ...base, authors: ["anthropic"], available: [] }), null);
});

test("DIFFY_REVIEWERS orders CLIs, drops unknown names and appends the rest", () => {
  assert.deepEqual(parsePreference({ DIFFY_REVIEWERS: "devin,bogus" }), ["devin", "codex", "claude-code", "copilot"]);
  assert.deepEqual(parsePreference({}), ["codex", "claude-code", "copilot", "devin"]);
});

test("a same-family fallback never lands on another model that also wrote the code", () => {
  // Sol and Luna wrote it; Astra did not: medium must not fall back to Luna.
  const r = chooseReviewer({ ...base, authors: ["openai"], authorModels: ["gpt-6.2-sol", "gpt-6-luna"], available: ["codex"] });
  assert.equal(r?.models.medium, "gpt-6.2-astra");
  assert.equal(r?.models.large, "gpt-6.2-astra");
});

test("author model ids match however they are spelled", () => {
  const r = chooseReviewer({ ...base, authors: ["anthropic"], authorModels: ["Claude Opus 5.5"], available: ["claude-code"] });
  assert.equal(r?.models.large, "claude-sonnet-5-5");
});
