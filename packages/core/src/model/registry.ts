import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { PriceTable } from "../usage.ts";
import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAIProvider } from "./openai.ts";
import type { Providers } from "./provider.ts";

export { providerFor, type Providers } from "./provider.ts";

/** OpenAI when OPENAI_API_KEY is set (the M1a default); Anthropic only when ANTHROPIC_API_KEY is set. */
export function createProviders(env: NodeJS.ProcessEnv, prices: PriceTable): Providers {
  const providers: Providers = {};
  if (env.OPENAI_API_KEY) providers.openai = createOpenAIProvider({ client: new OpenAI({ apiKey: env.OPENAI_API_KEY }), prices });
  if (env.ANTHROPIC_API_KEY) providers.anthropic = createAnthropicProvider({ client: new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }), prices });
  return providers;
}
