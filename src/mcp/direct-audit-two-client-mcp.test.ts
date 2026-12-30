// Enforcement-audit regression cases 1/2: a direct audit's session binding
// survives an MCP transport reconnect, and a foreign conversation can never
// adopt another conversation's audit. Real MCP transports over
// registerWorkResultTools (the module that owns begin/reattach_direct_audit)
// with real durable stores; no mocked evaluator inputs.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { registerWorkResultTools } from "../bridge/work-result-tools.js";
import { registerEventTools } from "../bridge/event-tools.js";
import { openDatabase } from "../db/client.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createContinuationManager } from "../continuation.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { readBoundDirectAuditReport } from "../mission/direct-audit-receipt.js";
import { auditFindingSchema, directAuditFindingDescription } from "../mission/audit-report.js";
import { createWorkSessionManager } from "../work-sessions/index.js";
import { createEventStore } from "../event-log.js";
import { createMissionLedger } from "../mission-ledger.js";
import { verifyMissionSubmission } from "../mission-verifier.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { loadConfig } from "../config.js";
import type { BridgeConfig } from "../bridge/context.js";

const temp = await mkdtemp(join(tmpdir(), "kontrol-direct-audit-mcp-"));
const root = join(temp, "source");
try {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "root instructions\n");
  await writeFile(join(root, "src", "alpha.ts"), "export const alpha = 1;\n");
  await writeFile(join(root, "src", "beta.ts"), "export const beta = 2;\n");

  const config = loadConfig({
    KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-hermetic-config-")),
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_WORKTREE_ROOT: join(root, ".kontrol", "worktrees"),
    KONTROL_AGENT_DIR: join(root, ".pi", "agent"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "true",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
    KONTROL_TOOL_MODE: "full",
    PORT: "1",
  });
  const db = openDatabase(join(temp, "state"));
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(temp, "snapshots") });
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const workspaces = new WorkspaceRegistry(config);
  const opened = await workspaces.openWorkspace({ path: root, mode: "checkout" });
  const workspaceId = opened.workspace.id;
  // Seed the durable workspace_sessions row as active, as the server does on
  // open_workspace; the session store refuses work sessions for non-active
  // workspaces.
  db.sqlite
    .prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')",
    )
    .run(workspaceId, root);

  const agentRegistry = createAgentRegistryManager(db);
  const continuationManager = createContinuationManager(db);
  const missionLedger = createMissionLedger(db);
  let duringCheckpointCoverage: (() => void | Promise<void>) | undefined;
  const workflowCheckpoints = {
    ...reviewCheckpoints,
    async checkpointCoverage(input: Parameters<typeof reviewCheckpoints.checkpointCoverage>[0]) {
      const hook = duringCheckpointCoverage;
      duringCheckpointCoverage = undefined;
      await hook?.();
      return reviewCheckpoints.checkpointCoverage(input);
    },
  };
  const reviewWorkflow = createReviewWorkflowService({
    workSessions, agentRegistry, continuationManager, eventStore, db, workspaces,
    reviewCheckpoints: workflowCheckpoints, missionLedger,
  });

  function auditServer(name: string, principalId: string) {
    const bridgeConfig = {
      db,
      workspaces,
      workSessions,
      eventStore,
      reviewWorkflow,
      reviewCheckpoints,
      missionLedger,
      agentRegistry,
      principalRole: "reviewer",
      principalId,
      connectionContext: {
        transportSessionId: name,
        mcpSessionId: name,
        conversationId: name,
        authenticatedPrincipalId: principalId,
        authenticatedRole: "reviewer",
      },
      connectionMcpSessionId: name,
    } as unknown as BridgeConfig;
    const server = new McpServer({ name, version: "1.0.0" });
    registerWorkResultTools(server, bridgeConfig);
    registerEventTools(server, bridgeConfig);
    const client = new Client({ name, version: "1.0.0" });
    return { server, client, transport: name };
  }

  const auditor = auditServer("transport-auditor", "principal-auditor");
  const auditorReconnect = auditServer("transport-auditor-reconnect", "principal-auditor");
  const foreign = auditServer("transport-foreign", "principal-foreign");

  async function connect(tab: ReturnType<typeof auditServer>) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([tab.server.connect(serverTransport), tab.client.connect(clientTransport)]);
  }
  await Promise.all([connect(auditor), connect(auditorReconnect), connect(foreign)]);

  try {
    // A consumed contradictory event must not turn an unsettled result into success.
    const settled = workSessions.create({
      workspaceSessionId: workspaceId, submittedBy: "fixture", principalId: "principal-auditor",
      completionPolicy: "agent_completion",
    });
    workSessions.updateStatus(settled.id, "completed");
    const conflict = eventStore.appendEvent({ type: "agent.run.failed", sessionId: settled.id, payload: {} });
    const result = await auditor.client.callTool({ name: "get_work_result", arguments: { sessionId: settled.id } });
    const projected = (result.structuredContent as { outcome: { successful: boolean; reconciliationRequired?: boolean } }).outcome;
    assert.equal(projected.successful, false);
    assert.equal(projected.reconciliationRequired, true);
    for (const afterSeq of [0, conflict.seq, conflict.seq + 5]) {
      const wait = await auditor.client.callTool({ name: "await_work_session_terminal", arguments: { sessionId: settled.id, afterSeq, timeoutMs: 0 } });
      const observed = wait.structuredContent as { successful: boolean; reconciliationRequired?: boolean; eventObserved: boolean; nextSeq: number };
      assert.equal(observed.successful, projected.successful, "cursor must not change logical settlement");
      assert.equal(observed.reconciliationRequired, true);
      assert.equal(observed.eventObserved, afterSeq < conflict.seq);
      assert.equal(observed.nextSeq, Math.max(afterSeq, conflict.seq));
    }
    // A reviewed worker's later attempt-completion event is not approval
    // and cannot hide a conflicting logical failure from either projection.
    const reviewed = workSessions.create({
      workspaceSessionId: workspaceId, submittedBy: "fixture", principalId: "principal-auditor",
      completionPolicy: "reviewer_approval_required",
    });
    workSessions.updateStatus(reviewed.id, "approved");
    eventStore.appendEvent({ type: "agent.run.failed", sessionId: reviewed.id, payload: {} });
    const laterTurn = eventStore.appendEvent({ type: "agent.run.completed", sessionId: reviewed.id, payload: {} });
    const reviewedResult = await auditor.client.callTool({ name: "get_work_result", arguments: { sessionId: reviewed.id } });
    assert.equal((reviewedResult.structuredContent as { outcome: { successful: boolean } }).outcome.successful, false);
    const reviewedWait = await auditor.client.callTool({ name: "await_work_session_terminal", arguments: { sessionId: reviewed.id, afterSeq: laterTurn.seq, timeoutMs: 0 } });
    assert.equal((reviewedWait.structuredContent as { successful: boolean; reconciliationRequired: boolean }).successful, false);
    assert.equal((reviewedWait.structuredContent as { reconciliationRequired: boolean }).reconciliationRequired, true);
    const sleeping = workSessions.create({
      workspaceSessionId: workspaceId, submittedBy: "fixture", principalId: "principal-auditor",
      completionPolicy: "agent_completion",
    });
    eventStore.appendEvent({ type: "agent.run.completed", sessionId: sleeping.id, payload: {} });
    const sleepingWait = await auditor.client.callTool({ name: "await_work_session_terminal", arguments: { sessionId: sleeping.id, timeoutMs: 0 } });
    assert.equal((sleepingWait.structuredContent as { terminal: boolean }).terminal, false, "a turn event does not settle an open session");
    const begun = await auditor.client.callTool({
      name: "begin_direct_audit",
      arguments: {
        workspaceId,
        task: "Audit src/ for exported constants.",
        requiredComponents: ["src/"],
      },
    });
    const sessionId = (begun.structuredContent as { sessionId?: string }).sessionId;
    assert.ok(typeof sessionId === "string", "begin_direct_audit creates a durable audit session");

    // P0-01: the audit session is bound to THIS transport, so the tool
    // envelope attributes subsequent inspection telemetry to the audit.
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-auditor"),
      sessionId,
      "the creating transport's active session is the audit",
    );
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-foreign"),
      undefined,
      "no other transport inherits the audit binding",
    );

    // A foreign conversation cannot adopt the audit.
    const foreignReattach = await foreign.client.callTool({ name: "reattach_direct_audit", arguments: { sessionId } });
    assert.equal(foreignReattach.isError, true, "a foreign principal can never reattach the audit");    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-foreign"),
      undefined,
      "a rejected reattach leaves no active-session binding",
    );

    // Reconnect: a fresh transport for the SAME principal reattaches
    // explicitly; afterwards that transport's telemetry attributes to the
    // same audit.
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-auditor-reconnect"),
      undefined,
      "a new transport starts unbound",
    );

    // P1: finalization requires the structured findings array — both in the
    // advertised MCP JSON schema and at runtime.
    const auditTools = await auditor.client.listTools();
    const completeTool = auditTools.tools.find((tool) => tool.name === "complete_direct_audit");
    assert.ok(completeTool, "complete_direct_audit must be listed");
    const completeRequired = Array.isArray((completeTool.inputSchema as { required?: unknown })?.required)
      ? (completeTool.inputSchema as { required: string[] }).required
      : [];
    assert.ok(completeRequired.includes("findings"), "complete_direct_audit inputSchema must declare findings as required");

    const withoutFindings = await auditor.client.callTool({
      name: "complete_direct_audit",
      arguments: { sessionId, reportSummary: "Audit complete." },
    });
    assert.equal(withoutFindings.isError, true, "a finalization without the findings array is refused");
    assert.match(
      (withoutFindings.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("\n"),
      /findings/,
    );
    const malformedFindings = await auditor.client.callTool({
      name: "complete_direct_audit",
      arguments: { sessionId, reportSummary: "Audit complete.", findings: [{ id: "bad-only-id" }] },
    });
    assert.equal(malformedFindings.isError, true, "malformed findings must be rejected by the schema");
    const reattached = await auditorReconnect.client.callTool({ name: "reattach_direct_audit", arguments: { sessionId } });
    assert.equal(reattached.isError, undefined, "a fresh transport for the same principal reattaches");
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-auditor-reconnect"),
      sessionId,
      "the reattached transport now attributes telemetry to the same audit",
    );

    const initialSourceRef = workSessions.get(sessionId)?.taskContract?.auditSource?.ref;
    assert.ok(initialSourceRef, "begin_direct_audit must bind a server-owned source ref");
    workSessions.logToolEvent({
      workSessionId: sessionId, workspaceSessionId: workspaceId, tool: "read", path: "src/alpha.ts",
      inputJson: JSON.stringify({ path: "src/alpha.ts", _kontrolSource: { kind: "filesystem", ref: initialSourceRef } }), success: true, elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(sessionId, [
      { area: "src/", status: "inspected", evidenceReferences: ["src/alpha.ts:1"], sourceRevision: initialSourceRef },
    ]);
    const finding = {
      id: "fixture-1", area: "src/", file: "src/alpha.ts", severity: "P2",
      observedBehavior: "Synthetic observation", violatedInvariant: "Synthetic invariant",
      requiredCorrection: "Follow up independently", evidenceReceiptIds: ["src/alpha.ts:1"],
      disposition: "DEFERRED",
    };
    const finalize = (mutation: string, observedBehavior = finding.observedBehavior) =>
      auditorReconnect.client.callTool({ name: "complete_direct_audit", arguments: {
        sessionId, clientMutationId: mutation, reportSummary: "The same summary.",
        findings: [{ ...finding, observedBehavior }],
      } });
    db.sqlite.exec(`
      create trigger fixture_reject_audit_receipt before insert on event_log
      when new.type = 'audit.direct_report.recorded'
      begin select raise(abort, 'fixture: reject durable audit receipt'); end;
    `);
    try {
      const faulted = await finalize("receipt-transaction-fault");
      assert.equal(faulted.isError, true, "a receipt write failure is reported");
      assert.equal(workSessions.getSubmissions(sessionId).length, 0, "receipt failure rolls back the submission");
      assert.notEqual(workSessions.get(sessionId)?.status, "awaiting_review");
    } finally {
      db.sqlite.exec("drop trigger fixture_reject_audit_receipt");
    }
    const epochBefore = workSessions.get(sessionId)!.reviewEpoch;
    duringCheckpointCoverage = () => {
      workSessions.updateAuditCoverage(sessionId, [{ area: "src/", status: "blocked", blockerReason: "coverage changed during assessment" }]);
    };
    const coverageRace = await finalize("receipt-coverage-race");
    assert.equal(coverageRace.isError, true, "coverage changed after validation but before the transaction");
    assert.equal(workSessions.getSubmissions(sessionId).length, 0);
    assert.equal(workSessions.get(sessionId)!.reviewEpoch, epochBefore);
    assert.equal(eventStore.getEventsForSession(sessionId).filter((event) => event.type === "audit.direct_report.recorded").length, 0);
    workSessions.updateAuditCoverage(sessionId, [{ area: "src/", status: "inspected", evidenceReferences: ["src/alpha.ts:1"], sourceRevision: initialSourceRef }]);

    duringCheckpointCoverage = () => { db.sqlite.prepare("update work_sessions set review_epoch = review_epoch + 1 where id = ?").run(sessionId); };
    const epochRace = await finalize("receipt-epoch-race");
    assert.equal(epochRace.isError, true, "epoch changed after validation but before the transaction");
    assert.equal(workSessions.getSubmissions(sessionId).length, 0);
    assert.equal(workSessions.get(sessionId)!.reviewEpoch, epochBefore + 1);
    assert.equal(eventStore.getEventsForSession(sessionId).filter((event) => event.type === "audit.direct_report.recorded").length, 0);
    duringCheckpointCoverage = async () => { await writeFile(join(root, "src", "alpha.ts"), "export const alpha = 9;\n"); };
    const sourceRace = await finalize("receipt-source-race");
    assert.equal(sourceRace.isError, true, "source drift during coverage assessment prevents acceptance");
    assert.equal(workSessions.getSubmissions(sessionId).length, 0);
    assert.equal(workSessions.get(sessionId)!.reviewEpoch, epochBefore + 1);
    await writeFile(join(root, "src", "alpha.ts"), "export const alpha = 1;\n");
    const first = await finalize("receipt-first");
    assert.ok(!first.isError, JSON.stringify(first));
    const accepted = workSessions.getLatestSubmission(sessionId);
    const bound = readBoundDirectAuditReport(eventStore, accepted);
    assert.ok(bound && accepted, "accepted submission has its own durable report receipt");
    assert.equal(bound.payload.reviewEpoch, accepted.reviewEpoch);
    assert.equal(bound.payload.snapshotRef, accepted.snapshotRef);
    assert.ok(accepted.snapshotRef, "acceptance pins the exact source snapshot");
    const replay = await finalize("receipt-retry-new-mutation");
    assert.ok(!replay.isError, JSON.stringify(replay));
    assert.equal((replay.structuredContent as { submissionId?: string } | undefined)?.submissionId, accepted.id);
    const changed = await finalize("receipt-changed-new-mutation", "A different finding under the same summary");
    assert.equal(changed.isError, true, "same summary with changed findings is a conflict");
    await writeFile(join(root, "src", "alpha.ts"), "export const alpha = 3;\n");
    const drifted = await finalize("receipt-same-report-source-drift");
    assert.equal(drifted.isError, true, "same report cannot accept changed source");
    assert.match(JSON.stringify(drifted.content), /no longer matches/);
    assert.equal(workSessions.getSubmissions(sessionId).length, 1);
    assert.equal(eventStore.getEventsForSession(sessionId).filter((event) => event.type === "audit.direct_report.recorded").length, 1);

    await reviewWorkflow.provideFeedback({
      sessionId, submissionId: accepted.id, diffSha256: accepted.diffSha256, reviewEpoch: accepted.reviewEpoch,
      verdict: "changes_requested", comments: "Review the new source snapshot and update the finding.",
      invocationOrigin: "authenticated_reviewer", reviewerId: "independent-reviewer",
    });
    // Source changed to alpha = 3; finalizing with stale coverage from alpha = 1 must be rejected!
    const staleNextEpoch = await finalize("receipt-next-epoch-stale", "Observation on stale coverage");
    assert.equal(staleNextEpoch.isError, true, "stale coverage from prior source snapshot must be rejected on next epoch");
    const updatedSnap = await reviewCheckpoints.reviewChanges({
      workspaceId, root, since: "workspace_open", markReviewed: false,
    });
    const nextSourceRef = updatedSnap.snapshot?.ref ?? updatedSnap.snapshotRef;
    assert.ok(nextSourceRef && nextSourceRef !== initialSourceRef, "modified file must produce a new snapshot ref");
    workSessions.logToolEvent({
      workSessionId: sessionId, workspaceSessionId: workspaceId, tool: "read", path: "src/alpha.ts",
      inputJson: JSON.stringify({ path: "src/alpha.ts", _kontrolSource: { kind: "filesystem", ref: nextSourceRef } }), success: true, elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(sessionId, [
      { area: "src/", status: "inspected", evidenceReferences: ["src/alpha.ts:1"], sourceRevision: nextSourceRef },
    ]);
    const corrected = await finalize("receipt-next-epoch", "Observation on corrected source");
    assert.ok(!corrected.isError, JSON.stringify(corrected));
    const successor = workSessions.getLatestSubmission(sessionId)!;
    assert.notEqual(successor.id, accepted.id);
    assert.ok((successor.reviewEpoch ?? -1) > (accepted.reviewEpoch ?? -1));
    assert.notEqual(successor.snapshotRef, accepted.snapshotRef);
    assert.notEqual(readBoundDirectAuditReport(eventStore, successor)?.id, bound.id);

    const approveSuccessor = () => reviewWorkflow.provideFeedback({
      sessionId, submissionId: successor.id, diffSha256: successor.diffSha256, reviewEpoch: successor.reviewEpoch,
      verdict: "approve", reviewerId: "independent-reviewer", reviewerPrincipalId: "principal-independent",
      invocationOrigin: "authenticated_reviewer",
    });
    duringCheckpointCoverage = async () => { await writeFile(join(root, "src", "alpha.ts"), "export const alpha = 9;\n"); };
    await assert.rejects(approveSuccessor, /source changed during approval/);
    assert.equal(workSessions.get(sessionId)?.status, "awaiting_review");
    await writeFile(join(root, "src", "alpha.ts"), "export const alpha = 3;\n");
    await approveSuccessor();
    assert.equal(workSessions.get(sessionId)?.status, "approved", "exact v2 direct audit is approvable by an independent reviewer");

    // The existing verifier, not the auditor, executes a real regression
    // against the exact disposable snapshot and writes its own durable receipt.
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "node --test regression.test.mjs", second: "node --test regression-second.test.mjs" } }));
    const failureMarker = join(temp, "force-failure");
    await writeFile(join(root, "regression.test.mjs"), `import { readFileSync, existsSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
test("alpha changed", () => {
  assert.equal(existsSync(${JSON.stringify(failureMarker)}), false, "external fixture forces a later failure without modifying snapshot");
  assert.match(readFileSync("src/alpha.ts", "utf8"), /alpha = 3/);
});
`);
    await writeFile(join(root, "regression-second.test.mjs"), `import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
test("independent second alpha check", () => assert.match(readFileSync("src/alpha.ts", "utf8"), /alpha = 3/));
`);
    const origin = workSessions.create({
      workspaceSessionId: workspaceId, submittedBy: "mission-fixture", principalId: "principal-auditor",
    });
    const snap = (await reviewCheckpoints.reviewChanges({ workspaceId, root, since: "workspace_open", markReviewed: false })).snapshot!;
    const mission = missionLedger.createMission({
      workSessionId: origin.id, workspaceSessionId: workspaceId, objective: "Verify alpha regression",
      acceptanceCriteria: [{ description: "Verify exact regression", verificationType: "manual_review" }],
      baselineKind: snap.kind, baselineRef: snap.ref,
    });
    const secondCheck = "npm run second";
    const fixedClaim = auditFindingSchema.parse({
      ...finding, id: "fixture-fixed", observedBehavior: "Alpha was not changed",
      violatedInvariant: "Alpha must equal 3", requiredCorrection: "Change alpha",
      disposition: "FIXED", regressionTests: ["npm test", secondCheck],
    });
    missionLedger.addFindings(mission.id, [{
      id: fixedClaim.id, description: directAuditFindingDescription(fixedClaim), requiredAction: fixedClaim.requiredCorrection,
      requiredVerification: fixedClaim.regressionTests, status: "claimed_resolved",
    }]);
    missionLedger.updateFindingStatus(mission.id, [{ id: "fixture-fixed", status: "claimed_resolved" }]);
    const originSubmission = workSessions.submitForReview({
      workSessionId: origin.id, snapshotKind: snap.kind, snapshotRef: snap.ref,
    });
    const results = await verifyMissionSubmission({
      workSessionId: origin.id, missionLedger, workSessions, workspaces, reviewCheckpoints,
      sandbox: false, submissionId: originSubmission.id, deadlineAtMs: Date.now() + 20_000,
    });
    assert.ok(results.some((result) => result.criterionId === "finding:fixture-fixed" && result.exitCode === 0), JSON.stringify(results));
    const proof = missionLedger.getResultReceipt(origin.id)?.evidence.find((item) => item.findingId === "fixture-fixed" && item.command === "npm test");
    assert.ok(results.some((result) => result.command === secondCheck && result.exitCode === 0), "second declared check actually executed: " + JSON.stringify(results));
    assert.ok(proof, "server runner produced an exact submission receipt");
    // The verifier has exited. Release only this isolated fixture's exact
    // lease, not another session's checkout fence, before separate review.
    const fixtureLease = workSessions.getWorkspaceLeaseForSession(origin.id)!;
    assert.equal(workSessions.releaseWorkspaceLeaseForSession(origin.id, fixtureLease.leaseNonce), true);
    const followup = await auditorReconnect.client.callTool({ name: "begin_direct_audit", arguments: {
      workspaceId, task: "Audit known alpha regression.", requiredComponents: ["src/"],
    } });
    const followupId = (followup.structuredContent as { sessionId?: string }).sessionId;
    assert.ok(typeof followupId === "string");
    const followupSourceRef = workSessions.get(followupId)?.taskContract?.auditSource?.ref;
    assert.ok(followupSourceRef, "followup begin_direct_audit must bind a server-owned source ref");
    workSessions.logToolEvent({
      workSessionId: followupId, workspaceSessionId: workspaceId, tool: "read", path: "src/alpha.ts",
      inputJson: JSON.stringify({ path: "src/alpha.ts", _kontrolSource: { kind: "filesystem", ref: followupSourceRef } }), success: true, elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(followupId, [
      { area: "src/", status: "inspected", evidenceReferences: ["src/alpha.ts:1"], sourceRevision: followupSourceRef },
    ]);
    const fixed = { ...fixedClaim, verificationReceiptId: proof.id };
    const submitFixed = (value: unknown) => auditorReconnect.client.callTool({ name: "complete_direct_audit", arguments: {
      sessionId: followupId, reportSummary: "Verified correction.", findings: [value],
    } });
    const mismatched = await submitFixed({ ...fixed, id: "unrelated-finding" });
    assert.equal(mismatched.isError, true, "a valid receipt may not be attached to a different finding");
    const unrelated = await submitFixed({ ...fixed, violatedInvariant: "Different invariant with the very same ID and check" });
    assert.equal(unrelated.isError, true, "a genuine executed verifier receipt cannot be reused for an unrelated finding");
    assert.equal(workSessions.getSubmissions(followupId).length, 0);
    const verified = await submitFixed(fixed);
    assert.ok(!verified.isError, JSON.stringify(verified));
    assert.equal(workSessions.getLatestSubmission(followupId)?.snapshotRef, snap.ref);
    const recovered = await auditorReconnect.client.callTool({ name: "get_direct_audit_contract", arguments: { sessionId: followupId } });
    assert.ok(!recovered.isError, JSON.stringify(recovered));
    const recoveredReport = recovered.structuredContent as { findings: { disposition: string }[]; report: { reportSha256?: string } };
    assert.equal(recoveredReport.findings[0].disposition, "FIXED");
    assert.match(recoveredReport.report.reportSha256 ?? "", /^[a-f0-9]{64}$/);
    const fixedSubmission = workSessions.getLatestSubmission(followupId)!;
    // Supersede using an actual failing verifier on the very same submitted
    // source. Trigger during approval's async coverage assessment to verify
    // the transaction, not merely the preflight.
    duringCheckpointCoverage = async () => {
      await writeFile(failureMarker, "fail");
      missionLedger.updateFindingStatus(mission.id, [{ id: fixedClaim.id, status: "claimed_resolved" }]);
      const later = await verifyMissionSubmission({
        workSessionId: origin.id, missionLedger, workSessions, workspaces, reviewCheckpoints,
        sandbox: false, submissionId: originSubmission.id, deadlineAtMs: Date.now() + 20_000,
      });
      assert.ok(later.some((result) => result.criterionId === "finding:fixture-fixed" && result.status === "failed"), JSON.stringify(later));
      const fixtureLease = workSessions.getWorkspaceLeaseForSession(origin.id)!;
      assert.equal(workSessions.releaseWorkspaceLeaseForSession(origin.id, fixtureLease.leaseNonce), true);
    };
    const approveFixed = () => reviewWorkflow.provideFeedback({
      sessionId: followupId, submissionId: fixedSubmission.id, reviewEpoch: fixedSubmission.reviewEpoch,
      diffSha256: fixedSubmission.diffSha256, verdict: "approve", reviewerId: "independent-reviewer",
      reviewerPrincipalId: "principal-independent", invocationOrigin: "authenticated_reviewer",
    });
    await assert.rejects(approveFixed, /receipt revalidation failed|verification evidence/);
    assert.equal(workSessions.get(followupId)?.status, "awaiting_review", "late verifier failure prevents approval commit");
    assert.equal(workSessions.countFeedback(followupId), 0);
    await assert.rejects(approveFixed, /receipt revalidation failed|verification evidence/, "stale proof also fails approval preflight");
    const newerPassing = missionLedger.getResultReceipt(origin.id)?.evidence.find((item) => item.command === secondCheck && item.status === "passed");
    assert.ok(newerPassing, "another declared check still passed");
    const incompleteChecks = await submitFixed({ ...fixed, verificationReceiptId: newerPassing.id });
    assert.equal(incompleteChecks.isError, true, "a current passing anchor cannot hide another declared check failing");
    assert.match(JSON.stringify(incompleteChecks.content), /independent passing check/);
    const unknown = await auditorReconnect.client.callTool({ name: "reattach_direct_audit", arguments: { sessionId: "wsess-does-not-exist" } });
    assert.equal(unknown.isError, true, "unknown sessions fail closed");

    // Empty findings array ([]) must be accepted for a clean audit with verified coverage.
    const cleanAudit = await auditorReconnect.client.callTool({
      name: "begin_direct_audit",
      arguments: { workspaceId, task: "Clean audit check", requiredComponents: ["src/"] },
    });
    assert.ok(!cleanAudit.isError, JSON.stringify(cleanAudit));
    const cleanSessionId = (cleanAudit.structuredContent as { sessionId: string }).sessionId;
    const cleanSourceRef = workSessions.get(cleanSessionId)!.taskContract!.auditSource!.ref;
    workSessions.logToolEvent({
      workSessionId: cleanSessionId, workspaceSessionId: workspaceId, tool: "read", path: "src/alpha.ts",
      inputJson: JSON.stringify({ path: "src/alpha.ts", _kontrolSource: { kind: "filesystem", ref: cleanSourceRef } }), success: true, elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(cleanSessionId, [
      { area: "src/", status: "inspected", evidenceReferences: ["src/alpha.ts:1"], sourceRevision: cleanSourceRef },
    ]);
    const cleanCompleted = await auditorReconnect.client.callTool({
      name: "complete_direct_audit",
      arguments: { sessionId: cleanSessionId, reportSummary: "No defects found.", findings: [] },
    });
    assert.ok(!cleanCompleted.isError, `empty findings [] must be accepted: ${JSON.stringify(cleanCompleted)}`);

    // Fail-closed baseline capture: if captureMissionBaseline throws,
    // begin_direct_audit returns audit_source_unavailable and creates NO
    // work session and NO active-session binding.
    {
      const brokenCheckpoints = {
        ...reviewCheckpoints,
        async reviewChanges() {
          throw new Error("simulated snapshot failure");
        },
      };
      const brokenBridgeConfig = {
        db,
        workspaces,
        workSessions,
        eventStore,
        reviewWorkflow,
        reviewCheckpoints: brokenCheckpoints,
        missionLedger,
        agentRegistry,
        principalRole: "reviewer",
        principalId: "principal-broken-baseline",
        connectionContext: {
          transportSessionId: "transport-broken-baseline",
          mcpSessionId: "transport-broken-baseline",
          conversationId: "transport-broken-baseline",
          authenticatedPrincipalId: "principal-broken-baseline",
          authenticatedRole: "reviewer",
        },
        connectionMcpSessionId: "transport-broken-baseline",
      } as unknown as BridgeConfig;
      const brokenServer = new McpServer({ name: "broken-baseline", version: "1.0.0" });
      registerWorkResultTools(brokenServer, brokenBridgeConfig);
      const brokenClient = new Client({ name: "broken-baseline", version: "1.0.0" });
      const [bCt, bSt] = InMemoryTransport.createLinkedPair();
      await Promise.all([brokenServer.connect(bSt), brokenClient.connect(bCt)]);
      try {
        const countBefore = (db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;
        const failedBegin = await brokenClient.callTool({
          name: "begin_direct_audit",
          arguments: { workspaceId, task: "Must fail closed without baseline", requiredComponents: ["src/"] },
        });
        assert.equal(failedBegin.isError, true, "baseline failure must reject begin_direct_audit");
        assert.match(
          (failedBegin.content as Array<{ text?: string }>).map((i) => i.text ?? "").join("\n"),
          /audit_source_unavailable/,
        );
        const countAfter = (db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;
        assert.equal(countAfter, countBefore, "failed begin_direct_audit must not create a work_sessions row");
        assert.equal(
          workspaces.getCurrentWorkSessionId(workspaceId, "transport-broken-baseline"),
          undefined,
          "failed begin_direct_audit must not bind an active session on the transport",
        );
      } finally {
        await brokenClient.close();
        await brokenServer.close();
      }
    }
  } finally {
    await Promise.all([
      auditor.client.close(), auditorReconnect.client.close(), foreign.client.close(),
      auditor.server.close(), auditorReconnect.server.close(), foreign.server.close(),
    ]);
    db.close();
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}

console.log("direct-audit-two-client-mcp.test.ts: all assertions passed");
