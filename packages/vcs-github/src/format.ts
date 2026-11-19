import { fenced, reviewAsText, reviewModeLabel, SEVERITY_ICON, SEVERITY_LABEL, sumUsage, type DiffFile, type Finding, type ReviewOutcome } from "@diffy/core";

export const SUMMARY_MARKER = "<!-- diffy:summary -->";
const sev = (f: Finding) => `${SEVERITY_ICON[f.severity]} ${SEVERITY_LABEL[f.severity]} ·`;
const MAX_NOTES = 15;
// GitHub caps a review body at 65,536 characters; the copy block shares that with the summary.
const MAX_COPY_CHARS = 30_000;

export function findingMarker(id: string): string {
  return `<!-- diffy:finding:${id} -->`;
}

export function splitByCommentable(findings: Finding[], files: DiffFile[]): { inline: Finding[]; offDiff: Finding[] } {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const inline: Finding[] = [];
  const offDiff: Finding[] = [];
  for (const f of findings) {
    const file = byPath.get(f.file);
    if (f.line && file?.commentableLines.has(f.line)) inline.push(f);
    else offDiff.push(f);
  }
  return { inline, offDiff };
}

function evidenceList(f: Finding): string {
  return f.evidence.length ? "\n\nEvidence:\n" + f.evidence.map((e) => `- \`${e.file}:${e.line}\`${e.note ? ` — ${e.note}` : ""}`).join("\n") : "";
}

export function formatInlineComment(f: Finding): string {
  const guided = f.skill ? `\n\n_Guided by skill: ${f.skill}_` : "";
  return `${sev(f)} **${f.title}**\n\n${f.body}${evidenceList(f)}${guided}\n\n${findingMarker(f.id)}`;
}

function listItem(f: Finding): string {
  const where = f.line ? `\`${f.file}:${f.line}\`` : `\`${f.file}\``;
  const guided = f.skill ? ` _(skill: ${f.skill})_` : "";
  return `- ${sev(f)} **${f.title}** — ${where}${guided}\n  ${f.body.replace(/\n/g, "\n  ")}`;
}

/** The review body. `offDiff` findings could not be anchored to a diff line, so they are listed here in full. */
export function formatSummary(outcome: ReviewOutcome, offDiff: Finding[], allInBody = false): string {
  const out: string[] = [SUMMARY_MARKER, "## Diffy review"];
  const at = outcome.headSha ? `Reviewed at \`${outcome.headSha.slice(0, 7)}\`` : "";
  const link = outcome.runUrl ? `[Open this run in Diffy](${outcome.runUrl})` : "";
  if (at || link) out.push(`_${[at, link].filter(Boolean).join(" · ")}_`);
  if (outcome.status !== "posted" && outcome.note) out.push(`**${outcome.note}**`);
  else if (outcome.note) out.push(`_${outcome.note}_`);

  const inBody = allInBody ? outcome.findings : offDiff;
  const concept = outcome.findings.filter((f) => f.layer === "concept");
  const line = outcome.findings.filter((f) => f.layer === "line");
  if (outcome.findings.length === 0 && outcome.status === "posted") out.push("Nothing important found. ✅");

  if (concept.length) {
    out.push("### Questions about the approach");
    out.push(...concept.map((f) => (inBody.includes(f) ? listItem(f) : `- ${sev(f)} **${f.title}** — see inline comment on \`${f.file}:${f.line}\``)));
  }
  if (line.length) {
    out.push("### Line-level");
    out.push(...line.map((f) => (inBody.includes(f) ? listItem(f) : `- ${sev(f)} **${f.title}** — inline on \`${f.file}:${f.line}\``)));
  }
  if (!allInBody && offDiff.length) out.push(`_${offDiff.length} finding(s) point outside the diff, so they are listed here instead of inline._`);
  if (outcome.configErrors.length) out.push("### `.diffy.yml` problems", ...outcome.configErrors.map((e) => `- ${e}`));

  const cost = sumUsage(outcome.usage).totalCostUsd;
  const details: string[] = ["<details><summary>How this review ran</summary>", ""];
  if (outcome.plan) {
    details.push(`**Review:** ${reviewModeLabel(outcome.plan.mode, outcome.plan.units.length)} — ${outcome.plan.rationale}`);
    for (const u of outcome.plan.units) details.push(`- ${u.ok ? "✅" : "❌"} \`${u.id}\` (${u.tier}) ${u.question}${u.skills.length ? ` — skills: ${u.skills.join(", ")}` : ""}${u.error ? ` — ${u.error}` : ""}`);
  }
  if (outcome.skillsUsed.length) details.push("", `**Skills loaded:** ${outcome.skillsUsed.join(", ")}`);
  if (outcome.skillNotes.length) {
    details.push("", "**Skill catalog notes:**", ...outcome.skillNotes.slice(0, MAX_NOTES).map((n) => `- ${n}`));
    if (outcome.skillNotes.length > MAX_NOTES) details.push(`- …and ${outcome.skillNotes.length - MAX_NOTES} more`);
  }
  if (outcome.notReviewed.length) details.push("", `**Not reviewed (file cap):** ${outcome.notReviewed.map((p) => `\`${p}\``).join(", ")}`);
  if (outcome.ignored.length) details.push("", `**Ignored:** ${outcome.ignored.map((p) => `\`${p}\``).join(", ")}`);
  details.push("", `**Cost:** $${cost.toFixed(2)} · **Time:** ${Math.round(outcome.durationMs / 1000)}s`, "", "</details>");
  out.push(...details);

  out.push("", "_Diffy is advisory and never blocks a merge. React 👍/👎 on comments to tell Diffy what's useful._");
  // GitHub allows no buttons in comments, but shows a copy button on every code block.
  if (outcome.findings.length) {
    const text = reviewAsText({ headSha: outcome.headSha, findings: outcome.findings, runUrl: outcome.runUrl });
    const block = text.length <= MAX_COPY_CHARS ? fenced(text) : `${fenced(text.slice(0, MAX_COPY_CHARS))}

_Truncated; the full text is on the run page._`;
    out.push("<details><summary>📋 Copy this review</summary>", "", "Use the copy button at the top right of the block.", "", block, "", "</details>");
  }
  return out.join("\n\n").replace(/\n{3,}/g, "\n\n");
}
