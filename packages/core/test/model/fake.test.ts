import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FakeProvider, ModelError, providerFor, type AgentTool } from "../../src/index.ts";

const model = { provider: "openai" as const, model: "m" };
const submit = { name: "submit_findings", description: "submit", schema: z.object({ ok: z.boolean() }) };

function tools(log: string[]): AgentTool[] {
  return [
    { name: "grep", description: "grep", input: z.object({ pattern: z.string() }), run: async (i) => (log.push(`grep:${i.pattern}`), "src/a.ts:1:hit") },
    { name: "read_file", description: "read", input: z.object({ path: z.string() }), run: async (i) => (log.push(`read:${i.path}`), "1\tcode") },
  ];
}

describe("FakeProvider", () => {
  it("returns scripted structured outputs per role, in order", async () => {
    const p = new FakeProvider("openai", { structured: { analysis: [{ a: 1 }, { a: 2 }] } });
    const schema = z.object({ a: z.number() });
    const req = { role: "analysis", model, system: [{ text: "s" }], user: "u", schema };
    expect((await p.structured(req)).output).toEqual({ a: 1 });
    expect((await p.structured(req)).output).toEqual({ a: 2 });
    await expect(p.structured(req)).rejects.toThrow(ModelError);
  });

  it("runs scripted tool calls through the real tools and submits", async () => {
    const log: string[] = [];
    const p = new FakeProvider("openai", {
      agent: { workerSmall: [{ toolCalls: [{ name: "grep", input: { pattern: "foo" } }, { name: "read_file", input: { path: "a" } }], submit: { ok: true } }] },
    });
    const r = await p.runAgent({ role: "workerSmall", model, system: [{ text: "s" }], user: "u", tools: tools(log), submit, maxTurns: 5 });
    expect(r).toMatchObject({ output: { ok: true }, stopReason: "submitted" });
    expect(log).toEqual(["grep:foo", "read:a"]);
    expect(p.requests[0]!.toolResults).toEqual(["src/a.ts:1:hit", "1\tcode"]);
  });

  it("rejects a submit while beforeSubmit objects, then accepts the next scripted run", async () => {
    let loaded = false;
    const p = new FakeProvider("openai", {
      agent: {
        workerSmall: [
          {
            toolCalls: [],
            submit: { ok: true },
            retry: { toolCalls: [{ name: "load", input: {} }], submit: { ok: true } },
          },
        ],
      },
    });
    const load: AgentTool = { name: "load", description: "load", input: z.object({}), run: async () => ((loaded = true), "skill text") };
    const r = await p.runAgent({
      role: "workerSmall",
      model,
      system: [],
      user: "u",
      tools: [load],
      submit,
      beforeSubmit: () => (loaded ? null : "load your assigned skills first: x"),
      maxTurns: 5,
    });
    expect(r.stopReason).toBe("submitted");
    expect(p.requests[0]!.toolResults).toEqual(["ERROR: load your assigned skills first: x", "skill text"]);
  });

  it("reports a scripted failure as an error stop", async () => {
    const p = new FakeProvider("openai", { agent: { orchestrator: [{ toolCalls: [], submit: null, throws: "boom" }] } });
    const r = await p.runAgent({ role: "orchestrator", model, system: [], user: "u", tools: [], submit, maxTurns: 5 });
    expect(r).toMatchObject({ output: null, stopReason: "error", error: "boom" });
  });

  it("reports a scripted stop reason without a submission", async () => {
    const p = new FakeProvider("openai", { agent: { orchestrator: [{ toolCalls: [], submit: null, stopReason: "max_turns" }] } });
    const r = await p.runAgent({ role: "orchestrator", model, system: [], user: "u", tools: [], submit, maxTurns: 5 });
    expect(r).toMatchObject({ output: null, stopReason: "max_turns" });
  });
});

describe("providerFor", () => {
  it("picks the provider named by the role model", () => {
    const openai = new FakeProvider("openai", {});
    expect(providerFor(model, { openai })).toBe(openai);
  });
  it("throws when the provider is not configured", () => {
    expect(() => providerFor({ provider: "anthropic", model: "x" }, {})).toThrow(ModelError);
  });
});
