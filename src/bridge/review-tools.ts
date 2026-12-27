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
import { assertWorkerSessionBinding, defaultLiveWaiters, forbidden, isReviewer, isWorkerOrClient, liveOwnerContextId, livePrincipalId, reviewClaimContextId, reviewOwnerContextId, parsePatchFiles, requireWorkSessionMutation, requireWorkSessionRead, workspaceAppModelAndAppMeta } from "./shared.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import { createWebUiSafeSubmissionProjection } from "../review-browser/webui-cloud-projection.js";
import { REVIEWER_TOOL_ZOD_SCHEMAS } from "../reviewer-invocation/catalog-descriptor.js";
import { createInvocationInspectionService } from "../reviewer-invocation/inspection-service.js";
import { prepareWorkSessionHandoff, type PreparedWorkSessionHandoff } from "../work-session-handoff/service.js";
import { WorkflowError } from "../review-workflow.js";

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
        message: z.string().optional().describe("Note to the reviewer."),
        continuationId: z.string().optional().describe("Continuation ID returned by await_review_feedback or acknowledge_participant_continuation; completed only after this submission is persisted."),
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
      outputSchema: { submissionId: z.string(), status: z.string(), files: z.array(z.object({ path: z.string(), previousPath: z.string().optional(), type: z.string().optional(), operation: z.string().optional(), additions: z.number(), removals: z.number() })), fileCount: z.number(), additions: z.number(), removals: z.number(), diffSha256: z.string().optional(), reviewEpoch: z.number(), snapshotKind: z.enum(["git", "filesystem"]).optional(), snapshotRef: z.string().optional(), housekeepingWarnings: z.array(z.string()).optional(), coverage: z.object({ status: z.enum(["complete", "incomplete", "unknown"]), backend: z.enum(["git", "filesystem", "unknown"]), uncoveredPaths: z.array(z.string()), reasons: z.array(z.string()), assessedAt: z.string(), errorCode: z.string().optional() }).optional() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId, message, continuationId, assignmentId, executionGeneration, workerIdentity }) => {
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
          const expectedOwner = activeParticipantClaim
            ? `participant:${activeParticipantClaim.participantId}`
            : (connectionWaiterOwners.get(boundCont.id) ?? workerAttemptOwner);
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
          });
        } catch (error) {
          if (error instanceof Error && "code" in error && "httpStatus" in error) {
            return { content: [{ type: "text", text: error.message }], isError: true };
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
        const routedReview = config.reviewRoutes?.getRouteBySession(sessionId)?.status === "active";

        // review-workflow.submitForReview already emitted the canonical
        // review.submitted event with file stats. Do not emit a duplicate.

        return {
          content: [{ type: "text" as const, text: `Submitted #${submission.submissionNumber}: ${review.summary.files} file(s), +${review.summary.additions} -${review.summary.removals}. Status: awaiting_review.${housekeepingWarnings.length ? ` Housekeeping warning: ${housekeepingWarnings.join("; ")}` : ""}` }],
          structuredContent: {
            submissionId: submission.id,
            sessionId,
            submissionNumber: submission.submissionNumber,
            reviewEpoch: submitted.reviewEpoch,
          status: "awaiting_review",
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
          ...(routedReview ? {} : { _meta: {
            tool: "submit_for_review",
            card: {
              tool: "submit_for_review",
              workspaceId: session.workspaceSessionId,
              status: "awaiting_review",
              summary: { ...review.summary, submissionId: submission.id, sessionId, submissionNumber: submission.submissionNumber, runId: correlatedRun?.runId, message: message ?? review.result, diffSha256: submitted.diffSha256, reviewEpoch: submitted.reviewEpoch, coverage: submitted.coverage?.status !== "complete" ? { status: submitted.coverage!.status, backend: submitted.coverage!.backend, uncoveredPaths: submitted.coverage!.uncoveredPaths, reasons: submitted.coverage!.reasons, assessedAt: submitted.coverage!.assessedAt, errorCode: submitted.coverage!.errorCode } : undefined },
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
          toAgent: z.string().min(1).optional().describe("Destination registered agent name (role=agent) for the next continuation."),
          toAgentId: z.string().min(1).optional().describe("Destination registered agent ID (role=agent) for the next continuation."),
          reason: z.string().optional().describe("Reason for handing off the session with this changes_requested verdict."),
        }).optional().describe("Optional atomic worker reassignment to commit inside the same transaction as a changes_requested verdict, before the continuation is created or dispatched."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        status: z.string(),
        verdict: z.string(),
        submissionId: z.string().optional(),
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
      if (handoff && !handoff.toAgent && !handoff.toAgentId) {
        return retryableFeedbackError("Atomic handoff requires either handoff.toAgent or handoff.toAgentId.");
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
        if (handoff) {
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
          content: [{ type: "text" as const, text: `Feedback recorded: ${verdict}. Session status: ${result.status}.${result.workerHandoff ? ` Atomic handoff to ${result.workerHandoff.toAgent} (${result.workerHandoff.status}).` : ""}` }],
          structuredContent: {
            status: result.status,
            verdict,
            submissionId: result.submissionId,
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
      description: "Block (event-driven) until review feedback is provided for the latest submission. Subscribes before checking durable state, so no feedback is missed (idempotent re-entry via lastSeenFeedbackId). Times out after timeoutMs (default 5 min) — timeout means 'still pending', not failure. After submit_for_review, call this IMMEDIATELY; do NOT poll check_review_status. Use get_work_session or list_pending_reviews to resume later.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID from start_work_session."),
        lastSeenFeedbackId: z.string().optional().describe("If resuming after a prior await, pass the last feedback ID you saw to skip duplicates."),
        timeoutMs: z.number().int().min(1000).max(900_000).optional().default(300_000).describe("Max wait in ms. Default 300000 (5 min). Max 900000 (15 min)."),
      },
      outputSchema: {
        status: z.enum(["feedback_ready", "transferred", "timeout", "error"]),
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
        }).optional(),
        message: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, lastSeenFeedbackId, timeoutMs }) => {
      // ROLE CHECK: await_review_feedback is for the worker (coding agent) or
      // an ordinary client, NOT a reviewer.
      if (!isWorkerOrClient(config.principalRole)) {
        return forbidden(config.principalRole, "await_review_feedback");
      }

      const session = config.workSessions.get(sessionId);
      if (!session) {
        return {
          content: [{ type: "text" as const, text: "Session not found. Call start_work_session first." }],
          structuredContent: { status: "error", sessionId, message: "Session not found" },
          isError: true,
        };
      }

      // P0 #6: a dispatched worker is bound to one work session; it must not
      // poll feedback for a different session.
      const bind = assertWorkerSessionBinding(config, sessionId);
      if (bind) return bind;

      // Register this call as a live waiter so the continuation dispatcher does
      // not also spawn a duplicate worker for this session. Cleared on exit.
      const liveWaiters = config.liveWaiters ?? defaultLiveWaiters;
      const waiterId = liveWaiters.add(sessionId);
      const waitAttempt = config.connectionContext?.workerAttemptBinding;
      const waitRunId = waitAttempt?.runId ?? config.connectionContext?.runId;
      const waiterOwner = waitRunId
        ? buildWorkerAttemptClaimOwner(
            sessionId,
            waitRunId,
            waitAttempt?.attemptNumber ?? config.connectionContext?.workerControlBinding?.attemptNumber ?? 1,
            waitAttempt?.dispatchIdempotencyKey,
          )
        : `live-worker:${sessionId}:${waiterId}`;

      // P1 #8: emit worker.waiter.closed when this is the LAST live waiter on the
      // session, so the continuation dispatcher redrives immediately instead of
      // waiting for the lease sweep to notice the disconnect.
      const cleanup = () => {
        const wasLast = liveWaiters.remove(sessionId, waiterId);
        if (wasLast) {
          config.eventStore.appendEvent({
            type: "worker.waiter.closed",
            sessionId,
            payload: { waiterId },
          });
        }
      };

      // P0 #5 + defect #2: race-free, sequence-anchored wait.
      // waitForMatchingEventAfter subscribes to live events BEFORE re-querying
      // durable state, so an event published between our start and our
      // subscription cannot be lost. We anchor on the SEQUENCE of the last
      // consumed feedback (not 0), so a multi-round review never replays an
      // OLDER cycle's feedback — getEventsAfter is strictly exclusive, so only
      // feedback published after the consumed one is ever returned. The anchor
      // feedback id is also excluded by the predicate (defense in depth).
      const anchor = lastSeenFeedbackId ?? session.lastConsumedFeedbackId;
      let afterSeq = 0;
      if (anchor) {
        const anchorEvent = config.eventStore
          .getEventsForSession(sessionId)
          .find((e) => String((e.payload as { feedbackId?: unknown }).feedbackId ?? e.id) === anchor);
        if (anchorEvent) afterSeq = anchorEvent.seq;
      }
      // Compare the FEEDBACK id (carried in the event payload as feedbackId),
      // not the event id — the anchor/lastConsumedFeedbackId is a feedback id.
      const isUncommittedHandoff = (event: EventStoreEvent): boolean => {
        if (event.type !== "session.handoff") return false;
        const transferId = (event.payload as { transferId?: unknown }).transferId;
        if (typeof transferId !== "string") return true;
        const latestState = config.eventStore.getEventsForSession(sessionId)
          .filter((candidate) => candidate.type === "session.handoff.state")
          .reverse()
          .find((candidate) => (candidate.payload as { transferId?: unknown }).transferId === transferId);
        return (latestState?.payload as { state?: unknown } | undefined)?.state !== "committed";
      };
      const predicate: EventPredicate = (event) =>
        (event.type === "review.feedback.provided" &&
          String((event.payload as { feedbackId?: unknown }).feedbackId ?? event.id) !== anchor) ||
        event.type === "agent.run.cancelled" ||
        isUncommittedHandoff(event);

      let matched: EventStoreEvent | null = null;
      const waitStartedAt = performance.now();
      try {
        matched = await config.eventStore.waitForMatchingEventAfter(
          sessionId,
          afterSeq,
          predicate,
          timeoutMs ?? 300_000,
        );
      } catch (error) {
        cleanup();
        config.onPhaseTiming?.("event.review_wait", performance.now() - waitStartedAt);
        throw error;
      }
      config.onPhaseTiming?.("event.review_wait", performance.now() - waitStartedAt);

      if (!matched) {
        cleanup();
        return {
          content: [{ type: "text" as const, text: `No review feedback received within ${Math.round((timeoutMs ?? 300_000) / 1000)}s. Use list_pending_reviews or get_work_session to recover, or call await_review_feedback again.` }],
          structuredContent: { status: "timeout", sessionId, message: "Timeout waiting for feedback" },
        };
      }

      if (matched.type === "agent.run.cancelled") {
        cleanup();
        const reason = String((matched.payload as { reason?: unknown }).reason ?? "cancelled");
        return {
          content: [{ type: "text" as const, text: `Session cancelled: ${reason}` }],
          structuredContent: { status: "error" as const, sessionId, nextSeq: matched.seq, message: `Session cancelled: ${reason}` },
          isError: true,
        };
      }

      if (matched.type === "session.handoff") {
        cleanup();
        const handoff = matched.payload as { transferId?: unknown; toAgent?: unknown };
        const toAgent = typeof handoff.toAgent === "string" ? handoff.toAgent : "the destination agent";
        return {
          content: [{ type: "text" as const, text: `This work session was handed off to ${toAgent}. Stop this worker turn; the destination will receive the persisted checkpoint and review context.` }],
          structuredContent: {
            status: "transferred" as const,
            sessionId,
            nextSeq: matched.seq,
            message: `Handoff ${String(handoff.transferId ?? "")} is routing the next continuation to ${toAgent}.`,
          },
        };
      }

      const p = matched.payload;
      const structured = {
        id: String(p.feedbackId ?? matched.id),
        verdict: String(p.verdict ?? ""),
        comments: p.comments as string | undefined,
        requiredActions: p.requiredActions as string[] | undefined,
        allowedNextActions: p.allowedNextActions as string[] | undefined,
        reviewerId: p.reviewerId as string | undefined,
        createdAt: matched.createdAt,
        continuationId: undefined as string | undefined,
      };
      const continuation = config.continuationManager
        .listForSession(sessionId)
        .find((c) => c.reviewId === structured.id && c.status === "pending");
      const claimed = continuation
        ? config.continuationManager.claim(waiterOwner, { id: continuation.id })
        : null;
      if (claimed) {
        connectionWaiterOwners.set(claimed.id, waiterOwner);
      }
      structured.continuationId = claimed?.id;

      cleanup();
      return {
        content: [{ type: "text" as const, text: `Feedback received: ${p.verdict}${p.comments ? ` — ${p.comments}` : ""}` }],
        structuredContent: { status: "feedback_ready" as const, sessionId, nextSeq: matched.seq, feedback: structured },
      };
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
      const continuation = config.continuationManager.get(continuationId);
      if (!continuation || continuation.sessionId !== workSessionId || continuation.status !== "pending" || continuation.verdict !== "changes_requested") {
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
