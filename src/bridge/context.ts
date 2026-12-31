/**
 * Shared typed dependency context and cross-capability helpers
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
export type { LiveWaiterRegistry } from "./shared.js";
import { callRemoteAgent, selectHealthyAgent } from "../acp-gateway.js";
import { deriveStableDispatchKey } from "./dispatch-identity.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { AgentMessageManager } from "../agent-messages.js";
import type { ServerConfig } from "../config.js";
import type { Continuation, ContinuationManager } from "../continuation.js";
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";
import type { MissionLedger } from "../mission-ledger.js";
import type { MutationReceiptStore } from "../mutation-receipts.js";
import type { PrincipalRole } from "../policy-enforcement.js";
import type { ReviewCheckpointManager } from "../review-checkpoints.js";
import type { ReviewWorkflowService } from "../review-workflow.js";
import type { SupervisorRuns } from "../supervisor-runs.js";
import type { WorkSessionManager } from "../work-sessions.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import type { McpQualificationEvidenceJournal } from "../server/mcp-qualification-evidence.js";
import { checkoutLeaseMetadata, compactMissionPacket, reviewedProxyCapabilityDenial, workSessionInstructions } from "./shared.js";
import type { LiveWaiterRegistry } from "./shared.js";
import { createHash } from "node:crypto";
import { workSessionDispatchBlockReason } from "../work-sessions/types.js";
import { createPacketBuilder } from "../supervisor/packet.js";
export {
  criterionUpdateSchema,
  findingSchema,
  findingUpdateSchema,
  missionCriterionSchema,
  runtimeProbeSchema,
  supervisedMissionOptionsSchema,
  workOrderSchema,
} from "./schemas/mission.js";

export interface BridgeConfig {
  /** Shared SQLite handle used for atomic snapshot+cursor reads. */
  db?: DatabaseHandle;
  workspaces: WorkspaceRegistry;
  workSessions: WorkSessionManager;
  reviewCheckpoints: ReviewCheckpointManager;
  processSessions?: import("../process-sessions.js").ProcessSessionManager;
  agentRegistry: AgentRegistryManager;
  eventStore: EventStore;
  continuationManager: ContinuationManager;
  /** Authoritative review state machine; both transports must use it. */
  reviewWorkflow: ReviewWorkflowService;
  dispatchOutbox?: DispatchOutbox;
  missionLedger?: MissionLedger;
  supervisorRuns?: SupervisorRuns;
  modelDecisions?: import("../supervisor-model/decision-store.js").SupervisorModelDecisionStore;
  webuiProjectService?: import("../webui-projects/service.js").WebUiProjectService;
  webuiReviewBootstrap?: import("../webui-projects/types.js").WebUiReviewBootstrap;
  onSupervisorResume?: (workSessionId: string) => void;
  /**
   * K-REV (B1): invoked after a committed participant revocation so active
   * transports admitted under that principal are terminated without waiting
   * for a new request from the revoked participant.
   */
  onParticipantRevoked?: (participantId: string) => void;
  /**
   * K-REV (B1): invoked after a committed external reviewer enrollment
   * revocation so active transports admitted under that enrollment are
   * terminated without waiting for a new request.
   */
  onExternalEnrollmentRevoked?: (enrollmentId: string) => void;
  /** Durable agent→WebUI messages/artifacts (clarifications, blockers, findings). */
  agentMessages?: AgentMessageManager;
  /** Pending approval requests for tools/commands that require human approval. */
  approvalRequests?: ReturnType<typeof import("../approval-requests.js").createApprovalRequestManager>;
  /** Canonical approval-presentation metadata resolver for native-surface `approval.open` projection. */
  resolveApprovalPresentation?: (
    approvalId: string,
    workspaceId?: string,
  ) => import("../native-surface/projector.js").ApprovalPresentationMetadata | undefined;
  knownAgents: Array<{ name: string; url: string; description?: string }>;
  /** P0 #9: outbound adapter credential. */
  adapterSecret?: string;
  /** Server config for skill discovery (P1 #10). */
  serverConfig?: ServerConfig;
  /** Server-owned runtime qualification authority shared across observation admission and receipt verification (K-WAKE-R11-001). */
  runtimeQualificationAuthority?: import("../qualification/runtime-receipts.js").RuntimeQualificationAuthorityContext;
  /**
   * The role of the caller presenting this MCP connection. The WebUI connects
   * as a WebUI reviewer or ordinary MCP client; the coding agent connects as a worker. Role checks
   * on reviewer-only and worker-only tools are enforced server-side so a worker
   * cannot, e.g., self-approve a review or invoke submit_to_coding_agent.
   */
  principalRole?: PrincipalRole;
  /** Stable authenticated principal used to scope durable UI mutation IDs. */
  principalId?: string;
  mutationReceipts?: MutationReceiptStore;
  /** Continuation ID authenticated on this connection, when a dispatched worker reconnects. */
  connectionContinuationId?: string;
  /** Bound work session ID authenticated on this connection, when a dispatched worker reconnects. */
  connectionWorkSessionId?: string;
  /** Live per-connection context; never snapshot it at registration time. */
  connectionContext?: import("../mcp/connection-context.js").ConnectionContext;
  /** Read-only durable PTY binding projection for cold work-session hydration. */
  agentPtyBindingsForWorkSession?: (workSessionId: string) => Array<{
    processSessionId: string;
    agentName: string;
    processGeneration: number;
    outputCursor: number;
    status: string;
    createdAt: string;
    finishedAt?: string;
  }>;
  observeAgentPty?: (input: {
    workSessionId: string;
    processSessionId: string;
    afterCursor?: number;
    maxOutputCharacters?: number;
  }) => {
    output: string;
    outputCursor: number;
    oldestAvailableCursor: number;
    outputTruncated: boolean;
    running: boolean;
    exitCode?: number;
    signal?: string;
    binding: {
      agentName: string;
      processGeneration: number;
      status: string;
      createdAt: string;
      finishedAt?: string;
    };
  } | undefined;
  /** Transport identity used to scope workspace conversation state. */
  connectionMcpSessionId?: string;
  /** Trusted conversation identity used to scope durable work-session reads. */
  connectionConversationId?: string;
  /** Checkout lease nonce authenticated on this worker connection. */
  connectionWorkspaceLeaseNonce?: string;
  /**
   * Tracks which work sessions currently have a live agent parked inside
   * await_review_feedback. The continuation dispatcher consults this so it only
   * re-dispatches (redrives) for DEAD/disconnected agents — a live parked
   * waiter is woken by the feedback event itself, so double-dispatch is
   * suppressed (fixes duplicate-agent launches on changes_requested).
   */
  liveWaiters?: LiveWaiterRegistry;
  /**
   * Optional override for how a continuation is re-dispatched to the coding
   * agent. Used by tests to intercept dispatch; in production the default HTTP
   * callRemoteAgent path runs.
   */
  resumeAgent?: (continuation: Continuation, sessionId: string) => Promise<void>;
  /** Test hook used to exercise cancellation between claim and dispatch. */
  beforeContinuationDispatch?: (continuation: Continuation, sessionId: string) => Promise<void>;
  /** Rolling server diagnostics for expensive bridge phases. */
  onPhaseTiming?: (phase: string, durationMs: number) => void;
  /** Durable one-shot scheduled-job store, shared with the server runtime. */
  scheduledJobs?: import("../scheduling/scheduled-job-store.js").ScheduledJobStore;
  /** Reviewer-only lookup of an uncertain scheduled dispatch; never starts work. */
  reconcileScheduledJob?: (jobId: string) => Promise<import("../scheduling/scheduled-job-store.js").ScheduledJob | undefined>;
  /** Wake the scheduler timer when an earlier durable deadline is introduced. */
  onScheduledJobCreated?: () => void;
  /** Durable review-route/handoff store, shared with review workflow. */
  reviewRoutes?: import("../review-handoff/route-store.js").ReviewRouteStore;
  reviewThreads?: import("../review-thread/thread-store.js").ReviewThreadStore;
  reviewBrowserJobs?: import("../review-thread/reviewer-job-store.js").ReviewerJobStore;
  reviewBrowserController?: import("../review-browser/browser-controller.js").ReviewerBrowserController;
  /** Shared runtime WebUI provider registry injected from the composition root. */
  webuiProviders?: import("../review-browser/provider-driver.js").WebUiProviderRegistry;
  /** Presence signal from the authenticated global-recovery Approval Center. */
  onApprovalAttentionTarget?: (workspaceSessionId: string, available: boolean) => void;
  /** A-004: authenticated attention-target identity registration. */
  onApprovalAttentionTargetIdentity?: (
    workspaceSessionId: string,
    target: { reviewerContextId: string; surfaceInstanceId: string; connectionGeneration: string },
    available: boolean,
  ) => void;
  /** Durable, content-addressed external-host qualification evidence. */
  qualificationEvidence?: McpQualificationEvidenceJournal;
  /** Immutable MCP tool-surface version observed by this server process. */
  toolSurfaceVersion?: string;
  /** Single authoritative per-connection workflow admission evaluator bound by createMcpServer. */
  evaluateWorkflowAdmission?: (
    profile: import("../mcp/tool-catalog-handshake.js").WorkflowProfileId,
    options?: { requiredToolName?: string; requireMissionLedger?: boolean },
  ) => import("../mcp/tool-catalog-handshake.js").WorkflowAdmissionDecision;
}


export async function dispatchAgentTask(
  config: BridgeConfig,
  input: {
    task: string;
    workspaceSessionId: string;
    workSessionId: string;
    agentName?: string;
    expectedAgentId?: string;
    completionPolicy?: "agent_completion" | "reviewer_approval_required" | "webui_approval_required";
    appendSessionInstructions?: boolean;
    clientMutationId?: string;
  },
) {
  const startedAt = performance.now();
  try {
    const selection = await selectHealthyAgent(config.agentRegistry.listAlive(), {
      name: input.agentName,
      role: "agent",
      adapterSecret: config.adapterSecret,
      clientPlatformHint: config.connectionContext?.clientPlatformHint,
    });
    if (!selection.agent) {
      throw new Error(`No healthy ACP agent${input.agentName ? ` named ${input.agentName}` : ""} (role=agent) is registered.`);
    }
    const selectedAgentName = selection.agent.name;
    const wsId = input.workSessionId;
    const session = config.workSessions.get(wsId);
    if (input.expectedAgentId && selection.agent.id !== input.expectedAgentId) {
      throw new Error("The selected worker registration changed after mission preflight; reconcile before dispatch.");
    }
    const blocked = session ? workSessionDispatchBlockReason(session.status) : "Work session no longer exists.";
    if (blocked) throw new Error(blocked);
    const capabilityDenial = reviewedProxyCapabilityDenial(selection.agent, session?.completionPolicy, session?.workflowMode);
    if (capabilityDenial) throw new Error(capabilityDenial);
    const task = input.appendSessionInstructions === false
      ? input.task
      : `${input.task}\n\n${workSessionInstructions(wsId, selection.agent, { task: input.task, taskKind: session?.taskKind, taskContract: session?.taskContract, completionPolicy: session?.completionPolicy })}`;
    const result = await callRemoteAgent(
      {
        agentRegistry: config.agentRegistry,
        workspaces: config.workspaces,
        workSessions: config.workSessions,
        eventStore: config.eventStore,
        adapterSecret: config.adapterSecret,
      },
      {
        agentUrl: selection.agent.url,
        agentName: selectedAgentName,
        agentId: selection.agent.id,
        task,
        workspaceSessionId: input.workspaceSessionId,
        workSessionId: wsId,
        dispatchIdempotencyKey: deriveStableDispatchKey(config.agentRegistry, config.agentRegistry.getRunByWorkSessionId(wsId)?.runId, {
          workSessionId: wsId,
          intentId: input.clientMutationId ?? "initial",
          feedbackEpoch: config.workSessions.get(wsId)?.reviewEpoch ?? 0,
          latestFeedbackId: config.workSessions.get(wsId)?.latestFeedback?.id,
          agentId: selection.agent.id,
          task,
        }),
        existingRunId: config.agentRegistry.getRunByWorkSessionId(wsId)?.runId,
        ...checkoutLeaseMetadata(config, wsId),
        mode: "async",
        fireAndForget: true,
      },
    );
    return { result, workSessionId: wsId, agentName: selectedAgentName };
  } finally {
    config.onPhaseTiming?.("acp.dispatch_startup", performance.now() - startedAt);
  }
}

export async function waitForSupervisorCheckpoint(config: BridgeConfig, workSessionId: string, afterSeq: number, expectedReviewEpoch?: number, timeoutMs = 120_000) {
  const event = await config.eventStore.waitForMatchingEventAfter(
    workSessionId,
    afterSeq,
    (candidate) => {
      if (candidate.type === "review.submitted") {
        const epoch = Number(candidate.payload?.reviewEpoch ?? 0);
        return expectedReviewEpoch === undefined || epoch >= expectedReviewEpoch;
      }
      return [
        "approval.requested",
        "agent.run.failed",
        "agent.run.failed_protocol",
        "agent.run.rejected",
        "agent.run.cancelled",
      ].includes(candidate.type);
    },
    timeoutMs,
  );
  return {
    status: event ? "checkpoint" : "pending",
    eventType: event?.type,
    nextSeq: event?.seq ?? afterSeq,
    packet: event ? await supervisorPacket(config, workSessionId) : undefined,
  };
}

export async function supervisorPacket(config: BridgeConfig, workSessionId: string, detail: "summary" | "current" | "full" = "summary") {
  return createPacketBuilder(config).build(workSessionId, detail);
}

/**
 * P0-1: Derived strictly from server-authenticated connection state, never from
 * conversation IDs, clientInfo, browser DOM, or model name.
 */
export function isAutomatedWebUiReviewer(
  config: Pick<BridgeConfig, "connectionContext">,
  deliveryScopedClient = false,
): boolean {
  // K-WAKE-R2-005: Mutually exclusive external invocation reviewer profile is
  // distinct from the native-CDP browser reviewer profile.
  if (
    config.connectionContext?.effectiveMcpProfile === "external_invocation_reviewer"
    || config.connectionContext?.authSource === "external_reviewer_token"
  ) {
    return false;
  }
  return config.connectionContext?.webuiAutomation === true
    || config.connectionContext?.authSource === "webui_reviewer_token"
    || deliveryScopedClient;
}

/**
 * Rejects automated WebUI reviewer connections on tools outside their narrow
 * settlement aperture (admin, dispatch, mission-control, scheduling, policy approval).
 */
export function requireNonAutomatedReviewer(
  config: Pick<BridgeConfig, "connectionContext">,
  toolName: string,
) {
  if (!isAutomatedWebUiReviewer(config)) return undefined;
  return {
    content: [{
      type: "text" as const,
      text: `Forbidden: automated WebUI reviewer is not authorized to invoke "${toolName}". Use the narrow settlement tool for this delivery.`,
    }],
    isError: true,
  };
}

/**
 * Resolves the authoritative actor kind for supervisor-phase mutation checks (P0-2).
 */
export function resolveSupervisorActorKind(
  config: Pick<BridgeConfig, "connectionContext" | "principalRole">,
  deliveryScopedClient = false,
): import("../supervisor/action-authority.js").SupervisorActorKind {
  const role = config.connectionContext?.authenticatedRole ?? config.principalRole;
  if (role === "worker") return "worker";
  if (isAutomatedWebUiReviewer(config, deliveryScopedClient)) return "webui_automation";
  if (role === "reviewer") return "authenticated_human_reviewer";
  return "owner";
}
