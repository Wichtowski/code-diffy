import type { Finding } from "./findings.ts";
import type { Usage } from "./usage.ts";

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
  finishReview(reviewId: string, r: { status: Exclude<ReviewStatus, "running">; findings: Finding[]; note?: string }): Promise<void>;
  recordUsage(reviewId: string, u: Usage[]): Promise<void>;
  lastReviewedSha(projectId: string, prNumber: number): Promise<string | null>;
  /** `month` is `YYYY-MM` (UTC). */
  monthlyCostUsd(projectId: string, month: string): Promise<number>;
  linkComment(reviewId: string, findingId: string, commentId: number): Promise<void>;
  findingByComment(commentId: number): Promise<{ reviewId: string; findingId: string; projectId: string; prNumber: number } | null>;
  addReply(commentId: number, reply: { author: string; body: string; at: string }): Promise<void>;
  setReactions(commentId: number, up: number, down: number, actedOn: boolean): Promise<void>;
  postedComments(projectId: string): Promise<{ commentId: number; prNumber: number }[]>;
  feedback(projectId: string): Promise<(FeedbackRecord & { layer: string; severity: string })[]>;
}

export function monthOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}
