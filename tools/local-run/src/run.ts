import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import {
  createProviders,
  detectAuthors,
  diffyPaths,
  git,
  loadConfig,
  resolveAuthorship,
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
import { checkClis, pickReviewer, readCommits } from "./reviewer.ts";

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

async function range(repo: string, base: string, head: string) {
  const source = Workspace.open(repo);
  const headSha = (await git(source.root, ["rev-parse", "--verify", `${head}^{commit}`])).stdout.trim();
  const fromSha = await source.mergeBase(base, headSha);
  return { source, headSha, fromSha, commits: await readCommits(source.root, fromSha, headSha), branch: await branchOf(source.root, head) };
}

/** Who wrote `base..head`, without any model call or CLI check. */
export async function detectLocal(o: { repo: string; base: string; head: string; writtenWith?: string[]; projectWrittenWith?: string[] }): Promise<Authorship> {
  const r = await range(o.repo, o.base, o.head);
  return resolveAuthorship(detectAuthors({ commits: r.commits, branch: r.branch }), o.projectWrittenWith, o.writtenWith);
}

/**
 * Review `base..head` of a local repo without GitHub. The repo is only read (never disposed).
 * The run is recorded under project `local/<dirname>` so it shows up in the dashboard.
 */
export async function runLocal(o: {
  repo: string;
  base: string;
  head: string;
  providers?: Providers;
  store?: Store;
  orgConfig?: DiffyConfig;
  workdir?: string;
  reviewer?: ReviewerChoice;
  writtenWith?: string[];
  projectWrittenWith?: string[];
}): Promise<ReviewOutcome> {
  const env = process.env;
  const { source, headSha, fromSha, commits, branch } = await range(o.repo, o.base, o.head);
  let authorship = resolveAuthorship(detectAuthors({ commits, branch }), o.projectWrittenWith, o.writtenWith);
  let reviewer: Reviewer | undefined;
  const choice = o.reviewer ?? "api";
  if (choice !== "api" && !o.providers) {
    const picked = pickReviewer({ env, commits, branch, writtenWith: o.writtenWith, projectWrittenWith: o.projectWrittenWith, reviewer: choice, availability: await checkClis(env) });
    if (picked.error) throw new Error(picked.error);
    authorship = picked.authorship;
    reviewer = picked.reviewer ?? undefined;
    if (!reviewer && !env.OPENAI_API_KEY && !env.ANTHROPIC_API_KEY) throw new Error("No reviewer available: log in to one of claude, codex, devin (or set OPENAI_API_KEY / ANTHROPIC_API_KEY)");
  }
  const paths = diffyPaths(env);
  const store = o.store ?? createSqliteStore(paths.dbPath);
  const orgConfig = o.orgConfig ?? loadConfig(env, reviewer).config;
  const providers = o.providers ?? createProviders(env, orgConfig.prices, reviewer ? [reviewer.cli] : []);
  const projectId = `local/${basename(source.root)}`;
  const baseSha = (await git(source.root, ["rev-parse", "--verify", `${o.base}^{commit}`])).stdout.trim();

  await store.upsertProject({ id: projectId, installationId: 0 });
  const started = await store.startReview({ projectId, prNumber: 0, headSha, trigger: "local" });
  if ("alreadyRunning" in started) throw new Error(`a local review of ${headSha.slice(0, 7)} is already running`);

  // Agents read files from disk, so review inside a temporary worktree at the head commit;
  // the user's own working tree is never touched.
  const worktree = join(paths.workdir, "local-worktrees", `${basename(source.root)}-${headSha.slice(0, 12)}-${randomUUID().slice(0, 8)}`);
  await git(source.root, ["worktree", "add", "--detach", "--quiet", worktree, headSha]);
  const ws = Workspace.open(worktree);
  const usageSink: Usage[] = [];
  try {
    const { outcome } = await reviewWorkspace({
      ws,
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
      workdir: o.workdir ?? paths.workdir,
    });
    if (reviewer) outcome.reviewer = reviewer;
    outcome.authorship = authorship;
    await store.recordUsage(started.reviewId, outcome.usage);
    const { usage: _u, findings, ...meta } = outcome;
    await store.finishReview(started.reviewId, { status: outcome.status, findings, note: outcome.note, meta: { ...meta, mode: "full", fromSha } });
    return outcome;
  } catch (e) {
    await store.recordUsage(started.reviewId, usageSink).catch(() => undefined);
    await store.finishReview(started.reviewId, { status: "failed", findings: [], note: (e as Error).message });
    throw e;
  } finally {
    await git(source.root, ["worktree", "remove", "--force", worktree], { allowFail: true });
  }
}
