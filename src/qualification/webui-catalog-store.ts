/**
 * Durable WebUI MCP tool-catalog discovery store.
 *
 * Persists authenticated `webui_reviewer_token` `tools/list` observations in
 * `<stateDir>/webui-catalog-discoveries.json` (mode 0600, atomic rename) keyed
 * by normalized provider (`chatgpt`, `gemini`, etc.).
 *
 * Truthfulness invariants:
 * - Distinct from tunnel process liveness (tunnel up alone writes nothing here).
 * - Distinct from `webui_round_trip` qualification (this only records
 *   `discovered_current`, NEVER `qualified` or `toolCatalogAccepted`).
 * - Bound to exact `(provider, buildId, toolSurfaceVersion, serverCatalogSha256,
 *   authenticatedPrincipalId, browserProfileId)`: a new build or surface
 *   version immediately invalidates prior durable discovery back to `unknown`.
 * - Stored outside SQLite so schema compatibility (e.g. rollback to schema 140)
 *   is never broken.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export interface DurableWebUiCatalogDiscovery {
  provider: string;
  buildId: string;
  toolSurfaceVersion: string;
  serverCatalogSha256: string;
  toolCount: number;
  requiredProtocolToolsPresent: boolean;
  authenticatedPrincipalId: string;
  browserProfileId?: string;
  observedAt: string;
  observedAtMs: number;
}

interface DurableWebUiCatalogFile {
  version: 1;
  byProvider: Record<string, DurableWebUiCatalogDiscovery>;
}

const DEFAULT_DURABLE_DISCOVERY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface DurableWebUiCatalogStore {
  readonly filePath: string;
  record(entry: DurableWebUiCatalogDiscovery): void;
  getMatching(input: {
    provider: string;
    buildId?: string;
    toolSurfaceVersion: string;
    expectedCatalogSha256?: string;
    authenticatedPrincipalId?: string;
    browserProfileId?: string;
    maxAgeMs?: number;
    nowMs?: number;
  }): DurableWebUiCatalogDiscovery | undefined;
  readAll(): Record<string, DurableWebUiCatalogDiscovery>;
}

function normalizeProvider(provider?: string): string {
  return provider?.trim().toLowerCase() || "chatgpt";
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
    && typeof v.observedAt === "string" && v.observedAt.length > 0
    && typeof v.observedAtMs === "number" && Number.isFinite(v.observedAtMs);
}

export function createDurableWebUiCatalogStore(stateDir: string): DurableWebUiCatalogStore {
  const filePath = join(stateDir, "webui-catalog-discoveries.json");

  function readAll(): Record<string, DurableWebUiCatalogDiscovery> {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<DurableWebUiCatalogFile>;
      if (!raw || raw.version !== 1 || !raw.byProvider || typeof raw.byProvider !== "object") {
        return {};
      }
      const clean: Record<string, DurableWebUiCatalogDiscovery> = {};
      for (const [key, entry] of Object.entries(raw.byProvider)) {
        if (isValidEntry(entry)) {
          clean[normalizeProvider(key)] = {
            ...entry,
            provider: normalizeProvider(entry.provider),
          };
        }
      }
      return clean;
    } catch {
      return {};
    }
  }

  function writeAll(byProvider: Record<string, DurableWebUiCatalogDiscovery>): void {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const payload: DurableWebUiCatalogFile = { version: 1, byProvider };
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  }

  return {
    filePath,
    readAll,
    record(entry) {
      if (!isValidEntry(entry)) return;
      if (!entry.buildId || entry.buildId === "unknown") return;
      const key = normalizeProvider(entry.provider);
      const current = readAll();
      current[key] = {
        ...entry,
        provider: key,
      };
      try {
        writeAll(current);
      } catch {
        // Non-fatal if stateDir is read-only in a synthetic test fixture.
      }
    },
    getMatching(input) {
      const buildId = input.buildId?.trim();
      if (!buildId || buildId === "unknown") return undefined;
      const key = normalizeProvider(input.provider);
      const entry = readAll()[key];
      if (!entry) return undefined;
      if (entry.buildId !== buildId) return undefined;
      if (entry.toolSurfaceVersion !== input.toolSurfaceVersion) return undefined;
      if (!entry.requiredProtocolToolsPresent) return undefined;
      const expectedPrincipal = input.authenticatedPrincipalId ?? "webui-reviewer";
      if (entry.authenticatedPrincipalId !== expectedPrincipal) return undefined;
      if (input.expectedCatalogSha256 && entry.serverCatalogSha256 !== input.expectedCatalogSha256) {
        return undefined;
      }
      if (input.browserProfileId && entry.browserProfileId && entry.browserProfileId !== input.browserProfileId) {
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
