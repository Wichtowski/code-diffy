import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig, resolveConfig } from "./config.ts";

test("a repo .diffy.yml may name a CLI provider (the schema accepts it)", () => {
  const { errors } = resolveConfig(defaultConfig({}), "models:\n  verify: { provider: codex, model: gpt-6-luna }\n");
  assert.ok(errors.every((e) => !e.includes("is invalid")), errors.join("\n"));
});
