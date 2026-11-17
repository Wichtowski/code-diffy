import { describe, expect, it } from "vitest";
import { monthOf, type Finding, type Usage } from "@diffy/core";
import { createSqliteStore } from "../src/index.ts";

const finding = (id: string, layer: "line" | "concept" = "line"): Finding => ({ id, layer, severity: "warning", file: "a.ts", line: 1, title: "t", body: "b", evidence: [] });
const usage = (cost: number): Usage => ({ provider: "openai", model: "m", role: "verify", inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, costUsd: cost });

describe("sqlite store", () => {
  it("round-trips briefs and projects", async () => {
    const s = createSqliteStore(":memory:");
    await s.upsertProject({ id: "o/r", installationId: 1 });
    await s.upsertProject({ id: "o/r", installationId: 2 });
    expect(await s.listProjects()).toEqual([{ id: "o/r", installationId: 2 }]);
    expect(await s.getBrief("o/r", "abc")).toBeNull();
    await s.putBrief("o/r", "abc", "the brief");
    expect(await s.getBrief("o/r", "abc")).toBe("the brief");
  });

  it("allows one running review per PR head sha", async () => {
    const s = createSqliteStore(":memory:");
    const job = { projectId: "o/r", prNumber: 7, headSha: "h1", trigger: "comment" };
    const first = await s.startReview(job);
    expect("reviewId" in first).toBe(true);
    expect(await s.startReview(job)).toEqual({ alreadyRunning: true });
    await s.finishReview((first as { reviewId: string }).reviewId, { status: "posted", findings: [] });
    expect("reviewId" in (await s.startReview(job))).toBe(true);
  });

  it("returns the head sha of the latest posted review only", async () => {
    const s = createSqliteStore(":memory:");
    const a = (await s.startReview({ projectId: "o/r", prNumber: 1, headSha: "h1", trigger: "c" })) as { reviewId: string };
    await s.finishReview(a.reviewId, { status: "posted", findings: [] });
    const b = (await s.startReview({ projectId: "o/r", prNumber: 1, headSha: "h2", trigger: "c" })) as { reviewId: string };
    await s.finishReview(b.reviewId, { status: "incomplete", findings: [] });
    expect(await s.lastReviewedSha("o/r", 1)).toBe("h1");
    expect(await s.lastReviewedSha("o/r", 2)).toBeNull();
  });

  it("sums monthly cost per project", async () => {
    const s = createSqliteStore(":memory:");
    const a = (await s.startReview({ projectId: "o/r", prNumber: 1, headSha: "h", trigger: "c" })) as { reviewId: string };
    const b = (await s.startReview({ projectId: "o/other", prNumber: 1, headSha: "h", trigger: "c" })) as { reviewId: string };
    await s.recordUsage(a.reviewId, [usage(0.5), usage(0.25)]);
    await s.recordUsage(b.reviewId, [usage(9)]);
    const month = monthOf(new Date());
    expect(await s.monthlyCostUsd("o/r", month)).toBeCloseTo(0.75, 10);
    expect(await s.monthlyCostUsd("o/r", "1999-01")).toBe(0);
  });

  it("tracks comments, replies and reactions as feedback", async () => {
    const s = createSqliteStore(":memory:");
    const r = (await s.startReview({ projectId: "o/r", prNumber: 3, headSha: "h", trigger: "c" })) as { reviewId: string };
    await s.finishReview(r.reviewId, { status: "posted", findings: [finding("F1", "concept"), finding("F2")] });
    await s.linkComment(r.reviewId, "F1", 101);
    await s.linkComment(r.reviewId, "F2", 102);
    expect(await s.findingByComment(101)).toEqual({ reviewId: r.reviewId, findingId: "F1", projectId: "o/r", prNumber: 3 });
    expect(await s.findingByComment(999)).toBeNull();
    await s.addReply(101, { author: "dev", body: "intentional", at: "2026-11-17T10:00:00Z" });
    await s.setReactions(102, 2, 1, true);
    expect(await s.postedComments("o/r")).toEqual([{ commentId: 101, prNumber: 3 }, { commentId: 102, prNumber: 3 }]);
    const fb = await s.feedback("o/r");
    expect(fb).toEqual([
      { findingId: "F1", reviewId: r.reviewId, thumbsUp: 0, thumbsDown: 0, actedOn: false, replies: [{ author: "dev", body: "intentional", at: "2026-11-17T10:00:00Z" }], layer: "concept", severity: "warning" },
      { findingId: "F2", reviewId: r.reviewId, thumbsUp: 2, thumbsDown: 1, actedOn: true, replies: [], layer: "line", severity: "warning" },
    ]);
  });
});
