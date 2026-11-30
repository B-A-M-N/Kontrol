/**
 * Metadata-Only Email Relay Transport Adapter (K-WAKE-R2-012, K-WAKE-R2-013).
 *
 * - Supports both an injectable `sendEmail` sender AND a production HTTP email
 *   relay sender (`createHttpEmailSender`) with redirect-free egress enforcement.
 * - Distinguishes confirmed non-delivery (retryable/permanent failure) from
 *   ambiguous post-send timeout (`uncertain`).
 * - Email dispatch records `dispatched` only — NEVER `picked_up`.
 *
 * K17-013: MULTI-INSTALLATION EMAIL SUPPORT IS NOT CLAIMED. Every
 * installation currently relies on ONE global relay credential and sender
 * configuration (`KONTROL_EMAIL_RELAY_*` environment plus the "global"
 * delivery profile); installation-specific email credential and destination
 * binding is not implemented. Do not present email_relay as
 * per-installation scoped until that binding exists.
 */
import { buildMetadataOnlyEventPayload } from "../event-subscriptions.js";
import { safeOutboundPost } from "../outbound-http-policy.js";
import { eventTypeForProtocol, type ReviewerInvocation } from "../types.js";
import type { ReviewerTransportAdapter, TransportDispatchOutcome } from "../transports.js";

export type EmailSendResult =
  | { ok: true; deliveryId?: string }
  | { ok: false; ambiguous: boolean; retryable: boolean; reason: string };

export type EmailSender = (message: {
  to?: string;
  subject: string;
  body: string;
  metadata: Record<string, unknown>;
  beforeSend?: () => { ok: true } | { ok: false; code: string; reason: string };
}) => Promise<EmailSendResult | { deliveryId?: string }>;

/** Production HTTP email-service API sender (e.g. Resend/Postmark/relay endpoint). */
export function createHttpEmailSender(deps: {
  apiUrl: string;
  allowedHosts: readonly string[];
  allowLoopbackHttp?: boolean;
  resolveApiKey: () => string | undefined;
  fromAddress: string;
  defaultRecipient: string;
  fetchImpl?: typeof fetch;
}): EmailSender {
  return async (message) => {
    const apiKey = deps.resolveApiKey();
    if (!apiKey) {
      return { ok: false, ambiguous: false, retryable: false, reason: "Email relay API credential is not configured." };
    }
    const res = await safeOutboundPost({
      url: deps.apiUrl,
      policy: {
        allowedHosts: deps.allowedHosts,
        allowLoopbackHttp: deps.allowLoopbackHttp ?? false,
        timeoutMs: 15_000,
      },
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        from: deps.fromAddress,
        to: message.to ?? deps.defaultRecipient,
        subject: message.subject,
        text: message.body,
      }),
      fetchImpl: deps.fetchImpl,
      beforeSend: message.beforeSend,
    });
    if (!res.ok) {
      // K17-013: shared ambiguous-send semantics — a post-transmission
      // server failure may have delivered the email; never classify as
      // confirmed non-delivery.
      const ambiguous = Boolean(res.ambiguous) || res.reason.includes("timeout");
      return { ok: false, ambiguous, retryable: !ambiguous, reason: res.reason };
    }
    if (res.status >= 200 && res.status < 300) {
      let deliveryId: string | undefined;
      try {
        const parsed = JSON.parse(res.bodyText) as { id?: unknown; messageId?: unknown };
        if (typeof parsed.id === "string") deliveryId = parsed.id;
        else if (typeof parsed.messageId === "string") deliveryId = parsed.messageId;
      } catch { /* optional */ }
      return { ok: true, deliveryId };
    }
    return {
      ok: false,
      // K17-013: 5xx after transmission is ambiguous (the relay may have
      // accepted and queued the message); 429 is retryable per provider policy.
      ambiguous: res.status >= 500,
      retryable: res.status === 429,
      reason: `Email relay returned HTTP ${res.status}.`,
    };
  };
}

export function createEmailRelayTransport(deps: {
  sendEmail: EmailSender;
  resolveRecipient?: (invocation: ReviewerInvocation) => string | undefined;
}): ReviewerTransportAdapter {
  return {
    transport: "email_relay",
    async dispatch(invocation, context): Promise<TransportDispatchOutcome> {
      const timestamp = new Date().toISOString();
      const eventType = eventTypeForProtocol(invocation.protocol);
      const metadata = buildMetadataOnlyEventPayload(eventType, invocation);
      try {
        const raw = await deps.sendEmail({
          to: deps.resolveRecipient?.(invocation),
          subject: `[Kontrol] ${eventType} (${invocation.id})`,
          body: `Kontrol external reviewer invocation ready.\ninvocationId=${invocation.id}\nworkspaceId=${invocation.workspaceSessionId}\nprotocol=${invocation.protocol}`,
          metadata,
          beforeSend: context?.revalidateAuthority,
        });
        if ("ok" in raw && raw.ok === false) {
          if (raw.ambiguous) {
            return {
              status: "uncertain",
              code: "email_delivery_ambiguous",
              reason: raw.reason,
              receipt: { transport: "email_relay", attemptedAt: timestamp },
            };
          }
          return { status: "failed", retryable: raw.retryable, reason: raw.reason };
        }
        const deliveryId = "deliveryId" in raw ? raw.deliveryId : undefined;
        return {
          status: "dispatched",
          receipt: {
            transport: "email_relay",
            attemptedAt: timestamp,
            ...(deliveryId ? { deliveryId } : {}),
            detail: "Email relay dispatched (transport evidence only; review not yet picked up).",
          },
        };
      } catch (error) {
        return {
          status: "uncertain",
          code: "email_send_ambiguous",
          reason: `Ambiguous email relay error: ${error instanceof Error ? error.message : String(error)}`,
          receipt: { transport: "email_relay", attemptedAt: timestamp },
        };
      }
    },
  };
}
