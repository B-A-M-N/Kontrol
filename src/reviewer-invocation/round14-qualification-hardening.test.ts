/**
 * K-WAKE Round 14 — Positive Connected-Target Identity Verification, Crash-Safe
 * Pre-Dispatch Idempotency, Idempotent Terminal Receipt Admission, Fail-Closed
 * Qualification Journals, and Verified MCP Events Subject Alignment
 * (K-WAKE-R14-001 through K-WAKE-R14-005).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { registerBridgeTools, type BridgeConfig } from "../acp-bridge.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import {
  assertExactQualificationTarget,
  executeExternalReviewerQualification,
  readExternalQualificationExecution,
  readExternalQualificationJournal,
  writeExternalQualificationExecution,
} from "../cli/qualification/workflows/external-reviewer.js";
import { importQualificationReceipt } from "../cli/qualification/receipt-import.js";
import { loadConfig } from "../config.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { ExternalExecutionObservationStore } from "../qualification/external-execution-observations.js";
import { resolveExternalReviewerQualificationSubject } from "../qualification/runtime-qualification.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerEventSubscriptionStore, SubscriptionSecretStore } from "./event-subscriptions.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { createMcpEventsTransport } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r14-"));

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R14 repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

function writeDeploymentWindow(
  stateDir: string,
  input: {
    deploymentId: string;
    candidateBuildId: string;
    candidateContentSha256: string;
    openedAt: string;
    expiresAt: string;
  },
): void {
  writeFileSync(
    join(stateDir, "qualification-window.json"),
    JSON.stringify({
      version: 1,
      deploymentId: input.deploymentId,
      candidateBuildId: input.candidateBuildId,
      candidateContentSha256: input.candidateContentSha256,
      requiredQualificationKinds: ["external_reviewer_round_trip"],
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r14" },
      openedAt: input.openedAt,
      expiresAt: input.expiresAt,
      failureDisposition: "rollback",
      status: "active",
    }),
    "utf8",
  );
}

async function startMockAcpWorker(agentName: string): Promise<{
  url: string;
  dispatchCount: () => number;
  close: () => Promise<void>;
}> {
  let count = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/agents") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ agents: [{ name: agentName, description: "R14 mock worker" }] }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/runs/by-dispatch-id/")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    if (req.method === "POST" && req.url === "/runs") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : {};
      count += 1;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({
        run_id: `remote_r14_${count}`,
        accepted: true,
        status: "running",
        output: [],
        ...(typeof body.dispatch_idempotency_key === "string"
          ? { dispatch_idempotency_key: body.dispatch_idempotency_key }
          : {}),
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, status: "healthy" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    dispatchCount: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let mockWorker: Awaited<ReturnType<typeof startMockAcpWorker>> | undefined;
const prevKontrolBuildId = process.env.KONTROL_BUILD_ID;
const prevStateDir = process.env.KONTROL_STATE_DIR;
const prevRoots = process.env.KONTROL_ALLOWED_ROOTS;
const prevSecret = process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
const prevOAuthToken = process.env.KONTROL_OAUTH_OWNER_TOKEN;
const prevToolSurf = process.env.KONTROL_TOOL_SURFACE_VERSION;

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  const artifactDir = join(tmpRoot, "artifact-r14");
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true });

  const buildId = "build-r14-cand";
  const digestA = "e".repeat(64);
  const toolSurfaceVersion = `1.0.4+${digestA}`;
  const depId = `dep_r14_${randomUUID()}`;
  const expectedSchemaVersion = 153;

  process.env.KONTROL_BUILD_ID = buildId;
  process.env.KONTROL_STATE_DIR = stateDir;
  process.env.KONTROL_ALLOWED_ROOTS = tmpRoot;
  process.env.KONTROL_TUNNEL_REVIEWER_SECRET = "r14-owner-secret";
  process.env.KONTROL_OAUTH_OWNER_TOKEN = "synthetic-r14-cli-owner-token";
  process.env.KONTROL_TOOL_SURFACE_VERSION = toolSurfaceVersion;

  writeFileSync(
    join(artifactDir, "build-meta.json"),
    JSON.stringify({
      version: "1.0.4",
      buildId,
      contentSha256: digestA,
      gitSha: "2".repeat(40),
      gitDirty: 0,
      schemaVersion: expectedSchemaVersion,
      toolSurfaceVersion,
    }),
    "utf8",
  );
  writeFileSync(join(artifactDir, "cli.js"), "// isolated artifact marker\n", "utf8");
  writeFileSync(
    join(stateDir, "generation.json"),
    JSON.stringify({
      version: 1,
      status: "active",
      generationId: "gen-r14-test",
      activeBuildId: buildId,
      artifactPath: artifactDir,
      activatedAt: new Date().toISOString(),
    }),
    "utf8",
  );
  writeDeploymentWindow(stateDir, {
    deploymentId: depId,
    candidateBuildId: buildId,
    candidateContentSha256: digestA,
    openedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r14-owner-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r14-oauth-owner-fixture",
  });
  const db = openDatabase(stateDir);
  const workspaces = new WorkspaceRegistry(config, new SqliteWorkspaceStore(db));
  const ws = (await workspaces.openWorkspace(repoDir)).workspace;
  const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(stateDir, "snapshots") });
  await checkpoints.initializeWorkspace({ workspaceId: ws.id, root: ws.root });
  const eventStore = createEventStore(db);
  const workSessions = createWorkSessionManager(db);
  const continuations = createContinuationManager(db);
  const agents = createAgentRegistryManager(db);
  const outbox = createDispatchOutbox(db);
  const reviewRoutes = createReviewRouteStore(db);
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);
  const obsStore = new ExternalExecutionObservationStore(db);
  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    continuationManager: continuations,
    agentRegistry: agents,
    db,
    workspaces,
    reviewCheckpoints: checkpoints,
    dispatchOutbox: outbox,
    reviewRoutes,
  });
  const claims = createInvocationClaimService({ db, reviewRoutes, workspaces });
  const inspections = createInvocationInspectionService({
    db,
    reviewRoutes,
    reviewCheckpoints: checkpoints,
    workspaces,
    workSessions,
  });
  const settlements = createInvocationSettlementService({
    db,
    reviewRoutes,
    workspaces,
    workSessions,
    reviewWorkflow,
    inspectionService: inspections,
    dispatchOutbox: outbox,
    eventStore,
  });

  mockWorker = await startMockAcpWorker("r14-real-worker");
  const workerAgent = agents.register({
    name: "r14-real-worker",
    url: mockWorker.url,
    role: "agent",
    capabilities: ["code_edit", "continuation"],
    ttlSeconds: 300,
  });

  const enrPull = enrollments.create({
    ownerPrincipalId: "owner-r14",
    reviewerPrincipalId: "rev-r14",
    connectorIdentity: "chatgpt-r14",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "scheduled_pull",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });

  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const fakeMcpServer = {
    registerTool(name: string, _def: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) {
      handlers.set(name, handler);
    },
  };
  const bridgeConfig: BridgeConfig = {
    knownAgents: [],
    db,
    serverConfig: config,
    workspaces,
    workSessions,
    reviewCheckpoints: checkpoints,
    reviewWorkflow,
    eventStore,
    continuationManager: continuations,
    agentRegistry: agents,
    reviewRoutes,
    dispatchOutbox: outbox,
    principalId: "owner-r14",
    principalRole: "reviewer",
  };
  registerBridgeTools(fakeMcpServer as never, bridgeConfig);
  handlers.set("open_workspace", async (args) => {
    const opened = await workspaces.openWorkspace(String(args.path));
    return {
      content: [{ type: "text", text: opened.workspace.id }],
      structuredContent: { workspaceId: opened.workspace.id, root: opened.workspace.root },
    };
  });

  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  type IdentityOverride = Partial<{
    buildId: string | undefined;
    serverVersion: string | undefined;
    toolSurfaceVersion: string | undefined;
    candidateContentSha256: string | undefined;
    schemaVersion: number | undefined;
    schemaContractOk: boolean | undefined;
    activeQualificationDeploymentId: string | undefined;
  }>;

  const makeClient = (
    identityOverride?: IdentityOverride,
    options?: { dropAfterSubmit?: boolean },
  ): Client => ({
    callTool: async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
      toolCalls.push({ name, args: args ?? {} });
      if (name === "get_runtime_qualification_identity") {
        const pick = <K extends keyof IdentityOverride>(key: K, fallback: IdentityOverride[K]) =>
          identityOverride && key in identityOverride ? identityOverride[key] : fallback;
        return {
          structuredContent: {
            buildId: pick("buildId", buildId),
            serverVersion: pick("serverVersion", "1.0.4"),
            toolSurfaceVersion: pick("toolSurfaceVersion", toolSurfaceVersion),
            candidateContentSha256: pick("candidateContentSha256", digestA),
            schemaVersion: pick("schemaVersion", expectedSchemaVersion),
            schemaContractOk: pick("schemaContractOk", true),
            activeQualificationDeploymentId: pick("activeQualificationDeploymentId", depId),
            authenticatedPrincipalId: "owner-r14",
            approvalSubjectFingerprint: "",
            webuiSubjectFingerprint: "",
            webuiSubject: {},
          },
        };
      }
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Unknown MCP tool: ${name}`);
      const res = await handler(args ?? {});
      if (name === "submit_to_coding_agent" && options?.dropAfterSubmit) {
        throw new Error("Simulated transport disconnect after server accepted dispatch");
      }
      return res;
    },
    close: async () => undefined,
  } as unknown as Client);

  async function settleTwoRoundsOnWorkSession(input: {
    workSessionId: string;
    enrollmentId: string;
    reviewerPrincipalId: string;
    connectorIdentity: string;
    onInvocationCreated?: (invId: string) => Promise<void>;
  }) {
    const runRow = db.sqlite.prepare(
      "select run_id as runId from acp_runs where work_session_id = ? limit 1",
    ).get(input.workSessionId) as { runId?: string } | undefined;
    assert.ok(runRow?.runId, "Dispatched work session must have an acp_runs row");
    const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "r14-model" })!;
    const t0 = new Date().toISOString();
    db.sqlite.prepare(`
      update acp_run_dispatch_attempts
         set status = 'accepted',
             execution_identity_json = ?,
             execution_identity_sha256 = ?,
             execution_identity_source = 'peer_acceptance',
             updated_at = ?
       where run_id = ?
    `).run(execCanon.identityJson, execCanon.identitySha256, t0, runRow.runId);

    const reviewerConn = {
      authenticatedRole: "reviewer" as const,
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectorIdentity: input.connectorIdentity,
      externalEnrollmentId: input.enrollmentId,
      invocationReviewerCatalog: true,
    };

    const markerName = `qual-marker-${randomUUID().slice(0, 8)}.txt`;
    writeFileSync(join(repoDir, markerName), "version=1\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: input.workSessionId,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "Round 1",
      producer: { runId: runRow.runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });
    const inv1 = invocations.listByWorkSession(input.workSessionId).find((i) => i.submissionId === sub1.submissionId)!;
    assert.ok(inv1);
    if (input.onInvocationCreated) await input.onInvocationCreated(inv1.id);

    const claim1 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: inv1.id,
    });
    if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) throw new Error("claim1");
    const pkt1 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
    });
    if (!pkt1.ok) throw new Error("pkt1");
    const s1 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
      packetSha256: pkt1.canonicalPacketSha256,
      verdict: "changes_requested",
      comments: "Update to version=2",
      requiredActions: ["Update to version=2"],
    });
    assert.equal(s1.ok, true);

    const cont = continuations.claim("worker-r14", { sessionId: input.workSessionId })!;
    continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "worker-r14", targetRunId: runRow.runId });

    writeFileSync(join(repoDir, markerName), "version=2\n", "utf8");
    const snap2 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: input.workSessionId,
      continuationBinding: { continuationId: cont.id, feedbackId: cont.reviewId, workSessionId: input.workSessionId, producerRunId: runRow.runId, expectedStatus: "dispatched" },
      diff: snap2.patch,
      diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      message: [
        "## Conclusion",
        "Updated qualification marker to version=2 per reviewer feedback.",
        "## Scope",
        `- ${markerName}`,
        "## Changes",
        `- \`${markerName}\`: Bumped marker to version=2 — Satisfy Round 1 review change request.`,
        "## Verification",
        "- Marker check: not_run",
        "## Remaining Issues",
        "- None",
        "## Limitations",
        "- None",
        "## Recommended Next Steps",
        "- Approve Round 2 submission.",
      ].join("\n"),
      producer: { runId: runRow.runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });
    const inv2 = invocations.listByWorkSession(input.workSessionId).find((i) => i.submissionId === sub2.submissionId)!;
    assert.ok(inv2);
    if (input.onInvocationCreated) await input.onInvocationCreated(inv2.id);

    const claim2 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: inv2.id,
    });
    if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) throw new Error("claim2");
    const pkt2 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
    });
    if (!pkt2.ok) throw new Error("pkt2");
    const requiredPaths = JSON.parse(inv2.inspectionManifestJson ?? "{\"requirements\":[]}").requirements
      .filter((r: { kind: string }) => r.kind === "snapshot_file")
      .map((r: { relativePath: string }) => r.relativePath);
    for (const rel of requiredPaths) {
      const fr = await inspections.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: input.reviewerPrincipalId,
        connectionContext: reviewerConn,
        invocationId: claim2.invocation.id,
        fencingToken: claim2.fencingToken,
        snapshotRef: claim2.snapshotRef,
        relativePath: rel,
      });
      assert.equal(fr.ok, true);
    }
    const s2 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: input.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
      packetSha256: pkt2.canonicalPacketSha256,
      verdict: "approve",
      comments: "Approved",
    });
    assert.equal(s2.ok, true);

    const inv1Live = invocations.get(inv1.id)!;
    const inv2Live = invocations.get(inv2.id)!;
    const dlvFor = (invId: string) =>
      db.sqlite.prepare(
        "select event_id as eventId, subscription_id as subscriptionId from reviewer_event_deliveries where invocation_id = ? and state = 'accepted' limit 1",
      ).get(invId) as { eventId?: string; subscriptionId?: string } | undefined;
    const dlv1 = dlvFor(inv1Live.id);
    const dlv2 = dlvFor(inv2Live.id);
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv1Live.id,
      authenticatedObserverId: "owner-r14",
      observedExecutionStartedAt: inv1Live.pickedUpAt!,
      ...(dlv1?.eventId ? { eventId: dlv1.eventId } : {}),
      ...(dlv1?.subscriptionId ? { subscriptionId: dlv1.subscriptionId } : {}),
      supportingEvidenceRef: "operator-log:r14-round1",
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv2Live.id,
      authenticatedObserverId: "owner-r14",
      observedExecutionStartedAt: inv2Live.pickedUpAt!,
      ...(dlv2?.eventId ? { eventId: dlv2.eventId } : {}),
      ...(dlv2?.subscriptionId ? { subscriptionId: dlv2.subscriptionId } : {}),
      supportingEvidenceRef: "operator-log:r14-round2",
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });
    unlinkSync(join(repoDir, markerName));
    return { inv1: inv1Live, inv2: inv2Live, obs1, obs2 };
  }

  // =========================================================================
  // 1. K-WAKE-R14-001: Positive connected-target identity verification rejects
  //    absent, malformed, and mismatched identity fields BEFORE any mutation.
  // =========================================================================
  {
    const validIdentity = {
      buildId,
      toolSurfaceVersion,
      candidateContentSha256: digestA,
      schemaVersion: expectedSchemaVersion,
      schemaContractOk: true,
      activeQualificationDeploymentId: depId,
    };
    assert.doesNotThrow(() =>
      assertExactQualificationTarget({
        liveRuntimeIdentity: validIdentity,
        candidateBuildId: buildId,
        candidateContentSha256: digestA,
        expectedToolSurfaceVersion: toolSurfaceVersion,
        expectedDeploymentId: depId,
        expectedSchemaVersion,
      }),
    );

    const badCases: Array<{ label: string; override: IdentityOverride; pattern: RegExp }> = [
      { label: "absent candidateContentSha256", override: { candidateContentSha256: undefined }, pattern: /candidate identity unverified/i },
      { label: "malformed candidateContentSha256", override: { candidateContentSha256: "not-a-sha256" }, pattern: /candidate identity unverified/i },
      { label: "mismatched candidateContentSha256", override: { candidateContentSha256: "f".repeat(64) }, pattern: /candidate identity unverified/i },
      { label: "absent schemaContractOk", override: { schemaContractOk: undefined }, pattern: /schema contract unverified/i },
      { label: "false schemaContractOk", override: { schemaContractOk: false }, pattern: /schema contract unverified/i },
      { label: "absent schemaVersion", override: { schemaVersion: undefined }, pattern: /schema version unverified/i },
      { label: "mismatched schemaVersion", override: { schemaVersion: 147 }, pattern: /schema version unverified/i },
      { label: "absent activeQualificationDeploymentId", override: { activeQualificationDeploymentId: undefined }, pattern: /deployment identity unverified/i },
      { label: "mismatched activeQualificationDeploymentId", override: { activeQualificationDeploymentId: "dep_other" }, pattern: /deployment identity unverified/i },
      { label: "absent toolSurfaceVersion", override: { toolSurfaceVersion: "" }, pattern: /toolSurfaceVersion unverified/i },
      { label: "unknown toolSurfaceVersion", override: { toolSurfaceVersion: "unknown" }, pattern: /toolSurfaceVersion unverified/i },
      { label: "mismatched toolSurfaceVersion", override: { toolSurfaceVersion: "1.0.4+other" }, pattern: /toolSurfaceVersion unverified/i },
    ];

    for (const tc of badCases) {
      toolCalls.length = 0;
      const client = makeClient(tc.override);
      await assert.rejects(
        () =>
          executeExternalReviewerQualification(
            ["--enrollment-id", enrPull.id, "--agent", workerAgent.name, "--workspace", repoDir, "--no-wait"],
            { client, stateDir, artifactPath: artifactDir },
          ),
        tc.pattern,
        `R14-001: ${tc.label} MUST fail closed`,
      );
      assert.deepEqual(
        toolCalls.map((c) => c.name),
        ["get_runtime_qualification_identity"],
        `R14-001: ${tc.label} MUST NOT execute any mutating MCP call`,
      );
    }
  }

  // =========================================================================
  // 2. K-WAKE-R14-002: Pre-dispatch journal persistence survives lost client
  //    response after server-accepted dispatch with ZERO duplicate dispatches!
  // =========================================================================
  let recoveredWorkSessionId = "";
  let recoveredQualificationId = "";
  {
    const dispatchesBefore = mockWorker.dispatchCount();
    const qualId = `extqual_r14_crash_${randomUUID().slice(0, 8)}`;
    recoveredQualificationId = qualId;

    const droppingClient = makeClient(undefined, { dropAfterSubmit: true });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          [
            "--enrollment-id", enrPull.id,
            "--agent", workerAgent.name,
            "--workspace", repoDir,
            "--qualification-id", qualId,
            "--no-wait",
          ],
          { client: droppingClient, stateDir, artifactPath: artifactDir },
        ),
      /outcome is uncertain.*--resume/i,
      "R14-002: lost client response after server dispatch must surface uncertain recovery command",
    );
    assert.equal(mockWorker.dispatchCount(), dispatchesBefore + 1, "Server accepted the initial dispatch");

    // Verify journal was persisted BEFORE dispatch and transitioned to dispatch_uncertain
    const uncertainJournal = readExternalQualificationJournal(stateDir, qualId);
    assert.equal(uncertainJournal.status, "valid");
    if (uncertainJournal.status !== "valid") throw new Error("expected valid journal");
    assert.equal(uncertainJournal.record.status, "dispatch_uncertain");
    assert.equal(uncertainJournal.record.qualificationId, qualId);
    assert.equal(uncertainJournal.record.workSessionId, undefined);
    assert.ok(uncertainJournal.record.clientMutationId.includes(qualId));

    // Verify journal permissions (0o600 file, 0o700 dir) — R14-004
    const journalFile = join(stateDir, "qualification-executions", `external-reviewer-${qualId}.json`);
    if (process.platform !== "win32") {
      assert.equal(statSync(journalFile).mode & 0o777, 0o600, "R14-004: journal file must have 0o600 permissions");
      assert.equal(
        statSync(join(stateDir, "qualification-executions")).mode & 0o777,
        0o700,
        "R14-004: journal dir must have 0o700 permissions",
      );
    }

    // Resume by qualificationId -> reconciles using the EXACT original clientMutationId,
    // recovers the existing workSessionId, and does NOT dispatch a second worker!
    const healthyClient = makeClient();
    const resumed = await executeExternalReviewerQualification(
      ["--enrollment-id", enrPull.id, "--resume", qualId, "--no-wait"],
      { client: healthyClient, stateDir, artifactPath: artifactDir },
    );
    assert.equal(resumed.ok, false);
    assert.equal(resumed.status, "awaiting_settlement");
    assert.equal(resumed.qualificationId, qualId);
    assert.equal(
      mockWorker.dispatchCount(),
      dispatchesBefore + 1,
      "R14-002: resuming after lost response MUST NOT dispatch a second worker",
    );
    recoveredWorkSessionId = String(resumed.workSessionId);
    assert.ok(recoveredWorkSessionId);

    const recoveredJournal = readExternalQualificationExecution(stateDir, recoveredWorkSessionId);
    assert.ok(recoveredJournal);
    assert.equal(recoveredJournal.qualificationId, qualId);
    assert.equal(recoveredJournal.workSessionId, recoveredWorkSessionId);
    assert.equal(recoveredJournal.status, "awaiting_settlement");
  }

  // =========================================================================
  // 3. K-WAKE-R14-003: Terminal receipt admission is idempotent across crash
  //    after SQLite receipt commit but before journal update, AND does not
  //    deduplicate distinct qualification executions.
  // =========================================================================
  let firstReceiptId = "";
  {
    const settled = await settleTwoRoundsOnWorkSession({
      workSessionId: recoveredWorkSessionId,
      enrollmentId: enrPull.id,
      reviewerPrincipalId: "rev-r14",
      connectorIdentity: "chatgpt-r14",
    });

    const healthyClient = makeClient();
    // Simulate crash AFTER receipt commit in SQLite, BEFORE journal update to qualified!
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          [
            "--enrollment-id", enrPull.id,
            "--resume", recoveredWorkSessionId,
            "--obs1", settled.obs1.id,
            "--obs2", settled.obs2.id,
            "--no-wait",
          ],
          {
            client: healthyClient,
            stateDir,
            artifactPath: artifactDir,
            importReceipt: (filePath, options) => {
              const committed = importQualificationReceipt(filePath, options);
              firstReceiptId = String(committed.id);
              throw new Error("Simulated crash after receipt commit before journal write");
            },
          },
        ),
      /Simulated crash after receipt commit/i,
    );
    assert.ok(firstReceiptId, "Receipt must have been committed before simulated crash");

    const countAfterCrash = (db.sqlite.prepare(
      "select count(*) as cnt from runtime_qualification_receipts where work_session_id = ?",
    ).get(recoveredWorkSessionId) as { cnt: number }).cnt;
    assert.equal(countAfterCrash, 1, "Exactly one receipt row committed before crash");

    // Journal is NOT yet qualified
    const preRecoveryJournal = readExternalQualificationExecution(stateDir, recoveredWorkSessionId)!;
    assert.notEqual(preRecoveryJournal.status, "qualified");

    // Resume again -> reconciles against existing receipt, returns SAME receipt ID, ZERO duplicate rows!
    const recoveredTerminal = await executeExternalReviewerQualification(
      [
        "--enrollment-id", enrPull.id,
        "--resume", recoveredWorkSessionId,
        "--obs1", settled.obs1.id,
        "--obs2", settled.obs2.id,
        "--no-wait",
      ],
      { client: healthyClient, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(recoveredTerminal.ok, true);
    assert.equal(recoveredTerminal.status, "qualified");
    assert.equal(
      (recoveredTerminal.receipt as { id: string }).id,
      firstReceiptId,
      "R14-003: terminal resume after commit must return the existing receipt ID",
    );

    const countAfterRecovery = (db.sqlite.prepare(
      "select count(*) as cnt from runtime_qualification_receipts where work_session_id = ?",
    ).get(recoveredWorkSessionId) as { cnt: number }).cnt;
    assert.equal(countAfterRecovery, 1, "R14-003: MUST NOT insert duplicate receipt row");

    const qualifiedJournal = readExternalQualificationExecution(stateDir, recoveredWorkSessionId)!;
    assert.equal(qualifiedJournal.status, "qualified");
    assert.equal(qualifiedJournal.qualificationReceiptId, firstReceiptId);
    assert.match(qualifiedJournal.qualificationEvidenceSha256 ?? "", /^[a-f0-9]{64}$/i);
    assert.ok(qualifiedJournal.qualifiedAt);

    // Resume AGAIN after journal is qualified -> short-circuits cleanly!
    const repeatResume = await executeExternalReviewerQualification(
      ["--enrollment-id", enrPull.id, "--resume", recoveredWorkSessionId, "--no-wait"],
      { client: healthyClient, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(repeatResume.ok, true);
    assert.equal(repeatResume.status, "qualified");
    assert.equal(repeatResume.alreadyQualified, true);
    assert.equal((repeatResume.receipt as { id: string }).id, firstReceiptId);

    // Distinct second legitimate execution with SAME buildId + subjectFingerprint MUST admit a NEW receipt!
    const secondRun = await executeExternalReviewerQualification(
      ["--enrollment-id", enrPull.id, "--agent", workerAgent.name, "--workspace", repoDir, "--no-wait"],
      { client: healthyClient, stateDir, artifactPath: artifactDir },
    );
    const secondWsId = String(secondRun.workSessionId);
    assert.notEqual(secondWsId, recoveredWorkSessionId);
    const settled2 = await settleTwoRoundsOnWorkSession({
      workSessionId: secondWsId,
      enrollmentId: enrPull.id,
      reviewerPrincipalId: "rev-r14",
      connectorIdentity: "chatgpt-r14",
    });
    const completed2 = await executeExternalReviewerQualification(
      [
        "--enrollment-id", enrPull.id,
        "--resume", secondWsId,
        "--obs1", settled2.obs1.id,
        "--obs2", settled2.obs2.id,
        "--no-wait",
      ],
      { client: healthyClient, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(completed2.ok, true);
    const secondReceiptId = (completed2.receipt as { id: string }).id;
    assert.notEqual(
      secondReceiptId,
      firstReceiptId,
      "R14-003: distinct qualification executions sharing build+subject MUST NOT be deduplicated",
    );
  }

  // =========================================================================
  // 4. K-WAKE-R14-004: Corrupted and missing execution journals fail closed;
  //    explicit --reconcile-missing-journal requires proven provenance.
  // =========================================================================
  {
    const healthyClient = makeClient();

    // (a) Missing journal returns { status: "missing" } and --resume fails closed by default
    const missingId = `ws_missing_${randomUUID().slice(0, 8)}`;
    assert.deepEqual(readExternalQualificationJournal(stateDir, missingId), { status: "missing" });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", missingId, "--no-wait"],
          { client: healthyClient, stateDir, artifactPath: artifactDir },
        ),
      /No qualification execution journal found.*--reconcile-missing-journal/i,
      "R14-004: missing journal MUST fail closed without explicit reconciliation",
    );

    // (b) Corrupted JSON journal returns { status: "invalid" } and fails closed
    const corruptId = `extqual_corrupt_${randomUUID().slice(0, 8)}`;
    const corruptPath = join(stateDir, "qualification-executions", `external-reviewer-${corruptId}.json`);
    writeFileSync(corruptPath, "{not valid json", "utf8");
    const corruptRes = readExternalQualificationJournal(stateDir, corruptId);
    assert.equal(corruptRes.status, "invalid");
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", corruptId, "--no-wait"],
          { client: healthyClient, stateDir, artifactPath: artifactDir },
        ),
      /Refusing to resume corrupted qualification journal/i,
      "R14-004: corrupted journal MUST fail closed",
    );
    unlinkSync(corruptPath);

    // (c) Valid journal with mismatched candidateContentSha256 fails closed on resume
    const mismatchId = `extqual_mismatch_${randomUUID().slice(0, 8)}`;
    writeExternalQualificationExecution(stateDir, {
      qualificationId: mismatchId,
      revision: 1,
      deploymentId: depId,
      candidateBuildId: buildId,
      candidateContentSha256: "b".repeat(64),
      expectedToolSurfaceVersion: toolSurfaceVersion,
      expectedSchemaVersion,
      enrollmentId: enrPull.id,
      enrollmentGeneration: enrPull.generation,
      transport: "scheduled_pull",
      agentName: workerAgent.name,
      clientMutationId: `ext-qual:${depId}:${enrPull.id}:${mismatchId}`,
      dispatchPrincipalId: "owner-r14",
      workSessionId: recoveredWorkSessionId,
      status: "awaiting_settlement",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", mismatchId, "--no-wait"],
          { client: healthyClient, stateDir, artifactPath: artifactDir },
        ),
      /candidate digest/i,
      "R14-004: mismatched candidate digest in journal MUST fail closed on resume",
    );
    unlinkSync(join(stateDir, "qualification-executions", `external-reviewer-${mismatchId}.json`));

    // (d) Explicit --reconcile-missing-journal succeeds ONLY for a session with proven qualification task provenance
    const qualJournalPath = join(stateDir, "qualification-executions", `external-reviewer-${recoveredQualificationId}.json`);
    unlinkSync(qualJournalPath);
    assert.deepEqual(readExternalQualificationJournal(stateDir, recoveredWorkSessionId), { status: "missing" });
    const reconciled = await executeExternalReviewerQualification(
      [
        "--enrollment-id", enrPull.id,
        "--resume", recoveredWorkSessionId,
        "--reconcile-missing-journal",
        "--no-wait",
      ],
      { client: healthyClient, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.status, "qualified");
    assert.equal((reconciled.receipt as { id: string }).id, firstReceiptId);

    // Non-qualification work session MUST fail --reconcile-missing-journal
    const nonQualWs = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r14",
      title: "Ordinary unrelated task",
      completionPolicy: "webui_approval_required",
      workflowMode: "kontrol_enforced",
    });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          [
            "--enrollment-id", enrPull.id,
            "--resume", nonQualWs.id,
            "--reconcile-missing-journal",
            "--no-wait",
          ],
          { client: healthyClient, stateDir, artifactPath: artifactDir },
        ),
      /does not match canonical external_reviewer_round_trip qualification task/i,
      "R14-004: --reconcile-missing-journal MUST reject non-qualification work sessions",
    );
  }

  // =========================================================================
  // 5. K-WAKE-R14-005: CLI derives MCP Events receipt subject from verified
  //    execution evidence (exact subscriptionId) even when multiple active
  //    subscriptions exist on the enrollment.
  // =========================================================================
  {
    const evSecrets = new SubscriptionSecretStore(stateDir);
    const evSubs = new ReviewerEventSubscriptionStore(db, enrollments, evSecrets, {
      allowedCallbackHosts: ["127.0.0.1"],
      allowLoopbackHttp: true,
      verifyCallback: async () => true,
    });
    const evEnr = enrollments.create({
      ownerPrincipalId: "owner-r14",
      reviewerPrincipalId: "rev-ev-r14",
      connectorIdentity: "chatgpt-ev-r14",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id, "ws_other_r14"],
      transport: "mcp_events",
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    });

    // Register TWO active subscriptions on the same enrollment!
    const subA = await evSubs.subscribe({
      principalId: "rev-ev-r14",
      connectorIdentity: "chatgpt-ev-r14",
      enrollmentId: evEnr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:49891/r14-sub-a",
      filter: { workspaceIds: [ws.id] },
    });
    assert.equal(subA.ok, true);
    if (!subA.ok) throw new Error("subA");

    const subB = await evSubs.subscribe({
      principalId: "rev-ev-r14",
      connectorIdentity: "chatgpt-ev-r14",
      enrollmentId: evEnr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:49892/r14-sub-b",
      filter: { workspaceIds: ["ws_other_r14"] },
    });
    assert.equal(subB.ok, true);
    if (!subB.ok) throw new Error("subB");

    // Ensure subB has a newer created_at/updated_at so default un-scoped subject lookup picks subB,
    // while actual event delivery uses subA!
    const futureTs = new Date(Date.now() + 60_000).toISOString();
    db.sqlite.prepare("update reviewer_event_subscriptions set created_at = ?, updated_at = ? where id = ?")
      .run(futureTs, futureTs, subB.subscription.id);

    // Transport that delivers ONLY to subA (rejects subB)
    const evTransport = createMcpEventsTransport({
      subscriptions: evSubs,
      fetchImpl: async (url) => {
        if (String(url).includes("r14-sub-a")) {
          return new Response("ok", { status: 200 });
        }
        return new Response("not-delivered", { status: 503 });
      },
    });
    const evBroker = createReviewerInvocationBroker({
      db,
      invocations,
      transports: { mcp_events: evTransport },
    });

    const healthyClient = makeClient();
    const evStart = await executeExternalReviewerQualification(
      ["--enrollment-id", evEnr.id, "--agent", workerAgent.name, "--workspace", repoDir, "--no-wait"],
      { client: healthyClient, stateDir, artifactPath: artifactDir },
    );
    assert.equal(evStart.status, "awaiting_settlement");
    const evWsId = String(evStart.workSessionId);

    const evSettled = await settleTwoRoundsOnWorkSession({
      workSessionId: evWsId,
      enrollmentId: evEnr.id,
      reviewerPrincipalId: "rev-ev-r14",
      connectorIdentity: "chatgpt-ev-r14",
      onInvocationCreated: async (invId) => {
        const res = await evBroker.dispatch(invId);
        assert.equal(res.outcome.status, "accepted");
      },
    });

    const defaultSubj = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId,
      toolSurfaceVersion,
      enrollmentId: evEnr.id,
      stateDir,
      protocol: evSettled.inv1.protocol,
    });
    const subASubj = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId,
      toolSurfaceVersion,
      enrollmentId: evEnr.id,
      stateDir,
      protocol: evSettled.inv1.protocol,
      subscriptionId: subA.subscription.id,
    });
    assert.equal(defaultSubj.ok, true);
    assert.equal(subASubj.ok, true);
    if (!defaultSubj.ok || !subASubj.ok) throw new Error("subject resolution");
    assert.notEqual(
      defaultSubj.fingerprint,
      subASubj.fingerprint,
      "Precondition: default un-scoped subject must differ from subA subject",
    );

    const evCompleted = await executeExternalReviewerQualification(
      [
        "--enrollment-id", evEnr.id,
        "--resume", evWsId,
        "--obs1", evSettled.obs1.id,
        "--obs2", evSettled.obs2.id,
        "--no-wait",
      ],
      { client: healthyClient, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(evCompleted.ok, true, "R14-005: MCP Events qualification must succeed when delivered over non-default subscription");
    assert.equal(evCompleted.status, "qualified");
    assert.equal(
      (evCompleted.receipt as { subjectFingerprint: string }).subjectFingerprint,
      subASubj.fingerprint,
      "R14-005: admitted receipt subjectFingerprint MUST match verified delivering subscription subA",
    );
  }

  db.close();
  console.log("round14-qualification-hardening.test.ts: PASS");
} finally {
  if (prevKontrolBuildId === undefined) delete process.env.KONTROL_BUILD_ID;
  else process.env.KONTROL_BUILD_ID = prevKontrolBuildId;
  if (prevStateDir === undefined) delete process.env.KONTROL_STATE_DIR;
  else process.env.KONTROL_STATE_DIR = prevStateDir;
  if (prevRoots === undefined) delete process.env.KONTROL_ALLOWED_ROOTS;
  else process.env.KONTROL_ALLOWED_ROOTS = prevRoots;
  if (prevSecret === undefined) delete process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
  else process.env.KONTROL_TUNNEL_REVIEWER_SECRET = prevSecret;
  if (prevOAuthToken === undefined) delete process.env.KONTROL_OAUTH_OWNER_TOKEN;
  else process.env.KONTROL_OAUTH_OWNER_TOKEN = prevOAuthToken;
  if (prevToolSurf === undefined) delete process.env.KONTROL_TOOL_SURFACE_VERSION;
  else process.env.KONTROL_TOOL_SURFACE_VERSION = prevToolSurf;
  if (mockWorker) await mockWorker.close();
  rmSync(tmpRoot, { recursive: true, force: true });
}
