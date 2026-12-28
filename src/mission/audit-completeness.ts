import { auditInspectionPaths, isObservedPathEvidenceRef } from "./audit-observation.js";
import {
  validateImplementationReport,
  type ImplementationExecutionReceipt,
  type ImplementationReport,
  type ImplementationReportChange,
  type ImplementationReportVerification,
} from "./implementation-report.js";
export {
  validateImplementationReport,
  extractImplementationReport,
  extractDeliveredArtifactReport,
  parseMarkdownImplementationReport,
  parseMarkdownVerificationOutcome,
  implementationReportSchema,
  EXECUTION_RECEIPT_TOOLS,
  type ImplementationExecutionReceipt,
  type ImplementationReport,
  type ImplementationReportChange,
  type ImplementationReportVerification,
  type ImplementationVerificationOutcome,
  type ImplementationReportValidationResult,
} from "./implementation-report.js";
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
  | "implementation_report_pending"
  | "implementation_report_ready"
  | "implementation_report_approved"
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
  readyToSubmitReport: boolean;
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
  /** True when the session is an implementation requiring a full report with no
   * declared audit coverage matrix, area records, or mission criteria. */
  implementationReportOnly?: boolean;
  /** Explicit non-empty report body requirement for implementationReportOnly. */
  reportBodyNonEmpty?: boolean;
  /** Blocking reasons from canonical ImplementationReport substance validation. */
  implementationReportBlockingReasons?: string[];
  /** Explicit producer/attempt mismatch blocking approval. */
  producerMismatchReason?: string;
  reviewerApproved?: boolean;
  submittableLifecycle?: boolean;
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

  const reportOnly = input.implementationReportOnly === true
    && input.requireCompleteReport === true
    && requiredComponents.length === 0
    && !hasAnyCoverage
    && blockedComponents.length === 0;

  const coverageVerified = !input.truncated
    && !evidenceRevisionMismatch
    && !input.producerMismatchReason
    && (hasAnyCoverage || reportOnly)
    && hasRequiredEvidence
    && missingComponents.length === 0
    && inProgressComponents.length === 0
    && uninspectedComponents.length === 0
    && unverifiedEvidenceComponents.length === 0;

  // Never manufacture inspectionComplete or verificationComplete for a
  // report-only implementation that had no inspection matrix.
  const inspectionComplete = !reportOnly && coverageVerified && !input.continuationPending;

  const verificationComplete = Boolean(input.verificationComplete)
    && inspectionComplete
    && blockedComponents.length === 0;

  const releaseQualified = Boolean(input.releaseQualified)
    && verificationComplete;

  const reportDelivered = input.reportDeliveryState === "report_delivered";
  const reportRequired = Boolean(input.requireCompleteReport);
  const implReportReasons = uniqueNonEmpty(input.implementationReportBlockingReasons ?? []);
  const reportEmpty = (reportOnly || implReportReasons.length > 0) && input.reportBodyNonEmpty === false;
  const reportSatisfied = !reportRequired
    || (reportDelivered && input.reportAcknowledged !== false && !reportEmpty && implReportReasons.length === 0);

  const blockingReasons: string[] = [];
  if (input.truncated) blockingReasons.push("report_truncated");
  if (input.continuationPending) blockingReasons.push("continuation_pending");
  if (evidenceRevisionMismatch) blockingReasons.push("evidence_revision_mismatch");
  if (input.producerMismatchReason) blockingReasons.push(input.producerMismatchReason);
  if (!hasAnyCoverage && !reportOnly) blockingReasons.push("empty_audit_coverage");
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
    } else if (reportEmpty) {
      blockingReasons.push("report_empty");
    } else if (input.reportAcknowledged === false) {
      blockingReasons.push("report_not_acknowledged");
    }
    for (const reason of implReportReasons) {
      if (!blockingReasons.includes(reason)) blockingReasons.push(reason);
    }
  }

  // P0-05: an audit that documented every area as inspected OR explicitly
  // blocked has accounted for its scope and may complete its report. That is
  // distinct from verification success: documented blockers keep the audit
  // eligible for report completion but never for verification or release
  // qualification, so the system never rewards suppressing blockers.
  const coverageAccountedFor = inspectionComplete || (reportOnly && coverageVerified && !input.continuationPending);
  const readyToSubmitReport = coverageVerified
    && (input.submittableLifecycle ?? !input.continuationPending);
  const completionEligible = coverageAccountedFor
    && reportSatisfied;

  let auditLifecycleState: AuditLifecycleState;
  if (reportOnly) {
    if (input.reviewerApproved && completionEligible) {
      auditLifecycleState = "implementation_report_approved";
    } else if (input.reviewerApproved) {
      auditLifecycleState = "reviewer_approved";
    } else if (completionEligible) {
      auditLifecycleState = "implementation_report_ready";
    } else {
      auditLifecycleState = "implementation_report_pending";
    }
  } else if (input.reviewerApproved && completionEligible) {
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
    readyToSubmitReport,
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

/**
 * Resolve the exact producer ACP run bound to a pending/latest submission.
 * Never silently substitutes whichever run is newest when a submission exists:
 * - If `submission.producerRunId` is recorded, resolves that exact run/attempt/dispatch key.
 * - If a submission exists WITHOUT `producerRunId` on a session that has ACP runs,
 *   returns `producer_reconciliation_required` instead of guessing the newest run.
 * - Direct submissions on sessions with zero ACP runs return `{ run: undefined }`.
 * - Pre-submission projections (`submission === undefined`) return the latest run if any.
 */
export function resolveSubmissionProducerRun<
  TRun extends { runId: string; workSessionId?: string; attemptNumber: number },
>(
  agentRegistry: {
    getRun(runId: string): TRun | undefined;
    getRunByWorkSessionId(workSessionId: string): TRun | undefined;
    listDispatchAttemptsForRun?: (runId: string) => ReadonlyArray<{
      runId?: string;
      attemptNumber?: number;
      dispatchIdempotencyKey: string;
      executionIdentitySha256?: string;
    }>;
  },
  workSessionId: string,
  submission?: {
    producerRunId?: string;
    producerAttemptNumber?: number;
    producerDispatchIdempotencyKey?: string;
    producerExecutionIdentitySha256?: string;
  },
): { run?: TRun; mismatchReason?: string } {
  if (submission?.producerRunId) {
    const boundRun = agentRegistry.getRun(submission.producerRunId);
    if (!boundRun || boundRun.workSessionId !== workSessionId) {
      return { run: undefined, mismatchReason: "producer_run_missing" };
    }
    if (
      submission.producerAttemptNumber !== undefined
      && boundRun.attemptNumber !== submission.producerAttemptNumber
    ) {
      return { run: boundRun, mismatchReason: "producer_attempt_mismatch" };
    }
    const expectedAttemptNumber = submission.producerAttemptNumber ?? boundRun.attemptNumber;
    if (submission.producerDispatchIdempotencyKey || submission.producerExecutionIdentitySha256) {
      if (!agentRegistry.listDispatchAttemptsForRun) {
        return { run: boundRun, mismatchReason: "producer_reconciliation_required" };
      }
      const attempts = agentRegistry.listDispatchAttemptsForRun(boundRun.runId);
      if (attempts.length === 0) {
        return { run: boundRun, mismatchReason: "producer_reconciliation_required" };
      }
      const matchingAttempt = attempts.find((a) => {
        if (a.runId && a.runId !== boundRun.runId) return false;
        if (a.attemptNumber !== undefined && a.attemptNumber !== expectedAttemptNumber) return false;
        if (submission.producerDispatchIdempotencyKey && a.dispatchIdempotencyKey !== submission.producerDispatchIdempotencyKey) {
          return false;
        }
        return true;
      });
      if (!matchingAttempt) {
        return {
          run: boundRun,
          mismatchReason: submission.producerDispatchIdempotencyKey
            ? "producer_dispatch_key_mismatch"
            : "producer_attempt_mismatch",
        };
      }
      if (
        submission.producerExecutionIdentitySha256
        && matchingAttempt.executionIdentitySha256 !== submission.producerExecutionIdentitySha256
      ) {
        return { run: boundRun, mismatchReason: "producer_execution_identity_mismatch" };
      }
    }
    return { run: boundRun };
  }
  const latestRun = agentRegistry.getRunByWorkSessionId(workSessionId);
  if (!submission) {
    return { run: latestRun };
  }
  if (!latestRun) {
    // Genuine direct submission: zero ACP runs exist on this work session.
    return { run: undefined };
  }
  // A submission exists without producer attribution on a session that has ACP runs.
  // Never guess whichever run is newest — require explicit reconciliation.
  return { run: undefined, mismatchReason: "producer_reconciliation_required" };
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
    message?: string;
    summaryJson?: string;
    producerRunId?: string;
    producerAttemptNumber?: number;
    producerDispatchIdempotencyKey?: string;
    producerExecutionIdentitySha256?: string;
    files?: Array<{ path: string }>;
  };
  /** Optional explicit producer-binding mismatch from resolveSubmissionProducerRun. */
  producerMismatchReason?: string;
  /** Verified source snapshot for prospective or active evaluation, kept
   * distinct from the execution cursor (`epoch:*` / `run:*`). */
  sourceSnapshot?: {
    kind?: "git" | "filesystem";
    ref: string;
  };
  observedToolEvents?: Array<{
    id?: string | number;
    tool: string;
    path?: string;
    inputJson?: string;
    outputSummary?: string;
    success?: boolean;
  }>;
  /** Dedicated execution tool events (including failed commands) for verification claims. */
  executionToolEvents?: Array<{
    id?: string | number;
    tool: string;
    path?: string;
    inputJson?: string;
    outputSummary?: string;
    success?: boolean;
  }>;
  /** Explicit server-recorded execution receipts (e.g., from mission verifier). */
  executionReceipts?: ImplementationExecutionReceipt[];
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
  const hasRunOutput = Boolean(run && run.outputJson && runOutputInfo);
  const directOrMcpWorkerReportNonEmpty = Boolean(
    !hasRunOutput
    && session.taskKind === "implementation"
    && latestSubmission?.message?.trim(),
  );
  const reportDeliveryState: ReportDeliveryState | undefined = hasRunOutput && run && runOutputInfo
    ? (runOutputInfo.storageTruncated
        ? "storage_truncated"
        : run.reportDeliveryState ?? (outputPreviewTruncated ? "execution_completed" : "report_delivered"))
    : (params.completionReportId || directOrMcpWorkerReportNonEmpty ? "report_delivered" : undefined);
  const reportAcknowledged = hasRunOutput && run && runOutputInfo
    ? Boolean(run.reportAcknowledgedSha256 && run.reportAcknowledgedSha256 === runOutputInfo.contentSha256)
    : undefined;

  const verifiedSourceRef = params.sourceSnapshot?.ref
    ?? latestSubmission?.snapshotRef
    ?? session.taskContract?.auditSource?.ref;
  const revision = verifiedSourceRef
    ?? (run ? `run:${run.runId}:attempt:${run.attemptNumber}` : `epoch:${session.reviewEpoch}`);

  const areaRecords = session.auditCoverage ?? [];
  const criterionStates = params.criterionStates ?? [];
  const requiresAuditMatrix = session.taskKind === "audit";
  const requiresReport = session.taskKind === "audit"
    || Boolean(session.taskContract?.requireCompleteReport)
    || session.taskContract?.reportDepth === "full";

  const isExecutionCursor = (value: string): boolean => /^(?:epoch:|run:)/.test(value);

  const requiredComponents = uniqueNonEmpty([
    ...(session.taskContract?.requiredComponents ?? []),
    ...areaRecords.map((a) => a.area),
    ...criterionStates.map((c) => c.criterionId),
    ...(requiresAuditMatrix && !session.taskContract?.requiredComponents?.length && !areaRecords.length && !criterionStates.length
      ? DEFAULT_AUDIT_COVERAGE_AREAS
      : []),
  ]);

  // P0-04: only SUCCESSFUL tool observations count as evidence. A failed
  // read/grep can never validate a claimed inspection, and tokens are built
  // exclusively from successful events matching the verified source revision.
  const observedInspectionPaths = uniqueNonEmpty(
    auditInspectionPaths(params.observedToolEvents ?? [], verifiedSourceRef ? { verifiedSourceRef } : undefined),
  );
  const validateEvidenceRef = (ref: string): boolean => {
    // P0-04: fail-closed. When no tool-event history was supplied, evidence
    // references are NOT accepted by default — the caller must prove the
    // observation through the event store (use getSuccessfulInspectionEvents
    // for targeted inspection history, not a fixed tail).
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
    return isObservedPathEvidenceRef(ref, observedInspectionPaths);
  };

  const inspectedFromAreas: string[] = [];
  const inProgressFromAreas: string[] = [];
  const uninspectedFromAreas: string[] = [];
  const unverifiedEvidenceFromAreas: string[] = [];
  const blockedFromAreas: BlockedAuditComponent[] = [];
  const areaEvidenceRefs: string[] = [];
  let mismatchedRevision: string | undefined;

  for (const record of areaRecords) {
    if (record.sourceRevision) {
      if (verifiedSourceRef) {
        // When a verified source snapshot is known, evidence MUST match that
        // exact source identity (an epoch cursor or different commit/fs ref
        // fails closed as evidence_revision_mismatch).
        if (record.sourceRevision !== verifiedSourceRef) {
          mismatchedRevision = record.sourceRevision;
        }
      } else if (isExecutionCursor(record.sourceRevision) && record.sourceRevision !== revision) {
        // Legacy fallback when no verified source snapshot exists yet: only
        // compare execution cursors against execution cursors — never treat a
        // real git/fs source ref as mismatched against an epoch cursor.
        mismatchedRevision = record.sourceRevision;
      }
    }
    if (record.status === "inspected") {
      if (verifiedSourceRef && !record.sourceRevision) {
        // When a verified source exists, inspected evidence MUST carry that
        // exact revision provenance; unversioned records cannot silently pass.
        unverifiedEvidenceFromAreas.push(record.area);
      } else if (record.evidenceReferences.length > 0) {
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

  const requiresImplementationReport = session.taskKind === "implementation" && requiresReport;
  const isImplementationReportOnly = requiresImplementationReport
    && requiredComponents.length === 0
    && areaRecords.length === 0
    && criterionStates.length === 0;
  const reportBodyNonEmpty = hasRunOutput
    ? Boolean(runOutputInfo?.text.trim())
    : Boolean(params.completionReportId || directOrMcpWorkerReportNonEmpty);
  const implReportValidation = requiresImplementationReport && (reportBodyNonEmpty || Boolean(latestSubmission))
    ? validateImplementationReport({
        summaryJson: latestSubmission?.summaryJson,
        runOutputJson: hasRunOutput ? run?.outputJson : undefined,
        text: hasRunOutput ? runOutputInfo?.text : latestSubmission?.message,
        deliveredReportSha256: hasRunOutput ? runOutputInfo?.contentSha256 : undefined,
        changedFilesCount: latestSubmission?.files?.length ?? 0,
        verifiedSourceRef,
        observedToolEvents: params.observedToolEvents,
        executionToolEvents: params.executionToolEvents,
        executionReceipts: params.executionReceipts,
        runId: run?.runId,
        attemptNumber: run?.attemptNumber,
      })
    : undefined;
  const effectiveProducerMismatch = params.producerMismatchReason ?? (
    latestSubmission?.producerRunId && run && latestSubmission.producerRunId !== run.runId
      ? "producer_run_mismatch"
      : latestSubmission?.producerAttemptNumber !== undefined && run && latestSubmission.producerAttemptNumber !== run.attemptNumber
        ? "producer_attempt_mismatch"
        : undefined
  );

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
    requireCompleteReport: requiresReport,
    implementationReportOnly: isImplementationReportOnly,
    reportBodyNonEmpty,
    implementationReportBlockingReasons: implReportValidation && !implReportValidation.ok
      ? implReportValidation.blockingReasons
      : undefined,
    producerMismatchReason: effectiveProducerMismatch,
    reviewerApproved: session.status === "approved",
    submittableLifecycle: ["in_progress", "changes_requested", "resuming"].includes(session.status),
  });
}
