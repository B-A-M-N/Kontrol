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

function uniqueNonEmpty<T>(items: (T | undefined | null | false)[]): T[] {
  const seen = new Set<T>();
  const result: T[] = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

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
  /** Observed successful tool events from the work session (for evidence validation). */
  observedToolEvents?: Array<{ tool: string; path?: string; inputJson?: string; success?: boolean }>;
  /** Server-issued IDs that qualify as evidence by exact match. */
  evidenceIds?: string[];
  /** Run ID for server-issued identity qualification. */
  runId?: string;
  /** Latest submission ID for server-issued identity qualification. */
  submissionId?: string;
  /** Completion report ID for server-issued identity qualification. */
  completionReportId?: string;
}): AuditReportValidation {
  const problems: string[] = [];
  if (!Array.isArray(input.findings)) {
    return { ok: false, findings: [], problems: ["findings must be an array of structured findings"] };
  }
  // Build observed evidence tokens for validation (mirroring evaluateWorkSessionAuditCompletion).
  const successfulToolEvents = (input.observedToolEvents ?? []).filter((e) => e.success !== false);
  const inputJsonPaths = successfulToolEvents.map((e) => {
    try {
      const parsed = e.inputJson ? JSON.parse(e.inputJson) as { path?: unknown } : undefined;
      return typeof parsed?.path === "string" ? parsed.path : undefined;
    } catch { return undefined; }
  });
  const observedTokens = uniqueNonEmpty([
    ...successfulToolEvents.map((e) => e.path),
    ...inputJsonPaths,
    ...(input.evidenceIds ?? []),
    ...(input.runId ? [input.runId] : []),
    ...(input.submissionId ? [input.submissionId] : []),
    ...(input.completionReportId ? [input.completionReportId] : []),
  ]);
  const validateEvidenceRef = (ref: string): boolean => {
    if (input.observedToolEvents === undefined) return false;
    const baseTarget = ref.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "").trim();
    if (!baseTarget) return false;
    // Server-issued identities qualify by exact match.
    if (ref === input.runId
      || ref === input.submissionId
      || (input.evidenceIds ?? []).includes(ref)
      || ref === input.completionReportId) {
      return true;
    }
    if (!baseTarget.includes("/")) return false;
    return observedTokens.some((token) => {
      if (!token) return false;
      const normalized = token.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "").trim();
      if (token === ref || normalized === baseTarget) return true;
      return baseTarget.endsWith("/") && normalized.startsWith(baseTarget);
    });
  };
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
    if (finding.disposition === "FIXED") {
      if (!finding.verificationReceiptId) {
        problems.push(`finding ${finding.id} claims FIXED without independent verification evidence`);
      } else if (finding.evidenceReceiptIds.includes(finding.verificationReceiptId)) {
        problems.push(`finding ${finding.id} verificationReceiptId must be distinct from its own evidenceReceiptIds`);
      } else if (!validateEvidenceRef(finding.verificationReceiptId)) {
        problems.push(`finding ${finding.id} verificationReceiptId does not reference valid observed evidence`);
      }
      if (finding.regressionTests.length === 0) {
        problems.push(`finding ${finding.id} claims FIXED but declares no regression tests`);
      }
    }
    // Validate evidenceReceiptIds reference actual observed evidence.
    for (const ev of finding.evidenceReceiptIds) {
      if (!validateEvidenceRef(ev)) {
        problems.push(`finding ${finding.id} evidenceReceiptId "${ev}" does not reference valid observed evidence`);
      }
    }
    // Disposition-specific minimums.
    if (finding.disposition === "VERIFIED_NON_ISSUE" && finding.evidenceReceiptIds.length === 0) {
      problems.push(`finding ${finding.id} claims VERIFIED_NON_ISSUE but provides no evidence receipts`);
    }
    if (finding.disposition === "ACCEPTED_RISK" && finding.evidenceReceiptIds.length === 0) {
      problems.push(`finding ${finding.id} claims ACCEPTED_RISK but provides no evidence receipts`);
    }
    if (finding.disposition === "DEFERRED" && finding.evidenceReceiptIds.length === 0) {
      problems.push(`finding ${finding.id} claims DEFERRED but provides no evidence receipts`);
    }
    if (finding.disposition === "BLOCKED" && finding.evidenceReceiptIds.length === 0) {
      problems.push(`finding ${finding.id} claims BLOCKED but provides no evidence receipts`);
    }
    findings.push(finding);
  }
  return { ok: problems.length === 0, findings, problems };
}
