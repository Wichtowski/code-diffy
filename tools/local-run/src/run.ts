import { basename } from "node:path";
import { createProviders, defaultConfig, git, reviewWorkspace, Workspace, type DiffyConfig, type Providers, type ReviewOutcome, type Store, type Usage } from "@diffy/core";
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
  const ws = Workspace.open(o.repo);
  const store = o.store ?? createSqliteStore(process.env.DIFFY_DB_PATH ?? "./.diffy/diffy.db");
  const orgConfig = o.orgConfig ?? defaultConfig(process.env);
  const providers = o.providers ?? createProviders(process.env, orgConfig.prices);
  const projectId = `local/${basename(ws.root)}`;
  const headSha = (await git(ws.root, ["rev-parse", "--verify", `${o.head}^{commit}`])).stdout.trim();
  const fromSha = await ws.mergeBase(o.base, headSha);

  await store.upsertProject({ id: projectId, installationId: 0 });
  const started = await store.startReview({ projectId, prNumber: 0, headSha, trigger: "local" });
  if ("alreadyRunning" in started) throw new Error(`a local review of ${headSha.slice(0, 7)} is already running`);

  const usageSink: Usage[] = [];
  try {
    const { outcome } = await reviewWorkspace({
      ws,
      projectId,
      headSha,
      fromSha,
      briefSha: fromSha,
      configRef: o.base,
      usageSink,
      pr: { title: `local: ${o.base}..${o.head}`, body: "" },
      orgConfig,
      providers,
      store,
      workdir: o.workdir ?? process.env.DIFFY_WORKDIR ?? "./.diffy/work",
    });
    await store.recordUsage(started.reviewId, outcome.usage);
    const { usage: _u, findings, ...meta } = outcome;
    await store.finishReview(started.reviewId, { status: outcome.status, findings, note: outcome.note, meta: { ...meta, mode: "full", fromSha } });
    return outcome;
  } catch (e) {
    await store.recordUsage(started.reviewId, usageSink).catch(() => undefined);
    await store.finishReview(started.reviewId, { status: "failed", findings: [], note: (e as Error).message });
    throw e;
  }
}
