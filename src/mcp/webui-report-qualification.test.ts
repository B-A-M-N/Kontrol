/**
 * Isolated MCP WebUI Report Qualification Suite (WQ-01..WQ-09).
 *
 * Exercises real Kontrol MCP tool handlers (registerWorkResultTools,
 * registerSessionTools) over live MCP Client/Server transports against an
 * isolated workspace containing deterministic seeded defects.
 *
 * Scope boundary: verifies protocol, persistence, observation provenance,
 * report pagination, digest pinning, reconnect recovery, and structured
 * report retrieval (WQ-01..WQ-09). WQ-10 (real conversational WebUI model
 * prose quality) requires a live interactive WebUI model session and is not
 * simulated here.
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
import { serializeFinalAcpResult, initialReportDeliveryFields } from "../acp/registry/output-store.js";
import type { BridgeConfig } from "../bridge/context.js";

const temp = await mkdtemp(join(tmpdir(), "kontrol-webui-report-qual-"));
const root = join(temp, "fixture-repo");
try {
  // Deterministic fixture repo with 2 seeded defects + 1 clean module.
  await mkdir(join(root, "src", "auth"), { recursive: true });
  await mkdir(join(root, "src", "billing"), { recursive: true });
  await mkdir(join(root, "src", "utils"), { recursive: true });
  await writeFile(
    join(root, "src", "auth", "token-check.ts"),
    `export function verifyToken(token: string | undefined): boolean {\n  // SEEDED DEFECT WQ-DEFECT-1: treats empty string as truthy bypass\n  return token !== undefined;\n}\n`,
  );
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
      connectionContext: {
        authenticatedPrincipalId: principalId,
        trustedOwnerContextId: `owner:${principalId}`,
        mcpSessionId: sessionLabel,
        transportSessionId: sessionLabel,
      },
    } as unknown as BridgeConfig;
    const server = new McpServer({ name: "kontrol-qual", version: "1.0.4" });
    registerWorkResultTools(server, bridgeConfig);
    registerSessionTools(server, bridgeConfig);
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
    // WQ-01: Full repository audit with seeded defects through real MCP tools.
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

    // Simulate server-stamped successful inspection reads at beginSc.sourceRef.
    for (const relPath of ["src/auth/token-check.ts", "src/billing/invoice.ts", "src/utils/format.ts"]) {
      workSessions.logToolEvent({
        workSessionId: beginSc.sessionId,
        workspaceSessionId: workspaceId,
        tool: "read",
        path: relPath,
        inputJson: JSON.stringify({ path: relPath, _kontrolSource: { kind: beginSc.sourceKind, ref: beginSc.sourceRef } }),
        success: true,
        elapsedMs: 2,
      });
    }

    const covRes = await primary.client.callTool({
      name: "update_audit_coverage",
      arguments: {
        sessionId: beginSc.sessionId,
        updates: [
          { area: "src/auth/", status: "inspected", evidenceReferences: ["src/auth/token-check.ts:1"] },
          { area: "src/billing/", status: "inspected", evidenceReferences: ["src/billing/invoice.ts:1"] },
          { area: "src/utils/", status: "inspected", evidenceReferences: ["src/utils/format.ts:1"] },
        ],
      },
    });
    assert.ok(!covRes.isError, JSON.stringify(covRes));

    // WQ-05: Mutate source BEFORE complete_direct_audit -> stale evidence rejected!
    await writeFile(
      join(root, "src", "auth", "token-check.ts"),
      `export function verifyToken(token: string | undefined): boolean {\n  // mutated mid-audit\n  return token !== undefined;\n}\n`,
    );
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

    // Restore original source matching beginSc.sourceRef -> submission succeeds!
    await writeFile(
      join(root, "src", "auth", "token-check.ts"),
      `export function verifyToken(token: string | undefined): boolean {\n  // SEEDED DEFECT WQ-DEFECT-1: treats empty string as truthy bypass\n  return token !== undefined;\n}\n`,
    );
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

    // WQ-06: Disconnect primary client, reconnect new transport with same principal -> recovers full report; foreign rejected.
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

      const contractRes = await reconnected.client.callTool({
        name: "get_direct_audit_contract",
        arguments: { sessionId: beginSc.sessionId },
      });
      assert.ok(!contractRes.isError, JSON.stringify(contractRes));
      const contractSc = contractRes.structuredContent as {
        findings: Array<{ id: string; file?: string; symbol?: string; requiredCorrection?: string }>;
        reportSha256?: string;
        evaluatedCoverage?: { inspectionComplete: boolean };
      };
      assert.equal(contractSc.findings.length, 2, "both seeded defects must survive reconnect");
      assert.equal(contractSc.findings[0]?.file, "src/auth/token-check.ts");
      assert.equal(contractSc.findings[0]?.symbol, "verifyToken");
      assert.ok(contractSc.findings[0]?.requiredCorrection?.includes("trim()"));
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
      const reportBody = `WQ_START 🚀\n${"€".repeat(12000)}\nWQ_DEFECT_1: verifyToken\nWQ_END 🔥`;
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
        };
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

      // WQ-09: Acknowledging with wrong digest is rejected; exact digest succeeds!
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
    } finally {
      await reconnected.close();
    }
  } finally {
    await foreign.close();
    db.close();
  }

  console.log("webui-report-qualification.test.ts: WQ-01..WQ-09 ALL ASSERTIONS PASSED");
} finally {
  await rm(temp, { recursive: true, force: true });
}
