import type Database from "better-sqlite3";
import { shellTelemetrySync } from "../redaction.js";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { getTableName, isTable } from "drizzle-orm";
import { DEFAULT_DIRECT_APPROVAL_REATTACH_GRACE_MS } from "../policy-approval-defaults.js";
import * as drizzleSchema from "./schema.js";

interface Migration {
  version: number;
  name: string;
  up(sqlite: Database.Database): void;
}

const migrations: Migration[] = [
  { version: 1, name: "workspace-state", up: migrateWorkspaceState },
  { version: 2, name: "oauth-state", up: migrateOAuthState },
  { version: 3, name: "work-sessions", up: migrateWorkSessions },
  { version: 4, name: "agent-registry", up: migrateAgentRegistry },
  { version: 5, name: "review-feedback-structured", up: migrateReviewFeedbackStructured },
  { version: 6, name: "event-log", up: migrateEventLog },
  { version: 7, name: "continuations", up: migrateContinuations },
  { version: 8, name: "agent-registry-role", up: migrateAgentRegistryRole },
  { version: 9, name: "continuation-claim", up: migrateContinuationClaim },
  { version: 10, name: "work-session-consumed-feedback", up: migrateWorkSessionConsumedFeedback },
  { version: 11, name: "acp-runs-workflow", up: migrateAcpRunsWorkflow },
  { version: 12, name: "policy-approvals", up: migratePolicyApprovals },
  { version: 13, name: "dispatch-outbox", up: migrateDispatchOutbox },
  { version: 14, name: "approval-requests", up: migrateApprovalRequests },
  { version: 15, name: "work-session-completion-policy", up: migrateWorkSessionCompletionPolicy },
  { version: 16, name: "work-session-snapshot-binding", up: migrateWorkSessionSnapshotBinding },
  { version: 17, name: "supervisor-mission-ledger", up: migrateSupervisorMissionLedger },
  { version: 18, name: "mission-scope-guard", up: migrateMissionScopeGuard },
  { version: 19, name: "workspace-leases", up: migrateWorkspaceLeases },
  { version: 20, name: "dispatch-outbox-logical-key", up: migrateDispatchOutboxLogicalKey },
  { version: 21, name: "dispatch-outbox-failure-count", up: migrateDispatchOutboxFailureCount },
  { version: 22, name: "agent-messages", up: migrateAgentMessages },
  { version: 23, name: "supervisor-runs", up: migrateSupervisorRuns },
  { version: 24, name: "supervisor-run-pause", up: migrateSupervisorRunPause },
  { version: 25, name: "mission-completion-reports", up: migrateMissionCompletionReports },
  { version: 26, name: "supervisor-convergence-fingerprint", up: migrateSupervisorConvergenceFingerprint },
  { version: 27, name: "mission-criterion-dependencies", up: migrateMissionCriterionDependencies },
  { version: 28, name: "supervisor-run-deadline", up: migrateSupervisorRunDeadline },
  { version: 29, name: "feedback-completion-report-binding", up: migrateFeedbackCompletionReportBinding },
  { version: 30, name: "verification-lease-identity", up: migrateVerificationLeaseIdentity },
  { version: 31, name: "supervisor-lease-fencing", up: migrateSupervisorLeaseFencing },
  { version: 32, name: "workspace-project-identity", up: migrateWorkspaceProjectIdentity },
  { version: 33, name: "approval-principal-and-expiry-index", up: migrateApprovalPrincipalAndExpiryIndex },
  { version: 34, name: "feedback-session-created-index", up: migrateFeedbackSessionCreatedIndex },
  { version: 35, name: "mission-evidence-actor-principal", up: migrateMissionEvidenceActorPrincipal },
  { version: 36, name: "event-workspace-correlation", up: migrateEventWorkspaceCorrelation },
  { version: 37, name: "agent-registry-uniqueness", up: migrateAgentRegistryUniqueness },
  { version: 38, name: "webhook-queue-claims", up: migrateWebhookQueueClaims },
  { version: 39, name: "acp-run-agent-binding", up: migrateAcpRunAgentBinding },
  { version: 40, name: "supervisor-progress-policy", up: migrateSupervisorProgressPolicy },
  { version: 41, name: "mission-verification-scheduling", up: migrateMissionVerificationScheduling },
  { version: 42, name: "semantic-finding-deduplication", up: migrateSemanticFindingDeduplication },
  { version: 43, name: "mission-review-coverage-uncertainty", up: migrateMissionReviewCoverageUncertainty },
  { version: 44, name: "agent-per-agent-credential", up: migrateAgentPerAgentCredential },
  { version: 45, name: "submission-file-metadata", up: migrateSubmissionFileMetadata },
  { version: 46, name: "policy-approval-waiter-identity", up: migratePolicyApprovalWaiterIdentity },
  { version: 47, name: "policy-approval-live-waiter", up: migratePolicyApprovalLiveWaiter },
  { version: 48, name: "policy-approval-operation-lifecycle", up: migratePolicyApprovalOperationLifecycle },
  { version: 49, name: "policy-approval-once-consumption", up: migratePolicyApprovalOnceConsumption },
  { version: 50, name: "policy-approval-direct-reconnect-deadline", up: migratePolicyApprovalDirectReconnectDeadline },
  { version: 51, name: "work-session-stable-chronology", up: migrateWorkSessionStableChronology },
  { version: 52, name: "client-mutation-receipts", up: migrateClientMutationReceipts },
  { version: 53, name: "backend-neutral-snapshot-identities", up: migrateBackendNeutralSnapshotIdentities },
  { version: 54, name: "work-session-terminal-at", up: migrateWorkSessionTerminalAt },
  { version: 55, name: "submission-checkpoint-coverage", up: migrateSubmissionCheckpointCoverage },
  { version: 56, name: "work-session-owner-context", up: migrateWorkSessionOwnerContext },
  { version: 57, name: "approval-owner-context", up: migrateApprovalOwnerContext },
  { version: 58, name: "approval-direct-operation-hash", up: migrateApprovalDirectOperationHash },
  { version: 59, name: "durable-telemetry-ingress", up: migrateDurableTelemetryIngress },
  { version: 60, name: "managed-worktree-retirement", up: migrateManagedWorktreeRetirement },
  { version: 61, name: "telemetry-ingress-retention-index", up: migrateTelemetryIngressRetentionIndex },
  { version: 62, name: "mission-outcome-authority", up: migrateMissionOutcomeAuthority },
  { version: 63, name: "canonical-snapshot-report-identity", up: migrateCanonicalSnapshotReportIdentity },
  { version: 64, name: "mission-evidence-attempt-ordering", up: migrateMissionEvidenceAttemptOrdering },
  { version: 65, name: "mission-evidence-mission-wide-attempt-ordering", up: migrateMissionEvidenceMissionWideAttemptOrdering },
  { version: 66, name: "mission-outcome-observations", up: migrateMissionOutcomeObservations },
  { version: 67, name: "scheduled-job-lifecycle", up: migrateScheduledJobLifecycle },
  { version: 68, name: "agent-reply-delivery", up: migrateAgentReplyDelivery },
  { version: 69, name: "review-handoff-routing", up: migrateReviewHandoffRouting },
  { version: 70, name: "dispatch-outbox-claim-fencing", up: migrateDispatchOutboxClaimFencing },
  { version: 71, name: "supervisor-oscillation-fingerprints", up: migrateSupervisorOscillationFingerprints },
  { version: 72, name: "review-route-session-uniqueness", up: migrateReviewRouteSessionUniqueness },
  { version: 73, name: "scheduled-dispatch-fencing", up: migrateScheduledDispatchFencing },
  { version: 74, name: "scheduled-dispatch-outcome-separation", up: migrateScheduledDispatchOutcomeSeparation },
  { version: 75, name: "acp-dispatch-idempotency-lookup", up: migrateAcpDispatchIdempotencyLookup },
  { version: 76, name: "scheduled-job-owner-cursors", up: migrateScheduledJobOwnerCursors },
  { version: 77, name: "scheduled-job-cancellation-state", up: migrateScheduledJobCancellationState },
  { version: 78, name: "scheduled-job-acp-attempt-identity", up: migrateScheduledJobAcpAttemptIdentity },
  { version: 79, name: "scheduled-job-immutable-reports", up: migrateScheduledJobImmutableReports },
  { version: 80, name: "scheduled-job-execution-accounting", up: migrateScheduledJobExecutionAccounting },
  { version: 81, name: "acp-run-scheduled-execution-mode", up: migrateAcpRunScheduledExecutionMode },
  { version: 82, name: "scheduled-job-result-ownership", up: migrateScheduledJobResultOwnership },
  { version: 83, name: "scheduled-state-times-and-verification-single-flight", up: migrateScheduledStateTimesAndVerificationSingleFlight },
  { version: 84, name: "mcp-qualification-evidence", up: migrateMcpQualificationEvidence },
  { version: 85, name: "external-catalog-observations-and-associations", up: migrateExternalCatalogObservationsAndAssociations },
  { version: 86, name: "work-session-principal-identity", up: migrateWorkSessionPrincipalIdentity },
  { version: 87, name: "scheduled-job-publication-receipts", up: migrateScheduledJobPublicationReceipts },
  { version: 88, name: "scheduled-job-reconcile-backoff", up: migrateScheduledJobReconcileBackoff },
  { version: 89, name: "historical-schema-drift-repair", up: migrateHistoricalSchemaDrift },
  { version: 90, name: "scheduled-dispatch-attempt-diagnostics", up: migrateScheduledDispatchAttemptDiagnostics },
  { version: 91, name: "persistent-review-threads", up: migratePersistentReviewThreads },
  { version: 92, name: "review-handoff-claim-leases", up: migrateReviewHandoffClaimLeases },
  { version: 93, name: "browser-review-transport", up: migrateBrowserReviewTransport },
  { version: 94, name: "review-browser-auth-state", up: migrateReviewerBrowserAuthState },
  { version: 95, name: "authenticated-outcome-observation-receipts", up: migrateAuthenticatedOutcomeObservationReceipts },
  { version: 96, name: "review-browser-attempt-recovery-receipts", up: migrateReviewBrowserAttemptRecoveryReceipts },
  { version: 97, name: "review-browser-generation-observations", up: migrateReviewBrowserGenerationObservations },
  { version: 98, name: "scheduler-error-fingerprint-index", up: migrateSchedulerErrorFingerprintIndex },
  { version: 99, name: "filesystem-snapshot-root-indexes", up: migrateFilesystemSnapshotRootIndexes },
  { version: 100, name: "sqlite-peer-job-storage", up: migratePeerJobStorage },
  { version: 101, name: "durable-agent-pty-bindings", up: migrateAgentPtyBindings },
  { version: 102, name: "acp-run-exact-input-task", up: migrateAcpRunExactInputTask },
  { version: 103, name: "review-browser-binding-revision-fence", up: migrateReviewBrowserBindingRevisionFence },
  { version: 104, name: "scheduled-job-peer-pull-target", up: migrateScheduledJobPeerPullTarget },
  { version: 105, name: "durable-agent-reply-dispatch-ack", up: migrateAgentReplyDispatchAck },
  { version: 106, name: "startup-recovery-selective-indexes", up: migrateStartupRecoverySelectiveIndexes },
  { version: 107, name: "review-browser-durable-auth-ownership", up: migrateReviewBrowserDurableAuthOwnership },
  { version: 108, name: "review-browser-launch-diagnostics", up: migrateReviewBrowserLaunchDiagnostics },
  // Versions 109-113 follow the production lineage exactly (names and
  // bodies): the live database already records them, so any rename or
  // reorder here would fork the ledger. See reconcile note in 114-116.
  { version: 109, name: "workspace-goals", up: migrateWorkspaceGoals },
  { version: 110, name: "fail-closed-review-coverage-state", up: migrateReviewCoverageState },
  { version: 111, name: "durable-review-mutation-provenance", up: migrateDurableReviewMutationProvenance },
  { version: 112, name: "redacted-approval-command-previews", up: migrateApprovalCommandRedaction },
  { version: 113, name: "continuation-action-permission-provenance", up: migrateContinuationActionPermissionProvenance },
  // The review skill-provenance, partial-observation, and terminal-outcome
  // schema changes were developed against this line as 109-111 before the
  // production lineage was reconciled. On any database that already records
  // the production 109-111 above, re-issuing them under 109-111 would be
  // ambiguous, so they are re-based here as 114-116 with identical bodies:
  // additive, idempotent, and safe to apply on top of production schema 113
  // or a fresh database.
  { version: 114, name: "review-route-skill-provenance", up: migrateReviewRouteSkillProvenance },
  { version: 115, name: "review-browser-partial-observations", up: migrateReviewBrowserPartialObservations },
  { version: 116, name: "review-browser-terminal-outcome", up: migrateReviewBrowserTerminalOutcome },
  { version: 117, name: "review-mutation-reassessments", up: migrateReviewMutationReassessments },
  { version: 118, name: "installation-binding", up: migrateInstallationBinding },
  { version: 119, name: "initial-dispatch-reservations", up: migrateInitialDispatchReservations },
  { version: 120, name: "reviewer-context-capabilities-and-ownership-migrations", up: migrateReviewerContextCapabilitiesAndOwnershipMigrations },
  { version: 121, name: "work-session-task-contract-and-report-delivery", up: migrateWorkSessionTaskContractAndReportDelivery },
  { version: 122, name: "work-session-audit-coverage", up: migrateWorkSessionAuditCoverage },
  { version: 123, name: "acp-report-delivery-ranges-and-ack", up: migrateAcpReportDeliveryRangesAndAck },
  { version: 124, name: "durable-approval-presentation-lifecycle", up: migrateApprovalPresentationLifecycle },
  { version: 125, name: "cloud-supervisor-decision-mode-and-decisions", up: migrateCloudSupervisorDecisions },
  { version: 126, name: "webui-guarded-supervisor-and-fresh-browser-turns", up: migrateWebUiGuardedSupervisorAndFreshTurns },
  { version: 127, name: "supervisor-decision-input-delivery-receipts", up: migrateSupervisorDecisionInputDeliveryReceipts },
  { version: 128, name: "webui-project-bindings-and-immutable-inputs", up: migrateWebUiProjectBindingsAndImmutableInputs },
  { version: 129, name: "webui-project-binding-revision-and-tombstones", up: migrateWebUiProjectBindingRevisionAndTombstones },
  { version: 130, name: "webui-project-turn-policy-and-route-purpose", up: migrateWebUiProjectTurnPolicyAndRoutePurpose },
  { version: 131, name: "runtime-qualification-receipts", up: migrateRuntimeQualificationReceipts },
  { version: 132, name: "agent-runtime-metadata", up: migrateAgentRuntimeMetadata },
  { version: 133, name: "execution-identity-and-submission-producer", up: migrateExecutionIdentityAndSubmissionProducer },
  { version: 134, name: "execution-identity-source", up: migrateExecutionIdentitySource },
  { version: 135, name: "qualification-receipt-assurance-class", up: migrateQualificationReceiptAssuranceClass },
  { version: 136, name: "corrective-qualification-receipt-assurance", up: migrateCorrectiveQualificationReceiptAssurance },
  { version: 137, name: "review-browser-provider-auth", up: migrateReviewBrowserProviderAuth },
  { version: 138, name: "review-route-webui-provider", up: migrateReviewRouteWebuiProvider },
  { version: 139, name: "review-browser-delivery-settlement-capability", up: migrateReviewBrowserSettlementCapability },
  { version: 140, name: "explicit-review-delivery-settlement-mode", up: migrateReviewSettlementMode },
  { version: 141, name: "manual-auth-provider", up: migrateManualAuthProvider },
  { version: 142, name: "mutation-receipt-ownership-and-settlement-provenance", up: migrateMutationReceiptOwnershipAndSettlementProvenance },
  { version: 143, name: "settlement-provenance-authority-and-connector", up: migrateSettlementProvenanceAuthorityAndConnector },
  { version: 144, name: "review-browser-delivery-phases", up: migrateReviewBrowserDeliveryPhases },
  { version: 145, name: "federated-participants-and-delegation", up: migrateFederatedParticipantsAndDelegation },
  { version: 146, name: "federation-execution-and-qualification-durability", up: migrateFederationExecutionAndQualificationDurability },
  { version: 147, name: "participant-execution-authority-and-qualification-phases", up: migrateParticipantExecutionAuthorityAndQualificationPhases },
  { version: 148, name: "external-reviewer-invocations-and-mcp-events", up: migrateExternalReviewerInvocationsAndMcpEvents },
  { version: 149, name: "external-reviewer-invocation-hardening", up: migrateExternalReviewerInvocationHardening },
  { version: 150, name: "external-reviewer-inspection-manifest-and-dispatch-generations", up: migrateExternalReviewerInspectionManifestAndDispatchGenerations },
  { version: 151, name: "external-reviewer-egress-policy-sha-and-mandatory-manifest", up: migrateExternalReviewerEgressPolicyShaAndMandatoryManifest },
  { version: 152, name: "external-execution-observations-table", up: migrateExternalExecutionObservationsTable },
  { version: 153, name: "external-observation-claim-and-dispatch-authority", up: migrateExternalObservationClaimAndDispatchAuthority },
  { version: 154, name: "approval-presentation-recovery-and-surface-evidence", up: migrateApprovalPresentationRecoveryAndSurfaceEvidence },
  { version: 155, name: "approval-surface-evidence-scoping", up: migrateApprovalSurfaceEvidenceScoping },
  { version: 156, name: "review-route-takeover-audit", up: migrateReviewRouteTakeoverAudit },
  { version: 157, name: "reviewer-invocation-replacement-obligations", up: migrateReviewerInvocationReplacementObligations },
  { version: 158, name: "approval-presentation-revision", up: migrateApprovalPresentationRevision },
  { version: 159, name: "mcp-events-subscription-health-and-delivery-authority", up: migrateMcpEventsSubscriptionHealthAndDeliveryAuthority },
  { version: 160, name: "r21-recipient-authority-and-subscription-uniqueness", up: migrateR21RecipientAuthorityAndSubscriptionUniqueness },
  { version: 161, name: "r23-observation-delivery-correlation", up: migrateR23ObservationDeliveryCorrelation },
  { version: 162, name: "o24-continuation-consumption-and-reconciliation", up: migrateO24ContinuationConsumptionAndReconciliation },
  { version: 163, name: "approval-requester-credential-fence", up: migrateApprovalRequesterCredentialFence },
  { version: 164, name: "work-session-execution-bindings", up: migrateWorkSessionExecutionBindings },
  { version: 165, name: "enforced-mcp-review-origins-and-return-inbox", up: migrateEnforcedMcpReviewOriginsAndReturnInbox },
  { version: 166, name: "enforced-mcp-review-recovery-intents-and-reconciliation", up: migrateEnforcedMcpReviewRecoveryIntentsAndReconciliation },
  { version: 167, name: "admission-reconciliation-quarantine-and-event-fencing", up: migrateAdmissionReconciliationQuarantineAndEventFencing },
];

// K-REV-028A: the credential-rotation fence of the REQUESTER captured when
// the approval row was created. Resume/consume is refused when the presenting
// caller's current fence differs, so a rotated or revoked credential can
// never recover a prior approval. Rows created before the fence (NULL) stay
// consumable under the authority-scoped waiter key alone.
function migrateApprovalRequesterCredentialFence(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "requester_credential_generation", "integer");
}

function migrateWorkSessionExecutionBindings(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists work_session_execution_bindings (
      work_session_id text primary key references work_sessions(id) on delete cascade,
      binding_generation integer not null default 1,
      agent_id text not null,
      adapter text not null,
      adapter_generation text not null,
      adapter_build_id text,
      adapter_content_sha256 text,
      provider text not null,
      model text not null,
      provider_generation text,
      provider_config_sha256 text,
      runtime_generation text,
      hermes_version text,
      source_run_id text not null,
      source_attempt_number integer not null,
      source_dispatch_idempotency_key text not null,
      affinity_json text not null,
      affinity_sha256 text not null,
      handoff_transfer_id text,
      previous_affinity_sha256 text,
      bound_at text not null,
      updated_at text not null
    );
    create index if not exists idx_ws_exec_bindings_agent
      on work_session_execution_bindings(agent_id);
  `);
}

function migrateParticipantExecutionAuthorityAndQualificationPhases(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "root_deadline_at", "text");
  addColumnIfMissing(sqlite, "work_sessions", "max_concurrent_subtasks", "integer");

  addColumnIfMissing(sqlite, "participants", "enrollment_exchange_hash", "text");
  addColumnIfMissing(sqlite, "participants", "enrollment_exchange_expires_at", "text");
  addColumnIfMissing(sqlite, "participants", "enrollment_exchange_consumed_at", "text");

  addColumnIfMissing(sqlite, "participant_task_claims", "continuation_id", "text");
  addColumnIfMissing(sqlite, "participant_task_claims", "continuation_acknowledged_at", "text");
  addColumnIfMissing(sqlite, "participant_task_claims", "continuation_consumed_at", "text");
  addColumnIfMissing(sqlite, "participant_task_claims", "termination_receipt_id", "text");

  addColumnIfMissing(sqlite, "qualification_runs", "admission_phase", "text not null default 'active'");
  addColumnIfMissing(sqlite, "qualification_runs", "request_fingerprint", "text");
  addColumnIfMissing(sqlite, "qualification_runs", "cleanup_errors_json", "text");

  addColumnIfMissing(sqlite, "work_session_cancellation_intents", "assignment_id", "text");
  addColumnIfMissing(sqlite, "work_session_cancellation_intents", "execution_generation", "integer");
  addColumnIfMissing(sqlite, "work_session_cancellation_intents", "termination_receipt_id", "text");
  addColumnIfMissing(sqlite, "work_session_cancellation_intents", "acknowledged_by_participant_id", "text");
  addColumnIfMissing(sqlite, "work_session_cancellation_intents", "acknowledged_at", "text");

  // B-007/B-008 & Section 7: Observed-vs-expected draft provenance & explicit target disposition.
  addColumnIfMissing(sqlite, "review_browser_turns", "observed_draft_kind", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "observed_draft_sha256", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "observed_draft_attempt_id", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "observed_draft_owner_state", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "target_disposition", "text");

  sqlite.exec(`
    create index if not exists ws_cancel_intents_target_status_idx
      on work_session_cancellation_intents(target_work_session_id, status);
    create index if not exists participant_task_claims_continuation_idx
      on participant_task_claims(continuation_id)
      where continuation_id is not null;
  `);
}

function migrateFederationExecutionAndQualificationDurability(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "root_work_session_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "delegation_runtime_budget_ms", "integer");
  addColumnIfMissing(sqlite, "work_sessions", "task_text", "text");
  addColumnIfMissing(sqlite, "work_sessions", "task_sha256", "text");
  addColumnIfMissing(sqlite, "work_sessions", "baseline_snapshot_kind", "text");
  addColumnIfMissing(sqlite, "work_sessions", "baseline_snapshot_ref", "text");

  addColumnIfMissing(sqlite, "participants", "workspace_scope_kind", "text not null default 'none'");
  addColumnIfMissing(sqlite, "participants", "verification_generation", "text");
  addColumnIfMissing(sqlite, "participants", "verification_transport_identity", "text");
  addColumnIfMissing(sqlite, "participants", "idempotency_key", "text");
  sqlite.exec(`
    update participants
       set workspace_scope_kind = 'selected'
     where workspace_scope_kind = 'none'
       and allowed_workspace_ids_json is not null
       and allowed_workspace_ids_json != '[]';
    create unique index if not exists participants_principal_idem_unique
      on participants(principal_id, idempotency_key)
      where idempotency_key is not null;
  `);

  addColumnIfMissing(sqlite, "participant_task_claims", "assignment_id", "text");
  addColumnIfMissing(sqlite, "participant_task_claims", "execution_generation", "integer not null default 1");
  addColumnIfMissing(sqlite, "participant_task_claims", "run_id", "text");
  addColumnIfMissing(sqlite, "participant_task_claims", "dispatch_attempt_id", "text");
  addColumnIfMissing(sqlite, "participant_task_claims", "allowed_operations_json", "text not null default '[]'");
  addColumnIfMissing(sqlite, "participant_task_claims", "deadline_at", "text");
  addColumnIfMissing(sqlite, "participant_task_claims", "uncertain_termination", "integer not null default 0");
  addColumnIfMissing(sqlite, "participant_task_claims", "idempotency_key", "text");
  sqlite.exec(`
    create unique index if not exists participant_task_claims_assignment_unique
      on participant_task_claims(assignment_id)
      where assignment_id is not null;

    create table if not exists qualification_runs (
      qualification_id text primary key not null,
      work_session_id text not null references work_sessions(id) on delete cascade,
      workspace_session_id text not null,
      owner_principal_id text not null,
      kind text not null,
      protocol text,
      client_mutation_id text,
      admission_build_id text not null,
      admission_tool_surface_version text not null,
      admission_subject_fingerprint text not null,
      provider text,
      browser_profile_id text,
      conversation_mode text,
      settlement_mode text,
      expected_return_path_principal_id text,
      expected_connector_identity text,
      execution_status text not null default 'pending',
      fixture_lifecycle text not null default 'active',
      blocked_reason text,
      detail text,
      final_result_json text,
      created_at text not null,
      updated_at text not null,
      finalized_at text,
      cleaned_at text
    );
    create unique index if not exists qualification_runs_work_session_unique
      on qualification_runs(work_session_id);
    create unique index if not exists qualification_runs_owner_mutation_unique
      on qualification_runs(owner_principal_id, client_mutation_id)
      where client_mutation_id is not null;
    create index if not exists qualification_runs_status_idx
      on qualification_runs(execution_status, fixture_lifecycle, created_at);

    create table if not exists work_session_cancellation_intents (
      id text primary key not null,
      parent_work_session_id text not null references work_sessions(id) on delete cascade,
      target_work_session_id text not null references work_sessions(id) on delete cascade,
      participant_id text,
      reason text not null,
      status text not null default 'pending',
      created_at text not null,
      completed_at text
    );
    create unique index if not exists ws_cancel_intents_parent_target_unique
      on work_session_cancellation_intents(parent_work_session_id, target_work_session_id);
    create index if not exists ws_cancel_intents_status_idx
      on work_session_cancellation_intents(status, created_at);
  `);
}

function migrateFederatedParticipantsAndDelegation(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "parent_work_session_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "delegation_depth", "integer not null default 0");
  addColumnIfMissing(sqlite, "work_sessions", "delegating_participant_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "assigned_participant_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "delegation_budget_json", "text");
  sqlite.exec(`
    create table if not exists participants (
      participant_id text primary key not null,
      display_name text not null,
      principal_id text not null,
      transport_type text not null,
      acp_agent_id text,
      peer_id text,
      enrollment_status text not null default 'pending',
      advertised_capabilities_json text not null default '[]',
      verified_capabilities_json text not null default '[]',
      granted_capabilities_json text not null default '[]',
      allowed_workspace_ids_json text not null default '[]',
      acp_verified_at text,
      acp_verification_evidence_json text,
      credential_sha256 text,
      credential_generation integer not null default 1,
      last_heartbeat_at text,
      lease_expires_at text,
      created_at text not null,
      updated_at text not null,
      revoked_at text,
      revoked_reason text
    );
    create index if not exists participants_status_transport_idx
      on participants(enrollment_status, transport_type);
    create index if not exists participants_principal_idx
      on participants(principal_id);
    create table if not exists participant_task_claims (
      work_session_id text primary key not null references work_sessions(id) on delete cascade,
      participant_id text not null references participants(participant_id) on delete cascade,
      claim_token text not null,
      status text not null default 'assigned',
      claimed_at text,
      lease_expires_at text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists participant_task_claims_participant_status_idx
      on participant_task_claims(participant_id, status);
  `);
}

function migrateReviewBrowserDeliveryPhases(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_turns", "delivery_phase", "text not null default 'none'");
  addColumnIfMissing(sqlite, "review_browser_turns", "draft_prepared_at", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "draft_sha256", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "draft_present", "integer not null default 0");
  addColumnIfMissing(sqlite, "review_browser_turns", "acceptance_evidence_json", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "target_ownership", "text");
}

function migrateReviewSettlementMode(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_routes", "settlement_mode", "text not null default 'reviewer_only'");
}

function migrateManualAuthProvider(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_profiles", "manual_auth_provider", "text");
}

function migrateMutationReceiptOwnershipAndSettlementProvenance(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "client_mutation_receipts", "execution_id", "text");
  addColumnIfMissing(sqlite, "client_mutation_receipts", "runtime_generation_id", "text");
  addColumnIfMissing(sqlite, "client_mutation_receipts", "acquired_at", "text");
  addColumnIfMissing(sqlite, "review_routes", "expected_return_path_principal_id", "text");
  addColumnIfMissing(sqlite, "review_routes", "expected_connector_identity", "text");
  sqlite.exec(`
    create table if not exists delivery_settlement_commits (
      delivery_id text primary key,
      protocol text not null,
      principal_id text not null,
      capability_sha256 text,
      normalized_request_sha256 text not null,
      resource_id text not null,
      work_session_id text not null,
      route_id text,
      route_epoch integer not null,
      outcome_id text not null,
      result_json text not null,
      committed_at text not null
    );
    create index if not exists delivery_settlement_commits_session_idx
      on delivery_settlement_commits(work_session_id, protocol, committed_at);
  `);
}

function migrateSettlementProvenanceAuthorityAndConnector(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "delivery_settlement_commits", "authority_kind", "text not null default 'authenticated_reviewer'");
  addColumnIfMissing(sqlite, "delivery_settlement_commits", "connector_identity", "text");
  addColumnIfMissing(sqlite, "delivery_settlement_commits", "provider", "text");
  addColumnIfMissing(sqlite, "delivery_settlement_commits", "settlement_mode", "text");
}

function migrateWorkspaceGoals(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_goals (
      workspace_session_id text primary key not null,
      goal_id text not null,
      objective text not null,
      status text not null,
      created_at text not null,
      updated_at text not null,
      completed_at text,
      foreign key (workspace_session_id) references workspace_sessions(id) on delete cascade
    );
    create index if not exists workspace_goals_goal_id_idx
      on workspace_goals(goal_id);
    create index if not exists workspace_goals_status_idx
      on workspace_goals(status, updated_at);
  `);
}

function migrateStartupRecoverySelectiveIndexes(sqlite: Database.Database): void {
  sqlite.exec(`
    create index if not exists agent_message_replies_delivery_recovery_idx
      on agent_message_replies(status, created_at, id);
    create index if not exists review_handoffs_recovery_idx
      on review_handoffs(id)
      where status not in ('closed', 'feedback_committed');
    create index if not exists policy_approval_grants_terminal_recovery_idx
      on policy_approval_grants(scope, revoked_at, scope_id, expires_at);
    create index if not exists event_log_session_type_seq_idx
      on event_log(session_id, type, seq desc);
  `);
}

function migrateAgentReplyDispatchAck(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "agent_message_replies", "delivery_dispatch_idempotency_key", "text");
  addColumnIfMissing(sqlite, "agent_message_replies", "delivery_run_id", "text");
  addColumnIfMissing(sqlite, "agent_message_replies", "delivery_attempt_number", "integer");
  addColumnIfMissing(sqlite, "agent_message_replies", "delivery_remote_run_id", "text");
  // Previous `delivering` rows only followed an adapter acceptance receipt.
  // Preserve that fact across restart instead of making an accepted reply look
  // like work that has not yet been dispatched.
  sqlite.exec("update agent_message_replies set status = 'awaiting_acknowledgement' where status = 'delivering'");
}

function migrateScheduledJobPeerPullTarget(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_jobs", "dispatch_target", "text not null default 'direct_acp'");
  addColumnIfMissing(sqlite, "scheduled_jobs", "dispatch_peer_id", "text");
  sqlite.exec(`
    update scheduled_jobs
       set dispatch_target = 'direct_acp'
     where dispatch_target is null or dispatch_target = '';
  `);
}

function migrateReviewBrowserBindingRevisionFence(sqlite: Database.Database): void {
  // Historical attempts do not have enough evidence to reconstruct which
  // exact conversation binding they observed. Leave their revision NULL so
  // transition/retry checks fail closed until the attempt is reconciled.
  addColumnIfMissing(sqlite, "review_browser_turns", "binding_revision", "integer");
}

function migrateReviewBrowserSettlementCapability(sqlite: Database.Database): void {
  // Legacy attempts have no delivery capability and therefore remain
  // ineligible for client-scoped settlement. Strict reviewer authorization
  // continues to use the existing turn envelope.
  addColumnIfMissing(sqlite, "review_browser_turns", "settlement_capability_sha256", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "settlement_principal_id", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "settlement_claimed_at", "text");
}

function migrateAcpRunExactInputTask(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "acp_runs", "input_task", "text");
  addColumnIfMissing(sqlite, "acp_runs", "input_task_sha256", "text");
}

function migratePeerJobStorage(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists peer_jobs (
      job_id text primary key not null,
      peer_id text not null,
      status text not null,
      created_at text not null,
      task_class text not null,
      repository_id text not null,
      workspace_session_id text,
      work_session_id text,
      record_json text not null
    );
    create index if not exists peer_jobs_peer_created_cursor_idx
      on peer_jobs(peer_id, created_at, job_id);
    create index if not exists peer_jobs_peer_status_created_idx
      on peer_jobs(peer_id, status, created_at, job_id);
    create index if not exists peer_jobs_status_created_idx
      on peer_jobs(status, created_at, job_id);
    create index if not exists peer_jobs_work_session_idx
      on peer_jobs(work_session_id, job_id);

    create table if not exists peer_job_attempts (
      attempt_id text primary key not null,
      job_id text not null references peer_jobs(job_id) on delete cascade,
      status text not null,
      generation integer not null,
      created_at text not null,
      lease_expires_at text not null,
      outcome_certainty text not null,
      record_json text not null
    );
    create index if not exists peer_job_attempts_job_created_idx
      on peer_job_attempts(job_id, created_at, attempt_id);
    create index if not exists peer_job_attempts_job_generation_idx
      on peer_job_attempts(job_id, generation);
    create index if not exists peer_job_attempts_active_lease_idx
      on peer_job_attempts(status, lease_expires_at, attempt_id);

    create table if not exists peer_job_store_metadata (
      key text primary key not null,
      value text not null
    );
  `);
}

function migrateAgentPtyBindings(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists agent_pty_bindings (
      id text primary key not null,
      process_session_id text not null unique,
      workspace_session_id text not null references workspace_sessions(id) on delete cascade,
      work_session_id text not null references work_sessions(id) on delete cascade,
      run_id text not null references acp_runs(run_id) on delete restrict,
      agent_name text not null,
      owner_principal_id text not null,
      process_generation integer not null,
      output_cursor integer not null default 0,
      status text not null,
      created_at text not null,
      updated_at text not null,
      finished_at text,
      unique (work_session_id, process_generation)
    );
    create index if not exists agent_pty_bindings_work_session_idx
      on agent_pty_bindings(work_session_id, created_at, id);
    create index if not exists agent_pty_bindings_run_idx
      on agent_pty_bindings(run_id, process_generation);
    create index if not exists agent_pty_bindings_status_idx
      on agent_pty_bindings(status, updated_at);
  `);
}

function migrateReviewerBrowserAuthState(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_profiles", "auth_state", "text not null default 'unknown'");
}

function migrateReviewBrowserDurableAuthOwnership(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_profiles", "browser_ready_at", "text");
  addColumnIfMissing(sqlite, "review_browser_profiles", "manual_auth_pid", "integer");
  addColumnIfMissing(sqlite, "review_browser_profiles", "manual_auth_process_start_identity", "text");
  addColumnIfMissing(sqlite, "review_browser_profiles", "manual_auth_boot_identity", "text");
  addColumnIfMissing(sqlite, "review_browser_profiles", "manual_auth_generation", "integer");
}

function migrateReviewBrowserLaunchDiagnostics(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_profiles", "browser_product", "text");
  addColumnIfMissing(sqlite, "review_browser_profiles", "remote_debugging_enabled", "integer");
  addColumnIfMissing(sqlite, "review_browser_profiles", "browser_launch_diagnostic", "text");
}

function migrateContinuationActionPermissionProvenance(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "continuations", "allowed_next_actions_source", "text not null default 'legacy_unspecified'");
}


function migrateReviewCoverageState(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_session_submissions", "coverage_status", "text not null default 'unknown'");
  // Older rows only stored non-empty known omissions. A missing or malformed
  // record cannot prove that a pending submission was fully covered.
  const rows = sqlite.prepare(`
    select id, coverage_json as coverageJson
      from work_session_submissions
     where coverage_json is not null
       and coverage_status = 'unknown'
  `).all() as Array<{ id: string; coverageJson: string }>;
  const update = sqlite.prepare("update work_session_submissions set coverage_status = 'incomplete' where id = ?");
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.coverageJson) as { uncoveredPaths?: unknown };
      if (Array.isArray(parsed?.uncoveredPaths) && parsed.uncoveredPaths.length > 0) update.run(row.id);
    } catch {
      // Malformed legacy evidence remains unknown and cannot authorize approval.
    }
  }
}

function migrateDurableReviewMutationProvenance(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists review_mutation_provenance (
      id text primary key not null,
      workspace_id text not null,
      work_session_id text not null default '',
      operation_id text not null,
      path text,
      state text not null check (state in ('pending', 'applied', 'unknown')),
      created_at text not null,
      resolved_at text
    );
    create index if not exists review_mutation_provenance_scope_idx
      on review_mutation_provenance(workspace_id, work_session_id, state, created_at);
  `);
}

function migrateReviewMutationReassessments(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists review_mutation_reassessments (
      id text primary key not null,
      workspace_id text not null,
      work_session_id text not null default '',
      operation_ids_json text not null,
      snapshot_kind text not null,
      snapshot_ref text not null,
      fresh_coverage_status text not null,
      reviewer_authority text not null,
      reviewer_principal_id text,
      reviewer_owner_context_id text,
      reason text not null,
      created_at text not null
    );
    create index if not exists review_mutation_reassessments_scope_idx
      on review_mutation_reassessments(workspace_id, work_session_id, created_at);
  `);
}
/**
 * Installation identity binding (migration 118): server-issued state-owner
 * stateId persisted on work sessions, review routes, and reviewer threads
 * at creation. NULL = legacy row created before binding existed (accepted
 * but flagged at claim time). A restored DB opened under a different
 * installation mismatches and claim/activation refuses.
 */
function migrateInstallationBinding(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "installation_id", "text");
  addColumnIfMissing(sqlite, "review_routes", "installation_id", "text");
  addColumnIfMissing(sqlite, "review_threads", "installation_id", "text");
}

/**
 * Durable initial-dispatch reservations: one logical dispatch intent
 * (owner + workspace + clientMutationId) binds to exactly one work
 * session. A lost initial response can then be recovered by the caller
 * retrying with the same clientMutationId — the retry adopts the
 * recorded session and its run instead of creating a second session
 * and dispatching again. The task fingerprint makes key reuse with
 * different content fail explicitly.
 */
function migrateInitialDispatchReservations(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists initial_dispatch_reservations (
      reservation_key text primary key not null,
      work_session_id text not null references work_sessions(id) on delete cascade,
      task_fingerprint text not null,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists initial_dispatch_reservations_session_idx
      on initial_dispatch_reservations(work_session_id);
  `);
}


function migrateApprovalCommandRedaction(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "command_digest", "text");
  const rows = sqlite.prepare("select id, command from approval_requests where kind = 'tool' and command_digest is null")
    .all() as Array<{ id: string; command: string }>;
  const update = sqlite.prepare("update approval_requests set command_digest = ?, command = ? where id = ?");
  for (const row of rows) {
    const telemetry = shellTelemetrySync(row.command ?? "");
    update.run(telemetry.commandHash, row.command ? telemetry.commandPreview : null, row.id);
  }
}

function migrateReviewRouteSkillProvenance(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_routes", "skill_id", "text");
  addColumnIfMissing(sqlite, "review_routes", "skill_version", "text");
  addColumnIfMissing(sqlite, "review_routes", "skill_config_sha256", "text");
}

function migrateReviewBrowserPartialObservations(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_turns", "last_progress_at", "text");
  sqlite.exec(`
    create table if not exists review_browser_partial_observations (
      attempt_id text not null references review_browser_turns(id) on delete cascade,
      seq integer not null,
      text_sha256 text not null,
      text_prefix text not null,
      captured_at text not null,
      provenance text not null,
      primary key (attempt_id, seq)
    );
    create index if not exists review_browser_partial_observations_attempt_idx
      on review_browser_partial_observations(attempt_id, seq);
  `);
}

function migrateReviewBrowserTerminalOutcome(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_turn_resolutions", "reason_code", "text");
}

function migrateAuthenticatedOutcomeObservationReceipts(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_outcome_observations", "review_epoch", "integer");
  addColumnIfMissing(sqlite, "mission_outcome_observations", "observer_principal_id", "text");
  addColumnIfMissing(sqlite, "mission_outcome_observations", "observation_source", "text not null default 'legacy_operator_reported'");
  addColumnIfMissing(sqlite, "mission_outcome_observations", "external_evidence_sha256", "text");
}

function migrateReviewBrowserAttemptRecoveryReceipts(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists review_browser_turn_resolutions (
      attempt_id text primary key not null references review_browser_turns(id) on delete cascade,
      review_thread_id text not null,
      route_epoch integer not null,
      reviewer_principal_id text not null,
      resolution text not null,
      evidence_sha256 text not null,
      created_at text not null
    );
    create index if not exists review_browser_turn_resolutions_thread_idx
      on review_browser_turn_resolutions(review_thread_id, created_at);
  `);
}

function migrateReviewBrowserGenerationObservations(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_turns", "generation_started_at", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "generation_started_observation_id", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "generation_finished_observation_id", "text");
}

function migrateBrowserReviewTransport(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_routes", "delivery_transport", "text not null default 'mcp_app'");
  addColumnIfMissing(sqlite, "review_routes", "browser_profile_id", "text");
  for (const [column, definition] of [
    ["reviewer_binding_id", "text"], ["browser_profile_id", "text"], ["browser_generation", "integer"],
    ["browser_target_id", "text"], ["browser_cdp_session_id", "text"], ["conversation_url", "text"],
    ["conversation_key", "text"], ["conversation_fingerprint", "text"], ["conversation_binding_revision", "integer"],
    ["conversation_binding_status", "text"], ["conversation_binding_assurance", "text"],
    ["resume_challenge_sha256", "text"], ["resume_challenge_expires_at", "text"],
    ["binding_generation", "integer not null default 0"],
  ] as const) {
    const columns = sqlite.prepare("pragma table_info(review_threads)").all() as Array<{ name: string }>;
    if (!columns.some((entry) => entry.name === column)) sqlite.exec(`alter table review_threads add column ${column} ${definition}`);
  }
  sqlite.exec(`
    create table if not exists review_browser_turns (
      id text primary key not null,
      review_message_id text not null references review_thread_messages(id) on delete cascade,
      review_thread_id text not null,
      route_epoch integer not null,
      profile_id text not null,
      conversation_fingerprint text not null,
      attempt_number integer not null,
      browser_generation integer,
      lease_owner text,
      lease_expires_at text,
      lease_token_sha256 text,
      state text not null,
      prompt_sha256 text not null,
      baseline_user_message_count integer,
      baseline_assistant_message_count integer,
      submitted_at text,
      generation_finished_at text,
      feedback_committed_at text,
      error_code text,
      created_at text not null,
      unique(review_message_id, attempt_number)
    );
    create index if not exists review_browser_turns_state_lease_idx
      on review_browser_turns(state, lease_expires_at);
    create unique index if not exists review_browser_turns_message_active_unique
      on review_browser_turns(review_message_id)
      where state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain');
    create unique index if not exists review_browser_turns_thread_active_unique
      on review_browser_turns(review_thread_id)
      where state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain');
    create table if not exists review_browser_profiles (
      id text primary key not null,
      owner_principal_id text not null,
      browser_engine text not null default 'chromium',
      mode text not null default 'headed',
      status text not null default 'stopped',
      generation integer not null default 0,
      last_verified_at text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists review_browser_profiles_owner_idx
      on review_browser_profiles(owner_principal_id, status);
  `);
}

function migrateReviewHandoffClaimLeases(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_handoffs", "claim_expires_at", "text");
  sqlite.exec(`
    update review_handoffs
       set claim_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', claimed_at, '+15 minutes')
     where status = 'claimed' and claimed_at is not null and claim_expires_at is null;
    update review_handoffs
       set claim_expires_at = '1970-01-01T00:00:00.000Z'
     where status = 'claimed' and claimed_at is null and claim_expires_at is null;
  `);
}

function migratePersistentReviewThreads(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_routes", "admitted_review_rounds", "integer not null default 0");
  sqlite.exec(`
    update review_routes
       set admitted_review_rounds = max(admitted_review_rounds, completed_review_rounds),
           completed_review_rounds = (
             select count(*) from review_handoffs h
              where h.route_id = review_routes.id and h.status = 'feedback_committed'
           );
  `);
  sqlite.exec(`
    create table if not exists review_threads (
      id text primary key not null,
      route_id text not null references review_routes(id) on delete cascade,
      route_epoch integer not null,
      work_session_id text not null references work_sessions(id) on delete cascade,
      owner_principal_id text not null,
      reviewer_principal_id text,
      reviewer_context_id text,
      host_kind text not null default 'kontrol_ui',
      host_conversation_id text,
      host_binding_verified integer not null default 0,
      status text not null default 'pending_activation',
      max_rounds integer not null,
      revision integer not null default 1,
      created_at text not null,
      activated_at text,
      closed_at text
    );
    create unique index if not exists review_threads_route_epoch_unique
      on review_threads(route_id, route_epoch);
    create index if not exists review_threads_session_status_idx
      on review_threads(work_session_id, status);
    create table if not exists review_thread_activations (
      id text primary key not null,
      thread_id text not null references review_threads(id) on delete cascade,
      route_id text not null,
      route_epoch integer not null,
      principal_id text not null,
      activation_secret_sha256 text not null unique,
      created_at text not null,
      expires_at text not null,
      consumed_at text,
      revoked_at text
    );
    create index if not exists review_thread_activations_thread_expiry_idx
      on review_thread_activations(thread_id, expires_at);
    create table if not exists review_thread_messages (
      id text primary key not null,
      thread_id text not null references review_threads(id) on delete cascade,
      route_epoch integer not null,
      work_session_id text not null,
      handoff_id text not null,
      submission_id text not null,
      review_epoch integer not null,
      round_number integer not null,
      kind text not null,
      payload_json text not null,
      payload_sha256 text not null,
      status text not null default 'awaiting_activation',
      revision integer not null default 1,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists review_thread_messages_submission_unique
      on review_thread_messages(thread_id, submission_id, review_epoch);
    create index if not exists review_thread_messages_delivery_idx
      on review_thread_messages(thread_id, status, created_at);
  `);
}

function migrateScheduledStateTimesAndVerificationSingleFlight(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_jobs", "terminal_at", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "blocked_at", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "operator_intervention_at", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "last_state_changed_at", "text");
  sqlite.exec(`
    with ranked as (
      select id,
             row_number() over (
               partition by job_id, work_session_id, submission_id, review_epoch,
                            snapshot_kind, snapshot_ref, command_fingerprint, policy_fingerprint
               order by created_at, id
             ) as position
        from scheduled_job_verifications
       where status = 'running'
    )
    update scheduled_job_verifications
       set status = 'failed',
           failure_reason = 'Superseded while installing the single-flight verification policy.',
           finished_at = coalesce(finished_at, created_at)
     where id in (select id from ranked where position > 1);

    create unique index if not exists scheduled_job_verifications_active_identity_unique
      on scheduled_job_verifications(
        job_id, work_session_id, submission_id, review_epoch,
        snapshot_kind, snapshot_ref, command_fingerprint, policy_fingerprint
      ) where status = 'running';
  `);
}

function migrateScheduledJobResultOwnership(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_jobs", "dispatch_retry_count", "integer not null default 0");
  addColumnIfMissing(sqlite, "scheduled_jobs", "dispatch_next_eligible_at", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "dispatch_last_attempted_agent", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "dispatch_blocker_kind", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "worker_execution_outcome", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "worker_execution_at", "text");
  sqlite.exec(`
    create table if not exists scheduled_job_verifications (
      id text primary key,
      job_id text not null references scheduled_jobs(id) on delete cascade,
      request_key text not null,
      request_fingerprint text not null,
      client_mutation_id text,
      execution_identity text not null unique,
      work_session_id text not null,
      submission_id text not null,
      review_epoch integer not null,
      snapshot_kind text not null,
      snapshot_ref text not null,
      command_fingerprint text not null,
      policy_fingerprint text not null,
      status text not null default 'running',
      deadline_at text not null,
      report_sha256 text,
      report_text text,
      failure_reason text,
      created_at text not null,
      started_at text not null,
      finished_at text
    );
    create unique index if not exists scheduled_job_verifications_request_unique
      on scheduled_job_verifications(job_id, request_key);
    create index if not exists scheduled_job_verifications_current_idx
      on scheduled_job_verifications(job_id, submission_id, review_epoch, created_at);
    create index if not exists scheduled_job_verifications_status_deadline_idx
      on scheduled_job_verifications(status, deadline_at, id);
    create index if not exists scheduled_job_verifications_hash_idx
      on scheduled_job_verifications(job_id, report_sha256);

    create table if not exists scheduled_job_report_finalizations (
      id text primary key,
      job_id text not null references scheduled_jobs(id) on delete cascade,
      run_id text not null,
      attempt_number integer not null,
      event_id text not null,
      status text not null default 'pending',
      report_text text,
      report_sha256 text,
      last_error text,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists scheduled_job_report_finalizations_attempt_unique
      on scheduled_job_report_finalizations(job_id, run_id, attempt_number);
    create index if not exists scheduled_job_report_finalizations_pending_idx
      on scheduled_job_report_finalizations(status, updated_at, id);
  `);
}

function migrateAcpRunScheduledExecutionMode(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "acp_runs", "scheduled_execution_mode", "text");
  sqlite.exec(`
    update acp_runs
       set scheduled_execution_mode = 'read_only_audit'
     where scheduled_execution_mode is null
       and exists (
         select 1 from scheduled_jobs job
          where job.work_session_id = acp_runs.work_session_id
            and job.execution_mode = 'read_only_audit'
       )
  `);
}

function migrateScheduledJobAcpAttemptIdentity(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "acp_dispatch_id", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "acp_attempt_number", "integer");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "acp_remote_run_id", "text");
  sqlite.exec(`
    update scheduled_job_attempts
       set acp_dispatch_id = coalesce(acp_dispatch_id, dispatch_id)
     where acp_run_id is not null;
  `);
}

function migrateScheduledJobImmutableReports(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists scheduled_job_reports (
      id text primary key,
      job_id text not null references scheduled_jobs(id) on delete cascade,
      run_id text not null,
      report_sha256 text not null,
      report_text text not null,
      created_at text not null
    );
    create unique index if not exists scheduled_job_reports_job_run_unique
      on scheduled_job_reports(job_id, run_id);
    create index if not exists scheduled_job_reports_hash_idx
      on scheduled_job_reports(job_id, report_sha256);
  `);
}

function migrateScheduledJobExecutionAccounting(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "execution_started_at", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "execution_active_since", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "active_runtime_ms", "integer not null default 0");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "execution_stopped_at", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "execution_receipt_json", "text");
  // Existing accepted workers predate authenticated start-event accounting.
  // Preserve their conservative dispatch-based deadline while all new attempts
  // start their execution clock only when the ACP start event is observed.
  sqlite.exec(`
    update scheduled_job_attempts
       set execution_started_at = coalesce(execution_started_at, started_at),
           execution_active_since = coalesce(execution_active_since, started_at)
     where completed_at is null
       and transport_status = 'accepted'
       and exists (
         select 1 from scheduled_jobs job
          where job.active_dispatch_attempt_id = scheduled_job_attempts.id
            and job.status = 'running'
       )
  `);
}

// v64: verification attempts need durable monotonic ordering because ISO
// timestamps can collide. Backfill attempts within each evidence scope from
// chronological order; newer records then receive an explicit attempt number
// assigned by the ledger before insertion.
// v64: outcome evidence strength is part of the durable contract so a mission
// cannot silently lower its required independent evidence level after creation.
function migrateMissionEvidenceAttemptOrdering(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_contracts", "outcome_evidence", "text");
  addColumnIfMissing(sqlite, "mission_evidence", "attempt", "integer");
  sqlite.exec(`
    with scoped as (
      select rowid, row_number() over (
        partition by mission_id, coalesce(criterion_id, finding_id, '(mission)')
        order by created_at, rowid
      ) as attempt
      from mission_evidence
      where attempt is null
    )
    update mission_evidence
       set attempt = (select attempt from scoped where scoped.rowid = mission_evidence.rowid)
     where attempt is null;
  `);
  sqlite.exec("create index if not exists mission_evidence_attempt_idx on mission_evidence(mission_id, criterion_id, finding_id, attempt)");
}

// v65: replace per-criterion/finding attempt scopes with one mission-wide
// monotonic sequence. Dual-associated evidence allocated through a different
// scope key must not outrank a later observation. Backfill uses durable
// insertion order (rowid), then enforces uniqueness for non-null attempts.
function migrateMissionEvidenceMissionWideAttemptOrdering(sqlite: Database.Database): void {
  // Re-backfill every mission from rowid order because the v64 scoped
  // backfill may have already assigned per-scope attempts that are not
  // globally unique, and "attempt is null" filtering would skip them.
  sqlite.exec(`
    with mission_wide as (
      select rowid, row_number() over (
        partition by mission_id
        order by created_at, rowid
      ) as attempt
      from mission_evidence
    )
    update mission_evidence
       set attempt = (select attempt from mission_wide where mission_wide.rowid = mission_evidence.rowid);
  `);
  // A unique index independently detects duplicate attempt assignment even
  // if a nontransactional writer races the select-then-insert sequence.
  sqlite.exec("create unique index if not exists mission_evidence_attempt_unique_idx on mission_evidence(mission_id, attempt) where attempt is not null");
}

// v69: submission-scoped review handoffs and explicit routing modes. Legacy
// sessions default to isolated/manual review; no background ChatGPT injection.
function migrateReviewHandoffRouting(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists review_routes (
      id text primary key,
      work_session_id text not null references work_sessions(id) on delete cascade,
      owner_principal_id text not null,
      owner_context_id text not null,
      mode text not null default 'isolated_review',
      delivery_policy text not null default 'explicit_user_action',
      pinned_conversation_id text,
      max_review_rounds integer not null default 3,
      completed_review_rounds integer not null default 0,
      status text not null default 'disabled',
      route_epoch integer not null default 1,
      revision integer not null default 1,
      warning_acknowledged_at text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists review_routes_work_session_idx
      on review_routes(work_session_id, status);
    create unique index if not exists review_routes_work_session_unique
      on review_routes(work_session_id);
    create table if not exists review_handoffs (
      id text primary key,
      route_id text not null references review_routes(id) on delete cascade,
      work_session_id text not null references work_sessions(id) on delete cascade,
      submission_id text not null,
      review_epoch integer not null,
      snapshot_kind text not null,
      snapshot_ref text not null,
      diff_sha256 text not null,
      route_epoch integer not null,
      round_number integer not null,
      destination_conversation_id text,
      claimed_by_principal_id text,
      claimed_by_owner_context_id text,
      status text not null default 'queued',
      revision integer not null default 1,
      created_at text not null,
      claimed_at text,
      completed_at text
    );
    create index if not exists review_handoffs_session_submission_idx
      on review_handoffs(work_session_id, submission_id);
    create index if not exists review_handoffs_status_idx
      on review_handoffs(status, created_at);
    create unique index if not exists review_handoffs_submission_active_unique
      on review_handoffs(submission_id, review_epoch);
  `);
}

// v68: immutable reviewer replies and durable cold-start waiting intent. Legacy
// resolved messages are deliberately not treated as verified deliveries.
function migrateAgentReplyDelivery(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists agent_message_replies (
      id text primary key,
      message_id text not null references agent_messages(id) on delete cascade,
      work_session_id text not null references work_sessions(id) on delete cascade,
      reply_revision integer not null default 1,
      body text not null,
      body_sha256 text not null,
      reviewer_principal_id text not null,
      status text not null default 'pending_delivery',
      created_at text not null,
      acknowledged_at text,
      acknowledged_run_id text,
      acknowledged_attempt integer,
      acknowledged_actor_id text
    );
    create unique index if not exists agent_message_replies_message_revision_unique
      on agent_message_replies(message_id, reply_revision);
    create index if not exists agent_message_replies_session_idx
      on agent_message_replies(work_session_id, status);
    create table if not exists agent_reply_waits (
      id text primary key,
      message_id text not null references agent_messages(id) on delete cascade,
      work_session_id text not null references work_sessions(id) on delete cascade,
      run_id text,
      worker_attempt integer not null default 1,
      expects_reply integer not null default 1,
      resume_on_reply integer not null default 0,
      active integer not null default 1,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists agent_reply_waits_message_active_idx
      on agent_reply_waits(message_id, active);
    create index if not exists agent_reply_waits_session_idx
      on agent_reply_waits(work_session_id, active);
  `);
}

// v67: durable one-shot scheduled jobs. Each committed job has an atomic
// outbox wakeup, an immutable instruction/policy record, and attempts bounded
// by a CAS revision state machine.
function migrateScheduledJobLifecycle(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists scheduled_jobs (
      id text primary key,
      principal_id text not null,
      owner_context_id text not null,
      project_id text not null,
      workspace_root text not null,
      run_at text not null,
      instruction_json text not null,
      execution_mode text not null default 'read_only_audit',
      policy_snapshot_json text not null,
      agent_name text,
      status text not null default 'pending',
      revision integer not null default 1,
      work_session_id text,
      max_runtime_ms integer not null,
      client_mutation_id text,
      request_fingerprint text not null default '{}',
      last_error text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists scheduled_jobs_status_due_idx
      on scheduled_jobs(status, run_at);
    create index if not exists scheduled_jobs_owner_idx
      on scheduled_jobs(owner_context_id, run_at);
    create unique index if not exists scheduled_jobs_principal_mutation_unique
      on scheduled_jobs(principal_id, client_mutation_id)
      where client_mutation_id is not null;
    create table if not exists scheduled_job_attempts (
      id text primary key,
      job_id text not null references scheduled_jobs(id) on delete cascade,
      dispatch_id text not null,
      started_at text not null,
      completed_at text,
      agent_name text,
      acp_run_id text,
      outcome text
    );
    create index if not exists scheduled_job_attempts_job_idx
      on scheduled_job_attempts(job_id, started_at);
  `);
}

// v66: independent outcome observations. A mission that demands
// outcome_verified or operationally_stable evidence cannot be satisfied by a
// passing integration report alone; it needs an explicit external-observer
// receipt bound to the exact submitted snapshot.
function migrateMissionOutcomeObservations(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists mission_outcome_observations (
      id text primary key,
      mission_id text not null references mission_contracts(id) on delete cascade,
      submission_id text not null,
      snapshot_kind text not null,
      snapshot_ref text not null,
      observer_identity text not null,
      expected_behavior text not null,
      actual_behavior text not null,
      status text not null,
      observed_at text not null,
      observation_sha256 text not null
    );
  `);
  sqlite.exec("create index if not exists mission_outcome_observations_current_idx on mission_outcome_observations(mission_id, submission_id, snapshot_ref, observed_at)");
  addColumnIfMissing(sqlite, "mission_contracts", "outcome_expected_behavior", "text");
}

function migrateCanonicalSnapshotReportIdentity(sqlite: Database.Database): void {
  const pairs: Array<[table: string, kind: string, ref: string, legacy: string]> = [
    ["work_session_submissions", "snapshot_kind", "snapshot_ref", "snapshot_commit"],
    ["mission_evidence", "snapshot_kind", "snapshot_ref", "snapshot_commit"],
    ["mission_completion_reports", "snapshot_kind", "snapshot_ref", "snapshot_commit"],
    ["mission_contracts", "baseline_kind", "baseline_ref", "baseline_commit"],
    ["supervisor_runs", "last_snapshot_kind", "last_snapshot_ref", "last_snapshot_commit"],
  ];
  for (const [table, kind, ref, legacy] of pairs) {
    sqlite.exec(`
      update ${table}
         set ${ref} = coalesce(nullif(trim(${ref}), ''), nullif(trim(${legacy}), '')),
             ${kind} = coalesce(nullif(trim(${kind}), ''), case
               when coalesce(nullif(trim(${ref}), ''), nullif(trim(${legacy}), '')) like 'fs:%' then 'filesystem'
               else 'git'
             end)
       where nullif(trim(${legacy}), '') is not null
         and (nullif(trim(${ref}), '') is null or nullif(trim(${kind}), '') is null)
    `);
  }
  sqlite.exec(`
    create index if not exists mission_completion_reports_identity_idx
      on mission_completion_reports(mission_id, submission_id, snapshot_kind, snapshot_ref, created_at desc)
  `);
}

function migrateMissionOutcomeAuthority(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_contracts", "contract_fingerprint", "text");
  addColumnIfMissing(sqlite, "mission_acceptance_criteria", "runtime_probe_json", "text");
  addColumnIfMissing(sqlite, "mission_review_findings", "resolution_evidence_json", "text not null default '[]'");
  addColumnIfMissing(sqlite, "mission_evidence", "finding_id", "text");
  sqlite.exec("create index if not exists mission_evidence_finding_idx on mission_evidence(finding_id, created_at)");
  sqlite.exec("update mission_acceptance_criteria set verification_type = 'test' where verification_type = 'manual_review' and verification_command is not null");
}

function migrateApprovalDirectOperationHash(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "operation_hash", "text");
  sqlite.exec("create index if not exists approval_requests_direct_operation_idx on approval_requests(principal_id, workspace_session_id, owner_context_id, operation_hash, status, consumed_at)");
}

function migrateDurableTelemetryIngress(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists telemetry_ingress (
      sequence integer primary key autoincrement,
      event_id text not null unique,
      session_id text not null,
      workspace_session_id text,
      type text not null,
      payload_json text,
      payload_sha256 text not null,
      publish integer not null default 1,
      status text not null default 'pending',
      event_log_id text,
      received_at text not null,
      committed_at text
    );
    create index if not exists telemetry_ingress_pending_idx on telemetry_ingress(status, sequence);
    create index if not exists telemetry_ingress_session_idx on telemetry_ingress(session_id, status, sequence);
    create index if not exists telemetry_ingress_event_log_idx on telemetry_ingress(event_log_id);
  `);
}

function migrateManagedWorktreeRetirement(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "workspace_sessions", "retired_at", "text");
  sqlite.exec(`
    create index if not exists workspace_managed_lifecycle_idx
      on workspace_sessions(mode, managed, status, retired_at);
    create index if not exists workspace_managed_lifecycle_created_idx
      on workspace_sessions(mode, managed, status, created_at, id);
  `);
}

function migrateTelemetryIngressRetentionIndex(sqlite: Database.Database): void {
  sqlite.exec("create index if not exists telemetry_ingress_retention_idx on telemetry_ingress(status, committed_at, sequence)");
}

// P1 (audit): checkpoint coverage blind spots. A structured mutation into a
// location the review checkpoint cannot represent (excluded/generated trees,
// git-ignored material) must travel with the submission so the reviewer sees
// exactly which paths are outside checkpoint coverage and an ordinary
// approval is refused until they explicitly accept that condition.
function migrateSubmissionCheckpointCoverage(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_session_submissions", "coverage_json", "text");
}

function migrateClientMutationReceipts(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists client_mutation_receipts (
      principal_id text not null,
      operation text not null,
      client_mutation_id text not null,
      request_hash text not null,
      status text not null default 'pending',
      result_json text,
      created_at text not null,
      updated_at text not null,
      primary key (principal_id, operation, client_mutation_id)
    );
    create index if not exists client_mutation_receipts_updated_idx
      on client_mutation_receipts(updated_at);
  `);
}

function migrateBackendNeutralSnapshotIdentities(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_session_submissions", "snapshot_kind", "text");
  addColumnIfMissing(sqlite, "work_session_submissions", "snapshot_ref", "text");
  addColumnIfMissing(sqlite, "mission_contracts", "baseline_kind", "text");
  addColumnIfMissing(sqlite, "mission_contracts", "baseline_ref", "text");
  addColumnIfMissing(sqlite, "mission_evidence", "snapshot_kind", "text");
  addColumnIfMissing(sqlite, "mission_evidence", "snapshot_ref", "text");
  addColumnIfMissing(sqlite, "mission_completion_reports", "snapshot_kind", "text");
  addColumnIfMissing(sqlite, "mission_completion_reports", "snapshot_ref", "text");
  addColumnIfMissing(sqlite, "supervisor_runs", "last_snapshot_kind", "text");
  addColumnIfMissing(sqlite, "supervisor_runs", "last_snapshot_ref", "text");
}

function migrateSubmissionFileMetadata(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_session_submissions", "files_json", "text");
}

function migratePolicyApprovalWaiterIdentity(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "approval_key", "text");
  addColumnIfMissing(sqlite, "approval_requests", "mcp_session_id", "text");
  addColumnIfMissing(sqlite, "approval_requests", "mcp_request_id", "text");
  addColumnIfMissing(sqlite, "approval_requests", "waiter_key", "text");
  sqlite.exec("create index if not exists approval_requests_waiter_key_idx on approval_requests(waiter_key, status)");
}

/**
 * P0.3/P0.4: durable approval rows now also store the live waiter id so a
 * reconnecting MCP request can reattach to the same card and resume under
 * the eventual reviewer decision. The card itself lives longer than the
 * caller; the live waiter id marks whether ANY caller is currently attached.
 */
function migratePolicyApprovalLiveWaiter(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "live_waiter_id", "text");
}

function migratePolicyApprovalOperationLifecycle(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "origin", "text");
  addColumnIfMissing(sqlite, "approval_requests", "conversation_id", "text");
  addColumnIfMissing(sqlite, "approval_requests", "orphaned_at", "text");
  addColumnIfMissing(sqlite, "approval_requests", "reattach_deadline", "text");
  sqlite.exec("create index if not exists approval_requests_reattach_idx on approval_requests(status, reattach_deadline)");
}

function migratePolicyApprovalOnceConsumption(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "consumed_at", "text");
  sqlite.exec("create index if not exists approval_requests_waiter_consumed_idx on approval_requests(waiter_key, status, consumed_at)");
}

/** Legacy direct approvals were created before the bounded reconnect window
 * existed. Derive conservative deadlines from their original creation time so
 * startup reconciliation can cancel old zombie cards immediately. */
function migratePolicyApprovalDirectReconnectDeadline(sqlite: Database.Database): void {
  const rows = sqlite.prepare(`
    select id, created_at
      from approval_requests
     where status = 'pending'
       and kind = 'tool'
       and work_session_id is null
       and (origin is null or origin = 'direct_mcp')
       and reattach_deadline is null
  `).all() as Array<{ id: string; created_at: string }>;
  const update = sqlite.prepare(`
    update approval_requests
       set origin = coalesce(origin, 'direct_mcp'),
           orphaned_at = coalesce(orphaned_at, ?),
           reattach_deadline = ?
     where id = ?
  `);
  for (const row of rows) {
    const createdAtMs = Date.parse(row.created_at);
    const base = Number.isFinite(createdAtMs) ? createdAtMs : Date.now();
    const orphanedAt = Number.isFinite(createdAtMs) ? new Date(createdAtMs).toISOString() : new Date().toISOString();
    update.run(orphanedAt, new Date(base + DEFAULT_DIRECT_APPROVAL_REATTACH_GRACE_MS).toISOString(), row.id);
  }
}

function migrateRuntimeQualificationReceipts(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists runtime_qualification_receipts (
      id text primary key,
      kind text not null,
      build_id text not null,
      server_version text not null,
      tool_surface_version text not null,
      subject_fingerprint text not null,
      workspace_session_id text,
      work_session_id text,
      browser_profile_id text,
      browser_auth_revision text,
      webui_project_binding_id text,
      webui_project_binding_revision text,
      route_id text,
      route_epoch integer,
      agent_id text,
      agent_name text,
      agent_generation text,
      provider text,
      model text,
      provider_config_sha256 text,
      evidence_json text not null,
      evidence_sha256 text not null,
      status text not null check (status in ('passed', 'failed')),
      created_at text not null,
      expires_at text
    );
    create index if not exists runtime_qualification_receipts_current_idx
      on runtime_qualification_receipts(kind, build_id, subject_fingerprint, status, created_at);
    create index if not exists runtime_qualification_receipts_work_session_idx
      on runtime_qualification_receipts(work_session_id);
  `);
}

function migrateAgentRuntimeMetadata(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "agent_registry", "runtime_metadata_json", "text");
  addColumnIfMissing(sqlite, "agent_registry", "runtime_metadata_sha256", "text");
}

function migrateExecutionIdentityAndSubmissionProducer(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "acp_run_dispatch_attempts", "execution_identity_json", "text");
  addColumnIfMissing(sqlite, "acp_run_dispatch_attempts", "execution_identity_sha256", "text");
  addColumnIfMissing(sqlite, "work_session_submissions", "producer_run_id", "text");
  addColumnIfMissing(sqlite, "work_session_submissions", "producer_attempt_number", "integer");
  addColumnIfMissing(sqlite, "work_session_submissions", "producer_dispatch_idempotency_key", "text");
  addColumnIfMissing(sqlite, "work_session_submissions", "producer_agent_id", "text");
  addColumnIfMissing(sqlite, "work_session_submissions", "producer_execution_identity_sha256", "text");
}

function migrateExecutionIdentitySource(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "acp_run_dispatch_attempts", "execution_identity_source", "text");
}

function migrateQualificationReceiptAssuranceClass(sqlite: Database.Database): void {
  // Fail closed: any preexisting pre-v135 receipt is backfilled as legacy_import
  // contract version 1 so historical evidence can never self-promote into v2.
  addColumnIfMissing(sqlite, "runtime_qualification_receipts", "assurance_class", "text not null default 'legacy_import'");
  addColumnIfMissing(sqlite, "runtime_qualification_receipts", "contract_version", "integer not null default 1");
}

function migrateCorrectiveQualificationReceiptAssurance(sqlite: Database.Database): void {
  // Corrective migration for dev DBs that already applied the earlier v135
  // default before it was made fail-closed: demote any receipt created prior
  // to migration 135's application timestamp back to legacy_import / v1.
  const mig135 = sqlite.prepare("select applied_at from kontrol_schema_migrations where version = 135 limit 1").get() as { applied_at?: string } | undefined;
  if (mig135?.applied_at) {
    sqlite.prepare(
      "update runtime_qualification_receipts set assurance_class = 'legacy_import', contract_version = 1 where created_at < ? and assurance_class = 'live_server_issued'",
    ).run(mig135.applied_at);
  }
}

/** Ordered migration chain (exported for migration fixture tests). */
export const migrationChain = migrations;

/** Canonical current schema version — readiness requires exact equality. */
export const LATEST_SCHEMA_VERSION = migrations[migrations.length - 1]!.version;

export interface DatabaseSchemaContract {
  ok: boolean;
  appliedVersion: number;
  expectedVersion: number;
  deployedBuildId?: string;
  expectedTableCount: number;
  missing: Array<{ table: string; columns?: string[] }>;
}

/**
 * Compare every exported Drizzle table and column with the live SQLite schema.
 * Migration history alone is not proof that historical migration source still
 * matches what an existing database actually received.
 */
export function inspectDatabaseSchemaContract(
  sqlite: Database.Database,
  options: { deployedBuildId?: string } = {},
): DatabaseSchemaContract {
  let appliedVersion = 0;
  try {
    const row = sqlite.prepare("select max(version) as version from kontrol_schema_migrations").get() as { version?: number } | undefined;
    appliedVersion = Number(row?.version ?? 0);
  } catch {
    appliedVersion = 0;
  }

  const missing: DatabaseSchemaContract["missing"] = [];
  const columnsSymbol = Symbol.for("drizzle:Columns");
  const tables = Object.values(drizzleSchema).filter((value) => isTable(value));
  for (const table of tables) {
    const tableName = getTableName(table);
    const expectedColumns = Object.values(
      (table as unknown as Record<symbol, Record<string, { name: string }>>)[columnsSymbol] ?? {},
    ).map((column) => column.name);
    const quotedName = tableName.replaceAll('"', '""');
    const deployedColumns = new Set(
      (sqlite.prepare(`pragma table_info("${quotedName}")`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (deployedColumns.size === 0) {
      missing.push({ table: tableName, columns: expectedColumns });
      continue;
    }
    const missingColumns = expectedColumns.filter((column) => !deployedColumns.has(column));
    if (missingColumns.length) missing.push({ table: tableName, columns: missingColumns });
  }

  return {
    ok: appliedVersion === LATEST_SCHEMA_VERSION && missing.length === 0,
    appliedVersion,
    expectedVersion: LATEST_SCHEMA_VERSION,
    ...(options.deployedBuildId ? { deployedBuildId: options.deployedBuildId } : {}),
    expectedTableCount: tables.length,
    missing,
  };
}

export function assertDatabaseSchemaContract(
  sqlite: Database.Database,
  options: { deployedBuildId?: string } = {},
): DatabaseSchemaContract {
  const contract = inspectDatabaseSchemaContract(sqlite, options);
  if (!contract.ok) {
    throw new Error(`Database schema contract failed: ${JSON.stringify(contract)}`);
  }
  return contract;
}

function migrateAgentPerAgentCredential(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "agent_registry", "agent_credential_hash", "text");
}

function migrateSupervisorProgressPolicy(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "supervisor_runs", "max_stagnant_cycles", "integer not null default 2");
  addColumnIfMissing(sqlite, "supervisor_runs", "repeated_failure_fingerprint_limit", "integer not null default 3");
  addColumnIfMissing(sqlite, "supervisor_runs", "stagnant_cycle_count", "integer not null default 0");
  addColumnIfMissing(sqlite, "supervisor_runs", "progress_json", "text");
  addColumnIfMissing(sqlite, "supervisor_runs", "stall_reason", "text");
  sqlite.exec(`
    create table if not exists supervisor_progress_snapshots (
      id text primary key,
      supervisor_run_id text not null,
      work_session_id text not null,
      cycle_number integer not null,
      snapshot_json text not null,
      delta_json text not null,
      created_at text not null,
      foreign key (supervisor_run_id) references supervisor_runs(id) on delete cascade
    );
    create index if not exists supervisor_progress_run_idx
      on supervisor_progress_snapshots(supervisor_run_id, cycle_number);
  `);
}

function migrateMissionVerificationScheduling(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_acceptance_criteria", "verification_group", "text");
  addColumnIfMissing(sqlite, "mission_acceptance_criteria", "verification_scope", "text not null default 'full'");
  addColumnIfMissing(sqlite, "mission_acceptance_criteria", "final_only", "integer not null default 0");
  addColumnIfMissing(sqlite, "mission_acceptance_criteria", "mutates_workspace", "integer not null default 0");
  addColumnIfMissing(sqlite, "mission_acceptance_criteria", "command_version", "text");
}

function migrateSemanticFindingDeduplication(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_review_findings", "disposition", "text not null default 'blocking'");
  addColumnIfMissing(sqlite, "mission_review_findings", "fingerprint", "text");
  sqlite.exec("create index if not exists mission_findings_fingerprint_idx on mission_review_findings(mission_id, fingerprint, status)");
}

function migrateMissionReviewCoverageUncertainty(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_contracts", "review_coverage_json", "text not null default '[]'");
  addColumnIfMissing(sqlite, "mission_completion_reports", "review_coverage_json", "text not null default '[]'");
  addColumnIfMissing(sqlite, "mission_completion_reports", "uncertainty_json", "text not null default '[]'");
}

function migrateAcpRunAgentBinding(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "acp_runs", "agent_id", "text");
}

function migrateAgentRegistryUniqueness(sqlite: Database.Database): void {
  // Keep the newest registration for each logical name before enforcing the
  // invariant. Re-home historical run references first: deleting a duplicate
  // registry row without doing this leaves old acp_runs.agent_id values
  // pointing at an identity that no longer exists.
  sqlite.exec(`
    create table if not exists agent_registry_identity_aliases (
      legacy_agent_id text primary key,
      canonical_agent_id text not null,
      original_name text not null,
      migrated_at text not null
    );
  `);

  const duplicates = sqlite.prepare(`
    select id, name from (
      select id, name, row_number() over (
        partition by name order by last_heartbeat desc, created_at desc, id desc
      ) as rn
      from agent_registry
    ) where rn > 1
  `).all() as Array<{ id: string; name: string }>;
  const canonicalForName = sqlite.prepare(`
    select id from agent_registry
     where name = ?
     order by last_heartbeat desc, created_at desc, id desc
     limit 1
  `);
  const alias = sqlite.prepare(`
    insert or ignore into agent_registry_identity_aliases
      (legacy_agent_id, canonical_agent_id, original_name, migrated_at)
    values (?, ?, ?, ?)
  `);
  const rehomeRuns = sqlite.prepare("update acp_runs set agent_id = ? where agent_id = ?");
  const removeDuplicate = sqlite.prepare("delete from agent_registry where id = ?");
  for (const duplicate of duplicates) {
    const canonical = canonicalForName.get(duplicate.name) as { id?: string } | undefined;
    if (!canonical?.id || canonical.id === duplicate.id) continue;
    alias.run(duplicate.id, canonical.id, duplicate.name, new Date().toISOString());
    rehomeRuns.run(canonical.id, duplicate.id);
    removeDuplicate.run(duplicate.id);
  }
  sqlite.exec("create unique index if not exists agent_registry_name_unique on agent_registry(name);");
}

function migrateWebhookQueueClaims(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "agent_webhook_queue", "claimed_by", "text");
  addColumnIfMissing(sqlite, "agent_webhook_queue", "claim_expires_at", "text");
  sqlite.exec("create index if not exists webhook_queue_claim_idx on agent_webhook_queue(status, claim_expires_at)");
}

function migrateApprovalPrincipalAndExpiryIndex(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "principal_id", "text");
  sqlite.exec("create index if not exists approval_requests_status_expiry_idx on approval_requests(status, expires_at)");
}

function migrateFeedbackSessionCreatedIndex(sqlite: Database.Database): void {
  sqlite.exec("create index if not exists work_session_feedback_session_created_idx on work_session_feedback(work_session_id, created_at)");
}

function migrateMissionEvidenceActorPrincipal(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_evidence", "actor_principal", "text");
}

function migrateEventWorkspaceCorrelation(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "event_log", "workspace_session_id", "text");
  sqlite.exec("create index if not exists event_log_workspace_seq_idx on event_log(workspace_session_id, seq)");
  sqlite.exec(`
    update event_log
       set workspace_session_id = coalesce(
         (select ws.workspace_session_id from work_sessions ws where ws.id = event_log.session_id),
         (select wss.id from workspace_sessions wss where wss.id = event_log.session_id)
       )
     where workspace_session_id is null;
  `);
}

function migrateSupervisorRuns(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists supervisor_runs (
      id text primary key,
      mission_id text not null unique,
      work_session_id text not null unique,
      workspace_session_id text not null,
      status text not null default 'created',
      revision integer not null default 1,
      cycle_number integer not null default 0,
      max_cycles integer not null default 10,
      owner_instance_id text,
      lease_expires_at text,
      heartbeat_at text,
      last_processed_event_seq integer not null default 0,
      last_submission_id text,
      last_snapshot_commit text,
      next_action_at text,
      failure_count integer not null default 0,
      last_error text,
      autonomy_mode text not null default 'manual',
      approval_mode text not null default 'human_required',
      created_at text not null,
      updated_at text not null,
      foreign key (mission_id) references mission_contracts(id) on delete cascade,
      foreign key (work_session_id) references work_sessions(id) on delete cascade,
      foreign key (workspace_session_id) references workspace_sessions(id) on delete cascade
    );
    create index if not exists supervisor_runs_status_next_idx on supervisor_runs(status, next_action_at);
    create index if not exists supervisor_runs_lease_idx on supervisor_runs(lease_expires_at);
  `);
}

function migrateSupervisorLeaseFencing(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(supervisor_runs)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "lease_nonce")) {
    sqlite.exec("alter table supervisor_runs add column lease_nonce text");
  }
  sqlite.exec("create index if not exists supervisor_runs_lease_nonce_idx on supervisor_runs(owner_instance_id, lease_nonce)");
}

// A workspace session is an opening/worktree instance, not the durable
// project identity. Backfill one project row for every canonical checkout
// root and attach historical workspace/work-session rows without deleting or
// merging their instance identities.
function migrateWorkspaceProjectIdentity(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_projects (
      id text primary key,
      canonical_root text not null unique,
      created_at text not null,
      last_used_at text not null
    );
    create index if not exists workspace_projects_last_used_idx
      on workspace_projects(last_used_at desc);
  `);
  addColumnIfMissing(sqlite, "workspace_sessions", "project_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "project_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "runtime_state", "text not null default 'pending'");
  addColumnIfMissing(sqlite, "work_sessions", "runtime_classified_at", "text");

  const rows = sqlite.prepare("select id, root, mode, source_root, created_at, last_used_at from workspace_sessions").all() as Array<{
    id: string;
    root: string;
    mode: string;
    source_root?: string | null;
    created_at: string;
    last_used_at: string;
  }>;
  const projectByRoot = new Map<string, string>();
  const projectIdForRoot = (rawRoot: string): string => {
    let canonicalRoot = rawRoot;
    try { canonicalRoot = realpathSync(rawRoot); } catch { /* preserve historical path */ }
    const existing = projectByRoot.get(canonicalRoot);
    if (existing) return existing;
    const id = `project_${createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 24)}`;
    const timestamps = rows.filter((row) => {
      const candidate = row.mode === "worktree" && row.source_root ? row.source_root : row.root;
      let resolved = candidate;
      try { resolved = realpathSync(candidate); } catch { /* preserve historical path */ }
      return resolved === canonicalRoot;
    });
    const createdAt = timestamps.map((row) => row.created_at).sort()[0] ?? new Date().toISOString();
    const lastUsedAt = timestamps.map((row) => row.last_used_at).sort().at(-1) ?? createdAt;
    sqlite.prepare("insert or ignore into workspace_projects (id, canonical_root, created_at, last_used_at) values (?, ?, ?, ?)").run(id, canonicalRoot, createdAt, lastUsedAt);
    projectByRoot.set(canonicalRoot, id);
    return id;
  };

  for (const row of rows) {
    const projectRoot = row.mode === "worktree" && row.source_root ? row.source_root : row.root;
    const projectId = projectIdForRoot(projectRoot);
    sqlite.prepare("update workspace_sessions set project_id = ? where id = ?").run(projectId, row.id);
  }
  sqlite.exec(`
    update work_sessions
       set project_id = (select project_id from workspace_sessions where workspace_sessions.id = work_sessions.workspace_session_id)
     where project_id is null;
    create index if not exists workspace_sessions_project_idx
      on workspace_sessions(project_id, last_used_at desc);
    create index if not exists work_sessions_project_idx
      on work_sessions(project_id, updated_at desc);
    create index if not exists work_sessions_runtime_state_idx
      on work_sessions(runtime_state, updated_at desc);
  `);
}

function migrateSupervisorRunPause(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(supervisor_runs)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "resume_status")) {
    sqlite.exec("alter table supervisor_runs add column resume_status text");
  }
}

function migrateMissionCompletionReports(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(mission_contracts)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "final_verification_json")) {
    sqlite.exec("alter table mission_contracts add column final_verification_json text not null default '[]'");
  }
  sqlite.exec(`
    create table if not exists mission_completion_reports (
      id text primary key,
      mission_id text not null,
      submission_id text not null,
      snapshot_commit text not null,
      status text not null,
      results_json text not null,
      report_sha256 text not null,
      created_at text not null,
      foreign key (mission_id) references mission_contracts(id) on delete cascade
    );
    create index if not exists mission_completion_reports_current_idx
      on mission_completion_reports(mission_id, submission_id, snapshot_commit, created_at desc);
  `);
}

function migrateSupervisorConvergenceFingerprint(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(supervisor_runs)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "last_failure_fingerprint")) sqlite.exec("alter table supervisor_runs add column last_failure_fingerprint text");
  if (!columns.some((column) => column.name === "repeated_failure_count")) sqlite.exec("alter table supervisor_runs add column repeated_failure_count integer not null default 0");
}

function migrateMissionCriterionDependencies(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(mission_acceptance_criteria)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "depends_on_json")) sqlite.exec("alter table mission_acceptance_criteria add column depends_on_json text not null default '[]'");
}

function migrateSupervisorRunDeadline(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(supervisor_runs)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "deadline_at")) sqlite.exec("alter table supervisor_runs add column deadline_at text");
}

function migrateFeedbackCompletionReportBinding(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(work_session_feedback)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "completion_report_sha256")) sqlite.exec("alter table work_session_feedback add column completion_report_sha256 text");
}

function migrateVerificationLeaseIdentity(sqlite: Database.Database): void {
  const leaseColumns = (sqlite.prepare("pragma table_info(workspace_leases)").all() as Array<{ name: string }>).map((column) => column.name);
  if (!leaseColumns.includes("lease_nonce")) {
    sqlite.exec("alter table workspace_leases add column lease_nonce text not null default 'legacy'");
  }
  const evidenceColumns = (sqlite.prepare("pragma table_info(mission_evidence)").all() as Array<{ name: string }>).map((column) => column.name);
  if (!evidenceColumns.includes("review_epoch")) {
    sqlite.exec("alter table mission_evidence add column review_epoch integer");
  }
  if (!evidenceColumns.includes("lease_nonce")) {
    sqlite.exec("alter table mission_evidence add column lease_nonce text");
  }
  sqlite.exec("create index if not exists mission_evidence_binding_idx on mission_evidence(submission_id, review_epoch, snapshot_commit, lease_nonce)");
}

/**
 * Anti-runaway loop guard. A reviewer may extend a running loop when it finds
 * NEW issues, but only bounded ones:
 *   - findings.scope classifies each finding as in_scope / regression /
 *     out_of_scope. Only in_scope + regression findings may block approval and
 *     extend the loop; out_of_scope findings are recorded but do not gate.
 *   - correction_rounds counts how many times the loop was extended for new
 *     findings; max_correction_rounds bounds it so the AI cannot perpetually
 *     invent new issues.
 */
function migrateMissionScopeGuard(sqlite: Database.Database): void {
  const findingCols = (sqlite.prepare("pragma table_info(mission_review_findings)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!findingCols.includes("scope")) {
    sqlite.exec("alter table mission_review_findings add column scope text not null default 'in_scope'");
  }
  const missionCols = (sqlite.prepare("pragma table_info(mission_contracts)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!missionCols.includes("correction_rounds")) {
    sqlite.exec("alter table mission_contracts add column correction_rounds integer not null default 0");
  }
  if (!missionCols.includes("max_correction_rounds")) {
    sqlite.exec("alter table mission_contracts add column max_correction_rounds integer not null default 5");
  }
}

function migrateWorkspaceLeases(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_leases (
      canonical_root text primary key,
      workspace_session_id text not null,
      work_session_id text not null,
      lease_kind text not null default 'modify',
      owner_instance_id text not null,
      acquired_at text not null,
      heartbeat_at text not null,
      expires_at text not null,
      foreign key (workspace_session_id) references workspace_sessions(id) on delete cascade,
      foreign key (work_session_id) references work_sessions(id) on delete cascade
    );

    create index if not exists workspace_leases_session_idx
      on workspace_leases(work_session_id);

    create index if not exists workspace_leases_expires_idx
      on workspace_leases(expires_at);
  `);
}

export function migrateDatabase(sqlite: Database.Database, options: { deployedBuildId?: string } = {}): void {
  const migrate = sqlite.transaction(() => {
    sqlite.exec(`
      create table if not exists kontrol_schema_migrations (
        version integer primary key,
        name text not null,
        applied_at text not null
      );
    `);

    const applied = new Set(
      (
        sqlite.prepare("select version from kontrol_schema_migrations").all() as Array<{
          version: number;
        }>
      ).map((row) => row.version),
    );
    const futureVersions = [...applied].filter((version) => version > LATEST_SCHEMA_VERSION).sort((a, b) => a - b);
    if (futureVersions.length > 0) {
      throw new Error(`Database schema version ${futureVersions[0]} is newer than this Kontrol build (supports ${LATEST_SCHEMA_VERSION}); refusing startup.`);
    }
    const recordMigration = sqlite.prepare(
      "insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)",
    );

    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      migration.up(sqlite);
      recordMigration.run(migration.version, migration.name, new Date().toISOString());
    }
  });

  migrate.immediate();
  sqlite.prepare("select 1").get();
  assertDatabaseSchemaContract(sqlite, options);
}

function migrateHistoricalSchemaDrift(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "mission_contracts", "outcome_evidence", "text");
  addColumnIfMissing(sqlite, "review_routes", "warning_acknowledged_at", "text");
}

function migrateScheduledDispatchAttemptDiagnostics(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "dispatch_failure_class", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "dispatch_failure_reason", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "dispatch_probe_result_json", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "next_eligible_at", "text");
}

function migrateWorkspaceState(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_sessions (
      id text primary key,
      root text not null,
      status text not null default 'active',
      mode text not null default 'checkout',
      source_root text,
      base_ref text,
      base_sha text,
      managed text not null default 'false',
      created_at text not null,
      last_used_at text not null
    );

    create index if not exists workspace_sessions_root_idx
      on workspace_sessions(root, last_used_at desc);

    create index if not exists workspace_sessions_status_idx
      on workspace_sessions(status, last_used_at desc);

    create table if not exists loaded_agent_files (
      workspace_session_id text not null,
      path text not null,
      content_hash text not null,
      content text not null,
      loaded_at text not null,
      last_seen_at text not null,
      primary key (workspace_session_id, path),
      foreign key (workspace_session_id)
        references workspace_sessions(id)
        on delete cascade
    );

    create index if not exists loaded_agent_files_path_idx
      on loaded_agent_files(path);
  `);

  addColumnIfMissing(sqlite, "workspace_sessions", "mode", "text not null default 'checkout'");
  addColumnIfMissing(sqlite, "workspace_sessions", "source_root", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "base_ref", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "base_sha", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "managed", "text not null default 'false'");
}

function migrateSupervisorMissionLedger(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists mission_contracts (
      id text primary key,
      work_session_id text not null unique,
      workspace_session_id text not null,
      revision integer not null default 1,
      objective text not null,
      desired_outcome text not null,
      constraints_json text not null default '[]',
      non_goals_json text not null default '[]',
      user_locked_fields_json text not null default '[]',
      supervisor_instructions text,
      baseline_commit text,
      created_at text not null,
      updated_at text not null,
      foreign key (work_session_id) references work_sessions(id) on delete cascade,
      foreign key (workspace_session_id) references workspace_sessions(id) on delete cascade
    );

    create index if not exists mission_contracts_workspace_idx
      on mission_contracts(workspace_session_id, updated_at desc);

    create table if not exists mission_acceptance_criteria (
      id text primary key,
      mission_id text not null,
      description text not null,
      priority text not null default 'required',
      verification_type text not null default 'manual_review',
      verification_command text,
      affected_areas_json text not null default '[]',
      status text not null default 'unverified',
      created_at text not null,
      updated_at text not null,
      foreign key (mission_id) references mission_contracts(id) on delete cascade
    );

    create index if not exists mission_criteria_mission_idx
      on mission_acceptance_criteria(mission_id, status);

    create table if not exists mission_review_findings (
      id text primary key,
      mission_id text not null,
      introduced_in_submission_id text,
      severity text not null default 'medium',
      category text not null default 'correctness',
      description text not null,
      evidence_json text not null default '[]',
      required_action text not null,
      required_verification_json text not null default '[]',
      status text not null default 'open',
      resolution_submission_id text,
      waiver_reason text,
      created_at text not null,
      updated_at text not null,
      foreign key (mission_id) references mission_contracts(id) on delete cascade
    );

    create index if not exists mission_findings_mission_status_idx
      on mission_review_findings(mission_id, status, severity);

    create table if not exists mission_work_orders (
      id text primary key,
      mission_id text not null,
      work_session_id text not null,
      mission_revision integer not null,
      objective_for_this_turn text not null,
      required_finding_ids_json text not null default '[]',
      acceptance_criterion_ids_json text not null default '[]',
      required_actions_json text not null default '[]',
      prohibited_actions_json text not null default '[]',
      required_verification_json text not null default '[]',
      expected_deliverables_json text not null default '[]',
      context_references_json text not null default '[]',
      preferred_agent text,
      status text not null default 'active',
      created_at text not null,
      foreign key (mission_id) references mission_contracts(id) on delete cascade,
      foreign key (work_session_id) references work_sessions(id) on delete cascade
    );

    create index if not exists mission_work_orders_session_idx
      on mission_work_orders(work_session_id, created_at desc);

    create index if not exists mission_work_orders_mission_idx
      on mission_work_orders(mission_id, created_at desc);

    create table if not exists mission_evidence (
      id text primary key,
      mission_id text not null,
      criterion_id text,
      submission_id text,
      actor_principal text,
      snapshot_commit text,
      command text,
      output_digest text,
      status text not null default 'inconclusive',
      details_json text not null default '{}',
      created_at text not null,
      foreign key (mission_id) references mission_contracts(id) on delete cascade
    );

    create index if not exists mission_evidence_mission_idx
      on mission_evidence(mission_id, created_at desc);

    create index if not exists mission_evidence_criterion_idx
      on mission_evidence(criterion_id, created_at desc);
  `);
}

function migrateOAuthState(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists oauth_clients (
      client_id text primary key,
      client_json text not null,
      issued_at integer not null
    );

    create index if not exists oauth_clients_issued_at_idx
      on oauth_clients(issued_at desc);

    create table if not exists oauth_access_tokens (
      token_hash text primary key,
      client_id text not null,
      scopes_json text not null,
      expires_at integer not null,
      resource text,
      foreign key (client_id) references oauth_clients(client_id) on delete cascade
    );

    create index if not exists oauth_access_tokens_client_id_idx
      on oauth_access_tokens(client_id);

    create index if not exists oauth_access_tokens_expires_at_idx
      on oauth_access_tokens(expires_at);

    create table if not exists oauth_refresh_tokens (
      token_hash text primary key,
      client_id text not null,
      scopes_json text not null,
      expires_at integer not null,
      resource text,
      foreign key (client_id) references oauth_clients(client_id) on delete cascade
    );

    create index if not exists oauth_refresh_tokens_client_id_idx
      on oauth_refresh_tokens(client_id);

    create index if not exists oauth_refresh_tokens_expires_at_idx
      on oauth_refresh_tokens(expires_at);
  `);
}

function migrateWorkSessions(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists work_sessions (
      id text primary key,
      workspace_session_id text not null,
      status text not null default 'in_progress',
      completion_policy text not null default 'agent_completion',
      review_epoch integer not null default 0,
      submitted_by text not null,
      title text,
      created_at text not null,
      updated_at text not null,
      foreign key (workspace_session_id) references workspace_sessions(id) on delete cascade
    );

    create index if not exists work_sessions_workspace_idx
      on work_sessions(workspace_session_id, updated_at desc);

    create index if not exists work_sessions_status_idx
      on work_sessions(status, updated_at desc);

    create table if not exists work_session_submissions (
      id text primary key,
      work_session_id text not null,
      submission_number integer not null,
      diff text,
      diff_sha256 text,
      review_epoch integer not null default 1,
      snapshot_commit text,
      message text,
      summary_json text,
      status text not null default 'pending',
      created_at text not null,
      foreign key (work_session_id) references work_sessions(id) on delete cascade
    );

    create index if not exists wss_work_session_idx
      on work_session_submissions(work_session_id, submission_number);

    create table if not exists work_session_feedback (
      id text primary key,
      work_session_id text not null,
      submission_id text not null,
      verdict text not null,
      comments text,
      files_json text,
      created_at text not null,
      foreign key (work_session_id) references work_sessions(id) on delete cascade,
      foreign key (submission_id) references work_session_submissions(id) on delete cascade
    );

    create table if not exists work_session_tool_events (
      id text primary key,
      work_session_id text not null,
      workspace_session_id text,
      tool text not null,
      input_json text not null,
      output_summary text,
      path text,
      success integer not null default 1,
      elapsed_ms integer not null default 0,
      created_at text not null,
      foreign key (work_session_id) references work_sessions(id) on delete cascade
    );

    create index if not exists wste_work_session_idx
      on work_session_tool_events(work_session_id, created_at);
  `);

  addColumnIfMissing(sqlite, "work_sessions", "completion_policy", "text not null default 'agent_completion'");
  addColumnIfMissing(sqlite, "work_sessions", "review_epoch", "integer not null default 0");
  addColumnIfMissing(sqlite, "work_session_submissions", "diff_sha256", "text");
  addColumnIfMissing(sqlite, "work_session_submissions", "review_epoch", "integer not null default 1");
}

function migrateAgentRegistry(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists agent_registry (
      id text primary key,
      name text not null,
      url text not null,
      description text,
      public_key text,
      capabilities_json text,
      tags text,
      last_heartbeat text not null,
      created_at text not null,
      ttl_seconds integer not null default 60
    );

    create index if not exists agent_registry_name_idx
      on agent_registry(name);

    create index if not exists agent_registry_heartbeat_idx
      on agent_registry(last_heartbeat);

    create table if not exists acp_runs (
      run_id text primary key,
      agent_name text not null,
      agent_id text,
      workspace_session_id text,
      work_session_id text,
      status text not null default 'created',
      input_preview text,
      output_preview text,
      output_json text,
      error_message text,
      webhook_url text,
      webhook_delivered integer not null default 0,
      created_at text not null,
      finished_at text
    );

    create index if not exists acp_runs_status_idx
      on acp_runs(status, created_at desc);

    create index if not exists acp_runs_workspace_idx
      on acp_runs(workspace_session_id);

    create table if not exists agent_webhook_queue (
      id text primary key,
      run_id text not null,
      target_url text not null,
      payload_json text not null,
      status text not null default 'pending',
      retry_count integer not null default 0,
      max_retries integer not null default 3,
      last_error text,
      claimed_by text,
      claim_expires_at text,
      created_at text not null,
      next_retry_at text,
      foreign key (run_id) references acp_runs(run_id) on delete cascade
    );

    create index if not exists webhook_queue_status_idx
      on agent_webhook_queue(status, next_retry_at);
    create index if not exists webhook_queue_claim_idx
      on agent_webhook_queue(status, claim_expires_at);
  `);
}

function migrateReviewFeedbackStructured(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_session_feedback", "required_actions_json", "text");
  addColumnIfMissing(sqlite, "work_session_feedback", "allowed_next_actions_json", "text");
  addColumnIfMissing(sqlite, "work_session_feedback", "reviewer_id", "text");
}

function migrateContinuations(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists continuations (
      id text primary key,
      session_id text not null,
      review_id text not null,
      feedback_event_id text not null,
      review_epoch integer not null default 1,
      verdict text not null,
      required_actions_json text not null default '[]',
      allowed_next_actions_json text not null default '[]',
      reviewed_diff_hash text,
      feedback_summary text,
      resume_instructions text,
      status text not null default 'pending',
      target text,
      prompt_text text not null,
      created_at text not null,
      delivered_at text,
      consumed_at text
    );

    create index if not exists continuations_session_status_idx
      on continuations(session_id, status);

    create index if not exists continuations_status_idx
      on continuations(status, created_at);
  `);
}

function migrateAgentRegistryRole(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "agent_registry", "role", "text");
}

function migrateContinuationClaim(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "continuations", "claim_owner", "text");
  addColumnIfMissing(sqlite, "continuations", "claimed_at", "text");
}

function migrateWorkSessionConsumedFeedback(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "last_consumed_feedback_id", "text");
}

function migrateWorkSessionStableChronology(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "last_consumed_review_epoch", "integer not null default 0");
  sqlite.exec(`
    create index if not exists work_session_tool_events_session_created_id_idx
      on work_session_tool_events(work_session_id, created_at desc, id desc);

    create index if not exists work_session_feedback_session_submission_idx
      on work_session_feedback(work_session_id, submission_id);
  `);
}

function migrateAcpRunsWorkflow(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "acp_runs", "remote_run_id", "text");
  addColumnIfMissing(sqlite, "acp_runs", "attempt_number", "integer not null default 1");
  addColumnIfMissing(sqlite, "acp_runs", "last_heartbeat_at", "text");
  addColumnIfMissing(sqlite, "acp_runs", "worker_lease_until", "text");

  sqlite.exec(`
    delete from acp_runs
    where work_session_id is not null
      and run_id not in (
        select run_id from (
          select run_id, row_number() over (
            partition by work_session_id order by created_at desc
          ) as rn
          from acp_runs
          where work_session_id is not null
        ) where rn = 1
      );
  `);

  sqlite.exec(`
    create unique index if not exists acp_runs_one_logical_run_per_session
      on acp_runs(work_session_id)
      where work_session_id is not null;
  `);

  sqlite.exec(`
    create unique index if not exists work_session_submission_number_unique
      on work_session_submissions(work_session_id, submission_number);
  `);

  sqlite.exec(`
    create unique index if not exists work_session_feedback_submission_unique
      on work_session_feedback(submission_id);
  `);
}

function migrateEventLog(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists event_log (
      seq integer primary key autoincrement,
      id text not null unique,
      type text not null,
      session_id text not null,
      workspace_session_id text,
      payload text not null,
      created_at text not null
    );

    create index if not exists event_log_session_seq_idx
      on event_log(session_id, seq);

    create index if not exists event_log_type_idx
      on event_log(type, seq);

    create index if not exists event_log_workspace_seq_idx
      on event_log(workspace_session_id, seq);
  `);
}

function migrateSchedulerErrorFingerprintIndex(sqlite: Database.Database): void {
  sqlite.exec(`
    create index if not exists event_log_scheduled_error_fingerprint_time_idx
      on event_log(type, json_extract(payload, '$.fingerprint'), created_at)
      where type = 'scheduled_job.scheduler_error';
  `);
}

function migrateFilesystemSnapshotRootIndexes(sqlite: Database.Database): void {
  sqlite.exec(`
    create index if not exists wss_filesystem_snapshot_roots_idx
      on work_session_submissions(snapshot_ref, work_session_id)
      where snapshot_kind = 'filesystem' and snapshot_ref is not null;
    create index if not exists mission_evidence_filesystem_snapshot_roots_idx
      on mission_evidence(snapshot_ref)
      where snapshot_kind = 'filesystem' and snapshot_ref is not null;
    create index if not exists mission_completion_reports_filesystem_snapshot_roots_idx
      on mission_completion_reports(snapshot_ref)
      where snapshot_kind = 'filesystem' and snapshot_ref is not null;
    create index if not exists supervisor_runs_filesystem_snapshot_roots_idx
      on supervisor_runs(last_snapshot_ref)
      where last_snapshot_kind = 'filesystem' and last_snapshot_ref is not null;
  `);
}

function migratePolicyApprovals(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists policy_approval_requests (
      id text primary key,
      principal_id text not null,
      workspace_session_id text not null,
      work_session_id text,
      tool text not null,
      path text,
      command text,
      created_at text not null
    );

    create index if not exists policy_approval_requests_workspace_idx
      on policy_approval_requests(workspace_session_id, created_at);

    create table if not exists policy_approval_grants (
      id text primary key,
      principal_id text not null,
      scope text not null,
      scope_id text not null,
      approval_key text not null,
      created_at text not null,
      expires_at text,
      revoked_at text,
      reviewer_id text
    );

    create index if not exists policy_approval_grants_principal_idx
      on policy_approval_grants(principal_id, scope, scope_id, approval_key);
  `);
}

function migrateDispatchOutbox(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists dispatch_outbox (
      id text primary key,
      event_type text not null,
      aggregate_id text not null,
      aggregate_revision integer not null default 0,
      payload_json text not null default '{}',
      status text not null default 'pending',
      attempt_count integer not null default 0,
      available_at text not null,
      claimed_by text,
      claim_expires_at text,
      last_error text,
      created_at text not null,
      completed_at text
    );

    create index if not exists dispatch_outbox_status_available_idx
      on dispatch_outbox(status, available_at);

    create index if not exists dispatch_outbox_aggregate_idx
      on dispatch_outbox(aggregate_id);

    create unique index if not exists dispatch_outbox_logical_unique
      on dispatch_outbox(event_type, aggregate_id, aggregate_revision);
  `);
}

/**
 * v21: split "attempts" into two distinct counters.
 *
 * The original schema had a single `attempt_count` that was incremented in
 * `claimNext` (once per claim) but consulted in `markFailed` to decide
 * dead-lettering and exponential backoff. Because a claim can be reaped back to
 * pending after a dispatcher crash WITHOUT ever recording a failure, the counter
 * measured claims, not failures — so an event could dead-letter after fewer than
 * the intended real failures, and backoff was keyed off the wrong exponent.
 *
 * `failure_count` now counts ONLY genuine dispatch failures (markFailed);
 * `attempt_count` is retained purely as a claim odometer for observability. New
 * rows start at 0; existing rows seed `failure_count` from the old `attempt_count`
 * so no in-flight event loses its accrued failure budget on upgrade.
 */
function migrateDispatchOutboxFailureCount(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "dispatch_outbox", "failure_count", "integer not null default 0");
  // Best-effort backfill: treat prior attempt_count as the failure budget already
  // spent. Over-counts slightly for events reaped without failing, which only
  // makes dead-lettering more conservative — never less.
  sqlite.exec("update dispatch_outbox set failure_count = attempt_count where failure_count = 0");
}

/**
 * v22: durable agent→WebUI messages and artifacts. See schema.ts agentMessages.
 */
/**
 * v70 (F01): fencing token for claimed outbox events. `markCompleted`,
 * `release`, and `markFailed` previously accepted a bare event id, so a
 * claimant whose lease expired and whose event was re-claimed by another
 * worker could still acknowledge the new claimant's work. Every claimed
 * transition now requires the exact `claim_token` minted by the claiming
 * `claimNext()` CAS. Pre-existing claimed rows have no token and therefore
 * cannot be acknowledged by a stale holder; they are reaped back to pending
 * and re-claimed with a fresh token.
 */
/**
 * v71 (C04): accumulate distinct unresolved failure fingerprints so an
 * alternating break/restore cycle (A, B, A, B, ...) is detected even though it
 * resets the consecutive-fingerprint counter on every alternation.
 */
function migrateSupervisorOscillationFingerprints(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "supervisor_runs", "failure_fingerprint_set_json", "text not null default '{}'");
}

function migrateScheduledDispatchFencing(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_jobs", "active_dispatch_attempt_id", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "dispatcher_instance_id", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "lease_expires_at", "text");
  sqlite.exec(`
    create index if not exists scheduled_job_attempts_incomplete_idx
      on scheduled_job_attempts(job_id, completed_at);
    create index if not exists scheduled_jobs_active_attempt_idx
      on scheduled_jobs(active_dispatch_attempt_id);
  `);
}

function migrateScheduledDispatchOutcomeSeparation(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_jobs", "lifecycle_event_cursor", "integer not null default 0");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "transport_status", "text not null default 'dispatching'");
  sqlite.exec(`
    update scheduled_job_attempts
       set transport_status = case outcome
         when 'dispatched' then 'accepted'
         when 'uncertain' then 'uncertain'
         when 'failed' then 'rejected'
         when 'released' then 'unstarted'
         else transport_status
       end;

    -- For jobs that are still executing or waiting for review, the legacy
    -- completed_at/outcome pair only recorded adapter acceptance. Reopen that
    -- attempt's worker outcome so a later durable lifecycle event can close it.
    update scheduled_job_attempts
       set completed_at = null, outcome = null, transport_status = 'accepted'
     where id in (
       select attempt.id
         from scheduled_job_attempts attempt
         join scheduled_jobs job on job.id = attempt.job_id
        where attempt.outcome = 'dispatched'
          and job.status in ('running','awaiting_approval','cancellation_requested')
     );

    -- Repair rows written by the previous uncertain-dispatch implementation:
    -- it completed the attempt and cleared its only job association. Restore
    -- the latest uncertain attempt as the active reconciliation target.
    update scheduled_jobs
       set active_dispatch_attempt_id = (
         select attempt.id
           from scheduled_job_attempts attempt
          where attempt.job_id = scheduled_jobs.id
            and attempt.outcome = 'uncertain'
          order by attempt.started_at desc, attempt.id desc
          limit 1
       )
     where scheduled_jobs.status = 'uncertain_dispatch'
       and scheduled_jobs.active_dispatch_attempt_id is null
       and exists (
         select 1 from scheduled_job_attempts attempt
          where attempt.job_id = scheduled_jobs.id and attempt.outcome = 'uncertain'
       );

    update scheduled_job_attempts
       set completed_at = null, outcome = null, transport_status = 'uncertain'
     where id in (
       select active_dispatch_attempt_id from scheduled_jobs
        where status = 'uncertain_dispatch' and active_dispatch_attempt_id is not null
     );

    create index if not exists scheduled_jobs_work_session_idx on scheduled_jobs(work_session_id, id);
    create index if not exists scheduled_jobs_projection_idx on scheduled_jobs(status, work_session_id, id);
  `);
}

function migrateAcpDispatchIdempotencyLookup(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists acp_run_dispatch_attempts (
      dispatch_idempotency_key text primary key,
      run_id text not null references acp_runs(run_id) on delete cascade,
      agent_id text,
      attempt_number integer not null,
      remote_run_id text,
      status text not null default 'dispatching',
      created_at text not null,
      updated_at text not null,
      unique (run_id, attempt_number)
    );
    create index if not exists acp_run_dispatch_attempts_run_idx
      on acp_run_dispatch_attempts(run_id, attempt_number);
  `);
}

function migrateScheduledJobOwnerCursors(sqlite: Database.Database): void {
  sqlite.exec(`
    create index if not exists scheduled_jobs_owner_cursor_idx
      on scheduled_jobs(owner_context_id, id);
    create index if not exists scheduled_jobs_principal_cursor_idx
      on scheduled_jobs(principal_id, id);
  `);
}

function migrateScheduledJobCancellationState(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_jobs", "cancellation_request_id", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "cancellation_previous_status", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "cancellation_requested_at", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "cancellation_last_attempt_at", "text");
  addColumnIfMissing(sqlite, "scheduled_jobs", "cancellation_last_confirmed_state", "text");
  sqlite.exec(`
    update scheduled_jobs
       set cancellation_request_id = coalesce(cancellation_request_id, 'legacy-cancel:' || id),
           cancellation_requested_at = coalesce(cancellation_requested_at, updated_at),
           cancellation_last_confirmed_state = coalesce(cancellation_last_confirmed_state, 'unknown')
     where status = 'cancellation_requested';
  `);
  sqlite.exec("create index if not exists scheduled_jobs_cancellation_idx on scheduled_jobs(status, cancellation_last_attempt_at, id)");
}

function migrateReviewRouteSessionUniqueness(sqlite: Database.Database): void {
  // Enforce one durable review route per work session. Historical duplicates
  // retain their canonical route (oldest), and dependent handoffs remain
  // attached through the route-level cascade.
  sqlite.exec(`
    delete from review_routes
     where id not in (
       select keep.id from review_routes keep
       join (
         select work_session_id, min(id) as keep_id
           from review_routes
          group by work_session_id
       ) canonical on canonical.work_session_id = keep.work_session_id
        and canonical.keep_id = keep.id
     );
  `);
  sqlite.exec("create unique index if not exists review_routes_work_session_unique on review_routes(work_session_id)");
}

function migrateDispatchOutboxClaimFencing(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "dispatch_outbox", "claim_token", "text");
  // Any in-flight claim from an older binary carries no token and must not be
  // completed under the new fenced interface. Return it to pending so it is
  // picked up with a freshly minted token; the claim odometer already records
  // the interrupted attempt.
  sqlite.exec("update dispatch_outbox set status = 'pending', claimed_by = null, claim_expires_at = null where status = 'claimed' and claim_token is null");
}

function migrateAgentMessages(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists agent_messages (
      id text primary key,
      work_session_id text not null references work_sessions(id) on delete cascade,
      run_id text,
      kind text not null,
      author text not null default 'worker',
      title text,
      body text,
      data_json text not null default '{}',
      reply_to_id text,
      status text not null default 'open',
      created_at text not null,
      resolved_at text
    );

    create index if not exists agent_messages_session_idx
      on agent_messages(work_session_id, created_at);

    create index if not exists agent_messages_kind_idx
      on agent_messages(work_session_id, kind, status);
  `);
}

function migrateDispatchOutboxLogicalKey(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(dispatch_outbox)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "aggregate_revision")) {
    sqlite.exec("alter table dispatch_outbox add column aggregate_revision integer not null default 0");
  }
  sqlite.exec(`
    delete from dispatch_outbox
    where rowid not in (
      select min(rowid)
      from dispatch_outbox
      group by event_type, aggregate_id, aggregate_revision
    );

    create unique index if not exists dispatch_outbox_logical_unique
      on dispatch_outbox(event_type, aggregate_id, aggregate_revision);
  `);
}

function migrateApprovalRequests(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists approval_requests (
      id text primary key,
      kind text not null,
      workspace_session_id text not null,
      work_session_id text,
      run_id text,
      agent_id text,
      principal_id text,
      title text not null,
      description text,
      risk text,
      tool text,
      command text,
      path text,
      options_json text not null,
      status text not null default 'pending',
      created_at text not null,
      expires_at text,
      resolved_at text,
      resolution_json text
    );

    create index if not exists approval_requests_workspace_status_idx
      on approval_requests(workspace_session_id, status, created_at);

    create index if not exists approval_requests_work_session_status_idx
      on approval_requests(work_session_id, status, created_at);

    create index if not exists approval_requests_run_idx
      on approval_requests(run_id, created_at);
  `);
}

function migrateWorkSessionCompletionPolicy(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "completion_policy", "text not null default 'agent_completion'");
  addColumnIfMissing(sqlite, "work_sessions", "review_epoch", "integer not null default 0");
  addColumnIfMissing(sqlite, "work_session_submissions", "diff_sha256", "text");
  addColumnIfMissing(sqlite, "work_session_submissions", "review_epoch", "integer not null default 1");
}

// v16: bind each submission to the exact working-tree snapshot it was captured
// against, and reconcile the well-known WebUI registration to the authoritative
// "reviewer" role (a stale "client" row from an earlier seed must be
// upgraded, not merely heartbeated — see acp-registry ensure() reconcile).
function migrateWorkSessionSnapshotBinding(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_session_submissions", "snapshot_commit", "text");
  sqlite.exec(`update agent_registry set role = 'reviewer' where name = 'webui'`);
}

// P0: terminal snapshot retention must age from the actual terminal moment,
// not from `updated_at` (mutable after terminal) or the snapshot manifest's
// filesystem mtime (which is capture time, so a 35-day session would look
// 35 days expired the day it terminates). Backfill existing terminal rows
// from updated_at: for rows already terminal at migration time that is the
// best available terminal timestamp, and it only lengthens retention.
function migrateWorkSessionTerminalAt(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "terminal_at", "text");
  sqlite.exec(`
    update work_sessions
       set terminal_at = updated_at
     where terminal_at is null
       and status in ('approved', 'rejected', 'cancelled', 'failed', 'failed_protocol')
  `);
}

function migrateApprovalOwnerContext(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_requests", "owner_context_id", "text");
  sqlite.exec("create index if not exists approval_requests_owner_context_idx on approval_requests(owner_context_id, status, created_at)");
}

function migrateWorkSessionOwnerContext(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "owner_context_id", "text");
  sqlite.exec("create index if not exists work_sessions_owner_context_idx on work_sessions(owner_context_id, updated_at)");
}

function migrateMcpQualificationEvidence(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists mcp_qualification_evidence (
      record_id text primary key not null,
      record_type text not null check (record_type in ('catalog_acknowledgement', 'external_sse')),
      capture_id text,
      server_build_id text,
      server_version text not null,
      session_id_sha256 text not null,
      operation_id text,
      observed_at text not null,
      expires_at text not null,
      content_sha256 text not null,
      accepted integer,
      server_catalog_sha256 text,
      host_catalog_sha256 text,
      tool_count integer,
      rejection_reason text,
      http_method text,
      rpc_method text,
      tool_name text,
      started_at text,
      finished_at text,
      duration_ms integer,
      http_status integer,
      response_bytes integer,
      heartbeat_bytes integer,
      response_close_classification text,
      handler_still_running integer
    );
    create index if not exists mcp_qualification_evidence_build_idx
      on mcp_qualification_evidence(server_build_id, observed_at, record_id);
    create index if not exists mcp_qualification_evidence_capture_idx
      on mcp_qualification_evidence(capture_id, observed_at, record_id);
    create index if not exists mcp_qualification_evidence_session_idx
      on mcp_qualification_evidence(session_id_sha256, observed_at, record_id);
    create unique index if not exists mcp_qualification_evidence_operation_idx
      on mcp_qualification_evidence(operation_id) where operation_id is not null;
    create index if not exists mcp_qualification_evidence_expiry_idx
      on mcp_qualification_evidence(expires_at, observed_at);
  `);
}

// v86: durable authenticated principal on a work session. Conversation and
// transport context remain session-scope keys; this column lets a returned
// owner recover its own delegated job without making sessions globally readable.
function migrateWorkSessionPrincipalIdentity(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "principal_id", "text");
  sqlite.exec(`
    create index if not exists work_sessions_principal_idx
      on work_sessions(principal_id, updated_at);
    update work_sessions
       set principal_id = owner_context_id
     where principal_id is null
       and owner_context_id like 'principal:%';
  `);
}

function migrateExternalCatalogObservationsAndAssociations(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists mcp_external_catalog_observations (
      record_id text primary key not null,
      capture_id text not null,
      host_kind text not null,
      server_build_id text,
      server_version text not null,
      session_id_sha256 text not null,
      captured_at text not null,
      submitted_at text not null,
      observation_source text not null check (observation_source in ('operator_reported')),
      status text not null check (status in ('host_capture_unsupported', 'operator_reported_match', 'operator_reported_mismatch')),
      server_catalog_sha256 text not null,
      host_catalog_sha256 text,
      host_tool_count integer,
      record_json text not null,
      content_sha256 text not null,
      work_session_id text,
      handoff_id text,
      expires_at text not null
    );
    create index if not exists mcp_external_catalog_observations_build_idx
      on mcp_external_catalog_observations(server_build_id, submitted_at, record_id);
    create index if not exists mcp_external_catalog_observations_capture_idx
      on mcp_external_catalog_observations(capture_id, submitted_at, record_id);
    create index if not exists mcp_external_catalog_observations_session_idx
      on mcp_external_catalog_observations(session_id_sha256, submitted_at, record_id);
    create index if not exists mcp_external_catalog_observations_handoff_idx
      on mcp_external_catalog_observations(handoff_id, submitted_at, record_id);
    create index if not exists mcp_external_catalog_observations_expiry_idx
      on mcp_external_catalog_observations(expires_at, submitted_at);

    create table if not exists mcp_qualification_associations (
      record_id text primary key not null,
      server_build_id text not null,
      capture_id text not null,
      session_id_sha256 text not null,
      soak_id text,
      observation_record_id text,
      acknowledgement_record_id text,
      external_sse_record_id text,
      created_at text not null,
      content_sha256 text not null,
      expires_at text not null
    );
    create index if not exists mcp_qualification_associations_build_idx
      on mcp_qualification_associations(server_build_id, created_at, record_id);
    create index if not exists mcp_qualification_associations_capture_idx
      on mcp_qualification_associations(capture_id, created_at, record_id);
    create index if not exists mcp_qualification_associations_session_idx
      on mcp_qualification_associations(session_id_sha256, created_at, record_id);
    create unique index if not exists mcp_qualification_associations_evidence_unique
      on mcp_qualification_associations(
        server_build_id,
        capture_id,
        session_id_sha256,
        acknowledgement_record_id,
        ifnull(external_sse_record_id, ''),
        ifnull(observation_record_id, ''),
        ifnull(soak_id, '')
      );
    create index if not exists mcp_qualification_associations_expiry_idx
      on mcp_qualification_associations(expires_at, created_at);

    create table if not exists review_handoff_external_catalog_attachments (
      attachment_id text primary key not null,
      observation_record_id text not null,
      work_session_id text not null,
      handoff_id text not null,
      reviewer_principal_id text not null,
      reviewer_owner_context_id text not null,
      investigation_direction text not null,
      attached_at text not null,
      content_sha256 text not null,
      expires_at text not null,
      unique (observation_record_id, handoff_id)
    );
    create index if not exists review_handoff_catalog_attachments_handoff_idx
      on review_handoff_external_catalog_attachments(handoff_id, attached_at, attachment_id);
    create index if not exists review_handoff_catalog_attachments_expiry_idx
      on review_handoff_external_catalog_attachments(expires_at, attached_at);
  `);
}

function addColumnIfMissing(
  sqlite: Database.Database,
  table: "workspace_sessions" | "work_sessions" | "work_session_submissions" | "work_session_feedback" | "agent_registry" | "continuations" | "acp_runs" | "acp_run_dispatch_attempts" | "agent_webhook_queue" | "dispatch_outbox" | "approval_requests" | "mission_evidence" | "event_log" | "supervisor_runs" | "supervisor_model_decisions" | "mission_acceptance_criteria" | "mission_review_findings" | "mission_contracts" | "mission_completion_reports" | "scheduled_jobs" | "scheduled_job_attempts" | "review_routes" | "review_handoffs" | "review_threads" | "review_browser_turns" | "review_browser_turn_resolutions" | "review_browser_profiles" | "webui_project_bindings" | "mission_outcome_observations" | "agent_message_replies" | "runtime_qualification_receipts" | "client_mutation_receipts" | "delivery_settlement_commits" | "participants" | "participant_task_claims" | "qualification_runs" | "work_session_cancellation_intents" | "external_reviewer_enrollments" | "reviewer_invocations" | "reviewer_event_subscriptions" | "reviewer_event_deliveries" | "reviewer_event_delivery_attempts" | "reviewer_dispatch_attempts" | "reviewer_invocation_inspections" | "external_execution_observations" | "approval_presentations" | "approval_surface_events" | "origin_transfer_invitations" | "continuation_migration_conflicts" | "work_session_admission_reservations",
  column: string,
  definition: string,
): void {
  const columns = sqlite.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((existingColumn) => existingColumn.name === column)) return;

  sqlite.exec(`alter table ${table} add column ${column} ${definition}`);
}

function migrateScheduledJobPublicationReceipts(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "publication_receipts_json", "text");
}

function migrateScheduledJobReconcileBackoff(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "reconcile_probe_count", "integer not null default 0");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "next_reconcile_at", "text");
  addColumnIfMissing(sqlite, "scheduled_job_attempts", "last_reconcile_evidence", "text");
  sqlite.exec("create index if not exists scheduled_job_attempts_reconcile_idx on scheduled_job_attempts(next_reconcile_at)");
}

function migrateReviewerContextCapabilitiesAndOwnershipMigrations(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists reviewer_contexts (
      id text primary key not null,
      principal_id text not null,
      scope_kind text not null,
      scope_ref text,
      route_epoch integer,
      generation integer not null default 1,
      token_hash text not null unique,
      owner_context_id text not null,
      conversation_label text,
      expires_at text not null,
      revoked_at text,
      created_at text not null
    );
    create index if not exists reviewer_contexts_principal_idx
      on reviewer_contexts(principal_id, revoked_at, expires_at);
    create index if not exists reviewer_contexts_owner_idx
      on reviewer_contexts(owner_context_id);

    create table if not exists ownership_migrations (
      id text primary key not null,
      legacy_owner_context_id text not null,
      target_owner_context_id text not null,
      migrated_by_principal_id text not null,
      scope_kind text not null,
      scope_id text not null,
      created_at text not null
    );
    create unique index if not exists ownership_migrations_scope_unique
      on ownership_migrations(scope_kind, scope_id);
    create index if not exists ownership_migrations_legacy_idx
      on ownership_migrations(legacy_owner_context_id);
  `);
}

function migrateWorkSessionTaskContractAndReportDelivery(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "task_kind", "text");
  addColumnIfMissing(sqlite, "work_sessions", "task_contract_json", "text");
  addColumnIfMissing(sqlite, "acp_runs", "report_delivery_state", "text");
  addColumnIfMissing(sqlite, "acp_runs", "report_delivered_bytes", "integer");
}

function migrateWorkSessionAuditCoverage(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "audit_coverage_json", "text");
}

function migrateAcpReportDeliveryRangesAndAck(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "acp_runs", "report_delivered_ranges_json", "text");
  addColumnIfMissing(sqlite, "acp_runs", "report_acknowledged_sha256", "text");
}

function migrateApprovalPresentationLifecycle(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists approval_presentations (
      approval_id text primary key not null references approval_requests(id) on delete cascade,
      state text not null default 'pending',
      delivery_correlation_id text,
      delivery_requested_at text,
      presented_at text,
      presentation_correlation_id text,
      ui_generation text,
      reviewer_context_id text,
      acknowledged_at text,
      decision_committed_at text,
      expired_at text,
      unavailable_reason text,
      missing_attempts integer not null default 0,
      stale_attempts integer not null default 0,
      unauthorized_attempts integer not null default 0,
      unpresented_attempts integer not null default 0,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists approval_presentations_state_idx
      on approval_presentations(state, updated_at);
    create index if not exists approval_presentations_reviewer_idx
      on approval_presentations(reviewer_context_id, state);
  `);
}

function migrateCloudSupervisorDecisions(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "supervisor_runs", "decision_mode", "text not null default 'deterministic'");
  sqlite.exec(`
    create table if not exists supervisor_model_decisions (
      id text primary key not null,
      supervisor_run_id text not null references supervisor_runs(id) on delete cascade,
      work_session_id text not null references work_sessions(id) on delete cascade,
      mission_id text not null references mission_contracts(id) on delete cascade,
      supervisor_revision integer not null,
      cycle_number integer not null,
      submission_id text not null,
      review_epoch integer not null,
      snapshot_kind text,
      snapshot_ref text,
      diff_sha256 text,
      decision_mode text not null,
      provider text not null,
      endpoint_identity text not null,
      model text not null,
      prompt_schema_version text not null,
      input_sha256 text not null,
      logical_request_key text not null,
      inspection_complete integer not null default 1,
      input_truncated integer not null default 0,
      dispatch_state text not null default 'pending',
      attempt_count integer not null default 0,
      provider_response_id text,
      response_sha256 text,
      normalized_decision_json text,
      last_error_category text,
      last_error text,
      created_at text not null,
      started_at text,
      sent_at text,
      completed_at text,
      updated_at text not null
    );
    create unique index if not exists supervisor_model_decisions_logical_key_unique
      on supervisor_model_decisions(logical_request_key);
    create index if not exists supervisor_model_decisions_run_idx
      on supervisor_model_decisions(supervisor_run_id, created_at);
    create index if not exists supervisor_model_decisions_session_idx
      on supervisor_model_decisions(work_session_id, created_at);
  `);
}

function migrateWebUiGuardedSupervisorAndFreshTurns(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "workflow_mode", "text not null default 'direct'");
  // Rebuild review_browser_turns so conversation_fingerprint is nullable for
  // fresh-context attempts (which do not have a conversation until ChatGPT
  // creates /c/<id>) and add attempt-scoped conversation identity columns.
  const cols = sqlite.prepare("pragma table_info(review_browser_turns)").all() as Array<{ name: string; notnull: number }>;
  const hasConversationPolicy = cols.some((c) => c.name === "conversation_policy");
  const fpNotNull = cols.find((c) => c.name === "conversation_fingerprint")?.notnull === 1;
  if (!hasConversationPolicy || fpNotNull) {
    sqlite.pragma("foreign_keys = off");
    try {
      sqlite.exec(`
        create table review_browser_turns_v126 (
          id text primary key not null,
          review_message_id text not null references review_thread_messages(id) on delete cascade,
          review_thread_id text not null,
          route_epoch integer not null,
          profile_id text not null,
          conversation_policy text not null default 'pinned',
          conversation_fingerprint text,
          attempt_conversation_url text,
          attempt_conversation_key text,
          attempt_target_id text,
          observed_model_label text,
          binding_revision integer,
          attempt_number integer not null,
          browser_generation integer,
          lease_owner text,
          lease_token_sha256 text,
          lease_expires_at text,
          state text not null,
          prompt_sha256 text not null,
          baseline_user_message_count integer,
          baseline_assistant_message_count integer,
          submitted_at text,
          generation_started_at text,
          generation_started_observation_id text,
          generation_finished_at text,
          generation_finished_observation_id text,
          feedback_committed_at text,
          error_code text,
          last_progress_at text,
          created_at text not null
        );
        insert into review_browser_turns_v126 (
          id, review_message_id, review_thread_id, route_epoch, profile_id,
          conversation_policy, conversation_fingerprint, binding_revision,
          attempt_number, browser_generation, lease_owner, lease_token_sha256,
          lease_expires_at, state, prompt_sha256, baseline_user_message_count,
          baseline_assistant_message_count, submitted_at, generation_started_at,
          generation_started_observation_id, generation_finished_at,
          generation_finished_observation_id, feedback_committed_at, error_code,
          last_progress_at, created_at
        )
        select
          id, review_message_id, review_thread_id, route_epoch, profile_id,
          'pinned', conversation_fingerprint, binding_revision,
          attempt_number, browser_generation, lease_owner, lease_token_sha256,
          lease_expires_at, state, prompt_sha256, baseline_user_message_count,
          baseline_assistant_message_count, submitted_at, generation_started_at,
          generation_started_observation_id, generation_finished_at,
          generation_finished_observation_id, feedback_committed_at, error_code,
          last_progress_at, created_at
        from review_browser_turns;
        drop table review_browser_turns;
        alter table review_browser_turns_v126 rename to review_browser_turns;
        create unique index if not exists review_browser_turns_message_number_unique
          on review_browser_turns(review_message_id, attempt_number);
        create index if not exists review_browser_turns_state_lease_idx
          on review_browser_turns(state, lease_expires_at);
        create unique index if not exists review_browser_turns_message_active_unique
          on review_browser_turns(review_message_id)
          where state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain');
        create unique index if not exists review_browser_turns_thread_active_unique
          on review_browser_turns(review_thread_id)
          where state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain');
      `);
    } finally {
      sqlite.pragma("foreign_keys = on");
    }
  }
}

function migrateSupervisorDecisionInputDeliveryReceipts(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "supervisor_model_decisions", "input_delivered_at", "text");
  addColumnIfMissing(sqlite, "supervisor_model_decisions", "input_delivered_sha256", "text");
  addColumnIfMissing(sqlite, "supervisor_model_decisions", "input_delivery_attempt_id", "text");
}

function migrateWebUiProjectBindingsAndImmutableInputs(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_profiles", "auth_revision", "integer not null default 1");
  addColumnIfMissing(sqlite, "review_routes", "webui_project_binding_id", "text");
  addColumnIfMissing(sqlite, "review_routes", "webui_project_binding_revision", "integer");
  addColumnIfMissing(sqlite, "review_browser_turns", "webui_project_binding_id", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "project_context_revision", "integer");
  addColumnIfMissing(sqlite, "review_browser_turns", "project_context_sha256", "text");
  sqlite.exec(`
    create table if not exists supervisor_decision_inputs (
      decision_id text primary key not null references supervisor_model_decisions(id) on delete cascade,
      canonical_input_json text not null,
      canonical_input_bytes integer not null,
      input_sha256 text not null,
      created_at text not null
    );

    create table if not exists webui_project_bindings (
      id text primary key not null,
      workspace_project_id text not null references workspace_projects(id) on delete cascade,
      browser_profile_id text not null references review_browser_profiles(id) on delete cascade,
      provider text not null default 'chatgpt',
      webui_project_key text,
      webui_project_url text,
      webui_project_title text,
      project_fingerprint text,
      local_project_incarnation_sha256 text,
      context_policy_version integer not null default 1,
      context_policy_sha256 text not null,
      memory_mode text not null default 'unknown',
      memory_mode_verified_at text,
      context_isolation_assurance text not null default 'unverified',
      sharing_status text not null default 'unknown',
      verified_auth_revision integer,
      provisioning_nonce text,
      suggested_title text,
      last_error text,
      provisioning_started_at text,
      status text not null default 'unbound',
      revision integer not null default 1,
      verified_at text,
      created_at text not null,
      updated_at text not null
    );

    create unique index if not exists webui_project_bindings_local_profile_provider_unique
      on webui_project_bindings(workspace_project_id, browser_profile_id, provider);
    create unique index if not exists webui_project_bindings_profile_provider_key_unique
      on webui_project_bindings(browser_profile_id, provider, webui_project_key)
      where webui_project_key is not null;
    create index if not exists webui_project_bindings_status_updated_idx
      on webui_project_bindings(status, updated_at);
  `);
}

function migrateWebUiProjectBindingRevisionAndTombstones(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_browser_turns", "webui_project_binding_revision", "integer");
  sqlite.exec(`
    drop index if exists webui_project_bindings_local_profile_provider_unique;
    drop index if exists webui_project_bindings_profile_provider_key_unique;
    create unique index if not exists webui_project_bindings_local_profile_provider_unique
      on webui_project_bindings(workspace_project_id, browser_profile_id, provider)
      where status not in ('detached', 'superseded');
    create unique index if not exists webui_project_bindings_profile_provider_key_unique
      on webui_project_bindings(browser_profile_id, provider, webui_project_key)
      where webui_project_key is not null and status not in ('detached', 'superseded');
  `);
}

function migrateWebUiProjectTurnPolicyAndRoutePurpose(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_routes", "purpose", "text not null default 'review_loop'");
  addColumnIfMissing(sqlite, "review_browser_turns", "project_policy_receipt_sha256", "text");
  addColumnIfMissing(sqlite, "review_browser_turns", "project_policy_verified_at", "text");
  addColumnIfMissing(sqlite, "review_browser_profiles", "account_identity_sha256", "text");
  addColumnIfMissing(sqlite, "review_browser_profiles", "account_identity_assurance", "text not null default 'unverified'");
  addColumnIfMissing(sqlite, "webui_project_bindings", "verified_account_identity_sha256", "text");
  addColumnIfMissing(sqlite, "webui_project_bindings", "account_identity_assurance", "text not null default 'unverified'");
  addColumnIfMissing(sqlite, "webui_project_bindings", "provisioning_holder_id", "text");
  addColumnIfMissing(sqlite, "webui_project_bindings", "provisioning_lease_expires_at", "text");
}

function migrateReviewBrowserProviderAuth(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists review_browser_provider_auth (
      profile_id text not null references review_browser_profiles(id) on delete cascade,
      provider text not null,
      auth_state text not null default 'unknown',
      auth_revision integer not null default 1,
      account_identity_sha256 text,
      account_identity_assurance text not null default 'unverified',
      last_verified_at text,
      created_at text not null,
      updated_at text not null,
      primary key (profile_id, provider)
    );
    create index if not exists review_browser_provider_auth_provider_idx
      on review_browser_provider_auth(provider, auth_state);
    insert or ignore into review_browser_provider_auth (
      profile_id,
      provider,
      auth_state,
      auth_revision,
      account_identity_sha256,
      account_identity_assurance,
      last_verified_at,
      created_at,
      updated_at
    )
    select
      id,
      'chatgpt',
      auth_state,
      auth_revision,
      account_identity_sha256,
      account_identity_assurance,
      last_verified_at,
      created_at,
      updated_at
    from review_browser_profiles;
  `);
}

function migrateReviewRouteWebuiProvider(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_routes", "webui_provider", "text not null default 'chatgpt'");
  sqlite.exec(`
    update review_routes
       set webui_provider = coalesce(
         (select b.provider from webui_project_bindings b where b.id = review_routes.webui_project_binding_id),
         'chatgpt'
       )
     where webui_project_binding_id is not null;
  `);
}

function migrateExternalReviewerInvocationsAndMcpEvents(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_routes", "invocation_mode", "text");
  addColumnIfMissing(sqlite, "review_routes", "reviewer_transport", "text");
  addColumnIfMissing(sqlite, "review_routes", "context_policy", "text");
  addColumnIfMissing(sqlite, "review_routes", "enrollment_id", "text");

  sqlite.exec(`
    create table if not exists external_reviewer_enrollments (
      id text primary key,
      owner_principal_id text not null,
      reviewer_principal_id text not null,
      connector_identity text not null,
      provider text not null,
      invocation_mode text not null default 'scheduled_pull',
      transport text not null default 'scheduled_pull',
      context_policy text not null default 'isolated_invocation',
      allowed_workspace_ids_json text not null default '[]',
      allowed_route_ids_json text,
      capabilities_json text not null default '[]',
      generation integer not null default 1,
      status text not null default 'active',
      expires_at text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists ext_reviewer_enrollments_principal_idx
      on external_reviewer_enrollments(reviewer_principal_id, connector_identity, status);
    create index if not exists ext_reviewer_enrollments_owner_idx
      on external_reviewer_enrollments(owner_principal_id, status);

    create table if not exists reviewer_invocations (
      id text primary key,
      route_id text not null,
      route_epoch integer not null,
      handoff_id text,
      work_session_id text not null,
      workspace_session_id text not null,
      submission_id text,
      review_epoch integer,
      packet_sha256 text,
      protocol text not null default 'kontrol.review-browser-prompt.v1',
      purpose text not null default 'review_loop',
      enrollment_id text,
      invocation_mode text not null default 'scheduled_pull',
      transport text not null default 'scheduled_pull',
      context_policy text not null default 'isolated_invocation',
      state text not null default 'pending',
      revision integer not null default 1,
      claimed_by_principal_id text,
      claimed_by_enrollment_id text,
      claim_lease_expires_at text,
      claim_fencing_token text,
      external_execution_id text,
      external_session_url text,
      delivery_receipt_json text,
      blocker_code text,
      blocker_reason text,
      dispatched_at text,
      accepted_at text,
      picked_up_at text,
      inspecting_at text,
      settled_at text,
      pickup_deadline_at text,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists reviewer_invocations_handoff_route_epoch_unique
      on reviewer_invocations(handoff_id, route_epoch)
      where handoff_id is not null and state not in ('superseded', 'cancelled', 'expired');
    create index if not exists reviewer_invocations_enrollment_state_idx
      on reviewer_invocations(enrollment_id, state, created_at);
    create index if not exists reviewer_invocations_workspace_state_idx
      on reviewer_invocations(workspace_session_id, state, created_at);
    create index if not exists reviewer_invocations_work_session_idx
      on reviewer_invocations(work_session_id, state);

    create table if not exists reviewer_event_subscriptions (
      id text primary key,
      principal_id text not null,
      connector_identity text not null,
      enrollment_id text not null,
      event_type text not null,
      filter_json text not null default '{}',
      callback_url text not null,
      signing_secret_ref text not null,
      verified_at text,
      expires_at text not null,
      status text not null default 'active',
      created_at text not null,
      updated_at text not null
    );
    create index if not exists reviewer_event_subs_event_status_idx
      on reviewer_event_subscriptions(event_type, status);
    create index if not exists reviewer_event_subs_principal_idx
      on reviewer_event_subscriptions(principal_id, connector_identity, status);
    create index if not exists reviewer_event_subs_enrollment_idx
      on reviewer_event_subscriptions(enrollment_id, status);
  `);
}

function migrateExternalReviewerInvocationHardening(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "review_handoffs", "packet_json", "text");
  addColumnIfMissing(sqlite, "review_handoffs", "packet_sha256", "text");

  addColumnIfMissing(sqlite, "external_reviewer_enrollments", "allowed_project_ids_json", "text");
  addColumnIfMissing(sqlite, "external_reviewer_enrollments", "credential_hash", "text");
  addColumnIfMissing(sqlite, "external_reviewer_enrollments", "credential_generation", "integer not null default 1");
  addColumnIfMissing(sqlite, "external_reviewer_enrollments", "credential_exchange_hash", "text");
  addColumnIfMissing(sqlite, "external_reviewer_enrollments", "credential_exchange_expires_at", "text");
  addColumnIfMissing(sqlite, "external_reviewer_enrollments", "credential_exchange_consumed_at", "text");
  addColumnIfMissing(sqlite, "external_reviewer_enrollments", "transport_config_id", "text");

  addColumnIfMissing(sqlite, "reviewer_invocations", "resource_kind", "text not null default 'review'");
  addColumnIfMissing(sqlite, "reviewer_invocations", "resource_id", "text");
  addColumnIfMissing(sqlite, "reviewer_invocations", "resource_revision", "integer not null default 1");
  addColumnIfMissing(sqlite, "reviewer_invocations", "claim_generation", "integer not null default 0");
  addColumnIfMissing(sqlite, "reviewer_invocations", "claimed_enrollment_generation", "integer");
  addColumnIfMissing(sqlite, "reviewer_invocations", "max_lifetime_at", "text");
  addColumnIfMissing(sqlite, "reviewer_invocations", "recovery_attempts", "integer not null default 0");

  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "enrollment_generation", "integer not null default 1");

  sqlite.exec(`
    create unique index if not exists ext_reviewer_enrollments_credential_hash_unique
      on external_reviewer_enrollments(credential_hash)
      where credential_hash is not null;

    create unique index if not exists reviewer_invocations_protocol_resource_unique
      on reviewer_invocations(protocol, resource_id, resource_revision, route_epoch)
      where resource_id is not null and state not in ('superseded', 'cancelled', 'expired');

    create table if not exists reviewer_invocation_settlements (
      invocation_id text primary key,
      enrollment_id text not null,
      enrollment_generation integer not null,
      protocol text not null,
      resource_kind text not null,
      resource_id text not null,
      submission_id text,
      review_epoch integer,
      route_epoch integer not null,
      feedback_id text,
      verdict text not null,
      request_fingerprint text not null,
      actor_kind text not null,
      committed_at text not null
    );

    create table if not exists reviewer_invocation_claim_idempotency (
      principal_id text not null,
      enrollment_id text not null,
      client_mutation_id text not null,
      request_fingerprint text not null default '',
      enrollment_generation integer not null default 1,
      invocation_id text not null,
      fencing_token text not null,
      claim_generation integer not null,
      response_json text not null,
      created_at text not null
    );
    create unique index if not exists reviewer_claim_idem_unique
      on reviewer_invocation_claim_idempotency(principal_id, enrollment_id, client_mutation_id);

    create table if not exists reviewer_invocation_inspections (
      id text primary key,
      invocation_id text not null,
      claim_generation integer not null,
      enrollment_id text not null,
      enrollment_generation integer not null,
      inspection_kind text not null,
      packet_representation text,
      packet_sha256 text,
      external_packet_sha256 text,
      cloud_egress_policy_version text,
      snapshot_ref text,
      relative_path text,
      byte_offset integer,
      byte_length integer,
      total_bytes integer,
      omitted integer not null default 0,
      incomplete integer not null default 0,
      reason text,
      created_at text not null
    );
    create index if not exists reviewer_inv_inspections_inv_gen_idx
      on reviewer_invocation_inspections(invocation_id, claim_generation);

    create table if not exists reviewer_dispatch_attempts (
      id text primary key,
      invocation_id text not null,
      attempt_number integer not null,
      dispatch_idempotency_key text not null,
      transport text not null,
      state text not null,
      claim_token text,
      external_execution_id text,
      external_session_url text,
      http_status integer,
      error_code text,
      error_reason text,
      started_at text not null,
      updated_at text not null
    );
    create unique index if not exists reviewer_dispatch_attempts_inv_num_unique
      on reviewer_dispatch_attempts(invocation_id, attempt_number);
    create index if not exists reviewer_dispatch_attempts_inv_state_idx
      on reviewer_dispatch_attempts(invocation_id, state);

    create table if not exists reviewer_event_deliveries (
      id text primary key,
      invocation_id text not null,
      subscription_id text not null,
      event_id text not null,
      event_type text not null,
      state text not null,
      http_status integer,
      error_code text,
      error_reason text,
      attempts integer not null default 1,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists reviewer_event_deliveries_unique
      on reviewer_event_deliveries(invocation_id, subscription_id, event_id);

    create table if not exists reviewer_transport_configs (
      id text primary key,
      owner_principal_id text not null,
      kind text not null,
      provider_adapter_id text,
      config_json text not null,
      status text not null default 'active',
      created_at text not null,
      updated_at text not null
    );
  `);
}

function migrateExternalReviewerInspectionManifestAndDispatchGenerations(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "reviewer_invocations", "inspection_manifest_json", "text");
  addColumnIfMissing(sqlite, "reviewer_invocations", "inspection_manifest_sha256", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "enrollment_generation", "integer");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "route_epoch", "integer");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "transport_config_revision", "text");
}

function migrateExternalReviewerEgressPolicyShaAndMandatoryManifest(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "reviewer_invocation_inspections", "cloud_egress_policy_sha256", "text");
  addColumnIfMissing(sqlite, "reviewer_invocations", "requires_immutable_inspection_manifest", "integer not null default 0");
}

function migrateExternalExecutionObservationsTable(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists external_execution_observations (
      id text primary key,
      qualification_window_id text not null,
      build_id text not null,
      enrollment_id text not null,
      enrollment_generation integer not null,
      invocation_id text not null,
      authenticated_observer_id text not null,
      observed_execution_started_at text not null,
      observed_invocation_claimed_at text not null,
      observation_kind text not null,
      evidence_stage text not null,
      external_execution_id text,
      notes text,
      created_at text not null
    );
    create index if not exists ext_exec_obs_inv_idx
      on external_execution_observations(invocation_id, enrollment_id, enrollment_generation);
    create index if not exists ext_exec_obs_window_idx
      on external_execution_observations(qualification_window_id, build_id);
  `);
}

function migrateExternalObservationClaimAndDispatchAuthority(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "external_execution_observations", "claim_generation", "integer");
  addColumnIfMissing(sqlite, "external_execution_observations", "authenticated_principal_id", "text");
  addColumnIfMissing(sqlite, "external_execution_observations", "connector_identity", "text");
  addColumnIfMissing(sqlite, "external_execution_observations", "deployment_id", "text");
  addColumnIfMissing(sqlite, "external_execution_observations", "candidate_content_sha256", "text");
  addColumnIfMissing(sqlite, "external_execution_observations", "supporting_evidence_ref", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "transport_config_id", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "credential_ref_id", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "credential_generation", "integer");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "authority_snapshot_json", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "authority_snapshot_sha256", "text");
}

/**
 * Migration 154 (approval-surface recovery):
 * - approval_presentations gains the recovery-lifecycle columns for
 *   K-004: an alternative-surface request channel and a bounded
 *   presentation-recovery deadline. `presentation_unavailable` becomes a
 *   recoverable, retryable state instead of a dead end.
 * - approval_surface_events records bounded attention-delivery observations
 *   (K-001/K-002): each Workspace App resource load or attention-target pulse
 *   is a presentation-delivery observation, consumed by the truthful
 *   approval-surface projection in src/approval-surface.ts.
 */
function migrateApprovalPresentationRecoveryAndSurfaceEvidence(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_presentations", "alternative_surface_requested_at", "text");
  addColumnIfMissing(sqlite, "approval_presentations", "alternative_surface_requested_reason", "text");
  addColumnIfMissing(sqlite, "approval_presentations", "recovery_deadline_at", "text");
  addColumnIfMissing(sqlite, "approval_presentations", "recovery_attempts", "integer not null default 0");
  sqlite.exec(`
    create table if not exists approval_surface_events (
      id text primary key,
      workspace_session_id text not null,
      kind text not null,
      observed_at text not null
    );
    create index if not exists approval_surface_events_workspace_idx
      on approval_surface_events(workspace_session_id, observed_at desc);
  `);
}

/**
 * Migration 155 (K17-005 approval-surface evidence scoping):
 * approval_surface_events rows gain the authenticated observation scope —
 * principal, reviewer context, surface instance, and connection generation —
 * so a workspace-wide positive observation can no longer stand in for proof
 * that the CORRECT conversation-bound surface is reachable.
 */
function migrateApprovalSurfaceEvidenceScoping(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_surface_events", "authenticated_principal_id", "text");
  addColumnIfMissing(sqlite, "approval_surface_events", "reviewer_context_id", "text");
  addColumnIfMissing(sqlite, "approval_surface_events", "surface_instance_id", "text");
  addColumnIfMissing(sqlite, "approval_surface_events", "connection_generation", "text");
}

/**
 * Migration 156 (K17-016 route replacement takeover audit): an explicit,
 * owner-authorized record of every in-flight reviewer-execution takeover
 * during route replacement — which invocation, in which state, with what
 * operator-recorded disposition. Route replacement never silently erases an
 * in-flight provider execution.
 */
function migrateReviewRouteTakeoverAudit(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists review_route_takeovers (
      id text primary key,
      route_id text not null,
      superseded_route_epoch integer not null,
      invocation_id text not null,
      invocation_state text not null,
      disposition text not null,
      authorized_by_principal_id text not null,
      created_at text not null
    );
    create index if not exists review_route_takeovers_route_idx
      on review_route_takeovers(route_id, superseded_route_epoch);
  `);
}

/**
 * Migration 157 (K18-009/K18-010): durable replacement obligations written in
 * the SAME transaction that supersedes a route epoch. Guarantees the
 * replacement invocation is materialized live (dispatcher/consumer drains
 * pending obligations; startup recovery recovers interrupted ones) — there is
 * never a state where the old invocation is superseded, the replacement route
 * exists, and no reviewer can claim the pending submission.
 */
function migrateReviewerInvocationReplacementObligations(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists reviewer_invocation_replacement_obligations (
      id text primary key,
      route_id text not null,
      new_route_epoch integer not null,
      work_session_id text not null,
      superseded_invocation_id text not null,
      handoff_id text,
      status text not null default 'pending',
      materialized_invocation_id text,
      attempts integer not null default 0,
      last_error text,
      created_at text not null,
      completed_at text
    );
    create index if not exists reviewer_invocation_replacement_obligations_status_idx
      on reviewer_invocation_replacement_obligations(status, created_at);
  `);
}

// K18-022: monotonic durable integer presentation revision. Replaces the
// floating-point timestamp-tolerance CAS mechanism: every mutation of an
// approval_presentation row increments presentation_revision, so CAS
// predicates are exact integers rather than timestamp comparisons.
function migrateApprovalPresentationRevision(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "approval_presentations", "presentation_revision", "integer not null default 0");
  sqlite.exec(`
    create index if not exists approval_presentations_state_revision_idx
      on approval_presentations(state, presentation_revision);
  `);
}

// K20-OBS-2: Subscription lifecycle health, reconnect-safe logical keys,
// CAS-protected recipient deliveries with append-only attempt history,
// explicit delivery timing, and durable dispatch-attempt reconciliation.
function migrateMcpEventsSubscriptionHealthAndDeliveryAuthority(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "logical_key", "text");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "canonical_filter_sha256", "text");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "health", "text not null default 'healthy'");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "consecutive_failures", "integer not null default 0");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "last_successful_delivery_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "last_failure_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "retry_eligible_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "quarantine_reason", "text");
  sqlite.exec(`
    create index if not exists reviewer_event_subs_logical_key_idx
      on reviewer_event_subscriptions(enrollment_id, principal_id, connector_identity, event_type, logical_key, status);
  `);

  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "revision", "integer not null default 0");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "next_eligible_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "send_boundary_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "accepted_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "receiver_observed_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "reconciled_by", "text");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "reconciled_at", "text");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "reconciliation_action", "text");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "reconciliation_note", "text");

  sqlite.exec(`
    create table if not exists reviewer_event_delivery_attempts (
      id text primary key,
      delivery_id text not null,
      invocation_id text not null,
      subscription_id text not null,
      event_id text not null,
      attempt_number integer not null,
      state text not null,
      http_status integer,
      error_code text,
      error_reason text,
      send_boundary_at text,
      accepted_at text,
      next_eligible_at text,
      created_at text not null
    );
    create index if not exists reviewer_event_delivery_attempts_dlv_idx
      on reviewer_event_delivery_attempts(delivery_id, attempt_number);
    create index if not exists reviewer_event_delivery_attempts_inv_idx
      on reviewer_event_delivery_attempts(invocation_id, subscription_id, event_id);
  `);

  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "reconciled_at", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "reconciled_by", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "reconciliation_action", "text");
  addColumnIfMissing(sqlite, "reviewer_dispatch_attempts", "reconciliation_note", "text");

  addColumnIfMissing(sqlite, "external_execution_observations", "event_id", "text");
  addColumnIfMissing(sqlite, "external_execution_observations", "subscription_id", "text");
  addColumnIfMissing(sqlite, "external_execution_observations", "receiver_observed_at", "text");
}

// R21-005, R21-008, R21-009: Enforce durable uniqueness for active logical
// subscriptions, add subscription revision + callback_generation, and record
// delivery_evidence_class + callback_generation on recipient delivery records.
function migrateR21RecipientAuthorityAndSubscriptionUniqueness(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "callback_generation", "integer not null default 1");
  addColumnIfMissing(sqlite, "reviewer_event_subscriptions", "revision", "integer not null default 0");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "callback_generation", "integer not null default 1");
  addColumnIfMissing(sqlite, "reviewer_event_deliveries", "delivery_evidence_class", "text");
  addColumnIfMissing(sqlite, "reviewer_event_delivery_attempts", "callback_generation", "integer not null default 1");
  addColumnIfMissing(sqlite, "reviewer_event_delivery_attempts", "delivery_evidence_class", "text");

  // Conservatively deduplicate any legacy duplicate active logical subscriptions
  // (keeping the most recently updated row active and marking older duplicates
  // revoked — never deleting rows or erasing historical delivery evidence).
  sqlite.exec(`
    update reviewer_event_subscriptions
       set status = 'revoked'
     where status = 'active'
       and logical_key is not null
       and id not in (
         select keep_id from (
           select id as keep_id,
                  row_number() over (
                    partition by enrollment_id, enrollment_generation, principal_id,
                                 connector_identity, event_type,
                                 coalesce(canonical_filter_sha256, ''), logical_key
                    order by updated_at desc, created_at desc, id desc
                  ) as rn
             from reviewer_event_subscriptions
            where status = 'active' and logical_key is not null
         ) where rn = 1
       );
    create unique index if not exists reviewer_event_subs_active_logical_unique
      on reviewer_event_subscriptions(
        enrollment_id,
        enrollment_generation,
        principal_id,
        connector_identity,
        event_type,
        canonical_filter_sha256,
        logical_key
      )
      where status = 'active' and logical_key is not null;
  `);
}

// R23-005: Bind external execution observations to exact delivery attempt and
// callback generation so historical deliveries to callback generation A can
// never be reinterpreted as evidence for callback generation B.
function migrateR23ObservationDeliveryCorrelation(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "external_execution_observations", "callback_generation", "integer");
  addColumnIfMissing(sqlite, "external_execution_observations", "delivery_id", "text");
  addColumnIfMissing(sqlite, "external_execution_observations", "delivery_attempt_id", "text");
}

// O24-001/002/004: Persist exact continuation consumption binding (producing
// run, attempt number, dispatch key, resulting submission) and accepted-dispatch
// reconciliation metadata on continuations.
function migrateO24ContinuationConsumptionAndReconciliation(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "continuations", "consumed_by_run_id", "text");
  addColumnIfMissing(sqlite, "continuations", "consumed_by_attempt_number", "integer");
  addColumnIfMissing(sqlite, "continuations", "consumed_by_dispatch_idempotency_key", "text");
  addColumnIfMissing(sqlite, "continuations", "resulting_submission_id", "text");
  addColumnIfMissing(sqlite, "continuations", "reconciliation_attempt_number", "integer");
  addColumnIfMissing(sqlite, "continuations", "reconciliation_dispatch_key", "text");
  addColumnIfMissing(sqlite, "continuations", "reconciliation_remote_run_id", "text");
  addColumnIfMissing(sqlite, "continuations", "reconciliation_evidence_json", "text");
}

// P0-1..P0-5 & Corrective Review A/C/D: Enforced reviewed-client admission
// presets, server-owned MCP submitting origins, immutable submission-to-origin
// links, durable typed continuation targets, claim-generation fencing,
// per-origin return inbox, non-destructive duplicate-review_id preservation,
// transfer invitations, and host credential exchanges.
function migrateEnforcedMcpReviewOriginsAndReturnInbox(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_sessions", "required_review_target", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_transport", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_provider", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_owner_principal_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_preset_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_preset_revision", "integer");
  addColumnIfMissing(sqlite, "work_sessions", "author_origin_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "active_origin_id", "text");
  addColumnIfMissing(sqlite, "work_sessions", "active_origin_generation", "integer");

  addColumnIfMissing(sqlite, "continuations", "target_kind", "text");
  addColumnIfMissing(sqlite, "continuations", "target_origin_id", "text");
  addColumnIfMissing(sqlite, "continuations", "target_origin_generation", "integer");
  addColumnIfMissing(sqlite, "continuations", "source_submission_id", "text");
  addColumnIfMissing(sqlite, "continuations", "transfer_id", "text");
  addColumnIfMissing(sqlite, "continuations", "claim_generation", "integer not null default 0");
  addColumnIfMissing(sqlite, "continuations", "claim_expires_at", "text");
  addColumnIfMissing(sqlite, "continuations", "migration_conflict_group", "text");

  // Backfill target_kind on pre-v165 continuations strictly from durable
  // authoritative tables — NEVER infer an MCP origin from display labels.
  sqlite.exec(`
    update continuations
       set target_kind = case
         when exists (
           select 1 from scheduled_jobs sj
            where sj.work_session_id = continuations.session_id
              and sj.dispatch_target = 'peer_pull'
         ) then 'peer_pull'
         when exists (
           select 1 from acp_runs ar
            where ar.work_session_id = continuations.session_id
         ) then 'acp_attempt'
         when exists (
           select 1 from work_sessions ws
            where ws.id = continuations.session_id
              and ws.assigned_participant_id is not null
         ) then 'participant'
         else 'legacy_unknown'
       end
     where target_kind is null;
  `);

  sqlite.exec(`
    create table if not exists continuation_migration_conflicts (
      id text primary key,
      review_id text not null,
      continuation_id text not null,
      session_id text not null,
      original_status text not null,
      resulting_submission_id text,
      has_outbox_ref integer not null default 0,
      has_dispatch_attempt_ref integer not null default 0,
      conflict_reason text not null,
      disposition text not null default 'pending_owner_reconciliation',
      preserved_row_json text not null,
      created_at text not null,
      resolved_at text,
      resolved_by text,
      disposition_reason text,
      evidence_refs_json text
    );
    create index if not exists continuation_migration_conflicts_review_idx
      on continuation_migration_conflicts(review_id, disposition);
    create index if not exists continuation_migration_conflicts_session_idx
      on continuation_migration_conflicts(session_id, disposition);

    create table if not exists origin_transfer_invitations (
      id text primary key,
      work_session_id text not null,
      workspace_session_id text not null,
      source_origin_id text not null,
      source_origin_generation integer not null,
      target_principal_id text not null,
      acceptance_secret_hash text not null,
      acceptance_secret_salt text not null,
      accepted_origin_id text,
      accepted_origin_generation integer,
      reason text not null,
      status text not null default 'pending',
      expires_at text not null,
      created_by_principal_id text not null,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists origin_transfer_invitations_session_status_idx
      on origin_transfer_invitations(work_session_id, status);

    create table if not exists origin_credential_exchanges (
      id text primary key,
      origin_id text not null,
      work_session_id text not null,
      binding_generation integer not null,
      principal_id text not null,
      exchange_secret_hash text not null,
      exchange_secret_salt text not null,
      status text not null default 'pending',
      expires_at text not null,
      created_at text not null,
      redeemed_at text
    );
    create index if not exists origin_credential_exchanges_origin_status_idx
      on origin_credential_exchanges(origin_id, status);

    create table if not exists workspace_review_presets (
      id text primary key,
      workspace_project_id text not null,
      workspace_session_id text,
      preset_name text not null default 'default',
      review_target text not null,
      delivery_transport text not null,
      webui_provider text,
      webui_project_binding_id text,
      webui_project_binding_revision integer,
      browser_profile_id text,
      conversation_mode text,
      settlement_mode text,
      max_review_rounds integer not null default 3,
      owner_principal_id text not null,
      owner_context_id text,
      status text not null default 'active',
      revision integer not null default 1,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists workspace_review_presets_project_name_unique
      on workspace_review_presets(workspace_project_id, preset_name);
    create index if not exists workspace_review_presets_status_idx
      on workspace_review_presets(workspace_project_id, status);

    create table if not exists mcp_client_origins (
      id text primary key,
      workspace_session_id text not null,
      work_session_id text not null,
      authenticated_principal_id text not null,
      owner_context_id text,
      connector_instance_id text,
      resume_secret_hash text,
      resume_secret_salt text,
      binding_generation integer not null default 1,
      transport_capabilities_json text not null default '{}',
      declared_harness text,
      declared_provider text,
      declared_model text,
      declared_agent_id text,
      identity_assurance text not null default 'unverified',
      status text not null default 'active',
      rebind_required_reason text,
      created_at text not null,
      updated_at text not null,
      revoked_at text
    );
    create index if not exists mcp_client_origins_session_status_idx
      on mcp_client_origins(work_session_id, status);
    create index if not exists mcp_client_origins_workspace_principal_idx
      on mcp_client_origins(workspace_session_id, authenticated_principal_id);

    create table if not exists submission_origin_links (
      submission_id text primary key,
      work_session_id text not null,
      origin_id text not null,
      binding_generation integer not null,
      review_epoch integer not null,
      snapshot_kind text,
      snapshot_ref text,
      diff_sha256 text,
      report_sha256 text,
      author_label text not null default 'unknown',
      identity_assurance text not null default 'unverified',
      created_at text not null
    );
    create index if not exists submission_origin_links_session_epoch_idx
      on submission_origin_links(work_session_id, review_epoch);

    create table if not exists origin_return_inbox (
      id text primary key,
      kind text not null,
      work_session_id text not null,
      workspace_session_id text not null,
      continuation_id text,
      feedback_id text,
      source_submission_id text,
      review_epoch integer not null default 0,
      verdict text not null,
      destination_origin_id text not null,
      destination_generation integer not null,
      transfer_id text,
      status text not null default 'available',
      claim_generation integer not null default 0,
      claimed_by_origin_id text,
      claimed_at text,
      claim_expires_at text,
      acknowledged_at text,
      resolved_at text,
      resulting_submission_id text,
      allowed_next_actions_json text not null default '[]',
      required_actions_json text not null default '[]',
      prompt_ref text,
      snapshot_kind text,
      snapshot_ref text,
      reviewed_diff_hash text,
      summary_text text,
      wake_attempts integer not null default 0,
      wake_failures integer not null default 0,
      last_wake_error text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists origin_return_inbox_dest_status_idx
      on origin_return_inbox(destination_origin_id, destination_generation, status);
    create index if not exists origin_return_inbox_session_status_idx
      on origin_return_inbox(work_session_id, status);
    create index if not exists origin_return_inbox_cont_idx
      on origin_return_inbox(continuation_id);
    create unique index if not exists origin_return_inbox_cont_dest_unique
      on origin_return_inbox(continuation_id, destination_origin_id, destination_generation)
      where continuation_id is not null;
    create unique index if not exists origin_return_inbox_terminal_dest_unique
      on origin_return_inbox(work_session_id, coalesce(feedback_id, verdict), destination_origin_id, destination_generation, kind)
      where kind = 'terminal_notice';
  `);

  // Corrective Review A: NEVER delete duplicate review_id continuations during
  // migration! Preserve EVERY row with its original ID, relationships, outbox
  // and dispatch-attempt references inside `continuation_migration_conflicts`,
  // quarantine the group against automatic dispatch/approval/rerouting, and
  // enforce strict 1-to-1 uniqueness on all clean rows (`migration_conflict_group is null`).
  const duplicateGroups = sqlite.prepare(`
    select review_id as reviewId, count(*) as cnt
      from continuations
     group by review_id
    having count(*) > 1
  `).all() as Array<{ reviewId: string; cnt: number }>;

  const nowIso = new Date().toISOString();
  const hasOutboxStmt = sqlite.prepare("select 1 from dispatch_outbox where aggregate_id = ? limit 1");
  const hasAttemptStmt = sqlite.prepare("select 1 from acp_run_dispatch_attempts where dispatch_idempotency_key = ? limit 1");
  const markConflictStmt = sqlite.prepare("update continuations set migration_conflict_group = ? where id = ?");
  const insertConflictStmt = sqlite.prepare(`
    insert or ignore into continuation_migration_conflicts (
      id, review_id, continuation_id, session_id, original_status,
      resulting_submission_id, has_outbox_ref, has_dispatch_attempt_ref,
      conflict_reason, disposition, preserved_row_json, created_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_owner_reconciliation', ?, ?)
  `);
  const wsLookupStmt = sqlite.prepare("select workspace_session_id as wsId from work_sessions where id = ? limit 1");
  const insertQuarantineStmt = sqlite.prepare(`
    insert or ignore into origin_return_inbox (
      id, kind, work_session_id, workspace_session_id, continuation_id,
      feedback_id, review_epoch, verdict, destination_origin_id, destination_generation,
      status, claim_generation, allowed_next_actions_json, required_actions_json,
      prompt_ref, summary_text, created_at, updated_at
    ) values (?, 'continuation', ?, ?, ?, ?, ?, ?, 'quarantined:migration_conflict', 0, 'quarantined', 0, '[]', '[]', ?, ?, ?, ?)
  `);

  for (const group of duplicateGroups) {
    const conflictGroupKey = `dup:${group.reviewId}`;
    const rows = sqlite.prepare("select * from continuations where review_id = ? order by created_at asc, id asc")
      .all(group.reviewId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const contId = String(row.id);
      const sessionId = String(row.session_id);
      const originalStatus = String(row.status ?? "pending");
      const resultingSubId = row.resulting_submission_id ? String(row.resulting_submission_id) : null;
      const dispatchKey = row.consumed_by_dispatch_idempotency_key
        ? String(row.consumed_by_dispatch_idempotency_key)
        : row.reconciliation_dispatch_key
          ? String(row.reconciliation_dispatch_key)
          : null;
      let hasOutbox = 0;
      try { hasOutbox = hasOutboxStmt.get(contId) ? 1 : 0; } catch { /* bare schema */ }
      let hasAttempt = 0;
      if (dispatchKey) {
        try { hasAttempt = hasAttemptStmt.get(dispatchKey) ? 1 : 0; } catch { /* bare schema */ }
      }
      markConflictStmt.run(conflictGroupKey, contId);
      const conflictId = `cmc_${createHash("sha256").update(`${group.reviewId}:${contId}`).digest("hex").slice(0, 24)}`;
      insertConflictStmt.run(
        conflictId,
        group.reviewId,
        contId,
        sessionId,
        originalStatus,
        resultingSubId,
        hasOutbox,
        hasAttempt,
        `Duplicate pre-v165 continuations (${group.cnt} rows) share review_id "${group.reviewId}"; preserved without deletion for explicit owner disposition.`,
        JSON.stringify(row),
        nowIso,
      );
      const wsRow = wsLookupStmt.get(sessionId) as { wsId?: string } | undefined;
      insertQuarantineStmt.run(
        `odlv_cmc_${createHash("sha256").update(contId).digest("hex").slice(0, 24)}`,
        sessionId,
        wsRow?.wsId ?? sessionId,
        contId,
        group.reviewId,
        Number(row.review_epoch ?? 1),
        String(row.verdict ?? "changes_requested"),
        contId,
        `Duplicate pre-v165 continuation for review_id "${group.reviewId}" quarantined for owner reconciliation.`,
        nowIso,
        nowIso,
      );
    }
  }

  sqlite.exec(`
    create unique index if not exists continuations_review_id_unique
      on continuations(review_id)
      where migration_conflict_group is null;
  `);
}

/**
 * Schema v166 (Corrective Review 95884e88, Items 2, 3, 4):
 * - Forward-compatible upgrade path from BOTH v164 (via v165) AND disposable
 *   early-v165 candidate databases (e.g. 61619a89c027630c) that lacked the
 *   corrective-review tables/columns.
 * - Adds `work_session_admission_reservations` (durable two-phase admission
 *   recovery) and `origin_transfer_intents` (durable quiescence & transferId
 *   preservation across retries and restarts).
 * - Adds `committed_transfer_id` and `committed_at` on `origin_transfer_invitations`.
 */
function migrateEnforcedMcpReviewRecoveryIntentsAndReconciliation(sqlite: Database.Database): void {
  // Ensure corrective-review columns/tables exist even if an early v165 candidate
  // initialized this disposable database before they were added.
  addColumnIfMissing(sqlite, "work_sessions", "required_route_transport", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_provider", "text");
  addColumnIfMissing(sqlite, "work_sessions", "required_route_owner_principal_id", "text");
  addColumnIfMissing(sqlite, "continuations", "migration_conflict_group", "text");

  sqlite.exec(`
    create table if not exists continuation_migration_conflicts (
      id text primary key,
      review_id text not null,
      continuation_id text not null,
      session_id text not null,
      original_status text not null,
      resulting_submission_id text,
      has_outbox_ref integer not null default 0,
      has_dispatch_attempt_ref integer not null default 0,
      conflict_reason text not null,
      disposition text not null default 'pending_owner_reconciliation',
      preserved_row_json text not null,
      created_at text not null,
      resolved_at text,
      resolved_by text,
      disposition_reason text,
      evidence_refs_json text
    );
    create index if not exists continuation_migration_conflicts_review_idx
      on continuation_migration_conflicts(review_id, disposition);
    create index if not exists continuation_migration_conflicts_session_idx
      on continuation_migration_conflicts(session_id, disposition);

    create table if not exists origin_transfer_invitations (
      id text primary key,
      work_session_id text not null,
      workspace_session_id text not null,
      source_origin_id text not null,
      source_origin_generation integer not null,
      target_principal_id text not null,
      acceptance_secret_hash text not null,
      acceptance_secret_salt text not null,
      accepted_origin_id text,
      accepted_origin_generation integer,
      committed_transfer_id text,
      committed_at text,
      reason text not null,
      status text not null default 'pending',
      expires_at text not null,
      created_by_principal_id text not null,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists origin_transfer_invitations_session_status_idx
      on origin_transfer_invitations(work_session_id, status);

    create table if not exists origin_credential_exchanges (
      id text primary key,
      origin_id text not null,
      work_session_id text not null,
      binding_generation integer not null,
      principal_id text not null,
      exchange_secret_hash text not null,
      exchange_secret_salt text not null,
      status text not null default 'pending',
      expires_at text not null,
      created_at text not null,
      redeemed_at text
    );
    create index if not exists origin_credential_exchanges_origin_status_idx
      on origin_credential_exchanges(origin_id, status);

    create table if not exists work_session_admission_reservations (
      id text primary key,
      workspace_session_id text not null,
      work_session_id text not null,
      origin_id text,
      owner_principal_id text not null,
      owner_context_id text,
      client_mutation_id text,
      request_digest text not null,
      stage text not null default 'reserved',
      planned_route_json text not null,
      route_id text,
      review_thread_id text,
      expires_at text not null,
      owner_instance_id text,
      lease_token text,
      lease_expires_at text,
      last_heartbeat_at text,
      revision integer not null default 0,
      event_delivery_pending integer not null default 0,
      event_delivery_error text,
      pending_event_envelope_json text,
      recovery_attempts integer not null default 0,
      next_retry_at text,
      error_message text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists ws_admission_reservations_stage_idx
      on work_session_admission_reservations(stage, expires_at);
    create index if not exists ws_admission_reservations_session_idx
      on work_session_admission_reservations(work_session_id);
    create index if not exists ws_admission_reservations_owner_mut_idx
      on work_session_admission_reservations(owner_principal_id, client_mutation_id);

    create table if not exists origin_transfer_intents (
      id text primary key,
      work_session_id text not null,
      source_submission_id text not null,
      invitation_id text not null,
      client_mutation_id text,
      from_origin_id text not null,
      from_origin_generation integer not null,
      to_origin_id text not null,
      to_origin_generation integer not null,
      state text not null default 'quiescing_source',
      reason text,
      outstanding_processes_json text not null default '[]',
      context_transfer_packet_json text not null,
      context_transfer_sha256 text not null,
      created_by_principal_id text not null,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists origin_transfer_intents_session_state_idx
      on origin_transfer_intents(work_session_id, state);
    create index if not exists origin_transfer_intents_from_origin_idx
      on origin_transfer_intents(from_origin_id, state);
    create unique index if not exists origin_transfer_intents_active_unique
      on origin_transfer_intents(work_session_id, source_submission_id, invitation_id)
      where state = 'quiescing_source';
  `);

  addColumnIfMissing(sqlite, "origin_transfer_invitations", "committed_transfer_id", "text");
  addColumnIfMissing(sqlite, "origin_transfer_invitations", "committed_at", "text");
  addColumnIfMissing(sqlite, "continuation_migration_conflicts", "disposition_reason", "text");
  addColumnIfMissing(sqlite, "continuation_migration_conflicts", "evidence_refs_json", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "owner_instance_id", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "lease_token", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "lease_expires_at", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "last_heartbeat_at", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "revision", "integer not null default 0");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "event_delivery_pending", "integer not null default 0");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "event_delivery_error", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "pending_event_envelope_json", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "recovery_attempts", "integer not null default 0");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "next_retry_at", "text");

  // Ensure partial unique index on clean rows (if an early v165 DB created a
  // non-partial index without the WHERE clause, replace it cleanly).
  const idxRow = sqlite.prepare(
    "select sql from sqlite_master where type = 'index' and name = 'continuations_review_id_unique'",
  ).get() as { sql?: string | null } | undefined;
  if (idxRow?.sql && !/where\s+migration_conflict_group\s+is\s+null/i.test(idxRow.sql)) {
    sqlite.exec("drop index continuations_review_id_unique;");
  }
  sqlite.exec(`
    create unique index if not exists continuations_review_id_unique
      on continuations(review_id)
      where migration_conflict_group is null;
  `);
}

/**
 * Schema v167 (K166-28, K166-29, K166-33, K166-34):
 * - Persists durable admission reconciliation/quarantine state independently of
 *   transient ownership leases (`reconciliation_state`, `reconciliation_code`,
 *   first/last detection and resolution timestamps).
 * - Adds atomic conditional event-delivery fencing columns (`pending_event_id`,
 *   `event_delivery_revision`) so late delivery failures can never resurrect
 *   already-acknowledged event deliveries.
 * - Adds targeted composite indexes for SQL-side health aggregation and bounded
 *   fair recovery scheduling.
 */
function migrateAdmissionReconciliationQuarantineAndEventFencing(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "pending_event_id", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "event_delivery_revision", "integer not null default 0");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "reconciliation_state", "text not null default 'normal'");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "reconciliation_code", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "reconciliation_first_detected_at", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "reconciliation_last_detected_at", "text");
  addColumnIfMissing(sqlite, "work_session_admission_reservations", "reconciliation_resolved_at", "text");

  // Backfill `pending_event_id` for any existing pending envelope rows.
  const pendingRows = sqlite.prepare(`
    select id, pending_event_envelope_json as envelopeJson
      from work_session_admission_reservations
     where event_delivery_pending = 1
       and pending_event_id is null
       and pending_event_envelope_json is not null
  `).all() as Array<{ id: string; envelopeJson: string }>;
  const updatePendingId = sqlite.prepare(
    "update work_session_admission_reservations set pending_event_id = ? where id = ? and pending_event_id is null",
  );
  for (const row of pendingRows) {
    try {
      const parsed = JSON.parse(row.envelopeJson) as { eventId?: unknown };
      if (typeof parsed?.eventId === "string" && parsed.eventId.length > 0) {
        updatePendingId.run(parsed.eventId, row.id);
      }
    } catch { /* corrupt envelope stays visible to replay health */ }
  }

  sqlite.exec(`
    create index if not exists ws_admission_reservations_recovery_idx
      on work_session_admission_reservations(stage, reconciliation_state, recovery_attempts, updated_at, id);
    create index if not exists ws_admission_reservations_reconcile_idx
      on work_session_admission_reservations(reconciliation_state, stage);
    create index if not exists ws_admission_reservations_event_pending_idx
      on work_session_admission_reservations(event_delivery_pending, stage, updated_at, id);
  `);
}
