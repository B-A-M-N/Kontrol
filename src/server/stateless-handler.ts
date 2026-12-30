/**
 * Stateless (modern per-request) MCP HTTP handler: no session lifecycle, no
 * SSE stream ownership. Extracted verbatim from src/server/mcp-http.ts; the
 * legacy stateful handler keeps the session state machine. Both paths share
 * the same authorization policy and helper planes (request-context,
 * session-authority, stream-lifecycle).
 */

import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createMcpHandler, InMemoryServerEventBus, isInitializeRequest, isLegacyRequest, checkResourceAllowed } from "@modelcontextprotocol/server";
import {
  handleMcpRequestWithDeadline,
  mcpAdmissionWeight,
  McpAdmissionUnavailableError,
  mcpRequestHasExecutionDeadline,
  McpExecutionTimeoutError,
  type McpAdmission,
} from "./mcp-admission.js";
import {
  conversationId,
  logicalClientId,
  logicalClientIdentity,
  mcpSessionLabel,
  normalizeClientInstanceHeader,
  sendJsonRpcError,
  type McpPolicyWaiter,
  type McpSessionState,
} from "./mcp-session-state.js";
import { logEvent, requestPath, sessionIdPrefix } from "../logger.js";
import {
  constantTimeStringEqual,
  createMcpServer,
  requestLogFields,
  type ConnectionContext,
  mcpRequestContext,
  type Transport,
} from "../mcp/workspace-server.js";
import type { Request, Response } from "express";
import { buildServerAdvertisedCatalog, fingerprintToolCatalog, TOOL_CATALOG_ACK_METHOD } from "../mcp/tool-catalog-handshake.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import type { McpHttpDeps } from "./request-context.js";
import { maybeHandleMcpEventsRpc } from "./mcp-events-handler.js";
import { authenticatedConnection, isLoopbackAddress, presentsPtyReviewScope, ptyReviewCredential } from "./session-authority.js";
import {
  type CatalogRefreshPhase,
  modernAdvertisedCatalogMap,
  modernCatalogAcknowledgementMap,
  modernCatalogMap,
  modernClientCapabilitiesMap,
  modernConfirmedCatalogMap,
  modernEventBus,
  modernNativeSurfaceCapabilityMap,
} from "./stream-lifecycle.js";

export async function handleModernMcpHttpRequest(
  deps: McpHttpDeps,
  req: Request,
  res: Response,
  webRequest: globalThis.Request,
): Promise<void> {
  if (deps.shuttingDown()) {
    res.setHeader("Retry-After", "1");
    res.status(503).json({
      jsonrpc: "2.0",
      id: (req.body as { id?: unknown } | undefined)?.id ?? null,
      error: { code: -32000, message: "KONTROL is draining; retry after restart." },
    });
    return;
  }

  if (deps.isPeerListener?.() && !req.peerPrincipal) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  const { context: connectionContext, workerClaims, workerAuth } = authenticatedConnection(
    req,
    deps,
    res.locals.requestId as string | undefined,
  );
  if (workerAuth.kind === "rejected") {
    res.status(401).json({
      jsonrpc: "2.0",
      id: (req.body as { id?: unknown } | undefined)?.id ?? null,
      error: {
        code: -32001,
        message: `Unauthorized: worker credential rejected (${workerAuth.code}).`,
        data: { code: workerAuth.code },
      },
    });
    return;
  }
  if (connectionContext.participantAuthError === "conflicting_auth_headers") {
    res.status(403).json({
      jsonrpc: "2.0",
      id: (req.body as { id?: unknown } | undefined)?.id ?? null,
      error: { code: -32003, message: "Forbidden: conflicting authentication headers (participant credentials cannot be combined with other auth headers)." },
    });
    return;
  }
  const principalId = connectionContext.authenticatedPrincipalId;
  const peer = req.peerPrincipal;
  // Security model for modern catalog acknowledgement (compatibility receipt ONLY,
  // never an authorization grant):
  // - Per authenticated client context when a server-issued context
  //   (`trustedOwnerContextId` / `reviewerContextId`) or explicit instance header
  //   is bound.
  // - Principal-wide acknowledgement when no per-client context is bound (do not
  //   claim per-client catalog parity across distinct instances in that mode, and
  //   never partition by untrusted conversation headers).
  const clientInstance = normalizeClientInstanceHeader(req);
  const clientContextKey = connectionContext.trustedOwnerContextId
    ?? connectionContext.reviewerContextId
    ?? clientInstance;
  const catalogIdentity = principalId
    ? JSON.stringify([
        connectionContext.listenerKind,
        principalId,
        connectionContext.authenticatedRole,
        connectionContext.workSessionId,
        connectionContext.workspaceSessionId,
        clientContextKey ?? null,
        [...(connectionContext.peerCapabilities ?? [])].sort(),
      ])
    : undefined;
  const catalogMap = modernCatalogMap(deps);
  const acknowledgementMap = modernCatalogAcknowledgementMap(deps);
  const advertisedCatalogMap = modernAdvertisedCatalogMap(deps);
  const confirmedCatalogMap = modernConfirmedCatalogMap(deps);
  const clientCapabilitiesMap = modernClientCapabilitiesMap(deps);
  const nativeSurfaceCapMap = modernNativeSurfaceCapabilityMap(deps);
  // Instance-scoped identity for persisted `io.kontrol.nativeSurface`
  // capability across stateless modern MCP requests. Requires an explicit
  // per-client/context discriminator (`trustedOwnerContextId`,
  // `reviewerContextId`, or `x-kontrol-client-instance`) so two distinct
  // instances under the same authenticated principal never inherit each
  // other's negotiated native-surface capability. Never keyed on
  // `clientInfo.name` or conversation labels.
  const nativeSurfaceIdentity = principalId && clientContextKey
    ? JSON.stringify([
        connectionContext.listenerKind,
        principalId,
        connectionContext.authenticatedRole,
        clientContextKey,
      ])
    : undefined;
  const requestBody = req.body as { method?: unknown; id?: unknown; params?: { name?: unknown } } | undefined;
  const isDiscoveryOrInit =
    requestBody?.method === "initialize" || requestBody?.method === "server/discover";
  if (nativeSurfaceIdentity && (isDiscoveryOrInit || connectionContext.nativeSurfaceCapability)) {
    if (connectionContext.nativeSurfaceCapability) {
      if (!nativeSurfaceCapMap.has(nativeSurfaceIdentity) && nativeSurfaceCapMap.size >= 256) {
        const oldest = nativeSurfaceCapMap.keys().next().value as string | undefined;
        if (oldest !== undefined) nativeSurfaceCapMap.delete(oldest);
      }
      nativeSurfaceCapMap.delete(nativeSurfaceIdentity);
      nativeSurfaceCapMap.set(nativeSurfaceIdentity, connectionContext.nativeSurfaceCapability);
    } else if (isDiscoveryOrInit) {
      nativeSurfaceCapMap.delete(nativeSurfaceIdentity);
    }
  }
  const persistedNativeSurfaceCapability =
    connectionContext.nativeSurfaceCapability
    ?? (nativeSurfaceIdentity ? nativeSurfaceCapMap.get(nativeSurfaceIdentity) : undefined);
  if (catalogIdentity && connectionContext.clientCapabilities) {
    if (!clientCapabilitiesMap.has(catalogIdentity) && clientCapabilitiesMap.size >= 256) {
      const oldest = clientCapabilitiesMap.keys().next().value as string | undefined;
      if (oldest !== undefined) clientCapabilitiesMap.delete(oldest);
    }
    clientCapabilitiesMap.delete(catalogIdentity);
    clientCapabilitiesMap.set(catalogIdentity, connectionContext.clientCapabilities);
  }
  const persistedAdvertisedCatalog = catalogIdentity ? advertisedCatalogMap.get(catalogIdentity) : undefined;
  const persistedConfirmedCatalog = catalogIdentity ? confirmedCatalogMap.get(catalogIdentity) : undefined;
  const persistedClientCapabilities = connectionContext.clientCapabilities
    ?? (catalogIdentity ? clientCapabilitiesMap.get(catalogIdentity) : undefined);
  const contextForModernRequest: ConnectionContext = {
    ...connectionContext,
    ...(persistedNativeSurfaceCapability
      ? { nativeSurfaceCapability: persistedNativeSurfaceCapability }
      : {}),
    ...(persistedClientCapabilities ? { clientCapabilities: persistedClientCapabilities } : {}),
    ...(clientInstance && principalId && !connectionContext.approvalCorrelationId
      ? { approvalCorrelationId: `client-instance:${principalId}:${clientInstance}` }
      : {}),
    toolCatalogFingerprint: persistedAdvertisedCatalog?.fingerprint ?? (catalogIdentity ? catalogMap.get(catalogIdentity) : undefined),
    ...(persistedAdvertisedCatalog
      ? {
          statelessCatalogHydrated: true,
          connectionGeneration: persistedAdvertisedCatalog.connectionGeneration,
          serverAdvertisedCatalog: persistedAdvertisedCatalog,
          ...(persistedConfirmedCatalog ? { hostConfirmedCatalog: persistedConfirmedCatalog } : {}),
        }
      : {}),
  };

  const requestId = res.locals.requestId as string | undefined;
  if (await maybeHandleMcpEventsRpc({ deps, req, res, connectionContext: contextForModernRequest })) {
    return;
  }
  if (
    deps.config.mcpToolCatalogAckRequired === true
    && requestBody?.method === "tools/call"
    && (!catalogIdentity || acknowledgementMap.get(catalogIdentity) !== true)
  ) {
    res.status(200).json({
      jsonrpc: "2.0",
      id: requestBody.id ?? null,
      error: {
        code: -32012,
        message: "Kontrol requires the client to acknowledge its registered tools/list catalog before calling tools. Follow the kontrol.dev/tool-catalog-ack-v1 capability.",
      },
    });
    return;
  }
  const requestKey = peer?.principalId
    ?? workerClaims?.workSessionId
    ?? connectionContext.trustedOwnerContextId
    ?? connectionContext.authenticatedPrincipalId
    ?? req.auth?.clientId
    ?? "anonymous";
  const controller = new AbortController();
  const abortFromWeb = () => controller.abort(webRequest.signal.reason);
  webRequest.signal.addEventListener("abort", abortFromWeb, { once: true });
  if (webRequest.signal.aborted) abortFromWeb();
  let released = false;
  let handlerSettled = false;
  let responseFinished = false;
  let releaseAdmission: (() => void) | undefined;
  let closeModernHandler: (() => void) | undefined;
  const releaseWhenQuiescent = () => {
    if (!handlerSettled || !responseFinished || released) return;
    released = true;
    closeModernHandler?.();
    closeModernHandler = undefined;
    releaseAdmission?.();
    releaseAdmission = undefined;
    webRequest.signal.removeEventListener("abort", abortFromWeb);
    res.off("close", onResponseClose);
    res.off("finish", onResponseFinish);
  };
  const onResponseClose = () => {
    if (!res.writableFinished) controller.abort(new Error("HTTP response closed"));
    responseFinished = true;
    releaseWhenQuiescent();
  };
  const onResponseFinish = () => {
    responseFinished = true;
    releaseWhenQuiescent();
  };
  const release = () => {
    if (released) return;
    released = true;
    releaseAdmission?.();
    releaseAdmission = undefined;
    webRequest.signal.removeEventListener("abort", abortFromWeb);
    res.off("close", onResponseClose);
    res.off("finish", onResponseFinish);
  };
  res.once("close", onResponseClose);
  res.once("finish", onResponseFinish);

  try {
    const acquired = await deps.mcpAdmission.acquire(
      requestKey,
      deps.config.mcpInteractiveAdmissionTimeoutMs,
      1,
      controller.signal,
    );
    if (!acquired) {
      res.setHeader("Retry-After", "1");
      res.status(503).json({
        jsonrpc: "2.0",
        id: requestBody?.id ?? null,
        error: { code: -32029, message: "MCP request capacity is temporarily exhausted. Retry later." },
      });
      release();
      return;
    }
    releaseAdmission = acquired;

    const isWebUiReviewer = connectionContext.authSource === "webui_reviewer_token"
      && connectionContext.authenticatedPrincipalId === "webui-reviewer";
    const handler = createMcpHandler(
      () => deps.createServerForSession(
        contextForModernRequest,
        (_sessionId, handshake) => {
          if (isWebUiReviewer) {
            deps.onWebUiModernCatalogEvent?.({
              kind: handshake.status === "accepted" ? "handshake_accepted" : "handshake_rejected",
              provider: connectionContext.webuiProvider || "chatgpt",
              serverVersion: handshake.serverVersion,
              serverCatalogSha256: handshake.serverCatalogSha256,
              toolCount: handshake.toolCount,
              observedAt: handshake.acceptedAt,
              observedAtMs: Date.now(),
            });
          }
          if (!catalogIdentity) return;
          if (!acknowledgementMap.has(catalogIdentity) && acknowledgementMap.size >= 256) {
            const oldest = acknowledgementMap.keys().next().value as string | undefined;
            if (oldest !== undefined) acknowledgementMap.delete(oldest);
          }
          acknowledgementMap.set(catalogIdentity, handshake.status === "accepted");
          if (handshake.hostConfirmedCatalog) {
            if (!confirmedCatalogMap.has(catalogIdentity) && confirmedCatalogMap.size >= 256) {
              const oldest = confirmedCatalogMap.keys().next().value as string | undefined;
              if (oldest !== undefined) confirmedCatalogMap.delete(oldest);
            }
            confirmedCatalogMap.delete(catalogIdentity);
            confirmedCatalogMap.set(catalogIdentity, handshake.hostConfirmedCatalog);
          } else {
            confirmedCatalogMap.delete(catalogIdentity);
          }
          logEvent(deps.config.logging, handshake.status === "accepted" ? "info" : "warn", "mcp_modern_tool_catalog_handshake", {
            requestId,
            status: handshake.status,
            serverCatalogSha256: handshake.serverCatalogSha256,
            hostCatalogSha256: handshake.hostCatalogSha256,
            toolCount: handshake.toolCount,
            reason: handshake.reason,
          });
        },
        (_sessionId, discovery) => {
          let discoveryPersisted = false;
          let readinessRejectionReason: string | undefined;
          if (isWebUiReviewer && discovery.webuiAutomation && discovery.requiredProtocolToolsPresent) {
            deps.onWebUiModernCatalogEvent?.({
              kind: "discovered_current",
              provider: connectionContext.webuiProvider || "chatgpt",
              settlementMode: "reviewer_only",
              authenticatedPrincipalId: connectionContext.authenticatedPrincipalId,
              connectorIdentity: connectionContext.connectorIdentity,
              serverVersion: discovery.serverVersion,
              serverCatalogSha256: discovery.serverCatalogSha256,
              toolCount: discovery.toolCount,
              requiredProtocolToolsPresent: discovery.requiredProtocolToolsPresent,
              supportedProtocols: discovery.supportedProtocols,
              observedAt: discovery.observedAt,
              observedAtMs: Date.now(),
            });
            discoveryPersisted = true;
          } else if (
            discovery.requiredProtocolToolsPresent
            && (connectionContext.authenticatedRole === "client" || connectionContext.authSource === "tunnel_reviewer")
            && Boolean(connectionContext.authenticatedPrincipalId?.trim())
            && connectionContext.authenticatedPrincipalId?.trim() !== "webui-reviewer"
          ) {
            const clientProvider = connectionContext.webuiProvider?.trim().toLowerCase() || "*";
            deps.onWebUiModernCatalogEvent?.({
              kind: "discovered_current",
              provider: clientProvider,
              settlementMode: "delivery_scoped_client",
              authenticatedPrincipalId: connectionContext.authenticatedPrincipalId,
              connectorIdentity: connectionContext.connectorIdentity,
              serverVersion: discovery.serverVersion,
              serverCatalogSha256: discovery.serverCatalogSha256,
              toolCount: discovery.toolCount,
              requiredProtocolToolsPresent: discovery.requiredProtocolToolsPresent,
              supportedProtocols: discovery.supportedProtocols,
              observedAt: discovery.observedAt,
              observedAtMs: Date.now(),
            });
            discoveryPersisted = true;
          } else if (!discovery.requiredProtocolToolsPresent) {
            readinessRejectionReason = "missing_required_protocol_tools_or_fields";
          } else if (connectionContext.authenticatedRole === "client" && !connectionContext.authenticatedPrincipalId?.trim()) {
            readinessRejectionReason = connectionContext.authSource === "anonymous"
              ? "unauthenticated_client_session"
              : "missing_authenticated_principal";
          } else if (connectionContext.authenticatedRole === "reviewer") {
            readinessRejectionReason = "reviewer_session_not_webui_automation";
          } else {
            readinessRejectionReason = `ineligible_role:${connectionContext.authenticatedRole ?? "unknown"}`;
          }
          deps.onCatalogDiscoveryDiagnostic?.({
            observedAt: discovery.observedAt,
            authenticationSource: connectionContext.authSource ?? "anonymous",
            authenticatedRole: connectionContext.authenticatedRole ?? "client",
            ...(connectionContext.authenticatedPrincipalId ? { authenticatedPrincipalId: connectionContext.authenticatedPrincipalId } : {}),
            ...(connectionContext.connectorIdentity ? { connectorIdentity: connectionContext.connectorIdentity } : {}),
            ...(connectionContext.webuiProvider ? { webuiProvider: connectionContext.webuiProvider } : {}),
            catalogSha256: discovery.serverCatalogSha256,
            toolCount: discovery.toolCount,
            supportedProtocols: discovery.supportedProtocols ?? [],
            requiredProtocolToolsPresent: discovery.requiredProtocolToolsPresent,
            discoveryPersisted,
            ...(readinessRejectionReason ? { readinessRejectionReason } : {}),
          });
        },
        undefined,
        deps.onApprovalAttentionTargetIdentity,
      ),
      { legacy: "reject", bus: modernEventBus(deps) },
    );
    closeModernHandler = () => { void handler.close(); };
    const rpcId = typeof requestBody?.id === "string" || typeof requestBody?.id === "number"
      ? String(requestBody.id)
      : undefined;
    const scopedRequest = new Request(webRequest, { signal: controller.signal });
    const executionDeadline = mcpRequestHasExecutionDeadline(
      typeof requestBody?.method === "string" ? requestBody.method : undefined,
      typeof requestBody?.params?.name === "string" ? requestBody.params.name : undefined,
    );
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const fetchPromise = mcpRequestContext.run({
      signal: controller.signal,
      mcpRequestId: rpcId ?? requestId,
      conversationId: connectionContext.conversationId,
      conversationLabel: connectionContext.conversationLabel,
      principalId: connectionContext.authenticatedPrincipalId,
      trustedOwnerContextId: connectionContext.trustedOwnerContextId,
      approvalCorrelationId: connectionContext.reviewerContextId,
    }, () => handler.fetch(scopedRequest));
    void fetchPromise.then(
      () => {
        handlerSettled = true;
        releaseWhenQuiescent();
      },
      () => {
        handlerSettled = true;
        releaseWhenQuiescent();
      },
    );
    let response: globalThis.Response;
    if (executionDeadline) {
      const timedOut = Symbol("mcp_execution_timeout");
      const outcome = await Promise.race([
        fetchPromise,
        new Promise<typeof timedOut>((resolve) => {
          deadlineTimer = setTimeout(() => {
            controller.abort(new McpExecutionTimeoutError(deps.config.mcpExecutionTimeoutMs));
            resolve(timedOut);
          }, deps.config.mcpExecutionTimeoutMs);
          deadlineTimer.unref?.();
        }),
      ]);
      if (outcome === timedOut) {
        res.status(504).json({
          jsonrpc: "2.0",
          id: requestBody?.id ?? null,
          error: { code: -32001, message: "MCP request execution exceeded its deadline." },
        });
        responseFinished = true;
        releaseWhenQuiescent();
        return;
      }
      response = outcome;
    } else {
      response = await fetchPromise;
    }
    if (deadlineTimer) clearTimeout(deadlineTimer);

    if (catalogIdentity && requestBody?.method === "tools/list" && response.ok) {
      try {
        const payload = await response.clone().json() as { result?: unknown };
        const serverVersion = readMcpToolSurface().version;
        const previousAdvertised = advertisedCatalogMap.get(catalogIdentity);
        const fingerprint = fingerprintToolCatalog(payload.result);
        const generation = previousAdvertised
          && fingerprint
          && previousAdvertised.fingerprint.sha256 === fingerprint.sha256
          && previousAdvertised.serverVersion === serverVersion
          ? previousAdvertised.connectionGeneration
          : randomUUID();
        const advertised = buildServerAdvertisedCatalog({
          serverVersion,
          connectionGeneration: generation,
          descriptor: payload.result,
        });
        if (fingerprint && advertised) {
          // Keep only a bounded set of authenticated client/profile receipts.
          if (!catalogMap.has(catalogIdentity) && catalogMap.size >= 256) {
            const oldest = catalogMap.keys().next().value as string | undefined;
            if (oldest !== undefined) catalogMap.delete(oldest);
          }
          catalogMap.delete(catalogIdentity);
          catalogMap.set(catalogIdentity, fingerprint);
          if (!advertisedCatalogMap.has(catalogIdentity) && advertisedCatalogMap.size >= 256) {
            const oldest = advertisedCatalogMap.keys().next().value as string | undefined;
            if (oldest !== undefined) advertisedCatalogMap.delete(oldest);
          }
          advertisedCatalogMap.delete(catalogIdentity);
          advertisedCatalogMap.set(catalogIdentity, advertised);
          if (!previousAdvertised
            || previousAdvertised.fingerprint.sha256 !== fingerprint.sha256
            || previousAdvertised.serverVersion !== serverVersion) {
            acknowledgementMap.set(catalogIdentity, false);
            confirmedCatalogMap.delete(catalogIdentity);
          }
        }
      } catch {
        // The catalog is cached only when the exact JSON response can be
        // fingerprinted. An absent receipt makes strict acknowledgement fail closed.
      }
    }

    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    if (!response.body) {
      res.end();
      return;
    }
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>).pipe(res);
  } catch (error) {
    handlerSettled = true;
    if (!res.headersSent) responseFinished = true;
    releaseWhenQuiescent();
    if (res.headersSent || res.destroyed) {
      res.destroy(error instanceof Error ? error : undefined);
      return;
    }
    logEvent(deps.config.logging, "error", "mcp_modern_request_failed", {
      requestId,
      reason: error instanceof Error ? error.message : String(error),
      method: typeof requestBody?.method === "string" ? requestBody.method : undefined,
    });
    res.status(500).json({
      jsonrpc: "2.0",
      id: requestBody?.id ?? null,
      error: { code: -32603, message: "Internal MCP request error" },
    });
  }
}
