/**
 * Audit-completeness contract for delegated and supervised inspection work.
 *
 * Ensures that truncated outputs, pending continuations, or uninspected
 * components never masquerade as a complete audit.
 */

import { extractFinalAcpOutputInfo, type ReportDeliveryState } from "../acp-registry.js";
import type { AuditAreaRecord, WorkSessionTaskContract, WorkSessionTaskKind } from "../work-sessions.js";

export const DEFAULT_AUDIT_COVERAGE_AREAS = Object.freeze([
  "scope_analysis",
  "implementation_inspection",
  "test_and_verification_review",
  "findings_and_report",
]);

export type AuditLifecycleState =
  | "investigation_in_progress"
  | "intermediate_report_delivered"
  | "inspection_complete"
  | "inspection_blocked"
  | "report_complete_with_blockers"
  | "implementation_verified"
  | "reviewer_approved"
  | "audit_complete";

export interface BlockedAuditComponent {
  component: string;
  reason: string;
  evidenceReference?: string;
}

export interface AuditCoverage {
  requiredComponents: string[];
  inspectedComponents: string[];
  inProgressComponents?: string[];
  blockedComponents: BlockedAuditComponent[];
}

export interface AuditCompletenessContract {
  source: string;
  revision: string;
  inspectionComplete: boolean;
  coverageAccountedFor: boolean;
  verificationComplete: boolean;
  releaseQualified: boolean;
  completionEligible: boolean;
  auditLifecycleState: AuditLifecycleState;
  reportDeliveryState?: ReportDeliveryState;
  reportDelivered: boolean;
  truncated: boolean;
  continuationPending: boolean;
  evidenceRevisionMismatch: boolean;
  coverage: AuditCoverage;
  missingComponents: string[];
  inspectedComponents: string[];
  uninspectedComponents: string[];
  unverifiedEvidenceComponents?: string[];
  evidenceReferences: string[];
  reportAcknowledged?: boolean;
  blockingReasons: string[];
}

export interface EvaluateAuditCompletenessInput {
  source: string;
  revision: string;
  truncated: boolean;
  continuationPending: boolean;
  requiredComponents?: string[];
  inspectedComponents?: string[];
  inProgressComponents?: string[];
  uninspectedComponents?: string[];
  unverifiedEvidenceComponents?: string[];
  blockedComponents?: BlockedAuditComponent[];
  evidenceReferences?: string[];
  evidenceRevision?: string;
  verificationComplete?: boolean;
  releaseQualified?: boolean;
  reportDeliveryState?: ReportDeliveryState;
  reportAcknowledged?: boolean;
  requireCompleteReport?: boolean;
  reviewerApproved?: boolean;
}

function uniqueNonEmpty(items: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item) continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeBlocked(items: BlockedAuditComponent[]): BlockedAuditComponent[] {
  const seen = new Set<string>();
  const out: BlockedAuditComponent[] = [];
  for (const item of items) {
    const component = item?.component?.trim();
    const reason = item?.reason?.trim();
    if (!component || !reason || seen.has(component)) continue;
    seen.add(component);
    const evidenceReference = item.evidenceReference?.trim();
    out.push({
      component,
      reason,
      ...(evidenceReference ? { evidenceReference } : {}),
    });
  }
  return out;
}

export function evaluateAuditCompleteness(
  input: EvaluateAuditCompletenessInput,
): AuditCompletenessContract {
  const requiredComponents = uniqueNonEmpty(input.requiredComponents ?? []);
  const inspectedComponents = uniqueNonEmpty(input.inspectedComponents ?? []);
  const inProgressComponents = uniqueNonEmpty(input.inProgressComponents ?? []);
  const uninspectedComponents = uniqueNonEmpty(input.uninspectedComponents ?? []);
  const unverifiedEvidenceComponents = uniqueNonEmpty(input.unverifiedEvidenceComponents ?? []);
  const blockedComponents = normalizeBlocked(input.blockedComponents ?? []);
  const evidenceReferences = uniqueNonEmpty(input.evidenceReferences ?? []);
  const evidenceRevisionMismatch = Boolean(
    input.evidenceRevision?.trim() && input.evidenceRevision.trim() !== input.revision.trim(),
  );

  const inspectedSet = new Set(inspectedComponents);
  const inProgressSet = new Set(inProgressComponents);
  const uninspectedSet = new Set(uninspectedComponents);
  const unverifiedSet = new Set(unverifiedEvidenceComponents);
  const blockedSet = new Set(blockedComponents.map((b) => b.component));

  const missingComponents = requiredComponents.filter((component) => {
    if (uninspectedSet.has(component) || inProgressSet.has(component) || unverifiedSet.has(component)) return true;
    if (inspectedSet.has(component)) return false;
    if (blockedSet.has(component)) return false;
    return true;
  });

  const hasAnyCoverage = requiredComponents.length > 0
    ? (inspectedComponents.length > 0 || blockedComponents.length > 0)
    : inspectedComponents.length > 0;
  const hasRequiredEvidence = inspectedComponents.length === 0 || evidenceReferences.length > 0;

  const inspectionComplete = !input.truncated
    && !input.continuationPending
    && !evidenceRevisionMismatch
    && hasAnyCoverage
    && hasRequiredEvidence
    && missingComponents.length === 0
    && inProgressComponents.length === 0
    && uninspectedComponents.length === 0
    && unverifiedEvidenceComponents.length === 0;

  const verificationComplete = Boolean(input.verificationComplete)
    && inspectionComplete
    && blockedComponents.length === 0;

  const releaseQualified = Boolean(input.releaseQualified)
    && verificationComplete;

  const reportDelivered = input.reportDeliveryState === "report_delivered";
  const reportRequired = Boolean(input.requireCompleteReport);
  const reportSatisfied = !reportRequired
    || (reportDelivered && input.reportAcknowledged !== false);

  const blockingReasons: string[] = [];
  if (input.truncated) blockingReasons.push("report_truncated");
  if (input.continuationPending) blockingReasons.push("continuation_pending");
  if (evidenceRevisionMismatch) blockingReasons.push("evidence_revision_mismatch");
  if (!hasAnyCoverage) blockingReasons.push("empty_audit_coverage");
  if (!hasRequiredEvidence) blockingReasons.push("missing_evidence_references");
  if (missingComponents.length > 0) blockingReasons.push(`missing_components:${missingComponents.join(",")}`);
  if (inProgressComponents.length > 0) blockingReasons.push(`in_progress_components:${inProgressComponents.join(",")}`);
  if (uninspectedComponents.length > 0) blockingReasons.push(`uninspected_components:${uninspectedComponents.join(",")}`);
  if (unverifiedEvidenceComponents.length > 0) blockingReasons.push(`unverified_evidence:${unverifiedEvidenceComponents.join(",")}`);
  if (blockedComponents.length > 0) blockingReasons.push(`blocked_components:${blockedComponents.map((b) => b.component).join(",")}`);
  if (reportRequired) {
    if (input.reportDeliveryState === undefined) {
      blockingReasons.push("report_missing");
    } else if (!reportDelivered) {
      blockingReasons.push(`report_not_delivered:${input.reportDeliveryState}`);
    } else if (input.reportAcknowledged === false) {
      blockingReasons.push("report_not_acknowledged");
    }
  }

  // P0-05: an audit that documented every area as inspected OR explicitly
  // blocked has accounted for its scope and may complete its report. That is
  // distinct from verification success: documented blockers keep the audit
  // eligible for report completion but never for verification or release
  // qualification, so the system never rewards suppressing blockers.
  const coverageAccountedFor = inspectionComplete;
  const completionEligible = coverageAccountedFor
    && reportSatisfied;

  let auditLifecycleState: AuditLifecycleState;
  if (input.reviewerApproved && completionEligible) {
    auditLifecycleState = "audit_complete";
  } else if (input.reviewerApproved) {
    auditLifecycleState = "reviewer_approved";
  } else if (verificationComplete) {
    auditLifecycleState = "implementation_verified";
  } else if (coverageAccountedFor && reportSatisfied && blockedComponents.length > 0) {
    auditLifecycleState = "report_complete_with_blockers";
  } else if (blockedComponents.length > 0 && missingComponents.length === 0 && inProgressComponents.length === 0) {
    auditLifecycleState = "inspection_blocked";
  } else if (inspectionComplete && reportSatisfied) {
    auditLifecycleState = "inspection_complete";
  } else if (reportDelivered && (missingComponents.length > 0 || uninspectedComponents.length > 0 || inProgressComponents.length > 0)) {
    auditLifecycleState = "intermediate_report_delivered";
  } else {
    auditLifecycleState = "investigation_in_progress";
  }

  return {
    source: input.source,
    revision: input.revision,
    inspectionComplete,
    coverageAccountedFor,
    verificationComplete,
    releaseQualified,
    completionEligible,
    auditLifecycleState,
    ...(input.reportDeliveryState !== undefined ? { reportDeliveryState: input.reportDeliveryState } : {}),
    reportDelivered,
    ...(input.reportAcknowledged !== undefined ? { reportAcknowledged: input.reportAcknowledged } : {}),
    truncated: input.truncated,
    continuationPending: input.continuationPending,
    evidenceRevisionMismatch,
    coverage: {
      requiredComponents,
      inspectedComponents,
      inProgressComponents,
      blockedComponents,
    },
    missingComponents,
    inspectedComponents,
    uninspectedComponents,
    ...(unverifiedEvidenceComponents.length > 0 ? { unverifiedEvidenceComponents } : {}),
    evidenceReferences,
    blockingReasons,
  };
}

export function evaluateWorkSessionAuditCompletion(params: {
  session: {
    id: string;
    status: string;
    reviewEpoch: number;
    taskKind?: WorkSessionTaskKind;
    taskContract?: WorkSessionTaskContract;
    auditCoverage?: AuditAreaRecord[];
  };
  run?: {
    runId: string;
    agentName: string;
    attemptNumber: number;
    outputJson?: string;
    outputPreview?: string;
    reportDeliveryState?: ReportDeliveryState;
    reportAcknowledgedSha256?: string;
  };
  latestSubmission?: {
    id: string;
    snapshotRef?: string;
    files?: Array<{ path: string }>;
  };
  observedToolEvents?: Array<{
    tool: string;
    path?: string;
    inputJson?: string;
    outputSummary?: string;
    success?: boolean;
  }>;
  criterionStates?: Array<{ criterionId: string; status: string }>;
  evidenceIds?: string[];
  completionReportId?: string;
  supervisorStatus?: string;
  allowPendingSessionApproval?: boolean;
}): AuditCompletenessContract {
  const { session, run, latestSubmission } = params;
  const runOutputInfo = run ? extractFinalAcpOutputInfo(run.outputJson, run.outputPreview) : undefined;
  const previewBytes = Buffer.byteLength(run?.outputPreview ?? "", "utf8");
  const outputPreviewTruncated = Boolean(
    run && runOutputInfo && (previewBytes < runOutputInfo.totalBytes || runOutputInfo.storageTruncated),
  );
  const reportDeliveryState: ReportDeliveryState | undefined = run && runOutputInfo
    ? (runOutputInfo.storageTruncated
        ? "storage_truncated"
        : run.reportDeliveryState ?? (outputPreviewTruncated ? "execution_completed" : "report_delivered"))
    : (params.completionReportId ? "report_delivered" : undefined);
  const reportAcknowledged = run && runOutputInfo
    ? Boolean(run.reportAcknowledgedSha256 && run.reportAcknowledgedSha256 === runOutputInfo.contentSha256)
    : undefined;

  const revision = latestSubmission?.snapshotRef
    ?? (run ? `run:${run.runId}:attempt:${run.attemptNumber}` : `epoch:${session.reviewEpoch}`);

  const areaRecords = session.auditCoverage ?? [];
  const criterionStates = params.criterionStates ?? [];
  const isAuditSession = session.taskKind === "audit" || Boolean(session.taskContract?.requireCompleteReport);

  const requiredComponents = uniqueNonEmpty([
    ...(session.taskContract?.requiredComponents ?? []),
    ...areaRecords.map((a) => a.area),
    ...criterionStates.map((c) => c.criterionId),
    ...(isAuditSession && !session.taskContract?.requiredComponents?.length && !areaRecords.length && !criterionStates.length
      ? DEFAULT_AUDIT_COVERAGE_AREAS
      : []),
  ]);

  // P0-04: only SUCCESSFUL tool observations count as evidence. A failed
  // read/grep can never validate a claimed inspection, and tokens are built
  // exclusively from successful events.
  const successfulToolEvents = (params.observedToolEvents ?? []).filter((e) => e.success !== false);
  // P0: a generic tool name or an arbitrary input string is NOT evidence —
  // the observed inspected PATH is. A successful `read` of unrelated.ts does
  // not demonstrate that a required area was inspected, so a bare tool-name
  // reference like "read" never validates. inputJson contributes only its
  // structured path field, never its raw text.
  const inputJsonPaths = successfulToolEvents.map((e) => {
    try {
      const parsed = e.inputJson ? JSON.parse(e.inputJson) as { path?: unknown } : undefined;
      return typeof parsed?.path === "string" ? parsed.path : undefined;
    } catch { return undefined; }
  });
  const observedTokens = uniqueNonEmpty([
    ...successfulToolEvents.map((e) => e.path),
    ...inputJsonPaths,
    ...(latestSubmission?.files ?? []).map((f) => f.path),
    ...(params.evidenceIds ?? []),
    ...(params.completionReportId ? [params.completionReportId] : []),
    ...(latestSubmission?.id ? [latestSubmission.id] : []),
    ...(run?.runId ? [run.runId] : []),
  ]);
  const validateEvidenceRef = (ref: string): boolean => {
    // P0-04: fail-closed. When no tool-event history was supplied, evidence
    // references are NOT accepted by default — the caller must prove the
    // observation through the event store (use getAllToolEvents for the
    // complete bounded history, not a fixed tail).
    if (params.observedToolEvents === undefined) return false;
    const baseTarget = ref.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "").trim();
    if (!baseTarget) return false;
    // Server-issued identities (evidence receipts, run/submission/report IDs)
    // qualify by exact match; they are not model-invented path claims.
    if (ref === run?.runId
      || ref === latestSubmission?.id
      || (params.evidenceIds ?? []).includes(ref)
      || ref === params.completionReportId) {
      return true;
    }
    // A bare tool name (or any token without a path separator) cannot prove
    // an inspection of a specific location.
    if (!baseTarget.includes("/")) return false;
    return observedTokens.some((token) => {
      if (!token) return false;
      const normalized = token.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "").trim();
      if (token === ref || normalized === baseTarget) return true;
      // A directory-shaped reference is proven by any successful observation
      // strictly inside it (area prefix evidence).
      return baseTarget.endsWith("/") && normalized.startsWith(baseTarget);
    });
  };

  const inspectedFromAreas: string[] = [];
  const inProgressFromAreas: string[] = [];
  const uninspectedFromAreas: string[] = [];
  const unverifiedEvidenceFromAreas: string[] = [];
  const blockedFromAreas: BlockedAuditComponent[] = [];
  const areaEvidenceRefs: string[] = [];
  let mismatchedRevision: string | undefined;

  for (const record of areaRecords) {
    if (record.sourceRevision && record.sourceRevision !== revision) {
      mismatchedRevision = record.sourceRevision;
    }
    if (record.status === "inspected") {
      if (record.evidenceReferences.length > 0) {
        const verifiedRefs = record.evidenceReferences.filter(validateEvidenceRef);
        if (verifiedRefs.length > 0) {
          inspectedFromAreas.push(record.area);
          areaEvidenceRefs.push(...verifiedRefs);
        } else {
          unverifiedEvidenceFromAreas.push(record.area);
        }
      } else {
        uninspectedFromAreas.push(record.area);
      }
    } else if (record.status === "in_progress") {
      inProgressFromAreas.push(record.area);
    } else if (record.status === "blocked") {
      if (record.blockerReason?.trim()) {
        blockedFromAreas.push({
          component: record.area,
          reason: record.blockerReason.trim(),
          evidenceReference: record.evidenceReferences[0],
        });
      } else {
        uninspectedFromAreas.push(record.area);
      }
    } else {
      uninspectedFromAreas.push(record.area);
    }
  }

  const verifiedCriteria = criterionStates
    .filter((c) => c.status === "verified")
    .map((c) => c.criterionId);
  const uninspectedCriteria = criterionStates
    .filter((c) => c.status !== "verified")
    .map((c) => c.criterionId);

  const allCriteriaVerified = criterionStates.length > 0
    ? uninspectedCriteria.length === 0
    : inspectedFromAreas.length > 0 && blockedFromAreas.length === 0;

  const continuationPending = params.allowPendingSessionApproval
    ? session.status === "cancelling"
    : session.status === "in_progress"
      || session.status === "resuming"
      || session.status === "cancelling"
      || Boolean(params.supervisorStatus && !["completed", "failed", "cancelled", "stopped", "paused"].includes(params.supervisorStatus));

  return evaluateAuditCompleteness({
    source: run ? `acp:${run.agentName}:${run.runId}` : `work_session:${session.id}`,
    revision,
    evidenceRevision: mismatchedRevision,
    truncated: Boolean(
      runOutputInfo?.storageTruncated
      || (reportDeliveryState !== undefined && reportDeliveryState !== "report_delivered"),
    ),
    continuationPending,
    requiredComponents,
    inspectedComponents: [...inspectedFromAreas, ...verifiedCriteria],
    inProgressComponents: inProgressFromAreas,
    uninspectedComponents: [...uninspectedFromAreas, ...uninspectedCriteria],
    unverifiedEvidenceComponents: unverifiedEvidenceFromAreas,
    blockedComponents: blockedFromAreas,
    evidenceReferences: [
      ...areaEvidenceRefs,
      ...(params.evidenceIds ?? []),
      ...(params.completionReportId ? [params.completionReportId] : []),
      ...(latestSubmission?.id ? [latestSubmission.id] : []),
    ],
    verificationComplete: allCriteriaVerified,
    releaseQualified: false,
    reportDeliveryState,
    reportAcknowledged,
    requireCompleteReport: Boolean(session.taskContract?.requireCompleteReport || session.taskKind === "audit"),
    reviewerApproved: session.status === "approved",
  });
}
