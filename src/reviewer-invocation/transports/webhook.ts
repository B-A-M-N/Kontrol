/**
 * Hardened HTTPS Webhook Trigger Transport Adapter (K-WAKE-R2-009, K-WAKE-R2-012, K-WAKE-R2-013).
 *
 * - Supports per-installation endpoint & credential resolution via `resolveTarget(invocation)`.
 * - Enforces redirect-free outbound HTTP policy (`safeOutboundPost`).
 * - Uses stable `dispatchIdempotencyKey` from the durable `ReviewerDispatchAttempt`.
 * - Parses provider-specific receipt schemas explicitly (`claude_routines`, `chatgpt_workspace_agents`,
 *   or `generic_webhook`) rather than guessing arbitrary JSON fields.
 */
import { safeOutboundPost } from "../outbound-http-policy.js";
import type { ReviewerInvocation } from "../types.js";
import type { ReviewerTransportAdapter, TransportDispatchContext, TransportDispatchOutcome } from "../transports.js";
import { retryAfterToRetryAt } from "../transports.js";
import { createProviderAdapterRegistry } from "../providers/registry.js";

const providerAdapterRegistry = createProviderAdapterRegistry();

export interface HttpsWebhookTarget {
  endpointUrl: string;
  authHeader: string;
  providerAdapterId?: "claude_routines" | "chatgpt_workspace_agents" | "generic_webhook" | string;
  credentialRefId?: string;
  credentialGeneration?: number;
  /** K17-011: validated installation configuration (e.g. Slack channel binding). */
  installationConfiguration?: Record<string, unknown>;
}

function parseProviderReceipt(
  providerAdapterId: string | undefined,
  bodyText: string,
): { externalExecutionId?: string; externalSessionUrl?: string } {
  // T-003: provider-specific response normalization lives in the provider
  // adapter registry; the transport stays a delivery mechanism.
  const adapter = providerAdapterRegistry.get(providerAdapterId ?? "generic_webhook");
  if (!adapter) return {};
  return adapter.normalizeResponse({ status: 200, bodyText });
}

export function createHttpsWebhookTransport(deps: {
  endpointUrl?: string;
  allowedHosts: readonly string[];
  allowLoopbackHttp?: boolean;
  resolveAuthHeader?: () => string | undefined;
  resolveTarget?: (invocation: ReviewerInvocation) => HttpsWebhookTarget | undefined | Promise<HttpsWebhookTarget | undefined>;
  fetchImpl?: typeof fetch;
}): ReviewerTransportAdapter {
  return {
    transport: "https_webhook",
    async dispatch(invocation, context?: TransportDispatchContext): Promise<TransportDispatchOutcome> {
      const target: HttpsWebhookTarget | undefined = deps.resolveTarget
        ? await deps.resolveTarget(invocation)
        : (deps.endpointUrl && deps.resolveAuthHeader?.()
            ? { endpointUrl: deps.endpointUrl, authHeader: deps.resolveAuthHeader()! }
            : undefined);

      if (!target) {
        return {
          status: "blocked_auth",
          code: "webhook_target_or_credential_missing",
          reason: "HTTPS webhook trigger endpoint or credential is not configured for this installation.",
        };
      }

      const timestamp = new Date().toISOString();
      let retryAt: string | undefined;
      const idempotencyKey = context?.dispatchIdempotencyKey ?? `${invocation.id}:attempt:1`;
      // K17-008: provider-specific request preparation is authoritative. The
      // installed adapter constructs the exact documented provider request
      // body and headers; the transport performs delivery under the shared
      // egress/authorization policy. Protected transport headers
      // (authorization, idempotency-key, correlation) are owned HERE and
      // cannot be overridden by adapter-provided extras.
      const adapter = providerAdapterRegistry.get(target.providerAdapterId ?? "generic_webhook");
      if (!adapter) {
        return {
          status: "blocked_auth",
          code: "unknown_provider_adapter",
          reason: `Provider adapter "${target.providerAdapterId}" is not installed; configuration validation must fail before dispatch.`,
        };
      }
      const installation = {
        installationId: invocation.enrollmentId ?? invocation.id,
        providerAdapterId: (target.providerAdapterId ?? "generic_webhook") as import("../providers/contracts.js").WebhookProviderAdapterId,
        configuration: target.installationConfiguration ?? {},
      };
      const prepared = adapter.prepareDispatch(invocation, installation, idempotencyKey);
      // K18-004: the provider adapter declares the EXACT outbound destination
      // (e.g. Slack Web API). The transport requires explicit authorization
      // for that destination: the deployment egress allowlist must include
      // the destination host. There is NO implicit allowlist expansion; a
      // destination outside the allowlist is rejected BEFORE any network
      // transmission, and credential resolution happens against the real
      // destination origin (dispatcher-side).
      const isSlackWebApi = target.providerAdapterId === "slack_notification";
      const dispatchUrl = prepared.destinationUrl ?? target.endpointUrl;
      let destinationHost: string;
      try {
        destinationHost = new URL(dispatchUrl).hostname;
      } catch {
        return {
          status: "blocked_auth",
          code: "invalid_provider_destination",
          reason: `Provider adapter "${adapter.id}" declared an invalid destination URL.`,
        };
      }
      const normalizedHosts = deps.allowedHosts.map((allowed) => allowed.toLowerCase());
      const hostAllowed = normalizedHosts.some((allowed) =>
        allowed === destinationHost.toLowerCase()
        || (allowed.startsWith("*.") && destinationHost.toLowerCase().endsWith(allowed.slice(1))),
      );
      if (!hostAllowed) {
        return {
          status: "blocked_auth",
          code: "destination_not_authorized",
          reason: `Provider destination "${destinationHost}" is not in the deployment egress allowlist. Authorize this destination explicitly before dispatch.`,
        };
      }
      const protectedHeaders: Record<string, string> = {
        "content-type": "application/json",
        authorization: target.authHeader,
        "idempotency-key": idempotencyKey,
      };
      const extraHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(prepared.extraHeaders ?? {})) {
        const normalized = key.toLowerCase();
        if (normalized === "authorization" || normalized === "content-type" || normalized === "idempotency-key") continue;
        extraHeaders[key] = value;
      }
      const body = prepared.body;

      const res = await safeOutboundPost({
        url: dispatchUrl,
        policy: {
          // K18-004: the SAME explicit allowlist is enforced here as above —
          // no implicit expansion for any provider destination.
          allowedHosts: deps.allowedHosts,
          allowLoopbackHttp: deps.allowLoopbackHttp ?? false,
          timeoutMs: 15_000,
        },
        headers: {
          ...protectedHeaders,
          ...extraHeaders,
        },
        body,
        fetchImpl: deps.fetchImpl,
        beforeSend: context?.revalidateAuthority
          ? () => context.revalidateAuthority!({
              ...(target.credentialRefId ? { credentialRefId: target.credentialRefId } : {}),
              ...(target.credentialGeneration !== undefined ? { credentialGeneration: target.credentialGeneration } : {}),
            })
          : undefined,
      });

      if (!res.ok) {
        if (
          res.code === "dispatch_authority_changed"
          || res.code === "dispatch_credential_rotated"
          || res.code === "invocation_no_longer_dispatchable"
          || res.code === "invocation_route_epoch_changed"
          || res.code.endsWith("_before_dispatch")
        ) {
          return {
            status: "blocked_auth",
            code: res.code,
            reason: res.reason,
          };
        }
        if (res.ambiguous) {
          return {
            status: "uncertain",
            code: "webhook_timeout_ambiguous",
            reason: res.reason,
            receipt: { transport: "https_webhook", attemptedAt: timestamp },
          };
        }
        return { status: "failed", retryable: false, reason: res.reason };
      }

      if (res.ok) {
        // T-007: honor the provider's Retry-After instruction on quota errors.
        retryAt = retryAfterToRetryAt(res.responseHeaders?.get("retry-after") ?? undefined);
      }
      if (res.status === 429) {
        const retryNote = retryAt ? `; provider instructed retry at ${retryAt}` : "; no Retry-After instruction";
        return {
          status: "blocked_quota",
          code: "provider_quota_exhausted",
          reason: `Provider HTTPS trigger returned HTTP 429 (quota/rate limit)${retryNote}.`,
          // K17-014: the parsed deadline is durable recovery data, not just
          // prose — the dispatcher suspends until this eligible time.
          ...(retryAt ? { retryAt } : {}),
          receipt: { transport: "https_webhook", attemptedAt: timestamp, httpStatus: 429 },
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          status: "blocked_auth",
          code: "webhook_auth_rejected",
          reason: `Provider HTTPS trigger returned HTTP ${res.status}.`,
          receipt: { transport: "https_webhook", attemptedAt: timestamp, httpStatus: res.status },
        };
      }
      if (res.status >= 500) {
        // K-WAKE-R4-016: Generic HTTP 5xx on an execution-trigger endpoint does
        // NOT prove nonexecution — classify as uncertain for reconciliation.
        return {
          status: "uncertain",
          code: `webhook_server_error_${res.status}`,
          reason: `Provider HTTPS trigger returned HTTP ${res.status}; execution outcome is uncertain and requires reconciliation.`,
          receipt: { transport: "https_webhook", attemptedAt: timestamp, httpStatus: res.status },
        };
      }
      if (res.status < 200 || res.status >= 300) {
        return {
          status: "failed",
          retryable: false,
          reason: `Provider HTTPS trigger returned HTTP ${res.status}.`,
        };
      }

      // K17-011: Slack Web API returns HTTP 200 with an in-body ok:false on
      // failure (e.g. channel_not_found, rate_limited). Only ok:true is
      // positive acceptance; ok:false maps to the corresponding blocked
      // outcome, and an unparseable body is uncertain rather than accepted.
      if (isSlackWebApi) {
        let slack: { ok?: unknown; error?: unknown } = {};
        try {
          slack = JSON.parse(res.bodyText) as { ok?: unknown; error?: unknown };
        } catch { /* unparseable */ }
        if (slack.ok === false) {
          const error = typeof slack.error === "string" ? slack.error : "slack_api_error";
          if (error === "rate_limited") {
            return {
              status: "blocked_quota",
              code: "slack_rate_limited",
              reason: `Slack API rejected the notification: ${error}.${retryAt ? ` Provider instructed retry at ${retryAt}.` : ""}`,
              ...(retryAt ? { retryAt } : {}),
              receipt: { transport: "https_webhook", attemptedAt: timestamp, httpStatus: res.status },
            };
          }
          return { status: "failed", retryable: false, reason: `Slack API rejected the notification: ${error}.` };
        }
        if (slack.ok !== true) {
          return {
            status: "uncertain",
            code: "slack_delivery_unverifiable",
            reason: "Slack API response does not establish whether the notification posted; outcome is uncertain.",
            receipt: { transport: "https_webhook", attemptedAt: timestamp, httpStatus: res.status },
          };
        }
      }

      const parsed = parseProviderReceipt(target.providerAdapterId, res.bodyText);
      return {
        status: "accepted",
        receipt: {
          transport: "https_webhook",
          attemptedAt: timestamp,
          httpStatus: res.status,
          ...parsed,
        },
      };
    },
  };
}
