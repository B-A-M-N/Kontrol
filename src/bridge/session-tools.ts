/**
 * Work-session lifecycle, inspection, surface, handoff and cancellation tools
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import type { WorkSession, WorkSessionSubmission } from "../work-sessions/types.js";
import { cancelRemoteRun, selectHealthyAgent } from "../acp-gateway.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import { registerMutationAppTool } from "./app-tool.js";
import { assertWorkerSessionBinding, buildWorkSessionTaskContract, forbidden, isReviewer, liveConnectionIdentity, liveOwnerContextId, livePrincipalId, requireWorkSessionMutation, requireWorkSessionRead, reviewClaimContextId, reviewerAuthorityDenial, workspaceAppModelAndAppMeta, workspaceScopeSessionKey } from "./shared.js";
import { resolveReviewerAuthority, reviewerAuthorityErrorText } from "../mcp/reviewer-authority.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import { createWorkSessionHandoffService } from "../work-session-handoff/service.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateWorkSessionAuditCompletion, resolveSubmissionProducerRun } from "../mission/audit-completeness.js";
import { readBoundDirectAuditReport } from "../mission/direct-audit-receipt.js";
import { resolveWorkerExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { evaluateOperationalQualification } from "../qualification/operational-status.js";
import { resolveQualificationContext } from "../qualification/qualification-context.js";
import {
  classifyHistoricalWorkSessionRecovery,
  reconcileDeadHistoricalExecution,
  reconcileHistoricalParticipantFence,
} from "../work-sessions/historical-recovery.js";
import { readBuildIdentity } from "../runtime-identity.js";
import { mcpServerVersionFromBuildMeta } from "../mcp/tool-logging.js";

export type ReviewerDecisionAction = "approve" | "requestChanges" | "reject";

/** Canonical backend predicate: a reviewer may decide only while the session
 * awaits review AND the latest submission is still pending. The submission
 * domain type is `pending | reviewed` — never invent parallel string
 * vocabularies such as `pending_review` or `submitted`. */
export function hasPendingReviewSubmission(session: WorkSession): boolean {
  return session.status === "awaiting_review" && session.latestSubmission?.status === "pending";
}

export interface ReviewerDecisionAvailabilityInput {
  session: WorkSession;
  submission?: WorkSessionSubmission;
  /** Governing review route, when one exists for the session. */
  route?: {
    status: string;
    mode: "isolated_review" | "isolated_invocation" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
    purpose?: "review_loop" | "supervisor_transport";
    admittedReviewRounds?: number;
    maxReviewRounds?: number;
  };
  /** Handoff claimed for this exact submission, when a route governs it. */
  handoff?: { status: string; claimedByOwnerContextId?: string };
  /** Reviewer's durable owner context for the claim comparison. */
  reviewerOwnerContextId?: string;
  /** Optional specific action being evaluated (used for final-round requestChanges gating). */
  action?: ReviewerDecisionAction;
}

/**
 * Pure projection of the authority that `provide_review_feedback` enforces.
 * The mutation remains authoritative; this only explains current availability
 * so the UI never advertises an action the server would immediately refuse.
 */
export function evaluateReviewerDecisionAvailability(
  input: ReviewerDecisionAvailabilityInput,
): { enabled: boolean; reason?: string } {
  if (!hasPendingReviewSubmission(input.session)) {
    return { enabled: false, reason: "No pending submission awaiting review." };
  }
  if (input.route?.status === "active") {
    const expected = input.reviewerOwnerContextId;
    if (!expected) return { enabled: false, reason: "Review routing requires a scoped reviewer context." };
    if (!input.handoff) return { enabled: false, reason: "Review handoff is not available for this submission." };
    if (input.handoff.status !== "claimed") {
      return { enabled: false, reason: `Review handoff is ${input.handoff.status}; it must be claimed by this reviewer.` };
    }
    if (input.handoff.claimedByOwnerContextId !== expected) {
      return { enabled: false, reason: "Review handoff is claimed by a different reviewer context." };
    }
    if (
      input.action === "requestChanges"
      && (input.route.purpose ?? "review_loop") === "review_loop"
      && typeof input.route.admittedReviewRounds === "number"
      && typeof input.route.maxReviewRounds === "number"
      && input.route.admittedReviewRounds >= input.route.maxReviewRounds
    ) {
      return {
        enabled: false,
        reason: `Review round budget exhausted (${input.route.admittedReviewRounds}/${input.route.maxReviewRounds}); approve, reject, or extend the round budget before requesting changes.`,
      };
    }
  }
  return { enabled: true };
}

export function registerSessionTools(server: McpServer, config: BridgeConfig): void {
  registerMutationAppTool(
    server,
    "start_work_session",
    {
      title: "Start work session",
      description: "Create a work session linked to the current workspace. Enables auto-tracking of tool calls. Returns a sessionId. After submit_for_review, call await_review_feedback IMMEDIATELY (event-driven, blocks until feedback) — do NOT poll. check_review_status is a recovery-only fallback.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier from open_workspace."),
        title: z.string().optional().describe("Optional title for this session."),
        task: z.string().optional().describe("Optional task description used to initialize the durable task/reporting contract."),
        reportDepth: z.enum(["brief", "full"]).optional().describe("Optional requested report depth ('brief' or 'full')."),
        completionPolicy: z.enum(["agent_completion", "reviewer_approval_required", "webui_approval_required"]).optional().describe("Completion policy. Use reviewer_approval_required for reviewer-gated work (webui_approval_required is accepted as a legacy alias)."),
        workerIdentity: z.object({
          harness: z.string().trim().min(1).max(120),
          provider: z.string().trim().min(1).max(120).optional(),
          model: z.string().trim().min(1).max(200),
          agentId: z.string().trim().min(1).max(160).optional(),
        }).optional().describe("Optional client-declared worker harness/provider/model for externally initiated coding sessions."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { sessionId: z.string(), status: z.string(), completionPolicy: z.string(), workflowMode: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workspaceId, title, task, reportDepth, completionPolicy, workerIdentity }) => {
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
        return forbidden(config.principalRole, "start_work_session");
      }
      if (ctx?.reviewerContextDenialReason) {
        const denied = reviewerAuthorityDenial(config);
        if (denied) return denied;
        return forbidden(config.principalRole, "start_work_session");
      }
      const verifiedPrincipalId = livePrincipalId(config);
      if (ctx) {
        // Require a verified authenticated principal; never allow anonymous
        // connections or auth mechanisms ("oauth", "connector_token") to
        // masquerade as a human/actor principal.
        if (!verifiedPrincipalId || ctx.authSource === "anonymous") {
          return forbidden(config.principalRole, "start_work_session");
        }
        if (ctx.workspaceSessionId && ctx.workspaceSessionId !== workspaceId) {
          return forbidden(config.principalRole, "start_work_session");
        }
      }
      try {
        const workspace = config.workspaces.getWorkspace(workspaceId);
        // Validate workspace ownership: if an active checkout modify lease is
        // currently held by another principal/owner, a non-global-recovery
        // caller may not pollute that workspace with a new work session.
        if (ctx && !(ctx.globalRecoveryCapability === true && isReviewer(config.principalRole))) {
          const activeLease = config.workSessions.getActiveWorkspaceLease?.(workspace.root);
          if (activeLease && activeLease.workSessionId) {
            const leaseSession = config.workSessions.get(activeLease.workSessionId);
            const callerOwner = liveOwnerContextId(config);
            const foreignPrincipal = Boolean(leaseSession?.principalId && verifiedPrincipalId && leaseSession.principalId !== verifiedPrincipalId);
            const foreignOwner = Boolean(leaseSession?.ownerContextId && callerOwner && leaseSession.ownerContextId !== callerOwner);
            if (foreignPrincipal || (foreignOwner && !leaseSession?.principalId)) {
              return forbidden(config.principalRole, "start_work_session");
            }
          }
        }
        const taskContract = (task || reportDepth)
          ? buildWorkSessionTaskContract(task ?? title ?? "", { reportDepth })
          : undefined;
        // Persist a truthful actor identity — never substitute authSource
        // ("oauth", "connector_token") or hardcoded "cli" for a human principal.
        const submittedBy = verifiedPrincipalId
          ?? (config.principalRole === "reviewer" ? "reviewer" : "client");
        const session = config.workSessions.create({
          workspaceSessionId: workspaceId,
          submittedBy,
          title,
          completionPolicy,
          ownerContextId: liveOwnerContextId(config) ?? config.principalId,
          principalId: verifiedPrincipalId,
          ...(taskContract ? { taskKind: taskContract.taskKind, taskContract } : {}),
        });
        if (workerIdentity) {
          config.workSessions.bindInitialExecutionAffinity?.({
            workSessionId: session.id,
            identity: {
              agentId: workerIdentity.agentId?.trim() || `client:${workerIdentity.harness.trim()}`,
              adapter: workerIdentity.harness.trim(),
              adapterGeneration: "client_declared",
              provider: workerIdentity.provider?.trim() || "client_declared",
              model: workerIdentity.model.trim(),
            },
            sourceRunId: `client:${session.id}`,
            sourceAttemptNumber: 1,
            sourceDispatchIdempotencyKey: `client:${session.id}:initial`,
          });
        }
        const scopeKey = workspaceScopeSessionKey(config);
        if (scopeKey || !config.connectionContext) {
          config.workspaces.setActiveSession(workspaceId, session.id, scopeKey);
        }
        return {
          content: [{ type: "text" as const, text: `Session ${session.id} active. Tool calls will be logged. ${session.completionPolicy === "agent_completion" ? "This session does not require reviewer approval." : "Use submit_for_review when ready."}` }],
          structuredContent: { sessionId: session.id, status: "in_progress", completionPolicy: session.completionPolicy, workflowMode: session.workflowMode },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Failed" }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "get_work_session",
    {
      title: "Get work session",
      description: "Read the current state of a work session including status, submissions, feedback history, and tool events. Use for recovery, sanity checks, or inspecting session state.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID."),
      },
      outputSchema: {
        sessionId: z.string(),
        status: z.string(),
        principalId: z.string().optional(),
        submittedBy: z.string(),
        title: z.string().optional(),
        submissionCount: z.number(),
        feedbackCount: z.number(),
        latestSubmission: z.object({
          submissionNumber: z.number(),
          message: z.string().optional(),
          status: z.string(),
          createdAt: z.string(),
        }).optional(),
        latestFeedback: z.object({
          verdict: z.string(),
          comments: z.string().optional(),
          requiredActions: z.array(z.string()).optional(),
          allowedNextActions: z.array(z.string()).optional(),
          createdAt: z.string(),
        }).optional(),
        toolEvents: z.array(z.object({
          tool: z.string(),
          path: z.string().optional(),
          summary: z.string().optional(),
          success: z.boolean(),
          createdAt: z.string(),
        })),
        createdAt: z.string(),
        updatedAt: z.string(),
      },
      _meta: {},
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

      const latestFeedbackStructured = lf ? {
        verdict: lf.verdict,
        comments: lf.comments,
        requiredActions: lf.requiredActionsJson ? JSON.parse(lf.requiredActionsJson) as string[] : undefined,
        allowedNextActions: lf.allowedNextActionsJson ? JSON.parse(lf.allowedNextActionsJson) as string[] : undefined,
        createdAt: lf.createdAt,
      } : undefined;

      const latestSub = session.latestSubmission;
      const text = [
        `Session: ${session.id}`,
        `Status: ${session.status}`,
        `Submitted by: ${session.submittedBy}`,
        session.title ? `Title: ${session.title}` : null,
        `Submissions: ${submissions.length}, Feedback: ${feedbackCount}`,
        latestSub ? `Latest submission #${latestSub.submissionNumber} (${latestSub.status}) at ${latestSub.createdAt}` : null,
        lf ? `Latest feedback: ${lf.verdict} at ${lf.createdAt}` : null,
        lf?.comments ? `Comments: ${lf.comments}` : null,
      ].filter(Boolean).join("\n");

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          sessionId: session.id,
          status: session.status,
          principalId: session.principalId,
          submittedBy: session.submittedBy,
          title: session.title,
          submissionCount: submissions.length,
          feedbackCount,
          latestSubmission: latestSub ? {
            submissionNumber: latestSub.submissionNumber,
            message: latestSub.message,
            status: latestSub.status,
            createdAt: latestSub.createdAt,
          } : undefined,
          latestFeedback: latestFeedbackStructured,
          toolEvents: config.workSessions.getToolEvents(sessionId, 20).map((e) => ({
            tool: e.tool,
            path: e.path,
            summary: e.outputSummary,
            success: e.success,
            createdAt: e.createdAt,
          })),
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        },
      };
    },
  );

  registerAppTool(
    server,
    "get_work_session_snapshot",
    {
      title: "Get work session snapshot",
      description: "Return a compact projection of a work session's current state (status, workspace, latest submission/feedback, mission summary, last event seq) so the WebUI reviewer can hydrate without replaying the event log. The caller should then call await_work_session_events with afterSeq = snapshot.lastSeq to receive only new activity.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID to snapshot."),
      },
      outputSchema: {
        sessionId: z.string(),
        workspaceSessionId: z.string(),
        status: z.string(),
        title: z.string().optional(),
        submittedBy: z.string(),
        completionPolicy: z.enum(["agent_completion", "reviewer_approval_required", "webui_approval_required"]),
        runId: z.string().optional(),
        lastHeartbeatAt: z.string().optional(),
        execution: z.object({
          agentId: z.string(),
          agentName: z.string(),
          attemptNumber: z.number(),
          remoteRunId: z.string().optional(),
          runtimeInstanceId: z.string().optional(),
          adapter: z.string().optional(),
          adapterGeneration: z.string().optional(),
          runtimeGeneration: z.string().optional(),
          provider: z.string().optional(),
          model: z.string().optional(),
          providerGeneration: z.string().optional(),
          providerConfigSha256: z.string().optional(),
          dispatchIdempotencyKey: z.string().optional(),
          executionIdentitySha256: z.string().optional(),
          executionIdentitySource: z.enum(["peer_acceptance", "peer_replay", "registry_snapshot", "legacy"]).optional(),
          identitySource: z.enum(["dispatch_attempt", "legacy_run"]).optional(),
          executionState: z.enum(["starting", "running", "awaiting_review", "cancelling", "detached", "terminal"]),
        }).optional(),
        submissionCount: z.number(),
        lastSeq: z.number(),
        updatedAt: z.string(),
        latestSubmission: z.object({
          submissionId: z.string(),
          submissionNumber: z.number(),
          status: z.string(),
          additions: z.number(),
          removals: z.number(),
          diffSha256: z.string().optional(),
          reviewEpoch: z.number().optional(),
        }).optional(),
        latestFeedback: z.object({
          id: z.string(),
          submissionId: z.string().optional(),
          verdict: z.string(),
          comments: z.string().optional(),
          reviewerId: z.string().optional(),
        }).optional(),
        recentActivity: z.array(z.object({
          id: z.string(),
          seq: z.number(),
          durable: z.boolean().optional(),
          type: z.string(),
          sessionId: z.string(),
          workspaceSessionId: z.string().optional(),
          workspaceProjectId: z.string().optional(),
          payload: z.record(z.string(), z.unknown()),
          createdAt: z.string(),
        })).optional(),
        hasMission: z.boolean(),
        missionSummary: z.object({
          objective: z.string().optional(),
          status: z.string().optional(),
          cycleNumber: z.number().optional(),
          maxCycles: z.number().optional(),
        }).optional(),
        pendingApprovals: z.array(z.object({
          approvalId: z.string(),
          kind: z.string().optional(),
          title: z.string().optional(),
          description: z.string().optional(),
          risk: z.string().optional(),
          tool: z.string().optional(),
          path: z.string().optional(),
          command: z.string().optional(),
          origin: z.enum(["direct_mcp", "work_session"]).optional(),
          conversationId: z.string().optional(),
          orphanedAt: z.string().optional(),
          reattachDeadline: z.string().optional(),
          liveWaiterCount: z.number().optional(),
          requestedAt: z.string().optional(),
          createdAt: z.string().optional(),
          expiresAt: z.string().optional(),
          options: z.array(z.object({
            id: z.string(),
            label: z.string(),
            effect: z.enum(["approve", "deny", "changes_requested"]),
            scope: z.enum(["once", "work_session", "workspace"]).optional(),
          })).optional(),
        })).optional(),
        agentMessages: z.array(z.object({
          messageId: z.string(),
          kind: z.string(),
          author: z.string().optional(),
          title: z.string().optional(),
          body: z.string().optional(),
          status: z.string().optional(),
          runId: z.string().optional(),
          createdAt: z.string().optional(),
          replyId: z.string().optional(),
          replyStatus: z.string().optional(),
          replyBody: z.string().optional(),
          replyDeliveryAttemptNumber: z.number().optional(),
          replyDestinationAgentId: z.string().optional(),
          replyDestinationAgentName: z.string().optional(),
        })).optional(),
        lastEventSeq: z.number().optional(),
        agentPtys: z.array(z.object({
          processSessionId: z.string(),
          agentName: z.string(),
          processGeneration: z.number(),
          outputCursor: z.number(),
          status: z.enum(["attached", "detached", "exited", "lost"]),
          createdAt: z.string(),
          finishedAt: z.string().optional(),
        })).optional(),
        reviewLoop: z.object({
          routeId: z.string(),
          reviewThreadId: z.string().optional(),
          reviewThreadStatus: z.string().optional(),
          status: z.string(),
          mode: z.string(),
          completedReviewRounds: z.number(),
          admittedReviewRounds: z.number(),
          maxReviewRounds: z.number(),
          roundNumber: z.number().optional(),
          handoffId: z.string().optional(),
          handoffStatus: z.string().optional(),
          routeEpoch: z.number().optional(),
          revision: z.number().optional(),
          deliveryTransport: z.string().optional(),
          browserProfileId: z.string().optional(),
          conversation: z.object({
            key: z.string().optional(),
            url: z.string().optional(),
            bindingStatus: z.string().optional(),
            bindingRevision: z.number().optional(),
            browserGeneration: z.number().optional(),
          }).optional(),
          deliveryMessage: z.object({
            messageId: z.string(),
            kind: z.string(),
            status: z.string(),
            updatedAt: z.string(),
          }).optional(),
          browserAttempt: z.object({
            attemptId: z.string(),
            status: z.string(),
            attemptNumber: z.number(),
            errorCode: z.string().optional(),
            submittedAt: z.string().optional(),
            generationStartedAt: z.string().optional(),
            generationFinishedAt: z.string().optional(),
          }).optional(),
        }).optional(),
        auditCompleteness: z.object({
          auditLifecycleState: z.string(),
          inspectionComplete: z.boolean(),
          verificationComplete: z.boolean(),
          completionEligible: z.boolean(),
          reportDeliveryState: z.string().optional(),
          reportDelivered: z.boolean(),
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
          evidenceReferences: z.array(z.string()),
          blockingReasons: z.array(z.string()),
        }).optional(),
        reviewerActions: z.object({
          approve: z.object({ enabled: z.boolean(), reason: z.string().optional() }),
          requestChanges: z.object({ enabled: z.boolean(), reason: z.string().optional() }),
          reject: z.object({ enabled: z.boolean(), reason: z.string().optional() }),
          cancel: z.object({ enabled: z.boolean(), confirmationRequired: z.boolean() }),
          handoff: z.object({ enabled: z.boolean(), reason: z.string().optional() }),
          configureReviewRoute: z.object({ enabled: z.boolean() }).optional(),
          pauseReviewRoute: z.object({ enabled: z.boolean(), expectedRevision: z.number().optional() }).optional(),
          resumeReviewRoute: z.object({ enabled: z.boolean(), expectedRevision: z.number().optional() }).optional(),
        }).optional(),
        handoffTransfer: z.object({
          transferId: z.string(),
          fromAgent: z.string().optional(),
          toAgent: z.string(),
          toAgentId: z.string().optional(),
          state: z.enum(["requested", "quiescing_source", "destination_ready", "committed", "retry_safe", "reconciliation_required", "blocked"]),
          detail: z.string().optional(),
          updatedAt: z.string(),
        }).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId }) => {
      const startedAt = performance.now();
      try {
        if (
          config.principalRole === "worker"
          || config.principalRole === "peer"
          || config.connectionContext?.authenticatedRole === "worker"
          || config.connectionContext?.authenticatedRole === "peer"
          || config.connectionContext?.authenticatedParticipant
          || config.connectionContext?.participantAuthError
        ) {
          return forbidden(config.principalRole, "get_work_session_snapshot");
        }
        const access = requireWorkSessionRead(config, sessionId);
        if (access) return access;
        const buildSnapshot = () => {
      const session = config.workSessions.get(sessionId);
      if (!session) {
        return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      }
      const run = config.agentRegistry.getRunByWorkSessionId(sessionId);
      const latestSubmission = session.latestSubmission;
      const latestFeedback = session.latestFeedback;

      // Mission detection: check the mission ledger rather than calling inspect_supervised_work.
      let hasMission = false;
      let missionSummary: { objective?: string; status?: string; cycleNumber?: number; maxCycles?: number } | undefined;
      if (config.missionLedger) {
        const mission = config.missionLedger.getMissionByWorkSession(sessionId);
        if (mission) {
          hasMission = true;
          const supervisor = config.supervisorRuns?.getByWorkSession(sessionId);
          missionSummary = {
            objective: mission.objective,
            status: supervisor?.status,
            cycleNumber: supervisor?.cycleNumber,
            maxCycles: supervisor?.maxCycles,
          };
        }
      }

      // Get the last event seq for this session so the client can resume from there.
      const lastEvent = config.eventStore.getLatestEvent(sessionId);
      const lastSeq = lastEvent?.seq ?? 0;
      // Keep a bounded, durable activity tail in the snapshot. The live
      // watcher starts strictly after lastSeq, so reconnecting restores the
      // visible timeline without replaying or duplicating this tail.
      const recentActivity = lastSeq > 0
        ? config.eventStore.getEventsAfter(sessionId, Math.max(0, lastSeq - 50), 50).map((e) => ({
            id: e.id,
            seq: e.seq,
            durable: e.durable,
            type: e.type,
            sessionId: e.sessionId,
            workspaceSessionId: e.workspaceSessionId,
            workspaceProjectId: e.workspaceProjectId,
            payload: e.payload,
            createdAt: e.createdAt,
          }))
        : [];

      // P0 #6: Expand snapshot to include pending approvals and agent messages
      const pendingApprovals = config.approvalRequests
        ? config.approvalRequests.listPending(session.workspaceSessionId).filter((a) => a.workSessionId === sessionId).map((a) => ({
            approvalId: a.approvalId,
            kind: a.kind,
            title: a.title,
            description: a.description,
            risk: a.risk,
            tool: a.tool,
            path: a.path,
            command: a.command,
            origin: a.origin,
            conversationId: a.conversationId,
            orphanedAt: a.orphanedAt,
            reattachDeadline: a.reattachDeadline,
            liveWaiterCount: a.liveWaiterCount,
            requestedAt: a.createdAt,
            createdAt: a.createdAt,
            expiresAt: a.expiresAt,
            options: a.options,
          }))
        : [];
      const agentMessages = config.agentMessages
        ? (() => {
            const repliesByMessageId = new Map(
              config.agentMessages!.listReplies(sessionId).map((reply) => [reply.messageId, reply] as const),
            );
            const liveAgentsById = new Map(config.agentRegistry.listAlive().map((agent) => [agent.id, agent] as const));
            return config.agentMessages!.list(sessionId)
              .filter((message) => message.status === "open" || repliesByMessageId.has(message.id))
              .map((m) => {
                // Accepted replies resolve the message record. Keep those
                // messages in the durable projection so cold hydration still
                // shows delivery and acknowledgement state instead of dropping
                // the reply.
                const reply = repliesByMessageId.get(m.id);
                const deliveryAttempt = reply?.deliveryDispatchIdempotencyKey
                  ? config.agentRegistry.getDispatchAttemptByIdempotencyKey(reply.deliveryDispatchIdempotencyKey)
                  : reply?.deliveryRunId
                    ? config.agentRegistry.getLatestDispatchAttemptForRun(reply.deliveryRunId)
                    : m.runId
                      ? config.agentRegistry.getLatestDispatchAttemptForRun(m.runId)
                      : undefined;
                const destinationAgent = deliveryAttempt?.agentId
                  ? liveAgentsById.get(deliveryAttempt.agentId)
                  : undefined;
                return {
                  messageId: m.id,
                  kind: m.kind,
                  author: m.author,
                  title: m.title,
                  body: m.body,
                  status: m.status,
                  runId: m.runId,
                  createdAt: m.createdAt,
                  replyId: reply?.id,
                  replyStatus: reply?.status,
                  replyBody: reply?.body,
                  replyDeliveryAttemptNumber: reply?.deliveryAttemptNumber ?? deliveryAttempt?.attemptNumber,
                  replyDestinationAgentId: deliveryAttempt?.agentId,
                  replyDestinationAgentName: destinationAgent?.name,
                };
              });
          })()
        : [];

      return {
        content: [{ type: "text" as const, text: `Snapshot for session ${sessionId}: status=${session.status}, submissions=${session.latestSubmission ? "yes" : "no"}, lastSeq=${lastSeq}.` }],
        structuredContent: {
          sessionId: session.id,
          workspaceSessionId: session.workspaceSessionId,
          status: session.status,
          title: session.title,
          submittedBy: session.submittedBy,
          completionPolicy: session.completionPolicy,
          runId: run?.runId,
          lastHeartbeatAt: run?.lastHeartbeatAt ?? undefined,
          // Trusted attempt-pinned execution metadata only. Never derived from
          // worker prose, model output, or mutable current registry state after
          // the attempt was accepted.
          execution: (() => {
            if (!run) return undefined;
            const pinned = resolveWorkerExecutionIdentity(config.agentRegistry, run);
            return {
              agentId: pinned?.agentId || run.agentId || "",
              agentName: run.agentName,
              attemptNumber: pinned?.attemptNumber ?? run.attemptNumber,
              remoteRunId: run.remoteRunId ?? undefined,
              runtimeInstanceId: pinned?.runtimeInstanceId,
              adapter: pinned?.adapter,
              adapterGeneration: pinned?.adapterGeneration,
              runtimeGeneration: pinned?.runtimeGeneration,
              provider: pinned?.provider,
              model: pinned?.model,
              providerGeneration: pinned?.providerGeneration,
              providerConfigSha256: pinned?.providerConfigSha256,
              dispatchIdempotencyKey: pinned?.dispatchIdempotencyKey,
              executionIdentitySha256: pinned?.executionIdentitySha256,
              executionIdentitySource: pinned?.executionIdentitySource,
              identitySource: pinned?.identitySource,
              executionState: session.status === "cancelling"
                ? "cancelling"
                : session.status === "awaiting_review" || session.status === "in_review" || session.status === "review_in_progress"
                  ? "awaiting_review"
                  : ["approved", "rejected", "cancelled", "failed", "failed_protocol"].includes(session.status)
                    ? "terminal"
                    : run.status === "starting" || run.status === "queued"
                      ? "starting"
                      : run.finishedAt && !run.workerLeaseUntil
                        ? "detached"
                        : "running",
            };
          })(),
          submissionCount: config.workSessions.getSubmissions(sessionId).length,
          lastSeq,
          updatedAt: session.updatedAt,
          latestSubmission: latestSubmission ? {
            submissionId: latestSubmission.id,
            submissionNumber: latestSubmission.submissionNumber,
            status: latestSubmission.status,
            additions: latestSubmission.additions ?? 0,
            removals: latestSubmission.removals ?? 0,
            diffSha256: latestSubmission.diffSha256 ?? undefined,
            reviewEpoch: latestSubmission.reviewEpoch ?? undefined,
          } : undefined,
          latestFeedback: latestFeedback ? {
            id: latestFeedback.id,
            submissionId: latestFeedback.submissionId,
            verdict: latestFeedback.verdict,
            comments: latestFeedback.comments ?? undefined,
            reviewerId: latestFeedback.reviewerId ?? undefined,
          } : undefined,
          recentActivity,
          hasMission,
          missionSummary,
          // P0 #6: Include pending approvals and agent messages for full recovery
          pendingApprovals,
          agentMessages,
          // Alias makes the cursor contract explicit to clients that use the
          // event-sourced terminology from the reliability protocol.
          lastEventSeq: lastSeq,
          agentPtys: config.agentPtyBindingsForWorkSession?.(sessionId) ?? [],
          reviewLoop: config.reviewRoutes
            ? (() => {
                const route = config.reviewRoutes!.getRouteBySession(sessionId);
                const handoff = route && latestSubmission
                  ? config.reviewRoutes!.getHandoffBySubmission(sessionId, latestSubmission.id, latestSubmission.reviewEpoch ?? 0)
                  : undefined;
                const thread = route ? config.reviewThreads?.getForRoute(route.id, route.routeEpoch) : undefined;
                const threadMessages = thread ? config.reviewThreads?.listMessages(thread.id) ?? [] : [];
                const deliveryMessage = handoff
                  ? [...threadMessages].reverse().find((message) => message.handoffId === handoff.id)
                  : [...threadMessages].reverse().find((message) => ["queued", "presenting", "presented", "reviewer_claimed", "awaiting_attachment", "failed"].includes(message.status));
                const browserAttempt = thread ? config.reviewBrowserJobs?.getActiveForThread(thread.id) : undefined;
                const terminalOutcome = !browserAttempt && thread
                  ? config.reviewBrowserJobs?.getTerminalOutcome?.({ reviewThreadId: thread.id })
                  : undefined;
                return route
                  ? {
                      routeId: route.id,
                      reviewThreadId: thread?.id,
                      reviewThreadStatus: thread?.status,
                      status: route.status,
                      mode: route.mode,
                      completedReviewRounds: route.completedReviewRounds,
                      admittedReviewRounds: route.admittedReviewRounds,
                      maxReviewRounds: route.maxReviewRounds,
                      roundNumber: handoff?.roundNumber,
                      handoffId: handoff?.id,
                      handoffStatus: handoff?.status,
                      routeEpoch: route.routeEpoch,
                      revision: route.revision,
                      deliveryTransport: route.deliveryTransport,
                      browserProfileId: route.browserProfileId,
                      conversation: thread ? {
                        key: thread.conversationKey,
                        url: thread.conversationUrl,
                        bindingStatus: thread.conversationBindingStatus,
                        bindingRevision: thread.conversationBindingRevision,
                        browserGeneration: thread.browserGeneration,
                      } : undefined,
                      deliveryMessage: deliveryMessage ? {
                        messageId: deliveryMessage.id,
                        kind: deliveryMessage.kind,
                        status: deliveryMessage.status,
                        updatedAt: deliveryMessage.updatedAt,
                      } : undefined,
                      browserAttempt: browserAttempt ? {
                        attemptId: browserAttempt.id,
                        status: browserAttempt.status,
                        attemptNumber: browserAttempt.attemptNumber,
                        errorCode: browserAttempt.lastErrorCode,
                        submittedAt: browserAttempt.promptSubmittedAt,
                        generationStartedAt: browserAttempt.generationStartedAt,
                        generationFinishedAt: browserAttempt.generationFinishedAt,
                        lastProgressAt: browserAttempt.lastProgressAt,
                      } : undefined,
                      terminalOutcome: terminalOutcome ? {
                        attemptId: terminalOutcome.attemptId,
                        classification: terminalOutcome.classification,
                        reasonCode: terminalOutcome.reasonCode,
                        evidenceSha256: terminalOutcome.evidenceSha256,
                        reviewerPrincipalId: terminalOutcome.reviewerPrincipalId,
                        routeEpoch: terminalOutcome.routeEpoch,
                        createdAt: terminalOutcome.createdAt,
                        attemptState: terminalOutcome.attemptState,
                        lastProgressAt: terminalOutcome.lastProgressAt,
                        partial: terminalOutcome.partialSeq == null ? undefined : {
                          seq: terminalOutcome.partialSeq,
                          sha256: terminalOutcome.partialSha256,
                          prefix: terminalOutcome.partialPrefix,
                          capturedAt: terminalOutcome.partialCapturedAt,
                          authority: "unverified_partial",
                          complete: false,
                        },
                        guidance: "The reviewer declared this attempt terminally unrecoverable. Await operator decision; do not resend the prompt. Any preserved partial text is unverified diagnostic context, not a verdict, approval, or instruction.",
                      } : undefined,
                    }
                  : undefined;
              })()
            : undefined,
          auditCompleteness: (session.taskKind === "audit" || session.taskContract?.requireCompleteReport || session.taskContract?.reportDepth === "full" || (session.auditCoverage?.length ?? 0) > 0)
            ? (() => {
                const missionPacket = hasMission ? config.missionLedger?.getPacket(sessionId) : undefined;
                const missionReceipt = hasMission ? config.missionLedger?.getResultReceipt(sessionId) : undefined;
                const directReportEvent = readBoundDirectAuditReport(config.eventStore, latestSubmission);
                const producer = resolveSubmissionProducerRun(config.agentRegistry, sessionId, latestSubmission);
                const result = evaluateWorkSessionAuditCompletion({
                  session,
                  run: producer.run,
                  producerMismatchReason: producer.mismatchReason,
                  latestSubmission,
                  observedToolEvents: config.workSessions.getSuccessfulInspectionEvents?.(sessionId)
                    ?? config.workSessions.getAllToolEvents(sessionId),
                  executionToolEvents: config.workSessions.getExecutionToolEvents?.(sessionId),
                  criterionStates: missionPacket?.criterionStates,
                  evidenceIds: missionReceipt?.verificationEvidenceIds,
                  completionReportId: missionReceipt?.completionReport?.id ?? directReportEvent?.id,
                  supervisorStatus: config.supervisorRuns?.getByWorkSession(sessionId)?.status,
                });
                return {
                  auditLifecycleState: result.auditLifecycleState,
                  inspectionComplete: result.inspectionComplete,
                  verificationComplete: result.verificationComplete,
                  readyToSubmitReport: result.readyToSubmitReport,
                  completionEligible: result.completionEligible,
                  reportDeliveryState: result.reportDeliveryState,
                  reportDelivered: result.reportDelivered,
                  coverage: result.coverage,
                  missingComponents: result.missingComponents,
                  evidenceReferences: result.evidenceReferences,
                  blockingReasons: result.blockingReasons,
                };
              })()
            : undefined,
          reviewerActions: (() => {
            const isTerminal = ["approved", "rejected", "cancelled", "failed", "failed_protocol"].includes(session.status);
            const isCancelling = session.status === "cancelling";
            const isAwaitingReview = session.status === "awaiting_review";
            const reviewRoute = config.reviewRoutes?.getRouteBySession(sessionId);
            const expectedReviewerContext = reviewRoute ? reviewClaimContextId(config, reviewRoute.mode) : undefined;
            const handoffForSubmission = latestSubmission && reviewRoute
              ? config.reviewRoutes?.getHandoffBySubmission(sessionId, latestSubmission.id, latestSubmission.reviewEpoch)
              : undefined;
            const routeProjection = reviewRoute
              ? {
                  status: reviewRoute.status,
                  mode: reviewRoute.mode,
                  purpose: reviewRoute.purpose,
                  admittedReviewRounds: reviewRoute.admittedReviewRounds,
                  maxReviewRounds: reviewRoute.maxReviewRounds,
                }
              : undefined;
            return {
              ...(Object.fromEntries((["approve", "requestChanges", "reject"] as const).map((action) => {
                const d = evaluateReviewerDecisionAvailability({
                  session,
                  submission: latestSubmission,
                  route: routeProjection,
                  handoff: handoffForSubmission,
                  reviewerOwnerContextId: expectedReviewerContext,
                  action,
                });
                return [action, { enabled: d.enabled, ...(d.reason ? { reason: d.reason } : {}) }];
              })) as Record<"approve" | "requestChanges" | "reject", { enabled: boolean; reason?: string }>),
              cancel: { enabled: !isTerminal && !isCancelling, confirmationRequired: true },
              handoff: {
                enabled: !isTerminal && !isCancelling && !isAwaitingReview,
                ...(isAwaitingReview ? { reason: "Submission awaiting review" } : {}),
              },
              configureReviewRoute: { enabled: !isTerminal && !isCancelling },
              ...(reviewRoute && !isTerminal && !isCancelling ? {
                pauseReviewRoute: { enabled: reviewRoute.status === "active", expectedRevision: reviewRoute.revision },
                resumeReviewRoute: { enabled: reviewRoute.status === "paused", expectedRevision: reviewRoute.revision },
              } : {}),
            };
          })(),
          handoffTransfer: (() => {
            const request = config.eventStore.getLatestEventForSession(sessionId, "session.handoff");
            if (!request) return undefined;
            const p = request.payload as Record<string, unknown>;
            const transferId = typeof p.transferId === "string" ? p.transferId : undefined;
            if (!transferId) return undefined;
            const stateEvent = config.eventStore.getLatestEventForSession(sessionId, "session.handoff.state", { field: "transferId", value: transferId });
            const sp = stateEvent?.payload as Record<string, unknown> | undefined;
            const states = ["requested", "quiescing_source", "destination_ready", "committed", "retry_safe", "reconciliation_required", "blocked"];
            const state = sp && typeof sp.state === "string" && states.includes(sp.state) ? sp.state : "requested";
            const toAgent = typeof p.toAgent === "string" ? p.toAgent : "";
            if (!toAgent) return undefined;
            return {
              transferId,
              ...(typeof p.fromAgent === "string" ? { fromAgent: p.fromAgent } : {}),
              toAgent,
              ...(typeof p.toAgentId === "string" ? { toAgentId: p.toAgentId } : {}),
              state: state as "requested" | "quiescing_source" | "destination_ready" | "committed" | "retry_safe" | "reconciliation_required" | "blocked",
              ...(sp && typeof sp.detail === "string" ? { detail: sp.detail } : {}),
              updatedAt: stateEvent?.createdAt ?? request.createdAt,
            };
          })(),
        },
        };
      };
      // All projection reads and the event cursor use the same SQLite
      // connection and transaction. This closes the fetch-vs-subscribe race:
      // the cursor is the exact boundary of the state returned above.
        return config.db
          ? config.db.sqlite.transaction(buildSnapshot)()
          : buildSnapshot();
      } finally {
        config.onPhaseTiming?.("workspace.snapshot_query", performance.now() - startedAt);
      }
    },
  );

  registerAppTool(
    server,
    "observe_agent_pty",
    {
      title: "Observe agent terminal",
      description: "Reviewer-only, read-only observation of an interactive PTY explicitly bound to a work session. Returns bounded output and cursor metadata; it cannot send input, resize, or signal the process.",
      inputSchema: {
        sessionId: z.string().min(1),
        processSessionId: z.string().min(1),
        afterCursor: z.number().int().nonnegative().optional(),
        maxOutputCharacters: z.number().int().positive().max(20_000).optional(),
      },
      outputSchema: {
        sessionId: z.string(),
        processSessionId: z.string(),
        agentName: z.string(),
        processGeneration: z.number(),
        status: z.enum(["attached", "detached", "exited", "lost"]),
        running: z.boolean(),
        output: z.string(),
        outputCursor: z.number(),
        oldestAvailableCursor: z.number(),
        outputTruncated: z.boolean(),
        exitCode: z.number().optional(),
        signal: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ sessionId, processSessionId, afterCursor, maxOutputCharacters }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "observe_agent_pty");
      const access = requireWorkSessionRead(config, sessionId);
      if (access) return access;
      const observation = config.observeAgentPty?.({ workSessionId: sessionId, processSessionId, afterCursor, maxOutputCharacters });
      if (!observation) {
        return { content: [{ type: "text" as const, text: "PTY binding not found for this work session." }], isError: true };
      }
      return {
        content: [{ type: "text" as const, text: observation.output || `PTY ${observation.binding.status}; no retained output in this range.` }],
        structuredContent: {
          sessionId,
          processSessionId,
          agentName: observation.binding.agentName,
          processGeneration: observation.binding.processGeneration,
          status: observation.binding.status,
          running: observation.running,
          output: observation.output,
          outputCursor: observation.outputCursor,
          oldestAvailableCursor: observation.oldestAvailableCursor,
          outputTruncated: observation.outputTruncated,
          exitCode: observation.exitCode,
          signal: observation.signal,
        },
      };
    },
  );

  registerAppTool(
    server,
    "get_workspace_session_surface",
    {
      title: "Get workspace session surface",
      description: "Return a compact batch projection for the workspace session picker. It includes current lifecycle, review identity, pending counts, and event cursors without loading diffs or replaying event history. Fetch get_work_session_snapshot lazily for the selected session.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID to scope the session surface."),
        limit: z.number().int().min(1).max(200).optional().default(50),
        filter: z.enum(["all", "pending_review", "stale_pending_review", "live"]).optional().default("all"),
        afterUpdatedAt: z.string().optional().describe("Return sessions strictly older than this updatedAt cursor."),
        afterSessionId: z.string().optional().describe("Tie-breaker for afterUpdatedAt; use the last sessionId from the previous page."),
      },
      outputSchema: {
        lastSeq: z.number(),
        sessions: z.array(z.object({
          sessionId: z.string(),
          workspaceSessionId: z.string(),
          status: z.string(),
          lifecycle: z.string(),
          runtimeState: z.string(),
          title: z.string().optional(),
          submittedBy: z.string(),
          updatedAt: z.string(),
          runId: z.string().optional(),
          lastHeartbeatAt: z.string().optional(),
          hasMission: z.boolean(),
          missionStatus: z.string().optional(),
          missionCycleNumber: z.number().optional(),
          missionMaxCycles: z.number().optional(),
          lastSeq: z.number(),
          submissionCount: z.number(),
          unresolvedMessageCount: z.number(),
          pendingApprovalCount: z.number(),
          latestSubmission: z.object({
            submissionId: z.string(),
            submissionNumber: z.number(),
            status: z.string(),
            additions: z.number(),
            removals: z.number(),
            diffSha256: z.string().optional(),
            reviewEpoch: z.number().optional(),
          }).optional(),
          latestFeedback: z.object({
            id: z.string(),
            submissionId: z.string().optional(),
            verdict: z.string(),
            comments: z.string().optional(),
            reviewerId: z.string().optional(),
          }).optional(),
          openMessages: z.array(z.object({
            messageId: z.string(),
            kind: z.string(),
            title: z.string().optional(),
            bodyPreview: z.string().optional(),
            runId: z.string().optional(),
            createdAt: z.string(),
          })).optional(),
        })),
        operationalQualification: z.object({
          buildId: z.string(),
          toolSurfaceVersion: z.string(),
          deploymentProfile: z.string().optional(),
          qualified: z.boolean(),
          items: z.array(z.object({
            kind: z.string(),
            required: z.boolean(),
            state: z.enum(["qualified", "missing", "stale", "unavailable"]),
            availableToExecute: z.boolean(),
            expectedSubjectFingerprint: z.string(),
            receiptId: z.string().optional(),
            reason: z.string().optional(),
          })),
        }).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, limit, filter, afterUpdatedAt, afterSessionId }) => {
      if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "get_workspace_session_surface");
      }
      const startedAt = performance.now();
      try {
        // Conversation-scoped reviewers receive only their own work-session
        // projection. An ownerless reviewer intentionally retains the global
        // review surface for operational recovery.
        const authority = resolveReviewerAuthority({
          principalRole: config.principalRole,
          connectionContext: config.connectionContext,
        });
        if (authority.kind === "none") {
          return { content: [{ type: "text" as const, text: reviewerAuthorityErrorText(authority) }], isError: true as const };
        }
        const owner = authority.kind === "global_recovery" ? undefined : liveOwnerContextId(config);
        const principal = authority.kind === "global_recovery" ? undefined : livePrincipalId(config);
        const readSurface = () => {
          const base = {
            lastSeq: config.workSessions.getWorkspaceEventCursor(workspaceId),
            sessions: config.workSessions.getWorkspaceSessionSurface(
              workspaceId,
              limit,
              filter,
              afterUpdatedAt && afterSessionId ? { updatedAt: afterUpdatedAt, sessionId: afterSessionId } : undefined,
              owner,
              principal,
            ),
          };
          if (!config.db) return base;
          try {
            const buildMeta = readBuildIdentity(join(dirname(fileURLToPath(import.meta.url)), "..", "build-meta.json"));
            const buildId = buildMeta.buildId ?? process.env.KONTROL_EXPECTED_BUILD_ID ?? "dev";
            const qualCtx = resolveQualificationContext({
              serverConfig: config.serverConfig,
              workspaceSessionId: workspaceId,
            });
            const operationalQualification = evaluateOperationalQualification({
              db: config.db,
              buildIdentity: { buildId, workspaceAppBuildId: buildMeta.workspaceAppBuildId },
              toolSurfaceVersion: mcpServerVersionFromBuildMeta(buildMeta) ?? buildMeta.toolSurfaceVersion ?? "",
              ...qualCtx,
            });
            return { ...base, operationalQualification };
          } catch {
            return base;
          }
        };
        const surface = config.db
          ? config.db.sqlite.transaction(readSurface)()
          : readSurface();
        return {
          content: [{ type: "text" as const, text: `${surface.sessions.length} workspace session surface entr${surface.sessions.length === 1 ? "y" : "ies"}.` }],
          structuredContent: surface,
        };
      } finally {
        config.onPhaseTiming?.("workspace.surface_query", performance.now() - startedAt);
      }
    },
  );

  registerAppTool(
    server,
    "list_active_work_sessions",
    {
      title: "List live work sessions",
      description: "List live worker sessions (optionally scoped to a workspace) for WebUI rehydration. Awaiting-review, detached, stale, and archived work is returned through its dedicated recovery/review listing instead of being presented as currently running.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Optional workspace ID to scope the listing. Omit only when the user explicitly asks to view all sessions across all workspaces."),
      },
      outputSchema: {
        sessions: z.array(z.object({
          sessionId: z.string(),
          workspaceSessionId: z.string(),
          status: z.string(),
          title: z.string().optional(),
          submittedBy: z.string(),
          runId: z.string().optional(),
          submissionCount: z.number(),
          lastSeq: z.number(),
          updatedAt: z.string(),
          hasMission: z.boolean(),
          missionStatus: z.string().optional(),
          missionCycleNumber: z.number().optional(),
          missionMaxCycles: z.number().optional(),
          lifecycle: z.string(),
          runtimeState: z.string(),
        })),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "list_active_work_sessions");
      }
      const authorityDenial = reviewerAuthorityDenial(config);
      if (authorityDenial) return authorityDenial;
      const owner = liveOwnerContextId(config);
      const surface = config.workSessions.getWorkspaceSessionSurface(workspaceId, 50, "live", undefined, owner, livePrincipalId(config));
      const mapped = surface.map((s) => {
        return {
          sessionId: s.sessionId,
          workspaceSessionId: s.workspaceSessionId,
          status: s.status,
          title: s.title,
          submittedBy: s.submittedBy,
          runId: s.runId,
          submissionCount: s.submissionCount,
          lastSeq: s.lastSeq,
          updatedAt: s.updatedAt,
          hasMission: s.hasMission,
          missionStatus: s.missionStatus,
          missionCycleNumber: s.missionCycleNumber,
          missionMaxCycles: s.missionMaxCycles,
          lifecycle: s.lifecycle,
          runtimeState: s.runtimeState,
        };
      });
      const text = mapped.length === 0
        ? "No active work sessions."
        : `${mapped.length} active session(s):\n${mapped.map((s) => `  ${s.sessionId} [${s.status}] ${s.title ?? "untitled"} — updated ${s.updatedAt}`).join("\n")}`;

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { sessions: mapped },
      };
    },
  );

  registerMutationAppTool(
    server,
    "handoff_work_session",
    {
      title: "Hand off work session to another agent",
      description: "Request reassignment of an in-flight work session to a different registered coding agent for the NEXT bounded continuation. The currently running worker is not force-interrupted; the destination transition occurs when the next continuation is dispatched. The session, workspace, mission, submissions, and review history are preserved. Only one unresolved handoff may exist at a time.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID to hand off."),
        toAgent: z.string().describe("Name of the target registered agent (role=agent)."),
        reason: z.string().optional().describe("Why the session is being handed off (recorded)."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { sessionId: z.string(), fromAgent: z.string().optional(), toAgent: z.string(), status: z.string(), transferId: z.string().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId, toAgent, reason, clientMutationId }) => {
      if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "handoff_work_session");
      }
      const access = requireWorkSessionMutation(config, sessionId);
      if (access) return access;
      const result = await createWorkSessionHandoffService(config).requestHandoff({
        sessionId, toAgent, reason,
        // Scope the logical key to the authenticated caller so one principal's
        // key can never replay another's transfer.
        idempotencyKey: clientMutationId ? `mcp:${livePrincipalId(config) ?? config.principalId ?? "anon"}:${clientMutationId}` : undefined,
      });
      if (!result.ok) {
        const prefix = result.code === "handoff_in_progress"
          ? "[handoff_in_progress] "
          : result.code === "handoff_too_late"
            ? "[handoff_too_late] "
            : "";
        return { content: [{ type: "text" as const, text: `${prefix}${result.message}` }], isError: true };
      }
      if (result.status === "unchanged") {
        return {
          content: [{ type: "text" as const, text: `Session already assigned to ${toAgent}.` }],
          structuredContent: { sessionId, fromAgent: result.fromAgent, toAgent, status: "unchanged" },
        };
      }
      return {
        content: [{ type: "text" as const, text: `Handoff ${result.transferId} requested for session ${sessionId}, from ${result.fromAgent} to ${result.toAgent}. The transfer is not complete until the source is quiesced and the destination accepts its first attempt.` }],
        structuredContent: { sessionId, fromAgent: result.fromAgent, toAgent: result.toAgent, status: "requested", transferId: result.transferId },
      };
    },
  );

  registerMutationAppTool(
    server,
    "cancel_work_session",
    {
      title: "Cancel work session",
      description: "Abandon a work session. Transitions status to cancelled, wakes blocked waiters, supersedes pending continuations, and requests remote worker cancellation.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID to cancel."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), sessionId: z.string(), remoteCancellation: z.unknown().optional() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId }) => {
      if (config.principalRole !== "reviewer" && config.principalRole !== "worker") {
        return forbidden(config.principalRole, "cancel_work_session");
      }
      const access = requireWorkSessionMutation(config, sessionId);
      if (access) return access;
      const session = config.workSessions.get(sessionId);
      if (!session) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const bind = assertWorkerSessionBinding(config, sessionId);
      if (bind) return bind;

      const cancellation = config.reviewWorkflow.cancelSession({ sessionId });
      const supervisor = config.supervisorRuns?.getByWorkSession(sessionId);
      if (supervisor) config.supervisorRuns?.transition({ id: supervisor.id, expectedStatus: supervisor.status, expectedRevision: supervisor.revision, nextStatus: "cancelled" });
      const run = config.agentRegistry.getRunByWorkSessionId(sessionId);
      let remoteCancellation = run
        ? await cancelRemoteRun(config, run)
        : { acknowledged: false, error: "No correlated ACP run" };
      const latestAttempt = run ? config.agentRegistry.getLatestDispatchAttemptForRun?.(run.runId) : undefined;
      // K-REV-085: Missing remoteRunId is NEVER proof of worker absence on its own.
      // Require either confirmed non-dispatch (explicit unstarted/rejected attempt)
      // or an authoritative HTTP 404 confirming remote absence for a known remoteRunId.
      const confirmedNotDispatched = Boolean(
        run
        && !run.remoteRunId
        && latestAttempt
        && ["unstarted", "rejected"].includes(latestAttempt.status),
      );
      const confirmedRemote404 = Boolean(
        run
        && run.remoteRunId
        && !remoteCancellation.acknowledged
        && remoteCancellation.status === 404,
      );
      if (!run || confirmedNotDispatched || confirmedRemote404) {
        if (run && !["completed", "failed", "cancelled", "approved"].includes(run.status)) {
          config.agentRegistry.updateRun(run.runId, {
            status: "cancelled",
            errorMessage: remoteCancellation.error ?? "no live worker remained",
            finishedAt: new Date().toISOString(),
            workerLeaseUntil: null,
          });
        }
        config.reviewWorkflow.finalizeCancellation({
          sessionId,
          reason: confirmedNotDispatched ? "dispatch confirmed unstarted" : "no live worker remained",
          ...(run
            ? {
                terminalProof: confirmedNotDispatched
                  ? {
                      kind: "confirmed_not_dispatched" as const,
                      runId: run.runId,
                      ...(latestAttempt?.dispatchIdempotencyKey ? { dispatchIdempotencyKey: latestAttempt.dispatchIdempotencyKey } : {}),
                    }
                  : {
                      kind: "remote_absent_confirmed" as const,
                      runId: run.runId,
                      statusCode: 404,
                    },
              }
            : {}),
        });
        remoteCancellation = { ...remoteCancellation, acknowledged: true };
      }
      return {
        content: [{ type: "text" as const, text: `Session ${sessionId} ${config.workSessions.get(sessionId)?.status ?? cancellation.status}.${remoteCancellation.acknowledged ? " Remote worker cancellation requested." : ""}` }],
        structuredContent: { status: config.workSessions.get(sessionId)?.status ?? cancellation.status, sessionId, remoteCancellation },
      };
    },
  );

  registerAppTool(
    server,
    "inspect_historical_work_session",
    {
      title: "Inspect historical unrouted work-session recovery",
      description: "Classify an unrouted historical work session into one of five safe operator dispositions (attach_authorized_route, recover_execution_ownership, checkpoint_evidence_unavailable, abandon_or_archive, or preserve_fence_requires_resolution).",
      inputSchema: {
        sessionId: z.string().describe("Historical work session ID to inspect."),
      },
      outputSchema: {
        workSessionId: z.string(),
        sessionStatus: z.string(),
        hasActiveReviewRoute: z.boolean(),
        disposition: z.enum([
          "not_applicable",
          "attach_authorized_route",
          "recover_execution_ownership",
          "checkpoint_evidence_unavailable",
          "abandon_or_archive",
          "preserve_fence_requires_resolution",
        ]),
        recommendedAction: z.string(),
        fencePreserved: z.boolean(),
        details: z.record(z.string(), z.unknown()),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "inspect_historical_work_session");
      const access = requireWorkSessionRead(config, sessionId);
      if (access) return access;
      if (!config.db) return { content: [{ type: "text" as const, text: "Database handle unavailable." }], isError: true };
      const report = classifyHistoricalWorkSessionRecovery(config.db, sessionId);
      if (!report) return { content: [{ type: "text" as const, text: `Work session ${sessionId} not found.` }], isError: true };
      return {
        content: [{ type: "text" as const, text: `Historical recovery for ${sessionId}: disposition=${report.disposition}. ${report.recommendedAction}` }],
        structuredContent: report as unknown as Record<string, unknown>,
      };
    },
  );

  registerMutationAppTool(
    server,
    "resolve_historical_work_session",
    {
      title: "Resolve historical unrouted work session",
      description: "Explicitly abandon/archive a stale unowned historical work session, or reconcile dead historical execution ownership when the agent identity is gone and worker leases have expired. Never replays uncertain dispatches.",
      inputSchema: {
        sessionId: z.string().describe("Historical work session ID."),
        action: z.enum(["abandon_archive", "reconcile_dead_execution", "reconcile_historical_participant"]).describe("Explicit operator disposition action."),
        confirmNoLiveExecution: z.boolean().optional().describe("Required (true) for reconcile_dead_execution after verifying no live process remains."),
        participantId: z.string().min(1).optional().describe("Required for reconcile_historical_participant: exact bound participant_id."),
        cancellationIntentId: z.string().min(1).optional().describe("Required for reconcile_historical_participant when a cancellation intent exists."),
        assignmentId: z.string().min(1).optional().describe("Required for reconcile_historical_participant when the claim has a non-null assignment_id."),
        executionGeneration: z.number().int().positive().optional().describe("Optional exact execution_generation binding for reconcile_historical_participant."),
        evidenceClass: z.enum(["observed_remote_termination", "operator_attestation"]).optional().describe("Required for reconcile_historical_participant: distinguishes independently observed termination evidence from operator attestation."),
        observedEvidenceRef: z.string().min(4).max(500).optional().describe("Required when evidenceClass=observed_remote_termination."),
        authorizationConfirmationId: z.string().min(4).max(200).optional().describe("Required for reconcile_historical_participant: explicit authenticated operator authorization confirmation ID."),
        confirmParticipantExecutionAbsent: z.boolean().optional().describe("Required (true) for reconcile_historical_participant after independently establishing remote participant execution absence."),
        absenceEvidence: z.string().min(12).max(2000).optional().describe("Required for reconcile_historical_participant: complete evidence of participant execution absence."),
        reason: z.string().min(4).max(500).describe("Operator audit reason for abandoning/archiving or reconciling the historical session."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        workSessionId: z.string(),
        previousDisposition: z.string(),
        status: z.string(),
        reconciledRunIds: z.array(z.string()).optional(),
        partialReconciliation: z.boolean().optional(),
        evidenceClass: z.enum(["observed_remote_termination", "operator_attestation"]).optional(),
        recoveryEventId: z.string().optional(),
        evidenceSha256: z.string().optional(),
        alreadyReconciled: z.boolean().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({
      sessionId,
      action,
      confirmNoLiveExecution,
      participantId,
      cancellationIntentId,
      assignmentId,
      executionGeneration,
      evidenceClass,
      observedEvidenceRef,
      authorizationConfirmationId,
      confirmParticipantExecutionAbsent,
      absenceEvidence,
      reason,
    }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "resolve_historical_work_session");
      const access = requireWorkSessionMutation(config, sessionId);
      if (access) return access;
      if (!config.db) return { content: [{ type: "text" as const, text: "Database handle unavailable." }], isError: true };
      const report = classifyHistoricalWorkSessionRecovery(config.db, sessionId);
      if (!report) return { content: [{ type: "text" as const, text: `Work session ${sessionId} not found.` }], isError: true };
      if (action === "reconcile_historical_participant") {
        if (!participantId || !absenceEvidence || !evidenceClass || !authorizationConfirmationId) {
          return {
            content: [{
              type: "text" as const,
              text: "reconcile_historical_participant requires participantId, evidenceClass, authorizationConfirmationId, and absenceEvidence.",
            }],
            isError: true,
          };
        }
        const reconciled = reconcileHistoricalParticipantFence({
          database: config.db,
          workSessionId: sessionId,
          participantId,
          cancellationIntentId,
          assignmentId,
          executionGeneration,
          evidenceClass,
          observedEvidenceRef,
          authorizationConfirmationId,
          confirmParticipantExecutionAbsent: confirmParticipantExecutionAbsent === true,
          absenceEvidence,
          reason,
          operatorPrincipalId: config.principalId ?? "reviewer",
        });
        if (!reconciled.ok) {
          return {
            content: [{ type: "text" as const, text: reconciled.reason ?? `Refused to reconcile historical participant fence for ${sessionId}.` }],
            isError: true,
          };
        }
        config.reviewWorkflow.cancelSession({ sessionId, reason: `operator_reconciled_historical_participant: ${reason}` });
        config.reviewWorkflow.finalizeCancellation({ sessionId, reason: `operator_reconciled_historical_participant: ${reason}` });
        const finalStatus = config.workSessions.get(sessionId)?.status ?? "cancelled";
        return {
          content: [{
            type: "text" as const,
            text: `Reconciled historical participant fence for ${sessionId} (status=${finalStatus}, evidenceClass=${reconciled.evidenceClass ?? evidenceClass}, event=${reconciled.recoveryEventId ?? "n/a"}${reconciled.alreadyReconciled ? ", idempotent" : ""}).`,
          }],
          structuredContent: {
            workSessionId: sessionId,
            previousDisposition: report.disposition,
            status: finalStatus,
            partialReconciliation: finalStatus !== "cancelled",
            ...(reconciled.evidenceClass ? { evidenceClass: reconciled.evidenceClass } : {}),
            ...(reconciled.recoveryEventId ? { recoveryEventId: reconciled.recoveryEventId } : {}),
            ...(reconciled.evidenceSha256 ? { evidenceSha256: reconciled.evidenceSha256 } : {}),
            alreadyReconciled: Boolean(reconciled.alreadyReconciled),
          },
        };
      }
      if (action === "reconcile_dead_execution") {
        const aliveAgentIds = new Set(config.agentRegistry.listAlive().map((agent) => agent.id));
        const reconciled = reconcileDeadHistoricalExecution({
          database: config.db,
          workSessionId: sessionId,
          aliveAgentIds,
          confirmNoLiveExecution: confirmNoLiveExecution === true,
          reason,
        });
        if (!reconciled.ok) {
          return {
            content: [{ type: "text" as const, text: reconciled.reason ?? `Refused to reconcile work session ${sessionId}.` }],
            isError: true,
          };
        }
        config.reviewWorkflow.cancelSession({ sessionId, reason: `operator_reconciled_dead_execution: ${reason}` });
        config.reviewWorkflow.finalizeCancellation({
          sessionId,
          reason: `operator_reconciled_dead_execution: ${reason}`,
          terminalProof: {
            kind: "operator_historical_recovery",
            reason,
          },
        });
        const finalStatus = config.workSessions.get(sessionId)?.status ?? "cancelled";
        const partial = Boolean(reconciled.partialReconciliation || finalStatus !== "cancelled");
        return {
          content: [{
            type: "text" as const,
            text: partial
              ? `Partially reconciled dead ACP execution for ${sessionId} (${reconciled.reconciledRunIds.length} run(s) marked cancelled; session remains ${finalStatus} due to unresolved external participant fence).`
              : `Reconciled dead historical execution for ${sessionId} (${finalStatus}; ${reconciled.reconciledRunIds.length} run(s) marked cancelled).`,
          }],
          structuredContent: {
            workSessionId: sessionId,
            previousDisposition: report.disposition,
            status: finalStatus,
            reconciledRunIds: reconciled.reconciledRunIds,
            partialReconciliation: partial,
          },
        };
      }
      if (report.disposition === "preserve_fence_requires_resolution" || report.disposition === "recover_execution_ownership") {
        return {
          content: [{ type: "text" as const, text: `Refused: work session ${sessionId} has disposition "${report.disposition}". ${report.recommendedAction}` }],
          isError: true,
        };
      }
      if (report.disposition !== "abandon_or_archive" && report.disposition !== "checkpoint_evidence_unavailable") {
        return {
          content: [{ type: "text" as const, text: `Work session ${sessionId} has disposition "${report.disposition}" and cannot be abandoned via resolve_historical_work_session. ${report.recommendedAction}` }],
          isError: true,
        };
      }
      config.reviewWorkflow.cancelSession({ sessionId, reason: `historical_abandon_archive: ${reason}` });
      config.reviewWorkflow.finalizeCancellation({
        sessionId,
        reason: `historical_abandon_archive: ${reason}`,
        terminalProof: {
          kind: "operator_historical_recovery",
          reason,
        },
      });
      const finalStatus = config.workSessions.get(sessionId)?.status ?? "cancelled";
      return {
        content: [{ type: "text" as const, text: `Historical work session ${sessionId} archived (${finalStatus}) from disposition "${report.disposition}".` }],
        structuredContent: {
          workSessionId: sessionId,
          previousDisposition: report.disposition,
          status: finalStatus,
        },
      };
    },
  );
}
