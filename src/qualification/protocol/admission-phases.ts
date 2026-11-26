/**
 * Qualification Admission Phases, Canonical Request Fingerprinting & Ownership
 * Authorization (Q-008, Q-010, Q-011, Section 14 row 4).
 *
 * Extracted from `lifecycle.ts` so admission-phase progression
 * (`reserved -> fixture_created -> route_materialized -> message_created -> dispatch_enqueued -> active`),
 * idempotency fingerprinting, and owner/operator access checks have one focused authority.
 */
import { createHash } from "node:crypto";
import type { BridgeConfig } from "../../bridge/context.js";
import { resolveConfiguredWebUiReturnPath } from "../../config.js";
import type { WebUiConversationMode } from "../../webui-projects/types.js";
import type { FixtureCleanupResult } from "./fixture-cleanup.js";
import { enqueueProtocolFixtureMessage } from "./fixture-factory.js";
import { createQualificationRunStore } from "./run-store.js";
import type { CallerQualificationExpectations } from "./settlement-evidence.js";
import type {
  DurableQualificationRecord,
  QualificationAdmissionPhase,
  WebUiQualificationProtocol,
  WebUiQualificationRun,
} from "./types.js";

export interface AdmitProtocolQualificationArgs {
  workspaceId: string;
  protocol: WebUiQualificationProtocol;
  clientMutationId?: string;
  profileId?: string;
  provider?: string;
  conversationMode?: WebUiConversationMode;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  returnPathPrincipalId?: string;
  connectorIdentity?: string;
  projectBindingId?: string;
  projectBindingRevision?: number;
}

const ADMISSION_PHASE_ORDER: Record<QualificationAdmissionPhase, number> = {
  reserved: 0,
  fixture_created: 1,
  route_materialized: 2,
  message_created: 3,
  dispatch_enqueued: 4,
  active: 5,
};

export function computeQualificationRequestFingerprint(args: AdmitProtocolQualificationArgs): string {
  const canonical = {
    workspaceId: args.workspaceId.trim(),
    protocol: args.protocol,
    profileId: args.profileId?.trim() ?? null,
    provider: args.provider?.trim().toLowerCase() ?? null,
    conversationMode: args.conversationMode ?? null,
    settlementMode: args.settlementMode ?? null,
    returnPathPrincipalId: args.returnPathPrincipalId?.trim() ?? null,
    connectorIdentity: args.connectorIdentity?.trim() ?? null,
    projectBindingId: args.projectBindingId?.trim() ?? null,
    projectBindingRevision: args.projectBindingRevision ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export function hasOperatorQualificationRecoveryOverride(config: BridgeConfig): boolean {
  const ctx = config.connectionContext;
  if (!ctx) return config.principalRole === "reviewer";
  if (ctx.webuiAutomation || ctx.authenticatedParticipant || ctx.participantAuthError) return false;
  return ctx.globalRecoveryCapability === true;
}

export function authorizeQualificationAccess(
  config: BridgeConfig,
  record: DurableQualificationRecord,
  action: string,
): { ok: true } | { ok: false; error: string } {
  const callerPrincipalId = config.connectionContext?.authenticatedPrincipalId ?? config.principalId ?? "reviewer";
  if (record.ownerPrincipalId === callerPrincipalId) {
    return { ok: true };
  }
  if (hasOperatorQualificationRecoveryOverride(config)) {
    return { ok: true };
  }
  return {
    ok: false,
    error: `Forbidden (qualification_owner_denied): principal "${callerPrincipalId}" does not own qualification ${record.qualificationId} (owner="${record.ownerPrincipalId}") and lacks explicit operator recovery capability for ${action}.`,
  };
}

export async function completeQualificationAdmissionPhases(
  config: BridgeConfig,
  record: DurableQualificationRecord,
  params: {
    ownerPrincipalId: string;
    ownerContextId: string;
    protocol: WebUiQualificationProtocol;
    workspaceId: string;
    effectiveProvider: string;
    effectiveProfileId: string;
    effectiveConversationMode: WebUiConversationMode;
    effectiveSettlementMode: "reviewer_only" | "delivery_scoped_client";
    requestedReturnPathPrincipalId?: string;
    requestedConnectorIdentity?: string;
    verifiedBindingId?: string;
    verifiedBindingRevision?: number;
  },
  hooks: {
    cleanupFixture: (qualificationId: string, hasRoute: boolean) => FixtureCleanupResult;
    inspectRun: (qualificationId: string, expected?: CallerQualificationExpectations) => WebUiQualificationRun | undefined;
  },
): Promise<{ ok: true; run: WebUiQualificationRun } | { ok: false; error: string }> {
  const db = config.db!;
  const runStore = createQualificationRunStore(db);
  let currentPhase = record.admissionPhase;

  try {
    let routeId: string | undefined;
    let routeEpoch = 1;
    let threadId: string | undefined;

    const existingRoute = db.sqlite.prepare(
      "select id, route_epoch as routeEpoch from review_routes where work_session_id = ? order by created_at desc limit 1",
    ).get(record.workSessionId) as { id: string; routeEpoch: number } | undefined;
    const existingThread = existingRoute
      ? (db.sqlite.prepare("select id from review_threads where route_id = ? order by created_at desc limit 1").get(existingRoute.id) as { id: string } | undefined)
      : undefined;

    if (ADMISSION_PHASE_ORDER[currentPhase] < ADMISSION_PHASE_ORDER.route_materialized || !existingRoute || !existingThread) {
      const { materializeReviewRoute } = await import("../../review-routing/materializer.js");
      const { route, thread } = await materializeReviewRoute(
        {
          database: db,
          reviewRoutes: config.reviewRoutes!,
          reviewThreads: config.reviewThreads!,
          reviewBrowserController: config.reviewBrowserController,
          providers: config.webuiProviders,
          resolveDefaultReturnPath: (prov) =>
            config.serverConfig ? resolveConfiguredWebUiReturnPath(config.serverConfig, prov) : {},
          eventStore: config.eventStore,
        },
        {
          workSessionId: record.workSessionId,
          enabled: true,
          ownerPrincipalId: params.ownerPrincipalId,
          ownerContextId: params.ownerContextId,
          mode: params.effectiveConversationMode,
          purpose: params.protocol === "kontrol.webui-supervisor-decision.v1" ? "supervisor_transport" : "review_loop",
          deliveryTransport: "native_cdp",
          settlementMode: params.effectiveSettlementMode,
          ...(params.requestedReturnPathPrincipalId ? { expectedReturnPathPrincipalId: params.requestedReturnPathPrincipalId } : {}),
          ...(params.requestedConnectorIdentity ? { expectedConnectorIdentity: params.requestedConnectorIdentity } : {}),
          browserProfileId: params.effectiveProfileId,
          webuiProvider: params.effectiveProvider,
          ...(params.verifiedBindingId ? {
            webuiProjectBindingId: params.verifiedBindingId,
            webuiProjectBindingRevision: params.verifiedBindingRevision,
          } : {}),
          maxReviewRounds: 2,
          requireProfileOwnership: false,
          attachThread: true,
        },
      );
      if (!thread) {
        runStore.recordOutcome(record.qualificationId, {
          executionStatus: "failed",
          detail: `Failed to attach review thread for ${route.id}.`,
        });
        hooks.cleanupFixture(record.qualificationId, true);
        return { ok: false, error: `Qualification fixture route ${route.id} failed to attach an automated review thread.` };
      }
      routeId = route.id;
      routeEpoch = route.routeEpoch;
      threadId = thread.id;
      runStore.updateAdmissionPhase(record.qualificationId, "route_materialized");
      currentPhase = "route_materialized";
    } else {
      routeId = existingRoute.id;
      routeEpoch = existingRoute.routeEpoch;
      threadId = existingThread.id;
    }

    let messageId: string | undefined;
    let messageRevision = 1;
    const existingMsg = db.sqlite.prepare(
      "select id, revision from review_thread_messages where thread_id = ? order by created_at desc limit 1",
    ).get(threadId) as { id: string; revision?: number } | undefined;

    if (ADMISSION_PHASE_ORDER[currentPhase] < ADMISSION_PHASE_ORDER.message_created || !existingMsg) {
      const queued = await enqueueProtocolFixtureMessage(config, {
        protocol: params.protocol,
        workspaceId: params.workspaceId,
        workSessionId: record.workSessionId,
        threadId: threadId!,
        provider: params.effectiveProvider,
        profileId: params.effectiveProfileId,
      });
      if (!queued.ok) {
        runStore.recordOutcome(record.qualificationId, { executionStatus: "failed", detail: queued.error });
        hooks.cleanupFixture(record.qualificationId, true);
        return queued;
      }
      messageId = queued.message.id;
      messageRevision = queued.message.revision;
      runStore.updateAdmissionPhase(record.qualificationId, "message_created");
      currentPhase = "message_created";
    } else {
      messageId = existingMsg.id;
      messageRevision = existingMsg.revision ?? 1;
    }

    if (ADMISSION_PHASE_ORDER[currentPhase] < ADMISSION_PHASE_ORDER.dispatch_enqueued) {
      const dispatchConversationPolicy =
        params.effectiveConversationMode === "persistent_project_thread" || params.effectiveConversationMode === "persistent_session_thread"
          ? "fresh_persistent"
          : params.effectiveConversationMode === "pinned_conversation"
            ? "pinned"
            : "fresh_ephemeral";

      config.dispatchOutbox!.enqueue({
        eventType: "reviewer.browser_turn.ready",
        aggregateId: messageId!,
        aggregateRevision: messageRevision,
        payload: {
          messageId: messageId!,
          threadId: threadId!,
          profileId: params.effectiveProfileId,
          provider: params.effectiveProvider,
          routeEpoch,
          revision: messageRevision,
          conversationPolicy: dispatchConversationPolicy,
          qualificationBootstrap: true,
        },
      });
      runStore.updateAdmissionPhase(record.qualificationId, "dispatch_enqueued");
      currentPhase = "dispatch_enqueued";
    }

    if (ADMISSION_PHASE_ORDER[currentPhase] < ADMISSION_PHASE_ORDER.active) {
      runStore.updateAdmissionPhase(record.qualificationId, "active");
    }

    const run = hooks.inspectRun(record.qualificationId, {
      protocol: params.protocol,
      returnPathPrincipalId: params.requestedReturnPathPrincipalId,
      connectorIdentity: params.requestedConnectorIdentity,
    });
    if (!run) return { ok: false, error: `Failed to project admitted qualification run ${record.qualificationId}.` };
    return { ok: true, run };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    runStore.recordOutcome(record.qualificationId, { executionStatus: "failed", detail: msg });
    hooks.cleanupFixture(record.qualificationId, record.admissionPhase !== "reserved");
    return { ok: false, error: msg };
  }
}
