import type { Finding } from "./findings.ts";
import type { ReviewOutcome } from "./pipeline.ts";
import type { Usage, UsageTotals } from "./usage.ts";

export type ReviewStatus = "running" | "posted" | "incomplete" | "skipped" | "failed";

export type FeedbackRecord = {
  findingId: string;
  reviewId: string;
  thumbsUp: number;
  thumbsDown: number;
  actedOn: boolean;
  replies: { author: string; body: string; at: string }[];
};

export interface Store {
  upsertProject(p: { id: string; installationId: number }): Promise<void>;
  listProjects(): Promise<{ id: string; installationId: number }[]>;
  getBrief(projectId: string, sha: string): Promise<string | null>;
  putBrief(projectId: string, sha: string, brief: string): Promise<void>;
  /** Atomic: at most one running review per (project, PR, head SHA). */
  startReview(r: { projectId: string; prNumber: number; headSha: string; trigger: string }): Promise<{ reviewId: string } | { alreadyRunning: true }>;
  finishReview(reviewId: string, r: { status: Exclude<ReviewStatus, "running">; findings: Finding[]; note?: string; meta?: unknown }): Promise<void>;
  recordUsage(reviewId: string, u: Usage[]): Promise<void>;
  lastReviewedSha(projectId: string, prNumber: number): Promise<string | null>;
  /** `month` is `YYYY-MM` (UTC). */
  monthlyUsage(projectId: string, month: string): Promise<UsageTotals>;
  linkComment(reviewId: string, findingId: string, commentId: number): Promise<void>;
  findingByComment(commentId: number): Promise<{ reviewId: string; findingId: string; projectId: string; prNumber: number } | null>;
  addReply(commentId: number, reply: { author: string; body: string; at: string }): Promise<void>;
  setReactions(commentId: number, up: number, down: number, actedOn: boolean): Promise<void>;
  postedComments(projectId: string): Promise<{ commentId: number; prNumber: number }[]>;
  feedback(projectId: string): Promise<(FeedbackRecord & { layer: string; severity: string })[]>;
  /** Dashboard queries. */
  listReviews(projectId: string, limit?: number): Promise<ReviewSummary[]>;
  getReview(reviewId: string): Promise<ReviewDetail | null>;
  usageBreakdown(projectId?: string): Promise<UsageRow[]>;
}

export type ReviewSummary = UsageTotals & {
  id: string;
  projectId: string;
  prNumber: number;
  headSha: string;
  trigger: string;
  status: ReviewStatus;
  note: string | null;
  startedAt: string;
  finishedAt: string | null;
  findingsCount: number;
  reviewer?: ReviewOutcome["reviewer"];
  mode: string | null;
};

export type ReviewDetail = ReviewSummary & { findings: Finding[]; meta: Partial<ReviewOutcome> | null; usage: Usage[] };

export type UsageRow = UsageTotals & { projectId: string; month: string; role: string; model: string; inputTokens: number; cachedInputTokens: number; outputTokens: number };

export function monthOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}
