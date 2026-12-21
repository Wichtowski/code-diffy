import type { Authorship } from "./authorship.ts";
import type { Reviewer } from "./model/route.ts";
import { rm } from "node:fs/promises";
import { minimatch } from "minimatch";
import { join } from "node:path";
import { clusterFiles } from "./cluster.ts";
import { resolveConfig, type DiffyConfig } from "./config.ts";
import { capFiles, filterReviewable, parseUnifiedDiff, type DiffFile } from "./diff.ts";
import type { Finding } from "./findings.ts";
import { toAgentTools } from "./agent-tools.ts";
import type { Providers } from "./model/provider.ts";
import { createRepoTools } from "./repo-tools.ts";
import { buildCatalog, languagesOf, loadBundledSkills, loadPackSkills, loadRepoSkills, type RawSkill } from "./skills.ts";
import { analyze } from "./steps/analysis.ts";
import { getOrCreateBrief } from "./steps/brief.ts";
import { reviewWithOrchestrator } from "./steps/orchestrate.ts";
import { verifyFindings } from "./steps/verify.ts";
import { monthOf, type Store } from "./store.ts";
import type { Usage } from "./usage.ts";
import type { VcsAdapter } from "./vcs.ts";
import { Workspace } from "./workspace.ts";

export type ReviewOutcome = {
  status: "posted" | "incomplete" | "skipped";
  findings: Finding[];
  notReviewed: string[];
  ignored: string[];
  note?: string;
  plan?: {
    mode: "single" | "parallel";
    rationale: string;
    units: { id: string; tier: string; question: string; skills: string[]; ok: boolean; error?: string }[];
  };
  skillsUsed: string[];
  skillNotes: string[];
  dropped: { title: string; reason: string }[];
  usage: Usage[];
  configErrors: string[];
  durationMs: number;
  /** Exact commits this review covered. */
  headSha?: string;
  fromSha?: string;
  /** This run on the Diffy platform, when DIFFY_PUBLIC_URL is set. */
  runUrl?: string;
  /** Local runs: which CLI and model family reviewed, and who wrote the change. */
  reviewer?: Reviewer;
  authorship?: Authorship;
};

export type ReviewJob = { projectId: string; installationId: number; prNumber: number; mode: "delta" | "full"; trigger: string };

function emptyOutcome(status: ReviewOutcome["status"], note: string, extra: Partial<ReviewOutcome> = {}): ReviewOutcome {
  return { status, note, findings: [], notReviewed: [], ignored: [], skillsUsed: [], skillNotes: [], dropped: [], usage: [], configErrors: [], durationMs: 0, ...extra };
}

async function loadCatalog(ws: Workspace, configRef: string, config: DiffyConfig, languages: string[], workdir: string) {
  const notes: string[] = [];
  const packs: RawSkill[] = [];
  for (const pack of config.skillPacks) {
    try {
      packs.push(...(await loadPackSkills(pack, join(workdir, "skill-packs"))));
    } catch (e) {
      notes.push(`pack ${pack.name} unavailable: ${(e as Error).message}`);
    }
  }
  const catalog = buildCatalog({
    bundled: await loadBundledSkills(),
    packs,
    repo: await loadRepoSkills(ws, configRef).catch(() => []),
    locked: config.lockedSkills,
    languages,
  });
  catalog.notes.unshift(...notes);
  return catalog;
}

/** The review itself, on an existing checkout. Shared by the server pipeline and the local runner. */
export async function reviewWorkspace(i: {
  ws: Workspace;
  projectId: string;
  headSha: string;
  fromSha: string;
  /** Base-branch commit the repo brief is built from (never a PR commit). */
  briefSha: string;
  configRef: string;
  /** Filled as model calls happen, so the caller can record spend even if this throws. */
  usageSink?: Usage[];
  pr: { title: string; body: string };
  orgConfig: DiffyConfig;
  providers: Providers;
  store: Store;
  workdir: string;
}): Promise<{ outcome: ReviewOutcome; diffFiles: DiffFile[] }> {
  const started = Date.now();
  const { config, errors: configErrors } = resolveConfig(i.orgConfig, await i.ws.readTextAtRef(i.configRef, ".diffy.yml"));

  if ((await i.store.monthlyCostUsd(i.projectId, monthOf(new Date()))) >= config.budgetUsdPerMonth) {
    return { outcome: emptyOutcome("skipped", "Monthly budget reached", { configErrors }), diffFiles: [] };
  }

  const diffFiles = parseUnifiedDiff(await i.ws.diff(i.fromSha, i.headSha));
  const { reviewable, ignored } = filterReviewable(diffFiles, config.ignore, config.testPaths);
  const { kept, notReviewed } = capFiles(reviewable, config.maxReviewFiles);
  const ignoredPaths = ignored.map((x) => `${x.path} (${x.reason})`);
  if (kept.length === 0) {
    return { outcome: emptyOutcome("skipped", "Nothing to review", { ignored: ignoredPaths, configErrors, durationMs: Date.now() - started }), diffFiles };
  }

  const usage: Usage[] = i.usageSink ?? [];
  const repoTools = createRepoTools(i.ws);
  const clusters = clusterFiles(kept, (p) => repoTools.importsOf(p));
  const { brief, usage: briefUsage } = await getOrCreateBrief({ projectId: i.projectId, baseSha: i.briefSha, ws: i.ws, config, providers: i.providers, store: i.store });
  if (briefUsage) usage.push(briefUsage);

  const catalog = await loadCatalog(i.ws, i.configRef, config, languagesOf(kept.map((f) => f.path)), i.workdir);
  const { report, usage: analysisUsage } = await analyze({ clusters, brief, pr: i.pr, tools: repoTools, config, providers: i.providers });
  usage.push(...analysisUsage);

  const review = await reviewWithOrchestrator({ report, brief, pr: i.pr, tools: toAgentTools(repoTools), catalog, config, providers: i.providers });
  usage.push(...review.usage);
  const plan = { mode: review.plan.mode, rationale: review.plan.rationale, units: review.unitResults };
  const base = {
    headSha: i.headSha,
    fromSha: i.fromSha,
    notReviewed,
    ignored: ignoredPaths,
    plan,
    skillsUsed: review.skillsUsed,
    skillNotes: catalog.notes,
    configErrors,
  };

  if (review.stopReason !== "submitted" || !review.submission) {
    const reason = review.note ? `${review.stopReason}: ${review.note}` : review.stopReason;
    return { outcome: { ...emptyOutcome("incomplete", `Review incomplete: ${reason}`), ...base, usage, durationMs: Date.now() - started }, diffFiles };
  }

  // Never comment on ignored files (lockfiles, generated code) or tests, even if an agent looked at them.
  const isIgnored = (p: string) => [...config.ignore, ...config.testPaths].some((g) => minimatch(p, g, { dot: true }));
  const ignoredSet = new Set(ignored.map((x) => x.path));
  const candidates = review.submission.findings.filter((f) => !ignoredSet.has(f.file) && !isIgnored(f.file));
  const verified = await verifyFindings({ candidates, tools: repoTools, config, providers: i.providers });
  if (verified.usage) usage.push(verified.usage);
  return {
    outcome: {
      status: "posted",
      findings: verified.findings,
      ...base,
      note: review.note,
      dropped: verified.dropped,
      usage,
      durationMs: Date.now() - started,
    },
    diffFiles,
  };
}

/** Full server flow for one triggered review. */
export async function runPipeline(
  job: ReviewJob,
  deps: { vcs: VcsAdapter; store: Store; providers: Providers; orgConfig: DiffyConfig; workdir: string; publicUrl?: string },
): Promise<ReviewOutcome | "already_running"> {
  const pr = await deps.vcs.getPullRequest(job.projectId, job.prNumber);
  const started = await deps.store.startReview({ projectId: job.projectId, prNumber: job.prNumber, headSha: pr.headSha, trigger: job.trigger });
  if ("alreadyRunning" in started) return "already_running";

  const dir = join(deps.workdir, "checkouts", `${job.projectId.replace("/", "__")}-${job.prNumber}-${pr.headSha.slice(0, 12)}-${Date.now()}`);
  let ws: Workspace | null = null;
  const usageSink: Usage[] = [];
  let usageRecorded = false;
  try {
    ws = await Workspace.clone({ url: await deps.vcs.cloneUrl(job.projectId), dir, headSha: pr.headSha });
    const mergeBase = await ws.mergeBase(`origin/${pr.baseRef}`, pr.headSha);
    const last = job.mode === "delta" ? await deps.store.lastReviewedSha(job.projectId, job.prNumber) : null;
    if (last === pr.headSha) {
      // Already reviewed at this commit: nothing new to spend money on, nothing to post.
      const outcome = emptyOutcome("skipped", "Already reviewed at this commit; use /diffy review full to review it again");
      await deps.store.finishReview(started.reviewId, { status: "skipped", findings: [], note: outcome.note, meta: { mode: job.mode } });
      await deps.vcs.comment(job.projectId, job.prNumber, `Diffy: ${outcome.note}.`).catch(() => undefined);
      usageRecorded = true;
      return outcome;
    }
    // After a force-push/rebase the last reviewed commit is gone or unrelated: fall back to a full review.
    const fromSha = last && (await ws.isAncestor(last, pr.headSha)) ? last : mergeBase;
    const { outcome, diffFiles } = await reviewWorkspace({
      ws,
      projectId: job.projectId,
      headSha: pr.headSha,
      fromSha,
      briefSha: mergeBase,
      usageSink,
      configRef: `origin/${pr.defaultBranch}`,
      pr: { title: pr.title, body: pr.body },
      orgConfig: deps.orgConfig,
      providers: deps.providers,
      store: deps.store,
      workdir: deps.workdir,
    });
    // Record spend before posting, so a GitHub failure never hides billed tokens.
    await deps.store.recordUsage(started.reviewId, outcome.usage);
    usageRecorded = true;
    if (deps.publicUrl) outcome.runUrl = `${deps.publicUrl.replace(/\/+$/, "")}/r/${started.reviewId}`;
    const links = await deps.vcs.postReview(job.projectId, job.prNumber, pr.headSha, outcome, diffFiles);
    for (const l of links) await deps.store.linkComment(started.reviewId, l.findingId, l.commentId);
    const { usage: _u, findings, ...meta } = outcome;
    await deps.store.finishReview(started.reviewId, { status: outcome.status, findings, note: outcome.note, meta: { ...meta, mode: job.mode, fromSha } });
    return outcome;
  } catch (e) {
    if (!usageRecorded) await deps.store.recordUsage(started.reviewId, usageSink).catch(() => undefined);
    await deps.store.finishReview(started.reviewId, { status: "failed", findings: [], note: (e as Error).message });
    // Never leave the PR with only a 👀: say the review failed (message is credential-redacted by the workspace layer).
    await deps.vcs.comment(job.projectId, job.prNumber, `Diffy could not complete this review: ${(e as Error).message.slice(0, 300)}`).catch(() => undefined);
    throw e;
  } finally {
    if (ws) await ws.dispose();
    else await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
