import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateBetaExternalCatalogReceipt } from "../scripts/beta-external-catalog-contract.mjs";
import { computeOperationalReportDigest, OPERATIONAL_RECEIPT_KIND, OPERATIONAL_RECEIPT_SCHEMA_VERSION } from "../scripts/lib/operational-receipt-contract.mjs";
import { releaseContentHashV5 } from "../scripts/lib/release-hash-v5.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = mkdtempSync(join(tmpdir(), "kontrol-beta-final-"));
const checkout = join(fixture, "checkout");
const fixtureScripts = join(checkout, "scripts");
const codeReceiptPath = join(fixture, "beta-code.json");
const soakReportPath = join(fixture, "beta-soak.json");
const deploymentUptimeReceiptPath = join(fixture, "deployment-uptime.json");
const externalCatalogReceiptPath = join(fixture, "beta-external-catalog.json");
const operationalReceiptPath = join(fixture, "beta-operational-receipts.json");
const receiptPath = join(fixture, "beta-final.json");
mkdirSync(fixtureScripts, { recursive: true });
mkdirSync(join(fixtureScripts, "lib"), { recursive: true });
for (const script of ["beta-gate-final.mjs", "beta-soak-contract.mjs", "beta-external-catalog-contract.mjs"]) {
  copyFileSync(join(root, "scripts", script), join(fixtureScripts, script));
}
// The final gate reuses the trusted release verifier and shared evidence
// contracts, so the fixture must stage them too.
for (const script of ["release-retention.mjs", "release-hash-v5.mjs", "operational-capability-contract.mjs", "operational-receipt-contract.mjs", "deployment-profiles.mjs", "release-evidence-contract.mjs"]) {
  copyFileSync(join(root, "scripts", "lib", script), join(fixtureScripts, "lib", script));
}
mkdirSync(join(checkout, "deploy", "qualification"), { recursive: true });
copyFileSync(
  join(root, "deploy", "qualification", "deployment-profiles.json"),
  join(checkout, "deploy", "qualification", "deployment-profiles.json"),
);
execFileSync("git", ["init", "--quiet"], { cwd: checkout });
execFileSync("git", ["add", "scripts", "deploy"], { cwd: checkout });
const fixtureTree = execFileSync("git", ["write-tree"], { cwd: checkout, encoding: "utf8" }).trim();
const sha = execFileSync("git", ["commit-tree", fixtureTree, "-m", "beta gate fixture"], {
  cwd: checkout,
  encoding: "utf8",
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: "Kontrol Test",
    GIT_AUTHOR_EMAIL: "kontrol-test@example.invalid",
    GIT_COMMITTER_NAME: "Kontrol Test",
    GIT_COMMITTER_EMAIL: "kontrol-test@example.invalid",
  },
}).trim();
execFileSync("git", ["update-ref", "HEAD", sha], { cwd: checkout });
const buildId = "candidate-build";
// A real immutable candidate artifact, outside the fixture checkout so it does
// not dirty the git tree the gate validates. The candidate metadata's content
// hash IS the artifact's own v5 content hash, so the final gate must re-hash
// the exact bytes rather than trust the receipt.
const artifactDir = join(fixture, "immutable", "releases", buildId);
mkdirSync(artifactDir, { recursive: true });
writeFileSync(join(artifactDir, "cli.js"), "console.log('kontrol candidate');\n");
const contentSha256 = releaseContentHashV5(artifactDir);
writeFileSync(join(artifactDir, "build-meta.json"), JSON.stringify({
  buildId,
  version: "1.0.4",
  contentSha256,
  releaseFormatVersion: 5,
  gitSha: sha,
  gitDirty: 0,
}));
const expectedMcpVersion = `1.0.4+${contentSha256}`;
const sessionIdSha256 = "d".repeat(64);
const captureId = "capture-fixture-1";
const streamingOperationId = "operation-fixture-1";
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function contentAddressedRecord(record) {
  return { ...record, contentSha256: createHash("sha256").update(canonicalJson(record)).digest("hex") };
}
const externalSseEvidence = contentAddressedRecord({
  recordId: "sse-evidence-fixture-1",
  recordType: "external_sse",
  captureId,
  serverBuildId: buildId,
  serverVersion: expectedMcpVersion,
  sessionIdSha256,
  operationId: streamingOperationId,
  observedAt: "2026-08-27T11:59:45.000Z",
  expiresAt: "2026-11-25T11:59:45.000Z",
  httpMethod: "POST",
  rpcMethod: "tools/call",
  toolName: "await_workspace_events",
  startedAt: "2026-08-27T11:59:00.000Z",
  finishedAt: "2026-08-27T11:59:45.000Z",
  durationMs: 45_000,
  httpStatus: 200,
  responseBytes: 512,
  heartbeatBytes: 60,
  responseCloseClassification: "response_finished",
  handlerStillRunning: false,
});
const workspaceAppUri = "ui://kontrol/workspace-app-abcdef123456.html";
const workspaceAppCompatibilityUri = "ui://kontrol/workspace-app-abcdef123456.skybridge.html";
const requiredTools = ["read", "grep", "glob", "ls", "git_status", "git_log", "git_diff", "git_show", "poll_process"];
const catalogTools = [...requiredTools, "open_workspace", "show_workspace_ui"];
const inputProperties = {
  read: ["workspaceId", "path", "approvalResumeId"],
  grep: ["workspaceId", "pattern", "approvalResumeId"],
  glob: ["workspaceId", "pattern", "approvalResumeId"],
  ls: ["workspaceId", "path", "approvalResumeId"],
  git_status: ["workspaceId", "path", "approvalResumeId"],
  git_log: ["workspaceId", "path", "approvalResumeId"],
  git_diff: ["workspaceId", "path", "approvalResumeId"],
  git_show: ["workspaceId", "path", "approvalResumeId"],
  poll_process: ["workspaceId", "sessionId"],
  open_workspace: ["path", "mode", "baseRef"],
  show_workspace_ui: ["workspaceId"],
};
const toolMetadata = catalogTools.map((name) => ({
  name,
  inputFields: {
    properties: [...inputProperties[name]].sort(),
    required: (name === "open_workspace" ? ["path"] : name === "poll_process" ? ["workspaceId", "sessionId"] : name === "show_workspace_ui" ? ["workspaceId"] : ["workspaceId"]).sort(),
    types: Object.fromEntries(inputProperties[name].sort().map((field) => [field, field === "mode" ? "anyOf" : "string"]).sort(([a], [b]) => a.localeCompare(b))),
  },
  ...(name === "show_workspace_ui" ? { resourceUri: workspaceAppUri, visibility: ["model"], legacyOutputTemplate: workspaceAppCompatibilityUri } : {}),
}));
const serverToolDescriptors = toolMetadata.map((tool) => ({
  name: tool.name,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(tool.inputFields.properties.map((field) => [field, {
      type: tool.inputFields.types[field] ?? "string",
      ...(field === "path" ? { minLength: 1 } : {}),
    }])),
    required: tool.inputFields.required,
    additionalProperties: false,
  },
  ...(tool.resourceUri ? {
    _meta: {
      ui: { resourceUri: tool.resourceUri, visibility: tool.visibility },
      "openai/outputTemplate": tool.legacyOutputTemplate,
    },
  } : {}),
}));
const catalogSha256 = createHash("sha256").update(canonicalJson(
  [...serverToolDescriptors].sort((a, b) => a.name.localeCompare(b.name)),
)).digest("hex");
const catalogAcknowledgementEvidence = contentAddressedRecord({
  recordId: "catalog-evidence-fixture-1",
  recordType: "catalog_acknowledgement",
  captureId,
  serverBuildId: buildId,
  serverVersion: expectedMcpVersion,
  sessionIdSha256,
  observedAt: "2026-08-27T11:58:00.000Z",
  expiresAt: "2026-11-25T11:58:00.000Z",
  status: "accepted",
  serverCatalogSha256: catalogSha256,
  hostCatalogSha256: catalogSha256,
  toolCount: serverToolDescriptors.length,
});
const operatorObservationRecordId = "operator-observation-fixture-1";
const hostQualificationAssociation = (externalSseRecordId) => contentAddressedRecord({
  recordId: externalSseRecordId ? "host-association-stream-fixture-1" : "host-association-ack-fixture-1",
  serverBuildId: buildId,
  captureId,
  sessionIdSha256,
  acknowledgementRecordId: catalogAcknowledgementEvidence.recordId,
  observationRecordId: operatorObservationRecordId,
  ...(externalSseRecordId ? { externalSseRecordId } : {}),
  createdAt: "2026-08-27T11:59:46.000Z",
  expiresAt: "2026-11-25T11:59:46.000Z",
});
const probeSessionIdSha256 = "f".repeat(64);
const probeAcknowledgementEvidence = contentAddressedRecord({
  recordId: "probe-client-ack-fixture-1",
  recordType: "catalog_acknowledgement",
  captureId,
  serverBuildId: buildId,
  serverVersion: expectedMcpVersion,
  sessionIdSha256: probeSessionIdSha256,
  observedAt: "2026-08-27T12:04:00.000Z",
  expiresAt: "2026-11-25T12:04:00.000Z",
  status: "accepted",
  serverCatalogSha256: catalogSha256,
  hostCatalogSha256: catalogSha256,
  toolCount: serverToolDescriptors.length,
});
const probeSseEvidence = contentAddressedRecord({
  recordId: "probe-sse-fixture-1",
  recordType: "external_sse",
  captureId,
  serverBuildId: buildId,
  serverVersion: expectedMcpVersion,
  sessionIdSha256: probeSessionIdSha256,
  operationId: "probe-operation-fixture-1",
  observedAt: "2026-08-27T12:05:45.000Z",
  expiresAt: "2026-11-25T12:05:45.000Z",
  httpMethod: "POST",
  rpcMethod: "tools/call",
  toolName: "await_workspace_events",
  startedAt: "2026-08-27T12:05:00.000Z",
  finishedAt: "2026-08-27T12:05:45.000Z",
  durationMs: 45_000,
  httpStatus: 200,
  responseBytes: 512,
  heartbeatBytes: 60,
  responseCloseClassification: "response_finished",
  handlerStillRunning: false,
});
const probeQualificationAssociation = contentAddressedRecord({
  recordId: "probe-association-fixture-1",
  serverBuildId: buildId,
  captureId,
  sessionIdSha256: probeSessionIdSha256,
  acknowledgementRecordId: probeAcknowledgementEvidence.recordId,
  externalSseRecordId: probeSseEvidence.recordId,
  createdAt: "2026-08-27T12:05:46.000Z",
  expiresAt: "2026-11-25T12:05:46.000Z",
});
const probeQualificationAssociationReceipt = {
  source: "authenticated_server_sqlite_evidence",
  machineVerified: true,
  recordId: probeQualificationAssociation.recordId,
  contentSha256: probeQualificationAssociation.contentSha256,
  serverBuildId: buildId,
  captureId,
  sessionIdSha256: probeSessionIdSha256,
  acknowledgementRecordId: probeAcknowledgementEvidence.recordId,
  externalSseRecordId: probeSseEvidence.recordId,
  evidenceRecord: probeQualificationAssociation,
};
const serverCatalogEvidence = contentAddressedRecord({
  source: "fresh_http_tools_list",
  serverVersion: expectedMcpVersion,
  tools: serverToolDescriptors,
  catalogSha256,
});
const externalHostObservation = contentAddressedRecord({
  contractVersion: 1,
  captureId,
  capturedAt: "2026-08-27T11:59:00.000Z",
  hostKind: "chatgpt",
  serverVersion: expectedMcpVersion,
  sessionIdSha256,
  initializeResult: { serverInfo: { name: "kontrol", version: expectedMcpVersion } },
  toolsListResult: { tools: serverToolDescriptors },
  registeredCatalog: serverToolDescriptors,
  serverCatalogSha256: catalogSha256,
  hostCatalogSha256: catalogSha256,
  hostToolCount: serverToolDescriptors.length,
  acknowledgement: {
    method: "notifications/experimental/kontrol/tool-catalog-accepted",
    contractVersion: 1,
    captureId,
    serverVersion: expectedMcpVersion,
    hostCatalogSha256: catalogSha256,
    hostToolCount: serverToolDescriptors.length,
  },
  observationSource: "operator_reported",
  status: "operator_reported_match",
});
const externalCatalogObservationRecord = contentAddressedRecord({
  ...externalHostObservation,
  recordId: operatorObservationRecordId,
  serverBuildId: buildId,
  expiresAt: "2026-11-25T11:59:00.000Z",
});
const code = {
  codeQualified: true,
  faultMatrix: { buildId, qualified: true, cases: [{ id: "supervised-mission-loop", passed: true }] },
  candidate: {
    buildId,
    artifactPath: artifactDir,
    metadata: { buildId, version: "1.0.4", contentSha256, gitSha: sha, gitDirty: 0 },
  },
  source: {
    started: { gitSha: sha, dirtyPaths: [] },
    finished: { gitSha: sha, dirtyPaths: [] },
  },
};
const assertions = {
  noUnexpectedCoreRestarts: true,
  noUnexpectedSupervisorRestarts: true,
  noUnexpectedTunnelRestarts: true,
  noUnexpectedAdapterRestarts: true,
  noRestartFailures: true,
  noOrphanedApprovals: true,
  noPendingApprovalRows: true,
  noLivePolicyWaiters: true,
  noLeakedProcessSessions: true,
  diagnosticsContract: true,
  tunnelEndpointsHealthy: true,
  databaseIntegrityHealthy: true,
  noMaintenanceError: true,
  schemaConsistent: true,
  buildIdentityConsistent: true,
  sourceIdentityConsistent: true,
  continuityBounded: true,
  resourceAdmissionRecovered: true,
  expiredHandlerAccounting: true,
  approvalContinuityCapable: true,
  conversationContinuityProven: true,
  transportsReclaimed: true,
  generationIdentityPresent: true,
  noUnclassifiedFailures: true,
  measuredDurationMeetsPolicy: true,
  supervisedMissionLoopQualified: true,
};
/**
 * Authoritative active generation as /diagnostics now reports it. `sameTrack`
 * marks whether the persisted tmux generation record belongs to the running
 * deployment track; a cross-track record is historical, not live authority.
 */
const generationAuthority = (activeBuildId, sameTrack, recordActiveBuildId) => ({
  activeBuildId,
  generationId: "generation-fixture",
  artifactPath: artifactDir,
  source: "runtime-lock",
  generationRecordSameTrack: sameTrack,
  generationRecordActiveBuildId: recordActiveBuildId,
  generationRecordStatus: sameTrack ? "live" : "historical",
});
const zeroSupervisorCounters = {
  coreRestarts: 0,
  totalRestartCount: 0,
  tunnelRestarts: 0,
  adapterRestarts: 0,
  totalRestartFailures: 0,
};
const healthySessions = {
  current: 1,
  logicalContinuity: 1,
  activePolicyWaiters: 0,
  pendingApprovalRows: 0,
  orphanedPendingApprovals: 0,
};
const soak = {
  status: "passed",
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
  startedAt: "2026-08-27T00:00:00.000Z",
  finishedAt: "2026-08-27T12:00:00.000Z",
  expectedBuildId: buildId,
  monitoring: { diagnosticsRequired: true, tunnelRequired: true },
  // K-REV-029: a release soak records its exact-build admission decision.
  soakAdmission: { admitted: true, mode: "release", releaseIneligible: false, reason: "exact-build mission prerequisite satisfied" },
  // K-REV-030: the soak declares its deployment subject; the gate requires the
  // uptime receipt to name the same subject and generation.
  deploymentSubject: { serviceName: "kontrol-core.service", stateDirectory: "/home/bamn/.local/share/kontrol" },
  snapshots: {
    started: {
      buildId, gitSha: sha, gitDirty: 0, generationId: "generation-fixture", instanceId: "instance-fixture",
      supervisor: zeroSupervisorCounters, diagnosticsContract: true, schema: 163, schemaExpected: 163,
      databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
      sessions: healthySessions, processSessions: { running: 0, total: 0 }, maintenance: { backlog: false },
      generation: { activeBuildId: buildId }, generationAuthority: generationAuthority(buildId, true, buildId),
    },
    finished: {
      buildId, gitSha: sha, gitDirty: 0, generationId: "generation-fixture", instanceId: "instance-fixture",
      supervisor: zeroSupervisorCounters, diagnosticsContract: true, schema: 163, schemaExpected: 163,
      databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
      sessions: healthySessions, processSessions: { running: 0, total: 0 }, maintenance: { backlog: false },
      generation: { activeBuildId: buildId }, generationAuthority: generationAuthority(buildId, true, buildId),
    },
  },
  observedGenerationIds: ["generation-fixture"],
  observedInstanceIds: ["instance-fixture"],
  observationSamples: 2,
  assertions,
  targetUrl: "https://kontrol.example.trycloudflare.com",
};
function makeOperationalReceipt(overrides = {}) {
  const nowMs = Date.now();
  const payload = {
    kind: OPERATIONAL_RECEIPT_KIND,
    schemaVersion: OPERATIONAL_RECEIPT_SCHEMA_VERSION,
    createdAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 23 * 60 * 60_000).toISOString(),
    buildId,
    toolSurfaceVersion: "2026-12-05",
    deploymentProfile: "workspace_only",
    requiredCapabilities: [],
    requiredKinds: ["reviewed_task_real_agent", "worker_cancellation"],
    diagnosticSubset: false,
    qualified: true,
    results: [
      { kind: "reviewed_task_real_agent", status: "PASS", availableToExecute: true, receiptId: "op-rec-1", expectedSubjectFingerprint: "subj-fp-1" },
      { kind: "worker_cancellation", status: "PASS", availableToExecute: true, receiptId: "op-rec-2", expectedSubjectFingerprint: "subj-fp-2" },
    ],
    items: [
      { kind: "reviewed_task_real_agent", required: true, state: "qualified", availableToExecute: true, receiptId: "op-rec-1", expectedSubjectFingerprint: "subj-fp-1" },
      { kind: "worker_cancellation", required: true, state: "qualified", availableToExecute: true, receiptId: "op-rec-2", expectedSubjectFingerprint: "subj-fp-2" },
    ],
    ...overrides,
  };
  return {
    ...payload,
    contentSha256: overrides.contentSha256 ?? computeOperationalReportDigest(payload),
  };
}
const operationalReceipt = makeOperationalReceipt();
const uptimeCheckedAt = Date.now() - 5 * 60 * 1000;
const uptimeStartedAt = uptimeCheckedAt - (12 * 60 * 60 * 1000 + 21 * 60 * 1000);
const deploymentUptime = {
  kind: "kontrol-deployment-uptime-qualification",
  schemaVersion: 1,
  status: "qualified",
  qualified: true,
  policy: { minimumUptimeMs: 12 * 60 * 60 * 1000 },
  startedAt: new Date(uptimeStartedAt).toISOString(),
  checkedAt: new Date(uptimeCheckedAt).toISOString(),
  uptimeMs: uptimeCheckedAt - uptimeStartedAt,
  deployment: {
    buildId,
    contentSha256,
    sourceSha: sha,
    generationId: "generation-fixture",
    instanceId: "instance-fixture",
  },
  // K-REV-030: the receipt's subject must equal the soak's declared subject.
  subject: { serviceName: "kontrol-core.service", stateDirectory: "/home/bamn/.local/share/kontrol" },
  checks: {
    serviceActive: true,
    runtimeIdentityMatchesLock: true,
    installedReleaseMatchesRuntime: true,
    serverProcessLive: true,
    launcherProcessLive: true,
    coreReady: true,
    operationalReady: true,
  },
  workflow: { repository: "B-A-M-N/Kontrol", runId: "123456", runAttempt: "1" },
};
const externalCatalog = {
  kind: "kontrol-external-catalog-probe",
  status: "unverified",
  statusReason: "host_registration_unverified",
  serverCatalogVerified: true,
  hostRegistrationVerified: false,
  externalTransportVerified: true,
  expectedBuildId: buildId,
  expectedMcpVersion,
  serverInfoVersion: expectedMcpVersion,
  hostCatalogVersion: expectedMcpVersion,
  serverTools: catalogTools,
  hostTools: catalogTools,
  serverToolMetadata: toolMetadata,
  hostToolMetadata: toolMetadata,
  serverToolDescriptors,
  hostToolDescriptors: serverToolDescriptors,
  serverCatalogEvidence,
  externalHostObservation,
  workspaceApp: {
    deployedResourceUri: workspaceAppUri,
    deployedCompatibilityUri: workspaceAppCompatibilityUri,
    hostRendererResourceUri: workspaceAppUri,
    hostRendererCompatibilityUri: workspaceAppCompatibilityUri,
    hostRendererUrisMatchCandidate: true,
    resources: [{
      uri: workspaceAppUri,
      mimeType: "text/html;profile=mcp-app",
      htmlBytes: 1234,
      listed: true,
      read: true,
    }, {
      uri: workspaceAppCompatibilityUri,
      mimeType: "text/html+skybridge",
      htmlBytes: 1234,
      listed: true,
      read: true,
    }],
  },
  catalogParity: true,
  inputSchemaParity: true,
  hostCapture: {
    source: "operator_supplied",
    captureId,
    machineVerified: false,
    sha256: catalogSha256,
    sessionIdSha256,
  },
  hostCatalogHandshake: {
    source: "authenticated_server_diagnostics",
    machineVerified: true,
    evidenceId: catalogAcknowledgementEvidence.recordId,
    evidenceContentSha256: catalogAcknowledgementEvidence.contentSha256,
    evidenceRecord: catalogAcknowledgementEvidence,
    serverBuildId: buildId,
    serverVersion: expectedMcpVersion,
    captureId,
    method: "notifications/experimental/kontrol/tool-catalog-accepted",
    contractVersion: 1,
    sessionIdSha256,
    hostCatalogSha256: catalogSha256,
    serverCatalogSha256: catalogSha256,
    clientCatalogSha256: catalogSha256,
    toolCount: catalogTools.length,
    acceptedAt: "2026-08-27T11:58:00.000Z",
  },
  externalHostStreaming: {
    source: "authenticated_server_diagnostics",
    machineVerified: true,
    evidenceId: externalSseEvidence.recordId,
    evidenceContentSha256: externalSseEvidence.contentSha256,
    evidenceRecord: externalSseEvidence,
    serverBuildId: buildId,
    serverVersion: expectedMcpVersion,
    operationId: streamingOperationId,
    tunnelId: "tunnel_fixture_1",
    scheme: "https",
    sessionIdSha256,
    toolName: "await_workspace_events",
    requestedWaitMs: 45_000,
    startedAt: externalSseEvidence.startedAt,
    finishedAt: externalSseEvidence.finishedAt,
    durationMs: externalSseEvidence.durationMs,
    heartbeatBytes: externalSseEvidence.heartbeatBytes,
    responseBytes: externalSseEvidence.responseBytes,
    responseCloseClassification: externalSseEvidence.responseCloseClassification,
    handlerStillRunning: externalSseEvidence.handlerStillRunning,
    terminalResultReceived: true,
  },
  externalTransport: {
    source: "authenticated_server_diagnostics",
    machineVerified: true,
    mode: "public_https",
    url: "https://kontrol.example.trycloudflare.com",
    serverBuildId: buildId,
    serverVersion: expectedMcpVersion,
    sessionIdSha256: probeSessionIdSha256,
    operationId: probeSseEvidence.operationId,
    evidenceId: probeSseEvidence.recordId,
    evidenceRecord: probeSseEvidence,
    qualificationAssociation: probeQualificationAssociationReceipt,
  },
  qualificationEvidenceAssociation: {
    source: "authenticated_server_sqlite_evidence",
    machineVerified: true,
    recordId: hostQualificationAssociation().recordId,
    contentSha256: hostQualificationAssociation().contentSha256,
    serverBuildId: buildId,
    captureId,
    sessionIdSha256,
    catalogAcknowledgementRecordId: catalogAcknowledgementEvidence.recordId,
    observationRecordId: operatorObservationRecordId,
    evidenceRecord: hostQualificationAssociation(),
  },
  externalCatalogObservationRecord,
  liveServerProbe: {
    source: "fresh_http_initialize_and_tools_list",
    machineVerified: true,
    startedAt: "2026-08-27T12:05:00.000Z",
    finishedAt: "2026-08-27T12:06:00.000Z",
    url: "https://kontrol.example.trycloudflare.com",
  },
  hostCatalogEvidenceSource: "operator_supplied",
  hostCatalogMachineVerified: false,
  liveServerProbeMachineVerified: true,
  dualSession: true,
  heartbeatCountPerSession: 2,
  heartbeatBytesObserved: 4,
  drainRecoveryEvents: 2,
  resourceLoadReads: 2,
  boundedInspectionCalls: 8,
  postHeartbeat: {
    method: "POST",
    tool: "await_workspace_events",
    requestedWaitMs: 45_000,
    durationMs: 45_010,
    heartbeatCount: 3,
    terminalResponseReceived: true,
    contentType: "text/event-stream; charset=utf-8",
    diagnosticsVerified: true,
    heartbeatBytes: 60,
    responseBytes: 512,
    responseCloseClassification: "response_finished",
    handlerStillRunning: false,
    stalledWriterEvents: 0,
    sessionIdSha256: probeSessionIdSha256,
    operationId: probeSseEvidence.operationId,
    evidenceId: probeSseEvidence.recordId,
    evidenceRecord: probeSseEvidence,
    qualificationAssociation: probeQualificationAssociationReceipt,
  },
  probeClientAcknowledgements: Array.from({ length: 3 }, (_, index) => ({
    source: "kontrol_probe_client",
    captureId,
    sessionIdSha256: ["8", "9", "a"][index].repeat(64),
    serverVersion: expectedMcpVersion,
    serverCatalogSha256: catalogSha256,
    probeClientCatalogSha256: catalogSha256,
    toolCount: serverToolDescriptors.length,
    status: "accepted",
  })),
  hostCatalogCapturedAt: "2026-08-27T11:59:00.000Z",
  startedAt: "2026-08-27T12:05:00.000Z",
  finishedAt: "2026-08-27T12:06:00.000Z",
  url: "https://kontrol.example.trycloudflare.com",
  cycles: 1,
};
const publicCatalogCheck = validateBetaExternalCatalogReceipt(externalCatalog, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
});
assert.equal(publicCatalogCheck.serverCatalogVerified, true,
  "the fresh server catalog and immutable build identity can be verified independently");
assert.equal(publicCatalogCheck.externalTransportVerified, true,
  "the external HTTPS probe stream and durable server receipt are independently verifiable");
assert.equal(publicCatalogCheck.hostRegistrationVerified, false,
  "a model/operator-supplied registry is never promoted to host-registration evidence");
assert.equal(publicCatalogCheck.valid, false,
  "operator-reported host descriptors remain unverified and cannot pass the final catalog gate");
const tunnelId = "tunnel_fixture_1";
const secureTarget = "http://127.0.0.1:7676";
const secureSoak = {
  ...soak,
  targetUrl: secureTarget,
  transport: { mode: "secure_mcp_tunnel", tunnelId },
};
const secureHostTransportBody = {
  source: "operator_reported_host_capture",
  observationSource: "operator_reported",
  mode: "secure_mcp_tunnel",
  scheme: "https",
  tunnelId,
  captureId,
  sessionIdSha256,
  operationId: streamingOperationId,
};
const secureExternalCatalog = {
  ...externalCatalog,
  url: secureTarget,
  transport: {
    mode: "secure_mcp_tunnel",
    scheme: "https",
    source: "operator_supplied_host_capture",
    tunnelId,
  },
  hostCapture: {
    ...externalCatalog.hostCapture,
    streamingOperationId,
    transport: {
      source: "operator_supplied",
      kind: "openai_secure_mcp_tunnel",
      scheme: "https",
      tunnelId,
    },
  },
  hostFacingTransportObservation: contentAddressedRecord(secureHostTransportBody),
  qualificationEvidenceAssociation: {
    ...externalCatalog.qualificationEvidenceAssociation,
    recordId: hostQualificationAssociation(externalSseEvidence.recordId).recordId,
    contentSha256: hostQualificationAssociation(externalSseEvidence.recordId).contentSha256,
    externalSseRecordId: externalSseEvidence.recordId,
    evidenceRecord: hostQualificationAssociation(externalSseEvidence.recordId),
  },
  liveServerProbe: {
    ...externalCatalog.liveServerProbe,
    url: secureTarget,
    transportMode: "secure_mcp_tunnel",
  },
};
const secureCatalogCheck = validateBetaExternalCatalogReceipt(secureExternalCatalog, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak: secureSoak,
});
assert.equal(secureCatalogCheck.externalHostStreamingEvidenceValid, true,
  "the persisted local SSE record verifies the exact Secure MCP Tunnel tool operation");
assert.equal(secureCatalogCheck.hostFacingTransportObservationValid, true,
  "the operator capture records the separately reported host-facing HTTPS tunnel identity");
assert.equal(secureCatalogCheck.hostFacingTransportSource, "operator_reported");
assert.equal(secureCatalogCheck.externalTransportVerified, false,
  "operator-reported tunnel metadata cannot independently verify host-facing TLS");
assert.equal(secureCatalogCheck.hostRegistrationVerified, false);
assert.equal(secureCatalogCheck.valid, false,
  "Secure Tunnel evidence does not turn an operator-supplied catalog into verified host registration");
assert.equal(validateBetaExternalCatalogReceipt({
  ...secureExternalCatalog,
  hostCapture: { ...secureExternalCatalog.hostCapture, streamingOperationId: "different-operation" },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak: secureSoak,
}).valid, false, "Secure MCP Tunnel evidence with a different operation ID must not qualify");
assert.equal(validateBetaExternalCatalogReceipt({
  ...secureExternalCatalog,
  hostFacingTransportObservation: contentAddressedRecord({
    ...secureHostTransportBody,
    operationId: "different-operation",
  }),
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak: secureSoak,
}).hostFacingTransportObservationValid, false,
"Secure MCP Tunnel host-facing transport capture must bind to the exact stream operation");
assert.equal(validateBetaExternalCatalogReceipt({
  ...secureExternalCatalog,
  externalHostStreaming: {
    ...secureExternalCatalog.externalHostStreaming,
    evidenceRecord: { ...externalSseEvidence, heartbeatBytes: 61 },
  },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak: secureSoak,
}).valid, false, "tampered durable SSE metadata must fail its content hash");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostCatalogHandshake: undefined,
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "operator-supplied catalogs without a matching server-observed acknowledgement must not qualify");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostCatalogHandshake: { ...externalCatalog.hostCatalogHandshake, sessionIdSha256: "f".repeat(64) },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "an acknowledgement from another MCP transport must not qualify the captured host catalog");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostCatalogCapturedAt: "2026-08-26T23:59:00.000Z",
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "a catalog captured before deployment must be rejected");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostTools: [...requiredTools, "stale_tool"],
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "missing or extra external tools must be rejected");
const hostToolsWithoutResumeId = toolMetadata.map((tool) => tool.name === "read" ? {
  ...tool,
  inputFields: {
    ...tool.inputFields,
    properties: tool.inputFields.properties.filter((field) => field !== "approvalResumeId"),
    types: Object.fromEntries(Object.entries(tool.inputFields.types).filter(([field]) => field !== "approvalResumeId")),
  },
} : tool);
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostToolMetadata: hostToolsWithoutResumeId,
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "host schema dropping approvalResumeId must invalidate catalog evidence");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  postHeartbeat: { ...externalCatalog.postHeartbeat, heartbeatCount: 1 },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "GET-only streaming evidence must not qualify without repeated POST SSE heartbeats");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  boundedInspectionCalls: 7,
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "the concurrent eight-call inspection evidence must be required");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  workspaceApp: {
    ...externalCatalog.workspaceApp,
    hostRendererResourceUri: "ui://kontrol/workspace-app-deadbeefcafe.html",
    hostRendererUrisMatchCandidate: false,
  },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "a host-captured renderer hash from another bundle must be rejected");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  workspaceApp: {
    ...externalCatalog.workspaceApp,
    resources: [{ ...externalCatalog.workspaceApp.resources[0], mimeType: "text/html" }],
  },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).valid, false, "Workspace App resource MIME mismatches must be rejected");
const changedNestedDescriptor = structuredClone(externalCatalog);
changedNestedDescriptor.externalHostObservation.registeredCatalog[0].inputSchema.properties.workspaceId.minLength = 2;
assert.equal(validateBetaExternalCatalogReceipt(changedNestedDescriptor, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).externalHostObservationValid, false,
"changing a nested descriptor constraint invalidates the content-addressed host observation");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostToolDescriptors: externalCatalog.hostToolDescriptors.slice(1),
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).serverCatalogEvidenceValid, false,
"replacing one registered host descriptor breaks exact full-catalog parity");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  qualificationEvidenceAssociation: {
    ...externalCatalog.qualificationEvidenceAssociation,
    observationRecordId: "observation-from-another-capture",
  },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).qualificationEvidenceAssociationValid, false,
"an altered observation ID cannot be substituted into the persisted association");
const priorBuildAcknowledgement = contentAddressedRecord({
  ...catalogAcknowledgementEvidence,
  serverBuildId: "previous-build",
});
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostCatalogHandshake: {
    ...externalCatalog.hostCatalogHandshake,
    evidenceRecord: priorBuildAcknowledgement,
  },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).hostCatalogHandshakeMachineVerified, false,
"a content-valid acknowledgement from another build cannot be reused");
assert.equal(validateBetaExternalCatalogReceipt({
  ...externalCatalog,
  hostRegistrationVerified: true,
  hostCapture: { ...externalCatalog.hostCapture, source: "host_integration", machineVerified: true },
}, {
  candidateBuildId: buildId,
  expectedMcpVersion,
  soak,
}).hostRegistrationVerified, false,
"a receipt claim cannot upgrade operator evidence to a host integration");

function runFinal(extraEnv = {}) {
  return spawnSync(process.execPath, ["scripts/beta-gate-final.mjs"], {
    cwd: checkout,
    encoding: "utf8",
    env: {
      ...process.env,
      KONTROL_BETA_CODE_RECEIPT: codeReceiptPath,
      KONTROL_BETA_SOAK_REPORT: soakReportPath,
      KONTROL_BETA_DEPLOYMENT_UPTIME_RECEIPT: deploymentUptimeReceiptPath,
      KONTROL_BETA_EXTERNAL_CATALOG_RECEIPT: externalCatalogReceiptPath,
      KONTROL_BETA_OPERATIONAL_RECEIPT: operationalReceiptPath,
      KONTROL_BETA_RECEIPT: receiptPath,
      ...extraEnv,
    },
  });
}

try {
  writeFileSync(codeReceiptPath, JSON.stringify(code));
  writeFileSync(soakReportPath, JSON.stringify(soak));
  writeFileSync(deploymentUptimeReceiptPath, JSON.stringify(deploymentUptime));
  writeFileSync(externalCatalogReceiptPath, JSON.stringify(externalCatalog));
  writeFileSync(operationalReceiptPath, JSON.stringify(operationalReceipt));
  const passed = runFinal();
  assert.notEqual(passed.status, 0,
    `the final gate must stay unqualified without genuine host registry evidence\n${passed.stdout}\n${passed.stderr}`);
  const qualifiedReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(qualifiedReceipt.qualified, false);
  assert.equal(qualifiedReceipt.stage, "combined");
  assert.equal(qualifiedReceipt.checks.externalCatalogFresh, false);
  assert.equal(qualifiedReceipt.externalCatalog.serverCatalogVerified, true);
  assert.equal(qualifiedReceipt.externalCatalog.hostRegistrationVerified, false);
  assert.equal(qualifiedReceipt.externalCatalog.hostRegistrationReason, "host_registration_unverified");
  assert.equal(qualifiedReceipt.externalCatalog.externalTransportVerified, true);
  assert.equal(qualifiedReceipt.externalCatalog.workspaceApp.valid, true);
  assert.deepEqual(qualifiedReceipt.externalCatalog.evidence.serverToolDescriptors,
    externalCatalog.serverToolDescriptors,
    "the final receipt preserves the exact full server descriptors used for hashing");
  assert.deepEqual(qualifiedReceipt.externalCatalog.evidence.hostToolDescriptors,
    externalCatalog.hostToolDescriptors,
    "the final receipt preserves every complete operator-reported host descriptor");
  assert.deepEqual(qualifiedReceipt.externalCatalog.evidence.externalHostObservation,
    externalCatalog.externalHostObservation,
    "the final receipt preserves the content-addressed operator host observation and provenance");

  // ── Artifact byte verification is part of the combined predicate ──
  assert.equal(qualifiedReceipt.checks.artifactBytesVerified, true,
    "the exact candidate bytes verify against the candidate metadata hash");
  assert.equal(qualifiedReceipt.qualificationTiers.artifactQualified.status, "qualified");
  const runWithCandidate = (candidate) => {
    writeFileSync(codeReceiptPath, JSON.stringify({ ...code, candidate }));
    const result = runFinal();
    return { result, receipt: JSON.parse(readFileSync(receiptPath, "utf8")) };
  };
  const artifactMetadata = { buildId, version: "1.0.4", contentSha256, releaseFormatVersion: 5, gitSha: sha, gitDirty: 0 };
  // Missing artifact: the named path does not exist.
  const missing = runWithCandidate({ ...code.candidate, artifactPath: join(fixture, "immutable", "releases", "missing-build") });
  assert.notEqual(missing.result.status, 0, "a missing candidate artifact must not qualify");
  assert.equal(missing.receipt.checks.artifactBytesVerified, false, "a missing candidate artifact must not verify");
  // Modified artifact: a byte changed under intact metadata.
  const modifiedDir = join(fixture, "immutable", "releases", "modified-build");
  mkdirSync(modifiedDir, { recursive: true });
  writeFileSync(join(modifiedDir, "cli.js"), "console.log('kontrol candidate tampered');\n");
  writeFileSync(join(modifiedDir, "build-meta.json"), JSON.stringify(artifactMetadata));
  const modified = runWithCandidate({ ...code.candidate, artifactPath: modifiedDir });
  assert.notEqual(modified.result.status, 0, "a modified candidate artifact must not qualify");
  assert.equal(modified.receipt.checks.artifactBytesVerified, false, "a modified candidate artifact must not verify");
  // Mismatched artifact identity: the verified build id is not the candidate.
  const mismatchedDir = join(fixture, "immutable", "releases", "mismatched-build");
  mkdirSync(mismatchedDir, { recursive: true });
  writeFileSync(join(mismatchedDir, "cli.js"), "console.log('kontrol candidate');\n");
  writeFileSync(join(mismatchedDir, "build-meta.json"), JSON.stringify({ ...artifactMetadata, buildId: "other-build" }));
  const mismatched = runWithCandidate({ ...code.candidate, artifactPath: mismatchedDir });
  assert.notEqual(mismatched.result.status, 0, "an artifact whose identity differs from the candidate must not qualify");
  assert.equal(mismatched.receipt.checks.artifactBytesVerified, false,
    "an artifact whose verified identity differs from the candidate must not verify");
  writeFileSync(codeReceiptPath, JSON.stringify(code));

  writeFileSync(codeReceiptPath, JSON.stringify({
    ...code,
    faultMatrix: { ...code.faultMatrix, cases: [] },
  }));
  const missingMissionLoop = runFinal();
  assert.notEqual(missingMissionLoop.status, 0, "the code receipt must include the supervised mission loop fault case");
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).checks.supervisedMissionLoopQualified, false);
  writeFileSync(codeReceiptPath, JSON.stringify(code));

  writeFileSync(soakReportPath, JSON.stringify({ ...soak, expectedBuildId: "different-build" }));
  const rejected = runFinal();
  assert.notEqual(rejected.status, 0, "a soak for a different build must not qualify");
  const rejectedReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(rejectedReceipt.qualified, false);
  assert.equal(rejectedReceipt.checks.soakIdentity, false);

  // K-REV-029: a diagnostic-only soak (admitted without the exact-build
  // mission prerequisite) is permanently ineligible for release promotion,
  // even with every assertion green and a matching build.
  writeFileSync(soakReportPath, JSON.stringify({
    ...soak,
    soakAdmission: { admitted: true, mode: "diagnostic", releaseIneligible: true, reason: "diagnostic-only" },
  }));
  const diagnosticSoak = runFinal();
  assert.notEqual(diagnosticSoak.status, 0, "a diagnostic-only soak must never qualify a release");
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).checks.soakIdentity, false,
    "diagnostic soak must fail the soak-evidence check");
  writeFileSync(soakReportPath, JSON.stringify(soak));

  // K-REV-029: a soak receipt with NO admission decision is rejected.
  writeFileSync(soakReportPath, JSON.stringify({ ...soak, soakAdmission: undefined }));
  const noAdmission = runFinal();
  assert.notEqual(noAdmission.status, 0, "a soak without a valid admission decision must not qualify");
  writeFileSync(soakReportPath, JSON.stringify(soak));

  writeFileSync(externalCatalogReceiptPath, JSON.stringify({
    ...externalCatalog,
    hostCatalogVersion: "1.0.3+stale",
  }));
  const staleHostCatalog = runFinal();
  assert.notEqual(staleHostCatalog.status, 0, "a stale external host catalog must not qualify the deployment");
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).checks.externalCatalogFresh, false);

  writeFileSync(externalCatalogReceiptPath, JSON.stringify({
    ...externalCatalog,
    hostCatalogCapturedAt: "2026-08-26T23:59:00.000Z",
  }));
  const preDeploymentCatalog = runFinal();
  assert.notEqual(preDeploymentCatalog.status, 0, "a host catalog captured before the candidate soak must not qualify");
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).checks.externalCatalogFresh, false);

  writeFileSync(externalCatalogReceiptPath, JSON.stringify(externalCatalog));

  writeFileSync(soakReportPath, JSON.stringify({
    ...soak,
    requestedHours: 2,
    finishedAt: "2026-08-27T02:00:00.000Z",
  }));
  const shorterBehaviorRun = runFinal();
  assert.notEqual(shorterBehaviorRun.status, 0, "operator-reported external host evidence must still block qualification");
  const shorterBehaviorReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(shorterBehaviorReceipt.policy.minimumDeploymentUptimeHours, 12);
  assert.equal(shorterBehaviorReceipt.checks.soakWindowValid, true,
    "the functional continuity workload is no longer responsible for waiting 12 wall-clock hours");
  assert.equal(shorterBehaviorReceipt.checks.deploymentUptimeQualified, true,
    "the separate CI receipt carries the 12-hour deployment uptime requirement");

  writeFileSync(deploymentUptimeReceiptPath, JSON.stringify({
    ...deploymentUptime,
    uptimeMs: 12 * 60 * 60 * 1000 - 1,
  }));
  const tooShortDeployment = runFinal();
  assert.notEqual(tooShortDeployment.status, 0, "the final gate must reject a deployment below 12 hours");
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).checks.deploymentUptimeQualified, false);
  writeFileSync(deploymentUptimeReceiptPath, JSON.stringify(deploymentUptime));

  // K-REV-030: the gate enforces subject and generation equality between the
  // soak and the uptime receipt — two deployments of one build can never pool
  // evidence into a single uninterrupted qualification.
  const uptimeSubjectCase = (receiptPatch, soakPatch, label) => {
    writeFileSync(deploymentUptimeReceiptPath, JSON.stringify({ ...deploymentUptime, ...receiptPatch }));
    writeFileSync(soakReportPath, JSON.stringify({ ...soak, ...soakPatch }));
    const run = runFinal();
    assert.notEqual(run.status, 0, label);
    assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).checks.deploymentUptimeQualified, false, label);
  };
  uptimeSubjectCase(
    { subject: { serviceName: "kontrol-other.service", stateDirectory: "/home/bamn/.local/share/kontrol" } },
    {},
    "an uptime receipt naming a different service must not qualify",
  );
  uptimeSubjectCase(
    { subject: { serviceName: "kontrol-core.service", stateDirectory: "/home/other/state" } },
    {},
    "an uptime receipt from a different state directory must not qualify",
  );
  uptimeSubjectCase(
    { deployment: { ...deploymentUptime.deployment, generationId: "another-generation" } },
    {},
    "an uptime receipt from a different runtime generation must not qualify",
  );
  uptimeSubjectCase(
    { deployment: { ...deploymentUptime.deployment, instanceId: "another-instance" } },
    {},
    "an uptime receipt from a different deployment instance must not qualify",
  );
  uptimeSubjectCase(
    {},
    { deploymentSubject: { serviceName: "kontrol-core.service", stateDirectory: undefined } },
    "a soak without a declared state directory must not silently match any uptime subject",
  );
  writeFileSync(deploymentUptimeReceiptPath, JSON.stringify(deploymentUptime));
  writeFileSync(soakReportPath, JSON.stringify(soak));

  writeFileSync(soakReportPath, JSON.stringify({
    ...soak,
    assertions: { noUnexpectedCoreRestarts: true },
  }));
  const incomplete = runFinal();
  assert.notEqual(incomplete.status, 0, "an incomplete soak assertion set must not qualify");
  const incompleteReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(incompleteReceipt.checks.soakAssertionsPass, false);
  assert.ok(incompleteReceipt.soak.missingAssertions.includes("databaseIntegrityHealthy"));

  // ── Deployment-track identity: cross-track history vs same-track drift ──
  const runWithSoakSnapshots = (started, finished) => {
    writeFileSync(soakReportPath, JSON.stringify({ ...soak, snapshots: { started, finished } }));
    const result = runFinal();
    return { result, receipt: JSON.parse(readFileSync(receiptPath, "utf8")) };
  };
  const snapshot = (authority) => ({
    buildId, gitSha: sha, gitDirty: 0,
    generationId: "generation-fixture",
    instanceId: "instance-fixture",
    supervisor: zeroSupervisorCounters,
    diagnosticsContract: true,
    schema: 163,
    schemaExpected: 163,
    databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
    sessions: healthySessions,
    processSessions: { running: 0, total: 0 },
    maintenance: { backlog: false },
    generation: { activeBuildId: buildId },
    generationAuthority: authority,
  });
  // A generation record from another deployment track is historical: it is
  // reported, not compared as live authority.
  const crossTrack = runWithSoakSnapshots(
    snapshot(generationAuthority(buildId, false, "other-track-build")),
    snapshot(generationAuthority(buildId, false, "other-track-build")),
  );
  assert.equal(crossTrack.receipt.checks.soakIdentity, true,
    "a cross-track generation record is historical and must not fail the soak identity");
  // A same-track record that names another build is genuine drift: reject it.
  const sameTrackDrift = runWithSoakSnapshots(
    snapshot(generationAuthority(buildId, true, "drifted-build")),
    snapshot(generationAuthority(buildId, true, "drifted-build")),
  );
  assert.notEqual(sameTrackDrift.result.status, 0, "a same-track generation record naming another build must not qualify");
  assert.equal(sameTrackDrift.receipt.checks.soakIdentity, false,
    "a same-track generation record naming another build must fail the soak identity");
  // The live active generation itself must be the candidate.
  const authorityDrift = runWithSoakSnapshots(
    snapshot(generationAuthority("different-build", true, "different-build")),
    snapshot(generationAuthority("different-build", true, "different-build")),
  );
  assert.notEqual(authorityDrift.result.status, 0, "an active generation that is not the candidate must not qualify");
  assert.equal(authorityDrift.receipt.checks.soakIdentity, false,
    "an active generation that is not the candidate must fail the soak identity");
  writeFileSync(soakReportPath, JSON.stringify(soak));

  // ── K-REV-038: operational receipt enforcement in final gate ──
  assert.equal(qualifiedReceipt.checks.operationalReceiptsQualified, true,
    "valid operational receipt must satisfy operationalReceiptsQualified");
  assert.equal(qualifiedReceipt.operationalReceipts.contentSha256, operationalReceipt.contentSha256);

  const opNegativeCase = (label, opOverride, extraEnv = {}) => {
    if (opOverride === null) {
      rmSync(operationalReceiptPath, { force: true });
    } else {
      writeFileSync(operationalReceiptPath, JSON.stringify(opOverride));
    }
    const res = runFinal(extraEnv);
    assert.notEqual(res.status, 0, `${label}: must not qualify`);
    const rec = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(rec.checks.operationalReceiptsQualified, false, `${label}: operationalReceiptsQualified must be false`);
    assert.equal(rec.qualificationTiers.deploymentQualified.status, "degraded", `${label}: deployment tier must not be qualified`);
  };
  opNegativeCase("missing operational receipt", null);
  opNegativeCase("wrong-build operational receipt", makeOperationalReceipt({ buildId: "other-build" }));
  opNegativeCase("stale operational receipt item", makeOperationalReceipt({
    results: [
      { kind: "reviewed_task_real_agent", status: "STALE", availableToExecute: true, receiptId: "op-rec-1", expectedSubjectFingerprint: "subj-fp-1" },
      { kind: "worker_cancellation", status: "PASS", availableToExecute: true, receiptId: "op-rec-2", expectedSubjectFingerprint: "subj-fp-2" },
    ],
    items: [
      { kind: "reviewed_task_real_agent", required: true, state: "stale", availableToExecute: true, receiptId: "op-rec-1", expectedSubjectFingerprint: "subj-fp-1" },
      { kind: "worker_cancellation", required: true, state: "qualified", availableToExecute: true, receiptId: "op-rec-2", expectedSubjectFingerprint: "subj-fp-2" },
    ],
  }));
  opNegativeCase("wrong-subject operational receipt", operationalReceipt, {
    KONTROL_EXPECTED_SUBJECT_REVIEWED_TASK_REAL_AGENT: "different-subject-fp",
  });
  opNegativeCase("incomplete operational receipt (missing worker_cancellation)", makeOperationalReceipt({
    requiredKinds: ["reviewed_task_real_agent"],
    results: [
      { kind: "reviewed_task_real_agent", status: "PASS", availableToExecute: true, receiptId: "op-rec-1", expectedSubjectFingerprint: "subj-fp-1" },
    ],
    items: [
      { kind: "reviewed_task_real_agent", required: true, state: "qualified", availableToExecute: true, receiptId: "op-rec-1", expectedSubjectFingerprint: "subj-fp-1" },
    ],
  }));
  opNegativeCase("expired operational receipt", makeOperationalReceipt({
    createdAt: new Date(Date.now() - 48 * 60 * 60_000).toISOString(),
    expiresAt: new Date(Date.now() - 10 * 60_000).toISOString(),
  }));
  opNegativeCase("substituted/tampered operational receipt digest", {
    ...operationalReceipt,
    contentSha256: "0".repeat(64),
  });
  opNegativeCase("diagnostic-subset operational receipt", makeOperationalReceipt({ diagnosticSubset: true }));
  writeFileSync(operationalReceiptPath, JSON.stringify(operationalReceipt));

  console.log("beta-gate-final.test.mjs: host registration provenance and operational receipt contract verified");
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
