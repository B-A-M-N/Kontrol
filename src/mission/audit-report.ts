/**
 * Structured audit-report contract.
 *
 * An audit report is not a narrative claim: every material finding carries a
 * stable identity, the area it belongs to, the file/symbol it concerns, the
 * observed behavior, the invariant it violates, the required correction, the
 * regression tests that must exist, and an explicit disposition. A finding
 * marked FIXED is only credible with independent verification evidence; a
 * DEFERRED or BLOCKED finding stays visible and never becomes a silent pass.
 */
import { z } from "zod/v4";

export const AUDIT_FINDING_DISPOSITIONS = Object.freeze([
  "FIXED",
  "VERIFIED_NON_ISSUE",
  "ACCEPTED_RISK",
  "DEFERRED",
  "BLOCKED",
] as const);

export type AuditFindingDisposition = (typeof AUDIT_FINDING_DISPOSITIONS)[number];

export const auditFindingSchema = z.object({
  id: z.string().min(1).max(120),
  area: z.string().min(1).max(200),
  severity: z.enum(["P0", "P1", "P2", "P3"]),
  file: z.string().min(1).max(400),
  symbol: z.string().max(200).optional(),
  observedBehavior: z.string().min(1).max(4000),
  violatedInvariant: z.string().min(1).max(2000),
  evidenceReceiptIds: z.array(z.string().min(1)).max(50).default([]),
  requiredCorrection: z.string().min(1).max(4000),
  regressionTests: z.array(z.string().min(1).max(200)).max(50).default([]),
  disposition: z.enum(AUDIT_FINDING_DISPOSITIONS),
  verificationReceiptId: z.string().min(1).max(200).optional(),
});

export type AuditFinding = z.infer<typeof auditFindingSchema>;

export interface AuditReportValidation {
  ok: boolean;
  findings: AuditFinding[];
  problems: string[];
}

/**
 * Validate a submitted audit report against the audit's required areas.
 *
 * - Every finding must be structurally valid.
 * - Every finding must belong to a required area of the audit (or to an area
 *   the audit explicitly documented as blocked).
 * - Every finding must carry a disposition.
 * - A FIXED finding must carry independent verification evidence; without it
 *   the report may not claim the defect was fixed.
 */
export function validateAuditReport(input: {
  findings: unknown;
  requiredAreas: string[];
  blockedAreas?: string[];
}): AuditReportValidation {
  const problems: string[] = [];
  if (!Array.isArray(input.findings)) {
    return { ok: false, findings: [], problems: ["findings must be an array of structured findings"] };
  }
  const findings: AuditFinding[] = [];
  const seenIds = new Set<string>();
  const known = new Set<string>([
    ...input.requiredAreas.map((area) => area.trim()).filter(Boolean),
    ...(input.blockedAreas ?? []).map((area) => area.trim()).filter(Boolean),
  ]);
  for (const [index, raw] of input.findings.entries()) {
    const parsed = auditFindingSchema.safeParse(raw);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((issue) => `${issue.path.join(".") || "finding"}: ${issue.message}`).join("; ");
      problems.push(`finding[${index}] is invalid: ${detail}`);
      continue;
    }
    const finding = parsed.data;
    if (seenIds.has(finding.id)) {
      problems.push(`finding[${index}] repeats the id ${finding.id}`);
      continue;
    }
    seenIds.add(finding.id);
    if (known.size > 0 && !known.has(finding.area.trim())) {
      problems.push(`finding ${finding.id} names area "${finding.area}", which is not a required area of this audit`);
    }
    if (finding.disposition === "FIXED" && !finding.verificationReceiptId) {
      problems.push(`finding ${finding.id} claims FIXED without independent verification evidence`);
    }
    findings.push(finding);
  }
  return { ok: problems.length === 0, findings, problems };
}
