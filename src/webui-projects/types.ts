/**
 * First-class local workspace project <-> WebUI Project binding domain types.
 */

export type WebUiProviderId = "chatgpt" | "gemini" | "claude" | (string & {});

export type WebUiProjectProvider = WebUiProviderId;

export type WebUiProjectBindingStatus =
  | "unbound"
  | "provisioning"
  | "verification_pending"
  | "active"
  | "uncertain"
  | "stale"
  | "stale_local_project"
  | "unavailable"
  | "failed"
  | "detached"
  | "superseded";

export const WEBUI_PROJECT_TOMBSTONE_STATUSES = new Set<WebUiProjectBindingStatus>([
  "detached",
  "superseded",
]);

export type WebUiProjectMemoryMode =
  | "project_only"
  | "default"
  | "memory_disabled"
  | "unknown";

export type WebUiContextIsolationAssurance =
  | "verified"
  | "degraded"
  | "unverified";

export type WebUiProjectSharingStatus =
  | "private"
  | "shared"
  | "unknown";

export interface WebUiProjectBinding {
  id: string;
  workspaceProjectId: string;
  browserProfileId: string;
  provider: WebUiProjectProvider;
  webuiProjectKey?: string;
  webuiProjectUrl?: string;
  webuiProjectTitle?: string;
  projectFingerprint?: string;
  localProjectIncarnationSha256?: string;
  contextPolicyVersion: number;
  contextPolicySha256: string;
  memoryMode: WebUiProjectMemoryMode;
  memoryModeVerifiedAt?: string;
  contextIsolationAssurance: WebUiContextIsolationAssurance;
  sharingStatus: WebUiProjectSharingStatus;
  verifiedAuthRevision?: number;
  verifiedAccountIdentitySha256?: string;
  accountIdentityAssurance?: "verified" | "unverified";
  provisioningNonce?: string;
  provisioningHolderId?: string;
  provisioningLeaseExpiresAt?: string;
  suggestedTitle?: string;
  lastError?: string;
  provisioningStartedAt?: string;
  status: WebUiProjectBindingStatus;
  revision: number;
  verifiedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type BrowserProfileResolutionResult =
  | {
    ok: true;
    code: "webui_profile_ready";
    profileId: string;
    provider: WebUiProviderId;
    ownerPrincipalId: string;
    authRevision: number;
    authState: string;
    status: string;
  }
  | {
    ok: false;
    code:
      | "webui_profile_missing"
      | "webui_profile_ambiguous"
      | "webui_auth_required"
      | "webui_auth_blocked"
      | "webui_profile_forbidden"
      | "webui_setup_required";
    message: string;
    profileId?: string;
    provider?: WebUiProviderId;
  };

export type WebUiProjectSetupStatus =
  | "browser_profile_required"
  | "browser_auth_required"
  | "webui_project_unbound"
  | "webui_project_provisioning"
  | "webui_project_uncertain"
  | "webui_project_stale"
  | "webui_project_unavailable"
  | "webui_project_memory_not_isolated"
  | "webui_project_ready";

export type WebUiConversationMode =
  | "isolated_review"
  | "persistent_session_thread"
  | "persistent_project_thread"
  | "pinned_conversation";

export interface WebUiReviewBootstrapReturnPath {
  authenticatedPrincipalId: string;
  connectorIdentity: string;
  requiredProtocolSet: string[];
}

export interface WebUiReviewBootstrapPlan {
  workspaceProjectId: string;
  provider: WebUiProjectProvider;
  browserProfileId: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  projectContextRevision?: number;
  projectContextSha256?: string;
  conversationMode: WebUiConversationMode;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  returnPath?: WebUiReviewBootstrapReturnPath;
  pinnedTargetId?: string;
  operatorPrincipalId: string;
  ownerContextId?: string;
}

export interface WebUiReviewBootstrapAttachOptions {
  purpose?: "review_loop" | "supervisor_transport";
  maxReviewRounds?: number;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  skillId?: string;
  skillVersion?: string;
  skillConfigSha256?: string;
}

export interface WebUiReviewBootstrapAttachResult {
  routeId: string;
  routeEpoch: number;
  threadId: string;
  provider: WebUiProjectProvider;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
}

export interface WebUiReviewBootstrap {
  preflight(input: {
    workspaceSessionId: string;
    operatorPrincipalId: string;
    ownerContextId?: string;
    conversationMode?: WebUiConversationMode;
    purpose?: "review_loop" | "supervisor_transport";
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    expectedReturnPathPrincipalId?: string;
    expectedConnectorIdentity?: string;
    provider?: WebUiProjectProvider;
    pinnedTargetId?: string;
    allowAutoCreateProject?: boolean;
  }): Promise<
    | { ok: true; plan: WebUiReviewBootstrapPlan }
    | { ok: false; code: string; message: string }
  >;
  attachToWorkSession(
    workSessionId: string,
    plan: WebUiReviewBootstrapPlan,
    options?: WebUiReviewBootstrapAttachOptions,
  ): Promise<WebUiReviewBootstrapAttachResult>;
}
