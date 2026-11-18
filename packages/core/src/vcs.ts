import type { DiffFile } from "./diff.ts";
import type { ReviewOutcome } from "./pipeline.ts";

export type PullRequestInfo = {
  title: string;
  body: string;
  headSha: string;
  baseRef: string;
  defaultBranch: string;
  isFork: boolean;
  draft: boolean;
};

/** Everything the pipeline and server need from a code host (GitHub first; GitLab/Bitbucket later). */
export interface VcsAdapter {
  getPullRequest(projectId: string, prNumber: number): Promise<PullRequestInfo>;
  /** Clone URL including credentials; the workspace strips them after fetching. */
  cloneUrl(projectId: string): Promise<string>;
  hasWriteAccess(projectId: string, user: string): Promise<boolean>;
  react(projectId: string, commentId: number, kind: "issue" | "review", reaction: "eyes"): Promise<void>;
  /** Post the review (advisory only); returns the comment id created for each inline finding. */
  postReview(projectId: string, prNumber: number, headSha: string, outcome: ReviewOutcome, diffFiles: DiffFile[]): Promise<{ findingId: string; commentId: number }[]>;
  /** Plain PR comment (used to report a failed review). */
  comment(projectId: string, prNumber: number, body: string): Promise<void>;
  reviewCommentState(projectId: string, commentId: number): Promise<{ up: number; down: number; outdated: boolean } | null>;
}
