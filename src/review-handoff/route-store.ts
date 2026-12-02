import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserTurns, reviewHandoffs, reviewRoutes, reviewThreads, reviewThreadMessages, reviewerContexts, type ReviewHandoffRow, type ReviewRouteRow } from "../db/schema.js";
import { validateRouteProjectBinding } from "../webui-projects/validation.js";
import type { WebUiProviderId } from "../webui-projects/types.js";
import { handoffInitialStatus, type ReviewRouteMode } from "../review-thread/conversation-policy.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import { isActionableReviewerContext } from "../review-routing/defaults.js";
import { closeReviewAuthorityForTerminalSession } from "../review-routing/terminal-cleanup.js";
import { recordReplacementObligation, recordReplacementObligationWithDispatch } from "../reviewer-invocation/replacement-materialization.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import {
  deriveContextPolicyFromRouteMode,
  deriveInvocationMode,
  type RequiredActivationMode,
  type ReviewerContextPolicy,
  type ReviewerInvocationMode,
  type ReviewerTransport,
} from "../reviewer-invocation/types.js";
import { validateActivationModeCompatibility } from "../reviewer-invocation/providers/registry.js";

export type { ReviewRouteMode };
export type ReviewRoutePurpose = "review_loop" | "supervisor_transport";
export type ReviewRouteStatus = "active" | "paused" | "disabled" | "closed";
export type ReviewDeliveryTransport = "mcp_app" | "native_cdp" | "manual";
export type ReviewSettlementMode = "reviewer_only" | "delivery_scoped_client";
export type ReviewHandoffStatus =
  | "queued"
  | "awaiting_attachment"
  | "ready"
  | "claimed"
  | "under_review"
  | "feedback_committed"
  | "superseded"
  | "blocked"
  | "closed";

export interface ReviewRoute {
  id: string;
  workSessionId: string;
  ownerPrincipalId: string;
  ownerContextId: string;
  installationId?: string;
  mode: ReviewRouteMode;
  purpose: ReviewRoutePurpose;
  deliveryPolicy: "explicit_user_action" | "inbox_only";
  deliveryTransport: ReviewDeliveryTransport;
  invocationMode?: ReviewerInvocationMode;
  reviewerTransport?: ReviewerTransport;
  /** O27-004: Authoritative route-level activation requirement, independent of transport config. */
  requiredActivationMode?: RequiredActivationMode;
  contextPolicy?: ReviewerContextPolicy;
  enrollmentId?: string;
  settlementMode: ReviewSettlementMode;
  expectedReturnPathPrincipalId?: string;
  expectedConnectorIdentity?: string;
  browserProfileId?: string;
  webuiProvider?: WebUiProviderId;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  pinnedConversationId?: string;
  skillId?: string;
  skillVersion?: string;
  skillConfigSha256?: string;
  /** Item #12: Explicitly marks skill provenance as reviewer-asserted (not catalog-verified). */
  skillProvenanceAssurance?: "reviewer_asserted_unverified";
  maxReviewRounds: number;
  completedReviewRounds: number;
  admittedReviewRounds: number;
  status: ReviewRouteStatus;
  routeEpoch: number;
  revision: number;
  warningAcknowledgedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewHandoff {
  id: string;
  routeId: string;
  workSessionId: string;
  submissionId: string;
  reviewEpoch: number;
  snapshotKind: "git" | "filesystem";
  snapshotRef: string;
  diffSha256: string;
  routeEpoch: number;
  roundNumber: number;
  destinationConversationId?: string;
  claimedByPrincipalId?: string;
  claimedByOwnerContextId?: string;
  status: ReviewHandoffStatus;
  revision: number;
  createdAt: string;
  claimedAt?: string;
  claimExpiresAt?: string;
  completedAt?: string;
}

export interface ConfigureReviewLoopInput {
  workSessionId: string;
  ownerPrincipalId: string;
  ownerContextId: string;
  enabled: boolean;
  mode: ReviewRouteMode;
  purpose?: ReviewRoutePurpose;
  maxReviewRounds: number;
  pinnedConversationId?: string;
  expectedRevision?: number;
  deliveryTransport?: ReviewDeliveryTransport;
  invocationMode?: ReviewerInvocationMode;
  reviewerTransport?: ReviewerTransport;
  /** O27-004: Authoritative route-level activation requirement, independent of transport config. */
  requiredActivationMode?: RequiredActivationMode;
  contextPolicy?: ReviewerContextPolicy;
  enrollmentId?: string;
  settlementMode?: ReviewSettlementMode;
  expectedReturnPathPrincipalId?: string;
  expectedConnectorIdentity?: string;
  browserProfileId?: string;
  webuiProvider?: WebUiProviderId;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  skillId?: string;
  skillVersion?: string;
  skillConfigSha256?: string;
  /** Item #12: Explicitly marks skill provenance as reviewer-asserted (not catalog-verified). */
  skillProvenanceAssurance?: "reviewer_asserted_unverified";
  /**
   * K17-016: explicit operator-authorized takeover for in-flight route
   * replacement. Required when a replacement would supersede an invocation
   * whose provider execution is accepted, dispatched, picked up, or
   * inspecting. The takeover records the disposition of the previous
   * reviewer execution; unresolved execution uncertainty still blocks
   * replacement outright.
   */
  operatorTakeover?: {
    /** What happened to the previous reviewer's in-flight execution. */
    disposition: string;
    /** The operator/owner principal authorizing the takeover. */
    authorizedByPrincipalId: string;
  };
}

export interface ReviewRouteStore {
  configure(input: ConfigureReviewLoopInput): ReviewRoute;
  getRouteBySession(workSessionId: string): ReviewRoute | undefined;
  getHandoffById(handoffId: string): ReviewHandoff | undefined;
  getHandoffBySubmission(workSessionId: string, submissionId: string, reviewEpoch: number): ReviewHandoff | undefined;
  getReviewPacketByHandoff(handoffId: string): Record<string, unknown> | undefined;
  getCanonicalReviewPacketByHandoff?(handoffId: string):
    | { ok: true; packet: Record<string, unknown>; payloadSha256: string }
    | { ok: false; code: "packet_unavailable" | "packet_integrity_failed"; message: string };
  setReviewPacket(input: { handoffId: string; payloadJson: string; payloadSha256: string }): void;
  createHandoff(input: {
    routeId: string;
    workSessionId: string;
    submissionId: string;
    reviewEpoch: number;
    snapshotKind: "git" | "filesystem";
    snapshotRef: string;
    diffSha256: string;
    roundNumber: number;
  }): ReviewHandoff;
  claimHandoff(input: {
    handoffId: string;
    expectedRevision: number;
    principalId: string;
    ownerContextId: string;
    reviewThreadId?: string;
    destinationConversationId?: string;
    claimLeaseMs?: number;
  }): ReviewHandoff;
  /**
   * Establish or recover an attempt-scoped handoff claim on behalf of an
   * already-authorized native_cdp browser turn (ownerContextId = `webui-turn:<attemptId>`).
   */
  claimForBrowserTurn(input: {
    handoffId: string;
    reviewThreadId: string;
    attemptId: string;
    reviewerPrincipalId: string;
    routeEpoch: number;
    claimLeaseMs?: number;
  }): ReviewHandoff;
  /**
   * Extend the current reviewer claim before a lengthy inspection or feedback
   * pass. Only the same authenticated reviewer can renew an unexpired claim,
   * up to the bounded cumulative review duration measured from the original
   * claim. Renewal never revives an expired, released, or re-bound claim.
   */
  renewHandoffClaim(input: {
    handoffId: string;
    expectedRevision: number;
    principalId: string;
    ownerContextId: string;
    claimLeaseMs?: number;
  }): ReviewHandoff;
  markHandoffStatus(input: {
    handoffId: string;
    expectedRevision: number;
    nextStatus: ReviewHandoffStatus;
    completed?: boolean;
  }): ReviewHandoff;
  incrementCompletedRound(input: { routeId: string; expectedRevision: number }): ReviewRoute;
  /**
   * L04: change only the route's automation status (active/paused/disabled)
   * without altering the selected routing mode or its round budget. Used by
   * pause/resume/disable controls.
   */
  setStatus(input: { workSessionId: string; expectedRevision?: number; status: ReviewRouteStatus }): ReviewRoute;
  closeThreadForSession(workSessionId: string): void;
  markWarningAcknowledged(input: { workSessionId: string; expectedRevision: number }): ReviewRoute;
  close(): void;
}

function rowToRoute(row: ReviewRouteRow): ReviewRoute {
  return {
    id: row.id,
    workSessionId: row.workSessionId,
    ownerPrincipalId: row.ownerPrincipalId,
    ownerContextId: row.ownerContextId,
    installationId: row.installationId ?? undefined,
    mode: row.mode as ReviewRouteMode,
    purpose: ((row.purpose as ReviewRoutePurpose | undefined) ?? "review_loop"),
    deliveryPolicy: row.deliveryPolicy as "explicit_user_action" | "inbox_only",
    deliveryTransport: row.deliveryTransport as ReviewDeliveryTransport,
    invocationMode: (row.invocationMode as ReviewerInvocationMode | null) ?? undefined,
    reviewerTransport: (row.reviewerTransport as ReviewerTransport | null) ?? undefined,
    contextPolicy: (row.contextPolicy as ReviewerContextPolicy | null) ?? undefined,
    enrollmentId: row.enrollmentId ?? undefined,
    settlementMode: (row.settlementMode ?? "reviewer_only") as ReviewSettlementMode,
    expectedReturnPathPrincipalId: row.expectedReturnPathPrincipalId ?? undefined,
    expectedConnectorIdentity: row.expectedConnectorIdentity ?? undefined,
    browserProfileId: row.browserProfileId ?? undefined,
    webuiProvider: (row.webuiProvider as WebUiProviderId | undefined) ?? "chatgpt",
    webuiProjectBindingId: row.webuiProjectBindingId ?? undefined,
    webuiProjectBindingRevision: row.webuiProjectBindingRevision ?? undefined,
    pinnedConversationId: row.pinnedConversationId ?? undefined,
    skillId: row.skillId ?? undefined,
    skillVersion: row.skillVersion ?? undefined,
    skillConfigSha256: row.skillConfigSha256 ?? undefined,
    ...(row.skillId ? { skillProvenanceAssurance: "reviewer_asserted_unverified" as const } : {}),
    maxReviewRounds: row.maxReviewRounds,
    completedReviewRounds: row.completedReviewRounds,
    admittedReviewRounds: row.admittedReviewRounds,
    status: row.status as ReviewRouteStatus,
    routeEpoch: row.routeEpoch,
    revision: row.revision,
    warningAcknowledgedAt: row.warningAcknowledgedAt ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function rowToHandoff(row: ReviewHandoffRow): ReviewHandoff {
  return {
    id: row.id,
    routeId: row.routeId,
    workSessionId: row.workSessionId,
    submissionId: row.submissionId,
    reviewEpoch: row.reviewEpoch,
    snapshotKind: row.snapshotKind as "git" | "filesystem",
    snapshotRef: row.snapshotRef,
    diffSha256: row.diffSha256,
    routeEpoch: row.routeEpoch,
    roundNumber: row.roundNumber,
    destinationConversationId: row.destinationConversationId ?? undefined,
    claimedByPrincipalId: row.claimedByPrincipalId ?? undefined,
    claimedByOwnerContextId: row.claimedByOwnerContextId ?? undefined,
    status: row.status as ReviewHandoffStatus,
    revision: row.revision,
    createdAt: row.createdAt,
    claimedAt: row.claimedAt ?? undefined,
    claimExpiresAt: row.claimExpiresAt ?? undefined,
    completedAt: row.completedAt ?? undefined,
  };
}

export type RouteStoreEventSink = (type: string, sessionId: string, payload: Record<string, unknown>) => void;

export function createReviewRouteStore(database: DatabaseHandle, options: {
  onEvent?: RouteStoreEventSink;
  installationId?: string;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
  /** K19-007: the real dispatch outbox — when present, replacement
   * obligations are persisted together with their dedicated
   * reviewer.replacement.ready dispatch event in the same transaction. */
  dispatchOutbox?: DispatchOutbox;
} = {}): ReviewRouteStore {
  const emit = options.onEvent;
  const providers = options.providers ?? createDefaultWebUiProviderRegistry();
  const supersedeRouteEpoch = (routeId: string, routeEpoch: number, now: string): void => {
    // K20-001: supersede ALL epoch-scoped reviewer authority — not just
    // thread-backed routes. Manual/scheduled external transports never create
    // review_threads, so the previous early return left their handoffs
    // 'ready' at the superseded epoch and their invocations claimable, and
    // provider replacement could never rebind pending submissions.
    const threads = database.db.select({ id: reviewThreads.id }).from(reviewThreads).where(and(
      eq(reviewThreads.routeId, routeId), eq(reviewThreads.routeEpoch, routeEpoch),
    )).all();
    if (threads.length > 0) {
      database.db.update(reviewThreads).set({ status: "closed", closedAt: now, revision: sql`${reviewThreads.revision} + 1` })
        .where(and(eq(reviewThreads.routeId, routeId), eq(reviewThreads.routeEpoch, routeEpoch), sql`${reviewThreads.status} != 'closed'`)).run();
    }
    database.sqlite.prepare("update review_thread_activations set revoked_at = ? where route_id = ? and route_epoch = ? and consumed_at is null and revoked_at is null")
      .run(now, routeId, routeEpoch);
    // P0.27: Revoke any review-thread-scoped ReviewerContextStore capabilities issued for this closed route epoch.
    database.sqlite.prepare(`
      update reviewer_contexts
      set revoked_at = ?
      where scope_kind = 'review_thread'
        and route_epoch = ?
        and scope_ref in (select id from review_threads where route_id = ? and route_epoch = ?)
        and revoked_at is null
    `).run(now, routeEpoch, routeId, routeEpoch);
    database.db.update(reviewHandoffs).set({
      status: "superseded",
      claimedByPrincipalId: null,
      claimedByOwnerContextId: null,
      claimedAt: null,
      claimExpiresAt: null,
      revision: sql`${reviewHandoffs.revision} + 1`,
    }).where(and(
      eq(reviewHandoffs.routeId, routeId), eq(reviewHandoffs.routeEpoch, routeEpoch),
      sql`${reviewHandoffs.status} in ('queued', 'awaiting_attachment', 'ready', 'claimed', 'under_review')`,
    )).run();
    database.db.update(reviewBrowserTurns).set({
      state: "superseded",
      leaseTokenSha256: null,
      leaseExpiresAt: null,
      settlementCapabilitySha256: null,
    }).where(and(
      sql`${reviewBrowserTurns.reviewThreadId} in (select id from review_threads where route_id = ${routeId} and route_epoch = ${routeEpoch})`,
      sql`${reviewBrowserTurns.state} in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')`,
    )).run();
    database.db.update(reviewThreadMessages).set({
      status: "superseded",
      revision: sql`${reviewThreadMessages.revision} + 1`,
      updatedAt: now,
    }).where(and(
      eq(reviewThreadMessages.routeEpoch, routeEpoch),
      sql`${reviewThreadMessages.threadId} in (select id from review_threads where route_id = ${routeId} and route_epoch = ${routeEpoch})`,
      sql`${reviewThreadMessages.status} in ('awaiting_activation', 'queued', 'presenting', 'reviewer_claimed')`,
    )).run();
    // K-WAKE-005: Fence any non-settled external reviewer invocations for the superseded route epoch.
    database.sqlite.prepare(`
      update reviewer_invocations
         set state = 'superseded',
             revision = revision + 1,
             updated_at = ?
       where route_id = ? and route_epoch = ?
         and state not in ('settled', 'superseded', 'cancelled')
    `).run(now, routeId, routeEpoch);
    if (emit) {
      const route = database.db.select({ workSessionId: reviewRoutes.workSessionId }).from(reviewRoutes).where(eq(reviewRoutes.id, routeId)).get();
      if (route) {
        emit("review.handoff.superseded", route.workSessionId, { routeId, routeEpoch });
      }
    }
  };
  const syncThreadDeliveryStatus = (routeId: string, routeEpoch: number, status: "active" | "paused", now: string): void => {
    const threads = database.db.select().from(reviewThreads).where(and(
      eq(reviewThreads.routeId, routeId), eq(reviewThreads.routeEpoch, routeEpoch), sql`${reviewThreads.status} != 'closed'`,
    )).all();
    for (const thread of threads) {
      const activated = Boolean(thread.reviewerPrincipalId && thread.reviewerContextId);
      const threadStatus = status === "paused" && activated ? "paused" : status === "active" && activated ? "active" : "pending_activation";
      if (thread.status !== threadStatus) database.db.update(reviewThreads).set({ status: threadStatus, revision: sql`${reviewThreads.revision} + 1` })
        .where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision))).run();
    }
    if (status === "paused") {
      database.db.update(reviewThreadMessages).set({ status: "awaiting_activation", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
        .where(and(sql`${reviewThreadMessages.threadId} in (select id from review_threads where route_id = ${routeId} and route_epoch = ${routeEpoch})`, eq(reviewThreadMessages.status, "queued"))).run();
    } else {
      database.db.update(reviewThreadMessages).set({ status: "queued", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
        .where(and(sql`${reviewThreadMessages.threadId} in (select id from review_threads where route_id = ${routeId} and route_epoch = ${routeEpoch} and status = 'active')`, eq(reviewThreadMessages.status, "awaiting_activation"))).run();
    }
  };

  const getRouteBySession = (workSessionId: string): ReviewRoute | undefined => {
    const row = database.db.select().from(reviewRoutes)
      .where(eq(reviewRoutes.workSessionId, workSessionId))
      .orderBy(asc(reviewRoutes.createdAt))
      .all()[0];
    return row ? rowToRoute(row) : undefined;
  };

  const getHandoffById = (handoffId: string): ReviewHandoff | undefined => {
    const row = database.db.select().from(reviewHandoffs).where(eq(reviewHandoffs.id, handoffId)).get();
    return row ? rowToHandoff(row) : undefined;
  };

  const getHandoffBySubmission = (workSessionId: string, submissionId: string, reviewEpoch: number): ReviewHandoff | undefined => {
    const row = database.db.select().from(reviewHandoffs)
      .where(and(
        eq(reviewHandoffs.workSessionId, workSessionId),
        eq(reviewHandoffs.submissionId, submissionId),
        eq(reviewHandoffs.reviewEpoch, reviewEpoch),
      ))
      .get();
    return row ? rowToHandoff(row) : undefined;
  };

  return {
    configure(input) {
      if (input.maxReviewRounds < 1 || input.maxReviewRounds > 10) throw new Error("maxReviewRounds must be between 1 and 10.");
      // Skill provenance is optional, but when supplied it must be complete
      // and well-formed: a reviewer-asserted budget carries no provenance,
      // never a half-filled one. Deep validation of the skill configuration
      // content against the local skill catalog is a follow-up; the format
      // gate here keeps malformed bindings out of the durable record.
      const skillId = input.skillId?.trim() ? input.skillId.trim() : undefined;
      const skillVersion = input.skillVersion?.trim() ? input.skillVersion.trim() : undefined;
      const skillConfigSha256 = input.skillConfigSha256?.trim() ? input.skillConfigSha256.trim() : undefined;
      const provenanceCount = [skillId, skillVersion, skillConfigSha256].filter((part) => part !== undefined).length;
      if (provenanceCount > 0 && provenanceCount < 3) {
        throw new Error("Skill provenance is all-or-nothing: provide skillId, skillVersion, and skillConfigSha256 together, or none of them.");
      }
      if (skillId !== undefined && (skillId.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skillId))) {
        throw new Error("skillId must be a portable skill identifier.");
      }
      if (skillVersion !== undefined && skillVersion.length > 32) throw new Error("skillVersion must be 32 characters or fewer.");
      if (skillConfigSha256 !== undefined && !/^[0-9a-f]{64}$/.test(skillConfigSha256)) {
        throw new Error("skillConfigSha256 must be a 64-character lowercase hex digest.");
      }
      const requestedTransport = input.deliveryTransport ?? "mcp_app";
      const requestedSettlementMode = input.settlementMode ?? "reviewer_only";
      const requestedPurpose = input.purpose ?? "review_loop";
      const requestedReviewerTransport = input.reviewerTransport ?? requestedTransport;
      if (input.requiredActivationMode) {
        let providerAdapterId: string | undefined;
        let executionAuthorized = false;
        if (input.enrollmentId) {
          try {
            const enrRow = database.sqlite.prepare(
              "select transport_config_id as transportConfigId from external_reviewer_enrollments where id = ? limit 1",
            ).get(input.enrollmentId) as { transportConfigId?: string | null } | undefined;
            if (enrRow?.transportConfigId) {
              const cfgRow = database.sqlite.prepare(
                "select provider_adapter_id as providerAdapterId, config_json as configJson from reviewer_transport_configs where id = ? and status = 'active' limit 1",
              ).get(enrRow.transportConfigId) as { providerAdapterId?: string | null; configJson?: string | null } | undefined;
              providerAdapterId = cfgRow?.providerAdapterId ?? undefined;
              if (cfgRow?.configJson) {
                try {
                  const parsed = JSON.parse(cfgRow.configJson) as { executionAuthorization?: unknown };
                  executionAuthorized = parsed.executionAuthorization === "external_execution";
                } catch { /* ignore malformed config_json */ }
              }
            }
          } catch { /* ignore on schemas without enrollment tables */ }
        }
        const compat = validateActivationModeCompatibility({
          requiredActivationMode: input.requiredActivationMode,
          transport: requestedReviewerTransport,
          providerAdapterId,
          executionAuthorized,
        });
        if (!compat.admissible) {
          throw new Error(`${compat.blockerCode ?? "provider_capability_mismatch"}: ${compat.reason ?? "Route transport/installation does not satisfy requiredActivationMode."}`);
        }
      }
      const requestedProfileId = requestedTransport === "native_cdp" ? input.browserProfileId : undefined;
      let requestedProvider: WebUiProviderId = (input.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiProviderId;
      if (input.webuiProvider !== undefined && !input.webuiProvider.trim()) {
        throw new Error("webuiProvider must be a non-empty provider identifier when supplied.");
      }
      // P0.26 / Item #10: Project-bound routes require an explicit webuiProjectBindingRevision
      // and must match the Project binding's provider.
      if (input.webuiProjectBindingId) {
        if (input.webuiProjectBindingRevision === undefined) {
          throw new Error("Project-bound review routes require an explicit webuiProjectBindingRevision.");
        }
        const checked = validateRouteProjectBinding({
          database,
          bindingId: input.webuiProjectBindingId,
          expectedBindingRevision: input.webuiProjectBindingRevision,
          expectedBrowserProfileId: requestedProfileId,
          workSessionId: input.workSessionId,
          requireVerifiedIsolation: true,
        });
        if (!checked.ok) {
          throw new Error(`Invalid WebUI Project binding for review route (${checked.code}): ${checked.message}`);
        }
        if (input.webuiProvider && requestedProvider !== checked.binding.provider) {
          throw new Error(
            `Review route webuiProvider "${requestedProvider}" does not match Project binding provider "${checked.binding.provider}".`,
          );
        }
        requestedProvider = checked.binding.provider;
      }
      const assertProviderCapabilities = (
        provider: WebUiProviderId,
        mode: ReviewRouteMode,
        settlementMode: ReviewSettlementMode,
        transport: ReviewDeliveryTransport,
        purpose: ReviewRoutePurpose,
        hasProjectBinding: boolean,
      ): void => {
        if (
          settlementMode === "delivery_scoped_client"
          && (transport !== "native_cdp" || (purpose !== "review_loop" && purpose !== "supervisor_transport"))
        ) {
          throw new Error("delivery_scoped_client settlement requires native_cdp delivery with review_loop or supervisor_transport purpose.");
        }
        if (transport !== "native_cdp") return;
        const capabilities = providers.getCapabilities(provider);
        if (!capabilities?.supportsNativeReviewDelivery) {
          throw new Error(`WebUI provider "${provider}" does not support native_cdp review delivery; no capable browser driver is registered.`);
        }
        if (mode === "pinned_conversation" && !capabilities.supportsPinnedConversationBinding) {
          throw new Error(`WebUI provider "${provider}" does not support pinned_conversation binding.`);
        }
        if (settlementMode === "delivery_scoped_client" && !capabilities.supportsDeliveryScopedClientSettlement) {
          throw new Error(`WebUI provider "${provider}" does not support delivery-scoped client settlement.`);
        }
        if (hasProjectBinding && !capabilities.supportsProjectPolicy) {
          throw new Error(`WebUI provider "${provider}" does not support verified WebUI Project policy bindings.`);
        }
      };
      const now = new Date().toISOString();
      const configured = database.sqlite.transaction((): ReviewRoute => {
        const existing = getRouteBySession(input.workSessionId);
        if (!existing) {
          // Creation validates the fully resolved request/default tuple. Do
          // not apply these defaults to an update: omitted route properties
          // inherit the existing durable route below.
          if (requestedTransport === "native_cdp" && !requestedProfileId) {
            throw new Error("Native CDP review delivery requires an explicitly selected browser profile.");
          }
          assertProviderCapabilities(requestedProvider, input.mode, requestedSettlementMode, requestedTransport, requestedPurpose, Boolean(input.webuiProjectBindingId));
          const id = `route_${randomUUID()}`;
          const insertResult = database.db.insert(reviewRoutes).values({
            id,
            workSessionId: input.workSessionId,
            ownerPrincipalId: input.ownerPrincipalId,
            ownerContextId: input.ownerContextId,
            installationId: options.installationId ?? null,
            mode: input.mode,
            purpose: input.purpose ?? "review_loop",
            deliveryPolicy: "explicit_user_action",
            deliveryTransport: requestedTransport,
            invocationMode: input.invocationMode ?? deriveInvocationMode(input.reviewerTransport ?? requestedTransport),
            reviewerTransport: input.reviewerTransport ?? requestedTransport,
            contextPolicy: input.contextPolicy ?? deriveContextPolicyFromRouteMode(input.mode),
            enrollmentId: input.enrollmentId ?? null,
            settlementMode: requestedSettlementMode,
            expectedReturnPathPrincipalId: input.expectedReturnPathPrincipalId?.trim() || null,
            expectedConnectorIdentity: input.expectedConnectorIdentity?.trim() || null,
            browserProfileId: requestedProfileId ?? null,
            webuiProvider: requestedProvider,
            webuiProjectBindingId: input.webuiProjectBindingId ?? null,
            webuiProjectBindingRevision: input.webuiProjectBindingRevision ?? null,
            pinnedConversationId: input.pinnedConversationId ?? null,
            skillId: skillId ?? null,
            skillVersion: skillVersion ?? null,
            skillConfigSha256: skillConfigSha256 ?? null,
            maxReviewRounds: input.maxReviewRounds,
            completedReviewRounds: 0,
            admittedReviewRounds: 0,
            status: input.enabled ? "active" : "disabled",
            routeEpoch: 1,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          }).run();
          if (insertResult.changes !== 1) {
            throw new Error(`Review route already exists for work session ${input.workSessionId}.`);
          }
          return getRouteBySession(input.workSessionId)!;
        }

        if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
          throw new Error(`Review route revision conflict; expected ${input.expectedRevision}, current ${existing.revision}.`);
        }
        if (input.maxReviewRounds < existing.admittedReviewRounds) {
          throw new Error(`maxReviewRounds cannot be reduced below ${existing.admittedReviewRounds} already-admitted rounds.`);
        }
        const changedMode = input.mode !== existing.mode
          || (input.pinnedConversationId ?? undefined) !== existing.pinnedConversationId;
        const nextTransport = input.deliveryTransport ?? existing.deliveryTransport;
        const nextSettlementMode = input.settlementMode ?? existing.settlementMode ?? "reviewer_only";
        const nextPurpose = input.purpose ?? existing.purpose;
        const nextProfileId = nextTransport === "native_cdp" ? (input.browserProfileId ?? existing.browserProfileId) : undefined;
        if (nextTransport === "native_cdp" && !nextProfileId) throw new Error("Native CDP review delivery requires an explicitly selected browser profile.");
        const nextProvider: WebUiProviderId = input.webuiProjectBindingId
          ? requestedProvider
          : ((input.webuiProvider?.trim().toLowerCase() || existing.webuiProvider || "chatgpt") as WebUiProviderId);
        const nextProjectBindingId = input.webuiProjectBindingId !== undefined
          ? (input.webuiProjectBindingId || undefined)
          : existing.webuiProjectBindingId;
        assertProviderCapabilities(nextProvider, input.mode, nextSettlementMode, nextTransport, nextPurpose, Boolean(nextProjectBindingId));
        const nextReturnPathPrincipalId = input.expectedReturnPathPrincipalId !== undefined
          ? (input.expectedReturnPathPrincipalId.trim() || undefined)
          : existing.expectedReturnPathPrincipalId;
        const nextConnectorIdentity = input.expectedConnectorIdentity !== undefined
          ? (input.expectedConnectorIdentity.trim() || undefined)
          : existing.expectedConnectorIdentity;
        const nextReviewerTransport = input.reviewerTransport ?? existing.reviewerTransport ?? nextTransport;
        const nextInvocationMode = input.invocationMode ?? existing.invocationMode ?? deriveInvocationMode(nextReviewerTransport);
        const nextContextPolicy = input.contextPolicy ?? existing.contextPolicy ?? deriveContextPolicyFromRouteMode(input.mode);
        const nextEnrollmentId = input.enrollmentId !== undefined ? (input.enrollmentId || undefined) : existing.enrollmentId;
        const changedTransport = nextTransport !== existing.deliveryTransport
          || nextReviewerTransport !== (existing.reviewerTransport ?? existing.deliveryTransport)
          || nextInvocationMode !== (existing.invocationMode ?? deriveInvocationMode(existing.reviewerTransport ?? existing.deliveryTransport))
          || nextContextPolicy !== (existing.contextPolicy ?? deriveContextPolicyFromRouteMode(existing.mode))
          || (nextEnrollmentId ?? null) !== (existing.enrollmentId ?? null)
          || nextSettlementMode !== (existing.settlementMode ?? "reviewer_only")
          || (nextReturnPathPrincipalId ?? null) !== (existing.expectedReturnPathPrincipalId ?? null)
          || (nextConnectorIdentity ?? null) !== (existing.expectedConnectorIdentity ?? null)
          || nextPurpose !== existing.purpose
          || nextProfileId !== existing.browserProfileId
          || nextProvider !== (existing.webuiProvider ?? "chatgpt");
        // Budget-only updates (when mode, transport, project binding, skill
        // provenance, and active status are unchanged and expectedRevision is
        // explicitly provided) update in place without superseding the route
        // epoch or destroying a persistent WebUI conversation.
        const changedBudget = input.maxReviewRounds !== existing.maxReviewRounds;
        const changedProvenance = (skillId ?? null) !== (existing.skillId ?? null)
          || (skillVersion ?? null) !== (existing.skillVersion ?? null)
          || (skillConfigSha256 ?? null) !== (existing.skillConfigSha256 ?? null);
        const nextProjectBindingRevision = input.webuiProjectBindingRevision !== undefined
          ? input.webuiProjectBindingRevision
          : (nextProjectBindingId === existing.webuiProjectBindingId ? existing.webuiProjectBindingRevision : undefined);
        const changedProjectBinding = (nextProjectBindingId ?? null) !== (existing.webuiProjectBindingId ?? null)
          || (nextProjectBindingRevision ?? null) !== (existing.webuiProjectBindingRevision ?? null);
        const changedReturnPath = nextSettlementMode !== (existing.settlementMode ?? "reviewer_only")
          || (nextReturnPathPrincipalId ?? null) !== (existing.expectedReturnPathPrincipalId ?? null)
          || (nextConnectorIdentity ?? null) !== (existing.expectedConnectorIdentity ?? null);
        if (changedProjectBinding || changedReturnPath) {
          // P0: Do not mutate Project binding while an irreversible browser turn is
          // in flight, and do not change return-path authority while an uncertain
          // browser delivery remains unreconciled (Section 3 P0.4).
          const activeThread = database.db.select({ id: reviewThreads.id }).from(reviewThreads)
            .where(and(eq(reviewThreads.routeId, existing.id), eq(reviewThreads.routeEpoch, existing.routeEpoch))).get();
          if (activeThread) {
            const blockedStates = changedProjectBinding
              ? "('dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')"
              : "('uncertain')";
            const inFlight = database.sqlite.prepare(`select id, state from review_browser_turns
              where review_thread_id = ? and state in ${blockedStates}
              limit 1`).get(activeThread.id) as { id: string; state: string } | undefined;
            if (inFlight) {
              throw new Error(
                changedProjectBinding
                  ? `Cannot change WebUI Project binding while browser turn ${inFlight.id} is in irreversible state "${inFlight.state}"; settle or reconcile first.`
                  : `Cannot change review return-path authority while browser turn ${inFlight.id} is in uncertain state "${inFlight.state}"; reconcile first.`,
              );
            }
          }
        }
        const changedEnabled = (input.enabled && existing.status === "disabled")
          || (!input.enabled && existing.status !== "disabled");
        const budgetOnlyInPlace = changedBudget
          && !changedMode
          && !changedTransport
          && !changedProvenance
          && !changedProjectBinding
          && !changedEnabled
          && input.enabled
          && input.expectedRevision !== undefined;
        const changesGeneration = changedMode || changedTransport || (changedBudget && !budgetOnlyInPlace)
          || changedProvenance || changedProjectBinding || changedEnabled;
        // R-002/K17-016: route replacement admission evaluates the CURRENT
        // invocation lifecycle, not only explicit uncertainty:
        //   uncertain                                -> reconcile first (never superseded)
        //   dispatched/accepted/picked_up/inspecting -> explicit operator
        //                                               takeover required
        //   pending / blocked_* (not dispatched)     -> replacement permitted
        //   settled/expired/superseded/cancelled     -> normal next-round routing
        if (changesGeneration && (changedTransport || input.enrollmentId !== undefined)) {
          const ambiguous = database.sqlite.prepare(`
            select id, state from reviewer_invocations
             where work_session_id = ?
               and state = 'uncertain'
               and route_epoch <= ?
             limit 1
          `).get(existing.workSessionId, existing.routeEpoch) as { id: string; state: string } | undefined;
          if (ambiguous) {
            throw new Error(
              `Cannot replace the reviewer route while invocation ${ambiguous.id} is "${ambiguous.state}"; reconcile the ambiguous provider execution first (reviewer invocation reconcile).`,
            );
          }
          // K18-012: admission inspects the AUTHORITATIVE dispatch-attempt
          // state, not just the invocation projection. An invocation can be
          // `pending` while its dispatch attempt has already crossed the send
          // boundary — replacement during that window would supersede an
          // in-flight transmission.
          const boundaryCrossed = database.sqlite.prepare(`
            select a.id, a.state, a.invocation_id as invocationId
              from reviewer_dispatch_attempts a
              join reviewer_invocations i on i.id = a.invocation_id
             where i.work_session_id = ?
               and i.route_epoch <= ?
               and a.state in ('dispatch_boundary_crossed', 'uncertain')
             order by a.rowid desc
             limit 1
          `).get(existing.workSessionId, existing.routeEpoch) as { id: string; state: string; invocationId: string } | undefined;
          if (boundaryCrossed) {
            throw new Error(
              `Cannot replace the reviewer route: dispatch attempt ${boundaryCrossed.id} for invocation ${boundaryCrossed.invocationId} is "${boundaryCrossed.state}" (send boundary crossed; provider response outstanding). Reconcile the attempt first.`,
            );
          }
          // K18-013: EVERY unresolved in-flight invocation requires its own
          // disposition — one takeover record never authorizes superseding
          // unrelated active executions.
          const inFlightAll = database.sqlite.prepare(`
            select id, state from reviewer_invocations
             where work_session_id = ?
               and state in ('dispatched', 'accepted', 'picked_up', 'inspecting')
               and route_epoch <= ?
             order by updated_at asc
          `).all(existing.workSessionId, existing.routeEpoch) as Array<{ id: string; state: string }>;
          const takeover = input.operatorTakeover;
          if (inFlightAll.length > 0 && !takeover) {
            const first = inFlightAll[0]!;
            throw new Error(
              `Cannot replace the reviewer route while invocation ${first.id} is "${first.state}"${inFlightAll.length > 1 ? ` (and ${inFlightAll.length - 1} more in-flight invocation(s))` : ""}; each previous provider execution requires an explicit operator-authorized takeover recording its disposition, or reconcile them first.`,
            );
          }
          if (inFlightAll.length > 0 && takeover) {
            if (!takeover.disposition || takeover.disposition.trim().length === 0) {
              throw new Error("Operator takeover requires a nonempty disposition of the previous reviewer execution.");
            }
            if (!takeover.authorizedByPrincipalId || takeover.authorizedByPrincipalId.trim().length === 0) {
              throw new Error("Operator takeover requires the authorizing principal.");
            }
            if (input.ownerPrincipalId !== takeover.authorizedByPrincipalId) {
              throw new Error("Operator takeover must be authorized by the route's owner principal.");
            }
            try {
              for (const inFlight of inFlightAll) {
                // K18-013: one audit record PER affected obligation.
                database.sqlite.prepare(`
                  insert into review_route_takeovers (
                    id, route_id, superseded_route_epoch, invocation_id, invocation_state,
                    disposition, authorized_by_principal_id, created_at
                  ) values (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                  `rrt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}_${inFlight.id.slice(-8)}`,
                  existing.id,
                  existing.routeEpoch,
                  inFlight.id,
                  inFlight.state,
                  takeover.disposition.trim().slice(0, 500),
                  takeover.authorizedByPrincipalId,
                  now,
                );
              }
            } catch {
              // Pre-migration table: fail closed rather than silently
              // superseding in-flight executions without their records.
              throw new Error(
                "Operator takeover requires the review_route_takeovers record (schema migration); refusing in-flight replacement without an audit record.",
              );
            }
          }
        }
        if (changesGeneration) {
          // K18-009: the pending-submission replacement obligations are written
          // INSIDE this same transaction (before supersession touches the
          // invocations), so a live route replacement can never leave a
          // pending submission without an actionable replacement — startup
          // recovery is only the interrupted-obligation backstop.
          // K19-008: EVERY nonterminal invocation under the superseded epoch
          // gets its own replacement obligation — one takeover disposition
          // never silently discards unrelated active executions. The
          // per-protocol lifecycle rules live in the materialization service;
          // route DISABLEMENT (no new epoch) never creates obligations that
          // would keep trying to materialize work under an inactive route.
          const supersedingInvocations = database.sqlite.prepare(`
            select id from reviewer_invocations
             where route_id = ? and route_epoch <= ?
               and state not in ('settled', 'superseded', 'cancelled', 'expired')
          `).all(existing.id, existing.routeEpoch) as Array<{ id: string }>;
          const nextEpoch = existing.routeEpoch + 1;
          for (const invocationRow of supersedingInvocations) {
            // K19-007: obligation + dedicated reviewer.replacement.ready
            // dispatch event in ONE transaction when the outbox is available;
            // startup-recovery callers without the outbox persist the
            // obligation alone (the recovery backstop re-drives it).
            if (options.dispatchOutbox) {
              recordReplacementObligationWithDispatch(database, options.dispatchOutbox, {
                routeId: existing.id,
                newRouteEpoch: nextEpoch,
                workSessionId: existing.workSessionId,
                supersededInvocationId: invocationRow.id,
              });
            } else {
              recordReplacementObligation(database, {
                routeId: existing.id,
                newRouteEpoch: nextEpoch,
                workSessionId: existing.workSessionId,
                supersededInvocationId: invocationRow.id,
              });
            }
          }
          supersedeRouteEpoch(existing.id, existing.routeEpoch, now);
          try {
            database.sqlite.prepare(`
              update reviewer_invocations
                 set state = 'superseded',
                     claim_fencing_token = null,
                     claim_lease_expires_at = null,
                     revision = revision + 1,
                     updated_at = ?
               where route_id = ? and route_epoch <= ?
                 and state not in ('settled', 'superseded', 'cancelled')
            `).run(now, existing.id, existing.routeEpoch);
          } catch { /* pre-v148 schema */ }
        }
        database.db.update(reviewRoutes).set({
          mode: input.mode,
          purpose: nextPurpose,
          deliveryTransport: nextTransport,
          invocationMode: nextInvocationMode,
          reviewerTransport: nextReviewerTransport,
          contextPolicy: nextContextPolicy,
          enrollmentId: nextEnrollmentId ?? null,
          settlementMode: nextSettlementMode,
          expectedReturnPathPrincipalId: nextReturnPathPrincipalId ?? null,
          expectedConnectorIdentity: nextConnectorIdentity ?? null,
          browserProfileId: nextProfileId ?? null,
          webuiProvider: nextProvider,
          webuiProjectBindingId: nextProjectBindingId ?? null,
          webuiProjectBindingRevision: nextProjectBindingRevision ?? null,
          pinnedConversationId: input.pinnedConversationId ?? null,
          skillId: skillId ?? null,
          skillVersion: skillVersion ?? null,
          skillConfigSha256: skillConfigSha256 ?? null,
          maxReviewRounds: input.maxReviewRounds,
          status: input.enabled ? "active" : "disabled",
          routeEpoch: changesGeneration ? existing.routeEpoch + 1 : existing.routeEpoch,
          revision: existing.revision + 1,
          warningAcknowledgedAt: existing.warningAcknowledgedAt ?? null,
          updatedAt: now,
        }).where(eq(reviewRoutes.id, existing.id)).run();
        if (budgetOnlyInPlace) {
          database.db.update(reviewThreads).set({
            maxRounds: input.maxReviewRounds,
            revision: sql`${reviewThreads.revision} + 1`,
          }).where(and(
            eq(reviewThreads.routeId, existing.id),
            eq(reviewThreads.routeEpoch, existing.routeEpoch),
            sql`${reviewThreads.status} != 'closed'`,
          )).run();
          if (emit) {
            emit("review.route.budget_changed", existing.workSessionId, {
              routeId: existing.id,
              routeEpoch: existing.routeEpoch,
              previousMaxReviewRounds: existing.maxReviewRounds,
              maxReviewRounds: input.maxReviewRounds,
              revision: existing.revision + 1,
            });
          }
        }
        if (!changesGeneration && input.enabled) syncThreadDeliveryStatus(existing.id, existing.routeEpoch, "active", now);
        return getRouteBySession(input.workSessionId)!;
      });
      return configured();
    },

    getRouteBySession,

    getHandoffById,
    getHandoffBySubmission,

    getCanonicalReviewPacketByHandoff(handoffId) {
      const handoffRow = database.db.select({
        packetJson: reviewHandoffs.packetJson,
        packetSha256: reviewHandoffs.packetSha256,
      }).from(reviewHandoffs).where(eq(reviewHandoffs.id, handoffId)).get();

      if (handoffRow?.packetJson && handoffRow?.packetSha256) {
        const actualSha = createHash("sha256").update(handoffRow.packetJson).digest("hex");
        if (actualSha !== handoffRow.packetSha256) {
          return {
            ok: false,
            code: "packet_integrity_failed",
            message: `Canonical review packet SHA-256 mismatch for handoff ${handoffId}.`,
          };
        }
        try {
          const packet = JSON.parse(handoffRow.packetJson) as Record<string, unknown>;
          if (packet.version !== 1) {
            return {
              ok: false,
              code: "packet_integrity_failed",
              message: `Canonical review packet for handoff ${handoffId} has invalid version.`,
            };
          }
          return { ok: true, packet, payloadSha256: handoffRow.packetSha256 };
        } catch {
          return {
            ok: false,
            code: "packet_integrity_failed",
            message: `Canonical review packet JSON for handoff ${handoffId} is corrupted.`,
          };
        }
      }

      // Legacy fallback: check review_thread_messages for pre-v149 handoffs.
      const row = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, handoffId)).get();
      if (!row) {
        return {
          ok: false,
          code: "packet_unavailable",
          message: `Canonical review packet not persisted for handoff ${handoffId}.`,
        };
      }
      if (createHash("sha256").update(row.payloadJson).digest("hex") !== row.payloadSha256) {
        return {
          ok: false,
          code: "packet_integrity_failed",
          message: `Legacy review thread packet SHA-256 mismatch for handoff ${handoffId}.`,
        };
      }
      try {
        const packet = JSON.parse(row.payloadJson) as Record<string, unknown>;
        if (packet.version !== 1) {
          return {
            ok: false,
            code: "packet_unavailable",
            message: `Review packet for handoff ${handoffId} has not been populated.`,
          };
        }
        return { ok: true, packet, payloadSha256: row.payloadSha256 };
      } catch {
        return {
          ok: false,
          code: "packet_integrity_failed",
          message: `Review thread packet JSON for handoff ${handoffId} is corrupted.`,
        };
      }
    },

    getReviewPacketByHandoff(handoffId) {
      const handoffRow = database.db.select({
        packetJson: reviewHandoffs.packetJson,
        packetSha256: reviewHandoffs.packetSha256,
      }).from(reviewHandoffs).where(eq(reviewHandoffs.id, handoffId)).get();
      if (handoffRow?.packetJson && handoffRow?.packetSha256) {
        if (createHash("sha256").update(handoffRow.packetJson).digest("hex") !== handoffRow.packetSha256) return undefined;
        try {
          const packet = JSON.parse(handoffRow.packetJson) as Record<string, unknown>;
          return packet.version === 1 ? packet : undefined;
        } catch { return undefined; }
      }
      const row = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, handoffId)).get();
      if (!row || createHash("sha256").update(row.payloadJson).digest("hex") !== row.payloadSha256) return undefined;
      try {
        const packet = JSON.parse(row.payloadJson) as Record<string, unknown>;
        return packet.version === 1 ? packet : undefined;
      } catch { return undefined; }
    },

    setReviewPacket(input) {
      if (createHash("sha256").update(input.payloadJson).digest("hex") !== input.payloadSha256) {
        throw new Error("Review packet content hash mismatch.");
      }
      const handoffRow = database.db.select({
        id: reviewHandoffs.id,
        packetSha256: reviewHandoffs.packetSha256,
      }).from(reviewHandoffs).where(eq(reviewHandoffs.id, input.handoffId)).get();
      if (!handoffRow) throw new Error("Review handoff does not exist for this packet.");

      // K-WAKE-R2-002: Persist the canonical immutable review packet directly on
      // `review_handoffs` independent of browser-thread presentation. Once written,
      // retries are an immutable no-op (never overwrite the canonical packet).
      if (!handoffRow.packetSha256) {
        database.db.update(reviewHandoffs).set({
          packetJson: input.payloadJson,
          packetSha256: input.payloadSha256,
        }).where(eq(reviewHandoffs.id, input.handoffId)).run();
      } else {
        return;
      }

      // Mirror to review_thread_messages when a thread message exists (mcp_app / native_cdp).
      const row = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, input.handoffId)).get();
      if (!row) return;
      if (row.payloadSha256 === input.payloadSha256) return;
      let current: Record<string, unknown> | undefined;
      try { current = JSON.parse(row.payloadJson) as Record<string, unknown>; } catch { /* corrupt placeholder is replaced only before presentation */ }
      if (current?.version !== undefined) return;
      if (row.status === "presented" || row.status === "reviewer_claimed" || row.status === "feedback_committed") {
        throw new Error("Review packet is immutable after preparation or presentation.");
      }
      const updated = database.db.update(reviewThreadMessages).set({
        payloadJson: input.payloadJson,
        payloadSha256: input.payloadSha256,
        revision: row.revision + 1,
        updatedAt: new Date().toISOString(),
      }).where(and(eq(reviewThreadMessages.id, row.id), eq(reviewThreadMessages.revision, row.revision))).run();
      if (updated.changes !== 1) throw new Error("Review packet preparation revision conflict.");
    },

    createHandoff(input) {
      return database.sqlite.transaction(() => {
        const route = getRouteBySession(input.workSessionId);
        if (!route || route.status === "closed" || route.status === "disabled") throw new Error("Review route is not active.");
        if (route.status !== "active") throw new Error(`Review route is ${route.status}.`);
        if (route.purpose !== "review_loop") {
          throw new Error(`Review route ${route.id} has purpose "${route.purpose}"; review handoffs require purpose="review_loop".`);
        }
        const existing = getHandoffBySubmission(input.workSessionId, input.submissionId, input.reviewEpoch);
        if (existing) {
          // K19-005: a superseded handoff's authority is dead — returning it
          // would silently reuse the old reviewer authority. The (submission,
          // reviewEpoch) unique index permits exactly ONE handoff row per
          // submission lifecycle, so the canonical replacement materializes
          // the SAME row under the replacement route epoch: the submission,
          // snapshot evidence, and diff digest are preserved verbatim; only
          // the reviewer authority (route epoch, status, round) is replaced.
          if (existing.status === "superseded") {
            if (route.admittedReviewRounds >= route.maxReviewRounds) throw new Error("Review round limit reached.");
            const now = new Date().toISOString();
            const nextRound = route.admittedReviewRounds + 1;
            const rematerialized = database.db.update(reviewHandoffs).set({
              routeId: route.id,
              routeEpoch: route.routeEpoch,
              roundNumber: nextRound,
              status: "ready",
              revision: existing.revision + 1,
            }).where(and(
              eq(reviewHandoffs.id, existing.id),
              eq(reviewHandoffs.revision, existing.revision),
              eq(reviewHandoffs.status, "superseded"),
            )).run();
            if (rematerialized.changes !== 1) throw new Error("Superseded handoff rematerialization conflict.");
            const routeUpdate = database.db.update(reviewRoutes).set({
              admittedReviewRounds: nextRound,
              revision: route.revision + 1,
              updatedAt: now,
            }).where(and(eq(reviewRoutes.id, route.id), eq(reviewRoutes.revision, route.revision), eq(reviewRoutes.admittedReviewRounds, route.admittedReviewRounds))).run();
            if (routeUpdate.changes !== 1) throw new Error("Review route round admission conflict.");
            return getHandoffBySubmission(input.workSessionId, input.submissionId, input.reviewEpoch)!;
          }
          if (existing.snapshotKind !== input.snapshotKind || existing.snapshotRef !== input.snapshotRef || existing.diffSha256 !== input.diffSha256) {
            throw new Error("Review handoff idempotency conflict: submission identity is already bound to different snapshot content.");
          }
          return existing;
        }
        if (route.admittedReviewRounds >= route.maxReviewRounds) throw new Error("Review round limit reached.");
        const id = `handoff_${randomUUID()}`;
        const now = new Date().toISOString();

        // Manual delivery has explicit manual semantics: create the durable
        // handoff directly without manufacturing any synthetic review_threads
        // or review_thread_messages row.
        if (route.deliveryTransport === "manual") {
          const nextRound = route.admittedReviewRounds + 1;
          database.db.insert(reviewHandoffs).values({
            id,
            routeId: route.id,
            workSessionId: input.workSessionId,
            submissionId: input.submissionId,
            reviewEpoch: input.reviewEpoch,
            snapshotKind: input.snapshotKind,
            snapshotRef: input.snapshotRef,
            diffSha256: input.diffSha256,
            routeEpoch: route.routeEpoch,
            roundNumber: nextRound,
            status: "ready",
            revision: 1,
            createdAt: now,
          }).run();
          const routeUpdate = database.db.update(reviewRoutes).set({
            admittedReviewRounds: nextRound,
            revision: route.revision + 1,
            updatedAt: now,
          }).where(and(eq(reviewRoutes.id, route.id), eq(reviewRoutes.revision, route.revision), eq(reviewRoutes.admittedReviewRounds, route.admittedReviewRounds))).run();
          if (routeUpdate.changes !== 1) throw new Error("Review route round admission conflict.");
          return getHandoffBySubmission(input.workSessionId, input.submissionId, input.reviewEpoch)!;
        }

        // For active mcp_app and native_cdp routes, the single ReviewRouteMaterializer
        // MUST have already established an active current-epoch reviewer thread before
        // worker dispatch. Fail closed BEFORE incrementing admittedReviewRounds rather
        // than manufacturing a generic pending kontrol_ui fallback thread.
        const thread = database.db.select().from(reviewThreads).where(and(
          eq(reviewThreads.routeId, route.id),
          eq(reviewThreads.routeEpoch, route.routeEpoch),
        )).get();
        if (
          !thread
          || thread.routeId !== route.id
          || thread.routeEpoch !== route.routeEpoch
          || thread.workSessionId !== route.workSessionId
          || thread.status !== "active"
        ) {
          throw new Error(
            `review_thread_missing_or_inactive: active ${route.deliveryTransport} review route ${route.id} (epoch ${route.routeEpoch}) requires an existing active current-epoch reviewer thread before creating a handoff.`,
          );
        }
        if (route.deliveryTransport === "native_cdp") {
          if (thread.reviewerPrincipalId !== "webui-reviewer" || thread.browserProfileId !== route.browserProfileId) {
            throw new Error(
              `review_thread_transport_mismatch: native_cdp review route ${route.id} requires an automated webui-reviewer thread bound to profile "${route.browserProfileId ?? "none"}".`,
            );
          }
        } else if (route.deliveryTransport === "mcp_app") {
          if (
            !thread.reviewerPrincipalId?.trim()
            || thread.reviewerPrincipalId === "webui-reviewer"
            || !isActionableReviewerContext(thread.reviewerContextId)
          ) {
            throw new Error(
              `review_thread_transport_mismatch: mcp_app review route ${route.id} requires an active interactive reviewer thread with an authenticated reviewer principal and context.`,
            );
          }
        }

        const nextRound = route.admittedReviewRounds + 1;
        database.db.insert(reviewHandoffs).values({
          id,
          routeId: route.id,
          workSessionId: input.workSessionId,
          submissionId: input.submissionId,
          reviewEpoch: input.reviewEpoch,
          snapshotKind: input.snapshotKind,
          snapshotRef: input.snapshotRef,
          diffSha256: input.diffSha256,
          routeEpoch: route.routeEpoch,
          roundNumber: nextRound,
          status: handoffInitialStatus(route, thread),
          revision: 1,
          createdAt: now,
        }).run();
        const routeUpdate = database.db.update(reviewRoutes).set({
          admittedReviewRounds: nextRound,
          revision: route.revision + 1,
          updatedAt: now,
        }).where(and(eq(reviewRoutes.id, route.id), eq(reviewRoutes.revision, route.revision), eq(reviewRoutes.admittedReviewRounds, route.admittedReviewRounds))).run();
        if (routeUpdate.changes !== 1) throw new Error("Review route round admission conflict.");
        const packet = JSON.stringify({
          handoffId: id,
          submissionId: input.submissionId,
          reviewEpoch: input.reviewEpoch,
          snapshotKind: input.snapshotKind,
          snapshotRef: input.snapshotRef,
          diffSha256: input.diffSha256,
          roundNumber: nextRound,
          requestedDecision: "Review this immutable submission and return approve, changes_requested, or reject with evidence.",
        });
        database.db.insert(reviewThreadMessages).values({
          id: `rtmsg_${randomUUID()}`, threadId: thread.id, routeEpoch: route.routeEpoch,
          workSessionId: input.workSessionId, submissionId: input.submissionId, reviewEpoch: input.reviewEpoch,
          handoffId: id,
          roundNumber: nextRound, kind: nextRound === 1 ? "initial_review" : "resubmission",
          payloadJson: packet, payloadSha256: createHash("sha256").update(packet).digest("hex"),
          status: "queued",
          revision: 1, createdAt: now, updatedAt: now,
        }).run();
        return getHandoffBySubmission(input.workSessionId, input.submissionId, input.reviewEpoch)!;
      })();
    },

    claimHandoff(input) {
      return database.sqlite.transaction(() => {
        const handoff = getHandoffById(input.handoffId);
        if (!handoff) throw new Error(`Unknown review handoff: ${input.handoffId}`);
        const route = getRouteBySession(handoff.workSessionId);
        if (!route) throw new Error("Review route disappeared before claim.");
        if (handoff.routeEpoch !== route.routeEpoch || route.status !== "active") {
          throw new Error(`Review handoff is not claimable on a ${route.status} route with epoch ${route.routeEpoch}.`);
        }
        // Installation binding: a route created by a different installation
        // (e.g. this DB restored into a new state dir) can never be claimed
        // over — the installation id is server-issued, never self-asserted.
        if (options.installationId && route.installationId && route.installationId !== options.installationId) {
          throw new Error(`Review handoff belongs to a different installation (${route.installationId}); this instance (${options.installationId}) cannot claim it.`);
        }
        if (route.mode === "isolated_review" || route.mode === "persistent_project_thread" || route.mode === "persistent_session_thread") {
          if (!input.reviewThreadId) throw new Error(`An activated reviewer thread is required to claim ${route.mode}.`);
          const thread = database.db.select().from(reviewThreads).where(and(
            eq(reviewThreads.id, input.reviewThreadId), eq(reviewThreads.routeId, route.id),
            eq(reviewThreads.routeEpoch, route.routeEpoch), eq(reviewThreads.workSessionId, route.workSessionId),
          )).get();
          if (!thread || thread.status !== "active") throw new Error("Review thread is not active for this route epoch.");
          if (thread.reviewerPrincipalId !== input.principalId) throw new Error("Reviewer principal does not match the activated review thread.");
          if (thread.reviewerContextId !== input.ownerContextId) throw new Error("Reviewer context is not bound to the activated review thread.");
        } else if (route.mode === "isolated_invocation") {
          if (!input.ownerContextId.startsWith("enrollment:")) {
            throw new Error("Isolated external invocation handoff must be claimed via an authenticated external reviewer enrollment.");
          }
          const enrollmentId = input.ownerContextId.slice("enrollment:".length);
          if (route.enrollmentId && route.enrollmentId !== enrollmentId) {
            throw new Error(`Review handoff is bound to enrollment ${route.enrollmentId}, not ${enrollmentId}.`);
          }
          const enrRow = database.sqlite.prepare(
            "select reviewer_principal_id, status from external_reviewer_enrollments where id = ? limit 1",
          ).get(enrollmentId) as { reviewer_principal_id?: string; status?: string } | undefined;
          if (!enrRow || enrRow.status !== "active" || enrRow.reviewer_principal_id !== input.principalId) {
            throw new Error("External reviewer enrollment is inactive or does not match the authenticated reviewer principal.");
          }
        } else {
          const required = route.pinnedConversationId ?? route.ownerContextId;
          if (input.principalId !== route.ownerPrincipalId || input.ownerContextId !== required) {
            throw new Error("Review handoff must be claimed by the pinned reviewer context.");
          }
        }
        const nowDate = new Date();
        const now = nowDate.toISOString();
        const leaseMs = Math.max(1_000, Math.min(input.claimLeaseMs ?? 15 * 60_000, 60 * 60_000));
        const claimExpiresAt = new Date(nowDate.getTime() + leaseMs).toISOString();
        const reclaimingExpiredClaim = handoff.status === "claimed"
          && Boolean(handoff.claimExpiresAt)
          && Date.parse(handoff.claimExpiresAt!) <= nowDate.getTime();
        if (handoff.status === "claimed" && !reclaimingExpiredClaim) {
          if (handoff.claimedByPrincipalId === input.principalId
            && handoff.claimedByOwnerContextId === input.ownerContextId
            && handoff.revision === input.expectedRevision) return handoff;
          throw new Error("Review handoff already has a live reviewer claim.");
        }
        const expectedSource = reclaimingExpiredClaim
          ? "claimed"
          : handoff.status === "ready" ? "ready" : "awaiting_attachment";
        const updated = database.db.update(reviewHandoffs).set({
          status: "claimed",
          claimedByPrincipalId: input.principalId,
          claimedByOwnerContextId: input.ownerContextId,
          destinationConversationId: input.destinationConversationId ?? null,
          claimedAt: now,
          claimExpiresAt,
          revision: input.expectedRevision + 1,
        }).where(and(
          eq(reviewHandoffs.id, input.handoffId),
          eq(reviewHandoffs.revision, input.expectedRevision),
          eq(reviewHandoffs.status, expectedSource),
          ...(reclaimingExpiredClaim ? [sql`${reviewHandoffs.claimExpiresAt} <= ${now}`] : []),
        )).run();
        if (updated.changes !== 1) throw new Error("Review handoff claim conflict or invalid lifecycle state.");
        const thread = input.reviewThreadId ? database.db.select().from(reviewThreads).where(eq(reviewThreads.id, input.reviewThreadId)).get() : undefined;
        if (thread) database.db.update(reviewThreadMessages).set({ status: "reviewer_claimed", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
          .where(and(eq(reviewThreadMessages.handoffId, input.handoffId), eq(reviewThreadMessages.threadId, thread.id))).run();
        const row = database.db.select().from(reviewHandoffs).where(eq(reviewHandoffs.id, input.handoffId)).get();
        if (!row) throw new Error("Review handoff disappeared after claim.");
        return rowToHandoff(row);
      })();
    },

    claimForBrowserTurn(input) {
      const ownerContextId = `webui-turn:${input.attemptId}`;
      return database.sqlite.transaction(() => {
        const handoff = getHandoffById(input.handoffId);
        if (!handoff) throw new Error(`Unknown review handoff: ${input.handoffId}`);
        const route = getRouteBySession(handoff.workSessionId);
        if (!route || route.status !== "active" || route.routeEpoch !== input.routeEpoch || route.deliveryTransport !== "native_cdp") {
          throw new Error("Native CDP review route is not active for this browser turn.");
        }
        if (handoff.routeEpoch !== input.routeEpoch) {
          throw new Error("Review handoff route epoch does not match browser turn.");
        }
        const nowDate = new Date();
        const now = nowDate.toISOString();
        const leaseMs = Math.max(1_000, Math.min(input.claimLeaseMs ?? 15 * 60_000, 60 * 60_000));
        const claimExpiresAt = new Date(nowDate.getTime() + leaseMs).toISOString();
        if (handoff.status === "claimed") {
          if (handoff.claimedByOwnerContextId === ownerContextId && handoff.claimedByPrincipalId === input.reviewerPrincipalId) {
            return handoff;
          }
          const expired = Boolean(handoff.claimExpiresAt) && Date.parse(handoff.claimExpiresAt!) <= nowDate.getTime();
          if (!expired) {
            throw new Error("Review handoff already has a live reviewer claim.");
          }
        } else if (!["ready", "awaiting_attachment"].includes(handoff.status)) {
          throw new Error(`Review handoff is in non-claimable state "${handoff.status}".`);
        }
        const updated = database.db.update(reviewHandoffs).set({
          status: "claimed",
          claimedByPrincipalId: input.reviewerPrincipalId,
          claimedByOwnerContextId: ownerContextId,
          claimedAt: now,
          claimExpiresAt,
          revision: handoff.revision + 1,
        }).where(and(
          eq(reviewHandoffs.id, handoff.id),
          eq(reviewHandoffs.revision, handoff.revision),
        )).run();
        if (updated.changes !== 1) throw new Error("Review handoff claim conflict for browser turn.");
        database.db.update(reviewThreadMessages).set({ status: "reviewer_claimed", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
          .where(and(eq(reviewThreadMessages.handoffId, input.handoffId), eq(reviewThreadMessages.threadId, input.reviewThreadId))).run();
        const row = database.db.select().from(reviewHandoffs).where(eq(reviewHandoffs.id, input.handoffId)).get();
        if (!row) throw new Error("Review handoff disappeared after browser-turn claim.");
        return rowToHandoff(row);
      })();
    },

    renewHandoffClaim(input) {
      return database.sqlite.transaction(() => {
        const handoff = getHandoffById(input.handoffId);
        if (!handoff) throw new Error(`Unknown review handoff: ${input.handoffId}`);
        const route = getRouteBySession(handoff.workSessionId);
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        if (!route || route.status !== "active" || handoff.routeEpoch !== route.routeEpoch) {
          throw new Error("Review claim cannot be renewed for an inactive or stale route.");
        }
        if (handoff.status !== "claimed" || handoff.revision !== input.expectedRevision
          || handoff.claimedByPrincipalId !== input.principalId
          || handoff.claimedByOwnerContextId !== input.ownerContextId
          || !handoff.claimedAt || !handoff.claimExpiresAt || Date.parse(handoff.claimExpiresAt) <= nowMs) {
          throw new Error("Review claim is expired, released, or bound to a different reviewer.");
        }
        // The cumulative claim budget is measured from the original claim so a
        // reviewer cannot extend one handoff indefinitely with repeated
        // renewals. The per-renewal lease is bounded and clamped to the budget.
        const maximumClaimDurationMs = 2 * 60 * 60_000;
        const maximumExpiry = Date.parse(handoff.claimedAt) + maximumClaimDurationMs;
        const requestedLeaseMs = Math.max(60_000, Math.min(input.claimLeaseMs ?? 15 * 60_000, 30 * 60_000));
        const claimExpiresAt = new Date(Math.min(nowMs + requestedLeaseMs, maximumExpiry)).toISOString();
        if (Date.parse(claimExpiresAt) <= nowMs) throw new Error("The maximum cumulative review-claim duration has elapsed.");
        const updated = database.db.update(reviewHandoffs).set({
          claimExpiresAt,
          revision: input.expectedRevision + 1,
        }).where(and(
          eq(reviewHandoffs.id, handoff.id),
          eq(reviewHandoffs.revision, input.expectedRevision),
          eq(reviewHandoffs.status, "claimed"),
          eq(reviewHandoffs.claimedByPrincipalId, input.principalId),
          eq(reviewHandoffs.claimedByOwnerContextId, input.ownerContextId),
          sql`${reviewHandoffs.claimExpiresAt} > ${now}`,
        )).run();
        if (updated.changes !== 1) throw new Error("Review claim renewal compare-and-swap conflict.");
        return getHandoffById(input.handoffId)!;
      })();
    },

    markHandoffStatus(input) {
      return database.sqlite.transaction(() => {
      const now = new Date().toISOString();
      const current = database.db.select().from(reviewHandoffs).where(eq(reviewHandoffs.id, input.handoffId)).get();
      if (!current) throw new Error("Review handoff not found.");
      const rowStatus = current.status as ReviewHandoffStatus;
      const allowedSources: Record<string, string[]> = {
        feedback_committed: ["claimed"],
        awaiting_attachment: ["claimed"],
        ready: ["claimed"],
      };
      const sourceStatuses = allowedSources[input.nextStatus] ?? [];
      if (!sourceStatuses.includes(rowStatus)) throw new Error(`Review handoff transition ${rowStatus} -> ${input.nextStatus} is not allowed.`);
      const values: Record<string, unknown> = {
        status: input.nextStatus,
        revision: input.expectedRevision + 1,
      };
      if (input.nextStatus === "awaiting_attachment" || input.nextStatus === "ready" || input.nextStatus === "feedback_committed") {
        values.claimedByPrincipalId = null;
        values.claimedByOwnerContextId = null;
        values.claimedAt = null;
        values.claimExpiresAt = null;
      }
      if (input.completed) values.completedAt = now;
      const updated = database.db.update(reviewHandoffs).set(values).where(and(
        eq(reviewHandoffs.id, input.handoffId),
        eq(reviewHandoffs.revision, input.expectedRevision),
        eq(reviewHandoffs.status, rowStatus),
      )).run();
      if (updated.changes !== 1) throw new Error("Review handoff status transition conflict.");
      if (input.nextStatus === "feedback_committed") {
        database.db.update(reviewRoutes).set({
          completedReviewRounds: sql`${reviewRoutes.completedReviewRounds} + 1`,
          revision: sql`${reviewRoutes.revision} + 1`, updatedAt: now,
        }).where(eq(reviewRoutes.id, current.routeId)).run();
        database.db.update(reviewThreadMessages).set({ status: "feedback_committed", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
          .where(and(eq(reviewThreadMessages.workSessionId, current.workSessionId), eq(reviewThreadMessages.submissionId, current.submissionId), eq(reviewThreadMessages.reviewEpoch, current.reviewEpoch))).run();
      } else if (input.nextStatus === "awaiting_attachment" || input.nextStatus === "ready") {
        database.db.update(reviewThreadMessages).set({ status: "presented", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
          .where(eq(reviewThreadMessages.handoffId, input.handoffId)).run();
      }
      const row = database.db.select().from(reviewHandoffs).where(eq(reviewHandoffs.id, input.handoffId)).get();
      if (!row) throw new Error("Review handoff disappeared after transition.");
      return rowToHandoff(row);
      })();
    },

    incrementCompletedRound(input) {
      const current = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, input.routeId)).get();
      if (!current) throw new Error("Review route disappeared.");
      const updated = database.db.update(reviewRoutes).set({
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
      }).where(and(
        eq(reviewRoutes.id, input.routeId),
        eq(reviewRoutes.revision, input.expectedRevision),
      )).run();
      if (updated.changes !== 1) throw new Error("Review route increment conflict.");
      const row = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, input.routeId)).get();
      return rowToRoute(row!);
    },

    markWarningAcknowledged(input) {
      const existing = getRouteBySession(input.workSessionId);
      if (!existing) throw new Error("No review route is configured for this work session.");
      if (input.expectedRevision !== existing.revision) {
        throw new Error(`Review route revision conflict; expected ${input.expectedRevision}, current ${existing.revision}.`);
      }
      database.db.update(reviewRoutes).set({
        warningAcknowledgedAt: new Date().toISOString(),
        revision: existing.revision + 1,
        updatedAt: new Date().toISOString(),
      }).where(eq(reviewRoutes.id, existing.id)).run();
      return getRouteBySession(input.workSessionId)!;
    },

    setStatus(input) {
      return database.sqlite.transaction(() => {
        const existing = getRouteBySession(input.workSessionId);
        if (!existing) throw new Error("No review route is configured for this work session.");
        if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
          throw new Error(`Review route revision conflict; expected ${input.expectedRevision}, current ${existing.revision}.`);
        }
        const now = new Date().toISOString();
        const disables = (input.status === "disabled" || input.status === "closed")
          && existing.status !== input.status;
        if (disables) supersedeRouteEpoch(existing.id, existing.routeEpoch, now);
        const updated = database.db.update(reviewRoutes).set({
          status: input.status,
          routeEpoch: disables ? existing.routeEpoch + 1 : existing.routeEpoch,
          revision: existing.revision + 1,
          updatedAt: now,
        }).where(and(eq(reviewRoutes.id, existing.id), eq(reviewRoutes.revision, existing.revision))).run();
        if (updated.changes !== 1) throw new Error("Review route status compare-and-swap conflict.");
        if (!disables && (input.status === "active" || input.status === "paused")) {
          syncThreadDeliveryStatus(existing.id, existing.routeEpoch, input.status, now);
        }
        return getRouteBySession(input.workSessionId)!;
      })();
    },

    closeThreadForSession(workSessionId) {
      const now = new Date().toISOString();
      database.sqlite.transaction(() => {
        closeReviewAuthorityForTerminalSession(database, workSessionId, now);
      })();
    },

    close() {
      database.close();
    },
  };
}
