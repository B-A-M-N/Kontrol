/**
 * Browser Regression Acceptance Matrix (B01–B14) for:
 *  - Unified authorized submission contract & TOCTOU composer revalidation (Section 2)
 *  - Discriminated observed-vs-expected draft provenance (B-007, B-008, Section 3)
 *  - Durable draft owner resolution & profile-level repeated conflict suspension (Section 4)
 *  - Shared recovery admission & suspended outbox reconciliation (B-009, Section 5–6)
 *  - Explicit TargetDisposition preventing foreign-draft tab closure (Section 7)
 *  - Redacted post-submission acceptance diagnostics without weakening gates (Section 8)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { openDatabase } from "../db/client.js";
import { reviewRoutes, reviewThreadMessages } from "../db/schema.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import type { CdpClient } from "./cdp-client.js";
import { Script } from "node:vm";
import { ChatGptPageDriver } from "./chatgpt-page-driver.js";
import {
  buildComposerSendInspectionExpression,
  inspectComposerDraft,
  observeFinalPreSendSnapshot,
} from "./chatgpt/composer-observer.js";
import { parseFinalPreSendSnapshot } from "./chatgpt/final-observation.js";
import { observeComposerDraft } from "./draft-observation.js";
import { createReviewerTurnDispatcher } from "./dispatch/dispatcher.js";
import { promptNormalizedSha256 } from "./prompt-digest.js";
import { createTargetLifecycleAuthority } from "./targets/target-lifecycle-authority.js";
import { inspectProfileDraftConflict, resolveObservedDraftOwnership } from "../review-thread/job-store/draft-ownership.js";
import type { ReviewerBrowserController } from "./browser-controller.js";
import type { BoundReviewerTarget } from "./target-binding.js";

interface MockBrowserSurface {
  url: string;
  composerText: string;
  hidden: boolean;
  bringToFrontFixesHidden: boolean;
  sendState: "ok" | "ambiguous" | "obstructed" | "disabled";
  hostAlertVisible: boolean;
  userMessages: string[];
  delayedNavPollsBeforeCanonical: number;
  targetCanonicalUrl?: string;
  appendUserMessageOnSend: boolean;
  mouseCalls: Array<{ type: string; buttons?: number }>;
  bringToFrontCalls: number;
}

function makeSurfaceCdp(surface: MockBrowserSurface): CdpClient {
  let pollCounter = 0;
  return {
    async send(method: string, params: Record<string, unknown> = {}) {
      if (method === "Page.bringToFront") {
        surface.bringToFrontCalls += 1;
        if (surface.bringToFrontFixesHidden) surface.hidden = false;
        return {};
      }
      if (method === "Input.insertText") {
        surface.composerText += String(params.text ?? "");
        return {};
      }
      if (method === "Input.dispatchMouseEvent") {
        surface.mouseCalls.push({
          type: String(params.type ?? ""),
          ...(typeof params.buttons === "number" ? { buttons: params.buttons } : {}),
        });
        if (params.type === "mouseReleased") {
          const sent = surface.composerText;
          if (surface.appendUserMessageOnSend) {
            surface.composerText = "";
            surface.userMessages.push(sent);
          }
          if (surface.targetCanonicalUrl && surface.delayedNavPollsBeforeCanonical === 0) {
            surface.url = surface.targetCanonicalUrl;
          }
        }
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression ?? "");
        if (expr.includes("homeUrl: url")) {
          return { result: { value: { status: "ready", homeUrl: surface.url } } };
        }
        if (expr.includes("projMatch=path.match")) {
          const conv = surface.url.includes("/c/") ? surface.url.split("/c/")[1]! : "";
          return { result: { value: { status: "ready", url: surface.url, key: conv } } };
        }
        if (expr.includes("role=\"alert\"")) {
          return { result: { value: surface.hostAlertVisible } };
        }
        if (expr.includes("matchedPrompt")) {
          pollCounter += 1;
          if (surface.targetCanonicalUrl && pollCounter >= surface.delayedNavPollsBeforeCanonical) {
            surface.url = surface.targetCanonicalUrl;
          }
          const expectedMatch = expr.match(/const expected=("(?:[^"\\]|\\.)*");/);
          const expected = expectedMatch ? JSON.parse(expectedMatch[1]!) : "";
          const matched = surface.userMessages.some((m) => m.replace(/\r\n?/g, "\n").trim() === expected);
          return {
            result: {
              value: {
                href: surface.url,
                userMessageCount: surface.userMessages.length,
                matchedPrompt: matched,
              },
            },
          };
        }
        if (expr.includes("send_control_obstructed")) {
          if (surface.sendState === "ambiguous") return { result: { value: { ok: false, reason: "send_control_ambiguous", text: surface.composerText } } };
          if (surface.sendState === "obstructed") return { result: { value: { ok: false, reason: "send_control_obstructed", text: surface.composerText } } };
          if (surface.sendState === "disabled") return { result: { value: { ok: false, reason: "send_control_disabled", text: surface.composerText } } };
          return { result: { value: { ok: true, x: 500, y: 400, hidden: surface.hidden, documentVisibility: surface.hidden ? "hidden" : "visible", conversationUrl: surface.url, text: surface.composerText } } };
        }
        if (expr.includes("e.focus()")) {
          if (surface.composerText.trim()) {
            return { result: { value: { ok: false, reason: "composer_not_empty", text: surface.composerText } } };
          }
          return { result: { value: { ok: true, text: "" } } };
        }
        if (expr.includes("return ('value'in e")) {
          const match = expr.match(/===("(?:[^"\\]|\\.)*") \|\|/);
          const expected = match ? JSON.parse(match[1]!) : "";
          return { result: { value: surface.composerText.trim() === String(expected).trim() } };
        }
        if (expr.includes("composer_not_unique")) {
          return { result: { value: { ok: true, text: surface.composerText } } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  } as unknown as CdpClient;
}

const targetFresh: BoundReviewerTarget = {
  targetId: "tgt-fresh-1",
  sessionId: "sess-fresh-1",
  conversationUrl: "https://chatgpt.com/",
  conversationKey: "",
  browserGeneration: 1,
};

// ============================================================================
// B01: Background target brings to front; if still hidden, rejects BEFORE send
// ============================================================================
{
  const surface: MockBrowserSurface = {
    url: "https://chatgpt.com/",
    composerText: "",
    hidden: true,
    bringToFrontFixesHidden: false,
    sendState: "ok",
    hostAlertVisible: false,
    userMessages: [],
    delayedNavPollsBeforeCanonical: 0,
    appendUserMessageOnSend: true,
    mouseCalls: [],
    bringToFrontCalls: 0,
  };
  const driver = new ChatGptPageDriver(makeSurfaceCdp(surface), targetFresh);
  const prep = await driver.prepareFreshDraft({ prompt: "KONTROL_B01_PACKET", attemptId: "rturn_b01" });
  assert.equal(prep.status, "prepared");
  let boundaryCalled = false;
  const sub = await driver.dispatchPreparedDraft({
    draft: prep.draft,
    onBeforeSend: () => { boundaryCalled = true; },
    conversationTimeoutMs: 300,
  });
  assert.equal(sub.status, "rejected");
  if (sub.status === "rejected") assert.equal(sub.reason, "target_hidden_before_send");
  assert.equal(surface.bringToFrontCalls, 1, "B01 must attempt Page.bringToFront once");
  assert.equal(boundaryCalled, false, "B01 MUST NOT cross submission boundary while hidden");
  assert.equal(surface.mouseCalls.length, 0);
  console.log("PASS B01: background hidden target fails closed before submission boundary");
}

// ============================================================================
// B02: Host mutates/rerenders composer between preparation and submission (TOCTOU)
// ============================================================================
for (const scenario of [
  { label: "cleared", mutatedText: "", expectedReason: "composer_empty_before_send" },
  { label: "foreign_human", mutatedText: "Hey ChatGPT help me with my taxes", expectedReason: "foreign_draft_present" },
  {
    label: "other_kontrol",
    mutatedText: '{"protocol":"kontrol.webui-agent-message.v1","deliveryId":"rturn_old_999","routeId":"route_old"}',
    expectedReason: "other_kontrol_draft_present",
  },
] as const) {
  const surface: MockBrowserSurface = {
    url: "https://chatgpt.com/",
    composerText: "",
    hidden: false,
    bringToFrontFixesHidden: true,
    sendState: "ok",
    hostAlertVisible: false,
    userMessages: [],
    delayedNavPollsBeforeCanonical: 0,
    appendUserMessageOnSend: true,
    mouseCalls: [],
    bringToFrontCalls: 0,
  };
  const driver = new ChatGptPageDriver(makeSurfaceCdp(surface), targetFresh);
  const prep = await driver.prepareFreshDraft({
    prompt: '{"protocol":"kontrol.webui-agent-message.v1","deliveryId":"rturn_b02_cur","routeId":"route_cur"}',
    attemptId: "rturn_b02_cur",
  });
  assert.equal(prep.status, "prepared");
  // Mutate composer AFTER preparation and BEFORE dispatchPreparedDraft!
  surface.composerText = scenario.mutatedText;
  let boundaryCalled = false;
  const sub = await driver.dispatchPreparedDraft({
    draft: prep.draft,
    onBeforeSend: () => { boundaryCalled = true; },
  });
  assert.equal(sub.status, "rejected", `B02 (${scenario.label}) must reject mutated composer`);
  if (sub.status === "rejected") assert.equal(sub.reason, scenario.expectedReason);
  assert.equal(boundaryCalled, false, `B02 (${scenario.label}) MUST NOT invoke onBeforeSend`);
  assert.equal(surface.mouseCalls.length, 0, `B02 (${scenario.label}) MUST NOT click Send`);
}
console.log("PASS B02: composer mutation between preparation and submission rejected with zero clicks");

// ============================================================================
// B06: Obstructed Send control rejected BEFORE submission boundary
// ============================================================================
{
  const surface: MockBrowserSurface = {
    url: "https://chatgpt.com/",
    composerText: "",
    hidden: false,
    bringToFrontFixesHidden: true,
    sendState: "ok",
    hostAlertVisible: false,
    userMessages: [],
    delayedNavPollsBeforeCanonical: 0,
    appendUserMessageOnSend: true,
    mouseCalls: [],
    bringToFrontCalls: 0,
  };
  const driver = new ChatGptPageDriver(makeSurfaceCdp(surface), targetFresh);
  const prep = await driver.prepareFreshDraft({ prompt: "KONTROL_B06", attemptId: "rturn_b06" });
  assert.equal(prep.status, "prepared");
  surface.sendState = "obstructed";
  let boundaryCalled = false;
  const sub = await driver.dispatchPreparedDraft({
    draft: prep.draft,
    onBeforeSend: () => { boundaryCalled = true; },
  });
  assert.equal(sub.status, "rejected");
  if (sub.status === "rejected") assert.equal(sub.reason, "send_control_obstructed");
  assert.equal(boundaryCalled, false);
  assert.equal(surface.mouseCalls.length, 0);
  console.log("PASS B06: obstructed send control rejected before submission boundary");
}

// ============================================================================
// B07, B08, B09: Acceptance diagnostics (host error, missing DOM message, delayed nav)
// ============================================================================
{
  // B07: Host error banner visible after click
  const s7: MockBrowserSurface = {
    url: "https://chatgpt.com/",
    composerText: "",
    hidden: false,
    bringToFrontFixesHidden: true,
    sendState: "ok",
    hostAlertVisible: true,
    userMessages: [],
    delayedNavPollsBeforeCanonical: 0,
    appendUserMessageOnSend: false,
    mouseCalls: [],
    bringToFrontCalls: 0,
  };
  const d7 = new ChatGptPageDriver(makeSurfaceCdp(s7), targetFresh);
  const p7 = await d7.prepareFreshDraft({ prompt: "KONTROL_B07", attemptId: "rturn_b07" });
  assert.equal(p7.status, "prepared");
  const sub7 = await d7.dispatchPreparedDraft({ draft: p7.draft, conversationTimeoutMs: 250 });
  assert.equal(sub7.status, "uncertain");
  if (sub7.status === "uncertain") {
    assert.equal(sub7.reason, "host_submission_error");
    assert.equal(sub7.acceptanceDiagnostic, "host_submission_error");
  }
  console.log("PASS B07: host submission error classified uncertain with host_submission_error diagnostic");

  // B08: Canonical URL appears without expected message in DOM
  const s8: MockBrowserSurface = {
    url: "https://chatgpt.com/",
    composerText: "",
    hidden: false,
    bringToFrontFixesHidden: true,
    sendState: "ok",
    hostAlertVisible: false,
    userMessages: [],
    delayedNavPollsBeforeCanonical: 0,
    targetCanonicalUrl: "https://chatgpt.com/c/conv_b08_missing_msg",
    appendUserMessageOnSend: false,
    mouseCalls: [],
    bringToFrontCalls: 0,
  };
  const d8 = new ChatGptPageDriver(makeSurfaceCdp(s8), targetFresh);
  const p8 = await d8.prepareFreshDraft({ prompt: "KONTROL_B08", attemptId: "rturn_b08" });
  assert.equal(p8.status, "prepared");
  s8.composerText = ""; // Simulate composer cleared on send even though message never appeared
  // Put expected prompt back until after click via onBeforeSend? No, composer must match before click!
  s8.composerText = "KONTROL_B08";
  const sub8 = await d8.dispatchPreparedDraft({
    draft: p8.draft,
    onBeforeSend: () => { /* click happens, appendUserMessageOnSend=false so DOM has 0 messages */ },
    conversationTimeoutMs: 250,
  });
  assert.equal(sub8.status, "uncertain");
  if (sub8.status === "uncertain") {
    assert.equal(sub8.reason, "fresh_prompt_acceptance_not_observed");
    assert.equal(sub8.acceptanceDiagnostic, "draft_remains_visible");
  }
  console.log("PASS B08: canonical URL without DOM user message remains uncertain with draft diagnostic");

  // B09: Delayed canonical navigation + exact DOM user message -> accepted!
  const s9: MockBrowserSurface = {
    url: "https://chatgpt.com/",
    composerText: "",
    hidden: false,
    bringToFrontFixesHidden: true,
    sendState: "ok",
    hostAlertVisible: false,
    userMessages: [],
    delayedNavPollsBeforeCanonical: 3,
    targetCanonicalUrl: "https://chatgpt.com/c/conv_b09_delayed_ok",
    appendUserMessageOnSend: true,
    mouseCalls: [],
    bringToFrontCalls: 0,
  };
  const d9 = new ChatGptPageDriver(makeSurfaceCdp(s9), targetFresh);
  const p9 = await d9.prepareFreshDraft({ prompt: "KONTROL_B09_DELAYED", attemptId: "rturn_b09" });
  assert.equal(p9.status, "prepared");
  const sub9 = await d9.dispatchPreparedDraft({ draft: p9.draft, conversationTimeoutMs: 1_500 });
  assert.equal(sub9.status, "accepted");
  if (sub9.status === "accepted") {
    assert.equal(sub9.conversationKey, "conv_b09_delayed_ok");
    assert.equal(sub9.acceptanceDiagnostic, "accepted");
    assert.equal(sub9.acceptanceEvidence?.verifiedBy, "dom_user_message_exact");
  }
  console.log("PASS B09: expected message after delayed canonical navigation accepted with full evidence");
}

// ============================================================================
// B03, B04, B05, B10, B11, B12, B13, B14: Full Durable SQLite + Dispatcher Matrix
// ============================================================================
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-b01-b14-"));
try {
  const db = openDatabase(stateDir);
  const workspaces = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const routeStore = createReviewRouteStore(db);
  const threadStore = createReviewThreadStore(db);
  const jobStore = createReviewerJobStore(db);
  const outbox = createDispatchOutbox(db);

  const profileId = "prof-b-matrix";
  db.sqlite.prepare(`
    insert into review_browser_profiles (id, owner_principal_id, browser_engine, mode, status, generation, auth_state, created_at, updated_at)
    values (?, 'rev-1', 'chromium', 'headed', 'ready', 1, 'authenticated', ?, ?)
  `).run(profileId, new Date().toISOString(), new Date().toISOString());

  function seedFreshQueuedMessage(label: string, mode: "isolated_review" | "persistent_session_thread" = "isolated_review") {
    const wsRec = workspaces.createSession({ id: `ws_${label}`, root: stateDir });
    const ws = workSessions.create({
      workspaceSessionId: wsRec.id,
      submittedBy: "worker-1",
      title: label,
      completionPolicy: "webui_approval_required",
    });
    const sub = workSessions.submitForReview({
      workSessionId: ws.id,
      diff: `--- a/f.js\n+++ b/f.js\n+// ${label}\n`,
      message: `Submission ${label}`,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${label.padEnd(64, "0").slice(0, 64)}`,
    });
    const route = routeStore.configure({
      workSessionId: ws.id,
      ownerPrincipalId: "rev-1",
      ownerContextId: `ctx-${label}`,
      enabled: true,
      mode,
      deliveryTransport: "native_cdp",
      browserProfileId: profileId,
      webuiProvider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      expectedReturnPathPrincipalId: "rev-1",
      expectedConnectorIdentity: "connector-alpha",
      maxReviewRounds: 5,
    });
    threadStore.ensureAutomatedTransportBinding({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: profileId,
    });
    const handoff = routeStore.createHandoff({
      routeId: route.id,
      workSessionId: ws.id,
      submissionId: sub.id,
      reviewEpoch: sub.reviewEpoch,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${label.padEnd(64, "0").slice(0, 64)}`,
      diffSha256: sub.diffSha256 ?? "a".repeat(64),
      roundNumber: 1,
    });
    const payloadJson = JSON.stringify({ version: 1, workSessionId: ws.id, submissionId: sub.id, label });
    routeStore.setReviewPacket({
      handoffId: handoff.id,
      payloadJson,
      payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
    });
    const msg = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.handoffId, handoff.id)).get()!;
    const thread = threadStore.getById(msg.threadId)!;
    return { ws, route, handoff, thread, msgId: msg.id };
  }

  // Seed an OLD superseded Kontrol attempt whose draft was left behind in ChatGPT!
  const stale = seedFreshQueuedMessage("stale_old");
  const stalePrompt = `{"protocol":"kontrol.webui-agent-message.v1","deliveryId":"rturn_stale_1221","routeId":"${stale.route.id}"}`;
  const stalePromptSha = promptNormalizedSha256(stalePrompt);
  db.sqlite.prepare(`
    insert into review_browser_turns (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_policy, attempt_number, browser_generation, state, prompt_sha256, created_at)
    values ('rturn_stale_1221', ?, ?, 1, ?, 'fresh_ephemeral', 1, 1, 'superseded', ?, ?)
  `).run(stale.msgId, stale.thread.id, profileId, stalePromptSha, new Date(Date.now() - 60_000).toISOString());

  let createdFreshTabs = 0;
  let closedFreshTabs = 0;
  let injectedComposerText = "";

  const mockBrowser = {
    profiles: {
      get: (id: string) => ({ id, ownerPrincipalId: "rev-1", mode: "headed", status: "ready", generation: 1, authState: "authenticated", authRevision: 1 }),
      getProviderAuth: () => ({ authState: "authenticated", authRevision: 1 }),
      transition: () => undefined,
      upsertProviderAuth: () => undefined,
    },
    ensureProfileReady: async () => ({ id: profileId, ownerPrincipalId: "rev-1", mode: "headed", status: "ready", generation: 1, authState: "authenticated", authRevision: 1 }),
    requireBindingRecovery: () => undefined,
    closeFreshTurnTarget: async () => { closedFreshTabs += 1; },
    createFreshTurnTarget: async ({ attemptId }: { attemptId: string }) => {
      createdFreshTabs += 1;
      const surface: MockBrowserSurface = {
        url: "https://chatgpt.com/",
        composerText: injectedComposerText,
        hidden: false,
        bringToFrontFixesHidden: true,
        sendState: "ok",
        hostAlertVisible: false,
        userMessages: [],
        delayedNavPollsBeforeCanonical: 0,
        targetCanonicalUrl: `https://chatgpt.com/c/conv_${attemptId}`,
        appendUserMessageOnSend: true,
        mouseCalls: [],
        bringToFrontCalls: 0,
      };
      const cdp = makeSurfaceCdp(surface);
      const tgt: BoundReviewerTarget = {
        targetId: `fresh_tab_${createdFreshTabs}`,
        sessionId: `fresh_sess_${createdFreshTabs}`,
        conversationUrl: "https://chatgpt.com/",
        conversationKey: "",
        browserGeneration: 1,
      };
      const pageDriver = new ChatGptPageDriver(cdp, tgt);
      return {
        provider: "chatgpt" as const,
        target: tgt,
        targetOwnership: "owned_transient" as const,
        context: { profileId, browserGeneration: 1, cdp, targetId: tgt.targetId, sessionId: tgt.sessionId },
        driver: {
          provider: "chatgpt" as const,
          prepareTurnDraft: async (i: { promptText: string; attemptId: string }) =>
            pageDriver.prepareFreshDraft({ prompt: i.promptText, attemptId: i.attemptId }),
          dispatchPreparedDraft: async (i: { draft: any; onBeforeSend?: () => Promise<void> | void }) =>
            pageDriver.dispatchPreparedDraft({ draft: i.draft, onBeforeSend: i.onBeforeSend, conversationTimeoutMs: 500 }),
          observeGeneration: async () => ({ state: "finished" as const, generating: false, readyForPrompt: true, authBlocked: false }),
        },
      };
    },
  } as unknown as ReviewerBrowserController;

  const dispatcher = createReviewerTurnDispatcher({
    outbox,
    jobs: jobStore,
    browser: mockBrowser,
    observeIntervalMs: 50,
    generationDeadlineMs: 1_000,
    composerHydrationTimeoutMs: 100,
  });

  // B05: Foreign human draft in fresh tab -> target MUST NOT be closed (`retain_foreign_draft`)!
  injectedComposerText = "My private human draft message that must never be deleted";
  const foreignSha = promptNormalizedSha256(injectedComposerText);
  const fSeed = seedFreshQueuedMessage("foreign_b05");
  outbox.enqueue({
    eventType: "reviewer.browser_turn.ready",
    aggregateId: fSeed.msgId,
    payload: { messageId: fSeed.msgId, threadId: fSeed.thread.id, profileId, conversationPolicy: "fresh_ephemeral" },
  });
  dispatcher.start();
  await dispatcher.drainOnce();
  await dispatcher.stopAndDrain();
  const fTurn = db.sqlite.prepare("select * from review_browser_turns where review_message_id = ?").get(fSeed.msgId) as Record<string, unknown>;
  assert.equal(fTurn.state, "blocked_browser");
  assert.equal(fTurn.error_code, "foreign_draft_present");
  assert.equal(fTurn.observed_draft_kind, "foreign_draft");
  assert.equal(fTurn.observed_draft_sha256, foreignSha);
  assert.equal(fTurn.observed_draft_owner_state, "foreign_human");
  assert.equal(fTurn.target_disposition, "retain_foreign_draft");
  assert.equal(closedFreshTabs, 0, "B05 / Section 7: fresh tab containing foreign human draft MUST NEVER be closed!");
  console.log("PASS B05: foreign human draft preserved with retain_foreign_draft and zero tab closure");

  // Clear streak by recovering fTurn so B03/B04 start clean
  const fRecovered = jobStore.resolvePreparedDraftForRetry!({
    attemptId: String(fTurn.id),
    reviewThreadId: fSeed.thread.id,
    routeEpoch: 1,
    reviewerPrincipalId: "rev-1",
    observedDraftSha256: foreignSha,
    recoveryAction: "confirmed_draft_removed",
    inspectionEvidence: "Operator cleared foreign draft from Chrome tab",
  });
  assert.equal(fRecovered.profileId, profileId);

  // B04 + B03: Stale superseded Kontrol draft restored in fresh tabs 1 & 2 -> exact observed provenance (B-008),
  // then 3rd fresh attempt suspended at profile level WITHOUT creating another fresh tab!
  injectedComposerText = stalePrompt;
  const tabsBeforeStale = createdFreshTabs;
  const s1 = seedFreshQueuedMessage("stale_hit_1");
  const s2 = seedFreshQueuedMessage("stale_hit_2");
  const s3 = seedFreshQueuedMessage("stale_hit_3");
  for (const s of [s1, s2, s3]) {
    outbox.enqueue({
      eventType: "reviewer.browser_turn.ready",
      aggregateId: s.msgId,
      payload: { messageId: s.msgId, threadId: s.thread.id, profileId, conversationPolicy: "fresh_ephemeral" },
    });
  }
  dispatcher.start();
  await dispatcher.drainOnce();
  await dispatcher.stopAndDrain();

  const t1 = db.sqlite.prepare("select * from review_browser_turns where review_message_id = ?").get(s1.msgId) as Record<string, unknown>;
  assert.equal(t1.state, "blocked_browser");
  assert.equal(t1.error_code, "other_kontrol_draft_present");
  assert.equal(t1.observed_draft_kind, "other_kontrol_draft");
  assert.equal(t1.observed_draft_sha256, stalePromptSha, "B04/B-008: MUST persist actual observed stale digest");
  assert.equal(t1.observed_draft_attempt_id, "rturn_stale_1221", "B04: MUST persist detected stale attemptId");
  assert.equal(t1.observed_draft_owner_state, "superseded", "B04: durable owner authority resolves stale attempt as superseded");
  assert.equal(t1.draft_sha256, null, "B04/B-008: MUST NOT falsely claim current attempt prepared its own draft");
  assert.equal(t1.draft_present, 0);
  console.log("PASS B04: other_kontrol_draft persists actual observed digest, attemptId, and superseded owner state");

  const t3 = db.sqlite.prepare("select * from review_browser_turns where review_message_id = ?").get(s3.msgId) as Record<string, unknown>;
  assert.equal(t3.error_code, "profile_draft_conflict_suspended", "B03: repeated unresolved draft conflict must suspend at profile level");
  assert.equal(createdFreshTabs - tabsBeforeStale, 2, "B03: 3rd attempt MUST NOT spawn another fresh tab");
  console.log("PASS B03: profile-level repeated draft conflict suspends further fresh-tab creation");

  // B11 + B-009: Shared recovery admission guards & outbox reconciliation
  // 1. Wrong observedDraftSha256 rejected!
  assert.throws(
    () => jobStore.resolvePreparedDraftForRetry!({
      attemptId: String(t1.id),
      reviewThreadId: s1.thread.id,
      routeEpoch: 1,
      reviewerPrincipalId: "rev-1",
      observedDraftSha256: "0000000000000000000000000000000000000000000000000000000000000000",
      recoveryAction: "confirmed_draft_removed",
      inspectionEvidence: "Attempted recovery with wrong digest",
    }),
    /digest mismatch/i,
    "B11: wrong observedDraftSha256 MUST fail closed",
  );
  // 1b. Missing observedDraftSha256 when attempt persisted a digest MUST fail closed (K-148-007)
  assert.throws(
    () => jobStore.resolvePreparedDraftForRetry!({
      attemptId: String(t1.id),
      reviewThreadId: s1.thread.id,
      routeEpoch: 1,
      reviewerPrincipalId: "rev-1",
      recoveryAction: "confirmed_draft_removed",
      inspectionEvidence: "Attempted recovery omitting required digest",
    }),
    /requires exact observedDraftSha256/i,
    "K-148-007: omitted observedDraftSha256 MUST fail closed when draft digest exists",
  );
  // 2. Live lease rejected!
  db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?")
    .run(new Date(Date.now() + 60_000).toISOString(), String(t1.id));
  assert.throws(
    () => jobStore.resolvePreparedDraftForRetry!({
      attemptId: String(t1.id),
      reviewThreadId: s1.thread.id,
      routeEpoch: 1,
      reviewerPrincipalId: "rev-1",
      observedDraftSha256: stalePromptSha,
      recoveryAction: "confirmed_draft_removed",
      inspectionEvidence: "Attempted recovery during live lease",
    }),
    /live dispatch lease/i,
    "B11/B-009: live lease MUST block prepared-draft recovery",
  );
  db.sqlite.prepare("update review_browser_turns set lease_expires_at = null where id = ?").run(String(t1.id));

  // 3. Valid recovery commits & reconciles suspended outbox -> clean delivery succeeds once draft is cleared!
  injectedComposerText = "";
  const rec1 = jobStore.resolvePreparedDraftForRetry!({
    attemptId: String(t1.id),
    reviewThreadId: s1.thread.id,
    routeEpoch: 1,
    reviewerPrincipalId: "rev-1",
    observedDraftSha256: stalePromptSha,
    recoveryAction: "confirmed_draft_removed",
    inspectionEvidence: "Operator cleared stale 12:21 PM draft from ChatGPT composer",
  });
  assert.equal(rec1.messageId, s1.msgId);
  const resumedCount = outbox.resumeSuspended("reviewer.browser_turn.ready", "messageId", s1.msgId, "reviewer.browser_draft_");
  assert.equal(resumedCount, 1, "B11: suspended outbox event must be reconciled back to pending");
  dispatcher.start();
  await dispatcher.drainOnce();
  await dispatcher.stopAndDrain();
  const retriedTurns = db.sqlite.prepare("select state, delivery_phase from review_browser_turns where review_message_id = ? order by attempt_number asc").all(s1.msgId) as Array<{ state: string; delivery_phase: string }>;
  assert.equal(retriedTurns.length, 2);
  assert.equal(retriedTurns[0]!.state, "recovered");
  assert.ok(["prompt_accepted", "awaiting_feedback"].includes(retriedTurns[1]!.state), `B11: resumed attempt should succeed, got ${retriedTurns[1]!.state}`);
  console.log("PASS B11: shared recovery admission + outbox reconciliation resumed original delivery cleanly");

  // B10: Controller restart with expired `draft_prepared` lease fences as blocked_browser
  const b10 = seedFreshQueuedMessage("restart_b10");
  const b10Claim = jobStore.claim({ messageId: b10.msgId, profileId, browserGeneration: 1, leaseMs: 1_000 })!;
  jobStore.recordDraftPrepared!({
    attemptId: b10Claim.attemptId,
    leaseToken: b10Claim.leaseToken,
    profileId,
    browserGeneration: 1,
    draftSha256: promptNormalizedSha256(b10Claim.prompt),
  });
  const recon = jobStore.reconcileExpiredAttempts({ now: new Date(Date.parse(b10Claim.leaseExpiresAt) + 5_000).toISOString(), limit: 50 });
  assert.equal(recon.fenced, 1);
  assert.equal(jobStore.getAttempt?.(b10Claim.attemptId)?.status, "blocked_browser");
  assert.equal(jobStore.getAttempt?.(b10Claim.attemptId)?.lastErrorCode, "lease_expired_with_prepared_draft");
  console.log("PASS B10: restart with expired draft_prepared lease fences cleanly as blocked_browser");

  // B12 + B13: Persistent session thread binds conversation on round 1 & reuses it on round 2 + settlement fencing
  const b13 = seedFreshQueuedMessage("persistent_b13", "persistent_session_thread");
  const c1 = jobStore.claim({ messageId: b13.msgId, profileId, browserGeneration: 1 })!;
  jobStore.bindPersistentThreadConversation!({
    reviewThreadId: b13.thread.id,
    attemptId: c1.attemptId,
    leaseToken: c1.leaseToken,
    profileId,
    browserGeneration: 1,
    conversationUrl: "https://chatgpt.com/c/conv_persistent_b13",
    conversationKey: "conv_persistent_b13",
    conversationFingerprint: "chatgpt:conv_persistent_b13",
    targetId: "tgt_b13",
  });
  jobStore.transition({
    attemptId: c1.attemptId,
    leaseToken: c1.leaseToken,
    profileId,
    browserGeneration: 1,
    nextStatus: "prompt_accepted",
  });
  // B12: Settlement commits while turn is active
  jobStore.settleForFeedback({ routeEpoch: 1, handoffId: b13.handoff.id, verdict: "approve" });
  const boundThread = threadStore.getById(b13.thread.id)!;
  assert.equal(boundThread.conversationKey, "conv_persistent_b13", "B13: persistent thread bound to exact conversation");
  assert.equal(boundThread.conversationBindingStatus, "bound");
  console.log("PASS B12 & B13: settlement + persistent conversation binding verified");

  // B14: Superseded / closed route CANNOT be reactivated by draft recovery!
  db.db.update(reviewRoutes).set({ status: "closed" }).where(eq(reviewRoutes.id, b10.route.id)).run();
  assert.throws(
    () => jobStore.resolvePreparedDraftForRetry!({
      attemptId: b10Claim.attemptId,
      reviewThreadId: b10.thread.id,
      routeEpoch: 1,
      reviewerPrincipalId: "rev-1",
      observedDraftSha256: promptNormalizedSha256(b10Claim.prompt),
      recoveryAction: "confirmed_draft_removed",
      inspectionEvidence: "Attempted recovery on closed route must fail",
    }),
    /no longer matches the active route/i,
    "B14: superseded/closed route MUST reject draft recovery",
  );
  console.log("PASS B14: superseded draft cannot reactivate closed route");

  // ── B15 (K-148-004): Mutate composer during Page.bringToFront, initial send locate,
  //    onBeforeSend boundary, and mouse dispatch!
  {
    const runB15Mutation = async (stage: "bringToFront" | "onBeforeSend" | "mouse") => {
      const surface: MockBrowserSurface = {
        url: "https://chatgpt.com/",
        composerText: "",
        hidden: stage === "bringToFront",
        bringToFrontFixesHidden: true,
        sendState: "ok",
        hostAlertVisible: false,
        userMessages: [],
        delayedNavPollsBeforeCanonical: 0,
        targetCanonicalUrl: "https://chatgpt.com/c/conv_b15",
        appendUserMessageOnSend: true,
        mouseCalls: [],
        bringToFrontCalls: 0,
      };
      const baseCdp = makeSurfaceCdp(surface);
      const hookedCdp = {
        async send(method: string, params: Record<string, unknown> = {}) {
          if (stage === "bringToFront" && method === "Page.bringToFront") {
            surface.composerText = "human overwrote during bringToFront";
          }
          if (stage === "mouse" && method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
            throw new Error("CDP target disconnected mid-click");
          }
          return baseCdp.send(method, params);
        },
      } as unknown as CdpClient;
      const d = new ChatGptPageDriver(hookedCdp, targetFresh);
      const prep = await d.prepareFreshDraft({ prompt: '{"protocol":"kontrol.review-browser-prompt.v1","attemptId":"rturn_b15"}', attemptId: "rturn_b15" });
      assert.equal(prep.status, "prepared");
      if (prep.status !== "prepared") throw new Error("unreachable");
      return d.dispatchPreparedDraft({
        draft: prep.draft,
        onBeforeSend: () => {
          if (stage === "onBeforeSend") surface.composerText = "mutated during onBeforeSend";
        },
      });
    };
    const rBring = await runB15Mutation("bringToFront");
    assert.equal(rBring.status, "rejected");
    assert.equal(rBring.reason, "foreign_draft_present", "K-148-004: mutation during Page.bringToFront MUST be caught by final atomic snapshot");
    const rBoundary = await runB15Mutation("onBeforeSend");
    assert.equal(rBoundary.status, "rejected", "K-149-004: mutation during onBeforeSend MUST abort before clicking Send");
    assert.equal(rBoundary.reason, "foreign_draft_present");
    assert.equal(rBoundary.submissionInvoked, false, "K-149-004: post-boundary mutation MUST result in zero Send clicks");
    const rMouse = await runB15Mutation("mouse");
    assert.equal(rMouse.status, "uncertain", "K-148-004: failure after onBeforeSend MUST preserve uncertainty and never auto-retry");
    console.log("PASS B15: K-148-004/K-149-004 pre-send & onBeforeSend mutations rejected with zero Send clicks; post-dispatch failure preserves uncertainty");
  }

  // ── B15b (K-150-005): final observation requires explicit visibility and exact conversation identity.
  {
    const makeObsCdp = (value: Record<string, unknown>): CdpClient => ({
      async send(method: string) {
        if (method === "Runtime.evaluate") return { result: { value } };
        return {};
      },
    } as unknown as CdpClient);
    const valid = { ok: true, x: 20, y: 30, hidden: false, documentVisibility: "visible", conversationUrl: "https://chatgpt.com/c/conv_b15b", text: "KONTROL_B15B" };
    const noVisibility: Record<string, unknown> = { ...valid };
    delete noVisibility.documentVisibility;
    const missing = await observeFinalPreSendSnapshot(makeObsCdp(noVisibility), "s-b15b", "KONTROL_B15B", "att-b15b");
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "visibility_observation_malformed", "K-150-005: absent visibility must never be read as visible");

    const navigated = await observeFinalPreSendSnapshot(
      makeObsCdp({ ...valid, conversationUrl: "https://chatgpt.com/c/conv_other" }),
      "s-b15b", "KONTROL_B15B", "att-b15b", "conv_b15b",
    );
    assert.equal(navigated.ok, false);
    assert.equal(navigated.reason, "wrong_conversation", "K-150-005: navigation to another conversation during the boundary must be rejected");

    const exact = await observeFinalPreSendSnapshot(makeObsCdp(valid), "s-b15b", "KONTROL_B15B", "att-b15b", "conv_b15b");
    assert.equal(exact.ok, true);
    assert.equal(exact.conversationKey, "conv_b15b");
    assert.equal(exact.documentVisibility, "visible");
    // K-151-007: fresh destinations are bound too, not merely "some non-empty URL".
    const freshBase = { ok: true, x: 20, y: 30, hidden: false, documentVisibility: "visible", text: "KONTROL_B15C" };
    const home = { kind: "fresh_provider_home" as const, expectedOrigin: "https://chatgpt.com", expectedRoute: "/" };
    assert.equal(parseFinalPreSendSnapshot({ ...freshBase, conversationUrl: "https://chatgpt.com/c/existing-conversation" }, "KONTROL_B15C", "att", home).reason, "wrong_conversation", "fresh home must not drift into an existing conversation");
    const project = { kind: "fresh_project" as const, projectKey: "g-projalpha01", projectUrl: "https://chatgpt.com/g/g-projalpha01/project" };
    assert.equal(parseFinalPreSendSnapshot({ ...freshBase, conversationUrl: "https://chatgpt.com/g/g-otherproject/project" }, "KONTROL_B15C", "att", project).reason, "wrong_conversation", "fresh Project must not drift into an unrelated Project");
    assert.equal(parseFinalPreSendSnapshot({ ...freshBase, conversationUrl: "https://chatgpt.com/g/g-projalpha01/project" }, "KONTROL_B15C", "att", project).ok, true);
    console.log("PASS B15b: K-150-005 explicit visibility and exact final conversation identity");


  }

  // ── B16 (K-148-005): Real DOM execution of buildComposerSendInspectionExpression
  //    (multiple composers, unscoped Send button, horizontally offscreen, null hit test,
  //     detached Send button, and bare-boolean malformed observer rejection).
  {
    const expr = buildComposerSendInspectionExpression({ includeText: true, allowScrollIntoView: false });
    const runDomExpr = (cfg: {
      composers: Array<{ text: string; inForm: boolean; form?: object; connected?: boolean }>;
      sends: Array<{ form?: object; rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }; connected?: boolean; disabled?: boolean }>;
      hitResult: "self" | "other" | "null";
      viewportWidth?: number;
      viewportHeight?: number;
    }) => {
      const compNodes = cfg.composers.map((c) => ({
        tagName: "DIV",
        isConnected: c.connected ?? true,
        isContentEditable: true,
        innerText: c.text,
        getAttribute: (name: string) => (name === "contenteditable" ? "true" : null),
        matches: () => false,
        getBoundingClientRect: () => ({ left: 10, top: 10, right: 400, bottom: 80, width: 390, height: 70 }),
        closest: () => (c.inForm ? c.form : null),
        parentElement: { closest: () => (c.inForm ? c.form : null) },
      }));
      const sendNodes = cfg.sends.map((s) => ({
        tagName: "BUTTON",
        isConnected: s.connected ?? true,
        _form: s.form,
        getAttribute: () => (s.disabled ? "true" : null),
        matches: (sel: string) => Boolean(s.disabled && sel === ":disabled"),
        getBoundingClientRect: () => s.rect,
        scrollIntoView: () => undefined,
        contains: (other: unknown) => other === sendNodes[0],
      }));
      for (const f of new Set([...cfg.composers.map((c) => c.form), ...cfg.sends.map((s) => s.form)].filter(Boolean))) {
        (f as Record<string, unknown>).querySelectorAll = () => sendNodes.filter((n) => n._form === f);
        (f as Record<string, unknown>).contains = (el: { _form?: object }) => el._form === f;
      }
      const otherEl = { tagName: "DIV" };
      const sandbox = {
        window: { innerWidth: cfg.viewportWidth ?? 1280, innerHeight: cfg.viewportHeight ?? 720 },
        getComputedStyle: () => ({ display: "block", visibility: "visible", pointerEvents: "auto" }),
        document: {
          body: {},
          documentElement: { clientWidth: cfg.viewportWidth ?? 1280, clientHeight: cfg.viewportHeight ?? 720 },
          visibilityState: "visible",
          querySelectorAll: (sel: string) => (sel.includes("send") ? sendNodes : compNodes),
          elementFromPoint: () => (cfg.hitResult === "self" ? sendNodes[0] : cfg.hitResult === "other" ? otherEl : null),
        },
      };
      return new Script(expr).runInNewContext(sandbox) as { ok: boolean; reason?: string; text?: string };
    };

    const formA = {};
    const formB = {};
    const okRect = { left: 500, top: 300, right: 540, bottom: 340, width: 40, height: 40 };
    assert.equal(runDomExpr({ composers: [{ text: "a", inForm: true, form: formA }, { text: "b", inForm: true, form: formB }], sends: [{ form: formA, rect: okRect }], hitResult: "self" }).reason, "composer_not_unique");
    assert.equal(runDomExpr({ composers: [{ text: "a", inForm: true, form: formA }], sends: [{ form: formB, rect: okRect }], hitResult: "self" }).reason, "send_control_missing", "K-148-005: MUST NOT fall back to unrelated document-wide Send button");
    assert.equal(runDomExpr({ composers: [{ text: "a", inForm: false }], sends: [{ form: formB, rect: okRect }], hitResult: "self" }).reason, "send_control_unscoped");
    assert.equal(runDomExpr({ composers: [{ text: "a", inForm: true, form: formA }], sends: [{ form: formA, rect: { left: 1300, top: 300, right: 1340, bottom: 340, width: 40, height: 40 } }], hitResult: "self" }).reason, "send_control_out_of_viewport", "K-148-005: horizontally offscreen Send button MUST be rejected");
    assert.equal(runDomExpr({ composers: [{ text: "a", inForm: true, form: formA }], sends: [{ form: formA, rect: okRect }], hitResult: "null" }).reason, "send_control_hit_test_null", "K-148-005: null elementFromPoint MUST be rejected");
    assert.equal(runDomExpr({ composers: [{ text: "a", inForm: true, form: formA }], sends: [{ form: formA, rect: okRect, connected: false }], hitResult: "self" }).reason, "send_control_missing", "K-148-005: detached Send control MUST be rejected");
    assert.equal(runDomExpr({ composers: [{ text: "exact", inForm: true, form: formA }], sends: [{ form: formA, rect: okRect }], hitResult: "self" }).ok, true);

    // Bare boolean response MUST be rejected fail-closed (no legacy boolean coercion in production!)
    const boolCdp = { async send() { return { result: { value: true } }; } } as unknown as CdpClient;
    const boolObs = await inspectComposerDraft(boolCdp, "s1", "hello");
    assert.equal(boolObs.kind, "unavailable");
    if (boolObs.kind === "unavailable") assert.equal(boolObs.reason, "composer_observation_malformed");
    console.log("PASS B16: K-148-005 real DOM tests (multi-composer, no doc fallback, horizontal viewport, null hit test, detached, malformed boolean)");
  }

  // ── B17 (K-148-006): TargetLifecycleAuthority & supervisor watchdog timeout
  //    against uncertain, expected draft, foreign draft, operator-owned, and disposable targets!
  {
    const closedTargets: string[] = [];
    const ownedMap = new Map<string, Set<string>>([[profileId, new Set(["tgt_wd_uncertain", "tgt_wd_draft", "tgt_wd_foreign", "tgt_wd_empty"])]]);
    const authority = createTargetLifecycleAuthority(
      {
        database: db,
        supervisor: {
          getProcess: () => ({
            cdp: {
              async send(method: string, params: Record<string, unknown> = {}) {
                if (method === "Target.closeTarget") {
                  closedTargets.push(String(params.targetId));
                  return { success: true };
                }
                if (method === "Target.getTargets") {
                  return { targetInfos: [...ownedMap.get(profileId)!].map((targetId) => ({ targetId })) };
                }
                if (method === "Target.attachToTarget") {
                  return { sessionId: `session-${String(params.targetId)}` };
                }
                if (method === "Runtime.evaluate") {
                  return { result: { value: { ok: true, composerEmpty: true, generationActive: false, unresolvedSubmission: false } } };
                }
                return {};
              },
            },
          }),
        } as unknown as Parameters<typeof createTargetLifecycleAuthority>[0]["supervisor"],
      },
      { bindings: new Map(), ownedTransientTargets: ownedMap },
    );
    const seedWatchdogTurn = (suffix: string, targetId: string, patchSql: string, patchArgs: unknown[] = []) => {
      const seeded = seedFreshQueuedMessage(`wd_${suffix}`);
      const decisionId = `sdec_${suffix}`;
      const claim = jobStore.claim({ messageId: seeded.msgId, profileId, browserGeneration: 1 })!;
      db.sqlite.prepare("update review_thread_messages set kind = 'supervisor_decision', handoff_id = ? where id = ?").run(decisionId, seeded.msgId);
      db.sqlite.prepare(`update review_browser_turns set attempt_target_id = ?, ${patchSql} where id = ?`).run(targetId, ...patchArgs, claim.attemptId);
      return { decisionId, attemptId: claim.attemptId, targetId };
    };
    const wdUncertain = seedWatchdogTurn("unc", "tgt_wd_uncertain", "state = 'uncertain', submitted_at = ?", [new Date().toISOString()]);
    const wdDraft = seedWatchdogTurn("dft", "tgt_wd_draft", "state = 'browser_ready', draft_present = 1, observed_draft_kind = 'expected_draft'");
    const wdForeign = seedWatchdogTurn("for", "tgt_wd_foreign", "state = 'browser_ready', observed_draft_kind = 'foreign_draft'");
    const wdOperator = seedWatchdogTurn("op", "tgt_wd_operator_unowned", "state = 'leased'");
    const wdEmpty = seedWatchdogTurn("emp", "tgt_wd_empty", "state = 'leased'");

    for (const wd of [wdUncertain, wdDraft, wdForeign, wdOperator, wdEmpty]) {
      const res = jobStore.abandonSupervisorDecision({ decisionId: wd.decisionId, reasonCode: "webui_evaluation_timeout" });
      for (const ft of res.freshTargets) {
        await authority.requestDisposal({ profileId: ft.profileId, targetId: ft.targetId, attemptId: ft.attemptId });
      }
    }
    // Even if someone calls requestDisposal directly on uncertain/draft/foreign/operator targets, TargetLifecycleAuthority MUST refuse!
    assert.equal((await authority.requestDisposal({ profileId, targetId: wdUncertain.targetId, attemptId: wdUncertain.attemptId })).closed, false);
    assert.equal((await authority.requestDisposal({ profileId, targetId: wdDraft.targetId, attemptId: wdDraft.attemptId })).closed, false);
    assert.equal((await authority.requestDisposal({ profileId, targetId: wdForeign.targetId, attemptId: wdForeign.attemptId })).closed, false);
    assert.equal((await authority.requestDisposal({ profileId, targetId: wdOperator.targetId, attemptId: wdOperator.attemptId })).closed, false);
    assert.deepEqual(closedTargets, ["tgt_wd_empty"], "K-148-006: ONLY positively verified owned empty disposable target may be closed");

    // K-149-003: Settled ephemeral turn (state='settled' + submitted_at set) IS disposable;
    // model_generating is retained; failed Target.closeTarget MUST preserve ownedTransientTargets membership!
    const wdSettled = seedWatchdogTurn("set", "tgt_wd_settled", "state = 'settled', submitted_at = ?", [new Date().toISOString()]);
    const wdGen = seedWatchdogTurn("gen", "tgt_wd_generating", "state = 'model_generating', submitted_at = ?", [new Date().toISOString()]);
    ownedMap.get(profileId)!.add("tgt_wd_settled");
    ownedMap.get(profileId)!.add("tgt_wd_generating");
    ownedMap.get(profileId)!.add("tgt_wd_failclose");
    assert.equal((await authority.requestDisposal({ profileId, targetId: wdGen.targetId, attemptId: wdGen.attemptId })).closed, false, "K-149-003: model_generating target must be retained");
    const settledDisp = await authority.requestDisposal({ profileId, targetId: wdSettled.targetId, attemptId: wdSettled.attemptId });
    assert.equal(settledDisp.closed, true, "K-149-003: settled ephemeral turn must be eligible for disposal");
    assert.equal(ownedMap.get(profileId)!.has("tgt_wd_settled"), false, "K-149-003: confirmed close removes target from ownedTransientTargets");

    const failCloseAuthority = createTargetLifecycleAuthority(
      {
        database: db,
        supervisor: {
          getProcess: () => ({
            cdp: {
              async send(method: string) {
                if (method === "Target.closeTarget") throw new Error("cdp_close_failed");
                return {};
              },
            },
          }),
        } as unknown as Parameters<typeof createTargetLifecycleAuthority>[0]["supervisor"],
      },
      { bindings: new Map(), ownedTransientTargets: ownedMap },
    );
    const failedClose = await failCloseAuthority.requestDisposal({ profileId, targetId: "tgt_wd_failclose" });
    assert.equal(failedClose.closed, false);
    assert.equal(ownedMap.get(profileId)!.has("tgt_wd_failclose"), true, "K-149-003: failed Target.closeTarget MUST keep ownership tracked");
    // K-150-004: a human draft inserted AFTER the last durable observation MUST retain the target.
    const wdLateDraft = seedWatchdogTurn("late", "tgt_wd_late_draft", "state = 'settled', submitted_at = ?", [new Date().toISOString()]);
    ownedMap.get(profileId)!.add("tgt_wd_late_draft");
    const draftInsertedAuthority = createTargetLifecycleAuthority(
      {
        database: db,
        supervisor: {
          getProcess: () => ({
            cdp: {
              async send(method: string) {
                if (method === "Target.getTargets") return { targetInfos: [{ targetId: "tgt_wd_late_draft" }] };
                if (method === "Target.attachToTarget") return { sessionId: "session-late" };
                if (method === "Runtime.evaluate") {
                  return { result: { value: { ok: true, composerEmpty: false, generationActive: false, unresolvedSubmission: false } } };
                }
                if (method === "Target.closeTarget") throw new Error("must_not_close");
                return {};
              },
            },
          }),
        } as unknown as Parameters<typeof createTargetLifecycleAuthority>[0]["supervisor"],
      },
      { bindings: new Map(), ownedTransientTargets: ownedMap },
    );
    const lateDraftDecision = await draftInsertedAuthority.requestDisposal({
      profileId, targetId: wdLateDraft.targetId, attemptId: wdLateDraft.attemptId,
    });
    assert.equal(lateDraftDecision.closed, false, "K-150-004: late human draft must retain the target");
    assert.match(lateDraftDecision.reason, /current_state_retained:composer_not_empty/);
    assert.equal(ownedMap.get(profileId)!.has("tgt_wd_late_draft"), true);

    // K-151-003: two open targets — the empty tab's observation must never clear the foreign-draft tab.
    const sessionClosed: string[] = [];
    const emptyTarget = "tgt_session_empty";
    const foreignTarget = "tgt_session_foreign";
    const wdSessionEmpty = seedWatchdogTurn("sess_emp", emptyTarget, "state = 'settled', submitted_at = ?", [new Date().toISOString()]);
    const wdSessionForeign = seedWatchdogTurn("sess_for", foreignTarget, "state = 'settled', submitted_at = ?", [new Date().toISOString()]);
    ownedMap.get(profileId)!.add(emptyTarget);
    ownedMap.get(profileId)!.add(foreignTarget);
    const sessionAuthority = createTargetLifecycleAuthority(
      {
        database: db,
        supervisor: {
          getProcess: () => ({
            cdp: {
              async send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
                if (method === "Target.getTargets") return { targetInfos: [{ targetId: emptyTarget }, { targetId: foreignTarget }] };
                if (method === "Target.attachToTarget") return { sessionId: `obs-${String(params.targetId)}` };
                if (method === "Target.detachFromTarget") return {};
                if (method === "Runtime.evaluate") {
                  return { result: { value: {
                    ok: true,
                    composerEmpty: sessionId === `obs-${emptyTarget}`,
                    generationActive: false,
                    unresolvedSubmission: false,
                    conversationUrl: "https://chatgpt.com/",
                  } } };
                }
                if (method === "Target.closeTarget") {
                  sessionClosed.push(String(params.targetId));
                  return { success: true };
                }
                return {};
              },
            },
          }),
        } as unknown as Parameters<typeof createTargetLifecycleAuthority>[0]["supervisor"],
      },
      { bindings: new Map(), ownedTransientTargets: ownedMap },
    );
    const foreignDecision = await sessionAuthority.requestDisposal({ profileId, targetId: foreignTarget, attemptId: wdSessionForeign.attemptId });
    assert.equal(foreignDecision.closed, false, "K-151-003: foreign-draft target must retain even when another tab is empty");
    assert.match(foreignDecision.reason, /current_state_retained:composer_not_empty/);
    const emptyDecision = await sessionAuthority.requestDisposal({ profileId, targetId: emptyTarget, attemptId: wdSessionEmpty.attemptId });
    assert.equal(emptyDecision.closed, true);
    assert.deepEqual(sessionClosed, [emptyTarget], "K-151-003: only the session-scoped observed empty target may be closed");

    // K-151-004: an arbitrary provisioning description is not an ownership capability.
    const provisionClosed: string[] = [];
    const provisioningAuthority = createTargetLifecycleAuthority(
      {
        database: db,
        supervisor: {
          getProcess: () => ({
            cdp: {
              async send(method: string, params: Record<string, unknown> = {}) {
                if (method === "Target.detachFromTarget") return {};
                if (method === "Target.closeTarget") {
                  provisionClosed.push(String(params.targetId));
                  return { success: true };
                }
                return {};
              },
            },
          }),
        } as unknown as Parameters<typeof createTargetLifecycleAuthority>[0]["supervisor"],
      },
      { bindings: new Map(), ownedTransientTargets: ownedMap },
    );
    const provisioned = provisioningAuthority.createProvisioningTarget({ profileId, browserGeneration: 1, targetId: "tgt_provisioned" });
    assert.equal(await provisioningAuthority.disposeFailedProvisioningTarget(profileId, "tgt_provisioned", undefined, "attach_failed:tgt_provisioned"), false, "a description string must not authorize destruction");
    assert.deepEqual(provisionClosed, []);
    assert.equal(await provisioningAuthority.disposeFailedProvisioningTarget(profileId, "tgt_provisioned", undefined, provisioned.provisioningId), true);
    assert.deepEqual(provisionClosed, ["tgt_provisioned"]);

    console.log("PASS B17: K-148-006 + K-149-003 TargetLifecycleAuthority protects uncertain/draft/foreign/generating/operator targets, disposes settled ephemeral turns, and preserves ownership on close failure");
  }

  // ── B18 (K-148-007): Strict attempt-marker profile+digest validation, ambiguous digest fallback,
  //    and unbounded conflict projection (25+ unrelated deliveries do NOT obscure conflicts!).
  {
    const spoofed = resolveObservedDraftOwnership(db, {
      currentAttemptId: "rturn_cur",
      profileId,
      observedDraft: {
        kind: "other_kontrol_draft",
        observedAttemptId: "rturn_stale_1221",
        observedSha256: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      },
    });
    assert.equal(spoofed.ownerState, "unknown", "K-148-007: mismatched digest on extracted attempt marker MUST NOT trust marker");

    // 25 unrelated successful deliveries AFTER 2 unresolved conflicts MUST NOT clear or hide the conflict!
    const prof2 = "prof-k148-unbounded";
    const dupSha = "a".repeat(64);
    let b18AttemptSeq = 100;
    const seedRow = (id: string, state: string, sha: string | null, kind: string | null, createdAt: string) => {
      db.sqlite.prepare(`
        insert into review_browser_turns (
          id, review_message_id, review_thread_id, route_epoch, profile_id, browser_generation,
          attempt_number, state, prompt_sha256, observed_draft_sha256, observed_draft_kind, created_at
        ) values (?, ?, ?, 1, ?, 1, ?, ?, ?, ?, ?, ?)
      `).run(id, s1.msgId, s1.thread.id, prof2, ++b18AttemptSeq, state, sha ?? "b".repeat(64), sha, kind, createdAt);
    };
    seedRow("rturn_u_c1", "blocked_browser", dupSha, "foreign_draft", "2026-11-20T00:00:01.000Z");
    seedRow("rturn_u_c2", "blocked_browser", dupSha, "foreign_draft", "2026-11-20T00:00:02.000Z");
    for (let i = 0; i < 25; i++) {
      seedRow(`rturn_u_ok_${i}`, "settled", null, null, `2026-11-20T01:${String(i).padStart(2, "0")}:00.000Z`);
    }
    const proj = inspectProfileDraftConflict(db, { profileId: prof2 });
    assert.equal(proj.hasRepeatedConflict, true, "K-148-007: 25 unrelated settled turns MUST NOT obscure unresolved conflict");
    assert.equal(proj.conflictCount, 2);
    // Ambiguous digest fallback (>1 eligible owner sharing same prompt_sha256) -> unknown
    const ambig = resolveObservedDraftOwnership(db, {
      currentAttemptId: "rturn_other_cur",
      profileId: prof2,
      observedDraft: { kind: "other_kontrol_draft", observedSha256: dupSha },
    });
    assert.equal(ambig.ownerState, "unknown", "K-148-007: multiple eligible digest owners MUST resolve as ambiguous unknown");
    console.log("PASS B18: K-148-007 strict marker+digest binding, ambiguous fallback, and unbounded conflict projection");
  }

  // Sanity check provider-neutral `observeComposerDraft` discrimination
  assert.equal(observeComposerDraft("", "hello").kind, "empty");
  assert.equal(observeComposerDraft("hello", "hello", "att-1").kind, "expected_draft");
  assert.equal(observeComposerDraft(stalePrompt, "different", "att-2").kind, "other_kontrol_draft");
  assert.equal(observeComposerDraft("human typed note", "different", "att-2").kind, "foreign_draft");

  db.close();
  console.log("draft-provenance-recovery.test.ts: ALL B01–B18 browser regression assertions passed");
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}
