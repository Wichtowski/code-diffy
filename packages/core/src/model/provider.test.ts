import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { z } from "zod";
import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAIProvider } from "./openai.ts";
import type { AgentRequest } from "./provider.ts";

const prices = { test: { input: 1, cachedInput: 0, output: 1 } };
const submit = { name: "finish", description: "Submit", schema: z.object({ answer: z.number() }) };

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} runs tools before submission and returns validation errors to the model`, async () => {
    let loaded = false;
    const request: AgentRequest<{ answer: number }> = {
      model: { provider, model: "test" }, role: "worker", system: [], user: "test", maxTurns: 4, submit,
      tools: [{ name: "read", description: "Read", input: z.object({}), async run() { loaded = true; return "ok"; } }],
      beforeSubmit: () => loaded ? null : "read first",
    };
    const call = (id: string, name: string, input: unknown) => provider === "openai"
      ? { type: "function_call", call_id: id, name, arguments: JSON.stringify(input) }
      : { type: "tool_use", id, name, input };
    const turns = [
      [call("1", "finish", { answer: 0 })],
      [call("2", "finish", { answer: "bad" }), call("3", "read", {})],
      [call("4", "finish", { answer: 42 })],
    ];
    const inputs: string[] = [];
    async function create(params: unknown) {
      inputs.push(JSON.stringify(params));
      const content = turns.shift();
      return provider === "openai" ? { status: "completed", output: content } : { stop_reason: "tool_use", content };
    }
    const model = provider === "openai"
      ? createOpenAIProvider({ prices, client: { responses: { create } } as unknown as OpenAI })
      : createAnthropicProvider({ prices, client: { beta: { messages: { create } } } as unknown as Anthropic });
    const result = await model.runAgent(request);
    assert.equal(result.stopReason, "submitted", result.error);
    assert.deepEqual(result.output, { answer: 42 });
    assert.equal(result.usage.length, 3);
    assert.match(inputs[1]!, /ERROR: read first/);
    assert.match(inputs[2]!, /expected number/i);
    assert.match(inputs[2]!, /"ok"/);
  });
}

test("OpenAI nudges with the requested submit tool and lets the model retry malformed arguments", async () => {
  const calls = ["bad json", '{"answer":42}'];
  const history: string[] = [];
  async function create({ input }: { input: unknown }) {
    history.push(JSON.stringify(input));
    const output = history.length === 1 ? [] : [{ type: "function_call", call_id: String(history.length), name: "finish", arguments: calls.shift() }];
    return { status: "completed", output };
  }
  const model = createOpenAIProvider({ prices, client: { responses: { create } } as unknown as OpenAI });
  const r = await model.runAgent({ role: "worker", model: { provider: "openai", model: "test" }, system: [], user: "test", tools: [], submit, maxTurns: 3 });
  assert.deepEqual(r.output, { answer: 42 });
  assert.match(history[1]!, /Call finish now/);
  assert.match(history[2]!, /ERROR: arguments are not valid JSON/);
});
