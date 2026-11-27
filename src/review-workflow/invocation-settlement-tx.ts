/**
 * Atomic external-reviewer invocation settlement transaction helpers
 * (K-WAKE-R2-007 & K-WAKE-R3-010).
 *
 * Extracted from `feedback-service.ts` so the canonical feedback commit stays
 * within its decomposition ratchet while preserving single-transaction
 * revalidation, exact resource binding, settlement-before-terminal-cleanup,
 * and durable settlement receipt recording.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import type { SupervisorActorKind } from "../supervisor/action-authority.js";
import { authorizeReviewerInvocationOperation } from "../reviewer-invocation/authority.js";
import {
  evaluateCanonicalInspectionEvidence,
  loadClaimInspectionEvidence,
  parseReviewInspectionManifest,
} from "../reviewer-invocation/inspection-manifest.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import type { InvocationSettlementReceipt } from "../reviewer-invocation/types.js";
import { WorkflowError, type InvocationSettlementContext } from "./types.js";

export interface SettledInvocationTxState {
  store: ReviewerInvocationStore;
  invocationId: string;
  routeEpoch: number;
  resourceId: string;
  protocol: "kontrol.review-browser-prompt.v1";
}

export function settleInvocationInFeedbackTx(input: {
  db: DatabaseHandle;
  reviewRoutes?: ReviewRouteStore;
  workspaces?: WorkspaceRegistry;
  extraProtectedPaths?: readonly string[];
  invocationSettlement: InvocationSettlementContext;
  reviewerPrincipalId?: string;
  sessionId: string;
  submissionId: string;
  reviewEpoch: number;
  verdict?: string;
  validatedClaim?: { handoff: { id: string }; routeEpoch: number };
}): SettledInvocationTxState {
  const { db, reviewRoutes, workspaces, invocationSettlement: invCtx } = input;
  const store = new ReviewerInvocationStore(db);
  const liveAuth = authorizeReviewerInvocationOperation({
    db,
    reviewRoutes,
    workspaces,
    principalRole: "reviewer",
    authenticatedPrincipalId: input.reviewerPrincipalId,
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectorIdentity: invCtx.connectorIdentity,
      externalEnrollmentId: invCtx.enrollmentId,
    },
    requestedEnrollmentId: invCtx.enrollmentId,
    invocationId: invCtx.invocationId,
    fencingToken: invCtx.fencingToken,
    operation: "submit_verdict",
  });
  if (!liveAuth.ok || !liveAuth.invocation) {
    throw new WorkflowError(
      `Invocation settlement authorization failed at commit (${!liveAuth.ok ? liveAuth.code : "unknown"}): ${!liveAuth.ok ? liveAuth.message : "missing invocation"}`,
      "conflict",
      409,
    );
  }
  const liveInv = liveAuth.invocation;
  if (liveAuth.enrollment.generation !== invCtx.enrollmentGeneration) {
    throw new WorkflowError(
      `Invocation settlement rejected: enrollment generation changed (${invCtx.enrollmentGeneration} != ${liveAuth.enrollment.generation}).`,
      "conflict",
      409,
    );
  }
  // K-WAKE-R3-010: Bind atomic feedback to the EXACT invocation resource!
  if (liveInv.workSessionId !== input.sessionId) {
    throw new WorkflowError(
      `Invocation settlement rejected: invocation workSessionId "${liveInv.workSessionId}" does not match feedback sessionId "${input.sessionId}".`,
      "conflict",
      409,
    );
  }
  if (liveInv.submissionId !== input.submissionId) {
    throw new WorkflowError(
      `Invocation settlement rejected: invocation submissionId "${liveInv.submissionId ?? "(none)"}" does not match feedback submissionId "${input.submissionId}".`,
      "conflict",
      409,
    );
  }
  if (liveInv.reviewEpoch !== input.reviewEpoch) {
    throw new WorkflowError(
      `Invocation settlement rejected: invocation reviewEpoch ${String(liveInv.reviewEpoch)} does not match pending reviewEpoch ${input.reviewEpoch}.`,
      "conflict",
      409,
    );
  }
  if (input.validatedClaim) {
    if (liveInv.handoffId !== input.validatedClaim.handoff.id) {
      throw new WorkflowError(
        `Invocation settlement rejected: invocation handoffId "${liveInv.handoffId ?? "(none)"}" does not match claimed handoff "${input.validatedClaim.handoff.id}".`,
        "conflict",
        409,
      );
    }
    if (liveInv.routeEpoch !== input.validatedClaim.routeEpoch) {
      throw new WorkflowError(
        `Invocation settlement rejected: invocation routeEpoch ${liveInv.routeEpoch} does not match routeEpoch ${input.validatedClaim.routeEpoch}.`,
        "conflict",
        409,
      );
    }
  }
  if (liveInv.packetSha256 && liveInv.packetSha256 !== invCtx.packetSha256) {
    throw new WorkflowError(
      "Invocation settlement rejected: packetSha256 does not match the canonical review packet.",
      "conflict",
      409,
    );
  }
  // K-WAKE-R4-012 & K-WAKE-R5-008: Revalidate server-observed inspection completeness
  // INSIDE the canonical feedback commit transaction using the SINGLE shared
  // `evaluateCanonicalInspectionEvidence` authority (including requiredSnapshotFiles
  // and manifestSha256)!
  if (input.verdict === "approve") {
    let persistedManifest: import("../reviewer-invocation/inspection-manifest.js").ReviewInspectionManifest | undefined;
    if (liveInv.inspectionManifestJson) {
      const parsed = parseReviewInspectionManifest(liveInv.inspectionManifestJson);
      if (!parsed.ok) {
        throw new WorkflowError(
          `Automated approval rejected at commit: ${parsed.reason}`,
          "conflict",
          409,
        );
      }
      persistedManifest = parsed.manifest;
    }
    const receipts = loadClaimInspectionEvidence(
      db,
      liveInv.id,
      liveInv.claimGeneration,
      liveAuth.enrollment.generation,
    );
    // K-WAKE-R8-007: Prefer canonical server egress policy injected into the
    // feedback transaction composition over incidental caller-supplied context.
    const effectiveExtraProtectedPaths = input.extraProtectedPaths ?? invCtx.extraProtectedPaths;
    const evaluated = evaluateCanonicalInspectionEvidence({
      receipts,
      manifest: persistedManifest,
      requiresImmutableInspectionManifest: Boolean(liveInv.requiresImmutableInspectionManifest),
      db,
      expectedPacketSha256: invCtx.packetSha256,
      expectedManifestSha256: liveInv.inspectionManifestSha256 ?? invCtx.inspectionManifestSha256,
      expectedSnapshotRef: invCtx.expectedSnapshotRef,
      expectedDiffSha256: invCtx.expectedDiffSha256,
      requiresSubmissionDiff: invCtx.requiresSubmissionDiff,
      changedFilePaths: invCtx.changedFilePaths,
      uncoveredPaths: invCtx.uncoveredPaths,
      requiredSnapshotFiles: invCtx.requiredSnapshotFiles,
      extraProtectedPaths: effectiveExtraProtectedPaths,
    });
    if (!evaluated.complete) {
      throw new WorkflowError(
        `Automated approval rejected at commit: ${evaluated.reason}`,
        "conflict",
        409,
      );
    }
  }
  // Mark invocation settled BEFORE workSessions.submitFeedback triggers
  // closeReviewAuthorityForTerminalSession, so terminal cleanup never
  // cancels the invocation whose verdict is being committed.
  const settled = store.markSettled(
    invCtx.invocationId,
    invCtx.fencingToken,
    new Date(),
    invCtx.enrollmentGeneration,
  );
  if (!settled) {
    throw new WorkflowError(
      `Invocation ${invCtx.invocationId} could not be settled atomically (stale claim or lease expired).`,
      "conflict",
      409,
    );
  }
  return {
    store,
    invocationId: settled.id,
    routeEpoch: settled.routeEpoch,
    resourceId: settled.resourceId ?? settled.handoffId ?? settled.id,
    protocol: "kontrol.review-browser-prompt.v1",
  };
}

export function recordInvocationSettlementReceiptTx(input: {
  settled: SettledInvocationTxState;
  invocationSettlement: InvocationSettlementContext;
  submissionId: string;
  reviewEpoch: number;
  feedbackId: string;
  verdict: string;
  actorKind?: SupervisorActorKind;
  committedHandoff?: { id: string; routeEpoch: number };
}): InvocationSettlementReceipt {
  const receipt: InvocationSettlementReceipt = {
    invocationId: input.settled.invocationId,
    enrollmentId: input.invocationSettlement.enrollmentId,
    enrollmentGeneration: input.invocationSettlement.enrollmentGeneration,
    protocol: input.settled.protocol,
    resourceKind: "review",
    resourceId: input.settled.resourceId ?? input.committedHandoff?.id ?? input.settled.invocationId,
    submissionId: input.submissionId,
    reviewEpoch: input.reviewEpoch,
    routeEpoch: input.settled.routeEpoch ?? input.committedHandoff?.routeEpoch ?? 1,
    feedbackId: input.feedbackId,
    verdict: input.verdict,
    requestFingerprint: input.invocationSettlement.requestFingerprint,
    actorKind: input.actorKind ?? "external_invocation_reviewer",
    committedAt: new Date().toISOString(),
  };
  input.settled.store.recordSettlementReceipt(receipt);
  return receipt;
}
