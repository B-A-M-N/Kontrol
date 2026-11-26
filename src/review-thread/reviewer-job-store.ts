/**
 * ReviewerJobStore — thin composition facade over the cohesive `job-store/`
 * authority modules:
 *   - `claim-authority.ts`        (claim, peekConversationPolicy, peekProvider, supervisor delivery projection)
 *   - `packet-factory.ts`         (pure immutable prompt + scope-envelope builder)
 *   - `attempt-state-machine.ts`  (transition, draft-prepared recording, target & conversation binding, policy receipts)
 *   - `attempt-leases.ts`         (lease renewal, phase-aware expired-attempt reconciliation)
 *   - `attempt-recovery.ts`       (uncertain & stranded-draft recovery, watchdog abandonment)
 *   - `terminal-outcomes.ts`      (unrecoverable terminal outcome recording & projection)
 *   - `response-observation.ts`   (bounded partial assistant observations)
 *   - `attempt-settlement.ts`     (exact route-epoch-fenced settlement)
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserTurns, reviewHandoffs, reviewThreads } from "../db/schema.js";
import type { ComposerDraftObservation, TargetOwnership } from "../review-browser/turn-types.js";
import { createBrowserAttemptSettlement } from "./job-store/attempt-settlement.js";
import { createClaimAuthority } from "./job-store/claim-authority.js";
import { createAttemptStateMachine, type TransitionTurnInput } from "./job-store/attempt-state-machine.js";
import {
  inspectProfileDraftConflict,
  resolveObservedDraftOwnership,
  type ProfileDraftConflictProjection,
  type ResolvedDraftOwnership,
} from "./job-store/draft-ownership.js";
import { createAttemptLeases } from "./job-store/attempt-leases.js";
import { createAttemptRecovery } from "./job-store/attempt-recovery.js";
import { createTerminalOutcomeAuthority } from "./job-store/terminal-outcomes.js";
import { createResponseObservationStore } from "./job-store/response-observation.js";
import {
  ACTIVE_TURN_SQL,
  ACTIVE_TURN_STATES,
  asAttempt,
  PARTIAL_OBSERVATION_PREFIX_LIMIT,
  type BrowserConversationPolicyKind,
  type BrowserTurnEventSink,
  type PartialObservationInput,
  type ReviewerAttempt,
  type ReviewerJobClaim,
  type SupervisorDecisionDeliveryState,
  type TerminalOutcome,
  type TerminalOutcomeInput,
  type TerminalOutcomeRecord,
  type TurnConversationPolicy,
  type WebUiTurnProtocol,
} from "./job-store/types.js";

export {
  PARTIAL_OBSERVATION_PREFIX_LIMIT,
  type BrowserConversationPolicyKind,
  type BrowserTurnEventSink,
  type PartialObservationInput,
  type ReviewerAttempt,
  type ReviewerJobClaim,
  type SupervisorDecisionDeliveryState,
  type TerminalOutcome,
  type TerminalOutcomeInput,
  type TerminalOutcomeRecord,
  type TransitionTurnInput,
  type TurnConversationPolicy,
  type WebUiTurnProtocol,
};

export interface ReviewerJobStore {
  recordTerminalOutcome(input: TerminalOutcomeInput): TerminalOutcome;
  getTerminalOutcome(input: { reviewThreadId: string }): TerminalOutcomeRecord | undefined;
  peekConversationPolicy?(messageId: string): BrowserConversationPolicyKind | undefined;
  peekProvider?(messageId: string): string | undefined;
  getSupervisorDecisionDeliveryState?(decisionId: string): SupervisorDecisionDeliveryState;
  claim(input: { messageId: string; profileId: string; browserGeneration: number; leaseMs?: number }): ReviewerJobClaim | undefined;
  recordDraftPrepared?(input: {
    attemptId: string;
    leaseToken: string;
    profileId: string;
    browserGeneration: number;
    draftSha256: string;
  }): ReviewerAttempt;
  transition(input: TransitionTurnInput): ReviewerAttempt;
  renewLease(input: { attemptId: string; leaseToken: string; profileId: string; browserGeneration: number; leaseMs?: number }): string;
  reconcileExpiredAttempts(input: { now: string; limit: number }): { reconciled: number; uncertain: number; fenced: number };
  resolveUncertainAttemptForRetry(input: {
    attemptId: string;
    reviewThreadId: string;
    routeEpoch: number;
    reviewerPrincipalId: string;
    confirmPromptAbsent: true;
    inspectionEvidence: string;
  }): { messageId: string; messageRevision: number; resolutionSha256: string };
  resolvePreparedDraftForRetry?(input: {
    attemptId: string;
    reviewThreadId: string;
    routeEpoch: number;
    reviewerPrincipalId: string;
    inspectionEvidence: string;
    observedDraftSha256?: string;
    recoveryAction?: "confirmed_draft_removed" | "confirmed_current_draft_retained";
  }): { messageId: string; messageRevision: number; resolutionSha256: string; profileId: string };
  resolveDraftOwnership?(input: {
    currentAttemptId: string;
    profileId: string;
    observedDraft: ComposerDraftObservation;
  }): ResolvedDraftOwnership;
  inspectProfileDraftConflict?(input: {
    profileId: string;
    threshold?: number;
  }): ProfileDraftConflictProjection;
  bindFreshAttemptTarget?(input: {
    attemptId: string;
    leaseToken: string;
    profileId: string;
    browserGeneration: number;
    targetId: string;
    targetOwnership?: TargetOwnership;
  }): ReviewerAttempt;
  recordProjectPolicyReceipt?(input: {
    attemptId: string;
    leaseToken: string;
    profileId: string;
    browserGeneration: number;
    receiptSha256: string;
  }): ReviewerAttempt;
  bindFreshAttemptConversation(input: {
    attemptId: string;
    leaseToken: string;
    profileId: string;
    browserGeneration: number;
    conversationUrl: string;
    conversationKey: string;
    conversationFingerprint: string;
    targetId?: string;
    observedModelLabel?: string;
  }): ReviewerAttempt;
  bindPersistentThreadConversation?(input: {
    reviewThreadId: string;
    attemptId: string;
    leaseToken: string;
    profileId: string;
    browserGeneration: number;
    conversationUrl: string;
    conversationKey: string;
    conversationFingerprint: string;
    targetId?: string;
    observedModelLabel?: string;
  }): ReviewerAttempt;
  settleForFeedback(input: {
    handoffId: string;
    routeEpoch: number;
    verdict?: "approve" | "reject" | "changes_requested";
  }): Array<{ profileId: string; targetId: string }>;
  settleForAgentMessage(input: { agentMessageId: string; routeEpoch: number }): Array<{ profileId: string; targetId: string }>;
  settleForSupervisorDecision(input: { decisionId: string; routeEpoch?: number }): Array<{ profileId: string; targetId: string }>;
  settleForHumanApprovalNotice(input: { approvalId: string; routeEpoch?: number }): Array<{ profileId: string; targetId: string }>;
  abandonSupervisorDecision(input: {
    decisionId: string;
    reasonCode: string;
    reason?: string;
  }): { abandonedTurns: number; freshTargets: Array<{ profileId: string; targetId: string; attemptId: string }> };
  recordPartialObservation(input: PartialObservationInput): { seq: number; changed: boolean; sha256: string };
  getActiveForThread(reviewThreadId: string): ReviewerAttempt | undefined;
  getAttempt?(attemptId: string): ReviewerAttempt | undefined;
  close(): void;
}

export function createReviewerJobStore(
  database: DatabaseHandle,
  options: {
    onEvent?: BrowserTurnEventSink;
    onSupervisorAttemptClaimed?: (decisionId: string, attemptId: string) => void;
  } = {},
): ReviewerJobStore {
  const emit = options.onEvent;
  const sessionForThread = (threadId: string): string | undefined =>
    database.db.select({ workSessionId: reviewThreads.workSessionId }).from(reviewThreads).where(eq(reviewThreads.id, threadId)).get()?.workSessionId;
  const sessionForHandoff = (handoffId: string): string | undefined =>
    database.db.select({ workSessionId: reviewHandoffs.workSessionId }).from(reviewHandoffs).where(eq(reviewHandoffs.id, handoffId)).get()?.workSessionId;

  const claims = createClaimAuthority({
    database,
    emit,
    sessionForThread,
    onSupervisorAttemptClaimed: options.onSupervisorAttemptClaimed,
  });
  const stateMachine = createAttemptStateMachine({ database, emit, sessionForThread });
  const leases = createAttemptLeases(database);
  const recovery = createAttemptRecovery({ database, emit, sessionForHandoff });
  const terminals = createTerminalOutcomeAuthority({ database, emit, sessionForThread });
  const observations = createResponseObservationStore(database);
  const settlement = createBrowserAttemptSettlement({
    database,
    activeStates: ACTIVE_TURN_STATES,
    emit,
    sessionForHandoff,
  });

  return {
    recordTerminalOutcome: terminals.recordTerminalOutcome,
    getTerminalOutcome: terminals.getTerminalOutcome,
    peekConversationPolicy: claims.peekConversationPolicy,
    peekProvider: claims.peekProvider,
    getSupervisorDecisionDeliveryState: claims.getSupervisorDecisionDeliveryState,
    claim: claims.claim,
    recordDraftPrepared: stateMachine.recordDraftPrepared,
    transition: stateMachine.transition,
    renewLease: leases.renewLease,
    reconcileExpiredAttempts: leases.reconcileExpiredAttempts,
    resolveUncertainAttemptForRetry: recovery.resolveUncertainAttemptForRetry,
    resolvePreparedDraftForRetry: recovery.resolvePreparedDraftForRetry,
    resolveDraftOwnership: (input) => resolveObservedDraftOwnership(database, input),
    inspectProfileDraftConflict: (input) => inspectProfileDraftConflict(database, input),
    bindFreshAttemptTarget: stateMachine.bindFreshAttemptTarget,
    recordProjectPolicyReceipt: stateMachine.recordProjectPolicyReceipt,
    bindFreshAttemptConversation: stateMachine.bindFreshAttemptConversation,
    bindPersistentThreadConversation: stateMachine.bindPersistentThreadConversation,
    settleForFeedback: settlement.settleForFeedback,
    settleForAgentMessage: settlement.settleForAgentMessage,
    settleForSupervisorDecision: settlement.settleForSupervisorDecision,
    settleForHumanApprovalNotice: settlement.settleForHumanApprovalNotice,
    abandonSupervisorDecision: recovery.abandonSupervisorDecision,
    recordPartialObservation: observations.recordPartialObservation,
    getActiveForThread(reviewThreadId) {
      const row = database.db.select().from(reviewBrowserTurns).where(and(eq(reviewBrowserTurns.reviewThreadId, reviewThreadId), ACTIVE_TURN_SQL)).get();
      return row ? asAttempt(row) : undefined;
    },
    getAttempt(attemptId) {
      const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, attemptId)).get();
      return row ? asAttempt(row) : undefined;
    },
    close() {},
  };
}
