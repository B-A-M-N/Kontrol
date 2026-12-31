import { resolveDirectAuditVerification } from "./direct-audit-verification.js";
import { directAuditCoverageDigest, directAuditReportDigest, readBoundDirectAuditReport } from "../mission/direct-audit-receipt.js";
/**
 * Unified read-only result projection: `get_work_result`.
 *
 * One authenticated, read-only tool that answers "what happened to this
 * dispatched work?" from the existing durable stores only — work session,
 * ACP run + dispatch attempt, review submission/feedback, agent messages
 * and replies, tool activity, event tail, mission receipt, supervisor run,
 * and checkout lease. It never dispatches, mutates, releases leases, or
 * advances review state, so it is safe to call repeatedly for polling,
 * reconnect recovery, and cross-session inspection (subject to the same
 * per-session read gate as get_work_session).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { registerMutationAppTool } from "./app-tool.js";
import {
  coversFullByteRange,
  extractFinalAcpOutputInfo,
  mergeByteRanges,
  parseByteRanges,
  sliceUtf8Page,
  totalCoveredBytes,
} from "../acp-registry.js";
import { evaluateWorkSessionAuditCompletion, resolveSubmissionProducerRun } from "../mission/audit-completeness.js";
import { isTerminalWorkSessionStatus, isWorkSessionReviewPending, type WorkSessionStatus } from "../work-sessions/types.js";
import { auditFindingSchema, MAX_AUDIT_FINDINGS, validateAuditReport } from "../mission/audit-report.js";
import {
  assertWorkerSessionBinding,
  buildWorkSessionTaskContract,
  captureMissionBaseline,
  classifyWorkSessionTaskKind,
  liveConnectionIdentity,
  liveOwnerContextId,
  livePrincipalId,
  requireWorkSessionMutation,
  requireWorkSessionRead,
  reviewerAuthorityDenial,
  workspaceScopeSessionKey,
} from "./shared.js";
import { resolveLogicalTerminalOutcome } from "../work-session-lifecycle.js";
import { TERMINAL_STATUSES as TERMINAL_WORK_SESSION_STATUSES } from "../review-workflow.js";
import { createMcpOriginStore, formatSafeAuthorLabel } from "../mcp-origin/origin-store.js";
import { createOriginReturnInboxStore } from "../mcp-origin/return-inbox-store.js";
import { z } from "zod/v4";

function parseJsonSafe(text: string | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function projectWorkResult(config: BridgeConfig, sessionId: string, options: { includePatch?: boolean; eventLimit?: number } = {}) {
  const session = config.workSessions.get(sessionId);
  if (!session) return undefined;

  const run = config.agentRegistry.getRunByWorkSessionId(sessionId);
  const runOutputInfo = run ? extractFinalAcpOutputInfo(run.outputJson, run.outputPreview) : undefined;
  const previewBytes = Buffer.byteLength(run?.outputPreview ?? "", "utf8");
  const outputPreviewTruncated = Boolean(
    run && runOutputInfo && (previewBytes < runOutputInfo.totalBytes || runOutputInfo.storageTruncated),
  );
  const dispatchAttempt = run
    ? config.agentRegistry.getLatestDispatchAttemptForRun(run.runId)
    : undefined;
  const agentInfo = run?.agentId ? config.agentRegistry.get(run.agentId) : undefined;

  const dispatchStatus: string = !run
    ? "not_dispatched"
    : dispatchAttempt?.status === "accepted"
      ? "accepted"
      : dispatchAttempt?.status === "uncertain" || dispatchAttempt?.status === "dispatching" || run.status === "dispatch_uncertain"
        ? "uncertain"
        : dispatchAttempt?.status === "failed"
          ? "failed"
          : run.status;

  const submissions = config.workSessions.getSubmissions(sessionId);
  const latestSubmission = submissions[submissions.length - 1];
  const latestFeedback = config.workSessions.getLatestFeedback(sessionId);
  const feedbackCount = config.workSessions.countFeedback(sessionId);

  const messages = config.agentMessages?.list(sessionId) ?? [];
  const replies = config.agentMessages?.listReplies(sessionId) ?? [];

  const toolActivity = config.workSessions.getToolEvents(sessionId, 20).map((e) => ({
    tool: e.tool,
    path: e.path,
    success: e.success,
    outputSummary: e.outputSummary,
    createdAt: e.createdAt,
  }));

  const eventLimit = Math.min(Math.max(options.eventLimit ?? 20, 1), 100);
  const events = typeof config.eventStore.getRecentEventsForSession === "function"
    ? config.eventStore.getRecentEventsForSession(sessionId, eventLimit)
    : config.eventStore.getEventsForSession(sessionId).slice(-eventLimit);
  const recentEvents = events.map((e) => ({
    seq: e.seq,
    id: e.id,
    type: e.type,
    createdAt: e.createdAt,
  }));
  const lastSeq = typeof config.eventStore.getLatestEventSequenceForSession === "function"
    ? config.eventStore.getLatestEventSequenceForSession(sessionId)
    : (events.length ? events[events.length - 1].seq : 0);
  const logical = resolveLogicalTerminalOutcome(session, config.eventStore);

  const lease = config.workSessions.getWorkspaceLeaseForSession(sessionId);
  const leaseActive = lease ? Date.parse(lease.expiresAt) > Date.now() : false;

  const supervisor = config.supervisorRuns?.getByWorkSession(sessionId);
  const mission = config.missionLedger?.getMissionByWorkSession(sessionId);
  const missionPacket = mission ? config.missionLedger?.getPacket(sessionId) : undefined;
  const activeRoute = config.reviewRoutes?.getRouteBySession(sessionId);
  const originReturn = (() => {
    if (!config.db) return undefined;
    const originStore = createMcpOriginStore(config.db);
    const originInbox = createOriginReturnInboxStore(config.db);
    const authorOrigin = session.authorOriginId ? originStore.getOrigin(session.authorOriginId) : undefined;
    const assigneeOrigin = session.activeOriginId ? originStore.getOrigin(session.activeOriginId) : authorOrigin;
    const deliveries = [...originInbox.listForSession(sessionId)].sort((a, b) =>
      (a.reviewEpoch - b.reviewEpoch)
      || a.createdAt.localeCompare(b.createdAt)
      || a.id.localeCompare(b.id),
    );
    const latestDelivery = deliveries[deliveries.length - 1];
    if (!authorOrigin && !assigneeOrigin && !latestDelivery && !session.requiredReviewTarget) return undefined;
    const hasMigrationConflict = originInbox.hasUnresolvedMigrationConflict(sessionId);
    const nextPermittedAction = (() => {
      if (hasMigrationConflict) return "owner_reconcile_migration_conflict";
      if (assigneeOrigin?.status === "reconnect_requires_rebind") return "rebind_client_origin";
      if (latestDelivery?.status === "quarantined") return "owner_reconcile_quarantined_delivery";
      // Corrective Review G: Terminal notices NEVER advertise `claim_review_work`;
      // they offer acknowledgement only (or `none` once resolved).
      if (latestDelivery?.kind === "terminal_notice") {
        return latestDelivery.status === "available" ? "acknowledge_review_work" : "none";
      }
      if (
        session.requiredReviewTarget === "webui"
        && (!activeRoute || activeRoute.status !== "active")
        && session.status !== "approved"
        && session.status !== "rejected"
        && session.status !== "cancelled"
        && session.status !== "failed"
      ) {
        return "configure_review_loop";
      }
      if (session.status === "awaiting_review" || session.status === "in_review") {
        return "provide_review_feedback";
      }
      if (latestDelivery?.kind === "continuation") {
        if (latestDelivery.status === "available") return "claim_review_work";
        if (latestDelivery.status === "claimed") return "acknowledge_review_work_or_submit_revision";
        if (latestDelivery.status === "acknowledged") return "submit_for_review";
      }
      if (session.status === "changes_requested" || session.status === "resuming") {
        return "redrive_origin_delivery";
      }
      if (session.status === "in_progress") return "submit_for_review";
      return "none";
    })();
    const blockedReason = hasMigrationConflict
      ? "migration_conflict_blocked"
      : assigneeOrigin?.status === "reconnect_requires_rebind"
        ? (assigneeOrigin.rebindRequiredReason ?? "reconnect_requires_rebind")
        : latestDelivery?.status === "quarantined"
          ? "quarantined_legacy_target"
          : session.requiredReviewTarget === "webui" && (!activeRoute || activeRoute.status !== "active")
            ? (activeRoute ? `required_route_${activeRoute.status}` : "required_route_missing")
            : undefined;
    return {
      ...(authorOrigin ? {
        authorOriginId: authorOrigin.id,
        authorLabel: formatSafeAuthorLabel(authorOrigin),
        authorAssurance: authorOrigin.identityAssurance,
      } : {}),
      ...(assigneeOrigin ? {
        assigneeOriginId: assigneeOrigin.id,
        assigneeGeneration: assigneeOrigin.bindingGeneration,
        assigneeStatus: assigneeOrigin.status,
      } : {}),
      ...(session.requiredReviewTarget ? { requiredReviewTarget: session.requiredReviewTarget } : {}),
      ...(activeRoute ? {
        routeId: activeRoute.id,
        routeStatus: activeRoute.status,
        routeTransport: activeRoute.deliveryTransport,
        routeEpoch: activeRoute.routeEpoch,
      } : {}),
      ...(latestDelivery ? {
        deliveryId: latestDelivery.id,
        deliveryKind: latestDelivery.kind,
        deliveryState: latestDelivery.status,
        claimGeneration: latestDelivery.claimGeneration,
        ...(latestDelivery.claimExpiresAt ? { deadlineAt: latestDelivery.claimExpiresAt } : {}),
        ...(latestDelivery.acknowledgedAt ? { lastReceiptAt: latestDelivery.acknowledgedAt } : {}),
        ...(latestDelivery.resultingSubmissionId ? { resultingSubmissionId: latestDelivery.resultingSubmissionId } : {}),
        ...(latestDelivery.transferId ? { transferId: latestDelivery.transferId } : {}),
      } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      nextPermittedAction,
    };
  })();
  const missionReceipt = config.missionLedger?.getResultReceipt(sessionId);
  const directReportEvent = readBoundDirectAuditReport(config.eventStore, latestSubmission);
  const observedToolEvents = config.workSessions.getSuccessfulInspectionEvents?.(sessionId)
    ?? config.workSessions.getAllToolEvents(sessionId);
  const producer = resolveSubmissionProducerRun(config.agentRegistry, sessionId, latestSubmission);
  const auditCompleteness = evaluateWorkSessionAuditCompletion({
    session,
    run: producer.run,
    producerMismatchReason: producer.mismatchReason,
    latestSubmission,
    observedToolEvents,
    executionToolEvents: config.workSessions.getExecutionToolEvents?.(sessionId),
    criterionStates: missionPacket?.criterionStates,
    evidenceIds: missionReceipt?.verificationEvidenceIds,
    completionReportId: missionReceipt?.completionReport?.id ?? directReportEvent?.id,
    supervisorStatus: supervisor?.status,
  });
  const reportDeliveryState = auditCompleteness.reportDeliveryState;

  const submissionSummary = latestSubmission ? parseJsonSafe(latestSubmission.summaryJson) : {};
  const failures: Array<{ source: string; message: string }> = [];
  if (run?.errorMessage) failures.push({ source: "run", message: run.errorMessage });
  if (supervisor?.lastError) failures.push({ source: "supervisor", message: supervisor.lastError });
  for (const e of events) {
    if (e.type === "agent.run.failed" || e.type === "agent.dispatch.failed" || e.type === "agent.run.failed_protocol") {
      const reason = typeof e.payload?.reason === "string" ? e.payload.reason : typeof e.payload?.error === "string" ? e.payload.error : "worker failed";
      failures.push({ source: e.type, message: reason });
    }
  }

  return {
    session: {
      sessionId: session.id,
      workspaceSessionId: session.workspaceSessionId,
      status: session.status,
      lifecycle: session.lifecycle,
      runtimeState: session.runtimeState,
      completionPolicy: session.completionPolicy,
      title: session.title,
      taskKind: session.taskKind,
      submittedBy: session.submittedBy,
      reviewEpoch: session.reviewEpoch,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    },
    run: run ? {
      runId: run.runId,
      remoteRunId: run.remoteRunId,
      agentName: run.agentName,
      agentId: run.agentId,
      status: run.status,
      attemptNumber: run.attemptNumber,
      errorMessage: run.errorMessage,
      outputPreview: run.outputPreview,
      outputPreviewTruncated,
      outputTotalBytes: runOutputInfo?.totalBytes,
      outputSha256: runOutputInfo?.contentSha256,
      outputStorageTruncated: runOutputInfo?.storageTruncated,
      reportDeliveryState,
      outputDeliveredBytes: run.reportDeliveredBytes ?? (reportDeliveryState === "report_delivered" ? runOutputInfo?.totalBytes : 0),
      ...(outputPreviewTruncated
        ? {
            fullOutputHint: `Preview only (${previewBytes} of ${runOutputInfo?.totalBytes ?? previewBytes} bytes). Call get_acp_run_output({ runId: "${run.runId}", offset: 0, limit: 16384 }) to read the full persisted output.`,
          }
        : {}),
      lastHeartbeatAt: run.lastHeartbeatAt,
      workerLeaseUntil: run.workerLeaseUntil,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      agentAlive: agentInfo?.alive,
    } : undefined,
    dispatch: {
      status: dispatchStatus,
      idempotencyKey: dispatchAttempt?.dispatchIdempotencyKey,
      attemptStatus: dispatchAttempt?.status,
      remoteRunId: dispatchAttempt?.remoteRunId ?? run?.remoteRunId,
    },
    submissions: {
      count: submissions.length,
      latest: latestSubmission ? {
        submissionId: latestSubmission.id,
        submissionNumber: latestSubmission.submissionNumber,
        status: latestSubmission.status,
        diffSha256: latestSubmission.diffSha256,
        snapshotKind: latestSubmission.snapshotKind,
        snapshotRef: latestSubmission.snapshotRef,
        snapshotCommit: latestSubmission.snapshotCommit,
        reviewEpoch: latestSubmission.reviewEpoch,
        message: latestSubmission.message,
        additions: typeof submissionSummary.additions === "number" ? submissionSummary.additions : latestSubmission.additions,
        removals: typeof submissionSummary.removals === "number" ? submissionSummary.removals : latestSubmission.removals,
        fileCount: latestSubmission.files?.length,
        patch: options.includePatch ? latestSubmission.diff : undefined,
      } : undefined,
    },
    review: {
      feedbackCount,
      latestFeedback: latestFeedback ? {
        feedbackId: latestFeedback.id,
        submissionId: latestFeedback.submissionId,
        verdict: latestFeedback.verdict,
        comments: latestFeedback.comments,
        reviewerId: latestFeedback.reviewerId,
        createdAt: latestFeedback.createdAt,
      } : undefined,
      submissionStatus: latestSubmission?.status,
    },
    messages: messages.map((m) => ({
      messageId: m.id,
      kind: m.kind,
      author: m.author,
      title: m.title,
      body: m.body,
      status: m.status,
      runId: m.runId,
      createdAt: m.createdAt,
    })),
    replies: replies.map((r) => ({
      replyId: r.id,
      messageId: r.messageId,
      replyRevision: r.replyRevision,
      body: r.body,
      status: r.status,
      createdAt: r.createdAt,
      acknowledgedAt: r.acknowledgedAt,
    })),
    toolActivity,
    events: { lastSeq, recent: recentEvents },
    mission: mission ? {
      missionId: mission.id,
      objective: mission.objective,
      outcomeEvidence: mission.outcomeEvidence,
      approval: missionReceipt?.approval,
      requiredEvidenceLevel: missionReceipt?.requiredEvidenceLevel,
      verificationEvidenceIds: missionReceipt?.verificationEvidenceIds,
      outcomeObservationIds: missionReceipt?.outcomeObservationIds,
      completionReport: missionReceipt?.completionReport ? { status: missionReceipt.completionReport.status } : undefined,
    } : undefined,
    supervisor: supervisor ? {
      supervisorId: supervisor.id,
      status: supervisor.status,
      revision: supervisor.revision,
      autonomyMode: supervisor.autonomyMode,
      approvalMode: supervisor.approvalMode,
      lastError: supervisor.lastError,
      deadlineAt: supervisor.deadlineAt,
    } : undefined,
    lease: lease ? {
      active: leaseActive,
      workSessionId: lease.workSessionId,
      expiresAt: lease.expiresAt,
      hasNonce: Boolean(lease.leaseNonce),
    } : undefined,
    outcome: {
      terminal: logical.terminal,
      successful: logical.successful,
      status: session.status,
      terminalEventType: logical.terminalEventType,
      ...(logical.reconciliationRequired ? { reconciliationRequired: true } : {}),
    },
    auditCompleteness,
    ...(originReturn ? { originReturn } : {}),
    failures,
  };
}

export function registerWorkResultTools(server: McpServer, config: BridgeConfig): void {
  registerAppTool(
    server,
    "get_work_result",
    {
      title: "Get work result",
      description: "Unified read-only projection of a dispatched work session: run and dispatch status (including uncertain acceptance), latest submission and diff identity, review feedback, worker messages and replies, tool activity, event tail, mission/supervisor state, lease state, failures, and final outcome. Read-only; safe to poll and to use after reconnect. Use await_work_session_events after lastSeq for live updates.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID."),
        workSessionId: z.string().optional().describe("Alias for sessionId."),
        includePatch: z.boolean().optional().default(false).describe("Include the latest submission patch text. Default false; prefer the diff identity for polling."),
        eventLimit: z.number().int().min(1).max(100).optional().default(20).describe("How many recent events to include in the tail."),
      },
      outputSchema: {
        session: z.object({
          sessionId: z.string(),
          workspaceSessionId: z.string(),
          status: z.string(),
          lifecycle: z.string(),
          runtimeState: z.string(),
          completionPolicy: z.string(),
          title: z.string().optional(),
          taskKind: z.string().optional(),
          submittedBy: z.string(),
          reviewEpoch: z.number(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
        run: z.object({
          runId: z.string(),
          remoteRunId: z.string().optional(),
          agentName: z.string(),
          agentId: z.string().optional(),
          status: z.string(),
          attemptNumber: z.number(),
          errorMessage: z.string().optional(),
          outputPreview: z.string().optional(),
          outputPreviewTruncated: z.boolean().optional(),
          outputTotalBytes: z.number().int().nonnegative().optional(),
          outputSha256: z.string().optional(),
          outputStorageTruncated: z.boolean().optional(),
          reportDeliveryState: z.string().optional(),
          outputDeliveredBytes: z.number().int().nonnegative().optional(),
          fullOutputHint: z.string().optional(),
          lastHeartbeatAt: z.string().optional(),
          workerLeaseUntil: z.string().optional().nullable(),
          createdAt: z.string(),
          finishedAt: z.string().optional().nullable(),
          agentAlive: z.boolean().optional(),
        }).optional(),
        dispatch: z.object({
          status: z.string(),
          idempotencyKey: z.string().optional(),
          attemptStatus: z.string().optional(),
          remoteRunId: z.string().optional(),
        }),
        submissions: z.object({
          count: z.number(),
          latest: z.object({
            submissionId: z.string(),
            submissionNumber: z.number(),
            status: z.string(),
            diffSha256: z.string().optional(),
            snapshotKind: z.string().optional(),
            snapshotRef: z.string().optional(),
            snapshotCommit: z.string().optional(),
            reviewEpoch: z.number(),
            message: z.string().optional(),
            additions: z.number().optional(),
            removals: z.number().optional(),
            fileCount: z.number().optional(),
            patch: z.string().optional(),
          }).optional(),
        }),
        review: z.object({
          feedbackCount: z.number(),
          latestFeedback: z.object({
            feedbackId: z.string(),
            submissionId: z.string(),
            verdict: z.string(),
            comments: z.string().optional(),
            reviewerId: z.string().optional(),
            createdAt: z.string(),
          }).optional(),
          submissionStatus: z.string().optional(),
        }),
        messages: z.array(z.object({
          messageId: z.string(),
          kind: z.string(),
          author: z.string(),
          title: z.string().optional(),
          body: z.string().optional(),
          status: z.string(),
          runId: z.string().optional(),
          createdAt: z.string(),
        })),
        replies: z.array(z.object({
          replyId: z.string(),
          messageId: z.string(),
          replyRevision: z.number(),
          body: z.string(),
          status: z.string(),
          createdAt: z.string(),
          acknowledgedAt: z.string().optional(),
        })),
        toolActivity: z.array(z.object({
          tool: z.string(),
          path: z.string().optional(),
          success: z.boolean(),
          outputSummary: z.string().optional(),
          createdAt: z.string(),
        })),
        events: z.object({
          lastSeq: z.number(),
          recent: z.array(z.object({ seq: z.number(), id: z.string(), type: z.string(), createdAt: z.string() })),
        }),
        mission: z.object({
          missionId: z.string(),
          objective: z.string().optional(),
          outcomeEvidence: z.string().optional(),
          approval: z.object({ allowed: z.boolean(), reasons: z.array(z.string()) }).optional(),
          requiredEvidenceLevel: z.string().optional(),
          verificationEvidenceIds: z.array(z.string()).optional(),
          outcomeObservationIds: z.array(z.string()).optional(),
          completionReport: z.object({ status: z.string() }).optional(),
        }).optional(),
        supervisor: z.object({
          supervisorId: z.string(),
          status: z.string(),
          revision: z.number(),
          autonomyMode: z.string(),
          approvalMode: z.string(),
          lastError: z.string().optional(),
          deadlineAt: z.string().optional(),
        }).optional(),
        lease: z.object({
          active: z.boolean(),
          workSessionId: z.string(),
          expiresAt: z.string(),
          hasNonce: z.boolean(),
        }).optional(),
        outcome: z.object({
          terminal: z.boolean(),
          successful: z.boolean().optional(),
          status: z.string(),
          terminalEventType: z.string().optional(),
          reconciliationRequired: z.boolean().optional(),
        }),
        auditCompleteness: z.object({
          source: z.string(),
          revision: z.string(),
          inspectionComplete: z.boolean(),
          verificationComplete: z.boolean(),
          releaseQualified: z.boolean(),
          readyToSubmitReport: z.boolean().optional(),
          completionEligible: z.boolean(),
          auditLifecycleState: z.string(),
          reportDeliveryState: z.string().optional(),
          reportDelivered: z.boolean(),
          truncated: z.boolean(),
          continuationPending: z.boolean(),
          evidenceRevisionMismatch: z.boolean(),
          coverage: z.object({
            requiredComponents: z.array(z.string()),
            inspectedComponents: z.array(z.string()),
            inProgressComponents: z.array(z.string()).optional(),
            blockedComponents: z.array(z.object({
              component: z.string(),
              reason: z.string(),
              evidenceReference: z.string().optional(),
            })),
          }),
          missingComponents: z.array(z.string()),
          inspectedComponents: z.array(z.string()),
          uninspectedComponents: z.array(z.string()),
          evidenceReferences: z.array(z.string()),
          blockingReasons: z.array(z.string()),
        }),
        originReturn: z.object({
          authorOriginId: z.string().optional(),
          authorLabel: z.string().optional(),
          authorAssurance: z.string().optional(),
          assigneeOriginId: z.string().optional(),
          assigneeGeneration: z.number().int().optional(),
          assigneeStatus: z.string().optional(),
          requiredReviewTarget: z.string().optional(),
          routeId: z.string().optional(),
          routeStatus: z.string().optional(),
          routeTransport: z.string().optional(),
          routeEpoch: z.number().int().optional(),
          deliveryId: z.string().optional(),
          deliveryKind: z.string().optional(),
          deliveryState: z.string().optional(),
          claimGeneration: z.number().int().optional(),
          deadlineAt: z.string().optional(),
          lastReceiptAt: z.string().optional(),
          resultingSubmissionId: z.string().optional(),
          transferId: z.string().optional(),
          blockedReason: z.string().optional(),
          nextPermittedAction: z.string().optional(),
        }).optional(),
        failures: z.array(z.object({ source: z.string(), message: z.string() })),
        nextAction: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, workSessionId, includePatch, eventLimit }) => {
      const target = sessionId ?? workSessionId;
      if (!target) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const access = requireWorkSessionRead(config, target);
      if (access) return access;
      const projection = projectWorkResult(config, target, { includePatch, eventLimit });
      if (!projection) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const nextAction = (() => {
        if (isTerminalWorkSessionStatus(projection.session.status as WorkSessionStatus)) {
          return undefined;
        }
        if (projection.session.status === "cancelling") {
          return "Work session is cancelling; wait for cancellation to finalize.";
        }
        if (projection.run?.reportDeliveryState === "storage_truncated") {
          return `Output exceeded 2 MiB storage limit (retained ${projection.run.outputTotalBytes ?? 0} bytes); inspect retained tail or request a bounded continuation.`;
        }
        if (projection.run && projection.run.reportDeliveryState && projection.run.reportDeliveryState !== "report_delivered") {
          return `Read the complete worker output with get_acp_run_output({ runId: "${projection.run.runId}", offset: 0, limit: 16384 }) before acknowledging.`;
        }
        if (projection.run && projection.auditCompleteness.blockingReasons.includes("report_not_acknowledged")) {
          return `Verify the full report text, then call acknowledge_acp_run_output({ runId: "${projection.run.runId}", contentSha256: "${projection.run.outputSha256 ?? ""}" }).`;
        }
        if (isWorkSessionReviewPending(projection.session.status as WorkSessionStatus)) {
          return projection.auditCompleteness.missingComponents.length > 0
            ? `Submission is awaiting reviewer decision; request changes to reopen coverage before updating missing areas (${projection.auditCompleteness.missingComponents.join(", ")}).`
            : `Report is submitted and awaiting authorized reviewer approval.`;
        }
        if (projection.auditCompleteness.missingComponents.length > 0) {
          return `Inspect remaining required areas (${projection.auditCompleteness.missingComponents.join(", ")}) and record evidence via update_audit_coverage.`;
        }
        if (projection.auditCompleteness.readyToSubmitReport && projection.session.status === "in_progress") {
          return `Coverage is verified; submit the report via complete_direct_audit (for direct audits) or submit_for_review.`;
        }
        return undefined;
      })();
      const text = [
        `Work result for ${projection.session.sessionId}: status=${projection.session.status} dispatch=${projection.dispatch.status} outcome=${projection.outcome.status} terminal=${projection.outcome.terminal}.`,
        projection.run ? `Run ${projection.run.runId} (${projection.run.agentName}) status=${projection.run.status} attempt=${projection.run.attemptNumber} reportDelivery=${projection.run.reportDeliveryState ?? "unknown"}.` : "No run dispatched yet.",
        projection.run?.fullOutputHint ? projection.run.fullOutputHint : undefined,
        projection.submissions.latest ? `Latest submission #${projection.submissions.latest.submissionNumber} (${projection.submissions.latest.status}) diff=${projection.submissions.latest.diffSha256 ?? "unknown"}.` : "No submissions yet.",
        projection.failures.length ? `Failures: ${projection.failures.map((f) => `${f.source}: ${f.message}`).join("; ")}` : "No failures recorded.",
        nextAction ? `Next action: ${nextAction}` : undefined,
      ].filter(Boolean).join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          ...projection,
          ...(nextAction ? { nextAction } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "get_acp_run_output",
    {
      title: "Get ACP run output",
      description: "Read the full persisted ACP run output in bounded UTF-8 byte pages. Bound to authenticated work-session read authorization.",
      inputSchema: {
        runId: z.string().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(65536).default(16384),
      },
      outputSchema: {
        runId: z.string(),
        text: z.string(),
        effectiveOffset: z.number().int().nonnegative().optional(),
        totalBytes: z.number().int().nonnegative(),
        returnedBytes: z.number().int().nonnegative(),
        nextOffset: z.number().int().nonnegative().optional(),
        truncated: z.boolean(),
        contentSha256: z.string(),
        reportDeliveryState: z.string(),
        reportAcknowledged: z.boolean().optional(),
        storageTruncated: z.boolean().optional(),
        originalBytes: z.number().int().nonnegative().optional(),
        originalSha256: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ runId, offset, limit }) => {
      const run = config.agentRegistry.getRun(runId);
      if (!run) {
        return { content: [{ type: "text" as const, text: "ACP run not found." }], isError: true };
      }
      if (run.workSessionId) {
        const access = requireWorkSessionRead(config, run.workSessionId);
        if (access) return access;
      } else {
        const denied = reviewerAuthorityDenial(config);
        if (denied) return denied;
      }
      const info = extractFinalAcpOutputInfo(run.outputJson, run.outputPreview);
      const page = sliceUtf8Page(info.text, offset, limit);
      const truncated = page.truncated || info.storageTruncated;
      const mergedRanges = mergeByteRanges(
        parseByteRanges(run.reportDeliveredRangesJson),
        page.effectiveOffset,
        page.effectiveOffset + page.returnedBytes,
      );
      const deliveredBytes = totalCoveredBytes(mergedRanges);
      const fullCoverage = !info.storageTruncated && coversFullByteRange(mergedRanges, info.totalBytes);
      const isWorkerCaller = config.principalRole === "worker" || config.connectionContext?.authenticatedRole === "worker";
      const reportDeliveryState = isWorkerCaller
        ? (run.reportDeliveryState ?? "execution_completed")
        : info.storageTruncated
          ? "storage_truncated"
          : fullCoverage
            ? "report_delivered"
            : deliveredBytes > 0
              ? "report_partial"
              : "execution_completed";
      if (!isWorkerCaller) {
        config.agentRegistry.updateRun(run.runId, {
          reportDeliveryState,
          reportDeliveredBytes: Math.min(info.totalBytes, deliveredBytes),
          reportDeliveredRangesJson: JSON.stringify(mergedRanges),
        });
      }
      return {
        content: [{ type: "text" as const, text: page.text }],
        structuredContent: {
          runId: run.runId,
          text: page.text,
          effectiveOffset: page.effectiveOffset,
          totalBytes: page.totalBytes,
          returnedBytes: page.returnedBytes,
          ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
          truncated,
          contentSha256: info.contentSha256,
          reportDeliveryState,
          reportAcknowledged: Boolean(run.reportAcknowledgedSha256 && run.reportAcknowledgedSha256 === info.contentSha256),
          ...(info.storageTruncated ? {
            storageTruncated: true,
            originalBytes: info.originalBytes,
            originalSha256: info.originalSha256,
          } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "update_audit_coverage",
    {
      title: "Update audit coverage",
      description: "Record durable per-area audit inspection progress, source-backed evidence references, or explicit blockers on a work session.",
      inputSchema: {
        sessionId: z.string().min(1),
        updates: z.array(z.object({
          area: z.string().min(1),
          status: z.enum(["uninspected", "in_progress", "inspected", "blocked"]),
          evidenceReferences: z.array(z.string()).optional(),
          sourceRevision: z.string().optional(),
          blockerReason: z.string().optional(),
        })).min(1),
      },
      outputSchema: {
        sessionId: z.string(),
        coverage: z.array(z.object({
          area: z.string(),
          status: z.string(),
          evidenceReferences: z.array(z.string()),
          sourceRevision: z.string().optional(),
          blockerReason: z.string().optional(),
          updatedAt: z.string(),
        })),
        auditCompleteness: z.object({
          auditLifecycleState: z.string(),
          inspectionComplete: z.boolean(),
          readyToSubmitReport: z.boolean(),
          completionEligible: z.boolean(),
          missingComponents: z.array(z.string()),
          blockingReasons: z.array(z.string()),
        }),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ sessionId, updates }) => {
      if (config.principalRole === "worker") {
        const denied = assertWorkerSessionBinding(config, sessionId);
        if (denied) return denied;
      } else {
        const denied = requireWorkSessionMutation(config, sessionId);
        if (denied) return denied;
      }
      const session = config.workSessions.get(sessionId);
      if (!session) {
        return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      }
      let boundSourceRef = session.taskContract?.auditSource?.ref;
      let pendingContractUpdate: Record<string, unknown> | undefined;
      // Multi-epoch re-audit (after changes_requested or resuming): compute the
      // live workspace snapshot without mutating SQLite until validation passes.
      if (
        (session.status === "changes_requested" || session.status === "resuming")
        && session.taskContract
      ) {
        try {
          const liveBaseline = await captureMissionBaseline(config, session.workspaceSessionId);
          if (liveBaseline.baselineRef && liveBaseline.baselineRef !== boundSourceRef) {
            boundSourceRef = liveBaseline.baselineRef;
            pendingContractUpdate = {
              ...session.taskContract,
              auditSource: { kind: liveBaseline.baselineKind, ref: liveBaseline.baselineRef },
            };
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          return {
            content: [{
              type: "text" as const,
              text: `audit_source_unavailable: Cannot refresh live workspace snapshot during re-audit (${detail}). Refusing to stamp coverage against a stale source revision.`,
            }],
            structuredContent: {
              sessionId,
              coverage: session.auditCoverage ?? [],
              auditCompleteness: {
                auditLifecycleState: "investigation_in_progress",
                inspectionComplete: false,
                readyToSubmitReport: false,
                completionEligible: false,
                missingComponents: [],
                blockingReasons: ["audit_source_unavailable"],
              },
            },
            isError: true,
          };
        }
      }
      if (boundSourceRef) {
        const conflicting = updates.find((u) => u.sourceRevision?.trim() && u.sourceRevision.trim() !== boundSourceRef);
        if (conflicting) {
          return {
            content: [{
              type: "text" as const,
              text: `Coverage update rejected: sourceRevision "${conflicting.sourceRevision}" conflicts with the session's bound source "${boundSourceRef}".`,
            }],
            structuredContent: {
              sessionId,
              coverage: session.auditCoverage ?? [],
              auditCompleteness: {
                auditLifecycleState: "investigation_in_progress",
                inspectionComplete: false,
                completionEligible: false,
                missingComponents: [],
                blockingReasons: ["evidence_revision_mismatch"],
              },
            },
            isError: true,
          };
        }
      }
      const stampedUpdates = boundSourceRef
        ? updates.map((u) => ({ ...u, sourceRevision: u.sourceRevision?.trim() || boundSourceRef }))
        : updates;
      // P0 lifecycle fence: the store rejects frozen (awaiting/in review) and
      // terminal sessions; persist any multi-epoch auditSource refresh atomically
      // with updateAuditCoverage so a rejected update never mutates task_contract_json.
      let coverage;
      try {
        if (pendingContractUpdate && config.db) {
          coverage = config.db.sqlite.transaction(() => {
            const updated = config.workSessions.updateAuditCoverage(sessionId, stampedUpdates);
            config.db!.sqlite.prepare(
              "update work_sessions set task_contract_json = ?, updated_at = ? where id = ?",
            ).run(JSON.stringify(pendingContractUpdate), new Date().toISOString(), sessionId);
            return updated;
          })();
        } else {
          coverage = config.workSessions.updateAuditCoverage(sessionId, stampedUpdates);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/frozen|immutable/.test(message)) {
          return {
            content: [{ type: "text" as const, text: `Coverage update rejected: ${message}` }],
            structuredContent: {
              sessionId,
              coverage: [],
              auditCompleteness: {
                auditLifecycleState: "coverage_frozen",
                inspectionComplete: false,
                readyToSubmitReport: false,
                completionEligible: false,
                missingComponents: [],
                blockingReasons: ["coverage_frozen_pending_review"],
              },
            },
            isError: true,
          };
        }
        throw error;
      }
      config.eventStore.appendEvent({
        type: "audit.coverage.updated",
        sessionId,
        payload: { areas: updates.map((u) => ({ area: u.area, status: u.status })) },
      });
      const projection = projectWorkResult(config, sessionId)!;
      return {
        content: [{
          type: "text" as const,
          text: `Updated audit coverage for ${sessionId}: state=${projection.auditCompleteness.auditLifecycleState} eligible=${projection.auditCompleteness.completionEligible}.`,
        }],
        structuredContent: {
          sessionId,
          coverage,
          auditCompleteness: {
            auditLifecycleState: projection.auditCompleteness.auditLifecycleState,
            inspectionComplete: projection.auditCompleteness.inspectionComplete,
            readyToSubmitReport: projection.auditCompleteness.readyToSubmitReport,
            completionEligible: projection.auditCompleteness.completionEligible,
            missingComponents: projection.auditCompleteness.missingComponents,
            blockingReasons: projection.auditCompleteness.blockingReasons,
          },
        },
      };
    },
  );

  registerAppTool(
    server,
    "acknowledge_acp_run_output",
    {
      title: "Acknowledge complete ACP run output",
      description: "Explicitly acknowledge receipt of the complete ACP run output by matching contentSha256 after all byte ranges [0, totalBytes] have been delivered.",
      inputSchema: {
        runId: z.string().min(1),
        contentSha256: z.string().min(1),
      },
      outputSchema: {
        runId: z.string(),
        acknowledged: z.boolean(),
        contentSha256: z.string(),
        reportDeliveryState: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ runId, contentSha256 }) => {
      if (
        config.principalRole === "worker"
        || config.principalRole === "peer"
        || config.connectionContext?.authenticatedRole === "worker"
        || config.connectionContext?.authenticatedRole === "peer"
        || config.connectionContext?.authenticatedParticipant
        || config.connectionContext?.participantAuthError
      ) {
        return {
          content: [{ type: "text" as const, text: "Forbidden: workers, peers, and participants cannot acknowledge ACP run output; reviewer or owner verification is required." }],
          isError: true,
        };
      }
      const run = config.agentRegistry.getRun(runId);
      if (!run) {
        return { content: [{ type: "text" as const, text: "ACP run not found." }], isError: true };
      }
      if (run.workSessionId) {
        const access = requireWorkSessionMutation(config, run.workSessionId);
        if (access) return access;
      } else {
        const denied = reviewerAuthorityDenial(config);
        if (denied) return denied;
      }
      const info = extractFinalAcpOutputInfo(run.outputJson, run.outputPreview);
      if (info.storageTruncated || run.reportDeliveryState !== "report_delivered") {
        return {
          content: [{ type: "text" as const, text: `Cannot acknowledge incomplete report (${run.reportDeliveryState ?? "unknown"}). Retrieve all byte ranges [0, ${info.totalBytes}] first.` }],
          isError: true,
        };
      }
      if (contentSha256 !== info.contentSha256) {
        return {
          content: [{ type: "text" as const, text: `Report SHA-256 mismatch: expected ${info.contentSha256}, got ${contentSha256}.` }],
          isError: true,
        };
      }
      config.agentRegistry.updateRun(run.runId, { reportAcknowledgedSha256: info.contentSha256 });
      return {
        content: [{ type: "text" as const, text: `Acknowledged complete report for ${run.runId} (${info.contentSha256}).` }],
        structuredContent: {
          runId: run.runId,
          acknowledged: true,
          contentSha256: info.contentSha256,
          reportDeliveryState: run.reportDeliveryState,
        },
      };
    },
  );

  registerMutationAppTool(
    server,
    "begin_direct_audit",
    {
      title: "Begin direct audit session",
      description: "Create a durable server-owned audit execution session for direct MCP/WebUI audits without delegating to an ACP agent.",
      inputSchema: {
        workspaceId: z.string().min(1),
        task: z.string().min(1),
        requiredComponents: z.array(z.string().min(1)).optional(),
        title: z.string().optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        sessionId: z.string(),
        taskKind: z.string(),
        requiredComponents: z.array(z.string()),
        reportDepth: z.enum(["brief", "full"]).optional(),
        workflowMode: z.string().optional(),
        completionPolicy: z.string().optional(),
        sourceKind: z.enum(["git", "filesystem"]).optional(),
        sourceRef: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workspaceId, task, requiredComponents, title }) => {
      const ctx = config.connectionContext;
      if (
        config.principalRole === "worker"
        || config.principalRole === "peer"
        || ctx?.authenticatedRole === "worker"
        || ctx?.authenticatedRole === "peer"
        || ctx?.agentPtyReviewBinding
        || ctx?.workerControlBinding
        || ctx?.authenticatedParticipant
        || ctx?.participantAuthError
        || ctx?.webuiAutomation
        || ctx?.invocationReviewerCatalog
      ) {
        return { content: [{ type: "text" as const, text: `Forbidden: begin_direct_audit is not permitted for role ${config.principalRole ?? "unknown"}.` }], isError: true };
      }
      const denied = reviewerAuthorityDenial(config);
      if (denied) return denied;
      if (ctx?.workspaceSessionId && ctx.workspaceSessionId !== workspaceId) {
        return { content: [{ type: "text" as const, text: "Forbidden: workspace does not match this connection's bound workspace." }], isError: true };
      }
      if (ctx && !(ctx.globalRecoveryCapability === true && config.principalRole === "reviewer")) {
        const leaseStateUnavailable = () => ({
          content: [{
            type: "text" as const,
            text: "workspace_lease_state_unavailable: Cannot begin direct audit because active workspace lease ownership could not be verified.",
          }],
          isError: true as const,
        });
        if (typeof config.workSessions.getActiveWorkspaceLease !== "function") {
          return leaseStateUnavailable();
        }
        let activeLease: ReturnType<NonNullable<typeof config.workSessions.getActiveWorkspaceLease>>;
        try {
          const ws = config.workspaces.getWorkspace(workspaceId);
          activeLease = config.workSessions.getActiveWorkspaceLease(ws.root);
        } catch {
          return leaseStateUnavailable();
        }
        if (activeLease) {
          // Explicit fail-closed policy for durable non-modify checkout fences:
          // - `cleanup_pending` means a prior mutator has not yet been confirmed dead.
          // - `peer_job` reserves the checkout for peer execution/result staging.
          // Neither is an ordinary same-owner modification lease, so direct audit
          // must wait until the reservation is cleared or reconciled.
          if (activeLease.leaseKind === "peer_job" || activeLease.leaseKind === "cleanup_pending") {
            return {
              content: [{
                type: "text" as const,
                text: `Forbidden: workspace is reserved by an active ${activeLease.leaseKind} lease; wait for completion or recovery cleanup before beginning a direct audit.`,
              }],
              isError: true,
            };
          }
          if (!activeLease.workSessionId) {
            return leaseStateUnavailable();
          }
          let leaseSession: ReturnType<typeof config.workSessions.get>;
          try {
            leaseSession = config.workSessions.get(activeLease.workSessionId);
          } catch {
            return leaseStateUnavailable();
          }
          if (!leaseSession) {
            return leaseStateUnavailable();
          }
          const callerPrincipal = livePrincipalId(config);
          const callerOwner = liveOwnerContextId(config);
          const matchesLeaseOwner = leaseSession.principalId
            ? Boolean(callerPrincipal && callerPrincipal === leaseSession.principalId)
            : Boolean(
                leaseSession.ownerContextId
                && callerOwner
                && callerOwner === leaseSession.ownerContextId,
              );
          if (!matchesLeaseOwner) {
            return { content: [{ type: "text" as const, text: "Forbidden: workspace is actively leased by another principal." }], isError: true };
          }
        }
      }
      const taskKind = classifyWorkSessionTaskKind(task, "read_only_audit");
      let auditSource: { kind: "git" | "filesystem"; ref: string };
      try {
        const baseline = await captureMissionBaseline(config, workspaceId);
        auditSource = { kind: baseline.baselineKind, ref: baseline.baselineRef };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          content: [{
            type: "text" as const,
            text: `audit_source_unavailable: Cannot begin direct audit without capturing an immutable initial workspace source snapshot (${detail}).`,
          }],
          isError: true,
        };
      }
      const taskContract = {
        ...buildWorkSessionTaskContract(task, {
          taskKind,
          requiredComponents,
          reportDepth: "full",
        }),
        auditSource,
      };
      const session = config.workSessions.create({
        workspaceSessionId: workspaceId,
        submittedBy: "direct-audit",
        title: title ?? task.slice(0, 80),
        completionPolicy: "reviewer_approval_required",
        ownerContextId: liveOwnerContextId(config) ?? config.principalId,
        principalId: livePrincipalId(config),
        taskKind,
        taskContract,
      });
      // P0-01: bind the audit session to THIS MCP transport so subsequent
      // inspection telemetry attributes to the audit automatically. The
      // session keeps its durable owner/principal identity, so a new
      // transport reattaches explicitly (reattach_direct_audit) instead of
      // inheriting an unscoped global active session.
      const scopeKey = workspaceScopeSessionKey(config);
      if (scopeKey || !config.connectionContext) {
        config.workspaces.setActiveSession(workspaceId, session.id, scopeKey);
      }
      return {
        content: [{
          type: "text" as const,
          text: `Direct audit session ${session.id} created with ${taskContract.requiredComponents?.length ?? 0} required area(s)${auditSource ? ` on ${auditSource.kind}:${auditSource.ref}` : ""}.`,
        }],
        structuredContent: {
          sessionId: session.id,
          taskKind,
          requiredComponents: taskContract.requiredComponents ?? [],
          reportDepth: taskContract.reportDepth ?? "full",
          workflowMode: session.workflowMode,
          completionPolicy: session.completionPolicy,
          ...(auditSource ? { sourceKind: auditSource.kind, sourceRef: auditSource.ref } : {}),
        },
      };
    },
  );

  registerMutationAppTool(
    server,
    "reattach_direct_audit",
    {
      title: "Reattach direct audit session",
      description: "Bind an existing direct-audit work session to the current MCP transport so subsequent inspection telemetry attributes to that audit. Requires the same authorized owner/principal; foreign conversations and workspaces are rejected.",
      inputSchema: {
        sessionId: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        sessionId: z.string(),
        workspaceId: z.string(),
        reattached: z.boolean(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId }) => {
      const ctx = config.connectionContext;
      if (
        config.principalRole === "worker"
        || config.principalRole === "peer"
        || ctx?.authenticatedRole === "worker"
        || ctx?.authenticatedRole === "peer"
        || ctx?.agentPtyReviewBinding
        || ctx?.workerControlBinding
        || ctx?.authenticatedParticipant
        || ctx?.participantAuthError
        || ctx?.webuiAutomation
        || ctx?.invocationReviewerCatalog
      ) {
        return { content: [{ type: "text" as const, text: `Forbidden: reattach_direct_audit is not permitted for role ${config.principalRole ?? "unknown"}.` }], isError: true };
      }
      const denied = reviewerAuthorityDenial(config);
      if (denied) return denied;
      const session = config.workSessions.get(sessionId);
      if (!session) {
        return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      }
      if (ctx?.workspaceSessionId && ctx.workspaceSessionId !== session.workspaceSessionId) {
        return { content: [{ type: "text" as const, text: "Forbidden: audit belongs to a different workspace than this connection." }], isError: true };
      }
      // Authorization: the reattaching transport must carry the same durable
      // principal or owner context that created the audit. A missing identity
      // never matches.
      const owner = liveOwnerContextId(config) ?? config.principalId;
      const principal = livePrincipalId(config);
      const ownerMatches = Boolean(session.ownerContextId && owner && session.ownerContextId === owner);
      const principalMatches = Boolean(session.principalId && principal && session.principalId === principal);
      if (!ownerMatches && !principalMatches) {
        return {
          content: [{ type: "text" as const, text: "Forbidden: this audit belongs to another authorized conversation context." }],
          isError: true,
        };
      }
      if (session.submittedBy !== "direct-audit" || session.taskKind !== "audit" || session.status === "cancelling"
        || TERMINAL_WORK_SESSION_STATUSES.has(session.status)) {
        return {
          content: [{ type: "text" as const, text: `Session ${sessionId} is ${session.status}; it can no longer be reattached.` }],
          isError: true,
        };
      }
      const scopeKey = workspaceScopeSessionKey(config);
      if (scopeKey || !config.connectionContext) {
        config.workspaces.setActiveSession(session.workspaceSessionId, session.id, scopeKey);
      }
      return {
        content: [{ type: "text" as const, text: `Audit session ${sessionId} reattached to this transport; tool telemetry now attributes to it.` }],
        structuredContent: { sessionId, workspaceId: session.workspaceSessionId, reattached: true },
      };
    },
  );

  registerMutationAppTool(
    server,
    "complete_direct_audit",
    {
      title: "Complete direct audit session",
      description: "Validate durable audit coverage, source evidence and final report before review. FIXED requires an independently executed current verifier receipt for an origin mission finding whose immutable description is the structured direct-audit finding identity (directAuditFindingDescription v1), with matching correction and checks; legacy free-text findings are not proof.",
      inputSchema: {
        sessionId: z.string().min(1),
        reportSummary: z.string().min(1),
        // P1: the structured report contract. An explicit array (possibly
        // empty) states the findings; each finding carries its disposition,
        // and a FIXED finding must carry independent verification evidence.
        findings: z.array(auditFindingSchema).max(MAX_AUDIT_FINDINGS).describe("Required structured audit findings with dispositions. Pass [] when the audit found nothing; every finding carries a disposition, and FIXED requires independent verification evidence."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        sessionId: z.string(),
        submitted: z.boolean().optional(),
        inspectionReadyForReview: z.boolean(),
        reviewApproved: z.boolean(),
        auditComplete: z.boolean(),
        auditLifecycleState: z.string(),
        blockingReasons: z.array(z.string()),
        submissionId: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId, reportSummary, findings }) => {
      const access = requireWorkSessionMutation(config, sessionId);
      if (access) return access;
      const session = config.workSessions.get(sessionId);
      if (!session) {
        return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      }
      if (session.submittedBy !== "direct-audit" || session.taskKind !== "audit" || session.status === "cancelling"
        || TERMINAL_WORK_SESSION_STATUSES.has(session.status)) {
        return { content: [{ type: "text" as const, text: "Only a non-terminal direct audit can submit a report." }], isError: true };
      }
      // P1: report substance is a server-validated contract, not a model
      // claim. An omitted findings array is refused: the audit must state
      // its findings explicitly (an empty array is a valid "nothing found").
      if (findings === undefined) {
        return {
          content: [{
            type: "text" as const,
            text: "Direct audit finalization requires the structured findings array (pass [] when the audit found nothing). Every finding needs a disposition, and a FIXED finding needs independent verification evidence.",
          }],
          structuredContent: {
            sessionId,
            inspectionReadyForReview: false,
            reviewApproved: false,
            auditComplete: false,
            auditLifecycleState: "report_contract_missing",
            blockingReasons: ["findings_required"],
          },
          isError: true,
        };
      }
      // P0: validate BEFORE persisting anything. An ineligible or duplicate
      // finalization attempt must never manufacture an accepted-report event;
      // Resolve the candidate source BEFORE the final eligibility evaluation so
      // prospective finalization and later reviewer approval evaluate against
      // the exact same verified source snapshot (never comparing a real source
      // ref against `epoch:0`).
      const prospectiveReportId = "validated-direct-audit-candidate";
      const verificationReceipts = resolveDirectAuditVerification(config, session.workspaceSessionId, findings);
      const latestSubmission = config.workSessions.getLatestSubmission(sessionId);
      const boundReport = readBoundDirectAuditReport(config.eventStore, latestSubmission);
      const pending = session.status === "awaiting_review" || session.status === "in_review" || session.status === "review_in_progress";
      let source: { kind: "git" | "filesystem"; ref: string };
      try {
        if (pending) {
          if (!boundReport || !latestSubmission?.snapshotKind || !latestSubmission.snapshotRef) {
            throw new Error("The pending report has no recognized digest and source identity; reconcile its review epoch.");
          }
          source = { kind: latestSubmission.snapshotKind, ref: latestSubmission.snapshotRef };
          const root = config.workspaces.getWorkspace(session.workspaceSessionId).root;
          if (!await config.reviewCheckpoints.assertSnapshotMatches({
            workspaceId: session.workspaceSessionId, root, expected: { ...source, createdAt: new Date(0).toISOString() },
          })) throw new Error("The source no longer matches the pending audit snapshot; use a new review epoch.");
        } else if (verificationReceipts.length) {
          const first = verificationReceipts[0];
          source = { kind: first.snapshotKind, ref: first.snapshotRef };
          const root = config.workspaces.getWorkspace(session.workspaceSessionId).root;
          if (verificationReceipts.some((receipt) => receipt.snapshotKind !== source.kind || receipt.snapshotRef !== source.ref)
            || !await config.reviewCheckpoints.assertSnapshotMatches({
              workspaceId: session.workspaceSessionId, root, expected: { ...source, createdAt: new Date(0).toISOString() },
            })) throw new Error("Independent verifier receipts do not match one current source snapshot.");
        } else {
          const snapshot = await captureMissionBaseline(config, session.workspaceSessionId);
          source = { kind: snapshot.baselineKind, ref: snapshot.baselineRef };
        }
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Cannot bind the direct audit to its source: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
      const fresh = config.workSessions.get(sessionId);
      if (!fresh || fresh.status !== session.status || fresh.reviewEpoch !== session.reviewEpoch
        || fresh.latestSubmission?.id !== session.latestSubmission?.id
        || JSON.stringify(fresh.auditCoverage) !== JSON.stringify(session.auditCoverage)) {
        return { content: [{ type: "text" as const, text: "Audit state changed during source capture. Reconcile and use the current review epoch." }], isError: true };
      }
      const observedToolEvents = config.workSessions.getSuccessfulInspectionEvents?.(sessionId)
        ?? config.workSessions.getAllToolEvents(sessionId);
      const evaluation = evaluateWorkSessionAuditCompletion({
        session: fresh,
        latestSubmission,
        sourceSnapshot: source,
        observedToolEvents,
        completionReportId: prospectiveReportId,
        allowPendingSessionApproval: true,
      });
      // P1: validate the structured report against the audit contract before
      // anything is persisted: every finding must be well-formed, belong to a
      // required area, carry a disposition, and a FIXED claim must carry
      // independent verification evidence.
      const requiredAreas = evaluation.coverage.requiredComponents;
      const blockedAreas = evaluation.coverage.blockedComponents.map((component) => component.component);
      const reportValidation = validateAuditReport({ findings, requiredAreas, blockedAreas, observedToolEvents, verificationReceipts, snapshotRef: source.ref, implementerPrincipal: session.principalId });
      if (!reportValidation.ok) {
        return {
          content: [{
            type: "text" as const,
            text: `Direct audit report rejected (${reportValidation.problems.join("; ")})`,
          }],
          structuredContent: {
            sessionId,
            inspectionReadyForReview: false,
            reviewApproved: false,
            auditComplete: false,
            auditLifecycleState: "report_contract_invalid",
            blockingReasons: ["report_contract_invalid"],
          },
          isError: true,
        };
      }
      const coverageSha256 = directAuditCoverageDigest(session);
      const reportSha256 = directAuditReportDigest({
        reportVersion: 2, coverageSha256, summary: reportSummary, findings: reportValidation.findings,
        coverage: evaluation.coverage, observedCoverage: session.auditCoverage,
        workspaceSessionId: session.workspaceSessionId, source,
      });
      const priorReportSha = boundReport?.payload.reportSha256;
      if (pending) {
        // An old or missing receipt is not an identical accepted report.
        if (!boundReport || priorReportSha !== reportSha256) {
          return {
            content: [{
              type: "text" as const,
              text: `Conflict: session ${sessionId} already has a pending review checkpoint for a different report (${priorReportSha}). Submit through a new review epoch instead.`,
            }],
            structuredContent: {
              sessionId,
              inspectionReadyForReview: true,
              reviewApproved: false,
              auditComplete: false,
              auditLifecycleState: evaluation.auditLifecycleState,
              blockingReasons: ["report_conflict_with_pending_checkpoint"],
            },
            isError: true,
          };
        }
        return {
          content: [{
            type: "text" as const,
            text: `Direct audit ${sessionId} report is already accepted and awaiting reviewer approval (${latestSubmission?.id ?? "existing submission"}).`,
          }],
          structuredContent: {
            sessionId,
            inspectionReadyForReview: true,
            reviewApproved: false,
            auditComplete: false,
            auditLifecycleState: evaluation.auditLifecycleState,
            blockingReasons: [],
            submissionId: latestSubmission?.id,
          },
        };
      }
      if (!evaluation.completionEligible) {
        return {
          content: [{
            type: "text" as const,
            text: `Direct audit cannot complete yet (${evaluation.auditLifecycleState}): ${evaluation.blockingReasons.join("; ")}`,
          }],
          structuredContent: {
            sessionId,
            inspectionReadyForReview: false,
            reviewApproved: false,
            auditComplete: false,
            auditLifecycleState: evaluation.auditLifecycleState,
            blockingReasons: evaluation.blockingReasons,
          },
          isError: true,
        };
      }
      // The authoritative workflow service compares the expected epoch,
      // coverage and verifier evidence and commits the accepted report receipt
      // with its submission in the same transaction.
      let submissionId: string | undefined;
      try {
        const submitted = await config.reviewWorkflow.submitForReview({
          workSessionId: sessionId,
          message: `Direct audit report (${evaluation.auditLifecycleState})\n\n${reportSummary}`,
          directAuditReport: {
            summary: reportSummary, reportSha256, coverageSha256,
            expectedStatus: session.status, expectedReviewEpoch: session.reviewEpoch,
            expectedLatestSubmissionId: session.latestSubmission?.id,
            authorizeSession: () => !requireWorkSessionMutation(config, sessionId),
            authorizeOrigin: (originId) => !requireWorkSessionRead(config, originId),
          },
          snapshotKind: source.kind,
          snapshotRef: source.ref,
          snapshotCommit: source.kind === "git" ? source.ref : undefined,
          summaryJson: JSON.stringify({
            kind: "audit_report",
            reportVersion: 2,
            reportSha256, coverageSha256, reportSummary,
            auditLifecycleState: evaluation.auditLifecycleState,
            coverage: evaluation.coverage,
            evidenceReferences: evaluation.evidenceReferences,
            blockers: evaluation.coverage.blockedComponents,
            findings: reportValidation.findings,
          }),
          files: 0,
          additions: 0,
          removals: 0,
        });
        submissionId = submitted.submissionId;
      } catch (error) {
        return {
          content: [{
            type: "text" as const,
            text: `Direct audit ${sessionId} report validated (${evaluation.auditLifecycleState}) but review submission failed: ${error instanceof Error ? error.message : String(error)}`,
          }],
          structuredContent: {
            sessionId,
            submitted: false,
            inspectionReadyForReview: false,
            reviewApproved: false,
            auditComplete: false,
            auditLifecycleState: evaluation.auditLifecycleState,
            blockingReasons: ["submission_failed"],
          },
          isError: true,
        };
      }
      return {
        content: [{
          type: "text" as const,
          text: `Direct audit ${sessionId} report submitted for review as ${submissionId} (${evaluation.auditLifecycleState}).`,
        }],
        structuredContent: {
          sessionId,
          submitted: true,
          inspectionReadyForReview: true,
          reviewApproved: false,
          auditComplete: false,
          auditLifecycleState: evaluation.auditLifecycleState,
          blockingReasons: [],
          submissionId,
        },
      };
    },
  );

  registerAppTool(
    server,
    "get_direct_audit_contract",
    {
      title: "Get direct audit contract",
      description: "Read the durable direct-audit contract for a work session: original task text, required/inspected/unresolved areas, structured findings from the latest submission, and report state. Assembled from work_sessions.task_contract_json / audit_coverage_json and the latest submission summaryJson.findings. Read-only; safe to call after reconnect or compaction.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID."),
      },
      outputSchema: {
        sessionId: z.string(),
        task: z.object({
          kind: z.string(),
          originalTask: z.string(),
          requiredComponents: z.array(z.string()),
          requireCompleteReport: z.boolean(),
          reportDepth: z.enum(["brief", "full"]).optional(),
        }).optional(),
        source: z.object({
          kind: z.enum(["git", "filesystem"]),
          ref: z.string(),
        }).optional(),
        coverage: z.object({
          requiredComponents: z.array(z.string()),
          inspectedComponents: z.array(z.string()),
          inProgressComponents: z.array(z.string()).optional(),
          blockedComponents: z.array(z.object({
            component: z.string(),
            reason: z.string(),
            evidenceReference: z.string().optional(),
          })),
        }).optional(),
        evaluatedCoverage: z.object({
          inspectionComplete: z.boolean(),
          readyToSubmitReport: z.boolean(),
          completionEligible: z.boolean(),
          missingComponents: z.array(z.string()),
          unverifiedEvidenceComponents: z.array(z.string()).optional(),
          blockingReasons: z.array(z.string()),
        }).optional(),
        findings: z.array(z.object({
          id: z.string(),
          area: z.string(),
          file: z.string().optional(),
          symbol: z.string().optional(),
          observedBehavior: z.string().optional(),
          violatedInvariant: z.string().optional(),
          requiredCorrection: z.string().optional(),
          description: z.string(),
          severity: z.string(),
          disposition: z.string(),
          evidenceReceiptIds: z.array(z.string()).optional(),
          verificationReceiptId: z.string().optional(),
          regressionTests: z.array(z.string()).optional(),
          status: z.string(),
        })).optional(),
        reportSummary: z.string().optional(),
        reportSha256: z.string().optional(),
        report: z.object({
          state: z.string(),
          reportSha256: z.string().optional(),
          submittedAt: z.string().optional(),
          reviewEpoch: z.number().optional(),
        }).optional(),
        auditLifecycleState: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId }) => {
      const session = config.workSessions.get(sessionId);
      if (!session) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const access = requireWorkSessionRead(config, sessionId);
      if (access) return access;

      const taskContract = session.taskContract;
      const auditCoverage = session.auditCoverage;
      const submissions = config.workSessions.getSubmissions(sessionId);
      const latestSubmission = submissions[submissions.length - 1];
      const summaryJson = latestSubmission ? parseJsonSafe(latestSubmission.summaryJson) : {};
      const boundReport = readBoundDirectAuditReport(config.eventStore, latestSubmission);

      // Get the audit lifecycle state from the completion evaluation
      const observedToolEvents = config.workSessions.getSuccessfulInspectionEvents?.(sessionId)
        ?? config.workSessions.getAllToolEvents(sessionId);
      const evaluation = evaluateWorkSessionAuditCompletion({
        session,
        observedToolEvents,
        latestSubmission,
        completionReportId: boundReport?.id,
      });

      const findings = Array.isArray(summaryJson.findings) ? summaryJson.findings : undefined;
      const reportSummary = typeof summaryJson.reportSummary === "string" ? summaryJson.reportSummary : undefined;
      const reportSource = latestSubmission?.snapshotKind && latestSubmission.snapshotRef
        ? { kind: latestSubmission.snapshotKind, ref: latestSubmission.snapshotRef }
        : taskContract?.auditSource;

      // Extract coverage information from auditCoverage array
      const requiredComponents = taskContract?.requiredComponents ?? auditCoverage?.map((r) => r.area) ?? [];
      const inspectedComponents = auditCoverage?.filter((r) => r.status === "inspected").map((r) => r.area) ?? [];
      const inProgressComponents = auditCoverage?.filter((r) => r.status === "in_progress").map((r) => r.area) ?? [];
      const blockedComponents = auditCoverage?.filter((r) => r.status === "blocked").map((r) => ({
        component: r.area,
        reason: r.blockerReason ?? "",
        evidenceReference: r.evidenceReferences[0],
      })) ?? [];

      const mappedFindings = findings ? findings.map((f: any) => ({
        id: f.id,
        area: f.area,
        ...(typeof f.file === "string" ? { file: f.file } : {}),
        ...(typeof f.symbol === "string" ? { symbol: f.symbol } : {}),
        ...(typeof f.observedBehavior === "string" ? { observedBehavior: f.observedBehavior } : {}),
        ...(typeof f.violatedInvariant === "string" ? { violatedInvariant: f.violatedInvariant } : {}),
        ...(typeof f.requiredCorrection === "string" ? { requiredCorrection: f.requiredCorrection } : {}),
        description: f.observedBehavior ?? f.description ?? "Historical finding",
        severity: f.severity,
        disposition: f.disposition,
        evidenceReceiptIds: f.evidenceReceiptIds,
        verificationReceiptId: f.verificationReceiptId,
        regressionTests: f.regressionTests,
        status: f.status ?? f.disposition,
      })) : undefined;

      const findingLines = mappedFindings?.length
        ? mappedFindings.map((f) => [
            `- [${f.severity}] ${f.id} (${f.area}, ${f.disposition})${f.file ? ` · ${f.file}${f.symbol ? `::${f.symbol}` : ""}` : ""}`,
            `  Observed: ${f.observedBehavior ?? f.description}`,
            f.violatedInvariant ? `  Invariant: ${f.violatedInvariant}` : undefined,
            f.requiredCorrection ? `  Correction: ${f.requiredCorrection}` : undefined,
            f.regressionTests?.length ? `  Tests: ${f.regressionTests.join(", ")}` : undefined,
          ].filter(Boolean).join("\n"))
        : [];

      return {
        content: [{
          type: "text" as const,
          text: [
            `Direct audit contract for ${sessionId}: lifecycle=${evaluation.auditLifecycleState ?? "unknown"}.`,
            reportSource ? `Source: ${reportSource.kind}:${reportSource.ref}` : undefined,
            taskContract ? `Task: ${taskContract.originalTask ?? "(no task text)"} (kind=${taskContract.taskKind}, depth=${taskContract.reportDepth ?? "full"}, required=${taskContract.requiredComponents?.length ?? 0}).` : "No task contract recorded.",
            `Coverage (evaluated): inspected=${evaluation.coverage.inspectedComponents.length}/${evaluation.coverage.requiredComponents.length} missing=${evaluation.missingComponents.length} blocked=${evaluation.coverage.blockedComponents.length} readyToSubmit=${evaluation.readyToSubmitReport} eligible=${evaluation.completionEligible}.`,
            reportSummary ? `\nSummary:\n${reportSummary}` : undefined,
            findingLines.length ? `\nFindings (${findingLines.length}):\n${findingLines.join("\n")}` : "No findings recorded.",
            latestSubmission ? `Latest submission #${latestSubmission.submissionNumber} (${latestSubmission.status}) reportSha256=${boundReport?.payload.reportSha256 ?? "unverified"}.` : "No submission recorded.",
          ].filter(Boolean).join("\n"),
        }],
        structuredContent: {
          sessionId,
          task: taskContract ? {
            kind: taskContract.taskKind,
            originalTask: taskContract.originalTask,
            requiredComponents: taskContract.requiredComponents,
            requireCompleteReport: taskContract.requireCompleteReport,
            reportDepth: taskContract.reportDepth,
          } : undefined,
          ...(reportSource ? { source: reportSource } : {}),
          coverage: {
            requiredComponents,
            inspectedComponents,
            inProgressComponents,
            blockedComponents,
          },
          evaluatedCoverage: {
            inspectionComplete: evaluation.inspectionComplete,
            readyToSubmitReport: evaluation.readyToSubmitReport,
            completionEligible: evaluation.completionEligible,
            missingComponents: evaluation.missingComponents,
            ...(evaluation.unverifiedEvidenceComponents?.length ? { unverifiedEvidenceComponents: evaluation.unverifiedEvidenceComponents } : {}),
            blockingReasons: evaluation.blockingReasons,
          },
          findings: mappedFindings,
          ...(reportSummary ? { reportSummary } : {}),
          ...(boundReport?.payload.reportSha256 ? { reportSha256: boundReport.payload.reportSha256 as string } : {}),
          report: latestSubmission ? {
            state: boundReport ? latestSubmission.status : "historical_unverified",
            reportSha256: typeof boundReport?.payload.reportSha256 === "string" ? boundReport.payload.reportSha256 : undefined,
            submittedAt: latestSubmission.createdAt,
            reviewEpoch: latestSubmission.reviewEpoch,
          } : undefined,
          auditLifecycleState: evaluation.auditLifecycleState ?? "unknown",
        },
      };
    },
  );
}
