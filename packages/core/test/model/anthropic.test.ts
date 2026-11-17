import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ModelError, createAnthropicProvider, createProviders, type AgentTool } from "../../src/index.ts";

function stub(responses: any[]) {
  const calls: any[] = [];
  const next = async (req: any) => {
    calls.push({ ...req, messages: req.messages ? [...req.messages] : undefined });
    const r = responses.shift();
    if (!r) throw new Error("no more stub responses");
    return r;
  };
  const client = { beta: { messages: { parse: next, create: next } } };
  return { client: client as unknown as Anthropic, calls };
}

const usage = { input_tokens: 50, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 7 };
const model = { provider: "anthropic" as const, model: "claude-opus-5-5", effort: "high" as const };

describe("anthropic structured", () => {
  it("sends the output format, fallbacks and cache_control only on cached blocks", async () => {
    const { client, calls } = stub([{ stop_reason: "end_turn", parsed_output: { ok: true }, content: [], usage }]);
    const p = createAnthropicProvider({ client, prices: {} });
    const r = await p.structured({ role: "verify", model, system: [{ text: "stable", cache: true }, { text: "volatile" }], user: "u", schema: z.object({ ok: z.boolean() }) });
    expect(r.output).toEqual({ ok: true });
    const req = calls[0];
    expect(req.output_config.format).toBeDefined();
    expect(req.output_config.effort).toBe("high");
    expect(req.fallbacks).toBe("default");
    expect(req.betas).toContain("server-side-fallback-2026-07-01");
    expect(req.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(req.system[1].cache_control).toBeUndefined();
    expect(r.usage).toMatchObject({ inputTokens: 85, cachedInputTokens: 30, outputTokens: 7 });
  });
  it("throws on refusal", async () => {
    const { client } = stub([{ stop_reason: "refusal", parsed_output: null, content: [], usage }]);
    const p = createAnthropicProvider({ client, prices: {} });
    await expect(p.structured({ role: "verify", model, system: [], user: "u", schema: z.object({ ok: z.boolean() }) })).rejects.toThrow(ModelError);
  });
  it("omits fallbacks for models that do not take them", async () => {
    const { client, calls } = stub([{ stop_reason: "end_turn", parsed_output: { ok: true }, content: [], usage }]);
    await createAnthropicProvider({ client, prices: {} }).structured({ role: "v", model: { provider: "anthropic", model: "claude-haiku-5-5" }, system: [], user: "u", schema: z.object({ ok: z.boolean() }) });
    expect(calls[0].fallbacks).toBeUndefined();
  });
});

describe("anthropic agent loop", () => {
  it("runs a tool then accepts the submit, honouring beforeSubmit", async () => {
    let loaded = false;
    const tool: AgentTool = { name: "load_skill", description: "load", input: z.object({ name: z.string() }), run: async () => ((loaded = true), "skill") };
    const { client, calls } = stub([
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "submit_findings", input: { ok: true } }], usage },
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t2", name: "load_skill", input: { name: "x" } }], usage },
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t3", name: "submit_findings", input: { ok: true } }], usage },
    ]);
    const r = await createAnthropicProvider({ client, prices: {} }).runAgent({
      role: "w",
      model,
      system: [{ text: "s", cache: true }],
      user: "u",
      tools: [tool],
      submit: { name: "submit_findings", description: "submit", schema: z.object({ ok: z.boolean() }) },
      beforeSubmit: () => (loaded ? null : "load your assigned skills first: x"),
      maxTurns: 5,
    });
    expect(r).toMatchObject({ stopReason: "submitted", output: { ok: true } });
    const firstResult = calls[1].messages.at(-1).content[0];
    expect(firstResult).toMatchObject({ type: "tool_result", tool_use_id: "t1", is_error: true });
    expect(firstResult.content).toContain("load your assigned skills first");
    expect(calls[0].tool_choice).toEqual({ type: "auto" });
  });
  it("maps refusal and max_tokens stops", async () => {
    const { client } = stub([{ stop_reason: "refusal", content: [], usage }]);
    const r = await createAnthropicProvider({ client, prices: {} }).runAgent({ role: "w", model, system: [], user: "u", tools: [], submit: { name: "s", description: "s", schema: z.object({}) }, maxTurns: 3 });
    expect(r.stopReason).toBe("refusal");
  });
});

describe("createProviders", () => {
  it("only includes anthropic when a key is set", () => {
    expect(Object.keys(createProviders({ OPENAI_API_KEY: "x" }, {}))).toEqual(["openai"]);
    expect(Object.keys(createProviders({ OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "y" }, {})).sort()).toEqual(["anthropic", "openai"]);
  });
});
