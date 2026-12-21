import { familyOf, type Family } from "./model/catalogue.ts";

export type Commit = { sha?: string; author: string; email: string; message: string };
export type AuthorshipSource = "detected" | "project" | "picked" | "unknown";
export type Authorship = { families: Family[]; models: string[]; source: AuthorshipSource; evidence: string[] };
export type Detected = { families: Family[]; models: string[]; evidence: string[] };

const MODEL_RE = /\b(claude[- ](?:opus|sonnet|haiku|fable|mythos)[- ]\d+(?:[.-]\d+)?|gpt-\d+(?:\.\d+)?(?:-[a-z]+)?|gemini-[\d.]+(?:-[a-z]+)?|swe-\d+(?:-\d+)?|grok-\d+(?:\.\d+)?)\b/gi;

/** "Claude Opus 5.5" → "claude-opus-5-5": lowercase, spaces and dots become dashes. */
const normaliseModel = (m: string) => m.toLowerCase().replace(/[\s.]+/g, "-");
const modelsIn = (text: string) => [...text.matchAll(MODEL_RE)].map((m) => normaliseModel(m[1]!));
const trailers = (message: string) => message.split("\n").filter((l) => /^co-authored-by:/i.test(l.trim()));

const BRANCH_PREFIXES: [string, Family][] = [
  ["claude/", "anthropic"],
  ["codex/", "openai"],
  ["copilot/", "other"],
  ["devin/", "cognition"],
];

/** Which model families wrote this change, from commit authors and trailers, the branch name and the PR. */
export function detectAuthors(i: { commits: Commit[]; branch?: string; pr?: { author?: string; body?: string } }): Detected {
  const families: Family[] = [];
  const models: string[] = [];
  const evidence: string[] = [];
  const add = (f: Family, why: string) => {
    if (!families.includes(f)) families.push(f);
    evidence.push(why);
  };
  const addModels = (ms: string[]) => ms.forEach((m) => models.includes(m) || models.push(m));

  i.commits.forEach((c, n) => {
    const where = `commit ${c.sha ? c.sha.slice(0, 7) : `#${n + 1}`}`;
    const trailerText = trailers(c.message).join("\n");
    const author = c.author.trim();
    if (/\bclaude\b/i.test(trailerText) || /noreply@anthropic\.com/i.test(c.message)) {
      add("anthropic", `${where}: Co-Authored-By Claude`);
      addModels(modelsIn(trailerText).filter((m) => familyOf(m) === "anthropic"));
    } else if (/generated with \[?claude code/i.test(c.message)) add("anthropic", `${where}: Generated with Claude Code`);
    if (/\b(codex|chatgpt)\b/i.test(trailerText) || /noreply@openai\.com/i.test(c.message) || /^(codex|chatgpt-codex-connector\[bot\])$/i.test(author) || /generated with codex|codex task/i.test(c.message)) {
      add("openai", `${where}: Codex`);
      addModels(modelsIn(trailerText).filter((m) => familyOf(m) === "openai"));
    }
    if (/^(copilot|copilot-swe-agent\[bot\])$/i.test(author) || /^co-authored-by:\s*copilot\b/im.test(c.message)) {
      const named = modelsIn(c.message);
      const fams = [...new Set(named.map(familyOf).filter((f): f is Family => f !== null))];
      if (fams.length) fams.forEach((f) => add(f, `${where}: Copilot (${named.join(", ")})`));
      else add("other", `${where}: Copilot`);
      addModels(named);
    }
    if (/^devin-ai-integration\[bot\]$/i.test(author) || /\bdevin\b/i.test(trailerText)) add("cognition", `${where}: Devin`);
  });

  if (i.branch) {
    const hit = BRANCH_PREFIXES.find(([p]) => i.branch!.startsWith(p));
    if (hit) add(hit[1], `branch ${i.branch}`);
  }
  if (i.pr?.body) {
    if (/generated with \[?claude code/i.test(i.pr.body)) add("anthropic", "PR body: Generated with Claude Code");
    if (/generated with codex|codex task/i.test(i.pr.body)) add("openai", "PR body: Codex");
    if (/devin\.ai\/sessions/i.test(i.pr.body)) add("cognition", "PR body: Devin session");
  }
  if (i.pr?.author) {
    if (/^devin-ai-integration\[bot\]$/i.test(i.pr.author)) add("cognition", "PR author: Devin");
    if (/^(copilot|copilot-swe-agent\[bot\])$/i.test(i.pr.author)) add("other", "PR author: Copilot");
    if (/^chatgpt-codex-connector\[bot\]$/i.test(i.pr.author)) add("openai", "PR author: Codex");
  }
  return { families, models, evidence };
}

/** Detected authors win; else the project's "written with" setting; else the caller's pick; else unknown. */
export function resolveAuthorship(detected: Detected, project?: string[], picked?: string[]): Authorship {
  if (detected.families.length) return { ...detected, source: "detected" };
  if (project?.length) return { families: project as Family[], models: [], evidence: [], source: "project" };
  if (picked?.length) return { families: picked as Family[], models: [], evidence: [], source: "picked" };
  return { families: [], models: [], evidence: [], source: "unknown" };
}
