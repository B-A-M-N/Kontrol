/**
 * Review submission, retrieval, feedback, status, pending list and await-feedback tools
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import { isAutomatedWebUiReviewer, resolveSupervisorActorKind } from "./context.js";
import {
  authorizeWebUiClientDelivery,
  authorizeWebUiTurn,
  resolveDeliverySettlementAuthority,
} from "../review-browser/turn-authority.js";
import {
  hashNormalizedSettlementRequest,
  recordDeliverySettlementCommit,
  sha256Hex,
} from "../review-browser/settlement-provenance.js";
import type { Continuation } from "../continuation.js";
import type { EventPredicate, EventStoreEvent } from "../event-log.js";
import type { ReviewSubmissionDTO } from "../review-submission.js";
import { authorizeWorkSessionAction } from "../work-session-action-guard.js";
import { createParticipantStore } from "../participants/store.js";
import {
  authorizeParticipantProvideFeedback,
  authorizeParticipantSubmitForReview,
} from "./review-participant-guard.js";
import { registerMutationAppTool } from "./app-tool.js";
import { retryableMutationValidationResult } from "../mutation-receipts.js";
import { assertWorkerSessionBinding, defaultLiveWaiters, forbidden, isReviewer, isWorkerOrClient, liveOwnerContextId, livePrincipalId, reviewClaimContextId, reviewerAuthorityDenial, reviewOwnerContextId, parsePatchFiles, requireWorkSessionMutation, requireWorkSessionRead, workspaceAppModelAndAppMeta } from "./shared.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import { createWebUiSafeSubmissionProjection } from "../review-browser/webui-cloud-projection.js";
import { REVIEWER_TOOL_ZOD_SCHEMAS } from "../reviewer-invocation/catalog-descriptor.js";
import { createInvocationInspectionService } from "../reviewer-invocation/inspection-service.js";
import { prepareWorkSessionHandoff, type PreparedWorkSessionHandoff } from "../work-session-handoff/service.js";
import { buildContextTransferPacket } from "../work-session-handoff/context-transfer.js";
import { WorkflowError, type PreparedOriginTransfer } from "../review-workflow.js";
import { authorizeMcpOriginForSession } from "../mcp-origin/origin-authority.js";
import { createMcpOriginStore } from "../mcp-origin/origin-store.js";
import { createOriginReturnInboxStore } from "../mcp-origin/return-inbox-store.js";
import { isMigrationConflictBlocked } from "../mcp-origin/migration-conflicts.js";
import { evaluateAdmissionExecutionEligibility } from "../mcp-origin/admission-reservations.js";
import { implementationReportSchema } from "../mission/implementation-report.js";
import { randomUUID } from "node:crypto";

function hasClaimedReviewSubmissionAccess(config: BridgeConfig, sessionId: string, submissionId: string): boolean {
  if (!isReviewer(config.principalRole)) return false;
  const route = config.reviewRoutes?.getRouteBySession(sessionId);
  if (!route || route.mode === "pinned_conversation" || (route.status !== "active" && route.status !== "paused")) return false;
  const contextId = reviewClaimContextId(config, route.mode);
  if (!contextId || !config.reviewThreads) return false;
  const thread = config.reviewThreads.getForRoute(route.id, route.routeEpoch);
  if (!thread || (thread.status !== "active" && thread.status !== "paused")
    || thread.reviewerPrincipalId !== (config.principalId ?? `role:${config.principalRole ?? "reviewer"}`)
    || thread.reviewerContextId !== contextId) return false;
  const submission = config.workSessions.getSubmissions(sessionId).find((item: { id?: string }) => item.id === submissionId);
  if (!submission) return false;
  const handoff = config.reviewRoutes?.getHandoffBySubmission(sessionId, submission.id, submission.reviewEpoch);
  return Boolean(handoff
    && handoff.status === "claimed"
    && handoff.claimExpiresAt
    && Date.parse(handoff.claimExpiresAt) > Date.now()
    && handoff.routeEpoch === route.routeEpoch
    && handoff.claimedByOwnerContextId === contextId
    && handoff.claimedByPrincipalId === (config.principalId ?? `role:${config.principalRole ?? "reviewer"}`)
    && handoff.diffSha256 === submission.diffSha256
    && handoff.snapshotKind === submission.snapshotKind
    && handoff.snapshotRef === submission.snapshotRef);
}

export function buildWorkerAttemptClaimOwner(
  sessionId: string,
  runId: string,
  attemptNumber: number,
  dispatchIdempotencyKey?: string,
): string {
  return `live-worker:${sessionId}:${runId}:att${attemptNumber}${dispatchIdempotencyKey ? `:${dispatchIdempotencyKey}` : ""}`;
}

export function registerReviewTools(server: McpServer, config: BridgeConfig): void {
  // Exact per-connection waiter claim owners recorded when this MCP connection
  // claims a continuation in await_review_feedback (avoids any wildcard prefix).
  const connectionWaiterOwners = new Map<string, string>();
  registerMutationAppTool(
    server,
    "submit_for_review",
    {
      title: "Submit for review",
      description: "Capture workspace changes against the session checkpoint and submit the backend-neutral snapshot identity plus structured file metadata for human review. Git is optional; the presentation patch is not a path protocol. After calling this, call await_review_feedback immediately; do not poll except as recovery.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID from start_work_session."),
        message: z.string().optional().describe("Note to the reviewer (or canonical structured implementation report text)."),
        implementationReport: implementationReportSchema.optional().describe("Optional typed full implementation report bound to this submission, snapshot, review epoch, and producer."),
        continuationId: z.string().optional().describe("Continuation ID returned by await_review_feedback, claim_review_work, or acknowledge_participant_continuation; completed only after this submission is persisted."),
        originId: z.string().min(1).optional().describe("Server-issued originId for externally submitting MCP agents."),
        originResumeToken: z.string().min(1).optional().describe("Host-held origin resume credential (prefer x-kontrol-origin-resume-token header when supported)."),
        claimGeneration: z.number().int().min(1).optional().describe("Active editing-lease claimGeneration from claim_review_work (required for reviewed MCP client revisions)."),
        assignmentId: z.string().min(1).optional().describe("Exact participant assignment ID from ParticipantExecutionEnvelope (enforced for federated participants)."),
        executionGeneration: z.number().int().min(1).optional().describe("Exact participant execution generation from ParticipantExecutionEnvelope (fences stale generations)."),
        workerIdentity: z.object({
          harness: z.string().trim().min(1).max(120),
          provider: z.string().trim().min(1).max(120).optional(),
          model: z.string().trim().min(1).max(200),
          agentId: z.string().trim().min(1).max(160).optional(),
        }).optional().describe("Optional client-declared worker harness/provider/model for externally initiated coding sessions (ignored/rejected on managed ACP worker sessions)."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        submissionId: z.string(),
        status: z.string(),
        deliveryState: z.enum(["awaiting_review", "queued", "delivered", "claimed", "blocked"]).optional(),
        handoffId: z.string().optional(),
        handoffStatus: z.string().optional(),
        authorOriginId: z.string().optional(),
        authorLabel: z.string().optional(),
        identityAssurance: z.string().optional(),
        reportSha256: z.string().optional(),
        files: z.array(z.object({ path: z.string(), previousPath: z.string().optional(), type: z.string().optional(), operation: z.string().optional(), additions: z.number(), removals: z.number() })),
        fileCount: z.number(),
        additions: z.number(),
        removals: z.number(),
        diffSha256: z.string().optional(),
        reviewEpoch: z.number(),
        snapshotKind: z.enum(["git", "filesystem"]).optional(),
        snapshotRef: z.string().optional(),
        housekeepingWarnings: z.array(z.string()).optional(),
        coverage: z.object({ status: z.enum(["complete", "incomplete", "unknown"]), backend: z.enum(["git", "filesystem", "unknown"]), uncoveredPaths: z.array(z.string()), reasons: z.array(z.string()), assessedAt: z.string(), errorCode: z.string().optional() }).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId, message, implementationReport, continuationId, originId, originResumeToken, claimGeneration, assignmentId, executionGeneration, workerIdentity }) => {
      // ROLE CHECK: submit_for_review is for the worker (coding agent) or an
      // ordinary client (including an authenticated federated participant with
      // effective task:execute capability and an active assignment on sessionId).
      if (config.connectionContext?.participantAuthError) {
        return {
          content: [{ type: "text" as const, text: `Forbidden: participant transport authentication failed (${config.connectionContext.participantAuthError}).` }],
          isError: true,
        };
      }
      if (!isWorkerOrClient(config.principalRole)) {
        return forbidden(config.principalRole, "submit_for_review");
      }

      const session = config.workSessions.get(sessionId);
      if (!session) return { content: [{ type: "text" as const, text: "Session not found. Call start_work_session first." }], isError: true };

      // F-015..F-018, F-021, F-022: Canonical participant authorization, exact
      // assignmentId + executionGeneration + unexpired lease fencing, and
      // mandatory continuation consumption after changes_requested.
      const participantSubmitAuth = authorizeParticipantSubmitForReview(config, {
        sessionId,
        workspaceSessionId: session.workspaceSessionId,
        assignmentId,
        executionGeneration,
        continuationId,
      });
      if (!participantSubmitAuth.ok) {
        return {
          content: [{ type: "text" as const, text: participantSubmitAuth.message }],
          structuredContent: {
            ok: false,
            errorCode: participantSubmitAuth.errorCode,
            error: participantSubmitAuth.message,
            ...(participantSubmitAuth.continuationId ? { continuationId: participantSubmitAuth.continuationId } : {}),
          },
          isError: true,
        };
      }
      const participantProducerClaim = participantSubmitAuth.producerClaim;
      const activeParticipantClaim = participantSubmitAuth.activeClaim;

      // P0 #6: a dispatched worker is bound to one work session; it must not
      // submit a different session for review.
      const bind = assertWorkerSessionBinding(config, sessionId);
      if (bind) return bind;

      // K166-33: Refuse execution/resubmission when session admission is quarantined.
      if (config.db) {
        const admElig = evaluateAdmissionExecutionEligibility(config.db, sessionId);
        if (!admElig.allowed) {
          return retryableMutationValidationResult({
            content: [{ type: "text" as const, text: `admission_quarantined (${admElig.reason}): ${admElig.detail}` }],
            structuredContent: { ok: false, code: "admission_quarantined", reason: admElig.reason, error: admElig.detail },
            isError: true,
          });
        }
      }

      // P0-2: Authorize the exact submitting MCP origin BEFORE reading
      // workspace changes or performing any side effects.
      const originAuth = authorizeMcpOriginForSession(config, sessionId, { originId, originResumeToken });
      if (!originAuth.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${originAuth.code}: ${originAuth.message}` }],
          structuredContent: { ok: false, code: originAuth.code, error: originAuth.message },
          isError: true,
        });
      }

      // P1 #3: enforce the reviewer's allowedNextActions on resubmission. A
      // reviewer that omitted "resubmit" cannot be bypassed by the worker
      // calling submit_for_review again (e.g. while changes_requested).
      const resubmitDecision = authorizeWorkSessionAction(config.workSessions, {
        workSessionId: sessionId,
        tool: "submit_for_review",
      });
      if (!resubmitDecision.allowed) {
        return {
          content: [{ type: "text" as const, text: resubmitDecision.reason ?? "Resubmission is not permitted by the reviewer's allowedNextActions." }],
          isError: true,
        };
      }

      // Terminal-state enforcement: once a session is approved/rejected/cancelled,
      // no further submission may reopen it (fixes late submit_for_review
      // reopening an approved session).
      const TERMINAL = new Set(["approved", "rejected", "cancelled", "failed"]);
      if (TERMINAL.has(session.status)) {
        return {
          content: [{ type: "text" as const, text: `Session ${sessionId} is ${session.status}; no further submissions are accepted.` }],
          isError: true,
        };
      }

      try {
        const ws = config.workspaces.getWorkspace(session.workspaceSessionId);
        // Capture the diff WITHOUT advancing the checkpoint. The checkpoint is only
        // committed AFTER the submission is persisted, so a failure between capture
        // and persistence cannot silently drop the diff from the next review.
        const review = await config.reviewCheckpoints.reviewChanges({
          workspaceId: session.workspaceSessionId,
          root: ws.root,
          since: "work_session",
          workSessionId: session.id,
          markReviewed: false,
        });

        // Delegate the state transition to the authoritative workflow service
        // (validates status, transitions to awaiting_review, updates the correlated
        // run, and emits review.submitted atomically).
        let submitted;
        const isWorkerCaller = config.principalRole === "worker";
        const isAuthenticatedWorkerToken = config.connectionContext?.authSource === "worker_token";
        const connRunId = config.connectionContext?.runId;
        const connAttempt = config.connectionContext?.workerAttemptBinding;
        const connWorkerControl = config.connectionContext?.workerControlBinding;
        const producerClaim = participantProducerClaim ?? (isWorkerCaller && (connRunId || connAttempt) ? {
          runId: connAttempt?.runId ?? connRunId ?? "",
          ...(connAttempt?.attemptNumber !== undefined
            ? { attemptNumber: connAttempt.attemptNumber }
            : connWorkerControl?.attemptNumber !== undefined
              ? { attemptNumber: connWorkerControl.attemptNumber }
              : {}),
          ...(connAttempt?.agentId
            ? { agentId: connAttempt.agentId }
            : connWorkerControl?.agentId
              ? { agentId: connWorkerControl.agentId }
              : {}),
          ...(connAttempt?.dispatchIdempotencyKey ? { dispatchIdempotencyKey: connAttempt.dispatchIdempotencyKey } : {}),
          ...(connAttempt?.executionIdentitySha256 ? { executionIdentitySha256: connAttempt.executionIdentitySha256 } : {}),
        } : undefined);
        // O24-001 & O24-002: Resolve exact continuation-consumption binding so
        // continuation validation, submission persistence, fenced completion,
        // markFeedbackConsumed, and continuation outbox resolution all commit
        // atomically inside the canonical submission SQLite transaction.
        const explicitContinuationId = continuationId ?? activeParticipantClaim?.continuationId ?? config.connectionContinuationId;
        const workerAttemptOwner = producerClaim?.runId
          ? buildWorkerAttemptClaimOwner(
              sessionId,
              producerClaim.runId,
              producerClaim.attemptNumber ?? 1,
              producerClaim.dispatchIdempotencyKey,
            )
          : undefined;
        let continuationBinding: import("../review-workflow/types.js").SubmissionContinuationBinding | undefined;
        if (explicitContinuationId) {
          const boundCont = config.continuationManager.get(explicitContinuationId);
          if (!boundCont || boundCont.sessionId !== sessionId) {
            return {
              content: [{ type: "text", text: `Continuation "${explicitContinuationId}" not found for work session "${sessionId}".` }],
              isError: true,
            };
          }
          const originClaimOwner = originAuth.enforced && claimGeneration !== undefined
            ? `origin:${originAuth.origin.id}:g${originAuth.origin.bindingGeneration}:c${claimGeneration}`
            : undefined;
          const expectedOwner = activeParticipantClaim
            ? `participant:${activeParticipantClaim.participantId}`
            : (originClaimOwner ?? connectionWaiterOwners.get(boundCont.id) ?? workerAttemptOwner);
          continuationBinding = {
            continuationId: boundCont.id,
            feedbackId: boundCont.reviewId,
            workSessionId: sessionId,
            ...(producerClaim?.runId ? { producerRunId: producerClaim.runId } : {}),
            ...(producerClaim?.attemptNumber !== undefined ? { producerAttemptNumber: producerClaim.attemptNumber } : {}),
            ...(producerClaim?.dispatchIdempotencyKey ? { producerDispatchIdempotencyKey: producerClaim.dispatchIdempotencyKey } : {}),
            ...(expectedOwner ? { expectedClaimOwner: expectedOwner } : {}),
            expectedStatus: boundCont.status === "dispatched"
              ? ["dispatched"]
              : boundCont.status === "pending"
                ? ["pending"]
                : ["claimed"],
          };
        } else if (
          (isAuthenticatedWorkerToken || isWorkerCaller || Boolean(producerClaim?.runId))
          && (session.status === "changes_requested" || session.status === "resuming")
        ) {
          const latestFeedback = config.workSessions.getLatestFeedback(sessionId);
          const sessionContinuations = config.continuationManager.listForSession(sessionId);
          const targetContinuation = latestFeedback?.verdict === "changes_requested"
            ? sessionContinuations.find((c) => c.reviewId === latestFeedback.id)
            : sessionContinuations
                .filter((c) => c.verdict === "changes_requested" && c.status !== "completed" && c.status !== "superseded")
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
          if (targetContinuation) {
            const expectedOwner = connectionWaiterOwners.get(targetContinuation.id) ?? workerAttemptOwner;
            continuationBinding = {
              continuationId: targetContinuation.id,
              feedbackId: targetContinuation.reviewId,
              workSessionId: sessionId,
              ...(producerClaim?.runId ? { producerRunId: producerClaim.runId } : {}),
              ...(producerClaim?.attemptNumber !== undefined ? { producerAttemptNumber: producerClaim.attemptNumber } : {}),
              ...(producerClaim?.dispatchIdempotencyKey ? { producerDispatchIdempotencyKey: producerClaim.dispatchIdempotencyKey } : {}),
              ...(expectedOwner ? { expectedClaimOwner: expectedOwner } : {}),
              expectedStatus: targetContinuation.status === "dispatched"
                ? ["dispatched"]
                : targetContinuation.status === "pending"
                  ? ["pending"]
                  : ["claimed"],
            };
          }
        }
        try {
          submitted = await config.reviewWorkflow.submitForReview({
            workSessionId: sessionId,
            diff: review.patch,
            message: message ?? review.result,
            summaryJson: JSON.stringify(review.summary),
            files: review.summary.files,
            changedFiles: review.files,
            additions: review.summary.additions,
            removals: review.summary.removals,
            snapshotKind: review.snapshotKind,
            snapshotRef: review.snapshotRef,
            snapshotCommit: review.snapshotCommit,
            invocationOrigin: isAuthenticatedWorkerToken || producerClaim
              ? "worker"
              : isWorkerCaller
                ? "review_barrier"
                : "client",
            ...(producerClaim ? { producer: producerClaim } : {}),
            ...(workerIdentity ? { clientWorkerIdentity: workerIdentity } : {}),
            ...(continuationBinding ? { continuationBinding } : {}),
            ...(originAuth.enforced ? {
              originBinding: {
                originId: originAuth.origin.id,
                originGeneration: originAuth.origin.bindingGeneration,
                ...(claimGeneration !== undefined ? { claimGeneration } : {}),
              },
            } : {}),
            ...(implementationReport ? { implementationReport: implementationReport as unknown as Record<string, unknown> } : {}),
          });
        } catch (error) {
          if (error instanceof Error && "code" in error && "httpStatus" in error) {
            return retryableMutationValidationResult({
              content: [{ type: "text" as const, text: error.message }],
              isError: true,
            });
          }
          throw error;
        }
        if (continuationBinding) {
          connectionWaiterOwners.delete(continuationBinding.continuationId);
        }

        const housekeepingWarnings: string[] = [];
        const recordHousekeepingFailure = (scope: string, error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          housekeepingWarnings.push(`${scope}: ${detail}`);
          try {
            config.eventStore.appendEvent({
              type: "review.submission.housekeeping_failed",
              sessionId,
              payload: { scope, detail, submissionId: submitted.submissionId },
            }, { publish: false });
          } catch (eventError) {
            console.error(`[kontrol] review submission housekeeping telemetry failed: ${eventError instanceof Error ? eventError.message : String(eventError)}`);
          }
        };

        // The submission is already durable. Checkpoint advancement is
        // follow-up housekeeping and must not turn a successful submission
        // into a misleading tool error if it fails.
        try {
          if (review.snapshot && typeof config.reviewCheckpoints.commitReviewedSnapshot === "function") {
            await config.reviewCheckpoints.commitReviewedSnapshot({
              workspaceId: session.workspaceSessionId,
              root: ws.root,
              workSessionId: session.id,
              snapshot: review.snapshot,
            });
          } else {
            await config.reviewCheckpoints.commitReviewed({
              workspaceId: session.workspaceSessionId,
              root: ws.root,
              workSessionId: session.id,
              snapshotCommit: review.snapshotCommit,
            });
          }
        } catch (error) {
          recordHousekeepingFailure("checkpoint_commit", error);
        }

        if (activeParticipantClaim && config.db) {
          try {
            createParticipantStore(config.db).markClaimSubmitted({
              workSessionId: sessionId,
              participantId: activeParticipantClaim.participantId,
              assignmentId: activeParticipantClaim.assignmentId,
              executionGeneration: activeParticipantClaim.executionGeneration,
              continuationId: explicitContinuationId,
            });
          } catch (error) {
            recordHousekeepingFailure("participant_claim_submitted", error);
          }
        }

        const submission = {
          id: submitted.submissionId,
          submissionNumber: submitted.submissionNumber,
        };
        const correlatedRun = config.agentRegistry.getRunByWorkSessionId(sessionId);
        // P0-1 #4: Suppress inline review card ONLY when an active non-supervisor
        // review-loop handoff actually committed (never downgrade required WebUI
        // sessions to an inline card).
        const committedHandoffSuppressesCard = Boolean(submitted.handoffId)
          || session.requiredReviewTarget === "webui";

        // review-workflow.submitForReview already emitted the canonical
        // review.submitted event with file stats. Do not emit a duplicate.

        return {
          content: [{ type: "text" as const, text: `Submitted #${submission.submissionNumber}: ${review.summary.files} file(s), +${review.summary.additions} -${review.summary.removals}. Status: awaiting_review (${submitted.deliveryState ?? "awaiting_review"}).${submitted.handoffId ? ` Handoff ${submitted.handoffId} (${submitted.handoffStatus ?? "queued"}).` : ""}${housekeepingWarnings.length ? ` Housekeeping warning: ${housekeepingWarnings.join("; ")}` : ""}` }],
          structuredContent: {
            submissionId: submission.id,
            sessionId,
            submissionNumber: submission.submissionNumber,
            reviewEpoch: submitted.reviewEpoch,
            status: "awaiting_review",
            deliveryState: submitted.deliveryState ?? "awaiting_review",
            ...(submitted.handoffId ? { handoffId: submitted.handoffId } : {}),
            ...(submitted.handoffStatus ? { handoffStatus: submitted.handoffStatus } : {}),
            ...(submitted.authorOriginId ? { authorOriginId: submitted.authorOriginId } : {}),
            ...(submitted.authorLabel ? { authorLabel: submitted.authorLabel } : {}),
            ...(submitted.identityAssurance ? { identityAssurance: submitted.identityAssurance } : {}),
            ...(submitted.reportSha256 ? { reportSha256: submitted.reportSha256 } : {}),
            snapshotKind: review.snapshotKind,
            snapshotRef: review.snapshotRef,
            diffSha256: submitted.diffSha256,
            patch: review.patch,
            files: review.files,
            fileCount: review.summary.files,
            additions: review.summary.additions,
            removals: review.summary.removals,
            message: message ?? review.result,
            housekeepingWarnings,
            coverage: submitted.coverage?.status !== "complete"
              ? { status: submitted.coverage!.status, backend: submitted.coverage!.backend, uncoveredPaths: submitted.coverage!.uncoveredPaths, reasons: submitted.coverage!.reasons, assessedAt: submitted.coverage!.assessedAt, errorCode: submitted.coverage!.errorCode }
              : undefined,
          } satisfies ReviewSubmissionDTO,
          ...(committedHandoffSuppressesCard ? {} : { _meta: {
            tool: "submit_for_review",
            card: {
              tool: "submit_for_review",
              workspaceId: session.workspaceSessionId,
              status: "awaiting_review",
              summary: { ...review.summary, submissionId: submission.id, sessionId, submissionNumber: submission.submissionNumber, runId: correlatedRun?.runId, message: message ?? review.result, diffSha256: submitted.diffSha256, reviewEpoch: submitted.reviewEpoch, authorOriginId: submitted.authorOriginId, authorLabel: submitted.authorLabel, identityAssurance: submitted.identityAssurance, coverage: submitted.coverage?.status !== "complete" ? { status: submitted.coverage!.status, backend: submitted.coverage!.backend, uncoveredPaths: submitted.coverage!.uncoveredPaths, reasons: submitted.coverage!.reasons, assessedAt: submitted.coverage!.assessedAt, errorCode: submitted.coverage!.errorCode } : undefined },
              files: review.files,
              payload: { patch: review.patch },
            },
          } }),
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Review capture failed: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "get_review_submission",
    {
      title: "Get review submission",
      description: "Fetch the full immutable submission diff. An activated reviewer can read only its claimed submission; the tool does not create a reviewer-facing card.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.get_review_submission.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.get_review_submission.output,
      _meta: workspaceAppModelAndAppMeta(),
      // A first valid delivery read atomically claims the delivery to the
      // authenticated principal, so this operation has a durable side effect.
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.get_review_submission.annotations,
    },
    async ({ sessionId, submissionId, invocationId, fencingToken, deliveryId, settlementCapability, reviewEpoch, diffSha256, handoffId, routeEpoch }) => {
      const startedAt = performance.now();
      try {
      const session = config.workSessions.get(sessionId);
      if (!session) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const routedReview = config.reviewRoutes?.getRouteBySession(sessionId)?.status === "active";

      const submission = submissionId
        ? config.workSessions.getSubmissions(sessionId).find((s) => s.id === submissionId)
        : config.workSessions.getLatestSubmission(sessionId);

      // P0.18 & P0.2: Select delivery-scoped client authority from the persisted
      // route settlementMode (not transport role alone) so authenticated connectors
      // of any role settle/read via exact capability + return-path verification.
      const readRouteAuth = deliveryId && config.db
        ? resolveDeliverySettlementAuthority(config.db, deliveryId)
        : undefined;
      const isReadDeliveryScoped = (readRouteAuth?.found === true && readRouteAuth.settlementMode === "delivery_scoped_client")
        || (config.principalRole === "client" && Boolean(settlementCapability));
      let reviewerScopedRead = false;
      const isExternalInvocationReviewer = Boolean(
        config.connectionContext?.invocationReviewerCatalog
        || config.connectionContext?.externalEnrollmentId
        || config.connectionContext?.authSource === "external_reviewer_token",
      );
      if (isExternalInvocationReviewer) {
        // K-WAKE-R7-001, R7-002 & R7-003: Delegate EXCLUSIVELY to the canonical
        // invocation inspection service (fencing token, enrollment generation,
        // inspect_snapshot capability, route epoch, non-null unexpired lease,
        // effective cloud egress policy, and durable submission_diff receipt).
        if (!config.db) {
          return {
            content: [{ type: "text" as const, text: "External invocation inspection authority is unavailable." }],
            isError: true,
          };
        }
        if (!invocationId?.trim() || !fencingToken?.trim()) {
          return {
            content: [{ type: "text" as const, text: "External invocation reviewers must provide exact invocationId and fencingToken to get_review_submission." }],
            isError: true,
          };
        }
        if (!submission) {
          return {
            content: [{ type: "text" as const, text: `Submission ${submissionId ?? "(latest)"} was not found for session ${sessionId}.` }],
            isError: true,
          };
        }
        const inspSvc = createInvocationInspectionService({
          db: config.db,
          reviewRoutes: config.reviewRoutes,
          reviewCheckpoints: config.reviewCheckpoints,
          workspaces: config.workspaces,
          workSessions: config.workSessions,
          extraProtectedPaths: config.serverConfig?.webuiExtraProtectedPaths,
        });
        const inspected = inspSvc.readSubmissionDiff({
          principalRole: config.principalRole,
          authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
          connectionContext: config.connectionContext,
          invocationId: invocationId.trim(),
          fencingToken: fencingToken.trim(),
          workSessionId: sessionId,
          submissionId: submission.id,
          ...(reviewEpoch !== undefined ? { reviewEpoch } : {}),
          ...(diffSha256 !== undefined ? { diffSha256 } : {}),
        });
        if (!inspected.ok) {
          return {
            content: [{ type: "text" as const, text: `External submission inspection denied (${inspected.code}): ${inspected.message}` }],
            isError: true,
          };
        }
        const summary = submission.summaryJson ? (JSON.parse(submission.summaryJson) as Record<string, unknown>) : {};
        const dto: ReviewSubmissionDTO = {
          submissionId: submission.id,
          sessionId,
          submissionNumber: submission.submissionNumber,
          reviewEpoch: submission.reviewEpoch,
          status: submission.status,
          snapshotKind: submission.snapshotKind,
          snapshotRef: submission.snapshotRef,
          diffSha256: submission.diffSha256,
          patch: inspected.projection.patch,
          files: inspected.projection.files as any,
          fileCount: inspected.projection.files.length,
          additions: Number(summary.additions ?? 0),
          removals: Number(summary.removals ?? 0),
          message: inspected.projection.message ?? undefined,
          inspectionComplete: inspected.projection.inspectionComplete,
          inspectionLimitations: inspected.projection.inspectionLimitations,
          cloudProjectionSha256: inspected.projection.cloudProjectionSha256,
          coverage: inspected.projection.coverage && inspected.projection.coverage.status !== "complete"
            ? inspected.projection.coverage
            : undefined,
        };
        return {
          content: [{ type: "text" as const, text: `Submission #${submission.submissionNumber}: ${inspected.projection.files.length} file(s).` }],
          structuredContent: dto,
        };
      } else if (isReadDeliveryScoped) {
        const authenticatedPrincipalId = config.connectionContext?.authenticatedPrincipalId ?? config.principalId;
        const authenticatedConnectorIdentity = config.connectionContext?.connectorIdentity;
        if (!config.db || !submissionId || !submission || reviewEpoch === undefined || !diffSha256 || !handoffId || routeEpoch === undefined || !settlementCapability) {
          return { content: [{ type: "text" as const, text: "Delivery-scoped review reads require the exact session, submission, epoch, diff hash, handoff, route epoch, and delivery capability." }], isError: true };
        }
        const checked = authorizeWebUiClientDelivery({
          database: config.db, deliveryId, settlementCapability, authenticatedPrincipalId, authenticatedConnectorIdentity,
          workSessionId: sessionId, submissionId, reviewEpoch, diffSha256, handoffId, routeEpoch,
        });
        if (!checked.ok) return { content: [{ type: "text" as const, text: `Delivery authorization failed (${checked.code}): ${checked.message}` }], isError: true };
        reviewerScopedRead = true;
      } else if (config.connectionContext?.webuiAutomation) {
        if (!config.db || !deliveryId?.trim()) {
          return {
            content: [{ type: "text" as const, text: "Automated WebUI reviewers must pass an exact deliveryId to get_review_submission." }],
            isError: true,
          };
        }
        const { validateDurableTurnEnvelope } = await import("../review-browser/turn-authority.js");
        const checked = validateDurableTurnEnvelope({
          database: config.db,
          deliveryId,
          authenticatedPrincipalId: config.connectionContext.authenticatedPrincipalId ?? config.principalId,
          allowAlreadySettled: false,
        });
        if (!checked.ok) {
          return { content: [{ type: "text" as const, text: `WebUI delivery authorization failed (${checked.code}): ${checked.message}` }], isError: true };
        }
        if (checked.envelope.messageKind !== "review_handoff") {
          return { content: [{ type: "text" as const, text: `Delivery ${deliveryId} is not a review_handoff turn (kind=${checked.envelope.messageKind}).` }], isError: true };
        }
        if (checked.envelope.workSessionId !== sessionId) {
          return { content: [{ type: "text" as const, text: `Delivery ${deliveryId} belongs to work session ${checked.envelope.workSessionId}, not ${sessionId}.` }], isError: true };
        }
        const handoff = config.reviewRoutes?.getHandoffById(checked.envelope.resourceId);
        if (!handoff || !submission || handoff.submissionId !== submission.id) {
          return { content: [{ type: "text" as const, text: `Delivery ${deliveryId} is not bound to submission ${submission?.id ?? submissionId ?? "(none)"}.` }], isError: true };
        }
        reviewerScopedRead = true;
      } else {
        const access = requireWorkSessionRead(config, sessionId);
        reviewerScopedRead = Boolean(access && submission && hasClaimedReviewSubmissionAccess(config, sessionId, submission.id));
        if (access && !reviewerScopedRead) return access;
      }
      if (!submission) {
        return {
          content: [{ type: "text" as const, text: `Submission ${submissionId} was not found for session ${sessionId}.` }],
          structuredContent: {
            submissionId: submissionId ?? "",
            sessionId,
            status: "not_found",
            submissionNumber: 0,
            reviewEpoch: 0,
            patch: "",
            files: [],
            fileCount: 0,
            additions: 0,
            removals: 0,
          },
          isError: true,
        };
      }

      const summary = submission.summaryJson ? (JSON.parse(submission.summaryJson) as Record<string, unknown>) : {};
      const deliveryScopedAutomation = isReadDeliveryScoped && reviewerScopedRead;
      // P0 #1 & K-WAKE-R7-002: automated WebUI reviewers only ever receive the
      // structural cloud projection with operator-configured extraProtectedPaths!
      const cloudProjection = isAutomatedWebUiReviewer(config, deliveryScopedAutomation)
        ? createWebUiSafeSubmissionProjection({
            diff: submission.diff,
            files: submission.files ?? parsePatchFiles(submission.diff ?? ""),
            message: submission.message,
            coverage: submission.coverage ?? null,
            extraProtectedPaths: config.serverConfig?.webuiExtraProtectedPaths,
          })
        : undefined;
      const patch = cloudProjection ? cloudProjection.patch : (submission.diff ?? "");
      const files = cloudProjection ? (cloudProjection.files as any) : (submission.files ?? parsePatchFiles(patch));
      const dto: ReviewSubmissionDTO = {
        submissionId: submission.id,
        sessionId,
        submissionNumber: submission.submissionNumber,
        reviewEpoch: submission.reviewEpoch,
        status: submission.status,
        snapshotKind: submission.snapshotKind,
        snapshotRef: submission.snapshotRef,
        diffSha256: submission.diffSha256,
        patch,
        files,
        fileCount: files.length,
        additions: Number(summary.additions ?? 0),
        removals: Number(summary.removals ?? 0),
        message: cloudProjection ? (cloudProjection.message ?? undefined) : submission.message,
        ...(cloudProjection ? {
          inspectionComplete: cloudProjection.inspectionComplete,
          inspectionLimitations: cloudProjection.inspectionLimitations,
          cloudProjectionSha256: cloudProjection.cloudProjectionSha256,
        } : {}),
        coverage: submission.coverage?.status !== "complete"
          ? { status: submission.coverage!.status, backend: submission.coverage!.backend, uncoveredPaths: submission.coverage!.uncoveredPaths, reasons: submission.coverage!.reasons, assessedAt: submission.coverage!.assessedAt, errorCode: submission.coverage!.errorCode }
          : undefined,
      };

      return {
        content: [{ type: "text" as const, text: `Submission #${submission.submissionNumber}: ${files.length} file(s).` }],
        structuredContent: dto,
        ...((reviewerScopedRead || routedReview) ? {} : { _meta: {
          tool: "submit_for_review",
          card: {
            tool: "submit_for_review",
            workspaceId: session.workspaceSessionId,
            status: "awaiting_review",
            summary: {
              ...summary,
              submissionId: submission.id,
              sessionId,
              submissionNumber: submission.submissionNumber,
              message: submission.message,
              files: files.length,
              additions: Number(summary.additions ?? 0),
              removals: Number(summary.removals ?? 0),
              diffSha256: submission.diffSha256,
              reviewEpoch: submission.reviewEpoch,
            },
            files,
            payload: { patch },
          },
        } }),
      };
      } finally {
        config.onPhaseTiming?.("review.diff_fetch", performance.now() - startedAt);
      }
    },
  );

  registerMutationAppTool(
    server,
    "provide_review_feedback",
    {
      title: "Provide review feedback",
      description: "Submit human review feedback (approve, changes_requested, or reject) with optional comments and structured actions. Called by the WebUI after reviewing a submission. Wakes any agent blocked on await_review_feedback.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID to provide feedback on."),
        submissionId: z.string().optional().describe("Exact submission being reviewed. Enforced strictly — a stale card carrying an old id yields a conflict instead of approving the wrong submission. Defaults to the current pending submission."),
        diffSha256: z.string().optional().describe("SHA-256 of the submitted diff being reviewed. Required for reviewer-gated sessions (including the legacy webui_approval_required alias)."),
        reviewEpoch: z.number().optional().describe("Review epoch of the submitted diff being reviewed. Required for reviewer-gated sessions (including the legacy webui_approval_required alias)."),
        routeEpoch: z.number().int().optional().describe("Exact active route epoch from the browser-delivered review packet."),
        handoffId: z.string().optional().describe("Exact review handoff ID from the browser-delivered review packet."),
        verdict: z.enum(["approve", "changes_requested", "reject"]).describe("The reviewer's verdict."),
        comments: z.string().optional().describe("Optional feedback comments for the coding agent."),
        requiredActions: z.array(z.string()).optional().describe("Specific actions the agent must take before resubmitting."),
        allowedNextActions: z.array(z.string()).optional().describe("Actions the agent is permitted to take next (e.g. edit_files, run_commands, resubmit)."),
        reviewerId: z.string().optional().describe("Identifier of the reviewer."),
        deliveryId: z.string().min(1).optional().describe("Exact WebUI browser deliveryId when settling a native_cdp isolated/pinned review turn."),
        settlementCapability: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Opaque capability included only in the exact browser-delivered review packet. Valid only for that delivery."),
        acceptIncompleteCoverage: z.boolean().optional().describe("Explicit reviewer acknowledgment that mutations the review checkpoint cannot represent (paths inside excluded/ignored trees, listed in the submission's coverage warning) were reviewed out-of-band. Required to approve a submission flagged with incomplete checkpoint coverage."),
        handoff: z.object({
          toAgent: z.string().min(1).optional().describe("Destination registered ACP agent name (role=agent) for the next continuation."),
          toAgentId: z.string().min(1).optional().describe("Destination registered ACP agent ID (role=agent) for the next continuation."),
          invitationId: z.string().min(1).optional().describe("Exact accepted, unexpired owner transfer invitationId (from get_work_session_snapshot.originReturn.acceptedTransferInvitations)."),
          toOriginId: z.string().min(1).optional().describe("Destination verified alternate MCP originId for explicit reviewer-authorized reassignment."),
          expectedSourceGeneration: z.number().int().min(1).optional().describe("Required when transferring to an alternate MCP origin: exact active generation of the source origin."),
          expectedDestinationGeneration: z.number().int().min(1).optional().describe("Required when transferring to an alternate MCP origin: exact active generation of the verified destination origin."),
          reason: z.string().optional().describe("Reason for handing off the session with this changes_requested verdict."),
        }).optional().describe("Optional atomic worker/origin reassignment to commit inside the same transaction as a changes_requested verdict, before the continuation is created or dispatched. Default changes_requested returns to the submitting author."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        status: z.string(),
        verdict: z.string(),
        submissionId: z.string().optional(),
        originDeliveryId: z.string().optional(),
        destinationOriginId: z.string().optional(),
        destinationOriginGeneration: z.number().int().optional(),
        handoff: z.object({
          fromAgent: z.string().optional(),
          toAgent: z.string(),
          toAgentId: z.string().optional(),
          status: z.string(),
          transferId: z.string().optional(),
        }).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async ({ sessionId, verdict, comments, requiredActions, allowedNextActions, reviewerId, deliveryId, settlementCapability, submissionId, diffSha256, reviewEpoch, routeEpoch, handoffId, acceptIncompleteCoverage, handoff, clientMutationId }, invocationAuthority) => {
      const retryableFeedbackError = (message: string) => retryableMutationValidationResult({
        content: [{ type: "text" as const, text: message }],
        isError: true as const,
      });
      // P0.2: Select delivery-scoped settlement strictly from the persisted
      // route settlementMode (never transport role alone). Client authority is
      // limited to a capability bound to one active browser-delivered handoff.
      const feedbackRouteAuth = deliveryId && config.db
        ? resolveDeliverySettlementAuthority(config.db, deliveryId)
        : undefined;
      const isRouteDeliveryScoped = feedbackRouteAuth?.found === true
        && feedbackRouteAuth.settlementMode === "delivery_scoped_client";
      if (config.connectionContext?.participantAuthError) {
        return retryableFeedbackError(`Forbidden: participant transport authentication failed (${config.connectionContext.participantAuthError}).`);
      }
      // F-015..F-018: Canonical operation-scoped authorization for federated
      // participant reviewers (`provide_feedback` — NEVER generic session mutation).
      const participantFeedbackAuth = authorizeParticipantProvideFeedback(config, sessionId);
      if (!participantFeedbackAuth.ok) {
        return retryableFeedbackError(participantFeedbackAuth.message);
      }
      const participantReviewerId = participantFeedbackAuth.participantReviewerId;

      const deliveryScopedClient = isRouteDeliveryScoped
        || (config.principalRole === "client" && Boolean(settlementCapability));
      if (!isReviewer(config.principalRole) && !deliveryScopedClient && !participantReviewerId) {
        return forbidden(config.principalRole, "provide_review_feedback");
      }
      if (config.principalRole === "client" && !deliveryScopedClient && !participantReviewerId) {
        return forbidden(config.principalRole, "provide_review_feedback");
      }
      if (deliveryScopedClient && !settlementCapability) {
        return retryableFeedbackError("Delivery-scoped feedback requires the exact settlement capability from the browser-delivered review packet.");
      }
      if (deliveryScopedClient && handoff) {
        return retryableFeedbackError("Delivery-scoped feedback cannot reassign the coding worker.");
      }
      if (handoff && verdict !== "changes_requested") {
        return retryableFeedbackError("Atomic handoff inside provide_review_feedback is valid only with verdict 'changes_requested'.");
      }
      if (handoff && !handoff.toAgent && !handoff.toAgentId && !handoff.toOriginId) {
        return retryableFeedbackError("Atomic handoff requires handoff.toAgent, handoff.toAgentId, or handoff.toOriginId.");
      }
      const isAutomated = isAutomatedWebUiReviewer(config, deliveryScopedClient);
      if (deliveryScopedClient && (!deliveryId || !submissionId || reviewEpoch === undefined || !diffSha256 || routeEpoch === undefined || !handoffId)) {
        return retryableFeedbackError("Delivery-scoped feedback requires the exact delivery, session, submission, review epoch, diff hash, handoff, route epoch, and settlement capability.");
      }
      if (isAutomated && !deliveryId) {
        return retryableFeedbackError("Forbidden: automated WebUI reviewer feedback requires an exact deliveryId.");
      }
      if (!deliveryId && !participantReviewerId) {
        const access = requireWorkSessionMutation(config, sessionId);
        if (access) return access;
      }
      if (verdict === "changes_requested" && !comments?.trim()) {
        return retryableFeedbackError("Request Changes requires nonempty instructions for the agent.");
      }

      const session = config.workSessions.get(sessionId);
      if (!session) return retryableFeedbackError("Session not found.");

      // Resolve the exact submission. If the caller (WebUI) supplies an explicit
      // submissionId it is enforced EXACTLY — a stale card carrying an old id
      // yields a conflict rather than approving the wrong submission. When omitted
      // we default to the current pending submission (the latest), which is the
      // correct target and carries no stale-card race.
      let targetSubmissionId = submissionId;
      if (!targetSubmissionId) {
        const submissions = config.workSessions.getSubmissions(sessionId);
        const pending = submissions.filter((s) => s.status === "pending");
        const currentPending = pending[pending.length - 1];
        if (!currentPending) {
          return retryableFeedbackError("No pending submission to review. Call submit_for_review first.");
        }
        targetSubmissionId = currentPending.id;
      }

      // P0 #1: an automated cloud reviewer saw only a projection. If protected
      // files were withheld it may request changes or escalate, but never approve.
      if (isAutomated && verdict === "approve") {
        const reviewed = config.workSessions.getSubmissions(sessionId).find((s) => s.id === targetSubmissionId);
        const projection = createWebUiSafeSubmissionProjection({ diff: reviewed?.diff, files: reviewed?.files, message: reviewed?.message });
        if (!projection.inspectionComplete) {
          return retryableFeedbackError("Automated approval refused: protected paths were omitted from the cloud-visible projection (inspectionComplete=false). Request changes or escalate to a human reviewer.");
        }
      }

      try {
        // Snapshot drift validation is performed centrally inside
        // reviewWorkflow.provideFeedback() (scoped to approval), so BOTH the
        // MCP and ACP transports enforce identical checks (P0 #5 / P1 #1).
        // Review routing invariant: a governed handoff must be bound to this
        // exact reviewer context and submission before ordinary feedback can
        // reach the authoritative workflow.
        let reviewerOwnerContextId: string | undefined;
        let reviewerPrincipalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
        if (deliveryId) {
          if (!config.db || !config.reviewRoutes) {
            return retryableFeedbackError("Native CDP review turn authority is unavailable.");
          }
          const submission = config.workSessions.getSubmissions(sessionId)
            .find((candidate: { id?: string }) => candidate.id === targetSubmissionId);
          const handoff = submission && config.reviewRoutes.getHandoffBySubmission(sessionId, submission.id, submission.reviewEpoch);
          if (!handoff) {
            return retryableFeedbackError("Review handoff not found for target submission.");
          }
          let turn: { ok: true; attemptId: string; reviewThreadId: string; routeEpoch: number; reviewerPrincipalId: string } | { ok: false; code: string; message: string };
          if (deliveryScopedClient) {
            const expectedAuthPrincipal = config.connectionContext?.authenticatedPrincipalId ?? config.principalId;
            const authority = invocationAuthority?.kind === "delivery_scoped_webui"
              && invocationAuthority.deliveryId === deliveryId
              && invocationAuthority.principalId === expectedAuthPrincipal
              ? invocationAuthority
              : undefined;
            turn = authority
              ? { ok: true, attemptId: authority.envelope.attemptId, reviewThreadId: authority.envelope.reviewThreadId, routeEpoch: authority.envelope.routeEpoch, reviewerPrincipalId: authority.principalId }
              : { ok: false, code: "delivery_authority_missing", message: "The exact delivery-scoped authority was not resolved for this feedback invocation." };
          } else {
            turn = authorizeWebUiTurn({
                database: config.db,
                attemptId: deliveryId,
                authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
                expectedProtocol: "kontrol.review-browser-prompt.v1",
                workSessionId: sessionId,
                resourceId: handoff.id,
              });
          }
          if (!turn.ok) {
            return retryableFeedbackError(`Forbidden (${turn.code}): ${turn.message}`);
          }
          const claimed = config.reviewRoutes.claimForBrowserTurn({
            handoffId: handoff.id,
            reviewThreadId: turn.reviewThreadId,
            attemptId: turn.attemptId,
            reviewerPrincipalId: turn.reviewerPrincipalId,
            routeEpoch: turn.routeEpoch,
          });
          reviewerOwnerContextId = claimed.claimedByOwnerContextId ?? `webui-turn:${turn.attemptId}`;
          reviewerPrincipalId = claimed.claimedByPrincipalId ?? turn.reviewerPrincipalId;
        } else {
          if (config.reviewRoutes) {
            const route = config.reviewRoutes.getRouteBySession(sessionId);
            if (route?.status === "active") {
              const reviewerContextId = reviewClaimContextId(config, route.mode);
              const submission = config.workSessions.getSubmissions(sessionId)
                .find((candidate: { id?: string }) => candidate.id === targetSubmissionId);
              const handoff = submission && config.reviewRoutes.getHandoffBySubmission(sessionId, submission.id, submission.reviewEpoch);
              if (!reviewerContextId || !handoff || handoff.status !== "claimed" || handoff.claimedByOwnerContextId !== reviewerContextId) {
                return retryableFeedbackError("Review routing conflict: this reviewer context has not claimed the current handoff.");
              }
            }
          }
          reviewerOwnerContextId = config.reviewRoutes?.getRouteBySession(sessionId)
            ? reviewClaimContextId(config, config.reviewRoutes.getRouteBySession(sessionId)!.mode)
            : reviewOwnerContextId(config);
        }
        let preparedHandoff: PreparedWorkSessionHandoff | undefined;
        let preparedOriginTransfer: PreparedOriginTransfer | undefined;
        if (handoff?.toOriginId) {
          if (!config.db) {
            return retryableFeedbackError("MCP origin transfer requires database backing.");
          }
          // Corrective Review 95884e88 Item 1: Recheck exact reassignment
          // eligibility at commit (blocking delivery-scoped reviewers, exhausted
          // round budgets, and unresolved migration conflicts).
          if (deliveryScopedClient || !isReviewer(config.principalRole)) {
            return retryableFeedbackError("Forbidden: delivery-scoped reviewers cannot reassign MCP origins; full authenticated reviewer authority is required.");
          }
          const routeForReassign = config.reviewRoutes?.getRouteBySession(sessionId);
          if (routeForReassign && routeForReassign.admittedReviewRounds >= routeForReassign.maxReviewRounds) {
            return retryableFeedbackError("Origin transfer denied: review round budget is exhausted.");
          }
          if (isMigrationConflictBlocked(config.db, { sessionId })) {
            return retryableFeedbackError("Origin transfer denied: session has unresolved migration conflicts.");
          }
          const admReassignElig = evaluateAdmissionExecutionEligibility(config.db, sessionId);
          if (!admReassignElig.allowed) {
            return retryableFeedbackError(`Origin transfer denied: admission_quarantined (${admReassignElig.reason}): ${admReassignElig.detail}`);
          }
          if (handoff.expectedSourceGeneration === undefined) {
            return retryableFeedbackError("Origin transfer requires expectedSourceGeneration.");
          }
          if (handoff.expectedDestinationGeneration === undefined) {
            return retryableFeedbackError("Origin transfer requires expectedDestinationGeneration.");
          }
          const originStore = createMcpOriginStore(config.db);
          const sourceOriginId = session.activeOriginId ?? session.authorOriginId;
          const sourceOrigin = sourceOriginId ? originStore.getOrigin(sourceOriginId) : undefined;
          if (!sourceOrigin || sourceOrigin.status !== "active") {
            return retryableFeedbackError(`Cannot transfer MCP origin: active source origin for session ${sessionId} is missing or not active.`);
          }
          if (sourceOrigin.bindingGeneration !== handoff.expectedSourceGeneration) {
            return retryableFeedbackError(`Origin transfer conflict: expected source generation ${handoff.expectedSourceGeneration}, current is ${sourceOrigin.bindingGeneration}.`);
          }
          const destOrigin = originStore.getOrigin(handoff.toOriginId);
          if (!destOrigin || destOrigin.status !== "active") {
            return retryableFeedbackError(`Destination MCP origin ${handoff.toOriginId} not found or not active.`);
          }
          if (destOrigin.id === sourceOrigin.id) {
            return retryableFeedbackError(`Destination MCP origin ${handoff.toOriginId} is already the active origin.`);
          }
          if (destOrigin.bindingGeneration !== handoff.expectedDestinationGeneration) {
            return retryableFeedbackError(`Origin transfer conflict: expected destination generation ${handoff.expectedDestinationGeneration}, current is ${destOrigin.bindingGeneration}.`);
          }
          // Corrective Review D + 95884e88 Item 1/4: NEVER accept an arbitrary
          // same-workspace origin belonging to another session! Destination origin
          // MUST be explicitly bound to THIS session via an accepted, unexpired
          // owner transfer invitation (and match handoff.invitationId when supplied).
          if (destOrigin.workSessionId !== sessionId) {
            return retryableFeedbackError(`Destination MCP origin ${handoff.toOriginId} is not bound to work session ${sessionId}; issue and accept a transfer invitation first.`);
          }
          const acceptedInvitation = originStore.getAcceptedTransferInvitationForDestination({
            workSessionId: sessionId,
            fromOriginId: sourceOrigin.id,
            fromOriginGeneration: sourceOrigin.bindingGeneration,
            toOriginId: destOrigin.id,
            toOriginGeneration: destOrigin.bindingGeneration,
          });
          if (!acceptedInvitation || (handoff.invitationId && acceptedInvitation.id !== handoff.invitationId)) {
            return retryableFeedbackError(`Origin transfer requires an accepted, unexpired owner transfer invitation for destination origin ${destOrigin.id} (gen ${destOrigin.bindingGeneration}) on session ${sessionId}.`);
          }
          if (destOrigin.identityAssurance !== "verified_instance" && destOrigin.identityAssurance !== "verified_credential") {
            return retryableFeedbackError(`Destination MCP origin ${handoff.toOriginId} lacks verified continuity assurance (${destOrigin.identityAssurance}).`);
          }

          // Corrective Review 95884e88 Item 4: Persist or reuse ONE durable
          // `origin_transfer_intents` row keyed by `(workSessionId, sourceSubmissionId, invitationId)`
          // so retries (including after server restart!) preserve the EXACT same
          // `transferId` and freeze source mutations while writers/waiters quiesce.
          const existingIntent = config.db.sqlite.prepare(`
            select id, context_transfer_packet_json as packetJson, context_transfer_sha256 as packetSha
              from origin_transfer_intents
             where work_session_id = ?
               and source_submission_id = ?
               and invitation_id = ?
               and state = 'quiescing_source'
             limit 1
          `).get(sessionId, targetSubmissionId, acceptedInvitation.id) as { id: string; packetJson: string; packetSha: string } | undefined;

          const transferId = existingIntent?.id ?? `tr_${randomUUID()}`;
          const remainingRounds = routeForReassign
            ? Math.max(0, routeForReassign.maxReviewRounds - routeForReassign.admittedReviewRounds)
            : undefined;
          let packetObj: Record<string, unknown>;
          let packetSha: string;
          if (existingIntent) {
            packetObj = JSON.parse(existingIntent.packetJson) as Record<string, unknown>;
            packetSha = existingIntent.packetSha;
          } else {
            const built = buildContextTransferPacket({
              transferId,
              sessionId,
              sessionTitle: session.title,
              session,
              remainingRounds,
              allowedTools: allowedNextActions,
              workSessions: config.workSessions,
              missionLedger: config.missionLedger,
              reason: handoff.reason,
            });
            packetObj = built.packet as unknown as Record<string, unknown>;
            packetSha = built.sha256;
          }

          // Check BOTH live waiters AND running child processes on this workspace!
          const liveWaiters = config.liveWaiters ?? defaultLiveWaiters;
          const waiterActive = liveWaiters.has(sessionId);
          const runningWorkspaceProcesses = config.processSessions?.listRunningForWorkspace?.(session.workspaceSessionId)
            ?.map((p) => p.sessionId) ?? [];

          if (waiterActive || runningWorkspaceProcesses.length > 0) {
            const nowIso = new Date().toISOString();
            const actorPrincipal = livePrincipalId(config) ?? config.principalId ?? "reviewer";
            if (!existingIntent) {
              config.db.sqlite.prepare(`
                insert into origin_transfer_intents (
                  id, work_session_id, source_submission_id, invitation_id, client_mutation_id,
                  from_origin_id, from_origin_generation, to_origin_id, to_origin_generation,
                  state, reason, outstanding_processes_json,
                  context_transfer_packet_json, context_transfer_sha256,
                  created_by_principal_id, created_at, updated_at
                ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'quiescing_source', ?, ?, ?, ?, ?, ?, ?)
              `).run(
                transferId,
                sessionId,
                targetSubmissionId,
                acceptedInvitation.id,
                clientMutationId ?? null,
                sourceOrigin.id,
                sourceOrigin.bindingGeneration,
                destOrigin.id,
                destOrigin.bindingGeneration,
                handoff.reason ?? null,
                JSON.stringify(runningWorkspaceProcesses),
                JSON.stringify(packetObj),
                packetSha,
                actorPrincipal,
                nowIso,
                nowIso,
              );
              // Signal any parked live waiter immediately with session.handoff so it exits cleanly!
              config.eventStore.appendEvent({
                type: "session.handoff",
                sessionId,
                payload: {
                  transferId,
                  invitationId: acceptedInvitation.id,
                  fromOriginId: sourceOrigin.id,
                  fromOriginGeneration: sourceOrigin.bindingGeneration,
                  toOriginId: destOrigin.id,
                  toOriginGeneration: destOrigin.bindingGeneration,
                  reason: handoff.reason,
                  state: "quiescing_source",
                },
              });
            } else {
              config.db.sqlite.prepare(`
                update origin_transfer_intents
                   set outstanding_processes_json = ?, updated_at = ?
                 where id = ?
              `).run(JSON.stringify(runningWorkspaceProcesses), nowIso, transferId);
            }
            const detail = [
              waiterActive ? "active live waiter" : undefined,
              runningWorkspaceProcesses.length > 0 ? `${runningWorkspaceProcesses.length} running process(es): ${runningWorkspaceProcesses.join(", ")}` : undefined,
            ].filter(Boolean).join(" and ");
            config.eventStore.appendEvent({
              type: "session.handoff.state",
              sessionId,
              payload: {
                transferId,
                fromOriginId: sourceOrigin.id,
                fromOriginGeneration: sourceOrigin.bindingGeneration,
                toOriginId: destOrigin.id,
                toOriginGeneration: destOrigin.bindingGeneration,
                invitationId: acceptedInvitation.id,
                outstandingProcessIds: runningWorkspaceProcesses,
                state: "quiescing_source",
                detail: `Source origin ${sourceOrigin.id} mutations frozen; waiting for ${detail} to quiesce before committing transfer ${transferId}.`,
              },
            });
            return retryableFeedbackError(`[transfer_parked_quiescence] transferId=${transferId}: Source origin ${sourceOrigin.id} mutations are frozen while waiting for ${detail} to quiesce. Retry with the same invitation after quiescence or call abort_origin_transfer_intent.`);
          }

          preparedOriginTransfer = {
            transferId,
            sessionId,
            fromOriginId: sourceOrigin.id,
            fromOriginGeneration: sourceOrigin.bindingGeneration,
            toOriginId: destOrigin.id,
            toOriginGeneration: destOrigin.bindingGeneration,
            invitationId: acceptedInvitation.id,
            expectedSubmissionId: targetSubmissionId,
            reason: handoff.reason,
            contextTransferPacket: packetObj,
            contextTransferSha256: packetSha,
          };
        } else if (handoff) {
          const prep = await prepareWorkSessionHandoff(config, {
            sessionId,
            toAgent: handoff.toAgent,
            toAgentId: handoff.toAgentId,
            reason: handoff.reason,
            idempotencyKey: clientMutationId
              ? `mcp:${livePrincipalId(config) ?? config.principalId ?? "anon"}:feedback-handoff:${clientMutationId}`
              : undefined,
          });
          if (!prep.ok) {
            const prefix = prep.code === "handoff_in_progress" ? "[handoff_in_progress] " : prep.code === "handoff_too_late" ? "[handoff_too_late] " : "";
            return retryableFeedbackError(`${prefix}${prep.message}`);
          }
          preparedHandoff = prep.prepared;
        }
        const result = await config.reviewWorkflow.provideFeedback({
          sessionId,
          submissionId: targetSubmissionId,
          reviewerOwnerContextId,
          reviewerPrincipalId,
          invocationOrigin: "authenticated_reviewer",
          actorKind: resolveSupervisorActorKind(config, deliveryScopedClient),
          diffSha256,
          reviewEpoch,
          verdict,
          comments,
          requiredActions,
          allowedNextActions,
          reviewerId: deliveryScopedClient
            ? (config.connectionContext?.authenticatedPrincipalId ?? config.principalId)
            : participantReviewerId
              ? `participant:${participantReviewerId}`
              : reviewerId,
          ...(participantReviewerId ? { reviewerParticipantId: participantReviewerId } : {}),
          acceptIncompleteCoverage,
          ...(preparedHandoff ? { preparedHandoff } : {}),
          ...(preparedOriginTransfer ? { preparedOriginTransfer } : {}),
          ...(deliveryId && config.db ? {
            onBeforeCommit: (committed) => {
              const committedResult = {
                content: [{
                  type: "text" as const,
                  text: `Feedback recorded: ${verdict}. Session status: ${committed.status}.${committed.workerHandoff ? ` Atomic handoff to ${committed.workerHandoff.toAgent} (${committed.workerHandoff.status}).` : ""}`,
                }],
                structuredContent: {
                  status: committed.status,
                  verdict,
                  submissionId: committed.submissionId,
                  ...(committed.workerHandoff ? { handoff: committed.workerHandoff } : {}),
                },
              };
              const normalizedInput = {
                sessionId,
                submissionId: targetSubmissionId,
                reviewEpoch,
                diffSha256,
                handoffId: handoffId ?? committed.handoffId ?? "",
                routeEpoch: routeEpoch ?? committed.routeEpoch ?? 1,
                verdict,
                comments,
                requiredActions,
                allowedNextActions,
                acceptIncompleteCoverage,
              };
              const routeRow = config.reviewRoutes?.getRouteBySession(sessionId);
              const commitPrincipal = deliveryScopedClient
                ? (config.connectionContext?.authenticatedPrincipalId ?? config.principalId ?? reviewerPrincipalId)
                : reviewerPrincipalId;
              const observedConnector = config.connectionContext?.connectorIdentity?.trim() || undefined;
              recordDeliverySettlementCommit(config.db!, {
                deliveryId,
                protocol: "kontrol.review-browser-prompt.v1",
                authorityKind: deliveryScopedClient ? "delivery_scoped_client" : "authenticated_reviewer",
                principalId: commitPrincipal,
                ...(observedConnector ? { connectorIdentity: observedConnector } : {}),
                provider: routeRow?.webuiProvider ?? "chatgpt",
                settlementMode: routeRow?.settlementMode ?? (deliveryScopedClient ? "delivery_scoped_client" : "reviewer_only"),
                ...(settlementCapability ? { capabilitySha256: sha256Hex(settlementCapability) } : {}),
                normalizedRequestSha256: hashNormalizedSettlementRequest("provide_review_feedback", normalizedInput),
                resourceId: handoffId ?? committed.handoffId ?? targetSubmissionId,
                workSessionId: sessionId,
                routeId: committed.routeId,
                routeEpoch: routeEpoch ?? committed.routeEpoch ?? 1,
                outcomeId: committed.feedbackId,
                result: committedResult,
              });
            },
          } : {}),
        });

        // The continuation.created event is emitted inside the workflow transaction
        // (atomic with the feedback + continuation writes). Do NOT emit a duplicate.

        return {
          content: [{ type: "text" as const, text: `Feedback recorded: ${verdict}. Session status: ${result.status}.${result.destinationOriginId ? ` Return delivery ${result.originDeliveryId} queued for origin ${result.destinationOriginId}.` : ""}${result.workerHandoff ? ` Atomic handoff to ${result.workerHandoff.toAgent} (${result.workerHandoff.status}).` : ""}` }],
          structuredContent: {
            status: result.status,
            verdict,
            submissionId: result.submissionId,
            ...(result.originDeliveryId ? { originDeliveryId: result.originDeliveryId } : {}),
            ...(result.destinationOriginId ? { destinationOriginId: result.destinationOriginId } : {}),
            ...(result.destinationOriginGeneration !== undefined ? { destinationOriginGeneration: result.destinationOriginGeneration } : {}),
            ...(result.workerHandoff ? { handoff: result.workerHandoff } : {}),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // WorkflowError is the review workflow's typed, pre-commit rejection
        // (its transaction rolls back before it escapes). Release only this
        // explicit validation outcome so corrected feedback can retry. Generic
        // exceptions remain receipt-backed because their commit outcome may be
        // unknown to the caller.
        return error instanceof WorkflowError
          ? retryableFeedbackError(message)
          : { content: [{ type: "text" as const, text: message }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "check_review_status",
    {
      title: "Check review status",
      description: "Poll for human feedback on a submitted review session. If changes_requested, read the comments and adjust. If approved, the work is accepted. If rejected, stop.",
      inputSchema: { sessionId: z.string().describe("Work session ID.") },
      outputSchema: { status: z.string(), verdict: z.string().optional(), comments: z.string().optional(), submissionCount: z.number(), feedbackCount: z.number() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId }) => {
      const access = requireWorkSessionRead(config, sessionId);
      if (access) return access;
      const session = config.workSessions.get(sessionId);
      if (!session) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };

      const submissions = config.workSessions.getSubmissions(sessionId);
      const feedbackCount = config.workSessions.countFeedback(sessionId);
      const lf = session.latestFeedback;

      const text = (
        session.status === "awaiting_review" ? "⏳ awaiting_review — no feedback yet" :
        session.status === "in_review" ? "🔍 in_review — reviewer is examining" :
        session.status === "changes_requested" ? `✏️ changes_requested — ${lf?.comments ?? "reviewer wants changes"}` :
        session.status === "approved" ? "✅ approved!" :
        session.status === "rejected" ? `❌ rejected — ${lf?.comments ?? ""}` :
        `Status: ${session.status}`
      );

      return { content: [{ type: "text" as const, text }], structuredContent: { status: session.status, verdict: lf?.verdict, comments: lf?.comments, submissionCount: submissions.length, feedbackCount } };
    },
  );

  registerAppTool(
    server,
    "await_review_feedback",
    {
      title: "Await review feedback",
      description: "Read-only event-driven wait for review feedback on the latest submission. Subscribes before checking durable state so no feedback is missed. Accepts validated session-scoped afterSeq and/or lastSeenFeedbackId (returns resync_required if an anchor is missing from retained history). Does not claim or mutate work — call claim_review_work / acknowledge_review_work to claim an origin delivery, or resume_review_work after reconnect.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID from start_work_session."),
        afterSeq: z.number().int().min(0).optional().describe("Validated session-scoped event sequence cursor from a prior await_review_feedback."),
        lastSeenFeedbackId: z.string().optional().describe("If resuming after a prior await, pass the last feedback ID you saw to skip duplicates."),
        originId: z.string().min(1).optional().describe("Server-issued originId for externally submitting MCP agents."),
        originResumeToken: z.string().min(1).optional().describe("Host-held origin resume credential (prefer x-kontrol-origin-resume-token header when supported)."),
        timeoutMs: z.number().int().min(1000).max(900_000).optional().default(300_000).describe("Max wait in ms. Default 300000 (5 min). Max 900000 (15 min)."),
      },
      outputSchema: {
        status: z.enum(["feedback_ready", "transferred", "timeout", "resync_required", "error"]),
        sessionId: z.string(),
        nextSeq: z.number().int().optional().describe("Durable event seq cursor; pass as afterSeq on resume to skip already-seen feedback."),
        feedback: z.object({
          id: z.string(),
          verdict: z.string(),
          comments: z.string().optional(),
          requiredActions: z.array(z.string()).optional(),
          allowedNextActions: z.array(z.string()).optional(),
          reviewerId: z.string().optional(),
          createdAt: z.string(),
          continuationId: z.string().optional(),
          deliveryId: z.string().optional(),
          deliveryStatus: z.string().optional(),
        }).optional(),
        message: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, afterSeq: requestedAfterSeq, lastSeenFeedbackId, originId, originResumeToken, timeoutMs }) => {
      // ROLE CHECK: await_review_feedback is for the worker (coding agent) or
      // an ordinary client, NOT a reviewer.
      if (!isWorkerOrClient(config.principalRole)) {
        return forbidden(config.principalRole, "await_review_feedback");
      }

      const session = config.workSessions.get(sessionId);
      if (!session) {
        return {
          content: [{ type: "text" as const, text: "Session not found. Call start_work_session first." }],
          structuredContent: { status: "error" as const, sessionId, message: "Session not found" },
          isError: true,
        };
      }

      // P0 #6: a dispatched worker is bound to one work session; it must not
      // poll feedback for a different session.
      const bind = assertWorkerSessionBinding(config, sessionId);
      if (bind) return bind;

      // P0-2: Authorize exact submitting MCP origin BEFORE attaching a waiter
      // or reading feedback.
      const originAuth = authorizeMcpOriginForSession(config, sessionId, { originId, originResumeToken });
      if (!originAuth.ok) {
        return {
          content: [{ type: "text" as const, text: `${originAuth.code}: ${originAuth.message}` }],
          structuredContent: {
            status: originAuth.code === "origin_transferred" ? ("transferred" as const) : ("error" as const),
            sessionId,
            message: `${originAuth.code}: ${originAuth.message}`,
          },
          isError: originAuth.code !== "origin_transferred",
        };
      }

      // P0-5: Validate session-scoped cursor (`afterSeq`) and `lastSeenFeedbackId`
      // strictly; never silently restart from 0 for an unknown anchor or history gap.
      const sessionEvents = config.eventStore.getEventsForSession(sessionId);
      const oldestSeq = sessionEvents.length > 0 ? sessionEvents[0]!.seq : 0;
      const latestSeq = sessionEvents.length > 0 ? sessionEvents[sessionEvents.length - 1]!.seq : 0;

      let anchorSeqFromFeedback: number | undefined;
      const explicitAnchor = lastSeenFeedbackId?.trim() || undefined;
      const effectiveAnchor = explicitAnchor ?? session.lastConsumedFeedbackId;
      if (effectiveAnchor) {
        const anchorEvent = sessionEvents.find(
          (e) => String((e.payload as { feedbackId?: unknown }).feedbackId ?? e.id) === effectiveAnchor,
        );
        if (!anchorEvent) {
          if (explicitAnchor) {
            return {
              content: [{ type: "text" as const, text: `resync_required: Unknown or compacted lastSeenFeedbackId "${explicitAnchor}" for session ${sessionId}. Call resume_review_work or get_work_session to resync.` }],
              structuredContent: {
                status: "resync_required" as const,
                sessionId,
                nextSeq: latestSeq,
                message: `Unknown or compacted lastSeenFeedbackId "${explicitAnchor}"; call resume_review_work to resync.`,
              },
            };
          }
        } else {
          anchorSeqFromFeedback = anchorEvent.seq;
        }
      }

      if (requestedAfterSeq !== undefined) {
        if (requestedAfterSeq > latestSeq && latestSeq > 0) {
          return {
            content: [{ type: "text" as const, text: `resync_required: afterSeq (${requestedAfterSeq}) exceeds session ${sessionId} latest cursor (${latestSeq}). Call resume_review_work to resync.` }],
            structuredContent: {
              status: "resync_required" as const,
              sessionId,
              nextSeq: latestSeq,
              message: `afterSeq (${requestedAfterSeq}) exceeds latest session cursor (${latestSeq}); call resume_review_work to resync.`,
            },
          };
        }
        if (requestedAfterSeq > 0 && oldestSeq > 0 && requestedAfterSeq < oldestSeq - 1) {
          return {
            content: [{ type: "text" as const, text: `resync_required: afterSeq (${requestedAfterSeq}) predates retained history (${oldestSeq}). Call resume_review_work to resync.` }],
            structuredContent: {
              status: "resync_required" as const,
              sessionId,
              nextSeq: latestSeq,
              message: `afterSeq (${requestedAfterSeq}) predates retained history (${oldestSeq}); call resume_review_work to resync.`,
            },
          };
        }
        if (explicitAnchor && anchorSeqFromFeedback !== undefined && requestedAfterSeq !== anchorSeqFromFeedback) {
          return {
            content: [{ type: "text" as const, text: `cursor_mismatch: afterSeq (${requestedAfterSeq}) disagrees with lastSeenFeedbackId "${explicitAnchor}" (seq ${anchorSeqFromFeedback}).` }],
            structuredContent: {
              status: "error" as const,
              sessionId,
              message: `afterSeq (${requestedAfterSeq}) disagrees with lastSeenFeedbackId "${explicitAnchor}" (seq ${anchorSeqFromFeedback}).`,
            },
            isError: true,
          };
        }
      }

      const afterSeq = requestedAfterSeq ?? anchorSeqFromFeedback ?? 0;

      // Register this call as a live waiter so the continuation dispatcher does
      // not also spawn a duplicate worker for this session. Always cleaned up in finally.
      const liveWaiters = config.liveWaiters ?? defaultLiveWaiters;
      const waiterId = liveWaiters.add(sessionId);
      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        const wasLast = liveWaiters.remove(sessionId, waiterId);
        if (wasLast) {
          config.eventStore.appendEvent({
            type: "worker.waiter.closed",
            sessionId,
            payload: { waiterId },
          });
        }
      };

      const isUncommittedHandoff = (event: EventStoreEvent): boolean => {
        if (event.type !== "session.handoff") return false;
        const p = event.payload as { transferId?: unknown; fromOriginId?: unknown };
        // If this connection is a transferred MCP origin, wake immediately with transferred.
        if (originAuth.enforced && typeof p.fromOriginId === "string" && p.fromOriginId === originAuth.origin.id) {
          return true;
        }
        const transferId = p.transferId;
        if (typeof transferId !== "string") return true;
        const latestState = config.eventStore.getEventsForSession(sessionId)
          .filter((candidate) => candidate.type === "session.handoff.state")
          .reverse()
          .find((candidate) => (candidate.payload as { transferId?: unknown }).transferId === transferId);
        return (latestState?.payload as { state?: unknown } | undefined)?.state !== "committed";
      };
      const predicate: EventPredicate = (event) =>
        (event.type === "review.feedback.provided" &&
          String((event.payload as { feedbackId?: unknown }).feedbackId ?? event.id) !== effectiveAnchor) ||
        event.type === "agent.run.cancelled" ||
        isUncommittedHandoff(event);

      const waitStartedAt = performance.now();
      try {
        const matched = await config.eventStore.waitForMatchingEventAfter(
          sessionId,
          afterSeq,
          predicate,
          timeoutMs ?? 300_000,
        );
        config.onPhaseTiming?.("event.review_wait", performance.now() - waitStartedAt);

        if (!matched) {
          return {
            content: [{ type: "text" as const, text: `No review feedback received within ${Math.round((timeoutMs ?? 300_000) / 1000)}s. Call resume_review_work, get_work_session, or await_review_feedback again to continue.` }],
            structuredContent: { status: "timeout" as const, sessionId, nextSeq: latestSeq, message: "Timeout waiting for feedback" },
          };
        }

        if (matched.type === "agent.run.cancelled") {
          const reason = String((matched.payload as { reason?: unknown }).reason ?? "cancelled");
          return {
            content: [{ type: "text" as const, text: `Session cancelled: ${reason}` }],
            structuredContent: { status: "error" as const, sessionId, nextSeq: matched.seq, message: `Session cancelled: ${reason}` },
            isError: true,
          };
        }

        if (matched.type === "session.handoff") {
          const handoff = matched.payload as { transferId?: unknown; toAgent?: unknown; toOriginId?: unknown };
          const destLabel = typeof handoff.toAgent === "string"
            ? handoff.toAgent
            : typeof handoff.toOriginId === "string"
              ? `origin ${handoff.toOriginId}`
              : "the destination agent";
          return {
            content: [{ type: "text" as const, text: `This work session was handed off to ${destLabel}. Stop this turn; the destination will receive the persisted checkpoint and review context.` }],
            structuredContent: {
              status: "transferred" as const,
              sessionId,
              nextSeq: matched.seq,
              message: `Handoff ${String(handoff.transferId ?? "")} is routing the next continuation to ${destLabel}.`,
            },
          };
        }

        const p = matched.payload;
        const feedbackId = String(p.feedbackId ?? matched.id);
        // P0-5: Read-only wait NEVER claims/mutates the continuation or inbox.
        // Return the exact continuationId and available origin deliveryId so
        // the caller explicitly invokes claim_review_work / acknowledge_review_work.
        const continuation = config.continuationManager
          .listForSession(sessionId)
          .find((c) => c.reviewId === feedbackId && c.status !== "superseded");
        const originDelivery = config.db && continuation
          ? createOriginReturnInboxStore(config.db).getActiveForContinuation(continuation.id)
          : config.db && originAuth.enforced
            ? createOriginReturnInboxStore(config.db)
                .listRecoverableForOrigin(originAuth.origin.id, originAuth.origin.bindingGeneration)
                .find((d) => d.feedbackId === feedbackId)
            : undefined;

        const structured = {
          id: feedbackId,
          verdict: String(p.verdict ?? ""),
          comments: p.comments as string | undefined,
          requiredActions: p.requiredActions as string[] | undefined,
          allowedNextActions: p.allowedNextActions as string[] | undefined,
          reviewerId: p.reviewerId as string | undefined,
          createdAt: matched.createdAt,
          ...(continuation ? { continuationId: continuation.id } : {}),
          ...(originDelivery ? { deliveryId: originDelivery.id, deliveryStatus: originDelivery.status } : {}),
        };

        const deliveryActionHint = originDelivery
          ? originDelivery.kind === "terminal_notice"
            ? ` (deliveryId=${originDelivery.id}; call acknowledge_review_work)`
            : ` (deliveryId=${originDelivery.id}; call claim_review_work before editing)`
          : "";
        return {
          content: [{ type: "text" as const, text: `Feedback received: ${p.verdict}${p.comments ? ` — ${p.comments}` : ""}${deliveryActionHint}` }],
          structuredContent: { status: "feedback_ready" as const, sessionId, nextSeq: matched.seq, feedback: structured },
        };
      } finally {
        cleanup();
      }
    },
  );

  registerAppTool(
    server,
    "list_pending_reviews",
    {
      title: "List pending reviews",
      description: "Find work sessions that are awaiting review or have review in progress. Use for recovery after timeout, reconnect, or discovering unreviewed submissions.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Optional workspace ID to scope the search."),
      },
      outputSchema: {
        sessions: z.array(z.object({
          sessionId: z.string(),
          workspaceSessionId: z.string(),
          status: z.string(),
          title: z.string().optional(),
          submittedBy: z.string(),
          submissionCount: z.number(),
          updatedAt: z.string(),
        })),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "list_pending_reviews");
      }
      const owner = liveOwnerContextId(config);
      // A stateless reviewer (e.g. ChatGPT remote MCP) carries an authenticated
      // principal but no transport owner context. Listing is scoped to that
      // principal below, which preserves principal-scoped access without
      // granting an implicit global view. Anonymous reviewers stay closed.
      const principal = livePrincipalId(config);
      if (config.connectionContext && !owner && !principal) return forbidden(config.principalRole, "list_pending_reviews");
      const surface = config.workSessions.getWorkspaceSessionSurface(workspaceId, 20, "pending_review", undefined, owner, principal);
      const text = surface.length === 0
        ? "No sessions awaiting review."
        : `${surface.length} session(s) awaiting review:\n${surface.map((s) => {
            return `  ${s.sessionId} [${s.status}] ${s.title ?? "untitled"} — ${s.submissionCount} submission(s), updated ${s.updatedAt}`;
          }).join("\n")}`;

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          sessions: surface.map((s) => ({
            sessionId: s.sessionId,
            workspaceSessionId: s.workspaceSessionId,
            status: s.status,
            title: s.title,
            submittedBy: s.submittedBy,
            submissionCount: s.submissionCount,
            updatedAt: s.updatedAt,
          })),
        },
      };
    },
  );

  registerMutationAppTool(
    server,
    "redrive_continuation",
    {
      title: "Redrive stalled continuation",
      description: "Retry a continuation whose durable dispatch outbox row was dead-lettered after repeated genuine failures. Temporary agent or workspace unavailability is retried automatically and does not need redrive.",
      inputSchema: {
        workSessionId: z.string(),
        continuationId: z.string(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { redriven: z.boolean(), continuationId: z.string(), status: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, continuationId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "redrive_continuation");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (config.db && isMigrationConflictBlocked(config.db, { sessionId: workSessionId, continuationId })) {
        return {
          content: [{ type: "text" as const, text: `migration_conflict_blocked: Work session ${workSessionId} has unresolved duplicate-continuation migration conflicts; run owner_reconcile_migration_conflict first.` }],
          isError: true,
        };
      }
      if (config.db) {
        const admRedriveElig = evaluateAdmissionExecutionEligibility(config.db, workSessionId);
        if (!admRedriveElig.allowed) {
          return {
            content: [{ type: "text" as const, text: `admission_quarantined (${admRedriveElig.reason}): ${admRedriveElig.detail}` }],
            isError: true,
          };
        }
      }
      const continuation = config.continuationManager.get(continuationId);
      if (!continuation || continuation.migrationConflictGroup || continuation.sessionId !== workSessionId || continuation.status !== "pending" || continuation.verdict !== "changes_requested") {
        return { content: [{ type: "text" as const, text: "Continuation is not a pending changes-requested continuation for this work session." }], isError: true };
      }
      const outbox = config.dispatchOutbox;
      if (!outbox) return { content: [{ type: "text" as const, text: "Dispatch outbox is unavailable." }], isError: true };
      const redriven = outbox.redriveDeadLetter("continuation.ready", continuation.id, continuation.reviewEpoch);
      if (!redriven) return { content: [{ type: "text" as const, text: "No dead-lettered dispatch exists for this continuation." }], isError: true };
      config.eventStore.appendEvent({
        type: "continuation.redriven",
        sessionId: workSessionId,
        payload: { continuationId: continuation.id, reviewEpoch: continuation.reviewEpoch, outboxId: redriven.id },
      });
      return {
        content: [{ type: "text" as const, text: "Continuation dispatch redriven." }],
        structuredContent: { redriven: true, continuationId: continuation.id, status: "pending" },
      };
    },
  );
}

/**
 * Back-slice reviewer-only checkpoint coverage reassessment tool (Phase 8 E2E discovery).
 * Exposes `reviewWorkflow.reassessUnknownProvenance` so an authenticated reviewer can
 * inspect a workspace snapshot after an agent runs ordinary `bash` tests (which record
 * durable `unknown` shell mutation provenance), record an audited reassessment without
 * weakening fail-closed shell tracking, and unblock subsequent submission approval.
 */
export function registerReviewProvenanceTools(server: McpServer, config: BridgeConfig): void {
  registerMutationAppTool(
    server,
    "reassess_checkpoint_coverage",
    {
      title: "Reassess unknown checkpoint coverage",
      description: "Reviewer-only audited reassessment of unknown shell mutation provenance (e.g., after an agent ran bash tests). Verifies that the live workspace matches the exact inspected snapshot, preserves original unknown provenance evidence rows, and records an audited reassessment so a fresh submission can attain complete checkpoint coverage.",
      inputSchema: {
        sessionId: z.string().min(1).describe("Work session ID with unknown shell mutation provenance."),
        snapshotKind: z.enum(["git", "filesystem"]).describe("Snapshot backend kind of the inspected submission/workspace snapshot."),
        snapshotRef: z.string().min(1).describe("Exact inspected snapshot reference (git tree/commit or filesystem manifest ref)."),
        reason: z.string().trim().min(1).describe("Explicit reviewer inspection rationale."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        reassessmentId: z.string(),
        operationIds: z.array(z.string()),
        coverageStatus: z.enum(["complete", "incomplete", "unknown"]),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId, snapshotKind, snapshotRef, reason }) => {
      if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "reassess_checkpoint_coverage");
      }
      if (config.connectionContext) {
        const reviewerDenied = reviewerAuthorityDenial(config);
        if (reviewerDenied) return reviewerDenied;
      }
      const access = requireWorkSessionMutation(config, sessionId);
      if (access) return access;
      if (config.db) {
        const admElig = evaluateAdmissionExecutionEligibility(config.db, sessionId);
        if (!admElig.allowed) {
          return {
            content: [{ type: "text" as const, text: `admission_quarantined (${admElig.reason}): ${admElig.detail}` }],
            isError: true,
          };
        }
      }
      const reviewerPrincipalId = livePrincipalId(config) ?? config.principalId;
      if (!reviewerPrincipalId) {
        return {
          content: [{ type: "text" as const, text: "Reassessment requires an authenticated reviewer principal." }],
          isError: true,
        };
      }
      try {
        const result = await config.reviewWorkflow.reassessUnknownProvenance({
          sessionId,
          snapshotKind,
          snapshotRef,
          invocationOrigin: "authenticated_reviewer",
          reviewerPrincipalId,
          reviewerOwnerContextId: reviewOwnerContextId(config),
          reason,
        });
        return {
          content: [{
            type: "text" as const,
            text: `Checkpoint coverage reassessed (${result.reassessmentId}, status=${result.coverageStatus}, operations=${result.operationIds.length}).`,
          }],
          structuredContent: {
            reassessmentId: result.reassessmentId,
            operationIds: result.operationIds,
            coverageStatus: result.coverageStatus,
          },
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Failed to reassess checkpoint coverage." }],
          isError: true,
        };
      }
    },
  );
}
