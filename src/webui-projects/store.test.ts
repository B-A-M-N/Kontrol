import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import {
  reviewBrowserProfiles,
  reviewBrowserTurns,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
  workspaceProjects,
  workspaceSessions,
  workSessions,
} from "../db/schema.js";
import { createWebUiProjectBindingStore } from "./store.js";
import { WebUiProviderRegistry, type WebUiProviderDriver } from "../review-browser/provider-driver.js";
import {
  computeLocalProjectIncarnation,
  resolveGitCommonDir,
  safeProjectDisplayName,
} from "./context-policy.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-wproj-store-test-"));
try {
  // P1.4: safeProjectDisplayName strips project_ and wproj_ cleanly
  const name1 = safeProjectDisplayName("/home/dev/my-app", "project_9f8e7d6c5b4a");
  const name2 = safeProjectDisplayName("/home/dev/my-app", "wproj_1a2b3c4d5e6f");
  assert.equal(name1, "my-app · 9f8e7d6c");
  assert.equal(name2, "my-app · 1a2b3c4d");
  assert.notEqual(name1, name2);

  // P1.5: computeLocalProjectIncarnation resolves .git file gitdir + commondir
  const mainRepo = join(root, "main-repo");
  const commonGit = join(mainRepo, ".git");
  const worktreeDir = join(root, "wt-1");
  const worktreeGitDir = join(commonGit, "worktrees", "wt-1");
  mkdirSync(worktreeGitDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  writeFileSync(join(worktreeDir, ".git"), `gitdir: ${worktreeGitDir}\n`);
  writeFileSync(join(worktreeGitDir, "commondir"), "../..\n");
  assert.equal(resolveGitCommonDir(worktreeDir), commonGit, "worktree .git pointer resolves to common .git dir");
  const incMain = computeLocalProjectIncarnation(mainRepo);
  const incWt = computeLocalProjectIncarnation(worktreeDir);
  assert.match(incMain, /^[a-f0-9]{64}$/);
  assert.match(incWt, /^[a-f0-9]{64}$/);
  assert.notEqual(incMain, incWt, "distinct worktree roots have distinct incarnation fingerprints");

  const db = openDatabase(join(root, "state"));
  const now = new Date().toISOString();
  db.db.insert(workspaceProjects).values({
    id: "project_alpha1234",
    canonicalRoot: mainRepo,
    createdAt: now,
    lastUsedAt: now,
  }).run();
  db.db.insert(reviewBrowserProfiles).values({
    id: "prof-a",
    ownerPrincipalId: "owner-1",
    browserEngine: "chromium",
    mode: "headed",
    status: "ready",
    authState: "authenticated",
    authRevision: 1,
    generation: 1,
    createdAt: now,
    updatedAt: now,
  }).run();

  const store = createWebUiProjectBindingStore(db);

  // P0.3: CAS provisioning lease — concurrent callers cannot acquire twice
  const lease1 = store.beginProvisioning({
    workspaceProjectId: "project_alpha1234",
    browserProfileId: "prof-a",
    suggestedTitle: "my-app · alpha123",
    contextPolicyVersion: 1,
    contextPolicySha256: "a".repeat(64),
  });
  assert.equal(lease1.acquired, true);
  if (!lease1.acquired) throw new Error("expected acquired");

  const lease2 = store.beginProvisioning({
    workspaceProjectId: "project_alpha1234",
    browserProfileId: "prof-a",
    suggestedTitle: "my-app · alpha123",
    contextPolicyVersion: 1,
    contextPolicySha256: "a".repeat(64),
  });
  assert.equal(lease2.acquired, false, "concurrent caller is fenced while provisioning");

  // Crash after create -> uncertain; subsequent provisioning refuses to duplicate
  const unc = store.markUncertain(lease1.binding.id, "crash after create", {
    expectedRevision: lease1.binding.revision,
    expectedProvisioningNonce: lease1.provisioningNonce,
  });
  assert.equal(unc?.status, "uncertain");
  const lease3 = store.beginProvisioning({
    workspaceProjectId: "project_alpha1234",
    browserProfileId: "prof-a",
    suggestedTitle: "my-app · alpha123",
    contextPolicyVersion: 1,
    contextPolicySha256: "a".repeat(64),
  });
  assert.equal(lease3.acquired, false, "uncertain binding blocks duplicate creation");

  // P0.4: reserveVerificationPending -> activateBinding
  const pending = store.reserveVerificationPending({
    expectedId: unc!.id,
    expectedRevision: unc!.revision,
    workspaceProjectId: "project_alpha1234",
    browserProfileId: "prof-a",
    webuiProjectKey: "g-p-proj0001",
    webuiProjectUrl: "https://chatgpt.com/g/g-p-proj0001/project",
    webuiProjectTitle: "Initial Title",
    contextPolicyVersion: 1,
    contextPolicySha256: "b".repeat(64),
    memoryMode: "project_only",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
  });
  assert.equal(pending.status, "verification_pending");

  const active = store.activateBinding({
    id: pending.id,
    expectedRevision: pending.revision,
    webuiProjectKey: "g-p-proj0001",
    webuiProjectUrl: "https://chatgpt.com/g/g-p-proj0001/project",
    webuiProjectTitle: "Initial Title",
    contextPolicyVersion: 1,
    contextPolicySha256: "b".repeat(64),
    memoryMode: "project_only",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
  });
  assert.equal(active.status, "active");

  // P1.7: Harmless title refresh does NOT bump material revision
  const titleRefreshed = store.touchVerified(active.id, {
    webuiProjectTitle: "Renamed Title",
    expectedRevision: active.revision,
  });
  assert.equal(titleRefreshed?.revision, active.revision, "title change alone does not advance material revision");
  assert.equal(titleRefreshed?.webuiProjectTitle, "Renamed Title");

  // Material auth revision change DOES bump revision
  const authRefreshed = store.touchVerified(active.id, {
    verifiedAuthRevision: 2,
    expectedRevision: active.revision,
  });
  assert.equal(authRefreshed?.revision, active.revision + 1, "auth revision change advances material revision");

  // P0.24: Detach refuses when referenced by an active route/turn
  db.db.insert(workspaceSessions).values({
    id: "ws-1",
    projectId: "project_alpha1234",
    root: mainRepo,
    status: "active",
    mode: "checkout",
    managed: "false",
    createdAt: now,
    lastUsedAt: now,
  }).run();
  db.db.insert(workSessions).values({
    id: "work-1",
    workspaceSessionId: "ws-1",
    submittedBy: "webui",
    status: "in_progress",
    createdAt: now,
    updatedAt: now,
  }).run();
  db.db.insert(reviewRoutes).values({
    id: "route-1",
    workSessionId: "work-1",
    ownerPrincipalId: "owner-1",
    ownerContextId: "ctx-1",
    mode: "isolated_review",
    deliveryTransport: "native_cdp",
    browserProfileId: "prof-a",
    webuiProjectBindingId: active.id,
    webuiProjectBindingRevision: authRefreshed!.revision,
    status: "active",
    routeEpoch: 1,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }).run();
  const refusedDetach = store.detach(active.id);
  assert.equal(refusedDetach.detached, false, "detach refuses while active route references binding");
  assert.match(refusedDetach.reason ?? "", /active review route/i);

  // Close route, add historical settled browser turn, then detach -> tombstoned (NOT deleted)
  db.sqlite.prepare("update review_routes set status = 'closed' where id = 'route-1'").run();
  db.db.insert(reviewThreads).values({
    id: "rthread-1",
    routeId: "route-1",
    routeEpoch: 1,
    workSessionId: "work-1",
    ownerPrincipalId: "owner-1",
    status: "closed",
    maxRounds: 3,
    revision: 1,
    createdAt: now,
  }).run();
  db.db.insert(reviewThreadMessages).values({
    id: "rmsg-1",
    threadId: "rthread-1",
    handoffId: "dec-1",
    workSessionId: "work-1",
    submissionId: "sub-1",
    reviewEpoch: 1,
    routeEpoch: 1,
    roundNumber: 1,
    kind: "supervisor_decision",
    payloadJson: "{}",
    payloadSha256: "c".repeat(64),
    status: "settled",
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }).run();
  db.db.insert(reviewBrowserTurns).values({
    id: "turn-hist-1",
    reviewMessageId: "rmsg-1",
    reviewThreadId: "rthread-1",
    routeEpoch: 1,
    profileId: "prof-a",
    webuiProjectBindingId: active.id,
    webuiProjectBindingRevision: authRefreshed!.revision,
    projectContextRevision: 1,
    projectContextSha256: "b".repeat(64),
    conversationPolicy: "fresh",
    attemptNumber: 1,
    state: "settled",
    promptSha256: "d".repeat(64),
    createdAt: now,
  }).run();

  const detached = store.detach(active.id);
  assert.equal(detached.detached, true);
  assert.equal(store.getById(active.id)?.status, "detached", "detached binding remains resolvable as tombstone for historical turns");
  assert.equal(store.getForWorkspaceProject({ workspaceProjectId: "project_alpha1234", browserProfileId: "prof-a" }), undefined,
    "detached binding is excluded from live lookup");

  // P0.25: Different remote project key gets a NEW binding ID and supersedes the old active one
  const rebound1 = store.createVerifiedBinding({
    workspaceProjectId: "project_alpha1234",
    browserProfileId: "prof-a",
    webuiProjectKey: "g-p-proj0002",
    webuiProjectUrl: "https://chatgpt.com/g/g-p-proj0002/project",
    contextPolicyVersion: 1,
    contextPolicySha256: "e".repeat(64),
    memoryMode: "project_only",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
  });
  assert.notEqual(rebound1.id, active.id, "new binding after detach gets a fresh binding ID");

  const rebound2 = store.createVerifiedBinding({
    workspaceProjectId: "project_alpha1234",
    browserProfileId: "prof-a",
    webuiProjectKey: "g-p-proj0003",
    webuiProjectUrl: "https://chatgpt.com/g/g-p-proj0003/project",
    contextPolicyVersion: 1,
    contextPolicySha256: "f".repeat(64),
    memoryMode: "project_only",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
  });
  assert.notEqual(rebound2.id, rebound1.id, "different remote project key mints a brand-new binding ID");
  assert.equal(store.getById(rebound1.id)?.status, "superseded", "old binding is tombstoned as superseded");
  assert.equal(store.getById(active.id)?.webuiProjectKey, "g-p-proj0001", "historical turn binding retains original remote project key");

  // P1 #4 & #5: Provider-scoped Project authorization (validateRouteProjectBinding consults
  // review_browser_provider_auth, NOT legacy global review_browser_profiles), route.webuiProvider
  // validation, and multi-provider getForWorkspaceSession ambiguity fail-closed behavior.
  const { validateRouteProjectBinding } = await import("./validation.js");
  const { createReviewRouteStore } = await import("../review-handoff/route-store.js");
  db.sqlite.prepare(`
    insert into review_browser_provider_auth (
      profile_id, provider, auth_state, auth_revision, account_identity_sha256, account_identity_assurance, created_at, updated_at
    ) values (
      'prof-a', 'gemini', 'authenticated', 4, ?, 'verified', ?, ?
    )
  `).run("9".repeat(64), now, now);
  const geminiBinding = store.createVerifiedBinding({
    workspaceProjectId: "project_alpha1234",
    browserProfileId: "prof-a",
    provider: "gemini",
    webuiProjectKey: "gem-proj-99",
    webuiProjectUrl: "https://gemini.google.com/gem/99",
    contextPolicyVersion: 1,
    contextPolicySha256: "7".repeat(64),
    memoryMode: "project_only",
    sharingStatus: "private",
    verifiedAuthRevision: 4,
    verifiedAccountIdentitySha256: "9".repeat(64),
    accountIdentityAssurance: "verified",
  });
  const validGemini = validateRouteProjectBinding({
    database: db,
    bindingId: geminiBinding.id,
    expectedBindingRevision: geminiBinding.revision,
    expectedBrowserProfileId: "prof-a",
  });
  assert.equal(validGemini.ok, true, `expected valid gemini binding, got: ${JSON.stringify(validGemini)}`);
  if (validGemini.ok) {
    assert.equal(validGemini.profileAuthRevision, 4, "must return provider-scoped authRevision (4), not legacy global profile authRevision (1)");
  }

  // Advancing Gemini provider authRevision in review_browser_provider_auth invalidates Gemini binding
  db.sqlite.prepare(`
    update review_browser_provider_auth set auth_revision = 5 where profile_id = 'prof-a' and provider = 'gemini'
  `).run();
  const staleGemini = validateRouteProjectBinding({
    database: db,
    bindingId: geminiBinding.id,
  });
  assert.equal(staleGemini.ok, false);
  if (!staleGemini.ok) {
    assert.equal(staleGemini.code, "webui_project_auth_revision_stale");
  }
  // Restore rev 4 for route test
  db.sqlite.prepare(`
    update review_browser_provider_auth set auth_revision = 4 where profile_id = 'prof-a' and provider = 'gemini'
  `).run();

  // getForWorkspaceSession fails closed (returns undefined) when both ChatGPT and Gemini bindings exist
  // and caller did not specify provider, but succeeds when provider is specified!
  db.db.insert(workspaceSessions).values({
    id: "ws-multi-provider",
    projectId: "project_alpha1234",
    root: mainRepo,
    mode: "checkout",
    status: "active",
    createdAt: now,
    lastUsedAt: now,
  }).run();
  assert.equal(
    store.getForWorkspaceSession("ws-multi-provider", "prof-a"),
    undefined,
    "getForWorkspaceSession without provider must fail closed when multiple provider bindings exist on the profile",
  );
  assert.equal(store.getForWorkspaceSession("ws-multi-provider", "prof-a", "gemini")?.id, geminiBinding.id);
  assert.equal(store.getForWorkspaceSession("ws-multi-provider", "prof-a", "chatgpt")?.id, rebound2.id);

  // reviewRoutes.configure rejects mismatched route.webuiProvider vs binding.provider
  const providerRegistry = new WebUiProviderRegistry();
  providerRegistry.register({
    provider: "chatgpt",
    capabilities: { supportsNativeReviewDelivery: true, supportsDeliveryScopedClientSettlement: true, supportsProjectPolicy: true, supportsPinnedConversationBinding: true },
  } as unknown as WebUiProviderDriver, { allowLegacyStubForTest: true });
  providerRegistry.register({
    provider: "gemini",
    capabilities: { supportsNativeReviewDelivery: true, supportsDeliveryScopedClientSettlement: false, supportsProjectPolicy: true, supportsPinnedConversationBinding: true },
  } as unknown as WebUiProviderDriver, { allowLegacyStubForTest: true });
  const routeStore = createReviewRouteStore(db, { providers: providerRegistry });
  db.db.insert(workSessions).values({
    id: "wsess-gemini-route",
    workspaceSessionId: "ws-multi-provider",
    submittedBy: "owner-1",
    title: "Gemini route test",
    status: "in_progress",
    completionPolicy: "webui_approval_required",
    createdAt: now,
    updatedAt: now,
  }).run();
  assert.throws(
    () => routeStore.configure({
      workSessionId: "wsess-gemini-route",
      ownerPrincipalId: "owner-1",
      ownerContextId: "ctx-1",
      enabled: true,
      mode: "persistent_project_thread",
      maxReviewRounds: 3,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-a",
      webuiProvider: "chatgpt",
      webuiProjectBindingId: geminiBinding.id,
      webuiProjectBindingRevision: geminiBinding.revision,
    }),
    /does not match Project binding provider "gemini"/,
  );
  const configuredGeminiRoute = routeStore.configure({
    workSessionId: "wsess-gemini-route",
    ownerPrincipalId: "owner-1",
    ownerContextId: "ctx-1",
    enabled: true,
    mode: "persistent_project_thread",
    maxReviewRounds: 3,
    deliveryTransport: "native_cdp",
    browserProfileId: "prof-a",
    webuiProjectBindingId: geminiBinding.id,
    webuiProjectBindingRevision: geminiBinding.revision,
  });
  assert.equal(configuredGeminiRoute.webuiProvider, "gemini");

  db.close();
  console.log("webui-projects/store.test.ts: all assertions passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
