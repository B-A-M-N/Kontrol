/**
 * Regression suite for full WebUI report restoration:
 * - Task classification & reportDepth across direct, audit, mixed, and kontrol_enforced paths
 * - 12-area, >384-observation direct audit + source revision matching (prospective & approval)
 * - Source-partitioned updateAuditCoverage (no silent cross-revision evidence union)
 * - Multibyte UTF-8 sliceUtf8Page effectiveOffset accounting
 * - WebUI mission-panel report reader: renders FIRST_MARKER & LAST_MARKER, zero auto-ack,
 *   deliberate ack + snapshot hydration, digest drift suppression, direct audit without runId
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { openDatabase } from "./db/client.js";
import { createWorkSessionManager } from "./work-sessions/index.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createContinuationManager } from "./continuation.js";
import { createEventStore } from "./event-log.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { createReviewWorkflowService } from "./review-workflow.js";
import { directAuditCoverageDigest, directAuditReportDigest } from "./mission/direct-audit-receipt.js";
import { projectWorkResult } from "./bridge/work-result-tools.js";
import type { BridgeConfig } from "./bridge/context.js";
import {
  buildWorkSessionTaskContract,
  classifyWorkSessionTaskKind,
  requiresAuditCoverageMatrix,
  requiresFullReport,
  workSessionInstructions,
} from "./bridge/shared.js";
import { canonicalIntentFingerprint } from "./bridge/dispatch/intent.js";
import {
  evaluateWorkSessionAuditCompletion,
  parseMarkdownVerificationOutcome,
  resolveSubmissionProducerRun,
  validateImplementationReport,
} from "./mission/audit-completeness.js";
import { createToolEnvelope } from "./mcp/tool-envelope.js";
import { validateAuditReport } from "./mission/audit-report.js";
import { sliceUtf8Page } from "./acp/registry/output-store.js";
import { renderAuditCoveragePanel, setMissionHost } from "./ui/mission-panel.js";

// 1. Task classification and reportDepth across all canonical examples.
{
  const cases = [
    {
      task: "Analyze this repository and provide a full report and analysis.",
      expectedKind: "audit",
      expectedReport: true,
      expectedDepth: "full",
    },
    {
      task: "Review this repository and provide a full report and analysis.",
      expectedKind: "audit",
      expectedReport: true,
      expectedDepth: "full",
    },
    {
      task: "Fix the parser, then provide a full report and analysis.",
      expectedKind: "implementation",
      expectedReport: true,
      expectedDepth: "full",
    },
    {
      task: "Fix the parser, then audit the parser.",
      expectedKind: "audit",
      expectedReport: true,
      expectedDepth: "full",
    },
    {
      task: "Implement a review panel",
      expectedKind: "implementation",
      expectedReport: false,
      expectedDepth: "brief",
    },
  ] as const;

  for (const c of cases) {
    const kind = classifyWorkSessionTaskKind(c.task);
    const contract = buildWorkSessionTaskContract(c.task);
    assert.equal(kind, c.expectedKind, `kind mismatch for: ${c.task}`);
    assert.equal(contract.requireCompleteReport, c.expectedReport, `requireCompleteReport mismatch for: ${c.task}`);
    assert.equal(contract.reportDepth, c.expectedDepth, `reportDepth mismatch for: ${c.task}`);
  }

  // Enforced implementation gets reportDepth="full" AND unified requireCompleteReport=true
  // without requiring an audit coverage matrix.
  const enforcedImpl = buildWorkSessionTaskContract("Implement a review panel", { workflowMode: "kontrol_enforced" });
  assert.equal(enforcedImpl.taskKind, "implementation");
  assert.equal(enforcedImpl.reportDepth, "full");
  assert.equal(enforcedImpl.requireCompleteReport, true, "requireCompleteReport must be unified with reportDepth === 'full'");
  assert.equal(requiresFullReport(enforcedImpl), true);
  assert.equal(requiresAuditCoverageMatrix(enforcedImpl), false);

  // Brief-depth override: caller cannot downgrade mandatory full-report workflows to "brief".
  const briefAuditAttempt = buildWorkSessionTaskContract("Audit this repository.", { reportDepth: "brief" });
  assert.equal(briefAuditAttempt.reportDepth, "full", "audit cannot be downgraded to brief");
  assert.equal(briefAuditAttempt.requireCompleteReport, true);
  const briefEnforcedAttempt = buildWorkSessionTaskContract("Implement a review panel", {
    workflowMode: "kontrol_enforced",
    reportDepth: "brief",
  });
  assert.equal(briefEnforcedAttempt.reportDepth, "full", "kontrol_enforced cannot be downgraded to brief");
  assert.equal(briefEnforcedAttempt.requireCompleteReport, true);
  const briefExplicitAnalysis = buildWorkSessionTaskContract("Fix the parser, then provide a full report and analysis.", {
    reportDepth: "brief",
  });
  assert.equal(briefExplicitAnalysis.reportDepth, "full", "explicit full-analysis request cannot be downgraded to brief");
  assert.equal(briefExplicitAnalysis.requireCompleteReport, true);
}

// 2. 12-area, 400-observation direct audit + source revision matching + source partitioning.
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-report-restoration-"));
  try {
    const db = openDatabase(root);
    const workSessions = createWorkSessionManager(db);
    db.sqlite.prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'managed', 1, ?, ?)",
    ).run("ws-report-test", root, new Date().toISOString(), new Date().toISOString());
    const refA = "a".repeat(40);
    const refB = "b".repeat(40);
    const areas = Array.from({ length: 12 }, (_, i) => `area_${i + 1}`);

    const session = workSessions.create({
      workspaceSessionId: "ws-report-test",
      submittedBy: "direct-audit",
      completionPolicy: "reviewer_approval_required",
      taskKind: "audit",
      taskContract: {
        taskKind: "audit",
        originalTask: "Analyze all 12 areas",
        requiredComponents: areas,
        requireCompleteReport: true,
        reportDepth: "full",
        auditSource: { kind: "git", ref: refA },
      },
    });

    // Log 400 tool events (putting area_1 evidence well outside the latest 20 events).
    for (let i = 0; i < 12; i++) {
      workSessions.logToolEvent({
        workSessionId: session.id,
        workspaceSessionId: "ws-report-test",
        tool: "read",
        path: `src/area_${i + 1}/index.ts`,
        inputJson: JSON.stringify({ path: `src/area_${i + 1}/index.ts`, _kontrolSource: { kind: "git", ref: refA } }),
        success: true,
        elapsedMs: 1,
      });
    }
    for (let i = 0; i < 388; i++) {
      workSessions.logToolEvent({
        workSessionId: session.id,
        workspaceSessionId: "ws-report-test",
        tool: "read",
        path: `src/extra/file_${i}.ts`,
        inputJson: JSON.stringify({ path: `src/extra/file_${i}.ts` }),
        success: true,
        elapsedMs: 1,
      });
    }

    workSessions.updateAuditCoverage(
      session.id,
      areas.map((area, i) => ({
        area,
        status: "inspected",
        evidenceReferences: [`src/area_${i + 1}/index.ts:1`],
        sourceRevision: refA,
      })),
    );

    const updatedSession = workSessions.get(session.id)!;
    const allEvents = workSessions.getAllToolEvents(session.id);
    assert.equal(allEvents.length, 400);

    // Before submission: readyToSubmitReport is true, completionEligible is false (report_missing).
    const currentEval = evaluateWorkSessionAuditCompletion({
      session: updatedSession,
      observedToolEvents: allEvents,
    });
    assert.equal(currentEval.readyToSubmitReport, true, "12-area verified audit must be readyToSubmitReport");
    assert.equal(currentEval.completionEligible, false);
    assert.equal(currentEval.evidenceRevisionMismatch, false);

    // Prospective candidate with matching sourceSnapshot: eligible!
    const candidateEval = evaluateWorkSessionAuditCompletion({
      session: updatedSession,
      sourceSnapshot: { kind: "git", ref: refA },
      observedToolEvents: allEvents,
      completionReportId: "validated-direct-audit-candidate",
      allowPendingSessionApproval: true,
    });
    assert.equal(candidateEval.completionEligible, true, "prospective candidate on matching refA must be eligible");
    assert.deepEqual(candidateEval.blockingReasons, []);

    // Approval with matching snapshotRef: eligible!
    const approvalEval = evaluateWorkSessionAuditCompletion({
      session: { ...updatedSession, status: "awaiting_review", reviewEpoch: 1 },
      latestSubmission: { id: "sub-1", snapshotRef: refA },
      observedToolEvents: allEvents,
      completionReportId: "receipt-1",
      allowPendingSessionApproval: true,
    });
    assert.equal(approvalEval.completionEligible, true, "approval on matching refA must be eligible");

    // Drifted sourceSnapshot (refB): blocked with evidence_revision_mismatch!
    const driftedEval = evaluateWorkSessionAuditCompletion({
      session: updatedSession,
      sourceSnapshot: { kind: "git", ref: refB },
      observedToolEvents: allEvents,
      completionReportId: "validated-direct-audit-candidate",
      allowPendingSessionApproval: true,
    });
    assert.equal(driftedEval.completionEligible, false);
    assert.equal(driftedEval.evidenceRevisionMismatch, true);
    assert.ok(driftedEval.blockingReasons.includes("evidence_revision_mismatch"));

    // Source partitioning in updateAuditCoverage: moving area_1 to refB drops refA's evidence refs.
    const partitioned = workSessions.updateAuditCoverage(session.id, [
      { area: "area_1", status: "inspected", evidenceReferences: ["src/area_1/v2.ts:1"], sourceRevision: refB },
    ]);
    const area1 = partitioned.find((a) => a.area === "area_1")!;
    assert.deepEqual(area1.evidenceReferences, ["src/area_1/v2.ts:1"], "new sourceRevision must not union old evidence refs");
    assert.equal(area1.sourceRevision, refB);

    // Unversioned legacy evidence must NEVER be inherited into a verified sourceRevision,
    // and missing revision provenance must fail closed when a verified source exists.
    const legacySession = workSessions.create({
      workspaceSessionId: "ws-report-test",
      submittedBy: "direct-audit",
      completionPolicy: "reviewer_approval_required",
      taskKind: "audit",
      taskContract: {
        taskKind: "audit",
        originalTask: "Audit legacy provenance",
        requiredComponents: ["area_legacy"],
        requireCompleteReport: true,
        reportDepth: "full",
        auditSource: { kind: "git", ref: refA },
      },
    });
    workSessions.logToolEvent({
      workSessionId: legacySession.id,
      workspaceSessionId: "ws-report-test",
      tool: "read",
      path: "src/legacy/old.ts",
      inputJson: JSON.stringify({ path: "src/legacy/old.ts" }),
      success: true,
      elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(legacySession.id, [
      { area: "area_legacy", status: "inspected", evidenceReferences: ["src/legacy/old.ts:1"] },
    ]);
    const missingProvEval = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(legacySession.id)!,
      sourceSnapshot: { kind: "git", ref: refA },
      observedToolEvents: workSessions.getAllToolEvents(legacySession.id),
      completionReportId: "candidate",
      allowPendingSessionApproval: true,
    });
    assert.equal(missingProvEval.completionEligible, false, "unversioned inspected record must fail closed against verified source");
    assert.ok(missingProvEval.blockingReasons.some((r) => r.startsWith("unverified_evidence:")));

    // Upgrading the area to refA must NOT inherit old unversioned evidence references.
    const upgraded = workSessions.updateAuditCoverage(legacySession.id, [
      { area: "area_legacy", status: "inspected", evidenceReferences: ["src/legacy/new.ts:1"], sourceRevision: refA },
    ]);
    assert.deepEqual(
      upgraded.find((a) => a.area === "area_legacy")?.evidenceReferences,
      ["src/legacy/new.ts:1"],
      "unversioned evidence must not be inherited into a verified source revision",
    );

    // Adversarial stale-observation reuse: reading src/stale.ts at refA, then
    // stamping coverage with refB WITHOUT re-reading at refB must fail closed!
    const staleObsSession = workSessions.create({
      workspaceSessionId: "ws-report-test",
      submittedBy: "direct-audit",
      completionPolicy: "reviewer_approval_required",
      taskKind: "audit",
      taskContract: {
        taskKind: "audit",
        originalTask: "Audit stale observation reuse",
        requiredComponents: ["area_stale"],
        requireCompleteReport: true,
        reportDepth: "full",
        auditSource: { kind: "git", ref: refA },
      },
    });
    workSessions.logToolEvent({
      workSessionId: staleObsSession.id,
      workspaceSessionId: "ws-report-test",
      tool: "read",
      path: "src/stale.ts",
      inputJson: JSON.stringify({ path: "src/stale.ts", _kontrolSource: { kind: "git", ref: refA } }),
      success: true,
      elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(staleObsSession.id, [
      { area: "area_stale", status: "inspected", evidenceReferences: ["src/stale.ts:1"], sourceRevision: refB },
    ]);
    const staleObsEval = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(staleObsSession.id)!,
      sourceSnapshot: { kind: "git", ref: refB },
      observedToolEvents: workSessions.getSuccessfulInspectionEvents!(staleObsSession.id),
      completionReportId: "candidate",
      allowPendingSessionApproval: true,
    });
    assert.equal(staleObsEval.completionEligible, false, "observation stamped with refA must not substantiate refB coverage");
    assert.ok(staleObsEval.blockingReasons.includes("unverified_evidence:area_stale"));

    // After re-reading src/stale.ts at refB, the same area becomes verified!
    workSessions.logToolEvent({
      workSessionId: staleObsSession.id,
      workspaceSessionId: "ws-report-test",
      tool: "read",
      path: "src/stale.ts",
      inputJson: JSON.stringify({ path: "src/stale.ts", _kontrolSource: { kind: "git", ref: refB } }),
      success: true,
      elapsedMs: 1,
    });
    const freshObsEval = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(staleObsSession.id)!,
      sourceSnapshot: { kind: "git", ref: refB },
      observedToolEvents: workSessions.getSuccessfulInspectionEvents!(staleObsSession.id),
      completionReportId: "candidate",
      allowPendingSessionApproval: true,
    });
    assert.equal(freshObsEval.completionEligible, true, "re-reading at refB must substantiate refB coverage");

    // K-3a: unstamped observation cannot substantiate a verifiedSourceRef audit.
    const unstampedSession = workSessions.create({
      workspaceSessionId: "ws-report-test",
      submittedBy: "direct-audit",
      completionPolicy: "reviewer_approval_required",
      taskKind: "audit",
      taskContract: {
        taskKind: "audit",
        originalTask: "Audit unstamped observation rejection",
        requiredComponents: ["area_unstamped"],
        requireCompleteReport: true,
        reportDepth: "full",
        auditSource: { kind: "git", ref: refA },
      },
    });
    workSessions.logToolEvent({
      workSessionId: unstampedSession.id,
      workspaceSessionId: "ws-report-test",
      tool: "read",
      path: "src/unstamped.ts",
      inputJson: JSON.stringify({ path: "src/unstamped.ts" }),
      success: true,
      elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(unstampedSession.id, [
      { area: "area_unstamped", status: "inspected", evidenceReferences: ["src/unstamped.ts:1"], sourceRevision: refA },
    ]);
    const unstampedEval = evaluateWorkSessionAuditCompletion({
      session: workSessions.get(unstampedSession.id)!,
      sourceSnapshot: { kind: "git", ref: refA },
      observedToolEvents: workSessions.getSuccessfulInspectionEvents!(unstampedSession.id),
      completionReportId: "candidate",
      allowPendingSessionApproval: true,
    });
    assert.equal(unstampedEval.completionEligible, false, "K-3a: unstamped read must fail closed against verifiedSourceRef");
    assert.ok(unstampedEval.blockingReasons.includes("unverified_evidence:area_unstamped"));

    // >5,000-event audit scalability (K-1): early read survives 5,100 subsequent
    // non-inspection events ALL THE WAY through submitForReview -> approve -> projectWorkResult!
    const largeWsRoot = join(root, "large-ws");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(largeWsRoot, "src"), { recursive: true });
    writeFileSync(join(largeWsRoot, "src", "early.ts"), "export const early = 1;\n");
    const largeCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(root, "snaps") });
    const largeSnap = await largeCheckpoints.reviewChanges({
      workspaceId: "ws-report-test",
      root: largeWsRoot,
      since: "workspace_open",
      markReviewed: false,
    });
    const largeSource = {
      kind: (largeSnap.snapshot?.kind ?? largeSnap.snapshotKind) as "git" | "filesystem",
      ref: (largeSnap.snapshot?.ref ?? largeSnap.snapshotRef)!,
    };
    const largeSession = workSessions.create({
      workspaceSessionId: "ws-report-test",
      submittedBy: "direct-audit",
      completionPolicy: "reviewer_approval_required",
      ownerContextId: "owner:large",
      principalId: "principal:large",
      taskKind: "audit",
      taskContract: {
        taskKind: "audit",
        originalTask: "Large >5000 event audit",
        requiredComponents: ["area_early"],
        requireCompleteReport: true,
        reportDepth: "full",
        auditSource: largeSource,
      },
    });
    workSessions.logToolEvent({
      workSessionId: largeSession.id,
      workspaceSessionId: "ws-report-test",
      tool: "read",
      path: "src/early.ts",
      inputJson: JSON.stringify({ path: "src/early.ts", _kontrolSource: largeSource }),
      success: true,
      elapsedMs: 1,
    });
    workSessions.updateAuditCoverage(largeSession.id, [
      { area: "area_early", status: "inspected", evidenceReferences: ["src/early.ts:1"], sourceRevision: largeSource.ref },
    ]);
    const insertNoise = db.sqlite.prepare(
      "insert into work_session_tool_events (id, work_session_id, workspace_session_id, tool, input_json, path, success, elapsed_ms, created_at) values (?, ?, ?, 'bash', '{}', null, 1, 1, ?)",
    );
    const nowIso = new Date().toISOString();
    db.sqlite.transaction(() => {
      for (let i = 0; i < 5100; i++) {
        insertNoise.run(`wste_noise_${i}`, largeSession.id, "ws-report-test", nowIso);
      }
    })();
    const targetedEvents = workSessions.getSuccessfulInspectionEvents!(largeSession.id);
    assert.equal(targetedEvents.length, 1);
    assert.equal(targetedEvents[0]?.path, "src/early.ts");

    const largeSessionFresh = workSessions.get(largeSession.id)!;
    const largeAgentRegistry = createAgentRegistryManager(db);
    const largeEventStore = createEventStore(db);
    const largeContMgr = createContinuationManager(db);
    const largeWorkflow = createReviewWorkflowService({
      db,
      workSessions,
      agentRegistry: largeAgentRegistry,
      eventStore: largeEventStore,
      continuationManager: largeContMgr,
      reviewCheckpoints: largeCheckpoints,
      workspaces: { getWorkspace: () => ({ root: largeWsRoot }) } as any,
    });
    const largeFinding = {
      id: "LARGE-1",
      area: "area_early",
      severity: "P2" as const,
      file: "src/early.ts",
      observedBehavior: "Verified early read survived 5,100 noise events.",
      violatedInvariant: "Test invariant.",
      evidenceReceiptIds: ["src/early.ts:1"],
      requiredCorrection: "None required.",
      regressionTests: [],
      disposition: "DEFERRED" as const,
    };
    const largeEval = evaluateWorkSessionAuditCompletion({
      session: largeSessionFresh,
      sourceSnapshot: largeSource,
      observedToolEvents: targetedEvents,
      completionReportId: "validated-direct-audit-candidate",
      allowPendingSessionApproval: true,
    });
    assert.equal(largeEval.completionEligible, true);
    const largeCovSha = directAuditCoverageDigest(largeSessionFresh);
    const largeRepSha = directAuditReportDigest({
      reportVersion: 2,
      coverageSha256: largeCovSha,
      summary: "Large audit report.",
      findings: [largeFinding],
      coverage: largeEval.coverage,
      observedCoverage: largeSessionFresh.auditCoverage,
      workspaceSessionId: "ws-report-test",
      source: largeSource,
    });
    const largeSub = await largeWorkflow.submitForReview({
      workSessionId: largeSession.id,
      message: "Direct audit report",
      directAuditReport: {
        summary: "Large audit report.",
        reportSha256: largeRepSha,
        coverageSha256: largeCovSha,
        expectedStatus: largeSessionFresh.status,
        expectedReviewEpoch: largeSessionFresh.reviewEpoch,
        expectedLatestSubmissionId: undefined,
        authorizeSession: () => true,
        authorizeOrigin: () => true,
      },
      snapshotKind: largeSource.kind,
      snapshotRef: largeSource.ref,
      snapshotCommit: largeSource.kind === "git" ? largeSource.ref : undefined,
      summaryJson: JSON.stringify({
        kind: "audit_report",
        reportVersion: 2,
        reportSha256: largeRepSha,
        coverageSha256: largeCovSha,
        reportSummary: "Large audit report.",
        auditLifecycleState: largeEval.auditLifecycleState,
        coverage: largeEval.coverage,
        evidenceReferences: largeEval.evidenceReferences,
        blockers: [],
        findings: [largeFinding],
      }),
      files: 0,
      additions: 0,
      removals: 0,
    });
    assert.ok(largeSub.submissionId, "K-1: >5,000-event audit must pass submitForReview commit");
    await largeWorkflow.provideFeedback({
      sessionId: largeSession.id,
      submissionId: largeSub.submissionId,
      diffSha256: largeSub.diffSha256,
      reviewEpoch: largeSub.reviewEpoch,
      verdict: "approve",
      invocationOrigin: "authenticated_reviewer",
      reviewerId: "independent-reviewer",
      reviewerPrincipalId: "principal:independent",
    });
    assert.equal(workSessions.get(largeSession.id)?.status, "approved", "K-1: >5,000-event audit must pass reviewer approval");
    const largeProjection = projectWorkResult({
      workSessions,
      agentRegistry: largeAgentRegistry,
      eventStore: largeEventStore,
      workspaces: { getWorkspace: () => ({ root }) },
    } as unknown as BridgeConfig, largeSession.id);
    assert.equal(largeProjection?.auditCompleteness.auditLifecycleState, "audit_complete", "K-1: projectWorkResult must see early read");
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 3. Multibyte UTF-8 sliceUtf8Page effectiveOffset accounting & emoji boundary splits.
{
  const text = "€€€"; // 3 bytes each -> 9 bytes total
  const midPage = sliceUtf8Page(text, 1, 3); // offset 1 is mid-character, advances to 3
  assert.equal(midPage.effectiveOffset, 3);
  assert.equal(midPage.returnedBytes, 3);
  assert.equal(midPage.text, "€");
  assert.equal(midPage.nextOffset, 6);

  // Full multi-page reconstruction with 1-, 2-, 3-, and 4-byte UTF-8 characters split at 5-byte boundaries.
  const mixed = "START🚀é€🔥MIDDLE€é🚀END";
  const expectedSha = createHash("sha256").update(mixed, "utf8").digest("hex");
  const expectedBytes = Buffer.byteLength(mixed, "utf8");
  let cursor = 0;
  let totalRead = 0;
  const parts: string[] = [];
  for (let i = 0; i < 64; i++) {
    const p = sliceUtf8Page(mixed, cursor, 5);
    assert.equal(p.effectiveOffset, cursor);
    assert.equal(Buffer.byteLength(p.text, "utf8"), p.returnedBytes);
    parts.push(p.text);
    totalRead += p.returnedBytes;
    if (p.nextOffset === undefined) break;
    assert.ok(p.nextOffset > cursor);
    cursor = p.nextOffset;
  }
  const reconstructed = parts.join("");
  assert.equal(reconstructed, mixed);
  assert.equal(totalRead, expectedBytes);
  assert.equal(createHash("sha256").update(reconstructed, "utf8").digest("hex"), expectedSha);
}

// 4. WebUI mission-panel report reader (stable load + deliberate ack + drift suppression + direct audit).
{
  const dom = new JSDOM("<body></body>");
  globalThis.document = dom.window.document;
  const waitUntilSettled = async (view: any, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (view.auditReport && view.auditReport.status !== "loading" && !view.auditReport.acknowledging) return;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  try {
    const body = "FIRST_MARKER" + "€".repeat(23000) + "LAST_MARKER";
    const sha = createHash("sha256").update(body).digest("hex");

    // 4a. Stable two-page load -> displays FIRST_MARKER and LAST_MARKER, ZERO auto-ack!
    const stableCalls: string[] = [];
    let hydratedCount = 0;
    const stableView: any = {
      runId: "run-stable",
      workSessionId: "ws-ui-1",
      auditCompleteness: {
        auditLifecycleState: "investigation_in_progress",
        coverage: { requiredComponents: ["src"], inspectedComponents: [], blockedComponents: [] },
        missingComponents: ["src"],
        evidenceReferences: [],
        reportDeliveryState: "execution_completed",
        blockingReasons: ["report_truncated"],
      },
    };
    setMissionHost({
      scheduleRender() {},
      newClientMutationId: () => "mut-1",
      getApp: () => ({} as any),
      refreshMission: async () => { stableCalls.push("refresh"); },
      hydrateWorkSessionSnapshot: async () => { hydratedCount += 1; },
      callServerToolChecked: async ({ name, arguments: args }) => {
        stableCalls.push(name);
        if (name === "get_acp_run_output") {
          const page = sliceUtf8Page(body, Number(args.offset), Number(args.limit));
          return {
            content: [],
            structuredContent: {
              ...page,
              runId: stableView.runId,
              contentSha256: sha,
              reportDeliveryState: page.nextOffset ? "report_partial" : "report_delivered",
            },
          };
        }
        if (name === "acknowledge_acp_run_output") {
          return { content: [], structuredContent: { acknowledged: true } };
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    });
    const panel = renderAuditCoveragePanel(stableView);
    document.body.replaceChildren(panel);
    const loadBtn = Array.from(panel.querySelectorAll("button")).find((b) => /Load full report/i.test(b.textContent ?? ""));
    assert.ok(loadBtn, "Load full report button must be rendered");
    loadBtn!.click();
    await waitUntilSettled(stableView);

    assert.deepEqual(stableCalls, ["get_acp_run_output", "get_acp_run_output"], "loading must never auto-acknowledge");
    assert.equal(panel.textContent?.includes("FIRST_MARKER"), true, "FIRST_MARKER must be visible");
    assert.equal(panel.textContent?.includes("LAST_MARKER"), true, "LAST_MARKER must be visible");
    assert.equal(stableView.notice?.tone, undefined);

    // Now click the deliberate "Acknowledge receipt" button -> 1 ack + 1 snapshot hydration!
    const ackBtn = Array.from(panel.querySelectorAll("button")).find((b) => /Acknowledge receipt/i.test(b.textContent ?? ""));
    assert.ok(ackBtn, "separate Acknowledge receipt button must appear after load");
    ackBtn!.click();
    await waitUntilSettled(stableView);
    assert.deepEqual(stableCalls, ["get_acp_run_output", "get_acp_run_output", "acknowledge_acp_run_output"]);
    assert.equal(hydratedCount, 1, "acknowledgement must hydrate work session snapshot");

    // 4b. Digest drift on page 2 -> error shown, acknowledgement suppressed!
    const driftCalls: string[] = [];
    const driftView: any = {
      runId: "run-drift",
      workSessionId: "ws-ui-2",
      auditCompleteness: stableView.auditCompleteness,
    };
    setMissionHost({
      scheduleRender() {},
      newClientMutationId: () => "mut-2",
      getApp: () => ({} as any),
      refreshMission: async () => { driftCalls.push("refresh"); },
      callServerToolChecked: async ({ name, arguments: args }) => {
        driftCalls.push(name);
        if (name === "get_acp_run_output") {
          const page = sliceUtf8Page(body, Number(args.offset), Number(args.limit));
          return {
            content: [],
            structuredContent: {
              ...page,
              runId: driftView.runId,
              contentSha256: Number(args.offset) > 0 ? "c".repeat(64) : sha,
              reportDeliveryState: page.nextOffset ? "report_partial" : "report_delivered",
            },
          };
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    });
    const driftPanel = renderAuditCoveragePanel(driftView);
    document.body.replaceChildren(driftPanel);
    driftPanel.querySelector("button")?.click();
    await waitUntilSettled(driftView);
    assert.deepEqual(driftCalls, ["get_acp_run_output", "get_acp_run_output"], "drift must suppress acknowledgement");
    assert.equal(driftView.notice?.tone, "error");
    assert.equal(driftPanel.textContent?.includes("FIRST_MARKER"), false);

    // 4c. Direct audit (no view.runId) opens via get_direct_audit_contract without requiring a worker!
    const directCalls: string[] = [];
    const directView: any = {
      workSessionId: "ws-direct-1",
      auditCompleteness: {
        auditLifecycleState: "inspection_complete",
        coverage: { requiredComponents: ["src"], inspectedComponents: ["src"], blockedComponents: [] },
        missingComponents: [],
        evidenceReferences: ["src/a.ts:1"],
        reportDeliveryState: "report_delivered",
        blockingReasons: [],
      },
    };
    setMissionHost({
      scheduleRender() {},
      newClientMutationId: () => "mut-3",
      getApp: () => ({} as any),
      refreshMission: async () => {},
      callServerToolChecked: async ({ name }) => {
        directCalls.push(name);
        return {
          content: [{ type: "text", text: "DIRECT_AUDIT_REPORT_BODY" }],
          structuredContent: { reportSummary: "DIRECT_AUDIT_REPORT_BODY", reportSha256: "d".repeat(64) },
        };
      },
    });
    const directPanel = renderAuditCoveragePanel(directView);
    document.body.replaceChildren(directPanel);
    directPanel.querySelector("button")?.click();
    await waitUntilSettled(directView);
    assert.deepEqual(directCalls, ["get_direct_audit_contract"]);
    assert.equal(directPanel.textContent?.includes("DIRECT_AUDIT_REPORT_BODY"), true);

    // 4d. Stale selection race: switching view.runId mid-pagination aborts stale load without rendering old content.
    let resolveDelayedPage!: (value: any) => void;
    const raceView: any = {
      runId: "run-old",
      workSessionId: "ws-race-1",
      auditCompleteness: stableView.auditCompleteness,
    };
    setMissionHost({
      scheduleRender() {},
      newClientMutationId: () => "mut-4",
      getApp: () => ({} as any),
      refreshMission: async () => {},
      callServerToolChecked: () => new Promise((resolve) => { resolveDelayedPage = resolve; }),
    });
    const racePanel = renderAuditCoveragePanel(raceView);
    document.body.replaceChildren(racePanel);
    racePanel.querySelector("button")?.click();
    // Switch selected run before the first page resolves.
    raceView.runId = "run-new";
    resolveDelayedPage({
      content: [],
      structuredContent: {
        runId: "run-old",
        text: "STALE_OLD_RUN_TEXT",
        totalBytes: 18,
        returnedBytes: 18,
        contentSha256: createHash("sha256").update("STALE_OLD_RUN_TEXT").digest("hex"),
        reportDeliveryState: "report_delivered",
      },
    });
    await waitUntilSettled(raceView);
    assert.equal(racePanel.textContent?.includes("STALE_OLD_RUN_TEXT"), false, "stale run response must never render");
    assert.equal(raceView.notice?.tone, "error");

    // 4e. K-6: already-acknowledged report does NOT re-show "Acknowledge receipt" on View/Reload,
    // and storageTruncated report renders retained text + warning while hiding "Acknowledge receipt".
    const ackedView: any = {
      runId: "run-acked",
      workSessionId: "ws-acked-1",
      auditCompleteness: {
        ...stableView.auditCompleteness,
        reportDeliveryState: "report_delivered",
        blockingReasons: [],
      },
    };
    setMissionHost({
      scheduleRender() {},
      newClientMutationId: () => "mut-5",
      getApp: () => ({} as any),
      refreshMission: async () => {},
      callServerToolChecked: async () => ({
        content: [],
        structuredContent: {
          runId: "run-acked",
          text: "ALREADY_ACKED_BODY",
          totalBytes: 18,
          returnedBytes: 18,
          contentSha256: createHash("sha256").update("ALREADY_ACKED_BODY").digest("hex"),
          reportDeliveryState: "report_delivered",
          reportAcknowledged: true,
        },
      }),
    });
    const ackedPanel = renderAuditCoveragePanel(ackedView);
    document.body.replaceChildren(ackedPanel);
    ackedPanel.querySelector("button")?.click();
    await waitUntilSettled(ackedView);
    assert.equal(ackedPanel.textContent?.includes("ALREADY_ACKED_BODY"), true);
    assert.equal(
      Array.from(ackedPanel.querySelectorAll("button")).some((b) => /Acknowledge receipt/i.test(b.textContent ?? "")),
      false,
      "K-6: already-acknowledged report must not re-show Acknowledge receipt button",
    );

    const truncView: any = {
      runId: "run-trunc",
      workSessionId: "ws-trunc-1",
      auditCompleteness: stableView.auditCompleteness,
    };
    setMissionHost({
      scheduleRender() {},
      newClientMutationId: () => "mut-6",
      getApp: () => ({} as any),
      refreshMission: async () => {},
      callServerToolChecked: async () => ({
        content: [],
        structuredContent: {
          runId: "run-trunc",
          text: "RETAINED_TRUNCATED_TAIL",
          totalBytes: 23,
          returnedBytes: 23,
          contentSha256: createHash("sha256").update("RETAINED_TRUNCATED_TAIL").digest("hex"),
          reportDeliveryState: "storage_truncated",
          storageTruncated: true,
          originalBytes: 3000000,
        },
      }),
    });
    const truncPanel = renderAuditCoveragePanel(truncView);
    document.body.replaceChildren(truncPanel);
    truncPanel.querySelector("button")?.click();
    await waitUntilSettled(truncView);
    assert.equal(truncPanel.textContent?.includes("RETAINED_TRUNCATED_TAIL"), true, "K-6: storageTruncated report must display retained tail");
    assert.equal(truncPanel.textContent?.includes("storage truncated"), true, "K-6: storageTruncated warning must render");
    assert.equal(
      Array.from(truncPanel.querySelectorAll("button")).some((b) => /Acknowledge receipt/i.test(b.textContent ?? "")),
      false,
      "K-6: storageTruncated report must suppress Acknowledge receipt button",
    );

    // 4d. Plain no-run implementation must NOT show direct-audit Load button;
    // unsubmitted direct-audit draft must NOT be marked acknowledged=true.
    const plainImplView: any = {
      workSessionId: "ws-plain-impl",
      auditCompleteness: {
        auditLifecycleState: "implementation_report_pending",
        coverage: { requiredComponents: [], inspectedComponents: [], blockedComponents: [] },
        missingComponents: [],
        evidenceReferences: [],
        blockingReasons: ["report_missing"],
      },
    };
    const plainImplPanel = renderAuditCoveragePanel(plainImplView);
    assert.equal(
      Array.from(plainImplPanel.querySelectorAll("button")).length,
      0,
      "plain no-run implementation must not render a direct-audit report loader",
    );

    const draftDirectView: any = {
      workSessionId: "ws-direct-draft",
      auditCompleteness: {
        auditLifecycleState: "investigation_in_progress",
        coverage: { requiredComponents: ["src/"], inspectedComponents: [], blockedComponents: [] },
        missingComponents: ["src/"],
        evidenceReferences: [],
        blockingReasons: ["missing_required_audit_coverage"],
      },
    };
    setMissionHost({
      scheduleRender() {},
      newClientMutationId: () => "mut-7",
      getApp: () => ({} as any),
      refreshMission: async () => {},
      callServerToolChecked: async () => ({
        content: [{ type: "text", text: "No direct audit report recorded yet." }],
        structuredContent: { reportSummary: undefined, reportSha256: undefined },
      }),
    });
    const draftDirectPanel = renderAuditCoveragePanel(draftDirectView);
    document.body.replaceChildren(draftDirectPanel);
    draftDirectPanel.querySelector("button")?.click();
    await waitUntilSettled(draftDirectView);
    assert.equal(draftDirectView.auditReport?.acknowledged, false, "unsubmitted direct audit draft must not be marked acknowledged=true");
  } finally {
    dom.window.close();
  }
}

// 5. Route parity & root-level evidence matching (P0 #3 + P1 #4).
{
  // 5a. canonicalIntentFingerprint distinguishes direct brief vs full, while enforced normalizes to full.
  const directBrief = canonicalIntentFingerprint({
    task: "Fix typo in helper",
    completionPolicy: "agent_completion",
    workflowMode: "direct",
    reportDepth: "brief",
  });
  const directFull = canonicalIntentFingerprint({
    task: "Fix typo in helper",
    completionPolicy: "agent_completion",
    workflowMode: "direct",
    reportDepth: "full",
  });
  assert.notEqual(directBrief.intentFingerprint, directFull.intentFingerprint, "direct brief vs full must have distinct intent fingerprints");
  assert.equal(directBrief.intent.reportDepth, "brief");
  assert.equal(directFull.intent.reportDepth, "full");

  const enforcedDefault = canonicalIntentFingerprint({
    task: "Fix typo in helper",
    completionPolicy: "reviewer_approval_required",
    workflowMode: "kontrol_enforced",
  });
  const enforcedExplicitFull = canonicalIntentFingerprint({
    task: "Fix typo in helper",
    completionPolicy: "reviewer_approval_required",
    workflowMode: "kontrol_enforced",
    reportDepth: "full",
  });
  assert.equal(enforcedDefault.intentFingerprint, enforcedExplicitFull.intentFingerprint, "enforced default and explicit full must deduplicate");

  // 5b. workSessionInstructions includes full-report implementation requirements for BOTH native ACP and MCP workers.
  const fullContract = buildWorkSessionTaskContract("Fix parser", { workflowMode: "kontrol_enforced" });
  const nativeInstr = workSessionInstructions("ws-1", { capabilities: ["native_acp"] }, { taskContract: fullContract });
  const mcpInstr = workSessionInstructions("ws-1", { capabilities: [] }, { taskContract: fullContract });
  assert.match(nativeInstr, /evidence-backed implementation report/i, "native ACP worker must receive full-report prompt");
  assert.match(mcpInstr, /evidence-backed implementation report/i, "MCP worker must receive full-report prompt");

  // 5c. Root-level filename (README.md) backed by observed read passes; bare tool name ("read") still fails.
  const obsEvents = [
    { tool: "read", path: "README.md", success: true, inputJson: JSON.stringify({ path: "README.md", _kontrolSource: { kind: "filesystem", ref: "snap-root-1" } }) },
  ];
  const rootEval = evaluateWorkSessionAuditCompletion({
    session: {
      id: "ws-root-file",
      status: "in_progress",
      reviewEpoch: 0,
      taskKind: "audit",
      taskContract: {
        originalTask: "Audit README.md",
        taskKind: "audit",
        reportDepth: "full",
        requireCompleteReport: true,
        requiredComponents: ["README.md"],
        auditSource: { kind: "filesystem", ref: "snap-root-1" },
      },
      auditCoverage: [
        { area: "README.md", status: "inspected", evidenceReferences: ["README.md:1-10"], sourceRevision: "snap-root-1", updatedAt: new Date().toISOString() },
      ],
    },
    sourceSnapshot: { kind: "filesystem", ref: "snap-root-1" },
    observedToolEvents: obsEvents,
    allowPendingSessionApproval: true,
  });
  assert.equal(rootEval.inspectionComplete, true, "observed root-level README.md must satisfy coverage validation");

  const bareToolEval = evaluateWorkSessionAuditCompletion({
    session: {
      id: "ws-bare-tool",
      status: "in_progress",
      reviewEpoch: 0,
      taskKind: "audit",
      taskContract: {
        originalTask: "Audit README.md",
        taskKind: "audit",
        reportDepth: "full",
        requireCompleteReport: true,
        requiredComponents: ["README.md"],
        auditSource: { kind: "filesystem", ref: "snap-root-1" },
      },
      auditCoverage: [
        { area: "README.md", status: "inspected", evidenceReferences: ["read"], sourceRevision: "snap-root-1", updatedAt: new Date().toISOString() },
      ],
    },
    sourceSnapshot: { kind: "filesystem", ref: "snap-root-1" },
    observedToolEvents: obsEvents,
    allowPendingSessionApproval: true,
  });
  assert.equal(bareToolEval.inspectionComplete, false, "bare tool name 'read' must still be rejected");

  const rootFindingValidation = validateAuditReport({
    requiredAreas: ["README.md"],
    snapshotRef: "snap-root-1",
    observedToolEvents: obsEvents,
    findings: [
      {
        id: "ROOT-1",
        area: "README.md",
        severity: "P2",
        file: "README.md",
        observedBehavior: "Outdated install flag documented.",
        violatedInvariant: "Documentation must match CLI flags.",
        evidenceReceiptIds: ["README.md:1-10"],
        requiredCorrection: "Update flag name.",
        regressionTests: ["CLI help matches README"],
        disposition: "DEFERRED",
      },
    ],
  });
  assert.equal(rootFindingValidation.ok, true, `observed root-level README.md must pass validateAuditReport: ${rootFindingValidation.problems.join("; ")}`);

  // 5d. Canonical ImplementationReport substance validation (rejects "Done.", unexplained empty changes, fabricated verification).
  const doneOnly = validateImplementationReport({ text: "Done." });
  assert.equal(doneOnly.ok, false, "'Done.' must fail ImplementationReport validation");
  assert.ok(doneOnly.blockingReasons.includes("implementation_report_unstructured"));

  const unexplainedEmptyChanges = validateImplementationReport({
    summaryJson: JSON.stringify({
      implementationReport: {
        conclusion: "Reviewed the requested module and prepared a status report.",
        scope: ["src/auth.ts"],
        changes: [],
        verification: [{ check: "npm test", outcome: "not_run", evidenceReferences: [] }],
        remainingIssues: [],
        limitations: [],
        recommendedNextSteps: [],
      },
    }),
  });
  assert.equal(unexplainedEmptyChanges.ok, false, "empty changes without explanation must fail validation");
  assert.ok(unexplainedEmptyChanges.blockingReasons.includes("implementation_report_empty_changes_unexplained"));

  const fabricatedVerification = validateImplementationReport({
    observedToolEvents: [],
    summaryJson: JSON.stringify({
      implementationReport: {
        conclusion: "Updated parser validation to reject malformed tokens cleanly.",
        scope: ["src/parser.ts"],
        changes: [
          {
            file: "src/parser.ts",
            description: "Added bounds check on token length before slicing.",
            rationale: "Prevent malformed payloads from throwing uncaught range errors.",
          },
        ],
        verification: [{ check: "npm test", outcome: "passed", evidenceReferences: ["fabricated-receipt-1"] }],
        remainingIssues: [],
        limitations: [],
        recommendedNextSteps: [],
      },
    }),
  });
  assert.equal(fabricatedVerification.ok, false, "fabricated verification receipt must fail when observedToolEvents is supplied");
  assert.ok(fabricatedVerification.blockingReasons.includes("implementation_report_unverified_claim"));

  // 5d-2. Generic runId alone with zero execution events must fail for BOTH passed and failed claims!
  for (const claimedOutcome of ["passed", "failed"] as const) {
    const runIdOnlyClaim = validateImplementationReport({
      runId: "run-only-1",
      verifiedSourceRef: "snap-1",
      executionToolEvents: [],
      summaryJson: JSON.stringify({
        implementationReport: {
          conclusion: "Updated parser validation to reject malformed tokens cleanly.",
          scope: ["src/parser.ts"],
          changes: [{ file: "src/parser.ts", description: "Added bounds check on token length.", rationale: "Prevent malformed payloads from crashing." }],
          verification: [{ check: "npm test", outcome: claimedOutcome, evidenceReferences: ["run-only-1"] }],
          remainingIssues: [],
          limitations: [],
          recommendedNextSteps: [],
        },
      }),
    });
    assert.equal(runIdOnlyClaim.ok, false, `runId alone must never validate ${claimedOutcome} without a server-recorded execution receipt`);
    assert.ok(runIdOnlyClaim.blockingReasons.includes("implementation_report_unverified_claim"));
  }

  // 5d-3. Failed command execution validates "failed", NOT "passed"; passing command validates "passed", NOT "failed".
  const failedExecEvent = {
    id: 77,
    tool: "bash",
    inputJson: JSON.stringify({ commandPreview: "npm test", exitCode: 1, _kontrolSource: { kind: "git", ref: "snap-1" } }),
    outputSummary: "1 test failed",
    success: false,
  };
  const passedAgainstFailedExec = validateImplementationReport({
    verifiedSourceRef: "snap-1",
    executionToolEvents: [failedExecEvent],
    summaryJson: JSON.stringify({
      implementationReport: {
        conclusion: "Updated parser validation to reject malformed tokens cleanly.",
        scope: ["src/parser.ts"],
        changes: [{ file: "src/parser.ts", description: "Added bounds check on token length.", rationale: "Prevent malformed payloads from crashing." }],
        verification: [{ check: "npm test", outcome: "passed", evidenceReferences: ["npm test"] }],
        remainingIssues: [],
        limitations: [],
        recommendedNextSteps: [],
      },
    }),
  });
  assert.equal(passedAgainstFailedExec.ok, false, "failed command must NOT validate a 'passed' claim");
  const failedAgainstFailedExec = validateImplementationReport({
    verifiedSourceRef: "snap-1",
    executionToolEvents: [failedExecEvent],
    summaryJson: JSON.stringify({
      implementationReport: {
        conclusion: "Updated parser validation to reject malformed tokens cleanly.",
        scope: ["src/parser.ts"],
        changes: [{ file: "src/parser.ts", description: "Added bounds check on token length.", rationale: "Prevent malformed payloads from crashing." }],
        verification: [{ check: "npm test", outcome: "failed", evidenceReferences: ["npm test"] }],
        remainingIssues: [],
        limitations: [],
        recommendedNextSteps: [],
      },
    }),
  });
  assert.equal(failedAgainstFailedExec.ok, true, `failed command must validate a 'failed' claim: ${failedAgainstFailedExec.problems.join("; ")}`);

  // 5d-4. Markdown verification parser must NEVER default inconclusive/unknown outcomes to "passed".
  assert.equal(parseMarkdownVerificationOutcome("npm test: inconclusive ref:run1"), "inconclusive");
  assert.equal(parseMarkdownVerificationOutcome("npm test: maybe ok"), "inconclusive");
  assert.equal(parseMarkdownVerificationOutcome("npm test: not_run"), "not_run");
  assert.equal(parseMarkdownVerificationOutcome("npm test: failed"), "failed");
  assert.equal(parseMarkdownVerificationOutcome("npm test: passed"), "passed");

  // 5d-5. Mission criteria MUST NOT disable report substance validation ("Done." with verified criterion still fails!).
  const doneWithCriterion = evaluateWorkSessionAuditCompletion({
    session: {
      id: "ws-done-with-criterion",
      status: "awaiting_review",
      reviewEpoch: 1,
      taskKind: "implementation",
      taskContract: {
        originalTask: "Fix bug and deliver full report",
        taskKind: "implementation",
        reportDepth: "full",
        requireCompleteReport: true,
      },
    },
    latestSubmission: {
      id: "sub-done-1",
      snapshotRef: "snap-c1",
      message: "Done.",
    },
    criterionStates: [{ criterionId: "C1", status: "verified" }],
    observedToolEvents: [],
    allowPendingSessionApproval: true,
  });
  assert.equal(doneWithCriterion.completionEligible, false, "P0: 'Done.' with verified mission criterion must still fail completionEligible");
  assert.ok(doneWithCriterion.blockingReasons.includes("implementation_report_unstructured"));

  // 5e. Intent fingerprint version bump (v4) and distinct legacy v3 fingerprint.
  assert.equal(directBrief.intent.version, 4, "canonicalIntentFingerprint must emit version 4");
  assert.notEqual(directBrief.intentFingerprint, directBrief.legacyV3IntentFingerprint, "v4 fingerprint must differ from legacy v3");

  // 5e-2. Producer binding when a newer unrelated run exists on the same session.
  const origRun = { runId: "run-orig-1", workSessionId: "ws-multi-run", attemptNumber: 1 };
  const newerRun = { runId: "run-newer-2", workSessionId: "ws-multi-run", attemptNumber: 1 };
  const multiRunRegistry = {
    getRun: (id: string) => (id === origRun.runId ? origRun : id === newerRun.runId ? newerRun : undefined),
    getRunByWorkSessionId: () => newerRun,
  };
  const boundResolved = resolveSubmissionProducerRun(multiRunRegistry, "ws-multi-run", {
    producerRunId: origRun.runId,
    producerAttemptNumber: 1,
  });
  assert.equal(boundResolved.run?.runId, origRun.runId, "bound submission must resolve exact original run even when a newer run exists");
  assert.equal(boundResolved.mismatchReason, undefined);
  const unattributedResolved = resolveSubmissionProducerRun(multiRunRegistry, "ws-multi-run", {});
  assert.equal(unattributedResolved.run, undefined, "unattributed submission must never fall back to newest run");
  assert.equal(unattributedResolved.mismatchReason, "producer_reconciliation_required");

  // 5e-3. Exact dispatch attempt attribution: reject earlier attempt key, empty attempt history, and identity mismatch.
  const attemptRegistry = {
    getRun: () => ({ runId: "run-att-1", workSessionId: "ws-att", attemptNumber: 2 }),
    getRunByWorkSessionId: () => ({ runId: "run-att-1", workSessionId: "ws-att", attemptNumber: 2 }),
    listDispatchAttemptsForRun: () => [
      { runId: "run-att-1", attemptNumber: 1, dispatchIdempotencyKey: "key-attempt-1", executionIdentitySha256: "id-1" },
      { runId: "run-att-1", attemptNumber: 2, dispatchIdempotencyKey: "key-attempt-2", executionIdentitySha256: "id-2" },
    ],
  };
  const earlierKeyRes = resolveSubmissionProducerRun(attemptRegistry, "ws-att", {
    producerRunId: "run-att-1",
    producerAttemptNumber: 2,
    producerDispatchIdempotencyKey: "key-attempt-1",
  });
  assert.equal(earlierKeyRes.mismatchReason, "producer_dispatch_key_mismatch", "earlier attempt dispatch key must be rejected");
  const wrongIdentityRes = resolveSubmissionProducerRun(attemptRegistry, "ws-att", {
    producerRunId: "run-att-1",
    producerAttemptNumber: 2,
    producerDispatchIdempotencyKey: "key-attempt-2",
    producerExecutionIdentitySha256: "id-1",
  });
  assert.equal(wrongIdentityRes.mismatchReason, "producer_execution_identity_mismatch", "mismatched execution identity must be rejected");
  const exactMatchRes = resolveSubmissionProducerRun(attemptRegistry, "ws-att", {
    producerRunId: "run-att-1",
    producerAttemptNumber: 2,
    producerDispatchIdempotencyKey: "key-attempt-2",
    producerExecutionIdentitySha256: "id-2",
  });
  assert.equal(exactMatchRes.mismatchReason, undefined, "exact (session, run, attempt, key, identity) must pass");
  const emptyHistoryRes = resolveSubmissionProducerRun(
    { ...attemptRegistry, listDispatchAttemptsForRun: () => [] },
    "ws-att",
    { producerRunId: "run-att-1", producerAttemptNumber: 2, producerDispatchIdempotencyKey: "key-attempt-2" },
  );
  assert.equal(emptyHistoryRes.mismatchReason, "producer_reconciliation_required", "empty attempt history with supplied dispatch key must require reconciliation");

  // 5f. Failed live snapshot capture in tool-envelope must NOT silently fall back to historical auditSource.
  const envRoot = mkdtempSync(join(tmpdir(), "kontrol-envelope-fail-"));
  try {
    const db = openDatabase(envRoot);
    const wsMgr = createWorkSessionManager(db);
    const evStore = createEventStore(db);
    db.sqlite.prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'managed', 1, ?, ?)",
    ).run("ws-env-1", envRoot, new Date().toISOString(), new Date().toISOString());
    const s = wsMgr.create({
      workspaceSessionId: "ws-env-1",
      submittedBy: "direct-audit",
      taskKind: "audit",
      taskContract: {
        originalTask: "Audit repo",
        taskKind: "audit",
        reportDepth: "full",
        requireCompleteReport: true,
        auditSource: { kind: "filesystem", ref: "historical-ref-A" },
      },
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    const envelope = createToolEnvelope({
      config: {} as any,
      workspaces: {
        getWorkspace: () => ({ root: envRoot }),
        getCurrentWorkSessionId: () => s.id,
      } as any,
      reviewCheckpoints: {
        captureCurrentSnapshot: async () => {
          throw new Error("simulated snapshot capture failure");
        },
      } as any,
      workSessions: wsMgr,
      eventStore: evStore,
      connectionContext: { workSessionId: s.id } as any,
    });
    const observed = await envelope.resolveObservedSource("ws-env-1");
    assert.equal(observed, null, "failed live snapshot capture must return null");
    envelope.trackToolEvent("ws-env-1", "read", { path: "src/foo.ts" }, { content: [{ type: "text", text: "ok" }] }, 0, observed);
    const logged = wsMgr.getSuccessfulInspectionEvents?.(s.id) ?? [];
    assert.equal(logged.length, 1);
    const parsedInput = JSON.parse(logged[0]!.inputJson ?? "{}");
    assert.equal(parsedInput._kontrolSource, undefined, "failed live snapshot capture must NOT stamp historical auditSource");
    db.close();
  } finally {
    rmSync(envRoot, { recursive: true, force: true });
  }
}

console.log("report-restoration.test.ts: ALL ASSERTIONS PASSED");
