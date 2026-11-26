/**
 * MCP Events JSON-RPC handler (`events/list`, `events/subscribe`,
 * `events/unsubscribe`) shared by both stateful (`mcp-http.ts`) and stateless
 * (`stateless-handler.ts`) MCP HTTP paths (K-WAKE-009).
 */
import type { Request, Response } from "express";
import type { ConnectionContext } from "../mcp/workspace-server.js";
import { ExternalReviewerEnrollmentStore } from "../reviewer-invocation/enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "../reviewer-invocation/event-subscriptions.js";
import type { ReviewerEventType } from "../reviewer-invocation/types.js";
import type { McpHttpDeps } from "./request-context.js";

export const MCP_EVENTS_METHODS = new Set([
  "events/list",
  "events/subscribe",
  "events/unsubscribe",
]);

export function isMcpEventsMethod(method: unknown): method is "events/list" | "events/subscribe" | "events/unsubscribe" {
  return typeof method === "string" && MCP_EVENTS_METHODS.has(method);
}

/**
 * Handle `events/list`, `events/subscribe`, or `events/unsubscribe`.
 * Returns `true` if the request was handled (response written), `false` otherwise.
 */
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
  if (!principalId) {
    res.status(403).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32003, message: `Forbidden: authenticated principal is required for "${method}".` },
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
  const secrets = new SubscriptionSecretStore(deps.config.stateDir);
  const allowedHosts = deps.config.webhookAllowedHosts ?? [];
  const store = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
    allowedCallbackHosts: allowedHosts,
  });

  if (method === "events/list") {
    const subscriptions = store.listForPrincipal(principalId).map((sub) => ({
      id: sub.id,
      enrollmentId: sub.enrollmentId,
      eventType: sub.eventType,
      filter: sub.filter,
      callbackUrl: sub.callbackUrl,
      status: sub.status,
      expiresAt: sub.expiresAt,
      createdAt: sub.createdAt,
      // signingSecretRef / secret material is intentionally never returned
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
    const enrollmentId = typeof params.enrollmentId === "string" ? params.enrollmentId.trim() : "";
    const eventType = typeof params.eventType === "string" ? params.eventType.trim() : "";
    const callbackUrl = typeof params.callbackUrl === "string" ? params.callbackUrl.trim() : "";
    const connectorIdentity = typeof params.connectorIdentity === "string" && params.connectorIdentity.trim()
      ? params.connectorIdentity.trim()
      : (connectionContext.connectorIdentity ?? "mcp-events");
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
        eventType: subscribed.subscription.eventType,
        enrollmentId: subscribed.subscription.enrollmentId,
        status: subscribed.subscription.status,
        expiresAt: subscribed.subscription.expiresAt,
      },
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
  const unsub = store.unsubscribe({ subscriptionId, principalId });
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
