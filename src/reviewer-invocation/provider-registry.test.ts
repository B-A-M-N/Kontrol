/**
 * T-001..T-003 — provider adapter contracts, registry, and webhook
 * provider-specific response extraction:
 * 1. Installed adapters declare explicit capabilities and versions.
 * 2. Unknown provider adapter IDs FAIL configuration validation (never
 *    silently default to generic webhooks).
 * 3. Receipt normalization is provider-specific (claude_routines,
 *    chatgpt_workspace_agents, generic) and matches the legacy parsing
 *    exactly (compatibility with existing dispatch receipts).
 * 4. The webhook transport delegates receipt extraction to the registry.
 *
 * Run: npx tsx src/reviewer-invocation/provider-registry.test.ts
 */
import assert from "node:assert/strict";
import { createProviderAdapterRegistry, providerAdapterRegistry } from "./providers/registry.js";
import { parseGenericReceipt, parseClaudeRoutinesReceipt, parseChatGptTaskReceipt } from "./providers/contracts.js";

// ── 1. Installed adapters with explicit capabilities ──
{
  const registry = createProviderAdapterRegistry();
  const installed = registry.list();
  assert.deepEqual(
    installed.map((entry) => entry.id).sort(),
    ["chatgpt_scheduled_pull", "chatgpt_workspace_agents", "claude_routines", "gemini_scheduled_pull", "generic_webhook", "slack_notification"],
  );
  // P-001/P-004: scheduled-pull adapters are PULL-only — never event-driven.
  const chatgptPull = registry.get("chatgpt_scheduled_pull")!;
  assert.equal(chatgptPull.capabilities.scheduledPull, true);
  assert.equal(chatgptPull.capabilities.eventDrivenWake, false, "scheduled ChatGPT pickup is NOT event-driven wake");
  const geminiPull = registry.get("gemini_scheduled_pull")!;
  assert.equal(geminiPull.capabilities.scheduledPull, true);
  assert.equal(geminiPull.capabilities.eventDrivenWake, false, "scheduled Gemini pickup is NOT event-driven wake");
  // P-005: Slack notification is notification-only.
  const slack = registry.get("slack_notification")!;
  assert.equal(slack.capabilities.directExecutionTrigger, false, "Slack notification never proves agent execution");
  assert.equal(slack.capabilities.eventDrivenWake, false);
  // verified_agent_trigger fails configuration closed.
  const badSlack = slack.validateConfiguration({
    installationId: "i", slackTeamId: "T1", channelId: "C1", credentialRef: "c", triggerMode: "verified_agent_trigger",
  });
  assert.equal(badSlack.ok, false, "verified_agent_trigger is refused without an inbound-event contract");
  const goodSlack = slack.validateConfiguration({
    installationId: "i", slackTeamId: "T1", channelId: "C1", credentialRef: "c", triggerMode: "notification_only",
  });
  assert.equal(goodSlack.ok, true);

  for (const { id } of installed) {
    const adapter = registry.get(id)!;
    assert.ok(adapter.version, `${id} declares a version`);
    assert.ok(typeof adapter.capabilities.eventDrivenWake === "boolean", `${id} declares capabilities`);
    assert.equal(typeof adapter.validateConfiguration, "function");
    assert.equal(typeof adapter.prepareDispatch, "function");
    assert.equal(typeof adapter.normalizeResponse, "function");
  }
  const generic = registry.get("generic_webhook")!;
  assert.equal(generic.capabilities.idempotency, true, "generic webhook honors idempotency keys");
  const claude = registry.get("claude_routines")!;
  assert.equal(claude.capabilities.executionStatusLookup, false, "claude routines has no status lookup contract");
  assert.equal(claude.capabilities.cancellation, false, "claude routines has no cancellation contract");
}

// ── 2. Unknown adapter IDs fail closed ──
{
  const result = providerAdapterRegistry.validateProviderAdapterId("totally_unknown_provider");
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Unknown provider adapter id/);
  assert.match(result.error ?? "", /generic_webhook/, "the error lists the installed providers");
  assert.equal(providerAdapterRegistry.get("totally_unknown_provider"), undefined, "unknown adapters resolve to nothing");
  assert.equal(providerAdapterRegistry.validateProviderAdapterId("generic_webhook").ok, true);
  assert.equal(providerAdapterRegistry.validateProviderAdapterId("claude_routines").ok, true);
  assert.equal(providerAdapterRegistry.validateProviderAdapterId("chatgpt_workspace_agents").ok, true);
}

// ── 3. Provider-specific receipt normalization (legacy-compatible) ──
{
  // Claude Routines.
  const claude = parseClaudeRoutinesReceipt(JSON.stringify({ routine_run_id: "run-123", session_url: "https://claude.example/run/123" }));
  assert.equal(claude.externalExecutionId, "run-123");
  assert.equal(claude.externalSessionUrl, "https://claude.example/run/123");

  // ChatGPT task execution.
  const chatgpt = parseChatGptTaskReceipt(JSON.stringify({ task_execution_id: "task-9", task_url: "https://chatgpt.example/tasks/9" }));
  assert.equal(chatgpt.externalExecutionId, "task-9");
  assert.equal(chatgpt.externalSessionUrl, "https://chatgpt.example/tasks/9");

  // Generic contract only.
  const generic = parseGenericReceipt(JSON.stringify({ executionId: "exec-1", sessionUrl: "https://x.example/s/1" }));
  assert.equal(generic.externalExecutionId, "exec-1");
  assert.equal(generic.externalSessionUrl, "https://x.example/s/1");
  // Generic does NOT read provider-specific fields.
  const genericStrict = parseGenericReceipt(JSON.stringify({ routine_run_id: "run-123" }));
  assert.equal(genericStrict.externalExecutionId, undefined, "generic contract does not read claude fields");

  // Malformed JSON is a non-result, never a throw.
  assert.deepEqual(parseGenericReceipt("not json"), {});
  assert.deepEqual(parseClaudeRoutinesReceipt(""), {});
}

// ── 4. Registry normalization equals the legacy parser output ──
{
  const registry = createProviderAdapterRegistry();
  const claudeViaRegistry = registry.get("claude_routines")!.normalizeResponse({
    status: 200,
    bodyText: JSON.stringify({ routine_run_id: "run-abc" }),
  });
  assert.equal(claudeViaRegistry.externalExecutionId, "run-abc");
  const chatgptViaRegistry = registry.get("chatgpt_workspace_agents")!.normalizeResponse({
    status: 200,
    bodyText: JSON.stringify({ task_execution_id: "task-7", task_url: "u" }),
  });
  assert.equal(chatgptViaRegistry.externalExecutionId, "task-7");
  assert.equal(chatgptViaRegistry.externalSessionUrl, "u");
}

console.log("provider-registry.test.ts: all assertions passed");
