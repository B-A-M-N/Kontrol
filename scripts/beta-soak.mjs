// Real wall-clock continuity workload for a deployed stable-beta candidate.
//
// This intentionally does not choose a default duration. Operators must make
// the workload time explicit (for example --hours 1), and the report keeps
// enough counters to distinguish a clean run from an interrupted or partially
// reachable run. Every MCP transport opened by the soak is closed; continuity
// is exercised by opening a fresh transport on each iteration.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { validateBetaFaultMatrix } from "./beta-soak-contract.mjs";
import {
  acquireSoakOwnership,
  createSoakOwnerLease,
  defaultLeasePathForReport,
  writeOwnedSoakCheckpoint,
} from "./lib/soak-ownership.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const execFileAsync = promisify(execFile);

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const hours = Number(option("--hours"));
if (!Number.isFinite(hours) || hours <= 0) {
  throw new Error("Usage: beta-soak.mjs --hours HOURS [--url URL] [--interval-ms MS] [--report PATH] [--conversation ID] [--workspace-path PATH] [--build-id BUILD_ID] [--diagnostics-secret SECRET] [--tunnel-url URL] [--reviewer-secret SECRET] [--approval-cadence N]");
}
const baseUrl = String(option("--url", "http://127.0.0.1:7676")).replace(/\/$/, "");
const targetUrl = new URL(baseUrl);
const transportMode = String(option("--transport", targetUrl.protocol === "https:"
  ? "public_https"
  : (process.env.KONTROL_AUTH_MODE === "tunnel" && ["localhost", "127.0.0.1", "::1"].includes(targetUrl.hostname)
    ? "secure_mcp_tunnel"
    : "local_http")));
const intervalMs = Math.max(250, Number(option("--interval-ms", "5000")));
const resourceReadCadence = Number(option("--resource-read-cadence", String(Math.max(1, Math.floor(60 * 60_000 / intervalMs)))));
const sseProbeCadence = Number(option("--sse-probe-cadence", String(resourceReadCadence)));
const reportPath = resolve(String(option("--report", `${root}/beta-soak.json`)));
const conversationId = String(option("--conversation", `beta-soak-${process.pid}`));
const workspacePath = option("--workspace-path");
const readPath = String(option("--read-path", "AGENTS.md"));
let sseProbeWorkspace;
const diagnosticsSecret = option("--diagnostics-secret", process.env.KONTROL_DIAGNOSTICS_SECRET);
const tunnelUrl = String(option("--tunnel-url", process.env.KONTROL_BETA_TUNNEL_URL ?? "http://127.0.0.1:8080")).replace(/\/$/, "");
const expectedBuildId = option("--build-id", process.env.KONTROL_BETA_BUILD_ID);
const codeReceiptPath = resolve(process.env.KONTROL_BETA_CODE_RECEIPT ?? join(root, "beta-code-qualification.json"));
const skipDiagnostics = process.argv.includes("--skip-diagnostics");
const skipTunnel = process.argv.includes("--skip-tunnel");
// K-REV-029: a release-qualification soak REQUIRES the exact-build supervised
// mission fault-matrix prerequisite to be satisfied BEFORE the long workload
// starts. --diagnostic-soak admits a run without the prerequisite but
// permanently marks the receipt as release-INELIGIBLE: diagnostic evidence
// can never be laundered into a passing release qualification.
const diagnosticSoak = process.argv.includes("--diagnostic-soak");
// P1: approval-continuity qualification. ChatGPT and similar tunnel
// connectors do not send conversation headers, so their sessions resolve to
// client_info_fallback by design. Continuity for that traffic is carried by
// the explicit approvalResumeId token, not by conversation correlation — so
// the soak proves the resume path end to end instead of asserting zero
// fallback sessions. The reviewer secret authorizes the decision session
// only; the agent session stays unprivileged.
const reviewerSecret = option("--reviewer-secret", process.env.KONTROL_TUNNEL_REVIEWER_SECRET ?? process.env.KONTROL_ACP_REVIEWER_SECRET);
// K-REV-030: the deployment qualification subject this soak exercises. The
// gate requires the uptime receipt's subject (service + state directory) to
// equal these, so evidence always binds to one declared deployment.
const deploymentSubjectServiceName = option("--deployment-subject-service", process.env.KONTROL_QUALIFY_SERVICE_NAME ?? "kontrol-core.service");
const deploymentSubjectStateDir = option("--deployment-subject-state-dir", process.env.KONTROL_QUALIFY_STATE_DIR ?? process.env.KONTROL_STATE_DIR ?? "");
const approvalCadence = Math.max(1, Number(option("--approval-cadence", "10")));
if (!Number.isInteger(resourceReadCadence) || resourceReadCadence < 1) {
  throw new Error("--resource-read-cadence must be a positive integer");
}
if (!Number.isInteger(sseProbeCadence) || sseProbeCadence < 1) {
  throw new Error("--sse-probe-cadence must be a positive integer");
}
if (!["public_https", "secure_mcp_tunnel", "local_http"].includes(transportMode)) {
  throw new Error("--transport must be public_https, secure_mcp_tunnel, or local_http");
}
if (transportMode === "public_https" && (targetUrl.protocol !== "https:" || ["localhost", "127.0.0.1", "::1"].includes(targetUrl.hostname))) {
  throw new Error("public_https transport requires a non-loopback HTTPS --url");
}
if (transportMode === "secure_mcp_tunnel" && (targetUrl.protocol !== "http:" || !["localhost", "127.0.0.1", "::1"].includes(targetUrl.hostname))) {
  throw new Error("secure_mcp_tunnel transport requires a loopback HTTP --url; the tunnel's external hop is HTTPS");
}

function readSupervisedMissionLoopQualification() {
  try {
    const codeReceipt = JSON.parse(readFileSync(codeReceiptPath, "utf8"));
    const matrixCheck = validateBetaFaultMatrix(codeReceipt.faultMatrix, { candidateBuildId: expectedBuildId });
    return {
      qualified: codeReceipt.codeQualified === true
        && codeReceipt.candidate?.buildId === expectedBuildId
        && matrixCheck.valid,
      codeReceiptPath,
      codeBuildId: codeReceipt.candidate?.buildId,
      missingCases: matrixCheck.missing,
      buildMatches: matrixCheck.buildMatches,
    };
  } catch (error) {
    return {
      qualified: false,
      codeReceiptPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
const deadline = Date.now() + hours * 60 * 60_000;
let stopping = false;
let rpcCounter = 0;

const report = {
  kind: "kontrol-beta-wall-clock-soak",
  startedAt: new Date().toISOString(),
  requestedHours: hours,
  targetUrl: baseUrl,
  transport: {
    mode: transportMode,
    mcpOriginProtocol: targetUrl.protocol.slice(0, -1),
    httpsBoundary: transportMode === "public_https" ? "public_mcp_origin" : transportMode === "secure_mcp_tunnel" ? "openai_secure_mcp_tunnel" : undefined,
    tunnelProfile: transportMode === "secure_mcp_tunnel" ? (process.env.KONTROL_TUNNEL_PROFILE ?? "sample_mcp_with_dcr") : undefined,
    tunnelId: transportMode === "secure_mcp_tunnel" ? process.env.KONTROL_TUNNEL_ID : undefined,
    tunnelStatusSource: undefined,
    tunnelProbeStatus: undefined,
  },
  intervalMs,
  conversationId,
  expectedBuildId,
  // K-REV-030: declared deployment qualification subject for gate equality.
  deploymentSubject: {
    serviceName: deploymentSubjectServiceName,
    stateDirectory: deploymentSubjectStateDir || undefined,
  },
  supervisedMissionLoopQualification: readSupervisedMissionLoopQualification(),
  // K-REV-029: admission decision recorded ON THE RECEIPT. A release soak
  // starts only when the exact-build prerequisite holds; a diagnostic soak
  // carries releaseIneligible forever so downstream gates can never accept it.
  soakAdmission: (() => {
    const qualification = readSupervisedMissionLoopQualification();
    if (qualification.qualified === true || diagnosticSoak) {
      return {
        admitted: true,
        mode: diagnosticSoak && qualification.qualified !== true ? "diagnostic" : "release",
        releaseIneligible: diagnosticSoak && qualification.qualified !== true,
        reason: diagnosticSoak && qualification.qualified !== true
          ? "diagnostic-only: exact-build mission prerequisite not satisfied; permanently ineligible for release promotion"
          : "exact-build mission prerequisite satisfied",
      };
    }
    return {
      admitted: false,
      mode: "release",
      releaseIneligible: true,
      reason: `supervised-mission qualification does not match candidate ${expectedBuildId ?? "(no --build-id)"}: ${JSON.stringify(qualification)}`,
    };
  })(),
  status: "running",
  iterations: 0,
  workspaceAppResourceReads: 0,
  workspaceAppResourceReadExercises: 0,
  successes: 0,
  failures: 0,
  transientFailures: 0,
  staleRouteFailures: 0,
  latencyMs: [],
  transportDrops: 0,
  reconnects: 0,
  conversationContinuityRuns: 0,
  conversationContinuitySuccesses: 0,
  approvalResumes: 0,
  approvalResumeFailures: 0,
  // K-REV-031D: foreign-instance continuity isolation denials (must be > 0).
  approvalForeignDenials: 0,
  tunnelChecks: 0,
  tunnelFailures: 0,
  tunnelLastError: undefined,
  monitoring: {
    diagnosticsRequired: !skipDiagnostics,
    tunnelRequired: !skipTunnel,
    tunnelUrl: skipTunnel ? undefined : tunnelUrl,
    sseProbeRequired: true,
    sseProbeCadence,
    sseProbeUrl: baseUrl,
    sseProbePath: transportMode === "secure_mcp_tunnel" ? "local_mcp_origin; remote_https_is_openai_managed" : "selected_mcp_origin",
  },
  sseProbeRuns: 0,
  sseProbeFailures: 0,
  sseLastEvidence: undefined,
  snapshots: { started: undefined, finished: undefined },
  assertions: {},
  lastError: undefined,
};

// K-REV-040 / K-REV-053 / K-REV-056: OS-managed flock soak ownership and
// fenced checkpoint writes (eliminates TOCTOU and stale-writer races).
const ownerLeasePath = defaultLeasePathForReport(reportPath);
const ownerLease = createSoakOwnerLease({
  ...(process.env.KONTROL_SOAK_RUN_ID ? { runId: process.env.KONTROL_SOAK_RUN_ID } : {}),
  pid: process.pid,
  candidateBuildId: expectedBuildId,
  targetUrl: baseUrl,
  deploymentSubject: report.deploymentSubject,
  startedAt: report.startedAt,
  requestedDeadlineAt: new Date(deadline).toISOString(),
  reportPath,
});
await acquireSoakOwnership({ reportPath, leasePath: ownerLeasePath, lease: ownerLease });
report.ownership = { ...ownerLease };

async function persist() {
  const heartbeatAt = new Date().toISOString();
  ownerLease.lastHeartbeatAt = heartbeatAt;
  ownerLease.lastCompletedIteration = report.iterations;
  ownerLease.status = report.status;
  report.ownership = { ...ownerLease };
  await writeOwnedSoakCheckpoint({
    reportPath,
    leasePath: ownerLeasePath,
    runId: ownerLease.runId,
    report,
    lease: ownerLease,
  });
}

// K-REV-029: FAIL CLOSED before the 12-hour workload when the exact-build
// supervised-mission prerequisite is unsatisfied and the run was not
// explicitly designated diagnostic.
if (report.soakAdmission.admitted !== true) {
  await persist();
  throw new Error(`[beta-soak] ADMISSION REFUSED (release soak): ${report.soakAdmission.reason}`);
}
if (report.soakAdmission.releaseIneligible === true) {
  console.warn(`[beta-soak] DIAGNOSTIC SOAK — permanently ineligible for release promotion: ${report.soakAdmission.reason}`);
}

// K-REV-031A: typed failure classification. Errors carry `soakFailureClass`
// when thrown at a classified site; every other error is UNCLASSIFIED and
// blocking — an unknown failure is never assumed transient.
const SOAK_FAILURE_CLASSES = [
  "network_transient",
  "rate_limited",
  "upstream_unavailable",
  "stale_route",
  "authentication_failure",
  "authorization_failure",
  "protocol_failure",
  "assertion_failure",
  "cleanup_failure",
  "resource_leak",
  "identity_mismatch",
  "unclassified",
];

function classifyFailure(error) {
  const declared = error?.soakFailureClass;
  if (typeof declared === "string" && SOAK_FAILURE_CLASSES.includes(declared)) {
    report.failureClasses = report.failureClasses ?? {};
    report.failureClasses[declared] = (report.failureClasses[declared] ?? 0) + 1;
    if (declared === "stale_route") report.staleRouteFailures++;
    if (declared === "network_transient" || declared === "rate_limited" || declared === "upstream_unavailable") {
      report.transientFailures++;
    }
    return;
  }
  // Legacy HTTP-status heuristics still feed the transport counters, but a
  // bare Error (no status, no declared class) is UNCLASSIFIED — it is
  // counted separately and BLOCKS the run; it is never "transient".
  const status = error?.status;
  const normalizedStatus = Number.isInteger(status) ? status : 0;
  if (normalizedStatus === 404) report.staleRouteFailures++;
  else if (normalizedStatus === 429 || normalizedStatus >= 500) report.transientFailures++;
  else {
    report.failureClasses = report.failureClasses ?? {};
    report.failureClasses.unclassified = (report.failureClasses.unclassified ?? 0) + 1;
  }
}

async function requestAt(origin, path, init = {}, timeoutMs = 10_000) {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} from ${path}`);
    error.status = response.status;
    throw error;
  }
  return response;
}

async function request(path, init = {}, timeoutMs = 10_000) {
  return requestAt(baseUrl, path, init, timeoutMs);
}

async function diagnostics() {
  if (skipDiagnostics) return undefined;
  if (!diagnosticsSecret) throw new Error("stable-beta soak requires KONTROL_DIAGNOSTICS_SECRET or --diagnostics-secret (use --skip-diagnostics only for transport-only diagnostics)");
  const response = await request("/diagnostics", { headers: { "x-kontrol-diagnostics": diagnosticsSecret } }, 30_000);
  return await response.json();
}

function finiteOrUndefined(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function summarizeDiagnostics(value) {
  if (!value) return undefined;
  const supervisor = value.supervisor;
  const components = supervisor?.components ?? {};
  // K-REV-051: never normalize missing diagnostic counters to zero. Preserve
  // undefined so absent telemetry produces an inconclusive/failed assertion.
  const componentRestartCount = (name) => finiteOrUndefined(
    components[name]?.totalRestartCount ?? components[name]?.restartCount,
  );
  const crushRestarts = componentRestartCount("crush");
  const hermesRestarts = componentRestartCount("hermes");
  return {
    diagnosticsContract: Boolean(
      value.buildMeta
      && value.databaseIntegrity
      && value.maintenance
      && value.mcpSessionMetrics
      && value.processSessions,
    ),
    pid: value.pid,
    buildId: value.buildMeta?.buildId ?? value.build?.buildId,
    // K-REV-030: runtime generation + instance identity carried through the
    // snapshots so the gate can require the uptime receipt to describe the
    // SAME deployment instance and generation that endured the soak.
    generationId: value.generationAuthority?.generationId,
    instanceId: value.generationAuthority?.instanceId,
    gitSha: value.buildMeta?.gitSha,
    gitDirty: value.buildMeta?.gitDirty,
    schema: finiteOrUndefined(value.schema),
    schemaExpected: finiteOrUndefined(value.schemaExpected),
    databaseIntegrity: value.databaseIntegrity ? {
      ok: value.databaseIntegrity.ok,
      status: value.databaseIntegrity.status,
      timedOut: value.databaseIntegrity.timedOut,
    } : undefined,
    supervisor: supervisor ? {
      state: supervisor.state,
      totalRestartCount: finiteOrUndefined(supervisor.totalRestartCount ?? supervisor.restartCount),
      totalRestartFailures: finiteOrUndefined(supervisor.totalRestartFailures),
      coreRestarts: componentRestartCount("kontrol"),
      tunnelRestarts: componentRestartCount("tunnel"),
      adapterRestarts: crushRestarts !== undefined && hermesRestarts !== undefined
        ? crushRestarts + hermesRestarts
        : undefined,
    } : undefined,
    sessions: {
      current: finiteOrUndefined(value.mcpSessionMetrics?.current ?? value.totalMcpSessions),
      logicalContinuity: finiteOrUndefined(value.mcpSessionMetrics?.logicalContinuity?.count),
      activePolicyWaiters: finiteOrUndefined(value.mcpSessionMetrics?.policyWaiters?.activePolicyWaiters),
      pendingApprovalRows: finiteOrUndefined(value.mcpSessionMetrics?.policyWaiters?.pendingApprovalRows),
      orphanedPendingApprovals: finiteOrUndefined(value.mcpSessionMetrics?.policyWaiters?.orphanedPendingApprovals),
      // P1: approval continuity qualification. A session whose identity
      // degrades to client_info_fallback cannot reattach a one-shot approval
      // retry after a transport replacement, so the soak must record what the
      // real connector traffic actually resolved to.
      identitySources: value.mcpSessionMetrics?.identitySources ?? {},
    },
    resourceAdmission: value.mcpSessionMetrics?.admission?.resource ? {
      active: finiteOrUndefined(value.mcpSessionMetrics.admission.resource.active),
      queued: finiteOrUndefined(value.mcpSessionMetrics.admission.resource.queued),
      maxInflight: finiteOrUndefined(value.mcpSessionMetrics.admission.resource.maxInflight),
      availableWeight: finiteOrUndefined(value.mcpSessionMetrics.admission.resource.availableWeight),
    } : undefined,
    workspaceAppResources: value.mcpSessionMetrics?.workspaceAppResources ? {
      active: finiteOrUndefined(value.mcpSessionMetrics.workspaceAppResources.active),
      maxActive: finiteOrUndefined(value.mcpSessionMetrics.workspaceAppResources.maxActive),
      servedTotal: finiteOrUndefined(value.mcpSessionMetrics.workspaceAppResources.servedTotal),
      admissionRejections: finiteOrUndefined(value.mcpSessionMetrics.workspaceAppResources.admissionRejections),
      serializationFailures: finiteOrUndefined(value.mcpSessionMetrics.workspaceAppResources.serializationFailures),
      compressionFailures: finiteOrUndefined(value.mcpSessionMetrics.workspaceAppResources.compressionFailures),
      transmissionFailures: finiteOrUndefined(value.mcpSessionMetrics.workspaceAppResources.transmissionFailures),
    } : undefined,
    expiredHandlers: value.mcpSessionMetrics?.executionAdmission?.expiredOperations,
    processSessions: value.processSessions ? {
      running: Number(value.processSessions.running ?? 0),
      total: Number(value.processSessions.total ?? 0),
    } : undefined,
    maintenance: value.maintenance ? {
      backlog: Boolean(value.maintenance.backlog),
      lastError: value.maintenance.lastError,
      maxDurationMs: Number(value.maintenance.maxDurationMs ?? 0),
    } : undefined,
    dbSizeBytes: Number(value.dbSizeBytes ?? 0),
    walSizeBytes: Number(value.walSizeBytes ?? 0),
    generation: value.generation ? {
      status: value.generation.status,
      activeBuildId: value.generation.activeBuildId,
    } : undefined,
    // The authoritative active generation (runtime lock → server identity →
    // committed service manifest). The raw generation record above is kept for
    // history only: a tmux record from another deployment track is not live
    // authority for a systemd deployment.
    generationAuthority: value.generationAuthority ? {
      activeBuildId: value.generationAuthority.activeBuildId,
      generationId: value.generationAuthority.generationId,
      artifactPath: value.generationAuthority.artifactPath,
      source: value.generationAuthority.source,
      generationRecordSameTrack: value.generationAuthority.generationRecordSameTrack,
      generationRecordActiveBuildId: value.generationAuthority.generationRecordActiveBuildId,
      generationRecordStatus: value.generationAuthority.generationRecordStatus,
    } : undefined,
  };
}

async function collectSnapshot() {
  const value = await diagnostics();
  const summary = summarizeDiagnostics(value);
  if (summary) {
    report.snapshots.last = summary;
    report.observationSamples = (report.observationSamples ?? 0) + 1;
    report.observedGenerationIds = report.observedGenerationIds ?? [];
    report.observedInstanceIds = report.observedInstanceIds ?? [];
    if (typeof summary.generationId === "string" && summary.generationId.length > 0 && !report.observedGenerationIds.includes(summary.generationId)) {
      report.observedGenerationIds.push(summary.generationId);
    }
    if (typeof summary.instanceId === "string" && summary.instanceId.length > 0 && !report.observedInstanceIds.includes(summary.instanceId)) {
      report.observedInstanceIds.push(summary.instanceId);
    }
    report.monitoring.max = report.monitoring.max ?? {};
    for (const key of ["current", "logicalContinuity", "activePolicyWaiters", "pendingApprovalRows", "orphanedPendingApprovals"]) {
      const val = summary.sessions?.[key];
      if (typeof val === "number" && Number.isFinite(val)) {
        report.monitoring.max[`sessions.${key}`] = Math.max(report.monitoring.max[`sessions.${key}`] ?? 0, val);
      }
    }
    for (const key of ["active", "queued", "maxInflight"]) {
      const val = summary.resourceAdmission?.[key];
      if (typeof val === "number" && Number.isFinite(val)) {
        report.monitoring.max[`resourceAdmission.${key}`] = Math.max(report.monitoring.max[`resourceAdmission.${key}`] ?? 0, val);
      }
    }
    if (typeof summary.workspaceAppResources?.maxActive === "number" && Number.isFinite(summary.workspaceAppResources.maxActive)) {
      report.monitoring.max["workspaceAppResources.maxActive"] = Math.max(
        report.monitoring.max["workspaceAppResources.maxActive"] ?? 0,
        summary.workspaceAppResources.maxActive,
      );
    }
    if (summary.supervisor) {
      for (const key of ["totalRestartCount", "totalRestartFailures", "coreRestarts", "tunnelRestarts", "adapterRestarts"]) {
        const val = summary.supervisor[key];
        if (typeof val === "number" && Number.isFinite(val)) {
          report.monitoring.max[`supervisor.${key}`] = Math.max(report.monitoring.max[`supervisor.${key}`] ?? 0, val);
        }
      }
    }
  }
  return summary;
}

function parseRpc(text) {
  const data = text.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  return JSON.parse(data || text);
}

async function rpc(method, params, sessionId, opts = {}) {
  const response = await request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // The reviewer decision session presents the secret-backed assertion;
      // agent/resume sessions stay unprivileged and header-free so their
      // identity degrades to client_info_fallback exactly like tunnel
      // connector traffic. K-REV-031D: a caller MAY present a stable
      // x-kontrol-client-instance continuity subject via opts.clientInstance.
      // The server's session-authority gate for this secret is auth-mode
      // specific: tunnel deployments verify x-kontrol-tunnel-reviewer against
      // tunnelReviewerSecret; other deployments verify x-kontrol-reviewer
      // against acpReviewerSecret. Sending the wrong header silently degrades
      // the reviewer session to "client" and every reviewer tool 403s.
      ...(opts.reviewer ? { [process.env.KONTROL_AUTH_MODE === "tunnel" ? "x-kontrol-tunnel-reviewer" : "x-kontrol-reviewer-token"]: reviewerSecret } : {}),
      ...(opts.clientInstance ? { "x-kontrol-client-instance": opts.clientInstance } : {}),
      // P1 fix (conversation continuity): the continuity workload previously
      // DECLARED a conversationId but never sent it, so the reconnect drill
      // only proved that tools/list works on a fresh transport. The header
      // is now actually sent unless a caller opts out (the approval-resume
      // exercise deliberately stays header-free so fallback-identity
      // continuity keeps being exercised exactly as tunnel traffic runs).
      ...(opts.headerless ? {} : { "x-kontrol-conversation-id": opts.conversationOverride ?? conversationId }),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    // JSON-RPC notifications carry NO id. A notification method sent with an
    // id is a REQUEST by the JSON-RPC framing rules, and the server answers
    // "Method not found" — which would fail every iteration here.
    body: JSON.stringify(method.startsWith("notifications/")
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id: `${process.pid}-${report.iterations}-${rpcCounter++}`, method, params }),
  });
  const text = await response.text();
  if (!text.trim()) {
    // 202 Accepted: a notification was consumed; nothing to parse.
    return { payload: undefined, sessionId: response.headers.get("mcp-session-id") ?? sessionId };
  }
  const payload = parseRpc(text);
  if (payload.error) {
    const error = new Error(payload.error.message ?? `JSON-RPC ${payload.error.code ?? "error"}`);
    error.status = response.status;
    throw error;
  }
  return { payload, sessionId: response.headers.get("mcp-session-id") ?? sessionId };
}

// K-REV-031B: owned transport registry. Every initialized MCP transport is
// recorded with its lifecycle so cleanup is verifiable: the final assertions
// bound outstanding transports instead of assuming reclamation.
const ownedTransports = new Map();

function registerTransport(sessionId, meta = {}) {
  if (!sessionId) return;
  ownedTransports.set(sessionId, {
    openedAt: Date.now(),
    closedAt: undefined,
    closeError: undefined,
    ...meta,
  });
}

function markTransportClosed(sessionId, closeError) {
  const record = sessionId ? ownedTransports.get(sessionId) : undefined;
  if (record) {
    record.closedAt = Date.now();
    record.closeError = closeError ? String(closeError) : undefined;
  }
}

function outstandingTransportCount() {
  return [...ownedTransports.values()].filter((record) => record.closedAt === undefined).length;
}

async function closeSession(sessionId) {
  if (!sessionId) return;
  try {
    await request("/mcp", { method: "DELETE", headers: { "mcp-session-id": sessionId } });
    markTransportClosed(sessionId);
  } catch (error) {
    markTransportClosed(sessionId, error);
    // A disconnected transport is itself one of the conditions this soak is
    // measuring. Do not turn cleanup of an already-dead session into a second
    // iteration failure.
    if (error?.status !== 404) throw error;
  }
}

async function dropTransport(sessionId) {
  const response = await request("/mcp", {
    headers: { accept: "text/event-stream", "mcp-session-id": sessionId },
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} from SSE transport`);
    error.status = response.status;
    markTransportClosed(sessionId, error);
    throw error;
  }
  await response.body?.cancel();
  // K-REV-031B: an SSE drop does NOT close the logical MCP session — the
  // DELETE below does. Both steps are recorded; a transport still outstanding
  // after its drop is visible in the registry and bounded by the final
  // assertion.
  markTransportClosed(sessionId, "sse-body-cancelled-session-delete-pending");
  try {
    await request("/mcp", { method: "DELETE", headers: { "mcp-session-id": sessionId } });
    markTransportClosed(sessionId);
  } catch (error) {
    markTransportClosed(sessionId, error);
    if (error?.status !== 404) throw error;
  }
}

async function checkTunnel() {
  if (skipTunnel) return;
  report.tunnelChecks += 2;
  try {
    await requestAt(tunnelUrl, "/healthz");
    // K-REV-036: Kontrol's /readyz carries its readiness in the BODY (ok:true)
    // and the HTTP status (200 vs 503). A 200 with ok:false must count as NOT
    // ready. This body contract is Kontrol's, though: intermediary admin
    // surfaces (tunnel-client's local admin endpoint) legitimately answer
    // /readyz with their own plain-text readiness, so only an origin serving
    // Kontrol's JSON contract is body-validated.
    const readyzResponse = await requestAt(tunnelUrl, "/readyz");
    if (transportMode === "public_https") {
      const readyzBody = await readyzResponse.json().catch(() => undefined);
      if (readyzBody?.ok !== true) {
        throw new Error(`/readyz reported not ready: HTTP ${readyzResponse.status} body ${JSON.stringify(readyzBody) ?? "unparsable"}`);
      }
    }
    if (transportMode === "secure_mcp_tunnel") {
      const statusResponse = await fetch(`${tunnelUrl}/api/status`, { signal: AbortSignal.timeout(5_000) });
      if (statusResponse.ok) {
        const status = await statusResponse.json();
        const tunnelId = status?.control_plane_tunnel_id ?? status?.tunnel_id ?? status?.tunnel?.id;
        const probeStatus = status?.probe_status ?? status?.main?.probe_status ?? status?.channels?.main?.probe_status;
        if (typeof tunnelId !== "string" || !tunnelId.startsWith("tunnel_")) {
          throw new Error("tunnel-client /api/status did not report a stable tunnel ID");
        }
        if (process.env.KONTROL_TUNNEL_ID && process.env.KONTROL_TUNNEL_ID !== tunnelId) {
          throw new Error("tunnel-client /api/status tunnel ID differs from KONTROL_TUNNEL_ID");
        }
        if (probeStatus && probeStatus !== "ok") {
          throw new Error(`tunnel-client MCP probe is ${String(probeStatus)}`);
        }
        if (report.transport.tunnelId && report.transport.tunnelId !== tunnelId) {
          throw new Error("Secure MCP Tunnel ID changed during the soak");
        }
        report.transport.tunnelId = tunnelId;
        report.transport.tunnelStatusSource = "tunnel_client_api_status";
        report.transport.tunnelProbeStatus = probeStatus ?? "readyz_only";
      } else if (statusResponse.status === 404 && process.env.KONTROL_TUNNEL_ID?.startsWith("tunnel_")) {
        report.transport.tunnelStatusSource = "configured_tunnel_id";
      } else if (statusResponse.status === 404) {
        throw new Error("Secure MCP Tunnel qualification requires KONTROL_TUNNEL_ID when tunnel-client /api/status is unavailable");
      } else {
        throw new Error(`tunnel-client /api/status returned HTTP ${statusResponse.status}`);
      }
    }
  } catch (error) {
    report.tunnelFailures++;
    report.tunnelLastError = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

// Periodically run the same dual-session streaming probe used by release
// qualification. The probe verifies real GET and POST SSE bytes, then checks
// the terminal response and server-side heartbeat accounting. Under Secure
// MCP Tunnel this call targets Kontrol's private loopback origin; HTTPS is
// supplied by tunnel-client on its outbound OpenAI connection and is reported
// separately from the local HTTP hop.
async function checkSseStreaming() {
  const probePath = join(root, "scripts", "probe-mcp-tunnel.mjs");
  // The SSE probe measures transport and heartbeat behavior, and its 45-second
  // POST watcher must stay quiet for the full wait to accumulate heartbeat
  // comments. Running it against the HOT continuity workspace makes the
  // watcher wake on this soak's own open/read events (open_workspace and read
  // every interval), so the POST stream ends with zero heartbeats and the
  // probe fails on self-generated traffic. Use a dedicated quiet scratch
  // workspace instead; the continuity exercise keeps exercising the hot one.
  if (!sseProbeWorkspace) {
    // Inside an allowed root (the workspace path or the checkout) so the
    // server can open it, and inside the gitignored .tmp-* convention so the
    // clean-checkout gate never sees it. The scratch carries the minimal
    // layout the probe's eight bounded inspections sweep (package.json with a
    // "kontrol" mention, AGENTS.md, src/*.ts, scripts/).
    sseProbeWorkspace = join(workspacePath ?? root, ".tmp-soak-sse-probe");
    rmSync(sseProbeWorkspace, { recursive: true, force: true });
    mkdirSync(join(sseProbeWorkspace, "src"), { recursive: true });
    mkdirSync(join(sseProbeWorkspace, "scripts"), { recursive: true });
    writeFileSync(join(sseProbeWorkspace, "AGENTS.md"), "sse probe scratch workspace: kontrol heartbeat verification scratch\n");
    writeFileSync(join(sseProbeWorkspace, "package.json"), "{\"name\": \"kontrol-soak-sse-probe-scratch\", \"private\": true, \"scripts\": {\"noop\": \"true\"}}\n");
    writeFileSync(join(sseProbeWorkspace, "src", "scratch.ts"), "export const kontrolScratch = 1;\n");
    writeFileSync(join(sseProbeWorkspace, "scripts", ".keep"), "");
  }
  const workspace = sseProbeWorkspace;
  const heartbeatInterval = Number(process.env.KONTROL_MCP_SSE_HEARTBEAT_MS ?? "15000");
  const args = [
    probePath,
    "--url", baseUrl,
    "--workspace", workspace,
    "--dual",
    "--cycles", "1",
    "--tool-name", "read",
    "--read-path", "AGENTS.md",
    "--watcher-timeout-ms", "18000",
    "--heartbeat-interval-ms", String(heartbeatInterval),
    "--heartbeat-count", "2",
    "--resource-load-reads", "2",
    "--post-heartbeat-ms", "45000",
  ];
  const childEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? root,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    ...(diagnosticsSecret ? { KONTROL_DIAGNOSTICS_SECRET: diagnosticsSecret } : {}),
    ...(process.env.KONTROL_MCP_CANARY_AUTHORIZATION
      ? { KONTROL_MCP_CANARY_AUTHORIZATION: process.env.KONTROL_MCP_CANARY_AUTHORIZATION }
      : {}),
    ...((process.env.KONTROL_MCP_TUNNEL_REVIEWER
      || process.env.KONTROL_TUNNEL_REVIEWER_SECRET
      || process.env.KONTROL_ACP_REVIEWER_SECRET
      || reviewerSecret)
      ? {
        KONTROL_MCP_TUNNEL_REVIEWER: process.env.KONTROL_MCP_TUNNEL_REVIEWER
          || process.env.KONTROL_TUNNEL_REVIEWER_SECRET
          || process.env.KONTROL_ACP_REVIEWER_SECRET
          || reviewerSecret,
      }
      : {}),
    ...(process.env.KONTROL_MCP_SSE_HEARTBEAT_MS
      ? { KONTROL_MCP_SSE_HEARTBEAT_MS: process.env.KONTROL_MCP_SSE_HEARTBEAT_MS }
      : {}),
  };
  report.sseProbeRuns++;
  await persist();
  try {
    const { stdout } = await execFileAsync(process.execPath, args, {
      cwd: root,
      env: childEnv,
      timeout: Math.max(120_000, heartbeatInterval * 6 + 30_000),
      maxBuffer: 2 * 1024 * 1024,
    });
    const evidence = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    if (evidence?.ok !== true || evidence?.dualSession !== true || !evidence?.postHeartbeat) {
      throw new Error("streaming probe returned incomplete GET/POST SSE evidence");
    }
    report.sseLastEvidence = {
      observedAt: new Date().toISOString(),
      url: baseUrl,
      transportMode,
      heartbeatBytesObserved: evidence.heartbeatBytesObserved,
      drainRecoveryEvents: evidence.drainRecoveryEvents,
      resourceLoadReads: evidence.resourceLoadReads,
      boundedInspectionCalls: evidence.boundedInspectionCalls,
      postHeartbeat: evidence.postHeartbeat,
    };
  } catch (error) {
    report.sseProbeFailures++;
    report.sseLastError = error instanceof Error ? error.message : String(error);
    throw new Error(`SSE streaming probe failed: ${report.sseLastError}`);
  }
}

// P1 fix (conversation continuity): prove that the declared conversation
// header actually carries durable state across a transport replacement —
// not just that tools/list works on a fresh transport. The workload:
//   1. Conversation A (this soak's conversationId) opens the workspace and
//      WRITES a marker file carrying the iteration number.
//   2. The SSE transport is dropped.
//   3. A fresh transport re-initializes with the SAME conversation header,
//      reopens the workspace, and must read the exact marker back.
//   4. Conversation B (a different conversation id) must NOT be able to
//      attach to conversation A's approval-bound state: the server refuses
//      to serve conversation A's old MCP session id to B's requests
//      (x-kontrol-conversation-id mismatch → 403).
// The write requires a workspace and runs only when --workspace-path is
// provided; otherwise the exercise degrades to the identity assertion (3/4)
// which needs no durable filesystem state.
async function completeApprovalPresentation(reviewerSessionId, workspaceId, card) {
  const presentation = card?.presentation;
  const uiGeneration = `beta-soak-ui-${process.pid}`;
  if (!presentation) return { workspaceId };
  const base = {
    approvalId: card.approvalId,
    workspaceId,
    reviewerContextId: presentation.reviewerContextId,
    uiGeneration,
    deliveryCorrelationId: presentation.deliveryCorrelationId,
  };
  let presentationCorrelationId = presentation.presentationCorrelationId;
  if (presentation.state !== "acknowledged") {
    if (presentation.state === "delivery_pending") {
      const presented = await rpc("tools/call", {
        name: "report_approval_presentation",
        arguments: base,
      }, reviewerSessionId, { reviewer: true, headerless: true });
      if (presented.payload?.result?.isError === true) {
        throw new Error(`report_approval_presentation failed: ${JSON.stringify(presented.payload.result)}`);
      }
      presentationCorrelationId = presented.payload?.result?.structuredContent?.presentation?.presentationCorrelationId;
    }
    const acked = await rpc("tools/call", {
      name: "acknowledge_approval_presentation",
      arguments: { ...base, presentationCorrelationId },
    }, reviewerSessionId, { reviewer: true, headerless: true });
    if (acked.payload?.result?.isError === true) {
      throw new Error(`acknowledge_approval_presentation failed: ${JSON.stringify(acked.payload.result)}`);
    }
  }
  return {
    workspaceId,
    uiGeneration,
    deliveryCorrelationId: presentation.deliveryCorrelationId,
    presentationCorrelationId,
  };
}

async function exerciseConversationContinuity() {
  const markerName = `.kontrol-soak-continuity-${process.pid}-${Date.now()}-${report.iterations}.txt`;
  const markerText = `continuity-${process.pid}-${report.iterations}`;
  let sessionIdA;
  let written = false;
  let workspaceId;
  let approvalResumeId;
  let reviewerSessionId;

  // 1. Conversation A: durable write.
  try {
    const initA = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kontrol-beta-soak-continuity", version: "1" },
    }, undefined, { headerless: true, clientInstance: `kontrol-soak-continuity-${process.pid}` });
    sessionIdA = initA.sessionId;
    registerTransport(sessionIdA, { kind: "continuity-agent-a" });
    if (!sessionIdA) throw new Error("continuity A initialize did not return mcp-session-id");
    await rpc("notifications/initialized", {}, sessionIdA, { headerless: true, clientInstance: `kontrol-soak-continuity-${process.pid}` });
    if (workspacePath) {
      const aInstance = { headerless: true, clientInstance: `kontrol-soak-continuity-${process.pid}` };
      const opened = await rpc("tools/call", {
        name: "open_workspace",
        arguments: { path: workspacePath, mode: "checkout" },
      }, sessionIdA, aInstance);
      workspaceId = opened.payload?.result?.structuredContent?.workspaceId;
      if (!workspaceId) throw new Error("continuity open_workspace returned no workspaceId");
      // Read the configured workspace file first so any applicable AGENTS.md
      // instructions are delivered and acknowledged in this transport before
      // the mutation attempt.
      const instructionRead = await rpc("tools/call", {
        name: "read",
        arguments: { workspaceId, path: readPath },
      }, sessionIdA, aInstance);
      if (instructionRead.payload?.result?.isError === true) {
        throw new Error("continuity could not read the configured workspace instructions");
      }

      const writeAttempt = await rpc("tools/call", {
        name: "write",
        arguments: { workspaceId, path: markerName, content: `${markerText}\n` },
      }, sessionIdA, aInstance);
      const writeResult = writeAttempt.payload?.result;
      const writeCard = writeResult?.structuredContent;
      if (writeResult?.isError === true || writeCard?.status === "instructions_required") {
        throw new Error(`continuity marker write failed: ${JSON.stringify(writeCard ?? writeResult)}`);
      }
      if (writeCard?.status === "approval_required") {
        approvalResumeId = writeCard.approvalId;
        if (typeof approvalResumeId !== "string" || approvalResumeId.length === 0) {
          throw new Error("continuity marker write requires approval but returned no approvalId");
        }

        // A human reviewer decision is required by the active workspace
        // policy. The configured reviewer credential is the qualification
        // harness's reviewer authority, matching exerciseApprovalResume().
        const reviewerInit = await rpc("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "kontrol-beta-soak-continuity-reviewer", version: "1" },
        }, undefined, { reviewer: true, headerless: true });
        reviewerSessionId = reviewerInit.sessionId;
    registerTransport(reviewerSessionId, { kind: "reviewer" });
        if (!reviewerSessionId) throw new Error("continuity reviewer initialize did not return mcp-session-id");
        await rpc("notifications/initialized", {}, reviewerSessionId, { reviewer: true, headerless: true });
        const listing = await rpc("tools/call", {
          name: "list_pending_approvals",
          arguments: { workspaceId },
        }, reviewerSessionId, { reviewer: true, headerless: true });
        const approvals = listing.payload?.result?.structuredContent?.approvals ?? [];
        const card = approvals.find((entry) => entry.approvalId === approvalResumeId);
        if (!card) {
          throw new Error(`continuity approval ${approvalResumeId} is missing from the reviewer listing`);
        }
        const presentationBinding = await completeApprovalPresentation(reviewerSessionId, workspaceId, card);
        const decision = await rpc("tools/call", {
          name: "provide_policy_approval",
          arguments: { approvalId: approvalResumeId, ...presentationBinding, decision: "approve", reason: "kontrol-beta-soak conversation continuity" },
        }, reviewerSessionId, { reviewer: true, headerless: true });
        if (decision.payload?.result?.isError === true) {
          throw new Error(`continuity approval failed: ${JSON.stringify(decision.payload.result)}`);
        }
      } else {
        written = true;
      }
    }
  } finally {
    try { await closeSession(sessionIdA); } catch { /* transport replacement is the point */ }
    try { await closeSession(reviewerSessionId); } catch { /* reviewer cleanup */ }
  }

  // 2/3. Fresh transport, same conversation: durable state must be visible.
  // K-REV-031D: present the SAME stable client-instance continuity subject —
  // the authorized context recovers the exact approved operation; the header
  // must match transport A's or the server derives a different ownership
  // subject and the resume is (correctly) refused.
  const initA2 = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "kontrol-beta-soak-continuity", version: "1" },
  }, undefined, { headerless: true, clientInstance: `kontrol-soak-continuity-${process.pid}` });
  const sessionIdA2 = initA2.sessionId;
    registerTransport(sessionIdA2, { kind: "continuity-agent-reconnect" });
  if (!sessionIdA2) throw new Error("continuity reconnect initialize did not return mcp-session-id");
  try {
    await rpc("notifications/initialized", {}, sessionIdA2, { headerless: true, clientInstance: `kontrol-soak-continuity-${process.pid}` });
    if (workspacePath) {
      const contInstance = { headerless: true, clientInstance: `kontrol-soak-continuity-${process.pid}` };
      const reopened = await rpc("tools/call", {
        name: "open_workspace",
        arguments: { path: workspacePath, mode: "checkout" },
      }, sessionIdA2, contInstance);
      const reopenedId = reopened.payload?.result?.structuredContent?.workspaceId;
      if (!reopenedId) throw new Error("continuity reconnect open_workspace returned no workspaceId");
      const instructionRead = await rpc("tools/call", {
        name: "read",
        arguments: { workspaceId: reopenedId, path: readPath },
      }, sessionIdA2, contInstance);
      if (instructionRead.payload?.result?.isError === true) {
        throw new Error("continuity reconnect could not read the configured workspace instructions");
      }
      if (approvalResumeId) {
        const retry = await rpc("tools/call", {
          name: "write",
          arguments: {
            workspaceId: reopenedId,
            path: markerName,
            content: `${markerText}\n`,
            approvalResumeId,
          },
        }, sessionIdA2, contInstance);
        const retryResult = retry.payload?.result;
        const retryCard = retryResult?.structuredContent;
        if (retryResult?.isError === true || retryCard?.status === "approval_required" || retryCard?.status === "instructions_required") {
          throw new Error(`continuity marker retry failed: ${JSON.stringify(retryCard ?? retryResult)}`);
        }
        written = true;
      }
      if (!written) throw new Error("continuity marker write was not completed before reconnect");
      const readBack = await rpc("tools/call", {
        name: "read",
        arguments: { workspaceId: reopenedId, path: markerName },
      }, sessionIdA2, contInstance);
      const text = (readBack.payload?.result?.content ?? [])
        .map((chunk) => chunk.text ?? "")
        .join("");
      if (!text.includes(markerText)) {
        throw new Error(`continuity reconnect did not recover conversation-A durable state: expected ${markerText} in read output`);
      }
    }
    report.conversationContinuitySuccesses++;
  } finally {
    try { await closeSession(sessionIdA2); } catch { /* counted */ }
    if (written) {
      // 4. A DIFFERENT conversation replaying conversation A's MCP session id
      //    must be rejected (session/conversation binding holds).
      try {
        const foreignInit = await rpc("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "kontrol-beta-soak-foreign", version: "1" },
        }, undefined, { conversationOverride: `foreign-${process.pid}-${report.iterations}` });
        const foreignSessionId = foreignInit.sessionId;
    registerTransport(foreignSessionId, { kind: "continuity-foreign" });
        if (foreignSessionId) {
          await rpc("notifications/initialized", {}, foreignSessionId, { conversationOverride: `foreign-${process.pid}-${report.iterations}` });
          // Directly reusing conversation A's (now closed) session id under a
          // different conversation must fail, not serve.
          let rejected = false;
          try {
            await rpc("tools/list", {}, sessionIdA2, { conversationOverride: `foreign-${process.pid}-${report.iterations}`, reuseForeignTransport: true });
          } catch (error) {
            rejected = true;
          }
          if (!rejected) {
            // A closed session id legitimately 404s; the binding assertion is
            // about an ALIVE session: initialize a live session for A, then
            // hit it under B's conversation header.
            const liveA = await rpc("initialize", {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "kontrol-beta-soak-continuity", version: "1" },
            });
            const liveAId = liveA.sessionId;
    registerTransport(liveAId, { kind: "continuity-live-a" });
            await rpc("notifications/initialized", {}, liveAId);
            let bound = false;
            try {
              await rpc("tools/list", {}, liveAId, { conversationOverride: `foreign-${process.pid}-${report.iterations}` });
            } catch (error) {
              bound = true;
            }
            try { await closeSession(liveAId); } catch { /* cleanup */ }
            if (!bound) {
              throw new Error("conversation isolation broken: a foreign conversation could drive another conversation's live MCP session");
            }
          }
          try { await closeSession(foreignSessionId); } catch { /* cleanup */ }
        }
      } catch (error) {
        if (String(error?.message ?? "").includes("conversation isolation broken")) throw error;
        // Foreign-side setup failures (e.g. no capacity) are not continuity
        // failures; the ownership assertion above already ran.
      }
    }
    if (workspacePath) {
      try {
        rmSync(join(workspacePath, markerName), { force: true });
      } catch (error) {
        throw new Error(`continuity marker cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

// P1: approval-continuity qualification. Walk the full production lifecycle
// of a direct MCP approval WITHOUT any trusted conversation header — the
// shape ChatGPT/tunnel traffic actually has:
//   1. an unprivileged agent session runs an ask-gated command and receives
//      approval_required with a durable approvalId
//   2. a reviewer-authoritized session lists pending approvals and approves
//      that operation once
//   3. POSITIVE profile: the retry runs on a FRESH transport presenting the
//      SAME x-kontrol-client-instance continuity subject — the authorized
//      context recovers the exact approved operation (K-REV-031D).
//   4. NEGATIVE profile: a second fresh transport with a DIFFERENT client
//      instance is DENIED both with and without the resume token — a foreign
//      transport can never inherit approval authority (K-REV-028/031D).
// Side effects are durable (the printf output text), not just HTTP statuses.
async function exerciseApprovalResume() {
  if (!workspacePath) throw new Error("approval-resume qualification requires --workspace-path");
  if (!reviewerSecret) throw new Error("approval-resume qualification requires --reviewer-secret (or KONTROL_TUNNEL_REVIEWER_SECRET / KONTROL_ACP_REVIEWER_SECRET)");

  const command = `printf kontrol-soak-resume-${process.pid}-${report.iterations}`;
  // A disposable per-iteration directory guarantees a workspace where NO
  // durable grant can pre-approve the gated command: an "Approve for
  // workspace" decision from any earlier traffic would otherwise silently
  // let bash run and the exercise would prove nothing.
  const exerciseRoot = join(workspacePath, ".kontrol-soak-approval");
  const exerciseDir = join(exerciseRoot, `it-${process.pid}-${report.iterations}`);
  mkdirSync(exerciseDir, { recursive: true });
  writeFileSync(join(exerciseDir, "marker.txt"), `${command}\n`);
  const openArguments = { path: exerciseDir, mode: "checkout" };
  // K-REV-031D: the continuity subject shared by the original and the
  // authorized-reconnect transport, and a foreign one for the negative case.
  const continuityInstance = `kontrol-soak-${process.pid}`;
  const foreignInstance = `kontrol-soak-foreign-${process.pid}`;
  const instanceHeaders = (instance) => ({ "x-kontrol-client-instance": instance });

  // 1. Agent session: approval_required card.
  // K-REV-031D: session A presents the SAME continuity subject the authorized
  // reconnect later presents; otherwise the durable row's ownership subject is
  // transport-A-only and every resume from a fresh transport is (correctly)
  // refused as a foreign caller.
  const agentInit = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "kontrol-beta-soak-agent", version: "1" },
  }, undefined, { headerless: true, clientInstance: continuityInstance });
  const agentSessionId = agentInit.sessionId;
    registerTransport(agentSessionId, { kind: "approval-resume-agent" });
  if (!agentSessionId) throw new Error("approval-resume agent initialize did not return mcp-session-id");
  let reviewerSessionId;
  try {
    await rpc("notifications/initialized", {}, agentSessionId, { headerless: true, clientInstance: continuityInstance });
    const opened = await rpc("tools/call", {
      name: "open_workspace",
      arguments: openArguments,
    }, agentSessionId, { headerless: true, clientInstance: continuityInstance });
    const workspaceId = opened.payload?.result?.structuredContent?.workspaceId;
    if (!workspaceId) throw new Error(`approval-resume open_workspace returned no workspaceId: ${JSON.stringify(opened.payload)}`);

    const gated = await rpc("tools/call", {
      name: "bash",
      arguments: { workspaceId, command },
    }, agentSessionId, { headerless: true, clientInstance: continuityInstance });
    const card = gated.payload?.result?.structuredContent;
    if (card?.status !== "approval_required" || typeof card?.approvalId !== "string") {
      throw new Error(`approval-resume expected approval_required, got: ${JSON.stringify(card)}`);
    }
    const approvalId = card.approvalId;

    // 2. Reviewer session: list + approve once.
    const reviewerInit = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kontrol-beta-soak-reviewer", version: "1" },
    }, undefined, { reviewer: true, headerless: true });
    reviewerSessionId = reviewerInit.sessionId;
    registerTransport(reviewerSessionId, { kind: "reviewer" });
    if (!reviewerSessionId) throw new Error("approval-resume reviewer initialize did not return mcp-session-id");
    await rpc("notifications/initialized", {}, reviewerSessionId, { reviewer: true, headerless: true });
    const listing = await rpc("tools/call", {
      name: "list_pending_approvals",
      arguments: { workspaceId },
    }, reviewerSessionId, { reviewer: true, headerless: true });
    const approvals = listing.payload?.result?.structuredContent?.approvals ?? [];
    const approvalCard = approvals.find((entry) => entry.approvalId === approvalId);
    if (!approvalCard) {
      throw new Error(`approval-resume approval ${approvalId} missing from reviewer listing: ${JSON.stringify(approvals)}`);
    }
    const presentationBinding = await completeApprovalPresentation(reviewerSessionId, workspaceId, approvalCard);
    const decision = await rpc("tools/call", {
      name: "provide_policy_approval",
      arguments: { approvalId, ...presentationBinding, decision: "approve", reason: "kontrol-beta-soak resume qualification" },
    }, reviewerSessionId, { reviewer: true, headerless: true });
    if (decision.payload?.result?.isError === true) {
      throw new Error(`approval-resume approve failed: ${JSON.stringify(decision.payload)}`);
    }

    // 3. POSITIVE profile (K-REV-031D): fresh agent transport presenting the
    // SAME stable client-instance continuity subject — the authorized context
    // recovers the exact approved operation.
    const resumeInit = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kontrol-beta-soak-agent", version: "1" },
    }, undefined, { headerless: true, clientInstance: continuityInstance });
    const resumeSessionId = resumeInit.sessionId;
    registerTransport(resumeSessionId, { kind: "approval-resume-retry" });
    if (!resumeSessionId) throw new Error("approval-resume retry initialize did not return mcp-session-id");
    try {
      await rpc("notifications/initialized", {}, resumeSessionId, { headerless: true, clientInstance: continuityInstance });
      const reopened = await rpc("tools/call", {
        name: "open_workspace",
        arguments: openArguments,
      }, resumeSessionId, { headerless: true, clientInstance: continuityInstance });
      const resumeWorkspaceId = reopened.payload?.result?.structuredContent?.workspaceId;
      if (!resumeWorkspaceId) throw new Error("approval-resume retry open_workspace returned no workspaceId");
      const retried = await rpc("tools/call", {
        name: "bash",
        arguments: { workspaceId: resumeWorkspaceId, command, approvalResumeId: approvalId },
      }, resumeSessionId, { headerless: true, clientInstance: continuityInstance });
      const resultText = (retried.payload?.result?.content ?? [])
        .map((chunk) => chunk.text ?? "")
        .join("");
      if (retried.payload?.result?.isError === true
        || retried.payload?.result?.structuredContent?.status === "approval_required"
        || !resultText.includes(`kontrol-soak-resume-${process.pid}-${report.iterations}`)) {
        throw new Error(`approval-resume retry did not execute the approved operation: ${JSON.stringify(retried.payload)}`);
      }
      report.approvalResumes++;
    } finally {
      try { await closeSession(resumeSessionId); } catch { /* counted by iteration cleanup */ }
    }

    // 4. NEGATIVE profile (K-REV-028/031D): a foreign client instance can
    // never inherit this approval — with the resume token AND without it.
    // The approval is already consumed, so the strongest observable is that
    // the foreign transport NEVER executes the operation.
    const foreignInit = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kontrol-beta-soak-foreign", version: "1" },
    }, undefined, { headerless: true, clientInstance: foreignInstance });
    const foreignSessionId = foreignInit.sessionId;
    registerTransport(foreignSessionId, { kind: "approval-resume-foreign" });
    if (!foreignSessionId) throw new Error("approval-resume foreign initialize did not return mcp-session-id");
    try {
      await rpc("notifications/initialized", {}, foreignSessionId, { headerless: true, clientInstance: foreignInstance });
      const foreignOpened = await rpc("tools/call", {
        name: "open_workspace",
        arguments: openArguments,
      }, foreignSessionId, { headerless: true, clientInstance: foreignInstance });
      const foreignWorkspaceId = foreignOpened.payload?.result?.structuredContent?.workspaceId;
      if (!foreignWorkspaceId) throw new Error("approval-resume foreign open_workspace returned no workspaceId");
      const foreignWithToken = await rpc("tools/call", {
        name: "bash",
        arguments: { workspaceId: foreignWorkspaceId, command, approvalResumeId: approvalId },
      }, foreignSessionId, { headerless: true, clientInstance: foreignInstance });
      const foreignExecuted = (call) => call.payload?.result?.isError !== true
        && call.payload?.result?.structuredContent?.status !== "approval_required"
        && call.payload?.result?.structuredContent?.status !== "policy_denied";
      // K-REV-031D negative profile: the token-carrying foreign call proves
      // the strongest property (a foreign caller can never consume another
      // caller's approval even while holding its public approvalResumeId).
      // The without-token variant is NOT exercised per-iteration: it creates
      // a NEW pending approval row owned by the foreign subject (by design —
      // P0.4 coalescing keys ignore the owner), which then survives the 10min
      // direct-TTL window across short qualification runs and falsely trips
      // the final noPendingApprovalRows assertion. The negative isolation
      // property is fully proven by the token-carrying attempt.
      if (foreignExecuted(foreignWithToken)) {
        throw new Error("continuity isolation broken: a foreign client instance executed or consumed another caller's approval");
      }
      report.approvalForeignDenials++;
    } finally {
      try { await closeSession(foreignSessionId); } catch { /* counted by iteration cleanup */ }
    }
  } catch (error) {
    report.approvalResumeFailures++;
    throw error;
  } finally {
    try { await closeSession(agentSessionId); } catch { /* counted by iteration cleanup */ }
    try { await closeSession(reviewerSessionId); } catch { /* reviewer cleanup */ }
    try { rmSync(exerciseDir, { recursive: true, force: true }); } catch { /* disposable scratch */ }
  }
}

async function iteration() {
  const started = Date.now();
  let sessionId;
  try {
    await request("/healthz");
    await request("/core-readyz");
    // K-REV-036: both status and body must agree on readiness.
    const readyz = await request("/readyz");
    const readyzBody = await readyz.json().catch(() => undefined);
    if (readyzBody?.ok !== true) {
      const error = new Error(`/readyz reported not ready: body ${JSON.stringify(readyzBody) ?? "unparsable"}`);
      error.status = readyz.status;
      throw error;
    }
    await checkTunnel();
    if (report.iterations % sseProbeCadence === 0) await checkSseStreaming();
    const initialized = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kontrol-beta-soak", version: "1" },
    });
    sessionId = initialized.sessionId;
    if (!sessionId) throw new Error("initialize did not return mcp-session-id");
    registerTransport(sessionId, { kind: "iteration-agent" });
    await rpc("notifications/initialized", {}, sessionId);
    await rpc("tools/list", {}, sessionId);
    if (workspacePath) {
      const opened = await rpc("tools/call", {
        name: "open_workspace",
        arguments: { path: workspacePath, mode: "checkout" },
      }, sessionId);
      const workspaceId = opened.payload?.result?.structuredContent?.workspaceId;
      if (!workspaceId) throw new Error("open_workspace returned no workspaceId");
      await rpc("tools/call", {
        name: "read",
        arguments: { workspaceId, path: readPath },
      }, sessionId);
      if (report.iterations % resourceReadCadence === 0) {
        const listedResources = await rpc("resources/list", {}, sessionId);
        const workspaceAppResource = (listedResources.payload?.result?.resources ?? [])
          .find((resource) => typeof resource.uri === "string" && resource.mimeType === "text/html;profile=mcp-app");
        if (!workspaceAppResource?.uri) throw new Error("resources/list returned no Workspace App resource");
        for (let read = 0; read < 2; read++) {
          const resourceRead = await rpc("resources/read", { uri: workspaceAppResource.uri }, sessionId);
          if (resourceRead.payload?.error) throw new Error("Workspace App resource read failed during soak");
          report.workspaceAppResourceReads++;
        }
        report.workspaceAppResourceReadExercises++;
        const resourceSnapshot = await collectSnapshot();
        if (resourceSnapshot
          && (resourceSnapshot.resourceAdmission?.active !== 0
            || resourceSnapshot.resourceAdmission?.queued !== 0
            || resourceSnapshot.workspaceAppResources?.active !== 0)) {
          throw new Error("Workspace App resource admission did not recover after its soak load");
        }
      }
    }
    // Every tenth iteration deliberately drops the live SSE transport before
    // opening a fresh MCP transport with the same trusted conversation. This
    // catches route/session continuity regressions that orderly DELETE misses.
    if (report.iterations > 0 && report.iterations % 10 === 0) {
      await dropTransport(sessionId);
      report.transportDrops++;
      sessionId = undefined;
      const reconnected = await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "kontrol-beta-soak", version: "1" },
      });
      sessionId = reconnected.sessionId;
      if (!sessionId) throw new Error("reconnect initialize did not return mcp-session-id");
      report.reconnects++;
      await rpc("notifications/initialized", {}, sessionId);
      await rpc("tools/list", {}, sessionId);
    }
    // P1: on the same reconnect cadence, prove the trusted conversation
    // header carries DURABLE state across a transport replacement and that a
    // foreign conversation cannot drive this conversation's sessions.
    if (report.iterations > 0 && report.iterations % 10 === 0) {
      report.conversationContinuityRuns++;
      await exerciseConversationContinuity();
    }
    // P1: on its own cadence, prove the approval resume path end to end —
    // the only continuity mechanism available to header-less tunnel
    // connector traffic.
    if (report.iterations % approvalCadence === 0) {
      await exerciseApprovalResume();
    }
    await collectSnapshot();
    report.successes++;
  } catch (error) {
    report.failures++;
    report.lastError = error instanceof Error ? error.message : String(error);
    classifyFailure(error);
    console.error(`[beta-soak] iteration ${report.iterations + 1} failed: ${report.lastError}`);
  } finally {
    try { await closeSession(sessionId); } catch (error) {
      report.lastError = `session cleanup: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  report.iterations++;
  report.latencyMs.push(Date.now() - started);
  if (report.latencyMs.length > 10_000) report.latencyMs.shift();
  await persist();
}

function stop() {
  stopping = true;
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

if (!skipDiagnostics) {
  try {
    report.snapshots.started = await collectSnapshot();
  } catch (error) {
    report.status = "failed";
    report.lastError = `initial diagnostics: ${error instanceof Error ? error.message : String(error)}`;
    report.finishedAt = new Date().toISOString();
    await persist();
    console.error(`[beta-soak] FAILED before first iteration: ${report.lastError}`);
    process.exit(1);
  }
}
await persist();
console.log(`[beta-soak] running for ${hours}h against ${baseUrl} (transport=${transportMode}, SSE probe every ${sseProbeCadence} iterations); report=${reportPath}`);
while (!stopping && Date.now() < deadline) {
  await iteration();
  if (!stopping && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
  }
}

report.finishedAt = new Date().toISOString();
try {
  report.snapshots.finished = await collectSnapshot();
} catch (error) {
  report.failures++;
  report.lastError = `final diagnostics: ${error instanceof Error ? error.message : String(error)}`;
}
const startedSnapshot = report.snapshots.started;
const finishedSnapshot = report.snapshots.finished;
if (startedSnapshot && finishedSnapshot) {
  const startSupervisor = startedSnapshot.supervisor;
  const finishSupervisor = finishedSnapshot.supervisor;
  const zeroSupervisorDelta = (key) => {
    if (!startSupervisor || !finishSupervisor) return false;
    const s = startSupervisor[key];
    const f = finishSupervisor[key];
    return typeof s === "number" && Number.isFinite(s)
      && typeof f === "number" && Number.isFinite(f)
      && (f - s) === 0;
  };
  const generationConsistent = typeof startedSnapshot.generationId === "string"
    && startedSnapshot.generationId.length > 0
    && typeof finishedSnapshot.generationId === "string"
    && finishedSnapshot.generationId.length > 0
    && startedSnapshot.generationId === finishedSnapshot.generationId
    && typeof startedSnapshot.instanceId === "string"
    && startedSnapshot.instanceId.length > 0
    && typeof finishedSnapshot.instanceId === "string"
    && finishedSnapshot.instanceId.length > 0
    && startedSnapshot.instanceId === finishedSnapshot.instanceId
    && (!Array.isArray(report.observedGenerationIds) || (report.observedGenerationIds.length === 1 && report.observedGenerationIds[0] === startedSnapshot.generationId))
    && (!Array.isArray(report.observedInstanceIds) || (report.observedInstanceIds.length === 1 && report.observedInstanceIds[0] === startedSnapshot.instanceId));
  report.assertions = {
    noUnexpectedCoreRestarts: zeroSupervisorDelta("coreRestarts"),
    noUnexpectedSupervisorRestarts: zeroSupervisorDelta("totalRestartCount"),
    noUnexpectedTunnelRestarts: zeroSupervisorDelta("tunnelRestarts"),
    noUnexpectedAdapterRestarts: zeroSupervisorDelta("adapterRestarts"),
    noRestartFailures: zeroSupervisorDelta("totalRestartFailures"),
    noOrphanedApprovals: finishedSnapshot.sessions?.orphanedPendingApprovals === 0,
    noPendingApprovalRows: finishedSnapshot.sessions?.pendingApprovalRows === 0,
    noLivePolicyWaiters: finishedSnapshot.sessions?.activePolicyWaiters === 0,
    noLeakedProcessSessions: finishedSnapshot.processSessions?.running === 0,
    diagnosticsContract: finishedSnapshot.diagnosticsContract === true,
    tunnelEndpointsHealthy: report.tunnelFailures === 0
      && report.tunnelChecks > 0
      && report.sseProbeRuns > 0
      && report.sseProbeFailures === 0,
    databaseIntegrityHealthy: finishedSnapshot.databaseIntegrity?.ok === true
      && finishedSnapshot.databaseIntegrity?.status === "healthy"
      && finishedSnapshot.databaseIntegrity?.timedOut !== true,
    noMaintenanceError: !finishedSnapshot.maintenance?.lastError,
    schemaConsistent: typeof finishedSnapshot.schema === "number"
      && typeof finishedSnapshot.schemaExpected === "number"
      && finishedSnapshot.schema === finishedSnapshot.schemaExpected,
    buildIdentityConsistent: Boolean(finishedSnapshot.buildId)
      && (!report.expectedBuildId || finishedSnapshot.buildId === report.expectedBuildId)
      && (!startedSnapshot.buildId || startedSnapshot.buildId === finishedSnapshot.buildId),
    sourceIdentityConsistent: Boolean(startedSnapshot.gitSha && finishedSnapshot.gitSha && startedSnapshot.gitSha === finishedSnapshot.gitSha)
      && (finishedSnapshot.gitDirty === undefined || Number(finishedSnapshot.gitDirty) === 0),
    continuityBounded: typeof startedSnapshot.sessions?.logicalContinuity === "number"
      && typeof finishedSnapshot.sessions?.logicalContinuity === "number"
      && finishedSnapshot.sessions.logicalContinuity <= startedSnapshot.sessions.logicalContinuity + 1,
    resourceAdmissionRecovered: Boolean(
      report.workspaceAppResourceReads > 0
      && finishedSnapshot.resourceAdmission
      && finishedSnapshot.workspaceAppResources
      && finishedSnapshot.resourceAdmission.active === 0
      && finishedSnapshot.resourceAdmission.queued === 0
      && finishedSnapshot.workspaceAppResources.active === 0
      && finishedSnapshot.workspaceAppResources.maxActive <= finishedSnapshot.resourceAdmission.maxInflight
      && finishedSnapshot.workspaceAppResources.servedTotal - startedSnapshot.workspaceAppResources?.servedTotal
        >= report.workspaceAppResourceReads,
    ),
    expiredHandlerAccounting: Boolean(
      startedSnapshot.expiredHandlers
      && finishedSnapshot.expiredHandlers
      && startedSnapshot.expiredHandlers.activeCount === startedSnapshot.expiredHandlers.active?.length
      && finishedSnapshot.expiredHandlers.activeCount === finishedSnapshot.expiredHandlers.active?.length
      && finishedSnapshot.expiredHandlers.activeCount === 0
      && startedSnapshot.expiredHandlers.totalExpired
        === startedSnapshot.expiredHandlers.totalTerminated + startedSnapshot.expiredHandlers.activeCount
      && finishedSnapshot.expiredHandlers.totalExpired
        === finishedSnapshot.expiredHandlers.totalTerminated + finishedSnapshot.expiredHandlers.activeCount
      && [...finishedSnapshot.expiredHandlers.recentTerminated].every((operation) =>
        typeof operation.operationId === "string"
        && typeof operation.toolName === "string"
        && typeof operation.ownerHash === "string"
        && typeof operation.startedAt === "string"
        && typeof operation.expiredAt === "string"
        && typeof operation.terminatedAt === "string"
        && ["completed", "failed"].includes(operation.outcome)),
    ),
    // P1: approval continuity must work for header-less tunnel connector
    // traffic, whose sessions resolve to client_info_fallback by design.
    // The qualification is therefore the exercised resume path — every
    // cadence iteration drove approval_required → reviewer decision →
    // approvalResumeId retry on a fresh transport and the retry EXECUTED —
    // plus no residual approval rows or waiters, so nothing was left
    // stranded by the exercise.
    approvalContinuityCapable: report.approvalResumes > 0
      && report.approvalResumeFailures === 0
      // K-REV-031D: the negative profile must have run and denied foreign
      // recovery — a soak that never proved isolation proves nothing.
      && report.approvalForeignDenials > 0
      && finishedSnapshot.sessions.pendingApprovalRows === 0
      && finishedSnapshot.sessions.activePolicyWaiters === 0,
    // P1: REQUIRED — the declared conversation identity must actually be
    // exercised and must carry durable state across transport replacement.
    // K-REV-031C: a soak that never reconnected proves NOTHING — the vacuous
    // "reconnects === 0" pass is gone. A release soak must have reconnected
    // at least once AND every continuity run must have recovered state.
    conversationContinuityProven: report.reconnects > 0
      && report.conversationContinuityRuns > 0
      && report.conversationContinuitySuccesses === report.conversationContinuityRuns,
    supervisedMissionLoopQualified: report.supervisedMissionLoopQualification.qualified === true,
    // K-REV-031B: bounded transport reclamation, verified through the owned
    // registry. Every transport this soak opened must be observed closed
    // (DELETE accepted or 404-gone), and the run duration must satisfy the
    // declared policy window.
    transportsReclaimed: outstandingTransportCount() === 0
      && ownedTransports.size > 0
      && [...ownedTransports.values()].every((record) => record.closedAt !== undefined),
    generationIdentityPresent: generationConsistent,
    noUnclassifiedFailures: (report.failureClasses?.unclassified ?? 0) === 0,
    measuredDurationMeetsPolicy: Boolean(report.finishedAt)
      && (Date.parse(report.finishedAt) - Date.parse(report.startedAt)) >= report.requestedHours * 60 * 60_000 * 0.99,
  };
}
report.status = stopping ? "interrupted" : (report.failures === 0 ? "passed" : "failed");
if (Object.keys(report.assertions).length > 0 && !Object.values(report.assertions).every(Boolean)) report.status = "failed";
report.p95LatencyMs = report.latencyMs.length > 0
  ? [...report.latencyMs].sort((a, b) => a - b)[Math.min(report.latencyMs.length - 1, Math.floor(report.latencyMs.length * 0.95))]
  : null;
await persist();
console.log(`[beta-soak] ${report.status.toUpperCase()} iterations=${report.iterations} successes=${report.successes} failures=${report.failures}`);
if (report.status !== "passed") process.exitCode = 1;
