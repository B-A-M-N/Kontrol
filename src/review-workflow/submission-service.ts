/**
 * Atomic review submission service: validates session & producer attempt
 * identity, classifies checkpoint coverage, persists submission + review
 * handoff + review packet + browser-turn outbox event in one SQLite transaction.
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { CheckpointCoverage } from "../checkpoint-coverage.js";
import { reviewThreadMessages, reviewThreads } from "../db/schema.js";
import type { EventStoreEvent } from "../event-log.js";
import type { ReviewHandoff } from "../review-handoff/route-store.js";
import { browserDispatchPolicy } from "../review-thread/conversation-policy.js";
import { createReviewPacket } from "../review-thread/review-packet.js";
import { resolveWorkerExecutionIdentity, verifyExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { createReviewerInvocationBroker } from "../reviewer-invocation/broker.js";
import { buildReviewInspectionManifest } from "../reviewer-invocation/inspection-manifest.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import { deriveContextPolicyFromRouteMode, deriveInvocationMode, type ReviewerTransport } from "../reviewer-invocation/types.js";
import {
  SUBMITTABLE_STATUSES,
  TERMINAL_STATUSES,
  WorkflowError,
  type ReviewWorkflowDeps,
  type SubmitForReviewInput,
  type SubmitForReviewResult,
} from "./types.js";

export function createSubmissionService(deps: ReviewWorkflowDeps) {
  const {
    workSessions,
    eventStore,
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

    const publishQueue: EventStoreEvent[] = [];
    const appendWorkflowEvent = (event: Parameters<typeof eventStore.appendEvent>[0]) => {
      const appended = eventStore.appendEvent(event, { publish: false });
      publishQueue.push(appended);
      return appended;
    };

    const result = db.sqlite.transaction(() => {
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

      const shouldBindProducer = input.invocationOrigin !== "client" && Boolean(input.producer || producerAttempt);
      const submission = workSessions.submitForReview({
        workSessionId: input.workSessionId,
        diff: input.diff,
        message: input.message,
        summaryJson: input.summaryJson,
        files: input.changedFiles,
        diffSha256: input.diffSha256,
        snapshotKind: input.snapshotKind,
        snapshotRef: input.snapshotRef,
        snapshotCommit: input.snapshotCommit,
        coverage,
        ...(shouldBindProducer ? {
          producerRunId: input.producer?.runId ?? correlatedRun?.runId,
          producerAttemptNumber: producerAttempt?.attemptNumber ?? input.producer?.attemptNumber ?? correlatedRun?.attemptNumber,
          producerDispatchIdempotencyKey: producerAttempt?.dispatchIdempotencyKey ?? input.producer?.dispatchIdempotencyKey,
          producerAgentId: producerAttempt?.agentId ?? input.producer?.agentId ?? correlatedRun?.agentId,
          producerExecutionIdentitySha256: verifiedProducerIdentity?.ok ? verifiedProducerIdentity.identitySha256 : undefined,
        } : {}),
      });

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
          const reviewPacket = createReviewPacket({
            session: liveSession,
            submission,
            roundNumber: handoff.roundNumber,
            objective: run?.inputPreview,
            mission: missionPacket,
            priorFeedback,
            workerExecution: resolveWorkerExecutionIdentity(agentRegistry, run, producerAttempt),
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
      return { submission, runId: correlatedRun?.runId, handoff };
    })();
    eventStore.publishEvents(publishQueue);

    return {
      submissionId: result.submission.id,
      submissionNumber: result.submission.submissionNumber,
      diffSha256: result.submission.diffSha256,
      reviewEpoch: result.submission.reviewEpoch,
      status: "awaiting_review",
      runId: result.runId,
      coverageStatus: coverage.status,
      coverage,
      handoffId: result.handoff?.id,
      handoffStatus: result.handoff?.status,
      roundNumber: result.handoff?.roundNumber,
    };
  };
}
