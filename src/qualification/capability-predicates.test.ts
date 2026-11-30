// K19-009/K19-010/K19-013: capability-specific qualification predicates.
//
//   1. A scheduled-pull receipt does NOT satisfy the mcp-events capability.
//   2. A single-provider receipt does NOT satisfy provider-interchangeability.
//   3. A cross-provider receipt (distinct installations + authorized
//      replacement transaction) satisfies the interchangeability predicate.
//   4. A generic human-control receipt does not establish Workspace App
//      presentation when the deployment declares that specific surface.
//   5. A Workspace App receipt DOES satisfy the declared surface.
import assert from "node:assert/strict";
import {
  evaluateExternalReviewerCapabilityEvidence,
  evaluateHumanControlSurfaceEvidence,
} from "./operational-status.js";

// ── 1. scheduled_pull vs mcp-events ──
const scheduledPullEvidence = JSON.stringify({
  transport: "scheduled_pull",
  enrollmentId: "enr_1",
  enrollmentGeneration: 1,
});
const gap1 = evaluateExternalReviewerCapabilityEvidence(
  ["mcp-events"],
  scheduledPullEvidence,
);
assert.match(gap1 ?? "", /requires transport "mcp_events"/, "scheduled-pull receipt must not qualify mcp-events");

const mcpEventsEvidence = JSON.stringify({
  transport: "mcp_events",
  invocationMode: "event_push",
  eventTriggeredPickup: true,
  enrollmentId: "enr_2",
  enrollmentGeneration: 2,
});
assert.equal(
  evaluateExternalReviewerCapabilityEvidence(["mcp-events"], mcpEventsEvidence),
  undefined,
  "mcp-events receipt satisfies the mcp-events capability",
);

// Event-triggered predicate: an mcp_events receipt without pickup evidence fails.
const mcpEventsNoPickup = JSON.stringify({ transport: "mcp_events" });
assert.match(
  evaluateExternalReviewerCapabilityEvidence(["event_driven_review"], mcpEventsNoPickup) ?? "",
  /event-triggered pickup evidence/,
);

// K20-004: invocationMode=event_push alone is NOT execution evidence — the
// configured mechanism never substitutes for the causal delivery->claim chain.
const mcpEventsModeOnly = JSON.stringify({ transport: "mcp_events", invocationMode: "event_push" });
assert.match(
  evaluateExternalReviewerCapabilityEvidence(["event_driven_review"], mcpEventsModeOnly) ?? "",
  /causal event-triggered pickup evidence/,
  "invocation mode alone must not qualify event-triggered execution",
);
// Verifier-established causality (projected eventTriggeredPickup=true) qualifies.
const mcpEventsCausal = JSON.stringify({ transport: "mcp_events", eventTriggeredPickup: true });
assert.equal(
  evaluateExternalReviewerCapabilityEvidence(["event_driven_review"], mcpEventsCausal),
  undefined,
  "verifier-established causal pickup satisfies the event-driven capability",
);

// ── 2/3. provider-interchangeability ──
const singleProvider = JSON.stringify({
  transport: "https_webhook",
  enrollmentId: "enr_3",
  enrollmentGeneration: 3,
});
assert.match(
  evaluateExternalReviewerCapabilityEvidence(["provider-interchangeability"], singleProvider) ?? "",
  /crossProviderReplacement evidence/,
  "single-provider receipt must not qualify interchangeability",
);

const crossProvider = JSON.stringify({
  transport: "https_webhook",
  enrollmentId: "enr_4",
  enrollmentGeneration: 4,
  crossProviderReplacement: {
    round1Provider: "claude_routines",
    round2Provider: "generic_webhook",
    replacementTransactionId: "rrt_k19_cross_provider",
  },
});
assert.equal(
  evaluateExternalReviewerCapabilityEvidence(["cross_provider_continuation"], crossProvider),
  undefined,
  "cross-provider receipt satisfies interchangeability",
);

const sameProviders = JSON.stringify({
  transport: "https_webhook",
  crossProviderReplacement: {
    round1Provider: "generic_webhook",
    round2Provider: "generic_webhook",
    replacementTransactionId: "rrt_x",
  },
});
assert.match(
  evaluateExternalReviewerCapabilityEvidence(["provider-interchangeability"], sameProviders) ?? "",
  /two DISTINCT provider installations/,
  "identical providers do not prove interchangeability",
);

// ── 4/5. human-control surface specificity ──
const ownerCliReceipt = JSON.stringify({
  presentationSurface: "owner_cli",
  approveOnce: { operationConsequenceVerified: true, decisionCommittedAt: new Date().toISOString() },
  deny: { operationConsequenceVerified: true, decisionCommittedAt: new Date().toISOString() },
});
assert.match(
  evaluateHumanControlSurfaceEvidence(["workspace-app"], ownerCliReceipt) ?? "",
  /requires its own qualification/,
  "owner-CLI receipt cannot establish the Workspace App surface",
);

const workspaceAppReceipt = JSON.stringify({
  approveOnce: {
    operationConsequenceVerified: true,
    decisionCommittedAt: new Date().toISOString(),
    sawPresented: true,
    sawAcknowledged: true,
  },
  deny: {
    operationConsequenceVerified: true,
    decisionCommittedAt: new Date().toISOString(),
    sawPresented: true,
    sawAcknowledged: true,
  },
});
assert.equal(
  evaluateHumanControlSurfaceEvidence(["workspace-app"], workspaceAppReceipt),
  undefined,
  "Workspace App receipt satisfies the declared surface",
);
assert.equal(
  evaluateHumanControlSurfaceEvidence(["human-control"], ownerCliReceipt),
  undefined,
  "generic human-control accepts any presentation surface",
);

console.log("K19-009/K19-010/K19-013 capability predicates: all assertions passed");
