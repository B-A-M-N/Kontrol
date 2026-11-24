/**
 * Authoritative provider- and return-path-scoped WebUI MCP tool-surface
 * assurance state machine.
 *
 * Extracted from `src/server.ts` so the server composition root wires this
 * authority rather than owning provider-scoped catalog state transitions.
 *
 * Separates distinct facts honestly per `(provider, settlementMode, returnPathIdentity)`:
 *  1. `returnPathAuthenticated`: authenticated connector/principal observed for the exact return path
 *  2. `catalogDiscovered` / `catalogCompatible`: exact return path fetched a current compatible `tools/list`
 *  3. `explicitCatalogAccepted`: optional Kontrol catalog-ack extension accepted
 *  4. `protocolRoundTripQualified`: real current-build `webui_round_trip` receipt bound to the exact provider + settlementMode + return-path subject
 */
import { readMcpServerVersion } from "../mcp/tool-logging.js";
import type { McpSessionState } from "../server/mcp-session-state.js";
import {
  createDurableWebUiCatalogStore,
  type DurableWebUiCatalogStore,
  type WebUiCatalogSettlementMode,
} from "../qualification/webui-catalog-store.js";
import {
  resolveReviewReturnPathIdentity,
  type ReviewReturnPathIdentity,
} from "./return-path-identity.js";
import type { ReviewRoutePurpose } from "../review-handoff/route-store.js";

export type { ReviewReturnPathIdentity } from "./return-path-identity.js";
export type WebUiToolSurfaceAssurance = "qualified" | "discovered_current" | "incompatible" | "unknown";

export interface WebUiToolSurfaceStatus {
  provider: string;
  settlementMode: WebUiCatalogSettlementMode;
  returnPathIdentity: ReviewReturnPathIdentity;
  assurance: WebUiToolSurfaceAssurance;
  explicitCatalogAccepted: boolean;
  discoveredCurrent: boolean;
  qualifiedByReceipt: boolean;
  catalogDiscovered: boolean;
  catalogCompatible: boolean;
  returnPathAuthenticated: boolean;
  protocolRoundTripQualified: boolean;
  discoverySource: "live_session" | "durable_record" | "none";
}

export interface WebUiModernCatalogEvent {
  kind: "discovered_current" | "handshake_accepted" | "handshake_rejected";
  provider?: string;
  settlementMode?: WebUiCatalogSettlementMode;
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
  serverVersion: string;
  serverCatalogSha256?: string;
  toolCount?: number;
  requiredProtocolToolsPresent?: boolean;
  observedAt: string;
  observedAtMs: number;
}

interface ModernWebUiCatalogRecord {
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
  discovered?: {
    status: "discovered_current";
    serverVersion: string;
    serverCatalogSha256: string;
    toolCount: number;
    requiredProtocolToolsPresent: boolean;
    authenticatedPrincipalId?: string;
    connectorIdentity?: string;
    observedAt: string;
    observedAtMs: number;
  };
  handshakeStatus?: "accepted" | "rejected";
  handshakeVersion?: string;
  handshakeObservedAtMs?: number;
  handshakePrincipalId?: string;
  handshakeConnectorIdentity?: string;
}

export interface WebUiToolSurfaceAuthorityDeps {
  stateDir: string;
  effectiveBuildId?: string;
  webuiBrowserProfileId?: string;
  getMcpSessions: () => Iterable<McpSessionState>;
  hasCurrentWebUiRoundTripReceipt: (
    currentVersion: string,
    provider: string,
    options?: {
      settlementMode?: WebUiCatalogSettlementMode;
      authenticatedPrincipalId?: string;
      connectorIdentity?: string;
    },
  ) => boolean;
  resolveWorkSessionProvider: (workSessionId: string) => string | undefined;
  resolveWorkSessionSettlementMode?: (workSessionId: string) => WebUiCatalogSettlementMode | undefined;
  onSurfaceAvailable?: (provider: string) => void;
  discoveryMaxAgeMs?: number;
}

export interface WebUiToolSurfaceInspectOptions {
  settlementMode?: WebUiCatalogSettlementMode;
  purpose?: ReviewRoutePurpose;
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
}

export interface WebUiToolSurfaceAuthority {
  readonly durableStore: DurableWebUiCatalogStore;
  normalizeProvider(provider?: string): string;
  recordModernCatalogEvent(event: WebUiModernCatalogEvent): void;
  inspectStatus(provider?: string, options?: WebUiToolSurfaceInspectOptions): WebUiToolSurfaceStatus;
  checkAssurance(protocol?: string, workSessionId?: string): WebUiToolSurfaceAssurance;
}

export function normalizeWebUiProvider(provider?: string): string {
  return provider?.trim().toLowerCase() || "chatgpt";
}

function normalizeSettlementMode(mode?: WebUiCatalogSettlementMode): WebUiCatalogSettlementMode {
  return mode === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only";
}

function recordKey(provider: string, settlementMode: WebUiCatalogSettlementMode): string {
  return `${normalizeWebUiProvider(provider)}:${normalizeSettlementMode(settlementMode)}`;
}

export function createWebUiToolSurfaceAuthority(
  deps: WebUiToolSurfaceAuthorityDeps,
): WebUiToolSurfaceAuthority {
  const discoveryMaxAgeMs = deps.discoveryMaxAgeMs ?? 15 * 60_000;
  const durableStore = createDurableWebUiCatalogStore(deps.stateDir);
  let authoritativeCatalog: { version: string; sha256: string; toolCount: number } | undefined;
  const recentModernCatalogByScope = new Map<string, ModernWebUiCatalogRecord>();

  const getOrCreateRecord = (provider?: string, settlementMode?: WebUiCatalogSettlementMode): ModernWebUiCatalogRecord => {
    const key = recordKey(provider ?? "chatgpt", settlementMode ?? "reviewer_only");
    let record = recentModernCatalogByScope.get(key);
    if (!record) {
      record = {};
      recentModernCatalogByScope.set(key, record);
    }
    return record;
  };

  const recordCatalogReference = (version: string, sha256: string, toolCount: number): void => {
    if (!authoritativeCatalog || authoritativeCatalog.version !== version) {
      authoritativeCatalog = { version, sha256, toolCount };
    }
  };

  const makeStatus = (
    provider: string,
    settlementMode: WebUiCatalogSettlementMode,
    returnPathIdentity: ReviewReturnPathIdentity,
    fields: {
      assurance: WebUiToolSurfaceAssurance;
      explicitCatalogAccepted: boolean;
      discoveredCurrent: boolean;
      qualifiedByReceipt: boolean;
      returnPathAuthenticated: boolean;
      discoverySource: "live_session" | "durable_record" | "none";
    },
  ): WebUiToolSurfaceStatus => {
    const catalogDiscovered = fields.discoveredCurrent || fields.explicitCatalogAccepted;
    return {
      provider,
      settlementMode,
      returnPathIdentity,
      assurance: fields.assurance,
      explicitCatalogAccepted: fields.explicitCatalogAccepted,
      discoveredCurrent: fields.discoveredCurrent,
      qualifiedByReceipt: fields.qualifiedByReceipt,
      catalogDiscovered,
      catalogCompatible: fields.assurance !== "incompatible" && catalogDiscovered,
      returnPathAuthenticated: fields.returnPathAuthenticated,
      protocolRoundTripQualified: fields.qualifiedByReceipt,
      discoverySource: fields.discoverySource,
    };
  };

  const inspectStatus = (
    provider = "chatgpt",
    options?: WebUiToolSurfaceInspectOptions,
  ): WebUiToolSurfaceStatus => {
    const normProvider = normalizeWebUiProvider(provider);
    const settlementMode = normalizeSettlementMode(options?.settlementMode);
    const expectedPrincipal = options?.authenticatedPrincipalId?.trim() || undefined;
    const expectedConnector = options?.connectorIdentity?.trim() || undefined;
    const now = Date.now();
    const currentVersion = readMcpServerVersion();
    const expectedSha = authoritativeCatalog?.version === currentVersion
      ? authoritativeCatalog.sha256
      : undefined;

    const matchingSessions = [...deps.getMcpSessions()].filter((s) => {
      if (s.closed) return false;
      if (settlementMode === "delivery_scoped_client") {
        // An unattributed authenticated client MUST NEVER qualify a provider.
        const sessionProvider = s.webuiProvider?.trim().toLowerCase();
        if (
          s.authenticatedRole !== "client"
          || !s.authenticatedPrincipalId?.trim()
          || !sessionProvider
          || sessionProvider !== normProvider
        ) {
          return false;
        }
        if (expectedPrincipal && s.authenticatedPrincipalId !== expectedPrincipal) return false;
        if (expectedConnector && s.connectorIdentity !== expectedConnector) return false;
        return true;
      }
      if (
        s.authSource !== "webui_reviewer_token"
        || s.authenticatedPrincipalId !== "webui-reviewer"
        || normalizeWebUiProvider(s.webuiProvider) !== normProvider
      ) {
        return false;
      }
      if (expectedConnector && s.connectorIdentity && s.connectorIdentity !== expectedConnector) return false;
      return true;
    });
    const currentSessions = matchingSessions.filter((s) => !s.toolSurfaceVersion || s.toolSurfaceVersion === currentVersion);
    const handshakes = currentSessions
      .map((s) => s.toolCatalogHandshake)
      .filter((h): h is NonNullable<typeof h> => Boolean(h));

    const recentModern = recentModernCatalogByScope.get(recordKey(normProvider, settlementMode)) ?? {};
    const modernMatchesIdentity = (principalId?: string, connectorId?: string): boolean => {
      if (settlementMode === "delivery_scoped_client") {
        if (!principalId?.trim() || principalId === "webui-reviewer") return false;
      }
      if (expectedPrincipal && principalId !== expectedPrincipal) return false;
      if (expectedConnector && connectorId !== expectedConnector) return false;
      return true;
    };

    const modernHandshakeFresh = Boolean(
      recentModern.handshakeStatus
      && recentModern.handshakeVersion === currentVersion
      && recentModern.handshakeObservedAtMs !== undefined
      && (now - recentModern.handshakeObservedAtMs) <= discoveryMaxAgeMs
      && modernMatchesIdentity(recentModern.handshakePrincipalId, recentModern.handshakeConnectorIdentity),
    );

    const durableMatch = durableStore.getMatching({
      provider: normProvider,
      settlementMode,
      buildId: deps.effectiveBuildId,
      toolSurfaceVersion: currentVersion,
      expectedCatalogSha256: expectedSha,
      ...(settlementMode === "reviewer_only"
        ? { authenticatedPrincipalId: "webui-reviewer" }
        : expectedPrincipal
          ? { authenticatedPrincipalId: expectedPrincipal }
          : {}),
      ...(expectedConnector ? { connectorIdentity: expectedConnector } : {}),
      browserProfileId: deps.webuiBrowserProfileId,
      nowMs: now,
    });

    const modernDiscovery = recentModern.discovered
      && (now - recentModern.discovered.observedAtMs) <= discoveryMaxAgeMs
      && modernMatchesIdentity(
        recentModern.discovered.authenticatedPrincipalId,
        recentModern.discovered.connectorIdentity,
      )
      ? recentModern.discovered
      : undefined;

    const observedPrincipal =
      expectedPrincipal
      ?? currentSessions[0]?.authenticatedPrincipalId
      ?? modernDiscovery?.authenticatedPrincipalId
      ?? durableMatch?.authenticatedPrincipalId;
    const observedConnector =
      expectedConnector
      ?? currentSessions[0]?.connectorIdentity
      ?? modernDiscovery?.connectorIdentity
      ?? durableMatch?.connectorIdentity;

    const returnPathIdentity = resolveReviewReturnPathIdentity({
      provider: normProvider,
      settlementMode,
      purpose: options?.purpose,
      authenticatedPrincipalId: observedPrincipal,
      connectorIdentity: observedConnector,
    });

    // Separate authentication fact from catalog discovery fact:
    // an authenticated session can exist before tools/list is discovered.
    const returnPathAuthenticated =
      matchingSessions.length > 0
      || Boolean(modernDiscovery)
      || Boolean(modernHandshakeFresh)
      || Boolean(durableMatch);

    const receiptOptions = {
      settlementMode,
      authenticatedPrincipalId: returnPathIdentity.authenticatedPrincipalId || undefined,
      connectorIdentity: returnPathIdentity.connectorIdentity || undefined,
    };

    // 1. Explicit catalog-ack mismatch ALWAYS remains incompatible for this scope.
    if (
      handshakes.some((h) => h.status === "rejected")
      || (modernHandshakeFresh && recentModern.handshakeStatus === "rejected")
    ) {
      return makeStatus(normProvider, settlementMode, returnPathIdentity, {
        assurance: "incompatible",
        explicitCatalogAccepted: false,
        discoveredCurrent: false,
        qualifiedByReceipt: false,
        returnPathAuthenticated,
        discoverySource: "none",
      });
    }

    // 2. Check for explicit catalog fingerprint or required-tool mismatch on discovered sessions.
    const statefulDiscoveries = currentSessions
      .filter((s) => Boolean(s.toolCatalogDiscovery))
      .map((s) => ({
        discovery: s.toolCatalogDiscovery!,
        recentAtMs: Math.max(s.toolCatalogDiscovery!.observedAtMs, s.lastTransportActivityAt),
      }))
      .filter((entry) => (now - entry.recentAtMs) <= discoveryMaxAgeMs);

    const allRecentDiscoveries = [
      ...statefulDiscoveries.map((e) => e.discovery),
      ...(modernDiscovery ? [modernDiscovery] : []),
    ];

    if (
      allRecentDiscoveries.some(
        (d) =>
          d.serverVersion !== currentVersion
          || !d.requiredProtocolToolsPresent
          || (expectedSha !== undefined && d.serverCatalogSha256 !== expectedSha),
      )
    ) {
      return makeStatus(normProvider, settlementMode, returnPathIdentity, {
        assurance: "incompatible",
        explicitCatalogAccepted: false,
        discoveredCurrent: false,
        qualifiedByReceipt: false,
        returnPathAuthenticated,
        discoverySource: "none",
      });
    }

    // 3. Optional higher-assurance Kontrol catalog-ack extension accepted -> qualified for this scope.
    if (
      handshakes.some((h) => h.status === "accepted")
      || (modernHandshakeFresh && recentModern.handshakeStatus === "accepted")
    ) {
      return makeStatus(normProvider, settlementMode, returnPathIdentity, {
        assurance: "qualified",
        explicitCatalogAccepted: true,
        discoveredCurrent: true,
        qualifiedByReceipt: false,
        returnPathAuthenticated: true,
        discoverySource: "live_session",
      });
    }

    // 4. Standards-compatible catalog discovery in live memory (never requiring optional custom ack).
    const hasCurrentDiscovery = allRecentDiscoveries.some(
      (d) =>
        d.status === "discovered_current"
        && d.serverVersion === currentVersion
        && d.requiredProtocolToolsPresent
        && (expectedSha === undefined || d.serverCatalogSha256 === expectedSha),
    );
    if (hasCurrentDiscovery) {
      const receiptQualified = deps.hasCurrentWebUiRoundTripReceipt(currentVersion, normProvider, receiptOptions);
      return makeStatus(normProvider, settlementMode, returnPathIdentity, {
        assurance: receiptQualified ? "qualified" : "discovered_current",
        explicitCatalogAccepted: false,
        discoveredCurrent: true,
        qualifiedByReceipt: receiptQualified,
        returnPathAuthenticated: true,
        discoverySource: "live_session",
      });
    }

    // 5. Durable restart-safe catalog discovery (exact buildId + toolSurfaceVersion + provider + settlementMode + return-path identity).
    if (durableMatch) {
      const receiptQualified = deps.hasCurrentWebUiRoundTripReceipt(currentVersion, normProvider, receiptOptions);
      return makeStatus(normProvider, settlementMode, returnPathIdentity, {
        assurance: receiptQualified ? "qualified" : "discovered_current",
        explicitCatalogAccepted: false,
        discoveredCurrent: true,
        qualifiedByReceipt: receiptQualified,
        returnPathAuthenticated: true,
        discoverySource: "durable_record",
      });
    }

    return makeStatus(normProvider, settlementMode, returnPathIdentity, {
      assurance: "unknown",
      explicitCatalogAccepted: false,
      discoveredCurrent: false,
      qualifiedByReceipt: false,
      returnPathAuthenticated,
      discoverySource: "none",
    });
  };

  return {
    durableStore,
    normalizeProvider: normalizeWebUiProvider,
    recordModernCatalogEvent(event) {
      const settlementMode = normalizeSettlementMode(event.settlementMode);
      // Delivery-scoped client discovery REQUIRES explicit positive provider
      // attribution and an authenticated non-reviewer client principal.
      if (settlementMode === "delivery_scoped_client") {
        if (
          !event.provider?.trim()
          || !event.authenticatedPrincipalId?.trim()
          || event.authenticatedPrincipalId.trim() === "webui-reviewer"
        ) {
          return;
        }
      }
      const normProvider = normalizeWebUiProvider(event.provider);
      const principalId = event.authenticatedPrincipalId?.trim() || "webui-reviewer";
      const connectorIdentity = event.connectorIdentity?.trim()
        || (settlementMode === "reviewer_only"
          ? `webui-reviewer:${normProvider}`
          : `${principalId}@${normProvider}`);
      const providerRecord = getOrCreateRecord(normProvider, settlementMode);
      providerRecord.authenticatedPrincipalId = principalId;
      providerRecord.connectorIdentity = connectorIdentity;
      if (event.kind === "discovered_current" && event.serverCatalogSha256 && event.toolCount !== undefined) {
        if (event.requiredProtocolToolsPresent && settlementMode === "reviewer_only") {
          recordCatalogReference(event.serverVersion, event.serverCatalogSha256, event.toolCount);
        }
        providerRecord.discovered = {
          status: "discovered_current",
          serverVersion: event.serverVersion,
          serverCatalogSha256: event.serverCatalogSha256,
          toolCount: event.toolCount,
          requiredProtocolToolsPresent: Boolean(event.requiredProtocolToolsPresent),
          authenticatedPrincipalId: principalId,
          connectorIdentity,
          observedAt: event.observedAt,
          observedAtMs: event.observedAtMs,
        };
        if (event.requiredProtocolToolsPresent) {
          if (deps.effectiveBuildId) {
            durableStore.record({
              provider: normProvider,
              settlementMode,
              buildId: deps.effectiveBuildId,
              toolSurfaceVersion: event.serverVersion,
              serverCatalogSha256: event.serverCatalogSha256,
              toolCount: event.toolCount,
              requiredProtocolToolsPresent: true,
              authenticatedPrincipalId: principalId,
              connectorIdentity,
              ...(deps.webuiBrowserProfileId ? { browserProfileId: deps.webuiBrowserProfileId } : {}),
              observedAt: event.observedAt,
              observedAtMs: event.observedAtMs,
            });
          }
          deps.onSurfaceAvailable?.(normProvider);
        }
      } else if (event.kind === "handshake_accepted" || event.kind === "handshake_rejected") {
        providerRecord.handshakeStatus = event.kind === "handshake_accepted" ? "accepted" : "rejected";
        providerRecord.handshakeVersion = event.serverVersion;
        providerRecord.handshakeObservedAtMs = event.observedAtMs;
        providerRecord.handshakePrincipalId = principalId;
        providerRecord.handshakeConnectorIdentity = connectorIdentity;
        if (event.kind === "handshake_accepted") {
          deps.onSurfaceAvailable?.(normProvider);
        }
      }
    },
    inspectStatus,
    checkAssurance(_protocol, workSessionId) {
      const provider = workSessionId
        ? normalizeWebUiProvider(deps.resolveWorkSessionProvider(workSessionId))
        : "chatgpt";
      const settlementMode = workSessionId
        ? normalizeSettlementMode(deps.resolveWorkSessionSettlementMode?.(workSessionId))
        : "reviewer_only";
      return inspectStatus(provider, { settlementMode }).assurance;
    },
  };
}
