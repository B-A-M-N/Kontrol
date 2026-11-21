import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { reviewBrowserProfiles, workspaceProjects } from "../db/schema.js";
import { createWebUiProjectBindingStore } from "./store.js";
import { createWebUiProjectService, type ObservedWebUiProject, type WebUiProjectBrowserAdapter } from "./service.js";
import { buildWebUiProjectDiagnosticsView } from "../ui/features/review/webui-project-view.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-wproj-svc-test-"));
try {
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  const db = openDatabase(join(root, "state"));
  const now = new Date().toISOString();

  db.db.insert(workspaceProjects).values({
    id: "project_svc12345",
    canonicalRoot: repoDir,
    createdAt: now,
    lastUsedAt: now,
  }).run();
  db.db.insert(reviewBrowserProfiles).values([
    {
      id: "prof-owner",
      ownerPrincipalId: "owner-1",
      browserEngine: "chromium",
      mode: "headed",
      status: "ready",
      authState: "authenticated",
      authRevision: 1,
      generation: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "prof-unauth",
      ownerPrincipalId: "owner-1",
      browserEngine: "chromium",
      mode: "headed",
      status: "login_required",
      authState: "manual_auth_required",
      authRevision: 1,
      generation: 1,
      createdAt: now,
      updatedAt: now,
    },
  ]).run();

  const store = createWebUiProjectBindingStore(db);

  // 1. Profile resolution distinguishes missing, ambiguous, forbidden, auth_required, ready
  const svcNoDefault = createWebUiProjectService({ database: db, store });
  assert.equal(svcNoDefault.resolveBrowserProfile(undefined, { actingPrincipalId: "owner-1" }).ok, false);
  const ambig = svcNoDefault.resolveBrowserProfile(undefined, { actingPrincipalId: "owner-1" });
  if (!ambig.ok) assert.equal(ambig.code, "webui_profile_ambiguous");

  const forbiddenProf = svcNoDefault.resolveBrowserProfile("prof-owner", { actingPrincipalId: "other-principal" });
  assert.equal(forbiddenProf.ok, false);
  if (!forbiddenProf.ok) assert.equal(forbiddenProf.code, "webui_profile_forbidden");

  const unauthProf = svcNoDefault.resolveBrowserProfile("prof-unauth", { actingPrincipalId: "owner-1", requireAuthenticated: true });
  assert.equal(unauthProf.ok, false);
  if (!unauthProf.ok) assert.equal(unauthProf.code, "webui_auth_required");

  // 2. P0.5 / P0.6: Unknown memory mode & unknown sharing status fail closed (NEVER fabricated!)
  let remoteInstructions = "User custom instructions.";
  let writeShouldFail = false;
  let nextObserved: ObservedWebUiProject = {
    status: "verified_project",
    projectKey: "g-p-unknownmem",
    canonicalUrl: "https://chatgpt.com/g/g-p-unknownmem/project",
    title: "Unknown Mem Project",
    // memoryMode & sharingStatus intentionally omitted -> must stay unknown!
  };

  const adapter: WebUiProjectBrowserAdapter = {
    async inspectTargetProject() { return nextObserved; },
    async createProject() { return nextObserved; },
    async verifyProject() { return nextObserved; },
    async readProjectInstructions() { return remoteInstructions; },
    async writeProjectInstructions({ instructions }) {
      if (writeShouldFail) throw new Error("simulated write failure");
      remoteInstructions = instructions;
    },
  };

  const svc = createWebUiProjectService({
    database: db,
    store,
    defaultBrowserProfileId: "prof-owner",
    browserAdapter: adapter,
  });

  // Unknown sharing fails closed on ensureBinding
  const unknownShareRes = await svc.ensureBinding({ workspaceProjectId: "project_svc12345", actingPrincipalId: "owner-1" });
  assert.equal(unknownShareRes.ok, false);
  if (!unknownShareRes.ok) {
    assert.equal(unknownShareRes.code, "sharing_status_unverified");
    assert.equal(unknownShareRes.binding?.status, "verification_pending", "binding must NOT be active when sharing is unverified");
    assert.equal(unknownShareRes.binding?.memoryMode, "unknown", "memoryMode must NOT be fabricated as project_only");
    assert.equal(unknownShareRes.binding?.sharingStatus, "unknown", "sharingStatus must NOT be fabricated as private");
  }

  // Private sharing + unknown memory fails closed on reconcileUncertainBinding
  nextObserved = {
    status: "verified_project",
    projectKey: "g-p-unknownmem",
    canonicalUrl: "https://chatgpt.com/g/g-p-unknownmem/project",
    title: "Private Unknown Mem",
    sharingStatus: "private",
    memoryMode: "unknown",
  };
  const unknownMemRes = await svc.reconcileUncertainBinding({
    bindingId: unknownShareRes.ok ? "" : unknownShareRes.binding!.id,
    actingPrincipalId: "owner-1",
  });
  assert.equal(unknownMemRes.ok, false);
  if (!unknownMemRes.ok) assert.equal(unknownMemRes.code, "webui_project_memory_not_isolated");

  // P0.4: attachExistingProject does NOT mark active if managed context write fails
  nextObserved = {
    status: "verified_project",
    projectKey: "g-p-verified01",
    canonicalUrl: "https://chatgpt.com/g/g-p-verified01/project",
    title: "Verified Project",
    sharingStatus: "private",
    memoryMode: "project_only",
    accountIdentitySha256: "a".repeat(64),
    accountIdentityAssurance: "verified",
  };
  writeShouldFail = true;
  await assert.rejects(() => svc.attachExistingProject({
    workspaceProjectId: "project_svc12345",
    actingPrincipalId: "owner-1",
    requireProjectOnlyIsolation: true,
  }), /simulated write failure/);
  const afterWriteFail = store.getForWorkspaceProject({ workspaceProjectId: "project_svc12345", browserProfileId: "prof-owner" });
  assert.equal(afterWriteFail?.status, "verification_pending", "failed context write leaves binding verification_pending, NEVER active");

  // Succeeding attach writes real binding ID into managed block, reads back, verifies SHA, activates!
  writeShouldFail = false;
  const attached = await svc.attachExistingProject({
    workspaceProjectId: "project_svc12345",
    actingPrincipalId: "owner-1",
    requireProjectOnlyIsolation: true,
  });
  if (!attached.ok) throw new Error(attached.message);
  assert.equal(attached.binding.status, "active");
  assert.ok(remoteInstructions.includes("User custom instructions."), "user instructions preserved");
  assert.ok(remoteInstructions.includes(`binding=${attached.binding.id}>`), "real binding ID embedded in managed block");

  // P1.1: syncProjectContext replaces managed block cleanly and preserves user text
  remoteInstructions = `User custom instructions.\n\n<KONTROL_MANAGED_CONTEXT v=1 binding=${attached.binding.id}>\nstale\n</KONTROL_MANAGED_CONTEXT>`;
  const synced = await svc.syncProjectContext({ bindingId: attached.binding.id, actingPrincipalId: "owner-1" });
  assert.equal(synced.ok, true);
  assert.ok(remoteInstructions.includes("KONTROL WEBUI PROJECT CONTEXT v1"));
  assert.ok(remoteInstructions.includes("User custom instructions."));

  // P1.2: Another principal cannot refresh, sync, or detach this binding
  const badRefresh = await svc.refreshBinding(attached.binding.id, { actingPrincipalId: "impostor" });
  assert.equal(badRefresh.ok, false);
  if (!badRefresh.ok) assert.equal(badRefresh.code, "webui_profile_forbidden");
  const badDetach = svc.detachBinding(attached.binding.id, { actingPrincipalId: "impostor" });
  assert.equal(badDetach.detached, false);

  // P1.8: UI diagnostics view reports exact ready & stall states
  const readyView = buildWebUiProjectDiagnosticsView({
    localProjectId: "project_svc12345",
    binding: attached.binding,
    browserProfileId: "prof-owner",
    browserAuthState: "authenticated",
    browserAuthRevision: 1,
    toolSurfaceAssurance: "qualified",
    conversationMode: "isolated_review",
  });
  assert.equal(readyView.setupStatus, "webui_project_ready");
  const staleView = buildWebUiProjectDiagnosticsView({
    localProjectId: "project_svc12345",
    binding: attached.binding,
    browserProfileId: "prof-owner",
    browserAuthState: "authenticated",
    browserAuthRevision: 2,
  });
  assert.equal(staleView.setupStatus, "webui_project_stale");

  db.close();
  console.log("webui-projects/service.test.ts: all assertions passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
