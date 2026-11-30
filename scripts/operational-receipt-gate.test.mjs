import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "opreceipt-gate-test-"));
const env = {
  ...process.env,
  KONTROL_CONFIG_DIR: join(root, "config"),
  KONTROL_STATE_DIR: join(root, "state"),
  KONTROL_ALLOWED_ROOTS: root,
  KONTROL_OAUTH_OWNER_TOKEN: "owner-token-test",
  KONTROL_EXPECTED_BUILD_ID: "build-test",
  KONTROL_EXPECTED_TOOL_SURFACE_VERSION: "surface-v1",
  // K17: WebUI/handoff kinds are capability-dependent now; this fixture
  // explicitly DECLARES them in the deployment contract so the stale-receipt
  // and QUALIFIED assertions cover every seeded kind.
  KONTROL_REQUIRED_CAPABILITIES: "webui_round_trip,workspace_app_human_control,native_surface_round_trip,worker_handoff",
  TMPDIR: "/tmp",
};
const reportPath = join(root, "report.json");
const validHashA = "a".repeat(64);
const validHashB = "b".repeat(64);

const strictEvidenceByKind = {
  webui_round_trip: {
    authenticatedSettlement: true,
    protocols: {
      "kontrol.webui-agent-message.v1": { settled: true },
      "kontrol.review-browser-prompt.v1": { settled: true },
      "kontrol.webui-supervisor-decision.v1": { settled: true },
    },
  },
  workspace_app_human_control: {
    webuiAutomation: false,
    approveOnce: {
      operationConsequenceVerified: true,
      sawPresented: true,
      sawAcknowledged: true,
      decisionCommittedAt: "2026-11-21T20:00:00.000Z",
    },
    deny: {
      operationConsequenceVerified: true,
      sawPresented: true,
      sawAcknowledged: true,
      decisionCommittedAt: "2026-11-21T20:01:00.000Z",
    },
  },
  reviewed_task_real_agent: {
    firstSubmissionId: "sub-1",
    secondSubmissionId: "sub-2",
    reviewVerdicts: ["changes_requested", "approve"],
    executionIdentitySha256: validHashA,
    identitySource: "dispatch_attempt",
    executionIdentitySource: "peer_acceptance",
    fixtureVerification: { passed: true },
  },
  worker_cancellation: {
    observedStates: ["in_progress", "cancelled"],
    leaseReleased: true,
    remoteTerminationConfirmed: true,
    staleAttemptRejected: true,
    executionIdentitySha256: validHashA,
  },
  worker_handoff: {
    sourceAgentId: "agent-src",
    destinationAgentId: "agent-dst",
    sourceExecutionIdentitySha256: validHashA,
    destinationExecutionIdentitySha256: validHashB,
    committed: true,
    contextPacketShaVerified: true,
    staleSourceRejected: true,
    destinationSubmissionId: "sub-dst-2",
  },
  native_surface_round_trip: {
    capabilityNegotiated: true,
    protocolVersion: 1,
    adapterEventProjected: true,
    adapterEventSource: "live_adapter",
    agentId: "agent-native-1",
    agentIdentityAuthoritative: true,
    sanitizationVerified: true,
    approvalLifecycle: {
      approvalId: "appr-native-1",
      sawPresented: true,
      sawAcknowledged: true,
      decisionCommitted: true,
    },
    hostReplyAccepted: true,
    hostReplyDelivered: true,
    hostReplyAcknowledged: true,
    replyId: "reply-native-1",
    replyMessageId: "msg-native-1",
    acknowledgedRunId: "run-native-1",
    acknowledgedAttempt: 1,
    acknowledgedAt: "2026-11-21T20:02:00.000Z",
    nonNativeClientIsolated: true,
    cursorReplayRecovered: true,
    naturalAgentCompletionVerified: true,
    postCompletionStatus: "awaiting_review",
  },
};

try {
  const missing = spawnSync(process.execPath, ["--import", "tsx", "scripts/operational-receipt-gate.ts"], {
    cwd: process.cwd(),
    env: { ...env, KONTROL_OPERATIONAL_RECEIPT_REPORT: reportPath },
    encoding: "utf8",
  });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).qualified, false);

  const { RuntimeQualificationReceiptStore } = await import("../src/qualification/runtime-receipts.js");
  const {
    deriveAgentSubjectFingerprint,
    deriveApprovalSubjectFingerprint,
    deriveNativeSurfaceSubjectFingerprint,
    deriveWebUiSubjectFingerprint,
    readCurrentWebUiSubjectMaterial,
  } = await import("../src/qualification/runtime-qualification.js");
  const { DEFAULT_REQUIRED_QUALIFICATION_KINDS } = await import("../src/qualification/operational-status.js");
  const { loadConfig } = await import("../src/config.js");
  const { openDatabase } = await import("../src/db/client.js");
  const config = loadConfig(env);
  const db = openDatabase(config.stateDir);
  const store = new RuntimeQualificationReceiptStore(db.db);

  // 1. A same-build receipt with a STALE subject fingerprint must be reported STALE, not PASS!
  store.record({
    kind: "webui_round_trip",
    buildId: "build-test",
    status: "passed",
    subjectFingerprint: "stale-subject-fingerprint",
    serverVersion: "test",
    toolSurfaceVersion: "surface-v1",
    evidence: strictEvidenceByKind.webui_round_trip,
  });

  // 1b. A legacy_import receipt with the EXACT current fingerprint must still be rejected as STALE!
  const webuiSubject = readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: "build-test",
    toolSurfaceVersion: "surface-v1",
    configuredProfileId: config.webuiBrowserProfileId,
  });
  const currentWebuiFp = deriveWebUiSubjectFingerprint(webuiSubject);
  store.record({
    kind: "webui_round_trip",
    buildId: "build-test",
    status: "passed",
    subjectFingerprint: currentWebuiFp,
    serverVersion: "test",
    toolSurfaceVersion: "surface-v1",
    evidence: { source: "legacy-test" },
  }, { allowLegacy: true });
  db.close();

  const staleRun = spawnSync(process.execPath, ["--import", "tsx", "scripts/operational-receipt-gate.ts"], {
    cwd: process.cwd(),
    env: { ...env, KONTROL_OPERATIONAL_RECEIPT_REPORT: reportPath },
    encoding: "utf8",
  });
  assert.equal(staleRun.status, 1);
  assert.match(staleRun.stdout, /\[operational-receipts\] STALE webui_round_trip/,
    "legacy_import or mismatched-subject receipt must report STALE, not PASS");

  // 2. Seed exact current subject fingerprints with strict evidence for every required kind.
  const db2 = openDatabase(config.stateDir);
  const store2 = new RuntimeQualificationReceiptStore(db2.db);
  const subjects = {
    webui_round_trip: currentWebuiFp,
    workspace_app_human_control: deriveApprovalSubjectFingerprint({ buildId: "build-test", toolSurfaceVersion: "surface-v1" }),
    reviewed_task_real_agent: deriveAgentSubjectFingerprint("reviewed_task_real_agent", { buildId: "build-test" }),
    worker_cancellation: deriveAgentSubjectFingerprint("worker_cancellation", { buildId: "build-test" }),
    worker_handoff: deriveAgentSubjectFingerprint("worker_handoff", { buildId: "build-test" }),
    native_surface_round_trip: deriveNativeSurfaceSubjectFingerprint({ buildId: "build-test", toolSurfaceVersion: "surface-v1" }),
  };
  for (const requiredKind of DEFAULT_REQUIRED_QUALIFICATION_KINDS) {
    assert.ok(subjects[requiredKind], `fixture must seed required qualification kind ${requiredKind}`);
  }
  for (const [kind, fp] of Object.entries(subjects)) {
    store2.record({
      kind,
      buildId: "build-test",
      status: "passed",
      subjectFingerprint: fp,
      serverVersion: "test",
      toolSurfaceVersion: "surface-v1",
      evidence: strictEvidenceByKind[kind],
    });
  }
  db2.close();

  const passed = spawnSync(process.execPath, ["--import", "tsx", "scripts/operational-receipt-gate.ts"], {
    cwd: process.cwd(),
    env: { ...env, KONTROL_OPERATIONAL_RECEIPT_REPORT: reportPath },
    encoding: "utf8",
  });
  assert.match(passed.stdout, /\[operational-receipts\] PASS webui_round_trip/);
  assert.match(passed.stdout, /\[operational-receipts\] QUALIFIED/);
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).qualified, true);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log("operational-receipt-gate.test.mjs: all assertions passed");
