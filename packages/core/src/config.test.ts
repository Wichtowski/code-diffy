import assert from "node:assert/strict";
import { test } from "node:test";
import { cliProviderRefusal, defaultConfig, loadConfig, resolveConfig } from "./config.ts";

test("a repo .diffy.yml may name a CLI provider (the schema accepts it)", () => {
  const { errors } = resolveConfig(defaultConfig({}), "models:\n  verify: { provider: codex, model: gpt-6-luna }\n");
  assert.ok(errors.every((e) => !e.includes("is invalid")), errors.join("\n"));
});

test("a repo .diffy.yml cannot switch a role to another provider, even to a cheaper priced model", () => {
  const org = defaultConfig({});
  const { config, errors } = resolveConfig(org, "models:\n  verify: { provider: codex, model: gpt-6-luna }\n");
  assert.deepEqual(config.models.verify, org.models.verify);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /provider/);
});

test("with a CLI reviewer every role runs on that CLI with its tier models and no effort", () => {
  const reviewer = { cli: "codex" as const, family: "openai" as const, models: { small: "gpt-6-luna", medium: "gpt-6.2-sol", large: "gpt-6.2-astra" }, sameFamily: false, authorsKnown: true };
  const c = defaultConfig({}, reviewer);
  assert.deepEqual(c.models.orchestrator, { provider: "codex", model: "gpt-6.2-astra" });
  assert.deepEqual(c.models.analysis, { provider: "codex", model: "gpt-6-luna" });
  assert.deepEqual(c.models.verify, { provider: "codex", model: "gpt-6.2-sol" });
});

test("CLI models raise no price warning", () => {
  const reviewer = { cli: "devin" as const, family: "cognition" as const, models: { small: "swe-2-1-low", medium: "swe-2-1", large: "swe-2-1-high" }, sameFamily: false, authorsKnown: true };
  assert.deepEqual(loadConfig({}, reviewer).warnings, []);
});

test("the server refuses CLI providers and auto", () => {
  assert.match(cliProviderRefusal({ DIFFY_PROVIDER: "auto" }) ?? "", /local use only/);
  assert.match(cliProviderRefusal({ DIFFY_PROVIDER: "codex" }) ?? "", /local use only/);
  assert.equal(cliProviderRefusal({ DIFFY_PROVIDER: "openai" }), null);
  assert.equal(cliProviderRefusal({}), null);
});
