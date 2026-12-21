import type { Usage } from "../usage.ts";
import {
  ModelError,
  runToolSafely,
  type AgentRequest,
  type AgentResult,
  type ModelProvider,
  type ProviderName,
  type PromptBlock,
  type StopReason,
  type StructuredRequest,
} from "./provider.ts";

export type FakeAgentStep = {
  toolCalls: { name: string; input: unknown }[];
  submit: unknown | null;
  stopReason?: StopReason;
  throws?: string;
  /** What the agent does next if its submit is rejected by `beforeSubmit`. */
  retry?: FakeAgentStep;
};

export type FakeScript = {
  structured?: Record<string, unknown[]>;
  agent?: Record<string, FakeAgentStep[]>;
};

export type FakeRequest = { kind: "structured" | "agent"; role: string; system: PromptBlock[]; user: string; toolResults?: string[] };

/** Scripted provider for tests: zero cost, runs tool calls through the real tools, records every request. */
export class FakeProvider implements ModelProvider {
  readonly requests: FakeRequest[] = [];
  private readonly cursors = new Map<string, number>();

  constructor(
    readonly name: ProviderName,
    private readonly script: FakeScript,
  ) {}

  private next<T>(kind: "structured" | "agent", role: string): T {
    const list = (kind === "structured" ? this.script.structured : this.script.agent)?.[role] ?? [];
    const key = `${kind}:${role}`;
    const i = this.cursors.get(key) ?? 0;
    if (i >= list.length) throw new ModelError(`fake script exhausted for ${role}`);
    this.cursors.set(key, i + 1);
    return list[i] as T;
  }

  private usage(role: string, model: string): Usage {
    return { provider: this.name, model, role, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 };
  }

  async structured<T>(req: StructuredRequest<T>): Promise<{ output: T; usage: Usage }> {
    this.requests.push({ kind: "structured", role: req.role, system: req.system, user: req.user });
    const raw = this.next<unknown>("structured", req.role);
    if (raw instanceof Error) throw raw;
    const parsed = req.schema.safeParse(raw);
    if (!parsed.success) throw new ModelError(`fake output for ${req.role} does not match schema`);
    return { output: parsed.data, usage: this.usage(req.role, req.model.model) };
  }

  async runAgent<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
    const record: FakeRequest = { kind: "agent", role: req.role, system: req.system, user: req.user, toolResults: [] };
    this.requests.push(record);
    const usage = [this.usage(req.role, req.model.model)];
    let step: FakeAgentStep | undefined = this.next<FakeAgentStep>("agent", req.role);

    while (step) {
      if (step.throws) return { output: null, stopReason: "error", error: step.throws, usage };
      for (const call of step.toolCalls) record.toolResults!.push(await runToolSafely(req.tools, call.name, call.input));
      if (step.submit === null) return { output: null, stopReason: step.stopReason ?? "max_turns", usage };

      const objection = req.beforeSubmit?.() ?? null;
      if (objection) {
        record.toolResults!.push(`ERROR: ${objection}`);
        step = step.retry;
        continue;
      }
      const parsed = req.submit.schema.safeParse(step.submit);
      if (!parsed.success) throw new ModelError(`fake submission for ${req.role} does not match schema`);
      return { output: parsed.data, stopReason: "submitted", usage };
    }
    return { output: null, stopReason: "error", error: "submit rejected and no retry scripted", usage };
  }
}
