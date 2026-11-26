/**
 * Regression suite for multi-provider WebUI browser parity & isolation:
 * - Item 4: Provider-scoped auth state isolation (Gemini vs ChatGPT, both directions)
 *   and authRevision stability on routine observations
 * - Item 5: Provider-neutral manual authentication (startUrl + target matching + provider row)
 *   and `supportsPinnedConversationBinding` capability enforcement + provider-neutral bindConversation
 * - Item 6: Provider/host-scoped MCP tool-catalog assurance (ChatGPT current + Gemini stale =>
 *   ChatGPT allowed, Gemini suspended; Gemini refreshed => Gemini allowed)
 * - Item 7: Tightened Gemini prompt-acceptance evidence (rejects whole-body text containment
 *   without new user-query node, rejects hash mismatch, accepts only URL + count + normalized SHA-256)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { loadConfig } from "../config.js";
import { createServer } from "../server.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createReviewerBrowserController } from "./browser-controller.js";
import { createReviewerTurnDispatcher } from "./turn-dispatcher.js";
import { ChatGptProviderDriver } from "./chatgpt-provider-driver.js";
import { GeminiProviderDriver } from "./gemini-provider-driver.js";
import { WebUiProviderRegistry, type ProviderBrowserContext, type WebUiProviderDriver } from "./provider-driver.js";
import type { CdpClient } from "./cdp-client.js";
import { chromeArguments } from "./chrome-process.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-provider-parity-test-"));

try {
  // ── 1. Item 7: Tightened Gemini prompt-acceptance evidence ──
  {
    const gemini = new GeminiProviderDriver();
    assert.equal(gemini.capabilities.supportsPinnedConversationBinding, false);
    assert.equal(gemini.capabilities.supportsProjectPolicy, false);
    assert.equal(gemini.capabilities.supportsNativeReviewDelivery, true);
    assert.equal(new ChatGptProviderDriver().capabilities.supportsPinnedConversationBinding, true);

    const promptText = "Review this exact packet:\nLine 2  ";

    function makeGeminiCdp(state: {
      url: string;
      userCountBefore: number;
      userCountAfter: number;
      lastUserTextAfter: string;
      bodyTextContainsPrompt: boolean;
    }): CdpClient {
      let sentClicked = false;
      return {
        async send(method: string, params: Record<string, unknown> = {}) {
          if (method === "Input.insertText") return {};
          if (method === "Runtime.evaluate") {
            const expr = String(params.expression ?? "");
            // Negative assertion: driver must NEVER inspect document.body.innerText for prompt acceptance!
            assert.equal(
              expr.includes("bodyHasPrompt") || expr.includes("document.body?.innerText||'').includes("),
              false,
              "Gemini sendPrompt must NEVER use document.body.innerText containment as acceptance evidence",
            );
            if (expr.includes("'prepared'")) return { result: { value: { status: "prepared" } } };
            if (expr.includes("'sent'")) {
              sentClicked = true;
              return { result: { value: { status: "sent" } } };
            }
            if (expr.includes("lastUserText")) {
              return {
                result: {
                  value: {
                    url: state.url,
                    users: sentClicked ? state.userCountAfter : state.userCountBefore,
                    lastUserText: state.lastUserTextAfter,
                  },
                },
              };
            }
            // Pre-send fresh target & user-query count check
            return { result: { value: { url: "https://gemini.google.com/app", users: state.userCountBefore, generating: false } } };
          }
          return {};
        },
      } as unknown as CdpClient;
    }

    const baseCtx = (cdp: CdpClient): ProviderBrowserContext => ({
      profileId: "p1", browserGeneration: 1, cdp, targetId: "t1", sessionId: "s1",
    });

    // Negative 1: Prompt string already exists elsewhere in DOM body, URL changed to /app/conv1234,
    // but user-query count did NOT increase (0 -> 0) => MUST NOT accept!
    const negDomOnly = await gemini.submitFreshTurn({
      context: baseCtx(makeGeminiCdp({
        url: "https://gemini.google.com/app/conv1234",
        userCountBefore: 0,
        userCountAfter: 0,
        lastUserTextAfter: "",
        bodyTextContainsPrompt: true,
      })),
      promptText,
      attemptId: "att-neg-dom-only",
      conversationTimeoutMs: 250,
    });
    assert.equal(negDomOnly.status, "uncertain", "whole-body text without new user-query node must NOT be accepted");

    // Negative 2: URL changed + user count increased, but last user-query text hash does NOT match => MUST NOT accept!
    const negWrongHash = await gemini.submitFreshTurn({
      context: baseCtx(makeGeminiCdp({
        url: "https://gemini.google.com/app/conv1234",
        userCountBefore: 0,
        userCountAfter: 1,
        lastUserTextAfter: "Some completely different prior prompt",
        bodyTextContainsPrompt: true,
      })),
      promptText,
      attemptId: "att-neg-wrong-hash",
      conversationTimeoutMs: 250,
    });
    assert.equal(negWrongHash.status, "uncertain", "mismatched last user-query SHA-256 must NOT be accepted");

    // Negative 3: User count increased + matching text, but URL stayed on /app => MUST NOT accept!
    const negNoUrlChange = await gemini.submitFreshTurn({
      context: baseCtx(makeGeminiCdp({
        url: "https://gemini.google.com/app",
        userCountBefore: 0,
        userCountAfter: 1,
        lastUserTextAfter: promptText,
        bodyTextContainsPrompt: true,
      })),
      promptText,
      attemptId: "att-neg-no-url",
      conversationTimeoutMs: 250,
    });
    assert.equal(negNoUrlChange.status, "uncertain", "fresh turn staying on /app must NOT be accepted");

    // Positive: URL changed from /app to exact /app/conv5678, user count increased 0 -> 1,
    // and last user-query normalized SHA-256 (CRLF -> LF, trimmed) matches!
    const pos = await gemini.submitFreshTurn({
      context: baseCtx(makeGeminiCdp({
        url: "https://gemini.google.com/app/conv5678",
        userCountBefore: 0,
        userCountAfter: 1,
        lastUserTextAfter: "  Review this exact packet:\r\nLine 2\n",
        bodyTextContainsPrompt: false,
      })),
      promptText,
      attemptId: "att-pos-exact",
      conversationTimeoutMs: 500,
    });
    assert.equal(pos.status, "accepted");
    if (pos.status === "accepted") {
      assert.equal(pos.conversationKey, "conv5678");
      assert.equal(pos.conversationUrl, "https://gemini.google.com/app/conv5678");
    }
  }

  // ── 2. Item 4 & Item 5: Provider auth isolation, revision stability, manual auth & pinned binding ──
  {
    const stateDir = join(root, "auth-isolation");
    const db = openDatabase(stateDir);
    const outbox = createDispatchOutbox(db);
    let geminiAuthenticated = true;
    let chatgptAuthenticated = false;
    const manualLaunchStartUrls: string[] = [];

    // Verify chromeArguments honors custom startUrl for manual authentication.
    assert.ok(chromeArguments("/tmp/prof", "manual_authentication", "headed", "https://gemini.google.com/app").includes("https://gemini.google.com/app"));

    const fakeChrome = (generation: number) => ({
      profileDirectory: join(stateDir, "prof"),
      generation,
      browserPid: 9999,
      version: { product: "Chrome/test" },
      reused: false,
      launchDiagnostics: { product: "Chrome/test", remoteDebuggingEnabled: true, stderr: "" },
      cdp: {
        async send(method: string, params: Record<string, unknown> = {}) {
          if (method === "Browser.getVersion") return { product: "Chrome/test" };
          if (method === "Target.getTargets") {
            return {
              targetInfos: [
                { targetId: "gem-tab", type: "page", url: "https://gemini.google.com/app", title: "Gemini" },
                { targetId: "gpt-tab", type: "page", url: "https://chatgpt.com/", title: "ChatGPT" },
                { targetId: "custom-tab", type: "page", url: "https://custom-webui.example/chat/conv_abc12345", title: "Custom" },
              ],
            };
          }
          if (method === "Target.createTarget") {
            const url = String(params.url ?? "");
            return { targetId: url.includes("gemini") ? "fresh-gem-tab" : "fresh-gpt-tab" };
          }
          if (method === "Target.attachToTarget") {
            return { sessionId: `sess-${String(params.targetId)}` };
          }
          if (method === "Runtime.evaluate") {
            const expr = String(params.expression ?? "");
            if (expr.includes("gemini.google.com")) {
              return {
                result: {
                  value: {
                    url: "https://gemini.google.com/app",
                    authenticated: geminiAuthenticated,
                    login: !geminiAuthenticated,
                    verification: false,
                  },
                },
              };
            }
            return {
              result: {
                value: {
                  url: "https://chatgpt.com/",
                  authenticated: chatgptAuthenticated,
                  loginRequired: !chatgptAuthenticated,
                  verificationRequired: false,
                  unsupportedBrowser: false,
                },
              },
            };
          }
          return {};
        },
      } as unknown as CdpClient,
      async detach() {},
      async close() {},
    });

    const providers = new WebUiProviderRegistry();
    providers.register(new ChatGptProviderDriver());
    providers.register(new GeminiProviderDriver());
    // Register a custom provider supporting pinned binding to prove bindConversation is provider-neutral.
    const customDriver: WebUiProviderDriver = {
      provider: "custom-webui" as any,
      capabilities: {
        supportsNativeReviewDelivery: true,
        supportsDeliveryScopedClientSettlement: true,
        supportsProjectPolicy: false,
        supportsPinnedConversationBinding: true,
      },
      authenticationStartUrl: () => "https://custom-webui.example/",
      canonicalConversationIdentity: (url: string) => {
        const m = url.match(/^https:\/\/custom-webui\.example\/chat\/([A-Za-z0-9_-]{8,64})\/?$/);
        if (!m) return undefined;
        return {
          provider: "custom-webui" as any,
          conversationUrl: `https://custom-webui.example/chat/${m[1]}`,
          conversationKey: m[1]!,
          conversationFingerprint: createHash("sha256").update(`custom:${m[1]}`).digest("hex"),
        };
      },
      inspectAuthentication: async () => ({ provider: "custom-webui" as any, state: "authenticated", accountIdentityAssurance: "unverified" }),
      inspectCurrentProject: async () => { throw new Error("unused"); },
      openProject: async () => { throw new Error("unused"); },
      verifyProjectIdentity: async () => { throw new Error("unused"); },
      verifyProjectPolicy: async () => { throw new Error("unused"); },
      verifyProject: async () => { throw new Error("unused"); },
      createProject: async () => { throw new Error("unused"); },
      readManagedInstructions: async () => undefined,
      writeManagedInstructions: async () => {},
      openProjectComposer: async () => { throw new Error("unused"); },
      restoreConversation: async (i) => ({
        ok: true,
        observation: {
          provider: "custom-webui" as any,
          conversationUrl: i.conversationUrl,
          conversationKey: i.expectedConversationKey,
          conversationFingerprint: createHash("sha256").update(`custom:${i.expectedConversationKey}`).digest("hex"),
        },
      }),
      captureTurnBaseline: async (i) => ({ conversationKey: i.expectedConversationKey, userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }),
      submitFreshTurn: async () => { throw new Error("unused"); },
      submitTurn: async () => { throw new Error("unused"); },
      observeGeneration: async () => ({ state: "not_started", generating: false, readyForPrompt: true, authBlocked: false }),
    };
    providers.register(customDriver, { allowLegacyStubForTest: true });

    let manualExited = false;
    const controller = createReviewerBrowserController({
      database: db,
      stateDir,
      dispatchOutbox: outbox,
      providers,
      launchControlled: async (opts) => fakeChrome(opts.generation) as any,
      launchManualAuthentication: async (opts) => {
        manualLaunchStartUrls.push(opts.startUrl ?? "");
        return {
          browserPid: 9999999,
          browserProduct: "Google Chrome 136.0",
          launchDiagnostic: () => "",
          hasExited: () => manualExited,
          async releaseAfterExit() {},
          async close() { manualExited = true; return true; },
        };
      },
    });

    try {
      const routes = createReviewRouteStore(db, { providers });
      const threads = createReviewThreadStore(db);
      controller.createProfile({ profileId: "shared-prof", ownerPrincipalId: "owner-1", mode: "headed" });

      // Item 5: Gemini pinned_conversation route MUST be rejected (supportsPinnedConversationBinding === false).
      const now = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, created_at, last_used_at) values ('ws-1', ?, ?, ?)").run(root, now, now);
      for (const sid of ["sess-gem", "sess-gpt", "sess-custom", "sess-gem-pinned"]) {
        db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-1', 'owner-1', 'in_progress', ?, ?)").run(sid, now, now);
      }
      assert.throws(
        () => routes.configure({
          workSessionId: "sess-gem-pinned",
          ownerPrincipalId: "owner-1",
          ownerContextId: "ctx-1",
          enabled: true,
          mode: "pinned_conversation",
          maxReviewRounds: 2,
          deliveryTransport: "native_cdp",
          browserProfileId: "shared-prof",
          webuiProvider: "gemini",
        }),
        /does not support pinned_conversation binding/i,
      );

      // Item 5: Provider-neutral manual auth for Gemini opens gemini.google.com/app and updates ONLY Gemini provider row.
      controller.profiles.upsertProviderAuth({ profileId: "shared-prof", provider: "chatgpt", authState: "manual_auth_required" });
      manualExited = false;
      await controller.beginManualAuthentication("shared-prof", { provider: "gemini" });
      assert.equal(manualLaunchStartUrls.at(-1), "https://gemini.google.com/app", "manual auth must use provider's authenticationStartUrl()");
      manualExited = true;
      const gemManualAuth = await controller.completeManualAuthentication("shared-prof", { provider: "gemini" });
      assert.equal(gemManualAuth.status, "authenticated");
      assert.equal(controller.profiles.getProviderAuth("shared-prof", "gemini")?.authState, "authenticated");
      assert.equal(
        controller.profiles.getProviderAuth("shared-prof", "chatgpt")?.authState,
        "manual_auth_required",
        "Gemini manual authentication MUST NOT mark ChatGPT authenticated",
      );
      assert.equal(controller.profiles.get("shared-prof")?.status, "ready", "physical browser remains ready");
      const gemRevAfterManual = controller.profiles.getProviderAuth("shared-prof", "gemini")!.authRevision;

      // Setup fresh isolated routes for Gemini and ChatGPT on the SAME physical browser profile.
      const gemRoute = routes.configure({
        workSessionId: "sess-gem", ownerPrincipalId: "owner-1", ownerContextId: "ctx-1",
        enabled: true, mode: "isolated_review", maxReviewRounds: 2,
        deliveryTransport: "native_cdp", browserProfileId: "shared-prof", webuiProvider: "gemini",
      });
      const gptRoute = routes.configure({
        workSessionId: "sess-gpt", ownerPrincipalId: "owner-1", ownerContextId: "ctx-1",
        enabled: true, mode: "isolated_review", maxReviewRounds: 2,
        deliveryTransport: "native_cdp", browserProfileId: "shared-prof", webuiProvider: "chatgpt",
      });
      const gemThread = threads.activate({
        activationSecret: threads.createActivation({ routeId: gemRoute.id, ownerPrincipalId: "owner-1", reviewerPrincipalId: "owner-1" }).activationSecret,
        principalId: "owner-1", contextId: "ctx-gem",
      });
      const gptThread = threads.activate({
        activationSecret: threads.createActivation({ routeId: gptRoute.id, ownerPrincipalId: "owner-1", reviewerPrincipalId: "owner-1" }).activationSecret,
        principalId: "owner-1", contextId: "ctx-gpt",
      });

      const insertAttempt = (msgId: string, threadId: string, workSessionId: string, attemptId: string) => {
        db.sqlite.prepare(`insert into review_thread_messages
          (id, thread_id, route_epoch, work_session_id, handoff_id, submission_id, review_epoch, round_number, kind, payload_json, payload_sha256, status, created_at, updated_at)
          values (?, ?, 1, ?, ?, ?, 1, 1, 'review', '{}', ?, 'queued', ?, ?)`)
          .run(msgId, threadId, workSessionId, `h-${msgId}`, `s-${msgId}`, "a".repeat(64), now, now);
        db.sqlite.prepare(`insert into review_browser_turns
          (id, review_message_id, review_thread_id, route_epoch, profile_id, attempt_number, state, prompt_sha256, created_at)
          values (?, ?, ?, 1, 'shared-prof', 1, 'leased', ?, ?)`)
          .run(attemptId, msgId, threadId, "b".repeat(64), now);
      };

      // Case A: Gemini authenticated + ChatGPT logged out =>
      // Gemini succeeds, ChatGPT remains manual_auth_required, Gemini authRevision does NOT bump on routine turn!
      insertAttempt("msg-gem-1", gemThread.id, "sess-gem", "att-gem-1");
      const gemFresh1 = await controller.createFreshTurnTarget({ profileId: "shared-prof", attemptId: "att-gem-1" });
      assert.equal(gemFresh1.provider, "gemini");
      assert.equal(controller.profiles.getProviderAuth("shared-prof", "gemini")?.authState, "authenticated");
      assert.equal(
        controller.profiles.getProviderAuth("shared-prof", "gemini")?.authRevision,
        gemRevAfterManual,
        "routine positive Gemini observation must preserve authRevision",
      );
      assert.equal(
        controller.profiles.getProviderAuth("shared-prof", "chatgpt")?.authState,
        "manual_auth_required",
        "Gemini routine auth MUST NOT contaminate ChatGPT provider row",
      );
      assert.equal(controller.profiles.get("shared-prof")?.status, "ready", "physical browser stays usable");
      db.sqlite.prepare("update review_browser_turns set state = 'settled' where id = 'att-gem-1'").run();

      // Item 6: Durable manual_auth_provider survives controller restart!
      // Start manual auth for Gemini, shut down the controller, construct a brand-new
      // controller on the same SQLite DB, and call completeManualAuthentication WITHOUT
      // passing `{ provider }` — it MUST recover "gemini" from SQLite and leave ChatGPT untouched.
      controller.profiles.upsertProviderAuth({ profileId: "shared-prof", provider: "chatgpt", authState: "manual_auth_required" });
      controller.profiles.upsertProviderAuth({ profileId: "shared-prof", provider: "gemini", authState: "manual_auth_required" });
      geminiAuthenticated = true;
      chatgptAuthenticated = false;
      manualExited = false;
      await controller.beginManualAuthentication("shared-prof", { provider: "gemini" });
      assert.equal(controller.profiles.get("shared-prof")?.manualAuthProvider, "gemini", "manual_auth_provider must be durably persisted");
      await controller.close();

      manualExited = true;
      const restartedController = createReviewerBrowserController({
        database: db,
        stateDir,
        dispatchOutbox: outbox,
        providers,
        launchControlled: async (opts) => fakeChrome(opts.generation) as any,
      });
      try {
        const recoveredAuth = await restartedController.completeManualAuthentication("shared-prof");
        assert.equal(recoveredAuth.status, "authenticated", "restarted controller must complete Gemini manual auth without explicit provider arg");
        assert.equal(restartedController.profiles.getProviderAuth("shared-prof", "gemini")?.authState, "authenticated");
        assert.equal(restartedController.profiles.getProviderAuth("shared-prof", "chatgpt")?.authState, "manual_auth_required", "ChatGPT auth must remain untouched");
        assert.equal(restartedController.profiles.get("shared-prof")?.manualAuthProvider, undefined, "manual_auth_provider clears after completion");
      } finally {
        await restartedController.close();
      }

      // Item 7: Gemini Project binding fails BEFORE any remote effect or DB binding row
      {
        const { createWebUiProjectBindingStore } = await import("../webui-projects/store.js");
        const { createWebUiProjectService } = await import("../webui-projects/service.js");
        const { workspaceProjects } = await import("../db/schema.js");
        const projStore = createWebUiProjectBindingStore(db);
        let driverCalls = 0;
        const trapAdapter = {
          inspectProjectPolicy: async () => { driverCalls += 1; throw new Error("must not call inspectProjectPolicy for gemini"); },
          createProject: async () => { driverCalls += 1; throw new Error("must not call createProject for gemini"); },
          syncManagedProjectContext: async () => { driverCalls += 1; throw new Error("must not call syncManagedProjectContext for gemini"); },
          listCandidateProjects: async () => { driverCalls += 1; throw new Error("must not call listCandidateProjects for gemini"); },
        };
        const projectService = createWebUiProjectService({
          database: db,
          store: projStore,
          browserAdapter: trapAdapter as any,
          providers,
        });
        const wsProjId = "wproj_gem_fail_before_effect";
        db.db.insert(workspaceProjects).values({
          id: wsProjId,
          canonicalRoot: root,
          createdAt: now,
          lastUsedAt: now,
        }).run();

        const gemProjRes = await projectService.ensureBinding({
          workspaceProjectId: wsProjId,
          browserProfileId: "shared-prof",
          provider: "gemini",
          allowCreate: true,
        });
        assert.equal(gemProjRes.ok, false, "Gemini Project creation must fail closed");
        if (!gemProjRes.ok) {
          assert.equal(
            gemProjRes.code,
            "provider_project_policy_unsupported",
            `expected provider_project_policy_unsupported, got ${gemProjRes.code}: ${gemProjRes.message}`,
          );
        }
        assert.equal(driverCalls, 0, "Gemini Project rejection must happen BEFORE any browser driver call");
        assert.equal(projStore.listForWorkspaceProject(wsProjId).length, 0, "Gemini Project rejection must leave ZERO binding rows");
      }

      // Item 8: Exact-route-epoch fencing on settleForSupervisorDecision
      {
        const { createReviewerJobStore } = await import("../review-thread/reviewer-job-store.js");
        const jobsEpoch = createReviewerJobStore(db);
        const supMsgId = "msg-sup-epoch-2";
        const supDecId = "sup-dec-epoch-test";
        db.sqlite.prepare(`insert into review_thread_messages
          (id, thread_id, route_epoch, work_session_id, handoff_id, submission_id, review_epoch, round_number, kind, payload_json, payload_sha256, status, created_at, updated_at)
          values (?, ?, 2, 'sess-gem', ?, 'sub-sup', 1, 1, 'supervisor_decision', '{}', ?, 'presenting', ?, ?)`)
          .run(supMsgId, gemThread.id, supDecId, "c".repeat(64), now, now);
        db.sqlite.prepare(`insert into review_browser_turns
          (id, review_message_id, review_thread_id, route_epoch, profile_id, attempt_number, state, prompt_sha256, created_at)
          values ('att-sup-epoch-2', ?, ?, 2, 'shared-prof', 1, 'awaiting_feedback', ?, ?)`)
          .run(supMsgId, gemThread.id, "d".repeat(64), now);

        // Wrong route epoch (1) MUST NOT settle epoch 2 turn!
        jobsEpoch.settleForSupervisorDecision({ decisionId: supDecId, routeEpoch: 1 });
        const afterWrongEpoch = db.sqlite.prepare("select state from review_browser_turns where id = 'att-sup-epoch-2'").get() as { state: string };
        assert.equal(afterWrongEpoch.state, "awaiting_feedback", "stale routeEpoch=1 must NOT settle routeEpoch=2 supervisor decision turn");

        // Exact route epoch (2) settles cleanly!
        jobsEpoch.settleForSupervisorDecision({ decisionId: supDecId, routeEpoch: 2 });
        const afterExactEpoch = db.sqlite.prepare("select state from review_browser_turns where id = 'att-sup-epoch-2'").get() as { state: string };
        assert.equal(afterExactEpoch.state, "settled", "exact routeEpoch=2 must settle supervisor decision turn");
      }

      // Item 9: Provider-scoped `(profileId, provider)` outbox auth suspension & recovery
      {
        const evGptSusp = outbox.enqueue({
          eventType: "reviewer.browser_turn.ready",
          aggregateId: "msg-susp-gpt",
          aggregateRevision: 1,
          payload: { messageId: "msg-susp-gpt", threadId: gptThread.id, profileId: "shared-prof", provider: "chatgpt", routeEpoch: 1, revision: 1 },
        });
        const evGemSusp = outbox.enqueue({
          eventType: "reviewer.browser_turn.ready",
          aggregateId: "msg-susp-gem",
          aggregateRevision: 1,
          payload: { messageId: "msg-susp-gem", threadId: gemThread.id, profileId: "shared-prof", provider: "gemini", routeEpoch: 1, revision: 1 },
        });
        const cGpt = outbox.claimNext("worker-susp", 10_000, ["reviewer.browser_turn.ready"])!;
        outbox.markSuspended({ eventId: cGpt.id, claimOwner: "worker-susp", claimToken: cGpt.claimToken! }, "review_browser_auth_suspended:manual_auth_required");
        const cGem = outbox.claimNext("worker-susp", 10_000, ["reviewer.browser_turn.ready"])!;
        outbox.markSuspended({ eventId: cGem.id, claimOwner: "worker-susp", claimToken: cGem.claimToken! }, "review_browser_auth_suspended:manual_auth_required");

        assert.equal(outbox.get(evGptSusp.id)?.status, "suspended");
        assert.equal(outbox.get(evGemSusp.id)?.status, "suspended");

        // Resuming Gemini auth on shared-prof MUST resume ONLY Gemini, leaving ChatGPT suspended!
        const resumedGem = outbox.resumeSuspendedForProfileProvider!(
          "reviewer.browser_turn.ready",
          "shared-prof",
          "gemini",
          "review_browser_auth_suspended:",
        );
        assert.equal(resumedGem, 1, "only the Gemini turn on shared-prof should resume");
        assert.equal(outbox.get(evGemSusp.id)?.status, "pending");
        assert.equal(outbox.get(evGptSusp.id)?.status, "suspended", "ChatGPT turn on shared-prof must stay suspended when only Gemini recovers");

        // Now resume ChatGPT auth on shared-prof -> resumes ONLY ChatGPT!
        const resumedGpt = outbox.resumeSuspendedForProfileProvider!(
          "reviewer.browser_turn.ready",
          "shared-prof",
          "chatgpt",
          "review_browser_auth_suspended:",
        );
        assert.equal(resumedGpt, 1);
        assert.equal(outbox.get(evGptSusp.id)?.status, "pending");
      }

      // Item 10: Gemini driver hardening (HTTPS identity, prompt size parity, unavailable baseline)
      {
        const { GeminiProviderDriver } = await import("./gemini-provider-driver.js");
        const gemHardened = new GeminiProviderDriver();
        assert.equal(
          gemHardened.canonicalConversationIdentity("http://gemini.google.com/app/abcd1234"),
          undefined,
          "non-HTTPS Gemini URLs must be rejected",
        );
        assert.equal(
          gemHardened.canonicalConversationIdentity("https://gemini.google.com/app/abcd1234")?.conversationKey,
          "abcd1234",
        );
        const hugePrompt = "x".repeat(49_000);
        const dummyCtx = {
          profileId: "shared-prof",
          browserGeneration: 1,
          targetId: "t-hard",
          sessionId: "s-hard",
          cdp: { send: async () => ({ result: { value: undefined } }) },
        } as any;
        const oversizedTurn = await gemHardened.submitTurn({
          context: dummyCtx,
          conversationUrl: "https://gemini.google.com/app/abcd1234",
          expectedConversationKey: "abcd1234",
          promptText: hugePrompt,
          attemptId: "att-oversized",
        });
        assert.equal(oversizedTurn.status, "rejected");
        assert.equal(oversizedTurn.reason, "prompt_size_invalid", "submitTurn must enforce same 48KB prompt-size limit as submitFreshTurn");

        const missingBaseline = await gemHardened.submitFreshTurn({
          context: dummyCtx,
          promptText: "Review this patch",
          attemptId: "att-missing-baseline",
        });
        assert.equal(missingBaseline.status, "rejected");
        assert.equal(missingBaseline.reason, "baseline_observation_unavailable", "unavailable baseline must fail closed instead of assuming 0 messages");
      }

      // Case B (Reverse): ChatGPT authenticated + Gemini logged out =>
      // Gemini turn fails with login_required -> Gemini row becomes manual_auth_required,
      // ChatGPT row stays authenticated, physical browser stays ready and ChatGPT turn succeeds!
      geminiAuthenticated = false;
      chatgptAuthenticated = true;
      controller.profiles.upsertProviderAuth({ profileId: "shared-prof", provider: "chatgpt", authState: "authenticated", verified: true });
      const gptRevBefore = controller.profiles.getProviderAuth("shared-prof", "chatgpt")!.authRevision;

      insertAttempt("msg-gem-2", gemThread.id, "sess-gem", "att-gem-2");
      await assert.rejects(
        () => controller.createFreshTurnTarget({ profileId: "shared-prof", attemptId: "att-gem-2" }),
        /login_required/,
      );
      assert.equal(controller.profiles.getProviderAuth("shared-prof", "gemini")?.authState, "manual_auth_required");
      assert.equal(
        controller.profiles.getProviderAuth("shared-prof", "chatgpt")?.authState,
        "authenticated",
        "Gemini logout MUST NOT contaminate ChatGPT provider row",
      );
      assert.equal(controller.profiles.get("shared-prof")?.status, "ready", "physical browser remains ready after Gemini logout");
      db.sqlite.prepare("update review_browser_turns set state = 'blocked_auth' where id = 'att-gem-2'").run();

      insertAttempt("msg-gpt-1", gptThread.id, "sess-gpt", "att-gpt-1");
      const gptFresh = await controller.createFreshTurnTarget({ profileId: "shared-prof", attemptId: "att-gpt-1" });
      assert.equal(gptFresh.provider, "chatgpt");
      assert.equal(controller.profiles.getProviderAuth("shared-prof", "chatgpt")?.authState, "authenticated");
      assert.equal(
        controller.profiles.getProviderAuth("shared-prof", "chatgpt")?.authRevision,
        gptRevBefore,
        "routine positive ChatGPT observation must preserve authRevision",
      );
      assert.equal(
        controller.profiles.getProviderAuth("shared-prof", "gemini")?.authState,
        "manual_auth_required",
        "ChatGPT routine auth MUST NOT contaminate Gemini provider row",
      );
      db.sqlite.prepare("update review_browser_turns set state = 'settled' where id = 'att-gpt-1'").run();

      // Item 5: Provider-neutral bindConversation works on non-ChatGPT custom provider!
      const customRoute = routes.configure({
        workSessionId: "sess-custom", ownerPrincipalId: "owner-1", ownerContextId: "ctx-1",
        enabled: true, mode: "pinned_conversation", maxReviewRounds: 2,
        deliveryTransport: "native_cdp", browserProfileId: "shared-prof", webuiProvider: "custom-webui",
      });
      const customThread = threads.activate({
        activationSecret: threads.createActivation({ routeId: customRoute.id, ownerPrincipalId: "owner-1", reviewerPrincipalId: "owner-1" }).activationSecret,
        principalId: "owner-1", contextId: "ctx-custom",
      });
      const customBinding = await controller.bindConversation({
        profileId: "shared-prof",
        reviewThreadId: customThread.id,
        targetId: "custom-tab",
        principalId: "owner-1",
      });
      assert.equal(customBinding.conversationKey, "conv_abc12345");
      assert.equal(customBinding.conversationUrl, "https://custom-webui.example/chat/conv_abc12345");
      assert.equal(controller.profiles.getProviderAuth("shared-prof", "custom-webui")?.authState, "authenticated");
    } finally {
      await controller.close();
      db.close();
    }
  }

  // ── 3. Item 6: Provider/host-scoped MCP tool-catalog assurance ──
  {
    const stateDir = join(root, "catalog-provider-scope");
    const workspaceDir = join(root, "catalog-ws");
    mkdirSync(workspaceDir, { recursive: true });
    const webuiSecret = "w".repeat(48);
    const config = {
      ...loadConfig({
        KONTROL_HOST: "127.0.0.1",
        KONTROL_PORT: "0",
        KONTROL_AUTH_MODE: "tunnel",
        KONTROL_DEPLOYMENT_PROFILE: "webui_supervised",
        KONTROL_STATE_DIR: stateDir,
        KONTROL_ALLOWED_ROOTS: workspaceDir,
        KONTROL_POLICY_MODE: "allow",
        KONTROL_ACP_ENABLED: "true",
        KONTROL_ACP_REVIEWER_SECRET: "r".repeat(48),
        KONTROL_ACP_AGENT_SECRET: "a".repeat(48),
        KONTROL_ACP_ADAPTER_SECRET: "b".repeat(48),
        KONTROL_WEBUI_REVIEWER_SECRET: webuiSecret,
        KONTROL_WEBUI_BROWSER_PROFILE_ID: "default-reviewer",
      }),
      expectedBuildId: "testbuildprovider1",
    };

    const instance = createServer(config);
    const server = instance.app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    async function mcpPost(headers: Record<string, string>, body: unknown) {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: any;
      if (text.trim().startsWith("event:") || text.includes("\ndata:")) {
        const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
        parsed = dataLine ? JSON.parse(dataLine.slice(5).trim()) : undefined;
      } else if (text.trim()) {
        parsed = JSON.parse(text);
      }
      return { status: res.status, sessionId: res.headers.get("mcp-session-id") ?? undefined, body: parsed };
    }

    async function readReadyz(provider: string) {
      const res = await fetch(`${baseUrl}/internal/webui-readyz?provider=${encodeURIComponent(provider)}`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      });
      return res.json() as Promise<any>;
    }

    try {
      // ChatGPT connector discovers current catalog; Gemini has NOT.
      const gptInit = await mcpPost(
        { "x-kontrol-webui-reviewer-token": webuiSecret, "x-kontrol-webui-provider": "chatgpt" },
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "openai-tunnel-client", version: "0.0.10" } } },
      );
      assert.equal(gptInit.status, 200);
      await mcpPost(
        { "x-kontrol-webui-reviewer-token": webuiSecret, "x-kontrol-webui-provider": "chatgpt", "mcp-session-id": gptInit.sessionId! },
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      );
      await mcpPost(
        { "x-kontrol-webui-reviewer-token": webuiSecret, "x-kontrol-webui-provider": "chatgpt", "mcp-session-id": gptInit.sessionId! },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      );

      const gptReady = await readReadyz("chatgpt");
      const gemReadyBefore = await readReadyz("gemini");
      assert.equal(gptReady.toolSurfaceAssurance, "discovered_current", "ChatGPT catalog must be discovered_current");
      assert.equal(gemReadyBefore.toolSurfaceAssurance, "unknown", "Gemini catalog must remain unknown when only ChatGPT discovered tools/list");

      // Verify dispatcher behavior with provider-scoped assurance:
      // ChatGPT catalog current + Gemini catalog stale => ChatGPT allowed, Gemini suspended;
      // Gemini refreshed => Gemini allowed!
      const dispDb = openDatabase(join(root, "disp-catalog-scope"));
      try {
        const outbox = createDispatchOutbox(dispDb);
        const routes = createReviewRouteStore(dispDb);
        const threads = createReviewThreadStore(dispDb);
        const jobs = createReviewerJobStore(dispDb);
        const now = new Date().toISOString();
        dispDb.sqlite.prepare("insert into workspace_sessions (id, root, created_at, last_used_at) values ('ws-d', ?, ?, ?)").run(workspaceDir, now, now);
        for (const sid of ["work-gpt", "work-gem"]) {
          dispDb.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-d', 'owner-1', 'awaiting_review', ?, ?)").run(sid, now, now);
        }
        const profileStoreController = createReviewerBrowserController({
          database: dispDb,
          stateDir: join(root, "disp-catalog-scope"),
        });
        profileStoreController.createProfile({ profileId: "disp-prof", ownerPrincipalId: "owner-1", mode: "headed" });
        profileStoreController.profiles.transition({ profileId: "disp-prof", expectedGeneration: 0, status: "starting" });
        profileStoreController.profiles.transition({ profileId: "disp-prof", expectedGeneration: 1, status: "ready", browserReady: true });
        profileStoreController.profiles.upsertProviderAuth({ profileId: "disp-prof", provider: "chatgpt", authState: "authenticated", verified: true });
        profileStoreController.profiles.upsertProviderAuth({ profileId: "disp-prof", provider: "gemini", authState: "authenticated", verified: true });

        const rGpt = routes.configure({ workSessionId: "work-gpt", ownerPrincipalId: "owner-1", ownerContextId: "c1", enabled: true, mode: "isolated_review", maxReviewRounds: 2, deliveryTransport: "native_cdp", browserProfileId: "disp-prof", webuiProvider: "chatgpt" });
        const rGem = routes.configure({ workSessionId: "work-gem", ownerPrincipalId: "owner-1", ownerContextId: "c1", enabled: true, mode: "isolated_review", maxReviewRounds: 2, deliveryTransport: "native_cdp", browserProfileId: "disp-prof", webuiProvider: "gemini" });
        const tGpt = threads.ensureAutomatedTransportBinding({ routeId: rGpt.id, reviewerPrincipalId: "webui-reviewer", browserProfileId: "disp-prof" });
        const tGem = threads.ensureAutomatedTransportBinding({ routeId: rGem.id, reviewerPrincipalId: "webui-reviewer", browserProfileId: "disp-prof" });

        const enqueueReview = (id: string, threadId: string, routeId: string, workSessionId: string) => {
          const payload = JSON.stringify({ version: 1, workSessionId, submission: { submissionId: `sub-${id}`, roundNumber: 1, reviewEpoch: 1, summary: "ok", diffSha256: "d".repeat(64) } });
          const sha = createHash("sha256").update(payload).digest("hex");
          dispDb.sqlite.prepare(`insert into review_handoffs (id, route_id, work_session_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, diff_sha256, route_epoch, round_number, status, revision, created_at) values (?, ?, ?, ?, 1, 'filesystem', 'snap', ?, 1, 1, 'ready', 1, ?)`)
            .run(`hoff-${id}`, routeId, workSessionId, `sub-${id}`, "d".repeat(64), now);
          dispDb.sqlite.prepare(`insert into review_thread_messages (id, thread_id, route_epoch, work_session_id, handoff_id, submission_id, review_epoch, round_number, kind, payload_json, payload_sha256, status, revision, created_at, updated_at) values (?, ?, 1, ?, ?, ?, 1, 1, 'review', ?, ?, 'queued', 1, ?, ?)`)
            .run(`msg-${id}`, threadId, workSessionId, `hoff-${id}`, `sub-${id}`, payload, sha, now, now);
          return outbox.enqueue({
            eventType: "reviewer.browser_turn.ready",
            aggregateId: `msg-${id}`,
            aggregateRevision: 1,
            payload: { messageId: `msg-${id}`, threadId, profileId: "disp-prof", routeEpoch: 1, revision: 1, conversationPolicy: "fresh_ephemeral" },
          });
        };

        const evGpt = enqueueReview("gpt", tGpt.id, rGpt.id, "work-gpt");
        const evGem = enqueueReview("gem", tGem.id, rGem.id, "work-gem");

        const dispatchedSessions: string[] = [];
        const providerAssurance: Record<string, "qualified" | "discovered_current" | "incompatible" | "unknown"> = {
          chatgpt: "discovered_current",
          gemini: "unknown",
        };
        const fakeBrowser = {
          profiles: profileStoreController.profiles,
          ensureProfileReady: async () => profileStoreController.profiles.get("disp-prof")!,
          createFreshTurnTarget: async ({ attemptId }: { profileId: string; attemptId: string }) => {
            const row = dispDb.sqlite.prepare("select review_thread_id as tid from review_browser_turns where id = ?").get(attemptId) as { tid: string };
            const prov = row.tid === tGem.id ? "gemini" : "chatgpt";
            dispatchedSessions.push(prov);
            return {
              provider: prov,
              target: { targetId: `t-${prov}`, sessionId: `s-${prov}`, conversationUrl: "https://example.test", conversationKey: "", browserGeneration: 1 },
              context: { profileId: "disp-prof", browserGeneration: 1, cdp: {} as CdpClient, targetId: `t-${prov}`, sessionId: `s-${prov}` },
              driver: {
                submitFreshTurn: async () => ({ status: "accepted" as const, submittedAt: now, conversationKey: `k-${prov}`, conversationUrl: `https://example.test/${prov}`, conversationFingerprint: "f".repeat(64) }),
                observeGeneration: async () => ({ state: "finished" as const, generating: false, readyForPrompt: true, authBlocked: false }),
              },
            } as any;
          },
          closeFreshTurnTarget: async () => true,
        } as any;

        const dispatcher = createReviewerTurnDispatcher({
          outbox,
          jobs,
          browser: fakeBrowser,
          requireQualifiedToolSurface: true,
          observeIntervalMs: 10,
          generationDeadlineMs: 100,
          checkToolSurfaceAssurance: (_protocol, workSessionId) => {
            const route = routes.getRouteBySession(workSessionId);
            const prov = route?.webuiProvider || "chatgpt";
            return providerAssurance[prov] ?? "unknown";
          },
        });
        dispatcher.start();
        await dispatcher.drainOnce();

        assert.deepEqual(dispatchedSessions, ["chatgpt"], "ChatGPT dispatch must proceed while Gemini is suspended");
        assert.equal(outbox.get(evGem.id)?.status, "suspended");
        assert.equal(outbox.get(evGem.id)?.lastError, "webui_tool_surface_unavailable");

        // Now Gemini WebUI MCP connector refreshes its catalog on the live server!
        const gemInit = await mcpPost(
          { "x-kontrol-webui-reviewer-token": webuiSecret, "x-kontrol-webui-provider": "gemini" },
          { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "gemini-ocliv-connector", version: "1.0.0" } } },
        );
        assert.equal(gemInit.status, 200);
        await mcpPost(
          { "x-kontrol-webui-reviewer-token": webuiSecret, "x-kontrol-webui-provider": "gemini", "mcp-session-id": gemInit.sessionId! },
          { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
        );
        await mcpPost(
          { "x-kontrol-webui-reviewer-token": webuiSecret, "x-kontrol-webui-provider": "gemini", "mcp-session-id": gemInit.sessionId! },
          { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        );
        const gemReadyAfter = await readReadyz("gemini");
        assert.equal(gemReadyAfter.toolSurfaceAssurance, "discovered_current", "Gemini catalog must become discovered_current after Gemini tools/list");

        // Requeue message + resume suspended outbox event with Gemini assurance now current.
        providerAssurance.gemini = gemReadyAfter.toolSurfaceAssurance;
        dispDb.sqlite.prepare("update review_thread_messages set status = 'queued' where id = 'msg-gem'").run();
        outbox.resumeSuspendedByReason("reviewer.browser_turn.ready", "webui_tool_surface_unavailable");
        await dispatcher.drainOnce();
        await dispatcher.stopAndDrain();
        assert.deepEqual(dispatchedSessions, ["chatgpt", "gemini"], "Gemini dispatch must proceed once Gemini catalog is refreshed");
        assert.equal(outbox.get(evGem.id)?.status, "completed");
        assert.equal(outbox.get(evGpt.id)?.status, "completed");
      } finally {
        dispDb.close();
      }
    } finally {
      await instance.close().catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("provider-parity.test.ts: all assertions passed");
