/**
 * ACP peer health probing and healthy dispatchable agent selection.
 */
import { randomUUID } from "node:crypto";
import type { AgentInfo } from "../../acp-registry.js";
import { canonicalizeExecutionIdentity, type CanonicalExecutionIdentity } from "../../review-thread/worker-execution-identity.js";
import { authHeadersForAgent } from "./endpoint-policy.js";

export interface AgentProbeResult {
  healthy: boolean;
  status: number;
  checkedAt: string;
  failureCategory?: "unsupported_transport" | "unreachable" | "unauthorized" | "not_ready" | "protocol_incompatible" | "http_error";
  error?: string;
  note?: string;
  /** Typed readiness blocker reported by the adapter (e.g. `provider_credential_unavailable`). */
  blockerCode?: string;
  executionCapabilities?: Record<string, unknown>;
  /** Live execution identity reported by the adapter's /health endpoint. */
  executionIdentity?: CanonicalExecutionIdentity;
}

export async function probeAgent(url: string, sharedSecret?: string): Promise<AgentProbeResult> {
  const checkedAt = new Date().toISOString();
  if (!/^https?:\/\//i.test(url)) {
    return {
      healthy: false,
      status: 0,
      checkedAt,
      failureCategory: "unsupported_transport",
      note: "unsupported probe transport; only HTTP ACP adapters are dispatchable",
    };
  }
  const headers = authHeadersForAgent(url, sharedSecret);
  const baseUrl = url.replace(/\/+$/, "");
  let status = 0;
  let executionCapabilities: Record<string, unknown> | undefined;
  let executionIdentity: CanonicalExecutionIdentity | undefined;
  try {
    const health = await fetch(baseUrl + "/health", {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(3000),
    });
    status = health.status;
    if (health.status === 401 || health.status === 403) {
      return { healthy: false, status, checkedAt, failureCategory: "unauthorized", note: "health endpoint rejected adapter credentials" };
    }
    // K-151-002: a blocked Hermes adapter answers HTTP 503 with a structured
    // readiness body. Parse it in both the ok and 503 branches, never collapse
    // it to a generic http_error.
    if (health.ok || health.status === 503) {
      try {
        const payload: unknown = await health.clone().json();
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          const body = payload as Record<string, unknown>;
          if (body.ready === false || body.ok === false) {
            const readiness = body.workerReadiness && typeof body.workerReadiness === "object" ? body.workerReadiness as Record<string, unknown> : undefined;
            const blockerCode = typeof readiness?.blockerCode === "string" && /^[a-z_]{1,64}$/.test(readiness.blockerCode) ? readiness.blockerCode : undefined;
            return { healthy: false, status, checkedAt, failureCategory: "not_ready", ...(blockerCode ? { blockerCode } : {}), note: blockerCode ? `health endpoint reports not ready (${blockerCode})` : "health endpoint reports not ready" };
          }
          const value = body.executionCapabilities;
          if (value && typeof value === "object" && !Array.isArray(value)) executionCapabilities = value as Record<string, unknown>;
          if (body.executionIdentity && typeof body.executionIdentity === "object" && !Array.isArray(body.executionIdentity)) {
            executionIdentity = canonicalizeExecutionIdentity(body.executionIdentity)?.identity;
          }
        }
      } catch { /* authenticated dispatch lookup below proves the protocol */ }
      if (health.status === 503) {
        return { healthy: false, status, checkedAt, failureCategory: "not_ready", note: "health endpoint returned 503 without structured readiness" };
      }
    } else if (health.status !== 404 && health.status !== 405) {
      return { healthy: false, status, checkedAt, failureCategory: "http_error", note: "health endpoint returned an unexpected status" };
    }

    const probeKey = `kontrol-readiness-${randomUUID()}`;
    const lookup = await fetch(`${baseUrl}/runs/by-dispatch-id/${encodeURIComponent(probeKey)}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(3000),
    });
    status = lookup.status;
    if (lookup.status === 401 || lookup.status === 403) {
      return { healthy: false, status, checkedAt, failureCategory: "unauthorized", note: "dispatch lookup rejected adapter credentials" };
    }
    if (lookup.status === 404) {
      const body: unknown = await lookup.json().catch(() => undefined);
      if (body && typeof body === "object" && !Array.isArray(body)
        && (body as { error?: { code?: unknown } }).error?.code === "not_found") {
        return {
          healthy: true,
          status,
          checkedAt,
          note: "authenticated dispatch lookup is ready",
          ...(executionCapabilities ? { executionCapabilities } : {}),
          ...(executionIdentity ? { executionIdentity } : {}),
        };
      }
    }
    return { healthy: false, status, checkedAt, failureCategory: "protocol_incompatible", note: "adapter did not confirm the dispatch lookup contract" };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return { healthy: false, status, checkedAt, failureCategory: "unreachable", error: timedOut ? "probe timed out" : "probe request failed" };
  }
}

export interface HealthyAgentSelection {
  agent?: AgentInfo;
  deadUrls: string[];
  permanentBlocker?: boolean;
}

function normalizePlatformHint(value: string | undefined): string | undefined {
  const hint = value?.trim().toLowerCase();
  if (!hint) return undefined;
  if (/openai|chatgpt|codex/.test(hint)) return "openai";
  if (/anthropic|claude/.test(hint)) return "anthropic";
  if (/google|gemini/.test(hint)) return "google";
  return hint.replace(/[^a-z0-9_-]/g, "").slice(0, 64) || undefined;
}

export async function selectHealthyAgent(
  peers: AgentInfo[],
  opts: { name?: string; role?: string; adapterSecret?: string; clientPlatformHint?: string },
): Promise<HealthyAgentSelection> {
  const candidates = peers.filter((a) => {
    if (opts.name && a.name !== opts.name) return false;
    if (opts.role && a.role !== opts.role) return false;
    return true;
  });
  const platform = normalizePlatformHint(opts.clientPlatformHint);
  if (platform) {
    const nativeName = ({ openai: "codex", anthropic: "claude", google: "gemini" } as Record<string, string>)[platform];
    const capability = `native:${platform}`;
    candidates.sort((a, b) => {
      const score = (peer: AgentInfo) => Number(peer.capabilities.includes(capability)) * 2
        + Number(nativeName !== undefined && peer.name.toLowerCase() === nativeName);
      return score(b) - score(a);
    });
  }
  const deadUrls: string[] = [];
  let allFailuresPermanent = candidates.length > 0;
  for (const peer of candidates) {
    const probe = await probeAgent(peer.url, opts.adapterSecret);
    if (probe.healthy) return { agent: peer, deadUrls };
    deadUrls.push(`${peer.url} (${probe.error ? probe.error : "HTTP " + probe.status})`);
    allFailuresPermanent = allFailuresPermanent && (
      probe.note?.startsWith("unsupported") === true
      || probe.note?.includes("requires authentication") === true
      || probe.status === 401
      || probe.status === 403
      || probe.status === 404
      || probe.status === 405
    );
  }
  return { deadUrls, permanentBlocker: allFailuresPermanent };
}
