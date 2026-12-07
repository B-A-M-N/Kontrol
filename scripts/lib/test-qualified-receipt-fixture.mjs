// Test fixture builder for complete, cryptographically content-addressed v3
// combined qualification receipts used by release-bundle.test.mjs and
// release-publish.test.mjs. Every underlying evidence payload satisfies its
// real validator (no bypassed or mocked checks).
import { createHash } from "node:crypto";
import { MINIMUM_DEPLOYMENT_UPTIME_MS, REQUIRED_BETA_SOAK_ASSERTIONS } from "../beta-soak-contract.mjs";
import {
  OPERATIONAL_RECEIPT_KIND,
  OPERATIONAL_RECEIPT_SCHEMA_VERSION,
  computeOperationalReportDigest,
} from "./operational-receipt-contract.mjs";
import { assembleCombinedQualificationReceipt } from "./release-evidence-contract.mjs";

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function contentAddressed(record) {
  const copy = { ...record };
  delete copy.contentSha256;
  return { ...copy, contentSha256: createHash("sha256").update(canonicalJson(copy)).digest("hex") };
}

export function buildQualifiedV3ReceiptFixture({
  buildId,
  gitSha,
  contentSha256,
  artifactPath,
  version = "1.0.4",
  workspaceAppBuildId = undefined,
  metadata = undefined,
  nowMs = Date.now(),
}) {
  const effectiveMeta = {
    version,
    ...(metadata ?? {}),
    buildId,
    gitSha,
    contentSha256,
    gitDirty: 0,
    ...(workspaceAppBuildId ? { workspaceAppBuildId } : {}),
  };
  const expectedMcpVersion = `${effectiveMeta.version}+${contentSha256}`;
  const soakFinishedMs = nowMs - 20 * 60_000;
  const soakStartedMs = soakFinishedMs - MINIMUM_DEPLOYMENT_UPTIME_MS - 10 * 60_000;
  const uptimeCheckedMs = nowMs - 5 * 60_000;
  const uptimeStartedMs = uptimeCheckedMs - MINIMUM_DEPLOYMENT_UPTIME_MS - 30 * 60_000;

  const supervisor = { coreRestarts: 0, totalRestartCount: 0, tunnelRestarts: 0, adapterRestarts: 0, totalRestartFailures: 0 };
  const sessions = { current: 1, logicalContinuity: 1, activePolicyWaiters: 0, pendingApprovalRows: 0, orphanedPendingApprovals: 0 };
  const genAuth = { activeBuildId: buildId, generationId: "gen-fixture-1", artifactPath, source: "runtime-lock", generationRecordSameTrack: true, generationRecordActiveBuildId: buildId };
  const snap = {
    buildId, gitSha, gitDirty: 0, generationId: "gen-fixture-1", instanceId: "srv-fixture-1",
    supervisor, diagnosticsContract: true, schema: 163, schemaExpected: 163,
    databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
    sessions, processSessions: { running: 0, total: 0 }, maintenance: { backlog: false },
    generationAuthority: genAuth,
  };
  const targetOrigin = "https://kontrol.example.trycloudflare.com";

  const soak = {
    status: "passed",
    requestedHours: 12,
    startedAt: new Date(soakStartedMs).toISOString(),
    finishedAt: new Date(soakFinishedMs).toISOString(),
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
    snapshots: { started: snap, finished: snap },
    observedGenerationIds: ["gen-fixture-1"],
    observedInstanceIds: ["srv-fixture-1"],
    observationSamples: 2,
    assertions: Object.fromEntries(REQUIRED_BETA_SOAK_ASSERTIONS.map((k) => [k, true])),
    targetUrl: targetOrigin,
  };

  const deploymentUptime = {
    kind: "kontrol-deployment-uptime-qualification",
    schemaVersion: 2,
    status: "qualified",
    qualified: true,
    policy: { minimumUptimeMs: MINIMUM_DEPLOYMENT_UPTIME_MS },
    startedAt: new Date(uptimeStartedMs).toISOString(),
    checkedAt: new Date(uptimeCheckedMs).toISOString(),
    uptimeMs: uptimeCheckedMs - uptimeStartedMs,
    subject: { profileId: "production", environment: "production", serviceName: "kontrol-core.service", stateDirectory: "/home/op/.local/share/kontrol" },
    deployment: { buildId, contentSha256, sourceSha: gitSha, generationId: "gen-fixture-1", instanceId: "srv-fixture-1" },
    checks: { serviceActive: true, runtimeIdentityMatchesLock: true, installedReleaseMatchesRuntime: true, serverProcessLive: true, launcherProcessLive: true, coreReady: true, operationalReady: true },
    workflow: { repository: "B-A-M-N/Kontrol", runId: "12345", runAttempt: "1" },
  };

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

  const captureId = "capture-fixture-1";
  const sessionIdSha256 = "d".repeat(64);
  const probeSessionIdSha256 = "f".repeat(64);
  const operatorObservationRecordId = "operator-observation-fixture-1";
  const hostCapturedAt = new Date(soakFinishedMs - 60_000).toISOString();
  const hostAckAt = new Date(soakFinishedMs - 120_000).toISOString();
  const hostSseStart = new Date(soakFinishedMs - 55_000).toISOString();
  const hostSseEnd = new Date(soakFinishedMs - 10_000).toISOString();
  const probeStart = new Date(soakFinishedMs + 60_000).toISOString();
  const probeEnd = new Date(soakFinishedMs + 120_000).toISOString();
  const probeSseEnd = new Date(soakFinishedMs + 105_000).toISOString();
  const expAt = new Date(nowMs + 30 * 24 * 60 * 60_000).toISOString();

  const externalSseEvidence = contentAddressed({
    recordId: "sse-evidence-fixture-1",
    recordType: "external_sse",
    captureId,
    serverBuildId: buildId,
    serverVersion: expectedMcpVersion,
    sessionIdSha256,
    operationId: "operation-fixture-1",
    observedAt: hostSseEnd,
    expiresAt: expAt,
    httpMethod: "POST",
    rpcMethod: "tools/call",
    toolName: "await_workspace_events",
    startedAt: hostSseStart,
    finishedAt: hostSseEnd,
    durationMs: 45_000,
    httpStatus: 200,
    responseBytes: 512,
    heartbeatBytes: 60,
    responseCloseClassification: "response_finished",
    handlerStillRunning: false,
  });
  const catalogAcknowledgementEvidence = contentAddressed({
    recordId: "catalog-evidence-fixture-1",
    recordType: "catalog_acknowledgement",
    captureId,
    serverBuildId: buildId,
    serverVersion: expectedMcpVersion,
    sessionIdSha256,
    observedAt: hostAckAt,
    expiresAt: expAt,
    status: "accepted",
    serverCatalogSha256: catalogSha256,
    hostCatalogSha256: catalogSha256,
    toolCount: serverToolDescriptors.length,
  });
  const hostQualificationAssociation = contentAddressed({
    recordId: "host-association-ack-fixture-1",
    serverBuildId: buildId,
    captureId,
    sessionIdSha256,
    acknowledgementRecordId: catalogAcknowledgementEvidence.recordId,
    observationRecordId: operatorObservationRecordId,
    externalSseRecordId: externalSseEvidence.recordId,
    createdAt: hostSseEnd,
    expiresAt: expAt,
  });
  const probeAcknowledgementEvidence = contentAddressed({
    recordId: "probe-client-ack-fixture-1",
    recordType: "catalog_acknowledgement",
    captureId,
    serverBuildId: buildId,
    serverVersion: expectedMcpVersion,
    sessionIdSha256: probeSessionIdSha256,
    observedAt: probeStart,
    expiresAt: expAt,
    status: "accepted",
    serverCatalogSha256: catalogSha256,
    hostCatalogSha256: catalogSha256,
    toolCount: serverToolDescriptors.length,
  });
  const probeSseEvidence = contentAddressed({
    recordId: "probe-sse-fixture-1",
    recordType: "external_sse",
    captureId,
    serverBuildId: buildId,
    serverVersion: expectedMcpVersion,
    sessionIdSha256: probeSessionIdSha256,
    operationId: "probe-operation-fixture-1",
    observedAt: probeSseEnd,
    expiresAt: expAt,
    httpMethod: "POST",
    rpcMethod: "tools/call",
    toolName: "await_workspace_events",
    startedAt: probeStart,
    finishedAt: probeSseEnd,
    durationMs: 45_000,
    httpStatus: 200,
    responseBytes: 512,
    heartbeatBytes: 60,
    responseCloseClassification: "response_finished",
    handlerStillRunning: false,
  });
  const probeQualificationAssociation = contentAddressed({
    recordId: "probe-association-fixture-1",
    serverBuildId: buildId,
    captureId,
    sessionIdSha256: probeSessionIdSha256,
    acknowledgementRecordId: probeAcknowledgementEvidence.recordId,
    externalSseRecordId: probeSseEvidence.recordId,
    createdAt: probeSseEnd,
    expiresAt: expAt,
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
  const serverCatalogEvidence = contentAddressed({
    source: "fresh_http_tools_list",
    serverVersion: expectedMcpVersion,
    tools: serverToolDescriptors,
    catalogSha256,
  });
  const externalHostObservation = contentAddressed({
    contractVersion: 1,
    captureId,
    capturedAt: hostCapturedAt,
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
  const externalCatalogObservationRecord = contentAddressed({
    ...externalHostObservation,
    recordId: operatorObservationRecordId,
    serverBuildId: buildId,
    expiresAt: expAt,
  });

  const externalCatalog = {
    kind: "kontrol-external-catalog-probe",
    status: "passed",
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
      resources: [
        { uri: workspaceAppUri, mimeType: "text/html;profile=mcp-app", htmlBytes: 1234, listed: true, read: true },
        { uri: workspaceAppCompatibilityUri, mimeType: "text/html+skybridge", htmlBytes: 1234, listed: true, read: true },
      ],
    },
    catalogParity: true,
    inputSchemaParity: true,
    freshHostExchange: true,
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
      acceptedAt: hostAckAt,
    },
    externalHostStreaming: {
      source: "authenticated_server_diagnostics",
      machineVerified: true,
      evidenceId: externalSseEvidence.recordId,
      evidenceContentSha256: externalSseEvidence.contentSha256,
      evidenceRecord: externalSseEvidence,
      serverBuildId: buildId,
      serverVersion: expectedMcpVersion,
      operationId: externalSseEvidence.operationId,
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
      url: targetOrigin,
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
      recordId: hostQualificationAssociation.recordId,
      contentSha256: hostQualificationAssociation.contentSha256,
      serverBuildId: buildId,
      captureId,
      sessionIdSha256,
      catalogAcknowledgementRecordId: catalogAcknowledgementEvidence.recordId,
      observationRecordId: operatorObservationRecordId,
      externalSseRecordId: externalSseEvidence.recordId,
      evidenceRecord: hostQualificationAssociation,
    },
    externalCatalogObservationRecord,
    liveServerProbe: {
      source: "fresh_http_initialize_and_tools_list",
      machineVerified: true,
      startedAt: probeStart,
      finishedAt: probeEnd,
      url: targetOrigin,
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
    hostCatalogCapturedAt: hostCapturedAt,
    startedAt: probeStart,
    finishedAt: probeEnd,
    url: targetOrigin,
    cycles: 1,
  };

  const opPayload = {
    kind: OPERATIONAL_RECEIPT_KIND,
    schemaVersion: OPERATIONAL_RECEIPT_SCHEMA_VERSION,
    createdAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 23 * 60 * 60_000).toISOString(),
    buildId,
    ...(effectiveMeta.workspaceAppBuildId ? { workspaceAppBuildId: effectiveMeta.workspaceAppBuildId } : {}),
    toolSurfaceVersion: effectiveMeta.toolSurfaceVersion ?? "2026-12-07",
    deploymentProfile: "workspace_only",
    requiredCapabilities: [],
    requiredKinds: ["reviewed_task_real_agent", "worker_cancellation"],
    diagnosticSubset: false,
    qualified: true,
    results: [
      { kind: "reviewed_task_real_agent", status: "PASS", availableToExecute: true, receiptId: "op-1", expectedSubjectFingerprint: "fp-1" },
      { kind: "worker_cancellation", status: "PASS", availableToExecute: true, receiptId: "op-2", expectedSubjectFingerprint: "fp-2" },
    ],
    items: [
      { kind: "reviewed_task_real_agent", required: true, state: "qualified", availableToExecute: true, receiptId: "op-1", expectedSubjectFingerprint: "fp-1" },
      { kind: "worker_cancellation", required: true, state: "qualified", availableToExecute: true, receiptId: "op-2", expectedSubjectFingerprint: "fp-2" },
    ],
  };
  const operationalReport = { ...opPayload, contentSha256: computeOperationalReportDigest(opPayload) };
  const faultMatrix = { qualified: true, buildId, cases: [{ id: "supervised-mission-loop", passed: true }] };

  return assembleCombinedQualificationReceipt({
    inputs: {
      codeReceiptPath: "beta-code-qualification.json",
      soakReportPath: "beta-soak.json",
      deploymentUptimeReceiptPath: "deployment-uptime-qualification.json",
      externalCatalogReceiptPath: "beta-external-catalog.json",
      operationalReceiptPath: "beta-operational-receipts.json",
    },
    codeReceiptPresent: true,
    codeQualified: true,
    candidate: { buildId, artifactPath, metadata: effectiveMeta },
    source: {
      codeStarted: { gitSha, dirtyPaths: [] },
      codeFinished: { gitSha, dirtyPaths: [] },
      final: { gitSha, dirtyPaths: [] },
    },
    faultMatrix,
    soak,
    deploymentUptime,
    externalCatalog,
    operationalReport,
    artifactContentVerified: true,
    expectedToolSurfaceVersion: effectiveMeta.toolSurfaceVersion ?? "2026-12-07",
    nowMs,
  });
}
