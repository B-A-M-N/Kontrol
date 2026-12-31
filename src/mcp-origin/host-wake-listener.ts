/**
 * Opt-in host-side wake listener helper (P0-5, Corrective Review F).
 *
 * Security & protocol invariants:
 * - Wake notifications carry ONLY an opaque reference (`deliveryId`, `workSessionId`,
 *   `originId`, `generation`) — NEVER instructions, feedback bodies, or credentials.
 * - Actual work retrieval happens exclusively through authenticated MCP
 *   (`resume_review_work` / `claim_review_work`).
 * - Never grants external reviewer enrollment or reuses reviewer-only events
 *   as worker authority.
 * - Requires EXACT generation equality (`ref.generation === mapping.generation`).
 * - Persists both mappings AND deduplication state atomically (temp file +
 *   `renameSync`, mode 0o600) so restarts never replay already-delivered wakes.
 * - Coalesces concurrent in-flight wakes for the same `(deliveryId, originId, generation)`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

export interface OriginWakeReference {
  deliveryId: string;
  workSessionId: string;
  originId: string;
  generation: number;
  kind: "continuation" | "terminal_notice";
}

export interface HostOriginConversationMapping {
  originId: string;
  workSessionId: string;
  hostConversationId: string;
  generation: number;
  updatedAt: string;
}

export interface HostWakeListenerOptions {
  mappingPath?: string;
  onWakeReference: (ref: OriginWakeReference, mapping: HostOriginConversationMapping) => Promise<void>;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxAttempts?: number;
  maxPersistedDedupKeys?: number;
}

interface PersistedWakeState {
  version: 2;
  mappings: HostOriginConversationMapping[];
  deliveredKeys: string[];
}

export type HandleWakeResult = {
  handled: boolean;
  deduplicated?: boolean;
  coalesced?: boolean;
  attempts: number;
  error?: string;
};

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmpPath, filePath);
}

export function createHostWakeListener(options: HostWakeListenerOptions) {
  const mappings = new Map<string, HostOriginConversationMapping>();
  const deliveredKeys = new Set<string>();
  const inFlight = new Map<string, Promise<HandleWakeResult>>();
  const baseBackoffMs = Math.max(10, options.baseBackoffMs ?? 250);
  const maxBackoffMs = Math.max(baseBackoffMs, options.maxBackoffMs ?? 10_000);
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const maxPersistedDedupKeys = Math.max(100, options.maxPersistedDedupKeys ?? 5_000);

  if (options.mappingPath && existsSync(options.mappingPath)) {
    try {
      const parsed = JSON.parse(readFileSync(options.mappingPath, "utf8")) as
        | HostOriginConversationMapping[]
        | PersistedWakeState;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item?.originId && item?.hostConversationId) {
            mappings.set(item.originId, item);
          }
        }
      } else if (parsed && typeof parsed === "object") {
        if (Array.isArray(parsed.mappings)) {
          for (const item of parsed.mappings) {
            if (item?.originId && item?.hostConversationId) {
              mappings.set(item.originId, item);
            }
          }
        }
        if (Array.isArray(parsed.deliveredKeys)) {
          for (const key of parsed.deliveredKeys) {
            if (typeof key === "string" && key.length > 0) deliveredKeys.add(key);
          }
        }
      }
    } catch { /* start clean if unreadable */ }
  }

  function persistState(): void {
    if (!options.mappingPath) return;
    const keysArray = [...deliveredKeys];
    const boundedKeys = keysArray.length > maxPersistedDedupKeys
      ? keysArray.slice(keysArray.length - maxPersistedDedupKeys)
      : keysArray;
    const payload: PersistedWakeState = {
      version: 2,
      mappings: [...mappings.values()],
      deliveredKeys: boundedKeys,
    };
    atomicWriteJson(options.mappingPath, payload);
  }

  function bindOriginConversation(mapping: Omit<HostOriginConversationMapping, "updatedAt">): HostOriginConversationMapping {
    const entry: HostOriginConversationMapping = { ...mapping, updatedAt: new Date().toISOString() };
    mappings.set(entry.originId, entry);
    persistState();
    return entry;
  }

  function getMapping(originId: string): HostOriginConversationMapping | undefined {
    return mappings.get(originId);
  }

  async function handleWakeReference(ref: OriginWakeReference): Promise<HandleWakeResult> {
    const mapping = mappings.get(ref.originId);
    // Corrective Review F: Require EXACT generation equality (`===`), never accept
    // stale OR unexpected future generations without an updated host mapping.
    if (!mapping || mapping.workSessionId !== ref.workSessionId || ref.generation !== mapping.generation) {
      return { handled: false, attempts: 0, error: "origin_mapping_missing_or_stale" };
    }
    const dedupKey = `${ref.deliveryId}:${ref.originId}:${ref.generation}`;
    if (deliveredKeys.has(dedupKey)) {
      return { handled: true, deduplicated: true, attempts: 0 };
    }

    const existingInFlight = inFlight.get(dedupKey);
    if (existingInFlight) {
      const result = await existingInFlight;
      return { ...result, coalesced: true };
    }

    const run = (async (): Promise<HandleWakeResult> => {
      let lastError: string | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await options.onWakeReference(ref, mapping);
          deliveredKeys.add(dedupKey);
          persistState();
          return { handled: true, attempts: attempt };
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          if (attempt < maxAttempts) {
            const delay = Math.min(maxBackoffMs, baseBackoffMs * (2 ** (attempt - 1)));
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
      }
      return { handled: false, attempts: maxAttempts, error: lastError };
    })();

    inFlight.set(dedupKey, run);
    try {
      return await run;
    } finally {
      inFlight.delete(dedupKey);
    }
  }

  return {
    bindOriginConversation,
    getMapping,
    handleWakeReference,
  };
}
