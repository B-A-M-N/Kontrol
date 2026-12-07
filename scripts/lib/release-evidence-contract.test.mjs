#!/usr/bin/env node
// K-REV-048 / K-REV-049 / K-REV-050 regression tests:
//   - K-REV-048: single operational capability authority shared by runtime and gates
//   - K-REV-049: publication rejects projected booleans when underlying evidence
//                is missing, digest-mismatched, or fails independent validation
//   - K-REV-050: combined and split gates assemble identical v3 receipt contracts
import assert from "node:assert/strict";
import { resolveContractRequiredQualificationKinds } from "./operational-capability-contract.mjs";
import {
  OPERATIONAL_RECEIPT_KIND,
  OPERATIONAL_RECEIPT_SCHEMA_VERSION,
  computeOperationalReportDigest,
  resolveRequiredOperationalKindsFromContract,
} from "./operational-receipt-contract.mjs";
import {
  RELEASE_RECEIPT_VERSION,
  REQUIRED_COMBINED_CHECKS,
  assembleCombinedQualificationReceipt,
  computeEvidenceDigest,
  validateCombinedQualificationReceipt,
} from "./release-evidence-contract.mjs";
import { MINIMUM_DEPLOYMENT_UPTIME_MS, REQUIRED_BETA_SOAK_ASSERTIONS } from "../beta-soak-contract.mjs";

// ── K-REV-048: zero drift between capability contract and gate validator ─────
{
  for (const input of [
    { deploymentProfile: "workspace_only" },
    { deploymentProfile: "webui_supervised" },
    { deploymentProfile: "unattended_orchestration" },
    { deploymentProfile: "external_reviewer", requiredCapabilities: ["mcp-events", "native-reply-resume"] },
    { defaultConversationMode: "persistent_project_thread", requiredCapabilities: ["worker-handoff"] },
  ]) {
    assert.deepEqual(
      resolveRequiredOperationalKindsFromContract(input),
      resolveContractRequiredQualificationKinds(input),
      `capability contract must match for ${JSON.stringify(input)}`,
    );
  }
  const webuiKinds = resolveRequiredOperationalKindsFromContract({ deploymentProfile: "webui_supervised" });
  assert.ok(webuiKinds.includes("native_surface_round_trip"), "webui_supervised must require native_surface_round_trip");
  assert.ok(webuiKinds.includes("agent_message_round_trip"), "webui_supervised must require agent_message_round_trip");
  assert.ok(webuiKinds.includes("webui_round_trip"), "webui_supervised must require webui_round_trip");
  console.log("release-evidence-contract.test: K-REV-048 single capability authority — ok");
}

// ── K-REV-049 & K-REV-050: underlying evidence & unified v3 assembly ─────────
const buildId = "aaaaaaaaaaaaaaaa";
const gitSha = "b".repeat(40);
const contentSha256 = "c".repeat(64);
const nowMs = Date.now();
const supervisor = { coreRestarts: 0, totalRestartCount: 0, tunnelRestarts: 0, adapterRestarts: 0, totalRestartFailures: 0 };
const sessions = { current: 1, logicalContinuity: 1, activePolicyWaiters: 0, pendingApprovalRows: 0, orphanedPendingApprovals: 0 };

function validSoak() {
  return {
    status: "passed",
    startedAt: new Date(nowMs - MINIMUM_DEPLOYMENT_UPTIME_MS - 30 * 60_000).toISOString(),
    finishedAt: new Date(nowMs - 20 * 60_000).toISOString(),
    requestedHours: 12,
    iterations: 3700,
    successes: 3700,
    failures: 0,
    reconnects: 20,
    conversationContinuityRuns: 20,
    conversationContinuitySuccesses: 20,
    approvalResumes: 10,
    approvalResumeFailures: 0,
    approvalForeignDenials: 10,
    tunnelChecks: 20,
    tunnelFailures: 0,
    sseProbeRuns: 5,
    sseProbeFailures: 0,
    workspaceAppResourceReads: 12,
    expectedBuildId: buildId,
    monitoring: { diagnosticsRequired: true, tunnelRequired: true },
    soakAdmission: { admitted: true, mode: "release", releaseIneligible: false },
    deploymentSubject: { serviceName: "kontrol-core.service", stateDirectory: "/home/op/.local/share/kontrol" },
    snapshots: {
      started: {
        buildId, gitSha, gitDirty: 0, generationId: "gen-1", instanceId: "srv-1", supervisor,
        diagnosticsContract: true, schema: 163, schemaExpected: 163,
        databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
        sessions, processSessions: { running: 0, total: 0 }, maintenance: { backlog: false },
        generationAuthority: { activeBuildId: buildId, generationRecordSameTrack: true, generationRecordActiveBuildId: buildId },
      },
      finished: {
        buildId, gitSha, gitDirty: 0, generationId: "gen-1", instanceId: "srv-1", supervisor,
        diagnosticsContract: true, schema: 163, schemaExpected: 163,
        databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
        sessions, processSessions: { running: 0, total: 0 }, maintenance: { backlog: false },
        generationAuthority: { activeBuildId: buildId, generationRecordSameTrack: true, generationRecordActiveBuildId: buildId },
      },
    },
    observedGenerationIds: ["gen-1"],
    observedInstanceIds: ["srv-1"],
    assertions: Object.fromEntries(REQUIRED_BETA_SOAK_ASSERTIONS.map((k) => [k, true])),
  };
}

function validUptime() {
  const checkedAt = new Date(nowMs - 5 * 60_000).toISOString();
  const startedAt = new Date(Date.parse(checkedAt) - MINIMUM_DEPLOYMENT_UPTIME_MS - 30 * 60_000).toISOString();
  return {
    kind: "kontrol-deployment-uptime-qualification",
    schemaVersion: 2,
    status: "qualified",
    qualified: true,
    policy: { minimumUptimeMs: MINIMUM_DEPLOYMENT_UPTIME_MS },
    startedAt,
    checkedAt,
    uptimeMs: Date.parse(checkedAt) - Date.parse(startedAt),
    subject: { profileId: "production", environment: "production", serviceName: "kontrol-core.service", stateDirectory: "/home/op/.local/share/kontrol" },
    deployment: { buildId, contentSha256, sourceSha: gitSha, generationId: "gen-1", instanceId: "srv-1" },
    checks: { serviceActive: true, runtimeIdentityMatchesLock: true, installedReleaseMatchesRuntime: true, serverProcessLive: true, launcherProcessLive: true, coreReady: true, operationalReady: true },
    workflow: { repository: "B-A-M-N/Kontrol", runId: "1", runAttempt: "1" },
  };
}

function validOperational() {
  const payload = {
    kind: OPERATIONAL_RECEIPT_KIND,
    schemaVersion: OPERATIONAL_RECEIPT_SCHEMA_VERSION,
    createdAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 23 * 60 * 60_000).toISOString(),
    buildId,
    toolSurfaceVersion: "2026-12-07",
    requiredCapabilities: [],
    requiredKinds: ["reviewed_task_real_agent", "worker_cancellation"],
    diagnosticSubset: false,
    qualified: true,
    results: [
      { kind: "reviewed_task_real_agent", status: "PASS", availableToExecute: true, receiptId: "r1", expectedSubjectFingerprint: "fp1" },
      { kind: "worker_cancellation", status: "PASS", availableToExecute: true, receiptId: "r2", expectedSubjectFingerprint: "fp2" },
    ],
    items: [
      { kind: "reviewed_task_real_agent", required: true, state: "qualified", availableToExecute: true, receiptId: "r1", expectedSubjectFingerprint: "fp1" },
      { kind: "worker_cancellation", required: true, state: "qualified", availableToExecute: true, receiptId: "r2", expectedSubjectFingerprint: "fp2" },
    ],
  };
  return { ...payload, contentSha256: computeOperationalReportDigest(payload) };
}

function validFaultMatrix() {
  return {
    qualified: true,
    buildId,
    cases: [{ id: "supervised-mission-loop", passed: true }],
  };
}

// K-REV-049: forged projected receipt with qualified=true and all checks=true
// but missing underlyingEvidence MUST be rejected.
{
  const forgedProjectedOnly = {
    kind: "kontrol-beta-qualification",
    receiptVersion: RELEASE_RECEIPT_VERSION,
    stage: "combined",
    status: "qualified",
    qualified: true,
    codeQualified: true,
    deploymentQualified: true,
    releaseQualified: true,
    promotionEligible: true,
    candidate: {
      buildId,
      sourceGitSha: gitSha,
      contentSha256,
      artifactPath: `releases/${buildId}`,
      metadata: { buildId, gitSha, contentSha256, gitDirty: 0, version: "1.0.4" },
    },
    source: { unchanged: true, final: { gitSha, dirtyPaths: [] } },
    checks: Object.fromEntries(REQUIRED_COMBINED_CHECKS.map((k) => [k, true])),
  };
  const check = validateCombinedQualificationReceipt(forgedProjectedOnly);
  assert.equal(check.valid, false, "projected-only receipt without underlyingEvidence must be rejected");
  assert.ok(check.reasons.some((r) => r.includes("underlyingEvidence is missing")));

  // Forged receipt WITH underlyingEvidence whose soak fails continuity policy
  // (reconnects=0) MUST be rejected even though all projected checks are true.
  const badSoak = { ...validSoak(), reconnects: 0 };
  const badUnderlying = {
    ...forgedProjectedOnly,
    underlyingEvidence: {
      faultMatrix: validFaultMatrix(),
      soak: badSoak,
      deploymentUptime: validUptime(),
      externalCatalog: { kind: "kontrol-external-catalog-probe", hostRegistrationVerified: false },
      operationalReceipts: validOperational(),
    },
    evidenceDigests: {
      faultMatrix: computeEvidenceDigest(validFaultMatrix()),
      soak: computeEvidenceDigest(badSoak),
      deploymentUptime: computeEvidenceDigest(validUptime()),
      externalCatalog: computeEvidenceDigest({ kind: "kontrol-external-catalog-probe", hostRegistrationVerified: false }),
      operationalReceipts: computeEvidenceDigest(validOperational()),
    },
  };
  const check2 = validateCombinedQualificationReceipt(badUnderlying);
  assert.equal(check2.valid, false, "failing underlying soak/externalCatalog must override projected booleans");
  assert.ok(check2.reasons.some((r) => r.includes("underlying soak failed validation")));
  assert.ok(check2.reasons.some((r) => r.includes("underlying externalCatalog failed validation")));

  // Tampered digest on underlying evidence MUST be rejected.
  const tamperedDigest = {
    ...badUnderlying,
    evidenceDigests: { ...badUnderlying.evidenceDigests, operationalReceipts: "0".repeat(64) },
  };
  const check3 = validateCombinedQualificationReceipt(tamperedDigest);
  assert.equal(check3.valid, false, "tampered underlying evidence digest must be rejected");
  assert.ok(check3.reasons.some((r) => r.includes("digest is missing or does not match")));
  console.log("release-evidence-contract.test: K-REV-049 underlying evidence enforcement — ok");
}

// K-REV-050: assembleCombinedQualificationReceipt emits identical v3 contract
// for both combined (beta-gate.mjs) and split (beta-gate-final.mjs) invocations.
{
  const assembled = assembleCombinedQualificationReceipt({
    inputs: { codeReceiptPath: "a", soakReportPath: "b", deploymentUptimeReceiptPath: "c", externalCatalogReceiptPath: "d", operationalReceiptPath: "e" },
    codeReceiptPresent: true,
    codeQualified: true,
    candidate: {
      buildId,
      artifactPath: `releases/${buildId}`,
      metadata: { buildId, gitSha, contentSha256, gitDirty: 0, version: "1.0.4", toolSurfaceVersion: "2026-12-07" },
    },
    source: {
      codeStarted: { gitSha, dirtyPaths: [] },
      codeFinished: { gitSha, dirtyPaths: [] },
      final: { gitSha, dirtyPaths: [] },
    },
    faultMatrix: validFaultMatrix(),
    soak: validSoak(),
    deploymentUptime: validUptime(),
    externalCatalog: { kind: "kontrol-external-catalog-probe", status: "unverified", hostRegistrationVerified: false },
    operationalReport: validOperational(),
    artifactContentVerified: true,
    expectedToolSurfaceVersion: "2026-12-07",
  });
  assert.equal(assembled.receiptVersion, RELEASE_RECEIPT_VERSION);
  assert.equal(assembled.stage, "combined");
  assert.equal(assembled.checks.soakIdentity, true);
  assert.equal(assembled.checks.soakAssertionsPass, true);
  assert.equal(assembled.checks.deploymentUptimeQualified, true);
  assert.equal(assembled.checks.operationalReceiptsQualified, true);
  assert.equal(assembled.checks.externalCatalogFresh, false);
  assert.equal(assembled.qualified, false, "unverified external catalog blocks combined qualification");
  assert.equal(typeof assembled.evidenceDigests.soak, "string");
  assert.equal(assembled.evidenceDigests.soak.length, 64);
  console.log("release-evidence-contract.test: K-REV-050 unified v3 receipt assembly — ok");
}

console.log("release-evidence-contract.test.mjs: ALL CHECKS PASSED");
