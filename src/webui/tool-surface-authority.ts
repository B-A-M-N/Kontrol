/**
 * Authoritative provider-, connector-, principal-, and protocol-scoped WebUI
 * MCP tool-surface assurance state machine.
 *
 * Partitioned per canonical `CatalogSubject` `(provider, settlementMode,
 * connectorIdentity, authenticatedPrincipalId)` so two connectors operating
 * the same provider and settlement mode NEVER overwrite or contaminate each
 * other's catalog discoveries or handshake results.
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

export interface CatalogSubject {
  provider: string;
  settlementMode: WebUiCatalogSettlementMode;
  connectorIdentity: string;
  authenticatedPrincipalId: string;
  toolSurfaceVersion: string;
  buildId: string;
}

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
  supportedProtocols?: string[];
  observedAt: string;
  observedAtMs: number;
}

interface ModernWebUiCatalogRecord {
  provider: string;
  settlementMode: WebUiCatalogSettlementMode;
  authenticatedPrincipalId: string;
  connectorIdentity: string;
  discovered?: {
    status: "discovered_current";
    serverVersion: string;
    serverCatalogSha256: string;
    toolCount: number;
    requiredProtocolToolsPresent: boolean;
    supportedProtocols?: string[];
    authenticatedPrincipalId: string;
    connectorIdentity: string;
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
  hasCurrentWebUiRoundTripReceipt: (
    currentVersion: string,
    provider: string,
    options?: {
      settlementMode?: WebUiCatalogSettlementMode;
      authenticatedPrincipalId?: string;
      connectorIdentity?: string;
    },
  ) => boolean;
  /** Canonical route return-path resolver used by production dispatch. */
  resolveWorkSessionReturnPath?: (workSessionId: string) => ReviewReturnPathIdentity | undefined;
  /** Legacy fallback callbacks retained only for narrow unit tests. */
  resolveWorkSessionProvider?: (workSessionId: string) => string | undefined;
  resolveWorkSessionSettlementMode?: (workSessionId: string) => WebUiCatalogSettlementMode | undefined;
  onSurfaceAvailable?: (provider: string) => void;
  discoveryMaxAgeMs?: number;
}

export interface WebUiToolSurfaceInspectOptions {
  settlementMode?: WebUiCatalogSettlementMode;
  purpose?: ReviewRoutePurpose;
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
  requiredProtocolSet?: readonly string[];
}

export interface CatalogDiscoveryDiagnostic {
  observedAt: string;
  sessionIdPrefix?: string;
  authenticationSource: string;
  authenticatedRole: string;
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
  webuiProvider?: string;
  catalogSha256: string;
  toolCount: number;
  supportedProtocols: string[];
  requiredProtocolToolsPresent: boolean;
  discoveryPersisted: boolean;
  readinessRejectionReason?: string;
}

export interface WebUiToolSurfaceAuthority {
  readonly durableStore: DurableWebUiCatalogStore;
  normalizeProvider(provider?: string): string;
  recordModernCatalogEvent(event: WebUiModernCatalogEvent): void;
  recordDiscoveryDiagnostic(entry: CatalogDiscoveryDiagnostic): void;
  listDiscoveryDiagnostics(): CatalogDiscoveryDiagnostic[];
  inspectStatus(provider?: string, options?: WebUiToolSurfaceInspectOptions): WebUiToolSurfaceStatus;
  checkAssurance(protocol?: string, workSessionId?: string): WebUiToolSurfaceAssurance;
}

export function normalizeWebUiProvider(provider?: string): string {
  const trimmed = provider?.trim().toLowerCase();
  if (trimmed === "*" || trimmed === "any" || trimmed === "provider_neutral") return "*";
  return trimmed || "chatgpt";
}

function normalizeSettlementMode(mode?: WebUiCatalogSettlementMode): WebUiCatalogSettlementMode {
  return mode === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only";
}

function subjectKey(
  provider: string,
  settlementMode: WebUiCatalogSettlementMode,
  authenticatedPrincipalId: string,
  connectorIdentity: string,
): string {
  return `${normalizeWebUiProvider(provider)}\u0000${normalizeSettlementMode(settlementMode)}\u0000${authenticatedPrincipalId}\u0000${connectorIdentity}`;
}

function supportsAllRequiredProtocols(
  supportedProtocols: readonly string[] | undefined,
  requiredProtocolSet: readonly string[] | undefined,
): boolean {
  if (!requiredProtocolSet || requiredProtocolSet.length === 0) return true;
  if (!supportedProtocols) return true;
  const set = new Set(supportedProtocols);
  return requiredProtocolSet.every((proto) => set.has(proto));
}

export function createWebUiToolSurfaceAuthority(
  deps: WebUiToolSurfaceAuthorityDeps,
): WebUiToolSurfaceAuthority {
  const discoveryMaxAgeMs = deps.discoveryMaxAgeMs ?? 15 * 60_000;
  const durableStore = createDurableWebUiCatalogStore(deps.stateDir);
  let authoritativeCatalog: { version: string; sha256: string; toolCount: number } | undefined;
  const recentModernCatalogBySubject = new Map<string, ModernWebUiCatalogRecord>();
  const recentDiscoveryDiagnostics: CatalogDiscoveryDiagnostic[] = [];
  const MAX_DISCOVERY_DIAGNOSTICS = 32;

  const getOrCreateSubjectRecord = (
    provider: string,
    settlementMode: WebUiCatalogSettlementMode,
    authenticatedPrincipalId: string,
    connectorIdentity: string,
  ): ModernWebUiCatalogRecord => {
    const key = subjectKey(provider, settlementMode, authenticatedPrincipalId, connectorIdentity);
    let record = recentModernCatalogBySubject.get(key);
    if (!record) {
      record = {
        provider: normalizeWebUiProvider(provider),
        settlementMode: normalizeSettlementMode(settlementMode),
        authenticatedPrincipalId,
        connectorIdentity,
      };
      recentModernCatalogBySubject.set(key, record);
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
    const requiredProtocolSet = options?.requiredProtocolSet;
    const now = Date.now();
    const currentVersion = readMcpServerVersion();
    const expectedSha = authoritativeCatalog?.version === currentVersion
      ? authoritativeCatalog.sha256
      : undefined;

    const hasPinnedReturnPath = Boolean(expectedPrincipal || expectedConnector);
    const matchingSessions = [...deps.getMcpSessions()].filter((s) => {
      if (s.closed) return false;
      if (settlementMode === "delivery_scoped_client") {
        const sessionProvider = s.webuiProvider?.trim().toLowerCase();
        const providerMatches = sessionProvider
          ? sessionProvider === normProvider
          : hasPinnedReturnPath;
        if (
          s.authenticatedRole !== "client"
          || !s.authenticatedPrincipalId?.trim()
          || !providerMatches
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

    const matchingModernRecords = [...recentModernCatalogBySubject.values()].filter((rec) => {
      const providerMatches = rec.provider === normProvider
        || (settlementMode === "delivery_scoped_client" && rec.provider === "*" && hasPinnedReturnPath);
      if (!providerMatches || rec.settlementMode !== settlementMode) return false;
      if (settlementMode === "delivery_scoped_client") {
        if (!rec.authenticatedPrincipalId?.trim() || rec.authenticatedPrincipalId === "webui-reviewer") return false;
      } else if (rec.authenticatedPrincipalId !== (expectedPrincipal ?? "webui-reviewer")) {
        return false;
      }
      if (expectedPrincipal && rec.authenticatedPrincipalId !== expectedPrincipal) return false;
      if (expectedConnector && rec.connectorIdentity !== expectedConnector) return false;
      return true;
    });

    // Fail closed when multiple distinct delivery_scoped_client connectors exist
    // for this provider and no exact expected principal/connector was constrained.
    if (settlementMode === "delivery_scoped_client" && !expectedPrincipal && !expectedConnector) {
      const distinctSubjects = new Set<string>();
      for (const s of matchingSessions) {
        distinctSubjects.add(`${s.authenticatedPrincipalId ?? ""}|${s.connectorIdentity ?? s.authenticatedPrincipalId ?? ""}`);
      }
      for (const rec of matchingModernRecords) {
        const freshDisc = rec.discovered && (now - rec.discovered.observedAtMs) <= discoveryMaxAgeMs;
        const freshHs = rec.handshakeStatus && rec.handshakeObservedAtMs !== undefined && (now - rec.handshakeObservedAtMs) <= discoveryMaxAgeMs;
        if (freshDisc || freshHs) {
          distinctSubjects.add(`${rec.authenticatedPrincipalId}|${rec.connectorIdentity}`);
        }
      }
      if (distinctSubjects.size > 1) {
        const ambiguousIdentity = resolveReviewReturnPathIdentity({
          provider: normProvider,
          settlementMode,
          purpose: options?.purpose,
        });
        return makeStatus(normProvider, settlementMode, ambiguousIdentity, {
          assurance: "unknown",
          explicitCatalogAccepted: false,
          discoveredCurrent: false,
          qualifiedByReceipt: false,
          returnPathAuthenticated: false,
          discoverySource: "none",
        });
      }
    }

    const currentSessions = matchingSessions.filter((s) => !s.toolSurfaceVersion || s.toolSurfaceVersion === currentVersion);
    const handshakes = currentSessions
      .map((s) => s.toolCatalogHandshake)
      .filter((h): h is NonNullable<typeof h> => Boolean(h));

    const freshModernHandshakes = matchingModernRecords.filter(
      (rec) =>
        rec.handshakeStatus
        && rec.handshakeVersion === currentVersion
        && rec.handshakeObservedAtMs !== undefined
        && (now - rec.handshakeObservedAtMs) <= discoveryMaxAgeMs,
    );

    const freshModernDiscoveries = matchingModernRecords
      .map((rec) => rec.discovered)
      .filter((d): d is NonNullable<ModernWebUiCatalogRecord["discovered"]> => Boolean(d && (now - d.observedAtMs) <= discoveryMaxAgeMs));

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

    const observedPrincipal =
      expectedPrincipal
      ?? currentSessions[0]?.authenticatedPrincipalId
      ?? freshModernDiscoveries[0]?.authenticatedPrincipalId
      ?? freshModernHandshakes[0]?.authenticatedPrincipalId
      ?? durableMatch?.authenticatedPrincipalId;
    const observedConnector =
      expectedConnector
      ?? currentSessions[0]?.connectorIdentity
      ?? freshModernDiscoveries[0]?.connectorIdentity
      ?? freshModernHandshakes[0]?.connectorIdentity
      ?? durableMatch?.connectorIdentity;

    const returnPathIdentity = resolveReviewReturnPathIdentity({
      provider: normProvider,
      settlementMode,
      purpose: options?.purpose,
      authenticatedPrincipalId: observedPrincipal,
      connectorIdentity: observedConnector,
    });
    if (requiredProtocolSet && requiredProtocolSet.length > 0) {
      returnPathIdentity.requiredProtocolSet = [...requiredProtocolSet];
    }

    const returnPathAuthenticated =
      matchingSessions.length > 0
      || freshModernDiscoveries.length > 0
      || freshModernHandshakes.length > 0
      || Boolean(durableMatch);

    const receiptOptions = {
      settlementMode,
      authenticatedPrincipalId: returnPathIdentity.authenticatedPrincipalId || undefined,
      connectorIdentity: returnPathIdentity.connectorIdentity || undefined,
    };

    // 1. Explicit catalog-ack mismatch ALWAYS remains incompatible for this exact subject.
    if (
      handshakes.some((h) => h.status === "rejected")
      || freshModernHandshakes.some((rec) => rec.handshakeStatus === "rejected")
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

    // 2. Check for version, fingerprint, required-tool, OR protocol-set mismatch.
    const statefulDiscoveries = currentSessions
      .filter((s) => Boolean(s.toolCatalogDiscovery))
      .map((s) => ({
        discovery: s.toolCatalogDiscovery!,
        recentAtMs: Math.max(s.toolCatalogDiscovery!.observedAtMs, s.lastTransportActivityAt),
      }))
      .filter((entry) => (now - entry.recentAtMs) <= discoveryMaxAgeMs);

    const allRecentDiscoveries = [
      ...statefulDiscoveries.map((e) => e.discovery),
      ...freshModernDiscoveries,
    ];

    if (
      allRecentDiscoveries.some(
        (d) =>
          d.serverVersion !== currentVersion
          || !d.requiredProtocolToolsPresent
          || !supportsAllRequiredProtocols(d.supportedProtocols, requiredProtocolSet)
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

    // 3. Optional higher-assurance Kontrol catalog-ack extension accepted -> qualified for this subject.
    if (
      handshakes.some((h) => h.status === "accepted")
      || freshModernHandshakes.some((rec) => rec.handshakeStatus === "accepted")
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

    // 4. Standards-compatible catalog discovery in live memory.
    const hasCurrentDiscovery = allRecentDiscoveries.some(
      (d) =>
        d.status === "discovered_current"
        && d.serverVersion === currentVersion
        && d.requiredProtocolToolsPresent
        && supportsAllRequiredProtocols(d.supportedProtocols, requiredProtocolSet)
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

    // 5. Durable restart-safe catalog discovery (also checks protocol compatibility!).
    if (durableMatch) {
      if (!supportsAllRequiredProtocols(durableMatch.supportedProtocols, requiredProtocolSet)) {
        return makeStatus(normProvider, settlementMode, returnPathIdentity, {
          assurance: "incompatible",
          explicitCatalogAccepted: false,
          discoveredCurrent: false,
          qualifiedByReceipt: false,
          returnPathAuthenticated: true,
          discoverySource: "none",
        });
      }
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
      if (settlementMode === "delivery_scoped_client") {
        if (
          !event.authenticatedPrincipalId?.trim()
          || event.authenticatedPrincipalId.trim() === "webui-reviewer"
        ) {
          return;
        }
      }
      const normProvider = settlementMode === "delivery_scoped_client"
        ? (event.provider?.trim() ? normalizeWebUiProvider(event.provider) : "*")
        : normalizeWebUiProvider(event.provider);
      const principalId = event.authenticatedPrincipalId?.trim() || "webui-reviewer";
      const connectorIdentity = event.connectorIdentity?.trim()
        || (settlementMode === "reviewer_only"
          ? `webui-reviewer:${normProvider}`
          : principalId);
      const subjectRecord = getOrCreateSubjectRecord(normProvider, settlementMode, principalId, connectorIdentity);
      if (event.kind === "discovered_current" && event.serverCatalogSha256 && event.toolCount !== undefined) {
        if (event.requiredProtocolToolsPresent && settlementMode === "reviewer_only") {
          recordCatalogReference(event.serverVersion, event.serverCatalogSha256, event.toolCount);
        }
        subjectRecord.discovered = {
          status: "discovered_current",
          serverVersion: event.serverVersion,
          serverCatalogSha256: event.serverCatalogSha256,
          toolCount: event.toolCount,
          requiredProtocolToolsPresent: Boolean(event.requiredProtocolToolsPresent),
          ...(event.supportedProtocols ? { supportedProtocols: [...event.supportedProtocols] } : {}),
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
              ...(event.supportedProtocols ? { supportedProtocols: [...event.supportedProtocols] } : {}),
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
        subjectRecord.handshakeStatus = event.kind === "handshake_accepted" ? "accepted" : "rejected";
        subjectRecord.handshakeVersion = event.serverVersion;
        subjectRecord.handshakeObservedAtMs = event.observedAtMs;
        if (event.kind === "handshake_accepted") {
          deps.onSurfaceAvailable?.(normProvider);
        }
      }
    },
    recordDiscoveryDiagnostic(entry) {
      recentDiscoveryDiagnostics.push({
        observedAt: entry.observedAt,
        ...(entry.sessionIdPrefix ? { sessionIdPrefix: entry.sessionIdPrefix } : {}),
        authenticationSource: entry.authenticationSource,
        authenticatedRole: entry.authenticatedRole,
        ...(entry.authenticatedPrincipalId ? { authenticatedPrincipalId: entry.authenticatedPrincipalId } : {}),
        ...(entry.connectorIdentity ? { connectorIdentity: entry.connectorIdentity } : {}),
        ...(entry.webuiProvider ? { webuiProvider: entry.webuiProvider } : {}),
        catalogSha256: entry.catalogSha256,
        toolCount: entry.toolCount,
        supportedProtocols: [...entry.supportedProtocols],
        requiredProtocolToolsPresent: Boolean(entry.requiredProtocolToolsPresent),
        discoveryPersisted: Boolean(entry.discoveryPersisted),
        ...(entry.readinessRejectionReason ? { readinessRejectionReason: entry.readinessRejectionReason } : {}),
      });
      if (recentDiscoveryDiagnostics.length > MAX_DISCOVERY_DIAGNOSTICS) {
        recentDiscoveryDiagnostics.splice(0, recentDiscoveryDiagnostics.length - MAX_DISCOVERY_DIAGNOSTICS);
      }
    },
    listDiscoveryDiagnostics() {
      return [...recentDiscoveryDiagnostics];
    },
    inspectStatus,
    checkAssurance(protocol, workSessionId) {
      if (workSessionId && deps.resolveWorkSessionReturnPath) {
        const expected = deps.resolveWorkSessionReturnPath(workSessionId);
        if (!expected) return "unknown";
        return inspectStatus(expected.provider, {
          settlementMode: expected.settlementMode,
          ...(expected.authenticatedPrincipalId ? { authenticatedPrincipalId: expected.authenticatedPrincipalId } : {}),
          ...(expected.connectorIdentity ? { connectorIdentity: expected.connectorIdentity } : {}),
          requiredProtocolSet: protocol ? [protocol] : expected.requiredProtocolSet,
        }).assurance;
      }
      const provider = workSessionId
        ? normalizeWebUiProvider(deps.resolveWorkSessionProvider?.(workSessionId))
        : "chatgpt";
      const settlementMode = workSessionId
        ? normalizeSettlementMode(deps.resolveWorkSessionSettlementMode?.(workSessionId))
        : "reviewer_only";
      return inspectStatus(provider, {
        settlementMode,
        ...(protocol ? { requiredProtocolSet: [protocol] } : {}),
      }).assurance;
    },
  };
}
