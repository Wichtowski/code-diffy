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
