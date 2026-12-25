import {
  chooseReviewer,
  createProviders,
  detectAuthors,
  DRIVERS,
  enabledClis,
  git,
  loadCatalogue,
  loadConfig,
  MODEL_ROLES,
  parsePreference,
  resolveAuthorship,
  type Authorship,
  type Availability,
  type CliName,
  type Commit,
  type Reviewer,
} from "@diffy/core";

const SEP = "\x1e";

/** Commits in `fromSha..headSha`, newest first, with full messages (trailers included). */
export async function readCommits(repo: string, fromSha: string, headSha: string): Promise<Commit[]> {
  const { stdout } = await git(repo, ["log", `--format=%H%x00%an%x00%ae%x00%B${SEP}`, `${fromSha}..${headSha}`]);
  return stdout
    .split(SEP)
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r.trim())
    .map((r) => {
      const [sha = "", author = "", email = "", message = ""] = r.split("\0");
      return { sha, author, email, message: message.trim() };
    });
}

/** Every reviewer the user can pick, and why the others can't be used right now. */
export async function listReviewers(env: NodeJS.ProcessEnv, clis = checkClis(env)) {
  const { config } = loadConfig(env);
  const keys = createProviders(env, config.prices);
  const missing = [...new Set(MODEL_ROLES.map((r) => config.models[r].provider))].filter((p) => !keys[p]);
  return [
    ...(await clis).map((a) => ({ name: a.name as string, label: DRIVERS[a.name].label, available: a.installed && a.loggedIn, reason: a.reason })),
    { name: "api", label: "API keys", available: !missing.length, reason: missing.length ? `no API key set for ${missing.join(", ")}` : undefined },
  ];
}

/**
 * Review with `first`; while a reviewer turns out to be out of quota, go on to the one `next` gives.
 * `attempt` reports the usage limit that stopped it, if one did.
 */
export async function withFallback<T>(
  first: Reviewer,
  next: (spent: CliName[]) => Reviewer | null,
  attempt: (r: Reviewer) => Promise<{ outcome: T; limit: string | null }>,
): Promise<T> {
  let reviewer = first;
  const spent: CliName[] = [];
  for (;;) {
    const { outcome, limit } = await attempt(reviewer);
    if (limit === null) return outcome;
    spent.push(reviewer.cli);
    const other = next(spent);
    if (!other) return outcome;
    console.warn(`[diffy] ${DRIVERS[reviewer.cli].label} is out of quota, trying ${DRIVERS[other.cli].label}: ${limit}`);
    reviewer = { ...other, insteadOf: [...spent] };
  }
}

/** Availability of every enabled CLI (version, login), checked in parallel. */
export function checkClis(env: NodeJS.ProcessEnv): Promise<Availability[]> {
  return Promise.all(enabledClis(env).map((c) => DRIVERS[c].available()));
}

type AuthorInput = {
  commits: Commit[];
  branch?: string;
  writtenWith?: string[];
  projectWrittenWith?: string[];
};

export function authorsOf(i: AuthorInput): Authorship {
  return resolveAuthorship(detectAuthors(i), i.projectWrittenWith, i.writtenWith);
}

/** A forced CLI if available, else a different model family. A null result without an error allows API fallback. */
export function pickReviewer(i: AuthorInput & {
  env: NodeJS.ProcessEnv;
  reviewer: "auto" | CliName;
  availability: Availability[];
}): { authorship: Authorship; reviewer: Reviewer | null; error?: string; warnings: string[] } {
  const authorship = authorsOf(i);
  const { catalogue, errors: warnings } = loadCatalogue(i.env);
  const enabled = enabledClis(i.env);
  const available = i.availability.filter((a) => a.installed && a.loggedIn && enabled.includes(a.name)).map((a) => a.name);
  const pick = (clis: CliName[]) =>
    chooseReviewer({ authors: authorship.families, authorModels: authorship.models, available: clis, preference: parsePreference(i.env), catalogue });
  if (i.reviewer !== "auto") {
    if (!available.includes(i.reviewer)) {
      const a = i.availability.find((x) => x.name === i.reviewer);
      const reason = !enabled.includes(i.reviewer) ? `${DRIVERS[i.reviewer].label} is switched off (set DIFFY_COPILOT=1)` : (a?.reason ?? `${DRIVERS[i.reviewer].label} was not checked`);
      return { authorship, warnings, reviewer: null, error: `${DRIVERS[i.reviewer].label} is not available: ${reason}` };
    }
    return { authorship, warnings, reviewer: pick([i.reviewer]) };
  }
  return { authorship, warnings, reviewer: pick(available) };
}
