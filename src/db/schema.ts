import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

/** Durable per-fragment adapter receipts. The payload is nulled only after a
 * coalesced event-log row commits; event_id and event_log_id remain as an
 * idempotency tombstone/mapping. */
/** Durable one-shot scheduled-job lifecycle. SQLite is authoritative and this
 * row is only created atomically with its recoverable outbox wakeup. */
export const scheduledJobs = sqliteTable("scheduled_jobs", {
  id: text("id").primaryKey(),
  principalId: text("principal_id").notNull(),
  ownerContextId: text("owner_context_id").notNull(),
  projectId: text("project_id").notNull(),
  workspaceRoot: text("workspace_root").notNull(),
  runAt: text("run_at").notNull(),
  instructionJson: text("instruction_json").notNull(),
  executionMode: text("execution_mode").notNull().default("read_only_audit"),
  policySnapshotJson: text("policy_snapshot_json").notNull(),
  agentName: text("agent_name"),
  dispatchTarget: text("dispatch_target").notNull().default("direct_acp"),
  dispatchPeerId: text("dispatch_peer_id"),
  status: text("status").notNull().default("pending"),
  revision: integer("revision").notNull().default(1),
  workSessionId: text("work_session_id"),
  /** Last durable work-session event projected into this job lifecycle. */
  lifecycleEventCursor: integer("lifecycle_event_cursor").notNull().default(0),
  /** Durable cancellation identity and latest worker-state evidence. */
  cancellationRequestId: text("cancellation_request_id"),
  cancellationPreviousStatus: text("cancellation_previous_status"),
  cancellationRequestedAt: text("cancellation_requested_at"),
  cancellationLastAttemptAt: text("cancellation_last_attempt_at"),
  cancellationLastConfirmedState: text("cancellation_last_confirmed_state"),
  /** Active dispatch-attempt fence; cleared when the attempt completes/releases. */
  activeDispatchAttemptId: text("active_dispatch_attempt_id"),
  maxRuntimeMs: integer("max_runtime_ms").notNull(),
  dispatchRetryCount: integer("dispatch_retry_count").notNull().default(0),
  dispatchNextEligibleAt: text("dispatch_next_eligible_at"),
  dispatchLastAttemptedAgent: text("dispatch_last_attempted_agent"),
  dispatchBlockerKind: text("dispatch_blocker_kind"),
  /** Durable retry receipt key; null for tools that omit retry protection. */
  clientMutationId: text("client_mutation_id"),
  requestFingerprint: text("request_fingerprint").notNull().default("{}"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  terminalAt: text("terminal_at"),
  blockedAt: text("blocked_at"),
  operatorInterventionAt: text("operator_intervention_at"),
  lastStateChangedAt: text("last_state_changed_at"),
}, (table) => [
  index("scheduled_jobs_status_due_idx").on(table.status, table.runAt),
  index("scheduled_jobs_owner_idx").on(table.ownerContextId, table.runAt),
  index("scheduled_jobs_owner_cursor_idx").on(table.ownerContextId, table.id),
  index("scheduled_jobs_principal_cursor_idx").on(table.principalId, table.id),
  index("scheduled_jobs_cancellation_idx").on(table.status, table.cancellationLastAttemptAt, table.id),
  uniqueIndex("scheduled_jobs_principal_mutation_unique").on(table.principalId, table.clientMutationId).where(sql`${table.clientMutationId} is not null`),
]);

export type ScheduledJobRow = typeof scheduledJobs.$inferSelect;
export type NewScheduledJobRow = typeof scheduledJobs.$inferInsert;

/** Bounded per-attempt dispatch/execution correlation. */
export const scheduledJobAttempts = sqliteTable("scheduled_job_attempts", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => scheduledJobs.id, { onDelete: "cascade" }),
  dispatchId: text("dispatch_id").notNull(),
  startedAt: text("started_at").notNull(),
  /** First server-authenticated worker start, distinct from scheduler dispatch claim time. */
  executionStartedAt: text("execution_started_at"),
  /** Current active worker segment; null while waiting for a reviewer or terminal result. */
  executionActiveSince: text("execution_active_since"),
  activeRuntimeMs: integer("active_runtime_ms").notNull().default(0),
  executionStoppedAt: text("execution_stopped_at"),
  executionReceiptJson: text("execution_receipt_json"),
  /** Durable artifact-publication receipts from the bounded-write publisher. */
  publicationReceiptsJson: text("publication_receipts_json"),
  /** Durable exponential-backoff for uncertain dispatch reconciliation. */
  reconcileProbeCount: integer("reconcile_probe_count").notNull().default(0),
  nextReconcileAt: text("next_reconcile_at"),
  lastReconcileEvidence: text("last_reconcile_evidence"),
  /** Authenticated result for the latest bound ACP execution attempt. */
  workerExecutionOutcome: text("worker_execution_outcome"),
  workerExecutionAt: text("worker_execution_at"),
  completedAt: text("completed_at"),
  /** External adapter handshake state, distinct from the final worker outcome. */
  transportStatus: text("transport_status").notNull().default("dispatching"),
  dispatcherInstanceId: text("dispatcher_instance_id"),
  leaseExpiresAt: text("lease_expires_at"),
  agentName: text("agent_name"),
  acpRunId: text("acp_run_id"),
  acpDispatchId: text("acp_dispatch_id"),
  acpAttemptNumber: integer("acp_attempt_number"),
  acpRemoteRunId: text("acp_remote_run_id"),
  dispatchFailureClass: text("dispatch_failure_class"),
  dispatchFailureReason: text("dispatch_failure_reason"),
  dispatchProbeResultJson: text("dispatch_probe_result_json"),
  nextEligibleAt: text("next_eligible_at"),
  outcome: text("outcome"),
}, (table) => [
  index("scheduled_job_attempts_job_idx").on(table.jobId, table.startedAt),
]);

export type ScheduledJobAttemptRow = typeof scheduledJobAttempts.$inferSelect;
export type NewScheduledJobAttemptRow = typeof scheduledJobAttempts.$inferInsert;

/** Immutable full worker report keyed by the scheduled logical job and ACP run. */
export const scheduledJobReports = sqliteTable("scheduled_job_reports", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => scheduledJobs.id, { onDelete: "cascade" }),
  runId: text("run_id").notNull(),
  reportSha256: text("report_sha256").notNull(),
  reportText: text("report_text").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  uniqueIndex("scheduled_job_reports_job_run_unique").on(table.jobId, table.runId),
  index("scheduled_job_reports_hash_idx").on(table.jobId, table.reportSha256),
]);

export type ScheduledJobReportRow = typeof scheduledJobReports.$inferSelect;

/** Durable single-flight record and immutable report for reviewer-run scheduled verification. */
export const scheduledJobVerifications = sqliteTable("scheduled_job_verifications", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => scheduledJobs.id, { onDelete: "cascade" }),
  requestKey: text("request_key").notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  clientMutationId: text("client_mutation_id"),
  executionIdentity: text("execution_identity").notNull().unique(),
  workSessionId: text("work_session_id").notNull(),
  submissionId: text("submission_id").notNull(),
  reviewEpoch: integer("review_epoch").notNull(),
  snapshotKind: text("snapshot_kind").notNull(),
  snapshotRef: text("snapshot_ref").notNull(),
  commandFingerprint: text("command_fingerprint").notNull(),
  policyFingerprint: text("policy_fingerprint").notNull(),
  status: text("status").notNull().default("running"),
  deadlineAt: text("deadline_at").notNull(),
  reportSha256: text("report_sha256"),
  reportText: text("report_text"),
  failureReason: text("failure_reason"),
  createdAt: text("created_at").notNull(),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at"),
}, (table) => [
  uniqueIndex("scheduled_job_verifications_request_unique").on(table.jobId, table.requestKey),
  uniqueIndex("scheduled_job_verifications_active_identity_unique").on(
    table.jobId,
    table.workSessionId,
    table.submissionId,
    table.reviewEpoch,
    table.snapshotKind,
    table.snapshotRef,
    table.commandFingerprint,
    table.policyFingerprint,
  ).where(sql`${table.status} = 'running'`),
  index("scheduled_job_verifications_current_idx").on(table.jobId, table.submissionId, table.reviewEpoch, table.createdAt),
  index("scheduled_job_verifications_status_deadline_idx").on(table.status, table.deadlineAt, table.id),
  index("scheduled_job_verifications_hash_idx").on(table.jobId, table.reportSha256),
]);

export type ScheduledJobVerificationRow = typeof scheduledJobVerifications.$inferSelect;

/** Retryable finalization obligations for worker output after an authenticated terminal lifecycle event. */
export const scheduledJobReportFinalizations = sqliteTable("scheduled_job_report_finalizations", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => scheduledJobs.id, { onDelete: "cascade" }),
  runId: text("run_id").notNull(),
  attemptNumber: integer("attempt_number").notNull(),
  eventId: text("event_id").notNull(),
  status: text("status").notNull().default("pending"),
  reportText: text("report_text"),
  reportSha256: text("report_sha256"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("scheduled_job_report_finalizations_attempt_unique").on(table.jobId, table.runId, table.attemptNumber),
  index("scheduled_job_report_finalizations_pending_idx").on(table.status, table.updatedAt, table.id),
]);

export type ScheduledJobReportFinalizationRow = typeof scheduledJobReportFinalizations.$inferSelect;

export const telemetryIngress = sqliteTable("telemetry_ingress", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  eventId: text("event_id").notNull().unique(),
  sessionId: text("session_id").notNull(),
  workspaceSessionId: text("workspace_session_id"),
  type: text("type").notNull(),
  payloadJson: text("payload_json"),
  payloadSha256: text("payload_sha256").notNull(),
  publish: integer("publish", { mode: "boolean" }).notNull().default(true),
  status: text("status").notNull().default("pending"),
  eventLogId: text("event_log_id"),
  receivedAt: text("received_at").notNull(),
  committedAt: text("committed_at"),
}, (table) => [
  index("telemetry_ingress_pending_idx").on(table.status, table.sequence),
  index("telemetry_ingress_session_idx").on(table.sessionId, table.status, table.sequence),
  index("telemetry_ingress_event_log_idx").on(table.eventLogId),
  index("telemetry_ingress_retention_idx").on(table.status, table.committedAt, table.sequence),
]);

export const workspaceProjects = sqliteTable("workspace_projects", {
  id: text("id").primaryKey(),
  canonicalRoot: text("canonical_root").notNull(),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at").notNull(),
}, (table) => [
  uniqueIndex("workspace_projects_root_unique").on(table.canonicalRoot),
]);

export const workspaceSessions = sqliteTable("workspace_sessions", {
  id: text("id").primaryKey(),
  projectId: text("project_id"),
  root: text("root").notNull(),
  status: text("status").notNull().default("active"),
  mode: text("mode").notNull().default("checkout"),
  sourceRoot: text("source_root"),
  baseRef: text("base_ref"),
  baseSha: text("base_sha"),
  managed: text("managed").notNull().default("false"),
  retiredAt: text("retired_at"),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at").notNull(),
}, (table) => [
  index("workspace_sessions_root_idx").on(table.root, table.lastUsedAt),
  index("workspace_sessions_status_idx").on(table.status, table.lastUsedAt),
]);

export const loadedAgentFiles = sqliteTable("loaded_agent_files", {
  workspaceSessionId: text("workspace_session_id")
    .notNull()
    .references(() => workspaceSessions.id, { onDelete: "cascade" }),
  path: text("path").notNull(),
  contentHash: text("content_hash").notNull(),
  content: text("content").notNull(),
  loadedAt: text("loaded_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.workspaceSessionId, table.path] }),
  index("loaded_agent_files_path_idx").on(table.path),
]);

export const oauthClients = sqliteTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientJson: text("client_json").notNull(),
  issuedAt: integer("issued_at").notNull(),
});

export const oauthAccessTokens = sqliteTable("oauth_access_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  clientId: text("client_id").notNull().references(() => oauthClients.clientId, { onDelete: "cascade" }),
  scopesJson: text("scopes_json").notNull(),
  expiresAt: integer("expires_at").notNull(),
  resource: text("resource"),
});

export const oauthRefreshTokens = sqliteTable("oauth_refresh_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  clientId: text("client_id").notNull().references(() => oauthClients.clientId, { onDelete: "cascade" }),
  scopesJson: text("scopes_json").notNull(),
  expiresAt: integer("expires_at").notNull(),
  resource: text("resource"),
});

/** Durable client-side mutation identity. A response loss must never cause a
 * reconnecting WebUI to execute the same logical mutation twice. */
export const clientMutationReceipts = sqliteTable("client_mutation_receipts", {
  principalId: text("principal_id").notNull(),
  operation: text("operation").notNull(),
  clientMutationId: text("client_mutation_id").notNull(),
  requestHash: text("request_hash").notNull(),
  status: text("status").notNull().default("pending"),
  resultJson: text("result_json"),
  executionId: text("execution_id"),
  runtimeGenerationId: text("runtime_generation_id"),
  acquiredAt: text("acquired_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.principalId, table.operation, table.clientMutationId] }),
  index("client_mutation_receipts_updated_idx").on(table.updatedAt),
]);

/** Immutable authoritative provenance linking a browser delivery to its committed outcome. */
export const deliverySettlementCommits = sqliteTable("delivery_settlement_commits", {
  deliveryId: text("delivery_id").primaryKey(),
  protocol: text("protocol").notNull(),
  authorityKind: text("authority_kind").notNull().default("authenticated_reviewer"),
  principalId: text("principal_id").notNull(),
  connectorIdentity: text("connector_identity"),
  provider: text("provider"),
  settlementMode: text("settlement_mode"),
  capabilitySha256: text("capability_sha256"),
  normalizedRequestSha256: text("normalized_request_sha256").notNull(),
  resourceId: text("resource_id").notNull(),
  workSessionId: text("work_session_id").notNull(),
  routeId: text("route_id"),
  routeEpoch: integer("route_epoch").notNull(),
  outcomeId: text("outcome_id").notNull(),
  resultJson: text("result_json").notNull(),
  committedAt: text("committed_at").notNull(),
}, (table) => [
  index("delivery_settlement_commits_session_idx").on(table.workSessionId, table.protocol, table.committedAt),
]);

export const workspaceGoals = sqliteTable(
  "workspace_goals",
  {
    workspaceSessionId: text("workspace_session_id")
      .primaryKey()
      .references(() => workspaceSessions.id, { onDelete: "cascade" }),
    goalId: text("goal_id").notNull(),
    objective: text("objective").notNull(),
    status: text("status", { enum: ["active", "blocked", "complete"] }).notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    completedAt: text("completed_at"),
  },
  (table) => [
    index("workspace_goals_goal_id_idx").on(table.goalId),
    index("workspace_goals_status_idx").on(table.status, table.updatedAt),
  ],
);

export type WorkspaceSessionRow = typeof workspaceSessions.$inferSelect;
export type NewWorkspaceSessionRow = typeof workspaceSessions.$inferInsert;
export type WorkspaceGoalRow = typeof workspaceGoals.$inferSelect;
export type LoadedAgentFileRow = typeof loadedAgentFiles.$inferSelect;
export type NewLoadedAgentFileRow = typeof loadedAgentFiles.$inferInsert;

export const workSessions = sqliteTable("work_sessions", {
  id: text("id").primaryKey(),
  projectId: text("project_id"),
  workspaceSessionId: text("workspace_session_id")
    .notNull()
    .references(() => workspaceSessions.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("in_progress"),
  runtimeState: text("runtime_state").notNull().default("pending"),
  runtimeClassifiedAt: text("runtime_classified_at"),
  completionPolicy: text("completion_policy").notNull().default("agent_completion"),
  workflowMode: text("workflow_mode").notNull().default("direct"),
  reviewEpoch: integer("review_epoch").notNull().default(0),
  submittedBy: text("submitted_by").notNull(),
  /** Trusted conversation/transport owner that created this durable session. */
  ownerContextId: text("owner_context_id"),
  /** Durable authenticated principal for reconnect-stable job ownership. */
  principalId: text("principal_id"),
  /** Server-issued installation identity (state-owner stateId) at creation.
   * Authenticated by the state-directory ownership fence, never self-asserted. */
  installationId: text("installation_id"),
  title: text("title"),
  taskKind: text("task_kind"),
  taskContractJson: text("task_contract_json"),
  auditCoverageJson: text("audit_coverage_json"),
  lastConsumedFeedbackId: text("last_consumed_feedback_id"),
  lastConsumedReviewEpoch: integer("last_consumed_review_epoch").notNull().default(0),
  /** Federated delegation lineage & immutable task persistence (Section 14, migrations 145-146). */
  parentWorkSessionId: text("parent_work_session_id"),
  rootWorkSessionId: text("root_work_session_id"),
  delegationDepth: integer("delegation_depth").notNull().default(0),
  delegatingParticipantId: text("delegating_participant_id"),
  assignedParticipantId: text("assigned_participant_id"),
  delegationBudgetJson: text("delegation_budget_json"),
  delegationRuntimeBudgetMs: integer("delegation_runtime_budget_ms"),
  rootDeadlineAt: text("root_deadline_at"),
  maxConcurrentSubtasks: integer("max_concurrent_subtasks"),
  taskText: text("task_text"),
  taskSha256: text("task_sha256"),
  baselineSnapshotKind: text("baseline_snapshot_kind"),
  baselineSnapshotRef: text("baseline_snapshot_ref"),
  requiredReviewTarget: text("required_review_target"),
  requiredRouteId: text("required_route_id"),
  requiredRouteTransport: text("required_route_transport"),
  requiredRouteProvider: text("required_route_provider"),
  requiredRouteOwnerPrincipalId: text("required_route_owner_principal_id"),
  requiredRoutePresetId: text("required_route_preset_id"),
  requiredRoutePresetRevision: integer("required_route_preset_revision"),
  authorOriginId: text("author_origin_id"),
  activeOriginId: text("active_origin_id"),
  activeOriginGeneration: integer("active_origin_generation"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  /** Immutable moment the session reached a terminal status. Drives snapshot
   * retention (GC ages terminal snapshots from this, never from updated_at or
   * manifest mtime). Backfilled from updated_at for pre-existing rows. */
  terminalAt: text("terminal_at"),
}, (table) => [
  index("work_sessions_workspace_idx").on(table.workspaceSessionId, table.updatedAt),
  index("work_sessions_status_idx").on(table.status, table.updatedAt),
]);

export const workSessionSubmissions = sqliteTable("work_session_submissions", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  submissionNumber: integer("submission_number").notNull(),
  diff: text("diff"),
  diffSha256: text("diff_sha256"),
  /** Structured file metadata captured by the checkpoint layer. */
  filesJson: text("files_json"),
  /** JSON CheckpointCoverage: structured-mutation paths the review checkpoint
   * could not represent, so reviewers see the blind spot and an ordinary
   * approval is refused until explicitly accepted. Null = fully covered. */
  coverageJson: text("coverage_json"),
  /** Explicit three-state assessment; legacy missing data migrates to unknown. */
  coverageStatus: text("coverage_status", { enum: ["complete", "incomplete", "unknown"] }).notNull().default("unknown"),
  /** Exact working-tree snapshot commit the diff was captured against. Bound to
   * the submission so approval can require the workspace to still equal this
   * tree (fixes stale-approval after a concurrent submission in the same
   * workspace). Legacy compatibility only; new rows use snapshotKind/ref. */
  snapshotCommit: text("snapshot_commit"),
  snapshotKind: text("snapshot_kind"),
  snapshotRef: text("snapshot_ref"),
  reviewEpoch: integer("review_epoch").notNull().default(1),
  message: text("message"),
  summaryJson: text("summary_json"),
  status: text("status").notNull().default("pending"),
  producerRunId: text("producer_run_id"),
  producerAttemptNumber: integer("producer_attempt_number"),
  producerDispatchIdempotencyKey: text("producer_dispatch_idempotency_key"),
  producerAgentId: text("producer_agent_id"),
  producerExecutionIdentitySha256: text("producer_execution_identity_sha256"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("wss_work_session_idx").on(table.workSessionId, table.submissionNumber),
  uniqueIndex("work_session_submission_number_unique").on(table.workSessionId, table.submissionNumber),
  index("wss_filesystem_snapshot_roots_idx").on(table.snapshotRef, table.workSessionId)
    .where(sql`${table.snapshotKind} = 'filesystem' and ${table.snapshotRef} is not null`),
]);

export const workSessionFeedback = sqliteTable("work_session_feedback", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  submissionId: text("submission_id")
    .notNull()
    .references(() => workSessionSubmissions.id, { onDelete: "cascade" }),
  verdict: text("verdict").notNull(),
  comments: text("comments"),
  filesJson: text("files_json"),
  requiredActionsJson: text("required_actions_json"),
  allowedNextActionsJson: text("allowed_next_actions_json"),
  reviewerId: text("reviewer_id"),
  completionReportSha256: text("completion_report_sha256"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  uniqueIndex("work_session_feedback_submission_unique").on(table.submissionId),
  index("work_session_feedback_session_created_idx").on(table.workSessionId, table.createdAt),
]);

export const workSessionToolEvents = sqliteTable("work_session_tool_events", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  workspaceSessionId: text("workspace_session_id"),
  tool: text("tool").notNull(),
  inputJson: text("input_json").notNull(),
  outputSummary: text("output_summary"),
  path: text("path"),
  success: integer("success").notNull().default(1),
  elapsedMs: integer("elapsed_ms").notNull().default(0),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("wste_work_session_idx").on(table.workSessionId, table.createdAt, table.id),
]);

export type WorkSessionRow = typeof workSessions.$inferSelect;
export type NewWorkSessionRow = typeof workSessions.$inferInsert;

export const workspaceLeases = sqliteTable("workspace_leases", {
  canonicalRoot: text("canonical_root").primaryKey(),
  workspaceSessionId: text("workspace_session_id")
    .notNull()
    .references(() => workspaceSessions.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  leaseKind: text("lease_kind").notNull().default("modify"),
  ownerInstanceId: text("owner_instance_id").notNull(),
  leaseNonce: text("lease_nonce").notNull().default("legacy"),
  acquiredAt: text("acquired_at").notNull(),
  heartbeatAt: text("heartbeat_at").notNull(),
  expiresAt: text("expires_at").notNull(),
}, (table) => [
  index("workspace_leases_session_idx").on(table.workSessionId),
  index("workspace_leases_expires_idx").on(table.expiresAt),
]);

export type WorkspaceLeaseRow = typeof workspaceLeases.$inferSelect;
export type NewWorkspaceLeaseRow = typeof workspaceLeases.$inferInsert;

export type WorkSessionSubmissionRow = typeof workSessionSubmissions.$inferSelect;
export type NewWorkSessionSubmissionRow = typeof workSessionSubmissions.$inferInsert;
export type WorkSessionFeedbackRow = typeof workSessionFeedback.$inferSelect;
export type NewWorkSessionFeedbackRow = typeof workSessionFeedback.$inferInsert;
export type WorkSessionToolEventRow = typeof workSessionToolEvents.$inferSelect;
export type NewWorkSessionToolEventRow = typeof workSessionToolEvents.$inferInsert;

export const agentRegistry = sqliteTable("agent_registry", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  description: text("description"),
  publicKey: text("public_key"),
  capabilitiesJson: text("capabilities_json"),
  tags: text("tags"),
  role: text("role"),
  /** P1 #11: sha256 of the per-agent opaque credential (never the raw secret). */
  agentCredentialHash: text("agent_credential_hash"),
  /** Validated, non-secret adapter identity (e.g. provider/model/config SHA). */
  runtimeMetadataJson: text("runtime_metadata_json"),
  runtimeMetadataSha256: text("runtime_metadata_sha256"),
  lastHeartbeat: text("last_heartbeat").notNull(),
  createdAt: text("created_at").notNull(),
  ttlSeconds: integer("ttl_seconds").notNull().default(60),
}, (table) => [
  uniqueIndex("agent_registry_name_unique").on(table.name),
  index("agent_registry_heartbeat_idx").on(table.lastHeartbeat),
]);

export const acpRuns = sqliteTable("acp_runs", {
  runId: text("run_id").primaryKey(),
  agentName: text("agent_name").notNull(),
  agentId: text("agent_id"),
  workspaceSessionId: text("workspace_session_id"),
  workSessionId: text("work_session_id"),
  remoteRunId: text("remote_run_id"),
  attemptNumber: integer("attempt_number").notNull().default(1),
  /** Server-owned execution authority, persisted before the adapter request. */
  scheduledExecutionMode: text("scheduled_execution_mode"),
  status: text("status").notNull().default("created"),
  inputTask: text("input_task"),
  inputTaskSha256: text("input_task_sha256"),
  inputPreview: text("input_preview"),
  outputPreview: text("output_preview"),
  outputJson: text("output_json"),
  reportDeliveryState: text("report_delivery_state"),
  reportDeliveredBytes: integer("report_delivered_bytes"),
  reportDeliveredRangesJson: text("report_delivered_ranges_json"),
  reportAcknowledgedSha256: text("report_acknowledged_sha256"),
  errorMessage: text("error_message"),
  webhookUrl: text("webhook_url"),
  webhookDelivered: integer("webhook_delivered").notNull().default(0),
  lastHeartbeatAt: text("last_heartbeat_at"),
  workerLeaseUntil: text("worker_lease_until"),
  createdAt: text("created_at").notNull(),
  finishedAt: text("finished_at"),
}, (table) => [
  index("acp_runs_status_idx").on(table.status, table.createdAt),
  index("acp_runs_workspace_idx").on(table.workspaceSessionId),
  uniqueIndex("acp_runs_one_logical_run_per_session")
    .on(table.workSessionId)
    .where(sql`${table.workSessionId} is not null`),
]);

/** One durable idempotency identity for each outbound ACP execution attempt. */
export const acpRunDispatchAttempts = sqliteTable("acp_run_dispatch_attempts", {
  dispatchIdempotencyKey: text("dispatch_idempotency_key").primaryKey(),
  runId: text("run_id").notNull().references(() => acpRuns.runId, { onDelete: "cascade" }),
  agentId: text("agent_id"),
  attemptNumber: integer("attempt_number").notNull(),
  remoteRunId: text("remote_run_id"),
  status: text("status").notNull().default("dispatching"),
  executionIdentityJson: text("execution_identity_json"),
  executionIdentitySha256: text("execution_identity_sha256"),
  executionIdentitySource: text("execution_identity_source"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("acp_run_dispatch_attempts_run_attempt_unique").on(table.runId, table.attemptNumber),
  index("acp_run_dispatch_attempts_run_idx").on(table.runId, table.attemptNumber),
]);

/**
 * Durable initial-dispatch reservations (migration 119): one logical
 * initial dispatch intent (authenticated owner + workspace +
 * clientMutationId) binds to exactly one work session, so a lost initial
 * response is recoverable without a duplicate session/dispatch.
 */
export const initialDispatchReservations = sqliteTable("initial_dispatch_reservations", {
  reservationKey: text("reservation_key").primaryKey(),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  taskFingerprint: text("task_fingerprint").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("initial_dispatch_reservations_session_idx").on(table.workSessionId),
]);

export const agentWebhookQueue = sqliteTable("agent_webhook_queue", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull().references(() => acpRuns.runId, { onDelete: "cascade" }),
  targetUrl: text("target_url").notNull(),
  payloadJson: text("payload_json").notNull(),
  status: text("status").notNull().default("pending"),
  retryCount: integer("retry_count").notNull().default(0),
  maxRetries: integer("max_retries").notNull().default(3),
  lastError: text("last_error"),
  claimedBy: text("claimed_by"),
  claimExpiresAt: text("claim_expires_at"),
  createdAt: text("created_at").notNull(),
  nextRetryAt: text("next_retry_at"),
}, (table) => [
  index("webhook_queue_status_idx").on(table.status, table.nextRetryAt),
  index("webhook_queue_claim_idx").on(table.status, table.claimExpiresAt),
]);

export type AgentRegistryRow = typeof agentRegistry.$inferSelect;
export type NewAgentRegistryRow = typeof agentRegistry.$inferInsert;
export type AcpRunRow = typeof acpRuns.$inferSelect;
export type NewAcpRunRow = typeof acpRuns.$inferInsert;
export type AgentWebhookQueueRow = typeof agentWebhookQueue.$inferSelect;
export type NewAgentWebhookQueueRow = typeof agentWebhookQueue.$inferInsert;

export const continuations = sqliteTable("continuations", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  reviewId: text("review_id").notNull(),
  feedbackEventId: text("feedback_event_id").notNull(),
  reviewEpoch: integer("review_epoch").notNull().default(1),
  verdict: text("verdict").notNull(),
  requiredActionsJson: text("required_actions_json").notNull().default("[]"),
  allowedNextActionsJson: text("allowed_next_actions_json").notNull().default("[]"),
  allowedNextActionsSource: text("allowed_next_actions_source").notNull().default("legacy_unspecified"),
  reviewedDiffHash: text("reviewed_diff_hash"),
  feedbackSummary: text("feedback_summary"),
  resumeInstructions: text("resume_instructions"),
  status: text("status").notNull().default("pending"),
  target: text("target"),
  claimOwner: text("claim_owner"),
  claimedAt: text("claimed_at"),
  promptText: text("prompt_text").notNull(),
  createdAt: text("created_at").notNull(),
  deliveredAt: text("delivered_at"),
  consumedAt: text("consumed_at"),
  consumedByRunId: text("consumed_by_run_id"),
  consumedByAttemptNumber: integer("consumed_by_attempt_number"),
  consumedByDispatchIdempotencyKey: text("consumed_by_dispatch_idempotency_key"),
  resultingSubmissionId: text("resulting_submission_id"),
  reconciliationAttemptNumber: integer("reconciliation_attempt_number"),
  reconciliationDispatchKey: text("reconciliation_dispatch_key"),
  reconciliationRemoteRunId: text("reconciliation_remote_run_id"),
  reconciliationEvidenceJson: text("reconciliation_evidence_json"),
  targetKind: text("target_kind"),
  targetOriginId: text("target_origin_id"),
  targetOriginGeneration: integer("target_origin_generation"),
  sourceSubmissionId: text("source_submission_id"),
  transferId: text("transfer_id"),
  claimGeneration: integer("claim_generation").notNull().default(0),
  claimExpiresAt: text("claim_expires_at"),
  migrationConflictGroup: text("migration_conflict_group"),
}, (table) => [
  index("continuations_session_status_idx").on(table.sessionId, table.status),
  index("continuations_status_idx").on(table.status, table.createdAt),
]);

export type ContinuationRow = typeof continuations.$inferSelect;
export type NewContinuationRow = typeof continuations.$inferInsert;

export const policyApprovalRequests = sqliteTable("policy_approval_requests", {
  id: text("id").primaryKey(),
  principalId: text("principal_id").notNull(),
  workspaceId: text("workspace_session_id").notNull(),
  workSessionId: text("work_session_id"),
  tool: text("tool").notNull(),
  path: text("path"),
  command: text("command"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("policy_approval_requests_workspace_idx").on(table.workspaceId, table.createdAt),
]);

export const policyApprovalGrants = sqliteTable("policy_approval_grants", {
  id: text("id").primaryKey(),
  principalId: text("principal_id").notNull(),
  scope: text("scope").notNull(),
  scopeId: text("scope_id").notNull(),
  approvalKey: text("approval_key").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
  revokedAt: text("revoked_at"),
  reviewerId: text("reviewer_id"),
}, (table) => [
  index("policy_approval_grants_principal_idx").on(
    table.principalId, table.scope, table.scopeId, table.approvalKey,
  ),
  index("policy_approval_grants_terminal_recovery_idx").on(
    table.scope, table.revokedAt, table.scopeId, table.expiresAt,
  ),
]);

export type PolicyApprovalRequestRow = typeof policyApprovalRequests.$inferSelect;
export type NewPolicyApprovalRequestRow = typeof policyApprovalRequests.$inferInsert;
export type PolicyApprovalGrantRow = typeof policyApprovalGrants.$inferSelect;
export type NewPolicyApprovalGrantRow = typeof policyApprovalGrants.$inferInsert;

export const approvalRequests = sqliteTable("approval_requests", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  workspaceSessionId: text("workspace_session_id").notNull(),
  workSessionId: text("work_session_id"),
  ownerContextId: text("owner_context_id"),
  runId: text("run_id"),
  agentId: text("agent_id"),
  principalId: text("principal_id"),
  approvalKey: text("approval_key"),
  operationHash: text("operation_hash"),
  commandDigest: text("command_digest"),
  mcpSessionId: text("mcp_session_id"),
  mcpRequestId: text("mcp_request_id"),
  waiterKey: text("waiter_key"),
  liveWaiterId: text("live_waiter_id"),
  origin: text("origin"),
  conversationId: text("conversation_id"),
  orphanedAt: text("orphaned_at"),
  reattachDeadline: text("reattach_deadline"),
  title: text("title").notNull(),
  description: text("description"),
  risk: text("risk"),
  tool: text("tool"),
  command: text("command"),
  path: text("path"),
  optionsJson: text("options_json").notNull(),
  status: text("status").notNull().default("pending"),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
  resolvedAt: text("resolved_at"),
  resolutionJson: text("resolution_json"),
  consumedAt: text("consumed_at"),
  /** K-REV-028A: requester credential fence captured at row creation. */
  requesterCredentialGeneration: integer("requester_credential_generation"),
}, (table) => [
  index("approval_requests_workspace_status_idx").on(table.workspaceSessionId, table.status, table.createdAt),
  index("approval_requests_work_session_status_idx").on(table.workSessionId, table.status, table.createdAt),
  index("approval_requests_run_idx").on(table.runId, table.createdAt),
  index("approval_requests_status_expiry_idx").on(table.status, table.expiresAt),
  index("approval_requests_waiter_consumed_idx").on(table.waiterKey, table.status, table.consumedAt),
  index("approval_requests_direct_operation_idx").on(table.principalId, table.workspaceSessionId, table.ownerContextId, table.operationHash, table.status, table.consumedAt),
]);

export type ApprovalRequestRow = typeof approvalRequests.$inferSelect;
export type NewApprovalRequestRow = typeof approvalRequests.$inferInsert;

export const approvalPresentations = sqliteTable("approval_presentations", {
  approvalId: text("approval_id").primaryKey().references(() => approvalRequests.id, { onDelete: "cascade" }),
  state: text("state").notNull().default("pending"),
  deliveryCorrelationId: text("delivery_correlation_id"),
  deliveryRequestedAt: text("delivery_requested_at"),
  presentedAt: text("presented_at"),
  presentationCorrelationId: text("presentation_correlation_id"),
  uiGeneration: text("ui_generation"),
  reviewerContextId: text("reviewer_context_id"),
  acknowledgedAt: text("acknowledged_at"),
  decisionCommittedAt: text("decision_committed_at"),
  expiredAt: text("expired_at"),
  unavailableReason: text("unavailable_reason"),
  alternativeSurfaceRequestedAt: text("alternative_surface_requested_at"),
  alternativeSurfaceRequestedReason: text("alternative_surface_requested_reason"),
  recoveryDeadlineAt: text("recovery_deadline_at"),
  recoveryAttempts: integer("recovery_attempts").notNull().default(0),
  missingAttempts: integer("missing_attempts").notNull().default(0),
  staleAttempts: integer("stale_attempts").notNull().default(0),
  unauthorizedAttempts: integer("unauthorized_attempts").notNull().default(0),
  unpresentedAttempts: integer("unpresented_attempts").notNull().default(0),
  // K18-022: monotonic durable integer revision — the exact CAS predicate
  // for takeover and recovery; replaces timestamp-tolerance comparisons.
  presentationRevision: integer("presentation_revision").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("approval_presentations_state_idx").on(table.state, table.updatedAt),
  index("approval_presentations_reviewer_idx").on(table.reviewerContextId, table.state),
]);

export type ApprovalPresentationRow = typeof approvalPresentations.$inferSelect;
export type NewApprovalPresentationRow = typeof approvalPresentations.$inferInsert;

// v13: dispatch outbox for durable auto-resume
export const dispatchOutbox = sqliteTable("dispatch_outbox", {
  id: text("id").primaryKey(),
  eventType: text("event_type").notNull(),
  aggregateId: text("aggregate_id").notNull(),
  aggregateRevision: integer("aggregate_revision").notNull().default(0),
  payloadJson: text("payload_json").notNull().default("{}"),
  status: text("status").notNull().default("pending"),
  /** Claim odometer — bumped every time claimNext() hands this row to a worker.
   * Observability only; NOT the dead-letter trigger (see failureCount). */
  attemptCount: integer("attempt_count").notNull().default(0),
  /** Genuine dispatch failures (markFailed). Drives backoff + dead-lettering. */
  failureCount: integer("failure_count").notNull().default(0),
  availableAt: text("available_at").notNull(),
  claimedBy: text("claimed_by"),
  claimExpiresAt: text("claim_expires_at"),
  /** Fencing token minted by the successful claimNext() CAS. Every claimed
   * transition must present this exact token; a stale claimant whose lease was
   * reaped and re-claimed by another worker cannot acknowledge foreign work. */
  claimToken: text("claim_token"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull(),
  completedAt: text("completed_at"),
}, (table) => [
  index("dispatch_outbox_status_available_idx").on(table.status, table.availableAt),
  index("dispatch_outbox_aggregate_idx").on(table.aggregateId),
  uniqueIndex("dispatch_outbox_logical_unique").on(table.eventType, table.aggregateId, table.aggregateRevision),
]);

export type DispatchOutboxRow = typeof dispatchOutbox.$inferSelect;
export type NewDispatchOutboxRow = typeof dispatchOutbox.$inferInsert;

export const missionContracts = sqliteTable("mission_contracts", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  workspaceSessionId: text("workspace_session_id").notNull().references(() => workspaceSessions.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull().default(1),
  contractFingerprint: text("contract_fingerprint"),
  objective: text("objective").notNull(),
  desiredOutcome: text("desired_outcome").notNull(),
  constraintsJson: text("constraints_json").notNull().default("[]"),
  nonGoalsJson: text("non_goals_json").notNull().default("[]"),
  userLockedFieldsJson: text("user_locked_fields_json").notNull().default("[]"),
  supervisorInstructions: text("supervisor_instructions"),
  baselineCommit: text("baseline_commit"),
  baselineKind: text("baseline_kind"),
  baselineRef: text("baseline_ref"),
  correctionRounds: integer("correction_rounds").notNull().default(0),
  maxCorrectionRounds: integer("max_correction_rounds").notNull().default(5),
  finalVerificationJson: text("final_verification_json").notNull().default("[]"),
  reviewCoverageJson: text("review_coverage_json").notNull().default("[]"),
  outcomeEvidence: text("outcome_evidence"),
  outcomeExpectedBehavior: text("outcome_expected_behavior"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("mission_contracts_work_session_unique").on(table.workSessionId),
  index("mission_contracts_workspace_idx").on(table.workspaceSessionId, table.updatedAt),
]);

export const supervisorRuns = sqliteTable("supervisor_runs", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  workspaceSessionId: text("workspace_session_id").notNull().references(() => workspaceSessions.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("created"), resumeStatus: text("resume_status"), revision: integer("revision").notNull().default(1),
  cycleNumber: integer("cycle_number").notNull().default(0), maxCycles: integer("max_cycles").notNull().default(25),
  maxStagnantCycles: integer("max_stagnant_cycles").notNull().default(2),
  repeatedFailureFingerprintLimit: integer("repeated_failure_fingerprint_limit").notNull().default(3),
  stagnantCycleCount: integer("stagnant_cycle_count").notNull().default(0),
  progressJson: text("progress_json"), stallReason: text("stall_reason"),
  ownerInstanceId: text("owner_instance_id"), leaseNonce: text("lease_nonce"), leaseExpiresAt: text("lease_expires_at"), heartbeatAt: text("heartbeat_at"),
  lastProcessedEventSeq: integer("last_processed_event_seq").notNull().default(0), lastSubmissionId: text("last_submission_id"), lastSnapshotCommit: text("last_snapshot_commit"), lastSnapshotKind: text("last_snapshot_kind"), lastSnapshotRef: text("last_snapshot_ref"),
  nextActionAt: text("next_action_at"), failureCount: integer("failure_count").notNull().default(0), lastError: text("last_error"),
  lastFailureFingerprint: text("last_failure_fingerprint"), repeatedFailureCount: integer("repeated_failure_count").notNull().default(0),
  /** C04: distinct failure fingerprints observed WITHOUT resolution, so an
   * alternating break/restore cycle accumulates even when the consecutive
   * fingerprint counter resets on every alternation. */
  failureFingerprintSetJson: text("failure_fingerprint_set_json").notNull().default("{}"),
  deadlineAt: text("deadline_at"),
  autonomyMode: text("autonomy_mode").notNull().default("manual"), approvalMode: text("approval_mode").notNull().default("human_required"),
  decisionMode: text("decision_mode").notNull().default("deterministic"),
  createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("supervisor_runs_mission_unique").on(table.missionId),
  uniqueIndex("supervisor_runs_work_session_unique").on(table.workSessionId),
  index("supervisor_runs_status_next_idx").on(table.status, table.nextActionAt),
  index("supervisor_runs_filesystem_snapshot_roots_idx").on(table.lastSnapshotRef)
    .where(sql`${table.lastSnapshotKind} = 'filesystem' and ${table.lastSnapshotRef} is not null`),
]);

export const supervisorProgressSnapshots = sqliteTable("supervisor_progress_snapshots", {
  id: text("id").primaryKey(),
  supervisorRunId: text("supervisor_run_id").notNull().references(() => supervisorRuns.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull(),
  cycleNumber: integer("cycle_number").notNull(),
  snapshotJson: text("snapshot_json").notNull(),
  deltaJson: text("delta_json").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("supervisor_progress_run_idx").on(table.supervisorRunId, table.cycleNumber)]);
export type SupervisorProgressSnapshotRow = typeof supervisorProgressSnapshots.$inferSelect;

export const supervisorModelDecisions = sqliteTable("supervisor_model_decisions", {
  id: text("id").primaryKey(),
  supervisorRunId: text("supervisor_run_id").notNull().references(() => supervisorRuns.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  supervisorRevision: integer("supervisor_revision").notNull(),
  cycleNumber: integer("cycle_number").notNull(),
  submissionId: text("submission_id").notNull(),
  reviewEpoch: integer("review_epoch").notNull(),
  snapshotKind: text("snapshot_kind"),
  snapshotRef: text("snapshot_ref"),
  diffSha256: text("diff_sha256"),
  decisionMode: text("decision_mode").notNull(),
  provider: text("provider").notNull(),
  endpointIdentity: text("endpoint_identity").notNull(),
  model: text("model").notNull(),
  promptSchemaVersion: text("prompt_schema_version").notNull(),
  inputSha256: text("input_sha256").notNull(),
  logicalRequestKey: text("logical_request_key").notNull(),
  inspectionComplete: integer("inspection_complete").notNull().default(1),
  inputTruncated: integer("input_truncated").notNull().default(0),
  inputDeliveredAt: text("input_delivered_at"),
  inputDeliveredSha256: text("input_delivered_sha256"),
  inputDeliveryAttemptId: text("input_delivery_attempt_id"),
  dispatchState: text("dispatch_state").notNull().default("pending"),
  attemptCount: integer("attempt_count").notNull().default(0),
  providerResponseId: text("provider_response_id"),
  responseSha256: text("response_sha256"),
  normalizedDecisionJson: text("normalized_decision_json"),
  lastErrorCategory: text("last_error_category"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull(),
  startedAt: text("started_at"),
  sentAt: text("sent_at"),
  completedAt: text("completed_at"),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("supervisor_model_decisions_logical_key_unique").on(table.logicalRequestKey),
  index("supervisor_model_decisions_run_idx").on(table.supervisorRunId, table.createdAt),
  index("supervisor_model_decisions_session_idx").on(table.workSessionId, table.createdAt),
]);
export type SupervisorModelDecisionRow = typeof supervisorModelDecisions.$inferSelect;

/**
 * Immutable persisted canonical supervisor decision input packet (P0).
 * Keyed by decisionId so get_supervisor_decision_input serves the exact bytes
 * hashed at creation time rather than rebuilding from mutable live projections.
 */
export const supervisorDecisionInputs = sqliteTable("supervisor_decision_inputs", {
  decisionId: text("decision_id").primaryKey().references(() => supervisorModelDecisions.id, { onDelete: "cascade" }),
  canonicalInputJson: text("canonical_input_json").notNull(),
  canonicalInputBytes: integer("canonical_input_bytes").notNull(),
  inputSha256: text("input_sha256").notNull(),
  createdAt: text("created_at").notNull(),
});
export type SupervisorDecisionInputRow = typeof supervisorDecisionInputs.$inferSelect;

export const missionCompletionReports = sqliteTable("mission_completion_reports", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  submissionId: text("submission_id").notNull(),
  snapshotCommit: text("snapshot_commit").notNull(),
  snapshotKind: text("snapshot_kind"),
  snapshotRef: text("snapshot_ref"),
  status: text("status").notNull(),
  resultsJson: text("results_json").notNull(),
  reviewCoverageJson: text("review_coverage_json").notNull().default("[]"),
  uncertaintyJson: text("uncertainty_json").notNull().default("[]"),
  reportSha256: text("report_sha256").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("mission_completion_reports_current_idx").on(table.missionId, table.submissionId, table.snapshotCommit, table.createdAt),
  index("mission_completion_reports_identity_idx").on(table.missionId, table.submissionId, table.snapshotKind, table.snapshotRef, table.createdAt),
  index("mission_completion_reports_filesystem_snapshot_roots_idx").on(table.snapshotRef)
    .where(sql`${table.snapshotKind} = 'filesystem' and ${table.snapshotRef} is not null`),
]);
export type MissionCompletionReportRow = typeof missionCompletionReports.$inferSelect;

export const missionOutcomeObservations = sqliteTable("mission_outcome_observations", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  submissionId: text("submission_id").notNull(),
  reviewEpoch: integer("review_epoch"),
  snapshotKind: text("snapshot_kind").notNull(),
  snapshotRef: text("snapshot_ref").notNull(),
  /** Explicit external observer identity; server_test_runner is not valid here. */
  observerIdentity: text("observer_identity").notNull(),
  observerPrincipalId: text("observer_principal_id"),
  observationSource: text("observation_source").notNull().default("legacy_operator_reported"),
  externalEvidenceSha256: text("external_evidence_sha256"),
  /** Declared user-visible behavior that the observer confirmed or rejected. */
  expectedBehavior: text("expected_behavior").notNull(),
  actualBehavior: text("actual_behavior").notNull(),
  status: text("status").notNull(),
  observedAt: text("observed_at").notNull(),
  /** Hash of the observation payload so receipts are tamper-evident. */
  observationSha256: text("observation_sha256").notNull(),
}, (table) => [
  index("mission_outcome_observations_current_idx").on(table.missionId, table.submissionId, table.snapshotRef, table.observedAt),
]);
export type MissionOutcomeObservationRow = typeof missionOutcomeObservations.$inferSelect;

export const missionAcceptanceCriteria = sqliteTable("mission_acceptance_criteria", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  description: text("description").notNull(),
  priority: text("priority").notNull().default("required"),
  verificationType: text("verification_type").notNull().default("manual_review"),
  verificationCommand: text("verification_command"),
  runtimeProbeJson: text("runtime_probe_json"),
  affectedAreasJson: text("affected_areas_json").notNull().default("[]"),
  dependsOnJson: text("depends_on_json").notNull().default("[]"),
  verificationGroup: text("verification_group"),
  verificationScope: text("verification_scope").notNull().default("full"),
  finalOnly: integer("final_only", { mode: "boolean" }).notNull().default(false),
  mutatesWorkspace: integer("mutates_workspace", { mode: "boolean" }).notNull().default(false),
  commandVersion: text("command_version"),
  status: text("status").notNull().default("unverified"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("mission_criteria_mission_idx").on(table.missionId, table.status),
]);

export const missionReviewFindings = sqliteTable("mission_review_findings", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  introducedInSubmissionId: text("introduced_in_submission_id"),
  scope: text("scope").notNull().default("in_scope"),
  severity: text("severity").notNull().default("medium"),
  category: text("category").notNull().default("correctness"),
  disposition: text("disposition").notNull().default("blocking"),
  fingerprint: text("fingerprint"),
  description: text("description").notNull(),
  evidenceJson: text("evidence_json").notNull().default("[]"),
  requiredAction: text("required_action").notNull(),
  requiredVerificationJson: text("required_verification_json").notNull().default("[]"),
  status: text("status").notNull().default("open"),
  resolutionSubmissionId: text("resolution_submission_id"),
  resolutionEvidenceJson: text("resolution_evidence_json").notNull().default("[]"),
  waiverReason: text("waiver_reason"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("mission_findings_mission_status_idx").on(table.missionId, table.status, table.severity),
]);

export const missionWorkOrders = sqliteTable("mission_work_orders", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  missionRevision: integer("mission_revision").notNull(),
  objectiveForThisTurn: text("objective_for_this_turn").notNull(),
  requiredFindingIdsJson: text("required_finding_ids_json").notNull().default("[]"),
  acceptanceCriterionIdsJson: text("acceptance_criterion_ids_json").notNull().default("[]"),
  requiredActionsJson: text("required_actions_json").notNull().default("[]"),
  prohibitedActionsJson: text("prohibited_actions_json").notNull().default("[]"),
  requiredVerificationJson: text("required_verification_json").notNull().default("[]"),
  expectedDeliverablesJson: text("expected_deliverables_json").notNull().default("[]"),
  contextReferencesJson: text("context_references_json").notNull().default("[]"),
  preferredAgent: text("preferred_agent"),
  status: text("status").notNull().default("active"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("mission_work_orders_session_idx").on(table.workSessionId, table.createdAt),
  index("mission_work_orders_mission_idx").on(table.missionId, table.createdAt),
]);

export const missionEvidence = sqliteTable("mission_evidence", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().references(() => missionContracts.id, { onDelete: "cascade" }),
  criterionId: text("criterion_id"),
  findingId: text("finding_id"),
  submissionId: text("submission_id"),
  reviewEpoch: integer("review_epoch"),
  snapshotCommit: text("snapshot_commit"),
  snapshotKind: text("snapshot_kind"),
  snapshotRef: text("snapshot_ref"),
  leaseNonce: text("lease_nonce"),
  actorPrincipal: text("actor_principal"),
  command: text("command"),
  outputDigest: text("output_digest"),
  attempt: integer("attempt"),
  status: text("status").notNull().default("inconclusive"),
  detailsJson: text("details_json").notNull().default("{}"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("mission_evidence_mission_idx").on(table.missionId, table.createdAt),
  index("mission_evidence_criterion_idx").on(table.criterionId, table.createdAt),
  index("mission_evidence_filesystem_snapshot_roots_idx").on(table.snapshotRef)
    .where(sql`${table.snapshotKind} = 'filesystem' and ${table.snapshotRef} is not null`),
]);

export type MissionContractRow = typeof missionContracts.$inferSelect;
export type NewMissionContractRow = typeof missionContracts.$inferInsert;
export type MissionAcceptanceCriterionRow = typeof missionAcceptanceCriteria.$inferSelect;
export type NewMissionAcceptanceCriterionRow = typeof missionAcceptanceCriteria.$inferInsert;
export type MissionReviewFindingRow = typeof missionReviewFindings.$inferSelect;
export type NewMissionReviewFindingRow = typeof missionReviewFindings.$inferInsert;
export type MissionWorkOrderRow = typeof missionWorkOrders.$inferSelect;
export type NewMissionWorkOrderRow = typeof missionWorkOrders.$inferInsert;
export type MissionEvidenceRow = typeof missionEvidence.$inferSelect;
export type NewMissionEvidenceRow = typeof missionEvidence.$inferInsert;

// v22: durable agent→WebUI messages and artifacts. The event log carries the
// wakeup; this table is the durable record so a reloaded WebUI can re-list every
// clarification request, blocker, finding, note, and artifact for a session
// without replaying the entire event stream.
export const agentMessages = sqliteTable("agent_messages", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  runId: text("run_id"),
  /** clarification_request | blocker | finding | artifact | note */
  kind: text("kind").notNull(),
  /** Sender role: "worker" | "agent". Reviewer replies flow via feedback/approval. */
  author: text("author").notNull().default("worker"),
  title: text("title"),
  body: text("body"),
  /** Structured payload (artifact ref, finding evidence, options for a question). */
  dataJson: text("data_json").notNull().default("{}"),
  /** Correlates a reviewer reply back to this message (e.g. a clarification answer). */
  replyToId: text("reply_to_id"),
  status: text("status").notNull().default("open"),
  createdAt: text("created_at").notNull(),
  resolvedAt: text("resolved_at"),
}, (table) => [
  index("agent_messages_session_idx").on(table.workSessionId, table.createdAt),
  index("agent_messages_kind_idx").on(table.workSessionId, table.kind, table.status),
]);

export type AgentMessageRow = typeof agentMessages.$inferSelect;
export type NewAgentMessageRow = typeof agentMessages.$inferInsert;

/** Immutable reviewer answer with its own durable delivery/acknowledgement state. */
export const agentMessageReplies = sqliteTable("agent_message_replies", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull().references(() => agentMessages.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  replyRevision: integer("reply_revision").notNull().default(1),
  body: text("body").notNull(),
  bodySha256: text("body_sha256").notNull(),
  reviewerPrincipalId: text("reviewer_principal_id").notNull(),
  status: text("status").notNull().default("pending_delivery"),
  deliveryDispatchIdempotencyKey: text("delivery_dispatch_idempotency_key"),
  deliveryRunId: text("delivery_run_id"),
  deliveryAttemptNumber: integer("delivery_attempt_number"),
  deliveryRemoteRunId: text("delivery_remote_run_id"),
  createdAt: text("created_at").notNull(),
  acknowledgedAt: text("acknowledged_at"),
  acknowledgedRunId: text("acknowledged_run_id"),
  acknowledgedAttempt: integer("acknowledged_attempt"),
  acknowledgedActorId: text("acknowledged_actor_id"),
}, (table) => [
  uniqueIndex("agent_message_replies_message_revision_unique").on(table.messageId, table.replyRevision),
  index("agent_message_replies_session_idx").on(table.workSessionId, table.status),
  index("agent_message_replies_delivery_recovery_idx").on(table.status, table.createdAt, table.id),
]);

/** Durable worker waiting intent for a clarification reply (cold-start resumption). */
export const agentReplyWaits = sqliteTable("agent_reply_waits", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull().references(() => agentMessages.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  runId: text("run_id"),
  workerAttempt: integer("worker_attempt").notNull().default(1),
  expectsReply: integer("expects_reply", { mode: "boolean" }).notNull().default(true),
  resumeOnReply: integer("resume_on_reply", { mode: "boolean" }).notNull().default(false),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("agent_reply_waits_message_active_idx").on(table.messageId, table.active),
  index("agent_reply_waits_session_idx").on(table.workSessionId, table.active),
]);

export type AgentMessageReplyRow = typeof agentMessageReplies.$inferSelect;
export type NewAgentMessageReplyRow = typeof agentMessageReplies.$inferInsert;
export type AgentReplyWaitRow = typeof agentReplyWaits.$inferSelect;
export type NewAgentReplyWaitRow = typeof agentReplyWaits.$inferInsert;

/** Durable review routing for a work session. Conversation IDs are correlation
 * only; authorization remains principal/session based. */
export const reviewRoutes = sqliteTable("review_routes", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  ownerContextId: text("owner_context_id").notNull(),
  installationId: text("installation_id"),
  mode: text("mode").notNull().default("isolated_review"),
  purpose: text("purpose").notNull().default("review_loop"),
  deliveryPolicy: text("delivery_policy").notNull().default("explicit_user_action"),
  deliveryTransport: text("delivery_transport").notNull().default("mcp_app"),
  invocationMode: text("invocation_mode"),
  reviewerTransport: text("reviewer_transport"),
  contextPolicy: text("context_policy"),
  enrollmentId: text("enrollment_id"),
  settlementMode: text("settlement_mode").notNull().default("reviewer_only"),
  expectedReturnPathPrincipalId: text("expected_return_path_principal_id"),
  expectedConnectorIdentity: text("expected_connector_identity"),
  browserProfileId: text("browser_profile_id"),
  webuiProvider: text("webui_provider").notNull().default("chatgpt"),
  webuiProjectBindingId: text("webui_project_binding_id"),
  webuiProjectBindingRevision: integer("webui_project_binding_revision"),
  pinnedConversationId: text("pinned_conversation_id"),
  skillId: text("skill_id"),
  skillVersion: text("skill_version"),
  skillConfigSha256: text("skill_config_sha256"),
  maxReviewRounds: integer("max_review_rounds").notNull().default(3),
  completedReviewRounds: integer("completed_review_rounds").notNull().default(0),
  admittedReviewRounds: integer("admitted_review_rounds").notNull().default(0),
  status: text("status").notNull().default("disabled"),
  routeEpoch: integer("route_epoch").notNull().default(1),
  revision: integer("revision").notNull().default(1),
  warningAcknowledgedAt: text("warning_acknowledged_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("review_routes_work_session_idx").on(table.workSessionId, table.status),
  uniqueIndex("review_routes_work_session_unique").on(table.workSessionId),
]);

export type ReviewRouteRow = typeof reviewRoutes.$inferSelect;
export type NewReviewRouteRow = typeof reviewRoutes.$inferInsert;

/** One submission-scoped review handoff. */
export const reviewHandoffs = sqliteTable("review_handoffs", {
  id: text("id").primaryKey(),
  routeId: text("route_id").notNull().references(() => reviewRoutes.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  submissionId: text("submission_id").notNull(),
  reviewEpoch: integer("review_epoch").notNull(),
  snapshotKind: text("snapshot_kind").notNull(),
  snapshotRef: text("snapshot_ref").notNull(),
  diffSha256: text("diff_sha256").notNull(),
  routeEpoch: integer("route_epoch").notNull(),
  roundNumber: integer("round_number").notNull(),
  destinationConversationId: text("destination_conversation_id"),
  claimedByPrincipalId: text("claimed_by_principal_id"),
  claimedByOwnerContextId: text("claimed_by_owner_context_id"),
  status: text("status").notNull().default("queued"),
  revision: integer("revision").notNull().default(1),
  createdAt: text("created_at").notNull(),
  claimedAt: text("claimed_at"),
  claimExpiresAt: text("claim_expires_at"),
  completedAt: text("completed_at"),
  packetJson: text("packet_json"),
  packetSha256: text("packet_sha256"),
}, (table) => [
  index("review_handoffs_session_submission_idx").on(table.workSessionId, table.submissionId),
  index("review_handoffs_status_idx").on(table.status, table.createdAt),
  index("review_handoffs_recovery_idx").on(table.id)
    .where(sql`${table.status} not in ('closed', 'feedback_committed')`),
  uniqueIndex("review_handoffs_submission_active_unique").on(table.submissionId, table.reviewEpoch),
]);

export type ReviewHandoffRow = typeof reviewHandoffs.$inferSelect;
export type NewReviewHandoffRow = typeof reviewHandoffs.$inferInsert;

/** One application-level reviewer context bound to a route generation. */
export const reviewThreads = sqliteTable("review_threads", {
  id: text("id").primaryKey(),
  routeId: text("route_id").notNull().references(() => reviewRoutes.id, { onDelete: "cascade" }),
  routeEpoch: integer("route_epoch").notNull(),
  workSessionId: text("work_session_id").notNull().references(() => workSessions.id, { onDelete: "cascade" }),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  installationId: text("installation_id"),
  reviewerPrincipalId: text("reviewer_principal_id"),
  reviewerContextId: text("reviewer_context_id"),
  hostKind: text("host_kind").notNull().default("kontrol_ui"),
  hostConversationId: text("host_conversation_id"),
  hostBindingVerified: integer("host_binding_verified", { mode: "boolean" }).notNull().default(false),
  reviewerBindingId: text("reviewer_binding_id"),
  browserProfileId: text("browser_profile_id"),
  browserGeneration: integer("browser_generation"),
  browserTargetId: text("browser_target_id"),
  browserCdpSessionId: text("browser_cdp_session_id"),
  conversationUrl: text("conversation_url"),
  conversationKey: text("conversation_key"),
  conversationFingerprint: text("conversation_fingerprint"),
  conversationBindingRevision: integer("conversation_binding_revision"),
  conversationBindingStatus: text("conversation_binding_status"),
  conversationBindingAssurance: text("conversation_binding_assurance"),
  resumeChallengeSha256: text("resume_challenge_sha256"),
  resumeChallengeExpiresAt: text("resume_challenge_expires_at"),
  bindingGeneration: integer("binding_generation").notNull().default(0),
  status: text("status").notNull().default("pending_activation"),
  maxRounds: integer("max_rounds").notNull(),
  revision: integer("revision").notNull().default(1),
  createdAt: text("created_at").notNull(),
  activatedAt: text("activated_at"),
  closedAt: text("closed_at"),
}, (table) => [
  uniqueIndex("review_threads_route_epoch_unique").on(table.routeId, table.routeEpoch),
  index("review_threads_session_status_idx").on(table.workSessionId, table.status),
]);

export const reviewThreadActivations = sqliteTable("review_thread_activations", {
  id: text("id").primaryKey(),
  threadId: text("thread_id").notNull().references(() => reviewThreads.id, { onDelete: "cascade" }),
  routeId: text("route_id").notNull(),
  routeEpoch: integer("route_epoch").notNull(),
  principalId: text("principal_id").notNull(),
  activationSecretSha256: text("activation_secret_sha256").notNull().unique(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  consumedAt: text("consumed_at"),
  revokedAt: text("revoked_at"),
}, (table) => [
  index("review_thread_activations_thread_expiry_idx").on(table.threadId, table.expiresAt),
]);

export const reviewThreadMessages = sqliteTable("review_thread_messages", {
  id: text("id").primaryKey(),
  threadId: text("thread_id").notNull().references(() => reviewThreads.id, { onDelete: "cascade" }),
  routeEpoch: integer("route_epoch").notNull(),
  workSessionId: text("work_session_id").notNull(),
  handoffId: text("handoff_id").notNull(),
  submissionId: text("submission_id").notNull(),
  reviewEpoch: integer("review_epoch").notNull(),
  roundNumber: integer("round_number").notNull(),
  kind: text("kind").notNull(),
  payloadJson: text("payload_json").notNull(),
  payloadSha256: text("payload_sha256").notNull(),
  status: text("status").notNull().default("awaiting_activation"),
  revision: integer("revision").notNull().default(1),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("review_thread_messages_submission_unique").on(table.threadId, table.submissionId, table.reviewEpoch),
  index("review_thread_messages_delivery_idx").on(table.threadId, table.status, table.createdAt),
]);

export const reviewBrowserTurns = sqliteTable("review_browser_turns", {
  id: text("id").primaryKey(),
  reviewMessageId: text("review_message_id").notNull().references(() => reviewThreadMessages.id, { onDelete: "cascade" }),
  reviewThreadId: text("review_thread_id").notNull(),
  routeEpoch: integer("route_epoch").notNull(),
  profileId: text("profile_id").notNull(),
  webuiProjectBindingId: text("webui_project_binding_id"),
  webuiProjectBindingRevision: integer("webui_project_binding_revision"),
  projectContextRevision: integer("project_context_revision"),
  projectContextSha256: text("project_context_sha256"),
  projectPolicyReceiptSha256: text("project_policy_receipt_sha256"),
  projectPolicyVerifiedAt: text("project_policy_verified_at"),
  conversationPolicy: text("conversation_policy").notNull().default("pinned"),
  conversationFingerprint: text("conversation_fingerprint"),
  attemptConversationUrl: text("attempt_conversation_url"),
  attemptConversationKey: text("attempt_conversation_key"),
  attemptTargetId: text("attempt_target_id"),
  observedModelLabel: text("observed_model_label"),
  bindingRevision: integer("binding_revision"),
  attemptNumber: integer("attempt_number").notNull(),
  browserGeneration: integer("browser_generation"),
  leaseOwner: text("lease_owner"),
  leaseTokenSha256: text("lease_token_sha256"),
  settlementCapabilitySha256: text("settlement_capability_sha256"),
  settlementPrincipalId: text("settlement_principal_id"),
  settlementClaimedAt: text("settlement_claimed_at"),
  leaseExpiresAt: text("lease_expires_at"),
  state: text("state").notNull(),
  deliveryPhase: text("delivery_phase").notNull().default("none"),
  draftPreparedAt: text("draft_prepared_at"),
  draftSha256: text("draft_sha256"),
  draftPresent: integer("draft_present").notNull().default(0),
  observedDraftKind: text("observed_draft_kind"),
  observedDraftSha256: text("observed_draft_sha256"),
  observedDraftAttemptId: text("observed_draft_attempt_id"),
  observedDraftOwnerState: text("observed_draft_owner_state"),
  acceptanceEvidenceJson: text("acceptance_evidence_json"),
  targetOwnership: text("target_ownership"),
  targetDisposition: text("target_disposition"),
  promptSha256: text("prompt_sha256").notNull(),
  baselineUserMessageCount: integer("baseline_user_message_count"),
  baselineAssistantMessageCount: integer("baseline_assistant_message_count"),
  submittedAt: text("submitted_at"),
  generationStartedAt: text("generation_started_at"),
  generationStartedObservationId: text("generation_started_observation_id"),
  generationFinishedAt: text("generation_finished_at"),
  generationFinishedObservationId: text("generation_finished_observation_id"),
  feedbackCommittedAt: text("feedback_committed_at"),
  errorCode: text("error_code"),
  lastProgressAt: text("last_progress_at"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  uniqueIndex("review_browser_turns_message_number_unique").on(table.reviewMessageId, table.attemptNumber),
  index("review_browser_turns_state_lease_idx").on(table.state, table.leaseExpiresAt),
  uniqueIndex("review_browser_turns_message_active_unique").on(table.reviewMessageId).where(sql`${table.state} in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')`),
  uniqueIndex("review_browser_turns_thread_active_unique").on(table.reviewThreadId).where(sql`${table.state} in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')`),
]);

export const reviewBrowserTurnResolutions = sqliteTable("review_browser_turn_resolutions", {
  attemptId: text("attempt_id").primaryKey().references(() => reviewBrowserTurns.id, { onDelete: "cascade" }),
  reviewThreadId: text("review_thread_id").notNull(),
  routeEpoch: integer("route_epoch").notNull(),
  reviewerPrincipalId: text("reviewer_principal_id").notNull(),
  resolution: text("resolution").notNull(),
  reasonCode: text("reason_code"),
  evidenceSha256: text("evidence_sha256").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("review_browser_turn_resolutions_thread_idx").on(table.reviewThreadId, table.createdAt),
]);

export const reviewBrowserPartialObservations = sqliteTable("review_browser_partial_observations", {
  attemptId: text("attempt_id").notNull().references(() => reviewBrowserTurns.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
  textSha256: text("text_sha256").notNull(),
  textPrefix: text("text_prefix").notNull(),
  capturedAt: text("captured_at").notNull(),
  provenance: text("provenance").notNull(),
}, (table) => [
  primaryKey({ columns: [table.attemptId, table.seq] }),
  index("review_browser_partial_observations_attempt_idx").on(table.attemptId, table.seq),
]);

export const reviewBrowserProfiles = sqliteTable("review_browser_profiles", {
  id: text("id").primaryKey(),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  browserEngine: text("browser_engine").notNull().default("chromium"),
  mode: text("mode").notNull().default("headed"),
  status: text("status").notNull().default("stopped"),
  authState: text("auth_state").notNull().default("unknown"),
  authRevision: integer("auth_revision").notNull().default(1),
  accountIdentitySha256: text("account_identity_sha256"),
  accountIdentityAssurance: text("account_identity_assurance").notNull().default("unverified"),
  generation: integer("generation").notNull().default(0),
  browserReadyAt: text("browser_ready_at"),
  lastVerifiedAt: text("last_verified_at"),
  manualAuthPid: integer("manual_auth_pid"),
  manualAuthProcessStartIdentity: text("manual_auth_process_start_identity"),
  manualAuthBootIdentity: text("manual_auth_boot_identity"),
  manualAuthGeneration: integer("manual_auth_generation"),
  manualAuthProvider: text("manual_auth_provider"),
  browserProduct: text("browser_product"),
  remoteDebuggingEnabled: integer("remote_debugging_enabled", { mode: "boolean" }),
  browserLaunchDiagnostic: text("browser_launch_diagnostic"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("review_browser_profiles_owner_idx").on(table.ownerPrincipalId, table.status),
]);

/**
 * Provider-scoped browser authentication state for a persistent Chromium profile.
 * One Chromium profile can sign into multiple WebUI providers (chatgpt, gemini,
 * claude) with independent auth revisions and account identities.
 */
export const reviewBrowserProviderAuth = sqliteTable("review_browser_provider_auth", {
  profileId: text("profile_id").notNull().references(() => reviewBrowserProfiles.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  authState: text("auth_state").notNull().default("unknown"),
  authRevision: integer("auth_revision").notNull().default(1),
  accountIdentitySha256: text("account_identity_sha256"),
  accountIdentityAssurance: text("account_identity_assurance").notNull().default("unverified"),
  lastVerifiedAt: text("last_verified_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  primaryKey({ columns: [table.profileId, table.provider] }),
  index("review_browser_provider_auth_provider_idx").on(table.provider, table.authState),
]);

/**
 * Durable 1:1/profile binding between a local Kontrol workspace_projects row
 * and a remote WebUI Project (e.g. ChatGPT Project with Project-only memory).
 */
export const webuiProjectBindings = sqliteTable("webui_project_bindings", {
  id: text("id").primaryKey(),
  workspaceProjectId: text("workspace_project_id").notNull().references(() => workspaceProjects.id, { onDelete: "cascade" }),
  browserProfileId: text("browser_profile_id").notNull().references(() => reviewBrowserProfiles.id, { onDelete: "cascade" }),
  provider: text("provider").notNull().default("chatgpt"),
  webuiProjectKey: text("webui_project_key"),
  webuiProjectUrl: text("webui_project_url"),
  webuiProjectTitle: text("webui_project_title"),
  projectFingerprint: text("project_fingerprint"),
  localProjectIncarnationSha256: text("local_project_incarnation_sha256"),
  contextPolicyVersion: integer("context_policy_version").notNull().default(1),
  contextPolicySha256: text("context_policy_sha256").notNull(),
  memoryMode: text("memory_mode").notNull().default("unknown"),
  memoryModeVerifiedAt: text("memory_mode_verified_at"),
  contextIsolationAssurance: text("context_isolation_assurance").notNull().default("unverified"),
  sharingStatus: text("sharing_status").notNull().default("unknown"),
  verifiedAuthRevision: integer("verified_auth_revision"),
  verifiedAccountIdentitySha256: text("verified_account_identity_sha256"),
  accountIdentityAssurance: text("account_identity_assurance").notNull().default("unverified"),
  provisioningNonce: text("provisioning_nonce"),
  provisioningHolderId: text("provisioning_holder_id"),
  provisioningLeaseExpiresAt: text("provisioning_lease_expires_at"),
  suggestedTitle: text("suggested_title"),
  lastError: text("last_error"),
  provisioningStartedAt: text("provisioning_started_at"),
  status: text("status").notNull().default("unbound"),
  revision: integer("revision").notNull().default(1),
  verifiedAt: text("verified_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("webui_project_bindings_local_profile_provider_unique")
    .on(table.workspaceProjectId, table.browserProfileId, table.provider)
    .where(sql`${table.status} not in ('detached', 'superseded')`),
  uniqueIndex("webui_project_bindings_profile_provider_key_unique")
    .on(table.browserProfileId, table.provider, table.webuiProjectKey)
    .where(sql`${table.webuiProjectKey} is not null and ${table.status} not in ('detached', 'superseded')`),
  index("webui_project_bindings_status_updated_idx").on(table.status, table.updatedAt),
]);
export type WebUiProjectBindingRow = typeof webuiProjectBindings.$inferSelect;

/** Peer-pull jobs are durable local control-plane records, separate from ACP scheduled dispatch. */
export const peerJobs = sqliteTable("peer_jobs", {
  id: text("job_id").primaryKey(),
  peerId: text("peer_id").notNull(),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  taskClass: text("task_class").notNull(),
  repositoryId: text("repository_id").notNull(),
  workspaceSessionId: text("workspace_session_id"),
  workSessionId: text("work_session_id"),
  recordJson: text("record_json").notNull(),
}, (table) => [
  index("peer_jobs_peer_created_cursor_idx").on(table.peerId, table.createdAt, table.id),
  index("peer_jobs_peer_status_created_idx").on(table.peerId, table.status, table.createdAt, table.id),
  index("peer_jobs_status_created_idx").on(table.status, table.createdAt, table.id),
  index("peer_jobs_work_session_idx").on(table.workSessionId, table.id),
]);

export const peerJobAttempts = sqliteTable("peer_job_attempts", {
  id: text("attempt_id").primaryKey(),
  jobId: text("job_id").notNull().references(() => peerJobs.id, { onDelete: "cascade" }),
  status: text("status").notNull(),
  generation: integer("generation").notNull(),
  createdAt: text("created_at").notNull(),
  leaseExpiresAt: text("lease_expires_at").notNull(),
  outcomeCertainty: text("outcome_certainty").notNull(),
  recordJson: text("record_json").notNull(),
}, (table) => [
  index("peer_job_attempts_job_created_idx").on(table.jobId, table.createdAt, table.id),
  index("peer_job_attempts_job_generation_idx").on(table.jobId, table.generation),
  index("peer_job_attempts_active_lease_idx").on(table.status, table.leaseExpiresAt, table.id),
]);

export const peerJobStoreMetadata = sqliteTable("peer_job_store_metadata", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** Authenticated worker PTYs are durably correlated without making shell
 * output itself a workflow event. Process IDs are never reused as authority;
 * every launch receives a monotonically increasing work-session generation. */
export const agentPtyBindings = sqliteTable("agent_pty_bindings", {
  id: text("id").primaryKey(),
  processSessionId: text("process_session_id").notNull().unique(),
  workspaceSessionId: text("workspace_session_id").notNull()
    .references(() => workspaceSessions.id, { onDelete: "cascade" }),
  workSessionId: text("work_session_id").notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  runId: text("run_id").notNull()
    .references(() => acpRuns.runId, { onDelete: "restrict" }),
  agentName: text("agent_name").notNull(),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  processGeneration: integer("process_generation").notNull(),
  outputCursor: integer("output_cursor").notNull().default(0),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  finishedAt: text("finished_at"),
}, (table) => [
  uniqueIndex("agent_pty_bindings_work_generation_unique").on(table.workSessionId, table.processGeneration),
  index("agent_pty_bindings_work_session_idx").on(table.workSessionId, table.createdAt, table.id),
  index("agent_pty_bindings_run_idx").on(table.runId, table.processGeneration),
  index("agent_pty_bindings_status_idx").on(table.status, table.updatedAt),
]);

/**
 * Server-issued, revocable reviewer/owner context capabilities.
 * Replaces client-supplied conversation headers as an authorization boundary.
 */
export const reviewerContexts = sqliteTable("reviewer_contexts", {
  id: text("id").primaryKey(),
  principalId: text("principal_id").notNull(),
  scopeKind: text("scope_kind").notNull(),
  scopeRef: text("scope_ref"),
  routeEpoch: integer("route_epoch"),
  generation: integer("generation").notNull().default(1),
  tokenHash: text("token_hash").notNull().unique(),
  ownerContextId: text("owner_context_id").notNull(),
  conversationLabel: text("conversation_label"),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("reviewer_contexts_principal_idx").on(table.principalId, table.revokedAt, table.expiresAt),
  index("reviewer_contexts_owner_idx").on(table.ownerContextId),
]);

/**
 * Audit trail for authorized, unambiguous migrations of legacy conversation-derived
 * owner records to v2 server-issued owner identities.
 */
/** Operational qualification evidence. Readiness is not qualification: a
 * passing receipt binds a live workflow to an exact immutable build and an
 * exact subject fingerprint (profile, binding, agent/provider/model, ...).
 * No credential, token, or auth material is ever stored here. */
export const runtimeQualificationReceipts = sqliteTable("runtime_qualification_receipts", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  buildId: text("build_id").notNull(),
  serverVersion: text("server_version").notNull(),
  toolSurfaceVersion: text("tool_surface_version").notNull(),
  subjectFingerprint: text("subject_fingerprint").notNull(),
  workspaceSessionId: text("workspace_session_id"),
  workSessionId: text("work_session_id"),
  browserProfileId: text("browser_profile_id"),
  browserAuthRevision: text("browser_auth_revision"),
  webuiProjectBindingId: text("webui_project_binding_id"),
  webuiProjectBindingRevision: text("webui_project_binding_revision"),
  routeId: text("route_id"),
  routeEpoch: integer("route_epoch"),
  agentId: text("agent_id"),
  agentName: text("agent_name"),
  agentGeneration: text("agent_generation"),
  provider: text("provider"),
  model: text("model"),
  providerConfigSha256: text("provider_config_sha256"),
  evidenceJson: text("evidence_json").notNull(),
  evidenceSha256: text("evidence_sha256").notNull(),
  status: text("status", { enum: ["passed", "failed"] }).notNull(),
  assuranceClass: text("assurance_class").notNull().default("legacy_import"),
  contractVersion: integer("contract_version").notNull().default(1),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
}, (table) => [
  index("runtime_qualification_receipts_current_idx")
    .on(table.kind, table.buildId, table.subjectFingerprint, table.status, table.createdAt),
  index("runtime_qualification_receipts_work_session_idx").on(table.workSessionId),
]);

export const ownershipMigrations = sqliteTable("ownership_migrations", {
  id: text("id").primaryKey(),
  legacyOwnerContextId: text("legacy_owner_context_id").notNull(),
  targetOwnerContextId: text("target_owner_context_id").notNull(),
  migratedByPrincipalId: text("migrated_by_principal_id").notNull(),
  scopeKind: text("scope_kind").notNull(),
  scopeId: text("scope_id").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  uniqueIndex("ownership_migrations_scope_unique").on(table.scopeKind, table.scopeId),
  index("ownership_migrations_legacy_idx").on(table.legacyOwnerContextId),
]);

/**
 * Federated MCP/ACP orchestration participants (Section 14, migration 145).
 * Separates advertised, positively verified, and operator-granted capabilities;
 * stores only hashed credentials and supports local ACP, authenticated remote
 * peer pull, and MCP-only participation without arbitrary caller-supplied URLs.
 */
export const participants = sqliteTable("participants", {
  participantId: text("participant_id").primaryKey(),
  displayName: text("display_name").notNull(),
  principalId: text("principal_id").notNull(),
  transportType: text("transport_type", { enum: ["local_acp", "remote_peer", "mcp_only"] }).notNull(),
  acpAgentId: text("acp_agent_id"),
  peerId: text("peer_id"),
  enrollmentStatus: text("enrollment_status", {
    enum: ["pending", "approved", "rejected", "draining", "revoked"],
  }).notNull().default("pending"),
  advertisedCapabilitiesJson: text("advertised_capabilities_json").notNull().default("[]"),
  verifiedCapabilitiesJson: text("verified_capabilities_json").notNull().default("[]"),
  grantedCapabilitiesJson: text("granted_capabilities_json").notNull().default("[]"),
  /** Discriminated workspace scope: 'none' | 'selected' | 'all_authorized' (F-003). */
  workspaceScopeKind: text("workspace_scope_kind", {
    enum: ["none", "selected", "all_authorized"],
  }).notNull().default("none"),
  allowedWorkspaceIdsJson: text("allowed_workspace_ids_json").notNull().default("[]"),
  acpVerifiedAt: text("acp_verified_at"),
  acpVerificationEvidenceJson: text("acp_verification_evidence_json"),
  verificationGeneration: text("verification_generation"),
  verificationTransportIdentity: text("verification_transport_identity"),
  idempotencyKey: text("idempotency_key"),
  credentialSha256: text("credential_sha256"),
  credentialGeneration: integer("credential_generation").notNull().default(1),
  /** Protected one-time enrollment credential exchange handle hash & lifecycle (F-020). */
  enrollmentExchangeHash: text("enrollment_exchange_hash"),
  enrollmentExchangeExpiresAt: text("enrollment_exchange_expires_at"),
  enrollmentExchangeConsumedAt: text("enrollment_exchange_consumed_at"),
  lastHeartbeatAt: text("last_heartbeat_at"),
  leaseExpiresAt: text("lease_expires_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  revokedAt: text("revoked_at"),
  revokedReason: text("revoked_reason"),
}, (table) => [
  index("participants_status_transport_idx").on(table.enrollmentStatus, table.transportType),
  index("participants_principal_idx").on(table.principalId),
  uniqueIndex("participants_principal_idem_unique").on(table.principalId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} is not null`),
]);

/**
 * Durable pull-transport task assignments & execution projections bound to
 * existing `work_sessions` + canonical `acp_runs` / `acp_run_dispatch_attempts`.
 */
export const participantTaskClaims = sqliteTable("participant_task_claims", {
  workSessionId: text("work_session_id")
    .primaryKey()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  assignmentId: text("assignment_id"),
  participantId: text("participant_id")
    .notNull()
    .references(() => participants.participantId, { onDelete: "cascade" }),
  claimToken: text("claim_token").notNull(),
  status: text("status", {
    enum: ["assigned", "claimed", "executing", "submitted", "cancelling", "uncertain", "released", "completed", "cancelled"],
  }).notNull().default("assigned"),
  executionGeneration: integer("execution_generation").notNull().default(1),
  runId: text("run_id"),
  dispatchAttemptId: text("dispatch_attempt_id"),
  allowedOperationsJson: text("allowed_operations_json").notNull().default("[]"),
  deadlineAt: text("deadline_at"),
  uncertainTermination: integer("uncertain_termination").notNull().default(0),
  idempotencyKey: text("idempotency_key"),
  continuationId: text("continuation_id"),
  continuationAcknowledgedAt: text("continuation_acknowledged_at"),
  continuationConsumedAt: text("continuation_consumed_at"),
  terminationReceiptId: text("termination_receipt_id"),
  claimedAt: text("claimed_at"),
  leaseExpiresAt: text("lease_expires_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("participant_task_claims_participant_status_idx").on(table.participantId, table.status),
  uniqueIndex("participant_task_claims_assignment_unique").on(table.assignmentId)
    .where(sql`${table.assignmentId} is not null`),
]);

/**
 * Durable qualification fixture registry separating execution outcome from
 * fixture cleanup lifecycle and pinning immutable admission subject identity (Q-001..Q-004).
 */
export const qualificationRuns = sqliteTable("qualification_runs", {
  qualificationId: text("qualification_id").primaryKey(),
  workSessionId: text("work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  workspaceSessionId: text("workspace_session_id").notNull(),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  kind: text("kind").notNull(),
  protocol: text("protocol"),
  clientMutationId: text("client_mutation_id"),
  admissionBuildId: text("admission_build_id").notNull(),
  admissionToolSurfaceVersion: text("admission_tool_surface_version").notNull(),
  admissionSubjectFingerprint: text("admission_subject_fingerprint").notNull(),
  provider: text("provider"),
  browserProfileId: text("browser_profile_id"),
  conversationMode: text("conversation_mode"),
  settlementMode: text("settlement_mode"),
  expectedReturnPathPrincipalId: text("expected_return_path_principal_id"),
  expectedConnectorIdentity: text("expected_connector_identity"),
  executionStatus: text("execution_status", {
    enum: ["pending", "passed", "failed", "cancelled"],
  }).notNull().default("pending"),
  fixtureLifecycle: text("fixture_lifecycle", {
    enum: ["active", "cleanup_pending", "cleaned"],
  }).notNull().default("active"),
  /** Explicit recoverable admission phase (Q-011). */
  admissionPhase: text("admission_phase", {
    enum: ["reserved", "fixture_created", "route_materialized", "message_created", "dispatch_enqueued", "active"],
  }).notNull().default("active"),
  /** Full canonical admission request fingerprint for idempotency conflict detection (Q-008). */
  requestFingerprint: text("request_fingerprint"),
  /** Persisted observable cleanup errors when cleanup is pending/incomplete (Q-009). */
  cleanupErrorsJson: text("cleanup_errors_json"),
  blockedReason: text("blocked_reason"),
  detail: text("detail"),
  finalResultJson: text("final_result_json"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  finalizedAt: text("finalized_at"),
  cleanedAt: text("cleaned_at"),
}, (table) => [
  uniqueIndex("qualification_runs_work_session_unique").on(table.workSessionId),
  uniqueIndex("qualification_runs_owner_mutation_unique").on(table.ownerPrincipalId, table.clientMutationId)
    .where(sql`${table.clientMutationId} is not null`),
  index("qualification_runs_status_idx").on(table.executionStatus, table.fixtureLifecycle, table.createdAt),
]);

/**
 * Durable atomic descendant cancellation intents recorded inside the parent
 * cancellation transaction and reconciled on startup/recovery (F-008).
 */
export const workSessionCancellationIntents = sqliteTable("work_session_cancellation_intents", {
  id: text("id").primaryKey(),
  parentWorkSessionId: text("parent_work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  targetWorkSessionId: text("target_work_session_id")
    .notNull()
    .references(() => workSessions.id, { onDelete: "cascade" }),
  participantId: text("participant_id"),
  assignmentId: text("assignment_id"),
  executionGeneration: integer("execution_generation"),
  terminationReceiptId: text("termination_receipt_id"),
  acknowledgedByParticipantId: text("acknowledged_by_participant_id"),
  acknowledgedAt: text("acknowledged_at"),
  reason: text("reason").notNull(),
  status: text("status", { enum: ["pending", "dispatched", "completed", "failed"] }).notNull().default("pending"),
  createdAt: text("created_at").notNull(),
  completedAt: text("completed_at"),
}, (table) => [
  uniqueIndex("ws_cancel_intents_parent_target_unique").on(table.parentWorkSessionId, table.targetWorkSessionId),
  index("ws_cancel_intents_status_idx").on(table.status, table.createdAt),
]);

export type ParticipantRow = typeof participants.$inferSelect;
export type ParticipantTaskClaimRow = typeof participantTaskClaims.$inferSelect;
export type QualificationRunRow = typeof qualificationRuns.$inferSelect;
export type WorkSessionCancellationIntentRow = typeof workSessionCancellationIntents.$inferSelect;

/**
 * Durable external reviewer enrollment (K-WAKE-001): binds an authenticated
 * external reviewer installation to explicit owner-granted workspaces, routes,
 * invocation mode, transport, and capability set.
 */
export const externalReviewerEnrollments = sqliteTable("external_reviewer_enrollments", {
  id: text("id").primaryKey(),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  reviewerPrincipalId: text("reviewer_principal_id").notNull(),
  connectorIdentity: text("connector_identity").notNull(),
  provider: text("provider").notNull(),
  invocationMode: text("invocation_mode").notNull().default("scheduled_pull"),
  transport: text("transport").notNull().default("scheduled_pull"),
  contextPolicy: text("context_policy").notNull().default("isolated_invocation"),
  allowedWorkspaceIdsJson: text("allowed_workspace_ids_json").notNull().default("[]"),
  allowedProjectIdsJson: text("allowed_project_ids_json"),
  allowedRouteIdsJson: text("allowed_route_ids_json"),
  capabilitiesJson: text("capabilities_json").notNull().default("[]"),
  credentialHash: text("credential_hash"),
  credentialGeneration: integer("credential_generation").notNull().default(1),
  credentialExchangeHash: text("credential_exchange_hash"),
  credentialExchangeExpiresAt: text("credential_exchange_expires_at"),
  credentialExchangeConsumedAt: text("credential_exchange_consumed_at"),
  transportConfigId: text("transport_config_id"),
  generation: integer("generation").notNull().default(1),
  status: text("status", { enum: ["active", "paused", "revoked"] }).notNull().default("active"),
  expiresAt: text("expires_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("ext_reviewer_enrollments_principal_idx").on(table.reviewerPrincipalId, table.connectorIdentity, table.status),
  index("ext_reviewer_enrollments_owner_idx").on(table.ownerPrincipalId, table.status),
  uniqueIndex("ext_reviewer_enrollments_credential_hash_unique")
    .on(table.credentialHash)
    .where(sql`${table.credentialHash} is not null`),
]);

/**
 * Transport-independent external reviewer invocation record (K-WAKE-003..005, K-WAKE-015, K-WAKE-R2).
 * Tracks 6-stage pickup/liveness/settlement receipts separately from dispatch_outbox mechanics.
 */
export const reviewerInvocations = sqliteTable("reviewer_invocations", {
  id: text("id").primaryKey(),
  routeId: text("route_id").notNull(),
  routeEpoch: integer("route_epoch").notNull(),
  handoffId: text("handoff_id"),
  resourceKind: text("resource_kind").notNull().default("review"),
  resourceId: text("resource_id"),
  resourceRevision: integer("resource_revision").notNull().default(1),
  workSessionId: text("work_session_id").notNull(),
  workspaceSessionId: text("workspace_session_id").notNull(),
  submissionId: text("submission_id"),
  reviewEpoch: integer("review_epoch"),
  packetSha256: text("packet_sha256"),
  inspectionManifestJson: text("inspection_manifest_json"),
  inspectionManifestSha256: text("inspection_manifest_sha256"),
  requiresImmutableInspectionManifest: integer("requires_immutable_inspection_manifest").notNull().default(0),
  protocol: text("protocol").notNull().default("kontrol.review-browser-prompt.v1"),
  purpose: text("purpose").notNull().default("review_loop"),
  enrollmentId: text("enrollment_id"),
  invocationMode: text("invocation_mode").notNull().default("scheduled_pull"),
  transport: text("transport").notNull().default("scheduled_pull"),
  contextPolicy: text("context_policy").notNull().default("isolated_invocation"),
  state: text("state").notNull().default("pending"),
  revision: integer("revision").notNull().default(1),
  claimGeneration: integer("claim_generation").notNull().default(0),
  claimedByPrincipalId: text("claimed_by_principal_id"),
  claimedByEnrollmentId: text("claimed_by_enrollment_id"),
  claimedEnrollmentGeneration: integer("claimed_enrollment_generation"),
  claimLeaseExpiresAt: text("claim_lease_expires_at"),
  claimFencingToken: text("claim_fencing_token"),
  maxLifetimeAt: text("max_lifetime_at"),
  recoveryAttempts: integer("recovery_attempts").notNull().default(0),
  externalExecutionId: text("external_execution_id"),
  externalSessionUrl: text("external_session_url"),
  deliveryReceiptJson: text("delivery_receipt_json"),
  blockerCode: text("blocker_code"),
  blockerReason: text("blocker_reason"),
  dispatchedAt: text("dispatched_at"),
  acceptedAt: text("accepted_at"),
  pickedUpAt: text("picked_up_at"),
  inspectingAt: text("inspecting_at"),
  settledAt: text("settled_at"),
  pickupDeadlineAt: text("pickup_deadline_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("reviewer_invocations_handoff_route_epoch_unique")
    .on(table.handoffId, table.routeEpoch)
    .where(sql`${table.handoffId} is not null and ${table.state} not in ('superseded', 'cancelled', 'expired')`),
  uniqueIndex("reviewer_invocations_protocol_resource_unique")
    .on(table.protocol, table.resourceId, table.resourceRevision, table.routeEpoch)
    .where(sql`${table.resourceId} is not null and ${table.state} not in ('superseded', 'cancelled', 'expired')`),
  index("reviewer_invocations_enrollment_state_idx").on(table.enrollmentId, table.state, table.createdAt),
  index("reviewer_invocations_workspace_state_idx").on(table.workspaceSessionId, table.state, table.createdAt),
  index("reviewer_invocations_work_session_idx").on(table.workSessionId, table.state),
]);

/**
 * Durable MCP Events subscriptions for event-driven reviewers (K-WAKE-009, K-WAKE-R2-010).
 * Signing secrets live in protected secret storage referenced by signingSecretRef.
 */
export const reviewerEventSubscriptions = sqliteTable("reviewer_event_subscriptions", {
  id: text("id").primaryKey(),
  principalId: text("principal_id").notNull(),
  connectorIdentity: text("connector_identity").notNull(),
  enrollmentId: text("enrollment_id").notNull(),
  enrollmentGeneration: integer("enrollment_generation").notNull().default(1),
  logicalKey: text("logical_key"),
  canonicalFilterSha256: text("canonical_filter_sha256"),
  eventType: text("event_type").notNull(),
  filterJson: text("filter_json").notNull().default("{}"),
  callbackUrl: text("callback_url").notNull(),
  signingSecretRef: text("signing_secret_ref").notNull(),
  callbackGeneration: integer("callback_generation").notNull().default(1),
  revision: integer("revision").notNull().default(0),
  verifiedAt: text("verified_at"),
  expiresAt: text("expires_at").notNull(),
  status: text("status", { enum: ["pending_verification", "active", "expired", "revoked"] }).notNull().default("pending_verification"),
  health: text("health", { enum: ["healthy", "degraded", "cooldown", "quarantined"] }).notNull().default("healthy"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastSuccessfulDeliveryAt: text("last_successful_delivery_at"),
  lastFailureAt: text("last_failure_at"),
  retryEligibleAt: text("retry_eligible_at"),
  quarantineReason: text("quarantine_reason"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("reviewer_event_subs_event_status_idx").on(table.eventType, table.status),
  index("reviewer_event_subs_principal_idx").on(table.principalId, table.connectorIdentity, table.status),
  index("reviewer_event_subs_enrollment_idx").on(table.enrollmentId, table.status),
]);

/** Durable atomic invocation settlement receipts (K-WAKE-R2-007, K-WAKE-R2-014). */
export const reviewerInvocationSettlements = sqliteTable("reviewer_invocation_settlements", {
  invocationId: text("invocation_id").primaryKey(),
  enrollmentId: text("enrollment_id").notNull(),
  enrollmentGeneration: integer("enrollment_generation").notNull(),
  protocol: text("protocol").notNull(),
  resourceKind: text("resource_kind").notNull(),
  resourceId: text("resource_id").notNull(),
  submissionId: text("submission_id"),
  reviewEpoch: integer("review_epoch"),
  routeEpoch: integer("route_epoch").notNull(),
  feedbackId: text("feedback_id"),
  verdict: text("verdict").notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  actorKind: text("actor_kind").notNull(),
  committedAt: text("committed_at").notNull(),
});

/** Durable claim-request idempotency receipts (K-WAKE-R2-008). */
export const reviewerInvocationClaimIdempotency = sqliteTable("reviewer_invocation_claim_idempotency", {
  principalId: text("principal_id").notNull(),
  enrollmentId: text("enrollment_id").notNull(),
  clientMutationId: text("client_mutation_id").notNull(),
  requestFingerprint: text("request_fingerprint").notNull().default(""),
  enrollmentGeneration: integer("enrollment_generation").notNull().default(1),
  invocationId: text("invocation_id").notNull(),
  fencingToken: text("fencing_token").notNull(),
  claimGeneration: integer("claim_generation").notNull(),
  responseJson: text("response_json").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  uniqueIndex("reviewer_claim_idem_unique").on(table.principalId, table.enrollmentId, table.clientMutationId),
]);

/** Server-owned inspection receipts for approval eligibility (K-WAKE-R2-006, K-WAKE-R3-011..013). */
export const reviewerInvocationInspections = sqliteTable("reviewer_invocation_inspections", {
  id: text("id").primaryKey(),
  invocationId: text("invocation_id").notNull(),
  claimGeneration: integer("claim_generation").notNull(),
  enrollmentId: text("enrollment_id").notNull(),
  enrollmentGeneration: integer("enrollment_generation").notNull(),
  inspectionKind: text("inspection_kind").notNull(),
  packetRepresentation: text("packet_representation"),
  packetSha256: text("packet_sha256"),
  externalPacketSha256: text("external_packet_sha256"),
  cloudEgressPolicyVersion: text("cloud_egress_policy_version"),
  cloudEgressPolicySha256: text("cloud_egress_policy_sha256"),
  snapshotRef: text("snapshot_ref"),
  relativePath: text("relative_path"),
  byteOffset: integer("byte_offset"),
  byteLength: integer("byte_length"),
  totalBytes: integer("total_bytes"),
  omitted: integer("omitted").notNull().default(0),
  incomplete: integer("incomplete").notNull().default(0),
  reason: text("reason"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("reviewer_inv_inspections_inv_gen_idx").on(table.invocationId, table.claimGeneration),
]);

/** Server-owned authenticated external execution observations (K-WAKE-R9-001 & R9-002). */
export const externalExecutionObservations = sqliteTable("external_execution_observations", {
  id: text("id").primaryKey(),
  qualificationWindowId: text("qualification_window_id").notNull(),
  buildId: text("build_id").notNull(),
  deploymentId: text("deployment_id"),
  candidateContentSha256: text("candidate_content_sha256"),
  enrollmentId: text("enrollment_id").notNull(),
  enrollmentGeneration: integer("enrollment_generation").notNull(),
  invocationId: text("invocation_id").notNull(),
  claimGeneration: integer("claim_generation"),
  authenticatedPrincipalId: text("authenticated_principal_id"),
  connectorIdentity: text("connector_identity"),
  authenticatedObserverId: text("authenticated_observer_id").notNull(),
  observedExecutionStartedAt: text("observed_execution_started_at").notNull(),
  observedInvocationClaimedAt: text("observed_invocation_claimed_at").notNull(),
  observationKind: text("observation_kind", { enum: ["provider_attested", "operator_controlled"] }).notNull(),
  evidenceStage: text("evidence_stage").notNull(),
  externalExecutionId: text("external_execution_id"),
  eventId: text("event_id"),
  subscriptionId: text("subscription_id"),
  callbackGeneration: integer("callback_generation"),
  deliveryId: text("delivery_id"),
  deliveryAttemptId: text("delivery_attempt_id"),
  receiverObservedAt: text("receiver_observed_at"),
  supportingEvidenceRef: text("supporting_evidence_ref"),
  notes: text("notes"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("ext_exec_obs_inv_idx").on(table.invocationId, table.enrollmentId, table.enrollmentGeneration),
  index("ext_exec_obs_window_idx").on(table.qualificationWindowId, table.buildId),
]);

/** Pre-transmission durable outbound dispatch attempts (K-WAKE-R2-009). */
export const reviewerDispatchAttempts = sqliteTable("reviewer_dispatch_attempts", {
  id: text("id").primaryKey(),
  invocationId: text("invocation_id").notNull(),
  attemptNumber: integer("attempt_number").notNull(),
  dispatchIdempotencyKey: text("dispatch_idempotency_key").notNull(),
  transport: text("transport").notNull(),
  state: text("state", { enum: ["reserved", "dispatch_boundary_crossed", "accepted", "failed", "uncertain"] }).notNull(),
  claimToken: text("claim_token"),
  externalExecutionId: text("external_execution_id"),
  externalSessionUrl: text("external_session_url"),
  httpStatus: integer("http_status"),
  errorCode: text("error_code"),
  errorReason: text("error_reason"),
  enrollmentGeneration: integer("enrollment_generation"),
  routeEpoch: integer("route_epoch"),
  transportConfigId: text("transport_config_id"),
  transportConfigRevision: text("transport_config_revision"),
  credentialRefId: text("credential_ref_id"),
  credentialGeneration: integer("credential_generation"),
  authoritySnapshotJson: text("authority_snapshot_json"),
  authoritySnapshotSha256: text("authority_snapshot_sha256"),
  reconciledAt: text("reconciled_at"),
  reconciledBy: text("reconciled_by"),
  reconciliationAction: text("reconciliation_action"),
  reconciliationNote: text("reconciliation_note"),
  startedAt: text("started_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("reviewer_dispatch_attempts_inv_num_unique").on(table.invocationId, table.attemptNumber),
  index("reviewer_dispatch_attempts_inv_state_idx").on(table.invocationId, table.state),
]);

/** Per-recipient MCP Events delivery receipts (K-WAKE-R2-010 F, K20-OBS-2). */
export const reviewerEventDeliveries = sqliteTable("reviewer_event_deliveries", {
  id: text("id").primaryKey(),
  invocationId: text("invocation_id").notNull(),
  subscriptionId: text("subscription_id").notNull(),
  eventId: text("event_id").notNull(),
  eventType: text("event_type").notNull(),
  state: text("state", { enum: ["reserved", "dispatch_boundary_crossed", "accepted", "failed", "uncertain"] }).notNull(),
  revision: integer("revision").notNull().default(0),
  callbackGeneration: integer("callback_generation").notNull().default(1),
  deliveryEvidenceClass: text("delivery_evidence_class"),
  httpStatus: integer("http_status"),
  errorCode: text("error_code"),
  errorReason: text("error_reason"),
  attempts: integer("attempts").notNull().default(1),
  nextEligibleAt: text("next_eligible_at"),
  sendBoundaryAt: text("send_boundary_at"),
  acceptedAt: text("accepted_at"),
  receiverObservedAt: text("receiver_observed_at"),
  reconciledBy: text("reconciled_by"),
  reconciledAt: text("reconciled_at"),
  reconciliationAction: text("reconciliation_action"),
  reconciliationNote: text("reconciliation_note"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("reviewer_event_deliveries_unique").on(table.invocationId, table.subscriptionId, table.eventId),
]);

/** Append-only historical log of per-recipient event delivery attempts (OBS-2.2). */
export const reviewerEventDeliveryAttempts = sqliteTable("reviewer_event_delivery_attempts", {
  id: text("id").primaryKey(),
  deliveryId: text("delivery_id").notNull(),
  invocationId: text("invocation_id").notNull(),
  subscriptionId: text("subscription_id").notNull(),
  eventId: text("event_id").notNull(),
  attemptNumber: integer("attempt_number").notNull(),
  state: text("state").notNull(),
  callbackGeneration: integer("callback_generation").notNull().default(1),
  deliveryEvidenceClass: text("delivery_evidence_class"),
  httpStatus: integer("http_status"),
  errorCode: text("error_code"),
  errorReason: text("error_reason"),
  sendBoundaryAt: text("send_boundary_at"),
  acceptedAt: text("accepted_at"),
  nextEligibleAt: text("next_eligible_at"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("reviewer_event_delivery_attempts_dlv_idx").on(table.deliveryId, table.attemptNumber),
  index("reviewer_event_delivery_attempts_inv_idx").on(table.invocationId, table.subscriptionId, table.eventId),
]);

/** Installation-specific transport configuration registry (K-WAKE-R2-012). */
export const reviewerTransportConfigs = sqliteTable("reviewer_transport_configs", {
  id: text("id").primaryKey(),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  kind: text("kind").notNull(),
  providerAdapterId: text("provider_adapter_id"),
  configJson: text("config_json").notNull(),
  status: text("status", { enum: ["active", "disabled"] }).notNull().default("active"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type ExternalReviewerEnrollmentRow = typeof externalReviewerEnrollments.$inferSelect;
export type ReviewerInvocationRow = typeof reviewerInvocations.$inferSelect;
export type ReviewerEventSubscriptionRow = typeof reviewerEventSubscriptions.$inferSelect;
export type ReviewerInvocationSettlementRow = typeof reviewerInvocationSettlements.$inferSelect;
export type ReviewerDispatchAttemptRow = typeof reviewerDispatchAttempts.$inferSelect;
export type ReviewerEventDeliveryRow = typeof reviewerEventDeliveries.$inferSelect;
export type ReviewerTransportConfigRow = typeof reviewerTransportConfigs.$inferSelect;

/** Owner-authorized workspace default review presets for enforced client work (P0-1). */
export const workspaceReviewPresets = sqliteTable("workspace_review_presets", {
  id: text("id").primaryKey(),
  workspaceProjectId: text("workspace_project_id").notNull(),
  workspaceSessionId: text("workspace_session_id"),
  presetName: text("preset_name").notNull().default("default"),
  reviewTarget: text("review_target").notNull(),
  deliveryTransport: text("delivery_transport").notNull(),
  webuiProvider: text("webui_provider"),
  webuiProjectBindingId: text("webui_project_binding_id"),
  webuiProjectBindingRevision: integer("webui_project_binding_revision"),
  browserProfileId: text("browser_profile_id"),
  conversationMode: text("conversation_mode"),
  settlementMode: text("settlement_mode"),
  maxReviewRounds: integer("max_review_rounds").notNull().default(3),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  ownerContextId: text("owner_context_id"),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  uniqueIndex("workspace_review_presets_project_name_unique").on(table.workspaceProjectId, table.presetName),
  index("workspace_review_presets_status_idx").on(table.workspaceProjectId, table.status),
]);

/** Server-owned durable identity for an external MCP submitting agent (P0-2). */
export const mcpClientOrigins = sqliteTable("mcp_client_origins", {
  id: text("id").primaryKey(),
  workspaceSessionId: text("workspace_session_id").notNull(),
  workSessionId: text("work_session_id").notNull(),
  authenticatedPrincipalId: text("authenticated_principal_id").notNull(),
  ownerContextId: text("owner_context_id"),
  connectorInstanceId: text("connector_instance_id"),
  resumeSecretHash: text("resume_secret_hash"),
  resumeSecretSalt: text("resume_secret_salt"),
  bindingGeneration: integer("binding_generation").notNull().default(1),
  transportCapabilitiesJson: text("transport_capabilities_json").notNull().default("{}"),
  declaredHarness: text("declared_harness"),
  declaredProvider: text("declared_provider"),
  declaredModel: text("declared_model"),
  declaredAgentId: text("declared_agent_id"),
  identityAssurance: text("identity_assurance").notNull().default("unverified"),
  status: text("status").notNull().default("active"),
  rebindRequiredReason: text("rebind_required_reason"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  revokedAt: text("revoked_at"),
}, (table) => [
  index("mcp_client_origins_session_status_idx").on(table.workSessionId, table.status),
  index("mcp_client_origins_workspace_principal_idx").on(table.workspaceSessionId, table.authenticatedPrincipalId),
]);

/** Immutable binding between a review submission and its exact submitting MCP origin (P0-2). */
export const submissionOriginLinks = sqliteTable("submission_origin_links", {
  submissionId: text("submission_id").primaryKey(),
  workSessionId: text("work_session_id").notNull(),
  originId: text("origin_id").notNull(),
  bindingGeneration: integer("binding_generation").notNull(),
  reviewEpoch: integer("review_epoch").notNull(),
  snapshotKind: text("snapshot_kind"),
  snapshotRef: text("snapshot_ref"),
  diffSha256: text("diff_sha256"),
  reportSha256: text("report_sha256"),
  authorLabel: text("author_label").notNull(),
  identityAssurance: text("identity_assurance").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("submission_origin_links_session_epoch_idx").on(table.workSessionId, table.reviewEpoch),
]);

/** Durable per-origin return inbox for continuations and replayable terminal notices (P0-3/P0-5). */
export const originReturnInbox = sqliteTable("origin_return_inbox", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  workSessionId: text("work_session_id").notNull(),
  workspaceSessionId: text("workspace_session_id").notNull(),
  continuationId: text("continuation_id"),
  feedbackId: text("feedback_id"),
  sourceSubmissionId: text("source_submission_id"),
  reviewEpoch: integer("review_epoch").notNull().default(0),
  verdict: text("verdict").notNull(),
  destinationOriginId: text("destination_origin_id").notNull(),
  destinationGeneration: integer("destination_generation").notNull(),
  transferId: text("transfer_id"),
  status: text("status").notNull().default("available"),
  claimGeneration: integer("claim_generation").notNull().default(0),
  claimedByOriginId: text("claimed_by_origin_id"),
  claimedAt: text("claimed_at"),
  claimExpiresAt: text("claim_expires_at"),
  acknowledgedAt: text("acknowledged_at"),
  resolvedAt: text("resolved_at"),
  resultingSubmissionId: text("resulting_submission_id"),
  allowedNextActionsJson: text("allowed_next_actions_json").notNull().default("[]"),
  requiredActionsJson: text("required_actions_json").notNull().default("[]"),
  promptRef: text("prompt_ref"),
  snapshotKind: text("snapshot_kind"),
  snapshotRef: text("snapshot_ref"),
  reviewedDiffHash: text("reviewed_diff_hash"),
  summaryText: text("summary_text"),
  wakeAttempts: integer("wake_attempts").notNull().default(0),
  wakeFailures: integer("wake_failures").notNull().default(0),
  lastWakeError: text("last_wake_error"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("origin_return_inbox_dest_status_idx").on(table.destinationOriginId, table.destinationGeneration, table.status),
  index("origin_return_inbox_session_status_idx").on(table.workSessionId, table.status),
  index("origin_return_inbox_cont_idx").on(table.continuationId),
]);

export type WorkspaceReviewPresetRow = typeof workspaceReviewPresets.$inferSelect;
export type McpClientOriginRow = typeof mcpClientOrigins.$inferSelect;
export type SubmissionOriginLinkRow = typeof submissionOriginLinks.$inferSelect;
export type OriginReturnInboxRow = typeof originReturnInbox.$inferSelect;

/** Non-destructive preservation of ambiguous pre-v165 duplicate review_id continuations (A). */
export const continuationMigrationConflicts = sqliteTable("continuation_migration_conflicts", {
  id: text("id").primaryKey(),
  reviewId: text("review_id").notNull(),
  continuationId: text("continuation_id").notNull(),
  sessionId: text("session_id").notNull(),
  originalStatus: text("original_status").notNull(),
  resultingSubmissionId: text("resulting_submission_id"),
  hasOutboxRef: integer("has_outbox_ref").notNull().default(0),
  hasDispatchAttemptRef: integer("has_dispatch_attempt_ref").notNull().default(0),
  conflictReason: text("conflict_reason").notNull(),
  disposition: text("disposition").notNull().default("pending_owner_reconciliation"),
  preservedRowJson: text("preserved_row_json").notNull(),
  createdAt: text("created_at").notNull(),
  resolvedAt: text("resolved_at"),
  resolvedBy: text("resolved_by"),
  dispositionReason: text("disposition_reason"),
  evidenceRefsJson: text("evidence_refs_json"),
}, (table) => [
  index("continuation_migration_conflicts_review_idx").on(table.reviewId, table.disposition),
  index("continuation_migration_conflicts_session_idx").on(table.sessionId, table.disposition),
]);

/** Owner-issued transfer invitations requiring authenticated destination acceptance (D). */
export const originTransferInvitations = sqliteTable("origin_transfer_invitations", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id").notNull(),
  workspaceSessionId: text("workspace_session_id").notNull(),
  sourceOriginId: text("source_origin_id").notNull(),
  sourceOriginGeneration: integer("source_origin_generation").notNull(),
  targetPrincipalId: text("target_principal_id").notNull(),
  acceptanceSecretHash: text("acceptance_secret_hash").notNull(),
  acceptanceSecretSalt: text("acceptance_secret_salt").notNull(),
  acceptedOriginId: text("accepted_origin_id"),
  acceptedOriginGeneration: integer("accepted_origin_generation"),
  committedTransferId: text("committed_transfer_id"),
  committedAt: text("committed_at"),
  reason: text("reason").notNull(),
  status: text("status").notNull().default("pending"),
  expiresAt: text("expires_at").notNull(),
  createdByPrincipalId: text("created_by_principal_id").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("origin_transfer_invitations_session_status_idx").on(table.workSessionId, table.status),
]);

/** One-time authenticated host credential exchange handles for rebind/recovery (D/F). */
export const originCredentialExchanges = sqliteTable("origin_credential_exchanges", {
  id: text("id").primaryKey(),
  originId: text("origin_id").notNull(),
  workSessionId: text("work_session_id").notNull(),
  bindingGeneration: integer("binding_generation").notNull(),
  principalId: text("principal_id").notNull(),
  exchangeSecretHash: text("exchange_secret_hash").notNull(),
  exchangeSecretSalt: text("exchange_secret_salt").notNull(),
  status: text("status").notNull().default("pending"),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
  redeemedAt: text("redeemed_at"),
}, (table) => [
  index("origin_credential_exchanges_origin_status_idx").on(table.originId, table.status),
]);

/** Durable two-phase admission reservations for reviewed-client session startup & crash recovery (Item 3). */
export const workSessionAdmissionReservations = sqliteTable("work_session_admission_reservations", {
  id: text("id").primaryKey(),
  workspaceSessionId: text("workspace_session_id").notNull(),
  workSessionId: text("work_session_id").notNull(),
  originId: text("origin_id"),
  ownerPrincipalId: text("owner_principal_id").notNull(),
  ownerContextId: text("owner_context_id"),
  clientMutationId: text("client_mutation_id"),
  requestDigest: text("request_digest").notNull(),
  stage: text("stage").notNull().default("reserved"),
  plannedRouteJson: text("planned_route_json").notNull(),
  routeId: text("route_id"),
  reviewThreadId: text("review_thread_id"),
  expiresAt: text("expires_at").notNull(),
  ownerInstanceId: text("owner_instance_id"),
  leaseToken: text("lease_token"),
  leaseExpiresAt: text("lease_expires_at"),
  lastHeartbeatAt: text("last_heartbeat_at"),
  revision: integer("revision").notNull().default(0),
  eventDeliveryPending: integer("event_delivery_pending").notNull().default(0),
  eventDeliveryError: text("event_delivery_error"),
  pendingEventEnvelopeJson: text("pending_event_envelope_json"),
  pendingEventId: text("pending_event_id"),
  eventDeliveryRevision: integer("event_delivery_revision").notNull().default(0),
  reconciliationState: text("reconciliation_state").notNull().default("normal"),
  reconciliationCode: text("reconciliation_code"),
  reconciliationFirstDetectedAt: text("reconciliation_first_detected_at"),
  reconciliationLastDetectedAt: text("reconciliation_last_detected_at"),
  reconciliationResolvedAt: text("reconciliation_resolved_at"),
  recoveryAttempts: integer("recovery_attempts").notNull().default(0),
  nextRetryAt: text("next_retry_at"),
  errorMessage: text("error_message"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("ws_admission_reservations_stage_idx").on(table.stage, table.expiresAt),
  index("ws_admission_reservations_session_idx").on(table.workSessionId),
  index("ws_admission_reservations_owner_mut_idx").on(table.ownerPrincipalId, table.clientMutationId),
  index("ws_admission_reservations_recovery_idx").on(table.stage, table.reconciliationState, table.recoveryAttempts, table.updatedAt, table.id),
  index("ws_admission_reservations_reconcile_idx").on(table.reconciliationState, table.stage),
  index("ws_admission_reservations_event_pending_idx").on(table.eventDeliveryPending, table.stage, table.updatedAt, table.id),
]);

/** Durable MCP origin transfer intents ensuring stable transferId & writer fencing across quiescence/restarts (Item 4). */
export const originTransferIntents = sqliteTable("origin_transfer_intents", {
  id: text("id").primaryKey(),
  workSessionId: text("work_session_id").notNull(),
  sourceSubmissionId: text("source_submission_id").notNull(),
  invitationId: text("invitation_id").notNull(),
  clientMutationId: text("client_mutation_id"),
  fromOriginId: text("from_origin_id").notNull(),
  fromOriginGeneration: integer("from_origin_generation").notNull(),
  toOriginId: text("to_origin_id").notNull(),
  toOriginGeneration: integer("to_origin_generation").notNull(),
  state: text("state").notNull().default("quiescing_source"),
  reason: text("reason"),
  outstandingProcessesJson: text("outstanding_processes_json").notNull().default("[]"),
  contextTransferPacketJson: text("context_transfer_packet_json").notNull(),
  contextTransferSha256: text("context_transfer_sha256").notNull(),
  createdByPrincipalId: text("created_by_principal_id").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("origin_transfer_intents_session_state_idx").on(table.workSessionId, table.state),
  index("origin_transfer_intents_from_origin_idx").on(table.fromOriginId, table.state),
]);

export type ContinuationMigrationConflictRow = typeof continuationMigrationConflicts.$inferSelect;
export type OriginTransferInvitationRow = typeof originTransferInvitations.$inferSelect;
export type OriginCredentialExchangeRow = typeof originCredentialExchanges.$inferSelect;
export type WorkSessionAdmissionReservationRow = typeof workSessionAdmissionReservations.$inferSelect;
export type OriginTransferIntentRow = typeof originTransferIntents.$inferSelect;
