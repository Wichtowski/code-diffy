import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { PriceTable } from "../usage.ts";
import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAIProvider } from "./openai.ts";
import { createCliProviders } from "./cli/provider.ts";
import type { CliName, Providers } from "./provider.ts";

export { providerFor, type Providers } from "./provider.ts";

/** OpenAI when OPENAI_API_KEY is set; Anthropic when ANTHROPIC_API_KEY is set; plus the local CLIs asked for. */
export function createProviders(env: NodeJS.ProcessEnv, prices: PriceTable, clis: CliName[] = []): Providers {
  const providers: Providers = createCliProviders(env, clis);
  if (env.OPENAI_API_KEY) providers.openai = createOpenAIProvider({ client: new OpenAI({ apiKey: env.OPENAI_API_KEY }), prices });
  if (env.ANTHROPIC_API_KEY) providers.anthropic = createAnthropicProvider({ client: new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }), prices });
  return providers;
}
