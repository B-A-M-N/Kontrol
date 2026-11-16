/**
 * Sections 1A, 1B, 11, and 14 P2 regressions:
 * - Task-sensitive workSessionInstructions (audit vs implementation, review barrier intact)
 * - 20,000-char ACP report pagination via get_acp_run_output without duplication/omission
 * - get_work_result preview vs full artifact distinction
 * - Cross-session authorization bound on get_acp_run_output
 * - Explicit truncation metadata when >2 MiB limit is exceeded
 * - Audit-completeness contract (evaluateAuditCompleteness)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import {
  createAgentRegistryManager,
  FINAL_RESULT_MAX_BYTES,
  extractFinalAcpOutputInfo,
  serializeFinalAcpResult,
} from "./acp-registry.js";
import { buildWorkSessionTaskContract, classifyWorkSessionTaskKind, workSessionInstructions } from "./bridge/shared.js";
import { registerWorkResultTools } from "./bridge/work-result-tools.js";
import { openDatabase } from "./db/client.js";
import { createEventStore } from "./event-log.js";
import { evaluateAuditCompleteness } from "./mission/audit-completeness.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { WorkspaceRegistry } from "./workspaces.js";

// ── 1. Section 1A: Task-sensitive workSessionInstructions ──
{
  const acpAgent = { capabilities: ["native-acp"] };
  const auditPrompt = workSessionInstructions("ws-audit-1", acpAgent, {
    task: "Conduct a full production security audit of src/server/.",
    executionMode: "read_only_audit",
  });
  assert.doesNotMatch(auditPrompt, /return a concise summary/i);
  assert.match(auditPrompt, /file-specific findings/i);
  assert.match(auditPrompt, /supporting evidence/i);
  assert.match(auditPrompt, /negative tests/i);
  assert.match(auditPrompt, /verification gaps/i);
  assert.match(auditPrompt, /human-review barrier/i);
  assert.match(auditPrompt, /report depth does not affect approval authority/i);

  const implPrompt = workSessionInstructions("ws-impl-1", acpAgent, {
    task: "Fix typo in README.md",
  });
  assert.doesNotMatch(implPrompt, /return a concise summary\./i);
  assert.match(implPrompt, /Preserve the original user's requested depth/i);
  assert.match(implPrompt, /human-review barrier/i);
}

// ── 2. Section 14 P2: Explicit 2 MiB truncation metadata ──
{
  const oversized = "A".repeat(FINAL_RESULT_MAX_BYTES + 4096);
  const serialized = serializeFinalAcpResult({ status: "completed" }, oversized);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= FINAL_RESULT_MAX_BYTES);
  const info = extractFinalAcpOutputInfo(serialized);
  assert.equal(info.storageTruncated, true);
  assert.equal(info.originalBytes, Buffer.byteLength(oversized, "utf8"));
  assert.equal(info.originalSha256, createHash("sha256").update(oversized, "utf8").digest("hex"));
}

// ── 3. Section 11: Audit-completeness contract ──
{
  const incompleteTruncated = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-1",
    truncated: true,
    continuationPending: false,
    inspectedComponents: ["src/a.ts"],
  });
  assert.equal(incompleteTruncated.inspectionComplete, false);

  const incompleteContinuation = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-1",
    truncated: false,
    continuationPending: true,
    inspectedComponents: ["src/a.ts"],
  });
  assert.equal(incompleteContinuation.inspectionComplete, false);

  const incompleteUninspected = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-1",
    truncated: false,
    continuationPending: false,
    inspectedComponents: ["src/a.ts"],
    uninspectedComponents: ["src/b.ts"],
  });
  assert.equal(incompleteUninspected.inspectionComplete, false);

  // Empty coverage never passes (reproduces audit finding 1)
  const emptyCoverage = evaluateAuditCompleteness({
    source: "repro",
    revision: "dd81ad19",
    truncated: false,
    continuationPending: false,
    inspectedComponents: [],
    uninspectedComponents: [],
    evidenceReferences: [],
  });
  assert.equal(emptyCoverage.inspectionComplete, false);
  assert.equal(emptyCoverage.verificationComplete, false);
  assert.equal(emptyCoverage.releaseQualified, false);

  // Completed ACP run without evidence cannot satisfy completeness
  const noEvidence = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-1",
    truncated: false,
    continuationPending: false,
    requiredComponents: ["src/a.ts"],
    inspectedComponents: ["src/a.ts"],
    evidenceReferences: [],
  });
  assert.equal(noEvidence.inspectionComplete, false);

  // Missing required component fails completeness
  const missingRequired = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-1",
    truncated: false,
    continuationPending: false,
    requiredComponents: ["src/a.ts", "src/b.ts"],
    inspectedComponents: ["src/a.ts"],
    evidenceReferences: ["run-1"],
  });
  assert.equal(missingRequired.inspectionComplete, false);
  assert.deepEqual(missingRequired.missingComponents, ["src/b.ts"]);

  // Blocked component accounts for coverage, but verificationComplete remains false
  const blockedCoverage = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-1",
    truncated: false,
    continuationPending: false,
    requiredComponents: ["src/a.ts", "src/b.ts"],
    inspectedComponents: ["src/a.ts"],
    blockedComponents: [{ component: "src/b.ts", reason: "sandbox unavailable", evidenceReference: "err-1" }],
    evidenceReferences: ["run-1"],
    verificationComplete: true,
    releaseQualified: true,
  });
  assert.equal(blockedCoverage.inspectionComplete, true);
  assert.equal(blockedCoverage.verificationComplete, false);
  assert.equal(blockedCoverage.releaseQualified, false);

  // Evidence from another commit cannot satisfy current revision
  const staleEvidence = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-2",
    evidenceRevision: "rev-1",
    truncated: false,
    continuationPending: false,
    requiredComponents: ["src/a.ts"],
    inspectedComponents: ["src/a.ts"],
    evidenceReferences: ["run-1"],
  });
  assert.equal(staleEvidence.inspectionComplete, false);
  assert.equal(staleEvidence.evidenceRevisionMismatch, true);

  const complete = evaluateAuditCompleteness({
    source: "acp:codex:run-1",
    revision: "rev-1",
    truncated: false,
    continuationPending: false,
    requiredComponents: ["src/a.ts", "src/b.ts"],
    inspectedComponents: ["src/a.ts", "src/b.ts"],
    evidenceReferences: ["run-1", "sub-1"],
    verificationComplete: true,
    releaseQualified: false,
  });
  assert.equal(complete.inspectionComplete, true);
  assert.equal(complete.verificationComplete, true);
  assert.equal(complete.releaseQualified, false);
}

// ── 4. Section 1B: 20,000-char audit report pagination + auth boundary ──
const tmpDir = mkdtempSync(join(tmpdir(), "kontrol-acp-report-"));
try {
  const db = openDatabase(tmpDir);
  const workspaces = {} as WorkspaceRegistry;
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const agentRegistry = createAgentRegistryManager(db);

  const wsDir = join(tmpDir, "repo");
  const wsId = "ws-acp-report";
  db.sqlite
    .prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')")
    .run(wsId, wsDir);
  const sessionA = workSessions.create({ workspaceSessionId: wsId, submittedBy: "reviewer-a", title: "Audit A" });
  const sessionB = workSessions.create({ workspaceSessionId: wsId, submittedBy: "reviewer-b", title: "Audit B" });

  // Construct a 20,000+ char report with distinct findings past char 5,000 and multi-byte UTF-8
  const pad = (label: string, size: number) => `${label}: ${"x".repeat(size)}\n`;
  const report = [
    "FINDING_0000: Entry point §1 — header parsing.\n",
    pad("DETAILS_1", 5200),
    "FINDING_5300: P0 ownership bypass in src/server/stateless-handler.ts:196 — evidence verified.\n",
    pad("DETAILS_2", 6500),
    "FINDING_12000: P1 preview truncation in src/bridge/work-result-tools.ts:120 — evidence verified.\n",
    pad("DETAILS_3", 8500),
    "FINDING_19500: Final verification gap — negative test required.\n",
  ].join("");
  assert.ok(report.length > 20_000, `expected >20,000 chars, got ${report.length}`);

  const runA = agentRegistry.createRun({
    agentName: "codex",
    inputTask: "Full audit",
    workSessionId: sessionA.id,
    workspaceSessionId: wsId,
  });
  agentRegistry.updateRun(runA.runId, {
    status: "completed",
    outputPreview: report.slice(0, 2000),
    outputJson: serializeFinalAcpResult({ status: "completed" }, report),
    finishedAt: new Date().toISOString(),
  });
  workSessions.updateStatus(sessionA.id, "awaiting_review");

  async function createTestClient(connectionContext: Record<string, unknown>) {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerWorkResultTools(server, {
      db,
      workspaces,
      workSessions,
      eventStore,
      agentRegistry,
      principalRole: (connectionContext.authenticatedRole as "client" | "worker" | "reviewer") ?? "client",
      principalId: String(connectionContext.authenticatedPrincipalId ?? "anon"),
      connectionContext: connectionContext as never,
      connectionWorkSessionId: connectionContext.workSessionId as string | undefined,
    } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }

  // Authorized reviewer A reads get_work_result + paginates get_acp_run_output
  const reviewerClient = await createTestClient({
    authenticatedRole: "reviewer",
    authenticatedPrincipalId: "reviewer-a",
    trustedOwnerContextId: "v2:principal:reviewer-a",
    globalRecoveryCapability: true,
    mcpSessionId: "test-mcp-session-a",
  });
  const workResult = await reviewerClient.callTool({
    name: "get_work_result",
    arguments: { sessionId: sessionA.id },
  });
  assert.notEqual(workResult.isError, true, `get_work_result error: ${JSON.stringify(workResult.content)}`);
  const wrStructured = workResult.structuredContent as {
    run: { outputPreview: string; outputPreviewTruncated: boolean; outputTotalBytes: number; fullOutputHint?: string };
    auditCompleteness: { inspectionComplete: boolean; truncated: boolean };
  };
  assert.equal(wrStructured.run.outputPreview.length, 2000);
  assert.equal(wrStructured.run.outputPreviewTruncated, true);
  assert.equal(wrStructured.run.outputTotalBytes, Buffer.byteLength(report, "utf8"));
  assert.match(wrStructured.run.fullOutputHint ?? "", /get_acp_run_output/);
  assert.equal(wrStructured.auditCompleteness.inspectionComplete, false);
  assert.equal(wrStructured.auditCompleteness.truncated, true);

  // Last-page-only fetch must NOT mark report_delivered when earlier bytes [0, offset) were skipped
  const reportBytes = Buffer.byteLength(report, "utf8");
  const tailOnlyRes = await reviewerClient.callTool({
    name: "get_acp_run_output",
    arguments: { runId: runA.runId, offset: reportBytes - 500, limit: 1000 },
  });
  assert.equal((tailOnlyRes.structuredContent as any).reportDeliveryState, "report_partial");
  assert.equal((tailOnlyRes.structuredContent as any).nextOffset, undefined);

  let offset = 0;
  const chunks: string[] = [];
  let expectedSha = "";
  let pages = 0;
  while (true) {
    const res = await reviewerClient.callTool({
      name: "get_acp_run_output",
      arguments: { runId: runA.runId, offset, limit: 3500 },
    });
    const page = res.structuredContent as {
      runId: string;
      text: string;
      totalBytes: number;
      returnedBytes: number;
      nextOffset?: number;
      truncated: boolean;
      contentSha256: string;
    };
    pages += 1;
    chunks.push(page.text);
    expectedSha = page.contentSha256;
    assert.equal(page.runId, runA.runId);
    assert.equal(page.returnedBytes, Buffer.byteLength(page.text, "utf8"));
    if (page.nextOffset === undefined) {
      assert.equal(page.truncated, false);
      break;
    }
    assert.equal(page.truncated, true);
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.ok(pages >= 5);
  const reassembled = chunks.join("");
  assert.equal(reassembled, report, "paginated output must reassemble exact 20,000+ char report without duplication or omission");
  assert.equal(expectedSha, createHash("sha256").update(report, "utf8").digest("hex"));
  assert.match(reassembled, /FINDING_5300/);
  assert.match(reassembled, /FINDING_12000/);
  assert.match(reassembled, /FINDING_19500/);

  // After reading all pages, reportDeliveryState transitions to report_delivered
  const deliveredWorkResult = await reviewerClient.callTool({
    name: "get_work_result",
    arguments: { sessionId: sessionA.id },
  });
  assert.equal((deliveredWorkResult.structuredContent as any).run.reportDeliveryState, "report_delivered");
  assert.equal((deliveredWorkResult.structuredContent as any).auditCompleteness.truncated, false);

  // Wrong-hash acknowledgment must fail; exact SHA-256 acknowledgment must succeed
  const badAck = await reviewerClient.callTool({
    name: "acknowledge_acp_run_output",
    arguments: { runId: runA.runId, contentSha256: "0".repeat(64) },
  });
  assert.equal(badAck.isError, true);
  const goodAck = await reviewerClient.callTool({
    name: "acknowledge_acp_run_output",
    arguments: { runId: runA.runId, contentSha256: expectedSha },
  });
  assert.notEqual(goodAck.isError, true);
  assert.equal((goodAck.structuredContent as any).acknowledged, true);

  // Worker bound to session B cannot read session A's run output by guessing runId
  const workerBClient = await createTestClient({
    authenticatedRole: "worker",
    authenticatedPrincipalId: "worker-b",
    workSessionId: sessionB.id,
  });
  const denied = await workerBClient.callTool({
    name: "get_acp_run_output",
    arguments: { runId: runA.runId, offset: 0, limit: 1000 },
  });
  assert.equal(denied.isError, true, "caller bound to session B must be denied session A's run output");

  // Multi-round audit continuation test: persisted taskKind/taskContract survives without "audit" keyword, restart, and agent transfer
  const originalAuditTask = "Conduct a comprehensive security and production audit of the auth layer.";
  const taskKind = classifyWorkSessionTaskKind(originalAuditTask);
  assert.equal(taskKind, "audit");
  const taskContract = buildWorkSessionTaskContract(originalAuditTask, {
    taskKind,
    requiredComponents: ["auth", "session-store"],
  });
  const persistedAuditSession = workSessions.create({
    workspaceSessionId: wsId,
    submittedBy: "reviewer-a",
    title: "Multi-round audit",
    taskKind,
    taskContract,
  });
  const reloadedManager = createWorkSessionManager(db);
  const reloadedSession = reloadedManager.get(persistedAuditSession.id)!;
  assert.equal(reloadedSession.taskKind, "audit");
  assert.deepEqual(reloadedSession.taskContract?.requiredComponents, ["auth", "session-store"]);
  const round2Instructions = workSessionInstructions(
    reloadedSession.id,
    { capabilities: ["native-acp"] },
    {
      task: "Correct the remaining issues from the last review.",
      taskKind: reloadedSession.taskKind,
      taskContract: reloadedSession.taskContract,
      isContinuation: true,
    },
  );
  assert.match(round2Instructions, /coverage checklist/i);
  assert.match(round2Instructions, /Original persisted audit contract/i);
  assert.match(round2Instructions, /auth, session-store/);

  await reviewerClient.close();
  await workerBClient.close();
  db.close();
  console.log("acp-report-completeness.test.ts: all assertions passed");
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
