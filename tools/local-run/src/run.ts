import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { createProviders, diffyPaths, git, loadOrgConfig, reviewWorkspace, Workspace, type DiffyConfig, type Providers, type ReviewOutcome, type Store, type Usage } from "@diffy/core";
import { createSqliteStore } from "@diffy/store-sqlite";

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
}): Promise<ReviewOutcome> {
  const source = Workspace.open(o.repo);
  const paths = diffyPaths(process.env);
  const store = o.store ?? createSqliteStore(paths.dbPath);
  const orgConfig = o.orgConfig ?? loadOrgConfig(process.env).config;
  const providers = o.providers ?? createProviders(process.env, orgConfig.prices);
  const projectId = `local/${basename(source.root)}`;
  const headSha = (await git(source.root, ["rev-parse", "--verify", `${o.head}^{commit}`])).stdout.trim();
  const fromSha = await source.mergeBase(o.base, headSha);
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
