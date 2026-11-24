/**
 * Focused regression suite covering the operational workflow gap fixes:
 *  1. ChatGPT fresh-tab hydration vs real login wall (never poisoning durable auth_state)
 *  2. ReviewerBrowserOwnership (controller_owned vs operator_owned_persistent),
 *     detach-only shutdown, and explicit cdp_consent_required health diagnostics
 *  3. Canonical dispatch intent fingerprinting for review settlementMode & return-path identity
 *  4. Distinct direct_reviewer vs webui_supervised qualification subject fingerprints
 *  5. Durable qualification attempt inspection & uncertain-turn fencing
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { ChatGptProviderDriver } from "../review-browser/chatgpt-provider-driver.js";
import { classifyCdpAttachError, type OwnedChrome } from "../review-browser/chrome-process.js";
import { createReviewerBrowserProfileStore } from "../review-browser/profile-store.js";
import { createBrowserProcessSupervisor } from "../review-browser/browser-process-supervisor.js";
import { createBrowserHealthProjector } from "../review-browser/browser-health-projector.js";
import { createBrowserAuthCoordinator } from "../review-browser/browser-auth-coordinator.js";
import { createReviewTargetCoordinator } from "../review-browser/review-target-coordinator.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import { canonicalIntentFingerprint } from "../bridge/dispatch-service.js";
import { deriveAgentSubjectFingerprint } from "./runtime-qualification.js";
import { evaluateOperationalQualification } from "./operational-status.js";
import { RuntimeQualificationReceiptStore } from "./runtime-receipts.js";
import { inspectQualificationAttempt } from "../cli/qualification-progress.js";

const tmp = mkdtempSync(join(tmpdir(), "kontrol-op-gaps-"));

try {
  // 1. ChatGptProviderDriver: hydrating page on chatgpt.com without login CTA -> "unknown", NOT "login_required"
  const driver = new ChatGptProviderDriver();
  const hydrating = await driver.inspectAuthentication({
    context: {
      profileId: "default-reviewer",
      browserGeneration: 1,
      targetId: "t1",
      sessionId: "s1",
      cdp: {
        send: async () => ({
          result: {
            value: {
              url: "https://chatgpt.com/",
              authenticated: false,
              loginRequired: false,
              verificationRequired: false,
              unsupportedBrowser: false,
            },
          },
        }),
      } as any,
    },
  });
  assert.equal(hydrating.state, "unknown", "hydrating ChatGPT page without login wall must report state=unknown, not login_required");
  assert.equal(hydrating.reason, "composer_not_ready");

  const realLogin = await driver.inspectAuthentication({
    context: {
      profileId: "default-reviewer",
      browserGeneration: 1,
      targetId: "t1",
      sessionId: "s1",
      cdp: {
        send: async () => ({
          result: {
            value: {
              url: "https://chatgpt.com/auth/login",
              authenticated: false,
              loginRequired: true,
              verificationRequired: false,
              unsupportedBrowser: false,
            },
          },
        }),
      } as any,
    },
  });
  assert.equal(realLogin.state, "login_required", "explicit login wall must still report login_required");

  // 2. ReviewerBrowserOwnership + detach-only shutdown + cdp_consent_required health diagnostic
  assert.equal(classifyCdpAttachError(new Error("CDP connection timed out after 45000ms")).code, "cdp_consent_required");
  assert.equal(classifyCdpAttachError(new Error("No DevToolsActivePort found in /home/u/.config/google-chrome")).code, "cdp_endpoint_missing");
  assert.equal(classifyCdpAttachError(new Error("ECONNREFUSED 127.0.0.1:9222")).code, "cdp_transport_failed");

  const db = openDatabase(join(tmp, "state"));
  try {
    const profiles = createReviewerBrowserProfileStore(db, join(tmp, "state"));
    profiles.create({ id: "default-reviewer", ownerPrincipalId: "reviewer-token", mode: "headed" });
    profiles.completeProviderAuthentication({ profileId: "default-reviewer", provider: "chatgpt", expectedBrowserGeneration: 0 });

    let detachCalls = 0;
    let closeCalls = 0;
    let attachAttempt = 0;
    const supervisor = createBrowserProcessSupervisor({
      database: db,
      profiles,
      attachUserDataDir: "/tmp/operator-chrome-profile",
      attachExisting: async ({ generation }): Promise<OwnedChrome> => {
        attachAttempt += 1;
        if (attachAttempt === 1) {
          throw new Error("CDP WebSocket handshake timed out awaiting Chrome remote-debugging Allow consent");
        }
        return {
          profileDirectory: "/tmp/operator-chrome-profile",
          generation,
          ownership: "operator_owned_persistent",
          attachedExternal: true,
          reused: true,
          version: { product: "Chrome/156.0.0.0" },
          launchDiagnostics: { product: "Chrome/156.0.0.0", remoteDebuggingEnabled: true, stderr: "attached_existing_chrome" },
          cdp: {
            send: async (method: string) => {
              if (method === "Browser.getVersion") return { product: "Chrome/156.0.0.0" };
              if (method === "Target.createTarget") return { targetId: "fresh-target-1" };
              if (method === "Target.attachToTarget") return { sessionId: "fresh-session-1" };
              if (method === "Runtime.evaluate") {
                return {
                  result: {
                    value: {
                      url: "https://chatgpt.com/",
                      authenticated: false,
                      loginRequired: false,
                      verificationRequired: false,
                      unsupportedBrowser: false,
                    },
                  },
                };
              }
              return {};
            },
            close: async () => undefined,
          } as any,
          detach: async () => { detachCalls += 1; },
          close: async () => { closeCalls += 1; },
        };
      },
    });
    assert.equal(supervisor.ownership, "operator_owned_persistent");

    const healthProjector = createBrowserHealthProjector({ database: db, profiles, supervisor });

    // First attach fails with Chrome consent timeout -> health reports consentRequired: true without poisoning authState.
    await assert.rejects(() => supervisor.startProfile("default-reviewer"), /timed out/i);
    const consentHealth = await healthProjector.inspectHealth("default-reviewer");
    assert.equal(consentHealth.browserOwnership, "operator_owned_persistent");
    assert.equal(consentHealth.consentRequired, true);
    assert.equal(consentHealth.attachDiagnostic?.code, "cdp_consent_required");
    assert.equal(consentHealth.authState, "authenticated", "CDP consent timeout must not poison durable authState");

    // Second attach succeeds -> clears attachDiagnostic and consentRequired.
    await supervisor.startProfile("default-reviewer");
    const readyHealth = await healthProjector.inspectHealth("default-reviewer");
    assert.equal(readyHealth.browserOwnership, "operator_owned_persistent");
    assert.equal(readyHealth.cdpConnection, "connected");
    assert.equal(readyHealth.consentRequired, undefined);
    assert.equal(readyHealth.attachDiagnostic, undefined);

    // 2b. Fresh turn hydration timeout with state="unknown" -> throws composer_unavailable and preserves authState="authenticated"
    const now = new Date().toISOString();
    db.sqlite.prepare("insert into workspace_sessions (id, root, created_at, last_used_at) values (?, ?, ?, ?)").run("ws_1", tmp, now, now);
    db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, status, completion_policy, submitted_by, created_at, updated_at) values (?, ?, 'awaiting_review', 'webui_approval_required', 'reviewer-token', ?, ?)").run("wsess_1", "ws_1", now, now);
    db.sqlite.prepare(`
      insert into review_routes (
        id, work_session_id, status, mode, delivery_transport, settlement_mode,
        browser_profile_id, webui_provider, expected_return_path_principal_id,
        expected_connector_identity, owner_principal_id, owner_context_id,
        route_epoch, revision, max_review_rounds, completed_review_rounds, created_at, updated_at
      ) values (?, ?, 'active', 'isolated_review', 'native_cdp', 'delivery_scoped_client',
        'default-reviewer', 'chatgpt', 'tunnel-reviewer', 'tunnel-reviewer',
        'reviewer-token', 'ctx-1', 1, 1, 2, 0, ?, ?)
    `).run("route_1", "wsess_1", now, now);
    db.sqlite.prepare(`
      insert into review_threads (
        id, route_id, work_session_id, route_epoch, status, browser_profile_id,
        owner_principal_id, reviewer_principal_id, reviewer_context_id,
        conversation_binding_status, max_rounds, revision, created_at
      ) values (?, ?, ?, 1, 'active', 'default-reviewer', 'reviewer-token', 'reviewer-token', 'ctx-1', 'unbound', 2, 1, ?)
    `).run("rthread_1", "route_1", "wsess_1", now);
    db.sqlite.prepare(`
      insert into review_thread_messages (
        id, thread_id, route_epoch, work_session_id, handoff_id, submission_id, review_epoch, round_number,
        kind, payload_json, payload_sha256, status, revision, created_at, updated_at
      ) values ('rmsg_1', 'rthread_1', 1, 'wsess_1', 'hnd_1', 'sub_1', 1, 1, 'review_submission', '{}', 'abc', 'queued', 1, ?, ?)
    `).run(now, now);
    db.sqlite.prepare(`
      insert into review_browser_turns (
        id, review_message_id, review_thread_id, route_epoch, profile_id,
        conversation_policy, attempt_number, state, prompt_sha256, created_at
      ) values ('rturn_1', 'rmsg_1', 'rthread_1', 1, 'default-reviewer', 'fresh_ephemeral', 1, 'leased', 'abc', ?)
    `).run(now);

    const providers = createDefaultWebUiProviderRegistry();
    const authCoordinator = createBrowserAuthCoordinator({ profiles, providers, supervisor });
    const targetCoordinator = createReviewTargetCoordinator({
      database: db,
      profiles,
      providers,
      supervisor,
      auth: authCoordinator,
      freshTurnAuthTimeoutMs: 50,
    });
    await assert.rejects(
      () => targetCoordinator.createFreshTurnTarget({ profileId: "default-reviewer", attemptId: "rturn_1" }),
      /composer_unavailable/,
      "hydrating fresh tab without login wall must fail as composer_unavailable, not login_required",
    );
    assert.equal(profiles.get("default-reviewer")?.authState, "authenticated", "hydration timeout must NOT poison durable auth_state");

    // Clean supervisor shutdown detaches operator-owned Chrome without calling close()
    await supervisor.close();
    assert.equal(detachCalls, 1, "operator_owned_persistent shutdown must call detach()");
    assert.equal(closeCalls, 0, "operator_owned_persistent shutdown must NEVER call close()");
    assert.equal(profiles.get("default-reviewer")?.authState, "authenticated", "detach-only shutdown must preserve durable auth_state");

    // 3. Canonical dispatch intent fingerprint distinguishes settlementMode & return-path identity
    const fpDeliveryScoped = canonicalIntentFingerprint({
      task: "fix math.js",
      review: {
        transport: "native_cdp",
        provider: "chatgpt",
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "tunnel-reviewer",
        expectedConnectorIdentity: "tunnel-reviewer",
      },
    });
    const fpReviewerOnly = canonicalIntentFingerprint({
      task: "fix math.js",
      review: {
        transport: "native_cdp",
        provider: "chatgpt",
        settlementMode: "reviewer_only",
      },
    });
    const fpOtherConnector = canonicalIntentFingerprint({
      task: "fix math.js",
      review: {
        transport: "native_cdp",
        provider: "chatgpt",
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "connector:agentgateway",
        expectedConnectorIdentity: "connector:agentgateway",
      },
    });
    assert.notEqual(fpDeliveryScoped.intentFingerprint, fpReviewerOnly.intentFingerprint);
    assert.notEqual(fpDeliveryScoped.intentFingerprint, fpOtherConnector.intentFingerprint);

    // 4. Direct-reviewer receipt NEVER satisfies webui_supervised qualification
    const directFp = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
      buildId: "build-123",
      executionMode: "direct_reviewer",
    });
    const legacyDirectFp = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
      buildId: "build-123",
    });
    const webuiFp = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
      buildId: "build-123",
      executionMode: "webui_supervised",
      reviewerProvider: "chatgpt",
      deliveryTransport: "native_cdp",
      settlementMode: "delivery_scoped_client",
      authenticatedReturnPathPrincipal: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
    });
    assert.equal(directFp, legacyDirectFp, "direct_reviewer remains backward-compatible with omitted executionMode");
    assert.notEqual(directFp, webuiFp, "webui_supervised must have a distinct subject fingerprint from direct_reviewer");

    const receiptStore = new RuntimeQualificationReceiptStore(db.db);
    receiptStore.record({
      kind: "reviewed_task_real_agent",
      buildId: "build-123",
      serverVersion: "1.0.4",
      toolSurfaceVersion: "surface-1",
      subjectFingerprint: directFp,
      status: "passed",
      evidence: {
        firstSubmissionId: "sub-1",
        secondSubmissionId: "sub-2",
        reviewVerdicts: ["changes_requested", "approve"],
        executionIdentitySha256: "a".repeat(64),
        identitySource: "dispatch_attempt",
        executionIdentitySource: "peer_acceptance",
        fixtureVerification: { passed: true },
      },
    });
    const evalDirectOnly = evaluateOperationalQualification({
      db,
      buildIdentity: "build-123",
      toolSurfaceVersion: "surface-1",
      webuiProvider: "chatgpt",
      webuiSettlementMode: "delivery_scoped_client",
      webuiReturnPathPrincipalId: "tunnel-reviewer",
      webuiConnectorIdentity: "tunnel-reviewer",
    });
    assert.equal(evalDirectOnly.reviewedTaskModes?.directReviewer.state, "qualified");
    assert.equal(evalDirectOnly.reviewedTaskModes?.webuiSupervised.state, "missing", "direct_reviewer receipt must NOT qualify webui_supervised");

    const evalWebuiMode = evaluateOperationalQualification({
      db,
      buildIdentity: "build-123",
      toolSurfaceVersion: "surface-1",
      reviewedTaskMode: "webui_supervised",
      webuiProvider: "chatgpt",
      webuiSettlementMode: "delivery_scoped_client",
      webuiReturnPathPrincipalId: "tunnel-reviewer",
      webuiConnectorIdentity: "tunnel-reviewer",
    });
    const reviewedItem = evalWebuiMode.items.find((i) => i.kind === "reviewed_task_real_agent");
    assert.notEqual(reviewedItem?.state, "qualified", "direct_reviewer receipt must NOT qualify reviewed_task_real_agent when webui_supervised is required");

    // 5. Durable attempt inspection & uncertain-turn fencing
    db.sqlite.prepare("update review_browser_turns set state = 'uncertain' where id = 'rturn_1'").run();
    const inspected = inspectQualificationAttempt(join(tmp, "state"), "route_1");
    assert.equal(inspected.found, true);
    assert.equal(inspected.workSession?.id, "wsess_1");
    assert.equal(inspected.route?.settlementMode, "delivery_scoped_client");
    assert.equal(inspected.route?.expectedReturnPathPrincipalId, "tunnel-reviewer");
    assert.equal(inspected.hasUncertainBrowserTurn, true);
    assert.equal(inspected.derivedPhase, "blocked");
  } finally {
    db.close();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log("operational-workflow-gaps.test.ts: all assertions passed");
