import {
  chooseReviewer,
  detectAuthors,
  DRIVERS,
  enabledClis,
  git,
  loadCatalogue,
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

/** Availability of every enabled CLI (version, login), checked in parallel. */
export function checkClis(env: NodeJS.ProcessEnv): Promise<Availability[]> {
  return Promise.all(enabledClis(env).map((c) => DRIVERS[c].available()));
}

/**
 * Who wrote the change (detected, else the project's setting, else the caller's pick) and which CLI
 * reviews it: a forced CLI if given and available, else one whose model family did not write it.
 * `reviewer: null` without an error means no CLI is available and the API path decides.
 */
export function pickReviewer(i: {
  env: NodeJS.ProcessEnv;
  commits: Commit[];
  branch?: string;
  writtenWith?: string[];
  projectWrittenWith?: string[];
  reviewer: "auto" | CliName;
  availability: Availability[];
}): { authorship: Authorship; reviewer: Reviewer | null; error?: string } {
  const authorship = resolveAuthorship(detectAuthors({ commits: i.commits, branch: i.branch }), i.projectWrittenWith, i.writtenWith);
  const enabled = enabledClis(i.env);
  const available = i.availability.filter((a) => a.installed && a.loggedIn && enabled.includes(a.name)).map((a) => a.name);
  const pick = (clis: CliName[]) =>
    chooseReviewer({ authors: authorship.families, authorModels: authorship.models, available: clis, preference: parsePreference(i.env), catalogue: loadCatalogue(i.env).catalogue });
  if (i.reviewer !== "auto") {
    if (!available.includes(i.reviewer)) {
      const a = i.availability.find((x) => x.name === i.reviewer);
      const reason = !enabled.includes(i.reviewer) ? `${DRIVERS[i.reviewer].label} is switched off (set DIFFY_COPILOT=1)` : (a?.reason ?? `${DRIVERS[i.reviewer].label} was not checked`);
      return { authorship, reviewer: null, error: `${DRIVERS[i.reviewer].label} is not available: ${reason}` };
    }
    return { authorship, reviewer: pick([i.reviewer]) };
  }
  return { authorship, reviewer: pick(available) };
}

/** "reviewed by Codex (openai gpt-6.2-astra) · code by anthropic (detected: 2 markers)" */
export function reviewedByLine(reviewer: Reviewer, authorship: Authorship): string {
  const by = `reviewed by ${DRIVERS[reviewer.cli].label} (${reviewer.family} ${reviewer.models.large})`;
  if (!reviewer.authorsKnown) return `${by} · author unknown`;
  const why = authorship.source === "detected" ? `detected: ${authorship.evidence.length} marker${authorship.evidence.length === 1 ? "" : "s"}` : authorship.source;
  return `${by} · code by ${authorship.families.join(" + ")} (${why})${reviewer.sameFamily ? " · same family" : ""}`;
}
