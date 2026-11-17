import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ModelError, ToolError, checkOpenAIModels, createOpenAIProvider, type AgentTool } from "../../src/index.ts";

type Resp = Record<string, unknown>;

function stubClient(responses: Resp[]) {
  const calls: any[] = [];
  const client = {
    responses: {
      create: async (req: any) => {
        calls.push(structuredClone(req));
        const r = responses.shift();
        if (!r) throw new Error("no more stub responses");
        return r;
      },
    },
    models: {
      list: async function* () {
        yield { id: "big" };
        yield { id: "small" };
      },
    },
  };
  return { client: client as unknown as OpenAI, calls };
}

const usage = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: cached },
  output_tokens: output,
});

const msg = (text: string) => ({ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
const call = (name: string, args: unknown, id = name + "1") => ({ type: "function_call", id: "fc_" + id, call_id: id, name, arguments: JSON.stringify(args), status: "completed" });
const completed = (output: unknown[], u = usage(100, 40, 10), extra: Resp = {}) => ({ status: "completed", output, output_text: (output as any[]).filter((o) => o.type === "message").map((o) => o.content[0].text).join(""), usage: u, ...extra });

const model = { provider: "openai" as const, model: "big", effort: "medium" as const };
const prices = { big: { input: 1, cachedInput: 0.1, output: 4 } };
const submit = { name: "submit_findings", description: "submit", schema: z.object({ ok: z.boolean() }) };

describe("openai structured", () => {
  it("sends a json_schema format, store:false and the developer message first", async () => {
    const { client, calls } = stubClient([completed([msg('{"ok":true}')])]);
    const p = createOpenAIProvider({ client, prices });
    const r = await p.structured({ role: "verify", model, system: [{ text: "a" }, { text: "b" }], user: "u", schema: z.object({ ok: z.boolean() }) });
    expect(r.output).toEqual({ ok: true });
    expect(calls[0].store).toBe(false);
    expect(calls[0].text.format.type).toBe("json_schema");
    expect(calls[0].input[0]).toEqual({ role: "developer", content: "a\n\nb" });
    expect(calls[0].reasoning).toEqual({ effort: "medium" });
    expect(r.usage).toMatchObject({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, role: "verify" });
    expect(r.usage.costUsd).toBeCloseTo((60 * 1 + 40 * 0.1 + 10 * 4) / 1e6, 12);
  });
  it("throws ModelError when the output does not match the schema", async () => {
    const { client } = stubClient([completed([msg('{"ok":"nope"}')])]);
    const p = createOpenAIProvider({ client, prices });
    await expect(p.structured({ role: "verify", model, system: [], user: "u", schema: z.object({ ok: z.boolean() }) })).rejects.toThrow(ModelError);
  });
});

describe("openai agent loop", () => {
  const grep: AgentTool = { name: "grep", description: "grep", input: z.object({ pattern: z.string() }), run: async () => "src/a.ts:1:hit" };
  const failing: AgentTool = { name: "read_file", description: "read", input: z.object({ path: z.string() }), run: async () => { throw new ToolError("path outside repository"); } };

  it("runs a tool, feeds the output back, then accepts the submit", async () => {
    const { client, calls } = stubClient([completed([call("grep", { pattern: "x" })]), completed([call("submit_findings", { ok: true })])]);
    const p = createOpenAIProvider({ client, prices });
    const r = await p.runAgent({ role: "workerSmall", model, system: [{ text: "s" }], user: "u", tools: [grep], submit, maxTurns: 5 });
    expect(r).toMatchObject({ output: { ok: true }, stopReason: "submitted" });
    expect(r.usage).toHaveLength(2);
    const out = calls[1].input.find((i: any) => i.type === "function_call_output");
    expect(out).toEqual({ type: "function_call_output", call_id: "grep1", output: "src/a.ts:1:hit" });
    expect(calls[0].tools.map((t: any) => t.name)).toEqual(["grep", "submit_findings"]);
  });

  it("returns ERROR for invalid submit arguments and keeps going", async () => {
    const { client, calls } = stubClient([completed([call("submit_findings", { ok: "x" }, "s1")]), completed([call("submit_findings", { ok: true }, "s2")])]);
    const r = await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [], submit, maxTurns: 5 });
    expect(r.stopReason).toBe("submitted");
    expect(calls[1].input.find((i: any) => i.type === "function_call_output" && i.call_id === "s1").output).toMatch(/^ERROR:/);
  });

  it("rejects a submit while beforeSubmit objects", async () => {
    let allowed = false;
    const { client, calls } = stubClient([completed([call("submit_findings", { ok: true }, "s1")]), completed([call("grep", { pattern: "y" }, "g1")]), completed([call("submit_findings", { ok: true }, "s2")])]);
    const tool: AgentTool = { ...grep, run: async () => ((allowed = true), "ok") };
    const r = await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [tool], submit, beforeSubmit: () => (allowed ? null : "load your assigned skills first: x"), maxTurns: 5 });
    expect(r.stopReason).toBe("submitted");
    expect(calls[1].input.find((i: any) => i.type === "function_call_output" && i.call_id === "s1").output).toBe("ERROR: load your assigned skills first: x");
  });

  it("maps ToolError to an ERROR result", async () => {
    const { client, calls } = stubClient([completed([call("read_file", { path: "../x" })]), completed([call("submit_findings", { ok: true })])]);
    await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [failing], submit, maxTurns: 5 });
    expect(calls[1].input.find((i: any) => i.type === "function_call_output").output).toBe("ERROR: path outside repository");
  });

  it("stops at maxTurns", async () => {
    const { client } = stubClient([completed([call("grep", { pattern: "a" }, "a")]), completed([call("grep", { pattern: "b" }, "b")])]);
    const r = await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [grep], submit, maxTurns: 2 });
    expect(r.stopReason).toBe("max_turns");
  });

  it("maps an incomplete response to max_tokens", async () => {
    const { client } = stubClient([{ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [], usage: usage(1, 0, 1) }]);
    const r = await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [], submit, maxTurns: 3 });
    expect(r.stopReason).toBe("max_tokens");
  });

  it("nudges once when the model answers in text, then errors", async () => {
    const { client, calls } = stubClient([completed([msg("done")]), completed([msg("still done")])]);
    const r = await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [], submit, maxTurns: 5 });
    expect(r.stopReason).toBe("error");
    expect(calls[1].input.at(-1)).toEqual({ role: "developer", content: "Call submit_findings now." });
  });

  it("reports a refusal", async () => {
    const refusal = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "no" }] };
    const { client } = stubClient([completed([refusal])]);
    const r = await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [], submit, maxTurns: 3 });
    expect(r.stopReason).toBe("refusal");
  });
});

describe("checkOpenAIModels", () => {
  it("returns the configured models the key cannot see", async () => {
    const { client } = stubClient([]);
    expect(await checkOpenAIModels(client, ["big", "huge", "small"])).toEqual(["huge"]);
  });
});

describe("checkpoint fixes: openai", () => {
  it("keeps usage on a failed structured call", async () => {
    const { client } = stubClient([completed([msg('{"ok":"nope"}')])]);
    const err = await createOpenAIProvider({ client, prices }).structured({ role: "verify", model, system: [], user: "u", schema: z.object({ ok: z.boolean() }) }).catch((e) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect(err.usage).toMatchObject({ inputTokens: 100, role: "verify" });
  });
  it("runs tool calls before judging a submit in the same turn", async () => {
    let loaded = false;
    const slowLoad: AgentTool = { name: "load_skill", description: "l", input: z.object({}), run: async () => { await new Promise((r) => setTimeout(r, 20)); loaded = true; return "skill"; } };
    const { client, calls } = stubClient([completed([call("load_skill", {}, "l1"), call("submit_findings", { ok: true }, "s1")])]);
    const r = await createOpenAIProvider({ client, prices }).runAgent({ role: "w", model, system: [], user: "u", tools: [slowLoad], submit, beforeSubmit: () => (loaded ? null : "load first"), maxTurns: 3 });
    expect(r.stopReason).toBe("submitted");
    expect(calls).toHaveLength(1);
  });
});
