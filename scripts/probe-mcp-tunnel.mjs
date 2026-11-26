#!/usr/bin/env node
// Black-box MCP transport regression for a local origin or a running
// Secure MCP Tunnel endpoint. It deliberately opens a fresh MCP transport,
// starts a GET SSE stream, runs a concurrent tool call, disconnects only the
// SSE response, and then proves the same session remains usable.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assertInputSchemaCompatibility, extractCatalog, extractRegisteredCatalog, extractServerInfoVersion, extractWorkspaceAppResourceUris, fingerprintToolCatalog, matchJsonRpcResponse, parseSseEventChunks, TOOL_CATALOG_ACK_CAPABILITY, TOOL_CATALOG_ACK_METHOD } from "./lib/mcp-probe-protocol.mjs";
import { matchCatalogAcknowledgementEvidence, matchExternalSseEvidence } from "./lib/mcp-qualification-evidence.mjs";
import { classifyProbeFailure, writeFailedProbeReceipt } from "./lib/probe-failure-receipt.mjs";
import { REQUIRED_REVIEW_THREAD_TOOLS } from "./lib/review-thread-tool-manifest.mjs";

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}
function has(name) { return args.includes(name); }
function canonicalQualificationJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalQualificationJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalQualificationJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function contentAddress(value) {
  return createHash("sha256").update(canonicalQualificationJson(value)).digest("hex");
}
const dualSession = has("--dual");
const REQUIRED_INSPECTION_TOOLS = ["read", "grep", "glob", "ls", "git_status", "git_log", "git_diff", "git_show"];

const target = option("--url", "http://127.0.0.1:7676");
const resultFilePath = option("--result-file", undefined);
const failureResultFilePath = option("--failure-result-file", resultFilePath ? `${resolve(resultFilePath)}.failed.json` : undefined);
let qualificationFailureContext = {};
let failureReceiptWritten = false;
if (failureResultFilePath) {
  const handleQualificationFailure = (error) => {
    if (failureReceiptWritten) return;
    failureReceiptWritten = true;
    const reason = classifyProbeFailure(error);
    try { writeFailedProbeReceipt(failureResultFilePath, error, qualificationFailureContext); } catch { /* preserve the original failure */ }
    process.stderr.write(`qualification probe failed: ${reason}\n`);
    process.exit(1);
  };
  process.on("uncaughtException", handleQualificationFailure);
  process.on("unhandledRejection", handleQualificationFailure);
}
const targetOrigin = new URL(target);
const transportMode = option("--transport", targetOrigin.protocol === "https:" ? "public_https" : "local_http");
const qualificationTunnelId = option("--tunnel-id", undefined);
const workspacePath = resolve(option("--workspace", process.cwd()));
const cycles = Math.max(1, Number(option("--cycles", dualSession ? "25" : "3")));
const buildMetaPath = option("--build-meta", undefined);
const expectedMcpVersion = option("--expected-mcp-version", undefined);
const expectedBuildId = option("--expected-build-id", undefined);
const hostCatalogPath = option("--host-catalog-file", undefined);
const diagnosticsSecret = option("--diagnostics-secret", process.env.KONTROL_DIAGNOSTICS_SECRET);
const toolName = option("--tool-name", "bash");
const toolCommand = option("--tool-command", "sleep 0.25; printf tunnel-regression-ok");
const readPath = option("--read-path", "AGENTS.md");
const authorizationFile = option("--authorization-file", undefined);
const authorization = authorizationFile
  ? readFileSync(resolve(authorizationFile), "utf8").trim()
  : process.env.KONTROL_MCP_CANARY_AUTHORIZATION;
const tunnelReviewerFile = option("--tunnel-reviewer-file", undefined);
const tunnelReviewer = tunnelReviewerFile
  ? readFileSync(resolve(tunnelReviewerFile), "utf8").trim()
  : process.env.KONTROL_MCP_TUNNEL_REVIEWER;
const watcherTimeoutMs = Number(option("--watcher-timeout-ms", dualSession ? "18000" : "1000"));
const heartbeatIntervalMs = Number(option("--heartbeat-interval-ms", process.env.KONTROL_MCP_SSE_HEARTBEAT_MS ?? "15000"));
const heartbeatCount = Number(option("--heartbeat-count", dualSession ? "2" : "1"));
const heartbeatTimeoutMs = Number(option("--heartbeat-timeout-ms", String(heartbeatIntervalMs * heartbeatCount + 5_000)));
const postHeartbeatMs = Number(option("--post-heartbeat-ms", resultFilePath ? "45000" : "0"));
const minimumDrainEvents = Number(option("--minimum-drain-events", "0"));
const resourceLoadReads = Number(option("--resource-load-reads", dualSession ? "2" : "0"));
const requestTimeoutMs = Math.max(10_000, watcherTimeoutMs + 5_000, heartbeatTimeoutMs + 5_000, postHeartbeatMs + 10_000);
const probeStartedAt = new Date().toISOString();
const url = `${target.replace(/\/$/, "")}/mcp`;
const diagnosticsUrl = `${target.replace(/\/$/, "")}/diagnostics`;

if (!Number.isInteger(cycles) || cycles < 1) throw new Error("--cycles must be a positive integer");
if (!Number.isInteger(watcherTimeoutMs) || watcherTimeoutMs < 1_000 || watcherTimeoutMs > 120_000) {
  throw new Error("--watcher-timeout-ms must be an integer between 1000 and 120000");
}
if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1 || heartbeatIntervalMs > 120_000) {
  throw new Error("--heartbeat-interval-ms must be an integer between 1 and 120000");
}
if (!Number.isInteger(heartbeatCount) || heartbeatCount < 1 || heartbeatCount > 10) {
  throw new Error("--heartbeat-count must be an integer between 1 and 10");
}
if (!Number.isInteger(heartbeatTimeoutMs) || heartbeatTimeoutMs < heartbeatIntervalMs * heartbeatCount) {
  throw new Error("--heartbeat-timeout-ms must cover all requested heartbeat intervals");
}
if (!Number.isInteger(postHeartbeatMs) || postHeartbeatMs < 0 || postHeartbeatMs > 120_000) {
  throw new Error("--post-heartbeat-ms must be an integer between 0 and 120000");
}
if (!Number.isInteger(minimumDrainEvents) || minimumDrainEvents < 0) {
  throw new Error("--minimum-drain-events must be a non-negative integer");
}
if (!Number.isInteger(resourceLoadReads) || resourceLoadReads < 0 || resourceLoadReads > 16) {
  throw new Error("--resource-load-reads must be an integer between 0 and 16");
}
if (minimumDrainEvents > 0) assert.ok(diagnosticsSecret, "--minimum-drain-events requires --diagnostics-secret");
if (resultFilePath) {
  assert.ok(dualSession, "external qualification receipts require --dual streaming coverage");
  assert.ok(heartbeatCount >= 2, "external qualification receipts require repeated heartbeat bytes");
  assert.ok(resourceLoadReads >= 2, "external qualification receipts require concurrent resource-load reads");
  assert.ok(minimumDrainEvents >= 2, "external qualification receipts require at least two observed SSE drain recoveries");
  assert.ok(postHeartbeatMs >= 45_000, "external qualification receipts require a 45-second POST SSE heartbeat probe");
  assert.ok(["public_https", "secure_mcp_tunnel"].includes(transportMode),
    "external qualification requires --transport public_https or secure_mcp_tunnel");
  if (transportMode === "public_https") {
    assert.equal(targetOrigin.protocol, "https:", "public_https qualification requires the deployed HTTPS MCP endpoint");
    assert.ok(!["localhost", "127.0.0.1", "::1"].includes(targetOrigin.hostname),
      "public_https qualification cannot target a localhost harness");
  } else {
    assert.equal(targetOrigin.protocol, "http:", "Secure MCP Tunnel's local MCP target must use HTTP");
    assert.ok(["localhost", "127.0.0.1", "::1"].includes(targetOrigin.hostname),
      "secure_mcp_tunnel qualification requires the local loopback MCP target");
    assert.ok(typeof qualificationTunnelId === "string" && qualificationTunnelId.startsWith("tunnel_"),
      "secure_mcp_tunnel qualification requires --tunnel-id tunnel_...");
  }
}
let expectedVersion = expectedMcpVersion;
if (!expectedVersion && buildMetaPath) {
  const meta = JSON.parse(readFileSync(resolve(buildMetaPath), "utf8"));
  if (typeof meta.version === "string" && typeof meta.contentSha256 === "string") {
    expectedVersion = `${meta.version}+${meta.contentSha256}`;
  }
}

const hostCatalogDocument = hostCatalogPath
  ? JSON.parse(readFileSync(resolve(hostCatalogPath), "utf8"))
  : undefined;
const hostCaptureEnvelope = hostCatalogDocument?.payload ?? hostCatalogDocument;
const hostCatalog = hostCaptureEnvelope ? extractRegisteredCatalog(hostCaptureEnvelope) : undefined;
const hostCatalogVersion = hostCatalogDocument ? extractServerInfoVersion(hostCatalogDocument) : undefined;
const hostInitializeResult = hostCaptureEnvelope?.initializeResult ?? hostCaptureEnvelope?.initialize;
const hostToolsListResult = hostCaptureEnvelope?.toolsListResult ?? hostCaptureEnvelope?.toolsList;
const hostAcknowledgement = hostCaptureEnvelope?.acknowledgement ?? hostCaptureEnvelope?.catalogAcknowledgement;
const hostStreamingCall = hostCaptureEnvelope?.streamingCall;
const hostSessionIdSha256 = /^[a-f0-9]{64}$/.test(hostCaptureEnvelope?.sessionIdSha256 ?? "")
  ? hostCaptureEnvelope.sessionIdSha256
  : typeof hostCaptureEnvelope?.mcpSessionId === "string"
    ? createHash("sha256").update(hostCaptureEnvelope.mcpSessionId).digest("hex")
    : undefined;
const qualificationCaptureId = typeof hostCaptureEnvelope?.captureId === "string"
  ? hostCaptureEnvelope.captureId
  : undefined;
qualificationFailureContext = {
  expectedBuildId,
  expectedMcpVersion: expectedVersion,
  captureId: qualificationCaptureId,
  transportMode,
};
if (resultFilePath) {
  const document = hostCaptureEnvelope;
  assert.ok(hostCatalogPath, "--result-file requires --host-catalog-file");
  assert.ok(expectedVersion, "--result-file requires --expected-mcp-version or --build-meta");
  assert.ok(expectedBuildId, "--result-file requires --expected-build-id");
  assert.ok(typeof document?.capturedAt === "string" && Number.isFinite(Date.parse(document.capturedAt)),
    "--result-file requires a timestamped external host catalog envelope");
  assert.ok(typeof document?.captureId === "string" && document.captureId.length > 0,
    "--result-file requires an operator-supplied captureId identifying the external host connection");
  assert.ok(typeof hostSessionIdSha256 === "string",
    "--result-file requires the SHA-256 identity of the external host session; raw session IDs are unnecessary");
  assert.ok(document?.registeredCatalog && Array.isArray(hostCatalog?.rawTools),
    "host_capture_unsupported: --result-file requires registeredCatalog from the host's callable tool registry, in addition to toolsList; Kontrol cannot derive it from toolsList");
  assert.equal(hostAcknowledgement?.method, "notifications/experimental/kontrol/tool-catalog-accepted",
    "--result-file requires the host's catalog acknowledgement notification record");
  assert.equal(hostAcknowledgement?.contractVersion, 1,
    "--result-file requires catalog acknowledgement contract version 1");
  assert.equal(hostAcknowledgement?.captureId, document.captureId,
    "the host acknowledgement must bind to the same captureId as the external host envelope");
  assert.ok(hostInitializeResult && hostToolsListResult,
    "--result-file requires initialize and toolsList from the same fresh external host connection");
  const capturedVersion = extractServerInfoVersion(hostInitializeResult);
  assert.ok(capturedVersion,
    "--result-file requires serverInfo.version in the captured initialize response");
  assert.equal(hostCatalogVersion, capturedVersion,
    "initialize.serverInfo.version and toolsList must come from the same unambiguous host envelope");
  const explicitToolsList = extractCatalog(hostToolsListResult);
  assert.deepEqual([...explicitToolsList.names].sort(), [...hostCatalog.names].sort(),
    "the captured toolsList must be the one authoritative catalog in the host envelope");
  const registeredFingerprint = fingerprintToolCatalog(hostCatalog.rawTools);
  assert.ok(registeredFingerprint, "the host registered catalog must be hashable");
  assert.equal(hostAcknowledgement.hostCatalogSha256, registeredFingerprint.sha256,
    "the host acknowledgement record must fingerprint the actual registered catalog");
  assert.equal(hostAcknowledgement.hostToolCount, registeredFingerprint.toolCount,
    "the host acknowledgement record must include its registered tool count");
  assert.equal(hostAcknowledgement.serverVersion, capturedVersion,
    "the host acknowledgement must target the same immutable server version as initialize");
  if (transportMode === "secure_mcp_tunnel") {
    assert.equal(document?.transport?.kind, "openai_secure_mcp_tunnel",
      "Secure MCP Tunnel capture must identify the host transport kind");
    assert.equal(document?.transport?.source, "operator_supplied",
      "Secure MCP Tunnel transport metadata must be labeled operator-supplied");
    assert.equal(document?.transport?.scheme, "https",
      "Secure MCP Tunnel capture must attest the host-facing HTTPS transport");
    assert.equal(document?.transport?.tunnelId, qualificationTunnelId,
      "host capture and live tunnel ID do not match");
    const stream = hostStreamingCall;
    assert.equal(stream?.toolName, "await_workspace_events",
      "Secure MCP Tunnel capture must include a real long-running SSE tool call");
    assert.ok(Number.isInteger(stream?.requestedWaitMs) && stream.requestedWaitMs >= 45_000,
      "host streaming call must wait at least 45 seconds");
    assert.equal(stream?.terminalResultReceived, true,
      "host streaming call must include its terminal tool result");
    assert.ok(Number.isFinite(Date.parse(stream?.startedAt ?? ""))
      && Number.isFinite(Date.parse(stream?.finishedAt ?? ""))
      && Date.parse(stream.finishedAt) >= Date.parse(stream.startedAt),
    "host streaming call must include ordered start and finish timestamps");
    assert.ok(typeof stream?.operationId === "string" && stream.operationId.length > 0 && stream.operationId.length <= 128,
      "host streaming call must include the exact server-issued operationId from its HTTP response");
    if (stream.captureId !== undefined) {
      assert.equal(stream.captureId, document.captureId,
        "host streaming call captureId must match the external host capture");
    }
  }
}

const observedCatalogs = [];
const sessionVersions = new Map();
const probeClientAcknowledgements = [];
const observedRequestCorrelations = [];
const validatedWorkspaceAppResources = new Map();
let deployedWorkspaceAppUri;
let deployedWorkspaceAppCompatibilityUri;
let hostWorkspaceAppRenderer;
let totalHeartbeatBytesObserved = 0;
let totalDrainRecoveryEvents = 0;
let totalResourceLoadReads = 0;
let totalBoundedInspectionCalls = 0;
let postHeartbeatEvidence;

function assertCatalogParity(label, listed, sessionId) {
  const actual = extractCatalog(listed);
  const requiredTools = [...REQUIRED_INSPECTION_TOOLS, "poll_process", ...REQUIRED_REVIEW_THREAD_TOOLS];
  const missingFromServer = requiredTools.filter((required) => !actual.names.has(required));
  if (missingFromServer.length > 0) {
    throw new Error(`${label} raw server tools/list is incomplete; diagnosis=deployed_server_catalog_incomplete; missing=${missingFromServer.join(",")}`);
  }
  if (!hostCatalog) return actual;
  const missingCapturedByServer = [...hostCatalog.names].filter((name) => !actual.names.has(name)).sort();
  const missingFromHost = [...actual.names].filter((name) => !hostCatalog.names.has(name)).sort();
  if (missingCapturedByServer.length > 0 || missingFromHost.length > 0) {
    const liveVersion = sessionId ? sessionVersions.get(sessionId) : undefined;
    const diagnosis = hostCatalogVersion !== liveVersion
      ? "host_catalog_version_stale_or_from_another_generation"
      : missingFromHost.length > 0
        ? "host_exposes_subset_or_additional_tools"
        : "host_capture_contains_tools_missing_from_live_server";
    throw new Error(`${label} catalog mismatch; diagnosis=${diagnosis}; missingFromServer=${missingCapturedByServer.join(",")}; missingFromHost=${missingFromHost.join(",")}; hostVersion=${hostCatalogVersion}; liveVersion=${liveVersion}`);
  }
  if (expectedVersion) {
    assert.equal(hostCatalogVersion, expectedVersion,
      `${label} external host catalog is missing or has a stale immutable MCP version`);
  }
  assertInputSchemaCompatibility(actual.tools, hostCatalog.tools, label);
  const liveCatalogFingerprint = fingerprintToolCatalog(actual.rawTools);
  assert.ok(liveCatalogFingerprint, `${label} live tools/list catalog must be fingerprintable`);
  observedCatalogs.push({
    label,
    serverInfoVersion: sessionId ? sessionVersions.get(sessionId) : undefined,
    serverCatalogSha256: liveCatalogFingerprint.sha256,
    serverTools: [...actual.names].sort(),
    serverToolMetadata: actual.tools,
    serverToolDescriptors: actual.rawTools,
    serverCatalogSha256: liveCatalogFingerprint.sha256,
  });
  return actual;
}

async function assertWorkspaceAppResources(listed, sessionId, label) {
  const actual = extractCatalog(listed);
  const renderTool = actual.tools.find((tool) => tool.name === "show_workspace_ui");
  const candidateUri = renderTool?.resourceUri;
  if (!candidateUri) {
    assert.equal(Boolean(resultFilePath), false,
      `${label} external qualification requires show_workspace_ui to advertise the deployed Workspace App resource`);
    return { candidateUri: undefined, resources: [] };
  }
  const candidateCompatibilityUri = renderTool?.legacyOutputTemplate;
  assert.ok(
    candidateCompatibilityUri === candidateUri
      || candidateCompatibilityUri === candidateUri.replace(/\.html$/, ".skybridge.html"),
    `${label} show_workspace_ui must advertise the matching ChatGPT compatibility resource (got ${candidateCompatibilityUri ?? "missing"})`,
  );
  if (deployedWorkspaceAppUri) assert.equal(candidateUri, deployedWorkspaceAppUri, "fresh server catalogs disagree on the deployed Workspace App URI");
  deployedWorkspaceAppUri = candidateUri;
  if (deployedWorkspaceAppCompatibilityUri) {
    assert.equal(candidateCompatibilityUri, deployedWorkspaceAppCompatibilityUri, "fresh server catalogs disagree on the Workspace App compatibility URI");
  }
  deployedWorkspaceAppCompatibilityUri = candidateCompatibilityUri;

  const openWorkspaceTool = actual.tools.find((tool) => tool.name === "open_workspace");
  assert.equal(openWorkspaceTool?.resourceUri, undefined, "open_workspace must remain data-only");
  assert.equal(openWorkspaceTool?.legacyOutputTemplate, undefined, "open_workspace must not select a ChatGPT renderer");
  const rendererTools = actual.tools.filter((tool) => tool.resourceUri !== undefined);
  for (const tool of rendererTools) {
    assert.equal(tool.resourceUri, candidateUri, `${label} ${tool.name} must use the current standard Workspace App URI`);
    assert.equal(tool.legacyOutputTemplate, candidateCompatibilityUri,
      `${label} ${tool.name} must use the matching hashed ChatGPT compatibility URI`);
  }
  for (const name of ["start_work_session", "await_workspace_events", "list_pending_approvals"]) {
    const tool = actual.tools.find((item) => item.name === name);
    if (!tool) continue;
    assert.equal(tool.resourceUri, undefined, `${label} ${name} is app-callable data and must not select a renderer`);
    assert.equal(tool.legacyOutputTemplate, undefined, `${label} ${name} must not advertise a ChatGPT renderer`);
  }
  for (const name of ["show_changes", "open_approval_center"]) {
    const renderer = actual.tools.find((tool) => tool.name === name);
    if (!renderer) continue;
    assert.equal(renderer.resourceUri, candidateUri, `${label} ${name} must advertise the standard Workspace App URI`);
    assert.equal(renderer.legacyOutputTemplate, candidateCompatibilityUri,
      `${label} ${name} must advertise the matching compatibility URI`);
  }
  if (hostCatalog) {
    const hostRenderer = hostCatalog.tools.find((tool) => tool.name === "show_workspace_ui");
    assert.equal(hostRenderer?.resourceUri, candidateUri,
      `external host show_workspace_ui URI ${hostRenderer?.resourceUri ?? "missing"} differs from the deployed candidate ${candidateUri}`);
    assert.equal(hostRenderer?.legacyOutputTemplate, candidateCompatibilityUri,
      `external host ChatGPT compatibility URI ${hostRenderer?.legacyOutputTemplate ?? "missing"} differs from the deployed candidate ${candidateCompatibilityUri}`);
    for (const tool of hostCatalog.tools.filter((item) => item.resourceUri !== undefined)) {
      assert.equal(tool.resourceUri, candidateUri, `external host ${tool.name} uses a stale standard renderer URI`);
      assert.equal(tool.legacyOutputTemplate, candidateCompatibilityUri, `external host ${tool.name} uses a stale compatibility renderer URI`);
    }
    for (const name of ["start_work_session", "await_workspace_events", "list_pending_approvals"]) {
      const tool = hostCatalog.tools.find((item) => item.name === name);
      if (!tool) continue;
      assert.equal(tool.resourceUri, undefined, `external host ${name} must not select a renderer for app-callable data`);
      assert.equal(tool.legacyOutputTemplate, undefined, `external host ${name} must not advertise a ChatGPT renderer`);
    }
  }
  hostWorkspaceAppRenderer = hostCatalog?.tools.find((tool) => tool.name === "show_workspace_ui");

  const resourcesResult = await rpc("resources/list", {}, sessionId);
  const listedResources = resourcesResult.payload?.result?.resources ?? [];
  const resourceUris = [...new Set([
    ...extractWorkspaceAppResourceUris(actual),
    ...extractWorkspaceAppResourceUris(hostCatalog),
  ])].sort();
  for (const uri of resourceUris) {
    const listedResource = listedResources.find((resource) => resource?.uri === uri);
    assert.ok(listedResource, `${label} resources/list did not expose exact Workspace App URI ${uri}`);
    const cached = validatedWorkspaceAppResources.get(uri);
    if (cached) continue;
    const readResult = await rpc("resources/read", { uri }, sessionId);
    const contents = readResult.payload?.result?.contents ?? [];
    const content = contents.find((entry) => entry?.uri === uri);
    assert.ok(content, `${label} resources/read did not return exact requested URI ${uri}`);
    const expectedMimeType = /^ui:\/\/kontrol\/workspace-app-[a-f0-9]{12}\.html$/i.test(uri)
      ? "text/html;profile=mcp-app"
      : "text/html+skybridge";
    assert.equal(content.mimeType, expectedMimeType, `${label} resource ${uri} has the wrong MIME type`);
    assert.equal(typeof content.text, "string", `${label} resource ${uri} did not return HTML text`);
    assert.ok(content.text.trim().length > 0 && /<html\b/i.test(content.text), `${label} resource ${uri} returned empty or non-HTML content`);
    validatedWorkspaceAppResources.set(uri, {
      uri,
      mimeType: content.mimeType,
      htmlBytes: Buffer.byteLength(content.text, "utf8"),
      listed: true,
      read: true,
    });
  }
  return { candidateUri, resources: [...validatedWorkspaceAppResources.values()] };
}

async function writeProbeReceipt(cycles) {
  if (!resultFilePath) return;
  assert.ok(postHeartbeatEvidence, "external qualification requires POST SSE heartbeat evidence");
  const document = hostCaptureEnvelope;
  const observed = observedCatalogs[0];
  assert.ok(observed, "no fresh server tools/list exchange was observed");
  const registeredFingerprint = fingerprintToolCatalog(hostCatalog?.rawTools);
  assert.ok(registeredFingerprint, "external host callable catalog fingerprint is missing");
  const sessionIdSha256 = hostSessionIdSha256;
  const acknowledgementSnapshot = await diagnostics({
    serverBuildId: expectedBuildId,
    captureId: document.captureId,
    sessionIdSha256,
  });
  assert.ok(acknowledgementSnapshot, "external catalog qualification requires authenticated server diagnostics");
  const acknowledgementRecords = acknowledgementSnapshot?.mcpSessionMetrics?.qualificationEvidence?.records ?? [];
  const acceptedHandshakes = matchCatalogAcknowledgementEvidence(acknowledgementRecords, {
    captureId: document.captureId,
    serverBuildId: expectedBuildId,
    serverVersion: extractServerInfoVersion(hostInitializeResult),
    sessionIdSha256,
    catalogSha256: registeredFingerprint.sha256,
    toolCount: registeredFingerprint.toolCount,
  });
  assert.ok(acceptedHandshakes.length > 0,
    "SQLite qualification evidence must contain an accepted acknowledgement bound to this capture, session, build, and catalog");
  const acceptedHandshake = acceptedHandshakes[0];
  assert.equal(acceptedHandshake.hostCatalogSha256, registeredFingerprint.sha256,
    "Kontrol's accepted host catalog digest does not match the host's registered catalog");
  assert.equal(acceptedHandshake.serverCatalogSha256, registeredFingerprint.sha256,
    "the registered host catalog does not match Kontrol's exact tools/list descriptors");
  assert.equal(acceptedHandshake.serverCatalogSha256, observed.serverCatalogSha256,
    "the captured host handshake does not match the fresh live server catalog");
  assert.equal(acceptedHandshake.toolCount, registeredFingerprint.toolCount,
    "the accepted host catalog tool count does not match the captured callable catalog");
  let externalHostStreaming;
  let hostEvidenceSnapshot = acknowledgementSnapshot;
  if (transportMode === "secure_mcp_tunnel") {
    const stream = hostStreamingCall;
    const streamSnapshot = await diagnostics({
      serverBuildId: expectedBuildId,
      captureId: document.captureId,
      sessionIdSha256,
      operationId: stream.operationId,
    });
    assert.ok(streamSnapshot, "external SSE qualification requires authenticated server diagnostics");
    hostEvidenceSnapshot = streamSnapshot;
    const streamRecords = streamSnapshot?.mcpSessionMetrics?.qualificationEvidence?.records ?? [];
    const diagnosticsStreams = matchExternalSseEvidence(streamRecords, {
      operationId: stream.operationId,
      sessionIdSha256,
      serverBuildId: expectedBuildId,
      serverVersion: extractServerInfoVersion(hostInitializeResult),
      captureId: document.captureId,
      toolName: stream.toolName,
      startedAt: stream.startedAt,
      finishedAt: stream.finishedAt,
      requestedWaitMs: stream.requestedWaitMs,
    });
    assert.equal(diagnosticsStreams.length, 1,
      "authenticated SQLite evidence must contain exactly the same session, build, and operation ID as the completed host SSE capture");
    const diagnosticsStream = diagnosticsStreams[0];
    externalHostStreaming = {
      source: "authenticated_server_diagnostics",
      machineVerified: true,
      evidenceId: diagnosticsStream.recordId,
      evidenceContentSha256: diagnosticsStream.contentSha256,
      serverBuildId: diagnosticsStream.serverBuildId,
      serverVersion: diagnosticsStream.serverVersion,
      sessionIdSha256,
      operationId: diagnosticsStream.operationId,
      toolName: diagnosticsStream.toolName,
      requestedWaitMs: stream.requestedWaitMs,
      startedAt: stream.startedAt,
      finishedAt: stream.finishedAt,
      durationMs: diagnosticsStream.durationMs,
      heartbeatBytes: diagnosticsStream.heartbeatBytes,
      responseBytes: diagnosticsStream.responseBytes,
      responseCloseClassification: diagnosticsStream.responseCloseClassification,
      handlerStillRunning: diagnosticsStream.handlerStillRunning,
      terminalResultReceived: stream.terminalResultReceived,
      evidenceRecord: diagnosticsStream,
    };
  }
  const hostEvidence = hostEvidenceSnapshot.mcpSessionMetrics?.qualificationEvidence;
  const hostObservationRecord = (hostEvidence?.externalCatalogObservations ?? []).find((record) =>
    record.captureId === document.captureId
    && record.serverBuildId === expectedBuildId
    && record.sessionIdSha256 === sessionIdSha256);
  const hostQualificationAssociation = (hostEvidence?.associations ?? []).find((record) =>
    record.serverBuildId === expectedBuildId
    && record.captureId === document.captureId
    && record.sessionIdSha256 === sessionIdSha256
    && record.acknowledgementRecordId === acceptedHandshake.recordId
    && (!hostObservationRecord || record.observationRecordId === hostObservationRecord.recordId)
    && (transportMode !== "secure_mcp_tunnel"
      || record.externalSseRecordId === externalHostStreaming?.evidenceId));
  assert.ok(hostQualificationAssociation,
    "authenticated server diagnostics must return a durable association for this exact host acknowledgement and session");
  const finishedAt = new Date().toISOString();
  const hostCatalogSha256 = registeredFingerprint.sha256;
  const serverCatalogEvidenceBody = {
    source: "fresh_http_tools_list",
    serverVersion: observed.serverInfoVersion,
    tools: observed.serverToolDescriptors,
    catalogSha256: observed.serverCatalogSha256,
  };
  const serverCatalogEvidence = {
    ...serverCatalogEvidenceBody,
    contentSha256: contentAddress(serverCatalogEvidenceBody),
  };
  const externalHostObservationBody = {
    contractVersion: 1,
    captureId: document.captureId,
    capturedAt: document.capturedAt,
    hostKind: document.hostKind ?? "unknown",
    serverVersion: extractServerInfoVersion(hostInitializeResult),
    sessionIdSha256,
    initializeResult: hostInitializeResult,
    toolsListResult: { tools: extractCatalog(hostToolsListResult).rawTools },
    registeredCatalog: hostCatalog.rawTools,
    serverCatalogSha256: observed.serverCatalogSha256,
    hostCatalogSha256: registeredFingerprint.sha256,
    hostToolCount: registeredFingerprint.toolCount,
    acknowledgement: {
      method: hostAcknowledgement.method,
      contractVersion: hostAcknowledgement.contractVersion,
      captureId: hostAcknowledgement.captureId,
      serverVersion: hostAcknowledgement.serverVersion,
      hostCatalogSha256: hostAcknowledgement.hostCatalogSha256,
      hostToolCount: hostAcknowledgement.hostToolCount,
    },
    observationSource: "operator_reported",
    status: registeredFingerprint.sha256 === observed.serverCatalogSha256
      ? "operator_reported_match"
      : "operator_reported_mismatch",
  };
  const externalHostObservation = {
    ...externalHostObservationBody,
    contentSha256: contentAddress(externalHostObservationBody),
  };
  const externalTransport = transportMode === "public_https" ? {
    source: "authenticated_server_diagnostics",
    machineVerified: true,
    mode: "public_https",
    url: target,
    serverBuildId: expectedBuildId,
    serverVersion: expectedVersion,
    sessionIdSha256: postHeartbeatEvidence.sessionIdSha256,
    operationId: postHeartbeatEvidence.evidenceRecord?.operationId,
    evidenceId: postHeartbeatEvidence.evidenceId,
    evidenceRecord: postHeartbeatEvidence.evidenceRecord,
    qualificationAssociation: postHeartbeatEvidence.qualificationAssociation,
  } : undefined;
  const hostFacingTransportObservation = transportMode === "secure_mcp_tunnel" ? {
    source: "operator_reported_host_capture",
    observationSource: "operator_reported",
    mode: "secure_mcp_tunnel",
    scheme: "https",
    tunnelId: qualificationTunnelId,
    captureId: document.captureId,
    sessionIdSha256,
    operationId: hostStreamingCall?.operationId,
    contentSha256: contentAddress({
      source: "operator_reported_host_capture",
      observationSource: "operator_reported",
      mode: "secure_mcp_tunnel",
      scheme: "https",
      tunnelId: qualificationTunnelId,
      captureId: document.captureId,
      sessionIdSha256,
      operationId: hostStreamingCall?.operationId,
    }),
  } : undefined;
  const receipt = {
    kind: "kontrol-external-catalog-probe",
    status: "unverified",
    statusReason: "host_registration_unverified",
    serverCatalogVerified: true,
    hostRegistrationVerified: false,
    externalTransportVerified: Boolean(externalTransport?.evidenceRecord),
    expectedBuildId,
    expectedMcpVersion: expectedVersion,
    transport: {
      mode: transportMode,
      scheme: transportMode === "public_https" ? "https" : "https",
      ...(transportMode === "secure_mcp_tunnel" ? { tunnelId: qualificationTunnelId } : {}),
      source: transportMode === "secure_mcp_tunnel" ? "operator_supplied_host_capture" : "direct_https_probe",
    },
    serverInfoVersion: observed.serverInfoVersion,
    hostCatalogVersion,
    serverTools: observed.serverTools,
    serverToolMetadata: observed.serverToolMetadata,
    serverToolDescriptors: observed.serverToolDescriptors,
    serverCatalogEvidence,
    hostTools: [...hostCatalog.names].sort(),
    hostToolMetadata: hostCatalog.tools,
    hostToolDescriptors: hostCatalog.rawTools,
    externalHostObservation,
    catalogParity: true,
    inputSchemaParity: true,
    workspaceApp: {
      deployedResourceUri: deployedWorkspaceAppUri,
      deployedCompatibilityUri: deployedWorkspaceAppCompatibilityUri,
      hostRendererResourceUri: hostWorkspaceAppRenderer?.resourceUri ?? null,
      hostRendererCompatibilityUri: hostWorkspaceAppRenderer?.legacyOutputTemplate ?? null,
      hostRendererUrisMatchCandidate: !hostCatalog || (
        hostWorkspaceAppRenderer?.resourceUri === deployedWorkspaceAppUri
        && hostWorkspaceAppRenderer?.legacyOutputTemplate === deployedWorkspaceAppCompatibilityUri
      ),
      resources: [...validatedWorkspaceAppResources.values()],
    },
    hostCapture: {
      source: "operator_supplied",
      captureId: document.captureId,
      machineVerified: false,
      sha256: hostCatalogSha256,
      sessionIdSha256,
      ...(hostStreamingCall?.operationId ? { streamingOperationId: hostStreamingCall.operationId } : {}),
      ...(document.transport ? { transport: document.transport } : {}),
    },
    qualificationEvidenceAssociation: {
      source: "authenticated_server_sqlite_evidence",
      machineVerified: true,
      recordId: hostQualificationAssociation.recordId,
      contentSha256: hostQualificationAssociation.contentSha256,
      serverBuildId: hostQualificationAssociation.serverBuildId,
      captureId: hostQualificationAssociation.captureId,
      sessionIdSha256: hostQualificationAssociation.sessionIdSha256,
      catalogAcknowledgementRecordId: hostQualificationAssociation.acknowledgementRecordId,
      ...(hostQualificationAssociation.externalSseRecordId
        ? { externalSseRecordId: hostQualificationAssociation.externalSseRecordId }
        : {}),
      ...(hostQualificationAssociation.observationRecordId
        ? { observationRecordId: hostQualificationAssociation.observationRecordId }
        : {}),
      evidenceRecord: hostQualificationAssociation,
    },
    ...(hostObservationRecord ? { externalCatalogObservationRecord: hostObservationRecord } : {}),
    ...(hostFacingTransportObservation ? { hostFacingTransportObservation } : {}),
    probeClientAcknowledgements: [...probeClientAcknowledgements],
    hostCatalogHandshake: {
      source: "authenticated_server_diagnostics",
      machineVerified: true,
      evidenceId: acceptedHandshake.recordId,
      evidenceContentSha256: acceptedHandshake.contentSha256,
      serverBuildId: acceptedHandshake.serverBuildId,
      serverVersion: acceptedHandshake.serverVersion,
      captureId: acceptedHandshake.captureId,
      method: "notifications/experimental/kontrol/tool-catalog-accepted",
      contractVersion: 1,
      sessionIdSha256,
      hostCatalogSha256: acceptedHandshake.hostCatalogSha256,
      serverCatalogSha256: acceptedHandshake.serverCatalogSha256,
      clientCatalogSha256: registeredFingerprint.sha256,
      toolCount: acceptedHandshake.toolCount,
      acceptedAt: acceptedHandshake.observedAt,
      evidenceRecord: acceptedHandshake,
    },
    liveServerProbe: {
      source: "fresh_http_initialize_and_tools_list",
      machineVerified: true,
      startedAt: probeStartedAt,
      finishedAt,
      url: target,
      transportMode,
    },
    ...(externalHostStreaming ? { externalHostStreaming } : {}),
    ...(externalTransport ? { externalTransport } : {}),
    hostCatalogCapturedAt: document.capturedAt,
    hostCatalogCaptureId: document.captureId,
    hostCatalogEvidenceSource: "operator_supplied",
    hostCatalogMachineVerified: false,
    hostCatalogSha256,
    liveServerProbeMachineVerified: true,
    serverRequestCorrelations: observedRequestCorrelations.slice(0, 64),
    dualSession: true,
    heartbeatCountPerSession: heartbeatCount,
    heartbeatBytesObserved: totalHeartbeatBytesObserved,
    drainRecoveryEvents: totalDrainRecoveryEvents,
    resourceLoadReads: totalResourceLoadReads,
    boundedInspectionCalls: totalBoundedInspectionCalls,
    postHeartbeat: postHeartbeatEvidence,
    startedAt: probeStartedAt,
    finishedAt,
    url: target,
    cycles,
  };
  const path = resolve(resultFilePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

let requestId = 0;
async function decodeResponse(response, expectedId) {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream")) {
    assert.ok(response.body, "SSE response has no readable body");
    const reader = response.body.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const events = parseSseEventChunks(chunks);
    const matched = matchJsonRpcResponse(events, expectedId);
    assert.ok(matched.response,
      `SSE stream ended before the final JSON-RPC response for request ID ${String(expectedId)}`);
    return matched.response;
  }
  const text = await response.text();
  if (!text.trim()) return undefined;
  const responseContentType = response.headers.get("content-type") ?? "";
  if (responseContentType.includes("text/event-stream")) {
    const events = parseSseEventChunks([new TextEncoder().encode(text)]);
    const matched = matchJsonRpcResponse(events, expectedId);
    assert.ok(matched.response, `SSE response body did not contain JSON-RPC response for request ID ${String(expectedId)}`);
    return matched.response;
  }
  const payload = JSON.parse(text);
  if (expectedId !== undefined) {
    assert.equal(payload?.id, expectedId, `JSON response ID does not match request ID ${expectedId}`);
  }
  return payload;
}

async function rpc(method, params, sessionId) {
  const isNotification = method.startsWith("notifications/");
  const id = isNotification ? undefined : ++requestId;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization ? { authorization } : {}),
      ...(tunnelReviewer ? { "x-kontrol-tunnel-reviewer": tunnelReviewer, "x-kontrol-reviewer-token": tunnelReviewer } : {}),
      ...(qualificationCaptureId ? { "x-kontrol-qualification-capture-id": qualificationCaptureId } : {}),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      ...(isNotification ? {} : { id }),
      method,
      params,
    }),
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const responseCorrelation = {
    method,
    requestId: id,
    operationId: response.headers.get("x-kontrol-operation-id") ?? undefined,
    kontrolRequestId: response.headers.get("x-kontrol-request-id") ?? undefined,
    externalCorrelationId: response.headers.get("x-kontrol-correlation-id")
      ?? response.headers.get("cf-ray")
      ?? undefined,
  };
  observedRequestCorrelations.push(responseCorrelation);
  if (observedRequestCorrelations.length > 128) observedRequestCorrelations.shift();
  const payload = await decodeResponse(response, id);
  assert.ok(isNotification ? [200, 202].includes(response.status) : response.status === 200,
    `${method} returned HTTP ${response.status}: ${JSON.stringify(payload)}`);
  if (isNotification) {
    assert.equal(payload, undefined, `notification ${method} unexpectedly returned a JSON-RPC response`);
  } else {
    assert.ok(!payload?.error, `${method}: ${payload?.error?.message ?? "JSON-RPC error"}`);
  }
  return {
    response,
    payload,
    sessionId: response.headers.get("mcp-session-id") ?? sessionId,
    ...responseCorrelation,
  };
}

async function call(name, arguments_, sessionId) {
  const result = await rpc("tools/call", { name, arguments: arguments_ }, sessionId);
  assert.notEqual(result.payload?.result?.isError, true,
    `${name} returned an MCP tool error: ${JSON.stringify(result.payload)}`);
  return result.payload?.result;
}

async function probePostHeartbeat(sessionId, workspaceId, afterSeq) {
  const id = ++requestId;
  const startedAt = Date.now();
  const diagnosticsBefore = diagnosticsSecret ? await diagnostics() : undefined;
  const stalledBefore = diagnosticEventCount(diagnosticsBefore, "sse_writer_stalled");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization ? { authorization } : {}),
      ...(tunnelReviewer ? { "x-kontrol-tunnel-reviewer": tunnelReviewer, "x-kontrol-reviewer-token": tunnelReviewer } : {}),
      ...(qualificationCaptureId ? { "x-kontrol-qualification-capture-id": qualificationCaptureId } : {}),
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "await_workspace_events",
        arguments: { workspaceId, afterSeq, timeoutMs: postHeartbeatMs },
      },
    }),
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  assert.equal(response.status, 200, `POST heartbeat call returned HTTP ${response.status}`);
  assert.ok(contentType.includes("text/event-stream"),
    `POST tools/call must stream as SSE; received ${contentType || "no content type"}`);
  assert.equal(response.headers.get("x-accel-buffering"), "no", "POST SSE must disable intermediary buffering");
  assert.match(response.headers.get("cache-control") ?? "", /no-cache/,
    "POST SSE must disable intermediary caching");
  assert.ok(response.body, "POST SSE response has no readable body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let pending = "";
  let heartbeatCount = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      pending += decoder.decode(value, { stream: true });
      const heartbeatPattern = /: kontrol-heartbeat\r?\n\r?\n/g;
      heartbeatCount += (pending.match(heartbeatPattern) ?? []).length;
      pending = pending.replace(heartbeatPattern, "");
      if (pending.length > 1_024) pending = pending.slice(-1_024);
    }
  } finally {
    reader.releaseLock();
  }
  const durationMs = Date.now() - startedAt;
  const matched = matchJsonRpcResponse(parseSseEventChunks(chunks), id);
  assert.ok(matched.response, `POST SSE ended without terminal JSON-RPC response ${id}`);
  assert.ok(!matched.response.error, `POST heartbeat tool failed: ${matched.response.error?.message ?? "JSON-RPC error"}`);
  assert.ok(heartbeatCount >= 2, `POST SSE carried only ${heartbeatCount} actual heartbeat comments`);
  assert.ok(durationMs >= postHeartbeatMs - 5_000,
    `45-second POST heartbeat call returned too early (${durationMs} ms)`);
  const operationId = response.headers.get("x-kontrol-operation-id") ?? undefined;
  postHeartbeatEvidence = {
    method: "POST",
    tool: "await_workspace_events",
    requestedWaitMs: postHeartbeatMs,
    durationMs,
    heartbeatCount,
    terminalResponseReceived: true,
    contentType,
    ...(operationId ? { operationId } : {}),
    sessionIdSha256: createHash("sha256").update(sessionId).digest("hex"),
  };
  if (diagnosticsSecret) {
    const sessionIdSha256 = createHash("sha256").update(sessionId).digest("hex");
    const snapshot = resultFilePath
      ? await diagnostics({
          serverBuildId: expectedBuildId,
          captureId: qualificationCaptureId,
          sessionIdSha256,
          operationId,
        })
      : await diagnostics();
    const operation = snapshot.mcpSessionMetrics?.operationDiagnostics?.recent?.find((item) => item.operationId === operationId);
    assert.ok(operationId && operation, "authenticated diagnostics must expose the completed POST operation");
    assert.ok(operation.heartbeatBytes > 0, "POST keepalive bytes must be counted separately in diagnostics");
    assert.ok(operation.responseBytes > 0, "terminal JSON-RPC bytes must remain visible separately in diagnostics");
    assert.equal(operation.responseCloseClassification, "response_finished",
      "POST tool response must finish cleanly after its heartbeat comments");
    assert.equal(operation.handlerStillRunning, false, "the POST handler must settle with the terminal result");
    assert.equal(snapshot.mcpSessionMetrics?.activeLongPolls, 0, "POST event waiter must be released after completion");
    const stalledAfter = diagnosticEventCount(snapshot, "sse_writer_stalled");
    assert.equal(stalledAfter - stalledBefore, 0, "POST heartbeats must not stall the response writer");
    postHeartbeatEvidence = {
      ...postHeartbeatEvidence,
      diagnosticsVerified: true,
      heartbeatBytes: operation.heartbeatBytes,
      responseBytes: operation.responseBytes,
      responseCloseClassification: operation.responseCloseClassification,
      handlerStillRunning: operation.handlerStillRunning,
      stalledWriterEvents: stalledAfter - stalledBefore,
    };
    if (resultFilePath) {
      const records = snapshot.mcpSessionMetrics?.qualificationEvidence?.records ?? [];
      const matchingStreams = matchExternalSseEvidence(records, {
        operationId,
        sessionIdSha256,
        serverBuildId: expectedBuildId,
        serverVersion: sessionVersions.get(sessionId),
        captureId: qualificationCaptureId,
        toolName: "await_workspace_events",
        startedAt: operation.startedAt,
        finishedAt: operation.finishedAt,
        requestedWaitMs: postHeartbeatMs,
      });
      assert.equal(matchingStreams.length, 1,
        "authenticated SQLite evidence must contain this exact probe-client POST SSE operation");
      const evidenceRecord = matchingStreams[0];
      const association = (snapshot.mcpSessionMetrics?.qualificationEvidence?.associations ?? [])
        .find((item) => item.serverBuildId === expectedBuildId
          && item.captureId === qualificationCaptureId
          && item.sessionIdSha256 === sessionIdSha256
          && item.acknowledgementRecordId === probeClientAcknowledgements.find((item) => item.sessionIdSha256 === sessionIdSha256)?.evidenceId
          && item.externalSseRecordId === evidenceRecord.recordId);
      assert.ok(association,
        "authenticated SQLite evidence must return the durable association for this exact probe ACK and POST SSE operation");
      postHeartbeatEvidence = {
        ...postHeartbeatEvidence,
        evidenceId: evidenceRecord.recordId,
        evidenceContentSha256: evidenceRecord.contentSha256,
        evidenceRecord,
        qualificationAssociation: association,
      };
    }
  }
  return postHeartbeatEvidence;
}

async function openSession(cycle) {
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } } },
    clientInfo: { name: "mcp:tunnel-regression", version: "1.0.0" },
  });
  const sessionId = initialized.sessionId;
  assert.ok(sessionId, `cycle ${cycle} initialize did not return mcp-session-id`);
  sessionVersions.set(sessionId, initialized.payload?.result?.serverInfo?.version);
  if (expectedVersion) {
    assert.equal(initialized.payload?.result?.serverInfo?.version, expectedVersion,
      `cycle ${cycle} server version does not match immutable build metadata`);
  }
  const notification = await rpc("notifications/initialized", {}, sessionId);
  assert.ok([200, 202].includes(notification.response.status));

  const ackCapability = initialized.payload?.result?.capabilities?.extensions?.[TOOL_CATALOG_ACK_CAPABILITY];
  if (!ackCapability) {
    assert.equal(Boolean(resultFilePath), false,
      "external qualification requires the deployed server to advertise catalog acknowledgement support");
    probeClientAcknowledgements.push({
      source: "kontrol_probe_client",
      sessionIdSha256: createHash("sha256").update(sessionId).digest("hex"),
      serverVersion: sessionVersions.get(sessionId),
      status: "unsupported",
    });
    return sessionId;
  }

  const listed = await rpc("tools/list", {}, sessionId);
  const catalog = assertCatalogParity(`probe session ${cycle}`, listed, sessionId);
  const fingerprint = fingerprintToolCatalog(catalog.rawTools);
  assert.ok(fingerprint, `probe session ${cycle} tools/list catalog must be fingerprintable`);
  const serverVersion = sessionVersions.get(sessionId);
  assert.ok(typeof serverVersion === "string" && serverVersion.length > 0,
    `probe session ${cycle} initialize response omitted serverInfo.version`);
  const acknowledgement = await rpc(TOOL_CATALOG_ACK_METHOD, {
    contractVersion: 1,
    serverVersion,
    ...(qualificationCaptureId ? { captureId: qualificationCaptureId } : {}),
    hostCatalogSha256: fingerprint.sha256,
    hostToolCount: fingerprint.toolCount,
  }, sessionId);
  assert.ok([200, 202].includes(acknowledgement.response.status));

  const acknowledgementEvidence = {
    source: "kontrol_probe_client",
    ...(qualificationCaptureId ? { captureId: qualificationCaptureId } : {}),
    sessionIdSha256: createHash("sha256").update(sessionId).digest("hex"),
    serverVersion,
    serverCatalogSha256: fingerprint.sha256,
    probeClientCatalogSha256: fingerprint.sha256,
    toolCount: fingerprint.toolCount,
    status: "sent_unverified",
  };
  if (diagnosticsSecret) {
    const snapshot = await diagnostics();
    const session = (snapshot?.mcpSessionMetrics?.sessions ?? [])
      .find((candidate) => candidate.sessionIdSha256 === acknowledgementEvidence.sessionIdSha256);
    const handshake = session?.toolCatalogHandshake;
    assert.equal(handshake?.status, "accepted",
      `probe session ${cycle} catalog acknowledgement was not accepted before tool use (${handshake?.reason ?? "no diagnostic acknowledgement"})`);
    assert.equal(handshake?.serverCatalogSha256, fingerprint.sha256,
      `probe session ${cycle} accepted a different server catalog fingerprint`);
    assert.equal(handshake?.hostCatalogSha256, fingerprint.sha256,
      `probe session ${cycle} accepted a different probe catalog fingerprint`);
    assert.equal(handshake?.toolCount, fingerprint.toolCount,
      `probe session ${cycle} accepted a different probe catalog tool count`);
    acknowledgementEvidence.status = "accepted";
    if (handshake.evidenceId) acknowledgementEvidence.evidenceId = handshake.evidenceId;
  } else if (ackCapability.required === true) {
    throw new Error(`probe session ${cycle} server requires catalog acknowledgement, but --diagnostics-secret is needed to confirm it before tool use`);
  }
  probeClientAcknowledgements.push(acknowledgementEvidence);
  return sessionId;
}

async function openSse(sessionId) {
  const controller = new AbortController();
  const response = await fetch(url, {
    method: "GET",
    headers: {
      accept: "text/event-stream",
      ...(authorization ? { authorization } : {}),
      ...(tunnelReviewer ? { "x-kontrol-tunnel-reviewer": tunnelReviewer, "x-kontrol-reviewer-token": tunnelReviewer } : {}),
      "mcp-session-id": sessionId,
    },
    signal: controller.signal,
  });
  assert.equal(response.status, 200, `GET SSE returned HTTP ${response.status}`);
  assert.ok(response.body, "GET SSE response has no readable body");
  return { controller, response, reader: response.body.getReader() };
}

async function waitForHeartbeatBytes(stream, expectedCount, timeoutMs) {
  const decoder = new TextDecoder();
  const heartbeatPattern = /: kontrol-heartbeat\r?\n\r?\n/g;
  let pending = "";
  let observed = 0;
  const timeout = setTimeout(() => stream.controller.abort(new Error("SSE heartbeat deadline exceeded")), timeoutMs);
  try {
    while (observed < expectedCount) {
      const { done, value } = await stream.reader.read();
      if (done) throw new Error(`SSE stream ended after ${observed}/${expectedCount} heartbeats`);
      pending += decoder.decode(value, { stream: true });
      const matches = pending.match(heartbeatPattern) ?? [];
      observed += matches.length;
      pending = pending.replace(heartbeatPattern, "");
      if (pending.length > 512) pending = pending.slice(-512);
    }
    return observed;
  } catch (error) {
    if (stream.controller.signal.aborted) {
      throw new Error(`SSE heartbeat bytes were not observed within ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function disconnectSse(stream) {
  stream.controller.abort();
  await stream.reader.cancel().catch(() => {});
}

async function diagnostics(qualificationFilter) {
  if (!diagnosticsSecret) return undefined;
  const url = new URL(diagnosticsUrl);
  if (qualificationFilter) {
    url.searchParams.set("qEvidence", "1");
    if (qualificationFilter.serverBuildId) url.searchParams.set("qBuild", qualificationFilter.serverBuildId);
    if (qualificationFilter.captureId) url.searchParams.set("qCapture", qualificationFilter.captureId);
    if (qualificationFilter.sessionIdSha256) url.searchParams.set("qSession", qualificationFilter.sessionIdSha256);
    if (qualificationFilter.operationId) url.searchParams.set("qOperation", qualificationFilter.operationId);
  }
  const response = await fetch(url, {
    headers: { "x-kontrol-diagnostics": diagnosticsSecret },
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, `diagnostics returned HTTP ${response.status}`);
  return response.json();
}

function diagnosticEventCount(snapshot, eventName) {
  const events = snapshot?.mcpSessionMetrics?.connectionRecovery?.events;
  return typeof events?.[eventName] === "number" ? events[eventName] : 0;
}

async function qualifyDualSession(cycle) {
  let a = await openSession(cycle * 2);
  let b = await openSession(cycle * 2 + 1);
  let streamA;
  let streamB;
  try {
    const [catalogA, catalogB] = await Promise.all([
      rpc("tools/list", {}, a),
      rpc("tools/list", {}, b),
    ]);
    for (const [label, catalog] of [["A", catalogA], ["B", catalogB]]) {
      assertCatalogParity(`tab ${label}`, catalog, label === "A" ? a : b);
    }
    await assertWorkspaceAppResources(catalogA, a, "tab A");
    await assertWorkspaceAppResources(catalogB, b, "tab B");
    const openedA = await call("open_workspace", { path: workspacePath, mode: "checkout" }, a);
    const openedB = await call("open_workspace", { path: workspacePath, mode: "checkout" }, b);
    const workspaceA = (openedA?.structuredContent ?? openedA).workspaceId;
    const workspaceB = (openedB?.structuredContent ?? openedB).workspaceId;
    assert.equal(typeof workspaceA, "string");
    assert.equal(typeof workspaceB, "string");
    const resourcesA = await rpc("resources/list", {}, a);
    const resourcesB = await rpc("resources/list", {}, b);
    const resourceA = (resourcesA.payload?.result?.resources ?? []).find((resource) => typeof resource.uri === "string" && resource.mimeType === "text/html;profile=mcp-app");
    const resourceB = (resourcesB.payload?.result?.resources ?? []).find((resource) => typeof resource.uri === "string" && resource.mimeType === "text/html;profile=mcp-app");
    assert.ok(resourceA?.uri && resourceB?.uri, "both tabs must discover the Workspace App resource");
    const widgetA = await rpc("resources/read", { uri: resourceA.uri }, a);
    const widgetB = await rpc("resources/read", { uri: resourceB.uri }, b);
    assert.equal(widgetA.response.status, 200);
    assert.equal(widgetB.response.status, 200);
    const boundedInspections = await Promise.all([
      call("read", { workspaceId: workspaceA, path: "package.json" }, a),
      call("read", { workspaceId: workspaceA, path: "AGENTS.md", limit: 80 }, a),
      call("grep", { workspaceId: workspaceA, pattern: "kontrol", path: "package.json" }, a),
      call("grep", { workspaceId: workspaceA, pattern: "scripts", path: "package.json", limit: 20 }, a),
      call("glob", { workspaceId: workspaceA, pattern: "*.json", path: ".", limit: 20 }, a),
      call("glob", { workspaceId: workspaceA, pattern: "src/**/*.ts", path: ".", limit: 20 }, a),
      call("ls", { workspaceId: workspaceA, path: "src", limit: 100 }, a),
      call("ls", { workspaceId: workspaceA, path: "scripts", limit: 100 }, a),
    ]);
    assert.equal(boundedInspections.length, 8, "eight concurrent bounded structured inspections must complete");
    assert.ok(boundedInspections.every(Boolean), "all eight bounded structured inspections must complete");
    totalBoundedInspectionCalls += boundedInspections.length;
    // Exercise the same bounded POST long-poll used by both Workspace App
    // tabs. Empty responses are normal heartbeats; one tab must not consume or
    // cancel the other tab's waiter.
    const [eventsA, eventsB] = await Promise.all([
      call("await_workspace_events", { workspaceId: workspaceA, afterSeq: 0, timeoutMs: watcherTimeoutMs }, a),
      call("await_workspace_events", { workspaceId: workspaceB, afterSeq: 0, timeoutMs: watcherTimeoutMs }, b),
    ]);
    assert.ok(eventsA && eventsB, "both tab event watchers must complete independently");
    const nextSeqA = Number((eventsA?.structuredContent ?? eventsA)?.nextSeq ?? 0);
    const nextSeqB = Number((eventsB?.structuredContent ?? eventsB)?.nextSeq ?? 0);
    const [idleEventsA, idleEventsB] = await Promise.all([
      call("await_workspace_events", { workspaceId: workspaceA, afterSeq: nextSeqA, timeoutMs: watcherTimeoutMs }, a),
      call("await_workspace_events", { workspaceId: workspaceB, afterSeq: nextSeqB, timeoutMs: watcherTimeoutMs }, b),
    ]);
    assert.ok(idleEventsA && idleEventsB, "both tabs must survive an empty watcher heartbeat");
    if (postHeartbeatMs > 0 && cycle === 0) {
      const watermarkResult = await call("await_workspace_events", {
        workspaceId: workspaceA,
        afterSeq: nextSeqA,
        timeoutMs: 1_000,
      }, a);
      const watermark = Number((watermarkResult?.structuredContent ?? watermarkResult)?.nextSeq);
      assert.ok(Number.isSafeInteger(watermark) && watermark >= nextSeqA,
        "could not establish a quiet workspace event cursor for the POST heartbeat probe");
      await probePostHeartbeat(a, workspaceA, watermark);
    }
    const diagnosticsBeforeStreams = await diagnostics();
    const drainEventsBefore = diagnosticEventCount(diagnosticsBeforeStreams, "sse_writer_drained");
    streamA = await openSse(a);
    streamB = await openSse(b);
    const resourceLoadTasks = [];
    for (let index = 0; index < resourceLoadReads; index++) {
      const sessionId = index % 2 === 0 ? a : b;
      const resourceUri = index % 2 === 0 ? resourceA.uri : resourceB.uri;
      resourceLoadTasks.push(rpc("resources/read", { uri: resourceUri }, sessionId));
    }
    const resourceLoadResults = await Promise.all(resourceLoadTasks);
    for (const result of resourceLoadResults) {
      assert.equal(result.response.status, 200, "resource-load read must complete while SSE streams are active");
    }
    totalResourceLoadReads += resourceLoadResults.length;
    const [heartbeatCountA, heartbeatCountB] = await Promise.all([
      waitForHeartbeatBytes(streamA, heartbeatCount, heartbeatTimeoutMs),
      waitForHeartbeatBytes(streamB, heartbeatCount, heartbeatTimeoutMs),
    ]);
    totalHeartbeatBytesObserved += heartbeatCountA + heartbeatCountB;
    await disconnectSse(streamA);
    const diagnosticsAfterAStreamClose = await diagnostics();
    const drainEventDelta = diagnosticEventCount(diagnosticsAfterAStreamClose, "sse_writer_drained") - drainEventsBefore;
    totalDrainRecoveryEvents += Math.max(0, drainEventDelta);
    assert.ok(drainEventDelta >= minimumDrainEvents,
      `observed ${drainEventDelta} SSE drain recoveries; required ${minimumDrainEvents}`);
    const bAfterA = await rpc("tools/list", {}, b);
    assert.equal(bAfterA.response.status, 200, "B must remain live after A SSE disconnect");
    const bRead = await call("read", { workspaceId: workspaceB, path: "package.json" }, b);
    assert.ok(bRead, "B must keep reading after A disconnect");
    await fetch(url, { method: "DELETE", headers: { "mcp-session-id": a }, signal: AbortSignal.timeout(3_000) }).catch(() => {});
    a = await openSession(cycle * 2 + 2);
    const aReconnect = await rpc("tools/list", {}, a);
    assert.equal(aReconnect.response.status, 200, "A reconnect must establish a fresh usable transport");
    const openedAReconnect = await call("open_workspace", { path: workspacePath, mode: "checkout" }, a);
    const workspaceReconnect = (openedAReconnect?.structuredContent ?? openedAReconnect).workspaceId;
    assert.equal(typeof workspaceReconnect, "string", "replacement transport must open its own workspace context");
    await disconnectSse(streamB);
    const aAfterB = await rpc("tools/list", {}, a);
    assert.equal(aAfterB.response.status, 200, "A must remain live after B SSE disconnect");
    const aRead = await call("read", { workspaceId: workspaceReconnect, path: "package.json" }, a);
    assert.ok(aRead, "A must keep reading after B disconnect");
  } finally {
    if (streamA) await disconnectSse(streamA);
    if (streamB) await disconnectSse(streamB);
    await fetch(url, { method: "DELETE", headers: { "mcp-session-id": a }, signal: AbortSignal.timeout(3_000) }).catch(() => {});
    await fetch(url, { method: "DELETE", headers: { "mcp-session-id": b }, signal: AbortSignal.timeout(3_000) }).catch(() => {});
  }
}

if (dualSession) {
  for (let cycle = 0; cycle < cycles; cycle++) await qualifyDualSession(cycle);
  writeProbeReceipt(cycles);
  console.log(JSON.stringify({ ok: true, url, dualSession: true, cycles, heartbeatBytesObserved: totalHeartbeatBytesObserved,
    drainRecoveryEvents: totalDrainRecoveryEvents, resourceLoadReads: totalResourceLoadReads,
    boundedInspectionCalls: totalBoundedInspectionCalls,
    probeClientAcknowledgements: [...probeClientAcknowledgements],
    postHeartbeat: postHeartbeatEvidence ?? null,
    correlatedServerResponses: observedRequestCorrelations.filter((item) => item.operationId).length,
    requiredTools: [...REQUIRED_INSPECTION_TOOLS, "poll_process"] }));
  process.exit(0);
}

for (let cycle = 0; cycle < cycles; cycle++) {
  const sessionId = await openSession(cycle);
  const listed = await rpc("tools/list", {}, sessionId);
  assertCatalogParity(`cycle ${cycle}`, listed, sessionId);
  await assertWorkspaceAppResources(listed, sessionId, `cycle ${cycle}`);

  const opened = await call("open_workspace", { path: workspacePath, mode: "checkout" }, sessionId);
  const structured = opened?.structuredContent ?? opened;
  const workspaceId = structured?.workspaceId;
  assert.equal(typeof workspaceId, "string", `cycle ${cycle} open_workspace did not return workspaceId`);

  const stream = await openSse(sessionId);
  const concurrent = call(toolName, toolName === "read"
    ? { workspaceId, path: readPath }
    : { workspaceId, command: toolCommand, timeout: 10 }, sessionId);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  await disconnectSse(stream);

  const completed = await concurrent;
  assert.ok(completed, `cycle ${cycle} concurrent call did not complete after SSE disconnect`);
  const afterDisconnect = await rpc("tools/list", {}, sessionId);
  assert.equal(afterDisconnect.response.status, 200, `cycle ${cycle} session was lost after SSE disconnect`);
  assertCatalogParity(`cycle ${cycle} post-disconnect`, afterDisconnect, sessionId);

  const snapshot = await diagnostics();
  if (snapshot) {
    assert.equal(snapshot.mcpSessionMetrics?.activeSseStreams, 0,
      `cycle ${cycle} retained an SSE stream after disconnect`);
    const session = (snapshot.mcpSessionMetrics?.sessions ?? []).find((candidate) => candidate.sessionLabel?.endsWith(`/mcp:${sessionId.slice(0, 8)}`));
    assert.ok(session, `cycle ${cycle} session disappeared after SSE disconnect`);
  }

  await fetch(url, {
    method: "DELETE",
    headers: { "mcp-session-id": sessionId },
    signal: AbortSignal.timeout(3_000),
  }).catch(() => {});
}

await writeProbeReceipt(cycles);
console.log(JSON.stringify({ ok: true, url, cycles,
  probeClientAcknowledgements: [...probeClientAcknowledgements],
  correlatedServerResponses: observedRequestCorrelations.filter((item) => item.operationId).length,
  requiredTools: [...REQUIRED_INSPECTION_TOOLS, "poll_process"] }));
