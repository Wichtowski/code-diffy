import type { Tier } from "../config.ts";
import { normaliseModelId, type Catalogue, type Family } from "./catalogue.ts";
import { CLI_NAMES, type CliName } from "./provider.ts";

export type Reviewer = {
  cli: CliName;
  family: Family;
  models: Record<Tier, string>;
  sameFamily: boolean;
  authorsKnown: boolean;
  /** CLIs that came first but had hit their usage limit. */
  insteadOf?: CliName[];
};

export const DEFAULT_PREFERENCE: CliName[] = ["codex", "claude-code", "copilot", "devin"];

/** `DIFFY_REVIEWERS` (comma-separated), unknown names dropped, the CLIs it leaves out appended in default order. */
export function parsePreference(env: NodeJS.ProcessEnv): CliName[] {
  const named = (env.DIFFY_REVIEWERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is CliName => CLI_NAMES.includes(s as CliName));
  return [...new Set([...named, ...DEFAULT_PREFERENCE])];
}

/** In a same-family review, medium and large take the nearest tier model no author used; if all were used, they stay. */
function avoidAuthorModels(t: Record<Tier, string>, authorModels: string[]): Record<Tier, string> {
  const authors = new Set(authorModels.map(normaliseModelId));
  const firstFree = (order: string[]) => order.find((m) => !authors.has(normaliseModelId(m))) ?? order[0]!;
  return { small: t.small, medium: firstFree([t.medium, t.small, t.large]), large: firstFree([t.large, t.medium, t.small]) };
}

/** Pick a reviewer (CLI and model family) whose family did not write the change, from the CLIs available. */
export function chooseReviewer(i: { authors: Family[]; authorModels: string[]; available: CliName[]; preference: CliName[]; catalogue: Catalogue }): Reviewer | null {
  const candidates = i.preference
    .filter((cli) => i.available.includes(cli))
    .flatMap((cli) => Object.entries(i.catalogue[cli]).map(([family, models]) => ({ cli, family: family as Family, models: models! })));
  if (!candidates.length) return null;
  if (!i.authors.length) {
    const c = candidates[0]!;
    return { ...c, sameFamily: false, authorsKnown: false };
  }
  const other = candidates.find((c) => !i.authors.includes(c.family));
  if (other) return { ...other, sameFamily: false, authorsKnown: true };
  const c = candidates[0]!;
  return { ...c, models: avoidAuthorModels(c.models, i.authorModels), sameFamily: true, authorsKnown: true };
}
