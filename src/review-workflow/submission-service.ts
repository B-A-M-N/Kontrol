import { validWorkSessionPolicy } from "../work-sessions/types.js";
/**
 * Atomic review submission service: validates session & producer attempt
 * identity, classifies checkpoint coverage, persists submission + review
 * handoff + review packet + browser-turn outbox event in one SQLite transaction.
 */
import { directAuditReportEventId, directAuditRecordProblem } from "../mission/direct-audit-receipt.js";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { CheckpointCoverage } from "../checkpoint-coverage.js";
import { reviewThreadMessages, reviewThreads } from "../db/schema.js";
import type { EventStoreEvent } from "../event-log.js";
import type { ReviewHandoff } from "../review-handoff/route-store.js";
import { browserDispatchPolicy } from "../review-thread/conversation-policy.js";
import { createReviewPacket } from "../review-thread/review-packet.js";
import {
  compareWorkerExecutionAffinity,
  resolveWorkerExecutionIdentity,
  verifyExecutionIdentity,
  type WorkerExecutionIdentity,
} from "../review-thread/worker-execution-identity.js";
import { bindingToRequiredAffinity } from "../work-sessions/execution-binding-store.js";
import { createReviewerInvocationBroker } from "../reviewer-invocation/broker.js";
import { buildReviewInspectionManifest } from "../reviewer-invocation/inspection-manifest.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import { deriveContextPolicyFromRouteMode, deriveInvocationMode, type ReviewerTransport } from "../reviewer-invocation/types.js";
import {
  SUBMITTABLE_STATUSES,
  assertReviewPolicyAtCommit,
  TERMINAL_STATUSES,
  WorkflowError,
  type ReviewWorkflowDeps,
  type SubmitForReviewInput,
  type SubmitForReviewResult,
} from "./types.js";
import { createMcpOriginStore, formatSafeAuthorLabel } from "../mcp-origin/origin-store.js";
import { createOriginReturnInboxStore } from "../mcp-origin/return-inbox-store.js";

export function createSubmissionService(deps: ReviewWorkflowDeps) {
  const {
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    workspaces,
    reviewCheckpoints,
    missionLedger,
    dispatchOutbox,
    reviewRoutes,
  } = deps;

  return async function submitForReview(input: SubmitForReviewInput): Promise<SubmitForReviewResult> {
    const session = workSessions.get(input.workSessionId);
    if (!session) {
      throw new WorkflowError(`Work session not found: ${input.workSessionId}`, "not_found", 404);
    }
    if (!validWorkSessionPolicy(session.completionPolicy, session.workflowMode)) {
      throw new WorkflowError("Invalid persisted work-session policy; reconcile before submission.", "conflict", 409);
    }
    if (TERMINAL_STATUSES.has(session.status)) {
      throw new WorkflowError(
        `Session ${input.workSessionId} is ${session.status}; no further submissions accepted.`,
        "terminal",
        409,
      );
    }
    if (!SUBMITTABLE_STATUSES.has(session.status)) {
      throw new WorkflowError(
        `Session ${input.workSessionId} is ${session.status}; cannot submit for review now.`,
        "bad_request",
        409,
      );
    }

    let coverage: CheckpointCoverage = {
      status: "unknown",
      backend: "unknown",
      uncoveredPaths: [],
      reasons: ["Coverage was not classified before submission."],
      assessedAt: new Date().toISOString(),
      errorCode: "coverage_unavailable",
    };
    if (reviewCheckpoints && typeof reviewCheckpoints.checkpointCoverage === "function") {
      try {
        coverage = await reviewCheckpoints.checkpointCoverage({
          workspaceId: session.workspaceSessionId,
          root: workspaces?.getWorkspace(session.workspaceSessionId)?.root ?? "",
          workSessionId: session.id,
        });
      } catch (error) {
        const code = (error as { code?: unknown } | undefined)?.code;
        coverage = {
          status: "unknown",
          backend: "unknown",
          uncoveredPaths: [],
          reasons: ["Coverage classification failed; the submission requires a new successful assessment."],
          assessedAt: new Date().toISOString(),
          errorCode: typeof code === "string" && /^[A-Za-z0-9_:-]{1,80}$/.test(code) ? code : "classification_failed",
        };
      }
    }

    // Filesystem capture/compare may await; do it after coverage assessment
    // and immediately before the synchronous acceptance transaction. The DB
    // identity is then compared and committed atomically inside that transaction.
    if (input.directAuditReport) {
      if (!reviewCheckpoints || !workspaces || !input.snapshotKind || !input.snapshotRef
        || !await reviewCheckpoints.assertSnapshotMatches({
          workspaceId: session.workspaceSessionId, root: workspaces.getWorkspace(session.workspaceSessionId).root,
          expected: { kind: input.snapshotKind, ref: input.snapshotRef, createdAt: new Date(0).toISOString() },
        })) throw new WorkflowError("Direct audit source changed or is unavailable before submission.", "stale_submission", 409);
    }

    const publishQueue: EventStoreEvent[] = [];
    const appendWorkflowEvent = (event: Parameters<typeof eventStore.appendEvent>[0]) => {
      const appended = eventStore.appendEvent(event, { publish: false });
      publishQueue.push(appended);
      return appended;
    };

    const result = db.sqlite.transaction(() => {
      const currentForAdmission = workSessions.get(input.workSessionId);
      assertReviewPolicyAtCommit(currentForAdmission, session);
      if (!currentForAdmission || !SUBMITTABLE_STATUSES.has(currentForAdmission.status)) {
        throw new WorkflowError("Work session is no longer eligible for submission.", "conflict", 409);
      }
      if (input.directAuditReport) {
        const expected = input.directAuditReport;
        const current = workSessions.get(input.workSessionId);
        if (!expected.authorizeSession() || !current || current.status !== expected.expectedStatus || current.reviewEpoch !== expected.expectedReviewEpoch
          || current.latestSubmission?.id !== expected.expectedLatestSubmissionId
          || current.workspaceSessionId !== session.workspaceSessionId || current.principalId !== session.principalId
          || current.ownerContextId !== session.ownerContextId) {
          throw new WorkflowError("Direct audit status, owner or epoch changed before acceptance.", "stale_submission", 409);
        }
        const problem = directAuditRecordProblem({
          deps, session: current, summaryJson: input.summaryJson,
          source: { kind: input.snapshotKind, ref: input.snapshotRef },
          observedToolEvents: workSessions.getSuccessfulInspectionEvents?.(input.workSessionId)
            ?? workSessions.getAllToolEvents(input.workSessionId),
          authorizeOrigin: expected.authorizeOrigin, expectedSha256: expected.reportSha256,
          expectedCoverageSha256: expected.coverageSha256, expectedSummary: expected.summary,
        });
        if (problem) throw new WorkflowError(problem, "stale_submission", 409);
      }
      const admissionRoute = reviewRoutes?.getRouteBySession(input.workSessionId);
      const isReviewLoopRoute = Boolean(admissionRoute && admissionRoute.purpose !== "supervisor_transport");
      if (isReviewLoopRoute && admissionRoute && admissionRoute.status !== "disabled" && admissionRoute.admittedReviewRounds >= admissionRoute.maxReviewRounds) {
        throw new WorkflowError(
          `Review round limit reached (${admissionRoute.admittedReviewRounds}/${admissionRoute.maxReviewRounds}); extend the budget explicitly to submit again.`,
          "review_round_limit",
          409,
        );
      }
      if (isReviewLoopRoute && admissionRoute?.status === "paused") {
        throw new WorkflowError(
          `Review loop is paused for session ${input.workSessionId}; resume the loop or disable it before submitting.`,
          "conflict",
          409,
        );
      }
      // P0-1 #4 & Corrective Review C: A session admitted with a required WebUI
      // review target MUST have its exact authorized review_loop route active at
      // commit time (allowing benign round-budget edits while rejecting transport,
      // provider, or owner principal swaps).
      if (currentForAdmission.requiredReviewTarget === "webui") {
        if (!admissionRoute || !isReviewLoopRoute || admissionRoute.status !== "active") {
          throw new WorkflowError(
            `Required WebUI review route is not active for session ${input.workSessionId} (status=${admissionRoute?.status ?? "missing"}); refusing submission instead of downgrading to an inline card.`,
            "conflict",
            409,
          );
        }
        if (currentForAdmission.requiredRouteId && admissionRoute.id !== currentForAdmission.requiredRouteId) {
          throw new WorkflowError(
            `Active review route ${admissionRoute.id} does not match required route ${currentForAdmission.requiredRouteId} for session ${input.workSessionId}.`,
            "conflict",
            409,
          );
        }
        if (currentForAdmission.requiredRouteTransport && admissionRoute.deliveryTransport !== currentForAdmission.requiredRouteTransport) {
          throw new WorkflowError(
            `Active review route transport "${admissionRoute.deliveryTransport}" drifted from required transport "${currentForAdmission.requiredRouteTransport}".`,
            "conflict",
            409,
          );
        }
        if (currentForAdmission.requiredRouteProvider && admissionRoute.webuiProvider !== currentForAdmission.requiredRouteProvider) {
          throw new WorkflowError(
            `Active review route provider "${admissionRoute.webuiProvider ?? "none"}" drifted from required provider "${currentForAdmission.requiredRouteProvider}".`,
            "conflict",
            409,
          );
        }
        if (currentForAdmission.requiredRouteOwnerPrincipalId && admissionRoute.ownerPrincipalId !== currentForAdmission.requiredRouteOwnerPrincipalId) {
          throw new WorkflowError(
            `Active review route owner principal drifted from required owner "${currentForAdmission.requiredRouteOwnerPrincipalId}".`,
            "conflict",
            409,
          );
        }
      }

      // Corrective Review A: Block automatic submission/rerouting while unresolved
      // pre-v165 duplicate-continuation migration conflicts exist for this session.
      const originStore = createMcpOriginStore(db);
      const originInbox = createOriginReturnInboxStore(db);
      if (originInbox.hasUnresolvedMigrationConflict(input.workSessionId)) {
        throw new WorkflowError(
          `Work session ${input.workSessionId} has unresolved duplicate-continuation migration conflicts; owner reconciliation is required before submitting.`,
          "conflict",
          409,
        );
      }
      let verifiedOriginForTx: import("../mcp-origin/types.js").McpClientOrigin | undefined;
      if (input.invocationOrigin === "client" && currentForAdmission.activeOriginId) {
        if (!input.originBinding) {
          throw new WorkflowError(
            `Work session ${input.workSessionId} is bound to MCP origin ${currentForAdmission.activeOriginId}; exact verified origin binding is required.`,
            "conflict",
            403,
          );
        }
        if (input.originBinding.originId !== currentForAdmission.activeOriginId) {
          const presentedOrigin = originStore.getOrigin(input.originBinding.originId);
          if (presentedOrigin?.status === "transferred") {
            throw new WorkflowError(
              `Origin ${input.originBinding.originId} has been transferred and cannot submit for work session ${input.workSessionId}.`,
              "conflict",
              403,
            );
          }
          throw new WorkflowError(
            `Origin ${input.originBinding.originId} does not match active origin ${currentForAdmission.activeOriginId} for work session ${input.workSessionId}.`,
            "conflict",
            403,
          );
        }
        const liveOrigin = originStore.getOrigin(currentForAdmission.activeOriginId);
        if (!liveOrigin || liveOrigin.status !== "active") {
          throw new WorkflowError(
            `Origin ${currentForAdmission.activeOriginId} is ${liveOrigin?.status ?? "missing"} and cannot submit.`,
            "conflict",
            403,
          );
        }
        if (
          liveOrigin.bindingGeneration !== input.originBinding.originGeneration
          || (currentForAdmission.activeOriginGeneration !== undefined && liveOrigin.bindingGeneration !== currentForAdmission.activeOriginGeneration)
        ) {
          throw new WorkflowError(
            `Origin ${liveOrigin.id} generation ${input.originBinding.originGeneration} is stale (active generation is ${liveOrigin.bindingGeneration}).`,
            "conflict",
            409,
          );
        }
        verifiedOriginForTx = liveOrigin;
      }

      const correlatedRun = agentRegistry.getRunByWorkSessionId(input.workSessionId);
      const latestAttempt = correlatedRun
        ? agentRegistry.getLatestDispatchAttemptForRun?.(correlatedRun.runId)
        : undefined;
      let producerAttempt: typeof latestAttempt | undefined;
      if (input.invocationOrigin === "worker" && latestAttempt) {
        if (!input.producer?.runId || !correlatedRun || correlatedRun.runId !== input.producer.runId) {
          throw new WorkflowError(
            `Worker submission requires a valid bound runId matching work session ${input.workSessionId}.`,
            "conflict",
            409,
          );
        }
        if (input.producer.attemptNumber === undefined || !input.producer.agentId) {
          throw new WorkflowError(
            `Worker submission requires attempt-bound credentials (attemptNumber + agentId) for run ${correlatedRun.runId}.`,
            "conflict",
            409,
          );
        }
        if (latestAttempt.attemptNumber !== input.producer.attemptNumber) {
          throw new WorkflowError(
            `Superseded worker attempt #${input.producer.attemptNumber} cannot submit for review (current attempt is #${latestAttempt.attemptNumber}).`,
            "conflict",
            409,
          );
        }
        if (latestAttempt.agentId && latestAttempt.agentId !== input.producer.agentId) {
          throw new WorkflowError(
            `Mismatched worker agent ${input.producer.agentId} cannot submit for review (current attempt belongs to ${latestAttempt.agentId}).`,
            "conflict",
            409,
          );
        }
        if (input.producer.dispatchIdempotencyKey && latestAttempt.dispatchIdempotencyKey !== input.producer.dispatchIdempotencyKey) {
          throw new WorkflowError(
            `Superseded dispatch attempt ${input.producer.dispatchIdempotencyKey} cannot submit for review.`,
            "conflict",
            409,
          );
        }
        producerAttempt = latestAttempt;
      } else if (input.producer) {
        if (!correlatedRun || correlatedRun.runId !== input.producer.runId) {
          throw new WorkflowError(
            `Stale or mismatched worker run ${input.producer.runId} cannot submit for work session ${input.workSessionId}.`,
            "conflict",
            409,
          );
        }
        if (latestAttempt) {
          if (input.producer.attemptNumber !== undefined && latestAttempt.attemptNumber !== input.producer.attemptNumber) {
            throw new WorkflowError(
              `Superseded worker attempt #${input.producer.attemptNumber} cannot submit for review (current attempt is #${latestAttempt.attemptNumber}).`,
              "conflict",
              409,
            );
          }
          if (input.producer.agentId && latestAttempt.agentId && latestAttempt.agentId !== input.producer.agentId) {
            throw new WorkflowError(
              `Mismatched worker agent ${input.producer.agentId} cannot submit for review (current attempt belongs to ${latestAttempt.agentId}).`,
              "conflict",
              409,
            );
          }
          if (input.producer.dispatchIdempotencyKey && latestAttempt.dispatchIdempotencyKey !== input.producer.dispatchIdempotencyKey) {
            throw new WorkflowError(
              `Superseded dispatch attempt ${input.producer.dispatchIdempotencyKey} cannot submit for review.`,
              "conflict",
              409,
            );
          }
          producerAttempt = latestAttempt;
        }
      } else if (input.invocationOrigin === "client") {
        if (correlatedRun) {
          throw new WorkflowError(
            `Work session ${input.workSessionId} is bound to managed worker run ${correlatedRun.runId}; review submission requires an authenticated worker credential bound to the active attempt.`,
            "conflict",
            403,
          );
        }
        producerAttempt = undefined;
      } else {
        producerAttempt = latestAttempt;
      }

      if (input.invocationOrigin === "worker" && correlatedRun && !latestAttempt) {
        if (!input.producer?.runId || correlatedRun.runId !== input.producer.runId) {
          throw new WorkflowError(
            `Worker submission requires a valid bound runId matching work session ${input.workSessionId}.`,
            "conflict",
            409,
          );
        }
      }

      const verifiedProducerIdentity = producerAttempt ? verifyExecutionIdentity(producerAttempt) : undefined;
      if (
        (input.invocationOrigin === "worker" || input.invocationOrigin === "review_barrier")
        && producerAttempt
        && verifiedProducerIdentity
        && !verifiedProducerIdentity.ok
        && verifiedProducerIdentity.reason !== "missing"
      ) {
        throw new WorkflowError(
          `Execution identity integrity check failed (${verifiedProducerIdentity.reason}) for dispatch attempt ${producerAttempt.dispatchIdempotencyKey}; refusing submission.`,
          "conflict",
          409,
        );
      }
      if (
        input.producer?.executionIdentitySha256
        && verifiedProducerIdentity?.ok
        && verifiedProducerIdentity.identitySha256 !== input.producer.executionIdentitySha256
      ) {
        throw new WorkflowError(
          `Execution identity mismatch for dispatch attempt ${producerAttempt?.dispatchIdempotencyKey ?? "unknown"}; refusing submission.`,
          "conflict",
          409,
        );
      }

      // Enforce durable work-session worker execution binding across review rounds.
      const existingSessionBinding = workSessions.getExecutionBinding?.(input.workSessionId);
      if (input.clientWorkerIdentity && (correlatedRun || producerAttempt)) {
        throw new WorkflowError(
          `Managed worker submissions cannot override adapter-attested execution identity.`,
          "conflict",
          409,
        );
      }
      if (existingSessionBinding && verifiedProducerIdentity?.ok) {
        const cmp = compareWorkerExecutionAffinity(
          bindingToRequiredAffinity(existingSessionBinding),
          verifiedProducerIdentity.identity,
        );
        if (!cmp.ok) {
          throw new WorkflowError(
            `Worker execution identity drifted from session binding (${cmp.reason}); refusing submission.`,
            "conflict",
            409,
          );
        }
      }
      if (input.invocationOrigin === "client" && !correlatedRun && input.clientWorkerIdentity) {
        const declaredIdentity = {
          agentId: input.clientWorkerIdentity.agentId?.trim() || `client:${input.clientWorkerIdentity.harness.trim()}`,
          adapter: input.clientWorkerIdentity.harness.trim(),
          adapterGeneration: "client_declared",
          provider: input.clientWorkerIdentity.provider?.trim() || "client_declared",
          model: input.clientWorkerIdentity.model.trim(),
        };
        if (existingSessionBinding) {
          const cmp = compareWorkerExecutionAffinity(
            bindingToRequiredAffinity(existingSessionBinding),
            declaredIdentity,
          );
          if (!cmp.ok) {
            throw new WorkflowError(
              `Client worker execution identity drifted from session binding (${cmp.reason}); refusing submission.`,
              "conflict",
              409,
            );
          }
        } else {
          workSessions.bindInitialExecutionAffinity?.({
            workSessionId: input.workSessionId,
            identity: declaredIdentity,
            sourceRunId: `client:${input.workSessionId}`,
            sourceAttemptNumber: 1,
            sourceDispatchIdempotencyKey: `client:${input.workSessionId}:initial`,
          });
        }
      }

      const shouldBindProducer = input.invocationOrigin !== "client" && Boolean(input.producer || producerAttempt);
      const effectiveProducerRunId = shouldBindProducer
        ? (input.producer?.runId ?? correlatedRun?.runId)
        : undefined;
      const effectiveProducerAttemptNumber = shouldBindProducer
        ? (producerAttempt?.attemptNumber ?? input.producer?.attemptNumber ?? correlatedRun?.attemptNumber)
        : undefined;
      const effectiveProducerDispatchKey = shouldBindProducer
        ? (producerAttempt?.dispatchIdempotencyKey ?? input.producer?.dispatchIdempotencyKey)
        : undefined;

      // Persist explicit submission origin and report digest metadata alongside
      // producer attribution so direct vs delegated submissions are unambiguous.
      let effectiveSummaryJson = input.summaryJson;
      let boundReportSha256: string | undefined;
      if (input.implementationReport) {
        boundReportSha256 = createHash("sha256")
          .update(JSON.stringify(input.implementationReport))
          .digest("hex");
      }
      if (effectiveSummaryJson || input.implementationReport || verifiedOriginForTx) {
        try {
          const parsedSummary = effectiveSummaryJson
            ? JSON.parse(effectiveSummaryJson) as Record<string, unknown>
            : {};
          if (parsedSummary && typeof parsedSummary === "object" && !Array.isArray(parsedSummary)) {
            if (!parsedSummary.submissionOrigin) {
              parsedSummary.submissionOrigin = shouldBindProducer ? "delegated" : "direct";
            }
            if (shouldBindProducer && effectiveProducerRunId && !parsedSummary.producerRunId) {
              parsedSummary.producerRunId = effectiveProducerRunId;
            }
            if (shouldBindProducer && effectiveProducerAttemptNumber !== undefined && parsedSummary.producerAttemptNumber === undefined) {
              parsedSummary.producerAttemptNumber = effectiveProducerAttemptNumber;
            }
            if (input.snapshotKind && !parsedSummary.snapshotKind) {
              parsedSummary.snapshotKind = input.snapshotKind;
            }
            if (input.snapshotRef && !parsedSummary.snapshotRef) {
              parsedSummary.snapshotRef = input.snapshotRef;
            }
            if (verifiedOriginForTx) {
              parsedSummary.authorOriginId = verifiedOriginForTx.id;
              parsedSummary.authorOriginGeneration = verifiedOriginForTx.bindingGeneration;
              parsedSummary.authorLabel = formatSafeAuthorLabel(verifiedOriginForTx);
              parsedSummary.identityAssurance = verifiedOriginForTx.identityAssurance;
            }
            if (input.implementationReport) {
              parsedSummary.implementationReport = input.implementationReport;
              parsedSummary.reportSha256 = boundReportSha256;
            }
            effectiveSummaryJson = JSON.stringify(parsedSummary);
          }
        } catch { /* leave non-JSON summaryJson intact */ }
      }

      const txSession = workSessions.get(input.workSessionId) ?? session;
      const latestFeedback = workSessions.getLatestFeedback?.(input.workSessionId);
      const sessionContinuations = continuationManager?.listForSession?.(input.workSessionId) ?? [];
      const outstandingContinuation = latestFeedback?.verdict === "changes_requested"
        ? sessionContinuations.find((c) =>
            c.reviewId === latestFeedback.id
            && c.status !== "completed"
            && c.status !== "superseded",
          )
        : undefined;

      // O25-003, O26-010 & P0-4: Derive continuation consumption obligation from
      // authoritative work-session state and applicable changes_requested feedback
      // INDEPENDENTLY of whether the continuation row exists. Applies to BOTH
      // managed worker origins AND reviewed MCP client origins / kontrol_enforced
      // sessions so no reviewed revision can bypass its outstanding obligation.
      const isManagedOrigin =
        input.invocationOrigin === "worker"
        || input.invocationOrigin === "review_barrier"
        || (input.invocationOrigin !== "client" && Boolean(correlatedRun || producerAttempt));
      const isReviewedClientOrigin =
        input.invocationOrigin === "client"
        && (Boolean(verifiedOriginForTx) || txSession.workflowMode === "kontrol_enforced");
      // Corrective Review E: Never treat a bare `completed` flag without a linked
      // `resultingSubmissionId` as proof that an actionable correction was satisfied,
      // and NEVER skip the obligation merely because `continuationManager` is absent.
      const feedbackAlreadyCompleted = Boolean(
        latestFeedback?.verdict === "changes_requested"
        && sessionContinuations.some((c) => c.reviewId === latestFeedback.id && c.status === "completed" && Boolean(c.resultingSubmissionId)),
      );
      const hasActiveChangesRequestedFeedback = Boolean(
        latestFeedback?.verdict === "changes_requested"
        && (!latestFeedback.consumedAt || txSession.status === "changes_requested" || txSession.status === "resuming")
        && !feedbackAlreadyCompleted,
      );
      const continuationObligationRequired = Boolean(
        (isManagedOrigin || isReviewedClientOrigin)
        && hasActiveChangesRequestedFeedback,
      );

      if (continuationObligationRequired && !continuationManager) {
        throw new WorkflowError(
          `Resubmission for feedback "${latestFeedback!.id}" requires continuation verification, but the continuation manager is unavailable; refusing submission.`,
          "conflict",
          409,
        );
      }

      // O26-010: Missing required continuation record -> explicit reconciliation/conflict error.
      if (continuationObligationRequired && !outstandingContinuation) {
        throw new WorkflowError(
          `Resubmission for feedback "${latestFeedback!.id}" requires an active continuation record, but none exists; reconciliation required.`,
          "conflict",
          409,
        );
      }

      // P0-4: For reviewed MCP client origins with an active inbox delivery,
      // require exact continuationId + active claimGeneration (verified inside this tx).
      if (isReviewedClientOrigin && continuationObligationRequired && verifiedOriginForTx) {
        if (!input.continuationBinding) {
          throw new WorkflowError(
            `Reviewed client revision requires explicit continuationId matching active changes_requested feedback "${latestFeedback!.id}".`,
            "conflict",
            409,
          );
        }
        if (input.originBinding?.claimGeneration === undefined || input.originBinding.claimGeneration < 1) {
          throw new WorkflowError(
            `Reviewed client revision requires an active claimed delivery (claimGeneration); call claim_review_work before submitting a revision.`,
            "conflict",
            409,
          );
        }
      }

      // O24-001, O24-002 & O25-003: Validate continuation binding BEFORE persisting
      // the submission so any missing required binding, authority, status,
      // feedback-round, or claim-owner mismatch fails closed inside the transaction.
      let continuationBinding = input.continuationBinding;
      if (continuationObligationRequired && !continuationBinding) {
        // Native review-barrier submissions carry authenticated run/attempt
        // authority from the server-side ACP turn-completion handler; bind the
        // exact dispatched/pending continuation for this run atomically.
        const canDeriveBarrierBinding = Boolean(
          input.invocationOrigin === "review_barrier"
          && outstandingContinuation
          && correlatedRun
          && producerAttempt
          && (
            (outstandingContinuation.status === "dispatched" && (!outstandingContinuation.target || outstandingContinuation.target === correlatedRun.runId))
            || outstandingContinuation.status === "pending"
          ),
        );
        if (canDeriveBarrierBinding && outstandingContinuation) {
          continuationBinding = {
            continuationId: outstandingContinuation.id,
            feedbackId: outstandingContinuation.reviewId,
            workSessionId: input.workSessionId,
            producerRunId: effectiveProducerRunId,
            producerAttemptNumber: effectiveProducerAttemptNumber,
            producerDispatchIdempotencyKey: effectiveProducerDispatchKey,
            expectedClaimOwner: effectiveProducerRunId
              ? `review_barrier:${effectiveProducerRunId}:${effectiveProducerAttemptNumber ?? 1}`
              : undefined,
            expectedStatus: [outstandingContinuation.status as "pending" | "dispatched"],
          };
        } else {
          throw new WorkflowError(
            "Managed resubmission requires an exact continuation binding.",
            "conflict",
            409,
          );
        }
      }
      if (
        continuationObligationRequired
        && continuationBinding
        && outstandingContinuation
        && continuationBinding.continuationId !== outstandingContinuation.id
      ) {
        throw new WorkflowError(
          `Continuation binding "${continuationBinding.continuationId}" does not match required outstanding continuation "${outstandingContinuation.id}".`,
          "conflict",
          409,
        );
      }

      let resolvedContinuationExpectedStatuses: readonly ("pending" | "claimed" | "dispatched")[] | undefined;
      if (continuationBinding) {
        if (continuationBinding.workSessionId !== input.workSessionId) {
          throw new WorkflowError(
            `Continuation binding workSessionId "${continuationBinding.workSessionId}" does not match submission session "${input.workSessionId}".`,
            "conflict",
            409,
          );
        }
        if (producerAttempt) {
          if (continuationBinding.producerRunId && continuationBinding.producerRunId !== producerAttempt.runId) {
            throw new WorkflowError(
              `Continuation binding producerRunId "${continuationBinding.producerRunId}" does not match authenticated run "${producerAttempt.runId}".`,
              "conflict",
              409,
            );
          }
          if (
            continuationBinding.producerAttemptNumber !== undefined
            && continuationBinding.producerAttemptNumber !== producerAttempt.attemptNumber
          ) {
            throw new WorkflowError(
              `Continuation binding producerAttemptNumber #${continuationBinding.producerAttemptNumber} does not match authenticated attempt #${producerAttempt.attemptNumber}.`,
              "conflict",
              409,
            );
          }
          if (
            continuationBinding.producerDispatchIdempotencyKey
            && continuationBinding.producerDispatchIdempotencyKey !== producerAttempt.dispatchIdempotencyKey
          ) {
            throw new WorkflowError(
              `Continuation binding dispatch key "${continuationBinding.producerDispatchIdempotencyKey}" does not match authenticated attempt "${producerAttempt.dispatchIdempotencyKey}".`,
              "conflict",
              409,
            );
          }
        }
        const boundContinuation = continuationManager.get(continuationBinding.continuationId);
        if (!boundContinuation || boundContinuation.sessionId !== input.workSessionId) {
          throw new WorkflowError(
            `Continuation "${continuationBinding.continuationId}" not found for work session "${input.workSessionId}".`,
            "conflict",
            409,
          );
        }
        if (boundContinuation.reviewId !== continuationBinding.feedbackId) {
          throw new WorkflowError(
            `Continuation "${boundContinuation.id}" belongs to feedback "${boundContinuation.reviewId}", not "${continuationBinding.feedbackId}".`,
            "conflict",
            409,
          );
        }
        if (
          continuationBinding.reviewEpoch !== undefined
          && boundContinuation.reviewEpoch !== continuationBinding.reviewEpoch
        ) {
          throw new WorkflowError(
            `Continuation "${boundContinuation.id}" belongs to review epoch ${boundContinuation.reviewEpoch}, not ${continuationBinding.reviewEpoch}.`,
            "conflict",
            409,
          );
        }
        if (latestFeedback && latestFeedback.verdict === "changes_requested" && boundContinuation.reviewId !== latestFeedback.id) {
          throw new WorkflowError(
            `Continuation "${boundContinuation.id}" references stale feedback "${boundContinuation.reviewId}"; latest changes_requested feedback is "${latestFeedback.id}".`,
            "conflict",
            409,
          );
        }
        input.onTransactionStage?.("after_continuation_select");
        if (boundContinuation.status === "superseded") {
          throw new WorkflowError(
            `Continuation "${boundContinuation.id}" has been superseded and cannot be consumed.`,
            "conflict",
            409,
          );
        }
        if (boundContinuation.status === "reconciliation_required") {
          throw new WorkflowError(
            `Continuation "${boundContinuation.id}" requires reconciliation and cannot be consumed directly.`,
            "conflict",
            409,
          );
        }
        if (boundContinuation.status === "completed") {
          throw new WorkflowError(
            `Continuation "${boundContinuation.id}" is already completed for submission "${boundContinuation.resultingSubmissionId ?? "(unknown)"}".`,
            "conflict",
            409,
          );
        }
        const expectedStatuses = continuationBinding.expectedStatus
          ? (Array.isArray(continuationBinding.expectedStatus)
              ? continuationBinding.expectedStatus
              : [continuationBinding.expectedStatus])
          : [boundContinuation.status];
        if (!expectedStatuses.includes(boundContinuation.status)) {
          throw new WorkflowError(
            `Continuation "${boundContinuation.id}" is in status "${boundContinuation.status}", expected ${expectedStatuses.join("|")}.`,
            "conflict",
            409,
          );
        }
        if (boundContinuation.status === "claimed") {
          if (!continuationBinding.expectedClaimOwner || boundContinuation.claimOwner !== continuationBinding.expectedClaimOwner) {
            throw new WorkflowError(
              `Continuation "${boundContinuation.id}" is owned by "${boundContinuation.claimOwner ?? "(none)"}", not "${continuationBinding.expectedClaimOwner ?? "(none)"}".`,
              "conflict",
              409,
            );
          }
        } else if (boundContinuation.status === "dispatched") {
          const boundRunId = effectiveProducerRunId ?? continuationBinding.producerRunId;
          if (boundContinuation.target && boundRunId && boundContinuation.target !== boundRunId) {
            throw new WorkflowError(
              `Continuation "${boundContinuation.id}" was dispatched to run "${boundContinuation.target}", not "${boundRunId}".`,
              "conflict",
              409,
            );
          }
        }
        resolvedContinuationExpectedStatuses = expectedStatuses as readonly ("pending" | "claimed" | "dispatched")[];
        input.onTransactionStage?.("after_continuation_claim");
      }

      const submission = workSessions.submitForReview({
        workSessionId: input.workSessionId,
        diff: input.diff,
        message: input.message,
        summaryJson: effectiveSummaryJson,
        files: input.changedFiles,
        diffSha256: input.diffSha256,
        snapshotKind: input.snapshotKind,
        snapshotRef: input.snapshotRef,
        snapshotCommit: input.snapshotCommit,
        coverage,
        ...(shouldBindProducer ? {
          producerRunId: effectiveProducerRunId,
          producerAttemptNumber: effectiveProducerAttemptNumber,
          producerDispatchIdempotencyKey: effectiveProducerDispatchKey,
          producerAgentId: producerAttempt?.agentId ?? input.producer?.agentId ?? correlatedRun?.agentId,
          producerExecutionIdentitySha256: verifiedProducerIdentity?.ok ? verifiedProducerIdentity.identitySha256 : undefined,
        } : {}),
      });
      input.onTransactionStage?.("after_submission_insert");
      let recordedOriginLink: import("../mcp-origin/types.js").SubmissionOriginLink | undefined;
      if (verifiedOriginForTx) {
        recordedOriginLink = originStore.recordSubmissionOriginLink({
          submissionId: submission.id,
          workSessionId: input.workSessionId,
          origin: verifiedOriginForTx,
          reviewEpoch: submission.reviewEpoch,
          snapshotKind: submission.snapshotKind ?? input.snapshotKind,
          snapshotRef: submission.snapshotRef ?? input.snapshotRef ?? input.snapshotCommit,
          diffSha256: submission.diffSha256,
          reportSha256: boundReportSha256,
        });
      }
      if (input.directAuditReport) {
        if (session.submittedBy !== "direct-audit" || session.taskKind !== "audit") {
          throw new WorkflowError("Report acceptance requires an exact direct-audit session.", "conflict", 409);
        }
        const { summary, reportSha256, coverageSha256 } = input.directAuditReport;
        if (!/^[\da-f]{64}$/.test(reportSha256)) throw new WorkflowError("Invalid direct audit digest.", "bad_request", 400);
        publishQueue.push(eventStore.appendEvent({
          id: directAuditReportEventId(submission.id, reportSha256),
          type: "audit.direct_report.recorded",
          sessionId: input.workSessionId,
          payload: { summary, reportVersion: 2, reportSha256, coverageSha256, accepted: true, submissionId: submission.id,
            reviewEpoch: submission.reviewEpoch, snapshotKind: submission.snapshotKind, snapshotRef: submission.snapshotRef },
        }, { publish: false }));
      }

      let consumedContinuationId: string | undefined;
      if (continuationBinding) {
        const completed = continuationManager.completeConsumedContinuation({
          continuationId: continuationBinding.continuationId,
          expectedStatus: resolvedContinuationExpectedStatuses ?? ["pending", "claimed", "dispatched"],
          expectedClaimOwner: continuationBinding.expectedClaimOwner,
          expectedFeedbackId: continuationBinding.feedbackId,
          expectedSessionId: input.workSessionId,
          producerRunId: effectiveProducerRunId ?? continuationBinding.producerRunId,
          producerAttemptNumber: effectiveProducerAttemptNumber ?? continuationBinding.producerAttemptNumber,
          producerDispatchIdempotencyKey: effectiveProducerDispatchKey ?? continuationBinding.producerDispatchIdempotencyKey,
          resultingSubmissionId: submission.id,
          claimOwnerIfPending: continuationBinding.expectedClaimOwner,
          claimedAtIfPending: submission.createdAt,
          consumedAt: submission.createdAt,
        });
        if (!completed.ok) {
          throw new WorkflowError(completed.reason, "conflict", 409);
        }
        consumedContinuationId = completed.continuation.id;
        // P0-4: Atomically settle the per-origin return inbox item in the same
        // transaction as the submission & continuation completion.
        if (verifiedOriginForTx && input.originBinding?.claimGeneration !== undefined) {
          const settledDelivery = originInbox.resolveForSubmission({
            continuationId: continuationBinding.continuationId,
            originId: verifiedOriginForTx.id,
            originGeneration: verifiedOriginForTx.bindingGeneration,
            claimGeneration: input.originBinding.claimGeneration,
            resultingSubmissionId: submission.id,
          });
          if (!settledDelivery.ok) {
            throw new WorkflowError(settledDelivery.message, "conflict", 409);
          }
        }
        workSessions.markFeedbackConsumed(input.workSessionId, continuationBinding.feedbackId);
        input.onTransactionStage?.("after_feedback_consumed");
        const nowIso = new Date().toISOString();
        db.sqlite.prepare(`
          update dispatch_outbox
             set status = 'completed',
                 completed_at = ?,
                 claimed_by = null,
                 claim_token = null,
                 claim_expires_at = null
           where event_type = 'continuation.ready'
             and aggregate_id = ?
             and status in ('pending', 'claimed', 'failed')
        `).run(nowIso, continuationBinding.continuationId);
        input.onTransactionStage?.("after_outbox_resolved");
      }

      if (correlatedRun) {
        agentRegistry.updateRun(correlatedRun.runId, { status: "awaiting_review" });
      }

      appendWorkflowEvent({
        type: "review.submitted",
        sessionId: input.workSessionId,
        payload: {
          submissionId: submission.id,
          submissionNumber: submission.submissionNumber,
          runId: correlatedRun?.runId,
          files: input.files ?? 0,
          additions: input.additions ?? 0,
          removals: input.removals ?? 0,
          uncoveredPaths: coverage.uncoveredPaths,
        },
      });

      let handoff: ReviewHandoff | undefined;
      if (reviewRoutes) {
        const route = reviewRoutes.getRouteBySession(input.workSessionId);
        if (route?.status === "active" && route.purpose !== "supervisor_transport") {
          handoff = reviewRoutes.createHandoff({
            routeId: route.id,
            workSessionId: input.workSessionId,
            submissionId: submission.id,
            reviewEpoch: submission.reviewEpoch,
            snapshotKind: submission.snapshotKind ?? input.snapshotKind ?? "git",
            snapshotRef: submission.snapshotRef ?? input.snapshotRef ?? input.snapshotCommit ?? "",
            diffSha256: submission.diffSha256,
            roundNumber: route.admittedReviewRounds + 1,
          });
          const liveSession = workSessions.get(input.workSessionId);
          const run = agentRegistry.getRunByWorkSessionId(input.workSessionId);
          let missionPacket: unknown;
          try { missionPacket = missionLedger?.getPacket(input.workSessionId); } catch { /* ordinary sessions have no mission packet */ }
          const priorFeedback = db.sqlite.prepare(`
            select submission_id as submissionId, verdict, comments,
                   required_actions_json as requiredActionsJson, created_at as createdAt
              from work_session_feedback
             where work_session_id = ? and submission_id != ?
             order by created_at desc limit 10
          `).all(input.workSessionId, submission.id).map((row: any) => ({
            submissionId: row.submissionId,
            verdict: row.verdict,
            comments: row.comments ?? undefined,
            requiredActions: (() => { try { return JSON.parse(row.requiredActionsJson ?? "[]") as string[]; } catch { return []; } })(),
            createdAt: row.createdAt,
          })).reverse();
          const resolvedWorkerExecution: WorkerExecutionIdentity | undefined = (() => {
            const fromRun = resolveWorkerExecutionIdentity(agentRegistry, run, producerAttempt);
            if (fromRun) return fromRun;
            const binding = workSessions.getExecutionBinding?.(input.workSessionId);
            if (!binding) return undefined;
            return {
              agentId: binding.agentId,
              agentName: binding.adapter,
              adapter: binding.adapter,
              adapterGeneration: binding.adapterGeneration,
              provider: binding.provider,
              model: binding.model,
              runId: binding.sourceRunId,
              attemptNumber: binding.sourceAttemptNumber,
              dispatchIdempotencyKey: binding.sourceDispatchIdempotencyKey,
              executionIdentitySha256: binding.affinitySha256,
              executionIdentitySource: "client_declared",
              identitySource: "client_declared",
            };
          })();
          const reviewPacket = createReviewPacket({
            session: liveSession,
            submission,
            roundNumber: handoff.roundNumber,
            objective: run?.inputPreview,
            mission: missionPacket,
            priorFeedback,
            workerExecution: resolvedWorkerExecution,
          });
          const effectiveTransport: ReviewerTransport = route.reviewerTransport ?? route.deliveryTransport;
          const payloadJson = JSON.stringify(reviewPacket);
          const packetSha256 = createHash("sha256").update(payloadJson).digest("hex");
          // K-WAKE-R2-002: Persist the canonical immutable review packet for EVERY
          // active handoff (including scheduled_pull, mcp_events, https_webhook,
          // email_relay, and manual routes) in the same SQLite transaction.
          reviewRoutes.setReviewPacket({
            handoffId: handoff.id,
            payloadJson,
            payloadSha256: packetSha256,
          });
          const currentRoute = reviewRoutes.getRouteBySession(input.workSessionId);
          const message = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, handoff.id)).get();
          const thread = message && db.db.select().from(reviewThreads).where(eq(reviewThreads.id, message.threadId)).get();
          const dispatchPolicy = currentRoute
            ? browserDispatchPolicy(currentRoute, thread)
            : undefined;
          const broker = createReviewerInvocationBroker({
            invocations: new ReviewerInvocationStore(db),
            dispatchOutbox,
          });
          const browserTurnPayload = currentRoute?.deliveryTransport === "native_cdp"
            && thread?.status === "active"
            && dispatchPolicy
            && message?.status === "queued"
            ? {
                messageId: message.id,
                threadId: thread.id,
                profileId: currentRoute.browserProfileId,
                provider: currentRoute.webuiProvider?.trim().toLowerCase() || "chatgpt",
                routeEpoch: currentRoute.routeEpoch,
                revision: message.revision,
                conversationPolicy: dispatchPolicy.kind,
              }
            : undefined;
          if (currentRoute && (effectiveTransport !== "manual" || currentRoute.enrollmentId)) {
            // K-WAKE-R7-006, R8-007, R8-009, R9-009 & R10-009: Build and persist typed
            // immutable inspection manifest under the canonical server egress policy AND
            // active mission verification criteria at submission admission. Fail closed
            // if mission criteria cannot be queried (never silently drop requirements)!
            let verificationCriteria: Array<{ criterionId: string; missionId: string; requiredVerificationType: string }> = [];
            try {
              const critRows = db.sqlite.prepare(`
                select c.id as criterionId,
                       c.mission_id as missionId,
                       c.verification_type as verificationType
                  from mission_acceptance_criteria c
                  inner join mission_contracts m on m.id = c.mission_id
                 where m.work_session_id = ?
                   and c.priority = 'required'
                   and c.verification_type != 'manual_review'
                 order by c.id asc
              `).all(input.workSessionId) as Array<{
                criterionId?: string;
                missionId?: string;
                verificationType?: string;
              }>;
              verificationCriteria = critRows
                .filter((r) => Boolean(r.criterionId && r.missionId))
                .map((r) => ({
                  criterionId: String(r.criterionId),
                  missionId: String(r.missionId),
                  requiredVerificationType: String(r.verificationType ?? "test"),
                }));
            } catch (error) {
              throw new WorkflowError(
                `Unable to resolve mission verification requirements for inspection manifest: ${error instanceof Error ? error.message : String(error)}`,
                "server_error",
                500,
              );
            }
            const { manifest: inspManifest, manifestSha256: inspManifestSha256 } = buildReviewInspectionManifest({
              submissionId: submission.id,
              reviewEpoch: submission.reviewEpoch,
              snapshotKind: submission.snapshotKind ?? input.snapshotKind ?? "git",
              snapshotRef: submission.snapshotRef ?? submission.snapshotCommit ?? "",
              diffSha256: submission.diffSha256 ?? "",
              packetSha256: packetSha256 ?? "",
              changedFiles: submission.files ?? [],
              uncoveredPaths: submission.coverage?.uncoveredPaths ?? [],
              extraProtectedPaths: deps.extraProtectedPaths,
              verificationCriteria,
            });
            broker.enqueue({
              routeId: currentRoute.id,
              routeEpoch: currentRoute.routeEpoch,
              handoffId: handoff.id,
              workSessionId: input.workSessionId,
              workspaceSessionId: liveSession?.workspaceSessionId ?? session.workspaceSessionId,
              submissionId: submission.id,
              reviewEpoch: submission.reviewEpoch,
              packetSha256,
              inspectionManifestJson: JSON.stringify(inspManifest),
              inspectionManifestSha256: inspManifestSha256,
              requiresImmutableInspectionManifest: true,
              protocol: "kontrol.review-browser-prompt.v1",
              purpose: "review_loop",
              enrollmentId: currentRoute.enrollmentId,
              invocationMode: currentRoute.invocationMode ?? deriveInvocationMode(effectiveTransport),
              transport: effectiveTransport,
              contextPolicy: currentRoute.contextPolicy ?? deriveContextPolicyFromRouteMode(currentRoute.mode),
              browserTurnPayload,
            });
          }
        }
      }
      if (currentForAdmission.requiredReviewTarget === "webui" && !handoff) {
        throw new WorkflowError(
          `Required WebUI submission for session ${input.workSessionId} failed to commit an active review handoff; rolling back submission.`,
          "conflict",
          409,
        );
      }
      if (handoff) {
        appendWorkflowEvent({
          type: "review.handoff.created",
          sessionId: input.workSessionId,
          payload: {
            handoffId: handoff.id,
            submissionId: handoff.submissionId,
            reviewEpoch: handoff.reviewEpoch,
            roundNumber: handoff.roundNumber,
            status: handoff.status,
            routeId: handoff.routeId,
            routeEpoch: handoff.routeEpoch,
          },
        });
      }
      const deliveryState: SubmitForReviewResult["deliveryState"] = !handoff
        ? "awaiting_review"
        : handoff.status === "claimed"
          ? "claimed"
          : handoff.status === "ready" || handoff.status === "under_review"
            ? "delivered"
            : handoff.status === "blocked"
              ? "blocked"
              : "queued";
      return {
        submission,
        runId: correlatedRun?.runId,
        handoff,
        deliveryState,
        consumedContinuationId,
        recordedOriginLink,
        boundReportSha256,
      };
    })();
    eventStore.publishEvents(publishQueue);

    return {
      submissionId: result.submission.id,
      submissionNumber: result.submission.submissionNumber,
      diffSha256: result.submission.diffSha256,
      reviewEpoch: result.submission.reviewEpoch,
      status: "awaiting_review",
      deliveryState: result.deliveryState,
      runId: result.runId,
      coverageStatus: coverage.status,
      coverage,
      handoffId: result.handoff?.id,
      handoffStatus: result.handoff?.status,
      roundNumber: result.handoff?.roundNumber,
      ...(result.consumedContinuationId ? { consumedContinuationId: result.consumedContinuationId } : {}),
      ...(result.recordedOriginLink ? {
        authorOriginId: result.recordedOriginLink.originId,
        authorLabel: result.recordedOriginLink.authorLabel,
        identityAssurance: result.recordedOriginLink.identityAssurance,
      } : {}),
      ...(result.boundReportSha256 ? { reportSha256: result.boundReportSha256 } : {}),
    };
  };
}
