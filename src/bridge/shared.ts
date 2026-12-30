/**
 * Shared bridge helpers and small types
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import { selectHealthyAgent } from "../acp-gateway.js";
import type { AgentInfo } from "../acp-registry.js";
import type { AuditAreaRecord, WorkSessionTaskContract, WorkSessionTaskKind } from "../work-sessions.js";
import { requiresReviewerApproval, validWorkSessionPolicy, type CompletionPolicy, type WorkflowMode } from "../work-sessions/types.js";
import { DEFAULT_AUDIT_COVERAGE_AREAS } from "../mission/audit-completeness.js";
import type { MissionReviewPacket } from "../mission-ledger.js";
import type { PrincipalRole } from "../policy-enforcement.js";
import { workspaceAppCallableToolMeta } from "../workspace-app-resource.js";
import type { BridgeConfig } from "./context.js";
import type { WorkspaceSnapshotKind } from "../review-checkpoints.js";
import { realpath } from "node:fs/promises";
import { mcpOwnerContextId } from "../mcp/owner-context.js";
import { resolveReviewerAuthority, reviewerAuthorityErrorText } from "../mcp/reviewer-authority.js";
import { unquoteGitPath } from "../review-browser/webui-cloud-projection.js";
import { authorizeParticipantOperation } from "../participants/authorization-service.js";
import type { ParticipantOperation } from "../participants/types.js";
import {
  evaluateWorkflowAdmission,
  type WorkflowAdmissionDecision,
} from "../mcp/tool-catalog-handshake.js";

export interface LiveWaiterRegistry {
  add(sessionId: string): string;
  /**
   * Remove a waiter. Returns true if this removal emptied the waiter set for
   * the session (i.e. it was the LAST live waiter), so callers can emit a
   * `worker.waiter.closed` event and wake the continuation dispatcher
   * immediately instead of waiting for the lease sweep.
   */
  remove(sessionId: string, waiterId?: string): boolean;
  has(sessionId: string): boolean;
}

// P0: workflow tools must stay MODEL-callable. The blanket app-only
// visibility ("ui.visibility: ["app"]") hid the entire review/delegation
// workflow from hosts that honor visibility, so the model could not call
// submit_to_coding_agent, provide_review_feedback, provide_policy_approval,
// or the audit tools at all. Role-specific helpers now state intent
// explicitly; the shared name keeps the same call sites. Workflow tools
// never select the Workspace App renderer (no resourceUri).
const reviewerWorkflowMetadata = Object.freeze({
  ui: Object.freeze({ visibility: Object.freeze(["model", "app"]) }),
  "openai/widgetAccessible": true,
});
const workerWorkflowMetadata = Object.freeze({
  ui: Object.freeze({ visibility: Object.freeze(["model"]) }),
});

export function reviewerWorkflowToolMeta() {
  return reviewerWorkflowMetadata;
}

export function workerWorkflowToolMeta() {
  return workerWorkflowMetadata;
}

export function workspaceAppModelAndAppMeta() {
  return reviewerWorkflowToolMeta();
}

export { compactMissionPacket } from "../supervisor/mission-projection.js";

/**
 * The single worker-facing projection of a durable mission. Keep supervisor
 * policy out of this type: it is consumed by Kontrol's controller and is not
 * an instruction for the implementing worker.
 */
export interface MissionExecutionContract {
  objective: string;
  desiredOutcome: string;
  constraints: unknown[];
  nonGoals: string[];
  workOrder?: {
    id: string;
    objectiveForThisTurn: string;
    requiredFindingIds: string[];
    acceptanceCriterionIds: string[];
    requiredActions: string[];
    prohibitedActions: string[];
    requiredVerification: string[];
    expectedDeliverables: string[];
    contextReferences: string[];
  };
  acceptanceCriteria: Array<{
    id: string;
    priority: string;
    description: string;
    verificationType: string;
    verificationCommand?: string;
    runtimeProbe?: {
      url: string;
      method?: string;
      expectedStatus?: number;
      bodyIncludes?: string;
    };
    affectedAreas: string[];
    dependsOnCriterionIds: string[];
    verificationGroup?: string;
    verificationScope: string;
    finalOnly: boolean;
    mutatesWorkspace: boolean;
    commandVersion?: string;
    effectiveStatus: string;
  }>;
  findings: Array<{
    id: string;
    scope: string;
    disposition: string;
    severity: string;
    category: string;
    description: string;
    requiredAction: string;
    requiredVerification: string[];
  }>;
}

export function projectMissionExecutionContract(
  packet: MissionReviewPacket,
  fallbackObjective: string,
): MissionExecutionContract | undefined {
  if (!packet.mission) return undefined;
  const effectiveStatus = new Map(packet.criterionStates.map((state) => [state.criterionId, state.status]));
  const workOrder = packet.workOrders[0];
  return {
    objective: packet.mission.objective || fallbackObjective,
    desiredOutcome: packet.mission.desiredOutcome || fallbackObjective,
    constraints: packet.mission.constraints,
    nonGoals: packet.mission.nonGoals,
    ...(workOrder ? {
      workOrder: {
        id: workOrder.id,
        objectiveForThisTurn: workOrder.objectiveForThisTurn,
        requiredFindingIds: workOrder.requiredFindingIds,
        acceptanceCriterionIds: workOrder.acceptanceCriterionIds,
        requiredActions: workOrder.requiredActions,
        prohibitedActions: workOrder.prohibitedActions,
        requiredVerification: workOrder.requiredVerification,
        expectedDeliverables: workOrder.expectedDeliverables,
        contextReferences: workOrder.contextReferences,
      },
    } : {}),
    acceptanceCriteria: packet.criteria.map((criterion) => ({
      id: criterion.id,
      priority: criterion.priority,
      description: criterion.description,
      verificationType: criterion.verificationType,
      verificationCommand: criterion.verificationCommand,
      runtimeProbe: criterion.runtimeProbe,
      affectedAreas: criterion.affectedAreas,
      dependsOnCriterionIds: criterion.dependsOnCriterionIds,
      verificationGroup: criterion.verificationGroup,
      verificationScope: criterion.verificationScope,
      finalOnly: criterion.finalOnly,
      mutatesWorkspace: criterion.mutatesWorkspace,
      commandVersion: criterion.commandVersion,
      effectiveStatus: effectiveStatus.get(criterion.id) ?? "unverified",
    })),
    findings: packet.findings
      .filter((finding) => ["open", "claimed_resolved"].includes(finding.status) ||
        (finding.status === "verified_resolved" && !!finding.resolutionSubmissionId && finding.resolutionSubmissionId !== packet.currentSubmissionId))
      .map((finding) => ({
        id: finding.id,
        scope: finding.scope,
        disposition: finding.disposition,
        severity: finding.severity,
        category: finding.category,
        description: finding.description,
        requiredAction: finding.requiredAction,
        requiredVerification: finding.requiredVerification,
      })),
  };
}

export const defaultLiveWaiters: LiveWaiterRegistry = (() => {
  const map = new Map<string, Set<string>>();
  return {
    add: (id) => {
      const waiterId = `waiter_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const set = map.get(id) ?? new Set<string>();
      set.add(waiterId);
      map.set(id, set);
      return waiterId;
    },
    remove: (id, waiterId) => {
      const set = map.get(id);
      if (!set) return false;
      if (waiterId) set.delete(waiterId);
      else set.clear();
      const empty = set.size === 0;
      if (empty) map.delete(id);
      return empty;
    },
    has: (id) => (map.get(id)?.size ?? 0) > 0,
  };
})();

export function isReviewer(role?: PrincipalRole): boolean {
  return role === "reviewer";
}

/**
 * Single authoritative supervised-mission admission gate for both
 * `submit_to_coding_agent({ missionContract })` and `begin_supervised_work`.
 * Always delegates to `evaluateWorkflowAdmission` when running on a real MCP
 * connection (`config.evaluateWorkflowAdmission`) or when any catalog state is
 * attached to `connectionContext`. Never silently admits a mission on an
 * unacknowledged, stale, or incomplete host surface.
 */
export function evaluateMissionControlAdmission(
  config: BridgeConfig,
  options: { requiredToolName?: string; requireMissionLedger?: boolean } = {},
): WorkflowAdmissionDecision {
  const requireLedger = options.requireMissionLedger !== false;
  if (config.evaluateWorkflowAdmission) {
    return config.evaluateWorkflowAdmission("supervised_mission_control", {
      ...(options.requiredToolName ? { requiredToolName: options.requiredToolName } : {}),
      requireMissionLedger: requireLedger,
    });
  }
  const ctx = config.connectionContext;
  if (ctx) {
    return evaluateWorkflowAdmission({
      profile: "supervised_mission_control",
      advertised: ctx.serverAdvertisedCatalog,
      confirmed: ctx.hostConfirmedCatalog,
      expectedConnectionGeneration: ctx.connectionGeneration,
      expectedMcpSessionId: ctx.mcpSessionId,
      expectedServerVersion: config.toolSurfaceVersion,
      requireHostConfirmation: true,
      ...(options.requiredToolName ? { requiredToolName: options.requiredToolName } : {}),
      ...(requireLedger ? { prerequisiteAvailable: Boolean(config.missionLedger), prerequisiteMissingLabel: "mission_ledger" } : {}),
    });
  }
  if (requireLedger && !config.missionLedger) {
    return {
      allowed: false,
      profile: "supervised_mission_control",
      errorCode: "mission_surface_unavailable",
      reason: "Mission ledger is unavailable.",
      missingCapabilities: ["mission_ledger"],
      serverAdvertisedQualified: false,
      hostConfirmedQualified: false,
    };
  }
  // Direct unit harness without connectionContext (no MCP transport).
  return {
    allowed: true,
    profile: "supervised_mission_control",
    missingCapabilities: [],
    serverAdvertisedQualified: true,
    hostConfirmedQualified: false,
  };
}

/**
 * Single authoritative mission-action host-catalog admission guard shared by
 * all mission mutation endpoints (`record_mission_outcome_observation`,
 * `run_mission_verification`, `continue_supervised_work`,
 * `approve_supervised_work`) and supervisor admin endpoints
 * (`pause_supervisor_run`, `resume_supervisor_run`, `redrive_supervisor_run`).
 *
 * On every real MCP connection (`evaluateWorkflowAdmission` or
 * `connectionContext` present), requires BOTH:
 *   1. Current, verified `supervised_mission_control` host-catalog admission; and
 *   2. Exact presence of `toolName` in the connection's current non-rejected
 *      `hostConfirmedCatalog.confirmedToolNames` (preventing direct tool-name
 *      bypass of optional or unconfirmed controls such as pause/resume/redrive).
 *
 * Preserves the narrowly scoped no-`connectionContext` unit-test harness path.
 */
export function requireMissionControlAction(
  config: BridgeConfig,
  toolName: string,
  options: { requireMissionLedger?: boolean } = {},
): { content: Array<{ type: "text"; text: string }>; isError: true } | null {
  const admission = evaluateMissionControlAdmission(config, {
    ...options,
    requiredToolName: toolName,
  });
  if (!admission.allowed) {
    const code = admission.errorCode ?? "mission_surface_incomplete";
    const detail = admission.missingCapabilities.length
      ? ` Missing capabilities: ${admission.missingCapabilities.join(", ")}.`
      : "";
    return {
      content: [{
        type: "text" as const,
        text: `${code}: ${admission.reason ?? "This connection has not confirmed the complete supervised_mission_control surface."}${detail}`,
      }],
      isError: true as const,
    };
  }
  return null;
}

/**
 * Per-connection workspace-state scope key (for setActiveSession /
 * getCurrentWorkSessionId). On stateless HTTP where mcpSessionId is absent,
 * uses the server-verified owner context rather than sharing the global
 * DEFAULT_WORKSPACE_SESSION_ID slot across unrelated callers.
 */
export function workspaceScopeSessionKey(config: ReviewerContextSource): string | undefined {
  return liveConnectionIdentity(config).mcpSessionId ?? liveOwnerContextId(config);
}

import { isActionableReviewerContext, type VerifiedReviewerContext } from "../review-routing/defaults.js";

export type ReviewerContextSource = Pick<
  BridgeConfig,
  "principalId" | "connectionContext" | "connectionConversationId" | "connectionMcpSessionId"
>;

/**
 * Resolves a verified, authenticated interactive reviewer context strictly from
 * the server's existing MCP connection-context machinery. Returns `undefined`
 * whenever authentication is denied, missing, or non-interactive (never
 * fabricating `"unknown-owner"` or inferring authority from string shape).
 */
export function resolveVerifiedReviewerContext(
  config: ReviewerContextSource,
  mode: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation",
): VerifiedReviewerContext | undefined {
  if (config.connectionContext?.reviewerContextDenialReason) return undefined;
  const principalId = livePrincipalId(config)?.trim();
  if (!principalId) return undefined;
  const trusted = config.connectionContext?.trustedOwnerContextId?.trim();
  if (trusted && isActionableReviewerContext(trusted)) {
    return { principalId, contextId: trusted, source: "trusted_owner", authenticated: true };
  }
  const transportSessionId = (config.connectionContext?.transportSessionId ?? config.connectionContext?.mcpSessionId ?? config.connectionMcpSessionId)?.trim();
  if (transportSessionId) {
    const contextId = mode === "pinned_conversation"
      ? (liveOwnerContextId(config) ?? `principal:${principalId}|mcp-session:${transportSessionId}`)
      : `principal:${principalId}|mcp-session:${transportSessionId}`;
    if (isActionableReviewerContext(contextId)) {
      return { principalId, contextId, source: "transport_session", authenticated: true };
    }
  }
  if (mode === "pinned_conversation") {
    const ownerCtx = liveOwnerContextId(config) ?? principalId;
    if (isActionableReviewerContext(ownerCtx)) {
      return { principalId, contextId: ownerCtx, source: "authenticated_principal", authenticated: true };
    }
  }
  return undefined;
}

export function liveConnectionIdentity(config: ReviewerContextSource): {
  trustedOwnerContextId?: string;
  transportSessionId?: string;
  mcpSessionId?: string;
  conversationId?: string;
  principalId?: string;
} {
  return {
    trustedOwnerContextId: config.connectionContext?.trustedOwnerContextId,
    transportSessionId: config.connectionContext?.transportSessionId,
    mcpSessionId: config.connectionContext?.mcpSessionId ?? config.connectionMcpSessionId,
    conversationId: config.connectionContext?.conversationId ?? config.connectionConversationId,
    principalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
  };
}

/**
 * The single normalization of a reviewer's durable owner-context identity.
 * Handoff claims and feedback-gate comparisons MUST use the same value, or a
 * claim made under one fallback can never satisfy the other's check.
 */
export function reviewOwnerContextId(config: ReviewerContextSource): string {
  return liveOwnerContextId(config) ?? config.principalId ?? "unknown-owner";
}

/**
 * Review-thread authority must be bound to the server-issued MCP transport
 * session, not an upstream conversation ID. The latter is correlation data
 * supplied by the host and can be copied by another conversation.
 */
export function reviewerThreadContextId(config: ReviewerContextSource): string | undefined {
  if (config.connectionContext?.reviewerContextDenialReason) return undefined;
  const identity = liveConnectionIdentity(config);
  const principalId = identity.principalId?.trim();
  if (!principalId) return undefined;
  const trusted = config.connectionContext?.trustedOwnerContextId?.trim();
  if (trusted) return trusted;
  const mcpSessionId = (config.connectionContext?.transportSessionId ?? identity.mcpSessionId)?.trim();
  if (!mcpSessionId) return undefined;
  return `principal:${principalId}|mcp-session:${mcpSessionId}`;
}

export function reviewClaimContextId(
  config: ReviewerContextSource,
  mode: "isolated_review" | "isolated_invocation" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation",
): string | undefined {
  return mode === "pinned_conversation" ? reviewOwnerContextId(config) : reviewerThreadContextId(config);
}

export function liveOwnerContextId(config: ReviewerContextSource): string | undefined {
  const identity = liveConnectionIdentity(config);
  return mcpOwnerContextId(identity);
}

/** Durable authenticated principal, distinct from transport/conversation scope and auth-source fallback labels. */
export function livePrincipalId(config: ReviewerContextSource): string | undefined {
  if (config.connectionContext) {
    return config.connectionContext.authenticatedPrincipalId?.trim() || undefined;
  }
  return config.principalId?.trim() || undefined;
}

export async function captureMissionBaseline(
  config: BridgeConfig,
  workspaceSessionId: string,
): Promise<{ baselineKind: WorkspaceSnapshotKind; baselineRef: string; baselineCommit: string }> {
  const workspace = config.workspaces.getWorkspace(workspaceSessionId);
  const baseline = await config.reviewCheckpoints.reviewChanges({
    workspaceId: workspaceSessionId,
    root: workspace.root,
    since: "workspace_open",
    markReviewed: false,
  });
  const kind = baseline.snapshot?.kind ?? baseline.snapshotKind;
  const ref = baseline.snapshot?.ref ?? baseline.snapshotRef;
  if (!kind || !ref) throw new Error("Mission baseline capture returned no normalized snapshot identity.");
  return { baselineKind: kind, baselineRef: ref, baselineCommit: ref };
}

export function isWorkerOrClient(role?: PrincipalRole): boolean {
  return role === "worker" || role === "client" || role === undefined;
}

/**
 * Proxy-managed execution/transport distinction (`native-acp`):
 * Native ACP agents such as Hermes do not receive Kontrol's MCP tool list;
 * packet movement, turn completion, and continuation resumption are mediated
 * by the ACP/proxy layer.
 */
export function usesProxyManagedTransport(agent?: Pick<AgentInfo, "capabilities">): boolean {
  return agent?.capabilities.includes("native-acp") === true;
}

/**
 * Independent capability assertion (`review-barrier`):
 * Proves that a proxy-managed adapter can convert a completed worker turn into
 * the required durable Kontrol review submission. Never conflated with
 * `usesProxyManagedTransport`.
 */
export function supportsProxyReviewBarrier(agent?: Pick<AgentInfo, "capabilities">): boolean {
  return agent?.capabilities.includes("review-barrier") === true;
}

export function reviewedProxyCapabilityDenial(
  agent: Pick<AgentInfo, "name" | "capabilities"> | undefined,
  completionPolicy: CompletionPolicy | undefined,
  workflowMode: WorkflowMode | undefined,
): string | undefined {
  if (!validWorkSessionPolicy(completionPolicy, workflowMode)) {
    return "Invalid persisted work-session policy; reconcile before dispatch.";
  }
  if (requiresReviewerApproval(completionPolicy)
    && usesProxyManagedTransport(agent) && !supportsProxyReviewBarrier(agent)) {
    return `Selected proxy adapter "${agent?.name}" advertises native-acp without review-barrier capability; refusing reviewed dispatch.`;
  }
  return undefined;
}

/** Compatibility alias for `usesProxyManagedTransport`. */
export function usesExternalReviewBarrier(agent?: Pick<AgentInfo, "capabilities">): boolean {
  return usesProxyManagedTransport(agent);
}

/**
 * Ordinary reply delivery remains an MCP-worker contract in this phase. Native
 * ACP adapters must explicitly advertise structured needs_input support before
 * they receive cold-reply resume instructions; otherwise fail closed.
 */
export function supportsMcpReplyProtocol(agent?: Pick<AgentInfo, "capabilities">): boolean {
  return !usesExternalReviewBarrier(agent);
}

export interface WorkSessionInstructionOptions {
  task?: string;
  executionMode?: string;
  taskKind?: WorkSessionTaskKind;
  taskContract?: WorkSessionTaskContract;
  auditCoverage?: AuditAreaRecord[];
  isContinuation?: boolean;
  completionPolicy?: CompletionPolicy;
}

const AUDIT_TASK_PATTERN = /\b(audit|review|security\s+review|code\s+audit|inspection|findings|vulnerability|remediation\s+plan|gap\s+analysis|production[- ]readiness|analyze\s+(?:this|the|our)\s+(?:repo|repository|codebase|project|system|service|architecture|implementation))\b/i;
// Explicit full-report intent even inside mixed implementation tasks ("Fix X,
// then provide a full report and analysis").
const FULL_REPORT_INTENT_PATTERN = /\b(full\s+report|detailed\s+analysis|full\s+analysis|comprehensive\s+(?:report|analysis)|code\s+edit\s+notes|verification\s+results|report\s+and\s+analysis|analyze\s+(?:this|the|our)\s+(?:repo|repository|codebase|project|system|service|architecture|implementation))\b/i;
// P1: an implementation verb leading the task is an explicit implementation
// intent. The word "review" inside "the review approval UI" is a product
// noun, not an audit instruction — the classifier must not mislabel it.
const IMPLEMENTATION_INTENT_PATTERN = /^\s*(?:please\s+)?(?:implement|add|build|create|fix|refactor|write|update|extend|migrate|port|introduce|design|ship)\b/i;
// Strong audit intent: "audit"/"inspect" used as a VERB over an object, or an
// explicit audit noun phrase ("perform a security review", "code audit").
const EXPLICIT_AUDIT_ACTION_PATTERN = /\b(?:audits?|auditing|inspect)\s+(?:the\s+|this\s+|our\s+|all\s+)?[a-z]|\b(?:perform|conduct|run|do)\s+(?:an?\s+)?(?:audit|code\s+audit|security\s+review|gap\s+analysis|inspection)\b|\bsecurity\s+review\b|\bcode\s+audit\b|\bgap\s+analysis\b|\bvulnerability\b|\bproduction[- ]readiness\b/i;

export function classifyWorkSessionTaskKind(
  task?: string,
  executionMode?: string,
): WorkSessionTaskKind {
  if (executionMode === "read_only_audit") return "audit";
  if (task) {
    // Explicit audit intent wins even alongside implementation verbs
    // ("Implement X, then audit Y" carries both obligations; the audit
    // contract is the safer authority to enforce).
    if (EXPLICIT_AUDIT_ACTION_PATTERN.test(task)) return "audit";
    if (IMPLEMENTATION_INTENT_PATTERN.test(task)) return "implementation";
    if (AUDIT_TASK_PATTERN.test(task)) return "audit";
  }
  return "implementation";
}

export function extractAuditRequiredComponents(
  task: string,
  explicitCriteria?: string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (item: string) => {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const item of explicitCriteria ?? []) push(item);
  if (out.length > 0) return out;

  // Combine named targets, bulleted/numbered scope items, and explicit paths so
  // an incidental file mention never drops broader product-level scope.
  const namedMatch = task.match(/\b(?:[Aa]udit|[Rr]eview|[Ii]nspect|[Aa]ssess)\s+([A-Z][A-Za-z0-9_.-]*(?:\s+[A-Z][A-Za-z0-9_.-]*)*(?:\s*(?:,|and|\+|\/)\s*[A-Z][A-Za-z0-9_.-]*(?:\s+[A-Z][A-Za-z0-9_.-]*)*)+)/);
  if (namedMatch?.[1]) {
    const parts = namedMatch[1].split(/\s*,\s*|\s+and\s+|\s*[+/]\s*/);
    for (const part of parts) {
      const cleaned = part.replace(/[.,;:)]+$/, "").trim();
      if (cleaned.length >= 2) push(cleaned);
    }
  }

  // P1: an explicit subarea enumeration ("naming permissions, UI, runtime,
  // supervision, evidence, review loop, and deployment") is the reviewer's
  // actual scope — the capitalized named-target matcher above would otherwise
  // drop every lowercase subarea and reduce the audit to the product name.
  const enumerationMatch = task.match(/\b(?:naming|covering|including|across|of)\s+((?:[A-Za-z0-9_./-]+(?:\s+[A-Za-z0-9_./-]+)?(?:\s+and\s+|\s*,\s*|\s*,?\s*(?:and|plus)\s+)?)+[A-Za-z0-9_./-]+)\s*[.;]?/);
  if (enumerationMatch?.[1] && !/[.!?]\s/.test(enumerationMatch[1])) {
    const parts = enumerationMatch[1].split(/\s*,\s*|\s*,?\s*(?:and|plus)\s+/);
    for (const part of parts) {
      const cleaned = part.replace(/[.,;:)]+$/, "").trim();
      if (cleaned.length >= 2 && cleaned.length <= 80) push(cleaned);
    }
  }

  for (const line of task.split(/\r?\n/)) {
    const bullet = line.match(/^\s*(?:[-*]|\d+\.)\s+(.{3,100})$/);
    if (bullet?.[1]) push(bullet[1]);
  }

  const pathMatches = task.match(/\b(?:src|scripts|docs|test|tests)\/[A-Za-z0-9_./-]+/g) ?? [];
  for (const match of pathMatches) push(match.replace(/[.,;:)]+$/, ""));
  if (out.length > 0) return out;

  return [...DEFAULT_AUDIT_COVERAGE_AREAS];
}

export function resolveReportDepth(
  task: string,
  options?: {
    taskKind?: WorkSessionTaskKind;
    workflowMode?: WorkflowMode;
    reportDepth?: "brief" | "full";
    executionMode?: string;
  },
): "brief" | "full" {
  const taskKind = options?.taskKind ?? classifyWorkSessionTaskKind(task, options?.executionMode);
  if (
    taskKind === "audit"
    || options?.workflowMode === "kontrol_enforced"
    || FULL_REPORT_INTENT_PATTERN.test(task)
  ) {
    return "full";
  }
  return options?.reportDepth ?? "brief";
}

export function requiresAuditCoverageMatrix(contract?: Pick<WorkSessionTaskContract, "taskKind">): boolean {
  return contract?.taskKind === "audit";
}

export function requiresFullReport(contract?: Pick<WorkSessionTaskContract, "taskKind" | "requireCompleteReport" | "reportDepth">): boolean {
  return Boolean(
    contract?.taskKind === "audit"
    || contract?.requireCompleteReport
    || contract?.reportDepth === "full",
  );
}

export function buildWorkSessionTaskContract(
  task: string,
  options?: {
    executionMode?: string;
    taskKind?: WorkSessionTaskKind;
    requiredComponents?: string[];
    workflowMode?: WorkflowMode;
    reportDepth?: "brief" | "full";
  },
): WorkSessionTaskContract {
  const taskKind = options?.taskKind ?? classifyWorkSessionTaskKind(task, options?.executionMode);
  const reportDepth = resolveReportDepth(task, {
    taskKind,
    workflowMode: options?.workflowMode,
    reportDepth: options?.reportDepth,
    executionMode: options?.executionMode,
  });
  const requiredComponents = taskKind === "audit"
    ? extractAuditRequiredComponents(task, options?.requiredComponents)
    : options?.requiredComponents;
  const requireCompleteReport = reportDepth === "full";
  return {
    taskKind,
    originalTask: task,
    ...(requiredComponents?.length ? { requiredComponents } : {}),
    requireCompleteReport,
    reportDepth,
  };
}

export function isAuditReportingTask(options?: WorkSessionInstructionOptions): boolean {
  if (options?.taskKind === "audit" || options?.taskContract?.taskKind === "audit") return true;
  if (options?.taskKind === "implementation" || options?.taskContract?.taskKind === "implementation") return false;
  if (options?.executionMode === "read_only_audit") return true;
  if (options?.task && AUDIT_TASK_PATTERN.test(options.task)) return true;
  return false;
}

export function workSessionInstructions(
  workSessionId: string,
  agent?: Pick<AgentInfo, "capabilities">,
  options?: WorkSessionInstructionOptions,
): string {
  const isAudit = isAuditReportingTask(options);
  const coverageLines = (() => {
    if (!isAudit) return [];
    const coverage = options?.auditCoverage ?? [];
    if (coverage.length > 0) {
      const inspected = coverage.filter((a) => a.status === "inspected").map((a) => a.area);
      const remaining = coverage.filter((a) => a.status === "uninspected" || a.status === "in_progress").map((a) => a.area);
      const blocked = coverage.filter((a) => a.status === "blocked").map((a) => `${a.area} (${a.blockerReason ?? "blocked"})`);
      return [
        inspected.length ? `Already inspected areas (do not repeat): ${inspected.join(", ")}.` : undefined,
        remaining.length ? `Remaining required audit areas: ${remaining.join(", ")}.` : undefined,
        blocked.length ? `Blocked audit areas: ${blocked.join(", ")}.` : undefined,
      ].filter(Boolean) as string[];
    }
    return options?.taskContract?.requiredComponents?.length
      ? [`Required audit coverage areas: ${options.taskContract.requiredComponents.join(", ")}.`]
      : [];
  })();

  if (options?.completionPolicy === "agent_completion") {
    const report = isAudit
      ? ["Report required audit coverage with source evidence, verification gaps and blockers; do not call incomplete coverage complete.", ...coverageLines].join(" ")
      : "Return the actual outcome, the requested verification and any remaining blockers.";
    return `[Kontrol work session ${workSessionId}] Complete this bounded task using the existing session. ${report} This session uses agent completion, not a reviewer approval barrier. Do not start another work session or block waiting for approval.`;
  }

  const implementationReportInstruction = options?.taskContract?.reportDepth === "full" || options?.taskContract?.requireCompleteReport
    ? "Provide a complete, structured, evidence-backed implementation report containing explicit sections for: Conclusion, Scope, Changes (file, description, rationale — or explicit no-changes explanation), Verification (checks with outcome passed/failed/not_run and evidence references), Remaining Issues, Limitations, and Recommended Next Steps. Terse stubs such as 'Done.' are rejected."
    : "Preserve the original user's requested depth and reporting format (or provide a concise execution status with key verification results if no deeper format was requested).";

  if (usesExternalReviewBarrier(agent)) {
    const reportingRequirement = isAudit
      ? [
          "You are performing a source-backed audit of the specified repository and exact revision.",
          "Maintain the required coverage checklist throughout the run. For every required area: inspect the relevant implementation, identify applicable test coverage, record file-specific findings (file paths, symbols, and line references) with supporting evidence, provide concrete correction instructions and negative tests, mark unverified behavior and outstanding verification gaps explicitly, and record blockers with their causes and impact.",
          "Do not equate completion of an agent turn with completion of the audit. Do not declare the audit complete while required coverage remains unaccounted for. A report summary is not a substitute for the complete deliverable; preserve the original user's requested depth and format and report the coverage matrix plus every unresolved verification requirement.",
          options?.isContinuation && options?.taskContract?.originalTask
            ? `Original persisted audit contract (must remain preserved across this continuation): ${options.taskContract.originalTask}`
            : undefined,
          ...coverageLines,
        ].filter(Boolean).join(" ")
      : implementationReportInstruction;
    return `[Kontrol work session ${workSessionId}] This is a native ACP turn. Complete the bounded work order, run the requested checks. ${reportingRequirement} Kontrol will capture the review submission and enforce the human-review barrier after your turn returns; report depth does not affect approval authority. Do not wait for or search for submit_for_review, await_review_feedback, or start_work_session tools.`;
  }
  const mcpReportingSuffix = isAudit
    ? ` ${[
        "Maintain durable audit coverage via update_audit_coverage as you inspect each required area with source evidence; do not submit_for_review as complete while required coverage remains uninspected.",
        ...coverageLines,
      ].join(" ")}`
    : ` ${implementationReportInstruction}`;
  return `[Kontrol work session ${workSessionId}] Use this existing session: call submit_for_review with sessionId="${workSessionId}" when done, then await_review_feedback(sessionId="${workSessionId}"). Do NOT call start_work_session.${mcpReportingSuffix}`;
}

export function forbidden(role?: PrincipalRole, tool?: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return {
    content: [{ type: "text" as const, text: `Forbidden: ${tool ?? "this tool"} requires a different role (current: ${role ?? "unknown"}).` }],
    isError: true,
  };
}

/**
 * Deny a reviewer-only bridge tool when the connection has no resolvable
 * reviewer authority. Returns the tool error, or undefined when the authority
 * is valid. A valid reviewer on a stateless transport is never reported as a
 * wrong-role client, and a missing identity never silently becomes the global
 * recovery surface.
 */
export function reviewerAuthorityDenial(config: BridgeConfig): { content: Array<{ type: "text"; text: string }>; isError: true } | undefined {
  const authority = resolveReviewerAuthority({
    principalRole: config.principalRole,
    connectionContext: config.connectionContext,
  });
  if (authority.kind === "none") {
    return { content: [{ type: "text" as const, text: reviewerAuthorityErrorText(authority) }], isError: true as const };
  }
  return undefined;
}

export function resolveDelegationContext(
  config: BridgeConfig,
  input: {
    workspaceSessionId?: string;
    workspaceId?: string;
    workSessionId?: string;
    sessionId?: string;
  },
): { workspaceSessionId?: string; workSessionId?: string; error?: string } {
  if (input.workspaceId && input.workspaceSessionId && input.workspaceId !== input.workspaceSessionId) {
    return { error: "workspaceId conflicts with workspaceSessionId." };
  }
  if (input.workSessionId && input.sessionId && input.workSessionId !== input.sessionId) {
    return { error: "workSessionId conflicts with sessionId." };
  }
  const workSessionId = input.workSessionId ?? input.sessionId;
  const existingSession = workSessionId ? config.workSessions.get(workSessionId) : undefined;
  const workspaceSessionId = input.workspaceSessionId ?? input.workspaceId ?? existingSession?.workspaceSessionId;

  if (workSessionId && !existingSession) {
    return { workSessionId, workspaceSessionId, error: `Unknown work session: ${workSessionId}.` };
  }
  if (!workspaceSessionId) {
    return {
      workSessionId,
      error: "Unknown workspace. Supply workspaceId/workspaceSessionId, or pass an existing workSessionId/sessionId.",
    };
  }
  try {
    config.workspaces.getWorkspace(workspaceSessionId);
  } catch {
    return { workSessionId, workspaceSessionId, error: `Unknown workspace: ${workspaceSessionId}.` };
  }
  if (existingSession && existingSession.workspaceSessionId !== workspaceSessionId) {
    return {
      workSessionId,
      workspaceSessionId,
      error: `Work session ${workSessionId} belongs to a different workspace (${existingSession.workspaceSessionId}), not ${workspaceSessionId}.`,
    };
  }
  return { workspaceSessionId, workSessionId };
}

/**
 * P0 #6: a dispatched worker is cryptographically bound to exactly one signed
 * work session. It must not act on a different session — cross-session access
 * defeats the correlation contract. Enforced only when a binding is present
 * (a non-dispatched client has no connectionWorkSessionId and is unrestricted).
 */
function isLiveWorkerLeaseValid(
  lease: ReturnType<BridgeConfig["workSessions"]["getWorkspaceLeaseForSession"]>,
  nonce: string | undefined,
): boolean {
  if (!nonce) return !lease;
  if (!lease) return false;
  if (lease.leaseNonce !== nonce) return false;
  const expiresMs = Date.parse(lease.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > Date.now();
}

export function assertWorkerSessionBinding(config: BridgeConfig, sessionId: string) {
  if (config.principalRole === "worker") {
    const boundSessionId = config.connectionWorkSessionId ?? config.connectionContext?.workSessionId;
    if (!boundSessionId && config.connectionContext) {
      return forbidden(config.principalRole, "unbound worker session access");
    }
    if (boundSessionId && sessionId !== boundSessionId) {
      return forbidden(config.principalRole, "cross-session access");
    }
    if (boundSessionId === sessionId) {
      const lease = config.workSessions.getWorkspaceLeaseForSession(sessionId);
      const nonce = config.connectionWorkspaceLeaseNonce ?? config.connectionContext?.workspaceLeaseNonce;
      if (nonce) {
        if (!isLiveWorkerLeaseValid(lease, nonce)) {
          return forbidden(config.principalRole, "stale workspace lease");
        }
      } else if (lease) {
        return forbidden(config.principalRole, "stale workspace lease");
      }
    }
  }
  return null;
}

/**
 * F02: worker-specific delivery/consumption must never ride the permissive
 * legacy `requireWorkSessionRead` worker branch. A worker may only create,
 * consume, or acknowledge messages for the exact work session its signed
 * envelope bound it to; an unbound worker (which should not occur for a
 * verified token, but must fail closed regardless) has no such authority.
 * Ordinary clients are not workers and are left to the read/owner-context
 * checks in their own tools.
 */
export function requireWorkerDeliveryBinding(config: BridgeConfig, sessionId: string) {
  if (config.principalRole !== "worker") return null;
  const boundSessionId = config.connectionWorkSessionId ?? config.connectionContext?.workSessionId;
  if (!boundSessionId) {
    return forbidden(config.principalRole, "unbound worker has no message delivery authority");
  }
  if (boundSessionId !== sessionId) {
    return forbidden(config.principalRole, "cross-session message delivery");
  }
  return assertWorkerSessionBinding(config, sessionId);
}

export function requireWorkSessionMutation(config: BridgeConfig, sessionId: string) {
  // P1: A denied/invalid/expired/revoked reviewer context on a real MCP
  // connection must NEVER regain mutation authority via globalRecoveryCapability,
  // matching owner context, durable-principal recovery, or any fallback.
  if (isReviewer(config.principalRole) && config.connectionContext) {
    const reviewerDenied = reviewerAuthorityDenial(config);
    if (reviewerDenied) return reviewerDenied;
  }
  // Mutations must not inherit the durable-principal read-recovery branch:
  // result visibility is broader than the authority to resume, approve,
  // cancel, or otherwise modify a work session.
  const canMutate = canMutateWorkSession(config, sessionId);
  if (canMutate) return null;
  const access = requireWorkSessionRead(config, sessionId);
  if (access) return access;
  return forbidden(config.principalRole, "work-session mutation");
}

/**
 * Operation-specific federated participant authorization helper (F-015..F-018).
 * Returns `null` if the caller is NOT a participant connection, or if the
 * participant is authorized for the exact operation; returns a typed MCP tool
 * error response if denied (never falling through to broader reviewer/owner checks).
 */
export function requireParticipantOperation(
  config: BridgeConfig,
  operation: ParticipantOperation,
  target: {
    toolName?: string;
    workSessionId?: string;
    workspaceSessionId?: string;
    assignmentId?: string;
    executionGeneration?: number;
  } = {},
) {
  const ctx = config.connectionContext;
  if (!ctx?.authenticatedParticipant && !ctx?.participantAuthError) return null;
  if (!config.db) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: participant authorization database is unavailable." }],
      structuredContent: { ok: false, errorCode: "invalid_credential", error: "Participant authorization database is unavailable." },
      isError: true as const,
    };
  }
  const decision = authorizeParticipantOperation({
    db: config.db,
    workspaces: config.workspaces,
    connectionContext: ctx,
    operation,
    ...target,
  });
  if (decision.allowed) return null;
  return {
    content: [{ type: "text" as const, text: decision.reason }],
    structuredContent: { ok: false, errorCode: decision.code, error: decision.reason },
    isError: true as const,
  };
}

function canMutateWorkSession(config: BridgeConfig, sessionId: string): boolean {
  if (config.principalRole === "worker") {
    const boundSessionId = config.connectionWorkSessionId ?? config.connectionContext?.workSessionId;
    if (boundSessionId !== sessionId) return false;
    const lease = config.workSessions.getWorkspaceLeaseForSession(sessionId);
    const nonce = config.connectionWorkspaceLeaseNonce ?? config.connectionContext?.workspaceLeaseNonce;
    if (nonce) return isLiveWorkerLeaseValid(lease, nonce);
    return !lease;
  }
  const ctx = config.connectionContext;
  if (ctx?.authenticatedParticipant || ctx?.participantAuthError) {
    // F-016: Federated participants NEVER inherit generic session mutation via
    // `task:review`! Generic work-session mutations (such as cancel_work_session)
    // require explicit `cancel_session` ownership (`task:delegate` + controller).
    if (!config.db) return false;
    const decision = authorizeParticipantOperation({
      db: config.db,
      workspaces: config.workspaces,
      connectionContext: ctx,
      operation: "cancel_session",
      workSessionId: sessionId,
    });
    return decision.allowed;
  }
  if (isReviewer(config.principalRole) && ctx) {
    if (reviewerAuthorityDenial(config)) return false;
  }
  const session = config.workSessions.get(sessionId);
  if (config.connectionContext?.globalRecoveryCapability === true && isReviewer(config.principalRole)) {
    return true;
  }
  const owner = liveOwnerContextId(config);
  if (config.connectionContext || owner) {
    if (!owner) return false;
    return !session?.ownerContextId || session.ownerContextId === owner;
  }
  return isReviewer(config.principalRole);
}

export function requireWorkSessionRead(config: BridgeConfig, sessionId: string) {
  if (config.principalRole === "worker") {
    const boundSessionId = config.connectionWorkSessionId ?? config.connectionContext?.workSessionId;
    if (boundSessionId) {
      return boundSessionId === sessionId
        ? null
        : forbidden(config.principalRole, "cross-session work-session read");
    }
    // Fail closed on real MCP connections: an unbound worker connection must
    // never read arbitrary work sessions. Legacy unit harnesses without
    // connectionContext preserve their existing fixture behavior.
    if (config.connectionContext) {
      return forbidden(config.principalRole, "unbound worker work-session read");
    }
    return null;
  }
  const ctx = config.connectionContext;
  if (ctx?.authenticatedParticipant || ctx?.participantAuthError) {
    return requireParticipantOperation(config, "inspect_submission", { workSessionId: sessionId });
  }
  // P1: Enforce canonical reviewer-context denial on real MCP connections
  // BEFORE globalRecoveryCapability, durable-principal recovery, or owner
  // matching so an invalid/expired/revoked reviewer context can never revive.
  if (isReviewer(config.principalRole) && ctx) {
    const reviewerDenied = reviewerAuthorityDenial(config);
    if (reviewerDenied) return reviewerDenied;
  }
  if (config.connectionContext?.globalRecoveryCapability === true && isReviewer(config.principalRole)) {
    return null;
  }
  const session = config.workSessions.get(sessionId);
  const owner = liveOwnerContextId(config);
  const principal = livePrincipalId(config);
  // A reconnecting owner has a durable principal but may not have the original
  // conversation or transport. That identity is enough to read its delegated
  // job result; it never broadens mutation or cross-conversation access.
  if (session?.principalId && principal && session.principalId === principal) return null;
  if (session?.ownerContextId && owner && session.ownerContextId !== owner) {
    return forbidden(config.principalRole, "cross-conversation work-session read");
  }
  // A real HTTP reviewer without transport identity is never an implicit global
  // administrator. Direct unit harnesses may opt into the legacy global view
  // by omitting connectionContext entirely.
  if (config.connectionContext && !owner) {
    return forbidden(config.principalRole, "missing transport identity");
  }
  // An ownerless reviewer is the explicit global reviewer surface. An owner
  // scoped reviewer is still constrained to its conversation.
  if (isReviewer(config.principalRole)) return null;
  return forbidden(config.principalRole, "work-session read");
}

export async function acquireCheckoutModifyLease(
  config: BridgeConfig,
  workspaceSessionId: string,
  workSessionId: string,
  options: { takeover?: boolean; validateBeforeAcquire?: () => string | null } = {},
) {
  const workspace = config.workspaces.getWorkspace(workspaceSessionId);
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(workspace.root);
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: `Unable to resolve checkout root for ${workspaceSessionId}: ${error instanceof Error ? error.message : String(error)}` }],
      isError: true as const,
    };
  }
  const revalidationError = options.validateBeforeAcquire?.();
  if (revalidationError) {
    return {
      content: [{ type: "text" as const, text: revalidationError }],
      isError: true as const,
    };
  }
  const lease = config.workSessions.acquireWorkspaceLease({
    canonicalRoot,
    workspaceSessionId,
    workSessionId,
    takeover: options.takeover,
  });
  if (lease.acquired) return null;
  const conflictingLease = config.workSessions.getActiveWorkspaceLease(canonicalRoot);
  const conflictMessage = conflictingLease?.leaseKind === "peer_job"
    ? `Workspace is reserved by peer job ${conflictingLease.ownerInstanceId.replace(/^peer-job:/, "")}; wait for result staging or cancel/reconcile that peer job before dispatching another modifying worker.`
    : `Workspace root is already controlled by work session ${lease.conflictingWorkSessionId}. Use a separate worktree or cancel the existing session before dispatching another modifying worker.`;
  return {
    content: [{
      type: "text" as const,
      text: conflictMessage,
    }],
    structuredContent: {
      conflict: {
        canonicalRoot,
        conflictingWorkSessionId: lease.conflictingWorkSessionId,
        workspaceSessionId: lease.workspaceSessionId,
        expiresAt: lease.expiresAt,
      },
    },
    isError: true as const,
  };
}

export function checkoutLeaseNonce(config: BridgeConfig, workSessionId: string): string | undefined {
  return config.workSessions.getWorkspaceLeaseForSession(workSessionId)?.leaseNonce;
}

export function checkoutLeaseMetadata(config: BridgeConfig, workSessionId: string): {
  workspaceLeaseNonce?: string;
  workspaceLeaseExpiresAt?: string;
} {
  const lease = config.workSessions.getWorkspaceLeaseForSession(workSessionId);
  return lease
    ? { workspaceLeaseNonce: lease.leaseNonce, workspaceLeaseExpiresAt: lease.expiresAt }
    : {};
}

export function parsePatchFiles(patch: string): Array<{ path: string; operation: "add" | "update" | "delete"; additions: number; removals: number }> {
  const files: Array<{ path: string; operation: "add" | "update" | "delete"; additions: number; removals: number }> = [];
  const blocks = patch.split(/^diff --git /m).filter(Boolean);
  for (const block of blocks) {
    const headerLines = block.split("\n");
    const newFileMatch = headerLines.find((l) => l.startsWith("+++ "));
    const oldFileMatch = headerLines.find((l) => l.startsWith("--- "));
    const newPath = newFileMatch ? unquoteGitPath(newFileMatch.slice(4).trim()).replace(/^\/dev\/null$/, "").replace(/^b\//, "") : "";
    const oldPath = oldFileMatch ? unquoteGitPath(oldFileMatch.slice(4).trim()).replace(/^\/dev\/null$/, "").replace(/^a\//, "") : "";
    const path = newPath || oldPath;
    let additions = 0;
    let removals = 0;
    let inHunk = false;
    for (const l of headerLines) {
      if (l.startsWith("@@")) { inHunk = true; continue; }
      if (!inHunk) continue;
      if (l.startsWith("+") && !l.startsWith("+++")) additions++;
      else if (l.startsWith("-") && !l.startsWith("---")) removals++;
    }
    const operation: "add" | "update" | "delete" = !oldPath || oldPath === "/dev/null" ? "add" : !newPath || newPath === "/dev/null" ? "delete" : "update";
    if (path) files.push({ path, operation, additions, removals });
  }
  return files;
}

export function renderMissionPrompt(config: BridgeConfig, workSessionId: string, fallbackObjective: string): string {
  const packet = config.missionLedger?.getPacket(workSessionId);
  if (!packet) return "";
  const contract = projectMissionExecutionContract(packet, fallbackObjective);
  if (!contract) return "";
  const lines: string[] = [];
  lines.push("Kontrol supervised mission contract:");
  lines.push(`Objective: ${contract.objective}`);
  lines.push(`Desired outcome: ${contract.desiredOutcome}`);
  if (contract.constraints.length) lines.push(`Constraints (must follow): ${JSON.stringify(contract.constraints)}`);
  if (contract.nonGoals.length) lines.push(`Non-goals (do not implement): ${JSON.stringify(contract.nonGoals)}`);
  if (contract.workOrder) {
    const workOrder = contract.workOrder;
    lines.push("");
    lines.push(`Current work order ${workOrder.id}: ${workOrder.objectiveForThisTurn}`);
    if (workOrder.requiredFindingIds.length) lines.push(`Required finding IDs: ${workOrder.requiredFindingIds.join(", ")}`);
    if (workOrder.acceptanceCriterionIds.length) lines.push(`Acceptance criterion IDs: ${workOrder.acceptanceCriterionIds.join(", ")}`);
    if (workOrder.requiredActions.length) lines.push(`Required actions: ${workOrder.requiredActions.join("; ")}`);
    if (workOrder.prohibitedActions.length) lines.push(`Prohibited actions: ${workOrder.prohibitedActions.join("; ")}`);
    if (workOrder.requiredVerification.length) lines.push(`Required verification: ${JSON.stringify(workOrder.requiredVerification)}`);
    if (workOrder.expectedDeliverables.length) lines.push(`Expected deliverables: ${workOrder.expectedDeliverables.join("; ")}`);
    if (workOrder.contextReferences.length) lines.push(`Context references: ${workOrder.contextReferences.join("; ")}`);
  }
  if (contract.acceptanceCriteria.length) {
    lines.push("");
    lines.push("Acceptance criteria:");
    for (const criterion of contract.acceptanceCriteria) {
      const details = [
        criterion.effectiveStatus,
        `verification=${criterion.verificationType}`,
        ...(criterion.verificationCommand ? [`command=${criterion.verificationCommand}`] : []),
        ...(criterion.runtimeProbe ? [`runtime probe=${JSON.stringify(criterion.runtimeProbe)}`] : []),
        `scope=${criterion.verificationScope}`,
        ...(criterion.affectedAreas.length ? [`areas=${criterion.affectedAreas.join(", ")}`] : []),
        ...(criterion.verificationGroup ? [`group=${criterion.verificationGroup}`] : []),
        ...(criterion.dependsOnCriterionIds.length ? [`depends on ${criterion.dependsOnCriterionIds.join(", ")}`] : []),
        ...(criterion.commandVersion ? [`command version=${criterion.commandVersion}`] : []),
        ...(criterion.finalOnly ? ["final-only"] : []),
        ...(criterion.mutatesWorkspace ? ["mutates workspace"] : []),
      ];
      lines.push(`- ${criterion.id} (${criterion.priority}): ${criterion.description} [${details.join("; ")}]`);
    }
  }
  if (contract.findings.length) {
    lines.push("");
    lines.push("Open findings to address:");
    for (const finding of contract.findings) {
      lines.push(`- ${finding.id} (${finding.severity}; ${finding.scope}; ${finding.disposition}; ${finding.category}): ${finding.description}`);
      lines.push(`  Required action: ${finding.requiredAction}`);
      if (finding.requiredVerification.length) lines.push(`  Required verification: ${JSON.stringify(finding.requiredVerification)}`);
    }
  }
  // supervisorInstructions intentionally remains supervisor-only. It is not a
  // worker requirement and must not be confused with the user-authored mission
  // contract or work-order instructions.
  lines.push("");
  lines.push("Submit evidence in your review summary. The authenticated designated reviewer decides mission completion; do not self-approve.");
  return lines.join("\n");
}

export async function resolveHealthyAgentUrl(config: BridgeConfig, agentName?: string): Promise<string> {
  const selection = await selectHealthyAgent(config.agentRegistry.listAlive(), {
    name: agentName,
    role: "agent",
    adapterSecret: config.adapterSecret,
    clientPlatformHint: config.connectionContext?.clientPlatformHint,
  });
  if (!selection.agent) throw new Error(`No healthy ${agentName ? `${agentName} ` : ""}ACP agent available to resume`);
  return selection.agent.url;
}
