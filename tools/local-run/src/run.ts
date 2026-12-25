import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import {
  createProviders,
  diffyPaths,
  git,
  loadConfig,
  reviewWorkspace,
  Workspace,
  type Authorship,
  type CliName,
  type DiffyConfig,
  type Providers,
  type Reviewer,
  type ReviewOutcome,
  type Store,
  type Usage,
} from "@diffy/core";
import { createSqliteStore } from "@diffy/store-sqlite";
import { authorsOf, checkClis, pickReviewer, readCommits, withFallback } from "./reviewer.ts";

/** "api": API keys as configured (DIFFY_PROVIDER); "auto": a CLI from another model family; or a named CLI. */
export type ReviewerChoice = "auto" | "api" | CliName;

/** The branch being reviewed, when `head` names one (for branch-prefix markers like `claude/`). */
async function branchOf(repo: string, head: string): Promise<string | undefined> {
  if (head === "HEAD") {
    const b = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true })).stdout.trim();
    return b && b !== "HEAD" ? b : undefined;
  }
  // The app passes full refnames (refs/heads/x, refs/remotes/origin/x) so a tag can't shadow a branch.
  const remote = /^refs\/remotes\/[^/]+\/(.+)$/.exec(head);
  const name = remote ? remote[1]! : head.replace(/^refs\/heads\//, "");
  const ref = remote || head.startsWith("refs/heads/") ? head : `refs/heads/${head}`;
  return (await git(repo, ["show-ref", "--verify", "--quiet", ref], { allowFail: true })).code === 0 ? name : undefined;
}

type LocalTarget = {
  repo: string;
  base: string;
  head: string;
  /** Original branch name when the desktop pins head to a SHA. Only used for authorship. */
  branch?: string;
  writtenWith?: string[];
  projectWrittenWith?: string[];
};

async function range(o: LocalTarget) {
  const source = Workspace.open(o.repo);
  const resolveCommit = async (rev: string) => {
    const r = await git(source.root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], { allowFail: true });
    if (r.code !== 0) throw new Error(`no branch or commit "${rev}" in ${source.root}`);
    return r.stdout.trim();
  };
  const [headSha, baseSha] = await Promise.all([resolveCommit(o.head), resolveCommit(o.base)]);
  const fromSha = await source.mergeBase(baseSha, headSha);
  const branch = o.branch ?? await branchOf(source.root, o.head);
  const commits = await readCommits(source.root, fromSha, headSha);
  return { source, headSha, baseSha, fromSha, authors: { commits, branch, projectWrittenWith: o.projectWrittenWith, writtenWith: o.writtenWith } };
}

/** Pin the exact commit used for detection while retaining branch-prefix markers. */
export async function detectLocal(o: LocalTarget) {
  const { headSha, authors } = await range(o);
  return { headSha, branch: authors.branch, authorship: authorsOf(authors) };
}

/**
 * Review `base..head` of a local repo without GitHub. The repo is only read (never disposed).
 * The run is recorded under project `local/<dirname>` so it shows up in the dashboard.
 */
export async function runLocal(o: LocalTarget & {
  providers?: Providers;
  store?: Store;
  orgConfig?: DiffyConfig;
  workdir?: string;
  reviewer?: ReviewerChoice;
}): Promise<ReviewOutcome> {
  const env = process.env;
  const { source, headSha, baseSha, fromSha, authors } = await range(o);
  let authorship: Authorship;
  let reviewer: Reviewer | undefined;
  let nextReviewer: (spent: CliName[]) => Reviewer | null = () => null;
  const choice = o.reviewer ?? "api";
  if (choice !== "api" && !o.providers) {
    const availability = await checkClis(env);
    const pick = (spent: CliName[]) => pickReviewer({ env, ...authors, reviewer: choice, availability: availability.filter((a) => !spent.includes(a.name)) });
    // A reviewer the user asked for is never swapped for another.
    if (choice === "auto") nextReviewer = (spent) => pick(spent).reviewer;
    const picked = pick([]);
    picked.warnings.forEach((w) => console.warn(`[diffy] ${w}`));
    if (picked.error) throw new Error(picked.error);
    authorship = picked.authorship;
    reviewer = picked.reviewer ?? undefined;
    if (!reviewer && !env.OPENAI_API_KEY && !env.ANTHROPIC_API_KEY) throw new Error("No reviewer available: log in to one of claude, codex, devin (or set OPENAI_API_KEY / ANTHROPIC_API_KEY)");
  } else {
    authorship = authorsOf(authors);
  }
  const paths = diffyPaths(env);
  const store = o.store ?? createSqliteStore(paths.dbPath);
  const projectId = `local/${basename(source.root)}`;

  await store.upsertProject({ id: projectId, installationId: 0 });
  const startedAt = Date.now();
  const started = await store.startReview({ projectId, prNumber: 0, headSha, trigger: "local" });
  if ("alreadyRunning" in started) throw new Error(`a local review of ${headSha.slice(0, 7)} is already running`);

  // Agents read files from disk, so review inside a temporary worktree at the head commit;
  // the user's own working tree is never touched.
  const workdir = o.workdir ?? paths.workdir;
  const worktree = join(workdir, "local-worktrees", `${basename(source.root)}-${headSha.slice(0, 12)}-${randomUUID().slice(0, 8)}`);
  const usageSink: Usage[] = [];
  let usageRecorded = false;
  let added = false;
  try {
    await git(source.root, ["worktree", "add", "--detach", "--quiet", worktree, headSha]);
    added = true;
    const attempt = async (r?: Reviewer) => {
      reviewer = r;
      const orgConfig = o.orgConfig ?? loadConfig(env, r).config;
      const providers = o.providers ?? createProviders(env, orgConfig.prices, r ? [r.cli] : []);
      const { outcome } = await reviewWorkspace({
        ws: Workspace.open(worktree),
        projectId,
        headSha,
        fromSha,
        briefSha: fromSha,
        configRef: baseSha,
        usageSink,
        pr: { title: `local: ${o.base}..${o.head}`, body: "" },
        orgConfig,
        providers,
        store,
        workdir,
      });
      const limit = r && outcome.status === "incomplete" ? (providers[r.cli]?.outOfQuota?.() ?? null) : null;
      return { outcome, limit };
    };
    const outcome = reviewer ? await withFallback(reviewer, nextReviewer, attempt) : (await attempt()).outcome;
    if (reviewer?.insteadOf) outcome.durationMs = Date.now() - startedAt;
    // A skipped review made no model calls, so nobody reviewed it.
    if (reviewer && outcome.usage.length) outcome.reviewer = reviewer;
    outcome.authorship = authorship;
    await store.recordUsage(started.reviewId, outcome.usage);
    usageRecorded = true;
    const { usage: _u, findings, ...meta } = outcome;
    await store.finishReview(started.reviewId, { status: outcome.status, findings, note: outcome.note, meta: { ...meta, mode: "full", fromSha } });
    return outcome;
  } catch (e) {
    if (!usageRecorded) await store.recordUsage(started.reviewId, usageSink).catch(() => undefined);
    await store.finishReview(started.reviewId, { status: "failed", findings: [], note: (e as Error).message, meta: { reviewer, authorship, fromSha } });
    throw e;
  } finally {
    if (added) await git(source.root, ["worktree", "remove", "--force", worktree], { allowFail: true });
  }
}
