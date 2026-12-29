import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { createServer } from "../server.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { SingleUserOAuthProvider } from "../oauth-provider.js";
import { resolveMcpResourceUrl } from "../server/auth.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationClaimService } from "./claim-service.js";
import { authorizeReviewerInvocationOperation } from "./authority.js";
import { authorizeEnrollmentGovernance } from "./enrollment-governance.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

test("K-WAKE-MI-001: listActiveForReviewer excludes expired, malformed, paused, and revoked enrollments", () => {
  const stateDir = makeTempDir("kontrol-mi001-");
  const db = openDatabase(stateDir);
  try {
    const store = new ExternalReviewerEnrollmentStore(db);
    const now = new Date("2026-11-28T18:00:00.000Z");

    const expired = store.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-1"],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      expiresAt: "2026-11-28T17:59:59.000Z",
    });
    const valid = store.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-1"],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      expiresAt: "2026-11-28T19:00:00.000Z",
    });
    const paused = store.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-1"],
      capabilities: ["claim_review"],
      expiresAt: "2026-11-28T19:00:00.000Z",
    });
    store.setStatus(paused.id, "paused");

    const revoked = store.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-1"],
      capabilities: ["claim_review"],
      expiresAt: "2026-11-28T19:00:00.000Z",
    });
    store.setStatus(revoked.id, "revoked");

    const malformed = store.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-1"],
      capabilities: ["claim_review"],
    });
    db.sqlite.prepare("update external_reviewer_enrollments set expires_at = ? where id = ?")
      .run("not-a-valid-iso-timestamp", malformed.id);

    // 1 valid + 1 expired + 1 paused + 1 revoked + 1 malformed -> resolves uniquely to `valid`.
    const active1 = store.listActiveForReviewer("tunnel-reviewer", "tunnel-reviewer", now);
    assert.deepEqual(active1.map((e) => e.id), [valid.id]);

    // Adding a second valid enrollment makes it ambiguous (returns both).
    const valid2 = store.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-2"],
      capabilities: ["claim_review"],
      expiresAt: "2026-11-28T20:00:00.000Z",
    });
    const active2 = store.listActiveForReviewer("tunnel-reviewer", "tunnel-reviewer", now);
    assert.deepEqual(active2.map((e) => e.id).sort(), [valid.id, valid2.id].sort());

    // After both expire, expired-only + malformed + paused + revoked returns empty.
    const later = new Date("2026-11-28T21:00:00.000Z");
    const activeLater = store.listActiveForReviewer("tunnel-reviewer", "tunnel-reviewer", later);
    assert.equal(activeLater.length, 0);
    assert.ok(expired.id);
  } finally {
    db.close();
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
});

test("K-WAKE-MI-002 & K-WAKE-MI-006: multi-enrollment selection for trusted operators and centralized governance", async () => {
  const stateDir = makeTempDir("kontrol-mi002-");
  const wsDir = makeTempDir("kontrol-mi002-ws-");
  const db = openDatabase(stateDir);
  try {
    const cfg = loadConfig({
      KONTROL_OAUTH_OWNER_TOKEN: "synthetic-multi-ingress-closure-owner",
      KONTROL_STATE_DIR: stateDir,
      KONTROL_ALLOWED_ROOTS: wsDir,
      KONTROL_TUNNEL_REVIEWER_SECRET: "test-mi002-tunnel-secret-0123456789abcdef",
    });
    const workspaces = new WorkspaceRegistry(cfg, new SqliteWorkspaceStore(db));
    const ws = (await workspaces.openWorkspace(wsDir)).workspace;
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const eventStore = createEventStore(db);
    const continuationManager = createContinuationManager(db);
    const reviewRoutes = createReviewRouteStore(db);
    const reviewCheckpoints = createReviewCheckpointManager();
    await reviewCheckpoints.initializeWorkspace({ workspaceId: ws.id, root: ws.root });
    const reviewWorkflow = createReviewWorkflowService({
      db,
      workSessions,
      eventStore,
      continuationManager,
      agentRegistry,
      workspaces,
      reviewCheckpoints,
      reviewRoutes,
    });
    const enrollments = new ExternalReviewerEnrollmentStore(db);
    const invocations = new ReviewerInvocationStore(db);
    const claimSvc = createInvocationClaimService({ db, workspaces, reviewRoutes });

    const enrA = enrollments.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "op-rev",
      connectorIdentity: "op-conn",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: [ws.id],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const enrB = enrollments.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "op-rev",
      connectorIdentity: "op-conn",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: [ws.id],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const enrOther = enrollments.create({
      ownerPrincipalId: "owner-2",
      reviewerPrincipalId: "other-rev",
      connectorIdentity: "other-conn",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: [ws.id],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });

    const trustedOAuthCtx = {
      authenticatedRole: "reviewer" as const,
      authSource: "oauth" as const,
      oauthScopes: ["kontrol"],
      authenticatedPrincipalId: "op-rev",
      connectorIdentity: "op-conn",
    };

    // Omitting enrollmentId when 2 active enrollments exist fails closed with enrollment_selection_required.
    const ambiguous = authorizeReviewerInvocationOperation({
      db,
      reviewRoutes,
      workspaces,
      connectionContext: trustedOAuthCtx,
      operation: "claim",
    });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.code, "enrollment_selection_required");

    // Explicit selection of own authorized enrollment A or B succeeds.
    const selectA = authorizeReviewerInvocationOperation({
      db,
      reviewRoutes,
      workspaces,
      connectionContext: trustedOAuthCtx,
      requestedEnrollmentId: enrA.id,
      operation: "claim",
    });
    assert.equal(selectA.ok, true);
    assert.equal(selectA.enrollment.id, enrA.id);

    const selectB = authorizeReviewerInvocationOperation({
      db,
      reviewRoutes,
      workspaces,
      connectionContext: trustedOAuthCtx,
      requestedEnrollmentId: enrB.id,
      operation: "claim",
    });
    assert.equal(selectB.ok, true);
    assert.equal(selectB.enrollment.id, enrB.id);

    // Selecting another principal's enrollment is denied (impersonation blocked).
    const impersonateOther = authorizeReviewerInvocationOperation({
      db,
      reviewRoutes,
      workspaces,
      connectionContext: trustedOAuthCtx,
      requestedEnrollmentId: enrOther.id,
      operation: "claim",
    });
    assert.equal(impersonateOther.ok, false);

    // Switching enrollment during an active claim on enrA's invocation is denied.
    const wsSess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-1",
      title: "Claim fence check",
      completionPolicy: "webui_approval_required",
    });
    const route = reviewRoutes.configure({
      workSessionId: wsSess.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "owner-1-ctx",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enrA.id,
      maxReviewRounds: 2,
    });
    writeFileSync(join(wsDir, "check.txt"), "hello world\n");
    const snap = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: wsSess.id,
      diff: snap.patch,
      diffSha256: createHash("sha256").update(snap.patch).digest("hex"),
      snapshotKind: snap.snapshotKind,
      snapshotRef: snap.snapshotRef,
      changedFiles: snap.files,
      message: "Check claim fencing",
    });
    const claimed = claimSvc.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "op-rev",
      connectionContext: trustedOAuthCtx,
      requestedEnrollmentId: enrA.id,
      leaseMs: 60_000,
    });
    assert.equal(claimed.ok, true);
    assert.ok(claimed.ok && claimed.status === "claimed" && claimed.invocation && claimed.fencingToken);
    const invA = claimed.invocation;
    assert.ok(route.id && invocations);
    const switchDuringClaim = authorizeReviewerInvocationOperation({
      db,
      reviewRoutes,
      workspaces,
      connectionContext: trustedOAuthCtx,
      requestedEnrollmentId: enrB.id,
      invocationId: invA.id,
      fencingToken: claimed.fencingToken,
      operation: "get_packet",
    });
    assert.equal(switchDuringClaim.ok, false);
    assert.equal(switchDuringClaim.code, "enrollment_scope_mismatch");

    // K-WAKE-MI-006: Broad-scope OAuth operator retains governance even when bound to an enrollment,
    // while restricted external reviewers are denied governance.
    const broadGov = authorizeEnrollmentGovernance(
      {
        principalRole: "reviewer",
        principalId: "op-rev",
        connectionContext: { ...trustedOAuthCtx, externalEnrollmentId: enrA.id },
      },
      "reviewer:manage_enrollment",
    );
    assert.equal(broadGov.allowed, true);

    const narrowGov = authorizeEnrollmentGovernance(
      {
        principalRole: "reviewer",
        principalId: "op-rev",
        connectionContext: {
          authenticatedRole: "reviewer",
          authSource: "oauth",
          oauthScopes: ["kontrol:external_reviewer"],
          authenticatedPrincipalId: "op-rev",
          connectorIdentity: "op-conn",
          externalEnrollmentId: enrA.id,
          invocationReviewerCatalog: true,
          effectiveMcpProfile: "external_invocation_reviewer",
        },
      },
      "reviewer:manage_enrollment",
    );
    assert.equal(narrowGov.allowed, false);
    assert.equal(narrowGov.code, "governance_forbidden");
  } finally {
    db.close();
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    try { rmSync(wsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
});

test("K-WAKE-MI-003: stateful MCP session enrollment lifecycle (init-before-create, generation bump, revoke, B-added, reconnect)", async () => {
  const stateDir = makeTempDir("kontrol-mi003-");
  const wsDir = makeTempDir("kontrol-mi003-ws-");
  const tunnelSecret = randomBytes(32).toString("hex");
  const config = loadConfig({
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: tunnelSecret,
    KONTROL_ACP_AGENT_SECRET: randomBytes(32).toString("hex"),
    KONTROL_ACP_REVIEWER_SECRET: randomBytes(32).toString("hex"),
    KONTROL_ACP_ADAPTER_SECRET: randomBytes(32).toString("hex"),
    KONTROL_STATE_DIR: stateDir,
    KONTROL_ALLOWED_ROOTS: wsDir,
    KONTROL_HOST: "127.0.0.1",
    KONTROL_PORT: "0",
  });
  const srv = await createServer(config);
  const httpServer = srv.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  const { port } = httpServer.address() as AddressInfo;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;

  async function postMcp(body: Record<string, unknown>, sessionId?: string): Promise<{ status: number; sessionId?: string; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
      "X-Kontrol-Tunnel-Reviewer": tunnelSecret,
    };
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    const res = await fetch(mcpUrl, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text.trim().startsWith("{")) {
      json = JSON.parse(text) as Record<string, unknown>;
    } else {
      const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
      if (dataLine) json = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
    }
    return { status: res.status, sessionId: res.headers.get("mcp-session-id") ?? undefined, json };
  }

  try {
    // 1. Initialize stateful MCP session BEFORE any enrollment exists.
    const init = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "chatgpt-stateful-test", version: "1.0.0" },
      },
    });
    assert.equal(init.status, 200);
    const sid = init.sessionId;
    assert.ok(sid, "stateful MCP session must return Mcp-Session-Id");

    // Claim before enrollment creation -> denied.
    const beforeCreate = await postMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "claim_next_review", arguments: {} },
    }, sid);
    assert.equal((beforeCreate.json.result as { isError?: boolean })?.isError, true);

    // 2. Open workspace via MCP, then create Enrollment A + pending invocation while stateful session stays open.
    const openWs = await postMcp({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "open_workspace", arguments: { path: wsDir } },
    }, sid);
    const wsId = (openWs.json.result as { structuredContent?: { workspaceId?: string } })?.structuredContent?.workspaceId;
    assert.ok(wsId, "open_workspace must succeed on stateful session");

    const db = openDatabase(stateDir);
    const enrollments = new ExternalReviewerEnrollmentStore(db);
    const workspaces = new WorkspaceRegistry(config, new SqliteWorkspaceStore(db));
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const eventStore = createEventStore(db);
    const continuationManager = createContinuationManager(db);
    const reviewRoutes = createReviewRouteStore(db);
    const reviewCheckpoints = createReviewCheckpointManager();
    await reviewCheckpoints.initializeWorkspace({ workspaceId: wsId, root: wsDir });
    const reviewWorkflow = createReviewWorkflowService({
      db,
      workSessions,
      eventStore,
      continuationManager,
      agentRegistry,
      workspaces,
      reviewCheckpoints,
      reviewRoutes,
    });
    try {
      const enrA = enrollments.create({
        ownerPrincipalId: "tunnel-reviewer",
        reviewerPrincipalId: "tunnel-reviewer",
        connectorIdentity: "tunnel-reviewer",
        provider: "chatgpt",
        transport: "scheduled_pull",
        allowedWorkspaceIds: [wsId],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const wsSessA = workSessions.create({
        workspaceSessionId: wsId,
        submittedBy: "tunnel-reviewer",
        title: "Stateful session round",
        completionPolicy: "webui_approval_required",
      });
      reviewRoutes.configure({
        workSessionId: wsSessA.id,
        ownerPrincipalId: "tunnel-reviewer",
        ownerContextId: "tunnel-reviewer-ctx",
        enabled: true,
        mode: "isolated_invocation",
        deliveryTransport: "manual",
        reviewerTransport: "scheduled_pull",
        invocationMode: "scheduled_pull",
        contextPolicy: "isolated_invocation",
        enrollmentId: enrA.id,
        maxReviewRounds: 2,
      });
      writeFileSync(join(wsDir, "stateful.txt"), "stateful session test\n");
      const snapA = await reviewCheckpoints.reviewChanges({ workspaceId: wsId, root: wsDir, since: "workspace_open" });
      await reviewWorkflow.submitForReview({
        workSessionId: wsSessA.id,
        diff: snapA.patch,
        diffSha256: createHash("sha256").update(snapA.patch).digest("hex"),
        snapshotKind: snapA.snapshotKind,
        snapshotRef: snapA.snapshotRef,
        changedFiles: snapA.files,
        message: "Stateful submission",
      });

      // On the SAME pre-existing stateful session (no reconnect!), claim_next_review now succeeds!
      const claimA = await postMcp({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "claim_next_review", arguments: {} },
      }, sid);
      const claimAResult = claimA.json.result as { isError?: boolean; structuredContent?: { status?: string; invocationId?: string; fencingToken?: string } };
      assert.notEqual(claimAResult?.isError, true);
      assert.equal(claimAResult?.structuredContent?.status, "claimed");
      const invAId = claimAResult?.structuredContent?.invocationId;
      assert.ok(invAId);
      const fencingA = claimAResult?.structuredContent?.fencingToken;
      assert.ok(fencingA);

      // 3. Bump Enrollment A generation during active claim -> existing claim is fenced!
      enrollments.setStatus(enrA.id, "paused");
      enrollments.setStatus(enrA.id, "active");
      const stalePacket = await postMcp({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "get_review_packet",
          arguments: { invocationId: invAId, fencingToken: fencingA },
        },
      }, sid);
      assert.equal((stalePacket.json.result as { isError?: boolean })?.isError, true);

      // 4. Add second Enrollment B while A is active -> omitting enrollmentId on unbound session fails closed (ambiguous).
      const enrB = enrollments.create({
        ownerPrincipalId: "tunnel-reviewer",
        reviewerPrincipalId: "tunnel-reviewer",
        connectorIdentity: "tunnel-reviewer",
        provider: "chatgpt",
        transport: "scheduled_pull",
        allowedWorkspaceIds: [wsId],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const ambiguousClaim = await postMcp({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "claim_next_review", arguments: {} },
      }, sid);
      assert.equal((ambiguousClaim.json.result as { isError?: boolean })?.isError, true);

      // 5. Revoke Enrollment A while B remains active -> A's old claim CANNOT be reused against B!
      enrollments.setStatus(enrA.id, "revoked");
      const reuseAOnB = await postMcp({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "get_review_packet",
          arguments: { invocationId: invAId, fencingToken: fencingA },
        },
      }, sid);
      assert.equal((reuseAOnB.json.result as { isError?: boolean })?.isError, true);

      // 6. Connector reconnects -> canonical identity preserved and binds cleanly to sole active Enrollment B.
      const reconnect = await postMcp({
        jsonrpc: "2.0",
        id: 7,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "chatgpt-stateful-test", version: "1.0.0" },
        },
      });
      assert.equal(reconnect.status, 200);
      const sid2 = reconnect.sessionId;
      assert.ok(sid2 && sid2 !== sid);

      const claimBEmpty = await postMcp({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "claim_next_review", arguments: {} },
      }, sid2);
      const claimBRes = claimBEmpty.json.result as { isError?: boolean; structuredContent?: { status?: string } };
      assert.notEqual(claimBRes?.isError, true);
      assert.equal(claimBRes?.structuredContent?.status, "no_pending_review");
      assert.ok(enrB.id);
    } finally {
      db.close();
    }
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await srv.close();
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    try { rmSync(wsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
});

test("K-WAKE-MI-004: OAuth scope narrowing, checkbox form, administrative ceiling narrowing, refresh, and client revocation", async () => {
  const stateDir = makeTempDir("kontrol-mi004-");
  const resourceUrl = resolveMcpResourceUrl("https://kontrol.example.test/r/pub1");
  const provider = new SingleUserOAuthProvider(
    {
      ownerToken: "owner-secret-token-value",
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
      scopes: ["kontrol", "kontrol:external_reviewer"],
      allowedRedirectHosts: ["client.example.test"],
      expiryScanIntervalMs: 30_000,
    },
    resourceUrl,
    stateDir,
  );
  try {
    const unscopedClient = await provider.clientsStore.registerClient!({
      client_name: "Unscoped Client",
      redirect_uris: ["https://client.example.test/callback"],
    });
    const reviewerOnlyClient = await provider.clientsStore.registerClient!({
      client_name: "Reviewer Only Client",
      redirect_uris: ["https://client.example.test/callback"],
      scope: "kontrol:external_reviewer",
    });

    // Reviewer-only client requesting owner scope `kontrol` is rejected.
    const { challenge, verifier: pkceVerifier } = makePkce();
    await assert.rejects(
      () =>
        provider.authorize(
          reviewerOnlyClient,
          {
            state: "s1",
            scopes: ["kontrol"],
            codeChallenge: challenge,
            redirectUri: "https://client.example.test/callback",
            resource: resourceUrl,
          },
          { req: { method: "GET" } } as unknown as import("express").Response,
        ),
      /not authorized for this client/i,
    );

    // GET /authorize for unscoped client requesting broad scopes renders checkbox controls.
    let renderedHtml = "";
    await provider.authorize(
      unscopedClient,
      {
        state: "s2",
        scopes: ["kontrol", "kontrol:external_reviewer"],
        codeChallenge: challenge,
        redirectUri: "https://client.example.test/callback",
        resource: resourceUrl,
      },
      {
        req: { method: "GET" },
        status() { return this; },
        setHeader() { return this; },
        send(body: string) { renderedHtml = body; return this; },
      } as unknown as import("express").Response,
    );
    assert.match(renderedHtml, /type="checkbox" name="authorized_scopes" value="kontrol"/);
    assert.match(renderedHtml, /type="checkbox" name="authorized_scopes" value="kontrol:external_reviewer"/);

    // Owner approves narrower scope via checkbox array (only kontrol:external_reviewer).
    let redirectLocation = "";
    await provider.authorize(
      unscopedClient,
      {
        state: "s2",
        scopes: ["kontrol", "kontrol:external_reviewer"],
        codeChallenge: challenge,
        redirectUri: "https://client.example.test/callback",
        resource: resourceUrl,
      },
      {
        req: {
          method: "POST",
          body: {
            owner_token: "owner-secret-token-value",
            authorized_scopes: ["kontrol:external_reviewer"],
          },
          socket: { remoteAddress: "127.0.0.1" },
        },
        redirect(_code: number, url: string) { redirectLocation = url; },
      } as unknown as import("express").Response,
    );
    const narrowedCode = new URL(redirectLocation).searchParams.get("code")!;
    const narrowedTokens = await provider.exchangeAuthorizationCode(
      unscopedClient,
      narrowedCode,
      // K-REV-035B: the code was issued with an S256 challenge; present the
      // matching verifier (RFC 7636 is now enforced at the exchange).
      pkceVerifier,
      "https://client.example.test/callback",
      resourceUrl,
    );
    assert.equal(narrowedTokens.scope, "kontrol:external_reviewer");

    // Now issue a broad token (both scopes), then administratively narrow the client's ceiling.
    let broadRedirect = "";
    await provider.authorize(
      unscopedClient,
      {
        state: "s3",
        scopes: ["kontrol", "kontrol:external_reviewer"],
        codeChallenge: challenge,
        redirectUri: "https://client.example.test/callback",
        resource: resourceUrl,
      },
      {
        req: {
          method: "POST",
          body: { owner_token: "owner-secret-token-value" },
          socket: { remoteAddress: "127.0.0.1" },
        },
        redirect(_code: number, url: string) { broadRedirect = url; },
      } as unknown as import("express").Response,
    );
    const broadCode = new URL(broadRedirect).searchParams.get("code")!;
    const broadTokens = await provider.exchangeAuthorizationCode(
      unscopedClient,
      broadCode,
      pkceVerifier,
      "https://client.example.test/callback",
      resourceUrl,
    );
    assert.equal(broadTokens.scope, "kontrol kontrol:external_reviewer");

    // Administratively narrow client ceiling to reviewer-only.
    provider.setClientScopeCeiling(unscopedClient.client_id, ["kontrol:external_reviewer"]);

    // Previously issued broad access token is immediately rejected.
    await assert.rejects(() => provider.verifyAccessToken(broadTokens.access_token), /exceed current client policy/i);

    // Refreshing without narrowing (retaining broad scopes) is rejected.
    await assert.rejects(
      () => provider.exchangeRefreshToken(unscopedClient, broadTokens.refresh_token!, undefined, resourceUrl),
      /current client policy/i,
    );

    // Refreshing explicitly narrowed to the permitted scope succeeds!
    const refreshed = await provider.exchangeRefreshToken(
      unscopedClient,
      broadTokens.refresh_token!,
      ["kontrol:external_reviewer"],
      resourceUrl,
    );
    assert.equal(refreshed.scope, "kontrol:external_reviewer");
    const verifiedRefreshed = await provider.verifyAccessToken(refreshed.access_token);
    assert.deepEqual(verifiedRefreshed.scopes, ["kontrol:external_reviewer"]);

    // Revoking the client immediately invalidates access tokens and refresh tokens.
    assert.equal(provider.revokeClient(unscopedClient.client_id), true);
    await assert.rejects(() => provider.verifyAccessToken(refreshed.access_token), /Invalid or expired|revoked/i);
    await assert.rejects(
      () => provider.exchangeRefreshToken(unscopedClient, refreshed.refresh_token!, ["kontrol:external_reviewer"], resourceUrl),
      /revoked or unknown/i,
    );
  } finally {
    provider.close();
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
});

test("K-WAKE-MI-005: full OAuth + MCP round trip through an isolated path-prefixed reverse proxy", async () => {
  const stateDir = makeTempDir("kontrol-mi005-");
  const wsDir = makeTempDir("kontrol-mi005-ws-");
  const ownerToken = "owner-prefixed-proxy-secret-1234";
  const prefix = "/r/pub_proxy_001";

  // 1. Start a local reverse proxy that forwards `/r/pub_proxy_001/*` -> backend `/*`.
  let backendPort = 0;
  const proxyServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? "/";
    let targetPath: string;
    if (rawUrl === prefix || rawUrl.startsWith(`${prefix}/`) || rawUrl.startsWith(`${prefix}?`)) {
      targetPath = rawUrl.slice(prefix.length) || "/";
    } else if (rawUrl.startsWith("/.well-known/")) {
      // RFC 9728 / 8414 well-known paths with path suffix may be requested at host root
      targetPath = rawUrl;
    } else {
      res.statusCode = 404;
      res.end("proxy_prefix_required");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      try {
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const headers: Record<string, string> = {};
        const skip = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive"]);
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string" && !skip.has(k.toLowerCase())) headers[k] = v;
        }
        const upstream = await fetch(`http://127.0.0.1:${backendPort}${targetPath}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
          redirect: "manual",
        });
        res.statusCode = upstream.status;
        upstream.headers.forEach((value, key) => {
          if (key.toLowerCase() !== "transfer-encoding") {
            res.setHeader(key, value);
          }
        });
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.end(buf);
      } catch (err) {
        res.statusCode = 502;
        res.end(String(err));
      }
    });
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxyServer.address() as AddressInfo).port;
  const publicBaseUrl = `http://127.0.0.1:${proxyPort}${prefix}`;
  const expectedResourceUrl = `${publicBaseUrl}/mcp`;

  const config = loadConfig({
    KONTROL_AUTH_MODE: "oauth",
    KONTROL_OAUTH_OWNER_TOKEN: ownerToken,
    KONTROL_ACP_AGENT_SECRET: randomBytes(32).toString("hex"),
    KONTROL_ACP_REVIEWER_SECRET: randomBytes(32).toString("hex"),
    KONTROL_ACP_ADAPTER_SECRET: randomBytes(32).toString("hex"),
    KONTROL_PUBLIC_BASE_URL: publicBaseUrl,
    KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "127.0.0.1,localhost",
    KONTROL_STATE_DIR: stateDir,
    KONTROL_ALLOWED_ROOTS: wsDir,
    KONTROL_HOST: "127.0.0.1",
    KONTROL_PORT: "0",
  });
  const srv = await createServer(config);
  const backendServer = srv.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => backendServer.once("listening", resolve));
  backendPort = (backendServer.address() as AddressInfo).port;

  try {
    // 2. Protected resource metadata advertises exact prefixed MCP resource identity.
    const prmRes = await fetch(`http://127.0.0.1:${proxyPort}/.well-known/oauth-protected-resource${prefix}/mcp`);
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
    assert.equal(prm.resource, expectedResourceUrl);
    assert.ok(prm.authorization_servers.some((s) => s.startsWith(publicBaseUrl)));

    // 3. Authorization server metadata advertises prefixed endpoints.
    const asRes = await fetch(`http://127.0.0.1:${proxyPort}/.well-known/oauth-authorization-server${prefix}`);
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      revocation_endpoint: string;
    };
    assert.equal(asMeta.issuer.replace(/\/+$/, ""), publicBaseUrl);
    assert.equal(asMeta.registration_endpoint, `${publicBaseUrl}/register`);
    assert.equal(asMeta.authorization_endpoint, `${publicBaseUrl}/authorize`);
    assert.equal(asMeta.token_endpoint, `${publicBaseUrl}/token`);
    assert.equal(asMeta.revocation_endpoint, `${publicBaseUrl}/revoke`);

    // 4. Dynamic client registration through the prefixed proxy.
    const redirectUri = "http://127.0.0.1:43210/callback";
    const dcrRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Prefixed Proxy Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(dcrRes.status, 201);
    const client = (await dcrRes.json()) as { client_id: string };
    assert.ok(client.client_id);

    // 5. Authorization (GET + POST) through the prefixed proxy with PKCE + exact prefixed resource.
    const { verifier, challenge } = makePkce();
    const authUrl = new URL(asMeta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "kontrol");
    authUrl.searchParams.set("resource", expectedResourceUrl);
    authUrl.searchParams.set("state", "st-prefixed");

    const getAuth = await fetch(authUrl.href);
    assert.equal(getAuth.status, 200);
    const authHtml = await getAuth.text();
    assert.match(authHtml, new RegExp(expectedResourceUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const postBody = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "kontrol",
      resource: expectedResourceUrl,
      state: "st-prefixed",
      owner_token: ownerToken,
    });
    const postAuth = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: postBody.toString(),
      redirect: "manual",
    });
    assert.equal(postAuth.status, 302);
    const location = postAuth.headers.get("location");
    assert.ok(location);
    const code = new URL(location).searchParams.get("code");
    assert.ok(code);

    // 6. Token exchange through the prefixed proxy.
    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: expectedResourceUrl,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);

    // 7. Authenticated MCP initialize through the prefixed proxy.
    const mcpInit = await fetch(expectedResourceUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
        Authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "prefixed-proxy-client", version: "1.0.0" },
        },
      }),
    });
    assert.equal(mcpInit.status, 200);

    // 8. Token refresh through the prefixed proxy.
    const refreshRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: tokens.refresh_token,
        resource: expectedResourceUrl,
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = (await refreshRes.json()) as { access_token: string };
    assert.ok(refreshed.access_token);

    const mcpAfterRefresh = await fetch(expectedResourceUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
        Authorization: `Bearer ${refreshed.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "prefixed-proxy-client", version: "1.0.0" },
        },
      }),
    });
    assert.equal(mcpAfterRefresh.status, 200);

    // 9. Token revocation through the prefixed proxy -> subsequent MCP call returns 401.
    const revokeRes = await fetch(asMeta.revocation_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        token: refreshed.access_token,
      }).toString(),
    });
    assert.equal(revokeRes.status, 200);

    const mcpAfterRevoke = await fetch(expectedResourceUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
        Authorization: `Bearer ${refreshed.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "prefixed-proxy-client", version: "1.0.0" },
        },
      }),
    });
    assert.equal(mcpAfterRevoke.status, 401);
  } finally {
    backendServer.closeAllConnections?.();
    proxyServer.closeAllConnections?.();
    await new Promise<void>((resolve) => backendServer.close(() => resolve()));
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    await srv.close();
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    try { rmSync(wsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
});
