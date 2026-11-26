/**
 * Durable MCP Events subscription authority & signed metadata-only delivery
 * (K-WAKE-009).
 *
 * Implements `events/list`, `events/subscribe`, and `events/unsubscribe` backed
 * by `reviewer_event_subscriptions`. Signing secrets are kept in a dedicated
 * mode-0600 secret store file under `<stateDir>/reviewer-event-secrets.json`
 * (never in SQLite event payloads or diagnostics).
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewerEventSubscriptions,
  type ReviewerEventSubscriptionRow,
} from "../db/schema.js";
import type { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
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
    payloadFields: ["invocationId", "handoffId", "submissionId", "routeEpoch", "reviewEpoch", "workspaceId"],
  },
  {
    eventType: "reviewer.consultation.requested",
    description: "Worker requested reviewer clarification or consultation.",
    payloadFields: ["invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "supervisor.decision.requested",
    description: "Semantic supervisor evaluation required for a supervised mission.",
    payloadFields: ["invocationId", "workSessionId", "routeEpoch", "workspaceId"],
  },
  {
    eventType: "approval.attention_required",
    description: "Human policy approval is pending; notification only (never grants approval).",
    payloadFields: ["invocationId", "workSessionId", "routeEpoch", "workspaceId"],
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

/** Protected mode-0600 signing secret store (separate from SQLite payloads). */
export class SubscriptionSecretStore {
  private readonly filePath: string;
  private readonly memoryFallback = new Map<string, string>();

  constructor(stateDir?: string) {
    this.filePath = stateDir ? join(stateDir, "reviewer-event-secrets.json") : "";
  }

  private readMap(): Record<string, string> {
    if (!this.filePath) return Object.fromEntries(this.memoryFallback.entries());
    if (!existsSync(this.filePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  }

  private writeMap(map: Record<string, string>): void {
    if (!this.filePath) {
      this.memoryFallback.clear();
      for (const [k, v] of Object.entries(map)) this.memoryFallback.set(k, v);
      return;
    }
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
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
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid callbackUrl." };
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"))) {
    return { ok: false, reason: "Callback URL must use HTTPS (or loopback HTTP for local testing)." };
  }
  if (allowedHosts.length === 0) {
    return { ok: false, reason: "Outbound event callbacks are disabled; no allowed callback hosts are configured." };
  }
  const hostAllowed = allowedHosts.includes("*") || allowedHosts.some((h) => h.toLowerCase() === parsed.hostname.toLowerCase());
  if (!hostAllowed) {
    return { ok: false, reason: `Callback host "${parsed.hostname}" is not in the configured egress allowlist.` };
  }
  return { ok: true, url: parsed };
}

export function signEventWebhookPayload(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/**
 * Build strictly metadata-only event payload (K-WAKE-009):
 * NEVER includes source files, raw diffs, credentials, settlement secrets,
 * or untrusted worker-generated instructions.
 */
export function buildMetadataOnlyEventPayload(
  eventType: ReviewerEventType,
  invocation: ReviewerInvocation,
): Record<string, unknown> {
  return {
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

export class ReviewerEventSubscriptionStore {
  constructor(
    private readonly db: DatabaseHandle,
    private readonly enrollments: ExternalReviewerEnrollmentStore,
    private readonly secrets: SubscriptionSecretStore,
    private readonly options: {
      allowedCallbackHosts?: readonly string[];
      verifyCallback?: (url: string, challenge: string) => Promise<boolean>;
    } = {},
  ) {}

  listCatalog(): readonly EventCatalogEntry[] {
    return MCP_REVIEWER_EVENT_CATALOG;
  }

  listForPrincipal(principalId: string, connectorIdentity?: string): ReviewerEventSubscription[] {
    const cond = connectorIdentity
      ? and(
          eq(reviewerEventSubscriptions.principalId, principalId),
          eq(reviewerEventSubscriptions.connectorIdentity, connectorIdentity),
        )
      : eq(reviewerEventSubscriptions.principalId, principalId);
    return this.db.db.select().from(reviewerEventSubscriptions).where(cond).all().map(rowToSubscription);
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
  }): Promise<{ ok: true; subscription: ReviewerEventSubscription } | { ok: false; error: string }> {
    if (!VALID_EVENT_TYPES.has(input.eventType)) {
      return { ok: false, error: `Unsupported eventType: ${String(input.eventType)}` };
    }
    const authz = this.enrollments.authorize({
      enrollmentId: input.enrollmentId,
      authenticatedPrincipalId: input.principalId,
      connectorIdentity: input.connectorIdentity,
      requiredCapability: "subscribe_events",
      now: input.now,
    });
    if (!authz.ok) {
      return { ok: false, error: authz.message };
    }
    const urlCheck = validateCallbackUrl(input.callbackUrl, this.options.allowedCallbackHosts ?? []);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.reason };
    }

    // Filter workspaces must be a subset of the enrollment's allowed workspaces.
    const requestedWorkspaces = input.filter?.workspaceIds ?? [];
    for (const wsId of requestedWorkspaces) {
      if (!authz.enrollment.allowedWorkspaceIds.includes(wsId)) {
        return { ok: false, error: `Filter workspaceId "${wsId}" is outside enrollment scope.` };
      }
    }

    // Callback verification challenge when verifier is configured
    let verifiedAt: string | undefined;
    if (this.options.verifyCallback) {
      const challenge = `kontrol_verify_${randomBytes(16).toString("hex")}`;
      const verified = await this.options.verifyCallback(urlCheck.url.href, challenge);
      if (!verified) {
        return { ok: false, error: "Callback verification challenge failed." };
      }
      verifiedAt = (input.now ?? new Date()).toISOString();
    }

    const now = input.now ?? new Date();
    const ttlMs = Math.max(60_000, Math.min((input.ttlSeconds ?? 86_400) * 1000, 30 * 86_400_000));
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const id = `evsub_${randomUUID()}`;
    const signingSecretRef = `evsec_${id}`;
    this.secrets.issue(signingSecretRef);

    this.db.db.insert(reviewerEventSubscriptions).values({
      id,
      principalId: input.principalId.trim(),
      connectorIdentity: input.connectorIdentity.trim(),
      enrollmentId: authz.enrollment.id,
      eventType: input.eventType,
      filterJson: JSON.stringify(input.filter ?? {}),
      callbackUrl: urlCheck.url.href,
      signingSecretRef,
      verifiedAt: verifiedAt ?? null,
      expiresAt,
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }).run();

    const row = this.db.db.select().from(reviewerEventSubscriptions)
      .where(eq(reviewerEventSubscriptions.id, id))
      .get()!;
    return { ok: true, subscription: rowToSubscription(row) };
  }

  /** Idempotent owner-scoped unsubscribe. */
  unsubscribe(input: {
    subscriptionId: string;
    principalId: string;
    connectorIdentity?: string;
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
    if (input.connectorIdentity?.trim() && row.connectorIdentity !== input.connectorIdentity.trim()) {
      return { ok: false, error: "Forbidden: subscription belongs to a different connector." };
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

  /** Find active, unexpired, enrollment-valid subscriptions matching an invocation. */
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
      if (Date.parse(sub.expiresAt) <= nowMs) {
        this.db.db.update(reviewerEventSubscriptions)
          .set({ status: "expired", updatedAt: now.toISOString() })
          .where(eq(reviewerEventSubscriptions.id, sub.id))
          .run();
        continue;
      }
      const authz = this.enrollments.authorize({
        enrollmentId: sub.enrollmentId,
        authenticatedPrincipalId: sub.principalId,
        connectorIdentity: sub.connectorIdentity,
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

  getSigningSecret(ref: string): string | undefined {
    return this.secrets.get(ref);
  }
}
