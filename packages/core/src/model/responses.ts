import { z } from "zod";
import type { Usage } from "../usage.ts";
import { ModelError, runToolSafely, type AgentRequest, type StructuredRequest } from "./provider.ts";

/** Preserve metering even when a provider returns a result that fails validation. */
export function structuredResult<T>(req: StructuredRequest<T>, raw: unknown, usage: Usage) {
  const parsed = req.schema.safeParse(raw);
  if (!parsed.success) throw new ModelError(`${req.role}: output does not match schema: ${parsed.error.issues[0]?.message}`, { usage });
  return { output: parsed.data, usage };
}

type Submission<T> = Pick<AgentRequest<T>, "submit" | "beforeSubmit">;

/** The API adapters and the local MCP bridge enforce the same submission rules. */
export function validateSubmission<T>(req: Submission<T>, input: unknown): { output: T } | { error: string } {
  const objection = req.beforeSubmit?.();
  if (objection) return { error: `ERROR: ${objection}` };
  const parsed = req.submit.schema.safeParse(input);
  return parsed.success ? { output: parsed.data } : { error: `ERROR: ${z.prettifyError(parsed.error)}` };
}

type Call = { id: string; name: string } & ({ input: unknown } | { error: string });
type Reply = { id: string; text: string };

/** Load skills and run other tools before checking submissions from the same model turn. */
export async function runToolBatch<T>(req: AgentRequest<T>, calls: Call[]) {
  const replies: Reply[] = await Promise.all(
    calls.filter((c) => c.name !== req.submit.name).map(async (c) => ({
      id: c.id,
      text: "error" in c ? c.error : await runToolSafely(req.tools, c.name, c.input),
    })),
  );
  for (const call of calls) {
    if (call.name !== req.submit.name) continue;
    const result = "error" in call ? call : validateSubmission(req, call.input);
    if ("output" in result) return { output: result.output, replies };
    replies.push({ id: call.id, text: result.error });
  }
  return { output: null, replies };
}
