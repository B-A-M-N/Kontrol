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
import { extractFinalAcpOutputInfo, sliceUtf8Page } from "../acp-registry.js";
import { evaluateAuditCompleteness } from "../mission/audit-completeness.js";
import { requireWorkSessionRead, reviewerAuthorityDenial } from "./shared.js";
import { workSessionTerminalOutcome } from "../work-session-lifecycle.js";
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

  const events = config.eventStore.getEventsForSession(sessionId);
  const eventLimit = Math.min(Math.max(options.eventLimit ?? 20, 1), 100);
  const recentEvents = events.slice(-eventLimit).map((e) => ({
    seq: e.seq,
    id: e.id,
    type: e.type,
    createdAt: e.createdAt,
  }));
  const lastSeq = events.length ? events[events.length - 1].seq : 0;
  const terminalEvent = [...events].reverse().find((e) => workSessionTerminalOutcome(e.type, session.completionPolicy));
  const terminalOutcome = terminalEvent ? workSessionTerminalOutcome(terminalEvent.type, session.completionPolicy) : undefined;

  const lease = config.workSessions.getWorkspaceLeaseForSession(sessionId);
  const leaseActive = lease ? Date.parse(lease.expiresAt) > Date.now() : false;

  const supervisor = config.supervisorRuns?.getByWorkSession(sessionId);
  const mission = config.missionLedger?.getMissionByWorkSession(sessionId);
  const missionPacket = mission ? config.missionLedger?.getPacket(sessionId) : undefined;
  const missionReceipt = config.missionLedger?.getResultReceipt(sessionId);
  const inspectedPaths = [
    ...(latestSubmission?.files ?? []).map((f) => f.path),
    ...toolActivity.map((t) => t.path).filter((p): p is string => Boolean(p)),
  ];
  const uninspectedCriteria = (missionPacket?.criterionStates ?? [])
    .filter((c) => c.status !== "verified")
    .map((c) => `criterion:${c.criterionId}:${c.status}`);
  const requiredComponents = [
    ...(session.taskContract?.requiredComponents ?? []),
    ...(missionPacket?.criterionStates ?? []).map((c) => c.criterionId),
  ];
  const verifiedCriteria = (missionPacket?.criterionStates ?? [])
    .filter((c) => c.status === "verified")
    .map((c) => c.criterionId);
  const allCriteriaVerified = (missionPacket?.criterionStates?.length ?? 0) > 0
    && uninspectedCriteria.length === 0;
  const reportDeliveryState = run && runOutputInfo
    ? (runOutputInfo.storageTruncated
        ? "storage_truncated"
        : run.reportDeliveryState ?? (outputPreviewTruncated ? "execution_completed" : "report_delivered"))
    : undefined;
  const auditCompleteness = evaluateAuditCompleteness({
    source: run ? `acp:${run.agentName}:${run.runId}` : `work_session:${session.id}`,
    revision: latestSubmission?.snapshotRef
      ?? (run ? `run:${run.runId}:attempt:${run.attemptNumber}` : `epoch:${session.reviewEpoch}`),
    truncated: Boolean(runOutputInfo?.storageTruncated || (reportDeliveryState !== undefined && reportDeliveryState !== "report_delivered")),
    continuationPending: session.status === "in_progress"
      || session.status === "resuming"
      || session.status === "cancelling"
      || Boolean(supervisor && !["completed", "failed", "cancelled", "stopped", "paused"].includes(supervisor.status)),
    requiredComponents,
    inspectedComponents: [...inspectedPaths, ...verifiedCriteria],
    uninspectedComponents: uninspectedCriteria,
    evidenceReferences: [
      run?.runId,
      latestSubmission?.id,
      missionReceipt?.completionReport?.id,
      ...(missionReceipt?.verificationEvidenceIds ?? []),
    ].filter((v): v is string => Boolean(v)),
    verificationComplete: allCriteriaVerified,
    releaseQualified: false,
  });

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
      terminal: Boolean(terminalOutcome),
      successful: terminalOutcome?.successful,
      status: terminalOutcome?.status ?? session.status,
      terminalEventType: terminalEvent?.type,
    },
    auditCompleteness,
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
        }),
        auditCompleteness: z.object({
          source: z.string(),
          revision: z.string(),
          inspectionComplete: z.boolean(),
          verificationComplete: z.boolean(),
          releaseQualified: z.boolean(),
          truncated: z.boolean(),
          continuationPending: z.boolean(),
          evidenceRevisionMismatch: z.boolean(),
          coverage: z.object({
            requiredComponents: z.array(z.string()),
            inspectedComponents: z.array(z.string()),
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
        }),
        failures: z.array(z.object({ source: z.string(), message: z.string() })),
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
      const text = [
        `Work result for ${projection.session.sessionId}: status=${projection.session.status} dispatch=${projection.dispatch.status} outcome=${projection.outcome.status} terminal=${projection.outcome.terminal}.`,
        projection.run ? `Run ${projection.run.runId} (${projection.run.agentName}) status=${projection.run.status} attempt=${projection.run.attemptNumber} reportDelivery=${projection.run.reportDeliveryState ?? "unknown"}.` : "No run dispatched yet.",
        projection.run?.fullOutputHint ? projection.run.fullOutputHint : undefined,
        projection.submissions.latest ? `Latest submission #${projection.submissions.latest.submissionNumber} (${projection.submissions.latest.status}) diff=${projection.submissions.latest.diffSha256 ?? "unknown"}.` : "No submissions yet.",
        projection.failures.length ? `Failures: ${projection.failures.map((f) => `${f.source}: ${f.message}`).join("; ")}` : "No failures recorded.",
      ].filter(Boolean).join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: projection,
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
        totalBytes: z.number().int().nonnegative(),
        returnedBytes: z.number().int().nonnegative(),
        nextOffset: z.number().int().nonnegative().optional(),
        truncated: z.boolean(),
        contentSha256: z.string(),
        reportDeliveryState: z.string(),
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
      const deliveredBytes = Math.max(run.reportDeliveredBytes ?? 0, offset + page.returnedBytes);
      const reportDeliveryState = info.storageTruncated
        ? "storage_truncated"
        : page.truncated
          ? (run.reportDeliveryState === "report_delivered" ? "report_delivered" : "report_partial")
          : "report_delivered";
      config.agentRegistry.updateRun(run.runId, {
        reportDeliveryState,
        reportDeliveredBytes: reportDeliveryState === "report_delivered" ? info.totalBytes : Math.min(info.totalBytes, deliveredBytes),
      });
      return {
        content: [{ type: "text" as const, text: page.text }],
        structuredContent: {
          runId: run.runId,
          text: page.text,
          totalBytes: page.totalBytes,
          returnedBytes: page.returnedBytes,
          ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
          truncated,
          contentSha256: info.contentSha256,
          reportDeliveryState,
          ...(info.storageTruncated ? {
            storageTruncated: true,
            originalBytes: info.originalBytes,
            originalSha256: info.originalSha256,
          } : {}),
        },
      };
    },
  );
}
