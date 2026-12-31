/**
 * Durable server-owned MCP origin identity, return inbox, and workspace review
 * preset types (P0-1 through P0-5, P1).
 */

export type OriginIdentityAssurance =
  | "verified_instance"
  | "verified_credential"
  | "declared_only"
  | "unverified";

export type McpOriginStatus =
  | "active"
  | "transferred"
  | "revoked"
  | "reconnect_requires_rebind";

export type OriginResumeMode =
  | "connected_wait"
  | "resumable_pull"
  | "verified_wake";

export interface OriginTransportCapabilities {
  connectedWait: boolean;
  resumablePull: boolean;
  verifiedWake: boolean;
}

export interface McpClientOrigin {
  id: string;
  workspaceSessionId: string;
  workSessionId: string;
  authenticatedPrincipalId: string;
  ownerContextId?: string;
  connectorInstanceId?: string;
  bindingGeneration: number;
  transportCapabilities: OriginTransportCapabilities;
  declaredHarness?: string;
  declaredProvider?: string;
  declaredModel?: string;
  declaredAgentId?: string;
  identityAssurance: OriginIdentityAssurance;
  status: McpOriginStatus;
  rebindRequiredReason?: string;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
}

export interface SubmissionOriginLink {
  submissionId: string;
  workSessionId: string;
  originId: string;
  bindingGeneration: number;
  reviewEpoch: number;
  snapshotKind?: string;
  snapshotRef?: string;
  diffSha256?: string;
  reportSha256?: string;
  authorLabel: string;
  identityAssurance: OriginIdentityAssurance;
  createdAt: string;
}

export type ContinuationTargetKind =
  | "mcp_origin"
  | "acp_attempt"
  | "peer_pull"
  | "participant"
  | "legacy_unknown";

export type OriginReturnDeliveryKind = "continuation" | "terminal_notice";

export type OriginReturnDeliveryStatus =
  | "available"
  | "claimed"
  | "acknowledged"
  | "resolved"
  | "transferred"
  | "superseded"
  | "cancelled"
  | "quarantined";

export interface OriginReturnDelivery {
  id: string;
  kind: OriginReturnDeliveryKind;
  workSessionId: string;
  workspaceSessionId: string;
  continuationId?: string;
  feedbackId?: string;
  sourceSubmissionId?: string;
  reviewEpoch: number;
  verdict: string;
  destinationOriginId: string;
  destinationGeneration: number;
  transferId?: string;
  status: OriginReturnDeliveryStatus;
  claimGeneration: number;
  claimedByOriginId?: string;
  claimedAt?: string;
  claimExpiresAt?: string;
  acknowledgedAt?: string;
  resolvedAt?: string;
  resultingSubmissionId?: string;
  allowedNextActions: string[];
  requiredActions: string[];
  promptRef?: string;
  snapshotKind?: string;
  snapshotRef?: string;
  reviewedDiffHash?: string;
  summaryText?: string;
  wakeAttempts: number;
  wakeFailures: number;
  lastWakeError?: string;
  createdAt: string;
  updatedAt: string;
}

export type ReviewTargetKind = "webui" | "native_reviewer";

export interface WorkspaceReviewPreset {
  id: string;
  workspaceProjectId: string;
  workspaceSessionId?: string;
  presetName: string;
  reviewTarget: ReviewTargetKind;
  deliveryTransport: "native_cdp" | "mcp_app" | "manual";
  webuiProvider?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  browserProfileId?: string;
  conversationMode?: string;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  maxReviewRounds: number;
  ownerPrincipalId: string;
  ownerContextId?: string;
  status: "active" | "disabled";
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export type RebindOriginMode = "refresh_credential" | "replace_instance";

export interface OriginTransferInvitation {
  id: string;
  workSessionId: string;
  workspaceSessionId: string;
  fromOriginId: string;
  fromOriginGeneration: number;
  targetPrincipalId: string;
  createdByPrincipalId: string;
  reason: string;
  status: "pending" | "accepted" | "committed" | "expired" | "revoked";
  acceptedOriginId?: string;
  acceptedOriginGeneration?: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface OriginCredentialExchange {
  id: string;
  originId: string;
  workSessionId: string;
  targetGeneration: number;
  principalId: string;
  status: "pending" | "redeemed" | "expired" | "revoked";
  expiresAt: string;
  createdAt: string;
  redeemedAt?: string;
}

export interface ReturnInboxMetrics {
  oldestUnclaimedCorrectionAgeMs: number | null;
  unclaimedCorrectionCount: number;
  expiredClaimCount: number;
  unavailableOriginCount: number;
  deliveryRetryCount: number;
  unexpectedAcpFallbackCount: number;
  terminalWithLiveObligationCount: number;
  pendingWithoutDeliveryCount: number;
  quarantinedCount: number;
}
