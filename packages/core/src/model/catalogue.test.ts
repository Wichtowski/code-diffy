import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CATALOGUE, familyOf, loadCatalogue } from "./catalogue.ts";

test("familyOf recognises model ids by family", () => {
  assert.equal(familyOf("gpt-6.2-sol"), "openai");
  assert.equal(familyOf("claude-sonnet-5.5"), "anthropic");
  assert.equal(familyOf("swe-2-1"), "cognition");
  assert.equal(familyOf("gemini-4-neon"), "google");
  assert.equal(familyOf("grok-4.7"), "xai");
  assert.equal(familyOf("mystery"), null);
});

test("DIFFY_CLI_MODELS replaces only the CLI and family it names", () => {
  const { catalogue, errors } = loadCatalogue({ DIFFY_CLI_MODELS: '{"codex":{"openai":{"small":"x","medium":"y","large":"z"}}}' });
  assert.deepEqual(errors, []);
  assert.deepEqual(catalogue.codex.openai, { small: "x", medium: "y", large: "z" });
  assert.deepEqual(catalogue["claude-code"], DEFAULT_CATALOGUE["claude-code"]);
  assert.deepEqual(catalogue.devin.cognition, DEFAULT_CATALOGUE.devin.cognition);
});

test("invalid DIFFY_CLI_MODELS keeps the default and reports one error", () => {
  const { catalogue, errors } = loadCatalogue({ DIFFY_CLI_MODELS: "{" });
  assert.equal(errors.length, 1);
  assert.deepEqual(catalogue, DEFAULT_CATALOGUE);
});

test("the default catalogue lists each CLI's families in preference order", () => {
  assert.deepEqual(Object.keys(DEFAULT_CATALOGUE.devin), ["cognition", "anthropic", "openai", "google", "xai"]);
  assert.deepEqual(Object.keys(DEFAULT_CATALOGUE.copilot), ["anthropic", "openai", "google", "xai"]);
  assert.equal(DEFAULT_CATALOGUE.codex.openai?.large, "gpt-6.2-astra");
});
