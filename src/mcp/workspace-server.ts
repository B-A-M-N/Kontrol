/**
 * MCP server composition (P1.3): createMcpServer wires the shared envelope
 * and registers the workspace app resources, workspace tools, codex process
 * tools, policy tools, and ACP bridge tools. The registration bodies live in
 * tools/*.ts; the execution envelope in tool-envelope.ts; shared helpers in
 * the focused modules re-exported below. HTTP transport admission and session
 * lifecycle remain in src/server.ts.
 */
import { performance } from "node:perf_hooks";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { ListToolsRequestSchema } from "@modelcontextprotocol/core";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import type { ServerConfig } from "../config.js";
import type { GoalStore } from "../goal-store.js";
import { assertAllowedPath, expandHomePath } from "../roots.js";
import { peerGrantsRoot, peerPrincipalFromDescriptor } from "../peer/principal.js";
import { getPeerJobStore } from "../peer/jobs/store.js";
import { enforcePeerJobsCap, MAX_INSTRUCTION_BYTES, normalizeAllowedOutputs } from "../peer/jobs/service.js";
import type { PolicyEngine } from "../policy.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import type { createReviewCheckpointManager } from "../review-checkpoints.js";
import type { createWorkSessionManager } from "../work-sessions.js";
import { createSupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import type { ProcessSessionManager } from "../process-sessions.js";
import type { WorkSessionManager } from "../work-sessions.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { EventStore } from "../event-log.js";
import type { ContinuationManager } from "../continuation.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { createApprovalRequestManager } from "../approval-requests.js";
import type { createMissionLedger } from "../mission-ledger.js";
import type { createAgentMessageManager } from "../agent-messages.js";
import type { createSupervisorRuns } from "../supervisor-runs.js";
import type { MutationReceiptStore } from "../mutation-receipts.js";
import type { ReviewWorkflowService } from "../review-workflow.js";
import type { LiveWaiterRegistry } from "../bridge/shared.js";
import type { DatabaseHandle } from "../db/client.js";
import { installCachedToolList, installToolListFilter, observeToolListDescriptors, toolListDescriptorCacheKey } from "../mcp-tool-list-cache.js";
import {
  buildServerAdvertisedCatalog,
  evaluateRoleCatalogCapabilities,
  evaluateToolCatalogAcknowledgement,
  evaluateWorkflowAdmission,
  fingerprintToolCatalog,
  TOOL_CATALOG_ACK_METHOD,
  TOOL_CATALOG_ACK_CAPABILITY,
  ToolCatalogAcceptedNotificationSchema,
  type HostConfirmedCatalog,
  type ServerAdvertisedCatalog,
  type ToolCatalogAcknowledgementCoverage,
  type ToolCatalogFingerprint,
  type WorkflowProfileId,
} from "./tool-catalog-handshake.js";
import { evaluateProtocolContractCoverage } from "./protocol-contract-registry.js";
import { getMcpEventsCapabilityAdvertisement } from "../server/mcp-events-handler.js";
import {
  NATIVE_SURFACE_CAPABILITY,
  parseNativeSurfaceCapability,
  registerNativeSurfaceTools,
  serverNativeSurfaceCapabilityAdvertisement,
} from "../native-surface/index.js";
import {
  registerPolicyTools,
  resolveApprovalPresentationForNativeSurface,
  type PolicyToolConfig,
} from "../policy-tools.js";
import { registerPeerStatusTool } from "../peer/peer-tools.js";
import { registerIngressManagementTool } from "../ingress/ingress-tools.js";
import { registerBridgeToolsFront, registerBridgeToolsBack } from "../acp-bridge.js";
// P1.3 decomposition: shared helpers live in focused modules. The names are
// re-exported below so existing importers of ./mcp/workspace-server.js keep
// working unchanged.
import {
  cachedServerInstructions,
  toolNames,
  assertRequiredInspectionTools,
  readMcpToolSurface,
} from "./tool-names.js";
import { createToolEnvelope } from "./tool-envelope.js";
import { readMcpServerVersion } from "./tool-logging.js";
import { registerWorkspaceAppResources } from "./tools/resources.js";
import { registerWorkspaceTools } from "./tools/workspace.js";
import { registerGoalTools } from "./tools/goals.js";
import { registerProcessControlTools, registerProcessPollingTool } from "./tools/process.js";
import type { ConnectionContext } from "./connection-context.js";
import { mcpOwnerContextId } from "./owner-context.js";
import { peerAllowedToolNames, peerToolProfileKey } from "../peer/tool-profile.js";
import { authorizeParticipantOperation } from "../participants/authorization-service.js";
import { evaluateParticipantToolBoundary } from "../participants/tool-authority-contract.js";
import { currentParticipantRequest, runWithParticipantRequest } from "./participant-request-context.js";
import { stripInjectedEnvelope, withExecutionEnvelopeSchema } from "../participants/execution-envelope-schema.js";
import { allowedToolsForParticipantCapabilities } from "../participants/capability-policy.js";
import { createParticipantStore } from "../participants/store.js";

// Public re-exports: ./mcp/workspace-server.js remains the import surface.
export { constantTimeStringEqual, degradedAuditSnapshot, requestLogFields, readMcpServerVersion, readPackageVersion } from "./tool-logging.js";
export { mcpRequestContext, type McpRequestContext } from "./request-context.js";
export { type Transport } from "./transport.js";
export {
  WorkspaceMutationBlockedError,
  isWorkspaceMutationBlockedError,
} from "./mutation-barrier.js";
export { type ConnectionContext, processSessionOwnerId } from "./connection-context.js";

// The descriptor cache observes the public tools/list handler registration;
// catalog fingerprints come from the exact descriptor response.
const toolListDescriptorCache = new Map<string, Promise<unknown>>();
const TOOL_LIST_DESCRIPTOR_CACHE_MAX_ENTRIES = 256;
const PEER_JOB_WORKSPACE_RESERVATION_MS = 100 * 365 * 24 * 60 * 60 * 1000;
// Bounded worker relay set for PTY-review-credential connections: review
// submission/feedback plus agent messaging. Reviewer-only tools and the
// general worker catalog stay out; add nothing here without a contract test.
const PTY_RELAY_TOOL_NAMES = new Set([
  "submit_for_review",
  "await_review_feedback",
  "post_agent_message",
  "await_agent_reply",
]);
const WORKER_CONTROL_TOOL_NAMES = new Set([
  "post_agent_message",
  "await_agent_reply",
  "ack_agent_reply",
]);

/**
 * Canonical capability profile for general authenticated worker connections
 * (`authenticatedRole === "worker"` / `effectiveMcpProfile === "worker"` without
 * a narrower PTY-review or worker-control binding). Retains implementation,
 * inspection, testing, review submission, feedback consumption, audit coverage,
 * and worker-side agent messaging while excluding reviewer approval, mission
 * administration, work-session creation, delegation, policy approval, and
 * project/system administration tools.
 */
export const GENERAL_WORKER_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Bound workspace access & structured inspection
  "open_workspace",
  "read",
  "grep",
  "glob",
  "ls",
  "git_status",
  "git_log",
  "git_diff",
  "git_show",
  "show_changes",
  // Workspace mutation & bounded execution
  "write",
  "edit",
  "staged_file_write",
  "apply_patch",
  "bash",
  "exec_command",
  "write_stdin",
  "poll_process",
  // Read-only skills & goals
  "search_skills",
  "get_goal",
  // Worker-side work-session, review, continuation, audit & messaging
  // (acknowledge_acp_run_output is excluded: workers must never self-acknowledge their own run output)
  "get_work_session",
  "get_work_result",
  "get_acp_run_output",
  "submit_for_review",
  "await_review_feedback",
  "check_review_status",
  "update_audit_coverage",
  "post_agent_message",
  "await_agent_reply",
  "ack_agent_reply",
  "get_pending_agent_replies",
  "list_agent_messages",
  "get_continuation_prompt",
]);

/**
 * P0.13 / P0.19: Narrow capability profile for automated WebUI semantic
 * reviewers/supervisors (`authSource === "webui_reviewer_token"`, `webuiAutomation === true`).
 * Keeps the entire host-visible catalog tiny (13 tools << 55) while omitting all
 * workspace lifecycle, mutation, shell, policy-approval, project-admin, browser-admin,
 * scheduling, and agent-dispatch tools.
 */
export const WEBUI_AUTOMATION_TOOL_NAMES = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "git_status",
  "git_log",
  "git_diff",
  "git_show",
  "get_review_submission",
  "get_supervisor_decision_input",
  "resolve_agent_message",
  "provide_review_feedback",
  "submit_supervisor_decision",
  "acknowledge_human_approval_notice",
]);

/**
 * K-WAKE-006: Narrow invocation-scoped external reviewer catalog for scheduled
 * and event-driven reviewers. Never exposes shell, arbitrary writes, agent
 * dispatch, policy approvals, or administrative operations.
 */
import { CANONICAL_INVOCATION_REVIEWER_TOOL_NAMES } from "../reviewer-invocation/catalog-descriptor.js";

/**
 * Corrective Review 95884e88 Item 5: Narrow scoped client profile
 * (`effectiveMcpProfile === "origin_recovery"` / header `x-kontrol-mcp-profile: origin_recovery`)
 * guaranteeing that even severely capped MCP hosts can discover and invoke
 * transfer invitation acceptance (`accept_origin_transfer_invitation`),
 * one-time rebind redemption (`redeem_origin_credential`), and return-inbox
 * recovery (`resume_review_work`, `claim_review_work`, `acknowledge_review_work`)
 * without displacing `open_workspace` from the standard 55-tool front slice.
 */
export const ORIGIN_RECOVERY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "open_workspace",
  "start_work_session",
  "submit_for_review",
  "await_review_feedback",
  "resume_review_work",
  "claim_review_work",
  "acknowledge_review_work",
  "accept_origin_transfer_invitation",
  "redeem_origin_credential",
]);

/** Narrow MCP tool catalog for external reviewer invocation sessions (K-WAKE-010, K-WAKE-R5-016). */
export const INVOCATION_REVIEWER_TOOL_NAMES: ReadonlySet<string> = CANONICAL_INVOCATION_REVIEWER_TOOL_NAMES;
const toolSchemaCacheByConfig = new WeakMap<ServerConfig, Map<string, unknown>>();

function isZodSchema(value: unknown): value is { safeParse: (input: unknown) => unknown } {
  return Boolean(value && typeof value === "object" && typeof (value as { safeParse?: unknown }).safeParse === "function");
}

function normalizeAndCacheToolSchema<T>(
  cache: Map<string, unknown>,
  key: string,
  schema: T,
): T {
  if (!schema) return schema;
  if (cache.has(key)) return cache.get(key) as T;

  let normalized: unknown = schema;
  if (schema && typeof schema === "object" && !Array.isArray(schema) && !isZodSchema(schema)) {
    const shape = schema as Record<string, unknown>;
    if (Object.keys(shape).every((field) => isZodSchema(shape[field]))) {
      // McpServer normally converts raw field shapes into a new Zod object for
      // every session. Tool schemas depend on the immutable server build and
      // registration profile, so share that object while keeping each server's
      // callback and authorization context independent.
      normalized = z.object(shape as z.ZodRawShape);
    }
  }
  cache.set(key, normalized);
  return normalized as T;
}

export type { DiffStats, ToolContent } from "./tool-result.js";
export { toolNames } from "./tool-names.js";
export {
  approvalResumeIdSchema,
  resultOutputSchema,
} from "./tool-schemas.js";
export { toolWidgetDescriptorMeta } from "./tool-context.js";

export function createMcpServer(
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  workSessions?: ReturnType<typeof createWorkSessionManager>,
  agentRegistry?: import("../acp-registry.js").AgentRegistryManager,
  eventStore?: import("../event-log.js").EventStore,
  continuationManager?: import("../continuation.js").ContinuationManager,
  dispatchOutbox?: import("../dispatch-outbox.js").DispatchOutbox,
  policyEngine?: PolicyEngine,
  policyEnforcer?: import("../policy-enforcement.js").PolicyEnforcer,
  approvalRequests?: ReturnType<typeof createApprovalRequestManager>,
  missionLedger?: ReturnType<typeof createMissionLedger>,
  connectionContext?: ConnectionContext,
  reviewWorkflow?: ReviewWorkflowService,
  liveWaiters?: LiveWaiterRegistry,
  agentMessages?: ReturnType<typeof createAgentMessageManager>,
  supervisorRuns?: ReturnType<typeof createSupervisorRuns>,
  onSupervisorResume?: (workSessionId: string) => void,
  onScheduledJobCreated?: () => void,
  db?: DatabaseHandle,
  mutationReceipts?: MutationReceiptStore,
  onWorkspaceAppResource?: (uri: string) => void,
  onPhaseTiming?: (phase: string, durationMs: number) => void,
  scheduledJobs?: import("../scheduling/scheduled-job-store.js").ScheduledJobStore,
  reviewRoutes?: import("../review-handoff/route-store.js").ReviewRouteStore,
  onToolCatalogHandshake?: (sessionId: string | undefined, result: {
    status: "accepted" | "rejected";
    acknowledgementCoverage?: ToolCatalogAcknowledgementCoverage;
    partialQualified?: boolean;
    serverVersion: string;
    captureId?: string;
    serverCatalogSha256?: string;
    hostCatalogSha256: string;
    toolCount?: number;
    acceptedAt: string;
    reason?: string;
    qualifiedWorkflowProfiles?: WorkflowProfileId[];
    hostConfirmedStatus?: HostConfirmedCatalog["status"];
    hostConfirmedCatalog?: HostConfirmedCatalog;
    connectionGeneration?: string;
  }) => void,
  reconcileScheduledJob?: (jobId: string) => Promise<import("../scheduling/scheduled-job-store.js").ScheduledJob | undefined>,
  qualificationEvidence?: import("../server/mcp-qualification-evidence.js").McpQualificationEvidenceJournal,
  reviewBrowserController?: import("../review-browser/browser-controller.js").ReviewerBrowserController,
  reviewThreads?: import("../review-thread/thread-store.js").ReviewThreadStore,
  reviewBrowserJobs?: import("../review-thread/reviewer-job-store.js").ReviewerJobStore,
  goalStore?: GoalStore,
  webuiProjectService?: import("../webui-projects/service.js").WebUiProjectService,
  webuiReviewBootstrap?: import("../webui-projects/types.js").WebUiReviewBootstrap,
  onToolCatalogDiscovered?: (sessionId: string | undefined, discovery: {
    serverVersion: string;
    serverCatalogSha256: string;
    toolCount: number;
    requiredProtocolToolsPresent: boolean;
    supportedProtocols: string[];
    webuiAutomation: boolean;
    observedAt: string;
    advertisedWorkflowProfiles?: WorkflowProfileId[];
    missingRoleActions?: string[];
    connectionGeneration?: string;
  }) => void,
  onApprovalAttentionTarget?: (workspaceSessionId: string, available: boolean) => void,
  runtimeQualificationAuthority?: import("../qualification/runtime-receipts.js").RuntimeQualificationAuthorityContext,
  approvalAttentionTargets?: { hasLiveTarget(workspaceSessionId: string): boolean },
  approvalSurfaceEvents?: import("../approval-surface.js").ApprovalSurfaceEventStore,
  onApprovalAttentionTargetIdentity?: (
    workspaceSessionId: string,
    target: { reviewerContextId: string; surfaceInstanceId: string; connectionGeneration: string },
    available: boolean,
  ) => void,
  onParticipantRevoked?: (participantId: string) => void,
  onExternalEnrollmentRevoked?: (enrollmentId: string) => void,
): McpServer {
  // note: parameters remain in declared order; scheduledJobs precedes reviewRoutes.
  const serverConstructionStartedAt = performance.now();
  const mcpToolSurface = readMcpToolSurface();
  const scheduledExecutionPolicyFor = (workSessionId: string): import("../work-session-action-guard.js").ScheduledExecutionPolicy | undefined => {
    if (!workSessionId || !scheduledJobs) return undefined;
    const row = scheduledJobs.getByWorkSessionId(workSessionId);
    if (!row) return undefined;
    return {
      executionMode: row.executionMode,
      workspaceAccess: typeof row.policySnapshotJson.workspaceAccess === "string" ? row.policySnapshotJson.workspaceAccess : undefined,
      mutate: row.policySnapshotJson.mutate === true ? true : row.policySnapshotJson.mutate === false ? false : undefined,
      allowedOutputs: Array.isArray(row.policySnapshotJson.allowedOutputs)
        ? row.policySnapshotJson.allowedOutputs.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        : undefined,
      allowedTools: Array.isArray(row.policySnapshotJson.allowedTools) ? row.policySnapshotJson.allowedTools.filter((item): item is string => typeof item === "string") : undefined,
    };
  };
  const isWebUiAutomation = Boolean(connectionContext?.webuiAutomation);
  const server = new McpServer(
    {
      name: "kontrol",
      title: "Kontrol",
      // The MCP identity includes the immutable executable-tree fingerprint so
      // clients cannot treat materially different tool catalogs as identical.
      version: mcpToolSurface.version,
      description:
        "Secure local coding workspace for MCP clients. Provides workspace-scoped file, search, edit, write, and shell tools.",
    },
    {
      instructions: cachedServerInstructions(config, { webuiAutomation: isWebUiAutomation }),
    },
  );
  let toolSchemaCache = toolSchemaCacheByConfig.get(config);
  if (!toolSchemaCache) {
    toolSchemaCache = new Map();
    toolSchemaCacheByConfig.set(config, toolSchemaCache);
  }
  const hasNativeSurface = Boolean(
    connectionContext?.nativeSurfaceCapability
    ?? parseNativeSurfaceCapability(connectionContext?.clientCapabilities),
  );
  const toolRegistrationProfile = JSON.stringify([
    mcpToolSurface.version,
    config.toolMode,
    config.widgets,
    config.skillsEnabled,
    config.goalsEnabled,
    Boolean(goalStore),
    config.acpEnabled,
    Boolean(workSessions),
    Boolean(agentRegistry),
    Boolean(eventStore),
    Boolean(continuationManager),
    Boolean(dispatchOutbox),
    Boolean(policyEngine),
    Boolean(policyEnforcer),
    Boolean(approvalRequests),
    Boolean(missionLedger),
    Boolean(reviewWorkflow),
    Boolean(liveWaiters),
    Boolean(agentMessages),
    Boolean(supervisorRuns),
    Boolean(db),
    Boolean(mutationReceipts),
    Boolean(scheduledJobs),
    Boolean(reconcileScheduledJob),
    Boolean(reviewRoutes),
    Boolean(qualificationEvidence),
    Boolean(reviewBrowserController),
    Boolean(reviewThreads),
    Boolean(reviewBrowserJobs),
    Boolean(webuiProjectService),
    Boolean(webuiReviewBootstrap),
    connectionContext?.effectiveMcpProfile === "external_invocation_reviewer"
      || connectionContext?.authSource === "external_reviewer_token"
      || connectionContext?.invocationReviewerCatalog === true
      ? "external-invocation-reviewer:v1"
      : isWebUiAutomation
        ? "webui-automation:v1"
        : connectionContext?.effectiveMcpProfile === "origin_recovery"
          ? "origin-recovery:v1"
        : (connectionContext?.authenticatedRole === "worker" || connectionContext?.effectiveMcpProfile === "worker")
          && !connectionContext?.agentPtyReviewBinding
          && !connectionContext?.workerControlBinding
          ? "worker:v1"
          : "default",
    hasNativeSurface ? "native-surface:v1" : "no-native-surface",
  ]);
  // Peer-restricted, PTY-relay, general worker, automated WebUI reviewer, and
  // federated participant servers expose only their narrow capability profile:
  // unauthorized tools are hidden from tools/list AND rejected at execution if
  // invoked by name despite a stale catalog (F-015, F-017).
  const peerTools = connectionContext?.authenticatedRole === "peer"
    ? peerAllowedToolNames(connectionContext.peerCapabilities ?? [])
    : undefined;
  const isPtyReviewCredential = Boolean(connectionContext?.agentPtyReviewBinding);
  const isWorkerControlCredential = Boolean(connectionContext?.workerControlBinding);
  const isParticipantConnection = Boolean(
    connectionContext?.authenticatedParticipant || connectionContext?.participantAuthError,
  );
  const isGeneralWorkerConnection = !isPtyReviewCredential
    && !isWorkerControlCredential
    && !isParticipantConnection
    && (connectionContext?.authenticatedRole === "worker" || connectionContext?.effectiveMcpProfile === "worker");
  const participantStoreForBoundary = isParticipantConnection && db ? createParticipantStore(db) : undefined;
  const canParticipantSeeToolLive = (name: string): boolean => {
    if (!isParticipantConnection) return true;
    if (!db || !participantStoreForBoundary || connectionContext?.participantAuthError) return false;
    const decision = authorizeParticipantOperation({
      db,
      participants: participantStoreForBoundary,
      workspaces,
      connectionContext,
      operation: "invoke_tool",
      toolName: name,
    });
    return decision.allowed;
  };
  // K-WAKE-R2-005: Mutually exclusive effective MCP profile derived from verified
  // authentication so `external_invocation_reviewer` never conjunctively collides
  // with `WEBUI_AUTOMATION_TOOL_NAMES` and never widens by omitting a header.
  const isInvocationReviewerCatalog =
    connectionContext?.effectiveMcpProfile === "external_invocation_reviewer"
    || connectionContext?.authSource === "external_reviewer_token"
    || connectionContext?.invocationReviewerCatalog === true;
  const effectiveWebUiAutomation = isWebUiAutomation && !isInvocationReviewerCatalog;
  const isOriginRecoveryCatalog = !peerTools
    && !isPtyReviewCredential
    && !isWorkerControlCredential
    && !isGeneralWorkerConnection
    && !isParticipantConnection
    && !isInvocationReviewerCatalog
    && !effectiveWebUiAutomation
    && connectionContext?.effectiveMcpProfile === "origin_recovery";
  const canSeeTool = (name: string) => {
    if (peerTools) return peerTools.has(name);
    if (isPtyReviewCredential) return PTY_RELAY_TOOL_NAMES.has(name);
    if (isWorkerControlCredential) return WORKER_CONTROL_TOOL_NAMES.has(name);
    if (isGeneralWorkerConnection) return GENERAL_WORKER_TOOL_NAMES.has(name);
    if (isParticipantConnection) return canParticipantSeeToolLive(name);
    if (isInvocationReviewerCatalog) return INVOCATION_REVIEWER_TOOL_NAMES.has(name);
    if (effectiveWebUiAutomation) return WEBUI_AUTOMATION_TOOL_NAMES.has(name);
    if (isOriginRecoveryCatalog) return ORIGIN_RECOVERY_TOOL_NAMES.has(name);
    return true;
  };
  const registerTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, rawDefinition: any, callback: any) => {
    const key = `${toolRegistrationProfile}:${name}`;
    // K-150-002: participant connections must be able to present the execution envelope the boundary requires.
    const envelope = isParticipantConnection
      ? withExecutionEnvelopeSchema(name, rawDefinition.inputSchema)
      : { inputSchema: rawDefinition.inputSchema, injected: [] as readonly string[] };
    const definition = envelope.injected.length > 0 ? { ...rawDefinition, inputSchema: envelope.inputSchema } : rawDefinition;
    const guardedCallback = peerTools || isPtyReviewCredential || isWorkerControlCredential || isGeneralWorkerConnection || isWebUiAutomation || isInvocationReviewerCatalog || isParticipantConnection || isOriginRecoveryCatalog
      ? async (args: unknown, extra: unknown) => {
          if (isParticipantConnection) {
            if (!db || !participantStoreForBoundary) {
              return {
                content: [{ type: "text" as const, text: "Forbidden: participant authorization database unavailable." }],
                structuredContent: { ok: false, errorCode: "invalid_credential", error: "Participant authorization database unavailable." },
                isError: true,
              };
            }
            const decision = evaluateParticipantToolBoundary({
              db,
              participants: participantStoreForBoundary,
              workspaces,
              connectionContext,
              toolName: name,
              args,
              processOwnership: (id) => processSessions.describeOwnership(id),
            });
            if (!decision.allowed) {
              return {
                content: [{ type: "text" as const, text: decision.reason }],
                structuredContent: { ok: false, errorCode: decision.code, error: decision.reason },
                isError: true,
              };
            }
          }
          if (!canSeeTool(name)) {
            return {
              content: [{ type: "text" as const, text: `Forbidden: tool '${name}' is outside this connection's capability profile.` }],
              isError: true,
            };
          }
          const invoke = () => (callback as (callArgs: unknown, callExtra: unknown) => unknown)(
            stripInjectedEnvelope(args, envelope.injected),
            extra,
          );
          return isParticipantConnection
            ? runWithParticipantRequest({ toolName: name, args }, invoke)
            : invoke();
        }
      : callback;
    const schemaKey = `${key}:${envelope.injected.length > 0
      ? `participant:${connectionContext?.authenticatedParticipant?.participantId ?? "unknown"}:${connectionContext?.authenticatedParticipant?.credentialGeneration ?? 0}`
      : "base"}`;
    return registerTool(name, {
      ...definition,
      inputSchema: normalizeAndCacheToolSchema(toolSchemaCache!, `${schemaKey}:input`, definition.inputSchema),
      outputSchema: normalizeAndCacheToolSchema(toolSchemaCache!, `${schemaKey}:output`, definition.outputSchema),
    }, guardedCallback as typeof callback);
  }) as typeof server.registerTool;

  const statelessHydrated = Boolean(
    connectionContext?.statelessCatalogHydrated
    && connectionContext.connectionGeneration
    && connectionContext.serverAdvertisedCatalog
    && connectionContext.serverAdvertisedCatalog.serverVersion === mcpToolSurface.version
    && connectionContext.serverAdvertisedCatalog.connectionGeneration === connectionContext.connectionGeneration,
  );
  const connectionGeneration = statelessHydrated
    ? connectionContext!.connectionGeneration!
    : randomUUID();
  let serverAdvertisedCatalog: ServerAdvertisedCatalog | undefined = statelessHydrated
    ? connectionContext?.serverAdvertisedCatalog
    : undefined;
  let hostConfirmedCatalog: HostConfirmedCatalog | undefined = statelessHydrated
    && connectionContext?.hostConfirmedCatalog
    && connectionContext.hostConfirmedCatalog.connectionGeneration === connectionGeneration
    && connectionContext.hostConfirmedCatalog.serverVersion === mcpToolSurface.version
    ? connectionContext.hostConfirmedCatalog
    : undefined;
  // Preserve a server-side stateless-HTTP tools/list fingerprint passed by
  // stateless-handler.ts so a follow-up TOOL_CATALOG_ACK_METHOD notification
  // can validate against it, while ALWAYS resetting any prior host confirmation
  // on stateful reconnects (non-statelessHydrated) and binding a fresh
  // connectionGeneration so reconnects never inherit stale mission qualifications.
  let toolCatalogFingerprint: ToolCatalogFingerprint | undefined =
    serverAdvertisedCatalog?.fingerprint ?? connectionContext?.toolCatalogFingerprint;
  if (connectionContext && !statelessHydrated) {
    connectionContext.connectionGeneration = connectionGeneration;
    connectionContext.serverAdvertisedCatalog = undefined;
    connectionContext.hostConfirmedCatalog = undefined;
    connectionContext.observedToolNames = undefined;
    connectionContext.qualifiedWorkflowProfiles = undefined;
    connectionContext.hostToolCatalogCapped = undefined;
  }
  const toolListDescriptorObservation = observeToolListDescriptors(
    server,
    ListToolsRequestSchema,
    (descriptor) => {
      const observedAt = new Date().toISOString();
      const advertised = buildServerAdvertisedCatalog({
        serverVersion: mcpToolSurface.version,
        connectionGeneration,
        mcpSessionId: connectionContext?.mcpSessionId,
        descriptor,
        observedAt,
      });
      serverAdvertisedCatalog = advertised;
      toolCatalogFingerprint = advertised?.fingerprint;
      // If the advertised catalog changed after an earlier host acknowledgement,
      // immediately invalidate host confirmation so stale qualifications never persist.
      if (hostConfirmedCatalog && advertised) {
        const stillMatchesFull = hostConfirmedCatalog.status === "confirmed_full"
          && hostConfirmedCatalog.hostCatalogSha256 === advertised.fingerprint.sha256
          && hostConfirmedCatalog.hostToolCount === advertised.fingerprint.toolCount
          && hostConfirmedCatalog.serverVersion === advertised.serverVersion
          && hostConfirmedCatalog.connectionGeneration === advertised.connectionGeneration;
        const stillMatchesPrefix = hostConfirmedCatalog.status === "confirmed_capped_prefix"
          && hostConfirmedCatalog.serverVersion === advertised.serverVersion
          && hostConfirmedCatalog.connectionGeneration === advertised.connectionGeneration
          && fingerprintToolCatalog({
            tools: advertised.toolDescriptors.slice(0, hostConfirmedCatalog.hostToolCount),
          })?.sha256 === hostConfirmedCatalog.hostCatalogSha256;
        if (!stillMatchesFull && !stillMatchesPrefix) {
          hostConfirmedCatalog = undefined;
        }
      } else if (!advertised) {
        hostConfirmedCatalog = undefined;
      }
      if (connectionContext) {
        connectionContext.toolCatalogFingerprint = toolCatalogFingerprint;
        connectionContext.serverAdvertisedCatalog = advertised;
        connectionContext.observedToolNames = advertised?.toolNames;
        connectionContext.hostConfirmedCatalog = hostConfirmedCatalog;
        connectionContext.qualifiedWorkflowProfiles = hostConfirmedCatalog?.qualifiedProfiles.qualifiedProfiles;
        connectionContext.hostToolCatalogCapped = hostConfirmedCatalog?.status === "confirmed_capped_prefix";
      }
      if (advertised && onToolCatalogDiscovered) {
        const listedTools = Array.isArray((descriptor as { tools?: unknown[] } | undefined)?.tools)
          ? ((descriptor as { tools: Array<{ name?: unknown; inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown> }> }).tools)
          : [];
        const coverage = evaluateProtocolContractCoverage(listedTools);
        const roleEval = evaluateRoleCatalogCapabilities(connectionContext?.authenticatedRole, advertised.toolNames);
        const missingRoleActions = [...roleEval.missingCapabilities];
        onToolCatalogDiscovered(connectionContext?.mcpSessionId, {
          serverVersion: mcpToolSurface.version,
          serverCatalogSha256: advertised.fingerprint.sha256,
          toolCount: advertised.fingerprint.toolCount,
          requiredProtocolToolsPresent: coverage.requiredProtocolToolsPresent,
          supportedProtocols: coverage.supportedProtocols,
          webuiAutomation: isWebUiAutomation,
          observedAt,
          advertisedWorkflowProfiles: advertised.advertisedProfiles.qualifiedProfiles,
          missingRoleActions,
          connectionGeneration,
        });
      }
    },
  );
  const toolListCacheInstallation = installCachedToolList(
    server,
    toolListDescriptorCacheKey(
      toolRegistrationProfile,
      isInvocationReviewerCatalog
        ? "invocation-reviewer:v1"
        : isWebUiAutomation
          ? "webui-automation:v1"
        : isPtyReviewCredential
          ? `pty-review:${connectionContext?.agentPtyReviewBinding?.bindingId}:${connectionContext?.agentPtyReviewBinding?.processGeneration}`
          : isWorkerControlCredential
            ? `worker-control:${connectionContext?.workerControlBinding?.bindingId}:${connectionContext?.workerControlBinding?.runId ?? "pty"}`
            : isGeneralWorkerConnection
              ? "worker:v1"
            : isOriginRecoveryCatalog
              ? "origin-recovery:v1"
            : peerTools ? `peer:${peerToolProfileKey(connectionContext?.peerCapabilities)}`
              : isParticipantConnection
                ? `participant:${connectionContext?.authenticatedParticipant?.participantId ?? "unknown"}:${connectionContext?.authenticatedParticipant?.credentialGeneration ?? 0}:${[...(connectionContext?.authenticatedParticipant?.effectiveCapabilities ?? [])].sort().join(",")}`
                : "owner",
    ),
    toolListDescriptorCache,
    ListToolsRequestSchema,
    TOOL_LIST_DESCRIPTOR_CACHE_MAX_ENTRIES,
  );
  const visibilityFilterInstallation = peerTools || isPtyReviewCredential || isWorkerControlCredential || isGeneralWorkerConnection || isWebUiAutomation || isInvocationReviewerCatalog || isParticipantConnection || isOriginRecoveryCatalog
    ? installToolListFilter(server, ListToolsRequestSchema, canSeeTool)
    : undefined;
  server.server.registerCapabilities({
    extensions: {
      [TOOL_CATALOG_ACK_CAPABILITY]: {
        contractVersion: 1,
        notificationMethod: "notifications/experimental/kontrol/tool-catalog-accepted",
        fingerprint: "sha256-canonical-json-v1",
        required: config.mcpToolCatalogAckRequired === true,
      },
      [NATIVE_SURFACE_CAPABILITY]: serverNativeSurfaceCapabilityAdvertisement(),
      "io.kontrol.events": getMcpEventsCapabilityAdvertisement(connectionContext),
    },
  });
  onPhaseTiming?.("mcp.server_construction", performance.now() - serverConstructionStartedAt);
  const toolRegistrationStartedAt = performance.now();
  const mutationPrincipalId = connectionContext?.authenticatedPrincipalId
    || `${connectionContext?.authSource ?? "anonymous"}:${connectionContext?.authenticatedRole ?? "client"}`;
  const envelope = createToolEnvelope({ config, db, workspaces, reviewCheckpoints, workSessions, eventStore, connectionContext, scheduledExecutionPolicyFor });
  const { trackToolEvent, resolveObservedSource, prepareForMutation } = envelope;

  registerWorkspaceAppResources(server, config, onWorkspaceAppResource);
  if (config.goalsEnabled && goalStore) registerGoalTools(server, config, workspaces, goalStore, workSessions, connectionContext);

  // Front bridge slice (sessions/dispatch/messaging/result/events/review)
  // registers BEFORE the workspace core tools: tools/list order is
  // registration order and capped hosts (ChatGPT, ~55 tools) keep the first
  // entries. The front slice is ~30 tools, so open_workspace — the first
  // workspace tool — lands inside the first 55 together with every critical
  // workflow tool. The back slice (continuation/mission/supervisor/schedule/
  // handoff) registers after the workspace tools below. Guarded by
  // mcp-tool-surface-contract.test.ts.
  let policyToolConfig: PolicyToolConfig | undefined;
  if (policyEngine && eventStore) {
    policyToolConfig = {
      db,
      eventStore,
      policyEngine,
      approvalRequests,
      workSessions,
      principalRole: connectionContext?.authenticatedRole ?? "client",
      principalId: mutationPrincipalId,
      connectionContext,
      ownerContextId: mcpOwnerContextId(connectionContext ?? {}),
      mutationReceipts,
      requireApprovalPresentation: config.approvalPresentationEnforcement,
      // K-001: truthful approval-surface evidence sources, wired from the
      // running server. Without them the projection stays conservative
      // (registered_unverified / unknown) instead of claiming availability.
      ...(approvalAttentionTargets ? { approvalAttentionTargets } : {}),
      ...(approvalSurfaceEvents ? { approvalSurfaceEvents } : {}),
      ...(onApprovalAttentionTargetIdentity ? { onApprovalAttentionTargetIdentity } : {}),
    };
  }
  let bridgeConfig: Parameters<typeof registerBridgeToolsFront>[1] | undefined;
  if (workSessions && config.acpEnabled && eventStore && reviewWorkflow && liveWaiters) {
    bridgeConfig = {
      db,
      workspaces,
      workSessions,
      agentPtyBindingsForWorkSession: (workSessionId) => processSessions.listAgentPtyBindings(workSessionId)
        .map(({ processSessionId, agentName, processGeneration, outputCursor, status, createdAt, finishedAt }) => ({
          processSessionId, agentName, processGeneration, outputCursor, status, createdAt, finishedAt,
        })),
      observeAgentPty: (input) => {
        const observation = processSessions.observeAgentPty(input);
        if (!observation) return undefined;
        const { ownerPrincipalId: _ownerPrincipalId, ...binding } = observation.binding;
        return { ...observation, binding };
      },
      reviewCheckpoints,
      processSessions,
      agentRegistry: agentRegistry!,
      eventStore,
      continuationManager: continuationManager!,
      dispatchOutbox,
      reviewWorkflow,
      missionLedger,
      supervisorRuns,
      modelDecisions: db ? createSupervisorModelDecisionStore(db) : undefined,
      webuiProjectService,
      webuiReviewBootstrap,
      webuiProviders: reviewBrowserController?.providers,
      onSupervisorResume,
      onParticipantRevoked,
      onExternalEnrollmentRevoked,
      onScheduledJobCreated,
      agentMessages,
      approvalRequests,
      resolveApprovalPresentation: policyToolConfig
        ? (approvalId, workspaceId) => resolveApprovalPresentationForNativeSurface(policyToolConfig!, approvalId, workspaceId)
        : undefined,
      knownAgents: config.acpKnownAgents,
      adapterSecret: config.acpAdapterSecret,
      // P1 #10: pass server config to bridge so search_skills has access to skill paths.
      serverConfig: config,
      // Role is derived from the AUTHENTICATED envelope only. A connection is a
      // WORKER solely when a signed worker token verified (see
      // connectionContext.authenticatedRole); an ordinary MCP client is
      // "client". Reviewer authority requires the separate reviewer credential.
      // This lets the SAME bridge tool set enforce
      // reviewer-only vs worker-only server-side without registering the tools
      // twice — and crucially, a caller cannot gain worker rights by sending an
      // unsigned X-Kontrol-Work-Session header (P0 #3).
      principalRole: connectionContext?.authenticatedRole ?? "client",
      principalId: mutationPrincipalId,
      connectionContext,
      mutationReceipts,
      connectionContinuationId: connectionContext?.continuationId,
      connectionWorkSessionId: connectionContext?.workSessionId,
      connectionMcpSessionId: connectionContext?.mcpSessionId,
      connectionConversationId: connectionContext?.conversationId,
      connectionWorkspaceLeaseNonce: connectionContext?.workspaceLeaseNonce,
      liveWaiters,
      onPhaseTiming,
      scheduledJobs,
      reconcileScheduledJob,
      reviewRoutes,
      reviewBrowserController,
      onApprovalAttentionTarget: connectionContext?.authenticatedRole === "reviewer"
        && connectionContext.globalRecoveryCapability === true
        ? onApprovalAttentionTarget
        : undefined,
      // A-004: any authenticated reviewer surface gets identity-scoped
      // attention-target registration; non-reviewer roles stay unregistered.
      onApprovalAttentionTargetIdentity: connectionContext?.authenticatedRole === "reviewer"
        ? onApprovalAttentionTargetIdentity
        : undefined,
      reviewThreads,
      reviewBrowserJobs,
      qualificationEvidence,
      toolSurfaceVersion: mcpToolSurface.version,
      runtimeQualificationAuthority,
      evaluateWorkflowAdmission: (profile, options) =>
        evaluateWorkflowAdmission({
          profile,
          advertised: serverAdvertisedCatalog,
          confirmed: hostConfirmedCatalog,
          expectedConnectionGeneration: connectionGeneration,
          expectedMcpSessionId: connectionContext?.mcpSessionId,
          expectedServerVersion: mcpToolSurface.version,
          requireHostConfirmation: profile === "supervised_mission_control",
          ...(options?.requiredToolName ? { requiredToolName: options.requiredToolName } : {}),
          prerequisiteAvailable: profile === "supervised_mission_control" && options?.requireMissionLedger !== false
            ? Boolean(missionLedger)
            : true,
          prerequisiteMissingLabel: "mission_ledger",
        }),
    };
    registerBridgeToolsFront(server, bridgeConfig);
  }

  // Policy approval tools — register right after the front bridge slice and
  // BEFORE workspace/back-slice tools so critical approval & recovery tools
  // (open_approval_center, list_pending_approvals, get_approval_status,
  // provide_policy_approval, list_policy_grants) always stay inside the
  // capped ~55-tool host window.
  if (policyToolConfig) {
    registerPolicyTools(server, policyToolConfig);
  }

  const workspaceToolNames = registerWorkspaceTools(server, {
    config,
    workspaces,
    db,
    reviewCheckpoints,
    policyEngine,
    policyEnforcer,
    connectionContext,
    workSessions,
    trackToolEvent,
    resolveObservedSource,
    prepareForMutation,
    processSessions,
    scheduledExecutionPolicyFor,
    approvalRequests,
    recordPublicationIntent: (input: { jobId: string; intent: Record<string, unknown> }) => {
      if (!scheduledJobs) throw new Error("Scheduled jobs are unavailable for publication intents.");
      scheduledJobs.recordPublicationIntent(input);
    },
    recordPublicationReceipt: (input: { jobId: string; receipt: Record<string, unknown> }) => {
      if (!scheduledJobs) throw new Error("Scheduled jobs are unavailable for publication receipts.");
      scheduledJobs.recordPublicationReceipt(input);
    },
    recordPublicationFailure: (input: { jobId: string; receiptId: string; outcome: "rejected" | "conflict"; reason: string }) => {
      if (!scheduledJobs) throw new Error("Scheduled jobs are unavailable for publication outcomes.");
      scheduledJobs.recordPublicationFailure(input);
    },
    scheduledJobFor: (workSessionId: string) => scheduledJobs?.getByWorkSessionId(workSessionId),
    // K-151-005: re-run the full authority decision at the final mutation
    // boundary using THIS request's envelope, not a connection-global value.
    revalidateParticipantExecution: async () => {
      const request = currentParticipantRequest();
      if (!request || !isParticipantConnection || !db || !participantStoreForBoundary) return { allowed: true };
      const decision = evaluateParticipantToolBoundary({
        db,
        participants: participantStoreForBoundary,
        workspaces,
        connectionContext,
        toolName: request.toolName,
        args: request.args,
        processOwnership: (id) => processSessions.describeOwnership(id),
      });
      return decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason };
    },
  });

  // Back bridge slice (continuation/mission/supervisor/schedule/handoff):
  // after the workspace tools, outside the ChatGPT 55-tool window.
  if (bridgeConfig) registerBridgeToolsBack(server, bridgeConfig);

  // Process polling is available in every tool mode. This is the recovery
  // surface for a minimal-mode bash call whose original HTTP request ended.
  registerProcessPollingTool(server, config, workspaces, processSessions, workSessions, connectionContext);

  // Owner-side enqueue for the M3 durable peer-pull job protocol (C2). This
  // tool is NEVER in any peer tool profile (see peer/tool-profile.ts), so it
  // is hidden from peer tools/list and denied by the peer execution guard;
  // the handler additionally enforces owner-only authority so a worker,
  // reviewer, or peer session can never enqueue even with a stale catalog.
  server.registerTool(toolNames.enqueuePeerJob, {
    title: "Enqueue peer job",
    description:
      "Owner-only: enqueue a durable, peer-scoped job for a granted peer to claim over the peer job protocol. "
      + "The target checkout is durably reserved against other worker dispatch until result staging or cancellation. "
      + "instructions is delivered to the peer verbatim (capped at 256 KiB); allowedOutputs declares the RELATIVE path prefixes the peer's result manifest may contain (empty set allows no file outputs; \"*\" is the explicit match-all escape).",
    inputSchema: z.object({
          peerId: z.string().min(1).describe("Operator-assigned peer identity from the credential registry."),
          repositoryId: z.string().min(1).describe("Workspace root for the job; canonicalized against KONTROL_ALLOWED_ROOTS and the peer's grantedRoots."),
          workspaceSessionId: z.string().min(1).describe("Existing managed-worktree workspace that will receive the peer result."),
          workSessionId: z.string().min(1).describe("Existing work session bound to workspaceSessionId; peer output will enter its normal review flow."),
          baseRevision: z.string().min(1).describe("Exact Git SHA recorded as the managed worktree's immutable base."),
          taskClass: z.enum(["read_only_audit", "propose_patch", "bounded_execution"]),
          instructions: z.string().min(1).describe("UTF-8 instruction text delivered verbatim to the peer (max 256 KiB)."),
          allowedOutputs: z.array(z.string().min(1)).min(1).describe("REQUIRED relative path prefixes the result manifest may contain (e.g. [\"out/\"]); [\"*\"] allows everything."),
          maxRuntimeMs: z.number().int().positive().max(3_600_000).optional().describe("Runtime budget in ms (default 600000, max 3600000)."),
          maxArtifactBytes: z.number().int().positive().max(16_777_216).optional().describe("Result artifact byte cap (default 1048576, max 16777216)."),
        }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    const denied = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });
    // Owner authority FIRST: exactly an authenticated client on the owner
    // listener may enqueue. Peer/worker/reviewer sessions are denied even if
    // a stale catalog advertised the tool.
    if (connectionContext?.authenticatedRole !== "client") {
      return denied("Forbidden: enqueue_peer_job is owner-only.");
    }
    const peer = config.peer;
    if (!peer) return denied("Peer integration is not enabled (no peer configuration).");
    const descriptor = peer.allowedPeers.find((candidate) => candidate.id === args.peerId);
    if (!descriptor) return denied(`Forbidden: peerId ${JSON.stringify(args.peerId)} is not in the peer credential registry.`);
    if (Buffer.byteLength(args.instructions, "utf8") > MAX_INSTRUCTION_BYTES) {
      return denied(`instructions exceed the ${MAX_INSTRUCTION_BYTES}-byte cap.`);
    }
    let allowedOutputs: string[];
    try {
      allowedOutputs = normalizeAllowedOutputs(args.allowedOutputs);
    } catch (error) {
      return denied(`Invalid allowedOutputs: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Canonicalize the repository root exactly like open_workspace does:
    // resolve against the server's allowed roots, then realpath to the
    // canonical root. Descriptors always come from config — never from the
    // caller.
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(assertAllowedPath(expandHomePath(args.repositoryId), config.allowedRoots));
    } catch {
      return denied(`Forbidden: repositoryId ${JSON.stringify(args.repositoryId)} is outside the server's allowed roots or does not exist.`);
    }
    const peerPrincipal = peerPrincipalFromDescriptor(descriptor, { revision: 0, hash: "unpublished" });
    if (!peerGrantsRoot(peerPrincipal, canonicalRoot)) {
      return denied(`Forbidden: peer ${descriptor.id} is not granted access to workspace root ${canonicalRoot}.`);
    }
    // Peer results must have an existing reviewer-owned destination before
    // they can be dispatched. Bind the job to a managed worktree, the exact
    // work session, and its immutable clean Git baseline; a manifest alone
    // must never choose where result files are later written.
    const workSession = workSessions?.get(args.workSessionId);
    if (!workSession || workSession.workspaceSessionId !== args.workspaceSessionId) {
      return denied("workSessionId must identify an existing session bound to workspaceSessionId.");
    }
    if (!["in_progress", "changes_requested", "resuming"].includes(workSession.status)) {
      return denied(`workSessionId is ${workSession.status}; peer results can only target an active, submittable work session.`);
    }
    let destinationWorkspace: ReturnType<WorkspaceRegistry["getWorkspace"]>;
    try {
      destinationWorkspace = workspaces.getWorkspace(args.workspaceSessionId);
    } catch {
      return denied("workspaceSessionId must identify an active managed worktree workspace.");
    }
    if (
      destinationWorkspace.mode !== "worktree" ||
      destinationWorkspace.worktree?.managed !== true ||
      destinationWorkspace.sourceRoot !== canonicalRoot ||
      destinationWorkspace.worktree.baseSha !== args.baseRevision
    ) {
      return denied("Peer jobs require a managed worktree of repositoryId whose recorded base SHA exactly matches baseRevision.");
    }
    try {
      const matchesBase = await reviewCheckpoints.assertTreeMatchesCommit({
        workspaceId: destinationWorkspace.id,
        root: destinationWorkspace.root,
        baselineCommit: args.baseRevision,
      });
      if (!matchesBase) return denied("The managed worktree has changes; peer jobs require a clean immutable baseline.");
    } catch {
      return denied("The managed worktree baseline could not be verified.");
    }
    if (!workSessions) return denied("Peer jobs require the durable work-session and workspace-lease store.");
    if (args.taskClass !== "read_only_audit") {
      const missionPacket = missionLedger?.getPacket(workSession.id);
      const hasIndependentCheck = missionPacket?.criteria.some((criterion) =>
        (typeof criterion.verificationCommand === "string" && criterion.verificationCommand.length > 0) ||
        Boolean(criterion.runtimeProbe),
      ) ?? false;
      if (!missionPacket?.mission || !hasIndependentCheck) {
        return denied("propose_patch and bounded_execution jobs require a bound mission with a declared verification command or runtime probe.");
      }
    }
    const store = getPeerJobStore();
    if (!store) return denied("Peer integration is not enabled (no peer job store).");
    try {
      enforcePeerJobsCap(store, descriptor.id, { peer: { maxClaimedJobs: peer.maxClaimedJobs } });
    } catch (error) {
      return denied(error instanceof Error ? error.message : String(error));
    }
    const jobId = `job_${randomUUID()}`;
    let canonicalWorktreeRoot: string;
    try {
      canonicalWorktreeRoot = await realpath(destinationWorkspace.root);
    } catch {
      return denied("The managed worktree path could not be resolved for exclusive reservation.");
    }
    const reservation = workSessions.acquireWorkspaceLease({
      canonicalRoot: canonicalWorktreeRoot,
      workspaceSessionId: destinationWorkspace.id,
      workSessionId: workSession.id,
      ownerInstanceId: `peer-job:${jobId}`,
      leaseKind: "peer_job",
      ttlMs: PEER_JOB_WORKSPACE_RESERVATION_MS,
    });
    if (!reservation.acquired) {
      return denied(`The target checkout is already reserved by work session ${reservation.conflictingWorkSessionId}; stop or reconcile its current worker before enqueueing a peer job.`);
    }
    let job;
    try {
      // Atomic admission: the cap is enforced inside the same BEGIN IMMEDIATE
      // transaction as the insert, so concurrent enqueues cannot both consume
      // the final slot (the earlier enforcePeerJobsCap check is only a
      // fast-path denial before workspace reservation work).
      job = store.createJobWithinActiveCap({
        jobId,
        peerId: descriptor.id,
        workSessionId: workSession.id,
        workspaceSessionId: destinationWorkspace.id,
        repositoryId: canonicalRoot,
        baseRevision: args.baseRevision,
        taskClass: args.taskClass,
        instructionHash: createHash("sha256").update(args.instructions, "utf8").digest("hex"),
        instructions: args.instructions,
        allowedOutputs,
        maxRuntimeMs: args.maxRuntimeMs ?? 600_000,
        maxArtifactBytes: args.maxArtifactBytes ?? 1_048_576,
      }, peer.maxClaimedJobs);
    } catch (error) {
      workSessions.releaseWorkspaceLeaseForSession(workSession.id, reservation.lease.leaseNonce);
      return denied(`Peer job could not be persisted; the checkout reservation was released. ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          jobId: job.jobId,
          status: job.status,
          peerId: job.peerId,
          workspaceSessionId: job.workspaceSessionId,
          workSessionId: job.workSessionId,
          repositoryId: job.repositoryId,
          instructionHash: job.instructionHash,
          maxRuntimeMs: job.maxRuntimeMs,
          maxArtifactBytes: job.maxArtifactBytes,
        }),
      }],
    };
  });

  // Shared process launch/interact surface in every tool mode: exec_command
  // (TTY choice, timeout, idempotency, policy) and write_stdin (separately
  // authorized stdin and resize; pure polls stay read-only). Enforcement is
  // the same single implementation in all modes.
  // P1-02: scheduled read-only execution policy is enforced at the tool boundary.
  registerProcessControlTools(server, config, workspaces, processSessions, workSessions, policyEnforcer, policyEngine, connectionContext, prepareForMutation, scheduledExecutionPolicyFor, reviewCheckpoints);

  // M5 WebUI visibility: reviewer/owner peer-status projection. The tool is
  // never in a peer capability profile (peer/tool-profile.ts) and the peer
  // execution guard denies it; the handler additionally denies peer/worker
  // roles, so registering it on the peer listener too stays harmless while
  // the catalog filter keeps it out of peer tools/list.
  registerPeerStatusTool(server, {
    config,
    principalRole: connectionContext?.authenticatedRole ?? "client",
    store: getPeerJobStore(),
    workSessions,
    dispatchOutbox,
    mutationReceipts,
    mutationPrincipalId,
  });
  registerIngressManagementTool(server, {
    config,
    principalRole: connectionContext?.authenticatedRole ?? "client",
  });
  registerNativeSurfaceTools(server, {
    bridge: bridgeConfig,
    policy: policyToolConfig,
  });


  const catalogObservationAvailable = toolListDescriptorObservation.finalizeRegistration();
  const descriptorCacheAvailable = toolListCacheInstallation.finalizeRegistration();
  if (!catalogObservationAvailable) {
    console.warn("[kontrol] tools/list descriptor observation unavailable; serving uncached and rejecting catalog acknowledgements");
  }
  if (!descriptorCacheAvailable) console.warn("[kontrol] tools/list descriptor cache unavailable; serving uncached");
  if (visibilityFilterInstallation && !visibilityFilterInstallation.finalizeRegistration()) {
    // Fail closed: a peer session that cannot hide unauthorized tools from
    // tools/list must not be served at all — the execution guard alone leaves
    // a confusing catalog that advertises tools the peer can never call.
    throw new Error("Peer tool catalog could not be restricted; refusing to create an unrestricted peer MCP server.");
  }
  server.server.setNotificationHandler(TOOL_CATALOG_ACK_METHOD, {
    params: ToolCatalogAcceptedNotificationSchema.shape.params,
  }, async (received) => {
    const expected = toolCatalogFingerprint;
    const acceptedAt = new Date().toISOString();
    const clientCapabilities = connectionContext?.clientCapabilities
      ?? server.server.getClientCapabilities();
    const clientExtension = clientCapabilities?.extensions?.[TOOL_CATALOG_ACK_CAPABILITY];
    const clientSupportsExtension = Boolean(
      clientExtension
      && typeof clientExtension === "object"
      && (clientExtension as { contractVersion?: unknown }).contractVersion === 1,
    );
    const validation = evaluateToolCatalogAcknowledgement({
      expected,
      advertised: serverAdvertisedCatalog,
      received,
      authoritativeServerVersion: mcpToolSurface.version,
      clientSupportsExtension,
      connectionGeneration,
      mcpSessionId: connectionContext?.mcpSessionId,
      confirmedAt: acceptedAt,
    });
    // Always replace prior confirmation state so a rejected handshake can
    // never leave an earlier qualification active.
    hostConfirmedCatalog = validation.hostConfirmedCatalog;
    if (connectionContext) {
      connectionContext.hostConfirmedCatalog = hostConfirmedCatalog;
      connectionContext.qualifiedWorkflowProfiles = hostConfirmedCatalog?.qualifiedProfiles.qualifiedProfiles;
      connectionContext.hostToolCatalogCapped = hostConfirmedCatalog?.status === "confirmed_capped_prefix";
    }
    onToolCatalogHandshake?.(connectionContext?.mcpSessionId, {
      status: validation.status,
      acknowledgementCoverage: validation.acknowledgementCoverage,
      partialQualified: validation.partialQualified,
      serverVersion: mcpToolSurface.version,
      captureId: received.captureId,
      serverCatalogSha256: expected?.sha256,
      hostCatalogSha256: received.hostCatalogSha256,
      toolCount: expected?.toolCount,
      acceptedAt,
      reason: validation.reason,
      qualifiedWorkflowProfiles: validation.workflowQualification?.qualifiedProfiles,
      hostConfirmedStatus: hostConfirmedCatalog?.status,
      hostConfirmedCatalog,
      connectionGeneration,
    });
  });
  assertRequiredInspectionTools(workspaceToolNames);
  onPhaseTiming?.("mcp.tool_registration", performance.now() - toolRegistrationStartedAt);

  return server;
}
