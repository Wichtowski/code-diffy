import type { Store } from "./store.ts";
import type { VcsAdapter } from "./vcs.ts";

/** GitHub sends no webhook for reactions, so poll each posted comment for 👍/👎 and "outdated" (= acted on). */
export async function syncFeedback(projectId: string, deps: { store: Store; vcs: VcsAdapter }): Promise<{ updated: number }> {
  let updated = 0;
  for (const c of await deps.store.postedComments(projectId)) {
    const state = await deps.vcs.reviewCommentState(projectId, c.commentId).catch(() => null);
    if (!state) continue;
    await deps.store.setReactions(c.commentId, state.up, state.down, state.outdated);
    updated++;
  }
  return { updated };
}

type Rec = Awaited<ReturnType<Store["feedback"]>>[number];
type Bucket = { total: number; withSignal: number; useful: number; usefulRate: number };

const isUseful = (r: Rec) => r.actedOn || r.thumbsUp > r.thumbsDown;
const hasSignal = (r: Rec) => r.actedOn || r.thumbsUp + r.thumbsDown > 0 || r.replies.length > 0;

function bucket(records: Rec[]): Bucket {
  const withSignal = records.filter(hasSignal);
  const useful = withSignal.filter(isUseful).length;
  return { total: records.length, withSignal: withSignal.length, useful, usefulRate: withSignal.length ? useful / withSignal.length : 0 };
}

/** Useful = acted on, or more 👍 than 👎. The rate only counts findings that got any signal. */
export function computeStats(records: Rec[]): Bucket & { byLayer: Record<string, Bucket>; bySeverity: Record<string, Bucket> } {
  const group = (key: (r: Rec) => string) => {
    const g: Record<string, Rec[]> = {};
    for (const r of records) (g[key(r)] ??= []).push(r);
    return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, bucket(v)]));
  };
  return { ...bucket(records), byLayer: group((r) => r.layer), bySeverity: group((r) => r.severity) };
}
