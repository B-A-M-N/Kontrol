/**
 * P-007 — cloud supervisor model-provider seam:
 * 1. Unconfigured provider fails closed (provider_unconfigured).
 * 2. A valid structured response validates through the strict schema.
 * 3. An invalid structured response is provider_response_invalid — never a
 *    Kontrol decision.
 * 4. A 5xx is provider_execution_ambiguous with reconcileRequired — never
 *    silently retried.
 * 5. The deterministic authority boundary: this seam returns decisions; it
 *    never applies them.
 *
 * Run: npx tsx src/supervisor-model/provider.test.ts
 */
import assert from "node:assert/strict";
import { createOpenAiResponsesProvider, validateProviderDecision, CLOUD_SUPERVISOR_OUTPUT_CONTRACT } from "./provider.js";

const PACKET = {
  packetSha256: "a".repeat(64),
  promptSchemaVersion: "v1" as const,
  material: "bounded evaluation material",
  prompt: "Decide the next supervisor action.",
};

const VALID_DECISION = {
  decision: "correction_pending",
  summary: "Checkpoint drifted from the contract; request targeted fixes.",
  reasons: ["Submission 2 is missing the regression test for the retry timer."],
  findings: [],
  workOrder: {
    objectiveForThisTurn: "Add the retry-timer regression test and rerun the focused suite.",
    requiredFindingIds: [],
    acceptanceCriterionIds: [],
    requiredActions: ["Add regression test", "Run focused suite"],
    prohibitedActions: [],
    requiredVerification: [],
    expectedDeliverables: [],
    contextReferences: [],
  },
  routing: undefined,
  requestedVerification: [],
  uncertainty: [],
};

// ── 1. Unconfigured fails closed ──
{
  const provider = createOpenAiResponsesProvider({ apiKey: () => undefined, model: "gpt-test" });
  const result = await provider.invoke({ packet: PACKET, idempotencyKey: "idem-1", timeoutMs: 5_000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, "provider_unconfigured");
}

// ── 2. Valid structured response validates ──
{
  const provider = createOpenAiResponsesProvider({
    apiKey: () => "key",
    model: "gpt-test",
    fetchImpl: (async () => new Response(
      JSON.stringify({ id: "resp_1", output_text: JSON.stringify(VALID_DECISION) }),
      { status: 200 },
    )) as typeof fetch,
  });
  const result = await provider.invoke({ packet: PACKET, idempotencyKey: "idem-2", timeoutMs: 5_000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.decision.decision, "correction_pending");
  assert.equal(result.providerExecutionId, "resp_1");
}

// ── 3. Invalid structured response is rejected, never applied ──
{
  const provider = createOpenAiResponsesProvider({
    apiKey: () => "key",
    model: "gpt-test",
    fetchImpl: (async () => new Response(
      JSON.stringify({ id: "resp_2", output_text: JSON.stringify({ decision: "not_a_real_decision", summary: "x", reasons: [], findings: [], uncertainty: [] }) }),
      { status: 200 },
    )) as typeof fetch,
  });
  const result = await provider.invoke({ packet: PACKET, idempotencyKey: "idem-3", timeoutMs: 5_000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, "provider_response_invalid");
}

// ── 4. 5xx is ambiguous and reconcile-required ──
{
  const provider = createOpenAiResponsesProvider({
    apiKey: () => "key",
    model: "gpt-test",
    fetchImpl: (async () => new Response("boom", { status: 502 })) as typeof fetch,
  });
  const result = await provider.invoke({ packet: PACKET, idempotencyKey: "idem-4", timeoutMs: 5_000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, "provider_execution_ambiguous");
  assert.equal(result.reconcileRequired, true, "unknown provider execution outcomes are reconcileable, never retried blindly");
}

// ── 5. validateProviderDecision is the shared strict gate ──
{
  const ok = validateProviderDecision(VALID_DECISION, "resp_3");
  assert.equal(ok.ok, true);
  const bad = validateProviderDecision({ decision: "awaiting_human", summary: "", reasons: [], findings: [], uncertainty: [] });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "provider_response_invalid");
  assert.ok(CLOUD_SUPERVISOR_OUTPUT_CONTRACT.strict, "the structured-output contract is strict");
}

console.log("supervisor-model/provider.test.ts: all assertions passed");
