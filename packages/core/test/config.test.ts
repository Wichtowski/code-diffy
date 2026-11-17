import { describe, expect, it } from "vitest";
import { defaultConfig, resolveConfig } from "../src/index.ts";

const org = defaultConfig({ DIFFY_OPENAI_SMALL_MODEL: "small-m", DIFFY_OPENAI_LARGE_MODEL: "large-m" });

describe("defaultConfig", () => {
  it("maps roles to the env models, all on openai", () => {
    expect(org.models.analysis).toEqual({ provider: "openai", model: "small-m" });
    expect(org.models.workerSmall.model).toBe("small-m");
    expect(org.models.orchestrator).toEqual({ provider: "openai", model: "large-m", effort: "high" });
    expect(org.models.verify.effort).toBe("medium");
    expect(org.maxWorkers).toBe(8);
    expect(org.maxConcurrentWorkers).toBe(4);
    expect(org.maxAgentTurns).toEqual({ worker: 30, lead: 40 });
    expect(org.budgetUsdPerMonth).toBe(20);
  });
  it("defaults the large model to gpt-6-astra", () => {
    expect(defaultConfig({}).models.orchestrator.model).toBe("gpt-6-astra");
  });
});

describe("resolveConfig", () => {
  it("returns the org config when the repo has no file", () => {
    expect(resolveConfig(org, null)).toEqual({ config: org, errors: [] });
  });
  it("only lets numbers go down", () => {
    expect(resolveConfig(org, "maxFindings: 50").config.maxFindings).toBe(10);
    expect(resolveConfig(org, "maxFindings: 5").config.maxFindings).toBe(5);
    expect(resolveConfig(org, "maxWorkers: 20").config.maxWorkers).toBe(8);
    expect(resolveConfig(org, "maxAgentTurns: { worker: 10 }").config.maxAgentTurns).toEqual({ worker: 10, lead: 40 });
  });
  it("unions ignore globs", () => {
    const { config } = resolveConfig(org, "ignore: ['legacy/**']");
    expect(config.ignore).toContain("legacy/**");
    expect(config.ignore).toContain("**/pnpm-lock.yaml");
  });
  it("rejects an unpriced model swap", () => {
    const r = resolveConfig(org, "models: { orchestrator: { provider: openai, model: shiny } }");
    expect(r.config.models.orchestrator.model).toBe("large-m");
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("orchestrator");
  });
  it("accepts a cheaper priced model", () => {
    const priced = { ...org, prices: { "large-m": { input: 2, cachedInput: 0.5, output: 8 }, cheap: { input: 0.2, cachedInput: 0.05, output: 0.8 } } };
    const r = resolveConfig(priced, "models: { orchestrator: { provider: openai, model: cheap } }");
    expect(r.config.models.orchestrator.model).toBe("cheap");
    expect(r.errors).toEqual([]);
  });
  it("refuses repo-set prices", () => {
    const r = resolveConfig(org, "prices: { x: { input: 0, cachedInput: 0, output: 0 } }");
    expect(r.config).toEqual(org);
    expect(r.errors).toHaveLength(1);
  });
  it("falls back to org config on invalid yaml", () => {
    const r = resolveConfig(org, "maxFindings: [oops");
    expect(r.config).toEqual(org);
    expect(r.errors).toHaveLength(1);
  });
  it("falls back to org config on unknown keys", () => {
    const r = resolveConfig(org, "foo: 1");
    expect(r.config).toEqual(org);
    expect(r.errors).toHaveLength(1);
  });
});

describe("checkpoint fixes: config can only restrict", () => {
  const priced = {
    ...org,
    prices: { "large-m": { input: 2, cachedInput: 0.5, output: 8 }, cheapIn: { input: 1.5, cachedInput: 0.4, output: 30 }, cheap: { input: 0.2, cachedInput: 0.05, output: 0.8 } },
  };
  it("does not let a repo raise effort on the same model", () => {
    const r = resolveConfig(org, "models: { workerMedium: { provider: openai, model: large-m, effort: high } }");
    expect(r.config.models.workerMedium.effort).toBe("medium");
    expect(r.errors).toHaveLength(1);
  });
  it("accepts a lower effort", () => {
    const r = resolveConfig(org, "models: { orchestrator: { provider: openai, model: large-m, effort: low } }");
    expect(r.config.models.orchestrator.effort).toBe("low");
    expect(r.errors).toEqual([]);
  });
  it("does not let a repo add effort where the org set none", () => {
    const r = resolveConfig(org, "models: { analysis: { provider: openai, model: small-m, effort: high } }");
    expect(r.config.models.analysis.effort).toBeUndefined();
    expect(r.errors).toHaveLength(1);
  });
  it("rejects a model that is cheaper on input but pricier on output", () => {
    const r = resolveConfig(priced, "models: { orchestrator: { provider: openai, model: cheapIn } }");
    expect(r.config.models.orchestrator.model).toBe("large-m");
    expect(r.errors).toHaveLength(1);
  });
  it("caps effort on a downgraded model too", () => {
    const r = resolveConfig(priced, "models: { verify: { provider: openai, model: cheap, effort: high } }");
    expect(r.config.models.verify).toEqual({ provider: "openai", model: "cheap", effort: "medium" });
  });
});
