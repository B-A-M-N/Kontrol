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
  ProviderConfigurationResult,
  ReviewerProviderAdapter,
  WebhookProviderAdapterId,
} from "./contracts.js";
import {
  parseChatGptTaskReceipt,
  parseClaudeRoutinesReceipt,
  parseGenericReceipt,
} from "./contracts.js";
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
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    const cfg = configuration as { endpointUrl?: unknown } | null;
    if (!cfg || typeof cfg !== "object" || typeof cfg.endpointUrl !== "string" || cfg.endpointUrl.length === 0) {
      return { ok: false, error: "generic_webhook requires a non-empty endpointUrl." };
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
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    const cfg = configuration as { endpointUrl?: unknown } | null;
    if (!cfg || typeof cfg !== "object" || typeof cfg.endpointUrl !== "string" || cfg.endpointUrl.length === 0) {
      return { ok: false, error: "claude_routines requires a non-empty endpointUrl (verified routine-trigger contract)." };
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
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    const cfg = configuration as { endpointUrl?: unknown } | null;
    if (!cfg || typeof cfg !== "object" || typeof cfg.endpointUrl !== "string" || cfg.endpointUrl.length === 0) {
      return { ok: false, error: "chatgpt_workspace_agents requires a non-empty endpointUrl (verified trigger contract)." };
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
  validateConfiguration(configuration: unknown): ProviderConfigurationResult {
    const result = validateSlackTriggerConfiguration(configuration);
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  },
  prepareDispatch() {
    return { body: "{}", acceptedResponseSchema: "generic_receipt" };
  },
  normalizeResponse() {
    return {};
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
  /** Bounded installed-adapter listing for diagnostics. */
  list(): Array<{ id: WebhookProviderAdapterId; version: string }>;
}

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
    list() {
      return [...INSTALLED_ADAPTERS.values()].map((adapter) => ({ id: adapter.id, version: adapter.version }));
    },
  };
}

/** Shared singleton: installed adapters are static code, one instance suffices. */
export const providerAdapterRegistry = createProviderAdapterRegistry();
