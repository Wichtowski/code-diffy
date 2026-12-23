import assert from "node:assert/strict";
import { test } from "node:test";
import type { Finding, ReviewOutcome } from "@diffy/core";
import { scorePr, type ExpectedPr } from "./score.ts";

const finding = (f: Partial<Finding>): Finding => ({ id: "f", layer: "line", severity: "major", file: "src/orders/service.ts", line: 29, title: "save is not awaited", body: "The promise from save is dropped.", evidence: [], ...f }) as Finding;
const outcome = (findings: Finding[]): ReviewOutcome => ({ status: "posted", findings, notReviewed: [], ignored: [], skillsUsed: [], skillNotes: [], dropped: [], usage: [], configErrors: [], durationMs: 1 });
const missingAwait: ExpectedPr = { id: "missing-await", expected: [{ layer: "line", file: "src/orders/service.ts", lineRange: [29, 29], keywords: ["await"] }], maxFalsePositives: 1 };
const clean: ExpectedPr = { id: "clean-refactor", expected: [], maxFalsePositives: 0 };

test("a finding on the planted line is caught", () => {
  const s = scorePr(missingAwait, outcome([finding({})]));
  assert.equal(s.caught, 1);
  assert.equal(s.pass, true);
});

test("a major finding on a clean change fails the case; a trivial one does not", () => {
  assert.equal(scorePr(clean, outcome([finding({ severity: "major" })])).pass, false);
  assert.equal(scorePr(clean, outcome([finding({ severity: "trivial" })])).pass, true);
});
