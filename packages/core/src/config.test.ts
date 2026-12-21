import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig, resolveConfig } from "./config.ts";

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
