import { auditInspectionPaths } from "./audit-observation.js";
import { createHash } from "node:crypto";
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

/** A reviewer may bind the origin through structured tool input before any test
 * executes. Do not require an MCP client to reproduce JSON key ordering. */
export const directAuditOriginSchema = auditFindingSchema.omit({
  disposition: true, evidenceReceiptIds: true, verificationReceiptId: true,
});
export function bindDirectAuditOrigin<T extends { id?: string; description: string; requiredAction: string; requiredVerification?: string[] }>(
  finding: T & { directAuditOrigin?: z.infer<typeof directAuditOriginSchema> },
): T {
  const { directAuditOrigin, ...ordinary } = finding;
  if (!directAuditOrigin) return ordinary as unknown as T;
  const origin: AuditFinding = { ...directAuditOrigin, disposition: "DEFERRED", evidenceReceiptIds: [] };
  const checks = [...new Set(origin.regressionTests)].sort();
  if ((finding.id && finding.id !== origin.id) || finding.requiredAction !== origin.requiredCorrection
    || (finding.requiredVerification && JSON.stringify([...new Set(finding.requiredVerification)].sort()) !== JSON.stringify(checks))) {
    throw new Error("Direct audit origin conflicts with the mission finding ID, correction, or required checks.");
  }
  if (checks.length === 0) throw new Error("Direct audit origin requires at least one declared regression check.");
  return { ...ordinary, id: origin.id, description: directAuditFindingDescription(origin),
    requiredAction: origin.requiredCorrection, requiredVerification: checks } as unknown as T;
}

/**
 * Immutable bridge between a mission finding and a direct-audit finding.
 * Mission findings have no separate area/file/invariant columns, so an
 * explicitly structured description must be recorded BEFORE verification.
 * Free-text historical descriptions cannot establish equivalence.
 */
export function directAuditFindingDescription(finding: AuditFinding): string {
  return "Kontrol direct audit finding v1\n" + JSON.stringify({
    id: finding.id, area: finding.area, severity: finding.severity, file: finding.file,
    symbol: finding.symbol ?? null, observedBehavior: finding.observedBehavior,
    violatedInvariant: finding.violatedInvariant, requiredCorrection: finding.requiredCorrection,
    regressionTests: [...new Set(finding.regressionTests)].sort(),
  });
}

export function directAuditFindingSha256(finding: AuditFinding): string {
  return createHash("sha256").update(directAuditFindingDescription(finding)).digest("hex");
}

export interface AuditVerificationReceipt {
  id: string;
  findingSha256: string;
  findingId: string;
  snapshotRef: string;
  check: string;
  status: "passed" | "failed" | "inconclusive";
  source: "server_test_runner" | "runtime_probe" | "reviewer_manual_attestation";
  verifierPrincipal: string;
}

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
  observedToolEvents?: Array<{ tool: string; path?: string; inputJson?: string; success?: boolean; sourceRevision?: string }>;
  /** Server-issued IDs that qualify as evidence by exact match. */
  evidenceIds?: string[];
  /** Run ID for server-issued identity qualification. */
  runId?: string;
  /** Latest submission ID for server-issued identity qualification. */
  submissionId?: string;
  /** Completion report ID for server-issued identity qualification. */
  completionReportId?: string;
  /** Authoritative records resolved by the server, never supplied by the reporting client. */
  verificationReceipts?: readonly AuditVerificationReceipt[];
  snapshotRef?: string;
  implementerPrincipal?: string;
}): AuditReportValidation {
  const problems: string[] = [];
  if (!Array.isArray(input.findings)) {
    return { ok: false, findings: [], problems: ["findings must be an array of structured findings"] };
  }
  // Build observed evidence tokens for validation (mirroring evaluateWorkSessionAuditCompletion).
  const observedTokens = uniqueNonEmpty([
    ...auditInspectionPaths(
      input.observedToolEvents ?? [],
      input.snapshotRef ? { verifiedSourceRef: input.snapshotRef } : undefined,
    ),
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
      } else {
        const receipts = (input.verificationReceipts ?? []).filter((receipt) => receipt.id === finding.verificationReceiptId);
        const receipt = receipts.length === 1 ? receipts[0] : undefined;
        if (!receipt || !input.snapshotRef || !input.implementerPrincipal || receipt.status !== "passed"
          || receipt.findingId !== finding.id || receipt.findingSha256 !== directAuditFindingSha256(finding)
          || receipt.snapshotRef !== input.snapshotRef
          || !receipt.verifierPrincipal || receipt.verifierPrincipal === input.implementerPrincipal
          || !["server_test_runner", "runtime_probe", "reviewer_manual_attestation"].includes(receipt.source)
          || !finding.regressionTests.includes(receipt.check)) {
          problems.push(`finding ${finding.id} verificationReceiptId lacks an independent passing check for this finding and snapshot`);
        }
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
