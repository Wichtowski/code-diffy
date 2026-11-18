import { z } from "zod";

export const EvidenceSchema = z.object({
  file: z.string(),
  line: z.number().int().positive(),
  note: z.string().optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** Most severe first. */
export const SEVERITIES = ["critical", "major", "minor", "trivial", "cosmetic"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEVERITY_ICON: Record<Severity, string> = { critical: "🔴", major: "🟠", minor: "🟡", trivial: "🔵", cosmetic: "⚪" };
export const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", major: "Major", minor: "Minor", trivial: "Trivial", cosmetic: "Cosmetic" };
export const SEVERITY_RANK: Record<Severity, number> = { critical: 0, major: 1, minor: 2, trivial: 3, cosmetic: 4 };
/** Shared by every review agent's instructions. */
export const SEVERITY_GUIDE = `Severity (be honest; most findings are not critical):
  - "critical": breaks production, security hole, or data loss/corruption. Must be fixed before merge.
  - "major": a real bug or design problem that will hurt soon. Should be fixed before merge.
  - "minor": probably wrong or against this codebase's conventions, limited impact.
  - "trivial": small improvement or unlikely edge case; fine to ignore.
  - "cosmetic": naming, wording, comments or formatting only.`;
/** Runs stored before the five-level scale used risk / warning / info. */
const LEGACY_SEVERITY: Record<string, Severity> = { risk: "major", warning: "minor", info: "trivial" };
export function normalizeSeverity(s: string): Severity {
  return (SEVERITIES as readonly string[]).includes(s) ? (s as Severity) : (LEGACY_SEVERITY[s] ?? "minor");
}

export type ReviewMode = "single" | "parallel";
/** Human label for a plan mode; also maps the old names (solo / fanout) of stored runs. */
export function reviewModeLabel(mode: string | undefined, units = 0): string {
  if (mode === "single" || mode === "solo") return "Single reviewer";
  if (mode === "parallel" || mode === "fanout") return units ? `Parallel reviewers (${units})` : "Parallel reviewers";
  return mode ?? "—";
}

export const FindingSchema = z.object({
  id: z.string(),
  layer: z.enum(["line", "concept"]),
  severity: z.enum(SEVERITIES),
  file: z.string(),
  line: z.number().int().positive().optional(),
  title: z.string().min(1),
  body: z.string(),
  evidence: z.array(EvidenceSchema),
  unitId: z.string().optional(),
  /** Name of the skill that guided this finding, if any. */
  skill: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const CandidateFindingSchema = FindingSchema.omit({ id: true });
export type CandidateFinding = z.infer<typeof CandidateFindingSchema>;

export const FindingsSubmissionSchema = z.object({
  findings: z.array(CandidateFindingSchema),
  facts: z.array(z.string()),
  summary: z.string(),
});
export type FindingsSubmission = z.infer<typeof FindingsSubmissionSchema>;
