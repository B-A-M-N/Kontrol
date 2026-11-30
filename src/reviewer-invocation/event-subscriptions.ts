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
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewerEventDeliveries,
  reviewerEventSubscriptions,
  type ReviewerEventSubscriptionRow,
} from "../db/schema.js";
import type { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { safeOutboundPost, validateOutboundUrl, type OutboundHttpPolicy } from "./outbound-http-policy.js";
import {
  SUPPORTED_REVIEWER_EVENT_TYPES,
  type ReviewerEventSubscription,
  type ReviewerEventType,
  type ReviewerInvocation,
  type ReviewerInvocationProtocol,
} from "./types.js";

const VALID_EVENT_TYPES = new Set<string>(SUPPORTED_REVIEWER_EVENT_TYPES);

export interface EventCatalogEntry {
  eventType: ReviewerEventType;
  description: string;
  payloadFields: string[];
}

export const MCP_REVIEWER_EVENT_CATALOG: readonly EventCatalogEntry[] = [
  {
    eventType: "review.requested",
    description: "Authorized review handoff committed for an immutable worker submission.",
    payloadFields: ["eventId", "invocationId", "handoffId", "submissionId", "routeEpoch", "reviewEpoch", "workspaceId"],
  },
  {
    eventType: "reviewer.consultation.requested",
    description: "Worker requested reviewer clarification or consultation.",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "supervisor.decision.requested",
    description: "Semantic supervisor evaluation required for a supervised mission.",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "approval.attention_required",
    description: "Human policy approval is pending; notification only (never grants approval).",
    payloadFields: ["eventId", "invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
] as const;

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
  return {
    id: row.id,
    principalId: row.principalId,
    connectorIdentity: row.connectorIdentity,
    enrollmentId: row.enrollmentId,
    enrollmentGeneration: row.enrollmentGeneration ?? 1,
    eventType: row.eventType as ReviewerEventType,
    filter: parseFilter(row.filterJson),
    callbackUrl: row.callbackUrl,
    signingSecretRef: row.signingSecretRef,
    ...(row.verifiedAt ? { verifiedAt: row.verifiedAt } : {}),
    expiresAt: row.expiresAt,
    status: row.status,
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
    if ((st.mode & 0o077) !== 0) {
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
    ttlSeconds?: number;
    now?: Date;
  }): Promise<{ ok: true; subscription: ReviewerEventSubscription; signingSecret: string } | { ok: false; error: string }> {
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
    const id = `evsub_${randomUUID()}`;
    const signingSecretRef = `evsec_${id}`;
    const signingSecret = this.secrets.issue(signingSecretRef);

    this.db.db.insert(reviewerEventSubscriptions).values({
      id,
      principalId: input.principalId.trim(),
      connectorIdentity: input.connectorIdentity.trim(),
      enrollmentId: authzAfter.enrollment.id,
      enrollmentGeneration: authzAfter.enrollment.generation,
      eventType: input.eventType,
      filterJson: JSON.stringify(input.filter ?? {}),
      callbackUrl: urlCheck.url.href,
      signingSecretRef,
      verifiedAt: now.toISOString(),
      expiresAt,
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }).run();

    const row = this.db.db.select().from(reviewerEventSubscriptions)
      .where(eq(reviewerEventSubscriptions.id, id))
      .get()!;
    return { ok: true, subscription: rowToSubscription(row), signingSecret };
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

  // ---- K-WAKE-R2-010 F: Per-recipient delivery receipts ----

  getAcceptedSubscriptionIds(invocationId: string, eventId: string): Set<string> {
    const rows = this.db.sqlite.prepare(`
      select subscription_id as subscriptionId
        from reviewer_event_deliveries
       where invocation_id = ? and event_id = ? and state = 'accepted'
    `).all(invocationId, eventId) as Array<{ subscriptionId: string }>;
    return new Set(rows.map((r) => r.subscriptionId));
  }

  recordRecipientDelivery(input: {
    invocationId: string;
    subscriptionId: string;
    eventId: string;
    eventType: ReviewerEventType;
    state: "reserved" | "dispatch_boundary_crossed" | "accepted" | "failed" | "uncertain";
    httpStatus?: number;
    errorCode?: string;
    errorReason?: string;
    now?: Date;
  }): void {
    const nowIso = (input.now ?? new Date()).toISOString();
    const existing = this.db.sqlite.prepare(`
      select id, attempts from reviewer_event_deliveries
       where invocation_id = ? and subscription_id = ? and event_id = ?
       limit 1
    `).get(input.invocationId, input.subscriptionId, input.eventId) as { id?: string; attempts?: number } | undefined;

    if (existing?.id) {
      this.db.sqlite.prepare(`
        update reviewer_event_deliveries
           set state = ?,
               http_status = coalesce(?, http_status),
               error_code = ?,
               error_reason = ?,
               attempts = attempts + case when ? = 'dispatch_boundary_crossed' then 1 else 0 end,
               updated_at = ?
         where id = ?
      `).run(
        input.state,
        input.httpStatus ?? null,
        input.errorCode ?? null,
        input.errorReason ?? null,
        input.state,
        nowIso,
        existing.id,
      );
      return;
    }

    this.db.db.insert(reviewerEventDeliveries).values({
      id: `evdlv_${randomUUID()}`,
      invocationId: input.invocationId,
      subscriptionId: input.subscriptionId,
      eventId: input.eventId,
      eventType: input.eventType,
      state: input.state,
      httpStatus: input.httpStatus ?? null,
      errorCode: input.errorCode ?? null,
      errorReason: input.errorReason ?? null,
      attempts: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();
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
