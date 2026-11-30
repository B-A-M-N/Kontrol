/**
 * P-007 — interchangeable cloud-model invocation seam for the durable
 * supervisor. Built ON the existing foundation (supervisor-runtime evaluation
 * events, packet builder, cloudSupervisorDecision schema, deterministic
 * Kontrol authority): this module owns NOTHING about review invocations,
 * mission completion, or retry budgets — it only normalizes "invoke a cloud
 * model with a bounded packet and validate the structured decision".
 *
 * Invariants:
 * - The model NEVER applies its own decision: every returned decision is
 *   validated by parseCloudSupervisorDecision and applied (or rejected) by
 *   Kontrol's deterministic authority.
 * - Unknown provider execution outcomes are surfaced as reconcileable
 *   uncertainty, never silently retried.
 * - Any conforming model provider (OpenAI Responses API today, others later)
 *   plugs in behind the same interface.
 */
import { parseCloudSupervisorDecision, CLOUD_SUPERVISOR_DECISION_JSON_SCHEMA, CLOUD_SUPERVISOR_PROMPT_SCHEMA_VERSION } from "./schema.js";
import type { CloudSupervisorDecision } from "./types.js";

/** Bounded evaluation packet handed to the model provider. */
export interface SupervisorEvaluationPacket {
  packetSha256: string;
  promptSchemaVersion: typeof CLOUD_SUPERVISOR_PROMPT_SCHEMA_VERSION;
  /** Exact mission/work-session evidence projection (already bounded upstream). */
  material: string;
  prompt: string;
}

export type CloudSupervisorProviderResult =
  | { ok: true; decision: CloudSupervisorDecision; providerExecutionId?: string }
  | {
    ok: false;
    code:
      | "provider_unconfigured"
      | "provider_unavailable"
      | "provider_response_invalid"
      | "provider_execution_ambiguous";
    message: string;
    /** Present when the provider may have started/finished execution but the outcome is unknown. */
    reconcileRequired?: boolean;
    providerExecutionId?: string;
  };

/** Structured-output contract every conforming provider must honor. */
export const CLOUD_SUPERVISOR_OUTPUT_CONTRACT = {
  name: "cloud_supervisor_decision",
  strict: true as const,
  schema: CLOUD_SUPERVISOR_DECISION_JSON_SCHEMA,
};

export interface CloudSupervisorModelProvider {
  readonly id: string;
  readonly version: string;
  /** Invoke the model; the implementation MUST request the structured-output contract. */
  invoke(input: {
    packet: SupervisorEvaluationPacket;
    idempotencyKey: string;
    timeoutMs: number;
  }): Promise<CloudSupervisorProviderResult>;
}

/**
 * Validate a raw provider response against the strict decision schema.
 * Shared by every provider adapter: a response that fails validation is
 * provider_response_invalid — never a Kontrol decision.
 */
export function validateProviderDecision(raw: unknown, providerExecutionId?: string): CloudSupervisorProviderResult {
  const parsed = parseCloudSupervisorDecision(raw);
  if (!parsed.ok) {
    return { ok: false, code: "provider_response_invalid", message: parsed.message, ...(providerExecutionId ? { providerExecutionId } : {}) };
  }
  return { ok: true, decision: parsed.decision, ...(providerExecutionId ? { providerExecutionId } : {}) };
}

/**
 * OpenAI Responses API adapter (structured outputs). The actual network call
 * is injected so the seam stays testable and the egress policy stays in the
 * caller's hands.
 */
export function createOpenAiResponsesProvider(deps: {
  apiKey: () => string | undefined;
  model: string;
  fetchImpl?: typeof fetch;
  /** Injected for tests; defaults to the real Responses API endpoint. */
  endpointUrl?: string;
}): CloudSupervisorModelProvider {
  return {
    id: "openai_responses",
    version: "1.0.0",
    async invoke({ packet, idempotencyKey, timeoutMs }) {
      const key = deps.apiKey();
      if (!key) {
        return { ok: false as const, code: "provider_unconfigured" as const, message: "Cloud supervisor model provider is not configured (no API key)." };
      }
      const endpoint = deps.endpointUrl ?? "https://api.openai.com/v1/responses";
      try {
        const res = await (deps.fetchImpl ?? fetch)(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${key}`,
            "idempotency-key": idempotencyKey,
          },
          body: JSON.stringify({
            model: deps.model,
            instructions: packet.prompt,
            input: packet.material,
            text: { format: { type: "json_schema", ...CLOUD_SUPERVISOR_OUTPUT_CONTRACT } },
            timeout_ms: timeoutMs,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 401 || res.status === 403) {
          return { ok: false as const, code: "provider_unconfigured" as const, message: `Cloud model provider rejected the credential (HTTP ${res.status}).` };
        }
        if (res.status === 429) {
          return { ok: false as const, code: "provider_unavailable" as const, message: "Cloud model provider is rate limited; retry later per provider policy." };
        }
        if (res.status >= 500) {
          // The provider may have executed; never silently retried.
          return { ok: false as const, code: "provider_execution_ambiguous" as const, reconcileRequired: true, message: `Cloud model provider returned HTTP ${res.status}; execution outcome is uncertain.` };
        }
        if (res.status < 200 || res.status >= 300) {
          return { ok: false as const, code: "provider_unavailable" as const, message: `Cloud model provider returned HTTP ${res.status}.` };
        }
        const bodyText = await res.text();
        const body = JSON.parse(bodyText || "{}") as {
          id?: unknown;
          output_text?: unknown;
          output?: Array<{ content?: Array<{ text?: unknown }> }>;
        };
        const providerExecutionId = typeof body.id === "string" ? body.id : undefined;
        const text = typeof body.output_text === "string"
          ? body.output_text
          : body.output?.flatMap((entry) => entry.content ?? [])
            .map((content) => (typeof content.text === "string" ? content.text : ""))
            .join("") ?? "";
        if (!text) {
          return { ok: false as const, code: "provider_response_invalid" as const, message: "Cloud model provider returned no structured text.", ...(providerExecutionId ? { providerExecutionId } : {}) };
        }
        return validateProviderDecision(JSON.parse(text), providerExecutionId);
      } catch (error) {
        return {
          ok: false as const,
          code: "provider_execution_ambiguous" as const,
          reconcileRequired: true,
          message: `Ambiguous cloud model provider error: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  };
}

// Re-exported for packet producers wiring the provider seam.
export { CLOUD_SUPERVISOR_PROMPT_SCHEMA_VERSION } from "./schema.js";
