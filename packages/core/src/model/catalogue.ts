import type { Tier } from "../config.ts";
import { CLI_NAMES, type CliName } from "./provider.ts";

export type Family = "anthropic" | "openai" | "google" | "cognition" | "xai" | "other";
export const FAMILIES: Family[] = ["anthropic", "openai", "google", "cognition", "xai", "other"];

/** Per CLI, the families it offers and their model per tier. Key order is the CLI's family preference. */
export type Catalogue = Record<CliName, Partial<Record<Family, Record<Tier, string>>>>;

const tiers = (small: string, medium: string, large: string): Record<Tier, string> => ({ small, medium, large });

export const DEFAULT_CATALOGUE: Catalogue = {
  "claude-code": { anthropic: tiers("claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5") },
  codex: { openai: tiers("gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra") },
  copilot: {
    anthropic: tiers("claude-haiku-5.5", "claude-sonnet-5.5", "claude-opus-5.5"),
    openai: tiers("gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra"),
    google: tiers("gemini-3.8-flash", "gemini-4-neon", "gemini-4-neon"),
    xai: tiers("grok-4.6", "grok-4.7", "grok-4.7"),
  },
  devin: {
    cognition: tiers("swe-2-1-low", "swe-2-1", "swe-2-1-high"),
    anthropic: tiers("claude-haiku-5.5", "claude-sonnet-5.5", "claude-opus-5.5"),
    openai: tiers("gpt-6-luna", "gpt-6-sol", "gpt-6-astra"),
    google: tiers("gemini-3.8-flash", "gemini-4-neon", "gemini-4-neon"),
    xai: tiers("grok-4.6", "grok-4.7", "grok-4.7"),
  },
};

/** The default catalogue with `DIFFY_CLI_MODELS` (same shape, JSON) merged over it per CLI and family. */
export function loadCatalogue(env: NodeJS.ProcessEnv): { catalogue: Catalogue; errors: string[] } {
  const raw = env.DIFFY_CLI_MODELS;
  if (!raw) return { catalogue: DEFAULT_CATALOGUE, errors: [] };
  let override: unknown;
  try {
    override = JSON.parse(raw);
  } catch (e) {
    return { catalogue: DEFAULT_CATALOGUE, errors: [`DIFFY_CLI_MODELS is not valid JSON: ${(e as Error).message}`] };
  }
  if (typeof override !== "object" || override === null) return { catalogue: DEFAULT_CATALOGUE, errors: ["DIFFY_CLI_MODELS must be a JSON object"] };
  const errors: string[] = [];
  const catalogue = structuredClone(DEFAULT_CATALOGUE);
  for (const [cli, families] of Object.entries(override)) {
    if (!CLI_NAMES.includes(cli as CliName)) {
      errors.push(`DIFFY_CLI_MODELS: unknown CLI ${cli}`);
      continue;
    }
    for (const [family, t] of Object.entries(families as object)) {
      const ok = FAMILIES.includes(family as Family) && typeof t === "object" && t !== null && ["small", "medium", "large"].every((k) => typeof (t as Record<string, unknown>)[k] === "string");
      if (!ok) {
        errors.push(`DIFFY_CLI_MODELS: ${cli}.${family} needs a known family and small, medium and large model ids`);
        continue;
      }
      catalogue[cli as CliName][family as Family] = t as Record<Tier, string>;
    }
  }
  return { catalogue, errors };
}

const FAMILY_PATTERNS: [RegExp, Family][] = [
  [/claude|haiku|sonnet|opus|fable|mythos/i, "anthropic"],
  [/gpt|codex|^o\d/i, "openai"],
  [/gemini/i, "google"],
  [/swe-/i, "cognition"],
  [/grok/i, "xai"],
];

/** One spelling for model ids from any source: "Claude Opus 5.5" and "claude-opus-5.5" → "claude-opus-5-5". */
export function normaliseModelId(m: string): string {
  return m.toLowerCase().replace(/[\s.]+/g, "-");
}

export function familyOf(modelId: string): Family | null {
  return FAMILY_PATTERNS.find(([re]) => re.test(modelId))?.[1] ?? null;
}
