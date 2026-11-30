/**
 * P-005 — Slack project-bound notification trigger adapter.
 *
 * NOTIFICATION-ONLY by default: posting a Slack message is NOT proof that
 * ChatGPT (or any hosted agent) started — those are separate observations.
 * `verified_agent_trigger` mode exists only when an inbound-event path with
 * signature verification, replay validation, durable event-ID dedup, explicit
 * project/channel binding, bot-loop prevention, and event-type allowlisting
 * is independently established; nothing here grants authority or creates
 * unconstrained coding tasks. Metadata only: repository contents, review
 * diffs, credentials, and approval secrets NEVER enter trigger messages.
 *
 * Delivery semantics follow the shared classification: confirmed pre-send
 * failure (retryable), 429 quota (blocked, Retry-After honored), 5xx after
 * transmission (uncertain — the message may have posted), accepted (never
 * auto-resent).
 */
import { buildMetadataOnlyEventPayload } from "../event-subscriptions.js";
import { safeOutboundPost } from "../outbound-http-policy.js";
import { eventTypeForProtocol, type ReviewerInvocation } from "../types.js";
import { retryAfterToRetryAt } from "../transports.js";
import type { ReviewerTransportAdapter, TransportDispatchContext, TransportDispatchOutcome } from "../transports.js";

export type SlackSendResult =
  | { ok: true; messageTs?: string }
  | { ok: false; ambiguous: boolean; retryable: boolean; reason: string; retryAfterHeader?: string };

/**
 * Slack Web API chat.postMessage sender through the shared egress policy
 * (allowlist, redirect rejection, bounded timeouts).
 */
export function createSlackWebApiSender(deps: {
  allowedHosts: readonly string[];
  allowLoopbackHttp?: boolean;
  resolveBotToken: () => string | undefined;
  channelId: string;
  threadTs?: string;
  fetchImpl?: typeof fetch;
}): (message: {
  text: string;
  metadata: Record<string, unknown>;
  beforeSend?: () => { ok: true } | { ok: false; code: string; reason: string };
}) => Promise<SlackSendResult> {
  return async (message) => {
    const botToken = deps.resolveBotToken();
    if (!botToken) {
      return { ok: false, ambiguous: false, retryable: false, reason: "Slack bot token is not configured." };
    }
    const res = await safeOutboundPost({
      url: "https://slack.com/api/chat.postMessage",
      policy: {
        allowedHosts: deps.allowedHosts,
        allowLoopbackHttp: deps.allowLoopbackHttp ?? false,
        timeoutMs: 15_000,
      },
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${botToken}`,
      },
      body: JSON.stringify({
        channel: deps.channelId,
        ...(deps.threadTs ? { thread_ts: deps.threadTs } : {}),
        text: message.text,
        metadata: { event_type: "kontrol_review_invocation", event_payload: message.metadata },
        unfurl_links: false,
      }),
      fetchImpl: deps.fetchImpl,
      beforeSend: message.beforeSend,
    });
    if (!res.ok) {
      // K17-012: shared ambiguous-send semantics — a post-transmission
      // server failure may have posted the message; never classify as
      // confirmed non-delivery.
      return {
        ok: false,
        ambiguous: Boolean(res.ambiguous) || res.reason.includes("timeout"),
        retryable: !res.ambiguous && !res.reason.includes("timeout"),
        reason: res.reason,
      };
    }
    if (res.status >= 200 && res.status < 300) {
      // Slack Web API returns 200 with an in-body ok:false on failure.
      let parsed: { ok?: unknown; error?: unknown; ts?: unknown } = {};
      try {
        parsed = JSON.parse(res.bodyText) as { ok?: unknown; error?: unknown; ts?: unknown };
      } catch { /* unparseable: NOT proof of delivery */ }
      if (parsed.ok !== true) {
        // K17-012: only `parsed.ok === true` plus a message timestamp is
        // positive delivery evidence. ok:false is a confirmed rejection;
        // anything else (invalid JSON, missing ok, missing ts) is UNCERTAIN —
        // the message may have posted — and must never report success.
        if (parsed.ok === false) {
          const error = typeof parsed.error === "string" ? parsed.error : "slack_api_error";
          const rateLimited = error === "rate_limited";
          return {
            ok: false,
            ambiguous: false,
            retryable: rateLimited,
            reason: `Slack API rejected the message: ${error}.`,
          };
        }
        return {
          ok: false,
          ambiguous: true,
          retryable: false,
          reason: `Slack API response does not establish delivery (HTTP ${res.status}, no ok:true acknowledgment); outcome uncertain.`,
        };
      }
      if (typeof parsed.ts !== "string" || parsed.ts.length === 0) {
        return {
          ok: false,
          ambiguous: true,
          retryable: false,
          reason: "Slack API acknowledged but returned no message timestamp; delivery cannot be established.",
        };
      }
      return { ok: true, messageTs: parsed.ts };
    }
    return {
      ok: false,
      // K17-012: 5xx after transmission is ambiguous, not retryable-as-failed.
      ambiguous: res.status >= 500,
      retryable: res.status === 429,
      reason: `Slack API returned HTTP ${res.status}.`,
      retryAfterHeader: res.responseHeaders.get("retry-after") ?? undefined,
    };
  };
}

export interface SlackTriggerConfiguration {
  installationId: string;
  slackTeamId: string;
  channelId: string;
  threadTs?: string;
  credentialRef: string;
  triggerMode: "notification_only" | "verified_agent_trigger";
}

export function validateSlackTriggerConfiguration(configuration: unknown): { ok: true } | { ok: false; error: string } {
  const cfg = configuration as Partial<SlackTriggerConfiguration> | null;
  if (!cfg || typeof cfg !== "object") return { ok: false, error: "Slack trigger configuration is required." };
  if (typeof cfg.slackTeamId !== "string" || cfg.slackTeamId.length === 0) return { ok: false, error: "slackTeamId is required." };
  if (typeof cfg.channelId !== "string" || cfg.channelId.length === 0) return { ok: false, error: "channelId is required." };
  if (typeof cfg.credentialRef !== "string" || cfg.credentialRef.length === 0) return { ok: false, error: "credentialRef is required." };
  if (cfg.triggerMode !== "notification_only" && cfg.triggerMode !== "verified_agent_trigger") {
    return { ok: false, error: "triggerMode must be notification_only or verified_agent_trigger." };
  }
  // verified_agent_trigger requires an INDEPENDENTLY established inbound-event
  // contract (signature verification + replay dedup + binding) that Kontrol
  // does not implement against Slack today: fail configuration closed.
  if (cfg.triggerMode === "verified_agent_trigger") {
    return {
      ok: false,
      error: "verified_agent_trigger requires an independently verified Slack inbound-event contract (signature verification, replay dedup, channel binding) which is not established; use notification_only.",
    };
  }
  return { ok: true };
}

export function createSlackNotificationTransport(deps: {
  send: ReturnType<typeof createSlackWebApiSender>;
}): ReviewerTransportAdapter {
  return {
    transport: "https_webhook",
    async dispatch(invocation, context?: TransportDispatchContext): Promise<TransportDispatchOutcome> {
      const timestamp = new Date().toISOString();
      const eventType = eventTypeForProtocol(invocation.protocol);
      const metadata = buildMetadataOnlyEventPayload(eventType, invocation);
      try {
        const raw = await deps.send({
          text: `Kontrol review invocation ready: ${invocation.id} (workspace ${invocation.workspaceSessionId}). Claim it through your authenticated Kontrol reviewer access.`,
          metadata,
          beforeSend: context?.revalidateAuthority,
        });
        if (!raw.ok) {
          if (raw.ambiguous) {
            return {
              status: "uncertain",
              code: "slack_delivery_ambiguous",
              reason: raw.reason,
              receipt: { transport: "https_webhook", attemptedAt: timestamp },
            };
          }
          const retryAt = retryAfterToRetryAt(raw.retryAfterHeader);
          if (raw.reason.includes("rate_limited") || raw.retryAfterHeader) {
            return {
              status: "blocked_quota",
              code: "slack_rate_limited",
              reason: `${raw.reason}${retryAt ? ` Provider instructed retry at ${retryAt}.` : ""}`,
              // K17-014: durable recovery deadline, not just prose.
              ...(retryAt ? { retryAt } : {}),
              receipt: { transport: "https_webhook", attemptedAt: timestamp },
            };
          }
          return { status: "failed", retryable: raw.retryable, reason: raw.reason };
        }
        return {
          status: "dispatched",
          receipt: {
            transport: "https_webhook",
            attemptedAt: timestamp,
            // K17-012: a Slack message timestamp is a NOTIFICATION receipt,
            // never an external execution identity. Storing it in
            // externalExecutionId would fabricate agent-execution evidence.
            ...(raw.messageTs ? { deliveryId: `slack:${raw.messageTs}` } : {}),
            detail: "Slack notification posted (notification_only: NOT evidence a hosted agent started; review not yet picked up).",
          },
        };
      } catch (error) {
        return {
          status: "uncertain",
          code: "slack_send_ambiguous",
          reason: `Ambiguous Slack send error: ${error instanceof Error ? error.message : String(error)}`,
          receipt: { transport: "https_webhook", attemptedAt: timestamp },
        };
      }
    },
  };
}
