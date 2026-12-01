/**
 * Centralized Outbound HTTP Egress Policy for External Reviewer Callbacks
 * & Webhook Triggers (K-WAKE-R2-010 D, K-WAKE-R3-022).
 *
 * Enforces:
 * - HTTPS required in production (`allowLoopbackHttp` strictly opt-in for test fixtures).
 * - Exact host (and optional port) allowlisting.
 * - No embedded URL credentials (`user:pass@host`).
 * - Private/link-local/loopback/IPv4-mapped-IPv6 blocking on BOTH literal hostnames
 *   AND DNS-resolved IP addresses (`dns.lookup(..., { all: true })`).
 * - Redirect rejection (`redirect: "error"`) on every outbound request.
 * - Max outbound request body size AND true streaming byte-counted response reads
 *   that abort immediately when `maxResponseBytes` is exceeded.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

export interface OutboundHttpPolicy {
  allowedHosts: readonly string[];
  allowLoopbackHttp?: boolean;
  skipDnsCheckForMockFetch?: boolean;
  timeoutMs?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
}

const PRIVATE_IPV4_PREFIXES = [
  "10.",
  "127.",
  "169.254.",
  "192.168.",
  "0.",
];

export function isPrivateOrReservedIp(address: string): boolean {
  const lower = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "localhost" || lower === "::1" || lower === "::" || lower.endsWith(".local")) {
    return true;
  }
  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
  if (lower.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(lower.slice("::ffff:".length));
  }
  const ipKind = isIP(lower);
  if (ipKind === 4) {
    if (PRIVATE_IPV4_PREFIXES.some((p) => lower.startsWith(p))) return true;
    const parts = lower.split(".").map(Number);
    if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true;
    // CGNAT 100.64.0.0/10
    if (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) return true;
    return false;
  }
  if (ipKind === 6) {
    if (lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:") || lower.startsWith("ff")) {
      return true;
    }
    return false;
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "::ffff:127.0.0.1";
}

/**
 * Section 8 (K20): Loopback HTTP callback eligibility MUST require:
 * 1. Explicit toggle (`KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP=1`),
 * 2. An explicitly declared isolated qualification profile
 *    (`KONTROL_QUALIFICATION_PROFILE`, non-empty and never "production"/"prod"),
 * 3. At least one explicitly allowlisted loopback destination in `allowedHosts`
 *    (wildcard `*` alone never enables loopback HTTP).
 * This prevents loopback relaxation from leaking into production configurations.
 */
export function isIsolatedQualificationLoopbackAllowed(
  allowedHosts: readonly string[],
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP !== "1") return false;
  const profile = env.KONTROL_QUALIFICATION_PROFILE?.trim().toLowerCase() ?? "";
  if (!profile || profile === "production" || profile === "prod" || profile === "default") {
    return false;
  }
  return allowedHosts.some((entry) => {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed || trimmed === "*") return false;
    const hostOnly = trimmed.startsWith("[")
      ? trimmed.slice(0, trimmed.indexOf("]") + 1)
      : trimmed.split(":")[0]!;
    return isLoopbackHost(hostOnly);
  });
}

export function validateOutboundUrl(
  rawUrl: string,
  policy: OutboundHttpPolicy,
): { ok: true; url: URL } | { ok: false; code: string; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: "invalid_url", reason: "Invalid outbound URL." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: "embedded_credentials_forbidden", reason: "Outbound URLs must not contain embedded credentials." };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === "https:") {
    // Allowed
  } else if (parsed.protocol === "http:" && loopback && policy.allowLoopbackHttp === true) {
    // Strictly limited to qualification / test fixtures
  } else {
    return {
      ok: false,
      code: "https_required",
      reason: "Outbound URL must use HTTPS (loopback HTTP is permitted only when explicitly enabled for test fixtures).",
    };
  }
  if (isPrivateOrReservedIp(parsed.hostname) && !(loopback && policy.allowLoopbackHttp === true)) {
    return {
      ok: false,
      code: "private_destination_forbidden",
      reason: `Outbound destination "${parsed.hostname}" targets a private, reserved, or loopback network address.`,
    };
  }
  if (!policy.allowedHosts || policy.allowedHosts.length === 0) {
    return {
      ok: false,
      code: "egress_disabled",
      reason: "Outbound reviewer callbacks are disabled; no allowed hosts are configured.",
    };
  }
  const hostAllowed = policy.allowedHosts.some((entry) => {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) return false;
    if (trimmed === "*") return true;
    if (trimmed.includes(":")) {
      return parsed.host.toLowerCase() === trimmed;
    }
    return parsed.hostname.toLowerCase() === trimmed;
  });
  if (!hostAllowed) {
    return {
      ok: false,
      code: "host_not_allowlisted",
      reason: `Outbound host "${parsed.hostname}" is not in the configured egress allowlist.`,
    };
  }
  return { ok: true, url: parsed };
}

/** Streaming byte-counted response reader that aborts immediately past `maxBytes`. */
async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; code: string; reason: string }> {
  if (!res.body) {
    const text = await res.text().catch(() => "");
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, code: "response_too_large", reason: `Outbound response exceeded ${maxBytes} byte limit.` };
    }
    return { ok: true, text };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, code: "response_too_large", reason: `Outbound response exceeded ${maxBytes} byte limit.` };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8") };
}

export async function safeOutboundPost(input: {
  url: string;
  policy: OutboundHttpPolicy;
  headers: Record<string, string>;
  body: string;
  fetchImpl?: typeof fetch;
  /**
   * K-WAKE-R8-013: Final synchronous authority revalidation invoked AFTER URL
   * validation and asynchronous DNS resolution and IMMEDIATELY BEFORE actual
   * network transmission. Returning `{ ok: false }` aborts without sending.
   */
  beforeSend?: () => { ok: true } | { ok: false; code: string; reason: string };
}): Promise<
  | { ok: true; status: number; bodyText: string; responseHeaders: Headers }
  | { ok: false; code: string; reason: string; ambiguous?: boolean }
> {
  const maxRequestBytes = input.policy.maxRequestBytes ?? 64 * 1024;
  if (Buffer.byteLength(input.body, "utf8") > maxRequestBytes) {
    return {
      ok: false,
      code: "request_too_large",
      reason: `Outbound request payload exceeded ${maxRequestBytes} byte limit.`,
      ambiguous: false,
    };
  }

  const checked = validateOutboundUrl(input.url, input.policy);
  if (!checked.ok) {
    return { ok: false, code: checked.code, reason: checked.reason, ambiguous: false };
  }

  // K-WAKE-R3-022 & K-WAKE-R4-015: Resolve DNS with bounded timeout, verify EVERY
  // returned IP is public, and pin the actual socket connection to the validated IP
  // while preserving TLS SNI and certificate verification against the hostname.
  const isMockFetch = Boolean(input.fetchImpl && input.fetchImpl !== fetch);
  const loopback = isLoopbackHost(checked.url.hostname);
  const timeoutMs = Math.max(1_000, Math.min(input.policy.timeoutMs ?? 10_000, 30_000));
  const maxResponseBytes = input.policy.maxResponseBytes ?? 64 * 1024;
  let pinnedAddress: { address: string; family: 4 | 6 } | undefined;

  if (!isMockFetch && !input.policy.skipDnsCheckForMockFetch && !(loopback && input.policy.allowLoopbackHttp === true)) {
    const bareHost = checked.url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(bareHost) === 0) {
      try {
        const dnsTimeoutMs = Math.min(timeoutMs, 5_000);
        const records = await Promise.race([
          dnsLookup(bareHost, { all: true }),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error(`DNS lookup timed out after ${dnsTimeoutMs}ms`)), dnsTimeoutMs),
          ),
        ]);
        if (!records || records.length === 0) {
          return { ok: false, code: "dns_resolution_failed", reason: `DNS returned no addresses for "${bareHost}".`, ambiguous: false };
        }
        for (const rec of records) {
          if (isPrivateOrReservedIp(rec.address)) {
            return {
              ok: false,
              code: "dns_private_address_forbidden",
              reason: `Hostname "${bareHost}" resolved to a private or reserved network address.`,
              ambiguous: false,
            };
          }
        }
        const first = records[0]!;
        pinnedAddress = { address: first.address, family: first.family === 6 ? 6 : 4 };
      } catch (error) {
        return {
          ok: false,
          code: "dns_resolution_failed",
          reason: `DNS resolution failed for "${bareHost}": ${error instanceof Error ? error.message : String(error)}`,
          ambiguous: false,
        };
      }
    }
  }

  // K-WAKE-R8-013: Revalidate exact dispatch authority immediately before
  // crossing the actual wire (after DNS resolution and all async preparation).
  if (input.beforeSend) {
    const authCheck = input.beforeSend();
    if (!authCheck.ok) {
      return {
        ok: false,
        code: authCheck.code,
        reason: authCheck.reason,
        ambiguous: false,
      };
    }
  }

  // When running real network I/O with a DNS-validated address, connect directly
  // to the pinned IP via Node https/http while preserving TLS SNI + cert validation.
  if (!isMockFetch && pinnedAddress) {
    return executePinnedOutboundPost({
      url: checked.url,
      pinnedAddress,
      headers: input.headers,
      body: input.body,
      timeoutMs,
      maxResponseBytes,
    });
  }

  const fetchFn = input.fetchImpl ?? fetch;

  try {
    const res = await fetchFn(checked.url.href, {
      method: "POST",
      headers: input.headers,
      body: input.body,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        code: "redirect_rejected",
        reason: `Outbound callback returned HTTP ${res.status} redirect, which is rejected by egress policy.`,
        ambiguous: false,
      };
    }
    const readRes = await readBoundedResponseText(res, maxResponseBytes);
    if (!readRes.ok) {
      // K-WAKE-R4-016: The request was already transmitted and a response was
      // received; an oversized or interrupted response NEVER proves nonexecution!
      return { ok: false, code: readRes.code, reason: readRes.reason, ambiguous: true };
    }
    return { ok: true, status: res.status, bodyText: readRes.text, responseHeaders: res.headers };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error && "cause" in error ? (error as { cause?: unknown }).cause : undefined;
    const causeMsg = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) {
      return {
        ok: false,
        code: "redirect_rejected",
        reason: "Outbound request attempted an HTTP redirect, which is rejected by egress policy.",
        ambiguous: false,
      };
    }
    return {
      ok: false,
      code: "network_error_ambiguous",
      reason: `Ambiguous outbound network failure: ${msg.slice(0, 200)}`,
      ambiguous: true,
    };
  }
}

function executePinnedOutboundPost(input: {
  url: URL;
  pinnedAddress: { address: string; family: 4 | 6 };
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxResponseBytes: number;
}): Promise<Awaited<ReturnType<typeof safeOutboundPost>>> {
  return new Promise((resolve) => {
    const isHttps = input.url.protocol === "https:";
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const bareHost = input.url.hostname.replace(/^\[|\]$/g, "");
    let settled = false;
    const finish = (result: Awaited<ReturnType<typeof safeOutboundPost>>) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = requestFn(
      {
        protocol: input.url.protocol,
        hostname: bareHost,
        port: input.url.port ? Number(input.url.port) : (isHttps ? 443 : 80),
        path: `${input.url.pathname}${input.url.search}`,
        method: "POST",
        headers: {
          ...input.headers,
          host: input.url.host,
          "content-length": String(Buffer.byteLength(input.body, "utf8")),
        },
        // Bind socket connection strictly to the DNS-validated public IP!
        lookup: (_hostname, opts, cb) => {
          if (opts && typeof opts === "object" && (opts as { all?: boolean }).all) {
            cb(null, [{ address: input.pinnedAddress.address, family: input.pinnedAddress.family }] as never);
          } else {
            cb(null, input.pinnedAddress.address, input.pinnedAddress.family);
          }
        },
        ...(isHttps ? { servername: bareHost, rejectUnauthorized: true } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish({
            ok: false,
            code: "redirect_rejected",
            reason: `Outbound callback returned HTTP ${status} redirect, which is rejected by egress policy.`,
            ambiguous: false,
          });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > input.maxResponseBytes) {
            res.destroy();
            finish({
              ok: false,
              code: "response_too_large",
              reason: `Outbound response exceeded maximum allowed size (${input.maxResponseBytes} bytes) after transmission.`,
              ambiguous: true,
            });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") responseHeaders.set(k, v);
            else if (Array.isArray(v)) responseHeaders.set(k, v.join(", "));
          }
          finish({
            ok: true,
            status,
            bodyText: Buffer.concat(chunks).toString("utf8"),
            responseHeaders,
          });
        });
        res.on("error", (err) => {
          finish({
            ok: false,
            code: "response_read_failed",
            reason: `Outbound response stream failed after transmission: ${err.message}`,
            ambiguous: true,
          });
        });
      },
    );
    req.setTimeout(input.timeoutMs, () => {
      req.destroy(new Error(`Outbound request timed out after ${input.timeoutMs}ms`));
    });
    req.on("error", (err) => {
      finish({
        ok: false,
        code: "network_error_ambiguous",
        reason: `Ambiguous outbound network failure: ${err.message.slice(0, 200)}`,
        ambiguous: true,
      });
    });
    req.write(input.body);
    req.end();
  });
}
