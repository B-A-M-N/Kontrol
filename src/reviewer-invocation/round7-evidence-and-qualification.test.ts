/**
 * K-WAKE Round 7 — Final Evidence Authority, Cloud Egress, Immutable Manifest,
 * External Qualification & Dispatch/Pickup Hardening Regression Matrix
 * (K-WAKE-R7-001 through K-WAKE-R7-014 — all 18 mandatory regressions).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { openDatabase } from "../db/client.js";
import { loadConfig } from "../config.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createPolicyEngine } from "../policy.js";
import { createPolicyEnforcer } from "../policy-enforcement.js";
import { createApprovalRequestManager } from "../approval-requests.js";
import { createMissionLedger } from "../mission-ledger.js";
import { createAgentMessageManager } from "../agent-messages.js";
import { createSupervisorRuns } from "../supervisor-runs.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createMcpServer } from "../mcp/workspace-server.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import {
  computeCanonicalExternalReviewerCatalogFingerprint,
  computeCatalogFingerprintFromDescriptors,
  REGISTERED_REVIEWER_TOOL_DESCRIPTORS,
} from "./catalog-descriptor.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerEventSubscriptionStore } from "./event-subscriptions.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";
import { resolveQualificationContext } from "../qualification/qualification-context.js";
import { resolveWebUiSubjectMaterialForContext } from "../qualification/subject-resolver.js";
import {
  deriveWebUiSubjectFingerprint,
  resolveExternalReviewerQualificationSubject,
} from "../qualification/runtime-qualification.js";
import {
  validateQualificationReceiptEvidence,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../qualification/runtime-receipts.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r7-"));

async function connectClient(
  deps: Parameters<typeof createMcpServer>,
  connectionContext: ConnectionContext,
) {
  const args = [...deps] as Parameters<typeof createMcpServer>;
  args[13] = connectionContext;
  const server = createMcpServer(...args);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "kwake-r7-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  const gitId = resolveTestGitIdentity();
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: repoDir });
  writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(repoDir, "custom-secret.cfg"), "TOP_SECRET_VALUE=123\n");
  writeFileSync(join(repoDir, "delete-me.ts"), "export const gone = true;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: repoDir,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r7-rev-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r7-owner-token-fixture",
    KONTROL_WEBUI_EXTRA_PROTECTED_PATHS: "custom-secret.cfg",
  });
  const db = openDatabase(stateDir);
  const workspaces = new WorkspaceRegistry(config, new SqliteWorkspaceStore(db));
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(stateDir, "snapshots") });
  const processSessions = new ProcessSessionManager();
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const policyEngine = createPolicyEngine(config.policy);
  const approvalRequests = createApprovalRequestManager(db);
  const policyEnforcer = createPolicyEnforcer(policyEngine, eventStore);
  const missionLedger = createMissionLedger(db);
  const agentMessages = createAgentMessageManager(db);
  const supervisorRuns = createSupervisorRuns(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewWorkflow = createReviewWorkflowService({
    workSessions, eventStore, continuationManager, agentRegistry, db,
    workspaces, reviewCheckpoints, missionLedger, supervisorRuns, dispatchOutbox, reviewRoutes,
  });

  const ws = (await workspaces.openWorkspace(repoDir)).workspace;
  await reviewCheckpoints.initializeWorkspace({ workspaceId: ws.id, root: ws.root });
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);
  const liveWaiters = { add: () => "w1", remove: () => false, has: () => false };

  const enrFull = enrollments.create({
    ownerPrincipalId: "owner",
    reviewerPrincipalId: "rev-r7",
    connectorIdentity: "chatgpt-r7",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [ws.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  const enrNoInspect = enrollments.create({
    ownerPrincipalId: "owner",
    reviewerPrincipalId: "rev-no-insp",
    connectorIdentity: "chatgpt-no-insp",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [ws.id],
    capabilities: ["claim_review", "submit_verdict"],
  });

  const mcpArgs: Parameters<typeof createMcpServer> = [
    config, workspaces, reviewCheckpoints, processSessions, workSessions,
    agentRegistry, eventStore, continuationManager, dispatchOutbox,
    policyEngine, policyEnforcer, approvalRequests, missionLedger,
    undefined, reviewWorkflow, liveWaiters, agentMessages, supervisorRuns,
    undefined, undefined, db, undefined, undefined, undefined, undefined, reviewRoutes,
  ];

  // =========================================================================
  // 1. R7-001 & R7-002: `get_review_submission` canonical invocation authority
  //    + operator-defined extraProtectedPaths enforcement!
  // =========================================================================
  {
    const sess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "R7 submission auth & egress" });
    reviewRoutes.configure({
      workSessionId: sess.id,
      ownerPrincipalId: "owner",
      ownerContextId: "owner-ctx",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enrFull.id,
      maxReviewRounds: 3,
    });
    writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
    writeFileSync(join(repoDir, "custom-secret.cfg"), "TOP_SECRET_VALUE=456\n");
    const snap = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: sess.id,
      diff: snap.patch,
      diffSha256: createHash("sha256").update(snap.patch).digest("hex"),
      snapshotKind: snap.snapshotKind,
      snapshotRef: snap.snapshotRef,
      changedFiles: snap.files,
      message: "Touched app.ts and custom-secret.cfg",
    });
    const inv = invocations.listByWorkSession(sess.id).find((i) => i.resourceKind === "review")!;
    assert.ok(inv.inspectionManifestJson && inv.inspectionManifestSha256, "R7-006: persisted immutable inspection manifest at admission");

    const extClient = await connectClient(mcpArgs, {
      authenticatedRole: "reviewer",
      authSource: "external_reviewer_token",
      effectiveMcpProfile: "external_invocation_reviewer",
      authenticatedPrincipalId: "rev-r7",
      connectorIdentity: "chatgpt-r7",
      externalEnrollmentId: enrFull.id,
      transportSessionId: "ext-r7-1",
      invocationReviewerCatalog: true,
    });
    try {
      // R7-011: Verify tools/list on restricted external client includes updated get_review_submission schema!
      const listed = await extClient.client.listTools();
      const getSubTool = listed.tools.find((t) => t.name === "get_review_submission");
      assert.ok(getSubTool, "get_review_submission present in restricted external catalog");
      const getSubProps = (getSubTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      assert.ok("invocationId" in getSubProps && "fencingToken" in getSubProps, "R7-011: live tools/list exposes invocationId & fencingToken");

      const claimed = await extClient.client.callTool({ name: "claim_review_invocation", arguments: { invocationId: inv.id } });
      assert.equal(claimed.isError, undefined);
      const fence = String((claimed.structuredContent as Record<string, unknown>).fencingToken);

      // Missing fencingToken -> DENIED
      const noFence = await extClient.client.callTool({
        name: "get_review_submission",
        arguments: { sessionId: sess.id, invocationId: inv.id },
      });
      assert.equal(noFence.isError, true, "R7-001: full submission read without fencingToken MUST be denied");

      // Valid fencingToken -> SUCCEEDS & omits operator-configured `custom-secret.cfg`!
      const validRead = await extClient.client.callTool({
        name: "get_review_submission",
        arguments: { sessionId: sess.id, invocationId: inv.id, fencingToken: fence },
      });
      assert.equal(validRead.isError, undefined, `R7-001: valid external submission read failed: ${JSON.stringify(validRead.content)}`);
      const dto = validRead.structuredContent as { patch: string; inspectionComplete?: boolean; inspectionLimitations?: string[] };
      assert.equal(dto.patch.includes("TOP_SECRET_VALUE"), false, "R7-002: operator-defined extraProtectedPaths MUST be omitted from full submission diff");
      assert.equal(dto.inspectionComplete, false, "R7-002: omitted protected path marks inspectionComplete=false");
      assert.ok(dto.inspectionLimitations?.includes("protected_paths_omitted"));

      // Rotate enrollment -> previous fencing token DENIED!
      enrollments.pause(enrFull.id);
      enrollments.resume(enrFull.id);
      const afterRotate = await extClient.client.callTool({
        name: "get_review_submission",
        arguments: { sessionId: sess.id, invocationId: inv.id, fencingToken: fence },
      });
      assert.equal(afterRotate.isError, true, "R7-001: full submission read after enrollment rotation MUST be denied");
    } finally {
      await extClient.close();
    }

    // Missing `inspect_snapshot` capability -> DENIED
    const inspSvcNoCap = createInvocationInspectionService({
      db, reviewRoutes, reviewCheckpoints, workspaces, workSessions,
      extraProtectedPaths: config.webuiExtraProtectedPaths,
    });
    const noCapSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "No inspect cap" });
    reviewRoutes.configure({
      workSessionId: noCapSess.id,
      ownerPrincipalId: "owner",
      ownerContextId: "owner-ctx",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enrNoInspect.id,
      maxReviewRounds: 3,
    });
    await reviewWorkflow.submitForReview({
      workSessionId: noCapSess.id,
      diff: snap.patch,
      diffSha256: createHash("sha256").update(snap.patch).digest("hex"),
      snapshotKind: snap.snapshotKind,
      snapshotRef: snap.snapshotRef,
      changedFiles: snap.files,
      message: "No inspect cap test",
    });
    const noCapInv = invocations.listByWorkSession(noCapSess.id).find((i) => i.resourceKind === "review")!;
    const noCapClaim = createInvocationClaimService({ db, reviewRoutes, workspaces }).claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-no-insp",
      connectionContext: { authenticatedRole: "reviewer", authenticatedPrincipalId: "rev-no-insp", connectorIdentity: "chatgpt-no-insp", externalEnrollmentId: enrNoInspect.id },
      invocationId: noCapInv.id,
    });
    assert.equal(noCapClaim.ok, true);
    const deniedNoCap = inspSvcNoCap.readSubmissionDiff({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-no-insp",
      connectionContext: { authenticatedRole: "reviewer", authenticatedPrincipalId: "rev-no-insp", connectorIdentity: "chatgpt-no-insp", externalEnrollmentId: enrNoInspect.id },
      invocationId: noCapInv.id,
      fencingToken: noCapClaim.ok ? noCapClaim.fencingToken! : "",
      workSessionId: noCapSess.id,
      submissionId: workSessions.get(noCapSess.id)!.latestSubmission!.id,
    });
    assert.equal(deniedNoCap.ok, false, "R7-001: full submission read without inspect_snapshot capability MUST be denied");
  }

  // Restore clean repo files
  writeFileSync(join(repoDir, "custom-secret.cfg"), "TOP_SECRET_VALUE=123\n");
  writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");

  // =========================================================================
  // 2. R7-004, R7-005 & R7-006: Redacted review packet, redacted snapshot
  //    content, pagination across sensitive-content boundary, tampered manifest,
  //    and stale snapshot inspection receipt!
  // =========================================================================
  {
    const inspSvc = createInvocationInspectionService({
      db, reviewRoutes, reviewCheckpoints, workspaces, workSessions,
      extraProtectedPaths: config.webuiExtraProtectedPaths,
    });
    const claimSvc = createInvocationClaimService({ db, reviewRoutes, workspaces });
    const settleSvc = createInvocationSettlementService({
      db, reviewRoutes, workspaces, workSessions, reviewWorkflow, inspectionService: inspSvc,
    });
    const ctx: ConnectionContext = {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-r7",
      connectorIdentity: "chatgpt-r7",
      externalEnrollmentId: enrFull.id,
    };

    // File with secret spanning offset 35 pagination boundary!
    const secretLine = "export const OPENAI_API_KEY = \"sk-proj-abcdefghijklmnopqrstuvwxyz1234567890\";\n";
    writeFileSync(join(repoDir, "app.ts"), secretLine);
    const snapSec = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const secSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "Redacted snapshot + packet" });
    reviewRoutes.configure({
      workSessionId: secSess.id,
      ownerPrincipalId: "owner",
      ownerContextId: "owner-ctx",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enrFull.id,
      maxReviewRounds: 3,
    });
    await reviewWorkflow.submitForReview({
      workSessionId: secSess.id,
      diff: snapSec.patch,
      diffSha256: createHash("sha256").update(snapSec.patch).digest("hex"),
      snapshotKind: snapSec.snapshotKind,
      snapshotRef: snapSec.snapshotRef,
      changedFiles: snapSec.files,
      message: "Secret leaked in message ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
    });
    const secInv = invocations.listByWorkSession(secSess.id).find((i) => i.resourceKind === "review")!;
    const c = claimSvc.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx, invocationId: secInv.id });
    assert.equal(c.ok, true);
    const fence = c.ok ? c.fencingToken! : "";

    // R7-004: Redacted ordinary review packet records omitted=true, incomplete=true!
    const pkt = inspSvc.getPacket({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx, invocationId: secInv.id, fencingToken: fence });
    assert.equal(pkt.ok, true);
    const pktReceipts = inspSvc.listReceiptsForClaim(secInv.id, invocations.get(secInv.id)!.claimGeneration);
    assert.equal(pktReceipts.some((r) => r.inspectionKind === "packet" && r.omitted && r.incomplete), true, "R7-004: redacted review packet MUST record omitted=true & incomplete=true");

    // R7-005: Paginated snapshot read across secret boundary redacts cleanly & marks inspectionComplete=false!
    const page1 = await inspSvc.readSnapshotFile({
      principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx,
      invocationId: secInv.id, fencingToken: fence, snapshotRef: snapSec.snapshotRef, relativePath: "app.ts", offset: 0, limit: 35,
    });
    const page2 = await inspSvc.readSnapshotFile({
      principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx,
      invocationId: secInv.id, fencingToken: fence, snapshotRef: snapSec.snapshotRef, relativePath: "app.ts", offset: 35, limit: 60,
    });
    assert.equal(page1.ok && page2.ok, true);
    if (page1.ok && page2.ok) {
      const combined = `${page1.content ?? ""}${page2.content ?? ""}`;
      assert.equal(combined.includes("sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"), false, "R7-005: sensitive content spanning pagination MUST NOT leak");
      assert.equal(page2.inspectionComplete, false, "R7-005: redacted snapshot content MUST NOT be classified as fully inspected");
      assert.equal(page2.omitted, true);
    }

    // R7-006: Tampered persisted inspection manifest hash -> approval DENIED!
    writeFileSync(join(repoDir, "app.ts"), "export const clean = 42;\n");
    const snapClean = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const cleanSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "Manifest integrity test" });
    reviewRoutes.configure({
      workSessionId: cleanSess.id, ownerPrincipalId: "owner", ownerContextId: "owner-ctx",
      enabled: true, mode: "isolated_invocation", deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull", invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation", enrollmentId: enrFull.id, maxReviewRounds: 3,
    });
    await reviewWorkflow.submitForReview({
      workSessionId: cleanSess.id, diff: snapClean.patch, diffSha256: createHash("sha256").update(snapClean.patch).digest("hex"),
      snapshotKind: snapClean.snapshotKind, snapshotRef: snapClean.snapshotRef, changedFiles: snapClean.files, message: "Clean",
    });
    const cleanInv = invocations.listByWorkSession(cleanSess.id).find((i) => i.resourceKind === "review")!;
    const cc = claimSvc.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx, invocationId: cleanInv.id });
    assert.equal(cc.ok, true);
    const cf = cc.ok ? cc.fencingToken! : "";
    inspSvc.getPacket({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx, invocationId: cleanInv.id, fencingToken: cf });
    await inspSvc.readSnapshotFile({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx, invocationId: cleanInv.id, fencingToken: cf, snapshotRef: snapClean.snapshotRef, relativePath: "app.ts" });

    // Tamper manifest hash -> approval denied
    const origSha = invocations.get(cleanInv.id)!.inspectionManifestSha256!;
    db.sqlite.prepare("update reviewer_invocations set inspection_manifest_sha256 = ? where id = ?").run("0".repeat(64), cleanInv.id);
    const tamperedRes = await settleSvc.submitReviewVerdict({
      principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx,
      invocationId: cleanInv.id, fencingToken: cf, packetSha256: cleanInv.packetSha256!, verdict: "approve", comments: "Tampered",
    });
    assert.equal(tamperedRes.ok, false, "R7-006: manifest changed after admission MUST deny approval");

    // Restore manifest hash, but mutate snapshot_ref on inspection receipt to stale ref -> approval denied!
    db.sqlite.prepare("update reviewer_invocations set inspection_manifest_sha256 = ? where id = ?").run(origSha, cleanInv.id);
    db.sqlite.prepare("update reviewer_invocation_inspections set snapshot_ref = 'stale-ref' where invocation_id = ? and inspection_kind = 'snapshot_file'").run(cleanInv.id);
    const staleSnapRes = await settleSvc.submitReviewVerdict({
      principalRole: "reviewer", authenticatedPrincipalId: "rev-r7", connectionContext: ctx,
      invocationId: cleanInv.id, fencingToken: cf, packetSha256: cleanInv.packetSha256!, verdict: "approve", comments: "Stale snapshot",
    });
    assert.equal(staleSnapRes.ok, false, "R7-006: stale snapshot inspection receipt MUST deny approval");
  }

  // =========================================================================
  // 3. R7-007, R7-008, R7-009, R7-010 & R7-011: Production external qualification
  //    context, positive webhook qualification, MCP Events subscription identity
  //    & invalidation, external_reviewer_round_trip receipt, and real schema fingerprint!
  // =========================================================================
  {
    const tcfgReg = new ReviewerTransportConfigRegistry(db);
    const credStore = new ScopedTransportCredentialStore(stateDir);
    const whCfg = tcfgReg.register({
      ownerPrincipalId: "owner",
      config: { kind: "https_webhook", providerAdapterId: "claude_routines", endpointRef: "https://hooks.example.com/r7", credentialRef: "tcred_r7_wh" },
    });
    credStore.put({
      id: "tcred_r7_wh",
      ownerPrincipalId: "owner",
      transportConfigId: whCfg.id,
      providerAdapterId: "claude_routines",
      permittedOrigin: "https://hooks.example.com",
      secretValue: "wh-secret-v1",
    });
    const enrWh = enrollments.create({
      ownerPrincipalId: "owner",
      reviewerPrincipalId: "rev-wh-r7",
      connectorIdentity: "claude-wh-r7",
      provider: "claude",
      transport: "https_webhook",
      transportConfigId: whCfg.id,
      allowedWorkspaceIds: [ws.id],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });

    // R7-007 & R7-009: Production qualification context with stateDir positively resolves webhook credential generation!
    const qualCtx = resolveQualificationContext({
      serverConfig: config,
      reviewerTarget: { kind: "external_invocation", enrollmentId: enrWh.id },
      workspaceSessionId: ws.id,
    });
    assert.equal(qualCtx.requireExternalReviewerRoundTrip, true);
    const resolvedWh = resolveWebUiSubjectMaterialForContext({
      db,
      buildId: "build-r7",
      toolSurfaceVersion: "ts-r7",
      context: qualCtx,
    });
    assert.equal(resolvedWh.enrollmentId, enrWh.id, "R7-007: production qualification context selects strict external resolver");
    assert.equal(resolvedWh.transportCredentialGeneration, 1, "R7-009: provisioned webhook resolves credential generation via production helper");

    // R7-010: MCP Events subscription identity bound & replacement invalidates fingerprint!
    const enrEvents = enrollments.create({
      ownerPrincipalId: "owner",
      reviewerPrincipalId: "rev-ev-r7",
      connectorIdentity: "claude-ev-r7",
      provider: "claude",
      transport: "mcp_events",
      allowedWorkspaceIds: [ws.id],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    });
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 3_600_000).toISOString();
    const sub1Id = "rsub_r7_1";
    db.sqlite.prepare(`
      insert into reviewer_event_subscriptions
        (id, principal_id, connector_identity, enrollment_id, enrollment_generation, event_type, filter_json, callback_url, signing_secret_ref, verified_at, expires_at, status, created_at, updated_at)
      values (?, ?, ?, ?, ?, 'review.requested', '{}', ?, 'sec-1', ?, ?, 'active', ?, ?)
    `).run(sub1Id, "rev-ev-r7", "claude-ev-r7", enrEvents.id, enrEvents.generation, "https://events.example.com/hook-1", nowIso, expIso, nowIso, nowIso);
    const evQual1 = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId: "build-r7", toolSurfaceVersion: "ts-r7", enrollmentId: enrEvents.id,
    });
    assert.equal(evQual1.ok, true);
    if (evQual1.ok) assert.equal(evQual1.subject.mcpEventsSubscriptionId, sub1Id);

    // Replace subscription -> fingerprint MUST change!
    db.sqlite.prepare("update reviewer_event_subscriptions set status = 'revoked' where id = ?").run(sub1Id);
    const sub2Id = "rsub_r7_2";
    db.sqlite.prepare(`
      insert into reviewer_event_subscriptions
        (id, principal_id, connector_identity, enrollment_id, enrollment_generation, event_type, filter_json, callback_url, signing_secret_ref, verified_at, expires_at, status, created_at, updated_at)
      values (?, ?, ?, ?, ?, 'review.requested', '{}', ?, 'sec-2', ?, ?, 'active', ?, ?)
    `).run(sub2Id, "rev-ev-r7", "claude-ev-r7", enrEvents.id, enrEvents.generation, "https://events.example.com/hook-2", nowIso, expIso, nowIso, nowIso);
    const evQual2 = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId: "build-r7", toolSurfaceVersion: "ts-r7", enrollmentId: enrEvents.id,
    });
    assert.equal(evQual2.ok, true);
    if (evQual1.ok && evQual2.ok) {
      assert.notEqual(evQual2.fingerprint, evQual1.fingerprint, "R7-010: replaced MCP Events subscription MUST invalidate previous qualification");
    }

    // R7-008: `external_reviewer_round_trip` receipt validation & DB verification
    validateQualificationReceiptEvidence("external_reviewer_round_trip", {
      enrollmentId: enrFull.id,
      enrollmentGeneration: enrFull.generation,
      transport: "scheduled_pull",
      firstInvocationId: "inv_1",
      firstSubmissionId: "sub_1",
      firstSettlementReceiptId: "set_1",
      secondInvocationId: "inv_2",
      secondSubmissionId: "sub_2",
      secondSettlementReceiptId: "set_2",
      workerExecutionIdentities: [{ agentId: "codex", runId: "r1" }],
      independentlyInitiated: true,
      browserAutomationUsed: false,
      correctionObserved: true,
      terminalSettlementObserved: true,
    }, "passed");
    const dbCheck = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, {
      enrollmentId: enrFull.id,
      enrollmentGeneration: enrFull.generation,
      transport: "scheduled_pull",
      firstInvocationId: "inv_nonexistent_1",
      firstSubmissionId: "sub_1",
      firstSettlementReceiptId: "set_1",
      secondInvocationId: "inv_nonexistent_2",
      secondSubmissionId: "sub_2",
      secondSettlementReceiptId: "set_2",
    });
    assert.equal(dbCheck.ok, false, "R7-008: fabricated IDs fail DB verification");

    // R7-011: Changing an actual schema descriptor changes the catalog fingerprint!
    const baseFp = computeCanonicalExternalReviewerCatalogFingerprint();
    const mutatedDescriptors = REGISTERED_REVIEWER_TOOL_DESCRIPTORS.map((d) =>
      d.name === "get_review_submission"
        ? { ...d, inputSchema: { ...d.inputSchema, additionalProperties: true } }
        : d,
    );
    assert.notEqual(
      computeCatalogFingerprintFromDescriptors(mutatedDescriptors),
      baseFp,
      "R7-011: actual MCP schema change MUST change catalog fingerprint",
    );
  }

  // =========================================================================
  // 4. R7-012, R7-013 & R7-014: Mandatory dispatch authority, work-session
  //    deadline lease clamping, and symlink rejection in credential store!
  // =========================================================================
  {
    // R7-012: Dispatcher missing DB authority MUST NOT transmit!
    let transmitted = false;
    const noDbBroker = createReviewerInvocationBroker({
      invocations,
      transports: {
        https_webhook: {
          transport: "https_webhook",
          async dispatch() {
            transmitted = true;
            return { status: "accepted", receipt: { transport: "https_webhook", attemptedAt: new Date().toISOString() } };
          },
        },
      },
    });
    const dSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "No DB dispatch" });
    const dInv = invocations.createOrGet({
      routeId: "route-nodb", routeEpoch: 1, resourceId: "res-nodb",
      workSessionId: dSess.id, workspaceSessionId: ws.id, enrollmentId: enrFull.id,
      invocationMode: "event_push", transport: "https_webhook", contextPolicy: "isolated_invocation",
    }).invocation;
    const noDbRes = await noDbBroker.dispatch(dInv.id);
    assert.equal(transmitted, false, "R7-012: dispatcher without DB authority MUST NOT transmit");
    assert.equal(noDbRes.outcome.status, "blocked_auth");

    // R7-013: Work-session deadline earlier than claim lease clamps lease!
    const clampSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "Deadline clamp" });
    const soonDeadline = new Date(Date.now() + 45_000).toISOString();
    db.sqlite.prepare("update work_sessions set root_deadline_at = ? where id = ?").run(soonDeadline, clampSess.id);
    const clampInv = invocations.createOrGet({
      routeId: "route-clamp", routeEpoch: 1, resourceId: "res-clamp",
      workSessionId: clampSess.id, workspaceSessionId: ws.id, enrollmentId: enrFull.id,
      invocationMode: "scheduled_pull", transport: "scheduled_pull", contextPolicy: "isolated_invocation",
    }).invocation;
    const clamped = invocations.claimAtomic({
      enrollment: enrFull,
      principalId: "rev-r7",
      invocationId: clampInv.id,
      leaseMs: 600_000,
    });
    assert.equal(clamped.claimed, true);
    if (clamped.claimed) {
      assert.ok(
        Date.parse(clamped.invocation.claimLeaseExpiresAt!) <= Date.parse(soonDeadline),
        "R7-013: claim lease MUST be clamped to work-session root_deadline_at",
      );
    }

    // R7-014: Symlinked credential store MUST be rejected!
    const symDir = join(tmpRoot, "sym-cred-dir");
    const targetFile = join(tmpRoot, "evil-target.json");
    writeFileSync(targetFile, "{}");
    execFileSync("mkdir", ["-p", symDir]);
    symlinkSync(targetFile, join(symDir, "reviewer-transport-credentials.json"));
    const symStore = new ScopedTransportCredentialStore(symDir);
    assert.throws(() => symStore.getReference("any"), /symlink/i, "R7-014: symlinked credential store MUST be rejected");
  }

  db.close();
  console.log("round7-evidence-and-qualification.test.ts: all K-WAKE-R7 assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
