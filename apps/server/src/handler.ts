import { resolveTrigger, type DiffyConfig, type Store, type VcsAdapter } from "@diffy/core";
import type { JobQueue } from "./queue.ts";

export type HandleResult = "enqueued" | "ignored" | "duplicate" | "forbidden" | "fork" | "installed" | "reply_saved";

const MAX_SEEN = 5000;

export async function handleEvent(
  evt: { id: string; name: string; payload: any },
  deps: { queue: JobQueue; store: Store; vcsFor(installationId: number): VcsAdapter; seenDeliveries: Set<string>; orgConfig: DiffyConfig },
): Promise<HandleResult> {
  const { payload } = evt;
  // Repo webhooks (personal-token mode) carry no installation; 0 means "the token adapter".
  const installationId: number = payload?.installation?.id ?? 0;

  if (evt.name === "installation" || evt.name === "installation_repositories") {
    const repos: { full_name: string }[] = evt.name === "installation" ? (payload.repositories ?? []) : (payload.repositories_added ?? []);
    if (installationId && (payload.action === "created" || payload.action === "added" || payload.action === "new_permissions_accepted")) {
      for (const r of repos) await deps.store.upsertProject({ id: r.full_name, installationId });
      return "installed";
    }
    return "ignored";
  }

  if (deps.seenDeliveries.has(evt.id)) return "duplicate";
  deps.seenDeliveries.add(evt.id);
  if (deps.seenDeliveries.size > MAX_SEEN) deps.seenDeliveries.delete(deps.seenDeliveries.values().next().value!);

  const projectId: string | undefined = payload?.repository?.full_name;
  if (!projectId) return "ignored";

  const decision = resolveTrigger(evt.name, payload, deps.orgConfig.triggers);
  if (decision.kind === "ignore") return "ignored";

  if (decision.kind === "reply") {
    if (!(await deps.store.findingByComment(decision.inReplyTo))) return "ignored";
    await deps.store.addReply(decision.inReplyTo, { author: decision.author, body: decision.body, at: decision.at });
    return "reply_saved";
  }

  await deps.store.upsertProject({ id: projectId, installationId });
  const vcs = deps.vcsFor(installationId);
  if (!(await vcs.hasWriteAccess(projectId, decision.sender))) return "forbidden";
  const pr = await vcs.getPullRequest(projectId, decision.prNumber);
  if (pr.isFork) return "fork";

  const ok = deps.queue.enqueue({ projectId, installationId, prNumber: decision.prNumber, mode: decision.mode, trigger: decision.trigger, headSha: pr.headSha });
  if (decision.commentId) await vcs.react(projectId, decision.commentId, "issue", "eyes").catch(() => undefined);
  return ok ? "enqueued" : "duplicate";
}
