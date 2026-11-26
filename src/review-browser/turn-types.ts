/** Provider-neutral browser turn contracts shared by all WebUI drivers. */
export interface TurnBaseline {
  conversationKey: string;
  userMessageCount: number;
  assistantMessageCount: number;
  capturedAt: string;
}

export type DeliveryPhase =
  | "none"
  | "destination_verified"
  | "draft_prepared"
  | "submission_dispatched"
  | "acceptance_observed"
  | "acceptance_uncertain";

export type TargetOwnership = "owned_transient" | "human_owned_bound";

/**
 * Explicit target disposal/retention contract (Section 7).
 * Replaces loosely related booleans (`draftPrepared` / `crossedDispatchBoundary`).
 */
export type TargetDisposition =
  | "dispose_owned_empty_target"
  | "retain_prepared_draft"
  | "retain_foreign_draft"
  | "retain_uncertain_submission"
  | "retain_bound_conversation"
  | "detach_operator_owned_target";

/**
 * Discriminated provider-neutral composer draft observation (B-007, Section 3).
 * Distinguishes the exact expected packet from another Kontrol packet, a foreign
 * human-authored draft, an empty composer, or an unreadable composer.
 */
export type ComposerDraftObservation =
  | { kind: "empty" }
  | {
      kind: "expected_draft";
      attemptId: string;
      observedSha256: string;
    }
  | {
      kind: "other_kontrol_draft";
      observedAttemptId?: string;
      observedSha256: string;
    }
  | {
      kind: "foreign_draft";
      observedSha256: string;
      textLength: number;
    }
  | {
      kind: "unavailable";
      reason: string;
    };

/** Compatibility alias for callers referencing `ComposerDraftState`. */
export type ComposerDraftState = ComposerDraftObservation;

/**
 * Durable owner classification resolved by the reviewer-attempt authority when a
 * conflicting draft is observed in the composer (Section 4).
 */
export type DraftOwnerState =
  | "current_active"
  | "current_uncertain"
  | "other_active"
  | "other_uncertain"
  | "superseded"
  | "abandoned"
  | "unknown"
  | "foreign_human";

/**
 * Redacted, bounded post-submission acceptance diagnostic classification
 * (Section 8) without weakening acceptance evidence requirements.
 */
export type AcceptanceDiagnosticKind =
  | "draft_remains_visible"
  | "composer_empty_no_conversation"
  | "conversation_missing_expected_message"
  | "expected_message_binding_incomplete"
  | "host_submission_error"
  | "operator_action_required"
  | "accepted";

export interface PreparedPromptDraft {
  readonly attemptId: string;
  readonly promptText: string;
  readonly promptSha256: string;
  readonly isFresh: boolean;
  readonly conversationUrl: string;
  readonly conversationKey: string;
  readonly projectKey?: string;
  readonly baseline?: TurnBaseline;
  readonly preparedAt: string;
  readonly reusedExistingDraft: boolean;
}

export interface PromptAcceptanceEvidence {
  readonly conversationUrl: string;
  readonly conversationKey: string;
  readonly conversationFingerprint: string;
  readonly attemptId: string;
  readonly promptSha256: string;
  readonly userMessageCount: number;
  readonly observedAt: string;
  readonly verifiedBy: "dom_user_message_exact" | "dom_user_message_attempt_match";
}

export type PromptSubmission =
  | {
    status: "accepted";
    submittedAt: string;
    conversationKey: string;
    conversationUrl?: string;
    conversationFingerprint?: string;
    acceptanceEvidence?: PromptAcceptanceEvidence;
    acceptanceDiagnostic?: AcceptanceDiagnosticKind;
  }
  | {
    status: "rejected";
    reason: string;
    submissionInvoked?: boolean;
    draftPresent?: boolean;
    foreignDraftPresent?: boolean;
    observedDraft?: ComposerDraftObservation;
  }
  | {
    status: "uncertain";
    reason: string;
    submissionInvoked?: boolean;
    draftPresent?: boolean;
    observedDraft?: ComposerDraftObservation;
    acceptanceDiagnostic?: AcceptanceDiagnosticKind;
  };

export type DraftPreparationResult =
  | { status: "prepared"; draft: PreparedPromptDraft }
  | { status: "already_accepted"; submission: Extract<PromptSubmission, { status: "accepted" }> }
  | {
    status: "rejected";
    reason: string;
    draftState?: ComposerDraftObservation;
    observedDraft?: ComposerDraftObservation;
    draftPresent?: boolean;
    foreignDraftPresent?: boolean;
  }
  | {
    status: "uncertain";
    reason: string;
    draftPresent?: boolean;
    observedDraft?: ComposerDraftObservation;
  };

export type GenerationState = "not_started" | "generating" | "finished" | "blocked" | "unknown";
