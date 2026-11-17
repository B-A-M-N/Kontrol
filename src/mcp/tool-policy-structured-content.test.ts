// Audit item 7 (remaining gap): the structuredContent of a policy-blocked
// result must mirror the result identity (tool, workspaceId, status,
// approvalId, rendererAction) so hosts that drop _meta.card can still route
// the retry. Covers both the approval-required and policy-denied branches.
import assert from "node:assert/strict";
import { policyFailureResponse } from "./tool-policy.js";

{
  const approval = policyFailureResponse(
    { allowed: false, approvalRequired: true, approvalId: "appr-123" },
    "denied pending approval",
    { tool: "bash", workspaceId: "ws-1", command: "echo hi" },
  );
  for (const key of ["tool", "workspaceId", "status", "approvalId", "rendererAction"] as const) {
    assert.equal(
      approval.structuredContent?.[key],
      approval._meta.card[key],
      `structuredContent.${key} must mirror _meta.card.${key}`,
    );
  }
  assert.equal(approval.structuredContent?.tool, "bash");
  assert.equal(approval.structuredContent?.workspaceId, "ws-1");
  assert.equal(approval.structuredContent?.status, "approval_required");
  assert.equal(approval.structuredContent?.approvalId, "appr-123");
  assert.equal(approval.structuredContent?.rendererAction, "open_approval_center");
}

{
  const denied = policyFailureResponse(
    { allowed: false },
    "denied by workspace policy",
    { tool: "edit", workspaceId: "ws-2", path: "src/a.ts" },
  );
  assert.equal(denied.structuredContent?.tool, "edit");
  assert.equal(denied.structuredContent?.workspaceId, "ws-2");
  assert.equal(denied.structuredContent?.status, "policy_denied");
  assert.equal(denied.structuredContent?.result, "denied by workspace policy");
}

console.log("tool-policy-structured-content.test.ts: all assertions passed");
