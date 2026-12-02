/**
 * T-001 — provider adapter contracts. Provider identity is SEPARATE from
 * transport identity: a provider adapter prepares and interprets
 * provider-specific requests; the transport performs delivery; the broker
 * retains authority and state transitions. Provider adapters NEVER commit
 * feedback, grant approvals, mutate worker continuation state, or own
 * mission completion.
 *
 * Capability declarations are explicit. Unknown provider adapter IDs fail
 * configuration validation — they never silently become generic webhooks.
 * A provider documented but not implemented here stays visibly unavailable.
 */
import type { ReviewerInvocation } from "../types.js";
import type { ProviderDispatchBlocker } from "../transports.js";

/** T-003: supported receipt providers for webhook-style transports. */
export type WebhookProviderAdapterId =
  | "generic_webhook"
  | "claude_routines"
  | "chatgpt_workspace_agents"
  | "chatgpt_scheduled_pull"
  | "gemini_scheduled_pull"
  | "slack_notification";

export interface ReviewerProviderCapabilities {
  /** Provider can be woken by an event push (webhook/event callback). */
  eventDrivenWake: boolean;
  /** Provider operates through scheduled pull pickup only. */
  scheduledPull: boolean;
  /** Provider invocation directly starts an external agent execution. */
  directExecutionTrigger: boolean;
  /** Provider keeps durable conversation context across invocations. */
  persistentContext: boolean;
  /** Each invocation is isolated from prior provider context. */
  isolatedInvocation: boolean;
  /** Provider returns a verifiable external execution identity. */
  externalExecutionIdentity: boolean;
  /** Provider supports looking up execution status after acceptance. */
  executionStatusLookup: boolean;
  /** Provider supports cancelling a started execution. */
  cancellation: boolean;
  /** Provider honors idempotency keys for duplicate suppression. */
  idempotency: boolean;
}

/**
 * K17-010: implementation capability is NOT provider evidence. A static
 * boolean declaration says what the adapter code supports; only independently
 * verified evidence says what a real provider/installation honors. Diagnostics
 * and qualification must project BOTH, and unsupported provider APIs stay
 * `providerContractVerified: false` rather than silently claimed.
 */
export interface ProviderCapabilityProjection {
  implementationSupported: boolean;
  providerContractVerified: boolean;
  installationConfigured: boolean;
  installationTested: boolean;
  operationallyQualified: boolean;
}

export interface ProviderConfigurationResult {
  ok: boolean;
  /** Rejected configuration reason (fail-closed). */
  error?: string;
}

export interface PreparedProviderDispatch {
  /** Exact documented provider request body. */
  body: string;
  /** Credential placement/type is a provider contract. */
  authHeader?: string;
  extraHeaders?: Record<string, string>;
  /** Normalized accepted-response schema identifier. */
  acceptedResponseSchema: "generic_receipt" | "claude_routines_run" | "chatgpt_task_execution";
  /**
   * K18-004: the EXACT outbound destination for this prepared dispatch.
   * Credential authorization, egress policy, and send-boundary revalidation
   * all bind to THIS URL — never to an installation's endpointRef when the
   * provider adapter redirects delivery elsewhere (e.g. Slack Web API).
   * Adapters that post to the configured endpoint may omit this; the
   * transport then uses the installation endpoint.
   */
  destinationUrl?: string;
}

export interface ProviderDispatchResult {
  externalExecutionId?: string;
  externalSessionUrl?: string;
  /** Explicitly unsupported provider capabilities discovered at response time. */
  unsupported?: string[];
  blocker?: ProviderDispatchBlocker;
}

export interface ProviderInstallation {
  /** Durable installation/enrollment identity (correlation only). */
  installationId: string;
  providerAdapterId: WebhookProviderAdapterId;
  /** Provider-specific configuration previously validated. */
  configuration: Record<string, unknown>;
}

export interface ReviewerProviderAdapter {
  readonly id: WebhookProviderAdapterId;
  readonly version: string;
  readonly capabilities: ReviewerProviderCapabilities;
  /** E26-001: Explicitly declared unsupported provider capabilities (never inferred as supported). */
  readonly unsupportedCapabilities: readonly string[];

  /**
   * K17-010: separate evidence projection. `providerContractVerified` is true
   * ONLY when the provider's external trigger/execution contract has been
   * independently verified against the real provider — not from parser
   * fields, generic request bodies, or accepted HTTP responses.
   */
  capabilityEvidence(): ProviderCapabilityProjection;

  /**
   * K18-004: the adapter's canonical outbound destination, when delivery
   * does not go to the installation's configured endpoint (e.g. Slack Web
   * API). Credential authorization, egress allowlisting, and send-boundary
   * revalidation bind to THIS origin — a credential provisioned for a
   * different origin is rejected before any transmission.
   */
  capabilityDestination?(): string | undefined;

  validateConfiguration(configuration: unknown): ProviderConfigurationResult;

  prepareDispatch(
    invocation: ReviewerInvocation,
    installation: ProviderInstallation,
    idempotencyKey: string,
  ): PreparedProviderDispatch;

  normalizeResponse(response: { status: number; bodyText: string }): ProviderDispatchResult;
}

/** Generic webhook receipt contract: only `executionId` and `sessionUrl`. */
export function parseGenericReceipt(bodyText: string): ProviderDispatchResult {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    return {};
  }
  if (!json || typeof json !== "object") return {};
  return {
    ...(typeof json.executionId === "string" ? { externalExecutionId: json.executionId } : {}),
    ...(typeof json.sessionUrl === "string" ? { externalSessionUrl: json.sessionUrl } : {}),
  };
}

export function parseClaudeRoutinesReceipt(bodyText: string): ProviderDispatchResult {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    return {};
  }
  if (!json || typeof json !== "object") return {};
  return {
    ...(typeof json.routine_run_id === "string" ? { externalExecutionId: json.routine_run_id } : {}),
    ...(typeof json.session_url === "string" ? { externalSessionUrl: json.session_url } : {}),
  };
}

export function parseChatGptTaskReceipt(bodyText: string): ProviderDispatchResult {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    return {};
  }
  if (!json || typeof json !== "object") return {};
  return {
    ...(typeof json.task_execution_id === "string" ? { externalExecutionId: json.task_execution_id } : {}),
    ...(typeof json.task_url === "string" ? { externalSessionUrl: json.task_url } : {}),
  };
}
