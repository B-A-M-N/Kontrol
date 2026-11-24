/**
 * Authoritative provider-scoped WebUI MCP tool-surface assurance state machine.
 *
 * Extracted from `src/server.ts` so the server composition root wires this
 * authority rather than owning provider-scoped catalog state transitions.
 *
 * Separates three distinct facts honestly per WebUI provider (`chatgpt`, `gemini`, ...):
 *  1. Live/durable authenticated `webui_reviewer_token` `tools/list` discovery (`discovered_current`)
 *  2. Explicit optional Kontrol catalog-ack extension (`qualified` + `explicitCatalogAccepted: true`)
 *  3. Real provider-bound `webui_round_trip` qualification receipt (`qualified` + `qualifiedByReceipt: true`)
 */
import { readMcpServerVersion } from "../mcp/tool-logging.js";
import type { McpSessionState } from "../server/mcp-session-state.js";
import {
  createDurableWebUiCatalogStore,
  type DurableWebUiCatalogStore,
  type WebUiCatalogSettlementMode,
} from "../qualification/webui-catalog-store.js";

export type WebUiToolSurfaceAssurance = "qualified" | "discovered_current" | "incompatible" | "unknown";

export interface WebUiToolSurfaceStatus {
  provider: string;
  settlementMode: WebUiCatalogSettlementMode;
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
  serverVersion: string;
  serverCatalogSha256?: string;
  toolCount?: number;
  requiredProtocolToolsPresent?: boolean;
  observedAt: string;
  observedAtMs: number;
}

interface ModernWebUiCatalogRecord {
  discovered?: {
    status: "discovered_current";
    serverVersion: string;
    serverCatalogSha256: string;
    toolCount: number;
    requiredProtocolToolsPresent: boolean;
    observedAt: string;
    observedAtMs: number;
  };
  handshakeStatus?: "accepted" | "rejected";
  handshakeVersion?: string;
  handshakeObservedAtMs?: number;
}

export interface WebUiToolSurfaceAuthorityDeps {
  stateDir: string;
  effectiveBuildId?: string;
  webuiBrowserProfileId?: string;
  getMcpSessions: () => Iterable<McpSessionState>;
  hasCurrentWebUiRoundTripReceipt: (currentVersion: string, provider: string) => boolean;
  resolveWorkSessionProvider: (workSessionId: string) => string | undefined;
  resolveWorkSessionSettlementMode?: (workSessionId: string) => WebUiCatalogSettlementMode | undefined;
  onSurfaceAvailable?: (provider: string) => void;
  discoveryMaxAgeMs?: number;
}

export interface WebUiToolSurfaceAuthority {
  readonly durableStore: DurableWebUiCatalogStore;
  normalizeProvider(provider?: string): string;
  recordModernCatalogEvent(event: WebUiModernCatalogEvent): void;
  inspectStatus(provider?: string, options?: { settlementMode?: WebUiCatalogSettlementMode }): WebUiToolSurfaceStatus;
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
    fields: {
      assurance: WebUiToolSurfaceAssurance;
      explicitCatalogAccepted: boolean;
      discoveredCurrent: boolean;
      qualifiedByReceipt: boolean;
      discoverySource: "live_session" | "durable_record" | "none";
    },
  ): WebUiToolSurfaceStatus => {
    const catalogDiscovered = fields.discoveredCurrent || fields.explicitCatalogAccepted;
    return {
      provider,
      settlementMode,
      ...fields,
      catalogDiscovered,
      catalogCompatible: fields.assurance !== "incompatible" && catalogDiscovered,
      returnPathAuthenticated: catalogDiscovered,
      protocolRoundTripQualified: fields.qualifiedByReceipt,
    };
  };

  const inspectStatus = (
    provider = "chatgpt",
    options?: { settlementMode?: WebUiCatalogSettlementMode },
  ): WebUiToolSurfaceStatus => {
    const normProvider = normalizeWebUiProvider(provider);
    const settlementMode = normalizeSettlementMode(options?.settlementMode);
    const now = Date.now();
    const currentVersion = readMcpServerVersion();
    const expectedSha = authoritativeCatalog?.version === currentVersion
      ? authoritativeCatalog.sha256
      : undefined;

    const matchingSessions = [...deps.getMcpSessions()].filter((s) => {
      if (s.closed) return false;
      if (settlementMode === "delivery_scoped_client") {
        return s.authenticatedRole === "client"
          && Boolean(s.authenticatedPrincipalId?.trim())
          && (!s.webuiProvider || normalizeWebUiProvider(s.webuiProvider) === normProvider);
      }
      return s.authSource === "webui_reviewer_token"
        && s.authenticatedPrincipalId === "webui-reviewer"
        && normalizeWebUiProvider(s.webuiProvider) === normProvider;
    });
    const currentSessions = matchingSessions.filter((s) => !s.toolSurfaceVersion || s.toolSurfaceVersion === currentVersion);
    const handshakes = currentSessions
      .map((s) => s.toolCatalogHandshake)
      .filter((h): h is NonNullable<typeof h> => Boolean(h));

    const recentModern = recentModernCatalogByScope.get(recordKey(normProvider, settlementMode)) ?? {};
    const modernHandshakeFresh = Boolean(
      recentModern.handshakeStatus
      && recentModern.handshakeVersion === currentVersion
      && recentModern.handshakeObservedAtMs !== undefined
      && (now - recentModern.handshakeObservedAtMs) <= discoveryMaxAgeMs,
    );

    // 1. Explicit catalog-ack mismatch ALWAYS remains incompatible for this scope.
    if (
      handshakes.some((h) => h.status === "rejected")
      || (modernHandshakeFresh && recentModern.handshakeStatus === "rejected")
    ) {
      return makeStatus(normProvider, settlementMode, {
        assurance: "incompatible",
        explicitCatalogAccepted: false,
        discoveredCurrent: false,
        qualifiedByReceipt: false,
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

    const modernDiscovery = recentModern.discovered
      && (now - recentModern.discovered.observedAtMs) <= discoveryMaxAgeMs
      ? recentModern.discovered
      : undefined;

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
      return makeStatus(normProvider, settlementMode, {
        assurance: "incompatible",
        explicitCatalogAccepted: false,
        discoveredCurrent: false,
        qualifiedByReceipt: false,
        discoverySource: "none",
      });
    }

    // 3. Optional higher-assurance Kontrol catalog-ack extension accepted -> qualified for this scope.
    if (
      handshakes.some((h) => h.status === "accepted")
      || (modernHandshakeFresh && recentModern.handshakeStatus === "accepted")
    ) {
      return makeStatus(normProvider, settlementMode, {
        assurance: "qualified",
        explicitCatalogAccepted: true,
        discoveredCurrent: true,
        qualifiedByReceipt: false,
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
      const receiptQualified = deps.hasCurrentWebUiRoundTripReceipt(currentVersion, normProvider);
      return makeStatus(normProvider, settlementMode, {
        assurance: receiptQualified ? "qualified" : "discovered_current",
        explicitCatalogAccepted: false,
        discoveredCurrent: true,
        qualifiedByReceipt: receiptQualified,
        discoverySource: "live_session",
      });
    }

    // 5. Durable restart-safe catalog discovery (exact buildId + toolSurfaceVersion + provider + settlementMode match).
    const durableMatch = durableStore.getMatching({
      provider: normProvider,
      settlementMode,
      buildId: deps.effectiveBuildId,
      toolSurfaceVersion: currentVersion,
      expectedCatalogSha256: expectedSha,
      ...(settlementMode === "reviewer_only" ? { authenticatedPrincipalId: "webui-reviewer" } : {}),
      browserProfileId: deps.webuiBrowserProfileId,
      nowMs: now,
    });
    if (durableMatch) {
      const receiptQualified = deps.hasCurrentWebUiRoundTripReceipt(currentVersion, normProvider);
      return makeStatus(normProvider, settlementMode, {
        assurance: receiptQualified ? "qualified" : "discovered_current",
        explicitCatalogAccepted: false,
        discoveredCurrent: true,
        qualifiedByReceipt: receiptQualified,
        discoverySource: "durable_record",
      });
    }

    return makeStatus(normProvider, settlementMode, {
      assurance: "unknown",
      explicitCatalogAccepted: false,
      discoveredCurrent: false,
      qualifiedByReceipt: false,
      discoverySource: "none",
    });
  };

  return {
    durableStore,
    normalizeProvider: normalizeWebUiProvider,
    recordModernCatalogEvent(event) {
      const normProvider = normalizeWebUiProvider(event.provider);
      const settlementMode = normalizeSettlementMode(event.settlementMode);
      const providerRecord = getOrCreateRecord(normProvider, settlementMode);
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
              authenticatedPrincipalId: event.authenticatedPrincipalId?.trim() || "webui-reviewer",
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
