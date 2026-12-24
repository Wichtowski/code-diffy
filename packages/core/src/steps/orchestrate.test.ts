import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../config.ts";
import { parseUnifiedDiff } from "../diff.ts";
import type { Skill } from "../skills.ts";
import { planReview } from "./orchestrate.ts";

const skill = (name: string, description: string): Skill => ({ name, description, body: "", files: {}, layer: "org", source: "pack" });
const incidental = [
  skill("jira-integration", "Retrieves Jira tickets, updates ticket status, adds comments via REST API patterns."),
  skill("agent-runtime-gateway-smoke-test", "Verify a local agent API and restore the original app connection."),
];
const general = skill("code-reviewer", "General code review.");

async function smallChange(path: string, summary: string, skills: Skill[]) {
  const files = parseUnifiedDiff(`diff --git a/${path} b/${path}\n@@ -1 +1,2 @@\n original\n+added`);
  const analysis = { changeType: "feature" as const, risk: "low" as const, riskReasons: [], conventionConcerns: [], summary };
  const { plan, usage } = await planReview({
    report: { clusters: [{ cluster: { id: "C1", files }, analysis, severity: "low", references: [] }], failures: [] },
    pr: { title: "local: refs/remotes/origin/main..refs/diffy/pull/42/head", body: "" },
    catalog: { skills, notes: [] },
    brief: "",
    config: defaultConfig({}),
    providers: {},
  });
  assert.equal(usage, null);
  assert.equal(plan.rationale, "small low-risk change");
  return plan.singleSkills;
}

test("a local HTML edit does not force skills matching incidental words in branch refs or descriptions", async () => {
  const summary = "Adds a paragraph and updates the original HTML page.";
  assert.deepEqual(await smallChange("index.html", summary, incidental), []);
  assert.deepEqual(await smallChange("index.html", summary, [...incidental, general]), ["code-reviewer"]);
});

test("small changes select the relevant subject without padding with unrelated skills", async () => {
  const skills = [...incidental, general, skill("accessibility", "Review roles and keyboard navigation.")];
  assert.deepEqual(await smallChange("index.html", "Adds accessibility labels.", skills), ["accessibility"]);
});

test("the changed language selects one reviewer even if another guide covers that language", async () => {
  const skills = [general, skill("typescript-patterns", "Type conventions."), skill("typescript-reviewer", "Check types."), skill("go-reviewer", "Review Go.")];
  assert.deepEqual(await smallChange("src/parser.ts", "Updates where tokens go.", skills), ["typescript-reviewer"]);
  assert.deepEqual(await smallChange("src/parser.go", "Updates the parser.", skills), ["go-reviewer"]);
});
