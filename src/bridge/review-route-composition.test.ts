/**
 * Composition & workflow integration regressions:
 *  1. `review.transport: "mcp_app"` real closed-loop dispatch:
 *     submit_to_coding_agent({ review: { transport: "mcp_app" } }) -> route &
 *     interactive thread exist BEFORE worker execution -> submit_for_review
 *     creates handoff -> reviewer context claims handoff -> changes_requested
 *     creates 1 continuation & redispatches same work session -> resubmission -> approve.
 *  2. Canonical workspace -> WebUI Project resolver (`resolveReviewContextForWorkspace`):
 *     - 1 active verified private isolated binding -> ordinary delegation attaches
 *       `native_cdp` + `persistent_project_thread` automatically (no hand-written IDs)
 *     - 0 bindings -> never auto-manufactures a project; ordinary delegation attaches
 *       interactive `mcp_app`, explicit `native_cdp` fails closed before session creation
 *     - >1 plausible bindings -> fails closed with `webui_project_binding_ambiguous`
 *       before creating a work session or dispatching a worker (never picks "latest")
 *  3. Mandatory review route invariant:
 *     kontrol_enforced + webui_approval_required fails closed before work-session
 *     creation when review routing cannot be prepared.
 *  4. Immutable identity chain enforcement in ReviewerJobStore.claim().
 */
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { loadConfig } from "../config.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { createWorkspaceStore } from "../workspace-store.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createWebUiProjectBindingStore } from "../webui-projects/store.js";
import { createWebUiProjectService, type WebUiProjectBrowserAdapter } from "../webui-projects/service.js";
import { createWebUiReviewBootstrap } from "../webui-projects/bootstrap.js";
import { resolveReviewContextForWorkspace } from "../webui-projects/resolver.js";
import {
  buildServerAdvertisedCatalog,
  evaluateToolCatalogAcknowledgement,
  WORKFLOW_PROFILE_REQUIRED_ACTIONS,
} from "../mcp/tool-catalog-handshake.js";
import { registerBridgeTools, runContinuationTick, type BridgeConfig } from "../acp-bridge.js";
import { dispatchToRegisteredAgent } from "./dispatch-service.js";
import { reviewBrowserProfiles, reviewBrowserProviderAuth } from "../db/schema.js";

function fakeServer() {
  const handlers = new Map<string, (args: any) => Promise<any>>();
  return {
    handlers,
    registerTool(name: string, _def: any, handler: (args: any) => Promise<any>) {
      handlers.set(name, handler);
    },
  };
}

const root = mkdtempSync(join(tmpdir(), "kontrol-route-composition-"));
const stateDir = join(root, "state");
const repoMcpApp = join(root, "repo-mcp-app");
const repoBound = join(root, "repo-bound");
const repoAmbig = join(root, "repo-ambig");
const repoUnbound = join(root, "repo-unbound");
for (const dir of [repoMcpApp, repoBound, repoAmbig, repoUnbound]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.txt"), "initial\n");
}

const db = openDatabase(stateDir);
const receivedRuns: Array<Record<string, unknown>> = [];
const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/runs") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> : {};
    receivedRuns.push(body);
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({
      run_id: `remote-run-${receivedRuns.length}`,
      accepted: true,
      status: "running",
      output: [],
      ...(typeof body.dispatch_idempotency_key === "string" ? { dispatch_idempotency_key: body.dispatch_idempotency_key } : {}),
    }));
    return;
  }
  if (req.method === "GET" && req.url?.startsWith("/runs/by-dispatch-id/")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found" } }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const agentUrl = `http://127.0.0.1:${addr.port}`;

  const serverConfig = loadConfig({
    KONTROL_CONFIG_DIR: join(root, "config"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_ACP_ENABLED: "true",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_WIDGETS: "changes",
    KONTROL_TUNNEL_REVIEWER_SECRET: "r".repeat(48),
    KONTROL_WEBUI_REVIEWER_SECRET: "w".repeat(48),
    KONTROL_WEBUI_BROWSER_PROFILE_ID: "prof-chatgpt",
  });

  const workspaceStore = createWorkspaceStore(db);
  const workspaces = new WorkspaceRegistry(serverConfig, workspaceStore);
  const wsMcpApp = (await workspaces.openWorkspace(repoMcpApp, "checkout")).workspace.id;
  const wsBound = (await workspaces.openWorkspace(repoBound, "checkout")).workspace.id;
  const wsAmbig = (await workspaces.openWorkspace(repoAmbig, "checkout")).workspace.id;
  const wsUnbound = (await workspaces.openWorkspace(repoUnbound, "checkout")).workspace.id;

  const workSessions = createWorkSessionManager(db);
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(root, "snapshots") });
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewThreads = createReviewThreadStore(db);
  const reviewerJobs = createReviewerJobStore(db);
  const reviewWorkflow = createReviewWorkflowService({
    workspaces,
    workSessions,
    reviewCheckpoints,
    eventStore,
    continuationManager,
    agentRegistry,
    reviewRoutes,
    db,
  });

  agentRegistry.register({ name: "codex", url: agentUrl, role: "agent", ttlSeconds: 600 });

  // Seed browser profiles & verified WebUI project bindings
  const nowIso = new Date().toISOString();
  for (const profileId of ["prof-chatgpt", "prof-gemini"]) {
    db.db.insert(reviewBrowserProfiles).values({
      id: profileId,
      ownerPrincipalId: "owner-1",
      browserEngine: "chromium",
      mode: "headed",
      status: "ready",
      authState: "authenticated",
      authRevision: 1,
      generation: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();
  }
  db.db.insert(reviewBrowserProviderAuth).values([
    {
      profileId: "prof-chatgpt",
      provider: "chatgpt",
      authState: "authenticated",
      authRevision: 1,
      accountIdentitySha256: "a".repeat(64),
      accountIdentityAssurance: "verified",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      profileId: "prof-gemini",
      provider: "gemini",
      authState: "authenticated",
      authRevision: 1,
      accountIdentitySha256: "b".repeat(64),
      accountIdentityAssurance: "verified",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ]).run();

  const projectStore = createWebUiProjectBindingStore(db);
  let createProjectCalls = 0;
  const fakeAdapter: WebUiProjectBrowserAdapter = {
    async inspectTargetProject() { return { status: "not_project" }; },
    async createProject() {
      createProjectCalls += 1;
      throw new Error("auto-create must not run unless explicitly enabled");
    },
    async verifyProject() { return { status: "not_project" }; },
    async readProjectInstructions() { return ""; },
    async writeProjectInstructions() {},
  };
  const webuiProjectService = createWebUiProjectService({
    database: db,
    store: projectStore,
    defaultBrowserProfileId: "prof-chatgpt",
    browserAdapter: fakeAdapter,
  });
  const webuiReviewBootstrap = createWebUiReviewBootstrap({
    database: db,
    webuiProjectService,
    reviewRoutes,
    reviewThreads,
    allowAutoCreateProject: false,
  });

  const getProjectId = (wsId: string): string =>
    (db.sqlite.prepare("select project_id from workspace_sessions where id = ?").get(wsId) as { project_id: string }).project_id;

  const boundBinding = projectStore.createVerifiedBinding({
    workspaceProjectId: getProjectId(wsBound),
    browserProfileId: "prof-chatgpt",
    provider: "chatgpt",
    webuiProjectKey: "g-p-bound01",
    webuiProjectUrl: "https://chatgpt.com/g/g-p-bound01/project",
    webuiProjectTitle: "Bound Repo",
    contextPolicyVersion: 1,
    contextPolicySha256: "c".repeat(64),
    memoryMode: "project_only",
    contextIsolationAssurance: "verified",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
    verifiedAccountIdentitySha256: "a".repeat(64),
    accountIdentityAssurance: "verified",
  });

  // Seed two competing bindings on repoAmbig to test fail-closed ambiguity.
  projectStore.createVerifiedBinding({
    workspaceProjectId: getProjectId(wsAmbig),
    browserProfileId: "prof-chatgpt",
    provider: "chatgpt",
    webuiProjectKey: "g-p-ambig-cg",
    webuiProjectUrl: "https://chatgpt.com/g/g-p-ambig-cg/project",
    contextPolicyVersion: 1,
    contextPolicySha256: "d".repeat(64),
    memoryMode: "project_only",
    contextIsolationAssurance: "verified",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
    verifiedAccountIdentitySha256: "a".repeat(64),
    accountIdentityAssurance: "verified",
  });
  projectStore.createVerifiedBinding({
    workspaceProjectId: getProjectId(wsAmbig),
    browserProfileId: "prof-gemini",
    provider: "gemini",
    webuiProjectKey: "gem-ambig-1",
    webuiProjectUrl: "https://gemini.google.com/gem/ambig-1",
    contextPolicyVersion: 1,
    contextPolicySha256: "e".repeat(64),
    memoryMode: "project_only",
    contextIsolationAssurance: "verified",
    sharingStatus: "private",
    verifiedAuthRevision: 1,
    verifiedAccountIdentitySha256: "b".repeat(64),
    accountIdentityAssurance: "verified",
  });

  const resumedContinuations: Array<{ continuationId: string; sessionId: string }> = [];
  const baseConfig: BridgeConfig = {
    db,
    workspaces,
    workSessions,
    reviewCheckpoints,
    agentRegistry,
    eventStore,
    continuationManager,
    reviewWorkflow,
    reviewRoutes,
    reviewThreads,
    webuiProjectService,
    webuiReviewBootstrap,
    knownAgents: [],
    adapterSecret: "test-secret",
    serverConfig: { ...serverConfig, deploymentProfile: "webui_supervised" },
    principalId: "owner-1",
    connectionContext: {
      authenticatedPrincipalId: "owner-1",
      trustedOwnerContextId: "v2:context:owner-1-interactive",
    },
    resumeAgent: async (continuation, sessionId) => {
      resumedContinuations.push({ continuationId: continuation.id, sessionId });
    },
  };

  const reviewerServer = fakeServer();
  registerBridgeTools(reviewerServer as any, { ...baseConfig, principalRole: "reviewer" });
  const callReviewer = (name: string, args: any) => reviewerServer.handlers.get(name)!(args);
  const callWorker = (name: string, args: any) => {
    const boundSessionId = typeof args?.sessionId === "string" ? args.sessionId : undefined;
    const lease = boundSessionId ? workSessions.getWorkspaceLeaseForSession(boundSessionId) : undefined;
    const session = boundSessionId ? workSessions.get(boundSessionId) : undefined;
    const correlatedRun = boundSessionId ? agentRegistry.getRunByWorkSessionId(boundSessionId) : undefined;
    const latestAttempt = correlatedRun ? agentRegistry.getLatestDispatchAttemptForRun?.(correlatedRun.runId) : undefined;
    const boundWorkerServer = fakeServer();
    registerBridgeTools(boundWorkerServer as any, {
      ...baseConfig,
      principalRole: "worker",
      connectionWorkSessionId: boundSessionId,
      connectionWorkspaceLeaseNonce: lease?.leaseNonce,
      connectionContext: {
        authenticatedRole: "worker",
        authSource: "worker_token",
        effectiveMcpProfile: "worker",
        authenticatedPrincipalId: boundSessionId ? `worker-work-session:${boundSessionId}` : "worker-unbound",
        workSessionId: boundSessionId,
        workspaceSessionId: session?.workspaceSessionId,
        workspaceLeaseNonce: lease?.leaseNonce,
        runId: correlatedRun?.runId,
        ...(correlatedRun && latestAttempt?.agentId ? {
          workerAttemptBinding: {
            runId: correlatedRun.runId,
            attemptNumber: latestAttempt.attemptNumber,
            agentId: latestAttempt.agentId,
            ...(latestAttempt.dispatchIdempotencyKey ? { dispatchIdempotencyKey: latestAttempt.dispatchIdempotencyKey } : {}),
            ...(latestAttempt.executionIdentitySha256 ? { executionIdentitySha256: latestAttempt.executionIdentitySha256 } : {}),
          },
        } : {}),
      },
    });
    return boundWorkerServer.handlers.get(name)!(args);
  };

  // ── Test 1: real review.transport: "mcp_app" closed-loop workflow ──
  {
    const dispatchRes = await callReviewer("submit_to_coding_agent", {
      task: "Edit app.txt for mcp_app closed-loop test",
      workspaceId: wsMcpApp,
      review: { transport: "mcp_app", maxRounds: 3 },
    });
    assert.ok(!dispatchRes.isError, `mcp_app dispatch failed: ${JSON.stringify(dispatchRes)}`);
    assert.equal(dispatchRes.structuredContent.status, "accepted", `expected accepted dispatch, got ${JSON.stringify(dispatchRes)}`);
    const wsSessionId = dispatchRes.structuredContent.workSessionId as string;
    assert.equal(dispatchRes.structuredContent.reviewDeliveryTransport, "mcp_app", JSON.stringify(dispatchRes));
    assert.ok(dispatchRes.structuredContent.reviewRouteId, "mcp_app route must be created before worker execution");
    assert.ok(dispatchRes.structuredContent.reviewThreadId, "mcp_app interactive thread must be bound before worker execution");

    const route = reviewRoutes.getRouteBySession(wsSessionId)!;
    assert.equal(route.deliveryTransport, "mcp_app");
    assert.equal(route.status, "active");
    const thread = reviewThreads.getForRoute(route.id, route.routeEpoch)!;
    assert.equal(thread.status, "active");
    assert.equal(thread.hostKind, "mcp_app");
    assert.equal(thread.reviewerPrincipalId, "owner-1");

    // Round 1: worker mutates & submits for review -> handoff created automatically
    writeFileSync(join(repoMcpApp, "app.txt"), "round-1\n");
    const sub1 = await callWorker("submit_for_review", {
      sessionId: wsSessionId,
      summary: "Round 1 implementation",
    });
    assert.ok(!sub1.isError, `round 1 submit_for_review failed: ${JSON.stringify(sub1)}`);
    const latestSub1 = workSessions.get(wsSessionId)!.latestSubmission!;
    const handoff1 = reviewRoutes.getHandoffBySubmission(wsSessionId, latestSub1.id, latestSub1.reviewEpoch)!;
    assert.ok(handoff1, "first submit_for_review must create durable review handoff on mcp_app route");

    // Reviewer context claims handoff & requests changes -> 1 durable continuation + redispatch of same session
    const claim1 = await callReviewer("claim_review_handoff", {
      handoffId: handoff1.id,
      expectedRevision: handoff1.revision,
    });
    assert.ok(!claim1.isError, `claim_review_handoff failed: ${JSON.stringify(claim1)}`);

    const fb1 = await callReviewer("provide_review_feedback", {
      sessionId: wsSessionId,
      submissionId: latestSub1.id,
      reviewEpoch: latestSub1.reviewEpoch,
      diffSha256: latestSub1.diffSha256,
      verdict: "changes_requested",
      comments: "Please update to round-2",
    });
    assert.ok(!fb1.isError, `changes_requested failed: ${JSON.stringify(fb1)}`);

    const pendingConts = db.sqlite.prepare("select id from continuations where session_id = ?").all(wsSessionId);
    assert.equal(pendingConts.length, 1, "changes_requested must create exactly one continuation");
    await runContinuationTick({ ...baseConfig, principalRole: "reviewer" });
    assert.equal(resumedContinuations.length, 1, "continuation must redispatch the same work session");
    assert.equal(resumedContinuations[0]!.sessionId, wsSessionId);

    // Round 2: worker resubmits -> reviewer claims & approves
    writeFileSync(join(repoMcpApp, "app.txt"), "round-2\n");
    const sub2 = await callWorker("submit_for_review", {
      sessionId: wsSessionId,
      message: [
        "## Conclusion",
        "Updated app.txt to round-2 as requested by the reviewer.",
        "## Scope",
        "- app.txt",
        "## Changes",
        "- `app.txt`: Updated file content from round-1 to round-2 — Satisfy reviewer requested change.",
        "## Verification",
        "- Manual file inspection: not_run",
        "## Remaining Issues",
        "- None",
        "## Limitations",
        "- None",
        "## Recommended Next Steps",
        "- Approve round-2 submission.",
      ].join("\n"),
    });
    assert.ok(!sub2.isError, `round 2 submit_for_review failed: ${JSON.stringify(sub2)}`);
    const latestSub2 = workSessions.get(wsSessionId)!.latestSubmission!;
    const handoff2 = reviewRoutes.getHandoffBySubmission(wsSessionId, latestSub2.id, latestSub2.reviewEpoch)!;
    assert.ok(handoff2, "round 2 handoff must be created on the same mcp_app route");

    const claim2 = await callReviewer("claim_review_handoff", {
      handoffId: handoff2.id,
      expectedRevision: handoff2.revision,
    });
    assert.ok(!claim2.isError, `round 2 claim_review_handoff failed: ${JSON.stringify(claim2)}`);

    const fb2 = await callReviewer("provide_review_feedback", {
      sessionId: wsSessionId,
      submissionId: latestSub2.id,
      reviewEpoch: latestSub2.reviewEpoch,
      diffSha256: latestSub2.diffSha256,
      verdict: "approve",
      comments: "Looks great",
    });
    assert.ok(!fb2.isError, `approve failed: ${JSON.stringify(fb2)}`);
    assert.equal(workSessions.get(wsSessionId)!.status, "approved");
  }

  // ── Test 2: Canonical prefer-existing-binding automatic WebUI project resolution ──
  {
    const runsBefore = receivedRuns.length;
    // Ordinary delegation with NO review parameter and NO hand-written binding ID:
    const res = await callReviewer("submit_to_coding_agent", {
      task: "Implement feature in associated project repo",
      workspaceId: wsBound,
    });
    assert.ok(!res.isError, `associated-project delegation failed: ${JSON.stringify(res)}`);
    assert.equal(res.structuredContent.reviewDeliveryTransport, "native_cdp");
    assert.equal(res.structuredContent.webuiProvider, "chatgpt");
    assert.equal(res.structuredContent.webuiProjectBindingId, boundBinding.id);
    assert.equal(res.structuredContent.webuiProjectBindingRevision, boundBinding.revision);
    assert.equal(receivedRuns.length, runsBefore + 1);
    const route = reviewRoutes.getRouteBySession(res.structuredContent.workSessionId)!;
    assert.equal(route.mode, "persistent_project_thread", "bound project defaults to persistent_project_thread");
    assert.equal(route.webuiProjectBindingId, boundBinding.id);
    assert.equal(createProjectCalls, 0, "existing binding must never trigger project creation");

    const countSessions = () => (db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;

    // 0 bindings -> never auto-manufactures a project:
    //   - explicit native_cdp + persistent_project_thread fails closed BEFORE creating work session or dispatching worker
    //   - explicit native_cdp (isolated_review or omitted mode) SUCCEEDS for BOTH ChatGPT and Gemini without a Project binding
    //   - ordinary delegation attaches mcp_app
    const sessionsBeforeUnbound = countSessions();
    const runsBeforeUnbound = receivedRuns.length;
    const explicitPersistentFail = await callReviewer("submit_to_coding_agent", {
      task: "Should fail without binding for persistent_project_thread",
      workspaceId: wsUnbound,
      review: { transport: "native_cdp", conversationMode: "persistent_project_thread" },
    });
    assert.ok(explicitPersistentFail.isError, "explicit native_cdp persistent_project_thread on unbound workspace must fail closed");
    assert.match(String(explicitPersistentFail.content[0]?.text ?? ""), /webui_project_unbound/i);
    assert.equal(countSessions(), sessionsBeforeUnbound, "must fail BEFORE creating work session");
    assert.equal(receivedRuns.length, runsBeforeUnbound, "must fail BEFORE dispatching worker");
    assert.equal(createProjectCalls, 0, "must never auto-manufacture WebUI project");

    // Sign the configured default browser profile into Gemini as well (just like
    // a single owned Chrome profile signed into both ChatGPT and Gemini).
    db.db.insert(reviewBrowserProviderAuth).values({
      profileId: "prof-chatgpt",
      provider: "gemini",
      authState: "authenticated",
      authRevision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();

    for (const provider of ["chatgpt", "gemini"] as const) {
      // K-005: Unbound native_cdp on a persistent-thread-capable provider defaults
      // to persistent_session_thread so multi-round reviews stay in one thread.
      const unboundPersistent = await callReviewer("submit_to_coding_agent", {
        task: `Unbound persistent native_cdp review via ${provider}`,
        workspaceId: wsUnbound,
        review: { transport: "native_cdp", provider },
      });
      assert.ok(!unboundPersistent.isError, `unbound native_cdp persistent_session_thread (${provider}) failed: ${JSON.stringify(unboundPersistent)}`);
      assert.equal(unboundPersistent.structuredContent.reviewDeliveryTransport, "native_cdp");
      assert.equal(unboundPersistent.structuredContent.webuiProvider, provider);
      assert.equal(unboundPersistent.structuredContent.webuiProjectBindingId, undefined);
      const persistentRoute = reviewRoutes.getRouteBySession(unboundPersistent.structuredContent.workSessionId)!;
      assert.equal(persistentRoute.mode, "persistent_session_thread");
      assert.equal(persistentRoute.webuiProvider, provider);
      assert.equal(persistentRoute.webuiProjectBindingId, undefined);
      const persistentThread = reviewThreads.getForRoute(persistentRoute.id, persistentRoute.routeEpoch);
      assert.ok(persistentThread && persistentThread.status === "active", `unbound native_cdp (${provider}) must materialize an active automated thread`);
      assert.equal(createProjectCalls, 0, "unbound persistent_session_thread must never auto-create a WebUI project");
      workSessions.releaseWorkspaceLeasesForSession(unboundPersistent.structuredContent.workSessionId);

      // Explicit isolated_review remains honored when caller requests it.
      const unboundIsolated = await callReviewer("submit_to_coding_agent", {
        task: `Unbound explicit isolated native_cdp review via ${provider}`,
        workspaceId: wsUnbound,
        review: { transport: "native_cdp", provider, conversationMode: "isolated_review" },
      });
      assert.ok(!unboundIsolated.isError, `unbound native_cdp isolated_review (${provider}) failed: ${JSON.stringify(unboundIsolated)}`);
      const isoRoute = reviewRoutes.getRouteBySession(unboundIsolated.structuredContent.workSessionId)!;
      assert.equal(isoRoute.mode, "isolated_review");
      workSessions.releaseWorkspaceLeasesForSession(unboundIsolated.structuredContent.workSessionId);
    }

    const ordinaryUnbound = await callReviewer("submit_to_coding_agent", {
      task: "Ordinary delegation on unbound workspace",
      workspaceId: wsUnbound,
    });
    assert.ok(!ordinaryUnbound.isError, `ordinary unbound delegation failed: ${JSON.stringify(ordinaryUnbound)}`);
    assert.equal(ordinaryUnbound.structuredContent.reviewDeliveryTransport, "mcp_app");
    assert.equal(createProjectCalls, 0, "ordinary unbound delegation must not auto-create WebUI project");

    // >1 plausible bindings -> fails closed with webui_project_binding_ambiguous BEFORE session/worker creation
    const sessionsBeforeAmbig = countSessions();
    const runsBeforeAmbig = receivedRuns.length;
    const ambigResolved = resolveReviewContextForWorkspace({ database: db, workspaceSessionId: wsAmbig });
    assert.equal(ambigResolved.ok, false);
    if (!ambigResolved.ok) {
      assert.equal(ambigResolved.code, "webui_project_binding_ambiguous");
      assert.equal(ambigResolved.candidateBindingIds?.length, 2);
    }
    const ambigDispatch = await callReviewer("submit_to_coding_agent", {
      task: "Should fail closed on ambiguous bindings",
      workspaceId: wsAmbig,
    });
    assert.ok(ambigDispatch.isError, "ambiguous WebUI project bindings must fail closed");
    assert.match(String(ambigDispatch.content[0]?.text ?? ""), /webui_project_binding_ambiguous/i);
    assert.equal(countSessions(), sessionsBeforeAmbig, "ambiguity must reject BEFORE creating work session");
    assert.equal(receivedRuns.length, runsBeforeAmbig, "ambiguity must reject BEFORE dispatching worker");
  }

  // ── Test 3: Mandatory review route invariant (reviewRouteRequired) ──
  {
    const sessionsBefore = (db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;
    const runsBefore = receivedRuns.length;
    const noRoutesConfig: BridgeConfig = {
      ...baseConfig,
      principalRole: "reviewer",
      reviewRoutes: undefined,
      reviewThreads: undefined,
    };
    const res = await dispatchToRegisteredAgent(noRoutesConfig, {
      task: "Enforced reviewed work without review routing",
      workspaceSessionId: wsUnbound,
      completionPolicy: "webui_approval_required",
      workflowMode: "kontrol_enforced",
    });
    assert.equal(res.status, "failed");
    assert.match(res.error ?? "", /review routing/i);
    assert.equal((db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c, sessionsBefore, "reviewRouteRequired failure must not create work session");
    assert.equal(receivedRuns.length, runsBefore, "reviewRouteRequired failure must not dispatch worker");
  }

  // ── Test 4: Immutable identity chain drift rejection in ReviewerJobStore.claim() ──
  {
    const ws = workSessions.create({
      workspaceSessionId: wsBound,
      submittedBy: "owner-1",
      title: "Identity chain test",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });
    const route = reviewRoutes.configure({
      workSessionId: ws.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "v2:context:owner-1-interactive",
      enabled: true,
      mode: "persistent_project_thread",
      purpose: "review_loop",
      deliveryTransport: "native_cdp",
      settlementMode: "delivery_scoped_client",
      browserProfileId: "prof-chatgpt",
      webuiProvider: "chatgpt",
      webuiProjectBindingId: boundBinding.id,
      webuiProjectBindingRevision: boundBinding.revision,
      maxReviewRounds: 3,
    });
    const thread = reviewThreads.ensureAutomatedTransportBinding({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: "prof-chatgpt",
    });
    const msg = reviewThreads.queueSupervisorDecision({
      threadId: thread.id,
      decisionId: "dec-chain-1",
      payload: {
        version: 1,
        decisionId: "dec-chain-1",
        inputSha256: "f".repeat(64),
        supervisorRevision: 1,
        submissionId: "sub-chain-1",
        reviewEpoch: 1,
      },
    })!;

    // Drift route.webui_provider away from binding.provider ("chatgpt" -> "gemini") -> claim MUST reject!
    db.sqlite.prepare("update review_routes set webui_provider = 'gemini' where id = ?").run(route.id);
    const driftedProviderClaim = reviewerJobs.claim({
      messageId: msg.id,
      profileId: "prof-chatgpt",
      browserGeneration: 1,
    });
    assert.equal(driftedProviderClaim, undefined, "claim() must reject when route provider drifts from project binding provider");

    // Restore provider -> claim succeeds and projects immutable identityChain in prompt envelope.
    db.sqlite.prepare("update review_routes set webui_provider = 'chatgpt' where id = ?").run(route.id);
    const validClaim = reviewerJobs.claim({
      messageId: msg.id,
      profileId: "prof-chatgpt",
      browserGeneration: 1,
    });
    assert.ok(validClaim, "claim() must succeed when entire identity chain is intact");
    assert.equal(validClaim.workSessionId, ws.id);
    assert.equal(validClaim.webuiProjectBindingId, boundBinding.id);
    assert.equal(validClaim.webuiProjectBinding?.revision, boundBinding.revision);
    assert.ok(validClaim.prompt.includes(`"workspaceSessionId":"${wsBound}"`) || validClaim.prompt.includes(`"workspaceSessionId": "${wsBound}"`), "prompt envelope must include workspaceSessionId");
    assert.ok(validClaim.prompt.includes(`"workspaceProjectId":"${getProjectId(wsBound)}"`) || validClaim.prompt.includes(`"workspaceProjectId": "${getProjectId(wsBound)}"`), "prompt envelope must include workspaceProjectId");
    assert.ok(validClaim.prompt.includes(`"identityChain"`), "prompt envelope must include immutable identityChain");
    assert.ok(validClaim.prompt.includes(route.id), "prompt envelope must include routeId");
    assert.ok(validClaim.prompt.includes(thread.id), "prompt envelope must include reviewThreadId");
  }

  // ── Test 5: configure_review_loop(mcp_app) activates interactive thread immediately
  //    (no awaiting_activation / activate_review_thread required) ──
  {
    const manualWs = workSessions.create({
      workspaceSessionId: wsMcpApp,
      submittedBy: "owner-1",
      title: "Direct configure_review_loop mcp_app test",
      completionPolicy: "webui_approval_required",
      workflowMode: "kontrol_enforced",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });

    const configured = await callReviewer("configure_review_loop", {
      workSessionId: manualWs.id,
      enabled: true,
      deliveryTransport: "mcp_app",
      maxReviewRounds: 3,
    });
    assert.ok(!configured.isError, `configure_review_loop(mcp_app) failed: ${JSON.stringify(configured)}`);
    assert.equal(configured.structuredContent.deliveryTransport, "mcp_app");
    assert.ok(configured.structuredContent.reviewThreadId, "configure_review_loop(mcp_app) must bind an active interactive thread immediately");

    const route = reviewRoutes.getRouteBySession(manualWs.id)!;
    const thread = reviewThreads.getForRoute(route.id, route.routeEpoch)!;
    assert.equal(route.status, "active");
    assert.equal(thread.status, "active");
    assert.equal(thread.hostKind, "mcp_app");
    assert.equal(thread.reviewerPrincipalId, "owner-1");
    assert.equal(thread.reviewerContextId, "v2:context:owner-1-interactive");

    writeFileSync(join(repoMcpApp, "app.txt"), "configure-mcp-app-round-1\n");
    const submitted = await callWorker("submit_for_review", {
      sessionId: manualWs.id,
      summary: "Submitted against configure_review_loop(mcp_app)",
    });
    assert.ok(!submitted.isError, `submit_for_review failed: ${JSON.stringify(submitted)}`);
    const latest = workSessions.get(manualWs.id)!.latestSubmission!;
    const handoff = reviewRoutes.getHandoffBySubmission(manualWs.id, latest.id, latest.reviewEpoch)!;
    assert.ok(handoff, "submit_for_review must create durable handoff");
    const messages = reviewThreads.listMessages(thread.id);
    assert.equal(messages.length, 1, "submission must enqueue a review thread message");
    assert.equal(messages[0]!.status, "queued", "message must be queued immediately (NOT awaiting_activation)");

    // Claim succeeds directly without calling activate_review_thread, then changes_requested -> 1 continuation.
    const claimed = await callReviewer("claim_review_handoff", {
      handoffId: handoff.id,
      expectedRevision: handoff.revision,
    });
    assert.ok(!claimed.isError, `claim_review_handoff without activate_review_thread failed: ${JSON.stringify(claimed)}`);

    const feedback = await callReviewer("provide_review_feedback", {
      sessionId: manualWs.id,
      submissionId: latest.id,
      reviewEpoch: latest.reviewEpoch,
      diffSha256: latest.diffSha256,
      verdict: "changes_requested",
      comments: "Fix round 1",
    });
    assert.ok(!feedback.isError, `provide_review_feedback failed: ${JSON.stringify(feedback)}`);
    const conts = db.sqlite.prepare("select id from continuations where session_id = ?").all(manualWs.id);
    assert.equal(conts.length, 1, "changes_requested must create 1 continuation");
  }

  // ── Test 6: configure_review_loop(native_cdp) ALWAYS runs canonical resolution even
  //    when both webuiProjectBindingId and browserProfileId are provided (defaulting mode
  //    to persistent_project_thread and rejecting constraint conflicts) ──
  {
    const wsNat = workSessions.create({
      workspaceSessionId: wsBound,
      submittedBy: "owner-1",
      title: "configure_review_loop native_cdp canonical resolution",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });
    const natServer = fakeServer();
    registerBridgeTools(natServer as any, {
      ...baseConfig,
      principalRole: "reviewer",
      reviewBrowserController: {
        profiles: {
          get: (profileId: string) => profileId === "prof-chatgpt" ? { ownerPrincipalId: "owner-1" } : undefined,
        },
      } as any,
    });
    const callNat = (name: string, args: any) => natServer.handlers.get(name)!(args);

    // Supply BOTH webuiProjectBindingId and browserProfileId while OMITTING mode:
    const res = await callNat("configure_review_loop", {
      workSessionId: wsNat.id,
      enabled: true,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-chatgpt",
      webuiProjectBindingId: boundBinding.id,
      webuiProjectBindingRevision: boundBinding.revision,
      maxReviewRounds: 3,
    });
    assert.ok(!res.isError, `configure_review_loop(native_cdp) failed: ${JSON.stringify(res)}`);
    assert.equal(res.structuredContent.mode, "persistent_project_thread", "bound project must default to persistent_project_thread even when IDs are supplied explicitly");
    assert.equal(res.structuredContent.webuiProvider, "chatgpt");
    assert.ok(res.structuredContent.reviewThreadId, "native_cdp configure_review_loop must attach automated review thread");

    // Supplying a conflicting binding ID must fail closed against canonical authority!
    const conflict = await callNat("configure_review_loop", {
      workSessionId: wsNat.id,
      enabled: true,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-chatgpt",
      webuiProjectBindingId: "wprojbind_wrong_id",
      webuiProjectBindingRevision: 1,
      maxReviewRounds: 3,
    });
    assert.ok(conflict.isError, "conflicting webuiProjectBindingId must fail closed");
    assert.match(String(conflict.content[0]?.text ?? ""), /webui_project_binding_mismatch/);
  }

  // ── Test 7: Mission begin_supervised_work Zod schema does NOT shadow persistent_project_thread ──
  {
    const { z } = await import("zod/v4");
    const { supervisedMissionOptionsSchema } = await import("./context.js");
    const { createMissionLedger } = await import("../mission-ledger.js");
    const { createSupervisorRuns } = await import("../supervisor-runs.js");

    const repoMissionBound = join(root, "repo-mission-bound");
    mkdirSync(repoMissionBound, { recursive: true });
    writeFileSync(join(repoMissionBound, "app.txt"), "mission-initial\n");
    const wsMissionBound = (await workspaces.openWorkspace(repoMissionBound, "checkout")).workspace.id;
    const missionBoundBinding = projectStore.createVerifiedBinding({
      workspaceProjectId: getProjectId(wsMissionBound),
      browserProfileId: "prof-chatgpt",
      provider: "chatgpt",
      webuiProjectKey: "g-p-mission-bound-1",
      webuiProjectUrl: "https://chatgpt.com/g/g-p-mission-bound-1/project",
      webuiProjectTitle: "Mission Bound Repo",
      contextPolicyVersion: 1,
      contextPolicySha256: "f".repeat(64),
      memoryMode: "project_only",
      contextIsolationAssurance: "verified",
      sharingStatus: "private",
      verifiedAuthRevision: 1,
      verifiedAccountIdentitySha256: "a".repeat(64),
      accountIdentityAssurance: "verified",
    });

    const beginInputSchema = z.object({
      workspaceSessionId: z.string(),
      objective: z.string().trim().min(1),
      ...supervisedMissionOptionsSchema.shape,
      agentName: z.string().optional(),
    });
    // Parse with webuiConversationMode OMITTED — Zod MUST leave it undefined!
    const parsed = beginInputSchema.parse({
      workspaceSessionId: wsMissionBound,
      objective: "Verify canonical mission default mode",
      decisionMode: "webui_guarded",
      acceptanceCriteria: [{ description: "Passes", verificationType: "manual_review" }],
    });
    assert.equal(parsed.webuiConversationMode, undefined, "Zod must NOT inject isolated_review default when webuiConversationMode is omitted");

    const missionServer = fakeServer();
    const missionLedger = createMissionLedger(db);
    const supervisorRuns = createSupervisorRuns(db);
    let entered!: (id: string) => void;
    const attached = new Promise<string>(resolve => { entered = resolve; });
    let release!: () => void;
    const unblock = new Promise<void>(resolve => { release = resolve; });
    const missionAdvertised = buildServerAdvertisedCatalog({
      descriptor: {
        tools: Array.from(new Set([
          ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.ordinary_coding_review,
          ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.supervised_mission_control,
        ])).map((name) => ({ name, inputSchema: { type: "object" } })),
      },
      serverVersion: "test-mission-v1",
      connectionGeneration: "gen-1",
      mcpSessionId: "mcp-mission-test",
    })!;
    const missionConfirmed = evaluateToolCatalogAcknowledgement({
      received: {
        serverVersion: "test-mission-v1",
        hostCatalogSha256: missionAdvertised.fingerprint.sha256,
        hostToolCount: missionAdvertised.fingerprint.toolCount,
      },
      advertised: missionAdvertised,
      clientSupportsExtension: true,
      connectionGeneration: "gen-1",
      mcpSessionId: "mcp-mission-test",
      authoritativeServerVersion: "test-mission-v1",
    }).hostConfirmedCatalog;
    registerBridgeTools(missionServer as any, {
      ...baseConfig,
      principalRole: "reviewer",
      toolSurfaceVersion: "test-mission-v1",
      connectionContext: {
        ...baseConfig.connectionContext,
        mcpSessionId: "mcp-mission-test",
        connectionGeneration: "gen-1",
        serverAdvertisedCatalog: missionAdvertised,
        hostConfirmedCatalog: missionConfirmed,
      },
      missionLedger,
      supervisorRuns,
      webuiReviewBootstrap: {
        ...webuiReviewBootstrap,
        async attachToWorkSession(id, plan, options) {
          entered(id);
          await unblock;
          return webuiReviewBootstrap.attachToWorkSession(id, plan, options);
        },
      },
    });
    const before = receivedRuns.length;
    const beginArgs = { ...parsed, clientMutationId: "cross-entry-mission-reservation" };
    const pending = missionServer.handlers.get("begin_supervised_work")!(beginArgs);
    let started: any;
    try {
      const id = await Promise.race([
        attached,
        pending.then(() => { throw new Error("mission completed before paused attach"); }),
      ]);
      const loser = await missionServer.handlers.get("submit_to_coding_agent")!({
        task: "conflicting bound dispatch during mission admission",
        workspaceSessionId: wsMissionBound, workSessionId: id, agentName: "codex", review: { transport: "manual" },
      });
      assert.ok(loser.isError, "ordinary bound entry must not acquire mission's reserved initial launch");
      assert.equal(receivedRuns.length, before, "losing entry may not send a worker request");
      assert.ok(workSessions.getWorkspaceLeaseForSession(id), "winning entry's lease must stay intact");
    } finally {
      release();
      started = await pending;
    }
    assert.equal(receivedRuns.length, before + 1, "cross-entry race admits exactly one worker");
    const replay = await missionServer.handlers.get("begin_supervised_work")!(beginArgs);
    assert.equal(replay.structuredContent.runId, started.structuredContent.runId);
    assert.equal(replay.structuredContent.reviewRouteId, started.structuredContent.reviewRouteId);
    const initialReceipt = eventStore.getLatestEventByTypesForSession(started.structuredContent.workSessionId, ["agent.dispatch.initial_receipt"]);
    assert.ok(initialReceipt);
    assert.equal(initialReceipt.payload.dispatchIdempotencyKey, receivedRuns[before].dispatch_idempotency_key);
    assert.equal((initialReceipt.payload.route as Record<string, unknown>).reviewRouteId, started.structuredContent.reviewRouteId);
    assert.equal(receivedRuns.length, before + 1, "replaying initial mission never launches twice");
    assert.ok(!started.isError, `begin_supervised_work failed: ${JSON.stringify(started)}`);
    const missionWorkSessionId = started.structuredContent.workSessionId as string;
    const missionRoute = reviewRoutes.getRouteBySession(missionWorkSessionId)!;
    assert.equal(
      missionRoute.mode,
      "persistent_project_thread",
      "begin_supervised_work with omitted webuiConversationMode must attach persistent_project_thread for a bound Project",
    );
    assert.equal(missionRoute.webuiProjectBindingId, missionBoundBinding.id);
    assert.equal(missionRoute.webuiProvider, "chatgpt");
  }

  // Native reviewed direct mode and its legacy policy alias require a barrier,
  // even if the adapter is otherwise healthy.
  {
    const repoNative = join(root, "native-no-barrier");
    mkdirSync(repoNative); writeFileSync(join(repoNative, "a.txt"), "fixture");
    const workspaceId = (await workspaces.openWorkspace(repoNative, "checkout")).workspace.id;
    const agent = agentRegistry.register({ name: "native-no-barrier", url: agentUrl, role: "agent",
      capabilities: ["native-acp"], ttlSeconds: 600 });
    const before = receivedRuns.length;
    for (const completionPolicy of ["reviewer_approval_required", "webui_approval_required"]) {
      const denied = await callReviewer("submit_to_coding_agent", {
        task: "reviewed native work", workspaceId, workflowMode: "direct", completionPolicy, agentName: agent.name,
      });
      assert.ok(denied.isError);
      assert.match(denied.content[0].text, /without review-barrier/);
    }
    const unknown = workSessions.create({ workspaceSessionId: workspaceId, submittedBy: "owner-1", principalId: "owner-1",
      ownerContextId: "v2:context:owner-1-interactive", completionPolicy: "reviewer_approval_required" });
    db.sqlite.prepare("update work_sessions set completion_policy = ?, workflow_mode = ? where id = ?")
      .run("invalid-policy", "invalid-mode", unknown.id);
    const invalid = await callReviewer("submit_to_coding_agent", {
      task: "must refuse invalid policy", workSessionId: unknown.id, workspaceId, agentName: agent.name,
    });
    assert.ok(invalid.isError);
    assert.match(invalid.content[0].text, /Invalid persisted work-session policy/);
    assert.equal(receivedRuns.length, before);
    assert.equal(workSessions.getWorkspaceLeaseForSession(unknown.id), undefined);
    const badRoute = await callReviewer("submit_to_coding_agent", {
      task: "reject enrollment-only selection", workspaceId, agentName: "codex", review: { enrollmentId: "enr-only" },
    });
    assert.ok(badRoute.isError);
    assert.match(badRoute.content[0].text, /explicit compatible external reviewer transport/);
    assert.equal(receivedRuns.length, before);
    const unsupportedActivation = await callReviewer("submit_to_coding_agent", {
      task: "must not silently degrade an unattended requirement", workspaceId, agentName: "codex",
      review: { transport: "manual", requiredActivationMode: "event_wake" },
    });
    assert.ok(unsupportedActivation.isError);
    assert.match(unsupportedActivation.content[0].text, /not a durable dispatch contract/);
    assert.equal(receivedRuns.length, before);
  }

  // A source edit after exact baseline capture or a same-ID registration change
  // during the awaited preparation must be rejected before a POST.
  {
    const { dispatchToRegisteredAgent } = await import("./dispatch-service.js");
    const { createMissionLedger } = await import("../mission-ledger.js");
    const { createSupervisorRuns } = await import("../supervisor-runs.js");
    for (const mode of ["source-drift", "registry-drift"] as const) {
      const dir = join(root, mode); mkdirSync(dir); writeFileSync(join(dir, "a.txt"), "initial");
      const ws = (await workspaces.openWorkspace(dir, "checkout")).workspace.id;
      const registered = agentRegistry.register({ name: "peer-" + mode, url: agentUrl, role: "agent", ttlSeconds: 600 });
      const before = receivedRuns.length;
      const baseCommit = reviewCheckpoints.commitReviewedSnapshot.bind(reviewCheckpoints);
      const result = await dispatchToRegisteredAgent({
        ...baseConfig, principalRole: "reviewer", missionLedger: createMissionLedger(db), supervisorRuns: createSupervisorRuns(db),
        reviewCheckpoints: {
          ...reviewCheckpoints,
          async commitReviewedSnapshot(input) {
            await baseCommit(input);
            if (mode === "source-drift") writeFileSync(join(dir, "a.txt"), "changed during attachment");
            else agentRegistry.register({ name: registered.name, agentId: registered.id, agentCredential: registered.agentCredential,
              url: agentUrl, role: "agent", capabilities: ["native-acp"], ttlSeconds: 600 });
          },
        },
      }, { task: mode, workspaceSessionId: ws, agentName: registered.name, mission: {
        objective: mode, acceptanceCriteria: [{ description: "fixture", verificationType: "manual_review" }],
      } });
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.match(result.error ?? "", mode === "source-drift" ? /snapshot changed/ : /registration changed/);
      assert.equal(receivedRuns.length, before, "no dispatch after " + mode);
    }
  }

  // Changing exact reviewer binding during awaited baseline capture cannot launch.
  {
    const dir = join(root, "thread-drift"); mkdirSync(dir); writeFileSync(join(dir, "a.txt"), "initial");
    const ws = (await workspaces.openWorkspace(dir, "checkout")).workspace.id;
    const before = receivedRuns.length;
    const result = await dispatchToRegisteredAgent({
      ...baseConfig, principalRole: "reviewer",
      reviewCheckpoints: {
        ...reviewCheckpoints,
        async captureWorkSessionBaseline(input) {
          const captured = await reviewCheckpoints.captureWorkSessionBaseline!(input);
          const route = reviewRoutes.getRouteBySession(input.workSessionId)!;
          const thread = reviewThreads.getForRoute(route.id, route.routeEpoch)!;
          db.sqlite.prepare("update review_threads set revision = revision + 1 where id = ?").run(thread.id);
          return captured;
        },
      },
    }, { task: "thread-drift", workspaceSessionId: ws, agentName: "codex", review: { transport: "mcp_app" } });
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.error ?? "", /Reviewer thread or enrollment generation changed/);
    assert.equal(receivedRuns.length, before);
    assert.equal(agentRegistry.getRunByWorkSessionId(result.workSessionId!), undefined);
  }

  // Publication failure before transport allocation must stop the launch; retry
  // returns the durable non-acceptance instead of sending a duplicate request.
  {
    const dir = join(root, "receipt-failure"); mkdirSync(dir); writeFileSync(join(dir, "a.txt"), "initial");
    const ws = (await workspaces.openWorkspace(dir, "checkout")).workspace.id;
    const before = receivedRuns.length;
    const config = { ...baseConfig, principalRole: "reviewer" as const, eventStore: {
      ...eventStore,
      appendEvent: (...args: Parameters<typeof eventStore.appendEvent>) => {
        if (args[0].type === "agent.dispatch.initial_receipt") throw new Error("injected durable receipt write failure");
        return eventStore.appendEvent(...args);
      },
    } };
    const intent = { task: "receipt-failure", workspaceSessionId: ws, agentName: "codex", review: { transport: "manual" as const }, clientMutationId: "receipt-failure" };
    const initial = await dispatchToRegisteredAgent(config, intent);
    assert.equal(initial.status, "failed", JSON.stringify(initial));
    assert.equal(receivedRuns.length, before);
    const replay = await dispatchToRegisteredAgent(config, intent);
    assert.equal(replay.status, "failed", JSON.stringify(replay));
    assert.equal(receivedRuns.length, before);
  }

  // ── Test 8: ReviewContextResolver enforces browser profile ownership for actingPrincipalId ──
  {
    const forbiddenRes = resolveReviewContextForWorkspace({
      database: db,
      workspaceSessionId: wsBound,
      actingPrincipalId: "different-principal-99",
    });
    assert.equal(forbiddenRes.ok, false, "mismatched actingPrincipalId must be rejected");
    if (!forbiddenRes.ok) {
      assert.equal(forbiddenRes.code, "webui_profile_forbidden");
    }
    const allowedRes = resolveReviewContextForWorkspace({
      database: db,
      workspaceSessionId: wsBound,
      actingPrincipalId: "owner-1",
    });
    assert.equal(allowedRes.ok, true, "matching actingPrincipalId must succeed");
  }

  // ── Test 9: P0 route materializer, fail-closed handoff, manual semantics, startup reconciliation, & unknown-owner rejection ──
  {
    const { reconcileLegacyRoutesWithoutThreadPage } = await import("../server/startup-recovery.js");
    const { validateExistingReviewRouteForDispatch } = await import("../review-routing/materializer.js");

    // 9a. createHandoff on active mcp_app / native_cdp route with no active thread fails closed BEFORE incrementing admittedReviewRounds
    const wsMissingThread = workSessions.create({
      workspaceSessionId: wsUnbound,
      submittedBy: "owner-1",
      title: "Missing thread fail-closed",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });
    const orphanMcpRoute = reviewRoutes.configure({
      workSessionId: wsMissingThread.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "v2:context:owner-1-interactive",
      enabled: true,
      mode: "isolated_review",
      deliveryTransport: "mcp_app",
      maxReviewRounds: 5,
    });
    assert.throws(
      () => reviewRoutes.createHandoff({
        routeId: orphanMcpRoute.id,
        workSessionId: wsMissingThread.id,
        submissionId: "sub-orphan-mcp",
        reviewEpoch: 1,
        snapshotKind: "git",
        snapshotRef: "ref-orphan-mcp",
        diffSha256: "a".repeat(64),
        roundNumber: 1,
      }),
      /review_thread_missing_or_inactive/,
    );
    assert.equal(reviewRoutes.getRouteBySession(wsMissingThread.id)!.admittedReviewRounds, 0, "must not consume review round on missing thread");
    assert.equal(reviewThreads.getForRoute(orphanMcpRoute.id, orphanMcpRoute.routeEpoch), undefined, "must not fabricate synthetic kontrol_ui thread");

    // 9b. Startup reconciliation pauses legacy active route missing an active current-epoch thread and logs review.route.needs_recovery
    const rec = reconcileLegacyRoutesWithoutThreadPage(db, eventStore, undefined, 50);
    assert.ok(rec.reconciled >= 1, "startup reconciliation must pause legacy active route missing thread");
    assert.equal(reviewRoutes.getRouteBySession(wsMissingThread.id)!.status, "paused");
    const recEvent = eventStore.getLatestEventByTypesForSession(wsMissingThread.id, ["review.route.needs_recovery"]);
    assert.ok(recEvent, "reconciliation must record review.route.needs_recovery event");

    // 9c. configure_review_loop omitting deliveryTransport on existing mcp_app route restores active interactive mcp_app thread
    const reconfRes = await callReviewer("configure_review_loop", {
      workSessionId: wsMissingThread.id,
      enabled: true,
      mode: "isolated_review",
    });
    assert.ok(!reconfRes.isError, `configure_review_loop failed: ${JSON.stringify(reconfRes)}`);
    const restoredRoute = reviewRoutes.getRouteBySession(wsMissingThread.id)!;
    assert.equal(restoredRoute.deliveryTransport, "mcp_app");
    assert.equal(restoredRoute.maxReviewRounds, 5, "canonical default maxReviewRounds is 5");
    const restoredThread = reviewThreads.getForRoute(restoredRoute.id, restoredRoute.routeEpoch);
    assert.ok(restoredThread && restoredThread.status === "active", "omitting deliveryTransport on existing mcp_app route must still attach interactive thread");

    // 9d. Pre-dispatch existing route validation rejects missing/closed thread and stale Project binding revision
    db.sqlite.prepare("update review_threads set status = 'closed' where id = ?").run(restoredThread.id);
    const revalClosed = validateExistingReviewRouteForDispatch({
      database: db,
      reviewRoutes,
      reviewThreads,
      route: restoredRoute,
      actingPrincipalId: "owner-1",
      expectedReviewerContextId: "v2:context:owner-1-interactive",
    });
    assert.equal(revalClosed.ok, false, "closed thread on existing active route must fail pre-dispatch revalidation");

    // 9e. Manual route creates handoff with ZERO synthetic review_threads row
    const wsManual = workSessions.create({
      workspaceSessionId: wsUnbound,
      submittedBy: "owner-1",
      title: "Manual handoff semantics",
      ownerContextId: "local-cli-operator",
      principalId: "local-cli-operator",
    });
    const manualRoute = reviewRoutes.configure({
      workSessionId: wsManual.id,
      ownerPrincipalId: "local-cli-operator",
      ownerContextId: "local-cli-operator",
      enabled: true,
      mode: "isolated_review",
      deliveryTransport: "manual",
      maxReviewRounds: 5,
    });
    const manualHandoff = reviewRoutes.createHandoff({
      routeId: manualRoute.id,
      workSessionId: wsManual.id,
      submissionId: "sub-manual-1",
      reviewEpoch: 1,
      snapshotKind: "git",
      snapshotRef: "ref-manual-1",
      diffSha256: "b".repeat(64),
      roundNumber: 1,
    });
    assert.equal(manualHandoff.status, "ready");
    assert.equal(reviewThreads.getForRoute(manualRoute.id, manualRoute.routeEpoch), undefined, "manual route must never create a synthetic review_threads row");

    // 9f. Unbound workspace + reviewer lacking server-issued context fails closed with mcp_app_reviewer_context_required BEFORE session/worker creation
    const anonReviewerServer = fakeServer();
    registerBridgeTools(anonReviewerServer as any, {
      ...baseConfig,
      principalRole: "reviewer",
      principalId: undefined,
      connectionContext: undefined,
      connectionMcpSessionId: undefined,
      connectionConversationId: undefined,
    });
    const sessionsBeforeAnon = (db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;
    const runsBeforeAnon = receivedRuns.length;
    const anonRes = await anonReviewerServer.handlers.get("submit_to_coding_agent")!({
      task: "Should fail without server-issued reviewer context",
      workspaceId: wsUnbound,
    });
    assert.ok(anonRes.isError, "unbound implicit mcp_app without trusted reviewer context must fail closed");
    assert.match(String(anonRes.content[0]?.text ?? ""), /mcp_app_reviewer_context_required/i);
    assert.equal((db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c, sessionsBeforeAnon, "must fail BEFORE creating work session");
    assert.equal(receivedRuns.length, runsBeforeAnon, "must fail BEFORE dispatching worker");
  }

  // ── Test 10: Atomic materialization fault injection, explicit illegal combinations, fenced plans, & terminal lifecycle reconciliation ──
  {
    const { materializeReviewRoute } = await import("../review-routing/materializer.js");
    const { attachReviewRoute } = await import("./dispatch/review-route-attacher.js");
    const { prepareReviewRoute } = await import("./dispatch/review-route-planner.js");
    const { inspectWorkflowLifecycleRecovery, reconcileTerminalWorkSessionRoutesPage } = await import("../server/startup-recovery.js");

    // 10a. Thread creation failure rolls back route write atomically (zero orphan active route)
    const wsAtomic = workSessions.create({
      workspaceSessionId: wsUnbound,
      submittedBy: "owner-1",
      title: "Atomic rollback on thread failure",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });
    await assert.rejects(
      () => materializeReviewRoute(
        {
          database: db,
          reviewRoutes,
          reviewThreads: {
            ...reviewThreads,
            ensureInteractiveReviewThread: () => {
              throw new Error("injected_thread_failure");
            },
          },
          eventStore,
        },
        {
          workSessionId: wsAtomic.id,
          enabled: true,
          ownerPrincipalId: "owner-1",
          ownerContextId: "v2:context:owner-1-interactive",
          reviewerPrincipalId: "owner-1",
          verifiedReviewerContext: {
            principalId: "owner-1",
            contextId: "v2:context:owner-1-interactive",
            source: "trusted_owner",
            authenticated: true,
          },
          deliveryTransport: "mcp_app",
          mode: "isolated_review",
        },
      ),
      /injected_thread_failure/,
    );
    assert.equal(reviewRoutes.getRouteBySession(wsAtomic.id), undefined, "failed thread materialization MUST roll back the route row atomically");

    // 10b. External browser bindConversation failure preserves recoverable non-dispatchable `paused` route + event
    const wsPinFail = workSessions.create({
      workspaceSessionId: wsBound,
      submittedBy: "owner-1",
      title: "Browser bind failure leaves route paused",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });
    await assert.rejects(
      () => materializeReviewRoute(
        {
          database: db,
          reviewRoutes,
          reviewThreads,
          reviewBrowserController: {
            bindConversationForActivation: async () => {
              throw new Error("injected_cdp_bind_failure");
            },
            verifyBoundConversationForActivation: async () => {
              throw new Error("injected_cdp_bind_failure");
            },
          },
          eventStore,
        },
        {
          workSessionId: wsPinFail.id,
          enabled: true,
          ownerPrincipalId: "owner-1",
          ownerContextId: "v2:context:owner-1-interactive",
          deliveryTransport: "native_cdp",
          webuiProvider: "chatgpt",
          browserProfileId: "prof-chatgpt",
          mode: "pinned_conversation",
          pinnedTargetId: "target-missing-1",
        },
      ),
      /injected_cdp_bind_failure/,
    );
    const pausedAfterBindFail = reviewRoutes.getRouteBySession(wsPinFail.id);
    assert.ok(pausedAfterBindFail, "failed browser binding preserves recoverable route record");
    assert.equal(pausedAfterBindFail!.status, "paused", "failed browser binding MUST leave route non-dispatchable (paused)");
    assert.ok(
      eventStore.getLatestEventByTypesForSession(wsPinFail.id, ["review.route.activation_failed"]),
      "failed browser binding must record review.route.activation_failed event",
    );

    // 10c. Explicit illegal combinations rejected BEFORE applying defaults (no silent coercion!)
    await assert.rejects(
      () => materializeReviewRoute(
        { database: db, reviewRoutes, reviewThreads },
        {
          workSessionId: wsAtomic.id,
          enabled: true,
          ownerPrincipalId: "owner-1",
          ownerContextId: "v2:context:owner-1-interactive",
          reviewerPrincipalId: "owner-1",
          reviewerContextId: "v2:context:owner-1-interactive",
          deliveryTransport: "mcp_app",
          mode: "persistent_project_thread",
        },
      ),
      /mcp_app_mode_unsupported/,
      "explicit mcp_app + persistent_project_thread must be rejected, never silently coerced",
    );
    await assert.rejects(
      () => materializeReviewRoute(
        { database: db, reviewRoutes, reviewThreads },
        {
          workSessionId: wsAtomic.id,
          enabled: true,
          ownerPrincipalId: "owner-1",
          ownerContextId: "v2:context:owner-1-interactive",
          reviewerPrincipalId: "owner-1",
          reviewerContextId: "v2:context:owner-1-interactive",
          deliveryTransport: "mcp_app",
          settlementMode: "delivery_scoped_client",
        },
      ),
      /mcp_app_settlement_mode_unsupported/,
    );
    await assert.rejects(
      () => materializeReviewRoute(
        { database: db, reviewRoutes, reviewThreads },
        {
          workSessionId: wsAtomic.id,
          enabled: true,
          ownerPrincipalId: "local-cli-operator",
          ownerContextId: "local-cli-operator",
          deliveryTransport: "manual",
          mode: "pinned_conversation",
        },
      ),
      /manual_mode_unsupported/,
    );

    // 10d. Fenced existing-route plan: changing route revision between planning and attach MUST fail closed
    const wsFence = workSessions.create({
      workspaceSessionId: wsUnbound,
      submittedBy: "owner-1",
      title: "Existing route fence test",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });
    await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads },
      {
        workSessionId: wsFence.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:context:owner-1-interactive",
        reviewerPrincipalId: "owner-1",
        verifiedReviewerContext: {
          principalId: "owner-1",
          contextId: "v2:context:owner-1-interactive",
          source: "trusted_owner",
          authenticated: true,
        },
        deliveryTransport: "mcp_app",
        mode: "isolated_review",
      },
    );
    const fenceConfig: BridgeConfig = {
      ...baseConfig,
      principalRole: "reviewer",
      principalId: "owner-1",
      connectionContext: {
        authenticatedPrincipalId: "owner-1",
        trustedOwnerContextId: "v2:context:owner-1-interactive",
      },
    };
    const planned = await prepareReviewRoute(fenceConfig, {
      workspaceSessionId: wsUnbound,
      existingWorkSessionId: wsFence.id,
      reviewRouteRequired: true,
    });
    assert.equal(planned.ok, true);
    if (planned.ok && planned.plan?.kind === "existing") {
      // Mutate route between planning and attachment!
      reviewRoutes.setStatus({ workSessionId: wsFence.id, status: "paused" });
      await assert.rejects(
        () => attachReviewRoute(fenceConfig, wsFence.id, planned.plan),
        /existing_route_fenced/,
        "attachReviewRoute MUST fence against route mutations occurring after planning",
      );
    }

    // 10e. Terminal work-session lifecycle reconciliation closes routes, threads, handoffs, turns, grants
    const wsTerm = workSessions.create({
      workspaceSessionId: wsUnbound,
      submittedBy: "owner-1",
      title: "Cancelled session with lingering active route",
      ownerContextId: "v2:context:owner-1-interactive",
      principalId: "owner-1",
    });
    const matTerm = await materializeReviewRoute(
      { database: db, reviewRoutes, reviewThreads },
      {
        workSessionId: wsTerm.id,
        enabled: true,
        ownerPrincipalId: "owner-1",
        ownerContextId: "v2:context:owner-1-interactive",
        reviewerPrincipalId: "owner-1",
        verifiedReviewerContext: {
          principalId: "owner-1",
          contextId: "v2:context:owner-1-interactive",
          source: "trusted_owner",
          authenticated: true,
        },
        deliveryTransport: "mcp_app",
        mode: "isolated_review",
      },
    );
    reviewRoutes.createHandoff({
      routeId: matTerm.route.id,
      workSessionId: wsTerm.id,
      submissionId: "sub-term-1",
      reviewEpoch: 1,
      snapshotKind: "git",
      snapshotRef: "ref-term-1",
      diffSha256: "e".repeat(64),
      roundNumber: 1,
    });
    // Mark work session cancelled directly (simulating historical inconsistent DB state)
    db.sqlite.prepare("update work_sessions set status = 'cancelled' where id = ?").run(wsTerm.id);
    const diagBefore = inspectWorkflowLifecycleRecovery(db);
    assert.ok(diagBefore.activeRoutesOnTerminalSessions >= 1, "diagnostics detects active route on cancelled session");

    const termRec = reconcileTerminalWorkSessionRoutesPage(db, eventStore, undefined, 100);
    assert.ok(termRec.reconciled >= 1, "terminal reconciliation must close route on cancelled session");
    assert.equal(reviewRoutes.getRouteBySession(wsTerm.id)?.status, "closed");
    assert.equal(reviewThreads.getById(matTerm.thread!.id)?.status, "closed");
    assert.equal(reviewRoutes.getHandoffBySubmission(wsTerm.id, "sub-term-1", 1)?.status, "closed");
    assert.ok(
      eventStore.getLatestEventByTypesForSession(wsTerm.id, ["review.route.reconciled_terminal_session"]),
      "terminal reconciliation must emit durable review.route.reconciled_terminal_session event",
    );
    const diagAfter = inspectWorkflowLifecycleRecovery(db);
    assert.equal(diagAfter.activeRoutesOnTerminalSessions, 0, "diagnostics confirms zero remaining active routes on terminal sessions");
  }

  console.log("review-route-composition.test.ts: all assertions passed");
} finally {
  db.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
