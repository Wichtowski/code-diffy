import type { DiffyConfig } from "./config.ts";

export type TriggerDecision =
  | { kind: "review"; mode: "delta" | "full"; prNumber: number; commentId?: number; sender: string; trigger: "comment" | "label" | "ready_for_review" }
  | { kind: "reply"; commentId: number; inReplyTo: number; author: string; body: string; at: string }
  | { kind: "ignore"; reason: string };

const COMMAND = /^\/diffy\s+review(\s+full)?\s*$/i;

/** Decide what a GitHub webhook means for Diffy. Never reviews on push. Permission and fork checks are the server's job. */
export function resolveTrigger(eventName: string, payload: any, triggers: DiffyConfig["triggers"]): TriggerDecision {
  const sender = payload?.sender;
  if (sender?.type === "Bot") return { kind: "ignore", reason: "bot sender" };

  if (eventName === "issue_comment") {
    if (payload.action !== "created") return { kind: "ignore", reason: "comment not created" };
    if (!payload.issue?.pull_request) return { kind: "ignore", reason: "comment on an issue, not a PR" };
    const m = COMMAND.exec(String(payload.comment?.body ?? "").trim());
    if (!m) return { kind: "ignore", reason: "not a diffy command" };
    return { kind: "review", mode: m[1] ? "full" : "delta", prNumber: payload.issue.number, commentId: payload.comment.id, sender: sender?.login ?? "", trigger: "comment" };
  }

  if (eventName === "pull_request") {
    const prNumber = payload.pull_request?.number ?? payload.number;
    if (payload.action === "labeled" && payload.label?.name === triggers.label) {
      return { kind: "review", mode: "full", prNumber, sender: sender?.login ?? "", trigger: "label" };
    }
    if (payload.action === "ready_for_review" && triggers.readyForReview) {
      return { kind: "review", mode: "full", prNumber, sender: sender?.login ?? "", trigger: "ready_for_review" };
    }
    return { kind: "ignore", reason: `pull_request.${payload.action} is not a trigger` };
  }

  if (eventName === "pull_request_review_comment" && payload.action === "created" && payload.comment?.in_reply_to_id) {
    return {
      kind: "reply",
      commentId: payload.comment.id,
      inReplyTo: payload.comment.in_reply_to_id,
      author: payload.comment.user?.login ?? "",
      body: String(payload.comment.body ?? ""),
      at: payload.comment.created_at ?? new Date().toISOString(),
    };
  }

  return { kind: "ignore", reason: `${eventName} is not a trigger` };
}
