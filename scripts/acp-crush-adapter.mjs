#!/usr/bin/env node
// acp-crush-adapter.mjs
//
// ACP HTTP adapter that exposes the CRUSH CLI as an ACP-style HTTP
// endpoint. Kontrol dispatches work to it via POST /runs. The adapter
// spawns the coding agent, captures its output, and reports lifecycle
// events back to Kontrol.
//
// Usage:
//   node scripts/acp-crush-adapter.mjs
//
// Required env:
//   KONTROL_ACP_AGENT_SECRET: agent secret for registration/heartbeat
//   KONTROL_ACP_ADAPTER_SECRET: adapter secret for incoming /runs auth
//
// Optional:
//   CRUSH_BIN: path to the CRUSH CLI runner (used when ACP_AGENT_BIN=crush;
//              default: crush from PATH)
//   AGENT_CWD: fallback cwd only used if NO workspace_root is supplied AND the
//              registration is a smoke test. Real dispatches REQUIRE a valid
//              workspace_root (fail-closed, see validateWorkspaceRoot).

import { readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { signWorkerToken, TOKEN_TTL_MS } from "./lib/acp-worker-token.mjs";
import { clearAgentIdentity, identityHeaders, loadAgentIdentity, saveAgentIdentity } from "./lib/acp-agent-identity.mjs";
import { readJsonBody, truncateUtf8Tail, writeAdapterError } from "./lib/adapter-http.mjs";
import { adapterStatePath, atomicWriteJson, prepareOwnedChild, processStartToken, reconcileOwnedProcesses, terminateProcessGroup, writeOwnedStdinFile } from "./lib/managed-agent-process.mjs";
import { applyWorkspaceLeaseRenewal, workspaceLeaseDeadline, workspaceLeaseDeadlineReached } from "./lib/workspace-lease.mjs";
import { acknowledgeAdapterDispatchReceipt, adapterDispatchFingerprint, findAdapterDispatchReceipt, isTerminalAdapterDispatchStatus, loadAdapterDispatchReceipts, reconcileAdapterDispatchReceipts, recordAdapterDispatchReceipt } from "./lib/adapter-dispatch-receipts.mjs";
import { canonicalizeWorkerExecutionAffinity, checkRequiredExecutionAffinity } from "./lib/execution-identity.mjs";
const readOnlyModuleUrl = process.env.KONTROL_ARTIFACT_PATH
  ? pathToFileURL(resolve(process.env.KONTROL_ARTIFACT_PATH, "read-only-execution.mjs"))
  : new URL("./lib/read-only-execution.mjs", import.meta.url);
const readOnlyExecutionModule = await import(readOnlyModuleUrl);
const {
  buildReadOnlySandboxCommand,
  probeReadOnlyExecutionSandbox,
  readOnlyWorkerEnvironment,
  resolveExecutablePath,
  validateReadOnlyDispatchRequest,
} = readOnlyExecutionModule;

const KONTROL_ACP_URL = process.env.KONTROL_ACP_URL || "http://127.0.0.1:7676/acp";

/**
 * K-REV-076 / K-REV-080: Resolve and validate the Kontrol MCP endpoint for
 * CRUSH worker control shells. Prefers an explicit `KONTROL_MCP_URL`, otherwise
 * derives `/mcp` canonically from an explicit `KONTROL_ACP_URL`, rejects
 * embedded credentials, fragments, query strings, and unsupported paths, and
 * never silently defaults an unconfigured isolated instance to production.
 */
export function resolveCrushMcpUrl({
  mcpUrl = process.env.KONTROL_MCP_URL,
  acpUrl = process.env.KONTROL_ACP_URL,
} = {}) {
  const validateSafeUrl = (raw, label) => {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid ${label}: value is not a valid URL.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Invalid ${label} protocol "${parsed.protocol}"; expected http: or https:.`);
    }
    if (parsed.username || parsed.password) {
      throw new Error(`Invalid ${label}: embedded URL credentials are forbidden.`);
    }
    if (parsed.hash) {
      throw new Error(`Invalid ${label}: URL fragments are forbidden.`);
    }
    if (parsed.search) {
      throw new Error(`Invalid ${label}: URL query parameters are forbidden.`);
    }
    return parsed;
  };

  const explicit = typeof mcpUrl === "string" ? mcpUrl.trim() : "";
  if (explicit) {
    const parsed = validateSafeUrl(explicit, "KONTROL_MCP_URL");
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    if (!normalizedPath.endsWith("/mcp")) {
      throw new Error(`Invalid KONTROL_MCP_URL path "${parsed.pathname}"; expected a path ending in /mcp.`);
    }
    parsed.pathname = normalizedPath;
    return parsed.toString().replace(/\/$/, "");
  }

  const fallbackAcp = typeof acpUrl === "string" ? acpUrl.trim() : "";
  if (!fallbackAcp) {
    throw new Error("Missing Kontrol MCP endpoint: configure KONTROL_MCP_URL or KONTROL_ACP_URL explicitly.");
  }
  const parsedAcp = validateSafeUrl(fallbackAcp, "KONTROL_ACP_URL");
  const normalizedPath = parsedAcp.pathname.replace(/\/+$/, "");
  if (normalizedPath.endsWith("/acp")) {
    parsedAcp.pathname = `${normalizedPath.slice(0, -4)}/mcp`;
  } else if (normalizedPath === "" || normalizedPath === "/") {
    parsedAcp.pathname = "/mcp";
  } else {
    throw new Error(`Invalid KONTROL_ACP_URL path "${parsedAcp.pathname}"; expected a path ending in /acp or /.`);
  }
  return parsedAcp.toString().replace(/\/$/, "");
}

/**
 * K-REV-080: Guarded pre-spawn launch preparation lifecycle.
 * Validates the MCP endpoint BEFORE issuing any worker-control credential, and
 * guarantees temporary credential cleanup on any launch-prep or receipt-write
 * failure before child process ownership is established.
 */
export async function prepareGuardedCrushLaunch({
  run,
  endpointEnv = process.env,
  needsWorkerControl = Boolean(run?.workSessionId),
  prepareCredential = () => prepareWorkerControlCredential(run),
  buildLaunch = () => buildAgentLaunch(run),
  persistReceipt = async () => undefined,
  cleanupCredential = () => cleanupWorkerControlCredential(run),
}) {
  if (needsWorkerControl) {
    run.resolvedMcpUrl = resolveCrushMcpUrl({
      mcpUrl: endpointEnv.KONTROL_MCP_URL,
      acpUrl: endpointEnv.KONTROL_ACP_URL,
    });
  }
  try {
    if (needsWorkerControl) {
      prepareCredential();
    }
    const agentLaunch = buildLaunch();
    await persistReceipt(agentLaunch);
    return agentLaunch;
  } catch (error) {
    cleanupCredential();
    throw error;
  }
}
const AGENT_SECRET = process.env.KONTROL_ACP_AGENT_SECRET;
const ADAPTER_SECRET = process.env.KONTROL_ACP_ADAPTER_SECRET;
const AGENT_BIN = (process.env.ACP_AGENT_BIN || "crush").toLowerCase();
if (AGENT_BIN !== "crush") {
  throw new Error(
    `Unsupported ACP_AGENT_BIN=${AGENT_BIN}. This HTTP adapter only wraps the CRUSH CLI. ` +
    "Hermes must be integrated through its native `hermes acp` stdio server, not this subprocess adapter.",
  );
}
const CRUSH_BIN = process.env.CRUSH_BIN || "crush";
// Fallback cwd ONLY used when a dispatch carries no workspace_root at all (which
// Kontrol does not normally send — it always passes workspace_root). Kept for
// the synthetic smoke path. Never substituted for an invalid/mismatched root:
// a bad root is rejected (P0 #6), it is not redirected to another repo.
const AGENT_CWD = process.env.AGENT_CWD || process.cwd();
export const REGISTERED_AGENT_NAME = "cli-coding-agent";
export const SMOKE_LIFECYCLE_EVENTS = ["started", "completed"];
const HEARTBEAT_INTERVAL_MS = 55_000;
// Per-run heartbeat to Kontrol while a worker is active. Keeps the worker
// lease (workerLeaseUntil) alive so the durable Ralphie form survives a
// worker that blocks inside await_review_feedback for longer than the
// lease window. Cleared on spawn error / process exit.
const RUN_HEARTBEAT_MS = 10_000;
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const REPLAY_STORE_PATH = process.env.ACP_ADAPTER_REPLAY_STORE || adapterStatePath("crush", "replay.json");
const DISPATCH_RECEIPTS_PATH = process.env.KONTROL_CRUSH_DISPATCH_RECEIPTS || adapterStatePath("crush", "dispatch-receipts.json");
const OWNED_PROCESSES_PATH = process.env.KONTROL_CRUSH_OWNED_PROCESSES
  || process.env.KONTROL_ACP_OWNED_PROCESSES
  || adapterStatePath("crush", "owned-processes.json");
const STDIN_FILES_DIR = process.env.KONTROL_CRUSH_STDIN_DIR
  || join(dirname(OWNED_PROCESSES_PATH), "stdin-files");
export const OUTPUT_TAIL_BYTES = 64 * 1024;
/** @deprecated Protocol budgets are bytes; retained for adapter compatibility. */
export const OUTPUT_TAIL_CHARS = OUTPUT_TAIL_BYTES;
// Telemetry stays bounded to a tail, but the authoritative final result gets
// its own larger budget so an expanded completion summary is not lost.
export const FINAL_OUTPUT_BYTES = 2 * 1024 * 1024;
/** @deprecated Protocol budgets are bytes; retained for adapter compatibility. */
export const FINAL_OUTPUT_CHARS = FINAL_OUTPUT_BYTES;

// Dedicated port variable — must NOT share the generic PORT that kontrol
// server reads, or the adapter collides with :7676 on boot.
const ADAPTER_PORT = parseInt(process.env.ACP_ADAPTER_PORT || "9877", 10);
const ADAPTER_HOST = process.env.ACP_ADAPTER_HOST || "127.0.0.1";

// NOTE: the "secret required" guard lives inside main() so this module can be
// imported for unit tests without KONTROL_ACP_* secrets present.
if (process.argv.includes("--validate-imports")) {
  console.log("[adapter] import validation ok");
  process.exit(0);
}

// Runner registry
const activeProcesses = new Map(); // pid -> { child, run }
const activeBySession = new Map(); // workSessionId -> run
const replayByDispatchKey = new Map(); // `${devRunId}:${continuationId}` -> accepted response
const dispatchReceipts = new Map();
const ownedProcesses = new Map(); // remoteRunId -> durable detached-child identity
let agentIdentity = null;
let shuttingDown = false;
function readAdapterBuildIdentity() {
  const artifactRoot = process.env.KONTROL_ARTIFACT_PATH
    ? resolve(process.env.KONTROL_ARTIFACT_PATH)
    : resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const metaPath = join(artifactRoot, "build-meta.json");
  try {
    if (existsSync(metaPath)) {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta && typeof meta.buildId === "string" && meta.buildId.length > 0) {
        return {
          buildId: meta.buildId,
          contentSha256: typeof meta.contentSha256 === "string" ? meta.contentSha256 : undefined,
          artifactPath: artifactRoot,
        };
      }
    }
  } catch {
    // Fall back to environment or unreleased_checkout below.
  }
  return {
    buildId: process.env.KONTROL_EXPECTED_BUILD_ID || "unreleased_checkout",
    contentSha256: undefined,
    artifactPath: process.env.KONTROL_ARTIFACT_PATH ? resolve(process.env.KONTROL_ARTIFACT_PATH) : undefined,
  };
}
const adapterBuildIdentity = readAdapterBuildIdentity();
const adapterGenerationId = process.env.KONTROL_LAUNCH_GENERATION_ID
  || (adapterBuildIdentity.buildId !== "unreleased_checkout" ? adapterBuildIdentity.buildId : undefined)
  || "unknown";
const TERMINAL_REPLAY_STATUSES = new Set(["completed", "failed", "failed_protocol", "cancelled", "rejected", "unstarted"]);
let reconciliationComplete = false;
let orphanProcessesTerminated = 0;

async function main() {
  if (!AGENT_SECRET) {
    console.error("[adapter] ERROR: KONTROL_ACP_AGENT_SECRET is required");
    process.exit(1);
  }
  if (!ADAPTER_SECRET) {
    console.error("[adapter] ERROR: KONTROL_ACP_ADAPTER_SECRET is required");
    process.exit(1);
  }
  const reconciliation = await reconcileOwnedProcesses(OWNED_PROCESSES_PATH, "adapter", { stdinDir: STDIN_FILES_DIR });
  orphanProcessesTerminated = reconciliation.terminated;
  reconciliationComplete = true;
  for (const [key, receipt] of await loadAdapterDispatchReceipts(DISPATCH_RECEIPTS_PATH)) dispatchReceipts.set(key, receipt);
  await loadReplayStore();
  const launchRecovery = await reconcileAdapterDispatchReceipts(DISPATCH_RECEIPTS_PATH, dispatchReceipts, reconciliation.records);
  for (const { receipt, status } of launchRecovery) {
    updateReplayReceipt(receipt.key, receipt.remoteRunId, status, {
      authoritativelyUnstarted: receipt.authoritativelyUnstarted,
      error: receipt.lastError,
    });
  }
  const recoveredRuns = reconciliation.records.filter((record) => record?.dispatchIdempotencyKey && record?.kontrolRunId
    && findAdapterDispatchReceipt(dispatchReceipts, record.dispatchIdempotencyKey)?.status !== "unstarted");
  for (const record of recoveredRuns) {
    const prior = replayByDispatchKey.get(record.dispatchIdempotencyKey);
    const receipt = findAdapterDispatchReceipt(dispatchReceipts, record.dispatchIdempotencyKey);
    const priorStatus = prior?.status ?? prior?.response?.status ?? receipt?.status;
    if (!TERMINAL_REPLAY_STATUSES.has(priorStatus)) {
      const error = "Adapter restarted and confirmed its detached CRUSH worker stopped before a terminal result was recorded.";
      if (prior) updateReplayReceipt(record.dispatchIdempotencyKey, record.remoteRunId, "failed", { error });
      else replayByDispatchKey.set(record.dispatchIdempotencyKey, {
        response: {
          run_id: record.remoteRunId,
          remote_run_id: record.remoteRunId,
          accepted: true,
          status: "failed",
          dispatch_idempotency_key: record.dispatchIdempotencyKey,
        },
        status: "failed",
        createdAt: receipt?.createdAt ?? Date.now(),
        requestFingerprint: receipt?.requestFingerprint ?? record.requestFingerprint,
      });
      await recordAdapterDispatchReceipt(DISPATCH_RECEIPTS_PATH, dispatchReceipts, record.dispatchIdempotencyKey, record.remoteRunId, "failed", {
        requestFingerprint: receipt?.requestFingerprint ?? record.requestFingerprint,
        workSessionId: receipt?.workSessionId ?? record.workSessionId,
        workspaceSessionId: receipt?.workspaceSessionId ?? record.workspaceSessionId,
        agentId: receipt?.agentId ?? record.agentId,
        attemptNumber: receipt?.attemptNumber ?? record.attemptNumber,
        lastError: error,
      });
    }
  }
  await saveReplayStore();
  agentIdentity = await registerAgent();
  for (const record of recoveredRuns) await reportRecoveredRun(record);
  startHeartbeat();

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error("[adapter] request error:", err);
      try { writeAdapterError(res, err); } catch { /* ignore */ }
    });
  });
  server.listen(ADAPTER_PORT, ADAPTER_HOST, () => {
    console.log(`[adapter] listening on ${ADAPTER_HOST}:${ADAPTER_PORT}`);
  });
}

async function registerAgent() {
  // withRetry returns a boolean (fire-and-forget), but registration needs the
  // actual Response to read the created agent id — so fetch directly here,
  // retrying transient network errors (e.g. ECONNREFUSED while kontrol-core
  // finishes binding on a simultaneous systemd target start).
  let identity = agentIdentity || await loadAgentIdentity(REGISTERED_AGENT_NAME);
  let lastErr = "";
  for (let i = 0; i < 15; i++) {
    let res;
    try {
      res = await fetch(`${KONTROL_ACP_URL}/agents/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${AGENT_SECRET}`, ...identityHeaders(identity) },
        body: JSON.stringify({
          name: REGISTERED_AGENT_NAME,
          url: `http://${ADAPTER_HOST}:${ADAPTER_PORT}`,
          description: `ACP adapter wrapping the ${AGENT_BIN} coding agent`,
          role: "agent",
          capabilities: ["file-read", "file-write", "shell", "submit-review", "worker-messaging", "sync-reply", "completion:server_managed", "scheduled:read_only_audit", `agent:${AGENT_BIN}`],
          ttlSeconds: Math.max(60, Math.floor(HEARTBEAT_INTERVAL_MS / 1000) + 30),
          runtimeMetadata: (() => {
            const crushIdentity = resolveCrushExecutionIdentity();
            return {
              adapter: "crush",
              adapterGeneration: adapterGenerationId,
              adapterBuildId: adapterBuildIdentity.buildId,
              ...(adapterBuildIdentity.contentSha256 ? { adapterContentSha256: adapterBuildIdentity.contentSha256 } : {}),
              ...(adapterBuildIdentity.artifactPath ? { adapterArtifactPath: adapterBuildIdentity.artifactPath } : {}),
              runtimeGeneration: crushIdentity.runtimeGeneration,
              ...(crushIdentity.provider ? { provider: crushIdentity.provider } : {}),
              ...(crushIdentity.model ? { model: crushIdentity.model } : {}),
              ...(crushIdentity.providerGeneration ? { providerGeneration: crushIdentity.providerGeneration } : {}),
              ...(crushIdentity.providerConfigSha256 ? { providerConfigSha256: crushIdentity.providerConfigSha256 } : {}),
            };
          })(),
        }),
      });
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      console.warn(`[adapter] register attempt ${i + 1} network error: ${lastErr}`);
      await sleep(Math.min(500 * (i + 1), 3000));
      continue;
    }
    if (res.ok) {
      const json = await res.json();
      const credential = typeof json.agentCredential === "string" ? json.agentCredential : identity?.agentCredential;
      if (typeof json.id !== "string" || !credential) throw new Error("registration response did not include a usable agent identity");
      const next = { agentId: json.id, agentCredential: credential };
      await saveAgentIdentity(REGISTERED_AGENT_NAME, next);
      console.log(`[adapter] registered as ${json.name} (id=${json.id})`);
      return next;
    }
    lastErr = await res.text().catch(() => "");
    if (res.status === 404 && identity) {
      await clearAgentIdentity(REGISTERED_AGENT_NAME);
      identity = undefined;
      agentIdentity = null;
      continue;
    }
    console.warn(`[adapter] register attempt ${i + 1} failed (${res.status}): ${lastErr}`);
    await sleep(Math.min(1000 * (i + 1), 3000));
  }
  throw new Error(`Registration failed: ${lastErr}`);
}

function startHeartbeat() {
  const tick = async () => {
    if (shuttingDown) return;
    try {
      const res = await fetch(`${KONTROL_ACP_URL}/agents/${agentIdentity?.agentId}/heartbeat`, {
        method: "POST",
        headers: { authorization: `Bearer ${AGENT_SECRET}`, ...identityHeaders(agentIdentity) },
      });
      if (res.status === 404) {
        console.warn("[adapter] heartbeat 404 — re-registering");
        agentIdentity = null;
        agentIdentity = await registerAgent();
      }
    } catch (err) {
      console.warn("[adapter] heartbeat failed:", err.message);
    }
  };
  setInterval(tick, HEARTBEAT_INTERVAL_MS);
}

async function handleRequest(req, res) {
  const url = req.url || "";
  const method = req.method || "";

  if (url === "/health" && method === "GET") {
    const ready = reconciliationComplete && !shuttingDown;
    const executableAvailable = Boolean(resolveExecutablePath(CRUSH_BIN));
    // Confinement is enforced by Bubblewrap alone (buildReadOnlySandboxCommand
    // never executes prlimit); gating availability on prlimit refused real
    // confinement on hosts without util-linux's prlimit installed.
    const confinementAvailable = Boolean(resolveExecutablePath("bwrap"));
    const crushHealthIdentity = resolveCrushExecutionIdentity();
    return writeJson(res, ready ? 200 : 503, {
      ok: ready,
      ready,
      lifecycle: ready ? "READY" : "STARTING_RECONCILIATION",
      reconciled: reconciliationComplete,
      orphanProcessesTerminated,
      workers: activeProcesses.size,
      generationId: adapterGenerationId,
      buildId: adapterBuildIdentity.buildId,
      ...(adapterBuildIdentity.contentSha256 ? { contentSha256: adapterBuildIdentity.contentSha256 } : {}),
      ...(adapterBuildIdentity.artifactPath ? { artifactPath: adapterBuildIdentity.artifactPath } : {}),
      executionIdentity: {
        ...(agentIdentity?.agentId ? { agent_id: agentIdentity.agentId } : {}),
        runtime_instance_id: adapterRuntimeInstanceId,
        adapter: "crush",
        adapter_generation: adapterGenerationId,
        adapter_build_id: adapterBuildIdentity.buildId,
        ...(adapterBuildIdentity.contentSha256 ? { adapter_content_sha256: adapterBuildIdentity.contentSha256 } : {}),
        ...(crushHealthIdentity.provider ? { provider: crushHealthIdentity.provider } : {}),
        ...(crushHealthIdentity.model ? { model: crushHealthIdentity.model } : {}),
        ...(crushHealthIdentity.providerConfigSha256 ? { provider_config_sha256: crushHealthIdentity.providerConfigSha256 } : {}),
        ...(crushHealthIdentity.providerGeneration ? { provider_generation: crushHealthIdentity.providerGeneration } : {}),
      },
      executionCapabilities: {
        read_only_audit: {
          supported: true,
          grantPolicy: "kontrol_signed_attempt_bound",
          confinementAvailable,
          executableAvailable,
          cliInputContract: "crush_positional_instruction_plus_stdin_v1",
          networkPolicies: ["disabled", "host"],
        },
      },
    });
  }

  if (url === "/runs" && method === "POST") {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${ADAPTER_SECRET}`) {
      console.warn(`[/runs] unauthorized adapter secret`);
      return res.writeHead(401).end(JSON.stringify({ error: { code: "unauthorized", message: "invalid adapter secret" } }));
    }
    const body = await readJsonBody(req);
    return handleRunRequest(req, res, body);
  }

  const dispatchLookupMatch = url.match(/^\/runs\/by-dispatch-id\/([^/]+)$/);
  if (dispatchLookupMatch && method === "GET") {
    if ((req.headers.authorization || "") !== `Bearer ${ADAPTER_SECRET}`) {
      return writeJson(res, 401, { error: { code: "unauthorized" } });
    }
    const key = decodeURIComponent(dispatchLookupMatch[1]);
    const active = [...activeProcesses.values()].find(({ run }) => run.dispatchIdempotencyKey === key)?.run;
    const replay = replayByDispatchKey.get(key);
    const response = active
      ? {
        run_id: active.remoteRunId,
        remote_run_id: active.remoteRunId,
        accepted: active.launchState === "running",
        status: active.launchState === "running" ? "running" : "uncertain",
        dispatch_idempotency_key: key,
        ...(active.readOnlyExecutionReceipt ? { execution_receipt: active.readOnlyExecutionReceipt } : {}),
      }
      : replay?.response;
    if (response?.run_id || response?.remote_run_id) {
      return writeJson(res, 200, {
        ...response,
        accepted: response.accepted === true,
        status: response.status === "dispatching" ? "uncertain" : response.status,
        dispatch_idempotency_key: response.dispatch_idempotency_key ?? key,
        ...(response.authoritatively_unstarted === true || response.status === "unstarted"
          ? { authoritatively_unstarted: true }
          : {}),
        ...(!response.execution_receipt && receipt?.executionReceipt ? { execution_receipt: receipt.executionReceipt } : {}),
      });
    }
    return writeJson(res, 404, { error: { code: "not_found", message: "dispatch key has no authoritative accepted run" } });
  }

  const cancelMatch = url.match(/^\/runs\/([^/]+)\/cancel$/);
  if (cancelMatch && method === "POST") {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${ADAPTER_SECRET}`) {
      return res.writeHead(401).end(JSON.stringify({ error: { code: "unauthorized", message: "invalid adapter secret" } }));
    }
    const remoteRunId = decodeURIComponent(cancelMatch[1]);
    const cancelled = cancelActiveRun(remoteRunId, "cancelled by Kontrol");
    if (!cancelled) {
      return writeJson(res, 404, { error: { code: "not_found", message: `active run not found: ${remoteRunId}` } });
    }
    return writeJson(res, 202, { run_id: remoteRunId, status: "cancelled" });
  }

  // Event reporting endpoint (Kontrol calls this for terminal events)
  const eventMatch = url.match(/^\/runs\/([^/]+)\/events$/);
  if (eventMatch && method === "POST") {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${AGENT_SECRET}`) {
      return res.writeHead(401).end();
    }
    return res.writeHead(202).end();
  }

  return res.writeHead(404).end(JSON.stringify({ error: { code: "not_found" } }));
}

async function handleRunRequest(req, res, body) {
  const requestFingerprint = adapterDispatchFingerprint(body);
  const devRunId = body.parent_run_id || body.run_id || `dev_${randomUUID()}`;
  const workspaceSessionId = body.workspace_session_id;
  // The Kontrol-owned work session (review/work-session) id. This is what binds
  // the worker to a specific review — distinct from workspace_session_id.
  const workSessionId = body.session_id;
  const agentId = body.agent_id;
  const continuationId = body.continuation_id;
  const task = extractTask(body.input);
  const token = body.token;
  const mode = body.mode;
  const workspaceRootRaw = body.workspace_root;
  const dispatchKey = typeof body.dispatch_idempotency_key === "string" && body.dispatch_idempotency_key.length > 0
    ? body.dispatch_idempotency_key
    : continuationId ? `${devRunId}:${continuationId}` : undefined;
  const smokeTest = body.smoke_test === true || body?.metadata?.kontrol_smoke_test === true;

  if (!smokeTest && !task.trim()) {
    return writeJson(res, 400, { error: { code: "invalid_task", message: "ACP task must be non-empty" } });
  }

  console.log(`[/runs] dispatch runId=${devRunId} ws=${workspaceSessionId} wss=${workSessionId} taskBytes=${Buffer.byteLength(task, "utf8")}`);

  if (dispatchKey) {
    pruneReplayStore();
    const replay = replayByDispatchKey.get(dispatchKey);
    const receipt = findAdapterDispatchReceipt(dispatchReceipts, dispatchKey);
    if (replay || receipt) {
      const priorFingerprint = receipt?.requestFingerprint ?? replay?.requestFingerprint;
      if (!priorFingerprint || priorFingerprint !== requestFingerprint) {
        return writeJson(res, 409, { error: { code: priorFingerprint ? "dispatch_idempotency_conflict" : "dispatch_fingerprint_unavailable", message: "The original dispatch key is already bound to different or unverifiable request content." } });
      }
      const response = replay?.response ?? {
        run_id: receipt.remoteRunId,
        remote_run_id: receipt.remoteRunId,
        accepted: !["dispatching", "unstarted"].includes(receipt.status),
        status: receipt.status,
        dispatch_idempotency_key: dispatchKey,
        ...(receipt.authoritativelyUnstarted ? { authoritatively_unstarted: true } : {}),
      };
      return writeJson(res, 202, {
        ...response,
        ...(!response.execution_receipt && receipt?.executionReceipt ? { execution_receipt: receipt.executionReceipt } : {}),
        replayed: true,
      });
    }
  }

  // Idempotent reject on duplicate work session or active predecessor attempt
  if (workSessionId && activeBySession.has(workSessionId)) {
    const existing = activeBySession.get(workSessionId);
    const sameDispatchKey = Boolean(dispatchKey && existing.dispatchIdempotencyKey === dispatchKey);
    if (!sameDispatchKey) {
      // A new continuation attempt arrived while the predecessor attempt is
      // still active. Because this request has not been registered in
      // dispatchReceipts and has not spawned any child process, it is
      // authoritatively unstarted.
      return writeJson(res, 409, {
        error: {
          code: "source_attempt_active",
          message: "A prior worker attempt is still active for this work session",
        },
        work_session_id: workSessionId,
        active_remote_run_id: existing.remoteRunId,
        active_attempt_number: existing.attemptNumber,
        active_dispatch_idempotency_key: existing.dispatchIdempotencyKey,
        authoritatively_unstarted: true,
        run_id: existing.remoteRunId,
        remote_run_id: existing.remoteRunId,
        dispatch_idempotency_key: existing.dispatchIdempotencyKey,
      });
    }
    return writeJson(res, 409, {
      error: { code: "duplicate_session", message: "A worker is already running for this work session" },
      run_id: existing.remoteRunId,
      remote_run_id: existing.remoteRunId,
      work_session_id: workSessionId,
      dispatch_idempotency_key: existing.dispatchIdempotencyKey,
    });
  }

  const run = {
    remoteRunId: "crush_" + randomUUID().slice(0, 8),
    devRunId,
    workspaceSessionId,
    workSessionId,
    agentId,
    continuationId,
    dispatchIdempotencyKey: dispatchKey,
    launchState: "dispatching",
    workspaceRoot: null, // set below; validateWorkspaceRoot throws on bad input
    task,
    mode,
    token,
    workspaceLeaseNonce: body.workspace_lease_nonce,
    workspaceLeaseExpiresAt: body.workspace_lease_expires_at,
    workspaceLeaseDeadlineAt: workspaceLeaseDeadline(body.workspace_lease_expires_at),
    attemptNumber: body.attempt_number,
    requestFingerprint,
    startedAt: Date.now(),
    finalized: false,
    stdout: "",
    stderr: "",
    finalOutput: "",
    lastActivityAt: Date.now(), // P2 #27: output liveness for the stuck-process detector
    sendChain: Promise.resolve(),
    outputBuffers: new Map(),
    outputTimers: new Map(),
    syntheticSmoke: false,
    eventSequence: 0,
    deliveryQueue: [],
  };

  if (smokeTest) {
    // Synthetic smoke: never spawns a real process, so no workspace root is
    // required. Validate (best-effort) if one was supplied, else use AGENT_CWD.
    try {
      run.workspaceRoot = await validateWorkspaceRoot(workspaceRootRaw);
    } catch {
      run.workspaceRoot = AGENT_CWD;
    }
    run.remoteRunId = "smoke_" + randomUUID().slice(0, 8);
    run.stdout = "KONTROL_ADAPTER_SMOKE_OK";
    // A smoke request exercises the same lifecycle reporting path as a real
    // dispatch. It is synthetic, so it is not put into the terminal spool and
    // has no retry backoff when the supplied parent run is only a probe id.
    run.syntheticSmoke = true;
    for (const lifecycle of SMOKE_LIFECYCLE_EVENTS) await reportEvent(run, lifecycle);
    run.finalized = true;
    console.log(`[run ${run.remoteRunId}] synthetic smoke accepted cwd=${run.workspaceRoot} bin=${resolveAgentBin()}`);
    return writeJson(res, 202, {
      run_id: run.remoteRunId,
      remote_run_id: run.remoteRunId,
      accepted: true,
      status: "completed",
      ...(dispatchKey ? { dispatch_idempotency_key: dispatchKey } : {}),
      mode: mode || "async",
      smoke_test: true,
      agent_bin: resolveAgentBin(),
    });
  }

  // P0 #6: resolve + validate the workspace root BEFORE spawning. Invalid or
  // missing roots throw InvalidWorkspaceRootError -> 400 (fail closed), never a
  // fallback to another repository.
  try {
    run.workspaceRoot = await validateWorkspaceRoot(workspaceRootRaw);
  } catch (err) {
    if (err instanceof InvalidWorkspaceRootError) {
      console.warn(`[/runs] rejecting dispatch: ${err.message}`);
      return writeJson(res, 400, { error: { code: "invalid_workspace_root", message: err.message } });
    }
    throw err;
  }

  const readOnlyAuthorization = validateReadOnlyDispatchRequest(body, run.workspaceRoot, ADAPTER_SECRET, agentIdentity?.agentId);
  if (readOnlyAuthorization.readOnly && !readOnlyAuthorization.valid) {
    return writeJson(res, 403, { error: { code: "read_only_grant_invalid", message: "A valid Kontrol-issued read-only execution grant is required." } });
  }
  run.readOnlyAudit = readOnlyAuthorization.readOnly;
  run.readOnlyExecutionGrant = readOnlyAuthorization.readOnly ? readOnlyAuthorization.grant : undefined;
  if (run.readOnlyAudit) {
    const executable = resolveExecutablePath(CRUSH_BIN);
    if (!executable) {
      return writeJson(res, 503, { error: { code: "sandbox_unavailable", message: "The configured CRUSH executable cannot be resolved for confined execution." } });
    }
    try {
      probeReadOnlyExecutionSandbox({ workspaceRoot: run.workspaceRoot, networkPolicy: run.readOnlyExecutionGrant.networkPolicy });
      run.readOnlySandbox = buildReadOnlySandboxCommand({
        workspaceRoot: run.workspaceRoot,
        executable,
        args: buildAgentArgs(),
        env: workerEnvironment(run),
        networkPolicy: run.readOnlyExecutionGrant.networkPolicy,
      });
    } catch (error) {
      if (error?.code === "sandbox_unavailable") {
        return writeJson(res, 503, { error: { code: "sandbox_unavailable", message: error.message } });
      }
      throw error;
    }
    const grant = run.readOnlyExecutionGrant;
    run.readOnlyExecutionReceipt = {
      mode: "read_only_audit",
      execution_grant: grant,
      issuer: "kontrol",
      work_session_id: workSessionId,
      workspace_session_id: workspaceSessionId,
      parent_run_id: devRunId,
      remote_run_id: run.remoteRunId,
      attempt_number: run.attemptNumber,
      dispatch_idempotency_key: dispatchKey,
      grant_expires_at: grant.expiresAt,
      grant_fingerprint: createHash("sha256").update(grant.signature).digest("hex"),
      network_policy: grant.networkPolicy,
      confinement: grant.networkPolicy === "host" ? "bubblewrap-read-only-workspace-host-network" : "bubblewrap-read-only-workspace-no-network",
    };
  } else if (workSessionId && (!run.workspaceLeaseNonce || workspaceLeaseDeadlineReached(run))) {
    return writeJson(res, 409, {
      error: { code: "workspace_lease_lost", message: "A live workspace mutation lease nonce and expiry are required before a modifying worker can start." },
    });
  }

  const crushExec = resolveCrushExecutionIdentity();
  run.executionIdentity = {
    ...(run.agentId ? { agent_id: run.agentId } : {}),
    runtime_instance_id: adapterRuntimeInstanceId,
    adapter: "crush",
    adapter_generation: adapterGenerationId,
    ...(adapterBuildIdentity.buildId ? { adapter_build_id: adapterBuildIdentity.buildId } : {}),
    ...(adapterBuildIdentity.contentSha256 ? { adapter_content_sha256: adapterBuildIdentity.contentSha256 } : {}),
    runtime_generation: crushExec.runtimeGeneration,
    ...(crushExec.provider ? { provider: crushExec.provider } : {}),
    ...(crushExec.model ? { model: crushExec.model } : {}),
    ...(crushExec.providerGeneration ? { provider_generation: crushExec.providerGeneration } : {}),
    ...(crushExec.providerConfigSha256 ? { provider_config_sha256: crushExec.providerConfigSha256 } : {}),
  };
  if (body.required_execution_affinity) {
    const affinityCheck = checkRequiredExecutionAffinity(body.required_execution_affinity, run.executionIdentity);
    if (!affinityCheck.ok) {
      return writeJson(res, 409, {
        error: {
          code: "execution_affinity_mismatch",
          message: affinityCheck.reason,
          mismatches: affinityCheck.mismatches,
        },
      });
    }
    const reqProvider = body.required_execution_affinity.provider;
    const reqModel = body.required_execution_affinity.model;
    if (typeof reqModel === "string" && reqModel.trim()) {
      run.pinnedModel = typeof reqProvider === "string" && reqProvider.trim() && !reqModel.includes("/")
        ? `${reqProvider.trim()}/${reqModel.trim()}`
        : reqModel.trim();
    }
  }

  // Issue a signed worker token so Kontrol can authenticate this worker's role
  // + bound session WITHOUT trusting client-supplied attribution headers. A worker
  // that omits/forges this token is treated as a (reviewer-role) client instead.
  let agentLaunch;
  try {
    agentLaunch = await prepareGuardedCrushLaunch({
      run,
      endpointEnv: {
        KONTROL_MCP_URL: process.env.KONTROL_MCP_URL,
        KONTROL_ACP_URL: process.env.KONTROL_ACP_URL,
      },
      needsWorkerControl: Boolean(workSessionId),
      prepareCredential: () => {
        run.workerToken = signWorkerToken({
          tokenVersion: 2,
          role: "worker",
          workSessionId,
          workspaceSessionId: workspaceSessionId ?? "",
          runId: devRunId,
          attemptNumber: run.attemptNumber,
          agentId: run.agentId,
          ...(dispatchKey ? { dispatchIdempotencyKey: dispatchKey } : {}),
          continuationId,
          workspaceLeaseNonce: body.workspace_lease_nonce,
          exp: Date.now() + TOKEN_TTL_MS,
        }, AGENT_SECRET);
        prepareWorkerControlCredential(run);
      },
      buildLaunch: () => buildAgentLaunch(run),
      persistReceipt: async (launch) => {
        if (!dispatchKey) return;
        replayByDispatchKey.set(dispatchKey, {
          response: {
            run_id: run.remoteRunId,
            remote_run_id: run.remoteRunId,
            accepted: false,
            status: "dispatching",
            dispatch_idempotency_key: dispatchKey,
          },
          status: "dispatching",
          createdAt: Date.now(),
          requestFingerprint,
          workspaceRoot: run.workspaceRoot,
          workSessionId: run.workSessionId,
          workspaceSessionId: run.workspaceSessionId,
          agentId: run.agentId,
          attemptNumber: run.attemptNumber,
        });
        try {
          await recordAdapterDispatchReceipt(DISPATCH_RECEIPTS_PATH, dispatchReceipts, dispatchKey, run.remoteRunId, "dispatching", {
            launchGateVersion: 1,
            parentRunId: run.devRunId,
            requestFingerprint,
            workspaceRoot: run.workspaceRoot,
            workSessionId: run.workSessionId,
            workspaceSessionId: run.workspaceSessionId,
            agentId: run.agentId,
            attemptNumber: run.attemptNumber,
            executionReceipt: run.readOnlyExecutionReceipt,
            intendedChild: {
              command: launch.command,
              cwd: run.workspaceRoot,
              argsSha256: createHash("sha256").update(JSON.stringify(launch.args)).digest("hex"),
            },
          });
          await saveReplayStore();
        } catch (persistErr) {
          replayByDispatchKey.delete(dispatchKey);
          throw Object.assign(persistErr instanceof Error ? persistErr : new Error(String(persistErr)), {
            launchErrorCode: "receipt_persistence_failed",
          });
        }
      },
      cleanupCredential: () => cleanupWorkerControlCredential(run),
    });
  } catch (error) {
    const code = error && typeof error === "object" && "launchErrorCode" in error && typeof error.launchErrorCode === "string"
      ? error.launchErrorCode
      : "launch_preparation_failed";
    return writeJson(res, 500, { error: { code, message: error instanceof Error ? error.message : String(error) } });
  }

  try {
    // K-O28-001: Initialize explicit supervision state & absolute attempt deadline
    // that heartbeats CANNOT extend.
    const defaultIdleMs = Number(process.env.KONTROL_CRUSH_STUCK_IDLE_MS) > 0
      ? Number(process.env.KONTROL_CRUSH_STUCK_IDLE_MS)
      : 5 * 60_000;
    const defaultCeilingMs = Number(process.env.KONTROL_CRUSH_MAX_RUN_MS) > 0
      ? Number(process.env.KONTROL_CRUSH_MAX_RUN_MS)
      : (process.env.KONTROL_QUALIFICATION_PROFILE ? 10 * 60_000 : 60 * 60_000);
    run.supervisionState = "running_inference";
    run.lastProgressAt = run.startedAt;
    run.idleLimitMs = defaultIdleMs;
    run.attemptDeadlineAt = run.startedAt + defaultCeilingMs;

    // K-O28-002: Explicitly declare server-managed completion semantics on stdin
    // so CRUSH executes, verifies, summarizes, and exits instead of blocking in
    // `await_review_feedback` while Kontrol waits on process exit.
    const serverManagedFooter = [
      "",
      "[Kontrol Execution Contract — completionStrategy: server_managed]",
      "1. Execute the bounded task and verify your changes.",
      "2. Output a concise summary of changes and verification.",
      "3. Exit immediately when finished. Do NOT call submit_for_review or await_review_feedback; Kontrol owns snapshot capture, review submission, reviewer waiting, and continuation dispatch after this process exits.",
    ].join("\n");
    const effectiveTask = run.readOnlyAudit ? run.task : `${run.task}\n${serverManagedFooter}`;
    const stdinFilePath = await writeOwnedStdinFile(STDIN_FILES_DIR, effectiveTask, `crush-stdin-${run.remoteRunId}-${randomUUID()}.txt`);
    run.stdinFilePath = stdinFilePath;
    const launchGate = await prepareOwnedChild(agentLaunch.command, agentLaunch.args, {
      cwd: run.workspaceRoot,
      env: agentLaunch.env,
      stdinFilePath,
    });
    run.launchGate = launchGate;
    const child = launchGate.child;
    child.stdin.end();
    activeProcesses.set(child.pid, { child, run });
    run.childPid = child.pid;
    ownedProcesses.set(run.remoteRunId, {
      remoteRunId: run.remoteRunId,
      workSessionId: run.workSessionId,
      workspaceSessionId: run.workspaceSessionId,
      kontrolRunId: run.devRunId,
      dispatchIdempotencyKey: run.dispatchIdempotencyKey,
      attemptNumber: run.attemptNumber,
      requestFingerprint,
      executionReceipt: run.readOnlyExecutionReceipt,
      readOnlyExecutionGrant: run.readOnlyExecutionGrant,
      pid: child.pid,
      processGroupId: child.pid,
      processStartToken: processStartToken(child.pid),
      launchState: "prepared",
      workspaceRoot: run.workspaceRoot,
      adapterGenerationId,
      commandIdentity: agentLaunch.command,
      stdinFilePath,
      startedAt: run.startedAt,
    });
    try {
      await saveOwnedProcesses();
    } catch (error) {
      const ownership = {
        pid: child.pid,
        processStartToken: processStartToken(child.pid),
      };
      activeProcesses.delete(child.pid);
      ownedProcesses.delete(run.remoteRunId);
      launchGate.abort();
      await unlink(stdinFilePath).catch(() => {});
      try { await terminateProcessGroup(ownership, 5_000); } catch { /* report the original persistence failure */ }
      throw new Error(`cannot durably record child ownership: ${error instanceof Error ? error.message : String(error)}`);
    }
    const ownership = ownedProcesses.get(run.remoteRunId);
    ownership.launchState = "start_requested";
    run.launchState = "start_requested";
    await saveOwnedProcesses();
    if (dispatchKey) {
      await recordAdapterDispatchReceipt(DISPATCH_RECEIPTS_PATH, dispatchReceipts, dispatchKey, run.remoteRunId, "dispatching", {
        launchState: "start_requested",
      });
    }

    // Per-run heartbeat (P1 #7, K-O28-001): Kontrol writes workerLeaseUntil on
    // each heartbeat, while progress liveness is tracked separately via
    // `lastProgressAt` and an absolute `attemptDeadlineAt` that heartbeats
    // NEVER extend. Both timeout paths terminate via terminateRun() so the
    // process group is confirmed dead BEFORE the terminal event releases the lease.
    const heartbeatTimer = setInterval(() => {
      const nowMs = Date.now();
      const idleMs = nowMs - (run.lastProgressAt ?? run.lastActivityAt ?? run.startedAt);
      const stuckAfterMs = run.idleLimitMs ?? (Number(process.env.KONTROL_CRUSH_STUCK_IDLE_MS) > 0 ? Number(process.env.KONTROL_CRUSH_STUCK_IDLE_MS) : 5 * 60_000);
      const attemptDeadlineAt = run.attemptDeadlineAt ?? (run.startedAt + (Number(process.env.KONTROL_CRUSH_MAX_RUN_MS) > 0 ? Number(process.env.KONTROL_CRUSH_MAX_RUN_MS) : 60 * 60_000));
      const waitingExternal = run.supervisionState === "awaiting_permission" || run.supervisionState === "awaiting_reviewer";
      void reportEvent(run, "heartbeat", {
        supervisionState: run.supervisionState ?? "running_inference",
        idleMs,
        elapsedMs: nowMs - run.startedAt,
        idleLimitMs: stuckAfterMs,
        attemptDeadlineAt: new Date(attemptDeadlineAt).toISOString(),
      });
      if (!run.finalized && !run.terminating) {
        if (nowMs > attemptDeadlineAt) {
          run.supervisionState = "stalled";
          const mins = Math.max(1, Math.round((nowMs - run.startedAt) / 60_000));
          console.error(`[run ${run.remoteRunId}] attempt deadline exceeded after ${mins}m`);
          run.supervisionState = "terminating";
          terminateRun(run, `stalled: attempt deadline exceeded after ${mins}m`, "failed");
        } else if (!waitingExternal && idleMs > stuckAfterMs) {
          run.supervisionState = "stalled";
          console.warn(`[run ${run.remoteRunId}] progress watchdog: no progress for ${Math.round(idleMs / 1000)}s (state=${run.supervisionState})`);
          run.supervisionState = "terminating";
          terminateRun(run, `stalled: no progress for ${Math.round(idleMs / 1000)}s (exceeds idle limit ${Math.round(stuckAfterMs / 1000)}s)`, "failed");
        }
      }
    }, RUN_HEARTBEAT_MS);
    const leaseWatchdogTimer = setInterval(() => {
      if (!run.readOnlyAudit && workspaceLeaseDeadlineReached(run) && !run.finalized && !run.terminating) {
        void terminateRun(run, "workspace lease renewal deadline elapsed", "failed");
      }
    }, 1_000).unref?.();
    const stopHeartbeat = () => clearInterval(heartbeatTimer);

    const handleChildError = (err) => {
      console.error(`[run ${run.remoteRunId}] spawn error:`, err.message);
      stopHeartbeat();
      clearInterval(leaseWatchdogTimer);
      if (workSessionId && activeBySession.get(workSessionId) === run) activeBySession.delete(workSessionId);
      ownedProcesses.delete(run.remoteRunId);
      void saveOwnedProcesses().catch((error) => console.warn(`[adapter] failed to persist child ownership cleanup: ${error.message}`));
      if (!run.terminating) void finalizeRun(run, "failed", err.message);
    };
    child.on("error", (err) => {
      if (!run.acceptancePersisted) {
        run.pendingChildError = err;
        return;
      }
      handleChildError(err);
    });

    const handleChildExit = (code, signal) => {
      stopHeartbeat();
      clearInterval(leaseWatchdogTimer);
      activeProcesses.delete(child.pid);
      ownedProcesses.delete(run.remoteRunId);
      void saveOwnedProcesses().catch((error) => console.warn(`[adapter] failed to persist child ownership cleanup: ${error.message}`));
      // Key by workSessionId (the review/work-session id), consistent with the
      // duplicate-dispatch check at the top of handleRunRequest.
      if (workSessionId && activeBySession.get(workSessionId) === run) {
        activeBySession.delete(workSessionId);
      }
      if (run.finalized || run.terminating) return;
      if (code === 0) {
        void finalizeRun(run, "completed");
      } else {
        // A nonzero exit is an execution/infrastructure failure, NOT a protocol
        // violation. Report it as `failed` (which Kontrol persists) rather
        // than the unsupported `exited` type that Kontrol would reject with
        // HTTP 400 and silently strand the work session.
        let diagSuffix = "";
        try {
          const crushLogPath = resolve(run.cwd, ".crush", "logs", "crush.log");
          if (existsSync(crushLogPath)) {
            const rawLog = readFileSync(crushLogPath, "utf8");
            const lines = rawLog.trim().split(/\r?\n/).slice(-40);
            for (let i = lines.length - 1; i >= 0; i--) {
              try {
                const entry = JSON.parse(lines[i]);
                if (entry?.level === "ERROR") {
                  const rawErr = String(entry.err || entry.error || entry.msg || "").trim();
                  if (rawErr) {
                    const scrubbed = rawErr
                      .replace(/(?:sk|pk|key|token|bearer)[=:\s_-]+[A-Za-z0-9._-]{8,}/gi, "[redacted]")
                      .slice(0, 240);
                    diagSuffix = `: ${scrubbed}`;
                    break;
                  }
                }
              } catch { /* skip non-JSON line */ }
            }
          }
        } catch { /* best-effort diagnostic extraction only */ }
        const failureReason = signal
          ? `terminated by ${signal}${diagSuffix}`
          : `exit code ${code}${diagSuffix}`;
        if (diagSuffix) {
          reportOutputDelta(run, `\n[crush failure diagnostic] ${failureReason}\n`, "stderr");
        }
        void finalizeRun(
          run,
          "failed",
          failureReason,
          { exitCode: code, signal },
        );
      }
    };
    child.on("exit", (code, signal) => {
      if (!run.acceptancePersisted) {
        run.pendingChildExit = [code, signal];
        return;
      }
      handleChildExit(code, signal);
    });

    child.stdout.on("data", (d) => {
      const text = d.toString();
      const nowMs = Date.now();
      run.lastActivityAt = nowMs;
      if (text.trim().length > 0) run.lastProgressAt = nowMs;
      run.stdout = appendBoundedOutput(run.stdout, text);
      run.finalOutput = appendBoundedOutput(run.finalOutput, text, FINAL_OUTPUT_CHARS);
      reportOutputDelta(run, text, "stdout");
    });
    child.stderr.on("data", (d) => {
      const text = d.toString();
      const nowMs = Date.now();
      run.lastActivityAt = nowMs;
      if (text.trim().length > 0) run.lastProgressAt = nowMs;
      run.stderr = appendBoundedOutput(run.stderr, text);
      reportOutputDelta(run, text, "stderr");
    });

    if (workSessionId) {
      activeBySession.set(workSessionId, run);
    }

    run.launchOpenRequested = true;
    await launchGate.start();
    if (dispatchKey) {
      await recordAdapterDispatchReceipt(DISPATCH_RECEIPTS_PATH, dispatchReceipts, dispatchKey, run.remoteRunId, "running", {
        requestFingerprint,
        pid: child.pid,
        launchState: "worker_started",
      });
    }
    run.acceptancePersisted = true;
    run.launchState = "running";
    console.log(`[run ${run.remoteRunId}] worker spawned pid=${child.pid} cwd=${run.workspaceRoot}`);
    reportEvent(run, "started");

    const acceptedResponse = {
      run_id: run.remoteRunId,
      remote_run_id: run.remoteRunId,
      accepted: true,
      status: "running",
      ...(dispatchKey ? { dispatch_idempotency_key: dispatchKey } : {}),
      mode: mode || "sync",
      ...(run.executionIdentity?.agent_id ? { execution_identity: run.executionIdentity } : {}),
      ...(run.readOnlyExecutionReceipt ? { execution_receipt: run.readOnlyExecutionReceipt } : {}),
    };
    if (dispatchKey) {
      replayByDispatchKey.set(dispatchKey, { response: acceptedResponse, status: "running", createdAt: Date.now() });
      await saveReplayStore();
    }
    if (run.pendingChildError) handleChildError(run.pendingChildError);
    else if (run.pendingChildExit) handleChildExit(...run.pendingChildExit);
    return writeJson(res, 202, acceptedResponse);
  } catch (err) {
    if (run.stdinFilePath) await unlink(run.stdinFilePath).catch(() => {});
    if (!run.launchOpenRequested) run.launchGate?.abort();
    if (run.childPid && !run.finalized) {
      await terminateRun(run, "adapter could not durably accept the dispatch", "failed");
    } else if (dispatchKey) {
      updateReplayReceipt(dispatchKey, run.remoteRunId, "failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      await saveReplayStore().catch(() => {});
      await recordAdapterDispatchReceipt(DISPATCH_RECEIPTS_PATH, dispatchReceipts, dispatchKey, run.remoteRunId, "failed", {
        requestFingerprint,
        lastError: err instanceof Error ? err.message : String(err),
      }).catch(() => {});
    }
    if (err?.code === "sandbox_unavailable") {
      return writeJson(res, 503, { error: { code: "sandbox_unavailable", message: err.message } });
    }
    return writeJson(res, 500, { error: { message: err.message } });
  }
}

// Normalize the ACP `input` (string OR [{role, parts:[{content}]}]) into the
// plain task string CRUSH expects. Without this, the array shape that
// callRemoteAgent() sends would be coerced to "[object Object]".
export function extractTask(input) {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) {
    throw new Error("ACP input must be a string or message array");
  }
  return input
    .flatMap((message) =>
      Array.isArray(message?.parts)
        ? message.parts
            .map((part) => (typeof part?.content === "string" ? part.content : ""))
            .filter(Boolean)
        : [],
    )
    .join("\n");
}

// Exported so it can be unit-tested without spawning the model. The installed
// CRUSH build does not support `--no-color`; it supports `--quiet`, and the
// adapter already suppresses ANSI via NO_COLOR=1 in workerEnvironment().
export const CRUSH_STDIN_INSTRUCTION = "Execute the complete task supplied on standard input.";

const adapterRuntimeInstanceId = randomUUID();

export function resolveCrushExecutionIdentity(env = process.env) {
  let provider;
  let model;
  let providerConfigSha256;
  const explicitModel = (env.KONTROL_CRUSH_MODEL || env.CRUSH_MODEL || "").trim();
  const explicitProvider = (env.KONTROL_CRUSH_PROVIDER || env.CRUSH_PROVIDER || "").trim();
  if (explicitModel) {
    const slash = explicitModel.indexOf("/");
    if (slash > 0) {
      provider = explicitProvider || explicitModel.slice(0, slash).trim();
      model = explicitModel.slice(slash + 1).trim();
    } else {
      provider = explicitProvider || undefined;
      model = explicitModel;
    }
    providerConfigSha256 = createHash("sha256")
      .update(JSON.stringify({ provider: provider ?? null, model }))
      .digest("hex");
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || join(homedir(), ".config");
    const xdgData = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
    for (const candidate of [join(xdgConfig, "crush", "crush.json"), join(xdgData, "crush", "crush.json")]) {
      if (!existsSync(candidate)) continue;
      try {
        const bytes = readFileSync(candidate);
        const parsed = JSON.parse(bytes.toString("utf8"));
        const large = parsed?.models?.large;
        if (large && typeof large === "object") {
          if (typeof large.provider === "string" && large.provider.trim()) provider = large.provider.trim();
          if (typeof large.model === "string" && large.model.trim()) model = large.model.trim();
          providerConfigSha256 = createHash("sha256").update(bytes).digest("hex");
          break;
        }
      } catch {
        // Ignore unreadable/malformed config file; fail-closed if affinity is required.
      }
    }
  }
  const runtimeGeneration = createHash("sha256").update(JSON.stringify({
    adapter: "crush",
    bin: CRUSH_BIN,
    buildId: adapterBuildIdentity.buildId ?? null,
    contentSha256: adapterBuildIdentity.contentSha256 ?? null,
  })).digest("hex");
  const providerGeneration = (provider && model && providerConfigSha256)
    ? createHash("sha256").update(JSON.stringify({ runtimeGeneration, provider, model, providerConfigSha256 })).digest("hex")
    : undefined;
  return {
    runtimeGeneration,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(providerConfigSha256 ? { providerConfigSha256 } : {}),
    ...(providerGeneration ? { providerGeneration } : {}),
  };
}

export function buildCrushArgs(options) {
  // CRUSH requires a positional prompt to enter run mode. Keep that prompt
  // fixed and non-sensitive; the complete task remains on stdin so it never
  // appears in process listings or routine adapter logs. `-y` skips
  // interactive permission prompts while still blocking dangerous commands
  // (Kontrol enforces workspace boundaries, review checkpoints, and approval).
  // When a loop affinity pins the model, pass CRUSH's verified `--model` flag
  // via an explicit options object (never from a positional task string).
  const pinnedModel = options && typeof options === "object" && typeof options.pinnedModel === "string"
    ? options.pinnedModel.trim()
    : "";
  return [
    "run",
    "-y",
    "--debug",
    "--quiet",
    ...(pinnedModel ? ["--model", pinnedModel] : []),
    CRUSH_STDIN_INSTRUCTION,
  ];
}

export function buildAgentArgs(options) {
  return buildCrushArgs(options);
}

export function resolveAgentBin() {
  return CRUSH_BIN;
}

export function appendBoundedOutput(current, next, limit = OUTPUT_TAIL_CHARS) {
  const combined = `${current ?? ""}${next ?? ""}`;
  return truncateUtf8Tail(combined, limit);
}

function buildAgentLaunch(run) {
  const bin = resolveAgentBin();
  const args = buildAgentArgs(run.pinnedModel ? { pinnedModel: run.pinnedModel } : undefined);
  console.log(`[run ${run.remoteRunId}] launching ${CRUSH_BIN} ${args.slice(0, 3).join(" ")} ...`);
  if (run.readOnlyAudit) {
    const sandbox = run.readOnlySandbox;
    if (!sandbox) {
      const error = new Error("Read-only sandbox was not prepared before worker launch.");
      error.code = "sandbox_unavailable";
      throw error;
    }
    return {
      command: sandbox.command,
      args: sandbox.args,
      cwd: run.workspaceRoot,
      env: { PATH: process.env.PATH || "/usr/bin:/bin" },
    };
  }
  return { command: bin, args, cwd: run.workspaceRoot, env: workerEnvironment(run) };
}

export function workerEnvironment(run, source = process.env) {
  if (run.readOnlyAudit) {
    return readOnlyWorkerEnvironment(source);
  }
  const allowed = [
    "HOME",
    "PATH",
    "SHELL",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "CODEX_HOME",
    "CRUSH_HOME",
    "KONTROL_BRIDGE_URL",
    "KONTROL_BRIDGE_ENV",
  ];
  const env = {};
  for (const key of allowed) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  const localBin = join(homedir(), ".local", "bin");
  const pathParts = (env.PATH || "/usr/local/bin:/usr/bin:/bin").split(":").filter(Boolean);
  if (existsSync(localBin) && !pathParts.includes(localBin)) {
    pathParts.unshift(localBin);
  }
  env.PATH = pathParts.join(":");
  const kontrolCli = join(localBin, "kontrol");
  if (existsSync(kontrolCli)) env.KONTROL_CLI_BIN = kontrolCli;
  env.NO_COLOR = "1";
  env.TERM = "dumb";
  env.KONTROL_WORKSPACE_SESSION_ID = run.workspaceSessionId || "";
  if (run.workSessionId) env.KONTROL_WORK_SESSION_ID = run.workSessionId;
  if (run.devRunId) env.KONTROL_PARENT_RUN_ID = run.devRunId;
  if (run.continuationId) env.KONTROL_CONTINUATION_ID = run.continuationId;
  if (run.workspaceLeaseNonce) env.KONTROL_WORKSPACE_LEASE_NONCE = run.workspaceLeaseNonce;
  if (run.workerToken) env.KONTROL_WORKER_TOKEN = run.workerToken;
  if (run.workerControlFile) {
    env.KONTROL_WORKER_CONTROL_FILE = run.workerControlFile;
    env.KONTROL_MCP_URL = run.resolvedMcpUrl || resolveCrushMcpUrl({
      mcpUrl: source.KONTROL_MCP_URL,
      acpUrl: source.KONTROL_ACP_URL,
    });
  }
  return env;
}

function prepareWorkerControlCredential(run) {
  if (!run?.workSessionId || !run.devRunId || !run.workspaceLeaseNonce || !run.agentId) return undefined;
  const attemptNumber = Number.isSafeInteger(run.attemptNumber) && run.attemptNumber > 0 ? run.attemptNumber : 1;
  const token = signWorkerToken({
    role: "worker",
    workSessionId: run.workSessionId,
    workspaceSessionId: run.workspaceSessionId ?? "",
    workspaceLeaseNonce: run.workspaceLeaseNonce,
    runId: run.devRunId,
    exp: Date.now() + TOKEN_TTL_MS,
    workerControl: {
      kind: "acp",
      bindingId: `${run.devRunId}:${attemptNumber}`,
      runId: run.devRunId,
      attemptNumber,
      agentId: run.agentId,
    },
  }, AGENT_SECRET);
  const safeRunId = String(run.devRunId).replace(/[^A-Za-z0-9._-]/g, "_");
  const nonce = randomUUID().replace(/-/g, "").slice(0, 12);
  const stateRoot = resolve(process.env.KONTROL_STATE_DIR || join(homedir(), ".local", "state", "kontrol"));
  const dir = join(stateRoot, "worker-control", safeRunId, `${attemptNumber}-${nonce}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const credPath = join(dir, "credential");
  writeFileSync(credPath, token, { mode: 0o600 });
  chmodSync(credPath, 0o600);
  run.workerControlDir = dir;
  run.workerControlFile = credPath;
  return credPath;
}

function cleanupWorkerControlCredential(run) {
  if (!run?.workerControlDir) return;
  try { rmSync(run.workerControlDir, { recursive: true, force: true }); } catch {}
  run.workerControlDir = undefined;
  run.workerControlFile = undefined;
}

function writeJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  return res.end(JSON.stringify(body));
}

async function loadReplayStore() {
  try {
    const parsed = JSON.parse(await readFile(REPLAY_STORE_PATH, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value.createdAt === "number" && value.response) {
        replayByDispatchKey.set(key, value);
      }
    }
    pruneReplayStore();
  } catch {
    // Missing or corrupt replay state just starts a fresh bounded window.
  }
}

function pruneReplayStore() {
  const cutoff = Date.now() - REPLAY_WINDOW_MS;
  for (const [key, value] of replayByDispatchKey) {
    const status = value?.status ?? value?.response?.status;
    if (TERMINAL_REPLAY_STATUSES.has(status) && value?.createdAt && value.createdAt < cutoff) replayByDispatchKey.delete(key);
  }
  while (replayByDispatchKey.size > 10_000) {
    const oldestTerminal = [...replayByDispatchKey].find(([, value]) => TERMINAL_REPLAY_STATUSES.has(value?.status ?? value?.response?.status))?.[0];
    if (!oldestTerminal) break;
    replayByDispatchKey.delete(oldestTerminal);
  }
}

function updateReplayReceipt(key, remoteRunId, status, details = {}) {
  const prior = replayByDispatchKey.get(key);
  if (prior && prior.response?.remote_run_id && prior.response.remote_run_id !== remoteRunId) {
    throw new Error(`dispatch replay identity conflict for ${key}`);
  }
  if (prior && TERMINAL_REPLAY_STATUSES.has(prior.status ?? prior.response?.status)
    && (prior.status ?? prior.response?.status) !== status) {
    return prior;
  }
  const response = {
    ...prior?.response,
    run_id: remoteRunId,
    remote_run_id: remoteRunId,
    accepted: status !== "unstarted",
    status,
    dispatch_idempotency_key: key,
    ...(status === "unstarted" && details.authoritativelyUnstarted ? { authoritatively_unstarted: true } : {}),
    ...(details.error ? { error: { message: details.error } } : {}),
  };
  const value = { ...prior, response, status, createdAt: prior?.createdAt ?? Date.now(), updatedAt: Date.now() };
  replayByDispatchKey.set(key, value);
  return value;
}

async function saveReplayStore() {
  pruneReplayStore();
  const obj = Object.fromEntries(replayByDispatchKey);
  await atomicWriteJson(REPLAY_STORE_PATH, obj);
}

async function saveOwnedProcesses() {
  await atomicWriteJson(OWNED_PROCESSES_PATH, [...ownedProcesses.values()]);
}

// P0 #6: fail closed on an invalid/missing workspace root. A malformed or stale
// workspace id must NEVER be redirected to another repository (e.g. the Kontrol
// checkout). If Kontrol does not send a root, or the resolved path is not a
// real directory, reject the dispatch instead of executing elsewhere.
export class InvalidWorkspaceRootError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidWorkspaceRootError";
    this.code = "invalid_workspace_root";
  }
}

import { isAbsolute } from "node:path";
import { stat } from "node:fs/promises";

export async function validateWorkspaceRoot(workspaceRootRaw) {
  // Reject relative paths BEFORE resolve() — resolve() would silently turn a
  // relative input into an absolute path under cwd, defeating the check.
  if (!workspaceRootRaw || typeof workspaceRootRaw !== "string") {
    throw new InvalidWorkspaceRootError(
      "workspace_root is required for a real dispatch; refusing to substitute another directory",
    );
  }
  if (!isAbsolute(workspaceRootRaw)) {
    throw new InvalidWorkspaceRootError(`workspace_root must be absolute: ${workspaceRootRaw}`);
  }
  let real;
  try {
    real = await realpath(workspaceRootRaw);
  } catch {
    throw new InvalidWorkspaceRootError(`workspace_root does not resolve: ${workspaceRootRaw}`);
  }
  let info;
  try {
    info = await stat(real);
  } catch {
    throw new InvalidWorkspaceRootError(`workspace_root stat failed: ${real}`);
  }
  if (!info.isDirectory()) {
    throw new InvalidWorkspaceRootError(`workspace_root is not a directory: ${real}`);
  }
  return real;
}

async function finalizeRun(run, status, error, details) {
  if (run.finalized) {
    console.log(`[run ${run.remoteRunId}] already finalized, skip: ${status}`);
    return;
  }
  run.finalized = true;
  console.log(`[run ${run.remoteRunId}] finalize: ${status}${error ? `: ${error}` : ""}`);
  if (run.dispatchIdempotencyKey) {
    updateReplayReceipt(run.dispatchIdempotencyKey, run.remoteRunId, status, { error });
    await saveReplayStore().catch((receiptError) => console.warn(`[adapter] terminal replay receipt failed: ${receiptError.message}`));
    await recordAdapterDispatchReceipt(DISPATCH_RECEIPTS_PATH, dispatchReceipts, run.dispatchIdempotencyKey, run.remoteRunId, status, {
      lastError: error,
    }).catch((receiptError) => console.warn(`[adapter] terminal dispatch receipt failed: ${receiptError.message}`));
  }

  flushAllOutput(run);
  // Output telemetry and the terminal event share one ordered queue. This
  // prevents a final result from overtaking chunks that were already emitted
  // by CRUSH, and bounds request pressure on Kontrol.
  await run.sendChain;
  await reportEvent(run, status, error, details);
  cleanupWorkerControlCredential(run);
}

/**
 * P0 #4/#5: idempotent process termination used by stuck detection,
 * cancellation, and shutdown. The invariant is: the terminal event is only
 * emitted AFTER the child process group is confirmed dead. A failed logical
 * session with a released checkout lease must never leave a live coding-agent
 * process behind that could still modify the workspace.
 *
 * Sequence: SIGTERM process group -> bounded grace -> SIGKILL process group
 * -> confirm exit -> finalizeRun (terminal event).
 */
function terminateRun(run, reason, finalStatus = "failed") {
  if (run.finalized) {
    return Promise.resolve();
  }
  if (run.terminationPromise) {
    if (!run.finalized) console.warn(`[run ${run.remoteRunId}] terminate already in progress`);
    return run.terminationPromise;
  }
  run.terminating = true;
  run.terminationPromise = (async () => {
    const entry = run.childPid !== undefined ? activeProcesses.get(run.childPid) : undefined;
    const child = entry?.child;
    if (child) {
      const pid = child.pid;
      console.warn(`[run ${run.remoteRunId}] terminating process group ${pid}: ${reason}`);
      const graceMs = Number(process.env.KONTROL_CRUSH_TERMINATE_GRACE_MS) > 0
        ? Number(process.env.KONTROL_CRUSH_TERMINATE_GRACE_MS)
        : 5_000;
      const ownership = ownedProcesses.get(run.remoteRunId) ?? {
        pid,
        processGroupId: pid,
        processStartToken: processStartToken(pid),
      };
      const terminated = await terminateProcessGroup(ownership, graceMs);
      if (!terminated) {
        // Never publish a terminal event while a detached worker may still be
        // mutating the checkout. Leave the run fenced and retry the same
        // termination state machine; a later retry may succeed after a
        // transient process/cgroup race clears.
        console.error(`[run ${run.remoteRunId}] could not confirm process group ${pid} dead; terminal event withheld`);
        run.terminationPromise = null;
        setTimeout(() => {
          if (!run.finalized) void terminateRun(run, reason, finalStatus);
        }, 1_000).unref?.();
        return false;
      }
    }
    ownedProcesses.delete(run.remoteRunId);
    try {
      await saveOwnedProcesses();
    } catch (error) {
      console.error(`[adapter] failed to persist child ownership cleanup: ${error instanceof Error ? error.message : String(error)}`);
    }
    await finalizeRun(run, finalStatus, reason);
  })();
  return run.terminationPromise;
}

function cancelActiveRun(remoteRunId, reason) {
  for (const [pid, entry] of activeProcesses.entries()) {
    if (entry.run.remoteRunId !== remoteRunId) continue;
    const { run } = entry;
    void terminateRun(run, reason, "cancelled");
    return true;
  }
  return false;
}

async function reportEvent(run, type, errorMessage, details) {
  const terminal = type === "completed" || type === "failed" || type === "cancelled";
  return enqueueRunEvent(run, {
    remote_run_id: run.remoteRunId,
    work_session_id: run.workSessionId,
    attempt_number: run.attemptNumber,
    dispatch_idempotency_key: run.dispatchIdempotencyKey,
    workspace_lease_nonce: run.workspaceLeaseNonce,
    ...(run.readOnlyExecutionGrant ? { read_only_execution_grant: run.readOnlyExecutionGrant } : {}),
    type,
    payload: {
      status: type,
      exit_code: details?.exitCode,
      signal: details?.signal,
      elapsed: Date.now() - run.startedAt,
      stdout: run.stdout.slice(-2000),
      stderr: run.stderr.slice(-2000),
      ...(terminal && run.finalOutput ? { final_output: run.finalOutput } : {}),
      message: errorMessage || "",
    },
  }, terminal);
}

async function reportRecoveredRun(record) {
  if (!record?.kontrolRunId || !record?.remoteRunId) return;
  await fetch(`${KONTROL_ACP_URL}/runs/${record.kontrolRunId}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", authorization: `Bearer ${AGENT_SECRET}`, ...identityHeaders(agentIdentity) },
    body: JSON.stringify({
      type: "failed",
      remote_run_id: record.remoteRunId,
      work_session_id: record.workSessionId,
      attempt_number: record.attemptNumber,
      dispatch_idempotency_key: record.dispatchIdempotencyKey,
      ...(record.readOnlyExecutionGrant ? { read_only_execution_grant: record.readOnlyExecutionGrant } : {}),
      payload: { error: "Adapter restarted and confirmed its detached CRUSH worker stopped; its turn result is unavailable." },
    }),
  }).catch((error) => console.warn(`[adapter] recovered-run event delivery failed: ${error.message}`));
}

export function createAdapterEvent(run, type, payload) {
  return {
    event_id: `${run.remoteRunId}:${++run.eventSequence}`,
    event_sequence: run.eventSequence,
    type,
    remote_run_id: run.remoteRunId,
    work_session_id: run.workSessionId,
    attempt_number: run.attemptNumber,
    dispatch_idempotency_key: run.dispatchIdempotencyKey,
    workspace_lease_nonce: run.workspaceLeaseNonce,
    ...(run.readOnlyExecutionGrant ? { read_only_execution_grant: run.readOnlyExecutionGrant } : {}),
    payload,
  };
}

function enqueueRunEvent(run, event, terminal = false) {
  event.event_sequence ??= ++run.eventSequence;
  event.event_id ??= `${run.remoteRunId}:${event.event_sequence}`;
  const durableTerminal = terminal && !run.syntheticSmoke
    ? spoolTerminalEvent(run.devRunId, event)
    : (!terminal && !run.syntheticSmoke ? spoolRunEvent(run.devRunId, event) : Promise.resolve());
  const delivery = run.sendChain
    .catch(() => undefined)
    .then(async () => {
      await durableTerminal;
      const deliveryResult = await deliverEvent(run.devRunId, event, run);
      if (deliveryResult.leaseLost) {
        pendingEventSpool.delete(event.event_id);
        if (terminal) pendingTerminalSpool.delete(run.devRunId);
        await saveEventSpool();
        await saveTerminalSpool();
        scheduleLeaseLossTermination(run);
        console.error(`[run ${run.remoteRunId}] Kontrol rejected its workspace lease`);
        return false;
      }
      if (!deliveryResult.acknowledged) {
        const rejection = deliveryResult.status
          ? ` (Kontrol HTTP ${deliveryResult.status}${deliveryResult.code ? ` ${deliveryResult.code}` : ""})`
          : "";
        console.error(`[run ${run.remoteRunId}] failed to report ${event.type}${rejection}`);
        return false;
      }
      if (!terminal && !run.syntheticSmoke) {
        pendingEventSpool.delete(event.event_id);
        void saveEventSpool().catch((error) => console.warn(`[adapter] failed to persist event spool cleanup: ${error.message}`));
      }
      if (terminal) {
        pendingTerminalSpool.delete(run.devRunId);
        void saveTerminalSpool().catch((error) => console.warn(`[adapter] failed to persist terminal spool cleanup: ${error.message}`));
      }
      console.log(`[run ${run.remoteRunId}] reported ${event.type}`);
      return true;
    });
  run.sendChain = delivery.catch((error) => {
    console.error(`[run ${run.remoteRunId}] event delivery failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  });
  return run.sendChain;
}

// ── P1 #12: terminal-event spool ─────────────────────────────
const SPOOL_PATH = process.env.KONTROL_CRUSH_TERMINAL_SPOOL
  || process.env.KONTROL_ACP_TERMINAL_SPOOL
  || adapterStatePath("crush", "terminal-spool.json");
const EVENT_SPOOL_PATH = process.env.KONTROL_CRUSH_EVENT_SPOOL
  || adapterStatePath("crush", "event-spool.json");
const EVENT_SPOOL_MAX_EVENTS = 512;
const pendingEventSpool = new Map();
const SPOOL_MAX_EVENTS = 100;
const pendingTerminalSpool = new Map();

function loadTerminalSpool() {
  try {
    const parsed = JSON.parse(readFileSync(SPOOL_PATH, "utf8"));
    if (Array.isArray(parsed)) for (const entry of parsed) pendingTerminalSpool.set(entry.runId, entry);
  } catch { /* empty or unreadable spool starts fresh */ }
}

async function saveTerminalSpool() {
  const entries = [...pendingTerminalSpool.values()].slice(-SPOOL_MAX_EVENTS);
  await atomicWriteJson(SPOOL_PATH, entries);
}

function loadEventSpool() {
  try {
    const parsed = JSON.parse(readFileSync(EVENT_SPOOL_PATH, "utf8"));
    if (Array.isArray(parsed)) for (const event of parsed) {
      if (event?.event_id && event?.runId) pendingEventSpool.set(event.event_id, event);
    }
  } catch { /* empty or unreadable spool starts fresh */ }
}

async function saveEventSpool() {
  await atomicWriteJson(EVENT_SPOOL_PATH, [...pendingEventSpool.values()].slice(-EVENT_SPOOL_MAX_EVENTS));
}

function spoolRunEvent(runId, event) {
  pendingEventSpool.set(event.event_id, { ...event, runId, spooledAt: Date.now() });
  return saveEventSpool();
}

async function deliverEvent(runId, event, run) {
  let lastRejection;
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(`${KONTROL_ACP_URL}/runs/${runId}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", authorization: `Bearer ${AGENT_SECRET}`, ...identityHeaders(agentIdentity) },
        body: JSON.stringify(event),
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok) {
        if (
          run?.workSessionId &&
          !run.readOnlyAudit &&
          (event.type === "started" || event.type === "heartbeat") &&
          !applyWorkspaceLeaseRenewal(run, body)
        ) return { acknowledged: false, leaseLost: true };
        await acknowledgeTerminalDispatchReceipt(event, body);
        return { acknowledged: true, leaseLost: false };
      }
      if (response.status === 409 && body?.error?.code === "workspace_lease_lost") {
        return { acknowledged: false, leaseLost: true };
      }
      lastRejection = {
        status: response.status,
        code: typeof body?.error?.code === "string" ? body.error.code : undefined,
      };
    } catch { /* retry transient delivery failures until the local deadline */ }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
  return { acknowledged: false, leaseLost: false, ...lastRejection };
}

async function acknowledgeTerminalDispatchReceipt(event, responseBody) {
  if (!responseBody?.dispatch_receipt_acknowledged
    || !["completed", "failed", "cancelled", "exited"].includes(event?.type)
    || typeof event?.remote_run_id !== "string"
    || typeof event?.attempt_number !== "number"
    || typeof event?.event_id !== "string"
    || typeof responseBody.dispatch_idempotency_key !== "string"
    || responseBody.remote_run_id !== event.remote_run_id
    || responseBody.attempt_number !== event.attempt_number
    || typeof responseBody.event_id !== "string"
    || responseBody.event_id !== event.event_id) return false;
  return acknowledgeAdapterDispatchReceipt(DISPATCH_RECEIPTS_PATH, dispatchReceipts, {
    dispatchIdempotencyKey: responseBody.dispatch_idempotency_key,
    remoteRunId: event.remote_run_id,
    attemptNumber: event.attempt_number,
    eventId: event.event_id,
  });
}

function scheduleLeaseLossTermination(run) {
  if (run.leaseLossHandled || run.finalized || run.terminating) return;
  run.leaseLossHandled = true;
  // Let the ordered delivery settle before finalizeRun waits on the same queue.
  setTimeout(() => {
    if (!run.finalized && !run.terminating) {
      void terminateRun(run, "Kontrol rejected or stopped acknowledging the workspace lease", "failed");
    }
  }, 0).unref?.();
}

async function flushEventSpools() {
  const entries = [...pendingEventSpool.values()].sort((a, b) => a.event_sequence - b.event_sequence);
  for (const entry of entries) {
    const delivery = await deliverEvent(entry.runId, entry);
    if (delivery.acknowledged || delivery.leaseLost) {
      pendingEventSpool.delete(entry.event_id);
      await saveEventSpool();
      if (delivery.leaseLost) {
        const activeRun = [...activeProcesses.values()].find(({ run }) => run.devRunId === entry.runId)?.run;
        if (activeRun) scheduleLeaseLossTermination(activeRun);
      }
    }
  }
  // Terminal delivery is a strict last boundary. If telemetry is still
  // pending for a run, leave its terminal event spooled for the next cycle.
  for (const [runId, entry] of [...pendingTerminalSpool]) {
    if ([...pendingEventSpool.values()].some((event) => event.runId === runId)) continue;
    const delivery = await deliverEvent(runId, entry.payload);
    if (delivery.acknowledged || delivery.leaseLost) {
      pendingTerminalSpool.delete(runId);
      await saveTerminalSpool();
      if (delivery.leaseLost) {
        const activeRun = [...activeProcesses.values()].find(({ run }) => run.devRunId === runId)?.run;
        if (activeRun) scheduleLeaseLossTermination(activeRun);
      }
    }
  }
}

function spoolTerminalEvent(runId, payload) {
  pendingTerminalSpool.set(runId, { runId, payload, spooledAt: Date.now() });
  console.warn(`[run ${runId}] terminal event spooled for redrive (${pendingTerminalSpool.size} pending)`);
  return saveTerminalSpool();
}


loadTerminalSpool();
loadEventSpool();
setInterval(() => void flushEventSpools(), 10_000).unref?.();

function reportOutputDelta(run, text, channel = "stdout") {
  if (!text || run.finalized) return Promise.resolve(false);
  const bounded = truncateUtf8Tail(String(text), OUTPUT_COALESCE_MAX_BYTES);
  let entry = run.outputBuffers.get(channel);
  if (!entry) {
    entry = { text: "", bytes: 0, count: 0 };
    run.outputBuffers.set(channel, entry);
  }
  entry.text += bounded;
  entry.bytes += Buffer.byteLength(bounded, "utf8");
  entry.count += 1;
  if (entry.bytes >= OUTPUT_COALESCE_MAX_BYTES) return flushOutput(run, channel);
  if (!run.outputTimers.has(channel)) {
    run.outputTimers.set(channel, setTimeout(() => {
      run.outputTimers.delete(channel);
      void flushOutput(run, channel);
    }, OUTPUT_COALESCE_INTERVAL_MS));
  }
  return Promise.resolve(true);
}

const OUTPUT_COALESCE_INTERVAL_MS = 250;
const OUTPUT_COALESCE_MAX_BYTES = 4096;

function flushOutput(run, channel) {
  const entry = run.outputBuffers.get(channel);
  if (!entry) return Promise.resolve(false);
  run.outputBuffers.delete(channel);
  const timer = run.outputTimers.get(channel);
  if (timer) {
    clearTimeout(timer);
    run.outputTimers.delete(channel);
  }
  return enqueueRunEvent(run, {
    remote_run_id: run.remoteRunId,
    work_session_id: run.workSessionId || undefined,
    attempt_number: run.attemptNumber,
    dispatch_idempotency_key: run.dispatchIdempotencyKey,
    ...(run.readOnlyExecutionGrant ? { read_only_execution_grant: run.readOnlyExecutionGrant } : {}),
    type: "output_delta",
    payload: { text: entry.text, channel, coalesced: true, count: entry.count },
  }, false);
}

function flushAllOutput(run) {
  for (const channel of [...run.outputBuffers.keys()]) flushOutput(run, channel, true);
  for (const timer of run.outputTimers.values()) clearTimeout(timer);
  run.outputTimers.clear();
}

async function withRetry(fn, { retries = 2, backoff = 500 } = {}) {
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fn();
      if (r.ok) return true;
      if (i === retries) return false;
    } catch (err) {
      console.warn(`[retry ${i + 1}] ${err.message}`);
    }
    await sleep(backoff * Math.pow(2, i));
  }
  return false;
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[adapter] shutting down...");
  await Promise.all([...activeProcesses.values()].map(({ run }) => terminateRun(run, "adapter shutdown", "cancelled")));
  await flushEventSpools();
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Only auto-start when executed as the entry point (not when imported by a unit
// test). This lets src/acp-adapter.test.mjs import the pure builders and the
// fail-closed root validator without spinning up the HTTP server / registering
// an agent.
const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error("[adapter] fatal:", err);
    process.exit(1);
  });
}
