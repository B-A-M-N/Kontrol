/**
 * Canonical types for durable, resumable WebUI protocol qualification
 * (Q-001..Q-011, R-002).
 *
 * Strictly separates `executionStatus` (immutable once passed) from
 * `fixtureLifecycle` (`active | cleanup_pending | cleaned`) and persists
 * resumable `admissionPhase` so process interruptions never strand partial runs
 * and cleanup failures never corrupt passing outcomes or falsely report `cleaned`.
 */
import type { WebUiConversationMode } from "../../webui-projects/types.js";

export type WebUiQualificationProtocol =
  | "kontrol.webui-agent-message.v1"
  | "kontrol.review-browser-prompt.v1"
  | "kontrol.webui-supervisor-decision.v1"
  | "kontrol.human-approval-notice.v1";

export type WebUiQualificationState =
  | "queued"
  | "delivery_pending"
  | "awaiting_settlement"
  | "blocked"
  | "uncertain"
  | "passed"
  | "failed"
  | "cancelled";

export type QualificationExecutionStatus = "pending" | "passed" | "failed" | "cancelled";
export type QualificationFixtureLifecycle = "active" | "cleanup_pending" | "cleaned";

export type QualificationAdmissionPhase =
  | "reserved"
  | "fixture_created"
  | "route_materialized"
  | "message_created"
  | "dispatch_enqueued"
  | "active";

export interface QualificationOutcome {
  executionStatus: QualificationExecutionStatus;
  fixtureLifecycle: QualificationFixtureLifecycle;
}

export interface DurableQualificationRecord {
  qualificationId: string;
  workSessionId: string;
  workspaceSessionId: string;
  ownerPrincipalId: string;
  kind: string;
  protocol?: WebUiQualificationProtocol;
  clientMutationId?: string;
  requestFingerprint?: string;
  admissionPhase: QualificationAdmissionPhase;
  admissionBuildId: string;
  admissionToolSurfaceVersion: string;
  admissionSubjectFingerprint: string;
  provider?: string;
  browserProfileId?: string;
  conversationMode?: WebUiConversationMode;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  expectedReturnPathPrincipalId?: string;
  expectedConnectorIdentity?: string;
  executionStatus: QualificationExecutionStatus;
  fixtureLifecycle: QualificationFixtureLifecycle;
  cleanupErrors: string[];
  blockedReason?: string;
  detail?: string;
  finalResult?: WebUiQualificationRun;
  createdAt: string;
  updatedAt: string;
  finalizedAt?: string;
  cleanedAt?: string;
}

export interface WebUiQualificationRun {
  qualificationId: string;
  buildId: string;
  admissionBuildId: string;
  admissionToolSurfaceVersion: string;
  admissionSubjectFingerprint: string;
  admissionPhase: QualificationAdmissionPhase;
  protocol: WebUiQualificationProtocol;
  provider: string;
  workSessionId: string;
  routeId: string;
  routeEpoch: number;
  reviewThreadId: string;
  messageId: string;
  deliveryId?: string;
  state: WebUiQualificationState;
  executionStatus: QualificationExecutionStatus;
  fixtureLifecycle: QualificationFixtureLifecycle;
  cleanupErrors?: string[];
  blockedReason?: string;
  settlementCommitId?: string;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  conversationMode?: WebUiConversationMode;
  authenticatedSettlementPrincipalId?: string;
  authenticatedConnectorIdentity?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  detail: string;
}

export function inferProtocolFromMessageKind(kind: string | null | undefined): WebUiQualificationProtocol {
  if (kind === "agent_message") return "kontrol.webui-agent-message.v1";
  if (kind === "supervisor_decision") return "kontrol.webui-supervisor-decision.v1";
  if (kind === "human_approval_notice") return "kontrol.human-approval-notice.v1";
  return "kontrol.review-browser-prompt.v1";
}
