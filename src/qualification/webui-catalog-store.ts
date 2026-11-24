/**
 * Durable WebUI MCP tool-catalog discovery store.
 *
 * Persists authenticated `tools/list` observations in one atomic mode-0600 file
 * per canonical catalog subject `(provider, settlementMode, connectorIdentity,
 * authenticatedPrincipalId)` under `<stateDir>/webui-catalog-discoveries/` so
 * concurrent connectors (even on the same provider & settlement mode) can never
 * race or overwrite each other.
 *
 * Truthfulness invariants:
 * - Distinct from tunnel process liveness (tunnel up alone writes nothing here).
 * - Distinct from `webui_round_trip` qualification (this only records
 *   `discovered_current`, NEVER `qualified` or `toolCatalogAccepted`).
 * - Bound to exact `(provider, settlementMode, connectorIdentity,
 *   authenticatedPrincipalId, buildId, toolSurfaceVersion, serverCatalogSha256,
 *   browserProfileId, supportedProtocols)`.
 * - Stored outside SQLite so schema compatibility is never broken.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type WebUiCatalogSettlementMode = "reviewer_only" | "delivery_scoped_client";

export interface DurableWebUiCatalogDiscovery {
  provider: string;
  settlementMode?: WebUiCatalogSettlementMode;
  buildId: string;
  toolSurfaceVersion: string;
  serverCatalogSha256: string;
  toolCount: number;
  requiredProtocolToolsPresent: boolean;
  supportedProtocols?: string[];
  authenticatedPrincipalId: string;
  connectorIdentity?: string;
  browserProfileId?: string;
  observedAt: string;
  observedAtMs: number;
}

interface DurableWebUiProviderFile {
  version: 2;
  entry: DurableWebUiCatalogDiscovery;
}

const DEFAULT_DURABLE_DISCOVERY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface DurableWebUiCatalogStore {
  readonly filePath: string;
  providerFilePath(
    provider: string,
    settlementMode?: WebUiCatalogSettlementMode,
    subject?: { authenticatedPrincipalId?: string; connectorIdentity?: string },
  ): string;
  record(entry: DurableWebUiCatalogDiscovery): void;
  getMatching(input: {
    provider: string;
    settlementMode?: WebUiCatalogSettlementMode;
    buildId?: string;
    toolSurfaceVersion: string;
    expectedCatalogSha256?: string;
    authenticatedPrincipalId?: string;
    connectorIdentity?: string;
    browserProfileId?: string;
    requiredProtocols?: readonly string[];
    maxAgeMs?: number;
    nowMs?: number;
  }): DurableWebUiCatalogDiscovery | undefined;
  readAll(): Record<string, DurableWebUiCatalogDiscovery>;
}

function normalizeProvider(provider?: string): string {
  const trimmed = provider?.trim().toLowerCase();
  if (trimmed === "*" || trimmed === "any" || trimmed === "provider_neutral") return "*";
  return trimmed || "chatgpt";
}

function normalizeSettlementMode(mode?: WebUiCatalogSettlementMode): WebUiCatalogSettlementMode {
  return mode === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only";
}

function subjectDigest(principalId: string, connectorIdentity: string): string {
  return createHash("sha256")
    .update(`${principalId}\u0000${connectorIdentity}`)
    .digest("hex")
    .slice(0, 16);
}

function safeSubjectFilename(
  provider: string,
  settlementMode: WebUiCatalogSettlementMode = "reviewer_only",
  subject?: { authenticatedPrincipalId?: string; connectorIdentity?: string },
): string {
  const norm = normalizeProvider(provider);
  const cleaned = norm === "*"
    ? "_provider_neutral"
    : (norm.replace(/[^a-z0-9._-]+/g, "_").replace(/^\.+/, "") || "chatgpt");
  if (settlementMode === "reviewer_only") {
    const principal = subject?.authenticatedPrincipalId?.trim() || "webui-reviewer";
    const connector = subject?.connectorIdentity?.trim() || `webui-reviewer:${cleaned}`;
    if (principal === "webui-reviewer" && connector === `webui-reviewer:${cleaned}`) {
      return cleaned;
    }
    return `${cleaned}.reviewer_only.${subjectDigest(principal, connector)}`;
  }
  const principal = subject?.authenticatedPrincipalId?.trim() || "";
  const connector = subject?.connectorIdentity?.trim() || principal;
  if (!principal && !connector) {
    return `${cleaned}.delivery_scoped_client`;
  }
  return `${cleaned}.delivery_scoped_client.${subjectDigest(principal, connector)}`;
}

function isValidEntry(value: unknown): value is DurableWebUiCatalogDiscovery {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Partial<DurableWebUiCatalogDiscovery>;
  return typeof v.provider === "string" && v.provider.trim().length > 0
    && typeof v.buildId === "string" && v.buildId.trim().length > 0
    && typeof v.toolSurfaceVersion === "string" && v.toolSurfaceVersion.trim().length > 0
    && typeof v.serverCatalogSha256 === "string" && /^[a-f0-9]{64}$/i.test(v.serverCatalogSha256)
    && typeof v.toolCount === "number" && Number.isInteger(v.toolCount) && v.toolCount > 0
    && v.requiredProtocolToolsPresent === true
    && (v.supportedProtocols === undefined || (Array.isArray(v.supportedProtocols) && v.supportedProtocols.every((p) => typeof p === "string")))
    && typeof v.authenticatedPrincipalId === "string" && v.authenticatedPrincipalId.trim().length > 0
    && (v.browserProfileId === undefined || (typeof v.browserProfileId === "string" && v.browserProfileId.trim().length > 0))
    && typeof v.observedAt === "string" && v.observedAt.length > 0
    && typeof v.observedAtMs === "number" && Number.isFinite(v.observedAtMs);
}

export function createDurableWebUiCatalogStore(stateDir: string): DurableWebUiCatalogStore {
  const dirPath = join(stateDir, "webui-catalog-discoveries");

  function providerFilePath(
    provider: string,
    settlementMode: WebUiCatalogSettlementMode = "reviewer_only",
    subject?: { authenticatedPrincipalId?: string; connectorIdentity?: string },
  ): string {
    return join(dirPath, `${safeSubjectFilename(provider, normalizeSettlementMode(settlementMode), subject)}.json`);
  }

  function readProviderFile(path: string): DurableWebUiCatalogDiscovery | undefined {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DurableWebUiProviderFile>;
      if (!raw || raw.version !== 2 || !isValidEntry(raw.entry)) {
        return undefined;
      }
      return {
        ...raw.entry,
        provider: normalizeProvider(raw.entry.provider),
        settlementMode: normalizeSettlementMode(raw.entry.settlementMode),
      };
    } catch {
      return undefined;
    }
  }

  function listAllEntries(): DurableWebUiCatalogDiscovery[] {
    const entries: DurableWebUiCatalogDiscovery[] = [];
    try {
      for (const name of readdirSync(dirPath)) {
        if (!name.endsWith(".json")) continue;
        const entry = readProviderFile(join(dirPath, name));
        if (entry) entries.push(entry);
      }
    } catch {
      // Directory does not exist yet or is unreadable.
    }
    return entries;
  }

  function readAll(): Record<string, DurableWebUiCatalogDiscovery> {
    const clean: Record<string, DurableWebUiCatalogDiscovery> = {};
    for (const entry of listAllEntries()) {
      const mode = normalizeSettlementMode(entry.settlementMode);
      const prov = normalizeProvider(entry.provider);
      const key = mode === "delivery_scoped_client"
        ? `${prov}:delivery_scoped_client:${entry.connectorIdentity ?? entry.authenticatedPrincipalId}`
        : entry.authenticatedPrincipalId === "webui-reviewer" && (!entry.connectorIdentity || entry.connectorIdentity === `webui-reviewer:${prov}`)
          ? prov
          : `${prov}:reviewer_only:${entry.connectorIdentity ?? entry.authenticatedPrincipalId}`;
      clean[key] = entry;
    }
    return clean;
  }

  function writeSubject(provider: string, entry: DurableWebUiCatalogDiscovery): void {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const mode = normalizeSettlementMode(entry.settlementMode);
    const targetPath = providerFilePath(provider, mode, {
      authenticatedPrincipalId: entry.authenticatedPrincipalId,
      connectorIdentity: entry.connectorIdentity,
    });
    const payload: DurableWebUiProviderFile = { version: 2, entry: { ...entry, settlementMode: mode } };
    const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, targetPath);
  }

  return {
    filePath: dirPath,
    providerFilePath,
    readAll,
    record(entry) {
      if (!isValidEntry(entry)) return;
      if (!entry.buildId || entry.buildId === "unknown") return;
      const key = normalizeProvider(entry.provider);
      const mode = normalizeSettlementMode(entry.settlementMode);
      try {
        writeSubject(key, {
          ...entry,
          provider: key,
          settlementMode: mode,
        });
      } catch {
        // Non-fatal if stateDir is read-only in a synthetic test fixture.
      }
    },
    getMatching(input) {
      const buildId = input.buildId?.trim();
      if (!buildId || buildId === "unknown") return undefined;
      const key = normalizeProvider(input.provider);
      const mode = normalizeSettlementMode(input.settlementMode);
      const nowMs = input.nowMs ?? Date.now();
      const maxAgeMs = input.maxAgeMs ?? DEFAULT_DURABLE_DISCOVERY_MAX_AGE_MS;

      const matches = listAllEntries().filter((entry) => {
        const entryProvider = normalizeProvider(entry.provider);
        const providerMatches = entryProvider === key
          || (
            mode === "delivery_scoped_client"
            && entryProvider === "*"
            && Boolean(input.authenticatedPrincipalId?.trim() || input.connectorIdentity?.trim())
          );
        if (!providerMatches) return false;
        if (normalizeSettlementMode(entry.settlementMode) !== mode) return false;
        if (entry.buildId !== buildId) return false;
        if (entry.toolSurfaceVersion !== input.toolSurfaceVersion) return false;
        if (!entry.requiredProtocolToolsPresent) return false;
        if (mode === "reviewer_only") {
          const expectedPrincipal = input.authenticatedPrincipalId ?? "webui-reviewer";
          if (entry.authenticatedPrincipalId !== expectedPrincipal) return false;
          if (input.connectorIdentity && entry.connectorIdentity && entry.connectorIdentity !== input.connectorIdentity) {
            return false;
          }
        } else {
          if (!entry.authenticatedPrincipalId?.trim() || entry.authenticatedPrincipalId === "webui-reviewer") return false;
          if (input.authenticatedPrincipalId && entry.authenticatedPrincipalId !== input.authenticatedPrincipalId) {
            return false;
          }
          if (input.connectorIdentity && entry.connectorIdentity !== input.connectorIdentity) {
            return false;
          }
        }
        if (input.expectedCatalogSha256 && entry.serverCatalogSha256 !== input.expectedCatalogSha256) {
          return false;
        }
        if (input.browserProfileId !== undefined && entry.browserProfileId !== input.browserProfileId) {
          return false;
        }
        if (input.requiredProtocols && input.requiredProtocols.length > 0 && entry.supportedProtocols) {
          const supported = new Set(entry.supportedProtocols);
          if (!input.requiredProtocols.every((p) => supported.has(p))) return false;
        }
        if (entry.observedAtMs > nowMs + 5 * 60_000) return false;
        if ((nowMs - entry.observedAtMs) > maxAgeMs) return false;
        return true;
      });

      if (matches.length === 0) return undefined;
      // Fail closed when multiple distinct delivery_scoped_client connectors
      // exist for the same provider and the caller did not pin an exact subject.
      if (mode === "delivery_scoped_client" && !input.authenticatedPrincipalId && !input.connectorIdentity && matches.length > 1) {
        return undefined;
      }
      matches.sort((a, b) => b.observedAtMs - a.observedAtMs);
      return matches[0];
    },
  };
}
