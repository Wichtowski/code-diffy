import type { z } from "zod";
import type { RoleModel } from "../config.ts";
import type { Usage } from "../usage.ts";

export type ApiProvider = "openai" | "anthropic";
export type CliName = "claude-code" | "codex" | "copilot" | "devin";
export const CLI_NAMES: CliName[] = ["claude-code", "codex", "copilot", "devin"];
export type ProviderName = ApiProvider | CliName;

export type AgentTool = {
  name: string;
  description: string;
  input: z.ZodObject<any>;
  run(input: any): Promise<string>;
};

/** `cache` is a hint (Anthropic uses it; OpenAI relies on prefix caching, so stable blocks go first). */
export type PromptBlock = { text: string; cache?: boolean };

export type StopReason = "submitted" | "max_turns" | "refusal" | "max_tokens" | "error";

export type StructuredRequest<T> = {
  role: string;
  model: RoleModel;
  system: PromptBlock[];
  user: string;
  schema: z.ZodType<T>;
  maxTokens?: number;
};

export type AgentRequest<T> = {
  role: string;
  model: RoleModel;
  system: PromptBlock[];
  user: string;
  tools: AgentTool[];
  submit: { name: string; description: string; schema: z.ZodType<T> };
  /** Returning a string rejects a submit call: the model gets `ERROR: <string>` and the loop continues. */
  beforeSubmit?: () => string | null;
  maxTurns: number;
};

export type AgentResult<T> = { output: T | null; stopReason: StopReason; error?: string; usage: Usage[] };

export interface ModelProvider {
  readonly name: ProviderName;
  structured<T>(req: StructuredRequest<T>): Promise<{ output: T; usage: Usage }>;
  runAgent<T>(req: AgentRequest<T>): Promise<AgentResult<T>>;
  /** Subscription CLIs: the message of the usage limit this provider hit, or null. */
  outOfQuota?(): string | null;
}

/**
 * Wrap untrusted text in `<untrusted_${tag}>` and neutralise any untrusted-tag markup inside it,
 * so content cannot close the wrapper and pose as instructions.
 */
export function untrusted(tag: string, text: string, attrs: Record<string, string> = {}): string {
  const safe = text.replace(/<(\/?)untrusted/gi, "‹$1untrusted");
  const a = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${v.replace(/[^\w.@/:-]/g, "_")}"`)
    .join("");
  return `<untrusted_${tag}${a}>\n${safe}\n</untrusted_${tag}>`;
}

export class ModelError extends Error {
  /** Tokens billed for the failed call, so callers can still record spend. */
  readonly usage?: Usage;
  constructor(message: string, opts: { usage?: Usage } = {}) {
    super(message);
    this.usage = opts.usage;
  }
}

export type Providers = Partial<Record<ProviderName, ModelProvider>>;

export function providerFor(model: RoleModel, providers: Providers): ModelProvider {
  const p = providers[model.provider];
  if (!p) throw new ModelError(`provider ${model.provider} is not configured (needed for model ${model.model})`);
  return p;
}

/** Run one tool call, turning thrown errors into an `ERROR:` result the model can read. */
export async function runToolSafely(tools: AgentTool[], name: string, input: unknown): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return "ERROR: unknown tool";
  const parsed = tool.input.safeParse(input);
  if (!parsed.success) return `ERROR: invalid input: ${parsed.error.issues.map((i) => i.message).join("; ")}`;
  try {
    return await tool.run(parsed.data);
  } catch (e) {
    return `ERROR: ${(e as Error).message}`;
  }
}
