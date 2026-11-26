import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { reviewBrowserTurns, reviewThreads } from "../../db/schema.js";
import type { WorkerExecutionIdentity } from "../worker-execution-identity.js";
import {
  normalizeStoredConversationPolicy,
  type BrowserConversationPolicyKind,
  type TurnConversationPolicy,
} from "../conversation-policy.js";
import type {
  ComposerDraftObservation,
  DeliveryPhase,
  DraftOwnerState,
  PromptAcceptanceEvidence,
  TargetDisposition,
  TargetOwnership,
} from "../../review-browser/turn-types.js";

export const ACTIVE_TURN_STATES = [
  "leased",
  "browser_ready",
  "dispatching",
  "prompt_accepted",
  "model_generating",
  "generation_finished",
  "awaiting_feedback",
  "uncertain",
] as const;

export const ACTIVE_TURN_SQL = sql`${reviewBrowserTurns.state} in (${sql.join(
  ACTIVE_TURN_STATES.map((status) => sql`${status}`),
  sql`, `,
)})`;

export const TERMINAL_ELIGIBLE_STATES = [
  "prompt_accepted",
  "model_generating",
  "generation_finished",
  "awaiting_feedback",
  "uncertain",
  "blocked_auth",
  "blocked_browser",
] as const;

/** Maximum persisted partial-response prefix per observation. Longer page
 * text is truncated before hashing so the digest covers exactly the stored
 * bytes; oversized input is rejected, never silently stored in full. */
export const PARTIAL_OBSERVATION_PREFIX_LIMIT = 4000;

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export type { BrowserConversationPolicyKind, TurnConversationPolicy };

export type WebUiTurnProtocol =
  | "kontrol.webui-agent-message.v1"
  | "kontrol.webui-supervisor-decision.v1"
  | "kontrol.review-browser-prompt.v1"
  | "kontrol.human-approval-notice.v1";

export interface ReviewerJobClaim {
  attemptId: string;
  messageId: string;
  reviewThreadId: string;
  handoffId: string;
  routeId: string;
  workSessionId: string;
  routeEpoch: number;
  attemptNumber: number;
  profileId: string;
  browserGeneration: number;
  leaseToken: string;
  leaseExpiresAt: string;
  protocol: WebUiTurnProtocol;
  webuiProvider?: string;
  conversationPolicy: TurnConversationPolicy;
  webuiProjectBindingId?: string;
  webuiProjectBinding?: {
    id: string;
    provider: string;
    workspaceProjectId?: string;
    revision?: number;
    webuiProjectKey?: string;
    webuiProjectUrl?: string;
    projectFingerprint?: string;
    contextPolicyVersion: number;
    contextPolicySha256: string;
    verifiedAuthRevision?: number;
    verifiedAccountIdentitySha256?: string;
    accountIdentityAssurance?: "verified" | "unverified";
  };
  conversationUrl?: string;
  conversationKey?: string;
  conversationFingerprint?: string;
  bindingRevision?: number;
  promptPayloadSha256: string;
  prompt: string;
  /** Server-pinned coding-worker identity from the hashed packet. Read-only. */
  pinnedWorkerExecution?: WorkerExecutionIdentity;
}

export interface ReviewerAttempt {
  id: string;
  messageId: string;
  reviewThreadId: string;
  routeEpoch: number;
  profileId?: string;
  browserGeneration?: number;
  attemptNumber: number;
  status: string;
  deliveryPhase: DeliveryPhase;
  draftPreparedAt?: string;
  draftSha256?: string;
  draftPresent: boolean;
  observedDraftKind?: ComposerDraftObservation["kind"];
  observedDraftSha256?: string;
  observedDraftAttemptId?: string;
  observedDraftOwnerState?: DraftOwnerState;
  acceptanceEvidence?: PromptAcceptanceEvidence;
  targetOwnership?: TargetOwnership;
  targetDisposition?: TargetDisposition;
  leaseExpiresAt?: string;
  conversationPolicy: BrowserConversationPolicyKind;
  attemptConversationUrl?: string;
  attemptConversationKey?: string;
  attemptTargetId?: string;
  observedModelLabel?: string;
  promptSubmittedAt?: string;
  generationStartedAt?: string;
  generationStartedObservationId?: string;
  generationFinishedAt?: string;
  generationFinishedObservationId?: string;
  lastProgressAt?: string;
  settledAt?: string;
  lastErrorCode?: string;
}

export interface PartialObservationInput {
  attemptId: string;
  leaseToken: string;
  profileId: string;
  browserGeneration: number;
  textPrefix: string;
  textSha256: string;
  provenance?: string;
}

export interface TerminalOutcomeInput {
  attemptId: string;
  reviewThreadId: string;
  routeEpoch: number;
  reviewerPrincipalId: string;
  classification: "reviewer_unrecoverable";
  reasonCode: string;
  inspectionEvidence: string;
}

export interface TerminalOutcome {
  attemptId: string;
  classification: "reviewer_unrecoverable";
  reasonCode: string;
  evidenceSha256: string;
  partialSeq: number | null;
  partialSha256: string | null;
  partialComplete: false;
  lastProgressAt?: string;
}

export interface TerminalOutcomeRecord extends TerminalOutcome {
  reviewThreadId: string;
  routeEpoch: number;
  reviewerPrincipalId: string;
  createdAt: string;
  attemptState: string;
  attemptErrorCode: string | null;
  partialPrefix: string | null;
  partialCapturedAt: string | null;
}

export type SupervisorDecisionDeliveryState =
  | "not_created"
  | "queued"
  | "leased"
  | "prompt_accepted"
  | "generating"
  | "awaiting_settlement"
  | "uncertain"
  | "failed"
  | "settled_without_decision";

export type BrowserTurnEventSink = (type: string, sessionId: string, payload: Record<string, unknown>) => void;

export function parseAcceptanceEvidence(raw: string | null | undefined): PromptAcceptanceEvidence | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as PromptAcceptanceEvidence;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function asAttempt(row: typeof reviewBrowserTurns.$inferSelect): ReviewerAttempt {
  const rawPhase = row.deliveryPhase;
  const deliveryPhase: DeliveryPhase =
    rawPhase === "destination_verified"
    || rawPhase === "draft_prepared"
    || rawPhase === "submission_dispatched"
    || rawPhase === "acceptance_observed"
    || rawPhase === "acceptance_uncertain"
      ? rawPhase
      : "none";
  const targetOwnership: TargetOwnership | undefined =
    row.targetOwnership === "owned_transient" || row.targetOwnership === "human_owned_bound"
      ? row.targetOwnership
      : undefined;
  const observedDraftKind: ComposerDraftObservation["kind"] | undefined =
    row.observedDraftKind === "empty"
    || row.observedDraftKind === "expected_draft"
    || row.observedDraftKind === "other_kontrol_draft"
    || row.observedDraftKind === "foreign_draft"
    || row.observedDraftKind === "unavailable"
      ? row.observedDraftKind
      : undefined;
  const observedDraftOwnerState: DraftOwnerState | undefined =
    row.observedDraftOwnerState === "current_active"
    || row.observedDraftOwnerState === "current_uncertain"
    || row.observedDraftOwnerState === "other_active"
    || row.observedDraftOwnerState === "other_uncertain"
    || row.observedDraftOwnerState === "superseded"
    || row.observedDraftOwnerState === "abandoned"
    || row.observedDraftOwnerState === "unknown"
    || row.observedDraftOwnerState === "foreign_human"
      ? row.observedDraftOwnerState
      : undefined;
  const targetDisposition: TargetDisposition | undefined =
    row.targetDisposition === "dispose_owned_empty_target"
    || row.targetDisposition === "retain_prepared_draft"
    || row.targetDisposition === "retain_foreign_draft"
    || row.targetDisposition === "retain_uncertain_submission"
    || row.targetDisposition === "retain_bound_conversation"
    || row.targetDisposition === "detach_operator_owned_target"
      ? row.targetDisposition
      : undefined;
  return {
    id: row.id,
    messageId: row.reviewMessageId,
    reviewThreadId: row.reviewThreadId,
    routeEpoch: row.routeEpoch,
    profileId: row.profileId,
    browserGeneration: row.browserGeneration ?? undefined,
    attemptNumber: row.attemptNumber,
    status: row.state,
    deliveryPhase,
    draftPreparedAt: row.draftPreparedAt ?? undefined,
    draftSha256: row.draftSha256 ?? undefined,
    draftPresent: Boolean(row.draftPresent),
    observedDraftKind,
    observedDraftSha256: row.observedDraftSha256 ?? undefined,
    observedDraftAttemptId: row.observedDraftAttemptId ?? undefined,
    observedDraftOwnerState,
    acceptanceEvidence: parseAcceptanceEvidence(row.acceptanceEvidenceJson),
    targetOwnership,
    targetDisposition,
    leaseExpiresAt: row.leaseExpiresAt ?? undefined,
    conversationPolicy: normalizeStoredConversationPolicy(row.conversationPolicy),
    attemptConversationUrl: row.attemptConversationUrl ?? undefined,
    attemptConversationKey: row.attemptConversationKey ?? undefined,
    attemptTargetId: row.attemptTargetId ?? undefined,
    observedModelLabel: row.observedModelLabel ?? undefined,
    promptSubmittedAt: row.submittedAt ?? undefined,
    generationStartedAt: row.generationStartedAt ?? undefined,
    generationStartedObservationId: row.generationStartedObservationId ?? undefined,
    generationFinishedAt: row.generationFinishedAt ?? undefined,
    generationFinishedObservationId: row.generationFinishedObservationId ?? undefined,
    lastProgressAt: row.lastProgressAt ?? undefined,
    settledAt: row.feedbackCommittedAt ?? undefined,
    lastErrorCode: row.errorCode ?? undefined,
  };
}

/**
 * P0-8: Unified conversation authority check for fresh_ephemeral, fresh_persistent,
 * durable_persistent, and pinned attempts.
 */
export function resolveAttemptConversationAuthority(
  attempt: typeof reviewBrowserTurns.$inferSelect,
  thread: typeof reviewThreads.$inferSelect,
): { ok: true } | { ok: false } {
  const policy = normalizeStoredConversationPolicy(attempt.conversationPolicy);
  if (policy === "fresh_ephemeral" || policy === "fresh_persistent") {
    const hasCanonical = Boolean(attempt.attemptConversationKey || attempt.conversationFingerprint);
    if (hasCanonical) {
      if (!attempt.attemptTargetId || !attempt.attemptConversationKey || !attempt.conversationFingerprint) {
        return { ok: false };
      }
      return { ok: true };
    }
    if (!attempt.attemptTargetId) return { ok: false };
    return { ok: true };
  }
  const bindingRevisionMatches = attempt.bindingRevision === thread.conversationBindingRevision
    || (attempt.bindingRevision == null && thread.conversationFingerprint === attempt.conversationFingerprint);
  if (
    thread.conversationBindingStatus !== "bound"
    || thread.conversationFingerprint !== attempt.conversationFingerprint
    || !bindingRevisionMatches
  ) {
    return { ok: false };
  }
  return { ok: true };
}
