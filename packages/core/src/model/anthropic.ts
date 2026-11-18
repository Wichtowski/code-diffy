import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { estimateCostUsd, type PriceTable, type Usage } from "../usage.ts";
import {
  ModelError,
  runToolSafely,
  type AgentRequest,
  type AgentResult,
  type ModelProvider,
  type PromptBlock,
  type StructuredRequest,
} from "./provider.ts";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Models that accept server-side refusal fallbacks (`fallbacks: "default"`). */
const FALLBACK_MODELS = /^claude-(opus-5|fable-5|sonnet-5-5)/;

function systemBlocks(system: PromptBlock[]) {
  return system.map((b) => (b.cache ? { type: "text" as const, text: b.text, cache_control: { type: "ephemeral" as const } } : { type: "text" as const, text: b.text }));
}

function commonParams(model: { model: string; effort?: string }) {
  const fallback = FALLBACK_MODELS.test(model.model);
  return {
    model: model.model,
    thinking: { type: "adaptive" },
    ...(fallback ? { betas: [FALLBACK_BETA], fallbacks: "default" } : {}),
  };
}

export function createAnthropicProvider(opts: { client?: Anthropic; prices: PriceTable }): ModelProvider {
  const client = opts.client ?? new Anthropic();

  const toUsage = (role: string, model: string, u: any): Usage => {
    const cached = u?.cache_read_input_tokens ?? 0;
    const base = {
      provider: "anthropic" as const,
      model,
      role,
      inputTokens: (u?.input_tokens ?? 0) + cached + (u?.cache_creation_input_tokens ?? 0),
      cachedInputTokens: cached,
      outputTokens: u?.output_tokens ?? 0,
    };
    return { ...base, costUsd: estimateCostUsd(base, opts.prices) };
  };

  return {
    name: "anthropic",

    async structured<T>(req: StructuredRequest<T>) {
      const r: any = await client.beta.messages.parse({
        ...commonParams(req.model),
        max_tokens: req.maxTokens ?? 16000,
        system: systemBlocks(req.system),
        messages: [{ role: "user", content: req.user }],
        output_config: { format: betaZodOutputFormat(req.schema as z.ZodType), ...(req.model.effort ? { effort: req.model.effort } : {}) },
      } as any);
      const usage = toUsage(req.role, req.model.model, r.usage);
      if (r.stop_reason === "refusal") throw new ModelError(`${req.role}: refused`, { usage });
      if (r.parsed_output === null || r.parsed_output === undefined) throw new ModelError(`${req.role}: no parsable output (${r.stop_reason})`, { usage });
      const parsed = req.schema.safeParse(r.parsed_output);
      if (!parsed.success) throw new ModelError(`${req.role}: output does not match schema`, { usage });
      return { output: parsed.data, usage };
    },

    async runAgent<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
      const tools = [
        ...req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.input, { io: "input" }) })),
        { name: req.submit.name, description: req.submit.description, input_schema: z.toJSONSchema(req.submit.schema, { io: "input" }) },
      ];
      const messages: any[] = [{ role: "user", content: req.user }];
      const usage: Usage[] = [];
      let nudged = false;
      try {
        for (let turn = 0; turn < req.maxTurns; turn++) {
          const r: any = await client.beta.messages.create({
            ...commonParams(req.model),
            max_tokens: 16000,
            system: systemBlocks(req.system),
            tools,
            tool_choice: { type: "auto" },
            messages,
            ...(req.model.effort ? { output_config: { effort: req.model.effort } } : {}),
          } as any);
          usage.push(toUsage(req.role, req.model.model, r.usage));
          if (r.stop_reason === "refusal") return { output: null, stopReason: "refusal", usage };
          if (r.stop_reason === "max_tokens" || r.stop_reason === "model_context_window_exceeded") return { output: null, stopReason: "max_tokens", usage };
          messages.push({ role: "assistant", content: r.content });
          const uses = (r.content ?? []).filter((b: any) => b.type === "tool_use");
          if (uses.length === 0) {
            if (r.stop_reason === "pause_turn") continue;
            if (nudged) return { output: null, stopReason: "error", error: "model stopped without submitting", usage };
            nudged = true;
            messages.push({ role: "user", content: `Call ${req.submit.name} now.` });
            continue;
          }
          // Ordinary tool calls first, so a submit in the same turn sees their effects.
          const results: any[] = await Promise.all(
            uses
              .filter((u: any) => u.name !== req.submit.name)
              .map(async (u: any) => {
                const out = await runToolSafely(req.tools, u.name, u.input);
                return { type: "tool_result", tool_use_id: u.id, content: out, ...(out.startsWith("ERROR:") ? { is_error: true } : {}) };
              }),
          );
          let submitted: T | null = null;
          for (const u of uses.filter((x: any) => x.name === req.submit.name)) {
            const objection = req.beforeSubmit?.() ?? null;
            if (objection) {
              results.push({ type: "tool_result", tool_use_id: u.id, content: `ERROR: ${objection}`, is_error: true });
              continue;
            }
            const parsed = req.submit.schema.safeParse(u.input);
            if (!parsed.success) {
              results.push({ type: "tool_result", tool_use_id: u.id, content: `ERROR: ${z.prettifyError(parsed.error)}`, is_error: true });
              continue;
            }
            submitted = parsed.data;
            break;
          }
          if (submitted !== null) return { output: submitted, stopReason: "submitted", usage };
          messages.push({ role: "user", content: results });
        }
        return { output: null, stopReason: "max_turns", usage };
      } catch (e) {
        return { output: null, stopReason: "error", error: (e as Error).message, usage };
      }
    },
  };
}
