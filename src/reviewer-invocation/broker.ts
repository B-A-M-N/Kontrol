/**
 * Canonical transport-independent ReviewerInvocationBroker
 * (K-WAKE-003, K-WAKE-004, K-WAKE-015, K-WAKE-R2-009, K-WAKE-R2-012).
 *
 * Pre-transmission crash safety:
 *   1. Refuses blind retry if a prior attempt is `uncertain` or `dispatch_boundary_crossed`.
 *   2. Persists a `reserved` ReviewerDispatchAttempt before network transmission.
 *   3. Marks `dispatch_boundary_crossed` immediately before invoking the adapter.
 *   4. Completes the attempt (`accepted | failed | uncertain`) and updates invocation
 *      state without overwriting a newer `picked_up`/`inspecting`/`settled` state.
 *   5. Non-retryable transport failures transition the invocation to `blocked_confirmation`
 *      so an outbox completion never leaves an invocation silently stranded in `pending`.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";
import type { ReviewerInvocationStore } from "./invocation-store.js";
import {
  deriveRequiredActivationMode,
  evaluateWorkflowRoutingCapability,
  providerAdapterRegistry,
  validateActivationModeCompatibility,
} from "./providers/registry.js";
import { resolveInstallationConfigIdentity, resolveInstallationReadiness } from "./providers/installation-readiness.js";
import { runRecoverableWatchdogSweep } from "./recovery.js";
import type { ReviewerTransportAdapter, TransportDispatchOutcome } from "./transports.js";
import {
  deriveInvocationMode,
  type InvocationResourceKind,
  type RequiredActivationMode,
  type ReviewerContextPolicy,
  type ReviewerInvocation,
  type ReviewerInvocationMode,
  type ReviewerInvocationProtocol,
  type ReviewerInvocationPurpose,
  type ReviewerTransport,
} from "./types.js";

export interface EnqueueReviewerInvocationInput {
  routeId: string;
  routeEpoch: number;
  handoffId?: string;
  resourceKind?: InvocationResourceKind;
  resourceId?: string;
  resourceRevision?: number;
  workSessionId: string;
  workspaceSessionId: string;
  submissionId?: string;
  reviewEpoch?: number;
  packetSha256?: string;
  /** O27-004: Authoritative workflow/route activation requirement, independent of transport config. */
  requiredActivationMode?: RequiredActivationMode;
  inspectionManifestJson?: string;
  inspectionManifestSha256?: string;
  requiresImmutableInspectionManifest?: boolean;
  protocol?: ReviewerInvocationProtocol;
  purpose?: ReviewerInvocationPurpose;
  enrollmentId?: string;
  invocationMode?: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  pickupDeadlineAt?: string;
  maxLifetimeAt?: string;
  /** Optional native CDP browser payload when delegating legacy native_cdp routes. */
  browserTurnPayload?: Record<string, unknown>;
}

export interface InvocationAdmissionService {
  enqueue(input: EnqueueReviewerInvocationInput, now?: Date): { invocation: ReviewerInvocation; created: boolean; outboxEnqueued: boolean };
}

export interface AuthorizedInvocationDispatcher {
  dispatch(invocationId: string, now?: Date, claimToken?: string): Promise<{ invocation?: ReviewerInvocation; outcome: TransportDispatchOutcome }>;
}

export interface ReviewerInvocationBroker extends InvocationAdmissionService, AuthorizedInvocationDispatcher {
  reconcileStartup(now?: Date): { safeToRetry: string[]; fencedUncertain: string[]; restoredAccepted: string[] };
  sweepWatchdogs(now?: Date): { expiredIds: string[] };
}

/** Admission-only broker composition for callers that enqueue without outbound dispatch (K-WAKE-R7-012). */
export function createInvocationAdmissionService(deps: {
  invocations: ReviewerInvocationStore;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
}): InvocationAdmissionService {
  const broker = createReviewerInvocationBroker(deps);
  return { enqueue: broker.enqueue };
}

/** Authorized outbound dispatcher composition requiring mandatory database authority (K-WAKE-R7-012). */
export function createAuthorizedInvocationDispatcher(deps: {
  db: DatabaseHandle;
  invocations: ReviewerInvocationStore;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
  transports?: Partial<Record<ReviewerTransport, ReviewerTransportAdapter>>;
  resolveCredentialGeneration?: (credentialRefId: string) => number | undefined;
  /** O26-005: Measured runtime build identity for promotion subject binding. */
  currentBuildId?: string;
  clock?: () => Date;
}): AuthorizedInvocationDispatcher {
  const broker = createReviewerInvocationBroker(deps);
  return { dispatch: broker.dispatch };
}

export function createReviewerInvocationBroker(deps: {
  db?: DatabaseHandle;
  invocations: ReviewerInvocationStore;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
  transports?: Partial<Record<ReviewerTransport, ReviewerTransportAdapter>>;
  resolveCredentialGeneration?: (credentialRefId: string) => number | undefined;
  /** O26-005: Measured runtime build identity for promotion subject binding. */
  currentBuildId?: string;
  clock?: () => Date;
  /**
   * K18-007/K19-003: execution-trigger admission is FAIL-CLOSED by default —
   * an execution-trigger adapter requires `providerContractVerified` +
   * `installationConfigured` evidence for production dispatch. This option
   * remains only as an operator-owned escape hatch for a notification-only
   * deployment profile; it must be set explicitly and never by inference.
   */
  requireVerifiedProviderContract?: boolean;
  /** K18-007/K19-003: controlled-qualification execution (bypasses the
   * verified-contract admission gate WITHOUT granting any review authority).
   * Receipts produced under this mode carry executionMode
   * `qualification_attempt` and never count as operational qualification
   * until independently verified. MUST be supplied only by an authoritative
   * qualification deployment (the qualification CLI harness), never from
   * remote request data. */
  qualificationMode?: boolean;
}): ReviewerInvocationBroker {
  /** K18-007: resolve the enrollment's provider adapter ID from the durable transport config. */
  const invocationEnrolledProviderAdapterId = (
    db: DatabaseHandle | undefined,
    invocation: ReviewerInvocation,
  ): string | undefined => {
    if (!db || !invocation.enrollmentId) return undefined;
    const row = db.sqlite.prepare(`
      select t.provider_adapter_id as providerAdapterId
        from external_reviewer_enrollments e
        join reviewer_transport_configs t on t.id = e.transport_config_id
       where e.id = ? limit 1
    `).get(invocation.enrollmentId) as { providerAdapterId?: string | null } | undefined;
    return row?.providerAdapterId ?? undefined;
  };
  /** K20-003: resolve the enrollment's durable transport config ID. */
  const resolveEnrollmentTransportConfigId = (db: DatabaseHandle | undefined, enrollmentId: string | undefined): string | undefined => {
    if (!db || !enrollmentId) return undefined;
    const row = db.sqlite.prepare(
      "select transport_config_id as transportConfigId from external_reviewer_enrollments where id = ? limit 1",
    ).get(enrollmentId) as { transportConfigId?: string | null } | undefined;
    return row?.transportConfigId ?? undefined;
  };
  /**
   * K20-003: distinguish a generic metadata notification webhook from a
   * webhook explicitly authorized to start external execution. Authorization
   * is durable configuration: `executionAuthorization: "external_execution"`
   * inside the transport config's config_json. Absent/other values mean the
   * webhook is metadata-notification-only and never triggers execution.
   */
  const resolveWebhookExecutionAuthorization = (db: DatabaseHandle | undefined, enrollmentId: string | undefined): boolean => {
    const cfgId = resolveEnrollmentTransportConfigId(db, enrollmentId);
    if (!db || !cfgId) return false;
    const row = db.sqlite.prepare(
      "select config_json as configJson from reviewer_transport_configs where id = ? and status = 'active' limit 1",
    ).get(cfgId) as { configJson?: string | null } | undefined;
    if (!row?.configJson) return false;
    try {
      const parsed = JSON.parse(row.configJson) as { executionAuthorization?: unknown };
      return parsed.executionAuthorization === "external_execution";
    } catch {
      return false;
    }
  };
  const invocationRequiredModes = new Map<string, RequiredActivationMode>();

  const executionTriggerAdmission = (invocation: ReviewerInvocation): { ok: true } | { ok: false; code: string; reason: string } => {
    const adapterId = invocationEnrolledProviderAdapterId(deps.db, invocation)
      ?? (invocation.transport === "https_webhook" ? "generic_webhook" : undefined);
    const execAuth = resolveWebhookExecutionAuthorization(deps.db, invocation.enrollmentId);
    const explicitRequiredMode = invocationRequiredModes.get(invocation.id);
    const requiredActivationMode = deriveRequiredActivationMode({
      explicitRequiredMode,
      invocationMode: invocation.invocationMode,
      transport: invocation.transport,
      protocol: invocation.protocol,
      executionAuthorized: execAuth,
    });

    // O27-004: Validate structural transport, provider capability, and
    // execution authorization compatibility BEFORE any qualification-mode
    // promotion bypass or transport-specific early return. Qualification mode
    // may bypass previously obtained promotion evidence, NEVER structural
    // provider/transport compatibility or authorization.
    if (explicitRequiredMode !== undefined || adapterId !== undefined) {
      const compat = validateActivationModeCompatibility({
        requiredActivationMode,
        transport: invocation.transport,
        providerAdapterId: adapterId,
        executionAuthorized: execAuth,
      });
      if (!compat.admissible) {
        return {
          ok: false,
          code: compat.blockerCode ?? "provider_capability_mismatch",
          reason: compat.reason ?? `Installation cannot satisfy required activation mode "${requiredActivationMode}".`,
        };
      }
    }

    // Scheduled pickup, manual delivery, and metadata-only wake transports
    // (mcp_events, email_relay) have their own independent admission — they
    // never trigger an external provider execution API; the reviewer claims
    // through the authenticated MCP return path. No provider contract.
    if (
      invocation.transport === "scheduled_pull"
      || invocation.transport === "manual"
      || invocation.transport === "mcp_events"
      || invocation.transport === "email_relay"
    ) {
      return { ok: true };
    }

    // K19-003: FAIL-CLOSED production default — verified execution-trigger
    // admission is REQUIRED unless the deployment explicitly opts out for a
    // notification-only profile (KONTROL-style contract, operator-owned).
    const resolvedAdapterId = adapterId ?? "generic_webhook";
    const adapter = providerAdapterRegistry.get(resolvedAdapterId);
    if (!adapter) {
      return {
        ok: false,
        code: "provider_adapter_unknown",
        reason: `Provider adapter "${resolvedAdapterId}" is not installed; refusing event-push execution dispatch.`,
      };
    }
    const capabilities = adapter.capabilities;

    // O26-001: Wire capability-aware routing directly into production broker
    // admission. If an installation explicitly requires autonomous execution
    // triggering (`executionAuthorization: true`) or attaches a scheduled-pull
    // adapter to an event-push webhook, evaluateWorkflowRoutingCapability fails
    // closed without silent provider substitution.
    if (execAuth || (invocation.invocationMode === "event_push" && capabilities.scheduledPull)) {
      const capCheck = evaluateWorkflowRoutingCapability({
        providerAdapterId: resolvedAdapterId,
        requiredCapability: "autonomous_execution_trigger",
        // Contract/installation promotion is enforced immediately below via
        // resolveInstallationReadiness; check structural adapter capability here.
        providerContractVerified: true,
        installationConfigured: true,
      });
      if (!capCheck.admissible) {
        return {
          ok: false,
          code: capCheck.blockerCode ?? "provider_capability_mismatch",
          reason: capCheck.reason ?? `Provider "${resolvedAdapterId}" cannot satisfy required autonomous execution capability.`,
        };
      }
    }

    // K20-003: a generic metadata notification webhook is NOT an
    // execution-trigger webhook. Only an adapter that explicitly declares
    // `directExecutionTrigger` and is EXPLICITLY authorized for execution
    // (durable `executionAuthorization` in its transport config) may start
    // external execution; metadata-only webhooks follow the notification path.
    if (resolvedAdapterId === "generic_webhook") {
      if (!execAuth) {
        return { ok: true };
      }
    }
    // Notification-only and scheduled-pull adapters never required a
    // provider-native execution contract when used for notification/pull scope.
    if (!capabilities.directExecutionTrigger) {
      return { ok: true };
    }

    // K19-003 & O27-004: Controlled qualification mode bypasses ONLY the
    // requirement for previously obtained promotion evidence — structural
    // compatibility and execution authorization have already been enforced above.
    if (deps.qualificationMode === true) {
      return { ok: true };
    }

    // K20-R2 & O26-005: production execution admission consumes the ONE
    // authoritative installation-readiness projection with actual measured
    // build identity and current credential generation bound fail-closed.
    if (deps.db && invocation.enrollmentId) {
      const cfgId = resolveEnrollmentTransportConfigId(deps.db, invocation.enrollmentId);
      if (cfgId) {
        const cfgIdentity = resolveInstallationConfigIdentity(deps.db.sqlite, cfgId);
        const currentCredentialGeneration = cfgIdentity?.credentialRefId && deps.resolveCredentialGeneration
          ? deps.resolveCredentialGeneration(cfgIdentity.credentialRefId)
          : undefined;
        const effectiveBuildId = deps.currentBuildId ?? process.env.KONTROL_EXPECTED_BUILD_ID ?? process.env.KONTROL_BUILD_ID;
        const requireIdentityBinding = Boolean(
          deps.currentBuildId !== undefined
          || deps.resolveCredentialGeneration !== undefined,
        );
        const readiness = resolveInstallationReadiness(deps.db.sqlite, {
          providerAdapterId: resolvedAdapterId,
          transportConfigId: cfgId,
          currentBuildId: effectiveBuildId,
          currentCredentialGeneration,
          requireIdentityBinding,
        });
        if (!readiness.operationallyQualified) {
          return {
            ok: false,
            code: "installation_not_promoted",
            reason: `Installation "${resolvedAdapterId}/${cfgId}" is not promoted for production execution: ${readiness.promotionBlocker ?? "no promotion evidence"}.`,
          };
        }
        return { ok: true };
      }
    }
    // No durable enrollment/config binding: fail closed for execution-trigger
    // adapters (an execution trigger without a durable installation subject
    // has no promotion authority).
    return {
      ok: false,
      code: "installation_not_promoted",
      reason: `Execution-trigger adapter "${resolvedAdapterId}" has no durable enrollment transport-config binding; production execution triggering is unavailable (controlled qualification mode only).`,
    };
  };
  return {
    enqueue(input, now = new Date()) {
      const invocationMode = input.invocationMode ?? deriveInvocationMode(input.transport);
      if (input.requiredActivationMode) {
        const adapterId = input.enrollmentId && deps.db
          ? (() => {
              const cfgId = resolveEnrollmentTransportConfigId(deps.db, input.enrollmentId);
              if (!cfgId) return undefined;
              const row = deps.db.sqlite.prepare(
                "select provider_adapter_id as providerAdapterId from reviewer_transport_configs where id = ? and status = 'active' limit 1",
              ).get(cfgId) as { providerAdapterId?: string | null } | undefined;
              return row?.providerAdapterId ?? undefined;
            })()
          : undefined;
        const execAuth = resolveWebhookExecutionAuthorization(deps.db, input.enrollmentId);
        const compat = validateActivationModeCompatibility({
          requiredActivationMode: input.requiredActivationMode,
          transport: input.transport,
          providerAdapterId: adapterId,
          executionAuthorized: execAuth,
        });
        if (!compat.admissible) {
          throw new Error(`${compat.blockerCode ?? "provider_capability_mismatch"}: ${compat.reason ?? "Invocation transport/provider does not satisfy requiredActivationMode."}`);
        }
      }
      const { invocation, created } = deps.invocations.createOrGet({
        routeId: input.routeId,
        routeEpoch: input.routeEpoch,
        handoffId: input.handoffId,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        resourceRevision: input.resourceRevision,
        workSessionId: input.workSessionId,
        workspaceSessionId: input.workspaceSessionId,
        submissionId: input.submissionId,
        reviewEpoch: input.reviewEpoch,
        packetSha256: input.packetSha256,
        inspectionManifestJson: input.inspectionManifestJson,
        inspectionManifestSha256: input.inspectionManifestSha256,
        requiresImmutableInspectionManifest: input.requiresImmutableInspectionManifest,
        protocol: input.protocol ?? "kontrol.review-browser-prompt.v1",
        purpose: input.purpose ?? "review_loop",
        enrollmentId: input.enrollmentId,
        invocationMode,
        transport: input.transport,
        contextPolicy: input.contextPolicy,
        pickupDeadlineAt: input.pickupDeadlineAt,
        maxLifetimeAt: input.maxLifetimeAt,
      }, now);
      if (input.requiredActivationMode) {
        invocationRequiredModes.set(invocation.id, input.requiredActivationMode);
      }

      let outboxEnqueued = false;
      if (!created) {
        return { invocation, created, outboxEnqueued };
      }

      if (input.transport === "native_cdp" && input.browserTurnPayload && deps.dispatchOutbox) {
        deps.dispatchOutbox.enqueue({
          eventType: "reviewer.browser_turn.ready",
          aggregateId: String(input.browserTurnPayload.messageId ?? invocation.id),
          aggregateRevision: Number(input.browserTurnPayload.revision ?? invocation.revision),
          payload: input.browserTurnPayload,
        });
        outboxEnqueued = true;
      } else if (
        (input.transport === "mcp_events" || input.transport === "https_webhook" || input.transport === "email_relay")
        && deps.dispatchOutbox
      ) {
        deps.dispatchOutbox.enqueue({
          eventType: "reviewer.invocation.ready",
          aggregateId: invocation.id,
          aggregateRevision: invocation.revision,
          payload: {
            invocationId: invocation.id,
            transport: invocation.transport,
            protocol: invocation.protocol,
            routeId: invocation.routeId,
            routeEpoch: invocation.routeEpoch,
            workspaceSessionId: invocation.workspaceSessionId,
          },
        });
        outboxEnqueued = true;
      }

      return { invocation, created, outboxEnqueued };
    },

    async dispatch(invocationId, now = new Date(), claimToken?: string) {
      const invocation = deps.invocations.get(invocationId);
      if (!invocation) {
        return { outcome: { status: "failed", retryable: false, reason: `Unknown invocation ${invocationId}` } };
      }
      if (invocation.state === "uncertain") {
        return {
          invocation,
          outcome: {
            status: "uncertain",
            code: "dispatch_uncertain",
            reason: "Invocation is fenced in uncertain state; operator reconciliation required.",
          },
        };
      }
      if (invocation.state !== "pending") {
        // K18-001: a blocked push invocation must NEVER be reported as a
        // successful pull availability no-op — the dispatcher would complete
        // the outbox obligation without the provider ever being retried.
        // Blocked outcomes surface their specific state so the outbox row is
        // kept (suspended, awaiting its own recovery path) rather than
        // silently completed.
        if (
          invocation.state === "blocked_quota"
          || invocation.state === "blocked_auth"
          || invocation.state === "blocked_confirmation"
        ) {
          return {
            invocation,
            outcome: {
              status: invocation.state === "blocked_quota" ? "blocked_quota" : "blocked_auth",
              code: invocation.blockerCode ?? `blocked_${invocation.state}`,
              reason: invocation.blockerReason ?? `Invocation ${invocation.id} is ${invocation.state}; not dispatchable.`,
            },
          };
        }
        // Genuinely terminal/no-op states (settled, superseded, expired,
        // cancelled): the dispatch obligation is obsolete — completing the
        // outbox row is correct.
        return { invocation, outcome: { status: "no_op_pull" } };
      }
      // K18-007: execution-trigger admission. An adapter without an
      // independently verified external contract stays experimental —
      // available for controlled qualification mode, not for production
      // dispatch.
      const admission = executionTriggerAdmission(invocation);
      if (!admission.ok) {
        const fenced = deps.invocations.markBlocked(
          invocation.id,
          "blocked_auth",
          admission.code,
          admission.reason,
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: fenced,
          outcome: { status: "blocked_auth", code: admission.code, reason: admission.reason },
        };
      }

      // K-WAKE-R2-009, K-WAKE-R3-019 & K20-OBS-2.7: Never blindly retry if a
      // prior dispatch attempt crossed the boundary, is uncertain, or was
      // already accepted — unless an authorized reconciliation durably resolved
      // that exact attempt (`reconciledAt` set).
      const priorAttempt = deps.invocations.getLatestDispatchAttempt(invocation.id);
      if (
        priorAttempt
        && (priorAttempt.state === "dispatch_boundary_crossed" || priorAttempt.state === "uncertain")
        && !priorAttempt.reconciledAt
      ) {
        if (invocation.transport === "mcp_events") {
          // K20-OBS-2.1: Preserve wake delivery uncertainty without blocking
          // authorized pickup on the invocation itself.
          const current = invocation.state === "pending"
            ? (deps.invocations.markDispatched(invocation.id, {
                transport: invocation.transport,
                attemptedAt: priorAttempt.updatedAt,
                detail: "Previous MCP event delivery attempt is uncertain; awaiting authorized pickup or recipient reconciliation.",
              }, now) ?? invocation)
            : invocation;
          return {
            invocation: current,
            outcome: {
              status: "delivery_uncertain",
              code: "prior_event_delivery_uncertain",
              reason: "Previous MCP event delivery attempt is uncertain; awaiting authorized pickup or recipient reconciliation.",
              deliverySummary: {
                eventId: `evt_${invocation.id}_e${invocation.routeEpoch}`,
                matchedRecipients: 0,
                acceptedRecipients: 0,
                failedRecipients: 0,
                uncertainRecipients: 1,
                pendingRecipients: 0,
                deliveryHealth: "uncertain",
              },
            },
          };
        }
        const fenced = deps.invocations.markBlocked(
          invocation.id,
          "uncertain",
          "prior_dispatch_uncertain",
          "A previous outbound dispatch attempt crossed the send boundary with uncertain outcome; reconcile before retrying.",
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: fenced,
          outcome: {
            status: "uncertain",
            code: "prior_dispatch_uncertain",
            reason: "Previous dispatch attempt is uncertain; operator reconciliation required.",
          },
        };
      }
      if (priorAttempt && priorAttempt.state === "accepted" && invocation.transport !== "scheduled_pull" && invocation.transport !== "manual") {
        // Restore accepted projection without re-sending!
        const restored = deps.invocations.markAccepted(invocation.id, {
          transport: invocation.transport,
          attemptedAt: priorAttempt.updatedAt,
          httpStatus: priorAttempt.httpStatus,
          externalExecutionId: priorAttempt.externalExecutionId,
          externalSessionUrl: priorAttempt.externalSessionUrl,
        }, now) ?? invocation;
        return {
          invocation: restored,
          outcome: {
            status: "accepted",
            receipt: {
              transport: invocation.transport,
              attemptedAt: priorAttempt.updatedAt,
              httpStatus: priorAttempt.httpStatus,
              externalExecutionId: priorAttempt.externalExecutionId,
              externalSessionUrl: priorAttempt.externalSessionUrl,
            },
          },
        };
      }

      // K-WAKE-R3-018, R4-014, R5-014, R6-010, R7-012 & R9-011..012:
      // Mandatory fail-closed dispatch authorization re-reading LIVE invocation
      // state, LIVE clock, enrollment/route/config revisions, and scoped
      // transport credential generation (never storing the credential secret).
      const checkDispatchAuthority = (checkNow: Date):
        | {
            ok: true;
            enrollmentGeneration?: number;
            routeEpoch: number;
            transportConfigId?: string;
            transportConfigRevision?: string;
            credentialRefId?: string;
            credentialGeneration?: number;
          }
        | { ok: false; code: string; reason: string } => {
        if (!deps.db) {
          return {
            ok: false,
            code: "dispatch_authority_unavailable",
            reason: "Database authority is required before outbound invocation dispatch.",
          };
        }
        // K-WAKE-R9-012: Re-read LIVE invocation state and validate against checkNow!
        const liveInv = deps.invocations.get(invocation.id);
        if (!liveInv) {
          return { ok: false, code: "invocation_missing_before_dispatch", reason: `Invocation "${invocation.id}" no longer exists.` };
        }
        if (liveInv.state !== "pending" && liveInv.state !== "dispatched") {
          return {
            ok: false,
            code: "invocation_no_longer_dispatchable",
            reason: `Invocation "${invocation.id}" transitioned to "${liveInv.state}" before outbound transmission.`,
          };
        }
        if (liveInv.routeEpoch !== invocation.routeEpoch) {
          return {
            ok: false,
            code: "invocation_route_epoch_changed",
            reason: `Invocation "${invocation.id}" routeEpoch changed (${invocation.routeEpoch} -> ${liveInv.routeEpoch}).`,
          };
        }
        if (liveInv.maxLifetimeAt && checkNow.getTime() >= Date.parse(liveInv.maxLifetimeAt)) {
          return {
            ok: false,
            code: "invocation_lifetime_expired_before_dispatch",
            reason: `Invocation "${invocation.id}" exceeded maxLifetimeAt (${liveInv.maxLifetimeAt}) before transmission.`,
          };
        }
        if (liveInv.pickupDeadlineAt && checkNow.getTime() >= Date.parse(liveInv.pickupDeadlineAt)) {
          return {
            ok: false,
            code: "invocation_pickup_deadline_expired_before_dispatch",
            reason: `Invocation "${invocation.id}" exceeded pickupDeadlineAt (${liveInv.pickupDeadlineAt}) before transmission.`,
          };
        }

        const isPushTransport = liveInv.transport !== "scheduled_pull" && liveInv.transport !== "manual";
        if (isPushTransport && !liveInv.enrollmentId) {
          return { ok: false, code: "enrollment_missing_before_dispatch", reason: `Outbound ${liveInv.transport} invocation ${liveInv.id} has no assigned enrollmentId.` };
        }
        let enrollmentGeneration: number | undefined;
        let transportConfigId: string | undefined;
        let transportConfigRevision: string | undefined;
        let credentialRefId: string | undefined;
        let credentialGeneration: number | undefined;
        if (liveInv.enrollmentId) {
          const enrRow = deps.db.sqlite.prepare(
            "select status, generation, expires_at as expiresAt, transport, owner_principal_id as ownerPrincipalId, transport_config_id as transportConfigId from external_reviewer_enrollments where id = ? limit 1",
          ).get(liveInv.enrollmentId) as {
            status?: string;
            generation?: number;
            expiresAt?: string | null;
            transport?: string;
            ownerPrincipalId?: string;
            transportConfigId?: string | null;
          } | undefined;
          if (!enrRow || enrRow.status !== "active" || (enrRow.expiresAt && checkNow.getTime() >= Date.parse(enrRow.expiresAt))) {
            return { ok: false, code: "enrollment_inactive_before_dispatch", reason: `Enrollment "${liveInv.enrollmentId}" is inactive or expired before outbound dispatch.` };
          }
          enrollmentGeneration = enrRow.generation;
          if (enrRow.transport !== liveInv.transport) {
            return { ok: false, code: "enrollment_transport_mismatch", reason: `Enrollment "${liveInv.enrollmentId}" transport "${enrRow.transport}" does not match invocation transport "${liveInv.transport}".` };
          }
          if (liveInv.transport === "https_webhook" || liveInv.transport === "email_relay") {
            if (!enrRow.transportConfigId) {
              return { ok: false, code: "transport_config_missing_before_dispatch", reason: `Outbound ${liveInv.transport} enrollment "${liveInv.enrollmentId}" has no active transportConfigId.` };
            }
            const cfgRow = deps.db.sqlite.prepare(
              "select status, kind, owner_principal_id as ownerPrincipalId, config_json as configJson, updated_at as updatedAt from reviewer_transport_configs where id = ? limit 1",
            ).get(enrRow.transportConfigId) as {
              status?: string;
              kind?: string;
              ownerPrincipalId?: string;
              configJson?: string;
              updatedAt?: string;
            } | undefined;
            if (!cfgRow || cfgRow.status !== "active" || cfgRow.kind !== liveInv.transport || cfgRow.ownerPrincipalId !== enrRow.ownerPrincipalId) {
              return { ok: false, code: "transport_config_invalid_before_dispatch", reason: `Transport config "${enrRow.transportConfigId}" is inactive, mismatched, or unauthorized.` };
            }
            transportConfigId = enrRow.transportConfigId;
            transportConfigRevision = `${cfgRow.status}:${cfgRow.updatedAt ?? ""}`;
            // K-WAKE-R9-011: Bind scoped transport credential reference + generation!
            if (liveInv.transport === "https_webhook" && cfgRow.configJson) {
              try {
                const parsedCfg = JSON.parse(cfgRow.configJson) as { credentialRef?: unknown };
                if (typeof parsedCfg.credentialRef === "string" && parsedCfg.credentialRef.trim()) {
                  credentialRefId = parsedCfg.credentialRef.trim();
                  if (deps.resolveCredentialGeneration) {
                    credentialGeneration = deps.resolveCredentialGeneration(credentialRefId);
                  }
                }
              } catch {
                // ignore malformed configJson
              }
            }
          }
        }
        // K-WAKE-R6-010: For external push transports, canonical route row MUST exist,
        // be active, match routeEpoch, and explicitly assign this enrollmentId!
        const routeRow = deps.db.sqlite.prepare(
          "select id, status, route_epoch as routeEpoch, enrollment_id as enrollmentId from review_routes where id = ? limit 1",
        ).get(liveInv.routeId) as { id?: string; status?: string; routeEpoch?: number; enrollmentId?: string | null } | undefined;
        if (isPushTransport && !routeRow) {
          return { ok: false, code: "route_missing_before_dispatch", reason: `Canonical route "${liveInv.routeId}" does not exist before outbound dispatch.` };
        }
        if (routeRow) {
          if (routeRow.status !== "active") {
            return { ok: false, code: "route_inactive_before_dispatch", reason: `Route "${liveInv.routeId}" is ${routeRow.status} before outbound dispatch.` };
          }
          if (routeRow.routeEpoch !== liveInv.routeEpoch) {
            return { ok: false, code: "route_epoch_stale_before_dispatch", reason: `Route "${liveInv.routeId}" epoch ${routeRow.routeEpoch} supersedes invocation epoch ${liveInv.routeEpoch}.` };
          }
          if (liveInv.enrollmentId && routeRow.enrollmentId !== liveInv.enrollmentId) {
            return { ok: false, code: "route_enrollment_changed_before_dispatch", reason: `Route "${liveInv.routeId}" enrollment "${routeRow.enrollmentId ?? "(none)"}" does not match "${liveInv.enrollmentId}".` };
          }
        }
        return {
          ok: true,
          enrollmentGeneration,
          routeEpoch: routeRow?.routeEpoch ?? liveInv.routeEpoch,
          transportConfigId,
          transportConfigRevision,
          credentialRefId,
          credentialGeneration,
        };
      };

      const preAuth = checkDispatchAuthority(now);
      if (!preAuth.ok) {
        const blocked = deps.invocations.markBlocked(
          invocation.id,
          "blocked_auth",
          preAuth.code,
          preAuth.reason,
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: blocked,
          outcome: { status: "blocked_auth", code: preAuth.code, reason: preAuth.reason },
        };
      }

      const adapter = deps.transports?.[invocation.transport];
      if (!adapter) {
        const blocked = deps.invocations.markBlocked(
          invocation.id,
          "blocked_confirmation",
          "transport_adapter_unregistered",
          `No transport adapter is registered for "${invocation.transport}".`,
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: blocked,
          outcome: { status: "failed", retryable: false, reason: `No transport adapter registered for ${invocation.transport}` },
        };
      }

      // Stage 1: Reserve durable dispatch attempt BEFORE crossing the network boundary,
      // binding exact immutable authority & credential generations (K-WAKE-R7-012, R8-013, R9-011).
      // K19-011: the providerAdapterId is persisted ON the attempt (inside the
      // immutable authority snapshot) so historical qualification evidence
      // represents the execution that occurred, not the configuration that
      // happens to exist when verification runs.
      const reservedProviderAdapterId = invocationEnrolledProviderAdapterId(deps.db, invocation);
      const reservedSnapshot = Object.freeze({
        invocationId: invocation.id,
        ...(invocation.enrollmentId ? { enrollmentId: invocation.enrollmentId } : {}),
        ...(preAuth.enrollmentGeneration !== undefined ? { enrollmentGeneration: preAuth.enrollmentGeneration } : {}),
        routeEpoch: preAuth.routeEpoch,
        ...(preAuth.transportConfigId !== undefined ? { transportConfigId: preAuth.transportConfigId } : {}),
        ...(preAuth.transportConfigRevision !== undefined ? { transportConfigRevision: preAuth.transportConfigRevision } : {}),
        ...(preAuth.credentialRefId !== undefined ? { credentialRefId: preAuth.credentialRefId } : {}),
        ...(preAuth.credentialGeneration !== undefined ? { credentialGeneration: preAuth.credentialGeneration } : {}),
        ...(reservedProviderAdapterId !== undefined ? { providerAdapterId: reservedProviderAdapterId } : {}),
      });

      const isPushTransport = invocation.transport !== "scheduled_pull" && invocation.transport !== "manual";
      let boundaryCrossed = false;

      // K-WAKE-R10-012: Persist the complete non-secret authority snapshot
      // (including transportConfigId, credentialRefId, credentialGeneration,
      // and canonical SHA-256 digest) durably on the attempt record!
      const authoritySnapshotJson = JSON.stringify(reservedSnapshot);
      const authoritySnapshotSha256 = createHash("sha256").update(authoritySnapshotJson).digest("hex");

      const attempt = deps.invocations.reserveDispatchAttempt({
        invocationId: invocation.id,
        transport: invocation.transport,
        claimToken,
        enrollmentGeneration: reservedSnapshot.enrollmentGeneration,
        routeEpoch: reservedSnapshot.routeEpoch,
        transportConfigId: reservedSnapshot.transportConfigId,
        transportConfigRevision: reservedSnapshot.transportConfigRevision,
        credentialRefId: reservedSnapshot.credentialRefId,
        credentialGeneration: reservedSnapshot.credentialGeneration,
        authoritySnapshotJson,
        authoritySnapshotSha256,
        now,
      });

      // K-WAKE-R9-011, R9-012 & R9-013: Final synchronous authority revalidation
      // AND durable send-boundary commit invoked IMMEDIATELY before wire transmission!
      const authorizeAndCommitSendBoundary = (prepared?: {
        credentialRefId?: string;
        credentialGeneration?: number;
      }): { ok: true } | { ok: false; code: string; reason: string } => {
        const liveNow = deps.clock ? deps.clock() : new Date();
        const liveAuth = checkDispatchAuthority(liveNow);
        if (!liveAuth.ok) return liveAuth;
        if (
          liveAuth.enrollmentGeneration !== reservedSnapshot.enrollmentGeneration
          || liveAuth.routeEpoch !== reservedSnapshot.routeEpoch
          || liveAuth.transportConfigId !== reservedSnapshot.transportConfigId
          || liveAuth.transportConfigRevision !== reservedSnapshot.transportConfigRevision
        ) {
          return {
            ok: false,
            code: "dispatch_authority_changed",
            reason: `Dispatch authority snapshot changed between reservation and transmission (enrGen ${String(reservedSnapshot.enrollmentGeneration)}->${String(liveAuth.enrollmentGeneration)}, routeEpoch ${reservedSnapshot.routeEpoch}->${liveAuth.routeEpoch}, cfgRev ${String(reservedSnapshot.transportConfigRevision)}->${String(liveAuth.transportConfigRevision)}).`,
          };
        }
        // K-WAKE-R9-011: Verify scoped credential ref & generation did NOT rotate during preparation!
        if (
          reservedSnapshot.credentialRefId !== undefined
          && (
            liveAuth.credentialRefId !== reservedSnapshot.credentialRefId
            || liveAuth.credentialGeneration !== reservedSnapshot.credentialGeneration
          )
        ) {
          return {
            ok: false,
            code: "dispatch_credential_rotated",
            reason: `Scoped transport credential "${reservedSnapshot.credentialRefId}" changed generation (${String(reservedSnapshot.credentialGeneration)} -> ${String(liveAuth.credentialGeneration)}) before transmission.`,
          };
        }
        if (
          prepared?.credentialRefId
          && prepared.credentialGeneration !== undefined
          && deps.resolveCredentialGeneration
        ) {
          const liveCredGen = deps.resolveCredentialGeneration(prepared.credentialRefId);
          if (liveCredGen !== prepared.credentialGeneration) {
            return {
              ok: false,
              code: "dispatch_credential_rotated",
              reason: `Prepared transport credential "${prepared.credentialRefId}" rotated (gen ${prepared.credentialGeneration} -> ${String(liveCredGen)}) before transmission.`,
            };
          }
        }
        // K-WAKE-R9-013: Persist durable `dispatch_boundary_crossed` SYNCHRONOUSLY
        // immediately before actual wire transmission (never before preparation/DNS)!
        if (isPushTransport && !boundaryCrossed) {
          const crossed = deps.invocations.markDispatchBoundaryCrossed(attempt.id, liveNow);
          if (!crossed) {
            return {
              ok: false,
              code: "dispatch_boundary_persist_failed",
              reason: "Failed to persist dispatch_boundary_crossed immediately before network transmission.",
            };
          }
          boundaryCrossed = true;
        }
        return { ok: true };
      };

      let outcome: TransportDispatchOutcome;
      try {
        outcome = await adapter.dispatch(invocation, {
          attemptId: attempt.id,
          attemptNumber: attempt.attemptNumber,
          dispatchIdempotencyKey: attempt.dispatchIdempotencyKey,
          authoritySnapshot: reservedSnapshot,
          revalidateAuthority: authorizeAndCommitSendBoundary,
        });
      } catch (error) {
        const reason = boundaryCrossed
          ? `Uncaught transport adapter error after send boundary: ${error instanceof Error ? error.message : String(error)}`
          : `Uncaught transport adapter error before send boundary: ${error instanceof Error ? error.message : String(error)}`;
        const live = deps.invocations.get(invocation.id);
        deps.invocations.completeDispatchAttempt(attempt.id, boundaryCrossed ? "uncertain" : "failed", {
          errorCode: boundaryCrossed ? "adapter_threw_after_boundary" : "adapter_threw_before_boundary",
          errorReason: reason,
        }, now);
        if (!boundaryCrossed) {
          return {
            invocation: live ?? invocation,
            outcome: { status: "failed", retryable: true, reason },
          };
        }
        // K-WAKE-R3-020: Never overwrite an active authenticated reviewer claim (`picked_up`/`inspecting`/`settled`)!
        const fenced = live && ["picked_up", "inspecting", "settled"].includes(live.state)
          ? live
          : (deps.invocations.markBlocked(invocation.id, "uncertain", "adapter_threw_after_boundary", reason, undefined, now) ?? invocation);
        return {
          invocation: fenced,
          outcome: { status: "uncertain", code: "adapter_threw_after_boundary", reason },
        };
      }

      // K-WAKE-R3-019 & K-WAKE-R3-020: Commit attempt completion + invocation projection
      // atomically in ONE transaction, and NEVER let late transport errors override
      // a newer authenticated reviewer claim!
      const commitProjection = (): ReviewerInvocation => {
        const live = deps.invocations.get(invocation.id);
        const alreadyPickedUpOrSettled = Boolean(live && ["picked_up", "inspecting", "settled"].includes(live.state));

        if (outcome.status === "no_op_pull") {
          deps.invocations.completeDispatchAttempt(attempt.id, "accepted", {}, now);
          return live ?? invocation;
        }
        if (outcome.status === "dispatched" || outcome.status === "accepted") {
          // T-004: an execution-triggering (push) adapter MUST NOT report
          // successful delivery without demonstrating it crossed the canonical
          // authorized send boundary. A faulty adapter returning accepted
          // without calling revalidateAuthority is rejected: the attempt is
          // completed as failed (never accepted) and the invocation is not
          // projected as dispatched.
          if (isPushTransport && !boundaryCrossed) {
            const reason = "Transport adapter reported successful delivery without crossing the canonical dispatch send boundary (revalidateAuthority was never accepted).";
            deps.invocations.completeDispatchAttempt(attempt.id, "failed", {
              errorCode: "send_boundary_not_crossed",
              errorReason: reason,
            }, now);
            const liveAfter = deps.invocations.get(invocation.id);
            if (liveAfter && ["picked_up", "inspecting", "settled"].includes(liveAfter.state)) {
              outcome = { status: "failed", retryable: true, reason };
              return liveAfter;
            }
            outcome = { status: "failed", retryable: true, reason };
            return deps.invocations.markBlocked(invocation.id, "blocked_confirmation", "send_boundary_not_crossed", reason, undefined, now) ?? liveAfter ?? invocation;
          }
        }
        if (outcome.status === "dispatched") {
          deps.invocations.completeDispatchAttempt(attempt.id, "accepted", {
            httpStatus: outcome.receipt.httpStatus,
            externalExecutionId: outcome.receipt.externalExecutionId,
            externalSessionUrl: outcome.receipt.externalSessionUrl,
          }, now);
          return deps.invocations.markDispatched(invocation.id, outcome.receipt, now) ?? deps.invocations.get(invocation.id) ?? invocation;
        }
        if (outcome.status === "accepted") {
          deps.invocations.completeDispatchAttempt(attempt.id, "accepted", {
            httpStatus: outcome.receipt.httpStatus,
            externalExecutionId: outcome.receipt.externalExecutionId,
            externalSessionUrl: outcome.receipt.externalSessionUrl,
          }, now);
          return deps.invocations.markAccepted(invocation.id, outcome.receipt, now) ?? deps.invocations.get(invocation.id) ?? invocation;
        }
        if (outcome.status === "delivery_uncertain") {
          // K20-OBS-2.1: Metadata-only wake delivery uncertainty stays durable
          // on the dispatch attempt & per-recipient rows without marking the
          // invocation `uncertain`, so authorized pickup remains available while
          // blind resends remain fenced.
          deps.invocations.completeDispatchAttempt(
            attempt.id,
            "uncertain",
            {
              httpStatus: outcome.receipt?.httpStatus,
              errorCode: outcome.code,
              errorReason: outcome.reason,
            },
            now,
          );
          if (alreadyPickedUpOrSettled && live) return live;
          return deps.invocations.markDispatched(
            invocation.id,
            outcome.receipt ?? {
              transport: invocation.transport,
              attemptedAt: now.toISOString(),
              detail: outcome.reason,
            },
            now,
          ) ?? live ?? invocation;
        }
        if (outcome.status === "blocked_quota" || outcome.status === "blocked_auth" || outcome.status === "uncertain") {
          deps.invocations.completeDispatchAttempt(
            attempt.id,
            outcome.status === "uncertain" ? "uncertain" : "failed",
            {
              httpStatus: outcome.receipt?.httpStatus,
              errorCode: outcome.code,
              errorReason: outcome.reason,
            },
            now,
          );
          if (alreadyPickedUpOrSettled && live) return live;
          return deps.invocations.markBlocked(invocation.id, outcome.status, outcome.code, outcome.reason, outcome.receipt, now) ?? invocation;
        }
        if (outcome.status === "failed") {
          deps.invocations.completeDispatchAttempt(attempt.id, "failed", {
            errorCode: outcome.retryable ? "dispatch_failed_retryable" : "dispatch_failed_nonretryable",
            errorReason: outcome.reason,
          }, now);
          if (!outcome.retryable && !alreadyPickedUpOrSettled) {
            return deps.invocations.markBlocked(
              invocation.id,
              "blocked_confirmation",
              "dispatch_failed_nonretryable",
              outcome.reason,
              undefined,
              now,
            ) ?? invocation;
          }
        }
        return live ?? invocation;
      };

      const updated = deps.db ? deps.db.sqlite.transaction(commitProjection)() : commitProjection();
      return { invocation: updated, outcome };
    },

    reconcileStartup(now = new Date()) {
      return deps.invocations.reconcileInterruptedDispatchAttempts(now);
    },

    sweepWatchdogs(now = new Date()) {
      if (deps.db) {
        const res = runRecoverableWatchdogSweep({
          db: deps.db,
          outbox: deps.dispatchOutbox,
          eventStore: deps.eventStore,
          now,
        });
        return { expiredIds: res.expiredIds };
      }
      return deps.invocations.sweepExpiredWatchdogs(now);
    },
  };
}

/**
 * R22-002 & R22-003: Narrow notification-specific dispatch authority for
 * targeted MCP Events recipient retries. Supports already-`dispatched` and
 * `accepted` invocations without mutating `reviewer_dispatch_attempts` or
 * resetting invocation state, while enforcing the full canonical pre-send
 * authority fence immediately before outbound transmission:
 *   - Live invocation state (`pending | dispatched | accepted`), route epoch, lifetime
 *   - Active `review_routes` row matching `routeEpoch` and `enrollmentId`
 *   - Active enrollment matching `generation` and `credentialGeneration`
 *   - Live `dispatch_outbox` claim ownership (id, owner, token, non-expired lease)
 *   - Live subscription (`active`, non-quarantined, unexpired, exact `revision` & `callbackGeneration`)
 *   - Live recipient delivery (`revision`, `callbackGeneration`)
 *   - Live recipient & subscription cooldowns (returns `recipient_cooldown_active` + `retryAt`)
 */
export function createNotificationDispatchAuthority(input: {
  db: DatabaseHandle;
  invocations: ReviewerInvocationStore;
  invocationId: string;
  eventId: string;
  subscriptionId: string;
  expectedRouteEpoch: number;
  expectedEnrollmentGeneration?: number;
  expectedCredentialGeneration?: number;
  expectedSubscriptionRevision: number;
  expectedCallbackGeneration: number;
  expectedDeliveryRevision: number;
  outboxClaim: { eventId: string; claimOwner: string; claimToken: string };
  nowProvider?: () => Date;
}): () => { ok: true } | { ok: false; code: string; reason: string; retryAt?: string } {
  return () => {
    const now = input.nowProvider ? input.nowProvider() : new Date();
    const nowMs = now.getTime();

    // 1. Live invocation state, route epoch, lifetime, and absence of cancellation/supersession
    const inv = input.invocations.get(input.invocationId);
    if (!inv) {
      return { ok: false, code: "invocation_not_found", reason: `Invocation ${input.invocationId} no longer exists.` };
    }
    if (inv.transport !== "mcp_events") {
      return { ok: false, code: "invocation_transport_changed", reason: `Invocation ${inv.id} transport is "${inv.transport}", not "mcp_events".` };
    }
    if (!["pending", "dispatched", "accepted"].includes(inv.state)) {
      return { ok: false, code: "invocation_state_ineligible", reason: `Invocation ${inv.id} is in state "${inv.state}".` };
    }
    if (inv.routeEpoch !== input.expectedRouteEpoch) {
      return { ok: false, code: "route_superseded", reason: `Invocation route epoch changed (${input.expectedRouteEpoch} -> ${inv.routeEpoch}).` };
    }
    if (inv.pickupDeadlineAt && nowMs >= Date.parse(inv.pickupDeadlineAt)) {
      return { ok: false, code: "invocation_expired", reason: "Invocation pickup deadline elapsed." };
    }
    if (inv.maxLifetimeAt && nowMs >= Date.parse(inv.maxLifetimeAt)) {
      return { ok: false, code: "invocation_expired", reason: "Invocation max lifetime elapsed." };
    }

    // 2. Active route & matching route epoch
    const routeRow = input.db.sqlite.prepare(
      "select status, route_epoch as routeEpoch, enrollment_id as enrollmentId from review_routes where id = ? limit 1",
    ).get(inv.routeId) as { status?: string; routeEpoch?: number; enrollmentId?: string | null } | undefined;
    if (
      !routeRow
      || routeRow.status !== "active"
      || routeRow.routeEpoch !== inv.routeEpoch
      || (inv.enrollmentId && routeRow.enrollmentId !== inv.enrollmentId)
    ) {
      return { ok: false, code: "route_superseded", reason: `Route ${inv.routeId} is no longer active at epoch ${inv.routeEpoch}.` };
    }

    // 3. Active enrollment & matching generation / credential generation
    if (inv.enrollmentId) {
      const enrRow = input.db.sqlite.prepare(
        "select status, generation, credential_generation as credentialGeneration, expires_at as expiresAt from external_reviewer_enrollments where id = ? limit 1",
      ).get(inv.enrollmentId) as {
        status?: string;
        generation?: number;
        credentialGeneration?: number;
        expiresAt?: string | null;
      } | undefined;
      if (
        !enrRow
        || enrRow.status !== "active"
        || (enrRow.expiresAt && nowMs >= Date.parse(enrRow.expiresAt))
        || (input.expectedEnrollmentGeneration !== undefined && enrRow.generation !== input.expectedEnrollmentGeneration)
        || (input.expectedCredentialGeneration !== undefined && enrRow.credentialGeneration !== input.expectedCredentialGeneration)
      ) {
        return { ok: false, code: "enrollment_authority_changed", reason: `Enrollment ${inv.enrollmentId} is inactive or rotated.` };
      }
    }

    // 4. Live outbox claim ownership
    const outboxRow = input.db.sqlite.prepare(
      "select status, claimed_by as claimOwner, claim_token as claimToken, claim_expires_at as leaseExpiresAt from dispatch_outbox where id = ? limit 1",
    ).get(input.outboxClaim.eventId) as {
      status?: string;
      claimOwner?: string | null;
      claimToken?: string | null;
      leaseExpiresAt?: string | null;
    } | undefined;
    if (
      !outboxRow
      || outboxRow.status !== "claimed"
      || outboxRow.claimOwner !== input.outboxClaim.claimOwner
      || outboxRow.claimToken !== input.outboxClaim.claimToken
      || (outboxRow.leaseExpiresAt && nowMs >= Date.parse(outboxRow.leaseExpiresAt))
    ) {
      return { ok: false, code: "outbox_claim_lost", reason: `Outbox claim ${input.outboxClaim.eventId} is no longer held by this worker.` };
    }

    // 5. Live subscription revision, callback generation, health, and cooldown
    const subRow = input.db.sqlite.prepare(`
      select status, health, revision, callback_generation as callbackGeneration,
             expires_at as expiresAt, retry_eligible_at as retryEligibleAt
        from reviewer_event_subscriptions
       where id = ? limit 1
    `).get(input.subscriptionId) as {
      status?: string;
      health?: string;
      revision?: number;
      callbackGeneration?: number;
      expiresAt?: string;
      retryEligibleAt?: string | null;
    } | undefined;
    if (
      !subRow
      || subRow.status !== "active"
      || subRow.health === "quarantined"
      || (subRow.expiresAt && nowMs >= Date.parse(subRow.expiresAt))
    ) {
      return { ok: false, code: "subscription_ineligible", reason: `Subscription ${input.subscriptionId} is inactive, expired, or quarantined.` };
    }
    if (subRow.revision !== input.expectedSubscriptionRevision) {
      return { ok: false, code: "subscription_revision_changed", reason: `Subscription ${input.subscriptionId} revision changed (${input.expectedSubscriptionRevision} -> ${subRow.revision}).` };
    }
    if (subRow.callbackGeneration !== input.expectedCallbackGeneration) {
      return { ok: false, code: "callback_generation_superseded", reason: `Subscription ${input.subscriptionId} callbackGeneration changed (${input.expectedCallbackGeneration} -> ${subRow.callbackGeneration}).` };
    }

    // 6. Live recipient delivery revision & callback generation
    const dlvRow = input.db.sqlite.prepare(`
      select state, revision, callback_generation as callbackGeneration, next_eligible_at as nextEligibleAt
        from reviewer_event_deliveries
       where invocation_id = ? and subscription_id = ? and event_id = ?
       limit 1
    `).get(input.invocationId, input.subscriptionId, input.eventId) as {
      state?: string;
      revision?: number;
      callbackGeneration?: number;
      nextEligibleAt?: string | null;
    } | undefined;
    if (!dlvRow || dlvRow.state !== "failed" || dlvRow.revision !== input.expectedDeliveryRevision) {
      return { ok: false, code: "recipient_dispatch_fence_changed", reason: `Recipient delivery state/revision changed before transmission.` };
    }
    if (dlvRow.callbackGeneration !== input.expectedCallbackGeneration) {
      return { ok: false, code: "callback_generation_superseded", reason: `Recipient delivery callbackGeneration does not match obligation.` };
    }

    // 7. R22-003: Revalidate BOTH recipient and subscription cooldowns immediately before send
    const subRetryMs = subRow.retryEligibleAt ? Date.parse(subRow.retryEligibleAt) : NaN;
    const dlvRetryMs = dlvRow.nextEligibleAt ? Date.parse(dlvRow.nextEligibleAt) : NaN;
    const latestCooldownMs = Math.max(
      Number.isFinite(subRetryMs) ? subRetryMs : -Infinity,
      Number.isFinite(dlvRetryMs) ? dlvRetryMs : -Infinity,
    );
    if (Number.isFinite(latestCooldownMs) && latestCooldownMs > nowMs) {
      return {
        ok: false,
        code: "recipient_cooldown_active",
        reason: `Cooldown active until ${new Date(latestCooldownMs).toISOString()}.`,
        retryAt: new Date(latestCooldownMs).toISOString(),
      };
    }

    return { ok: true };
  };
}
