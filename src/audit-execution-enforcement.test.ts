/**
 * Adversarial regression suite for Permanent Audit Execution & Completion Enforcement.
 *
 * Verifies all 14 negative-control scenarios against persisted SQLite state,
 * reviewWorkflow terminal transitions, ACP event handling, and work-session restarts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createEventStore } from "./event-log.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createContinuationManager } from "./continuation.js";
import { createReviewWorkflowService, WorkflowError } from "./review-workflow.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { createHash } from "node:crypto";
import { buildWorkSessionTaskContract, classifyWorkSessionTaskKind, extractAuditRequiredComponents, workSessionInstructions } from "./bridge/shared.js";
import { processSessionOwnerId } from "./mcp/connection-context.js";
import { evaluateWorkSessionAuditCompletion } from "./mission/audit-completeness.js";
import { projectWorkResult } from "./bridge/work-result-tools.js";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";

const tmpDir = mkdtempSync(join(tmpdir(), "kontrol-audit-enforce-"));
const repoDir = join(tmpDir, "repo");
const stateDir = join(tmpDir, "state");
const worktreeDir = join(tmpDir, "worktrees");
const configDir = join(tmpDir, "config");
mkdirSync(repoDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });
mkdirSync(worktreeDir, { recursive: true });
mkdirSync(configDir, { recursive: true });
writeFileSync(join(repoDir, "README.md"), "# Test repo\n");

try {
  const db = openDatabase(stateDir);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const agentRegistry = createAgentRegistryManager(db);
  const continuationManager = createContinuationManager(db);
  const testCfg = loadConfig({
    KONTROL_CONFIG_DIR: configDir,
    KONTROL_ALLOWED_ROOTS: repoDir,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_WORKTREE_ROOT: worktreeDir,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_POLICY_MODE: "allow",
  });
  const workspaces = new WorkspaceRegistry(testCfg, new SqliteWorkspaceStore(db));
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: worktreeDir });
  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    workspaces,
    reviewCheckpoints,
  });

  const ws = (await workspaces.openWorkspace({ path: repoDir, mode: "checkout" })).workspace;
  const snap = (await reviewCheckpoints.reviewChanges({
    workspaceId: ws.id,
    root: repoDir,
    since: "workspace_open",
    markReviewed: false,
  })).snapshot!;

  const makeAuditSession = (task: string, explicitAreas?: string[]) => {
    const taskKind = classifyWorkSessionTaskKind(task);
    const taskContract = buildWorkSessionTaskContract(task, {
      taskKind,
      requiredComponents: explicitAreas,
    });
    return workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer-1",
      title: task.slice(0, 80),
      completionPolicy: "webui_approval_required",
      ownerContextId: "v2:context:audit-test",
      taskKind,
      taskContract,
    });
  };

  // 1. Agent inspects only half the requested areas -> rejected
  {
    const s = makeAuditSession("Audit src/auth/ and src/billing/ for security issues.", ["src/auth/", "src/billing/"]);
    workSessions.updateAuditCoverage(s.id, [
      { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/index.ts:10"] },
    ]);
    // P0-04: evidence references are fail-closed — without a supplied tool
    // event history the claimed observation is NOT accepted by default, so
    // the inspected area counts as unverified evidence.
    const evalWithoutEvents = evaluateWorkSessionAuditCompletion({ session: workSessions.get(s.id)! });
    assert.equal(evalWithoutEvents.inspectionComplete, false);
    assert.deepEqual(evalWithoutEvents.missingComponents, ["src/auth/", "src/billing/"]);
    const eval1 = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(s.id)!,
      observedToolEvents: [
        { tool: "read", path: "src/auth/index.ts", success: true },
      ],
    });
    assert.equal(eval1.inspectionComplete, false);
    assert.equal(eval1.completionEligible, false);
    assert.deepEqual(eval1.missingComponents, ["src/billing/"]);
    assert.equal(eval1.auditLifecycleState, "investigation_in_progress");
  }

  // 2. Agent produces an intermediate report and tries to terminate -> intermediate_report_delivered, NOT audit_complete
  {
    const s = makeAuditSession("Audit auth and billing.", ["auth", "billing"]);
    workSessions.updateAuditCoverage(s.id, [
      { area: "auth", status: "inspected", evidenceReferences: ["auth.ts:1"] },
    ]);
    const run = agentRegistry.createRun({
      agentName: "codex",
      workspaceSessionId: ws.id,
      workSessionId: s.id,
      inputTask: "Audit auth and billing.",
    });
    agentRegistry.updateRun(run.runId, {
      status: "completed",
      outputPreview: "Intermediate report",
      outputJson: JSON.stringify({ output: [{ role: "agent", parts: [{ content_type: "text/plain", content: "Intermediate report" }] }] }),
      reportDeliveryState: "report_delivered",
    });
    const eval2 = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(s.id)!,
      run: agentRegistry.getRun(run.runId),
    });
    assert.equal(eval2.auditLifecycleState, "intermediate_report_delivered");
    assert.equal(eval2.completionEligible, false);
  }

  // 3 & 6. Polished final answer / claimed tool use without source evidence -> rejected
  {
    const s = makeAuditSession("Audit src/server/.", ["src/server/"]);
    workSessions.updateAuditCoverage(s.id, [
      { area: "src/server/", status: "inspected", evidenceReferences: [] },
    ]);
    const eval3 = evaluateWorkSessionAuditCompletion({ session: workSessions.get(s.id)! });
    assert.equal(eval3.inspectionComplete, false);
    assert.equal(eval3.completionEligible, false);
    assert.ok(eval3.blockingReasons.some((r) => r.includes("missing_components") || r.includes("empty_audit_coverage")));
  }

  // 4 & 5. Context compaction + restart during incomplete audit -> preserves completed/remaining areas without repeating completed
  {
    const s = makeAuditSession("Conduct a full audit of src/auth/ and src/db/.", ["src/auth/", "src/db/"]);
    workSessions.updateAuditCoverage(s.id, [
      { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/verify.ts:42"] },
    ]);
    const restarted = createWorkSessionManager(db);
    const reloaded = restarted.get(s.id)!;
    assert.equal(reloaded.taskKind, "audit");
    assert.deepEqual(reloaded.taskContract?.requiredComponents, ["src/auth/", "src/db/"]);
    const nextPrompt = workSessionInstructions(
      reloaded.id,
      { capabilities: ["native-acp"] },
      {
        task: "Continue fixing remaining issues.",
        taskKind: reloaded.taskKind,
        taskContract: reloaded.taskContract,
        auditCoverage: reloaded.auditCoverage,
        isContinuation: true,
      },
    );
    assert.match(nextPrompt, /Already inspected areas \(do not repeat\): src\/auth\//);
    assert.match(nextPrompt, /Remaining required audit areas: src\/db\//);
  }

  // 7. Reviewer attempts to approve an incomplete audit -> WorkflowError 409; persisted status stays awaiting_review
  {
    const s = makeAuditSession("Audit src/policy.ts and src/server.ts.", ["src/policy.ts", "src/server.ts"]);
    workSessions.updateAuditCoverage(s.id, [
      { area: "src/policy.ts", status: "inspected", evidenceReferences: ["src/policy.ts:12"] },
    ]);
    const subRes = await reviewWorkflow.submitForReview({ workSessionId: s.id, snapshotKind: snap.kind, snapshotRef: snap.ref });
    const sub = workSessions.get(s.id)!.latestSubmission!;
    await assert.rejects(
      () => reviewWorkflow.provideFeedback({
        sessionId: s.id,
        submissionId: sub.id,
        diffSha256: sub.diffSha256,
        reviewEpoch: sub.reviewEpoch,
        verdict: "approve",
        invocationOrigin: "authenticated_reviewer",
        reviewerId: "reviewer-1",
      }),
      (err: unknown) => err instanceof WorkflowError && err.httpStatus === 409 && /Audit completion requirements not met/.test(err.message),
    );
    assert.equal(workSessions.get(s.id)!.status, "awaiting_review", "session must remain non-terminal after blocked approval");
  }

  // 8. Audit without mission packet -> still gets durable taskKind/requiredComponents & enforced completion
  {
    const s = makeAuditSession("Audit DevSpace and provide detailed source-backed remediation.");
    assert.equal(s.taskKind, "audit");
    assert.ok((s.taskContract?.requiredComponents?.length ?? 0) >= 4);
    const proj = projectWorkResult({
      workSessions,
      agentRegistry,
      eventStore,
      workspaces,
    } as any, s.id)!;
    assert.equal(proj.auditCompleteness.completionEligible, false);
  }

  // 9. Partially retrieved report (execution_completed / report_partial) -> approval blocked until report_delivered
  {
    const s = makeAuditSession("Audit src/a.ts.", ["src/a.ts"]);
    // Coverage and its evidence are frozen at submission (P0 lifecycle fence),
    // so the observation and its reference are recorded BEFORE submitting.
    workSessions.logToolEvent({
      workSessionId: s.id,
      workspaceSessionId: ws.id,
      tool: "read",
      path: "src/a.ts",
      inputJson: JSON.stringify({ path: "src/a.ts", _kontrolSource: { kind: snap.kind, ref: snap.ref } }),
      success: true,
      elapsedMs: 5,
    });
    workSessions.updateAuditCoverage(s.id, [
      { area: "src/a.ts", status: "inspected", evidenceReferences: ["src/a.ts:5"], sourceRevision: snap.ref },
    ]);
    const longReport = "FINDING: ".padEnd(5000, "x");
    const run = agentRegistry.createRun({
      agentName: "codex",
      workspaceSessionId: ws.id,
      workSessionId: s.id,
      inputTask: "Audit src/a.ts.",
    });
    agentRegistry.updateRun(run.runId, {
      status: "completed",
      outputPreview: longReport.slice(0, 2000),
      outputJson: JSON.stringify({ output: [{ role: "agent", parts: [{ content_type: "text/plain", content: longReport }] }] }),
      reportDeliveryState: "execution_completed",
      reportDeliveredBytes: 0,
    });
    await reviewWorkflow.submitForReview({
      workSessionId: s.id,
      producer: { runId: run.runId, attemptNumber: run.attemptNumber },
      snapshotKind: snap.kind,
      snapshotRef: snap.ref,
    });
    const sub = workSessions.get(s.id)!.latestSubmission!;
    await assert.rejects(
      () => reviewWorkflow.provideFeedback({
        sessionId: s.id,
        submissionId: sub.id,
        diffSha256: sub.diffSha256,
        reviewEpoch: sub.reviewEpoch,
        verdict: "approve",
        invocationOrigin: "authenticated_reviewer",
        reviewerId: "reviewer-1",
      }),
      /report_not_delivered|report_truncated/,
    );
    // Once full report is delivered AND acknowledged by SHA-256, approval succeeds
    const reportSha = createHash("sha256").update(longReport, "utf8").digest("hex");
    agentRegistry.updateRun(run.runId, {
      reportDeliveryState: "report_delivered",
      reportDeliveredBytes: Buffer.byteLength(longReport, "utf8"),
      reportDeliveredRangesJson: JSON.stringify([[0, Buffer.byteLength(longReport, "utf8")]]),
    });
    // Delivered but unacknowledged still blocks approval
    await assert.rejects(
      () => reviewWorkflow.provideFeedback({
        sessionId: s.id,
        submissionId: sub.id,
        diffSha256: sub.diffSha256,
        reviewEpoch: sub.reviewEpoch,
        verdict: "approve",
        invocationOrigin: "authenticated_reviewer",
        reviewerId: "reviewer-1",
      }),
      /report_not_acknowledged/,
    );
    agentRegistry.updateRun(run.runId, {
      reportAcknowledgedSha256: reportSha,
    });
    await reviewWorkflow.provideFeedback({
      sessionId: s.id,
      submissionId: sub.id,
      diffSha256: sub.diffSha256,
      reviewEpoch: sub.reviewEpoch,
      verdict: "approve",
      invocationOrigin: "authenticated_reviewer",
      reviewerId: "reviewer-1",
    });
    assert.equal(workSessions.get(s.id)!.status, "approved");
    const finalEval = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(s.id)!,
      run: agentRegistry.getRun(run.runId),
      latestSubmission: sub,
      // P0-04: qualification consumes the full durable tool-event history.
      observedToolEvents: workSessions.getAllToolEvents(s.id),
    });
    assert.equal(finalEval.auditLifecycleState, "audit_complete");
  }

  // 10. Legitimately blocked area -> inspection_blocked, verificationComplete: false, never silently marked inspected
  {
    const s = makeAuditSession("Audit src/a.ts and src/b.ts.", ["src/a.ts", "src/b.ts"]);
    workSessions.updateAuditCoverage(s.id, [
      { area: "src/a.ts", status: "inspected", evidenceReferences: ["src/a.ts:1"] },
      { area: "src/b.ts", status: "blocked", blockerReason: "upstream sandbox unavailable", evidenceReferences: ["err-1"] },
    ]);
    workSessions.updateStatus(s.id, "awaiting_review");
    const eval10 = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(s.id)!,
      // P0-04: the inspected area is proven by a successful tool event; the
      // blocked area is documented by its blocker reason instead.
      observedToolEvents: [{ tool: "read", path: "src/a.ts", success: true }],
    });
    assert.equal(eval10.inspectionComplete, true);
    assert.equal(eval10.verificationComplete, false);
    assert.equal(eval10.completionEligible, false);
    assert.equal(eval10.auditLifecycleState, "inspection_blocked");
  }

  // 11. Concurrent independent audits -> isolated per workSessionId
  {
    const s1 = makeAuditSession("Audit src/module-1/.", ["src/module-1/"]);
    const s2 = makeAuditSession("Audit src/module-2/.", ["src/module-2/"]);
    workSessions.updateAuditCoverage(s1.id, [
      { area: "src/module-1/", status: "inspected", evidenceReferences: ["src/module-1/x.ts:1"] },
    ]);
    workSessions.updateStatus(s1.id, "awaiting_review");
    workSessions.updateStatus(s2.id, "awaiting_review");
    const e1 = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(s1.id)!,
      observedToolEvents: [{ tool: "read", path: "src/module-1/x.ts", success: true }],
    });
    const e2 = evaluateWorkSessionAuditCompletion({ session: workSessions.get(s2.id)! });
    assert.equal(e1.inspectionComplete, true);
    assert.equal(e2.inspectionComplete, false);
    assert.deepEqual(e2.missingComponents, ["src/module-2/"]);
  }

  // 12. User explicitly cancels an incomplete audit -> terminal cancelled cleanly
  {
    const s = makeAuditSession("Audit module-x.", ["module-x"]);
    workSessions.updateStatus(s.id, "cancelled");
    assert.equal(workSessions.get(s.id)!.status, "cancelled");
  }

  // 13. Normal non-audit task -> implementation, no audit block
  {
    const task = "Fix typo in README.md";
    const taskKind = classifyWorkSessionTaskKind(task);
    assert.equal(taskKind, "implementation");
    const s = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer-1",
      title: task,
      completionPolicy: "webui_approval_required",
      ownerContextId: "v2:context:impl-test",
      taskKind,
      taskContract: buildWorkSessionTaskContract(task, { taskKind }),
    });
    await reviewWorkflow.submitForReview({ workSessionId: s.id, snapshotKind: snap.kind, snapshotRef: snap.ref });
    const sub = workSessions.get(s.id)!.latestSubmission!;
    await reviewWorkflow.provideFeedback({
      sessionId: s.id,
      submissionId: sub.id,
      diffSha256: sub.diffSha256,
      reviewEpoch: sub.reviewEpoch,
      verdict: "approve",
      invocationOrigin: "authenticated_reviewer",
      reviewerId: "reviewer-1",
    });
    assert.equal(workSessions.get(s.id)!.status, "approved");
  }

  db.close();

  // 14. Real HTTP ACP event route: worker reports completed while audit coverage is incomplete
  {
    const stateDir14 = join(tmpDir, "state14");
    mkdirSync(stateDir14, { recursive: true });
    const cfg = loadConfig({
      KONTROL_CONFIG_DIR: configDir,
      KONTROL_ALLOWED_ROOTS: repoDir,
      KONTROL_STATE_DIR: stateDir14,
      KONTROL_WORKTREE_ROOT: worktreeDir,
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_POLICY_MODE: "allow",
      KONTROL_ACP_ENABLED: "true",
      KONTROL_ACP_AGENT_SECRET: "audit-test-agent-secret-long-enough",
      KONTROL_ACP_REVIEWER_SECRET: "audit-test-reviewer-secret-long-enough",
      KONTROL_LOG_LEVEL: "error",
    });
    const srv = createServer(cfg);
    const http = srv.app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => http.once("listening", resolve));
    const port = (http.address() as { port: number }).port;
    const db14 = openDatabase(stateDir14);
    const ws14 = createWorkSessionManager(db14);
    const reg14 = createAgentRegistryManager(db14);
    const ev14 = createEventStore(db14);
    try {
      const ws2Id = "ws-http-acp-14";
      db14.sqlite
        .prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')")
        .run(ws2Id, repoDir);
      const auditSession = ws14.create({
        workspaceSessionId: ws2Id,
        submittedBy: "reviewer-1",
        title: "Audit HTTP ACP",
        completionPolicy: "webui_approval_required",
        taskKind: "audit",
        taskContract: buildWorkSessionTaskContract("Audit src/auth/ and src/db/.", {
          taskKind: "audit",
          requiredComponents: ["src/auth/", "src/db/"],
        }),
      });
      const agent = reg14.register({
        name: "codex",
        url: "http://127.0.0.1:9999",
        role: "agent",
        capabilities: ["native-acp"],
      });
      const run = reg14.createRun({
        agentName: "codex",
        agentId: agent.id,
        workspaceSessionId: ws2Id,
        workSessionId: auditSession.id,
        inputTask: "Audit src/auth/ and src/db/.",
      });
      const res = await fetch(`http://127.0.0.1:${port}/acp/runs/${run.runId}/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer audit-test-agent-secret-long-enough",
          "x-kontrol-agent-id": agent.id,
          "x-kontrol-agent-credential": agent.agentCredential!,
        },
        body: JSON.stringify({
          type: "completed",
          agent_id: agent.id,
          work_session_id: auditSession.id,
          payload: { final_output: "Short summary without inspecting src/auth/ or src/db/." },
        }),
      });
      assert.ok(res.status === 200 || res.status === 202, `unexpected status ${res.status}`);
      const events = ev14.getEventsForSession(auditSession.id);
      const evaluated = events.find((e) => e.type === "audit.completeness.evaluated");
      assert.ok(evaluated, "ACP completed event must emit audit.completeness.evaluated");
      assert.equal(evaluated.payload?.completionEligible, false);
      assert.equal(evaluated.payload?.inspectionComplete, false);
      assert.notEqual(ws14.get(auditSession.id)!.status, "approved");
    } finally {
      db14.close();
      await srv.drain?.();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  }

  // 15. Additional P0/P1 regressions: invented evidence, named targets, missing report, and global-recovery process ownership
  {
    const namedTargets = extractAuditRequiredComponents("Audit DevSpace and Remote Desktop Commander.");
    assert.deepEqual(namedTargets, ["DevSpace", "Remote Desktop Commander"]);

    assert.equal(
      processSessionOwnerId({ globalRecoveryCapability: true, authenticatedPrincipalId: "tunnel-reviewer" }),
      "global-recovery:tunnel-reviewer",
    );
    assert.equal(
      processSessionOwnerId({ authenticatedPrincipalId: "oauth-client:shared" }),
      undefined,
    );

    const db15 = openDatabase(stateDir);
    const ws15 = createWorkSessionManager(db15);
    const s15 = ws15.create({
      workspaceSessionId: ws.id,
      submittedBy: "direct-audit",
      title: "Invented evidence test",
      completionPolicy: "webui_approval_required",
      taskKind: "audit",
      taskContract: buildWorkSessionTaskContract("Audit src/auth/.", {
        taskKind: "audit",
        requiredComponents: ["src/auth/"],
      }),
    });
    ws15.updateAuditCoverage(s15.id, [
      { area: "src/auth/", status: "inspected", evidenceReferences: ["src/fake-never-read.ts:99"] },
    ]);
    ws15.updateStatus(s15.id, "awaiting_review");
    const evalFake = evaluateWorkSessionAuditCompletion({
      session: ws15.get(s15.id)!,
      observedToolEvents: ws15.getToolEvents(s15.id, 200),
    });
    assert.equal(evalFake.inspectionComplete, false);
    assert.equal(evalFake.completionEligible, false);
    assert.ok(evalFake.blockingReasons.some((r) => r.includes("unverified_evidence:src/auth/")));
    assert.ok(evalFake.blockingReasons.includes("report_missing"));
    db15.close();
  }

  // 16. Failed tool events can never validate evidence; blocked-only audits
  // finish their report without ever claiming verification; a successful
  // observation older than a short tail stays valid with full history.
  {
    const db16 = openDatabase(stateDir);
    const ws16 = createWorkSessionManager(db16);
    const mk = (title: string) => ws16.create({
      workspaceSessionId: ws.id,
      submittedBy: "direct-audit",
      title,
      completionPolicy: "webui_approval_required",
      taskKind: "audit",
      taskContract: buildWorkSessionTaskContract("Audit src/auth/.", {
        taskKind: "audit",
        requiredComponents: ["src/auth/"],
      }),
    });

    const sFail = mk("Failed read evidence");
    ws16.updateAuditCoverage(sFail.id, [
      { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/index.ts"] },
    ]);
    ws16.logToolEvent({
      workSessionId: sFail.id,
      workspaceSessionId: ws.id,
      tool: "read",
      inputJson: JSON.stringify({ path: "src/auth/index.ts" }),
      path: "src/auth/index.ts",
      success: false,
      elapsedMs: 3,
    });
    const evalFail = evaluateWorkSessionAuditCompletion({
      session: ws16.get(sFail.id)!,
      observedToolEvents: ws16.getAllToolEvents(sFail.id),
    });
    assert.equal(evalFail.inspectionComplete, false, "a failed read can never validate evidence");
    assert.ok(evalFail.blockingReasons.some((r) => r.includes("unverified_evidence:src/auth/")));

    const sBlocked = mk("Blockers finish the report without verification");
    ws16.updateAuditCoverage(sBlocked.id, [
      { area: "src/auth/", status: "blocked", blockerReason: "sandbox unavailable" },
    ]);
    ws16.logToolEvent({
      workSessionId: sBlocked.id,
      workspaceSessionId: ws.id,
      tool: "read",
      inputJson: JSON.stringify({ path: "src/other.ts" }),
      path: "src/other.ts",
      success: true,
      elapsedMs: 3,
    });
    const evalBlocked = evaluateWorkSessionAuditCompletion({
      session: ws16.get(sBlocked.id)!,
      observedToolEvents: ws16.getAllToolEvents(sBlocked.id),
      completionReportId: "evt-report-1",
      allowPendingSessionApproval: true,
    });
    assert.equal(evalBlocked.coverageAccountedFor, true, "a documented blocker accounts for its area");
    assert.equal(evalBlocked.completionEligible, true, "an accounted-for audit with blockers may complete its report");
    assert.equal(evalBlocked.verificationComplete, false, "blockers never pass verification");
    assert.equal(evalBlocked.releaseQualified, false);
    assert.equal(evalBlocked.auditLifecycleState, "report_complete_with_blockers");

    const sOld = mk("Evidence older than a short tail stays valid");
    for (let i = 0; i < 250; i++) {
      ws16.logToolEvent({
        workSessionId: sOld.id,
        workspaceSessionId: ws.id,
        tool: "grep",
        inputJson: JSON.stringify({ pattern: `noise-${i}` }),
        success: true,
        elapsedMs: 1,
      });
    }
    ws16.updateAuditCoverage(sOld.id, [
      { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/index.ts"] },
    ]);
    ws16.logToolEvent({
      workSessionId: sOld.id,
      workspaceSessionId: ws.id,
      tool: "read",
      inputJson: JSON.stringify({ path: "src/auth/index.ts" }),
      path: "src/auth/index.ts",
      success: true,
      elapsedMs: 2,
    });
    const evalOld = evaluateWorkSessionAuditCompletion({
      session: ws16.get(sOld.id)!,
      observedToolEvents: ws16.getAllToolEvents(sOld.id),
      completionReportId: "evt-report-2",
      allowPendingSessionApproval: true,
    });
    assert.equal(evalOld.coverageAccountedFor, true, "evidence older than any short tail qualifies with full history");
    db16.close();
  }

  console.log("audit-execution-enforcement.test.ts: all 16 negative-control assertions passed");

  // 17. P0: unrelated evidence cannot complete an audit — the exact
  // reproduced false positive (generic tool-name reference + unrelated read)
  // must be refused.
  {
    const db17 = openDatabase(stateDir);
    const ws17 = createWorkSessionManager(db17);
    const s17 = ws17.create({
      workspaceSessionId: ws.id,
      submittedBy: "direct-audit",
      title: "Unrelated evidence repro",
      completionPolicy: "webui_approval_required",
      taskKind: "audit",
      taskContract: buildWorkSessionTaskContract("Audit auth and billing.", {
        taskKind: "audit",
        requiredComponents: ["src/auth/", "src/billing/"],
      }),
    });
    ws17.updateAuditCoverage(s17.id, [
      { area: "src/auth/", status: "inspected", evidenceReferences: ["read"] },
      { area: "src/billing/", status: "inspected", evidenceReferences: ["read"] },
    ]);
    ws17.logToolEvent({
      workSessionId: s17.id,
      workspaceSessionId: ws.id,
      tool: "read",
      path: "unrelated.ts",
      inputJson: JSON.stringify({ path: "unrelated.ts" }),
      success: true,
      elapsedMs: 2,
    });
    const evalUnrelated = evaluateWorkSessionAuditCompletion({
      session: ws17.get(s17.id)!,
      observedToolEvents: ws17.getAllToolEvents(s17.id),
      completionReportId: "audit_report:repro:hash",
      allowPendingSessionApproval: true,
    });
    assert.equal(evalUnrelated.inspectionComplete, false, "a generic tool-name reference is not evidence");
    assert.equal(evalUnrelated.completionEligible, false, "unrelated successful reads cannot complete an audit");
    assert.ok(evalUnrelated.blockingReasons.some((r) => r.includes("unverified_evidence:src/auth/")));
    db17.close();
  }

  // 18. P0: coverage is frozen once the session enters review, and terminal
  // sessions are immutable outright.
  {
    const db18 = openDatabase(stateDir);
    const ws18 = createWorkSessionManager(db18);
    const s18 = ws18.create({
      workspaceSessionId: ws.id,
      submittedBy: "direct-audit",
      title: "Coverage fence",
      completionPolicy: "webui_approval_required",
      taskKind: "audit",
      taskContract: buildWorkSessionTaskContract("Audit src/auth/.", { taskKind: "audit", requiredComponents: ["src/auth/"] }),
    });
    ws18.updateStatus(s18.id, "awaiting_review");
    assert.throws(
      () => ws18.updateAuditCoverage(s18.id, [{ area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/x.ts"] }]),
      /frozen pending review/,
      "coverage cannot change after submission without a new review epoch",
    );
    ws18.updateStatus(s18.id, "approved");
    assert.throws(
      () => ws18.updateAuditCoverage(s18.id, [{ area: "src/auth/", status: "inspected" }]),
      /immutable/,
      "terminal sessions reject coverage updates outright",
    );
    db18.close();
  }

  // 19. P1: task classification — implementation prompts that merely mention
  // review/test/security nouns are implementation, while explicit audit verbs
  // and noun phrases still classify as audit.
  {
    assert.equal(
      classifyWorkSessionTaskKind("Implement the review approval UI and add regression tests."),
      "implementation",
      "an implementation verb leading the task overrides the review noun",
    );
    assert.equal(
      classifyWorkSessionTaskKind("Add security tests for the approval flow."),
      "implementation",
      "security-test authoring is implementation work",
    );
    assert.equal(
      classifyWorkSessionTaskKind("Audit src/auth/ for permission bypasses."),
      "audit",
      "an explicit audit verb over an object is audit work",
    );
    assert.equal(
      classifyWorkSessionTaskKind("Perform a security review of the deployment path."),
      "audit",
      "an explicit audit noun phrase is audit work",
    );
    assert.deepEqual(
      extractAuditRequiredComponents(
        "Conduct a comprehensive Devspace/Kontrol audit naming permissions, UI, runtime, supervision, evidence, review loop, and deployment.",
      ),
      ["permissions", "UI", "runtime", "supervision", "evidence", "review loop", "deployment"],
      "an explicit subarea enumeration is preserved verbatim",
    );
  }

  console.log("audit-execution-enforcement.test.ts: all 19 negative-control assertions passed");
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
