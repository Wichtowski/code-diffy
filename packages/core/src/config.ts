import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { CLI_NAMES, type CliName, type ProviderName } from "./model/provider.ts";
import type { Reviewer } from "./model/route.ts";
import type { SkillPack } from "./skills.ts";
import type { PriceTable } from "./usage.ts";

export type ModelRole = "analysis" | "brief" | "orchestrator" | "workerSmall" | "workerMedium" | "verify";
export const MODEL_ROLES: ModelRole[] = ["analysis", "brief", "orchestrator", "workerSmall", "workerMedium", "verify"];

export type Effort = "low" | "medium" | "high";
export type RoleModel = { provider: ProviderName; model: string; effort?: Effort };

export type DiffyConfig = {
  ignore: string[];
  /** Test files: never reviewed and never commented on. Agents may still read them for context. */
  testPaths: string[];
  triggers: { label: string; readyForReview: boolean };
  maxFindings: number;
  maxReviewFiles: number;
  maxWorkers: number;
  maxConcurrentWorkers: number;
  maxAgentTurns: { worker: number; lead: number };
  models: Record<ModelRole, RoleModel>;
  contextFiles: string[];
  budgetUsdPerMonth: number;
  prices: PriceTable;
  /** Org-only: pinned skill packs (e.g. superpowers, ecc). */
  skillPacks: SkillPack[];
  /** Org-only: org skills a repo skill may not extend. */
  lockedSkills: string[];
};

export const DEFAULT_IGNORE = [
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/*.lock",
  "**/go.sum",
  "**/dist/**",
  "**/build/**",
  "**/vendor/**",
  "**/node_modules/**",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/*.snap",
  "**/generated/**",
];

/** Unit/integration test files across common ecosystems. */
export const DEFAULT_TEST_PATHS = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/test/**",
  "**/tests/**",
  "**/test_*.py",
  "**/*_test.py",
  "**/conftest.py",
  "**/*_test.go",
  "**/*Test.java",
  "**/*Tests.java",
  "**/*Test.kt",
  "**/*Tests.cs",
  "**/*_spec.rb",
];

export type Tier = "small" | "medium" | "large";

/** Default model ids per provider and tier; override with DIFFY_MODEL_SMALL / _MEDIUM / _LARGE. */
export const TIER_DEFAULTS: Record<"openai" | "anthropic", Record<Tier, string>> = {
  openai: { small: "gpt-6-luna", medium: "gpt-6.2-sol", large: "gpt-6.2-astra" },
  anthropic: { small: "claude-haiku-5-5", medium: "claude-sonnet-5-5", large: "claude-opus-5-5" },
};

/**
 * USD per million tokens for the default tier models. OpenAI: Standard tier, checked 2026-11-18
 * (https://developers.openai.com/api/docs/pricing); long-context and cache-write surcharges not modelled.
 */
export const KNOWN_PRICES: PriceTable = {
  "gpt-6.2-astra": { input: 8, cachedInput: 0.4, output: 40 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, cachedInput: 0.1, output: 10 },
  "claude-opus-5-5": { input: 4, cachedInput: 0.2, output: 20 },
};

/** Role models for a CLI reviewer: small for analysis and small workers, medium for judgement, large for planning. CLIs take no effort. */
function cliModels(r: Reviewer): Record<ModelRole, RoleModel> {
  const m = (model: string): RoleModel => ({ provider: r.cli, model });
  return {
    analysis: m(r.models.small),
    workerSmall: m(r.models.small),
    workerMedium: m(r.models.medium),
    brief: m(r.models.medium),
    verify: m(r.models.medium),
    orchestrator: m(r.models.large),
  };
}

export function defaultConfig(env: NodeJS.ProcessEnv, reviewer?: Reviewer): DiffyConfig {
  const provider: "openai" | "anthropic" = env.DIFFY_PROVIDER === "anthropic" ? "anthropic" : "openai";
  const d = TIER_DEFAULTS[provider];
  const small = env.DIFFY_MODEL_SMALL || env.DIFFY_OPENAI_SMALL_MODEL || d.small;
  const medium = env.DIFFY_MODEL_MEDIUM || d.medium;
  const large = env.DIFFY_MODEL_LARGE || env.DIFFY_OPENAI_LARGE_MODEL || d.large;
  return {
    ignore: [...DEFAULT_IGNORE],
    testPaths: [...DEFAULT_TEST_PATHS],
    triggers: { label: "diffy-review", readyForReview: true },
    maxFindings: 10,
    maxReviewFiles: 40,
    maxWorkers: 8,
    maxConcurrentWorkers: 4,
    maxAgentTurns: { worker: 30, lead: 40 },
    // small: cheap and parallel · medium: judgement on one unit · large: planning and merging.
    models: reviewer
      ? cliModels(reviewer)
      : {
          analysis: { provider, model: small },
          workerSmall: { provider, model: small },
          workerMedium: { provider, model: medium, effort: "medium" },
          brief: { provider, model: medium },
          verify: { provider, model: medium, effort: "medium" },
          orchestrator: { provider, model: large, effort: "high" },
        },
    contextFiles: ["README.md", "AGENTS.md", "CLAUDE.md", "docs/adr/**/*.md"],
    budgetUsdPerMonth: 20,
    prices: { ...KNOWN_PRICES },
    skillPacks: [
      { name: "superpowers", url: "https://github.com/obra/superpowers", commit: "22f0b463e7a5e579904dd6211a520321035526f7", path: "skills" },
      { name: "ecc", url: "https://github.com/affaan-m/ecc", commit: "3f14a103a8694e51c1df9a806217a6d0b5f7a6f7", path: "skills" },
      { name: "ecc-agents", url: "https://github.com/affaan-m/ecc", commit: "3f14a103a8694e51c1df9a806217a6d0b5f7a6f7", path: "agents", format: "agents" },
    ],
    lockedSkills: [],
  };
}

const RoleModelSchema = z
  .object({
    provider: z.enum(["openai", "anthropic", "claude-code", "codex", "copilot", "devin"]),
    model: z.string().min(1),
    effort: z.enum(["low", "medium", "high"]).optional(),
  })
  .strict();

const posInt = z.number().int().positive();

const RepoConfigSchema = z
  .object({
    ignore: z.array(z.string()),
    testPaths: z.array(z.string()),
    triggers: z.object({ label: z.string().min(1), readyForReview: z.boolean() }).partial().strict(),
    maxFindings: posInt,
    maxReviewFiles: posInt,
    maxWorkers: posInt,
    maxConcurrentWorkers: posInt,
    maxAgentTurns: z.object({ worker: posInt, lead: posInt }).partial().strict(),
    models: z
      .object(Object.fromEntries(MODEL_ROLES.map((r) => [r, RoleModelSchema])) as Record<ModelRole, typeof RoleModelSchema>)
      .partial()
      .strict(),
    contextFiles: z.array(z.string()),
    budgetUsdPerMonth: z.number().nonnegative(),
  })
  .partial()
  .strict();

const EFFORT_ORDER: Effort[] = ["low", "medium", "high"];

/** The repo may only lower effort. With no org effort (provider default) the repo may not set one. */
function capEffort(wanted: Effort | undefined, org: Effort | undefined): Effort | undefined {
  if (wanted === undefined) return org;
  if (org === undefined) return undefined;
  return EFFORT_ORDER.indexOf(wanted) <= EFFORT_ORDER.indexOf(org) ? wanted : org;
}

/** A downgrade must be priced and no more expensive on input, cached input and output. */
function isCheaper(prices: PriceTable, wanted: string, current: string): boolean {
  const w = prices[wanted];
  const c = prices[current];
  return !!w && !!c && w.input <= c.input && w.cachedInput <= c.cachedInput && w.output <= c.output;
}

function union(a: string[], b: string[] | undefined): string[] {
  return b ? [...new Set([...a, ...b])] : a;
}

function minOf(a: number, b: number | undefined): number {
  return b === undefined ? a : Math.min(a, b);
}

/** Merge a repo's `.diffy.yml` into the org config. The repo can only restrict, never raise. */
export function resolveConfig(org: DiffyConfig, repoYaml: string | null): { config: DiffyConfig; errors: string[] } {
  if (repoYaml === null || repoYaml.trim() === "") return { config: org, errors: [] };

  let raw: unknown;
  try {
    raw = parseYaml(repoYaml);
  } catch (e) {
    return { config: org, errors: [`.diffy.yml is not valid YAML: ${(e as Error).message}`] };
  }
  if (raw === null || raw === undefined) return { config: org, errors: [] };
  const orgOnly = ["prices", "skillPacks", "lockedSkills"].filter((k) => typeof raw === "object" && raw !== null && k in raw);
  if (orgOnly.length) {
    return { config: org, errors: [`.diffy.yml cannot set ${orgOnly.join(", ")}; they are set by the org`] };
  }
  const parsed = RepoConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return { config: org, errors: [`.diffy.yml is invalid: ${z.prettifyError(parsed.error)}`] };
  }
  const repo = parsed.data;
  const errors: string[] = [];

  const models = { ...org.models };
  for (const role of MODEL_ROLES) {
    const wanted = repo.models?.[role];
    if (!wanted) continue;
    const current = org.models[role];
    // The provider decides who reviews (and, for local CLIs, which model family); only the org sets it.
    if (wanted.provider !== current.provider) {
      errors.push(`models.${role}: provider ${wanted.provider} differs from the org's ${current.provider}; keeping ${current.model}`);
      continue;
    }
    const sameModel = wanted.model === current.model && wanted.provider === current.provider;
    if (!sameModel && !isCheaper(org.prices, wanted.model, current.model)) {
      errors.push(`models.${role}: ${wanted.model} is not an allowed downgrade from ${current.model}; keeping ${current.model}`);
      continue;
    }
    const effort = capEffort(wanted.effort, current.effort);
    if (wanted.effort !== undefined && effort !== wanted.effort) {
      errors.push(`models.${role}: effort ${wanted.effort} is above the org's ${current.effort ?? "default"}; using ${effort ?? "default"}`);
    }
    models[role] = { provider: wanted.provider, model: wanted.model, ...(effort ? { effort } : {}) };
  }

  const config: DiffyConfig = {
    ignore: union(org.ignore, repo.ignore),
    testPaths: union(org.testPaths, repo.testPaths),
    triggers: { ...org.triggers, ...repo.triggers },
    maxFindings: minOf(org.maxFindings, repo.maxFindings),
    maxReviewFiles: minOf(org.maxReviewFiles, repo.maxReviewFiles),
    maxWorkers: minOf(org.maxWorkers, repo.maxWorkers),
    maxConcurrentWorkers: minOf(org.maxConcurrentWorkers, repo.maxConcurrentWorkers),
    maxAgentTurns: {
      worker: minOf(org.maxAgentTurns.worker, repo.maxAgentTurns?.worker),
      lead: minOf(org.maxAgentTurns.lead, repo.maxAgentTurns?.lead),
    },
    models,
    contextFiles: union(org.contextFiles, repo.contextFiles),
    budgetUsdPerMonth: minOf(org.budgetUsdPerMonth, repo.budgetUsdPerMonth),
    prices: org.prices,
    skillPacks: org.skillPacks,
    lockedSkills: org.lockedSkills,
  };
  return { config, errors };
}

/** Repository root of the Diffy monorepo; relative paths in env are resolved against it, never the package cwd. */
export const DIFFY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const fromRoot = (p: string) => (isAbsolute(p) ? p : resolve(DIFFY_ROOT, p));

export function diffyPaths(env: NodeJS.ProcessEnv): { dbPath: string; workdir: string } {
  return {
    dbPath: fromRoot(env.DIFFY_DB_PATH || ".diffy/diffy.db"),
    workdir: fromRoot(env.DIFFY_WORKDIR || ".diffy/work"),
  };
}

/** The trusted base config (defaults plus env), with a warning for models that have no known price. */
export function loadConfig(env: NodeJS.ProcessEnv, reviewer?: Reviewer): { config: DiffyConfig; warnings: string[] } {
  const config = defaultConfig(env, reviewer);
  const apiModels = MODEL_ROLES.map((r) => config.models[r]).filter((m) => !CLI_NAMES.includes(m.provider as CliName));
  const unpriced = [...new Set(apiModels.map((m) => m.model))].filter((m) => !config.prices[m]);
  const warnings = unpriced.length ? [`no prices for ${unpriced.join(", ")}: costs and budgets count them as $0 (add them to KNOWN_PRICES)`] : [];
  return { config, warnings };
}

/** The webhook server and review-pr run on API keys only: personal CLI subscriptions behind a shared server break the vendors' terms. */
export function cliProviderRefusal(env: NodeJS.ProcessEnv): string | null {
  const p = env.DIFFY_PROVIDER;
  if (p !== "auto" && !CLI_NAMES.includes(p as CliName)) return null;
  return `CLI reviewers are for local use only (personal subscriptions); set DIFFY_PROVIDER=openai or anthropic (got ${p})`;
}
