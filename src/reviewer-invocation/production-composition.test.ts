/**
 * K18-008 / K18-004 — REAL production-composition regression.
 *
 * Unlike the previous version (which reconstructed the dispatcher's
 * target-resolution logic in the test), this test drives the ACTUAL
 * production composition: real SQLite outbox, invocation store, enrollment
 * store, durable transport-config registry, scoped credential store, and
 * broker — through createReviewerInvocationDispatcher itself. ONLY the
 * external network boundary is simulated (fetchImpl).
 *
 * Security invariant (K18-004): a credential provisioned for origin A is
 * NEVER transmitted to origin B. Slack installs must provision their
 * credential for the adapter-declared canonical destination
 * (https://slack.com/api/chat.postMessage); the dispatcher resolves against
 * that destination and the scoped credential store rejects mismatches
 * BEFORE any transmission.
 *
 * Configuration invariant (K18-005): Slack installations are created through
 * the SAME public registration authority an operator uses — the durable
 * ReviewerTransportConfigRegistry with its authoritative mutation-boundary
 * validation (K18-006) — no `as never` shape forcing.
 *
 * Run: tsx src/reviewer-invocation/production-composition.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewerInvocationDispatcher } from "./dispatcher.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { providerAdapterRegistry } from "./providers/registry.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-composition2-"));
const db = openDatabase(join(root, "composition.db"));
const outbox = createDispatchOutbox(db);

let capturedUrl = "";
let capturedHeaders: Record<string, string> = {};
let capturedBody = "";
let sendCount = 0;
// Mock egress: records the EXACT request the production transport sends.
const mockFetch = (async (_url: unknown, init?: Record<string, unknown>) => {
  sendCount++;
  capturedUrl = String(_url);
  capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
  capturedBody = String(init?.body ?? "");
  return {
    ok: true,
    status: 200,
    headers: new Map(),
    text: async () => JSON.stringify({ ok: true, ts: "1700000000.000100" }),
  };
}) as unknown as typeof fetch;

try {
  // ── 1. Registry honesty + fail-closed combos (unchanged invariants). ─────
  assert.equal(providerAdapterRegistry.validateProviderAdapterId("not_a_provider").ok, false);
  assert.equal(providerAdapterRegistry.validateInstallation({
    providerAdapterId: "chatgpt_scheduled_pull",
    transport: "https_webhook",
  }).ok, false, "scheduled-pull adapter CANNOT register under https_webhook (K17-009)");
  assert.equal(providerAdapterRegistry.validateInstallation({
    providerAdapterId: "slack_notification",
    transport: "https_webhook",
    configuration: { slackTeamId: "T1", channelId: "C1", credentialRef: "r", triggerMode: "notification_only" },
  }).ok, true);
  for (const adapter of providerAdapterRegistry.list()) {
    const evidence = providerAdapterRegistry.get(adapter.id)!.capabilityEvidence();
    assert.equal(evidence.providerContractVerified, false,
      `${adapter.id} has NO verified external provider contract (K17-010)`);
  }

  // ── 2. Slack installation through the PUBLIC registration authority ──────
  // (K18-005): the durable registry's own mutation-boundary validation
  // (K18-006) runs the adapter's authoritative validator on the full
  // configuration — no `as never`.
  const transportConfigs = new ReviewerTransportConfigRegistry(db);
  const slackConfig = transportConfigs.register({
    ownerPrincipalId: "owner-1",
    config: {
      kind: "https_webhook",
      providerAdapterId: "slack_notification",
      // endpointRef is the durable reference binding; the ACTUAL destination
      // is declared by the adapter and is what credential authorization and
      // egress enforcement bind to (K18-004).
      endpointRef: "https://hooks.example.internal/unused-for-slack",
      credentialRef: "slack-cred-1",
      slackTeamId: "T123",
      channelId: "C456",
      triggerMode: "notification_only",
    },
  });

  // Missing Slack fields are rejected by the registry itself.
  assert.throws(
    () => transportConfigs.register({
      ownerPrincipalId: "owner-1",
      config: {
        kind: "https_webhook",
        providerAdapterId: "slack_notification",
        endpointRef: "https://hooks.example.internal/x",
        credentialRef: "slack-cred-2",
      },
    }),
    /incompatible_provider_installation|slackTeamId|channelId/,
    "the durable registry rejects incomplete Slack installations (K18-005/K18-006)",
  );

  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const enrollment = enrollments.create({
    ownerPrincipalId: "owner-1",
    reviewerPrincipalId: "reviewer-1",
    connectorIdentity: "tunnel:test",
    provider: "slack",
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
    allowedWorkspaceIds: ["ws-1"],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    transportConfigId: slackConfig.id,
  } as never);

  // K18-004 security invariant: credential bound to the DECLARED
  // destination. Provision the credential for slack.com (correct); a
  // hooks.example.internal credential must be REJECTED.
  const credentials = new ScopedTransportCredentialStore(root);
  credentials.put({
    id: "slack-cred-1",
    ownerPrincipalId: "owner-1",
    transportConfigId: slackConfig.id,
    providerAdapterId: "slack_notification",
    // WRONG origin on purpose first: must be rejected at dispatch.
    permittedOrigin: "https://hooks.example.internal/unused-for-slack",
    secretValue: "xoxb-wrong-origin",
  });

  const invocations = new ReviewerInvocationStore(db);
  // The broker requires the canonical review_routes row (active, matching
  // epoch, enrollment-assigned) — part of the real production composition.
  // review_routes FK-references work_sessions, which FK-references
  // workspace_sessions — seed both for the real composition.
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, last_used_at, created_at)
    values ('ws-1', '/tmp/kontrol-composition-ws', ?, ?)
  `).run(new Date().toISOString(), new Date().toISOString());
  db.sqlite.prepare(`
    insert into work_sessions (id, workspace_session_id, status, submitted_by, created_at, updated_at)
    values ('wsess-comp-1', 'ws-1', 'awaiting_review', 'agent-comp-1', ?, ?)
  `).run(new Date().toISOString(), new Date().toISOString());
  db.sqlite.prepare(`
    insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, mode, delivery_transport, reviewer_transport, invocation_mode, context_policy, enrollment_id, max_review_rounds, revision, created_at, updated_at)
    values ('route-comp-1', 'wsess-comp-1', 'owner-1', 'owner-ctx-1', 'active', 1, 'isolated_invocation', 'mcp_app', 'https_webhook', 'event_push', 'isolated_review', ?, 3, 1, ?, ?)
  `).run(enrollment.id, new Date().toISOString(), new Date().toISOString());
  const dispatcher = createReviewerInvocationDispatcher({
    db,
    outbox,
    // K18-004: the operator EXPLICITLY authorizes the Slack Web API
    // destination in the deployment egress contract. There is no implicit
    // expansion: without "slack.com" here, dispatch is rejected with
    // destination_not_authorized before any transmission.
    config: { stateDir: root, webhookAllowedHosts: ["hooks.example.internal", "slack.com"] } as never,
    // K18-008: ONLY the external network boundary is simulated; everything
    // else (outbox claim, enrollment resolution, credential resolution,
    // broker dispatch, durable outcome) is the real production path.
    fetchImpl: mockFetch,
  });
  dispatcher.start();

  // Enqueue a real review invocation through the production stores. The
  // dispatcher's outbox subscription then drives the full production path:
  // enrollment -> transport config -> adapter-declared destination ->
  // scoped credential -> broker dispatch.
  const created = invocations.createOrGet({
    routeId: "route-comp-1",
    routeEpoch: 1,
    handoffId: "h_comp_1",
    resourceKind: "review",
    resourceId: "h_comp_1",
    workSessionId: "wsess-comp-1",
    workspaceSessionId: "ws-1",
    submissionId: "sub-comp-1",
    reviewEpoch: 1,
    protocol: "kontrol.review-browser-prompt.v1",
    purpose: "review_loop",
    enrollmentId: enrollment.id,
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  });
  assert.ok(created.invocation.id, "invocation created in the real store");
  // Mark the invocation's enrollment routing so the dispatcher resolves the
  // Slack installation: the real dispatcher path resolves enrollment ->
  // transport config -> adapter-declared destination -> credential.
  // The outbox event triggers the drain exactly as production does.
  outbox.enqueue({
    eventType: "reviewer.invocation.ready",
    aggregateId: created.invocation.id,
    payload: { invocationId: created.invocation.id, provider: "slack" },
  });

  // Wait briefly for the dispatcher drain (single-flight, outbox-driven).
  await new Promise((resolve) => setTimeout(resolve, 500));
  await dispatcher.tick();

  // K18-004: the credential was provisioned for hooks.example.internal but
  // the adapter declares slack.com — resolution must FAIL CLOSED before any
  // transmission. No request may have been sent, and the invocation must be
  // blocked_auth (or its outbox row suspended), never accepted.
  assert.equal(sendCount, 0,
    "a credential authorized for a different destination must NEVER be transmitted (K18-004)");
  const afterWrong = invocations.get(created.invocation.id);
  assert.ok(
    afterWrong && (afterWrong.state === "blocked_auth" || afterWrong.state === "pending"),
    `wrong-origin credential must block dispatch, got ${afterWrong?.state}`,
  );

  // Now provision the credential for the CORRECT canonical destination.
  credentials.delete("slack-cred-1", "owner-1");
  credentials.put({
    id: "slack-cred-1",
    ownerPrincipalId: "owner-1",
    transportConfigId: slackConfig.id,
    providerAdapterId: "slack_notification",
    permittedOrigin: "https://slack.com",
    secretValue: "xoxb-correct",
  });

  // K18-001/K18-002: auth-blocked rows are NOT auto-resumed by the quota
  // sweep — re-drive the outbox obligation explicitly (operator action after
  // credential correction) and verify the REAL dispatcher path now succeeds
  // through the provider-declared destination.
  outbox.enqueue({
    eventType: "reviewer.invocation.ready",
    aggregateId: created.invocation.id,
    aggregateRevision: 2,
    payload: { invocationId: created.invocation.id, provider: "slack" },
  });
  await dispatcher.tick();
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(sendCount, 1, "the corrected credential is used for exactly one transmission");
  assert.equal(capturedUrl, "https://slack.com/api/chat.postMessage",
    "the adapter-declared canonical destination is the transmission target");
  assert.match(capturedHeaders.authorization, /^Bearer xoxb-correct$/);
  const slackBody = JSON.parse(capturedBody) as { channel?: string };
  assert.equal(slackBody.channel, "C456", "installation channel binding reaches the provider request");
  const finalInvocation = invocations.get(created.invocation.id);
  assert.ok(
    finalInvocation && ["dispatched", "accepted"].includes(finalInvocation.state),
    `production dispatch persisted a delivery state, got ${finalInvocation?.state}`,
  );
  await dispatcher.stop();

  console.log("production-composition.test.ts: all assertions passed (real dispatcher, mock network only)");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
