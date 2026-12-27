import { createHash } from "node:crypto";
import type { EventStore } from "../event-log.js";
import type { WorkSession, WorkSessionSubmission } from "../work-sessions/types.js";
import type { DatabaseHandle } from "../db/client.js";
import type { MissionLedger } from "../mission-ledger.js";
import { validateAuditReport } from "./audit-report.js";
import { resolveAuditVerification } from "./direct-audit-verification.js";

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, ordered(record[key])]));
  }
  return value;
}

export function directAuditReportDigest(report: unknown): string {
  return createHash("sha256").update("kontrol-direct-audit-v1\0").update(JSON.stringify(ordered(report))).digest("hex");
}

export function directAuditReportEventId(submissionId: string, reportSha256: string): string {
  return `audit-report:${submissionId}:${reportSha256}`;
}

export function readBoundDirectAuditReport(eventStore: Pick<EventStore, "getEventById">, submission?: WorkSessionSubmission) {
  if (!submission?.summaryJson || typeof eventStore.getEventById !== "function") return undefined;
  try {
    const record: { kind?: string; reportVersion?: number; reportSha256?: string; coverageSha256?: string } = JSON.parse(submission.summaryJson);
    if (record.kind !== "audit_report" || ![1, 2].includes(record.reportVersion ?? 0)
      || !record.reportSha256 || !/^[\da-f]{64}$/.test(record.reportSha256)) return undefined;
    const event = eventStore.getEventById(directAuditReportEventId(submission.id, record.reportSha256));
    return event?.type === "audit.direct_report.recorded" && event.sessionId === submission.workSessionId
      && event.payload.submissionId === submission.id && event.payload.reviewEpoch === submission.reviewEpoch
      && event.payload.reportSha256 === record.reportSha256 && event.payload.accepted === true
      && event.payload.snapshotKind === submission.snapshotKind && event.payload.snapshotRef === submission.snapshotRef
      && (record.reportVersion === 1 || (event.payload.reportVersion === 2 && event.payload.coverageSha256 === record.coverageSha256
        && typeof record.coverageSha256 === "string" && /^[\da-f]{64}$/.test(record.coverageSha256)))
      ? event : undefined;
  } catch { return undefined; }
}

/** Compare the whole audit contract and coverage, including the revision-like
 * updatedAt fields, rather than trusting a caller-provided generation. */
export function directAuditCoverageDigest(session: Pick<WorkSession, "taskKind" | "taskContract" | "auditCoverage">): string {
  return directAuditReportDigest({ taskKind: session.taskKind, taskContract: session.taskContract, auditCoverage: session.auditCoverage });
}

export function directAuditRecordProblem(input: {
  deps: { db?: DatabaseHandle; missionLedger?: MissionLedger };
  session: WorkSession;
  summaryJson?: string;
  source: { kind?: string; ref?: string };
  observedToolEvents: Parameters<typeof validateAuditReport>[0]["observedToolEvents"];
  authorizeOrigin: (sessionId: string) => boolean;
  expectedSha256?: string;
  expectedCoverageSha256?: string;
  expectedSummary?: string;
}): string | undefined {
  const { session, source } = input;
  if (session.submittedBy !== "direct-audit" || session.taskKind !== "audit"
    || !source.ref || !["git", "filesystem"].includes(source.kind ?? "")) return "Missing exact direct-audit source or session.";
  try {
    const record = JSON.parse(input.summaryJson ?? "") as {
      kind?: string; reportVersion?: number; reportSha256?: string; coverageSha256?: string; reportSummary?: string;
      findings?: unknown[]; coverage?: { requiredComponents?: string[]; blockedComponents?: { component: string }[] };
    };
    if (record.kind !== "audit_report" || record.reportVersion !== 2 || typeof record.reportSummary !== "string"
      || !Array.isArray(record.findings) || !Array.isArray(record.coverage?.requiredComponents)
      || !Array.isArray(record.coverage?.blockedComponents)
      || record.coverageSha256 !== directAuditCoverageDigest(session)
      || (input.expectedCoverageSha256 !== undefined && record.coverageSha256 !== input.expectedCoverageSha256)
      || (input.expectedSummary !== undefined && record.reportSummary !== input.expectedSummary)) {
      return "Audit report version or coverage identity is stale; submit a new review epoch.";
    }
    const expected = directAuditReportDigest({
      reportVersion: 2, coverageSha256: record.coverageSha256, summary: record.reportSummary,
      findings: record.findings, coverage: record.coverage, observedCoverage: session.auditCoverage,
      workspaceSessionId: session.workspaceSessionId, source,
    });
    if (record.reportSha256 !== expected || (input.expectedSha256 !== undefined && input.expectedSha256 !== expected)) {
      return "Direct audit report digest or source identity changed.";
    }
    const verificationReceipts = resolveAuditVerification(input.deps, session.workspaceSessionId, record.findings, input.authorizeOrigin);
    const validation = validateAuditReport({
      findings: record.findings, requiredAreas: record.coverage.requiredComponents,
      blockedAreas: record.coverage.blockedComponents.map((component) => component.component),
      observedToolEvents: input.observedToolEvents, verificationReceipts,
      snapshotRef: source.ref, implementerPrincipal: session.principalId,
    });
    if (verificationReceipts.some((receipt) => receipt.snapshotKind !== source.kind)) return "Verifier snapshot kind changed.";
    if (!validation.ok) return "Direct audit receipt revalidation failed: " + validation.problems.join("; ");
    return undefined;
  } catch {
    return "Direct audit report or verification evidence could not be revalidated.";
  }
}
