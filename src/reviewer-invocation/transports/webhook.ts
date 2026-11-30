/**
 * Hardened HTTPS Webhook Trigger Transport Adapter (K-WAKE-R2-009, K-WAKE-R2-012, K-WAKE-R2-013).
 *
 * - Supports per-installation endpoint & credential resolution via `resolveTarget(invocation)`.
 * - Enforces redirect-free outbound HTTP policy (`safeOutboundPost`).
 * - Uses stable `dispatchIdempotencyKey` from the durable `ReviewerDispatchAttempt`.
 * - Parses provider-specific receipt schemas explicitly (`claude_routines`, `chatgpt_workspace_agents`,
 *   or `generic_webhook`) rather than guessing arbitrary JSON fields.
 */
import { buildMetadataOnlyEventPayload } from "../event-subscriptions.js";
import { safeOutboundPost } from "../outbound-http-policy.js";
import { eventTypeForProtocol, type ReviewerInvocation } from "../types.js";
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
      const eventType = eventTypeForProtocol(invocation.protocol);
      const body = JSON.stringify(buildMetadataOnlyEventPayload(eventType, invocation));
      const idempotencyKey = context?.dispatchIdempotencyKey ?? `${invocation.id}:attempt:1`;

      const res = await safeOutboundPost({
        url: target.endpointUrl,
        policy: {
          allowedHosts: deps.allowedHosts,
          allowLoopbackHttp: deps.allowLoopbackHttp ?? false,
          timeoutMs: 15_000,
        },
        headers: {
          "content-type": "application/json",
          authorization: target.authHeader,
          "idempotency-key": idempotencyKey,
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
