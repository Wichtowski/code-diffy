import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createOpenAIProvider, type AgentTool } from "../../src/index.ts";

// Spends real money on the R&D key. Run only with DIFFY_LIVE_TESTS=1.
const live = process.env.DIFFY_LIVE_TESTS === "1";
const model = { provider: "openai" as const, model: process.env.DIFFY_OPENAI_SMALL_MODEL || process.env.DIFFY_OPENAI_LARGE_MODEL || "gpt-6-astra" };

describe.skipIf(!live)("openai live", () => {
  const provider = () => createOpenAIProvider({ prices: {} });

  it("returns structured output", async () => {
    const r = await provider().structured({ role: "live", model, system: [{ text: 'Reply with {"ok": true}.' }], user: "go", schema: z.object({ ok: z.boolean() }) });
    expect(r.output.ok).toBe(true);
  }, 60_000);

  it("calls a tool and submits", async () => {
    const tool: AgentTool = { name: "get_number", description: "Returns the secret number.", input: z.object({}), run: async () => "42" };
    const r = await provider().runAgent({
      role: "live",
      model,
      system: [{ text: "Call get_number, then call submit_answer with the number." }],
      user: "go",
      tools: [tool],
      submit: { name: "submit_answer", description: "Submit the number.", schema: z.object({ n: z.number() }) },
      maxTurns: 4,
    });
    expect(r.stopReason).toBe("submitted");
    expect(r.output?.n).toBe(42);
  }, 120_000);
});
