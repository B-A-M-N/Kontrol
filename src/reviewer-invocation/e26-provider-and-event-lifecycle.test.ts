/**
 * E26-001 through E26-005 & O25 §5.1 / EXT-01 / EXT-02 — Provider Capability
 * Matrix, 5-Stage Activation Separation, Authoritative Event Coverage,
 * Capability-Aware Routing, and External Host Tool Surface Comparison.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTHORITATIVE_EVENT_COVERAGE_MATRIX,
  compareExternalHostToolSurface,
  projectInvocationActivationStages,
} from "./event-classification.js";
import { MCP_REVIEWER_EVENT_CATALOG } from "./event-subscriptions.js";
import {
  buildProviderCapabilityMatrix,
  evaluateWorkflowRoutingCapability,
  providerAdapterRegistry,
} from "./providers/registry.js";
import type { ReviewerInvocation } from "./types.js";

function makeInvocation(overrides: Partial<ReviewerInvocation> = {}): ReviewerInvocation {
  const now = new Date().toISOString();
  return {
    id: "inv_e26_1",
    routeId: "route_1",
    routeEpoch: 1,
    resourceKind: "review",
    resourceId: "sub_1",
    resourceRevision: 1,
    workSessionId: "wsess_1",
    workspaceSessionId: "ws_1",
    submissionId: "sub_1",
    reviewEpoch: 1,
    protocol: "kontrol.review-browser-prompt.v1",
    purpose: "review_loop",
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
    state: "pending",
    revision: 0,
    claimGeneration: 0,
    recoveryAttempts: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("E26 Provider Trigger Contracts, Event Lifecycle & External Tool Surface", () => {
  it("E26-001: provider capability matrix declares honest verification status and explicit unsupported capabilities", () => {
    const matrix = buildProviderCapabilityMatrix();
    const ids = matrix.map((m) => m.providerId);
    for (const expected of [
      "generic_webhook",
      "claude_routines",
      "chatgpt_workspace_agents",
      "chatgpt_scheduled_pull",
      "gemini_scheduled_pull",
      "slack_notification",
      "chatgpt_dots",
      "muse",
    ]) {
      assert.ok(ids.includes(expected), `matrix must include ${expected}`);
    }

    // No adapter may fabricate providerContractVerified: true from response parsers
    for (const entry of matrix) {
      assert.equal(entry.evidence.providerContractVerified, false, `${entry.providerId} must not claim unverified provider contract`);
      assert.equal(entry.evidence.operationallyQualified, false, `${entry.providerId} must not claim operational qualification statically`);
      assert.ok(entry.unsupportedCapabilities.length > 0, `${entry.providerId} must explicitly declare unsupported capabilities`);
    }

    const claude = providerAdapterRegistry.get("claude_routines")!;
    const claudeRes = claude.normalizeResponse({ status: 200, bodyText: JSON.stringify({ routine_run_id: "rr_1" }) });
    assert.equal(claudeRes.externalExecutionId, "rr_1");
    assert.ok(claudeRes.unsupported?.includes("execution_status_lookup"));
    assert.ok(claudeRes.unsupported?.includes("cancellation"));

    const dots = matrix.find((m) => m.providerId === "chatgpt_dots")!;
    assert.equal(dots.installed, false);
    const muse = matrix.find((m) => m.providerId === "muse")!;
    assert.equal(muse.installed, false);
  });

  it("E26-002: strictly separates eventEmitted, transportAccepted, providerExecutionAccepted, reviewerClaimed, and reviewerSettled", () => {
    // Stage 1 only
    const s1 = projectInvocationActivationStages({ invocation: makeInvocation() });
    assert.equal(s1.eventEmitted, true);
    assert.equal(s1.transportAccepted, false);
    assert.equal(s1.providerExecutionAccepted, false);
    assert.equal(s1.reviewerClaimed, false);
    assert.equal(s1.reviewerSettled, false);

    // Stage 2: HTTP 200 transport acceptance alone NEVER implies provider execution, claim, or settlement
    const s2 = projectInvocationActivationStages({
      invocation: makeInvocation({
        state: "dispatched",
        dispatchedAt: new Date().toISOString(),
        deliveryReceipt: { transport: "https_webhook", attemptedAt: new Date().toISOString(), httpStatus: 200 },
      }),
    });
    assert.equal(s2.transportAccepted, true);
    assert.equal(s2.providerExecutionAccepted, false, "HTTP 200 alone must NOT imply provider execution acceptance");
    assert.equal(s2.reviewerClaimed, false);
    assert.equal(s2.reviewerSettled, false);

    // Notification-only adapter (slack_notification) NEVER establishes providerExecutionAccepted even if receipt has an id
    const slackCaps = providerAdapterRegistry.get("slack_notification")!.capabilities;
    const sSlack = projectInvocationActivationStages({
      invocation: makeInvocation({
        state: "dispatched",
        externalExecutionId: "slack-ts-1234",
        dispatchedAt: new Date().toISOString(),
        deliveryReceipt: { transport: "https_webhook", attemptedAt: new Date().toISOString(), httpStatus: 200, externalExecutionId: "slack-ts-1234" },
      }),
      adapterCapabilities: slackCaps,
      providerContractVerified: true,
    });
    assert.equal(sSlack.transportAccepted, true);
    assert.equal(sSlack.providerExecutionAccepted, false, "Slack notification must NEVER imply autonomous provider execution");

    // Stage 3 -> 4 -> 5 progression for verified directExecutionTrigger adapter with qualifying receipt
    const directCaps = providerAdapterRegistry.get("generic_webhook")!.capabilities;
    const s3Unverified = projectInvocationActivationStages({
      invocation: makeInvocation({
        state: "accepted",
        externalExecutionId: "exec-42",
        acceptedAt: new Date().toISOString(),
        deliveryReceipt: { transport: "https_webhook", attemptedAt: new Date().toISOString(), httpStatus: 200, externalExecutionId: "exec-42" },
      }),
      adapterCapabilities: directCaps,
      providerContractVerified: false,
    });
    assert.equal(s3Unverified.providerExecutionAccepted, false, "unverified provider contract must not claim providerExecutionAccepted");

    const s3 = projectInvocationActivationStages({
      invocation: makeInvocation({
        state: "accepted",
        externalExecutionId: "exec-42",
        acceptedAt: new Date().toISOString(),
        deliveryReceipt: { transport: "https_webhook", attemptedAt: new Date().toISOString(), httpStatus: 200, externalExecutionId: "exec-42" },
      }),
      adapterCapabilities: directCaps,
      providerContractVerified: true,
    });
    assert.equal(s3.providerExecutionAccepted, true);
    assert.equal(s3.reviewerClaimed, false);
    assert.equal(s3.reviewerSettled, false);

    const s5 = projectInvocationActivationStages({
      invocation: makeInvocation({
        state: "settled",
        externalExecutionId: "exec-42",
        acceptedAt: new Date().toISOString(),
        deliveryReceipt: { transport: "https_webhook", attemptedAt: new Date().toISOString(), httpStatus: 200, externalExecutionId: "exec-42" },
        pickedUpAt: new Date().toISOString(),
        claimGeneration: 1,
        claimedByEnrollmentId: "enr_1",
        settledAt: new Date().toISOString(),
      }),
      adapterCapabilities: directCaps,
      providerContractVerified: true,
    });
    assert.equal(s5.reviewerClaimed, true);
    assert.equal(s5.reviewerSettled, true);
  });

  it("E26-003 & E26-005 & O26-004: authoritative event coverage matrix & MCP Events catalog preserve action/lifecycle/exception boundaries", () => {
    // All 9 external events exist (4 action + 3 exception + 2 lifecycle)
    assert.equal(MCP_REVIEWER_EVENT_CATALOG.length, 9);
    const approvalEntry = MCP_REVIEWER_EVENT_CATALOG.find((e) => e.eventType === "approval.attention_required")!;
    assert.equal(approvalEntry.classification, "action");
    assert.equal(approvalEntry.wakesReviewer, false, "human approval attention must NEVER wake autonomous reviewer");

    for (const entry of MCP_REVIEWER_EVENT_CATALOG) {
      if (entry.classification === "lifecycle" || entry.classification === "exception") {
        assert.equal(entry.wakesReviewer, false, `catalog passive/exception event ${entry.eventType} must not auto-wake reviewer`);
      }
    }
    for (const entry of AUTHORITATIVE_EVENT_COVERAGE_MATRIX) {
      if (entry.durableOutboxEventType) {
        assert.notEqual(entry.durableOutboxEventType, "reviewer.invocation.dispatch", "O26-003: outbox event is reviewer.invocation.ready");
      }
      if (entry.classification === "lifecycle" || entry.classification === "exception") {
        assert.equal(entry.wakesReviewer, false, `passive/exception event ${entry.eventType} must not auto-wake reviewer`);
      }
    }
  });

  it("E26-004: capability-aware workflow routing rejects notification-only and scheduled-pull adapters for autonomous execution triggers", () => {
    const slackDecision = evaluateWorkflowRoutingCapability({
      providerAdapterId: "slack_notification",
      requiredCapability: "autonomous_execution_trigger",
    });
    assert.equal(slackDecision.admissible, false);
    assert.equal(slackDecision.blockerCode, "provider_notification_only");

    const geminiDecision = evaluateWorkflowRoutingCapability({
      providerAdapterId: "gemini_scheduled_pull",
      requiredCapability: "autonomous_execution_trigger",
    });
    assert.equal(geminiDecision.admissible, false);
    assert.equal(geminiDecision.blockerCode, "provider_scheduled_pull_only");

    const unverifiedDirect = evaluateWorkflowRoutingCapability({
      providerAdapterId: "claude_routines",
      requiredCapability: "autonomous_execution_trigger",
    });
    assert.equal(unverifiedDirect.admissible, false);
    assert.equal(unverifiedDirect.blockerCode, "provider_contract_unverified");

    const verifiedDirect = evaluateWorkflowRoutingCapability({
      providerAdapterId: "generic_webhook",
      requiredCapability: "autonomous_execution_trigger",
      providerContractVerified: true,
      installationConfigured: true,
    });
    assert.equal(verifiedDirect.admissible, true);

    const unknownProvider = evaluateWorkflowRoutingCapability({
      providerAdapterId: "chatgpt_dots",
      requiredCapability: "autonomous_execution_trigger",
    });
    assert.equal(unknownProvider.admissible, false);
    assert.equal(unknownProvider.blockerCode, "provider_adapter_unavailable");
  });

  it("O25 §5.1: 3-surface external host tool availability never collapses server, host, and invocation into one boolean", () => {
    const report = compareExternalHostToolSurface({
      serverTools: ["open_workspace", "claim_next_review", "submit_review_verdict"],
      hostCaptureSupported: true,
      hostRegisteredTools: ["open_workspace", "claim_next_review"],
      verifiedInvocations: ["open_workspace"],
    });
    const byName = Object.fromEntries(report.tools.map((t) => [t.toolName, t.availability]));
    assert.equal(byName.open_workspace, "invocation_verified");
    assert.equal(byName.claim_next_review, "host_registered");
    assert.equal(byName.submit_review_verdict, "registration_mismatch");

    const unverifiedReport = compareExternalHostToolSurface({
      serverTools: ["open_workspace"],
      hostCaptureSupported: true,
      hostRegisteredTools: null,
    });
    assert.equal(unverifiedReport.tools[0]!.availability, "host_registration_unverified");

    const unsupportedReport = compareExternalHostToolSurface({
      serverTools: ["open_workspace"],
      hostCaptureSupported: false,
    });
    assert.equal(unsupportedReport.tools[0]!.availability, "host_capture_unsupported");
  });
});
