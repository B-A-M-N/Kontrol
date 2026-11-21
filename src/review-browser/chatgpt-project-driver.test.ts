import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import {
  reviewBrowserProfiles,
  reviewRoutes,
  reviewThreads,
  webuiProjectBindings,
  workspaceProjects,
  workspaceSessions,
  workSessions,
} from "../db/schema.js";
import type { CdpClient } from "./cdp-client.js";
import { ChatGptProjectIdentityParserV1 } from "./chatgpt-identity.js";
import { createChatGptProjectDriver } from "./chatgpt-project-driver.js";
import { canonicalReviewerConversation, reviewerConversationFingerprint } from "./target-binding.js";
import { createReviewerBrowserController } from "./browser-controller.js";

// 1. P0.10: Unified ChatGPT identity parser (ordinary + Project conversations)
const ord = ChatGptProjectIdentityParserV1.parseConversation("https://chatgpt.com/c/conv_12345678");
assert.deepEqual(ord, {
  conversationKey: "conv_12345678",
  canonicalUrl: "https://chatgpt.com/c/conv_12345678",
});
const projConv = ChatGptProjectIdentityParserV1.parseConversation("https://chatgpt.com/g/g-p-alpha9999/c/conv_12345678");
assert.deepEqual(projConv, {
  conversationKey: "conv_12345678",
  projectKey: "g-p-alpha9999",
  canonicalUrl: "https://chatgpt.com/g/g-p-alpha9999/c/conv_12345678",
});
const canonicalProj = canonicalReviewerConversation("https://chatgpt.com/g/g-p-alpha9999/c/conv_12345678");
assert.equal(canonicalProj.projectKey, "g-p-alpha9999");
assert.notEqual(
  reviewerConversationFingerprint("conv_12345678", "g-p-alpha9999"),
  reviewerConversationFingerprint("conv_12345678", "g-p-beta8888"),
  "project-scoped conversation fingerprints distinguish different Projects",
);

// 2. Deterministic CDP fixture for ChatGptProjectDriver
let currentUrl = "https://chatgpt.com/g/g-p-alpha9999/project";
let currentInstructions = "Existing notes";
let domSurfacePresent = true;
let composerReady = true;

const fakeCdp = {
  async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (method === "Page.navigate") {
      currentUrl = String(params?.url ?? currentUrl);
      return {} as T;
    }
    if (method === "Runtime.evaluate") {
      const expr = String(params?.expression ?? "");
      if (expr.includes("project-share-status")) {
        return {
          result: {
            value: {
              url: currentUrl,
              title: "Alpha Project",
              loginWall: false,
              hasProjectSurface: domSurfacePresent,
              memoryMode: "project_only",
              sharingStatus: "private",
            },
          },
        } as T;
      }
      if (expr.includes("composerEmpty")) {
        return {
          result: {
            value: { url: currentUrl, composerReady, composerEmpty: true },
          },
        } as T;
      }
      if (expr.includes("project-instructions-save")) {
        const match = expr.match(/call\(editor, ("[\s\S]*?")\)/);
        if (match) currentInstructions = JSON.parse(match[1]!);
        return { result: { value: { ok: true } } } as T;
      }
      if (expr.includes("project-instructions-textarea")) {
        return { result: { value: currentInstructions } } as T;
      }
      if (expr.includes("create-project-button")) {
        currentUrl = "https://chatgpt.com/g/g-p-newproj123/project";
        return { result: { value: { ok: true, crossedCreateBoundary: true } } } as T;
      }
      if (expr.includes("loginWall") && expr.includes("create-project-button")) {
        return { result: { value: { ready: true, loginWall: false } } } as T;
      }
      // ChatGptPageDriver inspect / inspectFreshHome
      if (expr.includes("homeUrl")) {
        return { result: { value: { status: "ready", homeUrl: currentUrl } } } as T;
      }
      if (expr.includes("generation_active")) {
        const p = ChatGptProjectIdentityParserV1.parseConversation(currentUrl);
        return {
          result: {
            value: p
              ? { status: "ready", url: p.canonicalUrl, key: p.conversationKey, projectKey: p.projectKey }
              : { status: "login_required" },
          },
        } as T;
      }
      return { result: { value: undefined } } as T;
    }
    if (method === "Target.getTargets") {
      return {
        targetInfos: [
          { targetId: "tab-proj-good", type: "page", url: "https://chatgpt.com/g/g-p-alpha9999/c/conv_good1234", title: "Good Project Chat" },
          { targetId: "tab-proj-wrong", type: "page", url: "https://chatgpt.com/g/g-p-other7777/c/conv_wrong123", title: "Wrong Project Chat" },
        ],
      } as T;
    }
    if (method === "Target.attachToTarget") {
      return { sessionId: `cdp-${String(params?.targetId ?? "1")}` } as T;
    }
    if (method === "Target.createTarget") {
      currentUrl = String(params?.url ?? "https://chatgpt.com/");
      return { targetId: "tab-created-1" } as T;
    }
    return {} as T;
  },
  async close() {},
} as unknown as CdpClient;

const driver = createChatGptProjectDriver(fakeCdp, "cdp-1");
const inspected = await driver.inspectCurrentProject();
assert.equal(inspected.status, "verified_project");
assert.equal(inspected.projectKey, "g-p-alpha9999");
assert.equal(inspected.memoryMode, "project_only");
assert.equal(inspected.sharingStatus, "private");

domSurfacePresent = false;
const ambiguous = await driver.inspectCurrentProject();
assert.equal(ambiguous.status, "identity_ambiguous", "missing project DOM surface fails closed as identity_ambiguous");
domSurfacePresent = true;

const dummyBinding = {
  id: "wprojbind_1",
  workspaceProjectId: "project_1",
  browserProfileId: "prof-1",
  provider: "chatgpt" as const,
  webuiProjectKey: "g-p-alpha9999",
  webuiProjectUrl: "https://chatgpt.com/g/g-p-alpha9999/project",
  contextPolicyVersion: 1,
  contextPolicySha256: "a".repeat(64),
  memoryMode: "project_only" as const,
  contextIsolationAssurance: "verified" as const,
  sharingStatus: "private" as const,
  status: "active" as const,
  revision: 1,
  createdAt: "",
  updatedAt: "",
};

const comp = await driver.openProjectComposer(dummyBinding);
assert.equal(comp.status, "verified_project");
assert.equal(comp.composerReady, true);

// 3. BrowserController: P0.9 no global fallback, P0.21 operator-vs-automated pinned bind, P0.22 Project verification, P0.23 ensureProfileReady
const root = mkdtempSync(join(tmpdir(), "kontrol-proj-driver-test-"));
try {
  const db = openDatabase(join(root, "state"));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  const now = new Date().toISOString();

  db.db.insert(workspaceProjects).values({ id: "project_1", canonicalRoot: repoDir, createdAt: now, lastUsedAt: now }).run();
  db.db.insert(workspaceSessions).values({ id: "ws-1", projectId: "project_1", root: repoDir, status: "active", mode: "checkout", managed: "false", createdAt: now, lastUsedAt: now }).run();
  db.db.insert(workSessions).values({ id: "work-1", workspaceSessionId: "ws-1", submittedBy: "webui", status: "in_progress", createdAt: now, updatedAt: now }).run();
  db.db.insert(reviewBrowserProfiles).values({
    id: "prof-1",
    ownerPrincipalId: "human-operator",
    browserEngine: "chromium",
    mode: "headed",
    status: "ready", // Simulates unclean server restart: DB says ready, process map is empty!
    authState: "authenticated",
    authRevision: 1,
    generation: 3,
    createdAt: now,
    updatedAt: now,
  }).run();
  db.db.insert(webuiProjectBindings).values({
    id: "wprojbind_1",
    workspaceProjectId: "project_1",
    browserProfileId: "prof-1",
    provider: "chatgpt",
    webuiProjectKey: "g-p-alpha9999",
    webuiProjectUrl: "https://chatgpt.com/g/g-p-alpha9999/project",
    contextPolicyVersion: 1,
    contextPolicySha256: "a".repeat(64),
    memoryMode: "project_only",
    contextIsolationAssurance: "verified",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
    status: "active",
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }).run();
  db.db.insert(reviewRoutes).values({
    id: "route-1",
    workSessionId: "work-1",
    ownerPrincipalId: "human-operator",
    ownerContextId: "ctx-op",
    mode: "pinned_conversation",
    deliveryTransport: "native_cdp",
    browserProfileId: "prof-1",
    webuiProjectBindingId: "wprojbind_1",
    webuiProjectBindingRevision: 1,
    status: "active",
    routeEpoch: 1,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }).run();
  db.db.insert(reviewThreads).values({
    id: "thread-auto",
    routeId: "route-1",
    routeEpoch: 1,
    workSessionId: "work-1",
    ownerPrincipalId: "human-operator",
    reviewerPrincipalId: "webui-reviewer",
    reviewerContextId: "ctx-webui",
    browserProfileId: "prof-1",
    status: "active",
    maxRounds: 3,
    revision: 1,
    createdAt: now,
  }).run();

  let launchCount = 0;
  const controller = createReviewerBrowserController({
    database: db,
    stateDir: join(root, "state"),
    launchControlled: async () => {
      launchCount += 1;
      return {
        cdp: fakeCdp,
        close: async () => {},
        launchDiagnostics: { product: "Google Chrome", remoteDebuggingEnabled: true, stderr: "" },
      } as any;
    },
  });

  // P0.23: ensureProfileReady starts absent process and bumps generation from 3 -> 4
  const ensured = await controller.ensureProfileReady("prof-1");
  assert.equal(launchCount, 1);
  assert.equal(ensured.generation, 4, "ensureProfileReady starts absent process and returns authoritative generation");

  // P0.9: Incomplete projectBinding NEVER falls back to global ChatGPT
  await assert.rejects(() => controller.createFreshTurnTarget({
    profileId: "prof-1",
    attemptId: "att-1",
    projectBinding: {
      id: "wprojbind_1",
      webuiProjectKey: undefined,
      webuiProjectUrl: undefined,
      contextPolicyVersion: 1,
      contextPolicySha256: "a".repeat(64),
    },
  }), /webui_project_binding_incomplete/);

  // P0.22: Binding a pinned conversation from the WRONG Project is rejected
  await assert.rejects(() => controller.bindConversation({
    profileId: "prof-1",
    reviewThreadId: "thread-auto",
    targetId: "tab-proj-wrong",
    principalId: "human-operator",
  }), /project_conversation_mismatch|bound WebUI Project/i);

  // P0.21: Human profile owner CAN bind a pinned conversation on an automated `webui-reviewer` thread
  currentUrl = "https://chatgpt.com/g/g-p-alpha9999/c/conv_good1234";
  const bound = await controller.bindConversation({
    profileId: "prof-1",
    reviewThreadId: "thread-auto",
    targetId: "tab-proj-good",
    principalId: "human-operator",
  });
  assert.equal(bound.conversationKey, "conv_good1234");
  assert.equal(bound.projectKey, "g-p-alpha9999");
  const updatedThread = db.sqlite.prepare("select reviewer_principal_id from review_threads where id = 'thread-auto'").get() as { reviewer_principal_id: string };
  assert.equal(updatedThread.reviewer_principal_id, "webui-reviewer", "bindConversation preserves automated settlement principal");

  await controller.close();
  db.close();
  console.log("review-browser/chatgpt-project-driver.test.ts: all assertions passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
