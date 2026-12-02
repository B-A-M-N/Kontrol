/**
 * Hardened MCP Events JSON-RPC handler (`events/list`, `events/subscribe`,
 * `events/unsubscribe`) shared by stateful and stateless MCP HTTP paths
 * (K-WAKE-009, K-WAKE-R2-010).
 *
 * Security invariants:
 * - Connector identity is derived EXCLUSIVELY from server-authenticated
 *   `connectionContext.connectorIdentity` — never caller parameters.
 * - `events/list` and `events/unsubscribe` are scoped to the authenticated
 *   principal + connector installation (+ bound enrollment when present).
 * - Callback verification is mandatory on `events/subscribe` (redirect-free).
 */
import type { Request, Response } from "express";
import type { ConnectionContext } from "../mcp/workspace-server.js";
import { ExternalReviewerEnrollmentStore } from "../reviewer-invocation/enrollment-store.js";
import {
  getImplementedExternalEventCatalog,
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "../reviewer-invocation/event-subscriptions.js";
import { isIsolatedQualificationLoopbackAllowed } from "../reviewer-invocation/outbound-http-policy.js";
import { reconcileEventRecipient, type RecipientRecoveryAction } from "../reviewer-invocation/recovery.js";
import type { ReviewerEventType } from "../reviewer-invocation/types.js";
import type { McpHttpDeps } from "./request-context.js";

export const MCP_EVENTS_METHOD_LIST = [
  "events/list",
  "events/subscribe",
  "events/unsubscribe",
  "events/reconcile_recipient",
] as const;

export type McpEventsMethod = (typeof MCP_EVENTS_METHOD_LIST)[number];

export const MCP_EVENTS_METHODS = new Set<string>(MCP_EVENTS_METHOD_LIST);

export function isMcpEventsMethod(method: unknown): method is McpEventsMethod {
  return typeof method === "string" && MCP_EVENTS_METHODS.has(method);
}

/**
 * O27-003: Single authoritative `io.kontrol.events` initialize capability
 * advertisement derived from the implemented external event catalog and actual
 * supported RPC protocol methods.
 */
export function getMcpEventsCapabilityAdvertisement(connectionContext?: ConnectionContext): {
  version: 1;
  methods: McpEventsMethod[];
  eventTypes: ReviewerEventType[];
  authorized: boolean;
} {
  const authorized = Boolean(
    connectionContext?.authenticatedRole === "reviewer"
    && connectionContext.authenticatedPrincipalId?.trim()
    && connectionContext.connectorIdentity?.trim()
    && connectionContext.externalEnrollmentId?.trim(),
  );
  return {
    version: 1,
    methods: [...MCP_EVENTS_METHOD_LIST],
    eventTypes: getImplementedExternalEventCatalog().map((entry) => entry.eventType),
    authorized,
  };
}

export async function maybeHandleMcpEventsRpc(input: {
  deps: McpHttpDeps;
  req: Request;
  res: Response;
  connectionContext: ConnectionContext;
}): Promise<boolean> {
  const body = input.req.body as {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  } | undefined;
  const method = body?.method;
  if (!isMcpEventsMethod(method)) return false;

  const id = body?.id ?? null;
  const { connectionContext, deps, res } = input;
  if (connectionContext.authenticatedRole !== "reviewer") {
    res.status(403).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32003, message: `Forbidden: "${method}" requires authenticated reviewer authority.` },
    });
    return true;
  }
  const principalId = connectionContext.authenticatedPrincipalId?.trim() ?? "";
  const connectorIdentity = connectionContext.connectorIdentity?.trim() ?? "";
  const serverEnrollmentId = connectionContext.externalEnrollmentId?.trim() ?? "";
  if (!principalId || !connectorIdentity || !serverEnrollmentId) {
    res.status(403).json({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32003,
        message: `Forbidden: server-authenticated external reviewer enrollment, principal, and connector identity are required for "${method}".`,
      },
    });
    return true;
  }
  const db = deps.db;
  if (!db) {
    res.status(503).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: "Database unavailable for MCP Events." },
    });
    return true;
  }

  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const authEnrollment = enrollments.get(serverEnrollmentId);
  if (
    !authEnrollment
    || authEnrollment.status !== "active"
    || authEnrollment.reviewerPrincipalId !== principalId
    || authEnrollment.connectorIdentity !== connectorIdentity
    || authEnrollment.transport !== "mcp_events"
    || !authEnrollment.capabilities.includes("subscribe_events")
    || (authEnrollment.expiresAt && Date.now() >= Date.parse(authEnrollment.expiresAt))
  ) {
    res.status(403).json({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32003,
        message: `Forbidden: authenticated enrollment "${serverEnrollmentId}" is not active or not authorized for MCP Events.`,
      },
    });
    return true;
  }
  const secrets = new SubscriptionSecretStore(deps.config.stateDir);
  const allowedHosts = deps.config.webhookAllowedHosts ?? [];
  const store = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
    allowedCallbackHosts: allowedHosts,
    // Production strictly requires HTTPS. Isolated qualification must declare
    // KONTROL_QUALIFICATION_PROFILE + KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP=1
    // AND explicitly allowlist the loopback destination in webhookAllowedHosts.
    allowLoopbackHttp: isIsolatedQualificationLoopbackAllowed(allowedHosts),
  });

  if (method === "events/list") {
    const subscriptions = store
      .listForPrincipal(principalId, connectorIdentity, connectionContext.externalEnrollmentId)
      .map((sub) => ({
        id: sub.id,
        enrollmentId: sub.enrollmentId,
        ...(sub.logicalKey ? { logicalKey: sub.logicalKey } : {}),
        eventType: sub.eventType,
        filter: sub.filter,
        callbackUrl: sub.callbackUrl,
        verifiedAt: sub.verifiedAt,
        status: sub.status,
        health: sub.health,
        expiresAt: sub.expiresAt,
        createdAt: sub.createdAt,
      }));
    res.status(200).json({
      jsonrpc: "2.0",
      id,
      result: {
        events: store.listCatalog(),
        subscriptions,
      },
    });
    return true;
  }

  const params = (body?.params && typeof body.params === "object" ? body.params : {}) as Record<string, unknown>;

  if (method === "events/subscribe") {
    // K-WAKE-R4-007: Require server-authenticated enrollment identity; never fall back to request params!
    const serverEnrollmentId = connectionContext.externalEnrollmentId?.trim();
    const requestedEnrollmentId = typeof params.enrollmentId === "string" ? params.enrollmentId.trim() : "";
    if (!serverEnrollmentId) {
      res.status(403).json({
        jsonrpc: "2.0",
        id,
        error: { code: -32003, message: "Forbidden: events/subscribe requires a server-authenticated external reviewer enrollment." },
      });
      return true;
    }
    if (requestedEnrollmentId && serverEnrollmentId !== requestedEnrollmentId) {
      res.status(403).json({
        jsonrpc: "2.0",
        id,
        error: { code: -32003, message: "Forbidden: requested enrollmentId does not match authenticated enrollment." },
      });
      return true;
    }
    const enrollmentId = serverEnrollmentId;
    const eventType = typeof params.eventType === "string" ? params.eventType.trim() : "";
    const callbackUrl = typeof params.callbackUrl === "string" ? params.callbackUrl.trim() : "";
    const logicalKey = typeof params.logicalKey === "string" ? params.logicalKey.trim() : undefined;
    const replaceSubscriptionId = typeof params.replaceSubscriptionId === "string" ? params.replaceSubscriptionId.trim() : undefined;
    const expectedRevision = typeof params.expectedRevision === "number" ? params.expectedRevision : undefined;
    const ttlSeconds = typeof params.ttlSeconds === "number" ? params.ttlSeconds : undefined;
    const filter = params.filter && typeof params.filter === "object"
      ? params.filter as { workspaceIds?: string[]; routeIds?: string[] }
      : undefined;

    if (!enrollmentId || !eventType || !callbackUrl) {
      res.status(400).json({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "events/subscribe requires enrollmentId, eventType, and callbackUrl." },
      });
      return true;
    }

    const subscribed = await store.subscribe({
      principalId,
      connectorIdentity,
      enrollmentId,
      eventType: eventType as ReviewerEventType,
      callbackUrl,
      filter,
      logicalKey,
      replaceSubscriptionId,
      expectedRevision,
      ttlSeconds,
    });
    if (!subscribed.ok) {
      res.status(403).json({
        jsonrpc: "2.0",
        id,
        error: { code: -32003, message: subscribed.error },
      });
      return true;
    }
    res.status(200).json({
      jsonrpc: "2.0",
      id,
      result: {
        subscriptionId: subscribed.subscription.id,
        ...(subscribed.subscription.logicalKey ? { logicalKey: subscribed.subscription.logicalKey } : {}),
        ...(subscribed.renewed ? { renewed: true } : {}),
        eventType: subscribed.subscription.eventType,
        enrollmentId: subscribed.subscription.enrollmentId,
        status: subscribed.subscription.status,
        health: subscribed.subscription.health,
        verifiedAt: subscribed.subscription.verifiedAt,
        expiresAt: subscribed.subscription.expiresAt,
        // One-time negotiated signing secret for the receiving host to verify HMAC-SHA256 signatures.
        signingSecret: subscribed.signingSecret,
        signatureAlgorithm: "hmac-sha256",
        signatureInputFormat: "{timestamp}.{eventId}.{rawBody}",
      },
    });
    return true;
  }

  if (method === "events/reconcile_recipient") {
    const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId.trim() : "";
    const invocationId = typeof params.invocationId === "string" ? params.invocationId.trim() : undefined;
    const eventId = typeof params.eventId === "string" ? params.eventId.trim() : undefined;
    const deliveryId = typeof params.deliveryId === "string" ? params.deliveryId.trim() : undefined;
    const expectedRevision = typeof params.expectedRevision === "number" ? params.expectedRevision : undefined;
    const expectedSubscriptionRevision = typeof params.expectedSubscriptionRevision === "number"
      ? params.expectedSubscriptionRevision
      : undefined;
    const action = typeof params.action === "string" ? params.action.trim() as RecipientRecoveryAction : undefined;
    const receiverObservedAt = typeof params.receiverObservedAt === "string" ? params.receiverObservedAt.trim() : undefined;
    const note = typeof params.note === "string" ? params.note.trim() : undefined;
    if (!subscriptionId || !action || !["confirm_delivery", "confirm_not_delivered", "retire_subscription"].includes(action)) {
      res.status(400).json({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32602,
          message: "events/reconcile_recipient requires subscriptionId and action ('confirm_delivery' | 'confirm_not_delivered' | 'retire_subscription').",
        },
      });
      return true;
    }
    const reconciled = reconcileEventRecipient({
      db,
      stateDir: deps.config.stateDir,
      outbox: deps.dispatchOutbox,
      eventStore: deps.eventStore,
      invocationId,
      subscriptionId,
      eventId,
      deliveryId,
      expectedRevision,
      expectedSubscriptionRevision,
      actorPrincipalId: principalId,
      actorKind: "reviewer_installation",
      connectorIdentity,
      enrollmentId: serverEnrollmentId,
      action,
      receiverObservedAt,
      note,
    });
    if (!reconciled.ok) {
      const isConflict =
        reconciled.code === "delivery_state_conflict"
        || reconciled.code === "subscription_state_conflict"
        || reconciled.code === "delivery_id_mismatch";
      const isBadRequest =
        reconciled.code === "delivery_identity_required"
        || reconciled.code === "expected_revision_required"
        || reconciled.code === "subscription_revision_required";
      res.status(isConflict ? 409 : isBadRequest ? 400 : 403).json({
        jsonrpc: "2.0",
        id,
        error: {
          code: isBadRequest ? -32602 : -32003,
          message: reconciled.message,
          data: {
            code: reconciled.code,
            ...(reconciled.currentProjection ? { currentProjection: reconciled.currentProjection } : {}),
          },
        },
      });
      return true;
    }
    res.status(200).json({
      jsonrpc: "2.0",
      id,
      result: reconciled,
    });
    return true;
  }

  // events/unsubscribe
  const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId.trim() : "";
  if (!subscriptionId) {
    res.status(400).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: "events/unsubscribe requires subscriptionId." },
    });
    return true;
  }
  const unsub = store.unsubscribe({
    subscriptionId,
    principalId,
    connectorIdentity,
    enrollmentId: connectionContext.externalEnrollmentId,
  });
  if (!unsub.ok) {
    res.status(403).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32003, message: unsub.error },
    });
    return true;
  }
  res.status(200).json({
    jsonrpc: "2.0",
    id,
    result: {
      subscriptionId,
      unsubscribed: unsub.unsubscribed,
      ...(unsub.alreadyRevoked ? { alreadyRevoked: true } : {}),
    },
  });
  return true;
}
