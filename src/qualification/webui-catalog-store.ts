/**
 * Durable WebUI MCP tool-catalog discovery store.
 *
 * Persists authenticated `webui_reviewer_token` `tools/list` observations in
 * one atomic mode-0600 file per normalized provider under
 * `<stateDir>/webui-catalog-discoveries/<provider>.json` so concurrent ChatGPT
 * and Gemini catalog observations can never race or overwrite each other.
 *
 * Truthfulness invariants:
 * - Distinct from tunnel process liveness (tunnel up alone writes nothing here).
 * - Distinct from `webui_round_trip` qualification (this only records
 *   `discovered_current`, NEVER `qualified` or `toolCatalogAccepted`).
 * - Bound to exact `(provider, buildId, toolSurfaceVersion, serverCatalogSha256,
 *   authenticatedPrincipalId, browserProfileId)`: a new build, surface version,
 *   or missing/mismatched browserProfileId immediately invalidates prior durable
 *   discovery back to `unknown`.
 * - Stored outside SQLite so schema compatibility (e.g. rollback to schema 140)
 *   is never broken.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type WebUiCatalogSettlementMode = "reviewer_only" | "delivery_scoped_client";

export interface DurableWebUiCatalogDiscovery {
  provider: string;
  settlementMode?: WebUiCatalogSettlementMode;
  buildId: string;
  toolSurfaceVersion: string;
  serverCatalogSha256: string;
  toolCount: number;
  requiredProtocolToolsPresent: boolean;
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
  providerFilePath(provider: string, settlementMode?: WebUiCatalogSettlementMode): string;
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
    maxAgeMs?: number;
    nowMs?: number;
  }): DurableWebUiCatalogDiscovery | undefined;
  readAll(): Record<string, DurableWebUiCatalogDiscovery>;
}

function normalizeProvider(provider?: string): string {
  return provider?.trim().toLowerCase() || "chatgpt";
}

function normalizeSettlementMode(mode?: WebUiCatalogSettlementMode): WebUiCatalogSettlementMode {
  return mode === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only";
}

function safeProviderFilename(provider: string, settlementMode: WebUiCatalogSettlementMode = "reviewer_only"): string {
  const cleaned = normalizeProvider(provider).replace(/[^a-z0-9._-]+/g, "_").replace(/^\.+/, "") || "chatgpt";
  return settlementMode === "delivery_scoped_client" ? `${cleaned}.delivery_scoped_client` : cleaned;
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
    && typeof v.authenticatedPrincipalId === "string" && v.authenticatedPrincipalId.trim().length > 0
    && (v.browserProfileId === undefined || (typeof v.browserProfileId === "string" && v.browserProfileId.trim().length > 0))
    && typeof v.observedAt === "string" && v.observedAt.length > 0
    && typeof v.observedAtMs === "number" && Number.isFinite(v.observedAtMs);
}

export function createDurableWebUiCatalogStore(stateDir: string): DurableWebUiCatalogStore {
  const dirPath = join(stateDir, "webui-catalog-discoveries");

  function providerFilePath(provider: string, settlementMode: WebUiCatalogSettlementMode = "reviewer_only"): string {
    return join(dirPath, `${safeProviderFilename(provider, normalizeSettlementMode(settlementMode))}.json`);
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

  function readAll(): Record<string, DurableWebUiCatalogDiscovery> {
    const clean: Record<string, DurableWebUiCatalogDiscovery> = {};
    try {
      for (const name of readdirSync(dirPath)) {
        if (!name.endsWith(".json")) continue;
        const entry = readProviderFile(join(dirPath, name));
        if (entry) {
          const mode = normalizeSettlementMode(entry.settlementMode);
          const key = mode === "delivery_scoped_client"
            ? `${normalizeProvider(entry.provider)}:delivery_scoped_client`
            : normalizeProvider(entry.provider);
          clean[key] = entry;
        }
      }
    } catch {
      // Directory does not exist yet or is unreadable.
    }
    return clean;
  }

  function writeProvider(provider: string, entry: DurableWebUiCatalogDiscovery): void {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const mode = normalizeSettlementMode(entry.settlementMode);
    const targetPath = providerFilePath(provider, mode);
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
        writeProvider(key, {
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
      const entry = readProviderFile(providerFilePath(key, mode));
      if (!entry || normalizeProvider(entry.provider) !== key) return undefined;
      if (normalizeSettlementMode(entry.settlementMode) !== mode) return undefined;
      if (entry.buildId !== buildId) return undefined;
      if (entry.toolSurfaceVersion !== input.toolSurfaceVersion) return undefined;
      if (!entry.requiredProtocolToolsPresent) return undefined;
      if (mode === "reviewer_only") {
        const expectedPrincipal = input.authenticatedPrincipalId ?? "webui-reviewer";
        if (entry.authenticatedPrincipalId !== expectedPrincipal) return undefined;
      } else {
        if (!entry.authenticatedPrincipalId?.trim() || entry.authenticatedPrincipalId === "webui-reviewer") return undefined;
        if (input.authenticatedPrincipalId && entry.authenticatedPrincipalId !== input.authenticatedPrincipalId) {
          return undefined;
        }
        if (input.connectorIdentity && entry.connectorIdentity !== input.connectorIdentity) {
          return undefined;
        }
      }
      if (input.expectedCatalogSha256 && entry.serverCatalogSha256 !== input.expectedCatalogSha256) {
        return undefined;
      }
      if (input.browserProfileId !== undefined && entry.browserProfileId !== input.browserProfileId) {
        return undefined;
      }
      const nowMs = input.nowMs ?? Date.now();
      const maxAgeMs = input.maxAgeMs ?? DEFAULT_DURABLE_DISCOVERY_MAX_AGE_MS;
      if (entry.observedAtMs > nowMs + 5 * 60_000) return undefined;
      if ((nowMs - entry.observedAtMs) > maxAgeMs) return undefined;
      return entry;
    },
  };
}
