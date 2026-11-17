import { z } from "zod";

export const EvidenceSchema = z.object({
  file: z.string(),
  line: z.number().int().positive(),
  note: z.string().optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const FindingSchema = z.object({
  id: z.string(),
  layer: z.enum(["line", "concept"]),
  severity: z.enum(["info", "warning", "risk"]),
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
