/**
 * External Reviewer Invocation Settlement Service
 * (K-WAKE-R2-006, K-WAKE-R2-007, K-WAKE-R2-014, K-WAKE-R3-009, K-WAKE-R3-016).
 *
 * Guarantees:
 * - Every idempotent replay authenticates caller & receipt ownership via
 *   `authorizeSettlementReceiptRead(...)` BEFORE returning any committed receipt.
 * - `submitReviewVerdict` delegates atomically to `reviewWorkflow.provideFeedback`
 *   with `actorKind: "external_invocation_reviewer"`.
 * - `resolveConsultation` delegates atomically to `agentMessages.acceptReply`.
 * - `submitSupervisorDecision` commits through the canonical `modelDecisions`
 *   store inside the SAME SQLite transaction so the supervisor runtime advances.
 * - `acknowledgeApprovalNotice` acknowledges receipt ONLY — never settles approvals.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import type { AgentMessageManager } from "../agent-messages.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import { commitCanonicalConsultationReply } from "../agent-messaging/reply-commit-service.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore, EventStoreEvent } from "../event-log.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewWorkflowService } from "../review-workflow/types.js";
import type { SupervisorRuns } from "../supervisor-runs.js";
import { evaluateSupervisorMutationAuthority } from "../supervisor/action-authority.js";
import type { SupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import { parseCloudSupervisorDecision } from "../supervisor-model/schema.js";
import type { CloudSupervisorDecision } from "../supervisor-model/types.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import {
  authorizeReviewerInvocationOperation,
  authorizeSettlementReceiptRead,
} from "./authority.js";
import type { createInvocationInspectionService } from "./inspection-service.js";
import {
  deriveRequiredInspectionFiles,
  requiresSubmissionDiffInspection,
} from "./inspection-manifest.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import type { InvocationSettlementReceipt } from "./types.js";

function computeRequestFingerprint(payload: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export interface SettlementServiceDeps {
  db: DatabaseHandle;
  reviewRoutes?: ReviewRouteStore;
  workspaces?: WorkspaceRegistry;
  workSessions: {
    get(id: string): {
      id: string;
      workspaceSessionId: string;
      latestSubmission?: {
        id: string;
        diffSha256?: string;
        reviewEpoch: number;
        snapshotRef?: string;
        snapshotCommit?: string;
        files?: Array<{ path: string; previousPath?: string; type?: string; status?: string }>;
        coverage?: { uncoveredPaths?: string[] };
      };
    } | undefined;
  };
  reviewWorkflow: ReviewWorkflowService;
  inspectionService: ReturnType<typeof createInvocationInspectionService>;
  agentMessages?: AgentMessageManager;
  agentRegistry?: AgentRegistryManager;
  dispatchOutbox?: DispatchOutbox;
  supervisorRuns?: SupervisorRuns;
  modelDecisions?: SupervisorModelDecisionStore;
  onSupervisorDecisionCommitted?: (workSessionId: string) => void;
  eventStore?: EventStore;
  extraProtectedPaths?: readonly string[];
}

export function createInvocationSettlementService(deps: SettlementServiceDeps) {
  const invocations = new ReviewerInvocationStore(deps.db);

  /**
   * K-WAKE-R3-009: Check for existing settlement receipt AND authorize the
   * caller BEFORE revealing either the receipt or a fingerprint conflict!
   */
  function checkAuthorizedReplay(input: {
    principalRole?: string;
    authenticatedPrincipalId?: string;
    connectionContext?: ConnectionContext;
    requestedEnrollmentId?: string;
    invocationId: string;
    requestFingerprint: string;
    now?: Date;
  }):
    | { status: "not_settled" }
    | { status: "matched"; receipt: InvocationSettlementReceipt }
    | { status: "denied"; code: string; message: string } {
    const existing = invocations.getSettlementReceipt(input.invocationId);
    if (!existing) return { status: "not_settled" };

    const auth = authorizeSettlementReceiptRead({
      db: deps.db,
      workspaces: deps.workspaces,
      principalRole: input.principalRole,
      authenticatedPrincipalId: input.authenticatedPrincipalId,
      connectionContext: input.connectionContext,
      requestedEnrollmentId: input.requestedEnrollmentId,
      invocationId: input.invocationId,
      receipt: existing,
      now: input.now,
    });
    if (!auth.ok) {
      return { status: "denied", code: auth.code, message: auth.message };
    }
    if (existing.requestFingerprint === input.requestFingerprint) {
      return { status: "matched", receipt: existing };
    }
    return {
      status: "denied",
      code: "settlement_conflict",
      message: `Invocation ${input.invocationId} was already settled with a different request payload (verdict=${existing.verdict}).`,
    };
  }

  return {
    async submitReviewVerdict(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      packetSha256: string;
      verdict: "approve" | "changes_requested" | "reject";
      comments: string;
      requiredActions?: string[];
      now?: Date;
    }): Promise<
      | {
          ok: true;
          settled: true;
          idempotentReplay: boolean;
          invocationId: string;
          workSessionId: string;
          verdict: string;
          feedbackId?: string;
          receipt: InvocationSettlementReceipt;
        }
      | { ok: false; code: string; message: string }
    > {
      const requestFingerprint = computeRequestFingerprint({
        op: "submit_review_verdict",
        invocationId: input.invocationId,
        packetSha256: input.packetSha256,
        verdict: input.verdict,
        comments: input.comments,
        requiredActions: input.requiredActions ?? [],
      });

      const replay = checkAuthorizedReplay({
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        requestFingerprint,
        now: input.now,
      });
      if (replay.status === "denied") return { ok: false, code: replay.code, message: replay.message };
      if (replay.status === "matched") {
        const inv = invocations.get(input.invocationId);
        return {
          ok: true,
          settled: true,
          idempotentReplay: true,
          invocationId: replay.receipt.invocationId,
          workSessionId: inv?.workSessionId ?? "",
          verdict: replay.receipt.verdict,
          ...(replay.receipt.feedbackId ? { feedbackId: replay.receipt.feedbackId } : {}),
          receipt: replay.receipt,
        };
      }

      const auth = authorizeReviewerInvocationOperation({
        db: deps.db,
        reviewRoutes: deps.reviewRoutes,
        workspaces: deps.workspaces,
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        fencingToken: input.fencingToken,
        operation: "submit_verdict",
        now: input.now,
      });
      if (!auth.ok || !auth.invocation) {
        return { ok: false, code: !auth.ok ? auth.code : "unknown", message: !auth.ok ? auth.message : "Unauthorized." };
      }
      const inv = auth.invocation;
      if (inv.packetSha256 && inv.packetSha256 !== input.packetSha256) {
        return {
          ok: false,
          code: "packet_hash_mismatch",
          message: "Settlement rejected: packetSha256 does not match the canonical immutable review packet.",
        };
      }

      const route = auth.route ?? deps.reviewRoutes?.getRouteBySession(inv.workSessionId);
      if (input.verdict === "changes_requested" && route && route.completedReviewRounds >= route.maxReviewRounds) {
        return {
          ok: false,
          code: "round_budget_exhausted",
          message: `Round budget exhausted (${route.completedReviewRounds}/${route.maxReviewRounds}); escalate to human operator rather than continuing or auto-approving.`,
        };
      }

      const session = deps.workSessions.get(inv.workSessionId);
      const latest = session?.latestSubmission;
      if (!session || !latest) {
        return { ok: false, code: "submission_not_found", message: "Work session or latest submission not found." };
      }
      if (inv.submissionId && latest.id !== inv.submissionId) {
        if (inv.handoffId) invocations.supersedeForHandoff(inv.handoffId);
        return {
          ok: false,
          code: "submission_superseded",
          message: `Settlement rejected: submission ${inv.submissionId} was superseded by ${latest.id}.`,
        };
      }

      // K-WAKE-R5-007, R6-008, R7-003 & R7-006: Derive/enforce deletion-aware canonical
      // required-inspection manifest (including submission_diff for deleted/renamed files
      // and persisted admission manifest verification) in BOTH preflight AND commit!
      const changedFiles = latest.files ?? [];
      const changedFilePaths = changedFiles.map((f) => f.path);
      const uncoveredPaths = latest.coverage?.uncoveredPaths ?? [];
      const requiredSnapshotFiles = deriveRequiredInspectionFiles({
        changedFiles,
        uncoveredPaths,
      });
      const expectedSnapshotRef = latest.snapshotRef ?? latest.snapshotCommit;
      const requiresDiff = requiresSubmissionDiffInspection(changedFiles);
      let inspectionManifestSha256: string | undefined;

      if (input.verdict === "approve") {
        const completeness = deps.inspectionService.evaluateApprovalInspectionCompleteness({
          invocationId: inv.id,
          claimGeneration: inv.claimGeneration,
          expectedPacketSha256: input.packetSha256,
          expectedSnapshotRef,
          expectedDiffSha256: latest.diffSha256,
          requiresSubmissionDiff: requiresDiff,
          changedFilePaths,
          uncoveredPaths,
          requiredSnapshotFiles,
        });
        if (!completeness.complete) {
          return { ok: false, code: "inspection_incomplete", message: completeness.reason };
        }
        inspectionManifestSha256 = completeness.manifestSha256;
      }

      try {
        const result = await deps.reviewWorkflow.provideFeedback({
          sessionId: inv.workSessionId,
          verdict: input.verdict,
          comments: input.comments,
          requiredActions: input.requiredActions,
          submissionId: latest.id,
          diffSha256: latest.diffSha256,
          reviewEpoch: latest.reviewEpoch,
          invocationOrigin: "authenticated_reviewer",
          reviewerPrincipalId: auth.principalId,
          reviewerOwnerContextId: `enrollment:${auth.enrollment.id}`,
          actorKind: "external_invocation_reviewer",
          invocationSettlement: {
            invocationId: inv.id,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            fencingToken: input.fencingToken,
            packetSha256: input.packetSha256,
            requestFingerprint,
            connectorIdentity: auth.connectorIdentity,
            requiredSnapshotFiles,
            changedFilePaths,
            uncoveredPaths,
            inspectionManifestSha256,
            expectedSnapshotRef,
            expectedDiffSha256: latest.diffSha256,
            requiresSubmissionDiff: requiresDiff,
            extraProtectedPaths: deps.extraProtectedPaths,
          },
        });
        const receipt = result.settlementReceipt ?? invocations.getSettlementReceipt(inv.id);
        if (!receipt) {
          return {
            ok: false,
            code: "settlement_receipt_missing",
            message: "Canonical feedback committed without a settlement receipt.",
          };
        }
        return {
          ok: true,
          settled: true,
          idempotentReplay: false,
          invocationId: inv.id,
          workSessionId: inv.workSessionId,
          verdict: result.verdict,
          ...(result.feedbackId ? { feedbackId: result.feedbackId } : {}),
          receipt,
        };
      } catch (error) {
        return {
          ok: false,
          code: "feedback_rejected",
          message: `Canonical feedback authority rejected verdict: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },

    resolveConsultation(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      replyBody: string;
      now?: Date;
    }):
      | { ok: true; settled: true; idempotentReplay: boolean; invocationId: string; replyId: string; receipt: InvocationSettlementReceipt }
      | { ok: false; code: string; message: string } {
      const requestFingerprint = computeRequestFingerprint({
        op: "resolve_consultation",
        invocationId: input.invocationId,
        replyBody: input.replyBody,
      });
      const replay = checkAuthorizedReplay({
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        requestFingerprint,
        now: input.now,
      });
      if (replay.status === "denied") return { ok: false, code: replay.code, message: replay.message };
      if (replay.status === "matched") {
        return {
          ok: true,
          settled: true,
          idempotentReplay: true,
          invocationId: replay.receipt.invocationId,
          replyId: replay.receipt.feedbackId ?? "",
          receipt: replay.receipt,
        };
      }

      // K-WAKE-R5-009: Both agentMessages AND durable dispatchOutbox are REQUIRED
      // for externally settled consultations so worker reply delivery can never be omitted.
      if (!deps.agentMessages || !deps.dispatchOutbox) {
        return {
          ok: false,
          code: "consultation_authority_unavailable",
          message: "Canonical consultation authority (agentMessages + dispatchOutbox) is required.",
        };
      }

      const now = input.now ?? new Date();
      let committedResult:
        | { ok: true; settled: true; idempotentReplay: false; invocationId: string; replyId: string; receipt: InvocationSettlementReceipt }
        | { ok: false; code: string; message: string }
        | undefined;
      let authCheckFailure: { ok: false; code: string; message: string } | undefined;

      // Pre-check authorization so we obtain messageId + principal before entering canonical reply commit.
      const preAuth = authorizeReviewerInvocationOperation({
        db: deps.db,
        reviewRoutes: deps.reviewRoutes,
        workspaces: deps.workspaces,
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        fencingToken: input.fencingToken,
        operation: "resolve_consultation",
        now,
      });
      if (!preAuth.ok || !preAuth.invocation) {
        return { ok: false, code: !preAuth.ok ? preAuth.code : "unknown", message: !preAuth.ok ? preAuth.message : "Unauthorized." };
      }
      const messageId = preAuth.invocation.resourceId;
      if (!messageId) {
        return { ok: false, code: "resource_id_missing", message: "Consultation invocation is missing resourceId (agentMessageId)." };
      }

      // K-WAKE-R4-002 & K-WAKE-R5-009: Delegate to shared canonical consultation reply
      // commit service; catch transactional hook rollbacks cleanly into structured errors.
      try {
        const replyCommit = commitCanonicalConsultationReply(
          {
            db: deps.db,
            agentMessages: deps.agentMessages,
            agentRegistry: deps.agentRegistry,
            eventStore: deps.eventStore,
            dispatchOutbox: deps.dispatchOutbox,
          },
          {
            messageId,
            workSessionId: preAuth.invocation.workSessionId,
            body: input.replyBody,
            reviewerPrincipalId: preAuth.principalId,
            onBeforeCommit: ({ reply }) => {
              const auth = authorizeReviewerInvocationOperation({
                db: deps.db,
                reviewRoutes: deps.reviewRoutes,
                workspaces: deps.workspaces,
                principalRole: input.principalRole,
                authenticatedPrincipalId: input.authenticatedPrincipalId,
                connectionContext: input.connectionContext,
                requestedEnrollmentId: input.requestedEnrollmentId,
                invocationId: input.invocationId,
                fencingToken: input.fencingToken,
                operation: "resolve_consultation",
                now,
              });
              if (!auth.ok || !auth.invocation) {
                authCheckFailure = { ok: false, code: !auth.ok ? auth.code : "unknown", message: !auth.ok ? auth.message : "Unauthorized." };
                throw new Error(authCheckFailure.message);
              }
              const inv = auth.invocation;
              const settled = invocations.markSettled(inv.id, input.fencingToken, now, auth.enrollment.generation);
              if (!settled) {
                authCheckFailure = { ok: false, code: "claim_invalid", message: "Unable to mark consultation invocation settled." };
                throw new Error(authCheckFailure.message);
              }
              const receipt: InvocationSettlementReceipt = {
                invocationId: inv.id,
                enrollmentId: auth.enrollment.id,
                enrollmentGeneration: auth.enrollment.generation,
                protocol: "kontrol.webui-agent-message.v1",
                resourceKind: "consultation",
                resourceId: messageId,
                routeEpoch: inv.routeEpoch,
                feedbackId: reply.id,
                verdict: "replied",
                requestFingerprint,
                actorKind: "external_invocation_reviewer",
                committedAt: now.toISOString(),
              };
              invocations.recordSettlementReceipt(receipt);
              committedResult = {
                ok: true,
                settled: true,
                idempotentReplay: false,
                invocationId: inv.id,
                replyId: reply.id,
                receipt,
              };
            },
          },
        );
        if (authCheckFailure) return authCheckFailure;
        if (!replyCommit.ok) return { ok: false, code: replyCommit.code, message: replyCommit.message };
        if (!replyCommit.outboxEnqueued) {
          return { ok: false, code: "consultation_delivery_not_enqueued", message: "Worker reply delivery was not durably enqueued." };
        }
        return committedResult ?? { ok: false, code: "settlement_failed", message: "Consultation settlement did not produce a receipt." };
      } catch (error) {
        if (authCheckFailure) return authCheckFailure;
        return {
          ok: false,
          code: "consultation_commit_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },

    /**
     * K-WAKE-R3-016, R4-003, R5-002 & R5-003: Commit supervisor decision through
     * the REQUIRED canonical `parseCloudSupervisorDecision` schema + `modelDecisions`
     * store inside ONE SQLite transaction with freshness checks, input-delivery
     * verification, and durable `supervisor.evaluation.reconcile` outbox admission!
     */
    submitSupervisorDecision(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      decision: "approve" | "request_correction" | "escalate_human" | "approval_pending" | "correction_pending" | "awaiting_human";
      rationale: string;
      requiredActions?: string[];
      reasons?: string[];
      findings?: unknown[];
      uncertainty?: unknown[];
      now?: Date;
    }):
      | { ok: true; settled: true; idempotentReplay: boolean; invocationId: string; decision: string; effectiveDecision: CloudSupervisorDecision["decision"]; decisionId: string; receipt: InvocationSettlementReceipt }
      | { ok: false; code: string; message: string } {
      const canonicalDecisionName: CloudSupervisorDecision["decision"] | undefined =
        input.decision === "approve" || input.decision === "approval_pending" ? "approval_pending"
          : input.decision === "request_correction" || input.decision === "correction_pending" ? "correction_pending"
            : input.decision === "escalate_human" || input.decision === "awaiting_human" ? "awaiting_human"
              : undefined;
      if (!canonicalDecisionName) {
        return {
          ok: false,
          code: "unsupported_supervisor_decision",
          message: `Unsupported supervisor decision "${String(input.decision)}". Allowed: approve/approval_pending, request_correction/correction_pending, escalate_human/awaiting_human.`,
        };
      }
      const normalizedReasons = (input.reasons && input.reasons.length > 0)
        ? input.reasons
        : (canonicalDecisionName === "correction_pending"
          ? ((input.requiredActions && input.requiredActions.length > 0) ? input.requiredActions : [input.rationale])
          : [input.rationale]);
      const parsed = parseCloudSupervisorDecision({
        decision: canonicalDecisionName,
        summary: input.rationale,
        reasons: normalizedReasons,
        findings: input.findings ?? [],
        ...(canonicalDecisionName === "correction_pending" && input.requiredActions && input.requiredActions.length > 0
          ? {
              workOrder: {
                objectiveForThisTurn: input.rationale,
                requiredActions: input.requiredActions,
                requiredFindingIds: [],
                acceptanceCriterionIds: [],
                prohibitedActions: [],
                requiredVerification: [],
                expectedDeliverables: [],
                contextReferences: [],
              },
            }
          : {}),
        uncertainty: input.uncertainty ?? [],
      });
      if (!parsed.ok) {
        return {
          ok: false,
          code: "invalid_supervisor_decision",
          message: parsed.message,
        };
      }
      const canonicalDecision: CloudSupervisorDecision = parsed.decision;
      // K-WAKE-R6-005: Hash the COMPLETE normalized canonical decision (including
      // findings, workOrder, routing, requestedVerification, uncertainty, reasons).
      const requestFingerprint = computeRequestFingerprint({
        op: "submit_supervisor_decision",
        invocationId: input.invocationId,
        canonicalDecision,
      });
      const replay = checkAuthorizedReplay({
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        requestFingerprint,
        now: input.now,
      });
      if (replay.status === "denied") return { ok: false, code: replay.code, message: replay.message };
      if (replay.status === "matched") {
        return {
          ok: true,
          settled: true,
          idempotentReplay: true,
          invocationId: replay.receipt.invocationId,
          decision: replay.receipt.verdict,
          effectiveDecision: replay.receipt.verdict as CloudSupervisorDecision["decision"],
          decisionId: replay.receipt.resourceId,
          receipt: replay.receipt,
        };
      }

      // K-WAKE-R4-003 & K-WAKE-R6-011: Canonical supervisor stores AND durable
      // continuation outbox are ALL REQUIRED (fail closed, no receipt-only fallback).
      if (!deps.supervisorRuns || !deps.modelDecisions || !deps.dispatchOutbox) {
        return {
          ok: false,
          code: "supervisor_authority_unavailable",
          message: "Canonical supervisor decision authority (supervisorRuns + modelDecisions + dispatchOutbox) is required.",
        };
      }

      const now = input.now ?? new Date();
      let committedWorkSessionId: string | undefined;
      let deferredEvent: EventStoreEvent | undefined;
      const txResult = deps.db.sqlite.transaction(() => {
        const auth = authorizeReviewerInvocationOperation({
          db: deps.db,
          reviewRoutes: deps.reviewRoutes,
          workspaces: deps.workspaces,
          principalRole: input.principalRole,
          authenticatedPrincipalId: input.authenticatedPrincipalId,
          connectionContext: input.connectionContext,
          requestedEnrollmentId: input.requestedEnrollmentId,
          invocationId: input.invocationId,
          fencingToken: input.fencingToken,
          operation: "submit_supervisor_decision",
          now,
        });
        if (!auth.ok || !auth.invocation) {
          return { ok: false as const, code: !auth.ok ? auth.code : "unknown", message: !auth.ok ? auth.message : "Unauthorized." };
        }
        const inv = auth.invocation;
        const activeRun = deps.supervisorRuns!.getByWorkSession(inv.workSessionId);
        const session = deps.workSessions.get(inv.workSessionId);
        const phaseDecision = evaluateSupervisorMutationAuthority({
          run: activeRun,
          session: session as never,
          actorKind: "external_invocation_reviewer",
          mutation: "semantic_decision",
        });
        if (!phaseDecision.allowed) {
          return { ok: false as const, code: phaseDecision.code, message: phaseDecision.reason };
        }

        const decisionId = inv.resourceId;
        if (!decisionId) {
          return { ok: false as const, code: "resource_id_missing", message: "Supervisor decision invocation is missing canonical decisionId (resourceId)." };
        }

        const existingDecision = deps.modelDecisions!.getById(decisionId);
        if (!existingDecision || existingDecision.workSessionId !== inv.workSessionId) {
          return { ok: false as const, code: "decision_not_found", message: `Canonical supervisor decision ${decisionId} not found for work session ${inv.workSessionId}.` };
        }
        // K-WAKE-R5-003 & K-WAKE-R6-004: Require current work session, current
        // submission, supervisor run identity, revision, submissionId, and reviewEpoch
        // to match the canonical decision (fail closed if latestSubmission is missing!).
        if (
          !activeRun
          || !session
          || !session.latestSubmission
          || activeRun.id !== existingDecision.supervisorRunId
          || activeRun.revision !== existingDecision.supervisorRevision
          || session.latestSubmission.id !== existingDecision.submissionId
          || session.latestSubmission.reviewEpoch !== existingDecision.reviewEpoch
        ) {
          deps.modelDecisions!.markSuperseded(existingDecision.id, "Supervisor run or submission state is missing or advanced before external decision commit.");
          return {
            ok: false as const,
            code: "decision_stale",
            message: `Supervisor decision ${decisionId} is stale or unbound: current run/submission does not match decision (${existingDecision.supervisorRevision}/${existingDecision.submissionId}).`,
          };
        }
        // K-WAKE-R5-003 & K-WAKE-R6-002: Approval recommendation requires durable
        // input-delivery evidence bound to the EXACT CURRENT invocation, claim
        // generation, and enrollment generation (never carried over from a prior claim!).
        if (canonicalDecision.decision === "approval_pending") {
          const expectedAttemptId = `invocation:${inv.id}:claim:${inv.claimGeneration}:enr:${auth.enrollment.generation}`;
          if (
            !existingDecision.inputDeliveredSha256
            || existingDecision.inputDeliveredSha256 !== existingDecision.inputSha256
            || existingDecision.inputDeliveryAttemptId !== expectedAttemptId
          ) {
            return {
              ok: false as const,
              code: "supervisor_input_not_delivered_for_claim",
              message: `Approval rejected (fail-closed): current claim (${expectedAttemptId}) has not inspected complete canonical evaluation input for decision ${decisionId}. Call get_review_packet first.`,
            };
          }
        }

        const responseSha256 = createHash("sha256").update(JSON.stringify(canonicalDecision)).digest("hex");
        const committed = deps.modelDecisions!.commitDecision({
          id: decisionId,
          expectedStates: ["pending", "dispatched"],
          providerResponseId: `invocation:${inv.id}`,
          responseSha256,
          normalizedDecision: canonicalDecision,
        });
        if (committed.status !== "committed") {
          return {
            ok: false as const,
            code: "decision_commit_conflict",
            message: `Canonical supervisor decision ${decisionId} could not be committed (status=${committed.status}).`,
          };
        }

        const settled = invocations.markSettled(inv.id, input.fencingToken, now, auth.enrollment.generation);
        if (!settled) {
          throw new Error("Unable to mark supervisor decision invocation settled.");
        }
        const receipt: InvocationSettlementReceipt = {
          invocationId: inv.id,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          protocol: "kontrol.webui-supervisor-decision.v1",
          resourceKind: "supervisor_decision",
          resourceId: decisionId,
          submissionId: inv.submissionId,
          reviewEpoch: inv.reviewEpoch,
          routeEpoch: inv.routeEpoch,
          verdict: canonicalDecision.decision,
          requestFingerprint,
          actorKind: "external_invocation_reviewer",
          committedAt: now.toISOString(),
        };
        invocations.recordSettlementReceipt(receipt);
        // K-WAKE-R4-003: Durable supervisor continuation outbox admission inside the commit transaction!
        if (deps.dispatchOutbox && activeRun) {
          deps.dispatchOutbox.enqueue({
            eventType: "supervisor.evaluation.reconcile",
            aggregateId: activeRun.id,
            aggregateRevision: activeRun.revision,
            payload: {
              supervisorRunId: activeRun.id,
              workSessionId: inv.workSessionId,
              decisionId,
              reason: "external_supervisor_decision_committed",
            },
          });
        }
        if (deps.eventStore) {
          deferredEvent = deps.eventStore.appendEvent({
            type: "supervisor.decision.recorded",
            sessionId: inv.workSessionId,
            payload: {
              invocationId: inv.id,
              decisionId,
              supervisorRunId: activeRun?.id,
              decision: canonicalDecision.decision,
              rationale: canonicalDecision.summary,
              requiredActions: input.requiredActions ?? [],
              actorKind: "external_invocation_reviewer",
              enrollmentId: auth.enrollment.id,
            },
          }, { publish: false });
        }
        committedWorkSessionId = inv.workSessionId;
        return {
          ok: true as const,
          settled: true as const,
          idempotentReplay: false,
          invocationId: inv.id,
          decision: canonicalDecision.decision,
          effectiveDecision: canonicalDecision.decision,
          decisionId,
          receipt,
        };
      })();

      if (txResult.ok) {
        if (deferredEvent && deps.eventStore) {
          deps.eventStore.publishEvents([deferredEvent]);
        }
        if (committedWorkSessionId && deps.onSupervisorDecisionCommitted) {
          deps.onSupervisorDecisionCommitted(committedWorkSessionId);
        }
      }
      return txResult;
    },

    acknowledgeApprovalNotice(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      note?: string;
      now?: Date;
    }):
      | { ok: true; acknowledged: true; idempotentReplay: boolean; invocationId: string; receipt: InvocationSettlementReceipt }
      | { ok: false; code: string; message: string } {
      const requestFingerprint = computeRequestFingerprint({
        op: "acknowledge_approval_notice",
        invocationId: input.invocationId,
        note: input.note ?? "",
      });
      const replay = checkAuthorizedReplay({
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        requestFingerprint,
        now: input.now,
      });
      if (replay.status === "denied") return { ok: false, code: replay.code, message: replay.message };
      if (replay.status === "matched") {
        return {
          ok: true,
          acknowledged: true,
          idempotentReplay: true,
          invocationId: replay.receipt.invocationId,
          receipt: replay.receipt,
        };
      }

      const now = input.now ?? new Date();
      return deps.db.sqlite.transaction(() => {
        const auth = authorizeReviewerInvocationOperation({
          db: deps.db,
          reviewRoutes: deps.reviewRoutes,
          workspaces: deps.workspaces,
          principalRole: input.principalRole,
          authenticatedPrincipalId: input.authenticatedPrincipalId,
          connectionContext: input.connectionContext,
          requestedEnrollmentId: input.requestedEnrollmentId,
          invocationId: input.invocationId,
          fencingToken: input.fencingToken,
          operation: "acknowledge_approval_notice",
          now,
        });
        if (!auth.ok || !auth.invocation) {
          return { ok: false as const, code: !auth.ok ? auth.code : "unknown", message: !auth.ok ? auth.message : "Unauthorized." };
        }
        const inv = auth.invocation;
        const settled = invocations.markSettled(inv.id, input.fencingToken, now, auth.enrollment.generation);
        if (!settled) {
          throw new Error("Unable to acknowledge approval notice invocation.");
        }
        const receipt: InvocationSettlementReceipt = {
          invocationId: inv.id,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          protocol: "kontrol.human-approval-notice.v1",
          resourceKind: "approval_notice",
          resourceId: inv.resourceId ?? inv.id,
          routeEpoch: inv.routeEpoch,
          verdict: "acknowledged_only",
          requestFingerprint,
          actorKind: "external_invocation_reviewer",
          committedAt: now.toISOString(),
        };
        invocations.recordSettlementReceipt(receipt);
        deps.eventStore?.appendEvent({
          type: "approval.notice.acknowledged",
          sessionId: inv.workSessionId,
          payload: {
            invocationId: inv.id,
            approvalId: inv.resourceId,
            enrollmentId: auth.enrollment.id,
            note: input.note,
          },
        });
        return {
          ok: true as const,
          acknowledged: true as const,
          idempotentReplay: false,
          invocationId: inv.id,
          receipt,
        };
      })();
    },
  };
}
