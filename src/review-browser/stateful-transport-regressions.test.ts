/**
 * Stateful Browser & Closed-Loop Transport Regression Suite (D01–D14).
 *
 * Uses a genuine stateful in-memory CDP/DOM simulator (mutable tab URL,
 * composer value, hydration delay ticks, send-button availability, user-message
 * DOM list, and fault injection) coupled to Kontrol's real SQLite stores,
 * `ChatGptPageDriver`, `ReviewerJobStore`, `ReviewerTurnDispatcher`,
 * `ReviewWorkflowService`, `classifyBrowserTurnBlocker`,
 * `matchesFixturePermissionContract`, and `verifyPersistentReviewLoopCausalChain`.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createAgentRegistryManager } from "../acp-registry.js";
import {
  classifyBrowserTurnBlocker,
  createReviewedTaskFixturePermissionContract,
  matchesFixturePermissionContract,
  verifyPersistentReviewLoopCausalChain,
} from "../cli/qualification.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import {
  reviewBrowserProfiles,
  reviewThreadMessages,
  webuiProjectBindings,
} from "../db/schema.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import {
  CANONICAL_TERMINAL_EVENT_TYPE_SET,
  workSessionTerminalOutcome,
  workSessionTerminalOutcomeFromStatus,
} from "../work-session-lifecycle.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import type { CdpClient } from "./cdp-client.js";
import { ChatGptPageDriver } from "./chatgpt-page-driver.js";
import {
  recordDeliverySettlementCommit,
} from "./settlement-provenance.js";
import type { BoundReviewerTarget } from "./target-binding.js";
import { WebUiProviderRegistry, type WebUiProviderDriver } from "./provider-driver.js";
import { createReviewerTurnDispatcher } from "./turn-dispatcher.js";
import { REVIEW_TURN_EVENT } from "./dispatch/types.js";
import type { TurnBaseline } from "./turn-types.js";

interface SimulatedDomTab {
  url: string;
  composerHydrationCountdown: number;
  composerText: string;
  sendControlState: "ready" | "ambiguous";
  sendClicks: number;
  userMessages: string[];
  appendUserMessageOnSend: boolean;
  navigateToOnSend?: string;
  driftUrlBeforeSecondInspect?: string;
  inspectCount: number;
  generating: boolean;
  assistantReplyText: string;
}

function createStatefulChatGptCdp(tab: SimulatedDomTab): CdpClient {
  return {
    async send(method: string, params: Record<string, unknown> = {}) {
      if (method === "Input.insertText") {
        tab.composerText += String(params.text ?? "");
        return {};
      }
      if (method === "Input.dispatchMouseEvent") {
        if (params.type === "mouseReleased") {
          tab.sendClicks += 1;
          const sentPrompt = tab.composerText;
          tab.composerText = "";
          if (tab.navigateToOnSend) {
            tab.url = tab.navigateToOnSend;
          }
          if (tab.appendUserMessageOnSend) {
            tab.userMessages.push(sentPrompt);
          }
        }
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression ?? "");

        // 1. Fresh home readiness inspection (`inspectFreshHomePage`)
        if (expr.includes("homeUrl")) {
          if (tab.composerHydrationCountdown > 0) {
            tab.composerHydrationCountdown -= 1;
            return { result: { value: { status: "composer_unavailable" } } };
          }
          return { result: { value: { status: "ready", homeUrl: tab.url } } };
        }

        // 2. Bound conversation readiness inspection (`inspectPage` / `readiness`)
        if (expr.includes("conversation_mismatch") || expr.includes("composer_unavailable")) {
          tab.inspectCount += 1;
          if (tab.driftUrlBeforeSecondInspect && tab.inspectCount >= 3) {
            tab.url = tab.driftUrlBeforeSecondInspect;
            tab.driftUrlBeforeSecondInspect = undefined;
          }
          if (tab.composerHydrationCountdown > 0) {
            tab.composerHydrationCountdown -= 1;
            return { result: { value: { status: "composer_unavailable" } } };
          }
          const convKey = tab.url.includes("/c/") ? tab.url.split("/c/")[1]!.split(/[?#]/)[0]! : "";
          return {
            result: {
              value: {
                status: tab.generating ? "generation_active" : "ready",
                url: tab.url,
                conversationUrl: tab.url,
                conversationKey: convKey,
                href: tab.url,
                composerCount: 1,
                composerDisabled: false,
                generating: tab.generating,
              },
            },
          };
        }

        // 3. `inspectAndFocusComposer`
        if (expr.includes("e.focus()")) {
          if (tab.composerText.trim().length > 0) {
            return { result: { value: { ok: false, reason: "composer_not_empty", text: tab.composerText } } };
          }
          return { result: { value: { ok: true, text: "" } } };
        }

        // 4. `verifyComposerContainsPrompt`
        if (expr.includes("return ('value'in e")) {
          const match = expr.match(/===("(?:[^"\\]|\\.)*") \|\|/);
          const expected = match ? JSON.parse(match[1]!) : "";
          return { result: { value: tab.composerText.trim() === String(expected).trim() } };
        }

        // 5. `locateActionableSendControl` / `observeFinalPreSendSnapshot`
        if (expr.includes("send_control_obstructed") || expr.includes("r.left+r.width/2")) {
          if (tab.sendControlState === "ambiguous") {
            return { result: { value: { ok: false, reason: "send_control_ambiguous", text: tab.composerText } } };
          }
          return { result: { value: { ok: true, x: 420, y: 680, hidden: false, documentVisibility: "visible", conversationUrl: tab.url, text: tab.composerText } } };
        }

        // 6. Fresh post-send DOM user-message observation (K-002)
        if (expr.includes("matchedPrompt")) {
          const expectedMatch = expr.match(/const expected=("(?:[^"\\]|\\.)*");/);
          const expected = expectedMatch ? JSON.parse(expectedMatch[1]!) : "";
          const matchedPrompt = tab.userMessages.some((m) => m.replace(/\r\n?/g, "\n").trim() === expected);
          return {
            result: {
              value: {
                href: tab.url,
                userMessageCount: tab.userMessages.length,
                matchedPrompt,
              },
            },
          };
        }

        // 7. Bound post-send DOM user-message observation
        if (expr.includes("new Promise(resolve")) {
          const expectedMatch = expr.match(/const expected=(.+?);/);
          const expected = expectedMatch ? JSON.parse(expectedMatch[1]!) : "";
          const matched = tab.userMessages.some((m) => m.replace(/\r\n?/g, "\n").trim() === expected);
          return {
            result: {
              value: {
                accepted: matched,
                count: tab.userMessages.length,
                matched,
              },
            },
          };
        }

        // 8. Prior-attempt / baseline user message read
        if (expr.includes("data-message-author-role=\"user\"")) {
          return {
            result: {
              value: {
                userMessageCount: tab.userMessages.length,
                assistantMessageCount: tab.assistantReplyText ? 1 : 0,
                texts: [...tab.userMessages],
              },
            },
          };
        }

        return { result: { value: { ok: true, text: tab.composerText, href: tab.url } } };
      }
      return {};
    },
  } as unknown as CdpClient;
}

function makeTarget(
  url: string,
  targetId = "tab-1",
  _ownership: "owned_transient" | "human_owned_bound" = "owned_transient",
): BoundReviewerTarget {
  const convKey = url.includes("/c/") ? url.split("/c/")[1]! : "fresh-home";
  return {
    targetId,
    sessionId: `cdp-${targetId}`,
    browserGeneration: 1,
    conversationUrl: url,
    conversationKey: convKey,
  };
}

// ============================================================================
// D01: Delayed composer hydration
// ============================================================================
{
  const tab: SimulatedDomTab = {
    url: "https://chatgpt.com/",
    composerHydrationCountdown: 3,
    composerText: "",
    sendControlState: "ready",
    sendClicks: 0,
    userMessages: [],
    appendUserMessageOnSend: true,
    navigateToOnSend: "https://chatgpt.com/c/conv_d01_hydrated_12345",
    inspectCount: 0,
    generating: false,
    assistantReplyText: "",
  };
  const driver = new ChatGptPageDriver(createStatefulChatGptCdp(tab), makeTarget("https://chatgpt.com/"));
  const prompt = "KONTROL_D01_REVIEW_PROMPT_HYDRATION";

  const prep = await driver.prepareFreshDraft({ prompt, attemptId: "attempt-d01", hydrationTimeoutMs: 2_000 });
  assert.equal(prep.status, "prepared", `D01 expected prepared, got ${JSON.stringify(prep)}`);
  assert.equal(tab.composerHydrationCountdown, 0, "D01 waited for delayed hydration");
  assert.equal(tab.sendClicks, 0, "D01 preparation never clicks Send");

  let beforeSendInvoked = false;
  const sub = await driver.dispatchPreparedDraft({
    draft: prep.draft,
    onBeforeSend: () => { beforeSendInvoked = true; },
    conversationTimeoutMs: 1_500,
  });
  assert.equal(beforeSendInvoked, true, "D01 invoked onBeforeSend right before Send click");
  assert.equal(tab.sendClicks, 1);
  assert.equal(sub.status, "accepted", `D01 expected accepted, got ${JSON.stringify(sub)}`);
  assert.equal(sub.conversationKey, "conv_d01_hydrated_12345");
  assert.equal(sub.acceptanceEvidence?.verifiedBy, "dom_user_message_exact", "D01 recorded positive DOM user-message match");
  console.log("PASS D01: delayed composer hydration prepares and accepts with DOM evidence");
}

// ============================================================================
// D02: Foreign nonempty composer (never overwritten)
// ============================================================================
{
  const foreignDraft = "Hey ChatGPT, here is my personal draft that Kontrol must NEVER delete.";
  const tab: SimulatedDomTab = {
    url: "https://chatgpt.com/c/conv_d02_bound_123456",
    composerHydrationCountdown: 0,
    composerText: foreignDraft,
    sendControlState: "ready",
    sendClicks: 0,
    userMessages: [],
    appendUserMessageOnSend: true,
    inspectCount: 0,
    generating: false,
    assistantReplyText: "",
  };
  const driver = new ChatGptPageDriver(
    createStatefulChatGptCdp(tab),
    makeTarget(tab.url, "tab-d02", "human_owned_bound"),
  );
  const baseline: TurnBaseline = {
    conversationKey: "conv_d02_bound_123456",
    userMessageCount: 0,
    assistantMessageCount: 0,
    capturedAt: new Date().toISOString(),
  };
  const prep = await driver.prepareBoundDraft({
    prompt: "KONTROL_D02_PROMPT",
    attemptId: "attempt-d02",
    expectedConversationKey: "conv_d02_bound_123456",
    baseline,
  });
  assert.equal(prep.status, "rejected");
  if (prep.status === "rejected") {
    assert.equal(prep.reason, "foreign_draft_present");
    assert.equal(prep.foreignDraftPresent, true);
  }
  assert.equal(tab.composerText, foreignDraft, "D02 MUST preserve foreign human draft intact");
  assert.equal(tab.sendClicks, 0, "D02 MUST never click Send when foreign draft exists");
  const blocker = classifyBrowserTurnBlocker({ id: "turn-d02", state: "blocked_browser", errorCode: "foreign_draft_present" });
  assert.equal(blocker?.category, "foreign_draft_conflict");
  assert.equal(blocker?.shouldAbortWait, true);
  console.log("PASS D02: foreign nonempty composer preserved untouched and immediately classified");
}

// ============================================================================
// D03: Existing exact Kontrol draft (preserved & identified)
// ============================================================================
{
  const prompt = "KONTROL_D03_EXACT_DRAFT_PROMPT";
  const tab: SimulatedDomTab = {
    url: "https://chatgpt.com/c/conv_d03_bound_123456",
    composerHydrationCountdown: 0,
    composerText: prompt,
    sendControlState: "ready",
    sendClicks: 0,
    userMessages: [],
    appendUserMessageOnSend: true,
    inspectCount: 0,
    generating: false,
    assistantReplyText: "",
  };
  const driver = new ChatGptPageDriver(
    createStatefulChatGptCdp(tab),
    makeTarget(tab.url, "tab-d03", "human_owned_bound"),
  );
  const baseline: TurnBaseline = {
    conversationKey: "conv_d03_bound_123456",
    userMessageCount: 0,
    assistantMessageCount: 0,
    capturedAt: new Date().toISOString(),
  };
  const prep = await driver.prepareBoundDraft({
    prompt,
    attemptId: "attempt-d03",
    expectedConversationKey: "conv_d03_bound_123456",
    baseline,
  });
  assert.equal(prep.status, "rejected");
  if (prep.status === "rejected") {
    assert.equal(prep.reason, "kontrol_draft_present");
    assert.equal(prep.draftPresent, true);
  }
  assert.equal(tab.composerText, prompt, "D03 preserves existing Kontrol draft without duplicating");
  const blocker = classifyBrowserTurnBlocker({ id: "turn-d03", state: "blocked_browser", errorCode: "kontrol_draft_present", draftPresent: true });
  assert.equal(blocker?.category, "kontrol_draft_preserved");
  assert.equal(blocker?.shouldAbortWait, true);
  console.log("PASS D03: existing exact Kontrol draft identified and preserved");
}

// ============================================================================
// D05: URL-only navigation without matching DOM user message -> uncertain (K-002)
// ============================================================================
{
  const tab: SimulatedDomTab = {
    url: "https://chatgpt.com/",
    composerHydrationCountdown: 0,
    composerText: "",
    sendControlState: "ready",
    sendClicks: 0,
    userMessages: [],
    appendUserMessageOnSend: false, // URL navigates, but user message NEVER appears in DOM
    navigateToOnSend: "https://chatgpt.com/c/conv_d05_url_only_999",
    inspectCount: 0,
    generating: false,
    assistantReplyText: "",
  };
  const driver = new ChatGptPageDriver(createStatefulChatGptCdp(tab), makeTarget("https://chatgpt.com/"));
  const prep = await driver.prepareFreshDraft({ prompt: "KONTROL_D05_URL_ONLY", attemptId: "attempt-d05" });
  assert.equal(prep.status, "prepared");
  const sub = await driver.dispatchPreparedDraft({ draft: prep.draft, conversationTimeoutMs: 400 });
  assert.equal(sub.status, "uncertain", `D05 URL-only navigation without DOM user message MUST be uncertain, got ${JSON.stringify(sub)}`);
  assert.equal(tab.sendClicks, 1);
  console.log("PASS D05: URL-only navigation without DOM user-message confirmation classified uncertain (K-002)");
}

// ============================================================================
// D06: Destination changes during preparation (TOCTOU drift before Send)
// ============================================================================
{
  const tab: SimulatedDomTab = {
    url: "https://chatgpt.com/c/conv_d06_expected_1234",
    composerHydrationCountdown: 0,
    composerText: "",
    sendControlState: "ready",
    sendClicks: 0,
    userMessages: [],
    appendUserMessageOnSend: true,
    driftUrlBeforeSecondInspect: "https://chatgpt.com/c/conv_d06_drifted_9999",
    inspectCount: 0,
    generating: false,
    assistantReplyText: "",
  };
  const driver = new ChatGptPageDriver(
    createStatefulChatGptCdp(tab),
    makeTarget(tab.url, "tab-d06", "human_owned_bound"),
  );
  const baseline: TurnBaseline = {
    conversationKey: "conv_d06_expected_1234",
    userMessageCount: 0,
    assistantMessageCount: 0,
    capturedAt: new Date().toISOString(),
  };
  const prep = await driver.prepareBoundDraft({
    prompt: "KONTROL_D06_DRIFT",
    attemptId: "attempt-d06",
    expectedConversationKey: "conv_d06_expected_1234",
    baseline,
  });
  assert.equal(prep.status, "prepared");
  const sub = await driver.dispatchPreparedDraft({ draft: prep.draft });
  assert.equal(sub.status, "rejected", `D06 destination drift must reject before Send, got ${JSON.stringify(sub)}`);
  if (sub.status === "rejected") {
    assert.equal(sub.reason, "wrong_conversation");
  }
  assert.equal(tab.sendClicks, 0, "D06 MUST NOT click Send after destination drift");
  console.log("PASS D06: destination TOCTOU drift rejected before Send click");
}

// ============================================================================
// D04, D07, D08, D09, D10, D12, D13 — Stateful Dispatcher + JobStore SQLite Suite
// ============================================================================
{
  const dir = mkdtempSync(join(tmpdir(), "kontrol-d04-d13-"));
  const db = openDatabase(dir);
  try {
    const workspaces = new SqliteWorkspaceStore(db);
    const workSessions = createWorkSessionManager(db);
    const reviewRoutes = createReviewRouteStore(db);
    const reviewThreadsStore = createReviewThreadStore(db);
    const outbox = createDispatchOutbox(db);
    const jobStore = createReviewerJobStore(db);

    const seedQueuedTurn = (label: string) => {
      const ws = workspaces.createSession({ id: `ws-${label}`, root: dir });
      const sess = workSessions.create({
        workspaceSessionId: ws.id,
        submittedBy: "reviewer",
        completionPolicy: "webui_approval_required",
      });
      const sub = workSessions.submitForReview({
        workSessionId: sess.id,
        diff: `--- a/f.js\n+++ b/f.js\n+// ${label}\n`,
        message: `Submission ${label}`,
        snapshotKind: "filesystem",
        snapshotRef: `fs:${label.padEnd(64, "0").slice(0, 64)}`,
      });
      const route = reviewRoutes.configure({
        workSessionId: sess.id,
        ownerPrincipalId: "principal-alpha",
        ownerContextId: `ctx-${label}`,
        enabled: true,
        mode: "isolated_review",
        deliveryTransport: "native_cdp",
        browserProfileId: "prof-main",
        webuiProvider: "chatgpt",
        settlementMode: "delivery_scoped_client",
        expectedReturnPathPrincipalId: "principal-alpha",
        expectedConnectorIdentity: "connector-alpha",
        maxReviewRounds: 5,
      });
      reviewThreadsStore.ensureAutomatedTransportBinding({
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        reviewerPrincipalId: "webui-reviewer",
        browserProfileId: "prof-main",
      });
      const handoff = reviewRoutes.createHandoff({
        routeId: route.id,
        workSessionId: sess.id,
        submissionId: sub.id,
        reviewEpoch: sub.reviewEpoch,
        snapshotKind: "filesystem",
        snapshotRef: `fs:${label.padEnd(64, "0").slice(0, 64)}`,
        diffSha256: sub.diffSha256 ?? "a".repeat(64),
        roundNumber: 1,
      });
      const payloadJson = JSON.stringify({ version: 1, workSessionId: sess.id, submissionId: sub.id, label });
      reviewRoutes.setReviewPacket({
        handoffId: handoff.id,
        payloadJson,
        payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
      });
      const msg = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, handoff.id)).get()!;
      return { ws, sess, sub, route, handoff, msg };
    };

    // --- D04: Draft prepared, then send_control_ambiguous -> blocked_browser (NOT uncertain, NOT requeued, tab preserved) ---
    {
      const { msg, route } = seedQueuedTurn("d04");
      let closedFreshTargets = 0;
      const tabD04: SimulatedDomTab = {
        url: "https://chatgpt.com/",
        composerHydrationCountdown: 0,
        composerText: "",
        sendControlState: "ready",
        sendClicks: 0,
        userMessages: [],
        appendUserMessageOnSend: true,
        inspectCount: 0,
        generating: false,
        assistantReplyText: "",
      };
      const cdpD04 = createStatefulChatGptCdp(tabD04);
      const targetD04 = makeTarget("https://chatgpt.com/", "tab-d04-fresh", "owned_transient");
      const pageDriver = new ChatGptPageDriver(cdpD04, targetD04);

      outbox.enqueue({
        eventType: REVIEW_TURN_EVENT,
        aggregateId: msg.id,
        aggregateRevision: msg.revision,
        payload: {
          messageId: msg.id,
          threadId: msg.threadId,
          profileId: "prof-main",
          provider: "chatgpt",
          routeEpoch: route.routeEpoch,
          revision: msg.revision,
          conversationPolicy: "fresh_ephemeral",
        },
      });

      const fakeProfile = {
        id: "prof-main",
        authState: "authenticated",
        authRevision: 1,
        generation: 1,
        status: "running",
        mode: "controlled",
      };
      const dispatcher = createReviewerTurnDispatcher({
        outbox,
        jobs: jobStore,
        browser: {
          profiles: {
            get: () => fakeProfile,
            getProviderAuth: () => ({ authState: "authenticated", authRevision: 1 }),
          },
          ensureProfileReady: async () => fakeProfile,
          createFreshTurnTarget: async () => ({
            target: targetD04,
            context: { cdp: cdpD04, target: targetD04 },
            driver: {
              provider: "chatgpt",
              prepareTurnDraft: async (input: any) => {
                const res = await pageDriver.prepareFreshDraft({ prompt: input.promptText, attemptId: input.attemptId });
                // Flip Send control to ambiguous AFTER draft preparation succeeds!
                tabD04.sendControlState = "ambiguous";
                return res;
              },
              dispatchPreparedDraft: (input: any) => pageDriver.dispatchPreparedDraft(input),
              submitFreshTurn: () => { throw new Error("should use 2-stage draft flow"); },
              observeGeneration: async () => ({ state: "finished" as const }),
            },
          }),
          closeFreshTurnTarget: async () => { closedFreshTargets += 1; },
        } as any,
      });

      dispatcher.start();
      await dispatcher.drainOnce();
      await dispatcher.stopAndDrain();
      assert.equal(closedFreshTargets, 0, "D04 MUST preserve the tab containing the prepared Kontrol draft");
      const turnRow = db.sqlite.prepare(
        "select state, delivery_phase, draft_present, error_code from review_browser_turns where review_message_id = ?",
      ).get(msg.id) as {
        state: string;
        delivery_phase: string;
        draft_present: number;
        error_code: string;
      };
      assert.equal(turnRow.state, "blocked_browser");
      assert.equal(turnRow.delivery_phase, "draft_prepared");
      assert.equal(turnRow.draft_present, 1);
      assert.equal(turnRow.error_code, "send_control_ambiguous");
      const msgRow = db.sqlite.prepare("select status from review_thread_messages where id = ?").get(msg.id) as { status: string };
      assert.notEqual(msgRow.status, "queued", "D04 MUST NOT silently requeue a prepared draft to spam duplicate tabs");
      console.log("PASS D04: draft_prepared + send_control_ambiguous fences blocked_browser without closing tab or spamming retries");
    }

    // --- D07: Duplicate dispatch event is idempotent / never sends twice ---
    {
      const { msg } = seedQueuedTurn("d07");
      const claim1 = jobStore.claim({ messageId: msg.id, profileId: "prof-main", browserGeneration: 1 });
      assert.ok(claim1, "D07 first claim succeeds");
      const claim2 = jobStore.claim({ messageId: msg.id, profileId: "prof-main", browserGeneration: 1 });
      assert.equal(claim2, undefined, "D07 duplicate claim for already-claimed message returns undefined");
      console.log("PASS D07: duplicate dispatch event cannot double-claim or double-send");
    }

    // --- D08: Controller restart with prepared draft -> blocked_browser (lease_expired_with_prepared_draft), NOT requeued ---
    {
      const { msg, route } = seedQueuedTurn("d08");
      const claimed = jobStore.claim({ messageId: msg.id, profileId: "prof-main", browserGeneration: 1 })!;
      jobStore.recordDraftPrepared!({
        attemptId: claimed.attemptId,
        leaseToken: claimed.leaseToken,
        profileId: "prof-main",
        browserGeneration: 1,
        draftSha256: "d".repeat(64),
      });
      db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?")
        .run("2020-01-01T00:00:00.000Z", claimed.attemptId);

      const reconciled = jobStore.reconcileExpiredAttempts({ now: "2026-11-24T12:00:00.000Z", limit: 20 });
      assert.ok(reconciled.fenced >= 1, "D08 prepared draft must be fenced, not silently requeued");
      const turnAfter = db.sqlite.prepare(
        "select state, error_code, draft_present from review_browser_turns where id = ?",
      ).get(claimed.attemptId) as { state: string; error_code: string; draft_present: number };
      assert.equal(turnAfter.state, "blocked_browser");
      assert.equal(turnAfter.error_code, "lease_expired_with_prepared_draft");
      assert.equal(turnAfter.draft_present, 1);
      const msgAfter = db.sqlite.prepare("select status from review_thread_messages where id = ?").get(msg.id) as { status: string };
      assert.notEqual(msgAfter.status, "queued");

      const recovered = jobStore.resolvePreparedDraftForRetry!({
        attemptId: claimed.attemptId,
        reviewThreadId: msg.threadId,
        routeEpoch: route.routeEpoch,
        reviewerPrincipalId: "operator-1",
        observedDraftSha256: "d".repeat(64),
        recoveryAction: "confirmed_draft_removed",
        inspectionEvidence: "Confirmed draft cleared in Chrome tab",
      });
      assert.equal(recovered.messageId, msg.id, "D08 explicit recovery returns messageId");
      const msgRecovered = db.sqlite.prepare("select status from review_thread_messages where id = ?").get(msg.id) as { status: string };
      assert.equal(msgRecovered.status, "queued", "D08 explicit recovery requeues message cleanly");
      console.log("PASS D08: controller restart with prepared draft fences blocked_browser until explicit recovery");
    }

    // --- D09: Controller restart after crossing send boundary (dispatching) -> uncertain, never auto-requeued ---
    {
      const { msg } = seedQueuedTurn("d09");
      const claimed = jobStore.claim({ messageId: msg.id, profileId: "prof-main", browserGeneration: 1 })!;
      jobStore.recordDraftPrepared!({
        attemptId: claimed.attemptId,
        leaseToken: claimed.leaseToken,
        profileId: "prof-main",
        browserGeneration: 1,
        draftSha256: "e".repeat(64),
      });
      jobStore.transition({
        attemptId: claimed.attemptId,
        leaseToken: claimed.leaseToken,
        profileId: "prof-main",
        browserGeneration: 1,
        nextStatus: "dispatching",
        deliveryPhase: "submission_dispatched",
      });
      db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?")
        .run("2020-01-01T00:00:00.000Z", claimed.attemptId);

      const reconciled = jobStore.reconcileExpiredAttempts({ now: "2026-11-24T12:00:00.000Z", limit: 20 });
      assert.ok(reconciled.uncertain >= 1, "D09 post-send expired lease must become uncertain");
      const turnAfter = db.sqlite.prepare("select state, error_code from review_browser_turns where id = ?").get(claimed.attemptId) as {
        state: string;
        error_code: string;
      };
      assert.equal(turnAfter.state, "uncertain");
      assert.equal(turnAfter.error_code, "lease_expired_after_dispatch_boundary");
      const msgAfter = db.sqlite.prepare("select status from review_thread_messages where id = ?").get(msg.id) as { status: string };
      assert.notEqual(msgAfter.status, "queued", "D09 dispatching turn MUST NEVER auto-requeue");
      console.log("PASS D09: controller restart during dispatching fences uncertain and forbids auto-requeue");
    }

    // --- D10: Authenticated settlement arrives during generation observation -> clean exit without uncertain ---
    {
      const { msg, route, handoff } = seedQueuedTurn("d10");
      const tabD10: SimulatedDomTab = {
        url: "https://chatgpt.com/",
        composerHydrationCountdown: 0,
        composerText: "",
        sendControlState: "ready",
        sendClicks: 0,
        userMessages: [],
        appendUserMessageOnSend: true,
        navigateToOnSend: "https://chatgpt.com/c/conv_d10_settled_1234",
        inspectCount: 0,
        generating: true,
        assistantReplyText: "",
      };
      const cdpD10 = createStatefulChatGptCdp(tabD10);
      const targetD10 = makeTarget("https://chatgpt.com/", "tab-d10-fresh", "owned_transient");
      const pageDriver = new ChatGptPageDriver(cdpD10, targetD10);

      outbox.enqueue({
        eventType: REVIEW_TURN_EVENT,
        aggregateId: msg.id,
        aggregateRevision: msg.revision,
        payload: {
          messageId: msg.id,
          threadId: msg.threadId,
          profileId: "prof-main",
          provider: "chatgpt",
          routeEpoch: route.routeEpoch,
          revision: msg.revision,
          conversationPolicy: "fresh_ephemeral",
        },
      });

      const fakeProfileD10 = {
        id: "prof-main",
        authState: "authenticated",
        authRevision: 1,
        generation: 1,
        status: "running",
        mode: "controlled",
      };
      const dispatcher = createReviewerTurnDispatcher({
        outbox,
        jobs: jobStore,
        observeIntervalMs: 10,
        generationDeadlineMs: 250,
        browser: {
          profiles: {
            get: () => fakeProfileD10,
            getProviderAuth: () => ({ authState: "authenticated", authRevision: 1 }),
          },
          ensureProfileReady: async () => fakeProfileD10,
          createFreshTurnTarget: async () => ({
            target: targetD10,
            context: { cdp: cdpD10, target: targetD10 },
            driver: {
              provider: "chatgpt",
              prepareTurnDraft: (input: any) => pageDriver.prepareFreshDraft({ prompt: input.promptText, attemptId: input.attemptId }),
              dispatchPreparedDraft: (input: any) => pageDriver.dispatchPreparedDraft({ ...input, conversationTimeoutMs: 1_500 }),
              submitFreshTurn: () => { throw new Error("unused"); },
              observeGeneration: async () => {
                // Concurrent authenticated settlement arrives while model is generating
                jobStore.settleForFeedback({
                  handoffId: handoff.id,
                  routeEpoch: route.routeEpoch,
                  verdict: "approve",
                });
                return { state: "generating" as const };
              },
            },
          }),
          closeFreshTurnTarget: async () => undefined,
        } as any,
      });

      dispatcher.start();
      await dispatcher.drainOnce();
      await dispatcher.stopAndDrain();
      const turnRow = db.sqlite.prepare("select state, error_code, delivery_phase from review_browser_turns where review_message_id = ?").get(msg.id) as { state: string; error_code: string | null; delivery_phase: string | null };
      assert.equal(turnRow.state, "feedback_committed", `D10 MUST NOT downgrade settled turn to uncertain (got ${JSON.stringify(turnRow)})`);
      console.log("PASS D10: authenticated settlement during generation observation exits cleanly without uncertain");
    }

    // --- D12: Concurrent sessions remain isolated ---
    {
      const sessA = seedQueuedTurn("d12a");
      const sessB = seedQueuedTurn("d12b");
      const claimA = jobStore.claim({ messageId: sessA.msg.id, profileId: "prof-main", browserGeneration: 1 })!;
      const claimB = jobStore.claim({ messageId: sessB.msg.id, profileId: "prof-main", browserGeneration: 1 })!;
      assert.notEqual(claimA.attemptId, claimB.attemptId);
      assert.notEqual(claimA.leaseToken, claimB.leaseToken);
      jobStore.settleForFeedback({ handoffId: sessA.handoff.id, routeEpoch: sessA.route.routeEpoch, verdict: "approve" });
      const turnA = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(claimA.attemptId) as { state: string };
      const turnB = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(claimB.attemptId) as { state: string };
      assert.equal(turnA.state, "feedback_committed");
      assert.equal(turnB.state, "leased", "D12 settling session A MUST NOT mutate session B");
      console.log("PASS D12: concurrent sessions and settlement scopes remain strictly isolated");
    }

    // --- D13: External host requests human connector authorization -> blocked_auth ---
    {
      const { msg } = seedQueuedTurn("d13");
      const claimed = jobStore.claim({ messageId: msg.id, profileId: "prof-main", browserGeneration: 1 })!;
      jobStore.transition({
        attemptId: claimed.attemptId,
        leaseToken: claimed.leaseToken,
        profileId: "prof-main",
        browserGeneration: 1,
        nextStatus: "blocked_auth",
        errorCode: "connector_authorization_required",
      });
      const turnRow = db.sqlite.prepare("select state, error_code from review_browser_turns where id = ?").get(claimed.attemptId) as {
        state: string;
        error_code: string;
      };
      assert.equal(turnRow.state, "blocked_auth");
      assert.equal(turnRow.error_code, "connector_authorization_required");
      const blocker = classifyBrowserTurnBlocker({
        id: claimed.attemptId,
        state: turnRow.state,
        errorCode: turnRow.error_code,
      });
      assert.equal(blocker?.category, "user_action_required");
      assert.equal(blocker?.shouldAbortWait, true);
      assert.match(blocker?.recoveryAction ?? "", /connector authorization/i);
      console.log("PASS D13: external host connector authorization prompt suspends as blocked_auth with immediate recovery guidance");
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ============================================================================
// D11: Round 2 resumes in exact same persistent reviewer conversation
//      (BOTH persistent_session_thread AND persistent_project_thread; K-006/K-007/K-008)
// ============================================================================
for (const mode of ["persistent_session_thread", "persistent_project_thread"] as const) {
  const dir = mkdtempSync(join(tmpdir(), `kontrol-d11-${mode}-`));
  const db = openDatabase(dir);
  try {
    const workspaces = new SqliteWorkspaceStore(db);
    const workSessions = createWorkSessionManager(db);
    const reviewRoutes = createReviewRouteStore(db);
    const eventStore = createEventStore(db);
    const continuationManager = createContinuationManager(db);
    const agentRegistry = createAgentRegistryManager(db);

    const ws = workspaces.createSession({ id: `ws-${mode}`, root: dir });
    const sess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer",
      completionPolicy: "webui_approval_required",
    });
    const run = agentRegistry.createRun({
      agentId: "agent-hermes",
      agentName: "hermes-agent",
      workSessionId: sess.id,
      workspaceSessionId: ws.id,
      inputPreview: "D11 test",
    });
    agentRegistry.beginDispatchAttempt({
      key: `idem-1-${mode}`,
      runId: run.runId,
      agentId: "agent-hermes",
      attemptNumber: 1,
    });
    agentRegistry.updateDispatchAttempt(`idem-1-${mode}`, { status: "accepted" });
    agentRegistry.beginDispatchAttempt({
      key: `idem-2-${mode}`,
      runId: run.runId,
      agentId: "agent-hermes",
      attemptNumber: 2,
    });
    agentRegistry.updateDispatchAttempt(`idem-2-${mode}`, { status: "accepted" });

    let bindingId: string | undefined;
    if (mode === "persistent_project_thread") {
      const nowIso = new Date().toISOString();
      const wsProjectRow = db.sqlite.prepare("select project_id as projectId from workspace_sessions where id = ?").get(ws.id) as { projectId: string };
      db.db.insert(reviewBrowserProfiles).values({
        id: "prof-d11",
        ownerPrincipalId: "oauth-client:d11",
        browserEngine: "chromium",
        mode: "controlled",
        status: "running",
        authState: "authenticated",
        authRevision: 1,
        accountIdentitySha256: "b".repeat(64),
        accountIdentityAssurance: "verified",
        generation: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      }).run();
      bindingId = "binding-d11";
      db.db.insert(webuiProjectBindings).values({
        id: bindingId,
        workspaceProjectId: wsProjectRow.projectId,
        browserProfileId: "prof-d11",
        provider: "chatgpt",
        webuiProjectKey: "g-p-d11proj01",
        webuiProjectUrl: "https://chatgpt.com/g/g-p-d11proj01/project",
        webuiProjectTitle: "D11 Project",
        contextPolicyVersion: 1,
        contextPolicySha256: "a".repeat(64),
        memoryMode: "project_only",
        contextIsolationAssurance: "verified",
        sharingStatus: "private",
        verifiedAuthRevision: 1,
        verifiedAccountIdentitySha256: "b".repeat(64),
        accountIdentityAssurance: "verified",
        status: "active",
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      }).run();
    }

    const route = reviewRoutes.configure({
      workSessionId: sess.id,
      ownerPrincipalId: "oauth-client:d11",
      ownerContextId: `ctx-d11-${mode}`,
      enabled: true,
      mode,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-d11",
      webuiProvider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      expectedReturnPathPrincipalId: "oauth-client:d11",
      expectedConnectorIdentity: "oauth-client:d11",
      ...(bindingId ? {
        webuiProjectBindingId: bindingId,
        webuiProjectBindingRevision: 1,
      } : {}),
      maxReviewRounds: 5,
    });
    const reviewThreadsStore = createReviewThreadStore(db);
    const thread = reviewThreadsStore.ensureAutomatedTransportBinding({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: "prof-d11",
    });
    const sharedConvKey = `conv_d11_${mode}_123456`;
    const sharedConvFp = "c".repeat(64);
    db.sqlite.prepare("update review_threads set conversation_key = ?, conversation_fingerprint = ? where id = ?")
      .run(sharedConvKey, sharedConvFp, thread.id);

    const sub1 = workSessions.submitForReview({
      workSessionId: sess.id,
      diff: "",
      message: "round 1",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"1".repeat(64)}`,
    });
    const ho1 = reviewRoutes.createHandoff({
      routeId: route.id,
      workSessionId: sess.id,
      submissionId: sub1.id,
      reviewEpoch: sub1.reviewEpoch,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"1".repeat(64)}`,
      diffSha256: sub1.diffSha256 ?? "1".repeat(64),
      roundNumber: 1,
    });
    const turn1Id = `turn-1-${mode}`;
    const msg1 = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, ho1.id)).get()!;
    db.sqlite.prepare(`
      insert into review_browser_turns (
        id, review_thread_id, review_message_id, profile_id, route_epoch, attempt_number,
        prompt_sha256, state, delivery_phase, attempt_conversation_key, conversation_fingerprint, created_at
      ) values (?, ?, ?, ?, ?, 1, ?, 'feedback_committed', 'settled', ?, ?, ?)
    `).run(turn1Id, thread.id, msg1.id, "prof-d11", 1, "1".repeat(64), sharedConvKey, sharedConvFp, "2026-11-24T12:00:00.000Z");
    recordDeliverySettlementCommit(db, {
      deliveryId: turn1Id,
      protocol: "kontrol.review-browser-prompt.v1",
      authorityKind: "delivery_scoped_client",
      principalId: "oauth-client:d11",
      connectorIdentity: "oauth-client:d11",
      provider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      normalizedRequestSha256: "1".repeat(64),
      resourceId: sub1.id,
      workSessionId: sess.id,
      routeId: route.id,
      routeEpoch: 1,
      outcomeId: `settle-1-${mode}`,
      result: { ok: true, verdict: "changes_requested" },
      committedAt: "2026-11-24T12:00:06.000Z",
    });
    const fb1 = workSessions.submitFeedback({
      workSessionId: sess.id,
      submissionId: sub1.id,
      verdict: "changes_requested",
      comments: "fix math.js",
    });
    continuationManager.create({
      sessionId: sess.id,
      reviewId: fb1.id,
      feedbackEventId: "evt-fb-1",
      verdict: "changes_requested",
      feedbackSummary: "fix math.js",
    });

    const sub2 = workSessions.submitForReview({
      workSessionId: sess.id,
      diff: "+return a + b;",
      message: "round 2",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"2".repeat(64)}`,
    });
    const ho2 = reviewRoutes.createHandoff({
      routeId: route.id,
      workSessionId: sess.id,
      submissionId: sub2.id,
      reviewEpoch: sub2.reviewEpoch,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"2".repeat(64)}`,
      diffSha256: sub2.diffSha256 ?? "2".repeat(64),
      roundNumber: 2,
    });
    const turn2Id = `turn-2-${mode}`;
    const msg2 = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, ho2.id)).get()!;
    db.sqlite.prepare(`
      insert into review_browser_turns (
        id, review_thread_id, review_message_id, profile_id, route_epoch, attempt_number,
        prompt_sha256, state, delivery_phase, attempt_conversation_key, conversation_fingerprint, created_at
      ) values (?, ?, ?, ?, ?, 1, ?, 'feedback_committed', 'settled', ?, ?, ?)
    `).run(turn2Id, thread.id, msg2.id, "prof-d11", 1, "2".repeat(64), sharedConvKey, sharedConvFp, "2026-11-24T12:01:00.000Z");
    recordDeliverySettlementCommit(db, {
      deliveryId: turn2Id,
      protocol: "kontrol.review-browser-prompt.v1",
      authorityKind: "delivery_scoped_client",
      principalId: "oauth-client:d11",
      connectorIdentity: "oauth-client:d11",
      provider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      normalizedRequestSha256: "2".repeat(64),
      resourceId: sub2.id,
      workSessionId: sess.id,
      routeId: route.id,
      routeEpoch: 1,
      outcomeId: `settle-2-${mode}`,
      result: { ok: true, verdict: "approve" },
      committedAt: "2026-11-24T12:01:06.000Z",
    });
    workSessions.submitFeedback({
      workSessionId: sess.id,
      submissionId: sub2.id,
      verdict: "approve",
      comments: "looks good",
    });
    eventStore.appendEvent({
      type: "agent.run.approved",
      sessionId: sess.id,
      payload: { verdict: "approve" },
    });
    db.sqlite.prepare("update review_routes set completed_review_rounds = 2 where id = ?").run(route.id);

    const chain = verifyPersistentReviewLoopCausalChain(dir, sess.id, ws.id, mode);
    assert.equal(chain.conversationMode, mode);
    assert.equal(chain.firstSubmissionId, sub1.id);
    assert.equal(chain.secondSubmissionId, sub2.id);
    assert.equal(chain.firstAttemptId, turn1Id);
    assert.equal(chain.secondAttemptId, turn2Id);
    assert.equal(chain.firstFeedbackVerdict, "changes_requested");
    assert.equal(chain.secondFeedbackVerdict, "approve");
    assert.equal(chain.terminalEventType, "agent.run.approved");

    db.sqlite.prepare("update review_browser_turns set attempt_conversation_key = 'conv_drifted_other' where id = ?").run(turn2Id);
    assert.throws(
      () => verifyPersistentReviewLoopCausalChain(dir, sess.id, ws.id, mode),
      /conversation identity drifted/i,
    );
    // Restore conversation key and verify Q-006 strict continuation causality & producer provenance checks:
    db.sqlite.prepare("update review_browser_turns set attempt_conversation_key = ? where id = ?").run(sharedConvKey, turn2Id);
    db.sqlite.prepare("update continuations set review_id = 'fb-unrelated' where session_id = ?").run(sess.id);
    assert.throws(
      () => verifyPersistentReviewLoopCausalChain(dir, sess.id, ws.id, mode),
      /Q-006/i,
      "Q-006 MUST reject continuation whose review_id does not match submission #1 feedback",
    );
    db.sqlite.prepare("update continuations set review_id = ? where session_id = ?").run(fb1.id, sess.id);
    db.sqlite.prepare("update work_session_submissions set producer_run_id = ?, producer_attempt_number = 99 where id = ?")
      .run(run.runId, sub2.id);
    assert.throws(
      () => verifyPersistentReviewLoopCausalChain(dir, sess.id, ws.id, mode),
      /Q-006/i,
      "Q-006 MUST reject submission #2 whose producer_attempt_number mismatches continuation dispatch attempt",
    );
    console.log(`PASS D11 (${mode}): exact 2-round causal chain, conversation drift & Q-006 continuation causality verified`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ============================================================================
// D14: Cancellation produces consistent terminal projection (K-009) + Section 6 Fixture Contract
// ============================================================================
{
  const dir = mkdtempSync(join(tmpdir(), "kontrol-d14-"));
  const db = openDatabase(dir);
  try {
    const workspaces = new SqliteWorkspaceStore(db);
    const workSessions = createWorkSessionManager(db);
    const eventStore = createEventStore(db);
    const continuationManager = createContinuationManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const workflow = createReviewWorkflowService({
      workSessions,
      eventStore,
      continuationManager,
      agentRegistry,
      db,
    });

    const ws = workspaces.createSession({ id: "ws-d14", root: dir });
    const sess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer",
      completionPolicy: "webui_approval_required",
    });

    const cancelRes = workflow.cancelSession({ sessionId: sess.id, reason: "D14 operator cancel" });
    assert.equal(cancelRes.status, "cancelled");

    const latestEvents = db.sqlite.prepare("select type from event_log where session_id = ? order by seq desc").all(sess.id) as Array<{ type: string }>;
    const terminalEvent = latestEvents.find((e) => CANONICAL_TERMINAL_EVENT_TYPE_SET.has(e.type));
    assert.ok(terminalEvent, "D14 canonical terminal event set MUST match agent.run.cancelled");
    assert.equal(terminalEvent.type, "agent.run.cancelled");
    assert.equal(workSessionTerminalOutcome(terminalEvent.type, "webui_approval_required")?.status, "cancelled");
    assert.equal(workSessionTerminalOutcomeFromStatus("cancelled", "webui_approval_required")?.status, "cancelled");

    const contract = createReviewedTaskFixturePermissionContract(dir);
    assert.equal(
      matchesFixturePermissionContract({ kind: "agent_permission", tool: "edit", path: join(dir, "math.js") }, contract).allowed,
      true,
    );
    assert.equal(
      matchesFixturePermissionContract({ kind: "agent_permission", tool: "bash", command: "npm test" }, contract).allowed,
      true,
    );
    assert.equal(
      matchesFixturePermissionContract({ kind: "agent_permission", tool: "bash", command: "rm -rf / && echo math.js" }, contract).allowed,
      false,
      "Section 6 MUST reject shell injection containing 'math.js' substring",
    );
    assert.equal(
      matchesFixturePermissionContract({ kind: "agent_permission", tool: "edit", path: join(dir, "package.json") }, contract).allowed,
      false,
      "Section 6 MUST reject non-fixture file mutations",
    );
    console.log("PASS D14 + Section 6: cancellation terminal projection consistent & fixture permission contract strict");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ============================================================================
// B-001, B-003, B-004, B-005 — Second-Pass Browser Transport Hardening Suite
// ============================================================================
{
  // B-001: Production provider registry requires staged prepareTurnDraft + dispatchPreparedDraft
  const registry = new WebUiProviderRegistry();
  const incompleteDriver = {
    provider: "chatgpt",
    capabilities: {
      supportsNativeReviewDelivery: true,
      supportsDeliveryScopedClientSettlement: true,
      supportsProjectPolicy: true,
      supportsPinnedConversationBinding: true,
    },
    authenticationStartUrl: () => "https://chatgpt.com/",
    inspectAuthentication: async () => { throw new Error("unused"); },
    inspectCurrentProject: async () => { throw new Error("unused"); },
    openProject: async () => { throw new Error("unused"); },
    verifyProjectIdentity: async () => { throw new Error("unused"); },
    verifyProjectPolicy: async () => { throw new Error("unused"); },
    verifyProject: async () => { throw new Error("unused"); },
    createProject: async () => { throw new Error("unused"); },
    readManagedInstructions: async () => undefined,
    writeManagedInstructions: async () => {},
    openProjectComposer: async () => { throw new Error("unused"); },
    restoreConversation: async () => { throw new Error("unused"); },
    canonicalConversationIdentity: () => undefined,
    captureTurnBaseline: async () => ({ conversationKey: "", userMessageCount: 0, assistantMessageCount: 0, capturedAt: "" }),
    submitFreshTurn: async () => { throw new Error("unused"); },
    submitTurn: async () => { throw new Error("unused"); },
    observeGeneration: async () => { throw new Error("unused"); },
  } as WebUiProviderDriver;
  assert.throws(
    () => registry.register(incompleteDriver),
    /MUST implement staged prepareTurnDraft and dispatchPreparedDraft/,
    "B-001: production registry MUST reject native-delivery driver missing staged draft/dispatch methods",
  );
  registry.register(incompleteDriver, { allowLegacyStubForTest: true });
  assert.ok(registry.get("chatgpt"), "B-001: explicit test-stub escape hatch still works");

  // B-003 + B-004: Prepared-draft recovery survives full SQLite close + reopen (process restart),
  // AND owned_transient target is preserved on draft_prepared block vs disposed on settlement!
  const dir = mkdtempSync(join(tmpdir(), "kontrol-b003-b004-"));
  let db = openDatabase(dir);
  let attemptId = "";
  let handoffId = "";
  let threadIdB003 = "";
  try {
    const workspaces = new SqliteWorkspaceStore(db);
    const workSessions = createWorkSessionManager(db);
    const reviewRoutes = createReviewRouteStore(db);
    const threads = createReviewThreadStore(db);
    const jobs = createReviewerJobStore(db);
    const ws = workspaces.createSession({ id: "ws-b003", root: dir });
    const sess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer",
      completionPolicy: "webui_approval_required",
    });
    const route = reviewRoutes.configure({
      workSessionId: sess.id,
      ownerPrincipalId: "owner-b003",
      ownerContextId: "ctx-b003",
      enabled: true,
      mode: "isolated_review",
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-b003",
      webuiProvider: "chatgpt",
      settlementMode: "reviewer_only",
      maxReviewRounds: 5,
    });
    const boundThread = threads.ensureAutomatedTransportBinding({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: "prof-b003",
    });
    threadIdB003 = boundThread.id;
    const sub = workSessions.submitForReview({
      workSessionId: sess.id,
      diff: "+ok",
      message: "b003",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"b".repeat(64)}`,
    });
    const ho = reviewRoutes.createHandoff({
      routeId: route.id,
      workSessionId: sess.id,
      submissionId: sub.id,
      reviewEpoch: sub.reviewEpoch,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"b".repeat(64)}`,
      diffSha256: sub.diffSha256 ?? "b".repeat(64),
      roundNumber: 1,
    });
    handoffId = ho.id;
    const payloadJsonB003 = JSON.stringify({ version: 1, workSessionId: sess.id, submissionId: sub.id, label: "b003" });
    reviewRoutes.setReviewPacket({
      handoffId: ho.id,
      payloadJson: payloadJsonB003,
      payloadSha256: createHash("sha256").update(payloadJsonB003).digest("hex"),
    });
    const msg = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, ho.id)).get()!;
    const claimed = jobs.claim({
      messageId: msg.id,
      profileId: "prof-b003",
      browserGeneration: 1,
      leaseMs: 30_000,
    })!;
    attemptId = claimed.attemptId;
    jobs.bindFreshAttemptTarget!({
      attemptId: claimed.attemptId,
      leaseToken: claimed.leaseToken,
      profileId: "prof-b003",
      browserGeneration: 1,
      targetId: "transient-tab-b004",
      targetOwnership: "owned_transient",
    });
    jobs.recordDraftPrepared!({
      attemptId: claimed.attemptId,
      leaseToken: claimed.leaseToken,
      profileId: "prof-b003",
      browserGeneration: 1,
      draftSha256: "d".repeat(64),
    });
    jobs.transition({
      attemptId: claimed.attemptId,
      leaseToken: claimed.leaseToken,
      profileId: "prof-b003",
      browserGeneration: 1,
      nextStatus: "blocked_browser",
      deliveryPhase: "draft_prepared",
      draftPresent: true,
      draftSha256: "d".repeat(64),
      errorCode: "kontrol_draft_present",
      requeueMessage: false,
    });
  } finally {
    db.close();
  }

  // Reopen SQLite from scratch (simulating process restart)
  db = openDatabase(dir);
  try {
    const jobs2 = createReviewerJobStore(db);
    const rowAfterRestart = db.sqlite.prepare(
      "select state, delivery_phase as deliveryPhase, draft_present as draftPresent, target_ownership as targetOwnership, attempt_target_id as freshTargetId from review_browser_turns where id = ?",
    ).get(attemptId) as {
      state: string;
      deliveryPhase: string;
      draftPresent: number;
      targetOwnership: string;
      freshTargetId: string;
    };
    assert.equal(rowAfterRestart.state, "blocked_browser");
    assert.equal(rowAfterRestart.deliveryPhase, "draft_prepared");
    assert.equal(rowAfterRestart.draftPresent, 1);
    assert.equal(rowAfterRestart.targetOwnership, "owned_transient");
    assert.equal(rowAfterRestart.freshTargetId, "transient-tab-b004");

    // B-003: Resolve prepared draft across restart -> clean requeue
    const b003DraftSha = (db.sqlite.prepare("select coalesce(observed_draft_sha256, draft_sha256) as s from review_browser_turns where id = ?").get(attemptId) as { s?: string })?.s;
    const resolved = jobs2.resolvePreparedDraftForRetry!({
      attemptId,
      reviewThreadId: threadIdB003,
      routeEpoch: 1,
      reviewerPrincipalId: "owner-b003",
      observedDraftSha256: b003DraftSha,
      recoveryAction: "confirmed_draft_removed",
      inspectionEvidence: "Operator verified composer cleared in Chrome after restart.",
    });
    assert.ok(resolved.messageId && resolved.resolutionSha256.length === 64, "B-003: resolvePreparedDraftForRetry MUST requeue with evidence hash after restart");

    // B-004 + B-005: Claim fresh attempt, mark prompt_accepted, then concurrently settle via settleForFeedback
    const msg2 = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, handoffId)).get()!;
    const claimed2 = jobs2.claim({
      messageId: msg2.id,
      profileId: "prof-b003",
      browserGeneration: 2,
      leaseMs: 30_000,
    })!;
    jobs2.bindFreshAttemptTarget!({
      attemptId: claimed2.attemptId,
      leaseToken: claimed2.leaseToken,
      profileId: "prof-b003",
      browserGeneration: 2,
      targetId: "transient-tab-b004-round2",
      targetOwnership: "owned_transient",
    });
    jobs2.transition({
      attemptId: claimed2.attemptId,
      leaseToken: claimed2.leaseToken,
      profileId: "prof-b003",
      browserGeneration: 2,
      nextStatus: "browser_ready",
    });
    jobs2.transition({
      attemptId: claimed2.attemptId,
      leaseToken: claimed2.leaseToken,
      profileId: "prof-b003",
      browserGeneration: 2,
      nextStatus: "dispatching",
    });
    jobs2.transition({
      attemptId: claimed2.attemptId,
      leaseToken: claimed2.leaseToken,
      profileId: "prof-b003",
      browserGeneration: 2,
      nextStatus: "prompt_accepted",
    });

    const settledTargets = jobs2.settleForFeedback({
      handoffId,
      routeEpoch: 1,
      verdict: "approve",
    });
    assert.ok(
      settledTargets.some((t) => t.targetId === "transient-tab-b004-round2"),
      "B-004: settleForFeedback MUST return owned_transient fresh target for disposal",
    );
    // B-005: Stale observer attempting a late transition after concurrent settlement MUST be fenced
    assert.throws(
      () => jobs2.transition({
        attemptId: claimed2.attemptId,
        leaseToken: claimed2.leaseToken,
        profileId: "prof-b003",
        browserGeneration: 2,
        nextStatus: "awaiting_feedback",
      }),
      /stale|terminal|fenced|settled|feedback_committed|invalid/i,
      "B-005: late observer transition after concurrent authenticated settlement MUST be rejected",
    );
    const activeRemaining = db.sqlite.prepare(
      "select count(*) as cnt from review_browser_turns where state in ('leased','browser_ready','dispatching','prompt_accepted','model_generating','generation_finished','awaiting_feedback')",
    ).get() as { cnt: number };
    assert.equal(activeRemaining.cnt, 0, "B-005: zero stale active attempts remain after settlement");
    console.log("PASS B-001/B-003/B-004/B-005: staged driver enforcement, restart draft recovery, transient target disposal, and concurrent settlement fencing verified");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("stateful-transport-regressions.test.ts: all D01-D14 & B-001..B-005 assertions passed");
