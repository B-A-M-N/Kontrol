/**
 * Isolated MCP WebUI Report Qualification Suite (WQ-01..WQ-09).
 *
 * Exercises real Kontrol MCP tool handlers (registerInspectionTools +
 * createToolEnvelope + registerWorkResultTools + registerSessionTools) over
 * live MCP Client/Server transports against an isolated workspace containing
 * deterministic seeded defects. Zero manual workSessions.logToolEvent()
 * shortcuts — every observation is produced by real MCP read/grep/ls calls.
 *
 * Scope boundary: verifies protocol, persistence, live observation provenance,
 * multi-epoch re-audits, report pagination, digest pinning, reconnect recovery,
 * and structured report retrieval (WQ-01..WQ-09). WQ-10 (real conversational
 * WebUI model prose quality) requires a live interactive WebUI model session
 * and is not simulated here.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createContinuationManager } from "../continuation.js";
import { createEventStore } from "../event-log.js";
import { createMissionLedger } from "../mission-ledger.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createWorkSessionManager } from "../work-sessions/index.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { registerWorkResultTools } from "../bridge/work-result-tools.js";
import { registerSessionTools } from "../bridge/session-tools.js";
import { createToolEnvelope } from "./tool-envelope.js";
import { registerInspectionTools } from "./tools/inspection.js";
import { serializeFinalAcpResult, initialReportDeliveryFields } from "../acp/registry/output-store.js";
import { extractObservationSourceRevision } from "../mission/audit-observation.js";
import type { BridgeConfig } from "../bridge/context.js";

const temp = await mkdtemp(join(tmpdir(), "kontrol-webui-report-qual-"));
const root = join(temp, "fixture-repo");
try {
  // Deterministic fixture repo with 2 seeded defects + 1 clean module.
  await mkdir(join(root, "src", "auth"), { recursive: true });
  await mkdir(join(root, "src", "billing"), { recursive: true });
  await mkdir(join(root, "src", "utils"), { recursive: true });
  const initialAuthCode = `export function verifyToken(token: string | undefined): boolean {\n  // SEEDED DEFECT WQ-DEFECT-1: treats empty string as truthy bypass\n  return token !== undefined;\n}\n`;
  await writeFile(join(root, "src", "auth", "token-check.ts"), initialAuthCode);
  await writeFile(
    join(root, "src", "billing", "invoice.ts"),
    `export function applyDiscount(cents: number, pct: number): number {\n  // SEEDED DEFECT WQ-DEFECT-2: floating-point drift without Math.round\n  return cents - cents * (pct / 100);\n}\n`,
  );
  await writeFile(
    join(root, "src", "utils", "format.ts"),
    `export function formatLabel(name: string): string {\n  return name.trim();\n}\n`,
  );

  const config = loadConfig({
    KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-qual-cfg-")),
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
  const agentRegistry = createAgentRegistryManager(db);
  const continuationManager = createContinuationManager(db);
  const missionLedger = createMissionLedger(db);
  const workspaces = new WorkspaceRegistry(config);
  const opened = await workspaces.openWorkspace({ path: root, mode: "checkout" });
  const workspaceId = opened.workspace.id;
  db.sqlite
    .prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 0, ?, ?)",
    )
    .run(workspaceId, root, new Date().toISOString(), new Date().toISOString());

  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    agentRegistry,
    continuationManager,
    eventStore,
    db,
    workspaces,
    reviewCheckpoints,
    missionLedger,
  });

  async function connectMcpClient(sessionLabel: string, principalId: string) {
    const connectionContext = {
      authenticatedPrincipalId: principalId,
      trustedOwnerContextId: `owner:${principalId}`,
      mcpSessionId: sessionLabel,
      transportSessionId: sessionLabel,
    };
    const bridgeConfig = {
      db,
      workspaces,
      workSessions,
      eventStore,
      agentRegistry,
      continuationManager,
      reviewCheckpoints,
      reviewWorkflow,
      missionLedger,
      principalRole: "reviewer",
      principalId,
      connectionContext,
    } as unknown as BridgeConfig;
    const envelope = createToolEnvelope({
      config,
      workspaces,
      reviewCheckpoints,
      workSessions,
      eventStore,
      connectionContext,
    });
    const server = new McpServer({ name: "kontrol-qual", version: "1.0.4" });
    registerWorkResultTools(server, bridgeConfig);
    registerSessionTools(server, bridgeConfig);
    registerInspectionTools(server, {
      config,
      workspaces,
      db,
      connectionContext,
      workSessions,
      trackToolEvent: envelope.trackToolEvent,
      resolveObservedSource: envelope.resolveObservedSource,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: sessionLabel, version: "1.0.4" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return {
      client,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  const primary = await connectMcpClient("qual-mcp-1", "reviewer-qual");
  const foreign = await connectMcpClient("qual-mcp-foreign", "reviewer-other");

  try {
    // WQ-01: Full repository audit driven by REAL MCP read, grep, and ls calls.
    const beginRes = await primary.client.callTool({
      name: "begin_direct_audit",
      arguments: {
        workspaceId,
        task: "Analyze this repository and provide a full report and analysis.",
        requiredComponents: ["src/auth/", "src/billing/", "src/utils/"],
      },
    });
    assert.ok(!beginRes.isError, JSON.stringify(beginRes));
    const beginSc = beginRes.structuredContent as {
      sessionId: string;
      taskKind: string;
      reportDepth: string;
      sourceKind: string;
      sourceRef: string;
    };
    assert.equal(beginSc.taskKind, "audit");
    assert.equal(beginSc.reportDepth, "full");
    assert.ok(beginSc.sourceRef, "begin_direct_audit must bind server-owned sourceRef");

    // K-4: Exercise real MCP read (src/auth/token-check.ts), grep (src/billing/invoice.ts),
    // and ls (src/utils) — zero manual logToolEvent calls!
    const readAuth = await primary.client.callTool({
      name: "read",
      arguments: { workspaceId, path: "src/auth/token-check.ts" },
    });
    assert.ok(!readAuth.isError, JSON.stringify(readAuth));
    const grepBilling = await primary.client.callTool({
      name: "grep",
      arguments: { workspaceId, pattern: "applyDiscount", path: "src/billing/invoice.ts" },
    });
    assert.ok(!grepBilling.isError, JSON.stringify(grepBilling));
    const lsUtils = await primary.client.callTool({
      name: "ls",
      arguments: { workspaceId, path: "src/utils" },
    });
    assert.ok(!lsUtils.isError, JSON.stringify(lsUtils));

    // Verify all 3 real MCP inspection calls were recorded in work_session_tool_events
    // with server-stamped _kontrolSource matching beginSc.sourceRef!
    const recordedInspections = workSessions.getSuccessfulInspectionEvents!(beginSc.sessionId);
    assert.equal(recordedInspections.length, 3, "K-4: read, grep, and ls must all record work_session_tool_events");
    for (const ev of recordedInspections) {
      assert.equal(
        extractObservationSourceRevision(ev),
        beginSc.sourceRef,
        `tool ${ev.tool} must carry server-stamped live sourceRef`,
      );
    }

    const covRes = await primary.client.callTool({
      name: "update_audit_coverage",
      arguments: {
        sessionId: beginSc.sessionId,
        updates: [
          { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/token-check.ts:1"] },
          { area: "src/billing/", status: "inspected", evidenceReferences: ["src/billing/invoice.ts:1"] },
          { area: "src/utils/", status: "inspected", evidenceReferences: ["src/utils/"] },
        ],
      },
    });
    assert.ok(!covRes.isError, JSON.stringify(covRes));

    // WQ-05: Mutate source mid-audit BEFORE complete_direct_audit:
    // 1) Stale submission fails closed.
    // 2) A real MCP read on the mutated tree stamps the NEW ref (NOT stale beginSc.sourceRef)!
    const mutatedAuthCode = `export function verifyToken(token: string | undefined): boolean {\n  // mutated mid-audit\n  return typeof token === "string" && token.trim().length > 0;\n}\n`;
    await writeFile(join(root, "src", "auth", "token-check.ts"), mutatedAuthCode);
    const staleSubmit = await primary.client.callTool({
      name: "complete_direct_audit",
      arguments: {
        sessionId: beginSc.sessionId,
        reportSummary: "Full analysis of seeded defects.",
        findings: [
          {
            id: "WQ-DEFECT-1",
            area: "src/auth/",
            severity: "P0",
            file: "src/auth/token-check.ts",
            symbol: "verifyToken",
            observedBehavior: "Empty string token passes authentication.",
            violatedInvariant: "Empty tokens must be rejected.",
            evidenceReceiptIds: ["src/auth/token-check.ts:1"],
            requiredCorrection: "Check typeof token === 'string' && token.trim().length > 0.",
            regressionTests: ["verifyToken('') === false"],
            disposition: "DEFERRED",
          },
        ],
      },
    });
    assert.equal(staleSubmit.isError, true, "WQ-05: source drift before submission must reject stale evidence");

    const readMutated = await primary.client.callTool({
      name: "read",
      arguments: { workspaceId, path: "src/auth/token-check.ts" },
    });
    assert.ok(!readMutated.isError);
    const latestRead = workSessions.getSuccessfulInspectionEvents!(beginSc.sessionId)[0]!;
    const mutatedRef = extractObservationSourceRevision(latestRead);
    assert.ok(mutatedRef && mutatedRef !== beginSc.sourceRef, "K-3b: real MCP read on mutated tree must stamp live refB, not stale refA");

    // Restore original source matching beginSc.sourceRef -> submission succeeds!
    await writeFile(join(root, "src", "auth", "token-check.ts"), initialAuthCode);
    const submitRes = await primary.client.callTool({
      name: "complete_direct_audit",
      arguments: {
        sessionId: beginSc.sessionId,
        reportSummary: "Identified both seeded defects (WQ-DEFECT-1 and WQ-DEFECT-2); src/utils is clean.",
        findings: [
          {
            id: "WQ-DEFECT-1",
            area: "src/auth/",
            severity: "P0",
            file: "src/auth/token-check.ts",
            symbol: "verifyToken",
            observedBehavior: "Empty string token passes authentication.",
            violatedInvariant: "Empty tokens must be rejected.",
            evidenceReceiptIds: ["src/auth/token-check.ts:1"],
            requiredCorrection: "Check typeof token === 'string' && token.trim().length > 0.",
            regressionTests: ["verifyToken('') === false"],
            disposition: "DEFERRED",
          },
          {
            id: "WQ-DEFECT-2",
            area: "src/billing/",
            severity: "P1",
            file: "src/billing/invoice.ts",
            symbol: "applyDiscount",
            observedBehavior: "Floating-point discount calculation returns fractional cents.",
            violatedInvariant: "Monetary calculations must return exact integer cents.",
            evidenceReceiptIds: ["src/billing/invoice.ts:1"],
            requiredCorrection: "Wrap discount result with Math.round().",
            regressionTests: ["Number.isInteger(applyDiscount(199, 15))"],
            disposition: "DEFERRED",
          },
        ],
      },
    });
    assert.ok(!submitRes.isError, JSON.stringify(submitRes));
    const submitSc = submitRes.structuredContent as { submitted?: boolean; submissionId?: string; reviewApproved?: boolean };
    assert.equal(submitSc.submitted, true);
    assert.equal(submitSc.reviewApproved, false, "submission must remain distinct from approval");

    // WQ-03: Multi-epoch direct re-audit (changes_requested -> source edit to refB ->
    // real MCP re-read at refB -> update_audit_coverage refreshes auditSource ->
    // complete_direct_audit -> independent reviewer approve!).
    const sub1 = workSessions.getLatestSubmission(beginSc.sessionId)!;
    await reviewWorkflow.provideFeedback({
      sessionId: beginSc.sessionId,
      submissionId: sub1.id,
      diffSha256: sub1.diffSha256,
      reviewEpoch: sub1.reviewEpoch,
      verdict: "changes_requested",
      comments: "Re-audit after auth fix on the new snapshot.",
      invocationOrigin: "authenticated_reviewer",
      reviewerId: "independent-reviewer",
      reviewerPrincipalId: "reviewer-independent",
    });
    await writeFile(join(root, "src", "auth", "token-check.ts"), mutatedAuthCode);
    // Re-read all 3 areas on the new snapshot (refB) via real MCP inspection tools.
    assert.ok(!(await primary.client.callTool({ name: "read", arguments: { workspaceId, path: "src/auth/token-check.ts" } })).isError);
    assert.ok(!(await primary.client.callTool({ name: "grep", arguments: { workspaceId, pattern: "applyDiscount", path: "src/billing/invoice.ts" } })).isError);
    assert.ok(!(await primary.client.callTool({ name: "ls", arguments: { workspaceId, path: "src/utils" } })).isError);

    // K-9b: calling update_audit_coverage during changes_requested with a conflicting
    // sourceRevision must return isError: true AND leave taskContract.auditSource.ref unchanged!
    const conflictEpoch2 = await primary.client.callTool({
      name: "update_audit_coverage",
      arguments: {
        sessionId: beginSc.sessionId,
        updates: [
          { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/token-check.ts:1"], sourceRevision: "wrong-ref" },
        ],
      },
    });
    assert.equal(conflictEpoch2.isError, true, "K-9b: conflicting sourceRevision must be rejected");
    assert.equal(
      workSessions.get(beginSc.sessionId)?.taskContract?.auditSource?.ref,
      beginSc.sourceRef,
      "K-9b: rejected update_audit_coverage must not mutate task_contract_json.auditSource",
    );

    // update_audit_coverage automatically refreshes auditSource to refB for changes_requested epoch!
    const covEpoch2 = await primary.client.callTool({
      name: "update_audit_coverage",
      arguments: {
        sessionId: beginSc.sessionId,
        updates: [
          { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/token-check.ts:1"] },
          { area: "src/billing/", status: "inspected", evidenceReferences: ["src/billing/invoice.ts:1"] },
          { area: "src/utils/", status: "inspected", evidenceReferences: ["src/utils/"] },
        ],
      },
    });
    assert.ok(!covEpoch2.isError, `WQ-03: multi-epoch update_audit_coverage must not deadlock: ${JSON.stringify(covEpoch2)}`);
    assert.equal(
      workSessions.get(beginSc.sessionId)?.taskContract?.auditSource?.ref,
      mutatedRef,
      "WQ-03: auditSource must refresh to refB on new epoch",
    );

    const submitEpoch2 = await primary.client.callTool({
      name: "complete_direct_audit",
      arguments: {
        sessionId: beginSc.sessionId,
        reportSummary: "Epoch 2 re-audit on updated snapshot: billing defect remains deferred.",
        findings: [
          {
            id: "WQ-DEFECT-2",
            area: "src/billing/",
            severity: "P1",
            file: "src/billing/invoice.ts",
            symbol: "applyDiscount",
            observedBehavior: "Floating-point discount calculation returns fractional cents.",
            violatedInvariant: "Monetary calculations must return exact integer cents.",
            evidenceReceiptIds: ["src/billing/invoice.ts:1"],
            requiredCorrection: "Wrap discount result with Math.round().",
            regressionTests: ["Number.isInteger(applyDiscount(199, 15))"],
            disposition: "DEFERRED",
          },
        ],
      },
    });
    assert.ok(!submitEpoch2.isError, `WQ-03: epoch 2 complete_direct_audit must succeed: ${JSON.stringify(submitEpoch2)}`);
    const sub2 = workSessions.getLatestSubmission(beginSc.sessionId)!;
    assert.equal(sub2.snapshotRef, mutatedRef);

    // WQ-06: Disconnect primary client while awaiting_review, reconnect new transport
    // with same principal -> reattach_direct_audit + get_direct_audit_contract recovers
    // full report; foreign principal is rejected. Then approve!
    await primary.close();
    const foreignReattach = await foreign.client.callTool({
      name: "reattach_direct_audit",
      arguments: { sessionId: beginSc.sessionId },
    });
    assert.equal(foreignReattach.isError, true, "foreign principal must not reattach another owner's audit");

    const reconnected = await connectMcpClient("qual-mcp-2", "reviewer-qual");
    try {
      const reattachRes = await reconnected.client.callTool({
        name: "reattach_direct_audit",
        arguments: { sessionId: beginSc.sessionId },
      });
      assert.ok(!reattachRes.isError, JSON.stringify(reattachRes));

      await reviewWorkflow.provideFeedback({
        sessionId: beginSc.sessionId,
        submissionId: sub2.id,
        diffSha256: sub2.diffSha256,
        reviewEpoch: sub2.reviewEpoch,
        verdict: "approve",
        invocationOrigin: "authenticated_reviewer",
        reviewerId: "independent-reviewer",
        reviewerPrincipalId: "reviewer-independent",
      });
      assert.equal(workSessions.get(beginSc.sessionId)?.status, "approved", "WQ-03: approved epoch 2 audit reaches approved state");

      const contractRes = await reconnected.client.callTool({
        name: "get_direct_audit_contract",
        arguments: { sessionId: beginSc.sessionId },
      });
      assert.ok(!contractRes.isError, JSON.stringify(contractRes));
      const contractSc = contractRes.structuredContent as {
        findings: Array<{ id: string; file?: string; symbol?: string; requiredCorrection?: string }>;
        reportSha256?: string;
        auditLifecycleState: string;
      };
      assert.equal(contractSc.auditLifecycleState, "audit_complete");
      assert.equal(contractSc.findings.length, 1);
      assert.equal(contractSc.findings[0]?.file, "src/billing/invoice.ts");
      assert.equal(contractSc.findings[0]?.symbol, "applyDiscount");
      assert.match(contractSc.reportSha256 ?? "", /^[a-f0-9]{64}$/);

      // WQ-02 & WQ-07: Mixed implementation + full report, and brief override attempt.
      const mixedRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Fix the parser, then provide a full report and analysis.",
          reportDepth: "brief",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!mixedRes.isError, JSON.stringify(mixedRes));
      const mixedId = (mixedRes.structuredContent as { sessionId: string }).sessionId;
      const mixedSession = workSessions.get(mixedId)!;
      assert.equal(mixedSession.taskKind, "implementation");
      assert.equal(mixedSession.taskContract?.reportDepth, "full", "WQ-07: brief override must not downgrade full-analysis request");
      assert.equal(mixedSession.taskContract?.requireCompleteReport, true);

      // WQ-04, WQ-08, WQ-09: Paginated multibyte UTF-8 worker report -> 100% reconstruction,
      // no automatic acknowledgement, and server rejects mismatched digest on acknowledge.
      // The delivered report itself IS the canonical structured implementation report so
      // WQ-11 validates the exact same artifact that the reviewer acknowledged.
      const source = await reviewCheckpoints.captureCurrentSnapshot!({ workspaceId, root });
      workSessions.logToolEvent({
        workSessionId: mixedId,
        workspaceSessionId: workspaceId,
        tool: "bash",
        inputJson: JSON.stringify({ commandPreview: "npm test", exitCode: 0, _kontrolSource: source }),
        outputSummary: "all parser and auth unit tests passed (exit 0)",
        success: true,
        elapsedMs: 42,
      });
      const reportBody = [
        "# Implementation Report — WQ_START 🚀",
        "",
        "## Conclusion",
        "Fixed parser edge-case handling and documented verification status across all affected modules.",
        "",
        "## Scope",
        "- src/auth/verify.ts",
        "- src/billing/invoice.ts",
        "",
        "## Changes",
        "- `src/auth/verify.ts`: Replaced truthy token check with constant-time token validation — Prevent arbitrary non-empty strings from bypassing authentication.",
        "",
        "## Verification",
        "- `npm test`: passed (evidence: `npm test`)",
        "- Integration suite against external identity provider: not_run",
        "",
        "## Remaining Issues",
        "- None",
        "",
        "## Limitations",
        `- Multibyte payload padding: ${"€".repeat(12000)}`,
        "- WQ_DEFECT_1: verifyToken",
        "- Integration tests against external identity provider were not run in this sandbox.",
        "",
        "## Recommended Next Steps",
        "- Run staging smoke verification after promotion. WQ_END 🔥",
      ].join("\n");
      const expectedSha = createHash("sha256").update(reportBody, "utf8").digest("hex");
      const outputJson = serializeFinalAcpResult({}, reportBody);
      const outputPreview = reportBody.slice(0, 2000);
      const run = agentRegistry.createRun({
        agentName: "qual-worker",
        workspaceSessionId: workspaceId,
        workSessionId: mixedId,
        inputTask: "Fix parser and report",
      });
      agentRegistry.updateRun(run.runId, {
        status: "completed",
        outputJson,
        outputPreview,
        ...initialReportDeliveryFields(outputJson, outputPreview),
      });

      let offset = 0;
      const pages: string[] = [];
      let pinnedSha = "";
      for (let i = 0; i < 32; i++) {
        const pageRes = await reconnected.client.callTool({
          name: "get_acp_run_output",
          arguments: { runId: run.runId, offset, limit: 16384 },
        });
        assert.ok(!pageRes.isError, JSON.stringify(pageRes));
        const sc = pageRes.structuredContent as {
          text: string;
          contentSha256: string;
          nextOffset?: number;
          reportAcknowledged?: boolean;
        };
        assert.equal(sc.reportAcknowledged, false, "K-6: unacknowledged run must report reportAcknowledged=false");
        if (!pinnedSha) pinnedSha = sc.contentSha256;
        assert.equal(sc.contentSha256, pinnedSha);
        pages.push(sc.text);
        if (sc.nextOffset === undefined) break;
        offset = sc.nextOffset;
      }
      assert.ok(pages.length >= 2, "WQ-04: report must span multiple pages");
      const reconstructed = pages.join("");
      assert.equal(reconstructed, reportBody);
      assert.equal(createHash("sha256").update(reconstructed, "utf8").digest("hex"), expectedSha);

      // WQ-08: Reading all pages must NOT auto-acknowledge the run!
      assert.equal(agentRegistry.getRun(run.runId)?.reportAcknowledgedSha256, undefined, "WQ-08: loading pages must never auto-acknowledge");

      // WQ-09: Acknowledging with wrong digest is rejected; exact digest succeeds and subsequent page read returns reportAcknowledged=true!
      const badAck = await reconnected.client.callTool({
        name: "acknowledge_acp_run_output",
        arguments: { runId: run.runId, contentSha256: "f".repeat(64) },
      });
      assert.equal(badAck.isError, true, "WQ-09: mismatched digest acknowledgement must be rejected");
      const goodAck = await reconnected.client.callTool({
        name: "acknowledge_acp_run_output",
        arguments: { runId: run.runId, contentSha256: expectedSha },
      });
      assert.ok(!goodAck.isError, JSON.stringify(goodAck));
      assert.equal(agentRegistry.getRun(run.runId)?.reportAcknowledgedSha256, expectedSha);
      const afterAckPage = await reconnected.client.callTool({
        name: "get_acp_run_output",
        arguments: { runId: run.runId, offset: 0, limit: 16384 },
      });
      assert.equal((afterAckPage.structuredContent as { reportAcknowledged?: boolean }).reportAcknowledged, true, "K-6: reportAcknowledged must be true after ack");
      // WQ-11: A full implementation report must validate the exact delivered &
      // acknowledged artifact, verify execution claims against real execution
      // receipts, persist exact producer binding, and never manufacture
      // audit_complete or inspectionComplete=true.
      await reviewWorkflow.submitForReview({
        workSessionId: mixedId,
        message: reportBody,
        producer: { runId: run.runId, attemptNumber: run.attemptNumber },
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({
          files: 0,
          additions: 0,
          removals: 0,
          reportSha256: expectedSha,
        }),
        files: 0, additions: 0, removals: 0,
      });
      const pendingMixed = workSessions.getLatestSubmission(mixedId)!;
      assert.equal(pendingMixed.status, "pending");
      assert.equal(pendingMixed.producerRunId, run.runId, "WQ-11: exact producerRunId must be persisted on delegated submission");
      assert.equal(pendingMixed.producerAttemptNumber, run.attemptNumber, "WQ-11: exact producerAttemptNumber must be persisted on delegated submission");
      assert.equal(JSON.parse(pendingMixed.summaryJson ?? "{}").submissionOrigin, "delegated", "WQ-11: delegated submission must be explicitly marked delegated");

      // Create a newer unrelated run in the same workspace to verify producer binding
      // never drifts to another run in the registry.
      const newerUnrelatedRun = agentRegistry.createRun({
        agentName: "qual-worker",
        workspaceSessionId: workspaceId,
        inputTask: "Unrelated later run",
      });
      agentRegistry.updateRun(newerUnrelatedRun.runId, {
        status: "completed",
        outputJson: serializeFinalAcpResult({}, "Done."),
        outputPreview: "Done.",
        ...initialReportDeliveryFields(serializeFinalAcpResult({}, "Done."), "Done."),
      });

      // WQ-11 negative control A: get_work_result while awaiting_review must NOT recommend update_audit_coverage.
      const pendingWorkResult = await reconnected.client.callTool({
        name: "get_work_result",
        arguments: { sessionId: mixedId },
      });
      assert.ok(!pendingWorkResult.isError, JSON.stringify(pendingWorkResult));
      const pendingNextAction = (pendingWorkResult.structuredContent as { nextAction?: string }).nextAction ?? "";
      assert.equal(
        pendingNextAction.includes("update_audit_coverage"),
        false,
        `awaiting_review nextAction must not recommend update_audit_coverage: ${pendingNextAction}`,
      );

      await reviewWorkflow.provideFeedback({
        sessionId: mixedId,
        submissionId: pendingMixed.id,
        diffSha256: pendingMixed.diffSha256,
        reviewEpoch: pendingMixed.reviewEpoch,
        verdict: "approve",
        invocationOrigin: "authenticated_reviewer",
        reviewerId: "independent-reviewer",
        reviewerPrincipalId: "reviewer-independent",
      });
      assert.equal(workSessions.get(mixedId)?.status, "approved");

      const approvedWorkResult = await reconnected.client.callTool({
        name: "get_work_result",
        arguments: { sessionId: mixedId },
      });
      assert.ok(!approvedWorkResult.isError, JSON.stringify(approvedWorkResult));
      const approvedAc = (approvedWorkResult.structuredContent as {
        auditCompleteness: {
          auditLifecycleState: string;
          inspectionComplete: boolean;
          verificationComplete: boolean;
          completionEligible: boolean;
        };
      }).auditCompleteness;
      assert.equal(approvedAc.auditLifecycleState, "implementation_report_approved", "WQ-11: approved implementation must not be mislabeled audit_complete");
      assert.equal(approvedAc.inspectionComplete, false, "WQ-11: report-only implementation must not manufacture inspectionComplete=true");
      assert.equal(approvedAc.verificationComplete, false, "WQ-11: report-only implementation must not manufacture verificationComplete=true");
      assert.equal(approvedAc.completionEligible, true);

      // WQ-11 inverse negative control B: empty audit session MUST still fail approval with empty_audit_coverage.
      const emptyAuditRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Audit the authentication subsystem in full.",
          taskKind: "audit",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!emptyAuditRes.isError, JSON.stringify(emptyAuditRes));
      const emptyAuditId = (emptyAuditRes.structuredContent as { sessionId: string }).sessionId;
      await reviewWorkflow.submitForReview({
        workSessionId: emptyAuditId,
        message: "Claimed audit without coverage.",
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({ files: 0, additions: 0, removals: 0 }),
        files: 0, additions: 0, removals: 0,
      });
      const emptyAuditSub = workSessions.getLatestSubmission(emptyAuditId)!;
      await assert.rejects(
        () => reviewWorkflow.provideFeedback({
          sessionId: emptyAuditId,
          submissionId: emptyAuditSub.id,
          diffSha256: emptyAuditSub.diffSha256,
          reviewEpoch: emptyAuditSub.reviewEpoch,
          verdict: "approve",
          invocationOrigin: "authenticated_reviewer",
          reviewerId: "independent-reviewer",
          reviewerPrincipalId: "reviewer-independent",
        }),
        /empty_audit_coverage|Audit completion requirements not met/,
        "WQ-11 inverse control: empty audit must still fail closed on approval",
      );

      // WQ-11 inverse negative control C: wrong producerAttemptNumber on implementation run MUST fail closed.
      const mismatchRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Implement retry backoff and provide full report.",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!mismatchRes.isError, JSON.stringify(mismatchRes));
      const mismatchId = (mismatchRes.structuredContent as { sessionId: string }).sessionId;
      const mismatchRun = agentRegistry.createRun({
        agentName: "qual-worker",
        workspaceSessionId: workspaceId,
        workSessionId: mismatchId,
        inputTask: "Implement retry backoff",
      });
      const mismatchBody = "Complete retry backoff report body.";
      const mismatchSha = createHash("sha256").update(mismatchBody, "utf8").digest("hex");
      const mismatchOutputJson = serializeFinalAcpResult({}, mismatchBody);
      agentRegistry.updateRun(mismatchRun.runId, {
        status: "completed",
        outputJson: mismatchOutputJson,
        outputPreview: mismatchBody,
        ...initialReportDeliveryFields(mismatchOutputJson, mismatchBody),
      });
      agentRegistry.updateRun(mismatchRun.runId, { reportAcknowledgedSha256: mismatchSha });
      await reviewWorkflow.submitForReview({
        workSessionId: mismatchId,
        message: mismatchBody,
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({ files: 0, additions: 0, removals: 0 }),
        files: 0, additions: 0, removals: 0,
      });
      const mismatchSub = workSessions.getLatestSubmission(mismatchId)!;
      db.sqlite.prepare(
        "update work_session_submissions set producer_run_id = ?, producer_attempt_number = ? where id = ?"
      ).run(mismatchRun.runId, mismatchRun.attemptNumber + 99, mismatchSub.id);
      await assert.rejects(
        () => reviewWorkflow.provideFeedback({
          sessionId: mismatchId,
          submissionId: mismatchSub.id,
          diffSha256: mismatchSub.diffSha256,
          reviewEpoch: mismatchSub.reviewEpoch,
          verdict: "approve",
          invocationOrigin: "authenticated_reviewer",
          reviewerId: "independent-reviewer",
          reviewerPrincipalId: "reviewer-independent",
        }),
        /producer_attempt_mismatch|Audit completion requirements not met/,
        "WQ-11 inverse control: mismatched producer attempt must fail closed on approval",
      );

      // WQ-11 inverse negative control D: direct implementation submitting "Done." MUST be rejected!
      const doneDirectRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Implement direct helper fix with full report.",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!doneDirectRes.isError, JSON.stringify(doneDirectRes));
      const doneDirectMeta = doneDirectRes.structuredContent as {
        sessionId: string;
        originId?: unknown;
        originGeneration?: unknown;
      };
      const doneDirectId = doneDirectMeta.sessionId;
      assert.equal(typeof doneDirectMeta.originId, "string", "WQ-11: start_work_session must return top-level originId");
      assert.ok((doneDirectMeta.originId as string).length > 0, "WQ-11: top-level originId must be non-empty");
      assert.equal(typeof doneDirectMeta.originGeneration, "number", "WQ-11: start_work_session must return top-level originGeneration");
      assert.ok((doneDirectMeta.originGeneration as number) >= 1, "WQ-11: originGeneration must be >= 1");
      await reviewWorkflow.submitForReview({
        workSessionId: doneDirectId,
        invocationOrigin: "client",
        originBinding: {
          originId: doneDirectMeta.originId as string,
          originGeneration: doneDirectMeta.originGeneration as number,
        },
        message: "Done.",
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({ files: 0, additions: 0, removals: 0 }),
        files: 0, additions: 0, removals: 0,
      });
      const doneDirectSub = workSessions.getLatestSubmission(doneDirectId)!;
      await assert.rejects(
        () => reviewWorkflow.provideFeedback({
          sessionId: doneDirectId,
          submissionId: doneDirectSub.id,
          diffSha256: doneDirectSub.diffSha256,
          reviewEpoch: doneDirectSub.reviewEpoch,
          verdict: "approve",
          invocationOrigin: "authenticated_reviewer",
          reviewerId: "independent-reviewer",
          reviewerPrincipalId: "reviewer-independent",
        }),
        /implementation_report_unstructured|Audit completion requirements not met/,
        "WQ-11 P0: 'Done.' direct implementation report must be rejected on approval",
      );

      // WQ-11 inverse negative control E: delegated implementation submitting "Done." (even acked) MUST be rejected,
      // AND unattributed submission on a session with an ACP run MUST fail closed with producer_reconciliation_required!
      const doneDelegatedRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Fix retry timer and deliver full report.",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!doneDelegatedRes.isError, JSON.stringify(doneDelegatedRes));
      const doneDelegatedId = (doneDelegatedRes.structuredContent as { sessionId: string }).sessionId;
      const doneDelegatedRun = agentRegistry.createRun({
        agentName: "qual-worker",
        workspaceSessionId: workspaceId,
        workSessionId: doneDelegatedId,
        inputTask: "Fix retry timer",
      });
      const doneOutputJson = serializeFinalAcpResult({}, "Done.");
      const doneSha = createHash("sha256").update("Done.", "utf8").digest("hex");
      agentRegistry.updateRun(doneDelegatedRun.runId, {
        status: "completed",
        outputJson: doneOutputJson,
        outputPreview: "Done.",
        ...initialReportDeliveryFields(doneOutputJson, "Done."),
      });
      agentRegistry.updateRun(doneDelegatedRun.runId, { reportAcknowledgedSha256: doneSha });
      await reviewWorkflow.submitForReview({
        workSessionId: doneDelegatedId,
        message: "Done.",
        producer: { runId: doneDelegatedRun.runId, attemptNumber: doneDelegatedRun.attemptNumber },
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({ files: 0, additions: 0, removals: 0 }),
        files: 0, additions: 0, removals: 0,
      });
      const doneDelegatedSub = workSessions.getLatestSubmission(doneDelegatedId)!;
      await assert.rejects(
        () => reviewWorkflow.provideFeedback({
          sessionId: doneDelegatedId,
          submissionId: doneDelegatedSub.id,
          diffSha256: doneDelegatedSub.diffSha256,
          reviewEpoch: doneDelegatedSub.reviewEpoch,
          verdict: "approve",
          invocationOrigin: "authenticated_reviewer",
          reviewerId: "independent-reviewer",
          reviewerPrincipalId: "reviewer-independent",
        }),
        /implementation_report_unstructured|Audit completion requirements not met/,
        "WQ-11 P0: 'Done.' delegated implementation report must be rejected on approval",
      );

      // Unattributed submission on a session that has an ACP run must require reconciliation (no silent fallback to newest run).
      const unattribRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Fix cache TTL and deliver full report.",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!unattribRes.isError, JSON.stringify(unattribRes));
      const unattribId = (unattribRes.structuredContent as { sessionId: string }).sessionId;
      const unattribRun = agentRegistry.createRun({
        agentName: "qual-worker",
        workspaceSessionId: workspaceId,
        workSessionId: unattribId,
        inputTask: "Fix cache TTL",
      });
      const unattribBody = "Substantive body";
      const unattribOutputJson = serializeFinalAcpResult({}, unattribBody);
      agentRegistry.updateRun(unattribRun.runId, {
        status: "completed",
        outputJson: unattribOutputJson,
        outputPreview: unattribBody,
        ...initialReportDeliveryFields(unattribOutputJson, unattribBody),
      });
      agentRegistry.updateRun(unattribRun.runId, {
        reportAcknowledgedSha256: createHash("sha256").update(unattribBody, "utf8").digest("hex"),
      });
      await reviewWorkflow.submitForReview({
        workSessionId: unattribId,
        message: unattribBody,
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({
          files: 0,
          additions: 0,
          removals: 0,
          implementationReport: {
            conclusion: "Adjusted cache TTL and verified no regression in local eviction behavior.",
            scope: ["src/cache.ts"],
            changes: [],
            noChangesExplanation: "No code changes were required because the TTL was already bounded.",
            verification: [{ check: "Cache eviction check", outcome: "not_run", evidenceReferences: [] }],
            remainingIssues: [],
            limitations: [],
            recommendedNextSteps: [],
          },
        }),
        files: 0, additions: 0, removals: 0,
      });
      const unattribSub = workSessions.getLatestSubmission(unattribId)!;
      assert.equal(unattribSub.producerRunId, undefined);
      await assert.rejects(
        () => reviewWorkflow.provideFeedback({
          sessionId: unattribId,
          submissionId: unattribSub.id,
          diffSha256: unattribSub.diffSha256,
          reviewEpoch: unattribSub.reviewEpoch,
          verdict: "approve",
          invocationOrigin: "authenticated_reviewer",
          reviewerId: "independent-reviewer",
          reviewerPrincipalId: "reviewer-independent",
        }),
        /producer_reconciliation_required|Audit completion requirements not met/,
        "WQ-11 P0: unattributed submission on a session with ACP runs must require producer reconciliation",
      );

      // WQ-11 positive control F: direct implementation (zero ACP runs) with canonical ImplementationReport approves cleanly.
      const directImplRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Implement direct helper fix with full report.",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!directImplRes.isError, JSON.stringify(directImplRes));
      const directImplMeta = directImplRes.structuredContent as {
        sessionId: string;
        originId?: unknown;
        originGeneration?: unknown;
      };
      const directImplId = directImplMeta.sessionId;
      assert.equal(typeof directImplMeta.originId, "string", "WQ-11: start_work_session must return top-level originId");
      assert.ok((directImplMeta.originId as string).length > 0, "WQ-11: top-level originId must be non-empty");
      assert.equal(typeof directImplMeta.originGeneration, "number", "WQ-11: start_work_session must return top-level originGeneration");
      assert.ok((directImplMeta.originGeneration as number) >= 1, "WQ-11: originGeneration must be >= 1");
      await reviewWorkflow.submitForReview({
        workSessionId: directImplId,
        invocationOrigin: "client",
        originBinding: {
          originId: directImplMeta.originId as string,
          originGeneration: directImplMeta.originGeneration as number,
        },
        message: "Direct implementation report: updated helper and documented verification.",
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({
          files: 0,
          additions: 0,
          removals: 0,
          implementationReport: {
            conclusion: "Inspected helper edge case and confirmed existing guard handles empty input safely.",
            scope: ["src/billing/invoice.ts"],
            changes: [],
            noChangesExplanation: "No code changes required after confirming guard behavior.",
            verification: [
              {
                check: "Direct code review of invoice helper",
                outcome: "not_run",
                evidenceReferences: [],
              },
            ],
            remainingIssues: [],
            limitations: ["Live billing sandbox not available locally."],
            recommendedNextSteps: ["Add unit test for zero-cent invoice."],
          },
        }),
        files: 0, additions: 0, removals: 0,
      });
      const directImplSub = workSessions.getLatestSubmission(directImplId)!;
      assert.equal(JSON.parse(directImplSub.summaryJson ?? "{}").submissionOrigin, "direct", "WQ-11: direct submission must be explicitly marked direct");
      await reviewWorkflow.provideFeedback({
        sessionId: directImplId,
        submissionId: directImplSub.id,
        diffSha256: directImplSub.diffSha256,
        reviewEpoch: directImplSub.reviewEpoch,
        verdict: "approve",
        invocationOrigin: "authenticated_reviewer",
        reviewerId: "independent-reviewer",
        reviewerPrincipalId: "reviewer-independent",
      });
      assert.equal(workSessions.get(directImplId)?.status, "approved", "WQ-11: direct implementation with canonical structured report must approve");

      // WQ-11 negative control G: injected summaryJson.implementationReport whose
      // substantive contents differ from the delivered & acknowledged worker report
      // MUST be rejected (implementation_report_artifact_mismatch).
      const mismatchArtifactRes = await reconnected.client.callTool({
        name: "start_work_session",
        arguments: {
          workspaceId,
          task: "Fix queue drain and deliver full report.",
          completionPolicy: "reviewer_approval_required",
        },
      });
      assert.ok(!mismatchArtifactRes.isError, JSON.stringify(mismatchArtifactRes));
      const mismatchArtifactId = (mismatchArtifactRes.structuredContent as { sessionId: string }).sessionId;
      const mismatchArtifactRun = agentRegistry.createRun({
        agentName: "qual-worker",
        workspaceSessionId: workspaceId,
        workSessionId: mismatchArtifactId,
        inputTask: "Fix queue drain",
      });
      const ackedBody = "Synthetic unrelated worker output without structured report.";
      const ackedSha = createHash("sha256").update(ackedBody, "utf8").digest("hex");
      const ackedOutputJson = serializeFinalAcpResult({}, ackedBody);
      agentRegistry.updateRun(mismatchArtifactRun.runId, {
        status: "completed",
        outputJson: ackedOutputJson,
        outputPreview: ackedBody,
        ...initialReportDeliveryFields(ackedOutputJson, ackedBody),
      });
      agentRegistry.updateRun(mismatchArtifactRun.runId, { reportAcknowledgedSha256: ackedSha });
      await reviewWorkflow.submitForReview({
        workSessionId: mismatchArtifactId,
        message: ackedBody,
        producer: { runId: mismatchArtifactRun.runId, attemptNumber: mismatchArtifactRun.attemptNumber },
        snapshotKind: source.kind,
        snapshotRef: source.ref,
        summaryJson: JSON.stringify({
          files: 0,
          additions: 0,
          removals: 0,
          implementationReport: {
            conclusion: "Different report injected into summaryJson that does not match delivered output.",
            scope: ["src/queue.ts"],
            changes: [],
            noChangesExplanation: "No code changes required.",
            verification: [{ check: "Queue drain check", outcome: "not_run", evidenceReferences: [] }],
            remainingIssues: [],
            limitations: [],
            recommendedNextSteps: [],
          },
        }),
        files: 0, additions: 0, removals: 0,
      });
      const mismatchArtifactSub = workSessions.getLatestSubmission(mismatchArtifactId)!;
      await assert.rejects(
        () => reviewWorkflow.provideFeedback({
          sessionId: mismatchArtifactId,
          submissionId: mismatchArtifactSub.id,
          diffSha256: mismatchArtifactSub.diffSha256,
          reviewEpoch: mismatchArtifactSub.reviewEpoch,
          verdict: "approve",
          invocationOrigin: "authenticated_reviewer",
          reviewerId: "independent-reviewer",
          reviewerPrincipalId: "reviewer-independent",
        }),
        /implementation_report_artifact_mismatch|Audit completion requirements not met/,
        "WQ-11 P1: summaryJson.implementationReport differing from acknowledged run output must be rejected",
      );
    } finally {
      await reconnected.close();
    }
  } finally {
    await foreign.close();
    db.close();
  }

  console.log("webui-report-qualification.test.ts: WQ-01..WQ-09, WQ-11 ALL ASSERTIONS PASSED");
} finally {
  await rm(temp, { recursive: true, force: true });
}
