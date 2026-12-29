/**
 * Durable MCP Events Subscription Authority & Per-Recipient Delivery Tracking
 * (K-WAKE-009, K-WAKE-R2-010).
 *
 * Hardening guarantees:
 * - Positive callback verification is MANDATORY (never optional). Unverified
 *   subscriptions stay `pending_verification` and are never deliverable.
 * - Enrollment authority is revalidated AFTER async callback challenge completes.
 * - Subscription matching defaults to exact enrollment assignment and checks
 *   enrollment generation + verifiedAt.
 * - Per-recipient delivery receipts (`reviewer_event_deliveries`) prevent
 *   re-sending to already-accepted subscribers when another subscriber fails.
 * - `SubscriptionSecretStore` validates file permissions on reads and fails
 *   closed on corrupted secret storage instead of silently returning `{}`.
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewerEventDeliveries,
  reviewerEventDeliveryAttempts,
  reviewerEventSubscriptions,
  type ReviewerEventSubscriptionRow,
} from "../db/schema.js";
import type { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { safeOutboundPost, validateOutboundUrl, type OutboundHttpPolicy } from "./outbound-http-policy.js";
import {
  SUPPORTED_REVIEWER_EVENT_TYPES,
  type ExternalWorkflowEvent,
  type ReviewerEventSubscription,
  type ReviewerEventType,
  type ReviewerInvocation,
  type ReviewerInvocationProtocol,
  type SubscriptionHealth,
  type SubscriptionHealthState,
} from "./types.js";

export type RecipientDeliveryState =
  | "reserved"
  | "dispatch_boundary_crossed"
  | "accepted"
  | "failed"
  | "uncertain";

export type DeliveryEvidenceClass =
  | "transport_accepted"
  | "receiver_acknowledged"
  | "operator_reconciled";

export type RecipientDispatchExpectation =
  | { kind: "absent" }
  | {
      kind: "existing";
      revision: number;
      expectedState?: RecipientDeliveryState | readonly RecipientDeliveryState[];
    };

export interface RecipientDeliveryTiming {
  sendBoundaryAt?: string;
  acceptedAt?: string;
  receiverObservedAt?: string;
}

export interface RecipientDispatchState {
  subscriptionId: string;
  deliveryId: string;
  state: RecipientDeliveryState;
  revision: number;
  callbackGeneration: number;
  deliveryEvidenceClass?: DeliveryEvidenceClass;
  attemptCount: number;
  nextEligibleAt?: string;
  sendBoundaryAt?: string;
  acceptedAt?: string;
  receiverObservedAt?: string;
  lastErrorCode?: string;
  lastErrorReason?: string;
  reconciledAt?: string;
  reconciledBy?: string;
  reconciliationAction?: string;
}

export interface RecipientDeliveryAttemptRecord {
  id: string;
  deliveryId: string;
  invocationId: string;
  subscriptionId: string;
  eventId: string;
  attemptNumber: number;
  state: string;
  callbackGeneration: number;
  deliveryEvidenceClass?: DeliveryEvidenceClass;
  httpStatus?: number;
  errorCode?: string;
  errorReason?: string;
  sendBoundaryAt?: string;
  acceptedAt?: string;
  nextEligibleAt?: string;
  createdAt: string;
}

export function computeCanonicalFilterSha256(filter?: ReviewerEventSubscription["filter"]): string {
  const canonical = {
    workspaceIds: [...(filter?.workspaceIds ?? [])].sort(),
    routeIds: [...(filter?.routeIds ?? [])].sort(),
    protocols: [...(filter?.protocols ?? [])].sort(),
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

const VALID_EVENT_TYPES = new Set<string>(SUPPORTED_REVIEWER_EVENT_TYPES);

export interface EventCatalogEntry {
  eventType: ReviewerEventType;
  classification: "action" | "lifecycle" | "exception";
  wakesReviewer: boolean;
  description: string;
  payloadFields: string[];
}

export const MCP_REVIEWER_EVENT_CATALOG: readonly EventCatalogEntry[] = [
  {
    eventType: "review.requested",
    classification: "action",
    wakesReviewer: true,
    description: "Authorized review handoff committed for an immutable worker submission.",
    payloadFields: ["eventId", "invocationId", "handoffId", "submissionId", "routeEpoch", "reviewEpoch", "workspaceId"],
  },
  {
    eventType: "reviewer.consultation.requested",
    classification: "action",
    wakesReviewer: true,
    description: "Worker requested reviewer clarification or consultation.",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "supervisor.decision.requested",
    classification: "action",
    wakesReviewer: true,
    description: "Semantic supervisor evaluation required for a supervised mission.",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "approval.attention_required",
    classification: "action",
    wakesReviewer: false,
    description: "Human policy approval is pending; notification only (never grants approval).",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "reviewer.invocation.blocked",
    classification: "exception",
    wakesReviewer: false,
    description: "Reviewer invocation is durably blocked (auth, capability, or confirmation); observation only.",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId", "blockerCode"],
  },
  {
    eventType: "reviewer.invocation.expired",
    classification: "exception",
    wakesReviewer: false,
    description: "Reviewer invocation expired before settlement; observation only.",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "continuation.reconciliation_required",
    classification: "exception",
    wakesReviewer: false,
    description: "Worker continuation requires exact-attempt reconciliation before resuming; observation only.",
    payloadFields: ["eventId", "continuationId", "workSessionId", "runId", "workspaceId"],
  },
  {
    eventType: "work_session.completed",
    classification: "lifecycle",
    wakesReviewer: false,
    description: "Work session reached a terminal approved/rejected outcome; passive lifecycle notification.",
    payloadFields: ["eventId", "workSessionId", "status", "workspaceId"],
  },
  {
    eventType: "work_session.cancelled",
    classification: "lifecycle",
    wakesReviewer: false,
    description: "Work session reached confirmed terminal cancellation; passive lifecycle notification.",
    payloadFields: ["eventId", "workSessionId", "status", "workspaceId"],
  },
] as const;

/**
 * O27-003: Single authoritative source of implemented external event types
 * (used by MCP initialize capabilities, events/list, subscription validation,
 * and contract regressions).
 */
export function getImplementedExternalEventCatalog(): readonly EventCatalogEntry[] {
  return MCP_REVIEWER_EVENT_CATALOG;
}

function parseFilter(raw: string): ReviewerEventSubscription["filter"] {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    return {
      ...(Array.isArray(parsed.workspaceIds) ? { workspaceIds: parsed.workspaceIds.filter((v): v is string => typeof v === "string") } : {}),
      ...(Array.isArray(parsed.routeIds) ? { routeIds: parsed.routeIds.filter((v): v is string => typeof v === "string") } : {}),
      ...(Array.isArray(parsed.protocols) ? { protocols: parsed.protocols.filter((v): v is ReviewerInvocationProtocol => typeof v === "string") } : {}),
    };
  } catch {
    return {};
  }
}

function rowToSubscription(row: ReviewerEventSubscriptionRow): ReviewerEventSubscription {
  const healthState: SubscriptionHealthState =
    row.health === "degraded" || row.health === "cooldown" || row.health === "quarantined"
      ? row.health
      : "healthy";
  const health: SubscriptionHealth = {
    consecutiveFailures: row.consecutiveFailures ?? 0,
    ...(row.lastSuccessfulDeliveryAt ? { lastSuccessfulDeliveryAt: row.lastSuccessfulDeliveryAt } : {}),
    ...(row.lastFailureAt ? { lastFailureAt: row.lastFailureAt } : {}),
    ...(row.retryEligibleAt ? { retryEligibleAt: row.retryEligibleAt } : {}),
    ...(row.quarantineReason ? { quarantineReason: row.quarantineReason } : {}),
    health: healthState,
  };
  return {
    id: row.id,
    principalId: row.principalId,
    connectorIdentity: row.connectorIdentity,
    enrollmentId: row.enrollmentId,
    enrollmentGeneration: row.enrollmentGeneration ?? 1,
    ...(row.logicalKey ? { logicalKey: row.logicalKey } : {}),
    ...(row.canonicalFilterSha256 ? { canonicalFilterSha256: row.canonicalFilterSha256 } : {}),
    eventType: row.eventType as ReviewerEventType,
    filter: parseFilter(row.filterJson),
    callbackUrl: row.callbackUrl,
    signingSecretRef: row.signingSecretRef,
    callbackGeneration: row.callbackGeneration ?? 1,
    revision: row.revision ?? 0,
    ...(row.verifiedAt ? { verifiedAt: row.verifiedAt } : {}),
    expiresAt: row.expiresAt,
    status: row.status,
    health,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class SubscriptionSecretStoreError extends Error {
  constructor(message: string, public readonly code: "insecure_permissions" | "corrupted_store") {
    super(message);
    this.name = "SubscriptionSecretStoreError";
  }
}

/** Protected mode-0600 signing secret store (fails closed on permission or parse corruption). */
export class SubscriptionSecretStore {
  private readonly filePath: string;
  private readonly memoryFallback = new Map<string, string>();

  constructor(stateDir?: string) {
    this.filePath = stateDir ? join(stateDir, "reviewer-event-secrets.json") : "";
  }

  private readMap(): Record<string, string> {
    if (!this.filePath) return Object.fromEntries(this.memoryFallback.entries());
    if (!existsSync(this.filePath)) return {};
    const st = statSync(this.filePath);
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new SubscriptionSecretStoreError(
        `Secret store ${this.filePath} has overly permissive file mode (${(st.mode & 0o777).toString(8)}); expected 0600.`,
        "insecure_permissions",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
    } catch (error) {
      throw new SubscriptionSecretStoreError(
        `Secret store ${this.filePath} is corrupted and cannot be parsed: ${error instanceof Error ? error.message : String(error)}`,
        "corrupted_store",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SubscriptionSecretStoreError(
        `Secret store ${this.filePath} has invalid top-level structure.`,
        "corrupted_store",
      );
    }
    return parsed as Record<string, string>;
  }

  private writeMap(map: Record<string, string>): void {
    if (!this.filePath) {
      this.memoryFallback.clear();
      for (const [k, v] of Object.entries(map)) this.memoryFallback.set(k, v);
      return;
    }
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
    chmodSync(this.filePath, 0o600);
  }

  issue(ref: string): string {
    const secret = randomBytes(32).toString("hex");
    const map = this.readMap();
    map[ref] = secret;
    this.writeMap(map);
    return secret;
  }

  get(ref: string): string | undefined {
    return this.readMap()[ref];
  }

  delete(ref: string): void {
    const map = this.readMap();
    if (ref in map) {
      delete map[ref];
      this.writeMap(map);
    }
  }
}

export function validateCallbackUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
  options?: { allowLoopbackHttp?: boolean },
): { ok: true; url: URL } | { ok: false; reason: string } {
  const checked = validateOutboundUrl(rawUrl, {
    allowedHosts,
    allowLoopbackHttp: options?.allowLoopbackHttp ?? false,
  });
  return checked.ok ? { ok: true, url: checked.url } : { ok: false, reason: checked.reason };
}

export function signEventWebhookPayload(secret: string, timestamp: string, body: string, eventId?: string): string {
  const message = eventId ? `${timestamp}.${eventId}.${body}` : `${timestamp}.${body}`;
  return createHmac("sha256", secret).update(message).digest("hex");
}

/**
 * Build strictly metadata-only event payload (K-WAKE-009):
 * NEVER includes source files, raw diffs, credentials, settlement secrets,
 * or untrusted worker-generated instructions.
 */
export function buildMetadataOnlyEventPayload(
  eventType: ReviewerEventType,
  invocation: ReviewerInvocation,
  eventId?: string,
): Record<string, unknown> {
  return {
    eventId: eventId ?? `evt_${invocation.id}_${invocation.routeEpoch}`,
    eventType,
    invocationId: invocation.id,
    ...(invocation.handoffId ? { handoffId: invocation.handoffId } : {}),
    ...(invocation.submissionId ? { submissionId: invocation.submissionId } : {}),
    workSessionId: invocation.workSessionId,
    workspaceId: invocation.workspaceSessionId,
    routeId: invocation.routeId,
    routeEpoch: invocation.routeEpoch,
    ...(invocation.reviewEpoch !== undefined ? { reviewEpoch: invocation.reviewEpoch } : {}),
    protocol: invocation.protocol,
    observedAt: new Date().toISOString(),
  };
}

/** Default mandatory HTTP callback ownership challenge verifier (redirect-free). */
export function createDefaultCallbackVerifier(
  policy: OutboundHttpPolicy,
  fetchImpl?: typeof fetch,
): (url: string, challenge: string) => Promise<boolean> {
  return async (url: string, challenge: string): Promise<boolean> => {
    const res = await safeOutboundPost({
      url,
      policy,
      headers: {
        "content-type": "application/json",
        "x-kontrol-challenge": challenge,
      },
      body: JSON.stringify({ type: "url_verification", challenge }),
      fetchImpl,
    });
    if (!res.ok || res.status < 200 || res.status >= 300) return false;
    try {
      const json = JSON.parse(res.bodyText) as { challenge?: unknown };
      return json.challenge === challenge;
    } catch {
      return res.bodyText.trim() === challenge;
    }
  };
}

export class ReviewerEventSubscriptionStore {
  private readonly policy: OutboundHttpPolicy;
  private readonly verifyCallbackFn: (url: string, challenge: string) => Promise<boolean>;

  constructor(
    private readonly db: DatabaseHandle,
    private readonly enrollments: ExternalReviewerEnrollmentStore,
    private readonly secrets: SubscriptionSecretStore,
    private readonly options: {
      allowedCallbackHosts?: readonly string[];
      allowLoopbackHttp?: boolean;
      verifyCallback?: (url: string, challenge: string) => Promise<boolean>;
      fetchImpl?: typeof fetch;
    } = {},
  ) {
    this.policy = {
      allowedHosts: options.allowedCallbackHosts ?? [],
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
    };
    this.verifyCallbackFn = options.verifyCallback ?? createDefaultCallbackVerifier(this.policy, options.fetchImpl);
  }

  getOutboundPolicy(): OutboundHttpPolicy {
    return this.policy;
  }

  listCatalog(): readonly EventCatalogEntry[] {
    return MCP_REVIEWER_EVENT_CATALOG;
  }

  listForPrincipal(principalId: string, connectorIdentity?: string, enrollmentId?: string): ReviewerEventSubscription[] {
    const conditions = [eq(reviewerEventSubscriptions.principalId, principalId)];
    if (connectorIdentity?.trim()) {
      conditions.push(eq(reviewerEventSubscriptions.connectorIdentity, connectorIdentity.trim()));
    }
    if (enrollmentId?.trim()) {
      conditions.push(eq(reviewerEventSubscriptions.enrollmentId, enrollmentId.trim()));
    }
    return this.db.db.select().from(reviewerEventSubscriptions).where(and(...conditions)).all().map(rowToSubscription);
  }

  async subscribe(input: {
    principalId: string;
    connectorIdentity: string;
    enrollmentId: string;
    eventType: ReviewerEventType;
    callbackUrl: string;
    filter?: ReviewerEventSubscription["filter"];
    logicalKey?: string;
    expectedRevision?: number;
    replaceSubscriptionId?: string;
    ttlSeconds?: number;
    now?: Date;
  }): Promise<{ ok: true; subscription: ReviewerEventSubscription; signingSecret: string; renewed?: boolean } | { ok: false; error: string }> {
    if (!VALID_EVENT_TYPES.has(input.eventType)) {
      return { ok: false, error: `Unsupported eventType: ${String(input.eventType)}` };
    }
    const authzBefore = this.enrollments.authorize({
      enrollmentId: input.enrollmentId,
      authenticatedPrincipalId: input.principalId,
      connectorIdentity: input.connectorIdentity,
      requiredCapability: "subscribe_events",
      now: input.now,
    });
    if (!authzBefore.ok) {
      return { ok: false, error: authzBefore.message };
    }
    const urlCheck = validateOutboundUrl(input.callbackUrl, this.policy);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.reason };
    }

    const requestedWorkspaces = input.filter?.workspaceIds ?? [];
    for (const wsId of requestedWorkspaces) {
      if (!authzBefore.enrollment.allowedWorkspaceIds.includes(wsId)) {
        return { ok: false, error: `Filter workspaceId "${wsId}" is outside enrollment scope.` };
      }
    }

    // K-WAKE-R2-010 A: Mandatory positive callback ownership verification.
    // Even on renewal or callbackUrl replacement, fresh verification is mandatory.
    const challenge = `kontrol_verify_${randomBytes(16).toString("hex")}`;
    let verified = false;
    try {
      verified = await this.verifyCallbackFn(urlCheck.url.href, challenge);
    } catch {
      verified = false;
    }
    if (!verified) {
      return { ok: false, error: "Callback verification challenge failed; subscription remains unverified and nondeliverable." };
    }

    // Revalidate enrollment authority AFTER the async challenge completes!
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const authzAfter = this.enrollments.authorize({
      enrollmentId: input.enrollmentId,
      authenticatedPrincipalId: input.principalId,
      connectorIdentity: input.connectorIdentity,
      expectedGeneration: authzBefore.enrollment.generation,
      requiredCapability: "subscribe_events",
      now,
    });
    if (!authzAfter.ok) {
      return { ok: false, error: `Enrollment authority changed during callback verification: ${authzAfter.message}` };
    }

    const ttlMs = Math.max(60_000, Math.min((input.ttlSeconds ?? 86_400) * 1000, 30 * 86_400_000));
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const trimmedPrincipal = input.principalId.trim();
    const trimmedConnector = input.connectorIdentity.trim();
    const logicalKey = input.logicalKey?.trim() || undefined;
    const canonicalFilterSha256 = computeCanonicalFilterSha256(input.filter);

    // K20-OBS-2.5, R21-008 & R21-009: Concurrency-safe, CAS-protected renewal
    // backed by the partial unique index `reviewer_event_subs_active_logical_unique`,
    // with create-before-switch signing-secret replacement so a crash mid-switch
    // never leaves an active subscription without a valid signing secret!
    const secretsToGarbageCollect: string[] = [];

    const tryRenewExisting = ():
      | { found: false }
      | { found: true; result: { ok: true; subscription: ReviewerEventSubscription; signingSecret: string; renewed: true } | { ok: false; error: string } } => {
      if (!logicalKey) return { found: false };
      const existing = this.db.db.select().from(reviewerEventSubscriptions)
        .where(and(
          eq(reviewerEventSubscriptions.enrollmentId, authzAfter.enrollment.id),
          eq(reviewerEventSubscriptions.enrollmentGeneration, authzAfter.enrollment.generation),
          eq(reviewerEventSubscriptions.principalId, trimmedPrincipal),
          eq(reviewerEventSubscriptions.connectorIdentity, trimmedConnector),
          eq(reviewerEventSubscriptions.logicalKey, logicalKey),
          eq(reviewerEventSubscriptions.eventType, input.eventType),
          eq(reviewerEventSubscriptions.canonicalFilterSha256, canonicalFilterSha256),
          eq(reviewerEventSubscriptions.status, "active"),
        ))
        .get();
      if (!existing) return { found: false };

      const currentRev = existing.revision ?? 0;
      if (input.expectedRevision !== undefined && currentRev !== input.expectedRevision) {
        return {
          found: true,
          result: {
            ok: false,
            error: `Subscription renewal revision conflict (expected=${input.expectedRevision}, actual=${currentRev}).`,
          },
        };
      }

      const callbackChanged = existing.callbackUrl !== urlCheck.url.href;
      const nextCallbackGen = callbackChanged ? (existing.callbackGeneration ?? 1) + 1 : (existing.callbackGeneration ?? 1);
      const oldSecretRef = existing.signingSecretRef;
      let signingSecret = callbackChanged ? undefined : this.secrets.get(oldSecretRef);
      let signingSecretRef = oldSecretRef;
      let newlyIssuedSecretRef: string | undefined;

      // Create-before-switch: issue replacement secret BEFORE mutating SQLite!
      if (!signingSecret) {
        signingSecretRef = callbackChanged
          ? `evsec_${existing.id}_g${nextCallbackGen}_${randomBytes(4).toString("hex")}`
          : oldSecretRef;
        signingSecret = this.secrets.issue(signingSecretRef);
        if (signingSecretRef !== oldSecretRef) {
          newlyIssuedSecretRef = signingSecretRef;
        }
      }

      const updateRes = this.db.sqlite.prepare(`
        update reviewer_event_subscriptions
           set callback_url = ?,
               signing_secret_ref = ?,
               callback_generation = ?,
               revision = revision + 1,
               verified_at = ?,
               expires_at = ?,
               health = 'healthy',
               consecutive_failures = 0,
               retry_eligible_at = null,
               quarantine_reason = null,
               updated_at = ?
         where id = ? and status = 'active' and revision = ?
      `).run(
        urlCheck.url.href,
        signingSecretRef,
        nextCallbackGen,
        nowIso,
        expiresAt,
        nowIso,
        existing.id,
        currentRev,
      );

      if (updateRes.changes === 0) {
        if (newlyIssuedSecretRef) {
          this.secrets.delete(newlyIssuedSecretRef);
        }
        return {
          found: true,
          result: {
            ok: false,
            error: "Concurrent subscription revision change detected during renewal; retry with latest revision.",
          },
        };
      }

      // Only AFTER SQLite commits the new secret ref do we schedule old secret GC!
      if (newlyIssuedSecretRef && oldSecretRef !== signingSecretRef) {
        secretsToGarbageCollect.push(oldSecretRef);
      }

      const updatedRow = this.db.db.select().from(reviewerEventSubscriptions)
        .where(eq(reviewerEventSubscriptions.id, existing.id))
        .get()!;
      return {
        found: true,
        result: { ok: true, subscription: rowToSubscription(updatedRow), signingSecret, renewed: true },
      };
    };

    const renewedFirst = tryRenewExisting();
    if (renewedFirst.found) {
      for (const oldRef of secretsToGarbageCollect) {
        try { this.secrets.delete(oldRef); } catch { /* best-effort GC after commit */ }
      }
      return renewedFirst.result;
    }

    // Create-before-switch: prepare new subscription + secret BEFORE revoking any
    // replaced subscription so an interruption cannot leave zero valid secrets!
    const id = `evsub_${randomUUID()}`;
    const signingSecretRef = `evsec_${id}`;
    const signingSecret = this.secrets.issue(signingSecretRef);

    let priorSecretToGc: string | undefined;
    try {
      const txResult = this.db.sqlite.transaction(():
        | { ok: true; subscription: ReviewerEventSubscription }
        | { ok: false; error: string } => {
        if (input.replaceSubscriptionId?.trim()) {
          const prior = this.db.db.select().from(reviewerEventSubscriptions)
            .where(eq(reviewerEventSubscriptions.id, input.replaceSubscriptionId.trim()))
            .get();
          if (prior) {
            if (
              prior.principalId !== trimmedPrincipal
              || prior.connectorIdentity !== trimmedConnector
              || prior.enrollmentId !== authzAfter.enrollment.id
            ) {
              return { ok: false, error: "Forbidden: replaceSubscriptionId belongs to a different principal, connector, or enrollment." };
            }
            if (prior.status === "active") {
              // Revoke prior inside the SAME atomic transaction as inserting the
              // replacement (unique index allows new active row once prior is revoked).
              this.db.db.update(reviewerEventSubscriptions)
                .set({ status: "revoked", revision: (prior.revision ?? 0) + 1, updatedAt: nowIso })
                .where(eq(reviewerEventSubscriptions.id, prior.id))
                .run();
              priorSecretToGc = prior.signingSecretRef;
            }
          }
        }

        this.db.db.insert(reviewerEventSubscriptions).values({
          id,
          principalId: trimmedPrincipal,
          connectorIdentity: trimmedConnector,
          enrollmentId: authzAfter.enrollment.id,
          enrollmentGeneration: authzAfter.enrollment.generation,
          logicalKey: logicalKey ?? null,
          canonicalFilterSha256,
          eventType: input.eventType,
          filterJson: JSON.stringify(input.filter ?? {}),
          callbackUrl: urlCheck.url.href,
          signingSecretRef,
          callbackGeneration: 1,
          revision: 1,
          verifiedAt: nowIso,
          expiresAt,
          status: "active",
          health: "healthy",
          consecutiveFailures: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        }).run();

        const row = this.db.db.select().from(reviewerEventSubscriptions)
          .where(eq(reviewerEventSubscriptions.id, id))
          .get()!;
        return { ok: true, subscription: rowToSubscription(row) };
      })();

      if (!txResult.ok) {
        try { this.secrets.delete(signingSecretRef); } catch { /* best-effort */ }
        return txResult;
      }

      // Only AFTER transaction commit do we garbage-collect the replaced secret!
      if (priorSecretToGc) {
        try { this.secrets.delete(priorSecretToGc); } catch { /* best-effort */ }
      }
      return { ok: true, subscription: txResult.subscription, signingSecret };
    } catch (error) {
      // Clean up the newly issued unused secret on insert failure.
      try { this.secrets.delete(signingSecretRef); } catch { /* best-effort */ }
      const msg = error instanceof Error ? error.message : String(error);
      if (logicalKey && /UNIQUE constraint failed/i.test(msg)) {
        // R21-008: Concurrent registration raced on the partial unique index;
        // resolve cleanly by renewing the winning active logical subscription!
        const raceRenew = tryRenewExisting();
        if (raceRenew.found) {
          for (const oldRef of secretsToGarbageCollect) {
            try { this.secrets.delete(oldRef); } catch { /* best-effort */ }
          }
          return raceRenew.result;
        }
      }
      throw error;
    }
  }

  /** Idempotent owner/installation-scoped unsubscribe. */
  unsubscribe(input: {
    subscriptionId: string;
    principalId: string;
    connectorIdentity: string;
    enrollmentId?: string;
    now?: Date;
  }): { ok: true; unsubscribed: boolean; alreadyRevoked?: boolean } | { ok: false; error: string } {
    const row = this.db.db.select().from(reviewerEventSubscriptions)
      .where(eq(reviewerEventSubscriptions.id, input.subscriptionId))
      .get();
    if (!row) {
      return { ok: true, unsubscribed: false };
    }
    if (row.principalId !== input.principalId.trim()) {
      return { ok: false, error: "Forbidden: subscription belongs to a different principal." };
    }
    if (!input.connectorIdentity?.trim() || row.connectorIdentity !== input.connectorIdentity.trim()) {
      return { ok: false, error: "Forbidden: subscription belongs to a different connector installation." };
    }
    if (input.enrollmentId?.trim() && row.enrollmentId !== input.enrollmentId.trim()) {
      return { ok: false, error: "Forbidden: subscription belongs to a different enrollment." };
    }
    if (row.status === "revoked") {
      return { ok: true, unsubscribed: true, alreadyRevoked: true };
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    this.db.db.update(reviewerEventSubscriptions)
      .set({ status: "revoked", updatedAt: nowIso })
      .where(eq(reviewerEventSubscriptions.id, input.subscriptionId))
      .run();
    this.secrets.delete(row.signingSecretRef);
    return { ok: true, unsubscribed: true };
  }

  /** Find verified, active, unexpired, enrollment-matching subscriptions for an invocation. */
  findMatchingSubscriptions(
    eventType: ReviewerEventType,
    invocation: ReviewerInvocation,
    now = new Date(),
  ): ReviewerEventSubscription[] {
    const nowMs = now.getTime();
    const rows = this.db.db.select().from(reviewerEventSubscriptions)
      .where(and(
        eq(reviewerEventSubscriptions.eventType, eventType),
        eq(reviewerEventSubscriptions.status, "active"),
      ))
      .all()
      .map(rowToSubscription);

    const matched: ReviewerEventSubscription[] = [];
    for (const sub of rows) {
      // K-WAKE-R2-010 A: Unverified subscriptions are NEVER deliverable.
      if (!sub.verifiedAt) continue;
      if (Date.parse(sub.expiresAt) <= nowMs) {
        this.db.db.update(reviewerEventSubscriptions)
          .set({ status: "expired", updatedAt: now.toISOString() })
          .where(eq(reviewerEventSubscriptions.id, sub.id))
          .run();
        continue;
      }
      // K-WAKE-R2-010 C: Default to exact assigned enrollment matching.
      if (invocation.enrollmentId && sub.enrollmentId !== invocation.enrollmentId) {
        continue;
      }
      const authz = this.enrollments.authorize({
        enrollmentId: sub.enrollmentId,
        authenticatedPrincipalId: sub.principalId,
        connectorIdentity: sub.connectorIdentity,
        expectedGeneration: sub.enrollmentGeneration,
        workspaceId: invocation.workspaceSessionId,
        routeId: invocation.routeId,
        requiredCapability: "subscribe_events",
        now,
      });
      if (!authz.ok) continue;
      if (sub.filter.workspaceIds?.length && !sub.filter.workspaceIds.includes(invocation.workspaceSessionId)) continue;
      if (sub.filter.routeIds?.length && !sub.filter.routeIds.includes(invocation.routeId)) continue;
      if (sub.filter.protocols?.length && !sub.filter.protocols.includes(invocation.protocol)) continue;
      matched.push(sub);
    }
    return matched;
  }

  /**
   * O27-002: Find verified, active, unexpired, enrollment-authorized
   * subscriptions for a typed ExternalWorkflowEvent (supports both
   * invocation-bound exceptions and passive work-session/continuation events).
   */
  findMatchingSubscriptionsForExternalEvent(
    event: ExternalWorkflowEvent,
    now = new Date(),
  ): ReviewerEventSubscription[] {
    const nowMs = now.getTime();
    const rows = this.db.db.select().from(reviewerEventSubscriptions)
      .where(and(
        eq(reviewerEventSubscriptions.eventType, event.eventType),
        eq(reviewerEventSubscriptions.status, "active"),
      ))
      .all()
      .map(rowToSubscription);

    const matched: ReviewerEventSubscription[] = [];
    for (const sub of rows) {
      if (!sub.verifiedAt) continue;
      if (Date.parse(sub.expiresAt) <= nowMs) {
        this.db.db.update(reviewerEventSubscriptions)
          .set({ status: "expired", updatedAt: now.toISOString() })
          .where(eq(reviewerEventSubscriptions.id, sub.id))
          .run();
        continue;
      }
      if (event.enrollmentId && sub.enrollmentId !== event.enrollmentId) {
        continue;
      }
      const authz = this.enrollments.authorize({
        enrollmentId: sub.enrollmentId,
        authenticatedPrincipalId: sub.principalId,
        connectorIdentity: sub.connectorIdentity,
        expectedGeneration: sub.enrollmentGeneration,
        workspaceId: event.workspaceSessionId,
        ...(event.routeId ? { routeId: event.routeId } : {}),
        requiredCapability: "subscribe_events",
        now,
      });
      if (!authz.ok) continue;
      if (sub.filter.workspaceIds?.length && !sub.filter.workspaceIds.includes(event.workspaceSessionId)) continue;
      if (sub.filter.routeIds?.length) {
        if (!event.routeId || !sub.filter.routeIds.includes(event.routeId)) continue;
      }
      if (sub.filter.protocols?.length) {
        if (!event.protocol || !sub.filter.protocols.includes(event.protocol)) continue;
      }
      matched.push(sub);
    }
    return matched;
  }

  /**
   * O27-002: Revalidate live subscription status, callback generation, and
   * enrollment authorization immediately before outbound event transmission.
   */
  revalidateSubscriptionForExternalEvent(
    sub: ReviewerEventSubscription,
    event: ExternalWorkflowEvent,
    now = new Date(),
  ): { ok: true } | { ok: false; code: string; reason: string } {
    const live = this.getSubscription(sub.id);
    if (!live || live.status !== "active" || !live.verifiedAt) {
      return { ok: false, code: "subscription_revoked_before_dispatch", reason: `Subscription ${sub.id} is no longer active.` };
    }
    if (Date.parse(live.expiresAt) <= now.getTime()) {
      return { ok: false, code: "subscription_expired_before_dispatch", reason: `Subscription ${sub.id} expired before dispatch.` };
    }
    if (live.callbackGeneration !== sub.callbackGeneration || live.signingSecretRef !== sub.signingSecretRef) {
      return { ok: false, code: "subscription_generation_changed_before_dispatch", reason: `Subscription ${sub.id} callback generation changed.` };
    }
    if (live.health.health === "quarantined") {
      return { ok: false, code: "subscription_quarantined_before_dispatch", reason: live.health.quarantineReason ?? `Subscription ${sub.id} is quarantined.` };
    }
    const authz = this.enrollments.authorize({
      enrollmentId: live.enrollmentId,
      authenticatedPrincipalId: live.principalId,
      connectorIdentity: live.connectorIdentity,
      expectedGeneration: live.enrollmentGeneration,
      workspaceId: event.workspaceSessionId,
      ...(event.routeId ? { routeId: event.routeId } : {}),
      requiredCapability: "subscribe_events",
      now,
    });
    if (!authz.ok) {
      return { ok: false, code: "enrollment_unauthorized_before_dispatch", reason: authz.reason };
    }
    return { ok: true };
  }

  // ---- K-WAKE-R2-010 F & K20-OBS-2.2/2.4: Per-recipient delivery receipts & subscription health ----

  getSubscription(subscriptionId: string): ReviewerEventSubscription | undefined {
    const row = this.db.db.select().from(reviewerEventSubscriptions)
      .where(eq(reviewerEventSubscriptions.id, subscriptionId))
      .get();
    return row ? rowToSubscription(row) : undefined;
  }

  /**
   * K20-OBS-2.4 / R22-005: Record a successful callback delivery on a subscription,
   * restoring it to healthy and clearing any failure/cooldown counters.
   * When `expectedCallbackGeneration` or `expectedSigningSecretRef` is supplied,
   * only mutates health if the subscription still matches that exact generation
   * (late old-generation responses NEVER alter a replacement callback's health).
   */
  recordSubscriptionDeliverySuccess(
    subscriptionId: string,
    nowOrOptions?: Date | { now?: Date; expectedCallbackGeneration?: number; expectedSigningSecretRef?: string },
  ): boolean {
    const opts = nowOrOptions instanceof Date ? { now: nowOrOptions } : (nowOrOptions ?? {});
    const nowIso = (opts.now ?? new Date()).toISOString();
    const clauses = ["id = ?", "status = 'active'"];
    const params: unknown[] = [nowIso, subscriptionId];
    if (opts.expectedCallbackGeneration !== undefined) {
      clauses.push("callback_generation = ?");
      params.push(opts.expectedCallbackGeneration);
    }
    if (opts.expectedSigningSecretRef !== undefined) {
      clauses.push("signing_secret_ref = ?");
      params.push(opts.expectedSigningSecretRef);
    }
    const res = this.db.sqlite.prepare(`
      update reviewer_event_subscriptions
         set health = 'healthy',
             consecutive_failures = 0,
             last_successful_delivery_at = ?,
             retry_eligible_at = null,
             quarantine_reason = null
       where ${clauses.join(" and ")}
    `).run(...params);
    return res.changes > 0;
  }

  /**
   * K20-OBS-2.4 / R22-005: Update bounded subscription health on delivery failure.
   * Note: NEVER alters or erases existing reviewer_event_deliveries uncertainty rows,
   * NEVER touches updated_at/verified_at so in-flight revision checks remain intact,
   * and when `expectedCallbackGeneration` / `expectedSigningSecretRef` is supplied,
   * ignores late responses from superseded callback generations.
   */
  recordSubscriptionDeliveryFailure(
    subscriptionId: string,
    kind: "rate_limited" | "auth_rejected" | "invalid_destination" | "connectivity" | "ambiguous" | "server_error",
    options?: {
      retryAt?: string;
      reason?: string;
      quarantineThreshold?: number;
      expectedCallbackGeneration?: number;
      expectedSigningSecretRef?: string;
      now?: Date;
    },
  ): SubscriptionHealth | undefined {
    const row = this.db.db.select().from(reviewerEventSubscriptions)
      .where(eq(reviewerEventSubscriptions.id, subscriptionId))
      .get();
    if (!row) return undefined;
    if (
      options?.expectedCallbackGeneration !== undefined
      && (row.callbackGeneration ?? 1) !== options.expectedCallbackGeneration
    ) {
      return undefined;
    }
    if (
      options?.expectedSigningSecretRef !== undefined
      && row.signingSecretRef !== options.expectedSigningSecretRef
    ) {
      return undefined;
    }

    const now = options?.now ?? new Date();
    const nowIso = now.toISOString();
    const nextFailures = (row.consecutiveFailures ?? 0) + 1;
    const threshold = Math.max(2, options?.quarantineThreshold ?? 5);

    let nextHealth: SubscriptionHealthState = "degraded";
    let retryEligibleAt: string | null = null;
    let quarantineReason: string | null = row.quarantineReason ?? null;

    if (kind === "rate_limited") {
      nextHealth = "cooldown";
      retryEligibleAt = options?.retryAt ?? new Date(now.getTime() + 60_000).toISOString();
    } else if (kind === "auth_rejected") {
      nextHealth = "quarantined";
      quarantineReason = options?.reason ?? "callback_auth_rejected";
    } else if (kind === "invalid_destination") {
      nextHealth = "quarantined";
      quarantineReason = options?.reason ?? "invalid_callback_destination";
    } else {
      // connectivity, server_error, ambiguous
      if (nextFailures >= threshold) {
        nextHealth = "quarantined";
        quarantineReason = options?.reason ?? `repeated_callback_failures_${nextFailures}`;
      } else {
        nextHealth = "degraded";
        const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(6, nextFailures - 1)));
        retryEligibleAt = options?.retryAt ?? new Date(now.getTime() + backoffMs).toISOString();
      }
    }

    const clauses = ["id = ?"];
    const params: unknown[] = [nextHealth, nextFailures, nowIso, retryEligibleAt, quarantineReason, subscriptionId];
    if (options?.expectedCallbackGeneration !== undefined) {
      clauses.push("callback_generation = ?");
      params.push(options.expectedCallbackGeneration);
    }
    if (options?.expectedSigningSecretRef !== undefined) {
      clauses.push("signing_secret_ref = ?");
      params.push(options.expectedSigningSecretRef);
    }
    const res = this.db.sqlite.prepare(`
      update reviewer_event_subscriptions
         set health = ?,
             consecutive_failures = ?,
             last_failure_at = ?,
             retry_eligible_at = ?,
             quarantine_reason = ?
       where ${clauses.join(" and ")}
    `).run(...params);
    if (res.changes === 0) return undefined;

    return {
      consecutiveFailures: nextFailures,
      ...(row.lastSuccessfulDeliveryAt ? { lastSuccessfulDeliveryAt: row.lastSuccessfulDeliveryAt } : {}),
      lastFailureAt: nowIso,
      ...(retryEligibleAt ? { retryEligibleAt } : {}),
      ...(quarantineReason ? { quarantineReason } : {}),
      health: nextHealth,
    };
  }

  /**
   * R21-002 / R22-001 / R22-006: Earliest actionable recipient retry deadline
   * backed by a live claimable invocation, an active non-quarantined
   * subscription, matching callback generation, and remaining retry budget.
   */
  getEarliestRetryEligibleAtMs(now = new Date(), maxAttempts = 8): number | undefined {
    const nowIso = now.toISOString();
    const row = this.db.sqlite.prepare(`
      select min(
        case
          when s.retry_eligible_at is not null and s.retry_eligible_at > d.next_eligible_at
            then s.retry_eligible_at
          else d.next_eligible_at
        end
      ) as earliest
        from reviewer_event_deliveries d
        inner join reviewer_invocations i on i.id = d.invocation_id
        inner join reviewer_event_subscriptions s on s.id = d.subscription_id
       where d.state = 'failed'
         and d.next_eligible_at is not null
         and d.attempts < ?
         and d.callback_generation = s.callback_generation
         and i.state in ('pending', 'dispatched', 'accepted')
         and (i.pickup_deadline_at is null or i.pickup_deadline_at > ?)
         and (i.max_lifetime_at is null or i.max_lifetime_at > ?)
         and s.status = 'active'
         and s.health != 'quarantined'
         and s.expires_at > ?
    `).get(maxAttempts, nowIso, nowIso, nowIso) as { earliest?: string | null } | undefined;
    if (!row?.earliest) return undefined;
    const ms = Date.parse(row.earliest);
    return Number.isFinite(ms) ? ms : undefined;
  }

  /**
   * R22-001 / R22-003 / R22-006: Atomically consume due actionable recipient
   * retry deadlines AND enqueue their durable outbox obligations in the SAME
   * SQLite transaction. If `enqueueRecipientRetry` throws, SQLite rolls back
   * the deadline consumption so no retry work is ever lost.
   *
   * Also clears stale deadlines on terminal/expired invocations, inactive or
   * quarantined subscriptions, exhausted retry budgets, and superseded
   * callback generations (never silently migrating an old retry to a new
   * callback generation).
   */
  consumeDueRecipientRetries(
    options: {
      now?: Date;
      limit?: number;
      maxAttempts?: number;
      enqueueRecipientRetry: (obligation: {
        deliveryId: string;
        invocationId: string;
        eventId: string;
        subscriptionId: string;
        expectedDeliveryRevision: number;
        expectedCallbackGeneration: number;
        routeEpoch: number;
        workspaceSessionId: string;
      }) => void;
    },
  ): Array<{
    deliveryId: string;
    invocationId: string;
    eventId: string;
    subscriptionId: string;
    expectedDeliveryRevision: number;
    expectedCallbackGeneration: number;
    routeEpoch: number;
    workspaceSessionId: string;
  }> {
    if (!options || typeof options.enqueueRecipientRetry !== "function") {
      throw new Error(
        "consumeDueRecipientRetries requires an enqueueRecipientRetry callback so deadline consumption and outbox enqueue remain atomic.",
      );
    }
    const opts = options;
    const now = opts.now ?? new Date();
    const limit = opts.limit ?? 20;
    const maxAttempts = opts.maxAttempts ?? 8;
    const nowIso = now.toISOString();

    return this.db.sqlite.transaction(() => {
      // 1. Clear stale retry deadlines on terminal/expired invocations, inactive/quarantined subs,
      //    exhausted retry budgets, or superseded callback generations.
      this.db.sqlite.prepare(`
        update reviewer_event_deliveries
           set next_eligible_at = null,
               error_code = case
                 when attempts >= ? and error_code is null then 'recipient_retry_budget_exhausted'
                 else error_code
               end,
               updated_at = ?
         where state = 'failed'
           and next_eligible_at is not null
           and (
             attempts >= ?
             or invocation_id not in (
               select id from reviewer_invocations
                where state in ('pending', 'dispatched', 'accepted')
                  and (pickup_deadline_at is null or pickup_deadline_at > ?)
                  and (max_lifetime_at is null or max_lifetime_at > ?)
             )
             or subscription_id not in (
               select id from reviewer_event_subscriptions
                where status = 'active'
                  and health != 'quarantined'
                  and expires_at > ?
             )
             or exists (
               select 1 from reviewer_event_subscriptions s2
                where s2.id = reviewer_event_deliveries.subscription_id
                  and s2.callback_generation != reviewer_event_deliveries.callback_generation
             )
           )
      `).run(maxAttempts, nowIso, maxAttempts, nowIso, nowIso, nowIso);

      // 2. Select due actionable recipient retries with matching callback generation and budget.
      const dueRows = this.db.sqlite.prepare(`
        select d.id as deliveryId,
               d.invocation_id as invocationId,
               d.event_id as eventId,
               d.subscription_id as subscriptionId,
               d.revision as revision,
               d.callback_generation as callbackGeneration,
               i.route_epoch as routeEpoch,
               i.workspace_session_id as workspaceSessionId
          from reviewer_event_deliveries d
          inner join reviewer_invocations i on i.id = d.invocation_id
          inner join reviewer_event_subscriptions s on s.id = d.subscription_id
         where d.state = 'failed'
           and d.next_eligible_at is not null
           and d.next_eligible_at <= ?
           and d.attempts < ?
           and d.callback_generation = s.callback_generation
           and (s.retry_eligible_at is null or s.retry_eligible_at <= ?)
           and i.state in ('pending', 'dispatched', 'accepted')
           and (i.pickup_deadline_at is null or i.pickup_deadline_at > ?)
           and (i.max_lifetime_at is null or i.max_lifetime_at > ?)
           and s.status = 'active'
           and s.health != 'quarantined'
           and s.expires_at > ?
         order by d.next_eligible_at asc
         limit ?
      `).all(nowIso, maxAttempts, nowIso, nowIso, nowIso, nowIso, limit) as Array<{
        deliveryId: string;
        invocationId: string;
        eventId: string;
        subscriptionId: string;
        revision: number;
        callbackGeneration: number;
        routeEpoch: number;
        workspaceSessionId: string;
      }>;

      const consumed: Array<{
        deliveryId: string;
        invocationId: string;
        eventId: string;
        subscriptionId: string;
        expectedDeliveryRevision: number;
        expectedCallbackGeneration: number;
        routeEpoch: number;
        workspaceSessionId: string;
      }> = [];

      for (const row of dueRows) {
        const nextRev = (row.revision ?? 0) + 1;
        const res = this.db.sqlite.prepare(`
          update reviewer_event_deliveries
             set next_eligible_at = null,
                 revision = ?,
                 updated_at = ?
           where id = ? and state = 'failed' and revision = ? and callback_generation = ?
        `).run(nextRev, nowIso, row.deliveryId, row.revision, row.callbackGeneration);
        if (res.changes > 0) {
          // Consume subscription cooldown if it has now elapsed.
          this.db.sqlite.prepare(`
            update reviewer_event_subscriptions
               set retry_eligible_at = null,
                   health = case when health = 'cooldown' then 'degraded' else health end
             where id = ?
               and callback_generation = ?
               and retry_eligible_at is not null
               and retry_eligible_at <= ?
          `).run(row.subscriptionId, row.callbackGeneration, nowIso);
          const obligation = {
            deliveryId: row.deliveryId,
            invocationId: row.invocationId,
            eventId: row.eventId,
            subscriptionId: row.subscriptionId,
            expectedDeliveryRevision: nextRev,
            expectedCallbackGeneration: row.callbackGeneration,
            routeEpoch: row.routeEpoch,
            workspaceSessionId: row.workspaceSessionId,
          };
          // R22-001 / R23-003: Mandatory enqueue inside the SAME SQLite transaction; any throw rolls back!
          opts.enqueueRecipientRetry(obligation);
          consumed.push(obligation);
        }
      }
      return consumed;
    })();
  }

  /**
   * R22-003: Re-persist a future `nextEligibleAt` deadline on a failed recipient
   * delivery when a newly imposed subscription cooldown defers a queued retry.
   */
  rescheduleRecipientRetry(input: {
    invocationId: string;
    subscriptionId: string;
    eventId: string;
    expectedRevision: number;
    expectedCallbackGeneration: number;
    retryAt: string;
    reason?: string;
    now?: Date;
  }): { updated: boolean; revision: number } {
    const nowIso = (input.now ?? new Date()).toISOString();
    const nextRev = input.expectedRevision + 1;
    const res = this.db.sqlite.prepare(`
      update reviewer_event_deliveries
         set next_eligible_at = ?,
             revision = ?,
             error_reason = coalesce(?, error_reason),
             updated_at = ?
       where invocation_id = ?
         and subscription_id = ?
         and event_id = ?
         and state = 'failed'
         and revision = ?
         and callback_generation = ?
    `).run(
      input.retryAt,
      nextRev,
      input.reason ?? null,
      nowIso,
      input.invocationId,
      input.subscriptionId,
      input.eventId,
      input.expectedRevision,
      input.expectedCallbackGeneration,
    );
    return { updated: res.changes > 0, revision: res.changes > 0 ? nextRev : input.expectedRevision };
  }

  getAcceptedSubscriptionIds(invocationId: string, eventId: string): Set<string> {
    const rows = this.db.sqlite.prepare(`
      select subscription_id as subscriptionId
        from reviewer_event_deliveries
       where invocation_id = ? and event_id = ? and state = 'accepted'
    `).all(invocationId, eventId) as Array<{ subscriptionId: string }>;
    return new Set(rows.map((r) => r.subscriptionId));
  }

  /** K20-OBS-2.2 & R21-001/005/009: Authoritative per-recipient dispatch states. */
  getRecipientDispatchStates(invocationId: string, eventId: string): Map<string, RecipientDispatchState> {
    const rows = this.db.sqlite.prepare(`
      select id as deliveryId,
             subscription_id as subscriptionId,
             state,
             revision,
             callback_generation as callbackGeneration,
             delivery_evidence_class as deliveryEvidenceClass,
             attempts as attemptCount,
             next_eligible_at as nextEligibleAt,
             send_boundary_at as sendBoundaryAt,
             accepted_at as acceptedAt,
             receiver_observed_at as receiverObservedAt,
             error_code as lastErrorCode,
             error_reason as lastErrorReason,
             reconciled_at as reconciledAt,
             reconciled_by as reconciledBy,
             reconciliation_action as reconciliationAction
        from reviewer_event_deliveries
       where invocation_id = ? and event_id = ?
    `).all(invocationId, eventId) as Array<{
      deliveryId: string;
      subscriptionId: string;
      state: RecipientDeliveryState;
      revision: number;
      callbackGeneration: number | null;
      deliveryEvidenceClass: DeliveryEvidenceClass | null;
      attemptCount: number;
      nextEligibleAt: string | null;
      sendBoundaryAt: string | null;
      acceptedAt: string | null;
      receiverObservedAt: string | null;
      lastErrorCode: string | null;
      lastErrorReason: string | null;
      reconciledAt: string | null;
      reconciledBy: string | null;
      reconciliationAction: string | null;
    }>;

    const result = new Map<string, RecipientDispatchState>();
    for (const r of rows) {
      result.set(r.subscriptionId, {
        subscriptionId: r.subscriptionId,
        deliveryId: r.deliveryId,
        state: r.state,
        revision: r.revision ?? 0,
        callbackGeneration: r.callbackGeneration ?? 1,
        ...(r.deliveryEvidenceClass ? { deliveryEvidenceClass: r.deliveryEvidenceClass } : {}),
        attemptCount: r.attemptCount ?? 1,
        ...(r.nextEligibleAt ? { nextEligibleAt: r.nextEligibleAt } : {}),
        ...(r.sendBoundaryAt ? { sendBoundaryAt: r.sendBoundaryAt } : {}),
        ...(r.acceptedAt ? { acceptedAt: r.acceptedAt } : {}),
        ...(r.receiverObservedAt ? { receiverObservedAt: r.receiverObservedAt } : {}),
        ...(r.lastErrorCode ? { lastErrorCode: r.lastErrorCode } : {}),
        ...(r.lastErrorReason ? { lastErrorReason: r.lastErrorReason } : {}),
        ...(r.reconciledAt ? { reconciledAt: r.reconciledAt } : {}),
        ...(r.reconciledBy ? { reconciledBy: r.reconciledBy } : {}),
        ...(r.reconciliationAction ? { reconciliationAction: r.reconciliationAction } : {}),
      });
    }
    return result;
  }

  getRecipientDispatchState(invocationId: string, subscriptionId: string, eventId: string): RecipientDispatchState | undefined {
    return this.getRecipientDispatchStates(invocationId, eventId).get(subscriptionId);
  }

  listRecipientDeliveryAttempts(invocationId: string, subscriptionId: string, eventId: string): RecipientDeliveryAttemptRecord[] {
    const rows = this.db.sqlite.prepare(`
      select id,
             delivery_id as deliveryId,
             invocation_id as invocationId,
             subscription_id as subscriptionId,
             event_id as eventId,
             attempt_number as attemptNumber,
             state,
             callback_generation as callbackGeneration,
             delivery_evidence_class as deliveryEvidenceClass,
             http_status as httpStatus,
             error_code as errorCode,
             error_reason as errorReason,
             send_boundary_at as sendBoundaryAt,
             accepted_at as acceptedAt,
             next_eligible_at as nextEligibleAt,
             created_at as createdAt
        from reviewer_event_delivery_attempts
       where invocation_id = ? and subscription_id = ? and event_id = ?
       order by attempt_number asc, created_at asc
    `).all(invocationId, subscriptionId, eventId) as Array<{
      id: string;
      deliveryId: string;
      invocationId: string;
      subscriptionId: string;
      eventId: string;
      attemptNumber: number;
      state: string;
      callbackGeneration: number | null;
      deliveryEvidenceClass: DeliveryEvidenceClass | null;
      httpStatus: number | null;
      errorCode: string | null;
      errorReason: string | null;
      sendBoundaryAt: string | null;
      acceptedAt: string | null;
      nextEligibleAt: string | null;
      createdAt: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      deliveryId: r.deliveryId,
      invocationId: r.invocationId,
      subscriptionId: r.subscriptionId,
      eventId: r.eventId,
      attemptNumber: r.attemptNumber,
      state: r.state,
      callbackGeneration: r.callbackGeneration ?? 1,
      ...(r.deliveryEvidenceClass ? { deliveryEvidenceClass: r.deliveryEvidenceClass } : {}),
      ...(r.httpStatus !== null ? { httpStatus: r.httpStatus } : {}),
      ...(r.errorCode ? { errorCode: r.errorCode } : {}),
      ...(r.errorReason ? { errorReason: r.errorReason } : {}),
      ...(r.sendBoundaryAt ? { sendBoundaryAt: r.sendBoundaryAt } : {}),
      ...(r.acceptedAt ? { acceptedAt: r.acceptedAt } : {}),
      ...(r.nextEligibleAt ? { nextEligibleAt: r.nextEligibleAt } : {}),
      createdAt: r.createdAt,
    }));
  }

  /**
   * K20-OBS-2.2 & R21-001/005/009: CAS-protected recipient delivery state
   * transition with explicit absent-vs-existing admission expectations,
   * append-only attempt history, callback generation binding, and evidence class.
   */
  recordRecipientDelivery(input: {
    invocationId: string;
    subscriptionId: string;
    eventId: string;
    eventType: ReviewerEventType;
    state: RecipientDeliveryState;
    expectation?: RecipientDispatchExpectation;
    expectedRevision?: number;
    requireExisting?: boolean;
    callbackGeneration?: number;
    deliveryEvidenceClass?: DeliveryEvidenceClass;
    httpStatus?: number;
    errorCode?: string;
    errorReason?: string;
    nextEligibleAt?: string | null;
    sendBoundaryAt?: string;
    acceptedAt?: string;
    receiverObservedAt?: string;
    reconciledBy?: string;
    reconciledAt?: string;
    reconciliationAction?: string;
    reconciliationNote?: string;
    allowOverwriteAccepted?: boolean;
    /** R23-002: When false, persists a durable deferral without counting an outbound transmission attempt. */
    countAsAttempt?: boolean;
    now?: Date;
  }): { updated: boolean; deliveryId: string; revision: number; state: RecipientDeliveryState } {
    const nowIso = (input.now ?? new Date()).toISOString();
    const sendBoundaryAt = input.sendBoundaryAt ?? (input.state === "dispatch_boundary_crossed" ? nowIso : undefined);
    // R21-005: Only automatically populate acceptedAt for transport-level acceptance;
    // operator/receiver reconciliation passes explicit timestamps or leaves acceptedAt unset.
    const acceptedAt = input.acceptedAt
      ?? (input.state === "accepted" && (!input.deliveryEvidenceClass || input.deliveryEvidenceClass === "transport_accepted")
        ? nowIso
        : undefined);
    const effectiveCallbackGen = input.callbackGeneration ?? 1;

    return this.db.sqlite.transaction(() => {
      const existing = this.db.sqlite.prepare(`
        select id, state, revision, attempts, callback_generation as callbackGeneration,
               delivery_evidence_class as deliveryEvidenceClass,
               send_boundary_at as sendBoundaryAt, accepted_at as acceptedAt
          from reviewer_event_deliveries
         where invocation_id = ? and subscription_id = ? and event_id = ?
         limit 1
      `).get(input.invocationId, input.subscriptionId, input.eventId) as {
        id: string;
        state: RecipientDeliveryState;
        revision: number;
        attempts: number;
        callbackGeneration: number | null;
        deliveryEvidenceClass: DeliveryEvidenceClass | null;
        sendBoundaryAt: string | null;
        acceptedAt: string | null;
      } | undefined;

      // R21-001: Explicit absent-vs-existing admission checks!
      if (input.expectation) {
        if (input.expectation.kind === "absent") {
          if (existing) {
            return {
              updated: false,
              deliveryId: existing.id,
              revision: existing.revision,
              state: existing.state,
            };
          }
        } else {
          if (!existing) {
            return {
              updated: false,
              deliveryId: "",
              revision: 0,
              state: "failed" as RecipientDeliveryState,
            };
          }
          if (existing.revision !== input.expectation.revision) {
            return {
              updated: false,
              deliveryId: existing.id,
              revision: existing.revision,
              state: existing.state,
            };
          }
          if (input.expectation.expectedState !== undefined) {
            const allowed = Array.isArray(input.expectation.expectedState)
              ? input.expectation.expectedState
              : [input.expectation.expectedState];
            if (!allowed.includes(existing.state)) {
              return {
                updated: false,
                deliveryId: existing.id,
                revision: existing.revision,
                state: existing.state,
              };
            }
          }
        }
      }

      if (existing) {
        // Strict CAS: never let a delayed callback overwrite an accepted receipt
        // unless explicitly authorized (e.g. recording receiverObservedAt on accepted).
        if (existing.state === "accepted" && input.state !== "accepted" && !input.allowOverwriteAccepted) {
          return {
            updated: false,
            deliveryId: existing.id,
            revision: existing.revision,
            state: existing.state,
          };
        }
        if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
          return {
            updated: false,
            deliveryId: existing.id,
            revision: existing.revision,
            state: existing.state,
          };
        }

        const nextAttempts = existing.attempts + (input.state === "dispatch_boundary_crossed" ? 1 : 0);
        const nextRevision = existing.revision + 1;
        const nextEligibleValue = input.nextEligibleAt === undefined
          ? (input.state === "accepted" || input.state === "dispatch_boundary_crossed" ? null : undefined)
          : input.nextEligibleAt;
        const nextCallbackGen = input.callbackGeneration ?? existing.callbackGeneration ?? 1;
        const nextEvidenceClass = input.deliveryEvidenceClass ?? existing.deliveryEvidenceClass ?? null;

        const res = this.db.sqlite.prepare(`
          update reviewer_event_deliveries
             set state = ?,
                 revision = ?,
                 callback_generation = ?,
                 delivery_evidence_class = coalesce(?, delivery_evidence_class),
                 http_status = coalesce(?, http_status),
                 error_code = ?,
                 error_reason = ?,
                 attempts = ?,
                 next_eligible_at = case when ? = 1 then ? else next_eligible_at end,
                 send_boundary_at = coalesce(?, send_boundary_at),
                 accepted_at = coalesce(?, accepted_at),
                 receiver_observed_at = coalesce(?, receiver_observed_at),
                 reconciled_by = coalesce(?, reconciled_by),
                 reconciled_at = coalesce(?, reconciled_at),
                 reconciliation_action = coalesce(?, reconciliation_action),
                 reconciliation_note = coalesce(?, reconciliation_note),
                 updated_at = ?
           where id = ? and revision = ?
        `).run(
          input.state,
          nextRevision,
          nextCallbackGen,
          input.deliveryEvidenceClass ?? null,
          input.httpStatus ?? null,
          input.errorCode ?? null,
          input.errorReason ?? null,
          nextAttempts,
          nextEligibleValue !== undefined ? 1 : 0,
          nextEligibleValue ?? null,
          sendBoundaryAt ?? null,
          acceptedAt ?? null,
          input.receiverObservedAt ?? null,
          input.reconciledBy ?? null,
          input.reconciledAt ?? null,
          input.reconciliationAction ?? null,
          input.reconciliationNote ?? null,
          nowIso,
          existing.id,
          existing.revision,
        );

        if (res.changes === 0) {
          return {
            updated: false,
            deliveryId: existing.id,
            revision: existing.revision,
            state: existing.state,
          };
        }

        this.db.db.insert(reviewerEventDeliveryAttempts).values({
          id: `evatt_${randomUUID()}`,
          deliveryId: existing.id,
          invocationId: input.invocationId,
          subscriptionId: input.subscriptionId,
          eventId: input.eventId,
          attemptNumber: nextAttempts,
          state: input.state,
          callbackGeneration: nextCallbackGen,
          deliveryEvidenceClass: nextEvidenceClass,
          httpStatus: input.httpStatus ?? null,
          errorCode: input.errorCode ?? null,
          errorReason: input.errorReason ?? null,
          sendBoundaryAt: sendBoundaryAt ?? existing.sendBoundaryAt ?? null,
          acceptedAt: acceptedAt ?? existing.acceptedAt ?? null,
          nextEligibleAt: nextEligibleValue ?? null,
          createdAt: nowIso,
        }).run();

        return {
          updated: true,
          deliveryId: existing.id,
          revision: nextRevision,
          state: input.state,
        };
      }

      if (input.requireExisting) {
        return {
          updated: false,
          deliveryId: "",
          revision: 0,
          state: "failed" as RecipientDeliveryState,
        };
      }

      const deliveryId = `evdlv_${randomUUID()}`;
      const initialAttempts = input.countAsAttempt === false ? 0 : 1;
      this.db.db.insert(reviewerEventDeliveries).values({
        id: deliveryId,
        invocationId: input.invocationId,
        subscriptionId: input.subscriptionId,
        eventId: input.eventId,
        eventType: input.eventType,
        state: input.state,
        revision: 1,
        callbackGeneration: effectiveCallbackGen,
        deliveryEvidenceClass: input.deliveryEvidenceClass ?? null,
        httpStatus: input.httpStatus ?? null,
        errorCode: input.errorCode ?? null,
        errorReason: input.errorReason ?? null,
        attempts: initialAttempts,
        nextEligibleAt: input.nextEligibleAt ?? null,
        sendBoundaryAt: sendBoundaryAt ?? null,
        acceptedAt: acceptedAt ?? null,
        receiverObservedAt: input.receiverObservedAt ?? null,
        reconciledBy: input.reconciledBy ?? null,
        reconciledAt: input.reconciledAt ?? null,
        reconciliationAction: input.reconciliationAction ?? null,
        reconciliationNote: input.reconciliationNote ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }).run();

      if (input.countAsAttempt !== false) {
        this.db.db.insert(reviewerEventDeliveryAttempts).values({
          id: `evatt_${randomUUID()}`,
          deliveryId,
          invocationId: input.invocationId,
          subscriptionId: input.subscriptionId,
          eventId: input.eventId,
          attemptNumber: 1,
          state: input.state,
          callbackGeneration: effectiveCallbackGen,
          deliveryEvidenceClass: input.deliveryEvidenceClass ?? null,
          httpStatus: input.httpStatus ?? null,
          errorCode: input.errorCode ?? null,
          errorReason: input.errorReason ?? null,
          sendBoundaryAt: sendBoundaryAt ?? null,
          acceptedAt: acceptedAt ?? null,
          nextEligibleAt: input.nextEligibleAt ?? null,
          createdAt: nowIso,
        }).run();
      }

      return {
        updated: true,
        deliveryId,
        revision: 1,
        state: input.state,
      };
    })();
  }

  /**
   * R23-002: Persist a durable recipient deferral when a new eligible event
   * arrives while the subscription is already cooling down. Does NOT count as
   * an outbound transmission attempt (`attempts = 0`), and participates in
   * `consumeDueRecipientRetries()` and invocation lifetime expiry.
   */
  deferRecipientDelivery(input: {
    invocationId: string;
    eventId: string;
    eventType: ReviewerEventType;
    subscriptionId: string;
    callbackGeneration: number;
    nextEligibleAt: string;
    reason?: "subscription_cooldown" | string;
    now?: Date;
  }): { updated: boolean; deliveryId: string; revision: number; state: RecipientDeliveryState } {
    return this.recordRecipientDelivery({
      invocationId: input.invocationId,
      subscriptionId: input.subscriptionId,
      eventId: input.eventId,
      eventType: input.eventType,
      state: "failed",
      expectation: { kind: "absent" },
      callbackGeneration: input.callbackGeneration,
      errorCode: "subscription_cooldown",
      errorReason: input.reason ?? "subscription_cooldown",
      nextEligibleAt: input.nextEligibleAt,
      countAsAttempt: false,
      now: input.now,
    });
  }

  getSigningSecret(ref: string): string | undefined {
    return this.secrets.get(ref);
  }

  /**
   * K-WAKE-R10-010: Synchronous final-boundary revalidation of a prepared MCP
   * Events recipient immediately before wire transmission. Rejects revoked,
   * expired, unverified, mutated, or enrollment-revoked subscriptions before
   * crossing the send boundary!
   */
  revalidatePreparedRecipient(
    prepared: {
      subscriptionId: string;
      enrollmentId: string;
      enrollmentGeneration: number;
      callbackUrl: string;
      signingSecretRef: string;
      verifiedAt?: string;
      updatedAt?: string;
      workspaceId: string;
      routeId: string;
      protocol: ReviewerInvocationProtocol;
    },
    now = new Date(),
  ): { ok: true } | { ok: false; code: string; reason: string } {
    const row = this.db.db.select().from(reviewerEventSubscriptions)
      .where(eq(reviewerEventSubscriptions.id, prepared.subscriptionId))
      .get();
    if (!row) {
      return {
        ok: false,
        code: "subscription_missing_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" no longer exists before dispatch.`,
      };
    }
    if (row.status !== "active") {
      return {
        ok: false,
        code: "subscription_revoked_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" is "${row.status}" before dispatch.`,
      };
    }
    if (!row.verifiedAt) {
      return {
        ok: false,
        code: "subscription_unverified_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" is not verified before dispatch.`,
      };
    }
    if (Date.parse(row.expiresAt) <= now.getTime()) {
      return {
        ok: false,
        code: "subscription_expired_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" expired at ${row.expiresAt} before dispatch.`,
      };
    }
    if (
      row.callbackUrl !== prepared.callbackUrl
      || row.signingSecretRef !== prepared.signingSecretRef
      || row.enrollmentId !== prepared.enrollmentId
      || (row.enrollmentGeneration ?? 1) !== prepared.enrollmentGeneration
    ) {
      return {
        ok: false,
        code: "subscription_changed_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" binding changed between preparation and transmission.`,
      };
    }
    // K-WAKE-R11-011: Verify exact subscription verification & update revision!
    if (
      (prepared.verifiedAt && row.verifiedAt !== prepared.verifiedAt)
      || (prepared.updatedAt && row.updatedAt !== prepared.updatedAt)
    ) {
      return {
        ok: false,
        code: "subscription_revision_changed_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" verification/update revision changed between preparation and transmission.`,
      };
    }
    const filter = parseFilter(row.filterJson);
    if (filter.workspaceIds?.length && !filter.workspaceIds.includes(prepared.workspaceId)) {
      return {
        ok: false,
        code: "subscription_scope_changed_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" no longer matches workspace "${prepared.workspaceId}".`,
      };
    }
    if (filter.routeIds?.length && !filter.routeIds.includes(prepared.routeId)) {
      return {
        ok: false,
        code: "subscription_scope_changed_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" no longer matches route "${prepared.routeId}".`,
      };
    }
    if (filter.protocols?.length && !filter.protocols.includes(prepared.protocol)) {
      return {
        ok: false,
        code: "subscription_scope_changed_before_dispatch",
        reason: `MCP event subscription "${prepared.subscriptionId}" no longer matches protocol "${prepared.protocol}".`,
      };
    }
    const authz = this.enrollments.authorize({
      enrollmentId: row.enrollmentId,
      authenticatedPrincipalId: row.principalId,
      connectorIdentity: row.connectorIdentity,
      expectedGeneration: prepared.enrollmentGeneration,
      workspaceId: prepared.workspaceId,
      routeId: prepared.routeId,
      requiredCapability: "subscribe_events",
      now,
    });
    if (!authz.ok) {
      return {
        ok: false,
        code: "subscription_enrollment_unauthorized_before_dispatch",
        reason: `Enrollment authority for MCP event subscription "${prepared.subscriptionId}" failed before dispatch: ${authz.message}`,
      };
    }
    if (!this.secrets.get(prepared.signingSecretRef)) {
      return {
        ok: false,
        code: "subscription_secret_missing_before_dispatch",
        reason: `Signing secret for MCP event subscription "${prepared.subscriptionId}" is no longer available before dispatch.`,
      };
    }
    return { ok: true };
  }
}

/**
 * K18-014: the immutable event-to-provider wake contract. Every provider
 * bridge consumes EXACTLY this shape — metadata only, never repository
 * contents, never review diffs, never credentials. It identifies and
 * authorizes retrieval of the work through Kontrol's authenticated MCP
 * return path; it confers NO settlement authority by itself.
 *
 * Kontrol owns this event protocol; provider adapters translate it into
 * whatever external activation mechanism is available (direct MCP event
 * subscriptions where the host supports them; HTTPS, Slack, email, or
 * scheduled-pull bridges where required). MCP Events is not a universal
 * native capability of every external host — the bridge distinction matters.
 */
export interface ReviewerWakeEvent {
  /** Unique event identity (deduplication across redelivery). */
  eventId: string;
  invocationId: string;
  protocol: ReviewerInvocationProtocol;
  routeId: string;
  routeEpoch: number;
  /** Enrollment/installation identity the wake targets. */
  installationId: string;
  issuedAt: string;
  /** Absolute authorization window for this wake (never extended). */
  expiresAt?: string;
}

/**
 * K18-014: build the canonical wake event for an invocation. Metadata-only:
 * identifies the work; the authenticated reviewer retrieves all evidence
 * (packet, inspection manifest) from Kontrol through its own authority.
 */
export function buildReviewerWakeEvent(input: {
  invocationId: string;
  protocol: ReviewerInvocationProtocol;
  routeId: string;
  routeEpoch: number;
  installationId: string;
  issuedAt?: Date;
  expiresAt?: string;
}): ReviewerWakeEvent {
  const issuedAt = (input.issuedAt ?? new Date()).toISOString();
  return {
    eventId: `wake_${input.invocationId}_e${input.routeEpoch}`,
    invocationId: input.invocationId,
    protocol: input.protocol,
    routeId: input.routeId,
    routeEpoch: input.routeEpoch,
    installationId: input.installationId,
    issuedAt,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  };
}
