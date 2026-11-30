/**
 * T-002 — provider adapter registry. A code-level registry of INSTALLED
 * adapter implementations, referenced by the existing durable transport
 * configuration. This does NOT own enrollment or routing state (the durable
 * ReviewerTransportConfigRegistry and the browser provider registry keep
 * those roles).
 *
 * Unknown provider adapter IDs FAIL configuration validation instead of
 * silently degrading to generic webhooks. A provider that is documented but
 * not implemented stays visibly unavailable: it is simply not registered.
 */
import type {
  ProviderCapabilityProjection,
  ProviderConfigurationResult,
  ReviewerProviderAdapter,
  WebhookProviderAdapterId,
} from "./contracts.js";
import {
  parseChatGptTaskReceipt,
  parseClaudeRoutinesReceipt,
  parseGenericReceipt,
} from "./contracts.js";
import { buildMetadataOnlyEventPayload } from "../event-subscriptions.js";
import { validateSlackTriggerConfiguration } from "../transports/slack.js";
import type { ReviewerInvocation } from "../types.js";
import { eventTypeForProtocol } from "../types.js";

/** Generic webhook: metadata-only POST; receipt contract executionId/sessionUrl. */
const genericWebhookAdapter: ReviewerProviderAdapter = {
  id: "generic_webhook",
  version: "1.0.0",
  capabilities: {
    eventDrivenWake: true,
    scheduledPull: false,
    directExecutionTrigger: true,
    persistentContext: false,
    isolatedInvocation: true,
    externalExecutionIdentity: true,
    executionStatusLookup: false,
    cancellation: false,
    idempotency: true,
  },
  capabilityEvidence(): ProviderCapabilityProjection {
    return {
      // K17-010: the adapter code exists, but a generic webhook destination
      // cannot be assumed to honor execution semantics or idempotency keys.
      implementationSupported: true,
      providerContractVerified: false,
      installationConfigured: false,
      installationTested: false,
      operationallyQualified: false,
    };
  },
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    // K18-006: validation runs on the DURABLE configuration shape
    // (ReviewerTransportConfiguration), whose HTTPS webhook fields are
    // endpointRef/credentialRef — not the transient endpointUrl form.
    const cfg = configuration as { endpointRef?: unknown; credentialRef?: unknown } | null;
    if (!cfg || typeof cfg !== "object") {
      return { ok: false, error: "generic_webhook requires a configuration object." };
    }
    if (typeof cfg.endpointRef !== "string" || cfg.endpointRef.length === 0) {
      return { ok: false, error: "generic_webhook requires a non-empty endpointRef." };
    }
    if (typeof cfg.credentialRef !== "string" || cfg.credentialRef.length === 0) {
      return { ok: false, error: "generic_webhook requires a non-empty credentialRef." };
    }
    return { ok: true };
  },
  prepareDispatch(invocation: ReviewerInvocation, _installation, idempotencyKey) {
    const eventType = eventTypeForProtocol(invocation.protocol);
    return {
      body: JSON.stringify({ type: eventType, invocationId: invocation.id, idempotencyKey }),
      acceptedResponseSchema: "generic_receipt",
    };
  },
  normalizeResponse({ bodyText }) {
    return parseGenericReceipt(bodyText);
  },
};

/**
 * Claude Routines: routine-trigger path. A routine run ID is provider-side
 * execution ACCEPTANCE, never Kontrol review completion — the routine still
 * uses the authenticated claim/inspection/settlement protocol.
 */
const claudeRoutinesAdapter: ReviewerProviderAdapter = {
  id: "claude_routines",
  version: "1.0.0",
  capabilities: {
    eventDrivenWake: true,
    scheduledPull: false,
    directExecutionTrigger: true,
    persistentContext: false,
    isolatedInvocation: true,
    externalExecutionIdentity: true,
    executionStatusLookup: false,
    cancellation: false,
    idempotency: false,
  },
  capabilityEvidence(): ProviderCapabilityProjection {
    return {
      // K17-010: no provider-specific request contract for Claude Routines
      // has been independently verified against the real provider.
      implementationSupported: true,
      providerContractVerified: false,
      installationConfigured: false,
      installationTested: false,
      operationallyQualified: false,
    };
  },
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    // K18-006: durable configuration shape (endpointRef/credentialRef).
    const cfg = configuration as { endpointRef?: unknown; credentialRef?: unknown } | null;
    if (!cfg || typeof cfg !== "object" || typeof cfg.endpointRef !== "string" || cfg.endpointRef.length === 0) {
      return { ok: false, error: "claude_routines requires a non-empty endpointRef (verified routine-trigger contract)." };
    }
    if (typeof cfg.credentialRef !== "string" || cfg.credentialRef.length === 0) {
      return { ok: false, error: "claude_routines requires a non-empty credentialRef." };
    }
    return { ok: true };
  },
  prepareDispatch(invocation: ReviewerInvocation, _installation, idempotencyKey) {
    const eventType = eventTypeForProtocol(invocation.protocol);
    return {
      body: JSON.stringify({ type: eventType, invocationId: invocation.id, idempotencyKey }),
      acceptedResponseSchema: "claude_routines_run",
    };
  },
  normalizeResponse({ bodyText }) {
    return parseClaudeRoutinesReceipt(bodyText);
  },
};

/**
 * ChatGPT Workspace Agents receipt contract. The existence of this parser is
 * NOT evidence ChatGPT exposes an external trigger API; activation requires
 * a verified supported trigger interface (K-010/P-002).
 */
const chatgptWorkspaceAgentsAdapter: ReviewerProviderAdapter = {
  id: "chatgpt_workspace_agents",
  version: "1.0.0",
  capabilities: {
    eventDrivenWake: true,
    scheduledPull: false,
    directExecutionTrigger: true,
    persistentContext: true,
    isolatedInvocation: false,
    externalExecutionIdentity: true,
    executionStatusLookup: false,
    cancellation: false,
    idempotency: false,
  },
  capabilityEvidence(): ProviderCapabilityProjection {
    return {
      // K17-010: parser fields are not a verified external trigger API.
      implementationSupported: true,
      providerContractVerified: false,
      installationConfigured: false,
      installationTested: false,
      operationallyQualified: false,
    };
  },
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    // K18-006: durable configuration shape (endpointRef/credentialRef).
    const cfg = configuration as { endpointRef?: unknown; credentialRef?: unknown } | null;
    if (!cfg || typeof cfg !== "object" || typeof cfg.endpointRef !== "string" || cfg.endpointRef.length === 0) {
      return { ok: false, error: "chatgpt_workspace_agents requires a non-empty endpointRef (verified trigger contract)." };
    }
    if (typeof cfg.credentialRef !== "string" || cfg.credentialRef.length === 0) {
      return { ok: false, error: "chatgpt_workspace_agents requires a non-empty credentialRef." };
    }
    return { ok: true };
  },
  prepareDispatch(invocation: ReviewerInvocation, _installation, idempotencyKey) {
    const eventType = eventTypeForProtocol(invocation.protocol);
    return {
      body: JSON.stringify({ type: eventType, invocationId: invocation.id, idempotencyKey }),
      acceptedResponseSchema: "chatgpt_task_execution",
    };
  },
  normalizeResponse({ bodyText }) {
    return parseChatGptTaskReceipt(bodyText);
  },
};

/**
 * P-001: ChatGPT scheduled pull is a PULL mechanism (never claimed as
 * event-driven wake). Capability discovery for external scheduled agents runs
 * through `get_reviewer_pickup_capabilities`; the pickup itself uses the
 * authenticated claim/inspection/settlement tools.
 */
const chatgptScheduledPullAdapter: ReviewerProviderAdapter = {
  id: "chatgpt_scheduled_pull",
  version: "1.0.0",
  capabilities: {
    eventDrivenWake: false,
    scheduledPull: true,
    directExecutionTrigger: false,
    persistentContext: true,
    isolatedInvocation: false,
    externalExecutionIdentity: false,
    executionStatusLookup: false,
    cancellation: false,
    idempotency: true,
  },
  capabilityEvidence(): ProviderCapabilityProjection {
    return {
      // K17-010: pull pickup tooling exists; real hosted ChatGPT scheduled
      // pickup has not been executed against a live installation.
      implementationSupported: true,
      providerContractVerified: false,
      installationConfigured: false,
      installationTested: false,
      operationallyQualified: false,
    };
  },
  validateConfiguration(): ProviderConfigurationResult {
    // Scheduled-pull pickup binds through the durable enrollment, not a
    // provider endpoint; nothing provider-specific to validate yet.
    return { ok: true };
  },
  prepareDispatch() {
    // Pull availability requires NO outbound send.
    return { body: "{}", acceptedResponseSchema: "generic_receipt" };
  },
  normalizeResponse() {
    return {};
  },
};

/**
 * P-004: Gemini scheduled pickup mirrors the ChatGPT pull role. The Gmail
 * route is NOT event-driven Gemini execution — it is a metadata-only
 * notification adapter composed separately; this adapter never represents it.
 */
const geminiScheduledPullAdapter: ReviewerProviderAdapter = {
  id: "gemini_scheduled_pull",
  version: "1.0.0",
  capabilities: {
    eventDrivenWake: false,
    scheduledPull: true,
    directExecutionTrigger: false,
    persistentContext: true,
    isolatedInvocation: false,
    externalExecutionIdentity: false,
    executionStatusLookup: false,
    cancellation: false,
    idempotency: true,
  },
  capabilityEvidence(): ProviderCapabilityProjection {
    return {
      // K17-010: pull pickup tooling exists; real scheduled Gemini reviewer
      // execution has not been demonstrated.
      implementationSupported: true,
      providerContractVerified: false,
      installationConfigured: false,
      installationTested: false,
      operationallyQualified: false,
    };
  },
  validateConfiguration(): ProviderConfigurationResult {
    return { ok: true };
  },
  prepareDispatch() {
    return { body: "{}", acceptedResponseSchema: "generic_receipt" };
  },
  normalizeResponse() {
    return {};
  },
};

/**
 * P-005: Slack project-bound NOTIFICATION adapter. Posting a Slack message is
 * never evidence a hosted agent started; verified_agent_trigger stays
 * unavailable until an independently verified inbound-event contract exists.
 */
const slackNotificationAdapter: ReviewerProviderAdapter = {
  id: "slack_notification",
  version: "1.0.0",
  capabilities: {
    eventDrivenWake: false,
    scheduledPull: false,
    directExecutionTrigger: false,
    persistentContext: false,
    isolatedInvocation: true,
    externalExecutionIdentity: false,
    executionStatusLookup: false,
    cancellation: false,
    idempotency: true,
  },
  capabilityEvidence(): ProviderCapabilityProjection {
    return {
      // K17-010: notification posting is implemented; the Slack inbound
      // verified-agent contract is NOT established (validateConfiguration
      // rejects verified_agent_trigger).
      implementationSupported: true,
      providerContractVerified: false,
      installationConfigured: false,
      installationTested: false,
      operationallyQualified: false,
    };
  },
  // K18-004: canonical Slack Web API destination — credential authorization
  // and egress allowlisting bind to this origin, never to endpointRef.
  capabilityDestination(): string {
    return "https://slack.com/api/chat.postMessage";
  },
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    const result = validateSlackTriggerConfiguration(configuration);
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  },
  // K17-011: Slack dispatch is a Slack Web API chat.postMessage, NOT a
  // generic metadata POST — the provider adapter owns the exact request
  // schema so a Slack installation and a generic-webhook installation can
  // coexist beneath the same https_webhook transport without replacing
  // each other.
  prepareDispatch(invocation: ReviewerInvocation, _installation, idempotencyKey) {
    const eventType = eventTypeForProtocol(invocation.protocol);
    const metadata = buildMetadataOnlyEventPayload(eventType, invocation);
    return {
      // Posted to https://slack.com/api/chat.postMessage by the shared
      // transport; the bot token travels in the authorization header owned
      // by the transport's credential resolution.
      body: JSON.stringify({
        channel: (_installation.configuration as { channelId?: string }).channelId ?? "",
        ...(typeof (_installation.configuration as { threadTs?: string }).threadTs === "string"
          ? { thread_ts: (_installation.configuration as { threadTs?: string }).threadTs }
          : {}),
        text: `Kontrol review invocation ready: ${invocation.id} (workspace ${invocation.workspaceSessionId}). Claim it through your authenticated Kontrol reviewer access.`,
        metadata: { event_type: "kontrol_review_invocation", event_payload: { ...metadata, idempotencyKey } },
        unfurl_links: false,
      }),
      extraHeaders: { "x-kontrol-provider-schema": "slack_chat.postMessage" },
      acceptedResponseSchema: "generic_receipt",
      // K18-004: the canonical Slack Web API destination is declared by the
      // ADAPTER so credential authorization binds to the real destination.
      // An installation that wants Slack delivery must provision its
      // credential for https://slack.com/api/chat.postMessage — a credential
      // authorized for another origin is REJECTED before any transmission.
      destinationUrl: "https://slack.com/api/chat.postMessage",
    };
  },
  normalizeResponse({ bodyText }) {
    return parseGenericReceipt(bodyText);
  },
};

const INSTALLED_ADAPTERS: ReadonlyMap<string, ReviewerProviderAdapter> = new Map([
  [genericWebhookAdapter.id, genericWebhookAdapter],
  [claudeRoutinesAdapter.id, claudeRoutinesAdapter],
  [chatgptWorkspaceAgentsAdapter.id, chatgptWorkspaceAgentsAdapter],
  [chatgptScheduledPullAdapter.id, chatgptScheduledPullAdapter],
  [geminiScheduledPullAdapter.id, geminiScheduledPullAdapter],
  [slackNotificationAdapter.id, slackNotificationAdapter],
]);

export interface ProviderAdapterRegistry {
  /** Exact installed adapter, or undefined when the provider is unavailable. */
  get(id: string): ReviewerProviderAdapter | undefined;
  /** Fail-closed validation: unknown IDs are rejected, never defaulted. */
  validateProviderAdapterId(id: string): ProviderConfigurationResult;
  /**
   * K17-009: THE one authoritative provider/transport compatibility check.
   * Every admission path (MCP registration, MCP update, CLI, startup
   * validation, enrollment admission, dispatch-time revalidation) must call
   * this — never a local id-existence check. Rejects both unknown adapter
   * IDs and known adapters declared under an incompatible transport.
   */
  validateInstallation(input: {
    providerAdapterId: string;
    transport: "scheduled_pull" | "mcp_events" | "https_webhook" | "email_relay";
    configuration?: unknown;
  }): ProviderConfigurationResult;
  /** Bounded installed-adapter listing for diagnostics. */
  list(): Array<{ id: WebhookProviderAdapterId; version: string }>;
}

/** K17-009: provider/transport compatibility matrix (fail-closed). */
const ADAPTER_SUPPORTED_TRANSPORTS: Readonly<Record<string, readonly string[]>> = {
  generic_webhook: ["https_webhook"],
  claude_routines: ["https_webhook"],
  chatgpt_workspace_agents: ["https_webhook"],
  chatgpt_scheduled_pull: ["scheduled_pull"],
  gemini_scheduled_pull: ["scheduled_pull"],
  slack_notification: ["https_webhook"],
};

export function createProviderAdapterRegistry(): ProviderAdapterRegistry {
  return {
    get(id) {
      return INSTALLED_ADAPTERS.get(id);
    },
    validateProviderAdapterId(id) {
      if (INSTALLED_ADAPTERS.has(id)) return { ok: true };
      return {
        ok: false,
        error: `Unknown provider adapter id "${id}". Installed providers: ${[...INSTALLED_ADAPTERS.keys()].join(", ")}.`,
      };
    },
    validateInstallation({ providerAdapterId, transport, configuration }) {
      const idCheck = this.validateProviderAdapterId(providerAdapterId);
      if (!idCheck.ok) return idCheck;
      const supported = ADAPTER_SUPPORTED_TRANSPORTS[providerAdapterId] ?? [];
      if (!supported.includes(transport)) {
        return {
          ok: false,
          error: `Provider adapter "${providerAdapterId}" does not support transport "${transport}" (supported: ${supported.join(", ")}). Incompatible configurations are quarantined, not coerced.`,
        };
      }
      if (configuration !== undefined) {
        const adapter = INSTALLED_ADAPTERS.get(providerAdapterId);
        const configCheck = adapter!.validateConfiguration(configuration);
        if (!configCheck.ok) return configCheck;
      }
      return { ok: true };
    },
    list() {
      return [...INSTALLED_ADAPTERS.values()].map((adapter) => ({ id: adapter.id, version: adapter.version }));
    },
  };
}

/** Shared singleton: installed adapters are static code, one instance suffices. */
export const providerAdapterRegistry = createProviderAdapterRegistry();
