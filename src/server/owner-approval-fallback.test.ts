/**
 * A-002 — independent owner approval fallback is a genuine presentation
 * adapter: present → report → acknowledge → decide, all through the SAME
 * canonical approval authority. A decision without the full acknowledged
 * presentation chain is rejected; presentation enforcement stays ON.
 *
 * Run: tsx src/server/owner-approval-fallback.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import express from "express";
import { openDatabase } from "../db/client.js";
import { createEventStore } from "../event-log.js";
import { createApprovalRequestManager } from "../approval-requests.js";
import { createPolicyEngine } from "../policy.js";
import { providePolicyApprovalAuthority } from "../policy/approval-authority.js";
import { mountReviewerAdminRoutes } from "./reviewer-admin-routes.js";
import type { PolicyToolConfig } from "../policy/types.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-owner-fallback-"));
const database = openDatabase(join(root, "owner-fallback.db"));
const eventStore = createEventStore(database);
const policyEngine = createPolicyEngine({ defaultMode: "ask", toolRules: {} } as never);
const approvalRequests = createApprovalRequestManager(database, {
  defaultMode: "ask",
  eventStore,
} as never);
const workspaceId = "ws-owner-fallback";

const config: PolicyToolConfig = {
  db: database,
  eventStore,
  policyEngine,
  approvalRequests,
  principalRole: "reviewer",
  principalId: "owner",
  ownerContextId: "v2:principal:owner",
  connectionContext: {
    authenticatedPrincipalId: "owner",
    globalRecoveryCapability: true,
  } as PolicyToolConfig["connectionContext"],
  requireApprovalPresentation: true,
} as unknown as PolicyToolConfig;

// Seed one pending direct-MCP approval.
approvalRequests.create({
  approvalId: "pol_owner_fb",
  kind: "tool",
  workspaceSessionId: workspaceId,
  origin: "direct_mcp",
  principalId: "principal-owner",
  ownerContextId: "v2:context:owner-a",
  approvalKey: "edit",
  operationHash: "hash-owner-fb",
  commandDigest: "digest-owner-fb",
  waiterKey: "operation:owner-fb",
  title: "owner fallback test",
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
});

const app = express();
let unauthorized = false;
mountReviewerAdminRoutes(app, {
  db: database,
  config: { stateDir: root, tunnelReviewerSecret: "", authMode: "oauth" } as never,
  authenticateOwner: async () => (unauthorized ? undefined : { principalId: "owner" }),
  policyApprovalAuthorityRef: {
    current: { config, providePolicyApproval: providePolicyApprovalAuthority },
  },
});

const server: Server = createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address() as { port: number };
const base = `http://127.0.0.1:${address.port}`;
const post = async (path: string, body: unknown) => {
  const res = await fetch(new URL(path, base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};

try {
  // Unauthenticated request fails closed.
  unauthorized = true;
  const denied = await post("/api/owner/approvals/present", { approvalId: "pol_owner_fb" });
  assert.equal(denied.status, 401, "present requires owner authentication");
  unauthorized = false;

  // Decision without any presentation identity is REJECTED before any
  // consequential operation: the caller must supply the exact acknowledged
  // presentation identity (K17-001).
  const nakedDecision = await post("/api/owner/approvals/decision", { approvalId: "pol_owner_fb", decision: "approve" });
  assert.equal(nakedDecision.status, 400, JSON.stringify(nakedDecision.body));
  assert.match(
    String(nakedDecision.body.message ?? ""),
    /EXACT presentation/,
    "the decision endpoint requires the full presentation identity",
  );

  // Oversized body rejected by the bounded JSON parser.
  const oversized = await fetch(new URL("/api/owner/approvals/decision", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ approvalId: "pol_owner_fb", decision: "approve", padding: "x".repeat(32 * 1024) }),
  });
  assert.ok(oversized.status === 413 || oversized.status === 400, `oversized body must be rejected, got ${oversized.status}`);

  // Full genuine presentation chain.
  const presented = await post("/api/owner/approvals/present", { approvalId: "pol_owner_fb" });
  assert.equal(presented.status, 200, JSON.stringify(presented.body));
  const presentation = presented.body.presentation as Record<string, unknown>;
  const deliveryCorrelationId = String(presentation.deliveryCorrelationId);
  assert.ok(deliveryCorrelationId, "present mints a fresh delivery correlation");
  assert.equal((presented.body.approval as Record<string, unknown>).approvalId, "pol_owner_fb");
  assert.ok(Array.isArray((presented.body.approval as Record<string, unknown>).options), "present renders the authorized options");

  const uiGeneration = "owner-fallback-test-gen";
  const reported = await post("/api/owner/approvals/presentation", {
    approvalId: "pol_owner_fb", deliveryCorrelationId, uiGeneration, workspaceId,
  });
  assert.equal(reported.status, 200, JSON.stringify(reported.body));
  const presentationCorrelationId = String(reported.body.presentationCorrelationId);
  assert.ok(presentationCorrelationId, "report returns the presentation correlation");

  // Decision after report but BEFORE acknowledgement is still rejected.
  const unackDecision = await post("/api/owner/approvals/decision", {
    approvalId: "pol_owner_fb", decision: "approve", workspaceId,
    uiGeneration, deliveryCorrelationId, presentationCorrelationId,
  });
  assert.equal(unackDecision.status, 409, "decision requires the acknowledgement");
  assert.match(String(unackDecision.body.code ?? ""), /not_acknowledged/);

  const acknowledged = await post("/api/owner/approvals/acknowledge", {
    approvalId: "pol_owner_fb", deliveryCorrelationId, presentationCorrelationId, uiGeneration, workspaceId,
  });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  assert.equal(acknowledged.body.state, "acknowledged");

  // Stale correlations cannot decide.
  const staleAck = await post("/api/owner/approvals/acknowledge", {
    approvalId: "pol_owner_fb", deliveryCorrelationId: "apd_wrong", presentationCorrelationId, uiGeneration, workspaceId,
  });
  assert.equal(staleAck.status, 409, "a stale correlation cannot re-acknowledge");

  // K17-001: a decision whose identity does NOT match the acknowledged
  // presentation is rejected with no authorization side effects.
  const staleDecision = await post("/api/owner/approvals/decision", {
    approvalId: "pol_owner_fb", decision: "approve", workspaceId,
    uiGeneration: "other-generation", deliveryCorrelationId: "apd_stale", presentationCorrelationId: "apr_stale",
  });
  assert.equal(staleDecision.status, 409, JSON.stringify(staleDecision.body));
  assert.equal(String(staleDecision.body.code), "stale_presentation_identity");

  // The genuine decision commits through the canonical authority, binding
  // the exact acknowledged presentation identity.
  const decided = await post("/api/owner/approvals/decision", {
    approvalId: "pol_owner_fb", decision: "approve", workspaceId,
    uiGeneration, deliveryCorrelationId, presentationCorrelationId,
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal(decided.body.ok, true);

  // The approval is resolved; a second decision cannot double-commit.
  const repeat = await post("/api/owner/approvals/decision", {
    approvalId: "pol_owner_fb", decision: "approve", workspaceId,
    uiGeneration, deliveryCorrelationId, presentationCorrelationId,
  });
  assert.equal(repeat.status, 404, "a resolved approval is no longer decidable");

  console.log("owner-approval-fallback.test.ts: all assertions passed");
} finally {
  server.close();
  approvalRequests.close();
  database.close();
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
}
