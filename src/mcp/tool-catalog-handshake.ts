import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES } from "./protocol-contract-registry.js";
import { CANONICAL_INVOCATION_REVIEWER_TOOL_NAMES } from "../reviewer-invocation/catalog-descriptor.js";

export const TOOL_CATALOG_ACK_METHOD = "notifications/experimental/kontrol/tool-catalog-accepted";
export const TOOL_CATALOG_ACK_CAPABILITY = "kontrol.dev/tool-catalog-ack-v1";

export type WebUiToolSurfaceAssurance =
  | "qualified"
  | "discovered_current"
  | "incompatible"
  | "unknown";

export interface ToolCatalogFingerprint {
  sha256: string;
  toolCount: number;
}

export type ToolCatalogHandshakeRejectionReason =
  | "tools_list_not_observed"
  | "client_capability_missing"
  | "server_version_mismatch"
  | "capture_id_mismatch"
  | "host_catalog_fingerprint_mismatch"
  | "host_catalog_tool_count_mismatch"
  | "workflow_profile_incomplete";

/**
 * Separates protocol-level catalog coverage from exact full-catalog match:
 * - `full_confirmed`: host cryptographically confirmed the complete server catalog.
 * - `capped_prefix_confirmed`: host cryptographically confirmed an exact registration-order prefix (valid for workflows whose requirements fit in that prefix, never for full-surface missions).
 * - `invalid_or_stale`: missing tools/list, unsupported extension, version/hash/captureId mismatch, or unverified tool count.
 */
export type ToolCatalogAcknowledgementCoverage =
  | "full_confirmed"
  | "capped_prefix_confirmed"
  | "invalid_or_stale";

export type WorkflowProfileId =
  | "ordinary_coding_review"
  | "supervised_mission_control"
  | "direct_audit"
  | "worker_execution"
  | "external_invocation_reviewer"
  | "webui_automation_reviewer"
  | "worker_control"
  | "pty_review_relay"
  | "participant_execution"
  | "participant_review"
  | "peer_workspace"
  | "origin_transfer_recovery";

export type CapabilityRequirement =
  | { readonly kind: "tool"; readonly name: string }
  | { readonly kind: "any_of"; readonly label: string; readonly tools: readonly string[] };

const reqTool = (name: string): CapabilityRequirement => Object.freeze({ kind: "tool", name });
const reqAny = (label: string, tools: readonly string[]): CapabilityRequirement =>
  Object.freeze({ kind: "any_of", label, tools: Object.freeze([...tools]) });

export interface WorkflowProfileQualification {
  profile: WorkflowProfileId;
  qualified: boolean;
  missingActions: string[];
}

export interface CatalogWorkflowQualification {
  qualifiedProfiles: WorkflowProfileId[];
  profiles: Record<WorkflowProfileId, WorkflowProfileQualification>;
}

/** Server-advertised tools/list snapshot — never proves host retention or callability. */
export interface ServerAdvertisedCatalog {
  readonly serverVersion: string;
  readonly connectionGeneration: string;
  readonly mcpSessionId?: string;
  readonly fingerprint: ToolCatalogFingerprint;
  readonly toolNames: readonly string[];
  readonly toolDescriptors: readonly Record<string, unknown>[];
  readonly observedAt: string;
  readonly advertisedProfiles: CatalogWorkflowQualification;
}

/** Host-confirmed catalog bound to exact connection generation, version, and hash. */
export interface HostConfirmedCatalog {
  readonly status: "confirmed_full" | "confirmed_capped_prefix" | "rejected";
  readonly serverVersion: string;
  readonly connectionGeneration: string;
  readonly mcpSessionId?: string;
  readonly captureId?: string;
  readonly hostCatalogSha256: string;
  readonly hostToolCount: number;
  readonly confirmedToolNames: readonly string[];
  readonly qualifiedProfiles: CatalogWorkflowQualification;
  readonly confirmedAt: string;
  readonly reason?: ToolCatalogHandshakeRejectionReason;
}

export type WorkflowAdmissionErrorCode =
  | "mission_surface_unacknowledged"
  | "mission_surface_incomplete"
  | "mission_surface_stale"
  | "mission_surface_unavailable"
  | "mission_action_unconfirmed";

export interface WorkflowAdmissionDecision {
  readonly allowed: boolean;
  readonly profile: WorkflowProfileId;
  readonly errorCode?: WorkflowAdmissionErrorCode;
  readonly reason?: string;
  readonly missingCapabilities: readonly string[];
  readonly serverAdvertisedQualified: boolean;
  readonly hostConfirmedQualified: boolean;
}

export function buildServerAdvertisedCatalog(input: {
  serverVersion: string;
  connectionGeneration: string;
  mcpSessionId?: string;
  descriptor: unknown;
  observedAt?: string;
}): ServerAdvertisedCatalog | undefined {
  const fingerprint = fingerprintToolCatalog(input.descriptor);
  if (!fingerprint) return undefined;
  const rawTools = (input.descriptor as { tools?: unknown[] }).tools ?? [];
  const toolDescriptors = rawTools.filter(
    (tool): tool is Record<string, unknown> => Boolean(tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string"),
  );
  const toolNames = toolDescriptors.map((tool) => String(tool.name));
  return {
    serverVersion: input.serverVersion,
    connectionGeneration: input.connectionGeneration,
    ...(input.mcpSessionId ? { mcpSessionId: input.mcpSessionId } : {}),
    fingerprint,
    toolNames,
    toolDescriptors,
    observedAt: input.observedAt ?? new Date().toISOString(),
    advertisedProfiles: qualifyCatalogWorkflowProfiles(toolNames),
  };
}

export function evaluateToolCatalogAcknowledgement(input: {
  expected?: ToolCatalogFingerprint;
  advertised?: ServerAdvertisedCatalog;
  received: Pick<ToolCatalogAcceptedNotification["params"], "serverVersion" | "hostCatalogSha256" | "hostToolCount" | "captureId">;
  authoritativeServerVersion: string;
  clientSupportsExtension: boolean;
  observedToolNames?: readonly string[];
  requiredProfiles?: readonly WorkflowProfileId[];
  connectionGeneration?: string;
  mcpSessionId?: string;
  /**
   * Optional expected capture ID for offline qualification verifiers and tests.
   * At runtime, `captureId` is caller-provided qualification-evidence correlation
   * metadata (NEVER an authorization credential); correlation across catalog
   * acknowledgement, SSE stream, and external observation records is enforced by
   * `McpQualificationEvidenceJournal.recordQualificationAssociation()`.
   */
  expectedCaptureId?: string;
  confirmedAt?: string;
}): {
  status: "accepted" | "rejected";
  acknowledgementCoverage: ToolCatalogAcknowledgementCoverage;
  partialQualified: boolean;
  reason?: ToolCatalogHandshakeRejectionReason;
  workflowQualification?: CatalogWorkflowQualification;
  hostConfirmedCatalog?: HostConfirmedCatalog;
} {
  const expected = input.advertised?.fingerprint ?? input.expected;
  const observedNames = input.advertised?.toolNames ?? input.observedToolNames;
  const descriptors = input.advertised?.toolDescriptors;
  const received = input.received;
  const confirmedAt = input.confirmedAt ?? new Date().toISOString();
  const generation = input.advertised?.connectionGeneration ?? input.connectionGeneration ?? "unbounded";
  const mcpSessionId = input.advertised?.mcpSessionId ?? input.mcpSessionId;
  const normalizedCaptureId = typeof received.captureId === "string" && received.captureId.trim()
    ? received.captureId.trim()
    : undefined;

  const makeRejected = (
    reason: ToolCatalogHandshakeRejectionReason,
    confirmedToolNames: readonly string[] = [],
    confirmedStatus: HostConfirmedCatalog["status"] = "rejected",
  ) => {
    const workflowQualification = observedNames !== undefined
      ? qualifyCatalogWorkflowProfiles(confirmedToolNames)
      : undefined;
    const acknowledgementCoverage: ToolCatalogAcknowledgementCoverage =
      confirmedStatus === "confirmed_full"
        ? "full_confirmed"
        : confirmedStatus === "confirmed_capped_prefix"
          ? "capped_prefix_confirmed"
          : "invalid_or_stale";
    const partialQualified = confirmedStatus === "confirmed_capped_prefix"
      && Boolean(workflowQualification && workflowQualification.qualifiedProfiles.length > 0);
    const hostConfirmedCatalog: HostConfirmedCatalog | undefined = workflowQualification
      ? {
          status: confirmedStatus,
          serverVersion: received.serverVersion,
          connectionGeneration: generation,
          ...(mcpSessionId ? { mcpSessionId } : {}),
          ...(normalizedCaptureId ? { captureId: normalizedCaptureId } : {}),
          hostCatalogSha256: received.hostCatalogSha256,
          hostToolCount: received.hostToolCount,
          confirmedToolNames,
          qualifiedProfiles: workflowQualification,
          confirmedAt,
          reason,
        }
      : undefined;
    return {
      status: "rejected" as const,
      acknowledgementCoverage,
      partialQualified,
      reason,
      ...(workflowQualification ? { workflowQualification } : {}),
      ...(hostConfirmedCatalog ? { hostConfirmedCatalog } : {}),
    };
  };

  if (!expected) return makeRejected("tools_list_not_observed");
  if (!input.clientSupportsExtension) return makeRejected("client_capability_missing");
  if (received.serverVersion !== input.authoritativeServerVersion) return makeRejected("server_version_mismatch");
  if (input.expectedCaptureId && normalizedCaptureId !== input.expectedCaptureId) {
    return makeRejected("capture_id_mismatch");
  }

  // Exact full-catalog confirmation.
  if (received.hostCatalogSha256 === expected.sha256 && received.hostToolCount === expected.toolCount) {
    const fullNames = observedNames ?? [];
    const workflowQualification = observedNames !== undefined
      ? qualifyCatalogWorkflowProfiles(fullNames)
      : undefined;
    if (input.requiredProfiles?.length && workflowQualification) {
      const missingRequiredProfile = input.requiredProfiles.some(
        (profile) => !workflowQualification.profiles[profile]?.qualified,
      );
      if (missingRequiredProfile) {
        return makeRejected("workflow_profile_incomplete", fullNames, "confirmed_full");
      }
    }
    const hostConfirmedCatalog: HostConfirmedCatalog | undefined = workflowQualification
      ? {
          status: "confirmed_full",
          serverVersion: input.authoritativeServerVersion,
          connectionGeneration: generation,
          ...(mcpSessionId ? { mcpSessionId } : {}),
          ...(normalizedCaptureId ? { captureId: normalizedCaptureId } : {}),
          hostCatalogSha256: received.hostCatalogSha256,
          hostToolCount: received.hostToolCount,
          confirmedToolNames: fullNames,
          qualifiedProfiles: workflowQualification,
          confirmedAt,
        }
      : undefined;
    return {
      status: "accepted",
      acknowledgementCoverage: "full_confirmed",
      partialQualified: false,
      ...(workflowQualification ? { workflowQualification } : {}),
      ...(hostConfirmedCatalog ? { hostConfirmedCatalog } : {}),
    };
  }

  // Cryptographically verify a capped host prefix: NEVER assume a capped host
  // kept the first N tools from toolCount alone — require the SHA-256 of the
  // exact registration-order prefix descriptors[0..hostToolCount) to match.
  if (
    descriptors
    && received.hostToolCount > 0
    && received.hostToolCount < descriptors.length
  ) {
    const prefixDescriptors = descriptors.slice(0, received.hostToolCount);
    const prefixFp = fingerprintToolCatalog({ tools: prefixDescriptors });
    if (prefixFp && prefixFp.sha256 === received.hostCatalogSha256) {
      const prefixNames = (observedNames ?? []).slice(0, received.hostToolCount);
      return makeRejected("host_catalog_tool_count_mismatch", prefixNames, "confirmed_capped_prefix");
    }
    return makeRejected("host_catalog_fingerprint_mismatch");
  }

  if (received.hostCatalogSha256 !== expected.sha256) {
    return makeRejected("host_catalog_fingerprint_mismatch");
  }
  return makeRejected("host_catalog_tool_count_mismatch");
}

/**
 * Single authoritative workflow-admission evaluator shared by workspace-server,
 * delegation-tools, and mission-tools. Distinguishes server-advertised catalog
 * state from host-confirmed capability state and fails closed on missing,
 * unacknowledged, stale, or incomplete host evidence.
 */
export function evaluateWorkflowAdmission(input: {
  profile: WorkflowProfileId;
  advertised?: ServerAdvertisedCatalog;
  confirmed?: HostConfirmedCatalog;
  expectedConnectionGeneration?: string;
  expectedMcpSessionId?: string;
  expectedServerVersion?: string;
  requireHostConfirmation: boolean;
  requiredToolName?: string;
  prerequisiteAvailable?: boolean;
  prerequisiteMissingLabel?: string;
}): WorkflowAdmissionDecision {
  const { profile, advertised, confirmed } = input;
  const fullMissing = formatMissingRequirements(WORKFLOW_PROFILE_CAPABILITY_REQUIREMENTS[profile]);

  if (input.prerequisiteAvailable === false) {
    return {
      allowed: false,
      profile,
      errorCode: "mission_surface_unavailable",
      reason: `Required control-plane dependency (${input.prerequisiteMissingLabel ?? "mission_ledger"}) is unavailable.`,
      missingCapabilities: [input.prerequisiteMissingLabel ?? "mission_ledger"],
      serverAdvertisedQualified: false,
      hostConfirmedQualified: false,
    };
  }

  const advertisedMatchesConnection = Boolean(
    advertised
    && (!input.expectedConnectionGeneration || advertised.connectionGeneration === input.expectedConnectionGeneration)
    && (!input.expectedMcpSessionId || advertised.mcpSessionId === input.expectedMcpSessionId)
    && (!input.expectedServerVersion || advertised.serverVersion === input.expectedServerVersion),
  );
  const advertisedCheck = advertisedMatchesConnection && advertised
    ? advertised.advertisedProfiles.profiles[profile]
    : undefined;
  const serverAdvertisedQualified = Boolean(advertisedCheck?.qualified);

  if (!advertised || !advertisedMatchesConnection) {
    return {
      allowed: false,
      profile,
      errorCode: advertised ? "mission_surface_stale" : "mission_surface_unacknowledged",
      reason: advertised
        ? "Server tool-catalog observation belongs to a stale connection generation, session, or server version; re-list and re-acknowledge tools before mission admission."
        : "No current tools/list observation exists for this connection.",
      missingCapabilities: fullMissing,
      serverAdvertisedQualified: false,
      hostConfirmedQualified: false,
    };
  }

  if (!serverAdvertisedQualified) {
    return {
      allowed: false,
      profile,
      errorCode: "mission_surface_incomplete",
      reason: `Server catalog for this connection does not expose the complete ${profile} workflow surface.`,
      missingCapabilities: advertisedCheck?.missingActions ?? fullMissing,
      serverAdvertisedQualified: false,
      hostConfirmedQualified: false,
    };
  }

  if (!input.requireHostConfirmation) {
    return {
      allowed: true,
      profile,
      missingCapabilities: [],
      serverAdvertisedQualified: true,
      hostConfirmedQualified: Boolean(
        confirmed
        && confirmed.status !== "rejected"
        && confirmed.connectionGeneration === advertised.connectionGeneration
        && confirmed.serverVersion === advertised.serverVersion
        && confirmed.qualifiedProfiles.profiles[profile]?.qualified,
      ),
    };
  }

  // Host confirmation is mandatory for mission admission regardless of global
  // KONTROL_MCP_REQUIRE_TOOL_CATALOG_ACK setting.
  if (!confirmed) {
    return {
      allowed: false,
      profile,
      errorCode: "mission_surface_unacknowledged",
      reason: `Host has not acknowledged its active tool catalog via ${TOOL_CATALOG_ACK_METHOD} for this connection generation.`,
      missingCapabilities: fullMissing,
      serverAdvertisedQualified: true,
      hostConfirmedQualified: false,
    };
  }

  const confirmedMatchesGeneration =
    confirmed.connectionGeneration === advertised.connectionGeneration
    && confirmed.serverVersion === advertised.serverVersion
    && (!advertised.mcpSessionId || confirmed.mcpSessionId === advertised.mcpSessionId);

  if (!confirmedMatchesGeneration) {
    return {
      allowed: false,
      profile,
      errorCode: "mission_surface_stale",
      reason: "Host catalog acknowledgement is stale (connection generation, session, or server version changed).",
      missingCapabilities: fullMissing,
      serverAdvertisedQualified: true,
      hostConfirmedQualified: false,
    };
  }

  if (confirmed.status === "rejected") {
    return {
      allowed: false,
      profile,
      errorCode: "mission_surface_incomplete",
      reason: `Host catalog acknowledgement was rejected (${confirmed.reason ?? "unknown"}).`,
      missingCapabilities: confirmed.qualifiedProfiles.profiles[profile]?.missingActions ?? fullMissing,
      serverAdvertisedQualified: true,
      hostConfirmedQualified: false,
    };
  }

  // Re-verify cryptographic binding against the CURRENT advertised descriptors
  // so catalog drift after acknowledgement immediately invalidates admission.
  if (confirmed.status === "confirmed_full") {
    if (
      confirmed.hostCatalogSha256 !== advertised.fingerprint.sha256
      || confirmed.hostToolCount !== advertised.fingerprint.toolCount
    ) {
      return {
        allowed: false,
        profile,
        errorCode: "mission_surface_stale",
        reason: "Server tool catalog changed after host acknowledgement; re-list and re-acknowledge the current catalog.",
        missingCapabilities: fullMissing,
        serverAdvertisedQualified: true,
        hostConfirmedQualified: false,
      };
    }
  } else if (confirmed.status === "confirmed_capped_prefix") {
    const prefixFp = fingerprintToolCatalog({
      tools: advertised.toolDescriptors.slice(0, confirmed.hostToolCount),
    });
    if (!prefixFp || prefixFp.sha256 !== confirmed.hostCatalogSha256) {
      return {
        allowed: false,
        profile,
        errorCode: "mission_surface_stale",
        reason: "Capped host prefix acknowledgement no longer matches the current server tool catalog.",
        missingCapabilities: fullMissing,
        serverAdvertisedQualified: true,
        hostConfirmedQualified: false,
      };
    }
  }

  const confirmedProfile = confirmed.qualifiedProfiles.profiles[profile];
  if (!confirmedProfile?.qualified) {
    return {
      allowed: false,
      profile,
      errorCode: "mission_surface_incomplete",
      reason: `Host-confirmed tool catalog (${confirmed.hostToolCount} tools, ${confirmed.status}) lacks required ${profile} capabilities.`,
      missingCapabilities: confirmedProfile?.missingActions ?? fullMissing,
      serverAdvertisedQualified: true,
      hostConfirmedQualified: false,
    };
  }

  if (input.requiredToolName && !confirmed.confirmedToolNames.includes(input.requiredToolName)) {
    return {
      allowed: false,
      profile,
      errorCode: "mission_action_unconfirmed",
      reason: `Tool "${input.requiredToolName}" is not present in this connection's current host-confirmed catalog (generation=${confirmed.connectionGeneration}). Re-list and acknowledge a catalog containing "${input.requiredToolName}" before invoking it.`,
      missingCapabilities: [input.requiredToolName],
      serverAdvertisedQualified: true,
      hostConfirmedQualified: false,
    };
  }

  return {
    allowed: true,
    profile,
    missingCapabilities: [],
    serverAdvertisedQualified: true,
    hostConfirmedQualified: true,
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Fingerprint the exact tools/list descriptor set using stable JSON object-key
 * ordering and name ordering. MCP clients implementing the catalog-ack-v1
 * extension must hash the callable tool catalog they actually registered.
 */
export function fingerprintToolCatalog(value: unknown): ToolCatalogFingerprint | undefined {
  if (!value || typeof value !== "object") return undefined;
  const tools = (value as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return undefined;
  const namedTools = tools.map((tool) => {
    if (!tool || typeof tool !== "object" || typeof (tool as { name?: unknown }).name !== "string") return undefined;
    return tool as Record<string, unknown>;
  });
  if (namedTools.some((tool) => !tool)) return undefined;
  const sortedTools = (namedTools as Array<Record<string, unknown>>).sort((a, b) =>
    String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0);
  if (new Set(sortedTools.map((tool) => tool.name)).size !== sortedTools.length) return undefined;
  const sha256 = createHash("sha256").update(canonicalJson(sortedTools)).digest("hex");
  return { sha256, toolCount: sortedTools.length };
}

export const ToolCatalogAcceptedNotificationSchema = z.object({
  method: z.literal(TOOL_CATALOG_ACK_METHOD),
  params: z.object({
    contractVersion: z.literal(1),
    serverVersion: z.string().min(1).max(256),
    captureId: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9._:-]+$/)
      .optional()
      .describe("Optional caller-provided qualification-evidence correlation ID (not an authorization boundary); persisted by the qualification evidence store and matched across acknowledgement, SSE, and observation records during association."),
    hostCatalogSha256: z.string().regex(/^[a-f0-9]{64}$/),
    hostToolCount: z.number().int().nonnegative(),
  }),
});

export type ToolCatalogAcceptedNotification = z.infer<typeof ToolCatalogAcceptedNotificationSchema>;

/**
 * Authoritative role- and workflow-specific capability manifests.
 * Supports mutually exclusive tool-mode alternatives (e.g. `write`/`edit`/`bash`
 * in minimal/full vs `apply_patch`/`exec_command` in codex) without weakening
 * capability enforcement.
 */
export const WORKFLOW_PROFILE_CAPABILITY_REQUIREMENTS: Readonly<Record<WorkflowProfileId, readonly CapabilityRequirement[]>> = Object.freeze({
  ordinary_coding_review: Object.freeze([
    reqTool("open_workspace"),
    reqTool("discover_agents"),
    reqTool("submit_to_coding_agent"),
    reqTool("get_work_result"),
    reqTool("provide_review_feedback"),
    reqTool("open_approval_center"),
    reqTool("list_pending_approvals"),
    reqTool("report_approval_presentation"),
    reqTool("acknowledge_approval_presentation"),
    reqTool("provide_policy_approval"),
  ]),
  supervised_mission_control: Object.freeze([
    reqTool("open_workspace"),
    reqTool("discover_agents"),
    reqTool("begin_supervised_work"),
    reqTool("inspect_supervised_work"),
    reqTool("run_mission_verification"),
    reqTool("continue_supervised_work"),
    reqTool("approve_supervised_work"),
    reqTool("record_mission_outcome_observation"),
    reqTool("get_work_result"),
  ]),
  direct_audit: Object.freeze([
    reqTool("open_workspace"),
    reqTool("begin_direct_audit"),
    reqTool("get_direct_audit_contract"),
    reqTool("reattach_direct_audit"),
    reqTool("update_audit_coverage"),
    reqTool("complete_direct_audit"),
    reqTool("get_work_result"),
  ]),
  worker_execution: Object.freeze([
    // Bound workspace reopening & structured read-only inspection
    reqTool("open_workspace"),
    reqTool("read"),
    reqTool("grep"),
    reqTool("glob"),
    reqTool("ls"),
    reqTool("git_status"),
    reqTool("git_log"),
    reqTool("git_diff"),
    reqTool("git_show"),
    // Supported file mutation (mode-aware: edit/write in minimal/full, apply_patch in codex)
    reqAny("file_edit_or_patch", ["edit", "apply_patch"]),
    reqAny("file_write_or_patch", ["write", "apply_patch"]),
    // Bounded command execution & process observation
    reqAny("command_execution", ["bash", "exec_command"]),
    reqTool("poll_process"),
    reqTool("write_stdin"),
    // Work-session result retrieval, review submission & continuation
    // (acknowledge_acp_run_output is reviewer/owner-only — workers must never self-acknowledge output)
    reqTool("get_work_session"),
    reqTool("get_work_result"),
    reqTool("get_acp_run_output"),
    reqTool("submit_for_review"),
    reqTool("await_review_feedback"),
    reqTool("check_review_status"),
    reqTool("get_continuation_prompt"),
    reqTool("post_agent_message"),
    reqTool("await_agent_reply"),
    reqTool("ack_agent_reply"),
    reqTool("update_audit_coverage"),
  ]),
  external_invocation_reviewer: Object.freeze(
    [...CANONICAL_INVOCATION_REVIEWER_TOOL_NAMES].map(reqTool),
  ),
  webui_automation_reviewer: Object.freeze([
    reqTool("read"),
    reqTool("grep"),
    reqTool("glob"),
    reqTool("ls"),
    reqTool("git_status"),
    reqTool("git_log"),
    reqTool("git_diff"),
    reqTool("git_show"),
    reqTool("get_review_submission"),
    reqTool("get_supervisor_decision_input"),
    reqTool("resolve_agent_message"),
    reqTool("provide_review_feedback"),
    reqTool("submit_supervisor_decision"),
    reqTool("acknowledge_human_approval_notice"),
  ]),
  worker_control: Object.freeze([
    reqTool("post_agent_message"),
    reqTool("await_agent_reply"),
    reqTool("ack_agent_reply"),
  ]),
  pty_review_relay: Object.freeze([
    reqTool("submit_for_review"),
    reqTool("await_review_feedback"),
    reqTool("post_agent_message"),
    reqTool("await_agent_reply"),
  ]),
  participant_execution: Object.freeze([
    reqTool("open_workspace"),
    reqTool("read"),
    reqTool("grep"),
    reqTool("glob"),
    reqTool("ls"),
    reqTool("git_status"),
    reqTool("git_log"),
    reqTool("git_diff"),
    reqTool("git_show"),
    reqAny("file_edit_or_patch", ["edit", "apply_patch"]),
    reqTool("submit_for_review"),
    reqTool("await_review_feedback"),
    reqTool("get_work_session"),
  ]),
  participant_review: Object.freeze([
    reqTool("get_review_submission"),
    reqTool("provide_review_feedback"),
    reqTool("list_pending_reviews"),
    reqTool("check_review_status"),
    reqTool("get_work_session"),
  ]),
  peer_workspace: Object.freeze([
    reqTool("open_workspace"),
    reqTool("read"),
    reqTool("grep"),
    reqTool("glob"),
    reqTool("ls"),
    reqTool("git_status"),
    reqTool("git_log"),
    reqTool("git_diff"),
    reqTool("git_show"),
  ]),
  origin_transfer_recovery: Object.freeze([
    reqTool("open_workspace"),
    reqTool("resume_review_work"),
    reqTool("claim_review_work"),
    reqTool("acknowledge_review_work"),
    reqTool("accept_origin_transfer_invitation"),
    reqTool("redeem_origin_credential"),
  ]),
});

function formatCapabilityRequirement(req: CapabilityRequirement): string {
  return req.kind === "tool" ? req.name : `${req.label}: missing (${req.tools.join(" | ")})`;
}

function formatMissingRequirements(requirements: readonly CapabilityRequirement[]): string[] {
  return requirements.map(formatCapabilityRequirement);
}

function evaluateCapabilityRequirements(
  requirements: readonly CapabilityRequirement[],
  observedToolNames: Iterable<string>,
): { qualified: boolean; missingCapabilities: string[] } {
  const hostSet = new Set(observedToolNames);
  const missingCapabilities: string[] = [];
  for (const req of requirements) {
    if (req.kind === "tool") {
      if (!hostSet.has(req.name)) missingCapabilities.push(req.name);
    } else if (!req.tools.some((tool) => hostSet.has(tool))) {
      missingCapabilities.push(formatCapabilityRequirement(req));
    }
  }
  return {
    qualified: missingCapabilities.length === 0,
    missingCapabilities,
  };
}

/** Flat required-action projection for profiles whose requirements are concrete tool names. */
export const WORKFLOW_PROFILE_REQUIRED_ACTIONS: Readonly<Record<WorkflowProfileId, readonly string[]>> = Object.freeze(
  Object.fromEntries(
    (Object.keys(WORKFLOW_PROFILE_CAPABILITY_REQUIREMENTS) as WorkflowProfileId[]).map((profile) => [
      profile,
      Object.freeze(
        WORKFLOW_PROFILE_CAPABILITY_REQUIREMENTS[profile]
          .filter((req): req is { readonly kind: "tool"; readonly name: string } => req.kind === "tool")
          .map((req) => req.name),
      ),
    ]),
  ) as Record<WorkflowProfileId, readonly string[]>,
);

export const ALL_WORKFLOW_PROFILES: readonly WorkflowProfileId[] = Object.freeze([
  "ordinary_coding_review",
  "supervised_mission_control",
  "direct_audit",
  "worker_execution",
  "external_invocation_reviewer",
  "webui_automation_reviewer",
  "worker_control",
  "pty_review_relay",
  "participant_execution",
  "participant_review",
  "peer_workspace",
]);

export function qualifyCatalogWorkflowProfiles(
  hostToolNames: Iterable<string>,
  profiles: readonly WorkflowProfileId[] = ALL_WORKFLOW_PROFILES,
): CatalogWorkflowQualification {
  const hostSet = new Set(hostToolNames);
  const qualifiedProfiles: WorkflowProfileId[] = [];
  const profileResults = {} as Record<WorkflowProfileId, WorkflowProfileQualification>;
  for (const profile of profiles) {
    const { qualified, missingCapabilities: missingActions } = evaluateCapabilityRequirements(
      WORKFLOW_PROFILE_CAPABILITY_REQUIREMENTS[profile],
      hostSet,
    );
    if (qualified) qualifiedProfiles.push(profile);
    profileResults[profile] = { profile, qualified, missingActions };
  }
  return { qualifiedProfiles, profiles: profileResults };
}

export const REQUIRED_ACP_WORKFLOW_ACTIONS = Object.freeze([
  "open_workspace",
  "discover_agents",
  "call_acp_agent",
  "submit_to_coding_agent",
  "get_work_result",
  "get_acp_run_output",
  "acknowledge_acp_run_output",
  "submit_for_review",
  "await_review_feedback",
  "provide_review_feedback",
  "open_approval_center",
  "list_pending_approvals",
  "report_approval_presentation",
  "acknowledge_approval_presentation",
  "provide_policy_approval",
  "begin_supervised_work",
  "inspect_supervised_work",
  "run_mission_verification",
  "continue_supervised_work",
  "approve_supervised_work",
  "record_mission_outcome_observation",
  "update_audit_coverage",
  "begin_direct_audit",
  "get_direct_audit_contract",
  "reattach_direct_audit",
  "complete_direct_audit",
]);

export const REQUIRED_REVIEWER_WORKFLOW_ACTIONS = Object.freeze([
  "open_workspace",
  "discover_agents",
  "submit_to_coding_agent",
  "get_work_result",
  "provide_review_feedback",
  "open_approval_center",
  "list_pending_approvals",
  "report_approval_presentation",
  "acknowledge_approval_presentation",
  "provide_policy_approval",
  "begin_supervised_work",
  "inspect_supervised_work",
  "run_mission_verification",
  "continue_supervised_work",
  "approve_supervised_work",
  "record_mission_outcome_observation",
  "update_audit_coverage",
  "begin_direct_audit",
  "get_direct_audit_contract",
  "reattach_direct_audit",
  "complete_direct_audit",
]);

export const REQUIRED_WORKER_WORKFLOW_ACTIONS = WORKFLOW_PROFILE_REQUIRED_ACTIONS.worker_execution;

/**
 * Authoritative structured capability requirements for a connection role,
 * preserving `any_of` tool-mode alternatives (such as `edit | apply_patch`,
 * `write | apply_patch`, and `bash | exec_command` for workers) so operational
 * diagnostics never disagree with `qualifyCatalogWorkflowProfiles`.
 */
export function roleCapabilityRequirements(
  role?: "worker" | "reviewer" | "client" | "peer",
  options: { includeMissionControl?: boolean } = {},
): readonly CapabilityRequirement[] {
  if (role === "worker") return WORKFLOW_PROFILE_CAPABILITY_REQUIREMENTS.worker_execution;
  if (role === "peer") return WORKFLOW_PROFILE_CAPABILITY_REQUIREMENTS.peer_workspace;
  if (role === "reviewer" || role === "client") {
    const names = options.includeMissionControl === false
      ? Array.from(new Set([
          ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.ordinary_coding_review,
          ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.direct_audit,
        ]))
      : REQUIRED_REVIEWER_WORKFLOW_ACTIONS;
    return Object.freeze(names.map(reqTool));
  }
  return Object.freeze(REQUIRED_ACP_WORKFLOW_ACTIONS.map(reqTool));
}

export interface RoleCatalogCapabilityEvaluation {
  readonly qualified: boolean;
  readonly missingCapabilities: readonly string[];
  readonly requirements: readonly CapabilityRequirement[];
}

export function evaluateRoleCatalogCapabilities(
  role: "worker" | "reviewer" | "client" | "peer" | undefined,
  observedToolNames: Iterable<string>,
  options: { includeMissionControl?: boolean } = {},
): RoleCatalogCapabilityEvaluation {
  const requirements = roleCapabilityRequirements(role, options);
  const result = evaluateCapabilityRequirements(requirements, observedToolNames);
  return {
    qualified: result.qualified,
    missingCapabilities: result.missingCapabilities,
    requirements,
  };
}

/**
 * Resolve the authoritative literal required-action list for a given connection
 * role. For roles with mutually exclusive tool-mode alternatives (notably
 * `worker`), callers computing qualification or missing-action diagnostics MUST
 * use `evaluateRoleCatalogCapabilities` / `roleCapabilityRequirements` so
 * `any_of` groups are preserved.
 */
export function requiredWorkflowActionsForRole(
  role?: "worker" | "reviewer" | "client" | "peer",
  options: { includeMissionControl?: boolean } = {},
): readonly string[] {
  if (role === "worker") return REQUIRED_WORKER_WORKFLOW_ACTIONS;
  if (role === "peer") return WORKFLOW_PROFILE_REQUIRED_ACTIONS.peer_workspace;
  if (role === "reviewer" || role === "client") {
    if (options.includeMissionControl === false) {
      return Object.freeze([
        ...new Set([
          ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.ordinary_coding_review,
          ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.direct_audit,
        ]),
      ]);
    }
    return REQUIRED_REVIEWER_WORKFLOW_ACTIONS;
  }
  return REQUIRED_ACP_WORKFLOW_ACTIONS;
}

/**
 * Per-protocol required WebUI tool surfaces (P0-14 / P0-15).
 * Admin controls (pause/resume/redrive/configure_review_loop) are intentionally
 * excluded from automated model turn requirements.
 */
export const WEBUI_PROTOCOL_TOOL_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "kontrol.webui-supervisor-decision.v1": CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES["kontrol.webui-supervisor-decision.v1"],
  "kontrol.webui-agent-message.v1": CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES["kontrol.webui-agent-message.v1"],
  "kontrol.review-browser-prompt.v1": CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES["kontrol.review-browser-prompt.v1"],
});

export interface CatalogActionManifestComparison {
  serverCatalogSha256?: string;
  serverToolCount: number;
  hostAckCatalogSha256?: string;
  hostAckToolCount: number;
  missingRequiredActions: string[];
  missingOptionalActions: string[];
  extraHostActions: string[];
  hostActionsAvailable: boolean;
}

export function compareCatalogActionManifest(
  serverTools: Array<{ name: string }>,
  hostTools: Array<{ name: string }>,
  requiredActions: readonly string[] = REQUIRED_ACP_WORKFLOW_ACTIONS,
): CatalogActionManifestComparison {
  const serverFp = fingerprintToolCatalog({ tools: serverTools });
  const hostFp = fingerprintToolCatalog({ tools: hostTools });
  const serverSet = new Set(serverTools.map((t) => t.name));
  const hostSet = new Set(hostTools.map((t) => t.name));
  const requiredSet = new Set(requiredActions);

  const missingRequiredActions = requiredActions.filter((name) => !hostSet.has(name));
  const missingOptionalActions = [...serverSet].filter((name) => !requiredSet.has(name) && !hostSet.has(name));
  const extraHostActions = [...hostSet].filter((name) => !serverSet.has(name));

  return {
    serverCatalogSha256: serverFp?.sha256,
    serverToolCount: serverTools.length,
    hostAckCatalogSha256: hostFp?.sha256,
    hostAckToolCount: hostTools.length,
    missingRequiredActions,
    missingOptionalActions,
    extraHostActions,
    hostActionsAvailable: missingRequiredActions.length === 0,
  };
}
