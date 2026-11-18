import OpenAI from "openai";
import { toResponseInputItems } from "openai/lib/responses/ResponseInputItems";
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

type AnyResponse = {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output: any[];
  output_text?: string;
  usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens?: number };
};

const NUDGE = { role: "developer", content: "Call submit_findings now." };

/** JSON schema for OpenAI, non-strict (strict mode rejects optional fields); outputs are validated with zod. */
function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return rest;
}

function developerText(system: PromptBlock[]): string {
  return system.map((b) => b.text).join("\n\n");
}

function refusalOf(output: any[]): string | null {
  for (const item of output) {
    if (item?.type !== "message") continue;
    for (const part of item.content ?? []) if (part?.type === "refusal") return String(part.refusal ?? "refused");
  }
  return null;
}

export function createOpenAIProvider(opts: { client?: OpenAI; prices: PriceTable }): ModelProvider {
  const client = opts.client ?? new OpenAI();

  const toUsage = (role: string, model: string, r: AnyResponse): Usage => {
    const base = {
      provider: "openai" as const,
      model,
      role,
      inputTokens: r.usage?.input_tokens ?? 0,
      cachedInputTokens: r.usage?.input_tokens_details?.cached_tokens ?? 0,
      outputTokens: r.usage?.output_tokens ?? 0,
    };
    return { ...base, costUsd: estimateCostUsd(base, opts.prices) };
  };

  return {
    name: "openai",

    async structured<T>(req: StructuredRequest<T>) {
      const r = (await client.responses.create({
        model: req.model.model,
        store: false,
        input: [
          { role: "developer", content: developerText(req.system) },
          { role: "user", content: req.user },
        ],
        text: { format: { type: "json_schema", name: "result", schema: jsonSchema(req.schema), strict: false } },
        ...(req.model.effort ? { reasoning: { effort: req.model.effort } } : {}),
        ...(req.maxTokens ? { max_output_tokens: req.maxTokens } : {}),
      } as any)) as unknown as AnyResponse;
      const usage = toUsage(req.role, req.model.model, r);
      if (r.status !== "completed") throw new ModelError(`${req.role}: response ${r.status} (${r.incomplete_details?.reason ?? "unknown"})`, { usage });
      const refusal = refusalOf(r.output);
      if (refusal) throw new ModelError(`${req.role}: refused: ${refusal}`, { usage });
      let json: unknown;
      try {
        json = JSON.parse(r.output_text ?? "");
      } catch {
        throw new ModelError(`${req.role}: output is not JSON`, { usage });
      }
      const parsed = req.schema.safeParse(json);
      if (!parsed.success) throw new ModelError(`${req.role}: output does not match schema: ${parsed.error.issues[0]?.message}`, { usage });
      return { output: parsed.data, usage };
    },

    async runAgent<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
      const tools = [
        ...req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: jsonSchema(t.input), strict: false })),
        { type: "function", name: req.submit.name, description: req.submit.description, parameters: jsonSchema(req.submit.schema), strict: false },
      ];
      const input: any[] = [
        { role: "developer", content: developerText(req.system) },
        { role: "user", content: req.user },
      ];
      const usage: Usage[] = [];
      let nudged = false;

      try {
        for (let turn = 0; turn < req.maxTurns; turn++) {
          const r = (await client.responses.create({
            model: req.model.model,
            store: false,
            input,
            tools,
            ...(req.model.effort ? { reasoning: { effort: req.model.effort } } : {}),
          } as any)) as unknown as AnyResponse;
          usage.push(toUsage(req.role, req.model.model, r));

          if (r.status !== "completed") {
            const reason = r.incomplete_details?.reason;
            return { output: null, stopReason: reason === "max_output_tokens" ? "max_tokens" : "error", error: `response ${r.status} (${reason ?? "unknown"})`, usage };
          }
          if (refusalOf(r.output)) return { output: null, stopReason: "refusal", error: refusalOf(r.output)!, usage };

          input.push(...toResponseInputItems(r.output as any));
          const calls = r.output.filter((o) => o?.type === "function_call");
          if (calls.length === 0) {
            if (nudged) return { output: null, stopReason: "error", error: "model stopped without submitting", usage };
            nudged = true;
            input.push(NUDGE);
            continue;
          }

          // Run ordinary tool calls first, so a submit in the same turn sees their effects (e.g. a loaded skill).
          const parseArgs = (c: any): { ok: true; args: unknown } | { ok: false } => {
            try {
              return { ok: true, args: JSON.parse(c.arguments || "{}") };
            } catch {
              return { ok: false };
            }
          };
          const toolCalls = calls.filter((c) => c.name !== req.submit.name);
          const submitCalls = calls.filter((c) => c.name === req.submit.name);
          const outputs: { call_id: string; output: string }[] = await Promise.all(
            toolCalls.map(async (c) => {
              const a = parseArgs(c);
              return { call_id: c.call_id, output: a.ok ? await runToolSafely(req.tools, c.name, a.args) : "ERROR: arguments are not valid JSON" };
            }),
          );
          let submitted: T | null = null;
          for (const c of submitCalls) {
            const a = parseArgs(c);
            if (!a.ok) {
              outputs.push({ call_id: c.call_id, output: "ERROR: arguments are not valid JSON" });
              continue;
            }
            const objection = req.beforeSubmit?.() ?? null;
            if (objection) {
              outputs.push({ call_id: c.call_id, output: `ERROR: ${objection}` });
              continue;
            }
            const parsed = req.submit.schema.safeParse(a.args);
            if (!parsed.success) {
              outputs.push({ call_id: c.call_id, output: `ERROR: ${z.prettifyError(parsed.error)}` });
              continue;
            }
            submitted = parsed.data;
            break;
          }
          if (submitted !== null) return { output: submitted, stopReason: "submitted", usage };
          for (const o of outputs) input.push({ type: "function_call_output", call_id: o.call_id, output: o.output });
        }
        return { output: null, stopReason: "max_turns", usage };
      } catch (e) {
        return { output: null, stopReason: "error", error: (e as Error).message, usage };
      }
    },
  };
}

export async function checkOpenAIModels(client: OpenAI, models: string[]): Promise<string[]> {
  const available = new Set<string>();
  for await (const m of client.models.list() as AsyncIterable<{ id: string }>) available.add(m.id);
  return [...new Set(models)].filter((m) => !available.has(m));
}

/** Model ids the key can use whose names contain one of `hints` (to suggest fixes for a wrong id). */
export async function suggestOpenAIModels(apiKey: string, hints: string[]): Promise<string[]> {
  const out: string[] = [];
  for await (const m of new OpenAI({ apiKey }).models.list() as AsyncIterable<{ id: string }>) if (hints.some((h) => m.id.includes(h))) out.push(m.id);
  return out.sort();
}

/** Same check with a client created from an API key (keeps the openai dependency inside core). */
export function checkOpenAIModelsForKey(apiKey: string, models: string[]): Promise<string[]> {
  return checkOpenAIModels(new OpenAI({ apiKey }), models);
}
