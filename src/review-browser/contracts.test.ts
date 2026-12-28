import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createReviewerBrowserProfileStore } from "./profile-store.js";
import { createReviewerBrowserController } from "./browser-controller.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { bindReviewerTarget, canonicalReviewerConversation, restoreReviewerTarget, reviewerConversationFingerprint, ReviewerTargetError } from "./target-binding.js";
import type { CdpClient } from "./cdp-client.js";
import { BrowserReadinessError, ChatGptPageDriver, type TurnBaseline } from "./chatgpt-page-driver.js";
import type { BoundReviewerTarget } from "./target-binding.js";
import { acquireReviewerProfileLock, chromeArguments, inspectChromeProfileOwner, isOfficialChromeInstallPath } from "./chrome-process.js";
import { createReviewerTurnDispatcher } from "./turn-dispatcher.js";
import { authorizeWebUiClientDelivery } from "./turn-authority.js";

const root = await mkdtemp(join(tmpdir(), "kontrol-review-browser-test-"));
try {
  const canonical = canonicalReviewerConversation("https://www.chatgpt.com/c/conversation_12345678?foo=1#x");
  assert.deepEqual(canonical, { url: "https://chatgpt.com/c/conversation_12345678", key: "conversation_12345678" });
  assert.equal(reviewerConversationFingerprint(canonical.key).length, 64);
  const manualArgs = chromeArguments("/private/reviewer-profile", "manual_authentication");
  assert.ok(manualArgs.includes("https://chatgpt.com/"));
  assert.ok(manualArgs.includes("--user-data-dir=/private/reviewer-profile"));
  assert.equal(manualArgs.some((arg) => arg.includes("remote-debugging")), false, "manual authentication never starts Chrome with a debugging endpoint");
  const controlledArgs = chromeArguments("/private/reviewer-profile", "controlled_review", "headed");
  assert.ok(controlledArgs.includes("--remote-debugging-address=127.0.0.1"));
  assert.ok(controlledArgs.includes("--user-data-dir=/private/reviewer-profile"), "both modes use the same dedicated profile");
  assert.equal(isOfficialChromeInstallPath("linux", "/opt/google/chrome/google-chrome"), true);
  assert.equal(isOfficialChromeInstallPath("linux", "/tmp/custom-chromium"), false,
    "an explicitly configured arbitrary executable is not accepted for manual authentication");
  {
    const lockProfile = join(root, "lock-profile");
    await mkdir(lockProfile, { recursive: true, mode: 0o700 });
    await writeFile(join(lockProfile, "kontrol-controller.lock"), JSON.stringify({ pid: 2_000_000, generation: 8, lockId: "dead-owner" }));
    const acquisitions = await Promise.allSettled([
      acquireReviewerProfileLock(lockProfile, 9),
      acquireReviewerProfileLock(lockProfile, 10),
    ]);
    assert.equal(acquisitions.filter((result) => result.status === "fulfilled").length, 1,
      "concurrent controllers cannot both reclaim a conclusively dead owner's lock");
    const acquired = acquisitions.find((result): result is PromiseFulfilledResult<() => Promise<void>> => result.status === "fulfilled")!;
    const record = JSON.parse(await readFile(join(lockProfile, "kontrol-controller.lock"), "utf8")) as { pid: number; generation: number; lockId: string };
    assert.equal(record.pid, process.pid);
    assert.ok([9, 10].includes(record.generation));
    assert.notEqual(record.lockId, "dead-owner");
    await acquired.value();
    await writeFile(join(lockProfile, "kontrol-controller.lock"), JSON.stringify({ pid: process.pid, generation: 10, lockId: "live-owner" }));
    await assert.rejects(acquireReviewerProfileLock(lockProfile, 11), /owns this profile|cannot be verified/i,
      "a live owner cannot be displaced");
    const inaccessibleProfile = join(root, "inaccessible-lock-profile");
    await mkdir(inaccessibleProfile, { recursive: true, mode: 0o700 });
    const inaccessiblePid = 2_000_001;
    await writeFile(join(inaccessibleProfile, "kontrol-controller.lock"), JSON.stringify({ pid: inaccessiblePid, generation: 10, lockId: "inaccessible-owner" }));
    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: number | NodeJS.Signals) => {
      if (pid === inaccessiblePid) throw Object.assign(new Error("permission denied"), { code: "EPERM" });
      return originalKill(pid, signal);
    }) as typeof process.kill;
    try {
      await assert.rejects(acquireReviewerProfileLock(inaccessibleProfile, 11), /owns this profile|cannot be verified/i,
        "an inaccessible owner is not mistaken for a stale lock");
    } finally { process.kill = originalKill; }
  }
  for (const url of ["http://chatgpt.com/c/conversation_12345678", "https://chatgpt.com/", "https://chatgpt.com/c/short", "https://evil.example/c/conversation_12345678"]) {
    assert.throws(() => canonicalReviewerConversation(url));
  }

  const targets = [{ targetId: "tab-1", type: "page", url: canonical.url, title: "Review" }];
  const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeCdp = {
    async send(method: string, params: Record<string, unknown> = {}) {
      commands.push({ method, params });
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Target.attachToTarget") return { sessionId: "session-1" };
      if (method === "Target.createTarget") { targets.push({ targetId: "tab-2", type: "page", url: String(params.url), title: "Restored" }); return { targetId: "tab-2" }; }
      return {};
    },
  } as unknown as CdpClient;
  const { binding, target } = await bindReviewerTarget({ cdp: fakeCdp, profileId: "reviewer", reviewThreadId: "thread-1", browserGeneration: 2, targetId: "tab-1", bindingRevision: 1 });
  assert.equal(binding.conversationKey, canonical.key);
  assert.equal(target.targetId, "tab-1", "binding uses the explicitly selected target");
  const restored = await restoreReviewerTarget({ cdp: fakeCdp, binding: { ...binding, targetId: "closed-tab" }, browserGeneration: 3 });
  assert.equal(restored.targetId, "tab-1", "restoration finds the exact conversation instead of selecting the first tab");
  assert.equal(restored.browserGeneration, 3);
  targets[0]!.url = "https://accounts.google.com/signin";
  await assert.rejects(bindReviewerTarget({ cdp: fakeCdp, profileId: "reviewer", reviewThreadId: "thread-1", browserGeneration: 2, targetId: "tab-1", bindingRevision: 2 }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === "identity_provider_rejected",
    "a selected identity-provider page is never treated as a conversation");
  await assert.rejects(restoreReviewerTarget({ cdp: fakeCdp, binding, browserGeneration: 3 }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === "identity_provider_rejected",
    "restoration classifies a bound tab redirected to Google as an authentication block");
  targets[0]!.url = canonical.url;

  let racingReads = 0;
  let racingDetachCalls = 0;
  const racingCdp = {
    async send(method: string) {
      if (method === "Target.getTargets") {
        racingReads += 1;
        return { targetInfos: [{ targetId: "racing-tab", type: "page", url: racingReads === 1 ? canonical.url : "https://chatgpt.com/c/other_12345678", title: "Review" }] };
      }
      if (method === "Target.attachToTarget") return { sessionId: "racing-session" };
      if (method === "Target.detachFromTarget") { racingDetachCalls += 1; return {}; }
      return {};
    },
  } as unknown as CdpClient;
  await assert.rejects(bindReviewerTarget({ cdp: racingCdp, profileId: "reviewer", reviewThreadId: "thread-race", browserGeneration: 2, targetId: "racing-tab", bindingRevision: 1 }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === "wrong_conversation",
    "a tab that changes conversations during attachment fails closed");
  assert.equal(racingDetachCalls, 1, "a failed exact-target attachment detaches its CDP session");

  const ambiguousCdp = {
    async send(method: string) {
      if (method === "Target.getTargets") return { targetInfos: [
        { targetId: "duplicate-a", type: "page", url: canonical.url, title: "Review A" },
        { targetId: "duplicate-b", type: "page", url: canonical.url, title: "Review B" },
      ] };
      return {};
    },
  } as unknown as CdpClient;
  await assert.rejects(restoreReviewerTarget({ cdp: ambiguousCdp, binding: { ...binding, targetId: "closed-tab" }, browserGeneration: 3 }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === "target_ambiguous",
    "multiple tabs with the saved conversation require explicit recovery");

  const navigatingTargets: Array<{ targetId: string; type: string; url: string; title: string }> = [];
  let navigationReads = 0;
  const navigatingCdp = {
    async send(method: string, params: Record<string, unknown> = {}) {
      if (method === "Target.getTargets") {
        navigationReads += 1;
        const target = navigatingTargets[0];
        if (target && navigationReads >= 3) target.url = canonical.url;
        return { targetInfos: navigatingTargets };
      }
      if (method === "Target.createTarget") {
        navigatingTargets.push({ targetId: "navigating-tab", type: "page", url: "about:blank", title: "" });
        return { targetId: "navigating-tab" };
      }
      if (method === "Target.attachToTarget") return { sessionId: "navigating-session" };
      return {};
    },
  } as unknown as CdpClient;
  const navigated = await restoreReviewerTarget({
    cdp: navigatingCdp,
    binding: { ...binding, targetId: "closed-tab" },
    browserGeneration: 3,
  });
  assert.equal(navigated.targetId, "navigating-tab", "restoration waits for the exact new target to finish navigation");
  assert.ok(navigationReads >= 5, "restoration observes a stable exact conversation after navigation");

  const db = openDatabase(join(root, "state"));
  try {
    const profiles = createReviewerBrowserProfileStore(db, join(root, "state"));
    const profile = profiles.create({ id: "reviewer-default", ownerPrincipalId: "reviewer-1" });
    assert.equal(profile.status, "stopped");
    assert.equal(profile.authState, "unknown", "authentication status is independent of browser process status");
    const directory = await profiles.profileDirectory(profile.id);
    assert.ok(directory.startsWith(join(root, "state", "reviewer-browser", "profiles")));
    if (process.platform !== "win32") assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.throws(() => profiles.create({ id: "../outside", ownerPrincipalId: "reviewer-1" }));
    assert.throws(() => profiles.create({ id: "reviewer-default", ownerPrincipalId: "reviewer-2" }), /another principal/i);
  } finally { db.close(); }

  {
    const controllerDb = openDatabase(join(root, "controller-state"));
    let controlledLaunches = 0;
    let releaseInitialLaunch!: (value: any) => void;
    let releaseHandoffLaunch!: (value: any) => void;
    const initialLaunch = new Promise<any>((resolve) => { releaseInitialLaunch = resolve; });
    const handoffLaunch = new Promise<any>((resolve) => { releaseHandoffLaunch = resolve; });
    let manualExited = false;
    let manualCloseCalls = 0;
    let controlledCloseCalls = 0;
    let handoffDiagnosticCreated = false;
    let handoffRedirectsGoogle = false;
    let handoffTabs: Array<{ targetId: string; type: string; url: string; title: string }> = [];
    const fakeChrome = (generation: number, authenticated = false, emptyTabs = false) => {
      const targets: Array<{ targetId: string; type: string; url: string; title: string }> = emptyTabs ? [] : [
        { targetId: "auth-tab", type: "page", url: "https://chatgpt.com/", title: "ChatGPT" },
        { targetId: "review-tab", type: "page", url: "https://chatgpt.com/c/conversation_binding1", title: "Review" },
      ];
      if (emptyTabs) handoffTabs = targets;
      return ({
      profileDirectory: join(root, "controller-state", "profile"), generation, browserPid: 999,
      version: { product: "Chrome/test" }, reused: false,
      launchDiagnostics: { product: "Google Chrome 136.0", remoteDebuggingEnabled: true, stderr: "" },
      cdp: { async send(method: string, params: Record<string, unknown> = {}) {
        if (method === "Browser.getVersion") return { product: "Chrome/test" };
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.createTarget") {
          handoffDiagnosticCreated = true;
          targets.push({ targetId: "diagnostic-tab", type: "page", url: handoffRedirectsGoogle ? "https://accounts.google.com/signin" : String(params.url), title: "ChatGPT" });
          return { targetId: "diagnostic-tab" };
        }
        if (method === "Target.attachToTarget") return { sessionId: "auth-session" };
        if (method === "Runtime.evaluate") return { result: { value: {
          status: "ready", url: "https://chatgpt.com/c/conversation_binding1", key: "conversation_binding1",
          authenticated, loginRequired: false, verificationRequired: false, unsupportedBrowser: false,
        } } };
        return {};
      } },
      async detach() {}, async close() { controlledCloseCalls += 1; },
      });
    };
    const controller = createReviewerBrowserController({
      database: controllerDb, stateDir: join(root, "controller-state"),
      launchControlled: async (options) => {
        controlledLaunches += 1;
        if (controlledLaunches === 1) return initialLaunch;
        if (controlledLaunches === 2) return handoffLaunch;
        return fakeChrome(options.generation, true, handoffRedirectsGoogle) as any;
      },
      launchManualAuthentication: async (options) => ({
        browserPid: 1000,
        browserProduct: "Google Chrome 136.0",
        launchDiagnostic: () => "",
        hasExited: () => manualExited,
        async releaseAfterExit() { if (!manualExited) throw new Error("still running"); },
        async close() { manualCloseCalls += 1; manualExited = true; return true; },
      }),
    });
    try {
      controller.createProfile({ profileId: "controller-test", ownerPrincipalId: "reviewer-1" });
      const startA = controller.startProfile("controller-test", "headed");
      for (let i = 0; i < 50 && controlledLaunches === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
      const startB = controller.startProfile("controller-test", "headed");
      assert.equal(startA, startB, "same-generation concurrent profile starts share the in-flight promise");
      await assert.rejects(controller.beginManualAuthentication("controller-test"), /operation is already running/i,
        "manual auth cannot overlap a profile start");
      releaseInitialLaunch(fakeChrome(1) as any);
      await Promise.all([startA, startB]);
      assert.ok(controller.profiles.get("controller-test")?.browserReadyAt, "successful process and CDP startup records browser readiness");
      assert.equal(controller.profiles.get("controller-test")?.authState, "unknown",
        "a controlled-browser launch without an authentication observation remains unknown");
      assert.equal(controller.profiles.get("controller-test")?.lastVerifiedAt, undefined,
        "starting a browser does not claim that ChatGPT authentication was verified");
      const auth = await controller.beginManualAuthentication("controller-test");
      assert.equal(auth.generation, 2);
      assert.equal(auth.browserLaunchDiagnostic, "", "manual Chrome launch diagnostics are returned after redaction");
      assert.equal(controller.profiles.get("controller-test")?.browserProduct, "Google Chrome 136.0");
      assert.equal(controller.profiles.get("controller-test")?.remoteDebuggingEnabled, false,
        "the profile records that the manual authentication launch had no CDP endpoint");
      assert.equal(controller.profiles.get("controller-test")?.authState, "manual_auth_in_progress");
      await assert.rejects(controller.startProfile("controller-test"), /manual authentication owns this profile/i,
        "controlled mode cannot start while ordinary Chrome owns the profile");
      manualExited = true;
      const completing = controller.completeManualAuthentication("controller-test");
      for (let i = 0; i < 50 && controlledLaunches < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
      await assert.rejects(controller.startProfile("controller-test"), /operation is already running/i,
        "profile restart cannot overlap authentication handoff verification");
      releaseHandoffLaunch(fakeChrome(3, true, true) as any);
      const completed = await completing;
      assert.equal(completed.status, "authenticated", "controlled relaunch verifies the persisted ChatGPT session");
      assert.equal(handoffDiagnosticCreated, true, "an empty restored-tab list opens one diagnostic ChatGPT tab before checking authentication");
      assert.equal(controller.profiles.get("controller-test")?.authState, "authenticated");
      assert.ok(controller.profiles.get("controller-test")?.lastVerifiedAt, "lastVerifiedAt records positive ChatGPT authentication observation");
      handoffRedirectsGoogle = true;
      manualExited = false;
      await controller.beginManualAuthentication("controller-test");
      manualExited = true;
      const rejectedIdentityProvider = await controller.completeManualAuthentication("controller-test");
      assert.equal(rejectedIdentityProvider.status, "auth_blocked", "a diagnostic-tab redirect to Google ends the handoff as an authentication block");
      assert.equal(rejectedIdentityProvider.reason, "identity_provider_rejected_after_handoff");
      assert.equal(controller.profiles.get("controller-test")?.authState, "auth_blocked");
      handoffRedirectsGoogle = false;
      handoffTabs.push({ targetId: "review-tab", type: "page", url: "https://chatgpt.com/c/conversation_binding1", title: "Review" });

      controllerDb.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, '/tmp', 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')")
        .run("ws-controller-binding");
      controllerDb.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-controller-binding', 'owner', 'in_progress', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')")
        .run("session-controller-binding");
      const routes = createReviewRouteStore(controllerDb);
      const threads = createReviewThreadStore(controllerDb);
      const route = routes.configure({
        workSessionId: "session-controller-binding", ownerPrincipalId: "reviewer-1", ownerContextId: "owner-context",
        enabled: true, mode: "pinned_conversation", maxReviewRounds: 2,
        deliveryTransport: "native_cdp", browserProfileId: "controller-test",
      });
      const activation = threads.createActivation({ routeId: route.id, ownerPrincipalId: "reviewer-1", reviewerPrincipalId: "reviewer-1" });
      const thread = threads.activate({ activationSecret: activation.activationSecret, principalId: "reviewer-1", contextId: "review-context" });
      const binding = await controller.bindConversation({
        profileId: "controller-test", reviewThreadId: thread.id, targetId: "review-tab", principalId: "reviewer-1",
      });
      assert.equal(binding.bindingRevision, 1);
      const boundTarget = handoffTabs.find((candidate) => candidate.targetId === "review-tab")!;
      const savedReviewUrl = boundTarget.url;
      boundTarget.url = "https://accounts.google.com/signin";
      await assert.rejects(controller.restoreThread(thread.id),
        (error: unknown) => error instanceof Error && (error as { readiness?: string }).readiness === "identity_provider_rejected",
        "Google redirects from a bound conversation become a typed authentication block");
      assert.equal(controller.profiles.get("controller-test")?.authState, "auth_blocked",
        "an identity-provider redirect suspends the profile instead of leaving it eligible for automatic retry");
      boundTarget.url = savedReviewUrl;
      const restoredAfterAuth = await controller.restoreThread(thread.id);
      assert.equal(restoredAfterAuth.readiness?.status, "ready",
        "a fresh positive authenticated observation clears the transient identity-provider block");
      const now = new Date().toISOString();
      controllerDb.sqlite.prepare(`insert into review_thread_messages
        (id, thread_id, route_epoch, work_session_id, handoff_id, submission_id, review_epoch, round_number, kind,
         payload_json, payload_sha256, status, revision, created_at, updated_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'presenting', 1, ?, ?)`).run(
        "message-binding-active", thread.id, route.routeEpoch, "session-controller-binding", "handoff-binding-active",
        "submission-binding-active", 1, 1, "review", "{}", "b".repeat(64), now, now,
      );
      controllerDb.sqlite.prepare(`insert into review_browser_turns
        (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_fingerprint, binding_revision,
         attempt_number, browser_generation, state, prompt_sha256, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?)`).run(
        "turn-binding-active", "message-binding-active", thread.id, route.routeEpoch, "controller-test",
        "c".repeat(64), binding.bindingRevision, 1, binding.browserGeneration, "d".repeat(64), now,
      );
      controllerDb.sqlite.prepare("update review_threads set conversation_binding_status = 'recovery_required' where id = ?").run(thread.id);
      await assert.rejects(controller.bindConversation({
        profileId: "controller-test", reviewThreadId: thread.id, targetId: "review-tab", principalId: "reviewer-1",
      }), /active browser turn/i, "target rebinding cannot race a claimed prompt after the physical dispatch boundary");
      const health = await controller.inspectHealth("controller-test");
      assert.equal(health.cdpConnection, "connected");
      assert.deepEqual(health.bindings, { bound: 0, recoveryRequired: 1, other: 0 });
      assert.deepEqual(health.dispatch, { queued: 0, active: 1, uncertain: 0, blocked: 0 });

      // Delivery-scoped AgentGateway client authority: exact browser identity,
      // high-entropy capability, and first-valid-principal claim are all
      // required. Negative probes run before the valid claim.
      const capNow = new Date().toISOString();
      controllerDb.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, '/tmp', 'active', 'checkout', 'false', ?, ?)")
        .run("ws-capability", capNow, capNow);
      controllerDb.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-capability', 'owner', 'awaiting_review', ?, ?)")
        .run("session-capability", capNow, capNow);
      const capRoute = routes.configure({
        workSessionId: "session-capability", ownerPrincipalId: "reviewer-1", ownerContextId: "owner-context",
        enabled: true, mode: "pinned_conversation", maxReviewRounds: 2,
        deliveryTransport: "native_cdp", browserProfileId: "controller-test",
        settlementMode: "delivery_scoped_client",
      });
      const capActivation = threads.createActivation({ routeId: capRoute.id, ownerPrincipalId: "reviewer-1", reviewerPrincipalId: "reviewer-1" });
      const capThread = threads.activate({ activationSecret: capActivation.activationSecret, principalId: "reviewer-1", contextId: "review-context-cap" });
      const capProfile = controller.profiles.get("controller-test")!;
      const capability = Buffer.alloc(32, 7).toString("base64url");
      const capabilitySha256 = createHash("sha256").update(capability).digest("hex");
      controllerDb.sqlite.prepare(`insert into review_handoffs
        (id, route_id, work_session_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, diff_sha256, route_epoch,
         round_number, status, revision, created_at)
        values ('handoff-cap', ?, 'session-capability', 'submission-cap', 3, 'filesystem', 'snapshot-cap', ?, ?, 1, 'ready', 1, ?)`)
        .run(capRoute.id, "e".repeat(64), capRoute.routeEpoch, capNow);
      controllerDb.sqlite.prepare(`insert into review_thread_messages
        (id, thread_id, route_epoch, work_session_id, handoff_id, submission_id, review_epoch, round_number, kind,
         payload_json, payload_sha256, status, revision, created_at, updated_at)
        values ('message-cap', ?, ?, 'session-capability', 'handoff-cap', 'submission-cap', 3, 1, 'review', ?, ?, 'presenting', 1, ?, ?)`)
        .run(capThread.id, capRoute.routeEpoch, JSON.stringify({ version: 1 }), "f".repeat(64), capNow, capNow);
      controllerDb.sqlite.prepare(`insert into review_browser_turns
        (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_policy, attempt_number,
         browser_generation, state, settlement_capability_sha256, prompt_sha256, created_at)
        values ('delivery-cap', 'message-cap', ?, ?, 'controller-test', 'pinned', 1, ?, 'awaiting_feedback', ?, ?, ?)`)
        .run(capThread.id, capRoute.routeEpoch, capProfile.generation, capabilitySha256, "a".repeat(64), capNow);
      const baseCapabilityInput = {
        database: controllerDb, settlementCapability: capability, authenticatedPrincipalId: "agentgateway-client-a",
        workSessionId: "session-capability", submissionId: "submission-cap", reviewEpoch: 3,
        diffSha256: "e".repeat(64), handoffId: "handoff-cap", routeEpoch: capRoute.routeEpoch,
      };
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "wrong-delivery" }).ok, false,
        "a capability cannot authorize a different delivery ID");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", settlementCapability: Buffer.alloc(32, 8).toString("base64url") }).ok, false,
        "a guessed delivery ID without its capability is denied");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", settlementCapability: `${capability}x` }).ok, false,
        "capability parsing rejects non-canonical and overlong values");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", authenticatedPrincipalId: "" }).ok, false,
        "an unauthenticated caller cannot claim the delivery");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", workSessionId: "other-session" }).ok, false,
        "cross-session delivery use is denied");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", submissionId: "other-submission" }).ok, false,
        "cross-submission delivery use is denied");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", reviewEpoch: 4 }).ok, false,
        "stale review epochs are denied");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", diffSha256: "0".repeat(64) }).ok, false,
        "mismatched diff hashes are denied");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", handoffId: "other-handoff" }).ok, false,
        "mismatched handoffs are denied");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", routeEpoch: capRoute.routeEpoch + 1 }).ok, false,
        "stale route epochs are denied");
      const concurrentPrincipalClaims = await Promise.all([
        Promise.resolve().then(() => authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", authenticatedPrincipalId: "agentgateway-client-a" })),
        Promise.resolve().then(() => authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", authenticatedPrincipalId: "agentgateway-client-b" })),
      ]);
      const winningPrincipal = concurrentPrincipalClaims.find((claim) => claim.ok);
      assert.ok(winningPrincipal, `one authenticated principal holding the exact delivery capability claims it: ${JSON.stringify(concurrentPrincipalClaims)}`);
      const winningPrincipalId = concurrentPrincipalClaims[0]!.ok ? "agentgateway-client-a" : "agentgateway-client-b";
      const losingPrincipalId = winningPrincipalId === "agentgateway-client-a" ? "agentgateway-client-b" : "agentgateway-client-a";
      assert.equal(concurrentPrincipalClaims.filter((claim) => claim.ok).length, 1,
        "concurrent principals racing the same browser delivery produce exactly one settlement owner");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", authenticatedPrincipalId: winningPrincipalId }).ok, true,
        "same-principal delivery retries are idempotently authorized");
      assert.equal(authorizeWebUiClientDelivery({ ...baseCapabilityInput, deliveryId: "delivery-cap", authenticatedPrincipalId: losingPrincipalId }).ok, false,
        "a second authenticated principal cannot replay a claimed delivery");
      const persistedCapability = controllerDb.sqlite.prepare("select settlement_capability_sha256, settlement_principal_id, settlement_claimed_at from review_browser_turns where id = 'delivery-cap'").get() as { settlement_capability_sha256: string; settlement_principal_id: string; settlement_claimed_at: string };
      assert.equal(persistedCapability.settlement_capability_sha256, capabilitySha256, "only the capability hash is durable");
      assert.equal(persistedCapability.settlement_principal_id, winningPrincipalId);
      assert.ok(persistedCapability.settlement_claimed_at);
      assert.equal(JSON.stringify(persistedCapability).includes(capability), false, "the raw capability is never persisted on the attempt");
      assert.throws(() => controllerDb.sqlite.prepare(`insert into review_browser_turns
        (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_policy, attempt_number,
         browser_generation, state, settlement_capability_sha256, prompt_sha256, created_at)
        values ('delivery-cap-2', 'message-cap', ?, ?, 'controller-test', 'pinned', 2, ?, 'awaiting_feedback', ?, ?, ?)`)
        .run(capThread.id, capRoute.routeEpoch, capProfile.generation, capabilitySha256, "b".repeat(64), new Date(Date.now() + 1).toISOString()),
      "the durable browser-turn active-attempt fence rejects concurrent turns on one review thread");
      await controller.close();
      assert.ok(controlledCloseCalls >= 2, "controller shutdown closes the owned CDP browser instead of detaching and leaving its endpoint running");
    } finally { controllerDb.close(); }

    const shutdownDb = openDatabase(join(root, "controller-shutdown-state"));
    let shutdownManualCloseCalls = 0;
    const shutdownController = createReviewerBrowserController({
      database: shutdownDb, stateDir: join(root, "controller-shutdown-state"),
      launchManualAuthentication: async () => ({
        browserProduct: "Google Chrome 136.0",
        launchDiagnostic: () => "",
        hasExited: () => false,
        async releaseAfterExit() {},
        async close() { shutdownManualCloseCalls += 1; return true; },
      }),
    });
    try {
      shutdownController.createProfile({ profileId: "shutdown-test", ownerPrincipalId: "reviewer-1" });
      await shutdownController.beginManualAuthentication("shutdown-test");
      await shutdownController.close();
      assert.equal(shutdownManualCloseCalls, 1, "controller shutdown closes an ordinary Chrome authentication process and releases ownership");
    } finally { shutdownDb.close(); }

    const restartDb = openDatabase(join(root, "controller-restart-state"));
    let restartLaunches = 0;
    let simulatedSessionSurvives = true;
    const restartedController = createReviewerBrowserController({
      database: restartDb,
      stateDir: join(root, "controller-restart-state"),
      launchControlled: async (options) => {
        restartLaunches += 1;
        return {
          profileDirectory: options.profileDirectory, generation: options.generation, browserPid: 777,
          version: { product: "Chrome/test" }, reused: false,
          launchDiagnostics: { product: "Chrome/test", remoteDebuggingEnabled: true, stderr: "" },
          cdp: { async send(method: string) {
            if (method === "Target.getTargets") return { targetInfos: [{ targetId: "recovered-auth-tab", type: "page", url: "https://chatgpt.com/", title: "ChatGPT" }] };
            if (method === "Target.attachToTarget") return { sessionId: "recovered-auth-session" };
            if (method === "Runtime.evaluate") return { result: { value: { url: "https://chatgpt.com/", authenticated: simulatedSessionSurvives, loginRequired: !simulatedSessionSurvives, verificationRequired: false, unsupportedBrowser: false } } };
            return {};
          } },
          async detach() {}, async close() {},
        } as any;
      },
    });
    try {
      restartedController.createProfile({ profileId: "restart-auth", ownerPrincipalId: "reviewer-1" });
      restartedController.profiles.transition({ profileId: "restart-auth", expectedGeneration: 0, status: "starting", authState: "manual_auth_in_progress" });
      restartedController.profiles.transition({
        profileId: "restart-auth", expectedGeneration: 1, status: "login_required", authState: "manual_auth_in_progress",
        manualAuthOwner: { pid: 2_000_000, generation: 1 },
      });
      const recovered = await restartedController.completeManualAuthentication("restart-auth");
      assert.equal(recovered.status, "authenticated", "a restarted controller reconciles a durably recorded, conclusively dead manual-browser owner");
      assert.equal(restartedController.profiles.get("restart-auth")?.manualAuthPid, undefined, "completed handoff clears durable manual-process ownership");
      assert.equal(restartedController.profiles.get("restart-auth")?.authState, "authenticated");
      simulatedSessionSurvives = false;
      restartedController.createProfile({ profileId: "restart-expired", ownerPrincipalId: "reviewer-1" });
      restartedController.profiles.transition({ profileId: "restart-expired", expectedGeneration: 0, status: "starting", authState: "manual_auth_in_progress" });
      restartedController.profiles.transition({ profileId: "restart-expired", expectedGeneration: 1, status: "login_required", authState: "manual_auth_in_progress",
        manualAuthOwner: { pid: 2_000_001, generation: 1 } });
      const expiredSession = await restartedController.completeManualAuthentication("restart-expired");
      assert.equal(expiredSession.status, "auth_required", "a session that does not survive CDP relaunch returns to manual authentication");
      assert.equal(expiredSession.reason, "chatgpt_session_not_authenticated_after_browser_handoff");
      assert.equal(restartedController.profiles.get("restart-expired")?.lastVerifiedAt, undefined,
        "a failed relaunch authentication observation never records lastVerifiedAt");
      restartedController.createProfile({ profileId: "restart-live", ownerPrincipalId: "reviewer-1" });
      restartedController.profiles.transition({ profileId: "restart-live", expectedGeneration: 0, status: "starting", authState: "manual_auth_in_progress" });
      restartedController.profiles.transition({ profileId: "restart-live", expectedGeneration: 1, status: "login_required", authState: "manual_auth_in_progress",
        manualAuthOwner: { pid: process.pid, generation: 1 } });
      const launchCountBeforeLiveOwner = restartLaunches;
      const liveOwnerResult = await restartedController.completeManualAuthentication("restart-live");
      assert.equal(liveOwnerResult.status, "auth_required", "a live or identity-ambiguous manual browser owner is not presumed closed after restart");
      assert.equal(liveOwnerResult.reason, "manual_browser_owner_unverified");
      assert.equal(restartLaunches, launchCountBeforeLiveOwner, "controlled CDP launch waits until durable manual-browser ownership is resolved");
    } finally { restartDb.close(); }
  }

  if (process.platform === "linux") {
    const crashDb = openDatabase(join(root, "manual-auth-crash-reconciliation"));
    let controlledLaunches = 0;
    const crashController = createReviewerBrowserController({
      database: crashDb,
      stateDir: join(root, "manual-auth-crash-reconciliation"),
      launchControlled: async (options) => {
        controlledLaunches += 1;
        return {
          profileDirectory: options.profileDirectory, generation: options.generation, browserPid: 876,
          version: { product: "Chrome/test" }, reused: false,
          launchDiagnostics: { product: "Chrome/test", remoteDebuggingEnabled: true, stderr: "" },
          cdp: { async send(method: string) {
            if (method === "Target.getTargets") return { targetInfos: [{ targetId: "post-crash-tab", type: "page", url: "https://chatgpt.com/c/crash_12345678", title: "ChatGPT" }] };
            if (method === "Target.attachToTarget") return { sessionId: "post-crash-session" };
            if (method === "Runtime.evaluate") return { result: { value: {
              status: "ready", url: "https://chatgpt.com/c/crash_12345678", key: "crash_12345678",
              authenticated: true, loginRequired: false, verificationRequired: false, unsupportedBrowser: false,
            } } };
            return {};
          } },
          async detach() {}, async close() {},
        } as any;
      },
    });
    let simulatedChrome: ReturnType<typeof spawn> | undefined;
    try {
      crashController.createProfile({ profileId: "crash-handoff", ownerPrincipalId: "reviewer-1" });
      crashController.profiles.transition({ profileId: "crash-handoff", expectedGeneration: 0, status: "starting", authState: "manual_auth_in_progress" });
      const directory = await crashController.profiles.profileDirectory("crash-handoff");
      const simulatedChromeTitle = `Chrome --user-data-dir=${directory}`;
      simulatedChrome = spawn(process.execPath, ["-e", `process.title = ${JSON.stringify(simulatedChromeTitle)}; setInterval(() => {}, 1000);`], { stdio: "ignore" });
      await new Promise<void>((resolve, reject) => {
        simulatedChrome!.once("spawn", resolve);
        simulatedChrome!.once("error", reject);
      });
      await symlink(`${hostname()}-${simulatedChrome.pid}`, join(directory, "SingletonLock"));
      let observedOwner = await inspectChromeProfileOwner(directory);
      for (let attempt = 0; observedOwner.status === "unknown" && attempt < 20; attempt += 1) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
        observedOwner = await inspectChromeProfileOwner(directory);
      }
      assert.equal(observedOwner.status, "owned", "Chrome's actual profile lock recovers ownership before its PID reaches the database");
      assert.equal(observedOwner.pid, simulatedChrome.pid);
      const reconciled = await crashController.completeManualAuthentication("crash-handoff");
      assert.equal(reconciled.status, "auth_required", "a crash between Chrome startup and PID persistence remains a manual handoff");
      assert.equal(reconciled.reason, "close_all_chrome_windows_before_handoff");
      assert.equal(crashController.profiles.get("crash-handoff")?.manualAuthPid, simulatedChrome.pid,
        "recovered Chrome ownership is persisted for the next restart-safe reconciliation");
      assert.equal(controlledLaunches, 0, "CDP never launches over an ordinarily controlled Chrome profile");
      const childClosed = new Promise<void>((resolve) => simulatedChrome!.once("close", () => resolve()));
      simulatedChrome.kill("SIGTERM");
      await childClosed;
      simulatedChrome = undefined;
      await unlink(join(directory, "SingletonLock"));
      const completed = await crashController.completeManualAuthentication("crash-handoff");
      assert.equal(completed.status, "authenticated", "the recovered handoff continues after ordinary Chrome exits");
      assert.equal(controlledLaunches, 1);
    } finally {
      if (simulatedChrome && simulatedChrome.exitCode === null) {
        const childClosed = new Promise<void>((resolve) => simulatedChrome!.once("close", () => resolve()));
        simulatedChrome.kill("SIGTERM");
        await childClosed;
      }
      await crashController.close();
      crashDb.close();
    }
  }

  const driverCommands: string[] = [];
  let enteredPrompt: string | undefined;
  const driverCdp = {
    async send(method: string, params: Record<string, unknown> = {}) {
      driverCommands.push(method);
      if (method === "Input.insertText") enteredPrompt = String(params.text);
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression);
        let value: unknown = {};
        if (expression.includes("location.href")) value = { status: "ready", url: canonical.url, key: canonical.key };
        else if (expression.includes("userMessageCount")) value = { userMessageCount: 0, assistantMessageCount: 0 };
        else if (expression.includes("users.filter")) value = { found: enteredPrompt !== undefined, exact: enteredPrompt === JSON.parse(JSON.stringify("bounded review packet")) };
        else if (expression.includes("send_control_obstructed")) value = { ok: true, x: 20, y: 30, hidden: false, documentVisibility: "visible", conversationUrl: canonical.url, text: enteredPrompt ?? "" };
        else if (expression.includes("composer_not_unique")) value = { ok: true, text: enteredPrompt ?? "" };
        else if (expression.includes("return ('value'in e")) value = true;
        else if (expression.includes("send-button")) value = { ok: true, x: 20, y: 30, hidden: false, documentVisibility: "visible", conversationUrl: canonical.url, text: enteredPrompt ?? "" };
        else if (expression.includes("new Promise(resolve")) value = true;
        else if (expression.includes("assistants:")) value = { assistants: 1, generating: false };
        return { result: { value } };
      }
      return {};
    },
  } as unknown as CdpClient;
  const pageTarget: BoundReviewerTarget = { targetId: "tab-1", sessionId: "session-1", conversationUrl: canonical.url, conversationKey: canonical.key, browserGeneration: 2 };
  const driver = new ChatGptPageDriver(driverCdp, pageTarget);
  let identityProviderExpression = "";
  const identityProviderDriver = new ChatGptPageDriver({
    async send(method: string, params: Record<string, unknown> = {}) {
      if (method === "Runtime.evaluate") {
        identityProviderExpression = String(params.expression);
        return { result: { value: { status: "identity_provider_rejected" } } };
      }
      return {};
    },
  } as unknown as CdpClient, pageTarget);
  assert.deepEqual(await identityProviderDriver.inspect(), { status: "identity_provider_rejected" },
    "an identity-provider destination is classified without scraping its page body");
  assert.ok(identityProviderExpression.indexOf("accounts.google.com") < identityProviderExpression.indexOf("document.body"),
    "Google destination detection returns before any identity-provider body is read");
  const baseline = await driver.captureBaseline();
  const sent = await driver.submitPrompt({ prompt: "bounded review packet", attemptId: "attempt-1", expectedConversationKey: canonical.key, baseline });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  assert.equal(driverCommands.filter((method) => method === "Input.dispatchMouseEvent").length, 3, "send is one mouse press/release sequence");
  const retry = await driver.submitPrompt({ prompt: "bounded review packet", attemptId: "attempt-1", expectedConversationKey: canonical.key, baseline });
  assert.equal(retry.status, "accepted", "an exact already-present attempt is reconciled without sending again");
  assert.equal(driverCommands.filter((method) => method === "Input.dispatchMouseEvent").length, 3, "an accepted retry does not click Send again");

  const fastGenerationCommands: string[] = [];
  let fastGenerationPrompt: string | undefined;
  let fastGenerationActive = false;
  const fastGenerationCdp = {
    async send(method: string, params: Record<string, unknown> = {}) {
      fastGenerationCommands.push(method);
      if (method === "Input.insertText") fastGenerationPrompt = String(params.text);
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") fastGenerationActive = true;
      if (method !== "Runtime.evaluate") return {};
      const expression = String(params.expression);
      let value: unknown = {};
      if (expression.includes("location.href")) value = fastGenerationActive
        ? { status: "generation_active", url: canonical.url, key: canonical.key }
        : { status: "ready", url: canonical.url, key: canonical.key };
      else if (expression.includes("userMessageCount")) value = { userMessageCount: 0, assistantMessageCount: 0 };
      else if (expression.includes("users.filter")) value = { found: fastGenerationPrompt !== undefined, exact: fastGenerationPrompt === "fast review packet" };
      else if (expression.includes("send_control_obstructed")) value = { ok: true, x: 20, y: 30, hidden: false, documentVisibility: "visible", conversationUrl: canonical.url, text: fastGenerationPrompt ?? "" };
      else if (expression.includes("composer_not_unique")) value = { ok: true, text: fastGenerationPrompt ?? "" };
      else if (expression.includes("return ('value'in e")) value = true;
      else if (expression.includes("send-button")) value = { ok: true, x: 20, y: 30, hidden: false, documentVisibility: "visible", conversationUrl: canonical.url, text: fastGenerationPrompt ?? "" };
      else if (expression.includes("new Promise(resolve")) value = fastGenerationPrompt === "fast review packet";
      return { result: { value } };
    },
  } as unknown as CdpClient;
  const fastGenerationDriver = new ChatGptPageDriver(fastGenerationCdp, pageTarget);
  const fastBaseline = await fastGenerationDriver.captureBaseline();
  const fastAccepted = await fastGenerationDriver.submitPrompt({ prompt: "fast review packet", attemptId: "attempt-fast", expectedConversationKey: canonical.key, baseline: fastBaseline });
  assert.equal(fastAccepted.status, "accepted", "visible exact prompt acceptance remains accepted after generation starts immediately");
  assert.equal(fastGenerationCommands.filter((method) => method === "Input.dispatchMouseEvent").length, 3, "the fast-generation send crosses the boundary once");
  const fastRetry = await fastGenerationDriver.submitPrompt({ prompt: "fast review packet", attemptId: "attempt-fast", expectedConversationKey: canonical.key, baseline: fastBaseline });
  assert.equal(fastRetry.status, "accepted", "retry reconciles the exact prompt while the conversation is generating");
  assert.equal(fastGenerationCommands.filter((method) => method === "Input.dispatchMouseEvent").length, 3, "generation reconciliation does not send a duplicate");

  // Partial-response observation captures recoverable visible assistant text
  // bound to the exact attempt; it is evidence, never a verdict.
  {
    const scripted = (responses: Array<(expression: string) => unknown>) => ({
      async send(method: string, params: Record<string, unknown> = {}) {
        if (method !== "Runtime.evaluate") return {};
        const expression = String(params.expression);
        for (const respond of responses) {
          const value = respond(expression);
          if (value !== undefined) return { result: { value } };
        }
        return { result: { value: {} } };
      },
    });
    const generatingCdp = scripted([
      (expression) => expression.includes("location.href")
        ? { status: "generation_active", url: canonical.url, key: canonical.key } : undefined,
      (expression) => expression.includes("partial-assistant-text")
        ? { attemptPresent: true, assistantCount: 1, lastText: "partial verdict text" } : undefined,
    ]);
    const generatingDriver = new ChatGptPageDriver(generatingCdp as unknown as CdpClient, pageTarget);
    const generatingBaseline = { conversationKey: canonical.key, userMessageCount: 1, assistantMessageCount: 0, capturedAt: new Date().toISOString() };
    const generatingObs = await generatingDriver.observePartialResponse(generatingBaseline, "attempt-partial");
    assert.equal(generatingObs.state, "generating", "an active generation reports generating with its partial text");
    assert.equal(generatingObs.textPrefix, "partial verdict text");
    assert.equal(generatingObs.textSha256, createHash("sha256").update("partial verdict text").digest("hex"));
    assert.equal(generatingObs.attemptPresent, true);

    const longText = `x`.repeat(9000);
    const truncatingCdp = scripted([
      (expression) => expression.includes("location.href")
        ? { status: "ready", url: canonical.url, key: canonical.key } : undefined,
      (expression) => expression.includes("assistants:")
        ? { assistants: 1, generating: false, attemptPresent: true } : undefined,
      (expression) => expression.includes("partial-assistant-text")
        ? { attemptPresent: true, assistantCount: 1, lastText: longText } : undefined,
    ]);
    const truncatingDriver = new ChatGptPageDriver(truncatingCdp as unknown as CdpClient, pageTarget);
    const truncatingObs = await truncatingDriver.observePartialResponse(
      { conversationKey: canonical.key, userMessageCount: 1, assistantMessageCount: 0, capturedAt: new Date().toISOString() }, "attempt-truncate");
    assert.equal(truncatingObs.state, "finished", "a completed generation reports finished with its final text");
    assert.equal(truncatingObs.textPrefix?.length, 4000, "partial text is bounded before persistence");
    assert.equal(truncatingObs.textSha256, createHash("sha256").update(longText.slice(0, 4000)).digest("hex"),
      "the digest covers exactly the persisted prefix");

    const foreignCdp = scripted([
      (expression) => expression.includes("location.href")
        ? { status: "generation_active", url: canonical.url, key: canonical.key } : undefined,
      (expression) => expression.includes("partial-assistant-text")
        ? { attemptPresent: false, assistantCount: 2, lastText: "someone else's text" } : undefined,
    ]);
    const foreignDriver = new ChatGptPageDriver(foreignCdp as unknown as CdpClient, pageTarget);
    const foreignObs = await foreignDriver.observePartialResponse(generatingBaseline, "attempt-mine");
    assert.equal(foreignObs.state, "unknown", "text from another attempt is never attributed to this one");
    assert.equal(foreignObs.textPrefix, undefined, "unattributed text is not captured");
  }

  const testTurn = (legacyDriver: any, suppliedTarget: Partial<BoundReviewerTarget> = {}): any => {
    const target = { ...pageTarget, ...suppliedTarget };
    return {
      provider: "chatgpt", target,
      context: { profileId: "reviewer-shutdown", browserGeneration: 7, cdp: driverCdp, targetId: target.targetId, sessionId: target.sessionId },
      driver: {
        captureTurnBaseline: async () => legacyDriver.captureBaseline(),
        submitFreshTurn: async ({ promptText, attemptId }: any) => legacyDriver.submitFreshPrompt({ prompt: promptText, attemptId }),
        submitTurn: async ({ promptText, attemptId, expectedConversationKey, baseline }: any) => legacyDriver.submitPrompt({ prompt: promptText, attemptId, expectedConversationKey, baseline }),
        observeGeneration: async ({ baseline, attemptId }: any) => legacyDriver.observePartialResponse(baseline, attemptId),
      },
    };
  };
  const makeDispatcher = (driver: any, failPromptAcknowledgement = false, hooks: { onPartial?: (input: any) => { seq: number; changed: boolean; sha256: string }; renewLease?: () => string; observeIntervalMs?: number; generationDeadlineMs?: number } = {}) => {
    let claimed = false;
    const transitions: string[] = [];
    const partials: Array<{ textPrefix?: string }> = [];
    let failed = false;
    let completed = false;
    const claim = {
      attemptId: "attempt-shutdown", messageId: "message-shutdown", reviewThreadId: "thread-shutdown", handoffId: "handoff-shutdown", routeId: "route-shutdown",
      routeEpoch: 1, attemptNumber: 1, profileId: "reviewer-shutdown", browserGeneration: 7,
      leaseToken: "lease-shutdown", leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), conversationUrl: canonical.url,
      conversationKey: canonical.key, conversationFingerprint: "f".repeat(64), bindingRevision: 1,
      promptPayloadSha256: "a".repeat(64), prompt: "prompt",
    };
    const event = { id: "event-shutdown", aggregateId: "message-shutdown", payload: { messageId: "message-shutdown", threadId: "thread-shutdown", profileId: "reviewer-shutdown" }, status: "claimed", claimToken: "token", claimedBy: "worker" };
    const dispatcher = createReviewerTurnDispatcher({
      drainTimeoutMs: 20,
      observeIntervalMs: hooks.observeIntervalMs,
      generationDeadlineMs: hooks.generationDeadlineMs,
      outbox: {
        subscribe: () => () => undefined,
        reapExpiredClaims: () => 0,
        claimNext: () => { if (claimed) return undefined; claimed = true; return event; },
        listPending: () => [],
        markFailed: () => { failed = true; return true; },
        markCompleted: () => { completed = true; return true; },
        get: () => event,
      } as any,
      jobs: {
        claim: () => claim,
        transition: (input: { nextStatus: string }) => {
          transitions.push(input.nextStatus);
          if (failPromptAcknowledgement && input.nextStatus === "prompt_accepted") throw new Error("simulated durable acknowledgement failure after host acceptance");
          return {};
        },
        renewLease: () => hooks.renewLease?.() ?? new Date(Date.now() + 60_000).toISOString(),
        recordPartialObservation: (input: any) => {
          partials.push({ textPrefix: input.textPrefix });
          return hooks.onPartial?.(input) ?? { seq: partials.length, changed: true, sha256: input.textSha256 };
        },
        reconcileExpiredAttempts: () => ({ reconciled: 0, uncertain: 0, fenced: 0 }),
      } as any,
      browser: {
        profiles: { get: () => ({ id: "reviewer-shutdown", generation: 7, status: "ready", mode: "headed" }) },
        startProfile: async () => ({ generation: 7, status: "ready" }),
        restoreThread: async () => testTurn(driver),
      } as any,
    });
    return { dispatcher, transitions, partials, wasFailed: () => failed, wasCompleted: () => completed };
  };

  let releaseBaseline!: (value: TurnBaseline) => void;
  let baselineEntered!: () => void;
  const baselineStarted = new Promise<void>((resolve) => { baselineEntered = resolve; });
  const slowBaselineDriver = {
    captureBaseline: () => { baselineEntered(); return new Promise<TurnBaseline>((resolve) => { releaseBaseline = resolve; }); },
    submitPrompt: async () => { throw new Error("shutdown before dispatch must not submit"); },
  };
  const beforeDispatch = makeDispatcher(slowBaselineDriver);
  beforeDispatch.dispatcher.start();
  await baselineStarted;
  const beforeDrain = beforeDispatch.dispatcher.stopAndDrain();
  releaseBaseline({ conversationKey: canonical.key, userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() });
  await beforeDrain;
  assert.equal(beforeDispatch.wasFailed(), true, "shutdown before prompt submission releases the durable dispatch claim");
  assert.equal(beforeDispatch.transitions.includes("dispatching"), false);

  let submitEntered!: () => void;
  let releaseSubmit!: (value: { status: "accepted"; submittedAt: string; conversationKey: string }) => void;
  const submitStarted = new Promise<void>((resolve) => { submitEntered = resolve; });
  const slowSubmitDriver = {
    captureBaseline: async () => ({ conversationKey: canonical.key, userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }),
    submitPrompt: () => { submitEntered(); return new Promise<{ status: "accepted"; submittedAt: string; conversationKey: string }>((resolve) => { releaseSubmit = resolve; }); },
  };
  const duringDispatch = makeDispatcher(slowSubmitDriver);
  duringDispatch.dispatcher.start();
  await submitStarted;
  await duringDispatch.dispatcher.stopAndDrain();
  assert.equal(duringDispatch.transitions.at(-1), "uncertain", "shutdown after the irreversible send boundary preserves uncertainty");
  assert.equal(duringDispatch.wasCompleted(), true, "uncertain delivery is not automatically redelivered");
  releaseSubmit({ status: "accepted", submittedAt: new Date().toISOString(), conversationKey: canonical.key });

  const acceptedThenAckFailed = makeDispatcher({
    captureBaseline: async () => ({ conversationKey: canonical.key, userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }),
    submitPrompt: async () => ({ status: "accepted", submittedAt: new Date().toISOString(), conversationKey: canonical.key }),
  }, true);
  acceptedThenAckFailed.dispatcher.start();
  await acceptedThenAckFailed.dispatcher.drainOnce();
  assert.ok(acceptedThenAckFailed.transitions.includes("dispatching"));
  assert.ok(acceptedThenAckFailed.transitions.includes("prompt_accepted"));
  assert.equal(acceptedThenAckFailed.transitions.at(-1), "uncertain", "a lost durable acknowledgement after host acceptance keeps the send boundary uncertain");
  assert.equal(acceptedThenAckFailed.wasCompleted(), true, "the accepted prompt's outbox item is fenced against redelivery after acknowledgement failure");
  await acceptedThenAckFailed.dispatcher.stopAndDrain();

  // Supervised generation: partial observations persist while the prompt is
  // sent exactly once; a fenced observation store stops supervision without
  // failing the logical wait or resending.
  {
    const script = [
      { state: "generating" },
      { state: "generating", textPrefix: "draft answer", textSha256: createHash("sha256").update("draft answer").digest("hex") },
      { state: "finished", textPrefix: "final answer", textSha256: createHash("sha256").update("final answer").digest("hex") },
    ];
    let submits = 0;
    const supervised = makeDispatcher({
      captureBaseline: async () => ({ conversationKey: canonical.key, userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }),
      submitPrompt: async () => { submits += 1; return { status: "accepted", submittedAt: new Date().toISOString(), conversationKey: canonical.key }; },
      observePartialResponse: async () => script.shift() ?? { state: "finished" },
    }, false, { observeIntervalMs: 5, generationDeadlineMs: 5_000 });
    supervised.dispatcher.start();
    await supervised.dispatcher.drainOnce();
    await supervised.dispatcher.stopAndDrain();
    assert.equal(submits, 1, "supervision never resends an accepted prompt");
    assert.deepEqual(supervised.transitions.slice(0, 4), ["browser_ready", "dispatching", "prompt_accepted", "model_generating"],
      "a healthy generation walks the normal presentation states");
    assert.ok(supervised.transitions.includes("generation_finished"), "observed completion settles through the normal feedback pathway");
    assert.ok(supervised.partials.some((entry) => entry.textPrefix === "draft answer"), "growing partial text is persisted during generation");
    assert.ok(supervised.partials.some((entry) => entry.textPrefix === "final answer"), "final text is persisted on completion");
  }
  {
    let submits = 0;
    const fenced = makeDispatcher({
      captureBaseline: async () => ({ conversationKey: canonical.key, userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }),
      submitPrompt: async () => { submits += 1; return { status: "accepted", submittedAt: new Date().toISOString(), conversationKey: canonical.key }; },
      observePartialResponse: async () => ({ state: "generating", textPrefix: "orphaned", textSha256: createHash("sha256").update("orphaned").digest("hex") }),
    }, false, { onPartial: () => { throw new Error("lease lost to the reconciler"); }, observeIntervalMs: 5, generationDeadlineMs: 5_000 });
    fenced.dispatcher.start();
    await fenced.dispatcher.drainOnce();
    await fenced.dispatcher.stopAndDrain();
    assert.equal(submits, 1, "a fenced observation store never triggers a duplicate send");
    assert.ok(!fenced.transitions.includes("generation_finished"), "a fenced attempt is not settled as finished");
    assert.equal(fenced.wasFailed(), false, "fencing is not terminal failure: the reconciler owns the attempt now");
  }

  {
    const event = { id: "event-auth-handoff", aggregateId: "message-auth-handoff", payload: { messageId: "message-auth-handoff", threadId: "thread-auth-handoff", profileId: "profile-auth-handoff" }, status: "claimed", claimToken: "token", claimedBy: "worker" };
    let suspended = false;
    let launched = false;
    let eventClaimed = false;
    const dispatcher = createReviewerTurnDispatcher({
      outbox: {
        subscribe: () => () => undefined, reapExpiredClaims: () => 0,
        claimNext: () => { if (eventClaimed) return null; eventClaimed = true; return event; }, listPending: () => [], get: () => event,
        markSuspended: (_claim: unknown, reason: string) => { suspended = reason === "review_browser_auth_suspended:handoff_pending"; return true; },
        markFailed: () => false, markCompleted: () => false,
      } as any,
      jobs: { claim: () => { throw new Error("auth-blocked work must remain queued before attempt claim"); }, reconcileExpiredAttempts: () => ({ reconciled: 0, uncertain: 0, fenced: 0 }) } as any,
      browser: {
        profiles: { get: () => ({ id: "profile-auth-handoff", generation: 3, status: "login_required", mode: "headed", authState: "handoff_pending" }) },
        startProfile: async () => { launched = true; throw new Error("authentication blocks must not auto-restart Chrome"); },
      } as any,
    });
    dispatcher.start();
    await dispatcher.drainOnce();
    assert.equal(suspended, true, "queued work stays suspended while ordinary Chrome authentication ownership is unresolved");
    assert.equal(launched, false, "a pending manual-auth handoff never triggers automatic controlled-browser restart");
    await dispatcher.stopAndDrain();
  }

  {
    const event = { id: "event-binding-ambiguous", aggregateId: "message-binding-ambiguous", payload: { messageId: "message-binding-ambiguous", threadId: "thread-binding-ambiguous", profileId: "profile-binding-ambiguous" }, status: "claimed", claimToken: "token", claimedBy: "worker" };
    let suspensionReason = "";
    let eventClaimed = false;
    let attemptClaimed = false;
    const dispatcher = createReviewerTurnDispatcher({
      outbox: {
        subscribe: () => () => undefined, reapExpiredClaims: () => 0,
        claimNext: () => { if (eventClaimed) return null; eventClaimed = true; return event; }, listPending: () => [], get: () => event,
        markSuspended: (_claim: unknown, reason: string) => { suspensionReason = reason; return true; },
        markFailed: () => false, markCompleted: () => false,
      } as any,
      jobs: { claim: () => { attemptClaimed = true; return undefined; }, reconcileExpiredAttempts: () => ({ reconciled: 0, uncertain: 0, fenced: 0 }) } as any,
      browser: {
        profiles: { get: () => ({ id: "profile-binding-ambiguous", generation: 4, status: "ready", mode: "headed", authState: "authenticated" }) },
        restoreThread: async () => { throw new ReviewerTargetError("target_ambiguous", "Two tabs show the saved conversation."); },
      } as any,
    });
    dispatcher.start();
    await dispatcher.drainOnce();
    assert.equal(suspensionReason, "reviewer.browser_binding_suspended:target_ambiguous",
      "ambiguous exact-target recovery suspends the queued packet without consuming retries");
    assert.equal(attemptClaimed, false, "no review attempt is claimed until the conversation binding is explicit");
    await dispatcher.stopAndDrain();
  }

  {
    const event = { id: "event-verification-required", aggregateId: "message-verification-required", payload: { messageId: "message-verification-required", threadId: "thread-verification-required", profileId: "profile-verification-required" }, status: "claimed", claimToken: "token", claimedBy: "worker" };
    let profile = { id: "profile-verification-required", generation: 5, status: "ready", mode: "headed", authState: "authenticated" };
    let suspensionReason = "";
    let eventClaimed = false;
    const dispatcher = createReviewerTurnDispatcher({
      outbox: {
        subscribe: () => () => undefined, reapExpiredClaims: () => 0,
        claimNext: () => { if (eventClaimed) return null; eventClaimed = true; return event; }, listPending: () => [], get: () => event,
        markSuspended: (_claim: unknown, reason: string) => { suspensionReason = reason; return true; },
        markFailed: () => false, markCompleted: () => false,
      } as any,
      jobs: { claim: () => { throw new Error("a verification challenge must stop before claiming a turn"); }, reconcileExpiredAttempts: () => ({ reconciled: 0, uncertain: 0, fenced: 0 }) } as any,
      browser: {
        profiles: { get: () => profile },
        restoreThread: async () => {
          profile = { ...profile, status: "blocked", authState: "auth_blocked" };
          throw new BrowserReadinessError("verification_required");
        },
      } as any,
    });
    dispatcher.start();
    await dispatcher.drainOnce();
    assert.equal(suspensionReason, "review_browser_auth_suspended:verification_required",
      "verification challenges retain the exact failure category while suspending queued work");
    await dispatcher.stopAndDrain();
  }

  {
    const event = { id: "event-generation-active", aggregateId: "message-generation-active", payload: { messageId: "message-generation-active", threadId: "thread-generation-active", profileId: "profile-generation-active" }, status: "claimed", claimToken: "token", claimedBy: "worker" };
    let releasedDelay = -1;
    let claimedAttempt = false;
    let eventClaimed = false;
    const dispatcher = createReviewerTurnDispatcher({
      outbox: {
        subscribe: () => () => undefined, reapExpiredClaims: () => 0,
        claimNext: () => { if (eventClaimed) return null; eventClaimed = true; return event; }, listPending: () => [], get: () => event,
        release: (_claim: unknown, delay: number) => { releasedDelay = delay; return true; },
        markFailed: () => false, markCompleted: () => false,
      } as any,
      jobs: { claim: () => { claimedAttempt = true; return undefined; }, reconcileExpiredAttempts: () => ({ reconciled: 0, uncertain: 0, fenced: 0 }) } as any,
      browser: {
        profiles: { get: () => ({ id: "profile-generation-active", generation: 4, status: "busy", mode: "headed", authState: "authenticated" }) },
        restoreThread: async () => ({ target: pageTarget, driver: {}, readiness: { status: "generation_active", conversationUrl: canonical.url, conversationKey: canonical.key } }),
      } as any,
    });
    dispatcher.start();
    await dispatcher.drainOnce();
    assert.equal(claimedAttempt, false, "a generating conversation is not claimed for a second turn");
    assert.equal(releasedDelay, 5_000, "work waits briefly for the exact conversation generation to settle");
    await dispatcher.stopAndDrain();
  }

  // Independent selected conversations must progress concurrently; a slow
  // review in one conversation must not hold the global browser dispatcher.
  {
    const conversationTwo = "conversation_87654321";
    const events = [
      { id: "event-one", aggregateId: "message-one", payload: { messageId: "message-one", threadId: "thread-one", profileId: "reviewer-parallel" }, status: "claimed", claimToken: "one", claimedBy: "worker" },
      { id: "event-two", aggregateId: "message-two", payload: { messageId: "message-two", threadId: "thread-two", profileId: "reviewer-parallel" }, status: "claimed", claimToken: "two", claimedBy: "worker" },
    ];
    let nextEvent = 0;
    let secondBaseline = false;
    let releaseFirstBaseline!: () => void;
    const secondEntered = new Promise<void>((resolve) => { releaseFirstBaseline = resolve; });
    const captured: string[] = [];
    const dispatcher = createReviewerTurnDispatcher({
      outbox: {
        subscribe: () => () => undefined,
        reapExpiredClaims: () => 0,
        claimNext: () => events[nextEvent++] as any,
        listPending: () => [],
        markFailed: () => true,
        markCompleted: () => true,
        get: (id: string) => events.find((event) => event.id === id),
      } as any,
      jobs: {
        claim: ({ messageId }: { messageId: string }) => ({
          attemptId: `attempt-${messageId}`, messageId, reviewThreadId: messageId === "message-one" ? "thread-one" : "thread-two",
          handoffId: `handoff-${messageId}`, routeId: "route", routeEpoch: 1, attemptNumber: 1, profileId: "reviewer-parallel",
          browserGeneration: 3, leaseToken: `lease-${messageId}`, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          conversationUrl: canonical.url, conversationKey: messageId === "message-one" ? canonical.key : conversationTwo,
          conversationFingerprint: "f".repeat(64), bindingRevision: 1, promptPayloadSha256: "a".repeat(64), prompt: "review",
        }),
        transition: () => ({}), renewLease: () => new Date(Date.now() + 60_000).toISOString(),
        recordPartialObservation: () => ({ seq: 1, changed: true, sha256: "b".repeat(64) }),
        reconcileExpiredAttempts: () => ({ reconciled: 0, uncertain: 0, fenced: 0 }),
      } as any,
      browser: {
        profiles: { get: () => ({ id: "reviewer-parallel", generation: 3, status: "ready", mode: "headed" }) },
        restoreThread: async (threadId: string) => {
          const conversationKey = threadId === "thread-one" ? canonical.key : conversationTwo;
          const legacyDriver = {
              captureBaseline: async () => {
                captured.push(threadId);
                if (threadId === "thread-one") await secondEntered;
                else { secondBaseline = true; releaseFirstBaseline(); }
                return { conversationKey, userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() };
              },
              submitPrompt: async () => ({ status: "accepted", submittedAt: new Date().toISOString(), conversationKey }),
              observePartialResponse: async () => ({
                state: "finished", assistantMessageCount: 1, attemptPresent: true,
                textPrefix: "parallel verdict",
                textSha256: createHash("sha256").update("parallel verdict").digest("hex"),
                capturedAt: new Date().toISOString(),
              }),
          };
          return testTurn(legacyDriver, {
            conversationKey,
            conversationUrl: `https://chatgpt.com/c/${conversationKey}`,
          });
        },
      } as any,
    });
    dispatcher.start();
    await dispatcher.drainOnce();
    assert.deepEqual(captured.sort(), ["thread-one", "thread-two"]);
    assert.equal(secondBaseline, true, "separate conversation entered while the first conversation's baseline was held");
    await dispatcher.stopAndDrain();
  }

  // Multi-provider driver contract & provider-scoped browser auth (P1 #3/#6/#7/#8/#9)
  {
    const { createDefaultWebUiProviderRegistry } = await import("./provider-registry.js");
    const { webuiProjectFingerprint } = await import("../webui-projects/context-policy.js");
    const registry = createDefaultWebUiProviderRegistry();
    assert.deepEqual(registry.listProviders(), ["chatgpt", "gemini"]);
    assert.deepEqual(registry.getCapabilities("chatgpt"), {
      supportsNativeReviewDelivery: true,
      supportsDeliveryScopedClientSettlement: true,
      supportsProjectPolicy: true,
      supportsPinnedConversationBinding: true,
      supportsPersistentSessionThread: true,
    });
    assert.deepEqual(registry.getCapabilities("gemini"), {
      supportsNativeReviewDelivery: true,
      supportsDeliveryScopedClientSettlement: true,
      supportsProjectPolicy: false,
      supportsPinnedConversationBinding: false,
      supportsPersistentSessionThread: true,
    });
    assert.equal(registry.require("gemini").authenticationStartUrl(), "https://gemini.google.com/app");
    const geminiDriver = registry.require("gemini");
    const geminiContext = {
      profileId: "gemini-profile", browserGeneration: 1, targetId: "gemini-tab", sessionId: "gemini-session",
      cdp: {
        async send(method: string, params: Record<string, unknown> = {}) {
          if (method !== "Runtime.evaluate") return {};
          const expression = String(params.expression ?? "");
          if (expression.includes("composerVisible: host === 'gemini.google.com'")) {
            return { result: { value: { url: "https://gemini.google.com/app", composerVisible: true, signInLinkVisible: false, accountBadgePresent: true, login: false, verification: false } } };
          }
          if (expression.includes("generating: stops.length > 0") && expression.includes("users: document.querySelectorAll") && !expression.includes("model-response")) {
            return { result: { value: { url: "https://gemini.google.com/app", users: 0, generating: false } } };
          }
          if (expression.includes("generating: stops.length > 0") && !expression.includes("model-response")) {
            return { result: { value: { url: "https://gemini.google.com/app/gemini1234", generating: false } } };
          }
          if (expression.includes("assistants:document.querySelectorAll")) {
            return { result: { value: { users: 0, assistants: 0 } } };
          }
          if (expression.includes("'prepared'")) return { result: { value: { status: "prepared" } } };
          if (expression.includes("prompt_entry_unconfirmed")) return { result: { value: { status: "sent" } } };
          if (expression.includes("lastUserText")) return { result: { value: { url: "https://gemini.google.com/app/gemini1234", users: 1, lastUserText: "review this exact packet" } } };
          if (expression.includes("assistants: responses.length")) return { result: { value: { generating: false, users: 1, assistants: 1, text: "review response" } } };
          return { result: { value: {} } };
        },
      } as unknown as CdpClient,
    };
    assert.equal((await geminiDriver.inspectAuthentication({ context: geminiContext })).state, "authenticated");
    const geminiBaseline = await geminiDriver.captureTurnBaseline({ context: geminiContext, conversationUrl: "https://gemini.google.com/app/gemini1234", expectedConversationKey: "gemini1234" });
    assert.equal(geminiBaseline.conversationKey, "gemini1234");
    const geminiSubmitted = await geminiDriver.submitFreshTurn({ context: geminiContext, promptText: "review this exact packet", attemptId: "gemini-attempt" });
    assert.equal(geminiSubmitted.status, "accepted", "Gemini adapter accepts only after the exact prompt appears in its new conversation");
    assert.equal(geminiSubmitted.conversationUrl, "https://gemini.google.com/app/gemini1234");
    assert.deepEqual(await geminiDriver.submitFreshTurn({ context: geminiContext, promptText: "review this exact packet", attemptId: "gemini-attempt" }), geminiSubmitted,
      "same-attempt retries return the durable browser acceptance without resending");
    assert.deepEqual(await geminiDriver.submitFreshTurn({ context: geminiContext, promptText: "different packet", attemptId: "gemini-attempt" }),
      { status: "rejected", reason: "attempt_id_reused_with_different_prompt" });
    const geminiGeneration = await geminiDriver.observeGeneration({
      context: geminiContext, conversationUrl: geminiSubmitted.conversationUrl!, expectedConversationKey: geminiSubmitted.conversationKey!, baseline: geminiBaseline,
    });
    assert.equal(geminiGeneration.state, "finished");
    const chatgptDriver = registry.require("chatgpt");
    assert.equal(chatgptDriver.authenticationStartUrl(), "https://chatgpt.com/");
    let simulatedInstructions = "User custom instructions without Kontrol managed block.";
    const fakeCdp = {
      async send(method: string, params?: { expression?: string }) {
        if (method === "Runtime.evaluate") {
          const expr = params?.expression ?? "";
          if (expr.includes("project-instructions-textarea")) {
            return { result: { value: simulatedInstructions } };
          }
          return {
            result: {
              value: {
                url: "https://chatgpt.com/g/g-p-proj123456/project",
                title: "Kontrol Project",
                loginWall: false,
                hasProjectSurface: true,
                memoryMode: "project_only",
                sharingStatus: "private",
                safeAccountId: "acct_12345",
              },
            },
          };
        }
        return {};
      },
    } as any;
    const ctx = {
      profileId: "prof-1",
      browserGeneration: 3,
      cdp: fakeCdp,
      targetId: "tab-1",
      sessionId: "sess-1",
    };
    const obs = await chatgptDriver.inspectCurrentProject({
      context: ctx,
      authRevision: 5,
    });
    assert.equal(obs.provider, "chatgpt");
    assert.equal(obs.verified, true);
    assert.equal(obs.projectId, "g-p-proj123456");
    assert.equal(obs.memoryMode, "project_only");
    assert.equal(obs.contextIsolationAssurance, "verified");
    assert.equal(obs.sharingStatus, "private");
    assert.equal(obs.accountIdentityAssurance, "verified");
    assert.equal(obs.authRevision, 5);
    // P1 #6: Exact canonical project fingerprint match!
    assert.equal(
      obs.projectFingerprint,
      webuiProjectFingerprint("chatgpt", "g-p-proj123456"),
      "ChatGptProviderDriver must use canonical webuiProjectFingerprint('chatgpt', projectKey)",
    );

    // P1 #8: verifyProjectIdentity succeeds on identity alone, while verifyProjectPolicy
    // fails closed when instructions lack the unambiguous <KONTROL_MANAGED_CONTEXT> block.
    const sampleBinding = {
      id: "bind-1",
      workspaceProjectId: "wproj-1",
      browserProfileId: "prof-1",
      provider: "chatgpt",
      webuiProjectKey: "g-p-proj123456",
      webuiProjectUrl: "https://chatgpt.com/g/g-p-proj123456/project",
      projectFingerprint: webuiProjectFingerprint("chatgpt", "g-p-proj123456"),
      contextPolicyVersion: 1,
      contextPolicySha256: "e".repeat(64),
      memoryMode: "project_only" as const,
      contextIsolationAssurance: "verified" as const,
      sharingStatus: "private" as const,
      verifiedAuthRevision: 5,
      verifiedAccountIdentitySha256: obs.accountIdentitySha256,
      accountIdentityAssurance: "verified" as const,
      status: "active" as const,
      revision: 1,
      createdAt: "",
      updatedAt: "",
    };
    const idCheck = await chatgptDriver.verifyProjectIdentity({
      context: ctx,
      binding: sampleBinding,
      authRevision: 5,
    });
    assert.equal(idCheck.ok, true, "verifyProjectIdentity must pass when URL/key/fingerprint match");
    const policyCheckWithoutManagedBlock = await chatgptDriver.verifyProjectPolicy({
      context: ctx,
      binding: sampleBinding,
      expectedAuthRevision: 5,
    });
    assert.equal(policyCheckWithoutManagedBlock.ok, false, "verifyProjectPolicy must fail when managed context block is absent");
    assert.equal(policyCheckWithoutManagedBlock. observation.managedContextSha256, undefined, "must never fall back to whole-document instructions hash");

    // P1 #3: Provider-scoped auth table tracks independent CAS revisions per provider on one profile
    const providerAuthDb = openDatabase(join(root, "provider-auth-state"));
    try {
      const store = createReviewerBrowserProfileStore(providerAuthDb, join(root, "provider-auth-state"));
      store.create({ id: "prof-multi", ownerPrincipalId: "reviewer-1" });
      store.transition({ profileId: "prof-multi", expectedGeneration: 0, status: "starting" });
      // Seed chatgpt at rev 7 and gemini at rev 3
      store.upsertProviderAuth({
        profileId: "prof-multi",
        provider: "chatgpt",
        authState: "authenticated",
        verified: true,
      });
      for (let r = 1; r < 7; r++) {
        store.completeProviderAuthentication({
          profileId: "prof-multi",
          provider: "chatgpt",
          expectedBrowserGeneration: 1,
          expectedProviderAuthRevision: r,
        });
      }
      store.upsertProviderAuth({
        profileId: "prof-multi",
        provider: "gemini",
        authState: "authenticated",
        verified: true,
      });
      for (let r = 1; r < 3; r++) {
        store.completeProviderAuthentication({
          profileId: "prof-multi",
          provider: "gemini",
          expectedBrowserGeneration: 1,
          expectedProviderAuthRevision: r,
        });
      }
      assert.equal(store.getProviderAuth("prof-multi", "chatgpt")?.authRevision, 7);
      assert.equal(store.getProviderAuth("prof-multi", "gemini")?.authRevision, 3);

      // chatgpt rev 7 -> 8 while gemini rev 3 stays 3
      const cg8 = store.completeProviderAuthentication({
        profileId: "prof-multi",
        provider: "chatgpt",
        expectedBrowserGeneration: 1,
        expectedProviderAuthRevision: 7,
      });
      assert.equal(cg8.authRevision, 8);
      assert.equal(store.getProviderAuth("prof-multi", "gemini")?.authRevision, 3, "gemini revision must stay 3 when chatgpt increments to 8");

      // gemini rev 3 -> 4 while chatgpt stays 8
      const gem4 = store.completeProviderAuthentication({
        profileId: "prof-multi",
        provider: "gemini",
        expectedBrowserGeneration: 1,
        expectedProviderAuthRevision: 3,
      });
      assert.equal(gem4.authRevision, 4);
      assert.equal(store.getProviderAuth("prof-multi", "chatgpt")?.authRevision, 8, "chatgpt revision must stay 8 when gemini increments to 4");
      assert.equal(store.get("prof-multi")?.authRevision, 8, "physical legacy authRevision mirrors chatgpt only, never gemini");

      // stale gemini expected rev 3 -> rejected!
      assert.throws(
        () => store.completeProviderAuthentication({
          profileId: "prof-multi",
          provider: "gemini",
          expectedBrowserGeneration: 1,
          expectedProviderAuthRevision: 3,
        }),
        /expected 3, actual 4/,
      );
      assert.throws(
        () => store.recordProviderAccountIdentity({
          profileId: "prof-multi",
          provider: "gemini",
          expectedBrowserGeneration: 1,
          expectedProviderAuthRevision: 3,
          accountIdentitySha256: "d".repeat(64),
          assurance: "verified",
        }),
        /Provider authRevision changed concurrently/,
      );
      // ChatGPT-only compatibility wrapper rejects non-chatgpt providers
      assert.throws(
        () => store.completeAuthentication({
          profileId: "prof-multi",
          expectedGeneration: 1,
          provider: "gemini",
        }),
        /ChatGPT-only compatibility wrapper/,
      );
    } finally {
      providerAuthDb.close();
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log("review-browser contracts: PASS");
