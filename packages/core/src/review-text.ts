import type { Authorship } from "./authorship.ts";
import { DRIVERS } from "./model/cli/drivers/index.ts";
import type { Reviewer } from "./model/route.ts";
import { normalizeSeverity, SEVERITIES, SEVERITY_ICON, SEVERITY_LABEL, type Finding } from "./findings.ts";

export function reviewedByLine(reviewer: Reviewer, authorship?: Authorship): string {
  const label = DRIVERS[reviewer.cli]?.label ?? reviewer.cli;
  const spent = (reviewer.insteadOf ?? []).map((c) => ` · ${DRIVERS[c]?.label ?? c} is out of quota`).join("");
  const by = `reviewed by ${label} (${reviewer.family} ${reviewer.models.large})${spent}`;
  if (!reviewer.authorsKnown || !authorship) return `${by} · author unknown`;
  const why = authorship.source === "detected" ? `detected: ${authorship.evidence.length} marker${authorship.evidence.length === 1 ? "" : "s"}` : authorship.source;
  return `${by} · code by ${authorship.families.join(" + ")} (${why})${reviewer.sameFamily ? " · same family" : ""}`;
}

/** The whole review as one plain markdown text, for pasting into a ticket, chat or doc. */
export function reviewAsText(r: { projectId?: string; prNumber?: number; headSha?: string; findings: Finding[]; note?: string; runUrl?: string }): string {
  const head = [
    `Diffy review${r.projectId ? ` — ${r.projectId}` : ""}${r.prNumber ? ` #${r.prNumber}` : ""}`,
    r.headSha ? `Reviewed commit: ${r.headSha}` : "",
    r.runUrl ? `Run: ${r.runUrl}` : "",
    r.note ?? "",
  ].filter(Boolean);
  if (r.findings.length === 0) return [...head, "", "Nothing important found."].join("\n");
  const sorted = [...r.findings].sort((a, b) => SEVERITIES.indexOf(normalizeSeverity(a.severity)) - SEVERITIES.indexOf(normalizeSeverity(b.severity)));
  const items = sorted.map((f, i) => {
    const s = normalizeSeverity(f.severity);
    const lines = [
      `${i + 1}. ${SEVERITY_ICON[s]} ${SEVERITY_LABEL[s]} · ${f.layer === "concept" ? "Question about the approach" : "Line-level"}: ${f.title}`,
      `   ${f.file}${f.line ? `:${f.line}` : ""}`,
      ...f.body.split("\n").map((l) => `   ${l}`),
    ];
    if (f.evidence.length) lines.push("   Evidence:", ...f.evidence.map((e) => `   - ${e.file}:${e.line}${e.note ? ` — ${e.note}` : ""}`));
    if (f.skill) lines.push(`   Guided by skill: ${f.skill}`);
    return lines.join("\n");
  });
  return [...head, "", ...items].join("\n").replace(/[ \t]+$/gm, "");
}

/** A fenced block GitHub renders with its copy button; the fence is longer than any backtick run inside. */
export function fenced(text: string, lang = "markdown"): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}
