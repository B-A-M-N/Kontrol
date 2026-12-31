/**
 * Per-connection attribution envelope and process-session ownership
 * derivation. Extracted verbatim from src/mcp/workspace-server.ts (P1.3).
 */
export type EffectiveMcpProfile =
  | "owner"
  | "interactive_reviewer"
  | "browser_reviewer"
  | "external_invocation_reviewer"
  | "origin_recovery"
  | "worker"
  | "participant"
  | "peer";

export interface ConnectionContext {
  /**
   * The role authenticated for this connection. A successfully-verified signed
   * worker token yields "worker"; otherwise the connection is treated as a
   * reviewer/client. AUTHORIZATION MUST derive from this field — never from the
   * unsigned attribution headers (P0 #3). The unsigned headers below are for
   * logging/attribution only and grant no privileges.
   */
  authenticatedRole?: "worker" | "reviewer" | "client" | "peer";
  authSource?: "oauth" | "connector_token" | "reviewer_token" | "webui_reviewer_token" | "external_reviewer_token" | "worker_token" | "tunnel_reviewer" | "peer_token" | "anonymous";
  /** Mutually exclusive server-derived tool profile (K-WAKE-R2-005). */
  effectiveMcpProfile?: EffectiveMcpProfile;
  /** Verified OAuth token scopes, when authSource === "oauth". Used by operator governance gates (F-019). */
  oauthScopes?: readonly string[];
  /** Authenticated principal for durable client mutation identities (only from verified auth). */
  authenticatedPrincipalId?: string;
  /** True ONLY when authenticated via the narrow automated WebUI reviewer credential. */
  webuiAutomation?: boolean;
  /** True ONLY when connection is scoped to the narrow invocation-reviewer catalog (K-WAKE-006). */
  invocationReviewerCatalog?: boolean;
  /** Server-verified ExternalReviewerEnrollment ID bound to this connection (K-WAKE-001). */
  externalEnrollmentId?: string;
  /** Server-verified ExternalReviewerEnrollment generation bound to this connection (K20 Phase D). */
  externalEnrollmentGeneration?: number;
  /** Server-verified ExternalReviewerEnrollment credential generation bound to this connection (K20 Phase D). */
  externalCredentialGeneration?: number;
  /**
   * K-REV-028A: server-verified credential lifetime token for approval
   * continuity. Bumped on any credential rotation/revocation that should
   * fence recovery of previously approved operations (peer grant revision,
   * external enrollment credential generation, reviewer-context generation).
   * Undefined = no rotation-fenced credential is in play.
   */
  continuityCredentialGeneration?: number;
  /** Provider/host scope bound to an authenticated WebUI connection (e.g. "chatgpt", "gemini"). */
  webuiProvider?: string;
  /** Canonical authenticated connector identity derived from existing connection auth metadata. */
  connectorIdentity?: string;
  /** Server-verified unique connector/transport instance ID for MCP submitting origins (never client-declared labels). */
  connectorInstanceId?: string;
  /** Origin ID presented on the host channel (`x-kontrol-origin-id`) for reconnect/resume. */
  presentedOriginId?: string;
  /** Host-held origin resume secret (`x-kontrol-origin-resume-token`); NEVER log, persist plaintext, or echo in cards/prompts/events/receipts. */
  presentedOriginResumeToken?: string;
  /**
   * Server-issued or server-validated durable owner context ID.
   * Never derived from client-supplied conversation headers.
   */
  trustedOwnerContextId?: string;
  /** Server-issued reviewer-context capability ID, when authenticated via capability. */
  reviewerContextId?: string;
  /** Validated scope kind for the server-issued reviewer context. */
  reviewerContextScope?: "scoped" | "global_recovery" | "review_thread";
  /** Generation of the validated reviewer context capability. */
  reviewerContextGeneration?: number;
  /** Explicit global-recovery capability (never inferred from missing context). */
  globalRecoveryCapability?: boolean;
  /** If a presented reviewer-context capability failed validation, record the machine-readable reason. */
  reviewerContextDenialReason?:
    | "review_context_invalid"
    | "review_context_expired"
    | "review_context_revoked"
    | "review_scope_forbidden";
  /**
   * Which HTTP listener accepted this connection. Sessions are bound to their
   * listener at initialization; a session created on the peer listener can
   * never be attached from the owner listener and vice versa, even if a
   * session ID leaks.
   */
  listenerKind?: "owner" | "peer" | "owner_public";
  /** Owner-granted capabilities when authenticatedRole === "peer" (registry-derived). */
  peerCapabilities?: readonly import("../peer/config-types.js").PeerCapability[];
  /** Canonical workspace roots granted to this peer (registry-derived). */
  peerGrantedRoots?: readonly string[];
  /** Signed, live-generation PTY grant; its catalog is limited to submit/await review tools. */
  agentPtyReviewBinding?: {
    bindingId: string;
    processSessionId: string;
    processGeneration: number;
  };
  /** Signed, narrow native-worker question-channel binding. Grants only
   * post_agent_message, await_agent_reply, and ack_agent_reply. */
  workerControlBinding?: {
    kind: "pty" | "acp";
    bindingId: string;
    runId?: string;
    attemptNumber?: number;
    agentId?: string;
    providerGeneration?: string;
  };
  /** Signed, immutable attempt binding from v2 general worker tokens,
   * projected independently of the narrow workerControl channel. */
  workerAttemptBinding?: {
    runId?: string;
    attemptNumber: number;
    agentId: string;
    dispatchIdempotencyKey?: string;
    executionIdentitySha256?: string;
  };
  workspaceSessionId?: string;
  workSessionId?: string;
  runId?: string;
  continuationId?: string;
  /** Checkout lease nonce issued for the bound worker work session. */
  workspaceLeaseNonce?: string;
  /** Transport identity, never shared across MCP sessions. */
  mcpSessionId?: string;
  /** Explicit transport session ID, separate from durable reviewer-context identity. */
  transportSessionId?: string;
  /** Human-readable diagnostic label for this isolated transport. */
  mcpSessionLabel?: string;
  /** Optional upstream conversation correlation; attribution metadata only, never an authorization key. */
  conversationId?: string;
  /** Explicit attribution-only conversation label; never used for authorization or ownership. */
  conversationLabel?: string;
  /** Untrusted MCP clientInfo.name hint used only to prefer a native ACP peer. */
  clientPlatformHint?: string;
  /** Server-issued trusted identity used only for reconnecting one approval or process operation. */
  approvalCorrelationId?: string;
  /** Exact catalog observed for this authenticated modern-protocol client. */
  toolCatalogFingerprint?: { sha256: string; toolCount: number };
  /** Unique per-McpServer connection generation; invalidates stale catalog qualifications on reconnect. */
  connectionGeneration?: string;
  /** Internal server-only flag set exclusively by stateless-handler.ts when rehydrating verified per-client catalog state across stateless HTTP requests. */
  statelessCatalogHydrated?: boolean;
  /** Server-advertised tools/list snapshot for this exact connection generation (never proves host retention). */
  serverAdvertisedCatalog?: import("./tool-catalog-handshake.js").ServerAdvertisedCatalog;
  /** Host-confirmed catalog acknowledgement bound to this exact connection generation. */
  hostConfirmedCatalog?: import("./tool-catalog-handshake.js").HostConfirmedCatalog;
  /** Exact tool names observed in tools/list for this connection (server-advertised). */
  observedToolNames?: readonly string[];
  /** Workflow profiles confirmed by the host for this connection generation (empty/undefined until acknowledged). */
  qualifiedWorkflowProfiles?: readonly import("./tool-catalog-handshake.js").WorkflowProfileId[];
  /** True when the host acknowledged a verified capped prefix of the server catalog. */
  hostToolCatalogCapped?: boolean;
  /** Client-declared capabilities, used for catalog handshake and optional surface extensions. */
  clientCapabilities?: { extensions?: Record<string, unknown> };
  /**
   * Explicitly negotiated `io.kontrol.nativeSurface` capability from MCP
   * `initialize`. Never inferred from `clientPlatformHint` or `clientInfo.name`.
   */
  nativeSurfaceCapability?: import("../native-surface/types.js").NativeSurfaceCapability;
  /**
   * Server-resolved federated participant identity authenticated at HTTP
   * transport ingress (F-005). Never populated from model tool arguments.
   */
  authenticatedParticipant?: import("../participants/types.js").AuthenticatedParticipantContext;
  /** Machine-readable transport participant authentication failure (fail-closed). */
  participantAuthError?: string;
}

/**
 * Direct process sessions belong to the server-issued transport or a
 * server-issued trusted owner/recovery capability. Client-supplied
 * conversation headers never participate in process ownership.
 */
export function processSessionOwnerId(context?: ConnectionContext): string | undefined {
  if (context?.authenticatedRole === "worker" && context.workSessionId) {
    return `work-session:${context.workSessionId}`;
  }
  if (context?.trustedOwnerContextId) {
    return context.trustedOwnerContextId;
  }
  if (context?.approvalCorrelationId) return `logical-client:${context.approvalCorrelationId}`;
  if (context?.transportSessionId ?? context?.mcpSessionId) {
    return context?.transportSessionId ?? context?.mcpSessionId;
  }
  if (context?.globalRecoveryCapability && context.authenticatedPrincipalId) {
    return `global-recovery:${context.authenticatedPrincipalId}`;
  }
  return undefined;
}
