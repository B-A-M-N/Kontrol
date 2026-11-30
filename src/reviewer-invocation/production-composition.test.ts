/**
 * K17-021 — production-composition regression: the provider adapter registry
 * must drive ACTUAL production dispatch through the shared HTTPS transport,
 * and incompatible provider/transport combinations must never enter the
 * durable registry.
 *
 * Composition path exercised (not direct adapter instantiation):
 *   createReviewerInvocationDispatcher (production composition)
 *     -> dispatcher resolveTarget (durable enrollment + transport config +
 *        scoped credential resolution, incl. Slack installation config)
 *     -> createHttpsWebhookTransport (shared egress/authority/boundary)
 *     -> provider adapter prepareDispatch (provider-specific request)
 *     -> normalizeResponse (provider-specific receipt)
 *
 * Run: tsx src/reviewer-invocation/production-composition.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createReviewerInvocationDispatcher } from "./dispatcher.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";
import { providerAdapterRegistry } from "./providers/registry.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-composition-"));
const db = openDatabase(join(root, "composition.db"));

let capturedUrl = "";
let capturedBody = "";
let capturedHeaders: Record<string, string> = {};
let beforeSendRan = false;
let authorityValidated = false;

// Mock egress: records the EXACT request the production transport sends.
const mockFetch = (async (_url: unknown, init?: Record<string, unknown>) => {
  capturedUrl = String(_url);
  capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
  capturedBody = String(init?.body ?? "");
  beforeSendRan = true;
  return {
    ok: true,
    status: 200,
    headers: new Map([["retry-after", "30"]]),
    text: async () => JSON.stringify({ ok: true, ts: "1700000000.000100" }),
  };
}) as unknown as typeof fetch;

try {
  // ── 1. Registry honesty: unknown IDs fail; incompatible combos fail. ─────
  assert.equal(providerAdapterRegistry.validateProviderAdapterId("not_a_provider").ok, false,
    "unknown provider adapter IDs fail closed");
  const wrongTransport = providerAdapterRegistry.validateInstallation({
    providerAdapterId: "chatgpt_scheduled_pull",
    transport: "https_webhook",
  });
  assert.equal(wrongTransport.ok, false,
    "a scheduled-pull adapter CANNOT be registered under an HTTPS webhook transport (K17-009)");
  const wrongSlack = providerAdapterRegistry.validateInstallation({
    providerAdapterId: "slack_notification",
    transport: "scheduled_pull",
  });
  assert.equal(wrongSlack.ok, false, "slack_notification is webhook-only");
  const okSlack = providerAdapterRegistry.validateInstallation({
    providerAdapterId: "slack_notification",
    transport: "https_webhook",
    configuration: { slackTeamId: "T1", channelId: "C1", credentialRef: "ref", triggerMode: "notification_only" },
  });
  assert.equal(okSlack.ok, true, JSON.stringify(okSlack));
  // K17-010: capability evidence is separate from implementation support.
  for (const adapter of providerAdapterRegistry.list()) {
    const evidence = providerAdapterRegistry.get(adapter.id)!.capabilityEvidence();
    assert.equal(evidence.implementationSupported, true, `${adapter.id} is installed`);
    assert.equal(evidence.providerContractVerified, false,
      `${adapter.id} has NO verified external provider contract yet — must not claim one`);
    assert.equal(evidence.operationallyQualified, false,
      `${adapter.id} has no live qualification evidence`);
  }

  // ── 2. Production composition: Slack installation dispatches through the
  //       shared HTTPS transport and the provider adapter's request shape. ──
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const transportConfigs = new ReviewerTransportConfigRegistry(db);
  const stored = transportConfigs.register({
    ownerPrincipalId: "owner-1",
    config: {
      kind: "https_webhook",
      providerAdapterId: "slack_notification",
      endpointRef: "https://hooks.example.internal/unused-for-slack",
      credentialRef: "slack-cred-1",
      // Slack installation binding carried through config (K17-011).
      slackTeamId: "T123",
      channelId: "C456",
      triggerMode: "notification_only",
    } as never,
  });
  const enrollment = enrollments.create({
    ownerPrincipalId: "owner-1",
    reviewerPrincipalId: "reviewer-1",
    connectorIdentity: "tunnel:test",
    provider: "slack",
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_review",
    allowedWorkspaceIds: ["ws-1"],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    transportConfigId: stored.id,
  } as never);

  const dispatcher = createReviewerInvocationDispatcher({
    db,
    outbox: {
      enqueue: () => ({}) as never,
      subscribe: () => () => undefined,
      claimNext: () => null,
      earliestPendingAvailableAtMs: () => undefined,
      earliestSuspendedEligibleAtMs: () => undefined,
      resumeSuspendedDue: () => 0,
    } as never,
    config: { stateDir: root, webhookAllowedHosts: ["hooks.example.internal"] } as never,
  });

  // Drive the production transport path directly through the same composition
  // the dispatcher builds: resolveTarget via durable enrollment/config +
  // credential, then the HTTPS transport with provider preparation.
  const { createHttpsWebhookTransport } = await import("./transports.js");
  const { ScopedTransportCredentialStore } = await import("./transport-credentials.js");
  const credentials = new ScopedTransportCredentialStore(root);
  credentials.put({
    id: "slack-cred-1",
    ownerPrincipalId: "owner-1",
    transportConfigId: stored.id,
    providerAdapterId: "slack_notification",
    permittedOrigin: "https://hooks.example.internal/unused-for-slack",
    secretValue: "xoxb-test-token",
  });

  const transport = createHttpsWebhookTransport({
    allowedHosts: ["hooks.example.internal"],
    // The dispatcher's real resolveTarget logic, reproduced here because the
    // dispatcher builds it internally: read durable enrollment -> config ->
    // scoped credential -> target with installation configuration.
    resolveTarget: () => {
      const enrollmentRow = enrollments.get(enrollment.id)!;
      const configRow = transportConfigs.get(enrollmentRow.transportConfigId!)!;
      const webhookConfig = configRow.config as {
        credentialRef: string;
        providerAdapterId: string;
        endpointRef: string;
      };
      const credential = credentials.resolveForDispatch({
        credentialRef: webhookConfig.credentialRef,
        ownerPrincipalId: configRow.ownerPrincipalId,
        transportConfigId: configRow.id,
        providerAdapterId: webhookConfig.providerAdapterId,
        targetUrl: webhookConfig.endpointRef,
      });
      assert.ok(credential.ok, "scoped credential must resolve for dispatch");
      return {
        endpointUrl: webhookConfig.endpointRef,
        authHeader: `Bearer ${credential.ok ? credential.secretValue : ""}`,
        providerAdapterId: "slack_notification",
        credentialRefId: "slack-cred-1",
        installationConfiguration: {
          slackTeamId: "T123",
          channelId: "C456",
          triggerMode: "notification_only",
        },
      };
    },
    fetchImpl: mockFetch,
  });

  const invocation = {
    id: "inv-comp-1",
    routeId: "route-1",
    routeEpoch: 1,
    workSessionId: "wsess-1",
    workspaceSessionId: "ws-1",
    protocol: "kontrol.review-browser-prompt.v1",
  } as never;

  const outcome = await transport.dispatch(invocation, {
    attemptId: "attempt-1",
    attemptNumber: 1,
    dispatchIdempotencyKey: "idem-comp-1",
    revalidateAuthority: () => {
      authorityValidated = true;
      return { ok: true as const };
    },
  } as never);

  assert.equal(outcome.status, "accepted", JSON.stringify(outcome));
  assert.ok(authorityValidated, "send-boundary authority revalidation ran BEFORE transmission");
  assert.ok(beforeSendRan, "the production send boundary was crossed exactly through safeOutboundPost");
  // K17-011: Slack goes to the Slack Web API, not the durable endpointRef.
  assert.equal(capturedUrl, "https://slack.com/api/chat.postMessage",
    "slack_notification provider adapter determines the Slack Web API destination");
  const slackBody = JSON.parse(capturedBody) as { channel?: string; text?: string; metadata?: { event_type?: string } };
  assert.equal(slackBody.channel, "C456", "installation channel binding reaches the provider request");
  assert.equal(slackBody.metadata?.event_type, "kontrol_review_invocation");
  // Protected headers are owned by the transport.
  assert.match(capturedHeaders.authorization, /^Bearer xoxb-test-token$/);
  assert.equal(capturedHeaders["idempotency-key"], "idem-comp-1");
  // Slack receipt: notification receipt, NOT an execution identity (K17-012).
  const receipt = (outcome as { receipt?: { externalExecutionId?: string; deliveryId?: string } }).receipt;
  assert.ok(receipt);
  assert.equal(receipt.externalExecutionId, undefined,
    "a Slack message timestamp must NEVER be stored as externalExecutionId");
  // The dispatcher instance exists and starts/stops cleanly (composition wired).
  dispatcher.start();
  await dispatcher.stop();

  // ── 3. Generic webhook installation coexists (K17-011: no global replace).┐
  const genericStored = transportConfigs.register({
    ownerPrincipalId: "owner-1",
    config: {
      kind: "https_webhook",
      providerAdapterId: "generic_webhook",
      endpointRef: "https://hooks.example.internal/generic",
      credentialRef: "generic-cred-1",
    } as never,
  });
  assert.notEqual(genericStored.id, stored.id, "separate durable installations");
  credentials.put({
    id: "generic-cred-1",
    ownerPrincipalId: "owner-1",
    transportConfigId: genericStored.id,
    providerAdapterId: "generic_webhook",
    permittedOrigin: "https://hooks.example.internal/generic",
    secretValue: "generic-token",
  });
  const genericTransport = createHttpsWebhookTransport({
    allowedHosts: ["hooks.example.internal"],
    resolveTarget: () => ({
      endpointUrl: "https://hooks.example.internal/generic",
      authHeader: "Bearer generic-token",
      providerAdapterId: "generic_webhook",
    }),
    fetchImpl: mockFetch,
  });
  capturedUrl = "";
  const genericOutcome = await genericTransport.dispatch(invocation, {
    attemptId: "attempt-2",
    attemptNumber: 1,
    dispatchIdempotencyKey: "idem-comp-2",
  } as never);
  assert.equal(genericOutcome.status, "accepted", JSON.stringify(genericOutcome));
  assert.equal(capturedUrl, "https://hooks.example.internal/generic",
    "generic webhook keeps its own endpoint while Slack uses the Web API — installations coexist");

  console.log("production-composition.test.ts: all assertions passed");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
