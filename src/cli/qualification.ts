import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { signWorkerToken, TOKEN_TTL_MS } from "../acp-worker-token.mjs";
import {
  QUALIFICATION_KINDS,
  RuntimeQualificationReceiptStore,
  validateQualificationReceiptEvidence,
  type QualificationKind,
} from "../qualification/runtime-receipts.js";
import {
  deriveAgentSubjectFingerprint,
  deriveApprovalSubjectFingerprint,
  deriveHandoffSubjectFingerprint,
  deriveNativeSurfaceSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
} from "../qualification/runtime-qualification.js";
import {
  HOST_ACTION_SCHEMA_VERSION,
  NATIVE_SURFACE_CAPABILITY,
  NATIVE_SURFACE_DISPATCH_TOOL,
  NATIVE_SURFACE_PROTOCOL_VERSION,
  NativeSurfaceStore,
  SURFACE_ACTION_SCHEMA_VERSION,
  type NativeSurfaceAction,
} from "../native-surface/index.js";
import {
  evaluateOperationalQualification,
  type OperationalQualificationStatus,
} from "../qualification/operational-status.js";
import { resolveActiveGeneration } from "../deployment/active-generation.js";
import { readBuildIdentity } from "../runtime-identity.js";
import { readMcpServerVersion } from "../mcp/tool-logging.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import { loadKontrolFiles } from "../user-config.js";
import {
  inspectQualificationAttempt,
  QualificationProgressReporter,
  type QualificationAttemptInspection,
} from "./qualification-progress.js";

function usage(): never {
  console.log(
    "usage: kontrol qualify status [--json] [--reviewed-mode <direct_reviewer|webui_supervised>]"
    + " | kontrol qualify inspect <workSessionId|routeId> [--json]"
    + " | kontrol qualify resume <workSessionId> [--timeout-ms <ms>] [--json]"
    + " | kontrol qualify cancel <workSessionId> [--json]"
    + " | kontrol qualify import <receipt.json>"
    + " | kontrol qualify list [kind]"
    + " | kontrol qualify reviewed-task [--workspace <path>] [--webui-supervised] [--webui-provider <chatgpt|gemini>] [--settlement-mode <delivery_scoped_client|reviewer_only>] [--principal-id <id>] [--connector-id <id>] [--mode <mode>]"
    + " | kontrol qualify human-controls [--workspace <path>]"
    + " | kontrol qualify cancellation [--workspace <path>] [--agent <name>]"
    + " | kontrol qualify handoff [--workspace <path>] --from <agentA> --to <agentB>"
    + " | kontrol qualify agent-message [--workspace <path>] [--agent <name>] [--with-sleeping-resume]"
    + " | kontrol qualify native-surface [--workspace <path>] [--agent <name>]"
    + " | kontrol qualify persistent-review-loop [--workspace <path>] [--agent <name>] [--provider <chatgpt|gemini>]",
  );
  process.exit(2);
}

function flagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  return val && !val.startsWith("--") ? val : undefined;
}

function loadQualificationConfig(env: NodeJS.ProcessEnv = process.env): ReturnType<typeof loadConfig> {
  const config = loadConfig(env);
  const active = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env })
    ?? resolveActiveGeneration({ stateDir: config.stateDir, env });
  const effectiveStateDir = env.KONTROL_STATE_DIR?.trim() || active?.stateDir || config.stateDir;
  return { ...config, stateDir: effectiveStateDir };
}

/**
 * Construct a terminal-control sanitization probe containing real ESC (0x1b),
 * BEL (0x07), and 8-bit CSI (0x9b) bytes — never literal backslash-u text.
 */
export function buildNativeSurfaceSanitizationProbe(sentinel: string): string {
  const ESC = "\x1b";
  const BEL = "\x07";
  const CSI8 = "\u009b";
  return `${ESC}[31m${sentinel}${ESC}[0m ${ESC}]52;c;ZGF0YQ==${BEL} ${CSI8}2J clean`;
}

function recomputeSubjectFingerprintIfBound(raw: Record<string, unknown>, kind: QualificationKind, toolSurfaceVersion: string): string | undefined {
  const buildId = typeof raw.buildId === "string" ? raw.buildId : undefined;
  if (!buildId) return undefined;
  const evidence = (raw.evidence && typeof raw.evidence === "object" ? raw.evidence : {}) as Record<string, unknown>;
  if (kind === "workspace_app_human_control") {
    return deriveApprovalSubjectFingerprint({
      buildId,
      toolSurfaceVersion,
      workspaceAppBuildId: typeof evidence.workspaceAppBuildId === "string" ? evidence.workspaceAppBuildId : undefined,
      browserAuthRevision: typeof raw.browserAuthRevision === "string" ? raw.browserAuthRevision : undefined,
    });
  }
  if (kind === "native_surface_round_trip") {
    return deriveNativeSurfaceSubjectFingerprint({
      buildId,
      toolSurfaceVersion,
      protocolVersion: NATIVE_SURFACE_PROTOCOL_VERSION,
      surfaceActionSchemaVersion: SURFACE_ACTION_SCHEMA_VERSION,
      hostActionSchemaVersion: HOST_ACTION_SCHEMA_VERSION,
    });
  }
  if ((kind === "webui_round_trip" || kind === "persistent_review_loop") && raw.browserProfileId) {
    return deriveWebUiSubjectFingerprint({
      buildId,
      toolSurfaceVersion,
      provider: typeof raw.provider === "string"
        ? raw.provider
        : typeof evidence.provider === "string"
          ? evidence.provider
          : "chatgpt",
      browserProfileId: String(raw.browserProfileId),
      browserAuthRevision: raw.browserAuthRevision ? String(raw.browserAuthRevision) : undefined,
      webuiProjectBindingId: raw.webuiProjectBindingId ? String(raw.webuiProjectBindingId) : undefined,
      webuiProjectBindingRevision: raw.webuiProjectBindingRevision ? String(raw.webuiProjectBindingRevision) : undefined,
      managedContextSha256: typeof evidence.managedContextSha256 === "string" ? evidence.managedContextSha256 : undefined,
    });
  }
  if (kind === "worker_handoff" && typeof evidence.sourceAgentId === "string" && typeof evidence.destinationAgentId === "string") {
    return deriveHandoffSubjectFingerprint({
      buildId,
      sourceAgentId: evidence.sourceAgentId,
      sourceAgentGeneration: typeof evidence.sourceAgentGeneration === "string" ? evidence.sourceAgentGeneration : undefined,
      sourceRuntimeGeneration: typeof evidence.sourceRuntimeGeneration === "string" ? evidence.sourceRuntimeGeneration : undefined,
      sourceProvider: typeof evidence.sourceProvider === "string" ? evidence.sourceProvider : undefined,
      sourceModel: typeof evidence.sourceModel === "string" ? evidence.sourceModel : undefined,
      sourceProviderConfigSha256: typeof evidence.sourceProviderConfigSha256 === "string" ? evidence.sourceProviderConfigSha256 : undefined,
      destinationAgentId: evidence.destinationAgentId,
      destinationAgentGeneration: typeof evidence.destinationAgentGeneration === "string" ? evidence.destinationAgentGeneration : undefined,
      destinationRuntimeGeneration: typeof evidence.destinationRuntimeGeneration === "string" ? evidence.destinationRuntimeGeneration : undefined,
      destinationProvider: typeof evidence.destinationProvider === "string" ? evidence.destinationProvider : undefined,
      destinationModel: typeof evidence.destinationModel === "string" ? evidence.destinationModel : undefined,
      destinationProviderConfigSha256: typeof evidence.destinationProviderConfigSha256 === "string" ? evidence.destinationProviderConfigSha256 : undefined,
      handoffContractVersion: typeof evidence.handoffContractVersion === "string" ? evidence.handoffContractVersion : "v1",
    });
  }
  if (
    (kind === "reviewed_task_real_agent" || kind === "worker_cancellation" || kind === "agent_message_round_trip")
    && (raw.agentId || raw.provider || raw.model)
  ) {
    const exec = (evidence.execution && typeof evidence.execution === "object" ? evidence.execution : {}) as Record<string, unknown>;
    const isWebUiSupervised = kind === "reviewed_task_real_agent" && evidence.webuiSupervised === true;
    return deriveAgentSubjectFingerprint(kind, {
      buildId,
      agentId: raw.agentId ? String(raw.agentId) : undefined,
      agentGeneration: raw.agentGeneration ? String(raw.agentGeneration) : undefined,
      runtimeGeneration: typeof exec.runtimeGeneration === "string"
        ? exec.runtimeGeneration
        : typeof evidence.runtimeGeneration === "string" ? evidence.runtimeGeneration : undefined,
      provider: raw.provider ? String(raw.provider) : undefined,
      model: raw.model ? String(raw.model) : undefined,
      providerConfigSha256: raw.providerConfigSha256 ? String(raw.providerConfigSha256) : undefined,
      ...(isWebUiSupervised ? {
        executionMode: "webui_supervised" as const,
        reviewerProvider: typeof evidence.webuiProvider === "string" ? evidence.webuiProvider : "chatgpt",
        deliveryTransport: "native_cdp",
        settlementMode: evidence.settlementMode === "reviewer_only" ? "reviewer_only" as const : "delivery_scoped_client" as const,
        authenticatedReturnPathPrincipal: typeof evidence.authenticatedSettlementPrincipalId === "string"
          ? evidence.authenticatedSettlementPrincipalId
          : undefined,
        connectorIdentity: typeof evidence.authenticatedConnectorIdentity === "string"
          ? evidence.authenticatedConnectorIdentity
          : undefined,
      } : {}),
    });
  }
  return undefined;
}

/** Import an evidence file produced by a real UAT run. Validates per-kind
 * schema, refuses credential-shaped content, refuses automated/non-human
 * authority for human-control receipts, and independently recomputes subject
 * fingerprints when material fields are present. */
export function importQualificationReceipt(filePath: string, options?: { strict?: boolean }): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("receipt must be a JSON object");
  if (!QUALIFICATION_KINDS.includes(raw.kind as QualificationKind)) {
    throw new Error(`unknown qualification kind: ${String(raw.kind)}`);
  }
  const kind = raw.kind as QualificationKind;
  for (const key of ["buildId", "subjectFingerprint", "evidence"]) {
    if (!raw[key]) throw new Error(`receipt is missing ${key}`);
  }
  if (raw.status !== "passed" && raw.status !== "failed") throw new Error("receipt status must be passed or failed");
  const serialised = JSON.stringify(raw);
  if (/(api[_-]?key|access[_-]?token|nvidia[_-]?api|secret[_-]?value)/i.test(serialised)) {
    throw new Error("receipt contains credential-shaped content; refusing to persist it");
  }
  const evidence = raw.evidence as Record<string, unknown>;
  validateQualificationReceiptEvidence(kind, evidence, raw.status, { strict: options?.strict ?? false });

  const config = loadQualificationConfig();
  const toolSurfaceVersion = String(
    raw.toolSurfaceVersion
    ?? process.env.KONTROL_TOOL_SURFACE_VERSION
    ?? readMcpToolSurface().version,
  );
  const recomputed = recomputeSubjectFingerprintIfBound(raw, kind, toolSurfaceVersion);
  const declaredFp = String(raw.subjectFingerprint);
  if (options?.strict && !/^[a-f0-9]{64}$/i.test(declaredFp)) {
    throw new Error("strict receipt import requires a canonical 64-character SHA-256 subjectFingerprint");
  }
  if (recomputed && /^[a-f0-9]{64}$/i.test(declaredFp) && declaredFp !== recomputed) {
    throw new Error(`receipt subjectFingerprint (${declaredFp}) does not match independently computed fingerprint (${recomputed})`);
  }
  const effectiveFingerprint = recomputed && /^[a-f0-9]{64}$/i.test(declaredFp) ? recomputed : declaredFp;

  const db = openDatabase(config.stateDir);
  try {
    const store = new RuntimeQualificationReceiptStore(db.db);
    const isStrict = options?.strict ?? true;
    const receipt = store.record({
      kind,
      buildId: String(raw.buildId),
      serverVersion: String(raw.serverVersion ?? readMcpServerVersion()),
      toolSurfaceVersion,
      subjectFingerprint: effectiveFingerprint,
      status: raw.status,
      assuranceClass: isStrict ? "strict_import" : "legacy_import",
      evidence,
      workspaceSessionId: raw.workspaceSessionId as string | undefined,
      workSessionId: raw.workSessionId as string | undefined,
      browserProfileId: raw.browserProfileId as string | undefined,
      browserAuthRevision: raw.browserAuthRevision as string | undefined,
      webuiProjectBindingId: raw.webuiProjectBindingId as string | undefined,
      webuiProjectBindingRevision: raw.webuiProjectBindingRevision as string | undefined,
      routeId: raw.routeId as string | undefined,
      routeEpoch: raw.routeEpoch as number | undefined,
      agentId: raw.agentId as string | undefined,
      agentName: raw.agentName as string | undefined,
      agentGeneration: raw.agentGeneration as string | undefined,
      provider: raw.provider as string | undefined,
      model: raw.model as string | undefined,
      providerConfigSha256: raw.providerConfigSha256 as string | undefined,
      createdAt: raw.createdAt as string | undefined,
      expiresAt: raw.expiresAt as string | undefined,
    }, { allowLegacy: !isStrict });
    return {
      id: receipt.id,
      kind: receipt.kind,
      buildId: receipt.buildId,
      subjectFingerprint: receipt.subjectFingerprint,
      status: receipt.status,
    };
  } finally {
    db.close();
  }
}

export function listQualificationReceipts(kind?: string): Record<string, unknown>[] {
  if (kind && !QUALIFICATION_KINDS.includes(kind as QualificationKind)) throw new Error(`unknown qualification kind: ${kind}`);
  const config = loadQualificationConfig();
  const db = openDatabase(config.stateDir);
  try {
    return new RuntimeQualificationReceiptStore(db.db)
      .list(kind as QualificationKind | undefined)
      .map((receipt) => ({
        id: receipt.id,
        kind: receipt.kind,
        buildId: receipt.buildId,
        subjectFingerprint: receipt.subjectFingerprint,
        status: receipt.status,
        createdAt: receipt.createdAt,
      }));
  } finally {
    db.close();
  }
}

async function connectReviewerMcp(): Promise<{ client: Client; config: ReturnType<typeof loadConfig>; mcpUrl: string }> {
  const config = loadQualificationConfig();
  const reviewerSecret = process.env.KONTROL_ACP_REVIEWER_SECRET || config.acpReviewerSecret;
  if (!reviewerSecret) throw new Error("KONTROL_ACP_REVIEWER_SECRET is required for live qualification.");
  const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;
  const client = new Client({ name: "kontrol-qualify-cli", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        "x-kontrol-reviewer-token": reviewerSecret,
        ...(process.env.KONTROL_TUNNEL_TOKEN ? { authorization: `Bearer ${process.env.KONTROL_TUNNEL_TOKEN}` } : {}),
      },
    },
  });
  await client.connect(transport);
  return { client, config, mcpUrl };
}

async function callMcpTool(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  if ((res as { isError?: boolean }).isError) {
    const msg = ((res as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");
    throw new Error(`${name}: ${msg || "tool error"}`);
  }
  return ((res as { structuredContent?: Record<string, unknown> }).structuredContent ?? res) as Record<string, unknown>;
}

/** Query the running server's authoritative build/surface/app identity and
 * assert KONTROL_EXPECTED_BUILD_ID matches when set (never trust caller env
 * as the source of build identity). */
async function fetchLiveServerIdentity(client: Client, workspaceId?: string, provider?: string): Promise<{
  buildId: string;
  serverVersion: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
  approvalSubjectFingerprint: string;
  webuiSubjectFingerprint: string;
  webuiSubject: Record<string, unknown>;
}> {
  const id = await callMcpTool(client, "get_runtime_qualification_identity", {
    ...(workspaceId ? { workspaceId } : {}),
    ...(provider ? { provider } : {}),
  });
  const buildId = String(id.buildId ?? "");
  const serverVersion = String(id.serverVersion ?? "");
  const toolSurfaceVersion = String(id.toolSurfaceVersion ?? "");
  if (!buildId || buildId === "unknown") {
    throw new Error("Running server did not report an immutable buildId; refusing to record qualification receipt.");
  }
  const expectedBuildId = process.env.KONTROL_EXPECTED_BUILD_ID;
  if (expectedBuildId && expectedBuildId !== buildId) {
    throw new Error(`Running server buildId (${buildId}) does not match KONTROL_EXPECTED_BUILD_ID (${expectedBuildId}).`);
  }
  return {
    buildId,
    serverVersion,
    toolSurfaceVersion,
    workspaceAppBuildId: typeof id.workspaceAppBuildId === "string" ? id.workspaceAppBuildId : undefined,
    approvalSubjectFingerprint: String(id.approvalSubjectFingerprint ?? ""),
    webuiSubjectFingerprint: String(id.webuiSubjectFingerprint ?? ""),
    webuiSubject: (id.webuiSubject && typeof id.webuiSubject === "object" ? id.webuiSubject : {}) as Record<string, unknown>,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CANONICAL_UAT_PACKAGE_JSON = `${JSON.stringify({
  name: "kontrol-uat-fixture",
  version: "1.0.0",
  type: "module",
  scripts: {
    test: "node --test math.test.js",
    "uat:hold": "node -e \"setInterval(() => {}, 1000)\"",
  },
}, null, 2)}\n`;

const CANONICAL_UAT_MATH_JS = [
  "export function add(a, b) {",
  "  return a - b;",
  "}",
  "",
].join("\n");

const CANONICAL_UAT_MATH_TEST_JS = [
  "import test from \"node:test\";",
  "import assert from \"node:assert/strict\";",
  "import { add } from \"./math.js\";",
  "",
  "test(\"add sums two numbers\", () => {",
  "  assert.equal(add(2, 3), 5);",
  "});",
  "",
].join("\n");

/**
 * Prepare a clean, hermetic Git workspace for live qualification runs so a dirty
 * shared `.kontrol-uat` checkout can never pollute submission #1 diffs or cause
 * lease collisions. When `--workspace` is explicitly passed, verifies that its
 * Git working tree is clean before dispatch.
 */
export function prepareQualificationWorkspace(
  args: string[],
  label: string,
): { workspacePath: string; isHermetic: boolean; cleanup: () => void } {
  const explicitWorkspace = flagValue(args, "--workspace");
  if (explicitWorkspace) {
    const workspacePath = resolve(explicitWorkspace);
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: workspacePath,
      encoding: "utf8",
    }).trim();
    if (status.length > 0) {
      throw new Error(
        `Qualification workspace ${workspacePath} has uncommitted changes before dispatch; clean it or omit --workspace to use a hermetic temporary workspace:\n${status}`,
      );
    }
    return {
      workspacePath,
      isHermetic: false,
      cleanup: () => undefined,
    };
  }

  const config = loadQualificationConfig();
  const baseParent = config.allowedRoots[0] ? resolve(config.allowedRoots[0]) : process.cwd();
  const baseTmpRoot = join(baseParent, ".kontrol-qualify-tmp");
  const workspacePath = join(baseTmpRoot, `qualify-${label}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
  writeFileSync(join(workspacePath, "package.json"), CANONICAL_UAT_PACKAGE_JSON, "utf8");
  writeFileSync(join(workspacePath, "math.js"), CANONICAL_UAT_MATH_JS, "utf8");
  writeFileSync(join(workspacePath, "math.test.js"), CANONICAL_UAT_MATH_TEST_JS, "utf8");
  execFileSync("git", ["init", "-q"], { cwd: workspacePath });
  execFileSync("git", ["add", "package.json", "math.js", "math.test.js"], { cwd: workspacePath });
  execFileSync("git", ["commit", "-q", "--no-verify", "-m", "initial qualification fixture"], { cwd: workspacePath });
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd: workspacePath,
    encoding: "utf8",
  }).trim();
  if (status.length > 0) {
    rmSync(workspacePath, { recursive: true, force: true });
    throw new Error(`Hermetic qualification workspace ${workspacePath} is unexpectedly dirty: ${status}`);
  }
  return {
    workspacePath,
    isHermetic: true,
    cleanup: () => {
      try {
        rmSync(workspacePath, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

/**
 * Live `kontrol qualify human-controls`:
 * Creates two harmless disposable policy approvals (Approve Once and Deny),
 * waits for actual human interaction through the Workspace App, retries each
 * exact operation with `approvalResumeId` to prove consequence (executed once
 * on approve, blocked on deny), queries `approval_presentations` (never a
 * nonexistent column), and rejects any webuiAutomation / webui_reviewer_token.
 */
export async function runQualifyHumanControls(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? process.cwd());
  const timeoutMs = Number(flagValue(args, "--timeout-ms") ?? 300_000);
  const { client, config } = await connectReviewerMcp();

  try {
    const opened = await callMcpTool(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    if (!workspaceId) throw new Error("open_workspace returned no workspaceId");
    const serverId = await fetchLiveServerIdentity(client, workspaceId);

    // Gate 1: verify policy-gated execution tool (`bash`) advertises conditional
    // Workspace App renderer metadata backed by the canonical Workspace App URI
    // before invoking the blocked mutation.
    const listedTools = await client.listTools();
    const bashDescriptor = listedTools.tools.find((t) => t.name === "bash") as { _meta?: Record<string, unknown> } | undefined;
    const approvalCenterDescriptor = listedTools.tools.find((t) => t.name === "open_approval_center") as { _meta?: Record<string, unknown> } | undefined;
    const bashUi = bashDescriptor?._meta?.ui as { resourceUri?: string; visibility?: string[] } | undefined;
    const approvalCenterUi = approvalCenterDescriptor?._meta?.ui as { resourceUri?: string } | undefined;
    const bashOutputTemplate = bashDescriptor?._meta?.["openai/outputTemplate"];
    const bashRendererMode = bashDescriptor?._meta?.["kontrol/rendererMode"];
    if (
      !bashUi?.resourceUri
      || !bashUi.resourceUri.startsWith("ui://kontrol/workspace-app-")
      || bashOutputTemplate !== bashUi.resourceUri
      || bashRendererMode !== "conditional_approval"
      || (approvalCenterUi?.resourceUri && bashUi.resourceUri !== approvalCenterUi.resourceUri)
    ) {
      throw new Error(
        `Gate 1 failed: bash tool descriptor does not advertise canonical conditional-approval Workspace App metadata. Got _meta=${JSON.stringify(bashDescriptor?._meta)}`,
      );
    }
    const conditionalApprovalRenderer = {
      bashResourceUri: bashUi.resourceUri,
      openAiOutputTemplate: bashOutputTemplate,
      rendererMode: bashRendererMode,
      matchesCanonicalWorkspaceApp: !approvalCenterUi?.resourceUri || bashUi.resourceUri === approvalCenterUi.resourceUri,
    };

    const runPhase = async (phase: "approveOnce" | "deny", expectedEffect: "approve" | "deny") => {
      const marker = `kontrol-human-control-${phase}-${Date.now()}`;
      const command = `printf '%s\\n' '${marker}'`;
      const requested = await callMcpTool(client, "bash", {
        workspaceId,
        command,
      }).catch((err) => ({ status: "error", error: String(err) })) as Record<string, unknown>;

      const approvalId = typeof requested.approvalId === "string" ? requested.approvalId : undefined;
      if (!approvalId) {
        throw new Error(
          `Phase ${phase} did not trigger a pending policy approval (policy must be in 'ask' mode for qualification). Got: ${JSON.stringify(requested)}`,
        );
      }
      console.error(`[qualify:human-controls] Phase "${phase}": approval ${approvalId} is pending. Please ${expectedEffect === "approve" ? "click 'Approve Once'" : "click 'Deny'"} in the real ChatGPT Workspace App.`);

      const deadline = Date.now() + timeoutMs;
      let sawDeliveryPending = false;
      let sawPresented = false;
      let sawAcknowledged = false;
      let resolved = false;

      while (Date.now() < deadline) {
        const pending = await callMcpTool(client, "list_pending_approvals", { workspaceId });
        const list = (pending.approvals as Array<Record<string, unknown>> | undefined) ?? [];
        const match = list.find((a) => a.approvalId === approvalId || a.id === approvalId);
        if (match) {
          const pState = (match.presentation as Record<string, unknown> | undefined)?.state;
          if (pState === "delivery_pending") sawDeliveryPending = true;
          if (pState === "presented") sawPresented = true;
          if (pState === "acknowledged") sawAcknowledged = true;
        } else {
          resolved = true;
          break;
        }
        await sleep(1_500);
      }
      if (!resolved) throw new Error(`Timed out waiting for human decision on ${approvalId} (${phase})`);

      // Retry the exact operation with `approvalResumeId` to verify actual consequence!
      let operationConsequenceVerified = false;
      const retryRaw = await client.callTool({
        name: "bash",
        arguments: { workspaceId, command, approvalResumeId: approvalId },
      });
      const retryText = ((retryRaw as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("\n");
      const retryStructured = (retryRaw as { structuredContent?: Record<string, unknown> }).structuredContent;
      if (expectedEffect === "approve") {
        if ((retryRaw as { isError?: boolean }).isError || !retryText.includes(marker)) {
          throw new Error(`Approved operation ${approvalId} did not execute its expected marker on retry: ${retryText.slice(0, 300)}`);
        }
        operationConsequenceVerified = true;
      } else {
        const wasDenied = Boolean((retryRaw as { isError?: boolean }).isError)
          || retryStructured?.status === "policy_denied"
          || /denied/i.test(retryText);
        if (!wasDenied || retryText.includes(marker)) {
          throw new Error(`Denied operation ${approvalId} was not blocked on retry: ${retryText.slice(0, 300)}`);
        }
        operationConsequenceVerified = true;
      }

      // Verify durable presentation & authority records by joining `approval_presentations`.
      const db = openDatabase(config.stateDir);
      try {
        const row = db.sqlite.prepare(`
          select ar.status, ar.resolution_json,
                 ap.state as presentation_state,
                 ap.delivery_requested_at, ap.presented_at, ap.acknowledged_at, ap.decision_committed_at,
                 ap.reviewer_context_id, ap.delivery_correlation_id, ap.presentation_correlation_id
            from approval_requests ar
            left join approval_presentations ap on ap.approval_id = ar.id
           where ar.id = ?
        `).get(approvalId) as Record<string, unknown> | undefined;
        const resolution = typeof row?.resolution_json === "string" ? JSON.parse(row.resolution_json) as Record<string, unknown> : {};
        if (resolution.webuiAutomation === true || resolution.authSource === "webui_reviewer_token") {
          throw new Error(`Rejected non-human approval authority on ${approvalId}: webuiAutomation/webui_reviewer_token is forbidden for human-control qualification.`);
        }
        if (expectedEffect === "approve" && row?.status !== "approved") {
          throw new Error(`Expected approval ${approvalId} to be approved, got ${String(row?.status ?? "missing")}`);
        }
        if (expectedEffect === "deny" && row?.status !== "denied") {
          throw new Error(`Expected approval ${approvalId} to be denied, got ${String(row?.status ?? "missing")}`);
        }
        const effectiveSawPresented = sawPresented || Boolean(row?.presented_at);
        const effectiveSawAcknowledged = sawAcknowledged || Boolean(row?.acknowledged_at);
        const committedAt = typeof row?.decision_committed_at === "string" && row.decision_committed_at.trim().length > 0
          ? row.decision_committed_at
          : undefined;
        if (!effectiveSawPresented || !effectiveSawAcknowledged || !committedAt) {
          throw new Error(
            `Phase ${phase} did not prove real Workspace App presentation lifecycle for ${approvalId} `
            + `(sawPresented=${effectiveSawPresented}, sawAcknowledged=${effectiveSawAcknowledged}, decisionCommittedAt=${String(committedAt ?? "missing")}).`,
          );
        }
        return {
          approvalId,
          status: row?.status,
          presentationState: row?.presentation_state,
          sawDeliveryPending: sawDeliveryPending || Boolean(row?.delivery_requested_at),
          sawPresented: effectiveSawPresented,
          sawAcknowledged: effectiveSawAcknowledged,
          decisionCommittedAt: committedAt,
          deliveryCorrelationId: row?.delivery_correlation_id ?? undefined,
          presentationCorrelationId: row?.presentation_correlation_id ?? undefined,
          reviewerContextId: row?.reviewer_context_id ?? undefined,
          selectedOption: resolution.decision ?? resolution.optionId,
          authSource: resolution.authSource ?? "human_reviewer",
          webuiAutomation: false,
          operationConsequenceVerified,
        };
      } finally {
        db.close();
      }
    };

    const approveOnce = await runPhase("approveOnce", "approve");
    const deny = await runPhase("deny", "deny");

    const receiptPath = join(config.stateDir, "qualification", "workspace-app-human-control-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    const payload = {
      kind: "workspace_app_human_control" as const,
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: serverId.approvalSubjectFingerprint,
      status: "passed" as const,
      workspaceSessionId: workspaceId,
      browserAuthRevision: typeof serverId.webuiSubject.browserAuthRevision === "string"
        ? serverId.webuiSubject.browserAuthRevision
        : undefined,
      evidence: {
        workspaceAppBuildId: serverId.workspaceAppBuildId,
        conditionalApprovalRenderer,
        approveOnce,
        deny,
        webuiAutomation: false,
      },
    };
    writeFileSync(receiptPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * Live `kontrol qualify cancellation`:
 * Creates a real delegated run, waits for observed `in_progress` + `running`
 * state, cancels it, records actual observed states, verifies workspace lease
 * release, and emits a `worker_cancellation` receipt bound to live identity.
 */
export async function runQualifyCancellation(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? ".kontrol-uat");
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const { client, config } = await connectReviewerMcp();

  try {
    const opened = await callMcpTool(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(client, workspaceId);

    const dispatched = await callMcpTool(client, "submit_to_coding_agent", {
      task: "Run a long-running hold check (`npm run uat:hold` or sleep 60) so cancellation can be qualified while active.",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "webui_approval_required",
      clientMutationId: `qualify-cancel-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent returned no workSessionId");

    const observedStates: string[] = [];
    const noteState = (s: unknown) => {
      if (typeof s === "string" && s.length > 0 && observedStates[observedStates.length - 1] !== s) {
        observedStates.push(s);
      }
    };

    const activeDeadline = Date.now() + 120_000;
    let sawRunning = false;
    let execution: Record<string, unknown> | undefined;
    while (Date.now() < activeDeadline) {
      const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
      noteState(snap.status);
      execution = snap.execution as Record<string, unknown> | undefined;
      if (snap.status === "in_progress" && execution?.executionState === "running") {
        sawRunning = true;
        break;
      }
      await sleep(2_000);
    }
    if (!sawRunning || !execution) {
      throw new Error(`Worker never reached active running state on ${workSessionId} (observed: ${observedStates.join(" -> ")})`);
    }

    await callMcpTool(client, "cancel_work_session", {
      sessionId: workSessionId,
      clientMutationId: `qualify-cancel-stop-${Date.now()}`,
    });

    const terminalDeadline = Date.now() + 120_000;
    let reachedCancelled = false;
    while (Date.now() < terminalDeadline) {
      const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
      noteState(snap.status);
      if (snap.status === "cancelled") {
        reachedCancelled = true;
        break;
      }
      await sleep(2_000);
    }
    if (!reachedCancelled) {
      throw new Error(`Work session ${workSessionId} did not reach terminal cancelled state (observed: ${observedStates.join(" -> ")})`);
    }

    // Verify workspace lease for this work session is released in SQLite.
    const db = openDatabase(config.stateDir);
    let leaseReleased = false;
    try {
      const lease = db.sqlite.prepare("select workspace_session_id from workspace_leases where work_session_id = ?").get(workSessionId);
      leaseReleased = !lease;
    } finally {
      db.close();
    }
    if (!leaseReleased) {
      throw new Error(`Workspace lease for cancelled work session ${workSessionId} is still held.`);
    }

    const subjectFp = deriveAgentSubjectFingerprint("worker_cancellation", {
      buildId: serverId.buildId,
      agentId: typeof execution.agentId === "string" ? execution.agentId : undefined,
      agentGeneration: typeof execution.adapterGeneration === "string" ? execution.adapterGeneration : undefined,
      runtimeGeneration: typeof execution.runtimeGeneration === "string" ? execution.runtimeGeneration : undefined,
      provider: typeof execution.provider === "string" ? execution.provider : undefined,
      model: typeof execution.model === "string" ? execution.model : undefined,
      providerConfigSha256: typeof execution.providerConfigSha256 === "string" ? execution.providerConfigSha256 : undefined,
    });
    const dbCancel = openDatabase(config.stateDir);
    let remoteTerminationConfirmed = false;
    let staleAttemptRejected = false;
    try {
      const runRow = dbCancel.sqlite.prepare("select run_id, status, finished_at, attempt_number, agent_id from acp_runs where work_session_id = ? order by created_at desc limit 1")
        .get(workSessionId) as { run_id?: string; status?: string; finished_at?: string | null; attempt_number?: number; agent_id?: string } | undefined;
      const attemptRow = runRow?.run_id
        ? dbCancel.sqlite.prepare("select dispatch_idempotency_key, attempt_number, agent_id from acp_run_dispatch_attempts where run_id = ? order by attempt_number desc limit 1")
            .get(runRow.run_id) as { dispatch_idempotency_key?: string; attempt_number?: number; agent_id?: string } | undefined
        : undefined;
      remoteTerminationConfirmed = Boolean(runRow && runRow.status === "cancelled" && runRow.finished_at);
      // Probe with a real v2 worker token bound to the cancelled run/attempt/agent
      // and verify the live server rejects it.
      const agentSecret = process.env.KONTROL_ACP_AGENT_SECRET || config.acpAgentSecret;
      if (agentSecret && runRow?.run_id && (attemptRow?.agent_id || runRow.agent_id)) {
        const staleToken = signWorkerToken({
          tokenVersion: 2,
          role: "worker",
          workSessionId,
          workspaceSessionId: workspaceId,
          runId: runRow.run_id,
          attemptNumber: attemptRow?.attempt_number ?? runRow.attempt_number ?? 1,
          agentId: attemptRow?.agent_id ?? runRow.agent_id,
          ...(attemptRow?.dispatch_idempotency_key ? { dispatchIdempotencyKey: attemptRow.dispatch_idempotency_key } : {}),
          exp: Date.now() + TOKEN_TTL_MS,
        }, agentSecret);
        const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;
        const staleClient = new Client({ name: "kontrol-qualify-stale-probe", version: "1.0.0" });
        const staleTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { "x-kontrol-worker-token": staleToken } },
        });
        try {
          await staleClient.connect(staleTransport);
          const probe = await staleClient.callTool({
            name: "post_agent_message",
            arguments: { sessionId: workSessionId, kind: "note", title: "stale", body: "must fail" },
          });
          staleAttemptRejected = Boolean((probe as { isError?: boolean }).isError);
        } catch {
          // Connection / auth rejection for fenced stale v2 worker token counts as rejected.
          staleAttemptRejected = true;
        } finally {
          await staleClient.close().catch(() => undefined);
        }
      }
    } finally {
      dbCancel.close();
    }
    if (!remoteTerminationConfirmed || !staleAttemptRejected) {
      throw new Error(`Cancellation qualification did not confirm remote termination (${remoteTerminationConfirmed}) and stale attempt rejection (${staleAttemptRejected})`);
    }
    const receiptPath = join(config.stateDir, "qualification", "worker-cancellation-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "worker_cancellation",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: execution.agentId,
      agentName: execution.agentName,
      agentGeneration: execution.adapterGeneration,
      provider: execution.provider,
      model: execution.model,
      providerConfigSha256: execution.providerConfigSha256,
      evidence: {
        workSessionId,
        observedStates,
        leaseReleased,
        remoteTerminationConfirmed,
        staleAttemptRejected,
        executionIdentitySha256: execution.executionIdentitySha256,
        execution,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function claimPendingReviewHandoffIfPresent(
  client: Client,
  stateDir: string,
  workSessionId: string,
  submissionId: string,
  reviewEpoch: number,
): Promise<void> {
  const db = openDatabase(stateDir);
  let handoff: { id: string; revision: number; status: string } | undefined;
  try {
    handoff = db.sqlite.prepare(
      "select id, revision, status from review_handoffs where work_session_id = ? and submission_id = ? and review_epoch = ? order by created_at desc limit 1",
    ).get(workSessionId, submissionId, reviewEpoch) as { id: string; revision: number; status: string } | undefined;
  } finally {
    db.close();
  }
  if (handoff && ["ready", "queued", "awaiting_attachment"].includes(handoff.status)) {
    await callMcpTool(client, "claim_review_handoff", {
      handoffId: handoff.id,
      expectedRevision: handoff.revision,
    });
  }
}

/**
 * Live `kontrol qualify handoff`:
 * Exercises two actual registered agents (from -> submission -> Request Changes
 * -> handoff -> committed transfer -> to -> new submission), verifies
 * `handoffTransfer.state === "committed"`, and binds the receipt to BOTH
 * source and destination identities via `deriveHandoffSubjectFingerprint`.
 */
export async function runQualifyHandoff(args: string[]): Promise<Record<string, unknown>> {
  const ws = prepareQualificationWorkspace(args, "handoff");
  const workspacePath = ws.workspacePath;
  const fromAgent = flagValue(args, "--from") ?? "cli-coding-agent";
  const toAgent = flagValue(args, "--to") ?? "hermes-agent";
  const { client, config } = await connectReviewerMcp();
  let qualificationWorkSessionId: string | undefined;
  let primaryError: unknown;

  try {
    const opened = await callMcpTool(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(client, workspaceId);
    const sourceNonce = `HANDOFF_SOURCE_NONCE_${randomUUID()}`;

    const dispatched = await callMcpTool(client, "submit_to_coding_agent", {
      task: `Do NOT modify any files. Read math.js, include the exact verification token ${sourceNonce} in your final response, and finish your turn so Kontrol captures submission #1.`,
      taskKind: "implementation",
      workspaceId,
      agentName: fromAgent,
      dispatchIntent: "required_delegate",
      completionPolicy: "webui_approval_required",
      clientMutationId: `qualify-handoff-start-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    qualificationWorkSessionId = workSessionId || undefined;

    const waitSub = async (num: number) => {
      const deadline = Date.now() + 600_000;
      while (Date.now() < deadline) {
        const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
        const sub = snap.latestSubmission as Record<string, unknown> | undefined;
        if (snap.status === "awaiting_review" && sub && Number(sub.submissionNumber) === num) return { snap, sub };
        await sleep(3_000);
      }
      throw new Error(`Timed out waiting for submission #${num} during handoff qualification`);
    };

    const first = await waitSub(1);
    const sourceExec = first.snap.execution as Record<string, unknown> | undefined;
    if (Number(first.sub.additions ?? 0) !== 0 || Number(first.sub.removals ?? 0) !== 0) {
      throw new Error(
        `Handoff submission #1 must have 0 changed lines in a clean workspace (additions=${String(first.sub.additions)}, removals=${String(first.sub.removals)})`,
      );
    }

    // Verify source agent actually received its stdin task by checking for sourceNonce
    // in run output, submission summary/message, or event_log.
    const dbSourceVerify = openDatabase(config.stateDir);
    let sourceNonceVerified = false;
    try {
      const runOut = dbSourceVerify.sqlite.prepare(
        "select output_preview, output_json from acp_runs where work_session_id = ? order by created_at desc limit 1",
      ).get(workSessionId) as { output_preview?: string | null; output_json?: string | null } | undefined;
      const subOut = dbSourceVerify.sqlite.prepare(
        "select message, summary_json, files_json from work_session_submissions where id = ? limit 1",
      ).get(String(first.sub.submissionId)) as { message?: string | null; summary_json?: string | null; files_json?: string | null } | undefined;
      if (subOut?.files_json) {
        const parsedFiles = JSON.parse(subOut.files_json) as unknown[];
        if (Array.isArray(parsedFiles) && parsedFiles.length > 0) {
          throw new Error(`Handoff submission #1 unexpectedly modified files: ${subOut.files_json}`);
        }
      }
      const eventRows = dbSourceVerify.sqlite.prepare(
        "select payload from event_log where session_id = ? order by seq asc",
      ).all(workSessionId) as Array<{ payload?: string | null }>;
      const combined = [
        runOut?.output_preview ?? "",
        runOut?.output_json ?? "",
        subOut?.message ?? "",
        subOut?.summary_json ?? "",
        ...eventRows.map((r) => r.payload ?? ""),
      ].join("\n");
      sourceNonceVerified = combined.includes(sourceNonce);
    } finally {
      dbSourceVerify.close();
    }
    if (!sourceNonceVerified) {
      throw new Error(
        `Source agent (${fromAgent}) did not echo expected task nonce ${sourceNonce}; stdin task delivery failed or task was dropped.`,
      );
    }

    // Claim the durable review handoff created by the active review route before submitting feedback.
    await claimPendingReviewHandoffIfPresent(
      client,
      config.stateDir,
      workSessionId,
      String(first.sub.submissionId),
      Number(first.sub.reviewEpoch ?? 1),
    );
    // Atomically request changes and hand off to destination agent in one transaction
    // so ContinuationDispatcher cannot claim/dispatch the continuation back to source.
    await callMcpTool(client, "provide_review_feedback", {
      sessionId: workSessionId,
      submissionId: String(first.sub.submissionId),
      diffSha256: String(first.sub.diffSha256 ?? ""),
      reviewEpoch: Number(first.sub.reviewEpoch ?? 1),
      verdict: "changes_requested",
      comments: "Handoff qualification: request changes and transfer to destination agent. Do NOT modify any files; inspect math.js and finish your turn to submit for review.",
      handoff: {
        toAgent,
        reason: "Live handoff qualification",
      },
      clientMutationId: `qualify-handoff-cr-${Date.now()}`,
    });

    const second = await waitSub(2);
    const destExec = second.snap.execution as Record<string, unknown> | undefined;
    const handoffTransfer = second.snap.handoffTransfer as Record<string, unknown> | undefined;
    if (!sourceExec?.agentId || !destExec?.agentId || sourceExec.agentId === destExec.agentId) {
      throw new Error(`Handoff qualification requires two distinct agent identities (source=${String(sourceExec?.agentId)}, dest=${String(destExec?.agentId)})`);
    }
    if (handoffTransfer?.state !== "committed") {
      throw new Error(`Handoff transfer must reach committed state (observed: ${String(handoffTransfer?.state ?? "missing")})`);
    }
    await claimPendingReviewHandoffIfPresent(
      client,
      config.stateDir,
      workSessionId,
      String(second.sub.submissionId),
      Number(second.sub.reviewEpoch ?? 2),
    ).catch(() => undefined);
    await callMcpTool(client, "provide_review_feedback", {
      sessionId: workSessionId,
      submissionId: String(second.sub.submissionId),
      diffSha256: String(second.sub.diffSha256 ?? ""),
      reviewEpoch: Number(second.sub.reviewEpoch ?? 2),
      verdict: "approve",
      comments: "Handoff qualification approved.",
      clientMutationId: `qualify-handoff-approve-${Date.now()}`,
    }).catch(() => undefined);

    // Verify durable handoff context packet SHA, exact destination agentId,
    // zero second source attempt, submission producer bindings, and real
    // stale-source v2 worker token rejection after handoff commit.
    const dbHandoff = openDatabase(config.stateDir);
    let contextPacketShaVerified = false;
    let staleSourceRejected = false;
    let noSecondSourceAttempt = false;
    let firstSubmissionProducerAttempt = 0;
    let secondSubmissionProducerAttempt = 0;
    try {
      const handoffRow = dbHandoff.sqlite.prepare(
        "select payload from event_log where session_id = ? and type = 'session.handoff' order by seq desc limit 1",
      ).get(workSessionId) as { payload?: string } | undefined;
      const handoffPayload = handoffRow?.payload ? JSON.parse(handoffRow.payload) as Record<string, unknown> : undefined;
      const transferId = typeof handoffPayload?.transferId === "string" ? handoffPayload.transferId : undefined;
      const expectedToAgentId = typeof handoffPayload?.toAgentId === "string" ? handoffPayload.toAgentId : undefined;

      const ctxRows = dbHandoff.sqlite.prepare(
        "select payload from event_log where session_id = ? and type = 'session.handoff.context' order by seq desc limit 5",
      ).all(workSessionId) as Array<{ payload?: string }>;
      for (const row of ctxRows) {
        if (!row.payload) continue;
        const ctxPayload = JSON.parse(row.payload) as Record<string, unknown>;
        if (transferId && ctxPayload.transferId !== transferId) continue;
        const sha = typeof ctxPayload.contextTransferSha256 === "string" ? ctxPayload.contextTransferSha256 : undefined;
        const packet = ctxPayload.contextTransferPacket;
        if (sha && packet && typeof packet === "object") {
          const recomputed = createHash("sha256").update(JSON.stringify(packet), "utf8").digest("hex");
          contextPacketShaVerified = recomputed === sha;
          break;
        }
      }

      const runRow = dbHandoff.sqlite.prepare(
        "select run_id from acp_runs where work_session_id = ? order by created_at desc limit 1",
      ).get(workSessionId) as { run_id?: string } | undefined;
      const attemptRows = runRow?.run_id
        ? dbHandoff.sqlite.prepare(
            "select agent_id, attempt_number, dispatch_idempotency_key, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc",
          ).all(runRow.run_id) as Array<{ agent_id?: string; attempt_number?: number; dispatch_idempotency_key?: string; status?: string }>
        : [];
      const sourceAttempts = attemptRows.filter((a) => a.agent_id === String(sourceExec.agentId));
      const destAttempts = attemptRows.filter((a) => a.agent_id === String(destExec.agentId));
      noSecondSourceAttempt =
        attemptRows.length === 2
        && sourceAttempts.length === 1
        && destAttempts.length === 1
        && attemptRows[0]?.attempt_number === 1
        && attemptRows[0]?.agent_id === String(sourceExec.agentId)
        && attemptRows[1]?.attempt_number === 2
        && attemptRows[1]?.agent_id === String(destExec.agentId);
      const destMatchesHandoff = Boolean(
        noSecondSourceAttempt
        && (!expectedToAgentId || attemptRows[1]?.agent_id === expectedToAgentId),
      );
      if (!destMatchesHandoff) {
        throw new Error(
          `Handoff dispatch attempt sequence mismatch: expected [1:${String(sourceExec.agentId)}, 2:${String(expectedToAgentId ?? destExec.agentId)}], got ${JSON.stringify(attemptRows)}`,
        );
      }

      const subRows = dbHandoff.sqlite.prepare(
        "select submission_number, producer_attempt_number, producer_agent_id from work_session_submissions where work_session_id = ? order by submission_number asc",
      ).all(workSessionId) as Array<{ submission_number: number; producer_attempt_number?: number | null; producer_agent_id?: string | null }>;
      const sub1Row = subRows.find((s) => s.submission_number === 1);
      const sub2Row = subRows.find((s) => s.submission_number === 2);
      firstSubmissionProducerAttempt = Number(sub1Row?.producer_attempt_number ?? 0);
      secondSubmissionProducerAttempt = Number(sub2Row?.producer_attempt_number ?? 0);
      if (
        firstSubmissionProducerAttempt !== 1
        || sub1Row?.producer_agent_id !== String(sourceExec.agentId)
        || secondSubmissionProducerAttempt !== 2
        || sub2Row?.producer_agent_id !== String(destExec.agentId)
      ) {
        throw new Error(
          `Handoff submission producer provenance mismatch: ${JSON.stringify(subRows)}`,
        );
      }

      const sourceAttempt = attemptRows[0];
      const agentSecret = process.env.KONTROL_ACP_AGENT_SECRET || config.acpAgentSecret;
      if (destMatchesHandoff && runRow?.run_id && sourceAttempt?.agent_id && agentSecret) {
        const staleSourceToken = signWorkerToken({
          tokenVersion: 2,
          role: "worker",
          workSessionId,
          workspaceSessionId: workspaceId,
          runId: runRow.run_id,
          attemptNumber: sourceAttempt.attempt_number ?? 1,
          agentId: sourceAttempt.agent_id,
          ...(sourceAttempt.dispatch_idempotency_key ? { dispatchIdempotencyKey: sourceAttempt.dispatch_idempotency_key } : {}),
          exp: Date.now() + TOKEN_TTL_MS,
        }, agentSecret);
        const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;
        const staleClient = new Client({ name: "kontrol-qualify-stale-source", version: "1.0.0" });
        const staleTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { "x-kontrol-worker-token": staleSourceToken } },
        });
        try {
          await staleClient.connect(staleTransport);
          const probe = await staleClient.callTool({
            name: "post_agent_message",
            arguments: { sessionId: workSessionId, kind: "note", title: "stale source", body: "must fail" },
          });
          staleSourceRejected = Boolean((probe as { isError?: boolean }).isError);
        } catch {
          staleSourceRejected = true;
        } finally {
          await staleClient.close().catch(() => undefined);
        }
      }
    } finally {
      dbHandoff.close();
    }
    if (!contextPacketShaVerified || !staleSourceRejected || !noSecondSourceAttempt) {
      throw new Error(
        `Handoff qualification failed isolation verification (contextPacketShaVerified=${contextPacketShaVerified}, staleSourceRejected=${staleSourceRejected}, noSecondSourceAttempt=${noSecondSourceAttempt})`,
      );
    }

    const subjectFp = deriveHandoffSubjectFingerprint({
      buildId: serverId.buildId,
      sourceAgentId: String(sourceExec.agentId),
      sourceAgentGeneration: typeof sourceExec.adapterGeneration === "string" ? sourceExec.adapterGeneration : undefined,
      sourceRuntimeGeneration: typeof sourceExec.runtimeGeneration === "string" ? sourceExec.runtimeGeneration : undefined,
      sourceProvider: typeof sourceExec.provider === "string" ? sourceExec.provider : undefined,
      sourceModel: typeof sourceExec.model === "string" ? sourceExec.model : undefined,
      sourceProviderConfigSha256: typeof sourceExec.providerConfigSha256 === "string" ? sourceExec.providerConfigSha256 : undefined,
      destinationAgentId: String(destExec.agentId),
      destinationAgentGeneration: typeof destExec.adapterGeneration === "string" ? destExec.adapterGeneration : undefined,
      destinationRuntimeGeneration: typeof destExec.runtimeGeneration === "string" ? destExec.runtimeGeneration : undefined,
      destinationProvider: typeof destExec.provider === "string" ? destExec.provider : undefined,
      destinationModel: typeof destExec.model === "string" ? destExec.model : undefined,
      destinationProviderConfigSha256: typeof destExec.providerConfigSha256 === "string" ? destExec.providerConfigSha256 : undefined,
      handoffContractVersion: "v1",
    });
    const receiptPath = join(config.stateDir, "qualification", "worker-handoff-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "worker_handoff",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: destExec.agentId,
      agentName: destExec.agentName,
      agentGeneration: destExec.adapterGeneration,
      provider: destExec.provider,
      model: destExec.model,
      providerConfigSha256: destExec.providerConfigSha256,
      evidence: {
        workSessionId,
        sourceAgentId: sourceExec.agentId,
        sourceAgentGeneration: sourceExec.adapterGeneration,
        sourceRuntimeGeneration: sourceExec.runtimeGeneration,
        sourceProvider: sourceExec.provider,
        sourceModel: sourceExec.model,
        sourceProviderConfigSha256: sourceExec.providerConfigSha256,
        sourceExecutionIdentitySha256: sourceExec.executionIdentitySha256,
        destinationAgentId: destExec.agentId,
        destinationAgentGeneration: destExec.adapterGeneration,
        destinationRuntimeGeneration: destExec.runtimeGeneration,
        destinationProvider: destExec.provider,
        destinationModel: destExec.model,
        destinationProviderConfigSha256: destExec.providerConfigSha256,
        destinationExecutionIdentitySha256: destExec.executionIdentitySha256,
        handoffContractVersion: "v1",
        committed: true,
        sourceNonceVerified,
        noSecondSourceAttempt,
        firstSubmissionProducerAttempt,
        secondSubmissionProducerAttempt,
        contextPacketShaVerified,
        staleSourceRejected,
        firstSubmissionId: first.sub.submissionId,
        secondSubmissionId: second.sub.submissionId,
        destinationSubmissionId: second.sub.submissionId,
        handoffTransfer,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let cleanupErr: unknown;
    try {
      await cleanupQualificationWorkSession({
        client,
        stateDir: config.stateDir,
        workSessionId: qualificationWorkSessionId,
        label: "handoff",
      });
    } catch (err) {
      cleanupErr = err;
    } finally {
      await client.close().catch(() => undefined);
      ws.cleanup();
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}

/**
 * Live `kontrol qualify agent-message`:
 * Dispatches a worker instructed to ask a clarifying question via
 * `kontrol worker ask`, resolves it via `resolve_agent_message`, verifies
 * worker acknowledgement, and records an `agent_message_round_trip` receipt.
 */
export async function runQualifyAgentMessage(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? ".kontrol-uat");
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const { client, config } = await connectReviewerMcp();
  const createdSessionIds: string[] = [];
  let primaryError: unknown;

  try {
    const opened = await callMcpTool(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(client, workspaceId);

    const dispatched = await callMcpTool(client, "submit_to_coding_agent", {
      task: "Run these shell commands in a SINGLE shell call using the narrow worker-control CLI (`KONTROL_WORKER_CONTROL_FILE` and `KONTROL_MCP_URL` are already set in your environment): 1) `MSG_JSON=$(kontrol worker ask --kind clarification_request --title \"Target environment\" --body \"Which environment should we target?\")` and extract `structuredContent.messageId` via node; 2) `REPLY_JSON=$(kontrol worker await-reply --message-id \"$MSG_ID\" --timeout-ms 120000)` and extract `structuredContent.replyId` and `structuredContent.replyRevision`; 3) `kontrol worker ack --reply-id \"$REPLY_ID\" --reply-revision \"$REPLY_REV\"`; then finish your turn immediately.",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "agent_completion",
      clientMutationId: `qualify-msg-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (workSessionId) createdSessionIds.push(workSessionId);

    const deadline = Date.now() + 300_000;
    let messageId: string | undefined;
    let postedAt: string | undefined;
    let execution: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
      execution = snap.execution as Record<string, unknown> | undefined;
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      const open = msgs.find((m) => m.status === "open");
      if (open && typeof open.messageId === "string") {
        messageId = open.messageId;
        postedAt = typeof open.createdAt === "string" ? open.createdAt : new Date().toISOString();
        break;
      }
      await sleep(2_000);
    }
    if (!messageId) throw new Error(`Worker did not post an agent message on ${workSessionId}`);

    const resolved = await callMcpTool(client, "resolve_agent_message", {
      sessionId: workSessionId,
      messageId,
      reply: "Use staging.",
      clientMutationId: `qualify-msg-reply-${Date.now()}`,
    });
    const replyId = typeof resolved.replyId === "string" ? resolved.replyId : "";
    if (!replyId) throw new Error("resolve_agent_message did not return a durable replyId");

    const ackDeadline = Date.now() + 600_000;
    let acknowledged = false;
    while (Date.now() < ackDeadline) {
      const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
      execution = (snap.execution as Record<string, unknown> | undefined) ?? execution;
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      const target = msgs.find((m) => m.messageId === messageId);
      if (target?.replyStatus === "acknowledged") {
        acknowledged = true;
        break;
      }
      await sleep(2_000);
    }
    if (!acknowledged) throw new Error(`Worker did not acknowledge reply ${replyId}`);

    // Read the exact durable reply & authoritative run/attempt rows from SQLite
    // rather than fabricating local observer timestamps.
    const dbReply = openDatabase(config.stateDir);
    let replyRow: {
      status?: string;
      created_at?: string;
      delivery_dispatch_idempotency_key?: string | null;
      delivery_run_id?: string | null;
      delivery_attempt_number?: number | null;
      delivery_remote_run_id?: string | null;
      acknowledged_at?: string | null;
      acknowledged_run_id?: string | null;
      acknowledged_attempt?: number | null;
      acknowledged_actor_id?: string | null;
    } | undefined;
    let authoritativeRun: { run_id?: string; attempt_number?: number } | undefined;
    try {
      replyRow = dbReply.sqlite.prepare(`
        select status, created_at,
               delivery_dispatch_idempotency_key, delivery_run_id,
               delivery_attempt_number, delivery_remote_run_id,
               acknowledged_at, acknowledged_run_id, acknowledged_attempt, acknowledged_actor_id
          from agent_message_replies
         where id = ? and work_session_id = ?
         limit 1
      `).get(replyId, workSessionId) as typeof replyRow;
      authoritativeRun = dbReply.sqlite.prepare(
        "select run_id, attempt_number from acp_runs where work_session_id = ? order by created_at desc limit 1",
      ).get(workSessionId) as typeof authoritativeRun;
    } finally {
      dbReply.close();
    }

    if (!replyRow || replyRow.status !== "acknowledged" || !replyRow.acknowledged_at) {
      throw new Error(`Durable agent_message_replies row for ${replyId} is not acknowledged (status=${String(replyRow?.status ?? "missing")})`);
    }
    if (!replyRow.acknowledged_run_id || !Number.isInteger(replyRow.acknowledged_attempt)) {
      throw new Error(`Durable reply ${replyId} is missing acknowledged_run_id or acknowledged_attempt`);
    }
    if (authoritativeRun?.run_id && replyRow.acknowledged_run_id !== authoritativeRun.run_id) {
      throw new Error(`Reply ${replyId} acknowledged_run_id (${replyRow.acknowledged_run_id}) does not match authoritative run (${authoritativeRun.run_id})`);
    }
    if (Number.isInteger(authoritativeRun?.attempt_number) && replyRow.acknowledged_attempt !== authoritativeRun?.attempt_number) {
      throw new Error(`Reply ${replyId} acknowledged_attempt (${replyRow.acknowledged_attempt}) does not match authoritative attempt (${authoritativeRun?.attempt_number})`);
    }
    await cleanupQualificationWorkSession({
      client,
      stateDir: config.stateDir,
      workSessionId,
      label: "agent-message-phase-1",
    });

    // Determine whether the target worker advertises `native-reply-resume` using
    // ONLY the authoritative `execution.agentId` -> `agent_registry.id` lookup
    // (never a display-name query that could match a different registration).
    const authoritativeExecAgentId = typeof execution?.agentId === "string" ? execution.agentId.trim() : "";
    if (!authoritativeExecAgentId) {
      throw new Error("Live execution is missing authoritative agentId; refusing display-name fallback for qualification.");
    }
    let targetAdvertisesSleepingResume = Array.isArray(execution?.capabilities)
      && (execution.capabilities as unknown[]).includes("native-reply-resume");
    if (!targetAdvertisesSleepingResume) {
      const dbCaps = openDatabase(config.stateDir);
      try {
        const regRow = dbCaps.sqlite
          .prepare("select capabilities_json from agent_registry where id = ? limit 1")
          .get(authoritativeExecAgentId) as { capabilities_json?: string | null } | undefined;
        if (regRow?.capabilities_json) {
          const parsedCaps = JSON.parse(regRow.capabilities_json) as unknown;
          if (Array.isArray(parsedCaps) && parsedCaps.includes("native-reply-resume")) {
            targetAdvertisesSleepingResume = true;
          }
        }
      } catch {
        // Ignore malformed capability JSON; explicit --with-sleeping-resume still runs.
      } finally {
        dbCaps.close();
      }
    }

    // Phase 2: sleeping-worker `native-reply-resume` qualification.
    // Runs automatically whenever the target worker advertises `native-reply-resume`
    // (or when explicitly requested via `--with-sleeping-resume`).
    let sleepingResumeEvidence: Record<string, unknown> | undefined;
    if (targetAdvertisesSleepingResume || args.includes("--with-sleeping-resume")) {
      const sleepDispatched = await callMcpTool(client, "submit_to_coding_agent", {
        task: "Run this shell command using the narrow worker-control CLI (`KONTROL_WORKER_CONTROL_FILE` and `KONTROL_MCP_URL` are already set in your environment): on attempt 1, run `kontrol worker ask --kind clarification_request --resume-on-reply --title \"Sleeping resume region\" --body \"Which region for sleeping resume?\"`, then exit your turn immediately without running `kontrol worker await-reply` so ReplyDispatcher resumes you on attempt 2. When resumed on attempt 2 with the reviewer reply ID and revision in the continuation prompt, run `kontrol worker ack --reply-id <replyId> --reply-revision <replyRevision>` and finish your turn.",
        workspaceId,
        agentName,
        dispatchIntent: "required_delegate",
        completionPolicy: "agent_completion",
        clientMutationId: `qualify-msg-sleep-${Date.now()}`,
      });
      const sleepSessionId = String(sleepDispatched.workSessionId ?? "");
      if (sleepSessionId) createdSessionIds.push(sleepSessionId);
      let sleepMsgId: string | undefined;
      let originalAttempt = 1;
      const sleepDeadline = Date.now() + 300_000;
      while (Date.now() < sleepDeadline) {
        const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: sleepSessionId });
        const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
        const open = msgs.find((m) => m.status === "open");
        if (open && typeof open.messageId === "string") {
          sleepMsgId = open.messageId;
          break;
        }
        await sleep(2_000);
      }
      if (!sleepMsgId) throw new Error(`Sleeping-resume worker did not post a clarification on ${sleepSessionId}`);

      const sleepResolved = await callMcpTool(client, "resolve_agent_message", {
        sessionId: sleepSessionId,
        messageId: sleepMsgId,
        reply: "Use us-central1.",
        clientMutationId: `qualify-msg-sleep-reply-${Date.now()}`,
      });
      const sleepReplyId = typeof sleepResolved.replyId === "string" ? sleepResolved.replyId : "";
      if (!sleepReplyId) throw new Error("resolve_agent_message did not return replyId for sleeping-resume phase");

      let sleepAcked = false;
      const sleepAckDeadline = Date.now() + 240_000;
      while (Date.now() < sleepAckDeadline) {
        const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: sleepSessionId });
        const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
        const target = msgs.find((m) => m.messageId === sleepMsgId);
        if (target?.replyStatus === "acknowledged") {
          sleepAcked = true;
          break;
        }
        await sleep(2_000);
      }
      if (!sleepAcked) throw new Error(`Sleeping-resume worker did not acknowledge reply ${sleepReplyId}`);
      await cleanupQualificationWorkSession({
        client,
        stateDir: config.stateDir,
        workSessionId: sleepSessionId,
        label: "agent-message-phase-2",
      });

      const dbSleep = openDatabase(config.stateDir);
      try {
        const srRow = dbSleep.sqlite.prepare(`
          select delivery_dispatch_idempotency_key, delivery_run_id, delivery_attempt_number,
                 delivery_remote_run_id, acknowledged_run_id, acknowledged_attempt, acknowledged_at
            from agent_message_replies
           where id = ? and work_session_id = ?
           limit 1
        `).get(sleepReplyId, sleepSessionId) as {
          delivery_dispatch_idempotency_key?: string | null;
          delivery_run_id?: string | null;
          delivery_attempt_number?: number | null;
          delivery_remote_run_id?: string | null;
          acknowledged_run_id?: string | null;
          acknowledged_attempt?: number | null;
          acknowledged_at?: string | null;
        } | undefined;
        const attempts = srRow?.delivery_run_id
          ? (dbSleep.sqlite.prepare(
              "select attempt_number, agent_id, dispatch_idempotency_key, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc",
            ).all(srRow.delivery_run_id) as Array<{
              attempt_number: number;
              agent_id?: string | null;
              dispatch_idempotency_key?: string | null;
              status?: string | null;
            }>)
          : [];
        const matchingKeyCount = attempts.filter((a) => a.dispatch_idempotency_key === srRow?.delivery_dispatch_idempotency_key).length;
        originalAttempt = attempts[0]?.attempt_number ?? 1;
        const postOriginalAttempts = attempts.filter((a) => a.attempt_number > originalAttempt);
        const acceptedPostOriginalAttempts = postOriginalAttempts.filter((a) => a.status === "accepted");
        const resumeAttemptRow = acceptedPostOriginalAttempts[0] ?? postOriginalAttempts[0];
        const destAgentId = resumeAttemptRow?.agent_id ?? undefined;
        const resumedAttempt = srRow?.acknowledged_attempt ?? (srRow?.delivery_attempt_number ?? 0);
        const noDuplicateAttempt =
          matchingKeyCount === 1
          && postOriginalAttempts.length === 1
          && acceptedPostOriginalAttempts.length === 1
          && resumedAttempt === originalAttempt + 1
          && resumeAttemptRow?.attempt_number === resumedAttempt
          && resumeAttemptRow?.dispatch_idempotency_key === srRow?.delivery_dispatch_idempotency_key
          && destAgentId === authoritativeExecAgentId;
        if (!srRow?.delivery_dispatch_idempotency_key || !srRow.delivery_run_id || !destAgentId || !noDuplicateAttempt) {
          throw new Error(
            `Sleeping-resume phase failed strict single-resume state machine check (original=${originalAttempt}, resumed=${resumedAttempt}, postAttempts=${postOriginalAttempts.length}, acceptedPost=${acceptedPostOriginalAttempts.length}, matchingKey=${matchingKeyCount})`,
          );
        }
        sleepingResumeEvidence = {
          workSessionId: sleepSessionId,
          messageId: sleepMsgId,
          replyId: sleepReplyId,
          originalAttempt,
          resumedAttempt,
          deliveryDispatchIdempotencyKey: srRow.delivery_dispatch_idempotency_key,
          deliveryRunId: srRow.delivery_run_id,
          ...(srRow.delivery_remote_run_id ? { deliveryRemoteRunId: srRow.delivery_remote_run_id } : {}),
          destinationAgentId: destAgentId,
          acknowledgedRunId: srRow.acknowledged_run_id ?? srRow.delivery_run_id,
          acknowledgedAttempt: resumedAttempt,
          ...(srRow.acknowledged_at ? { acknowledgedAt: srRow.acknowledged_at } : {}),
          noDuplicateAttempt,
        };
      } finally {
        dbSleep.close();
      }
    }

    // Verify neither phase encountered a `usage: kontrol worker ask|await-reply|ack`
    // CLI parser failure or had to fall back to a non-CLI workaround.
    const dbCliCheck = openDatabase(config.stateDir);
    try {
      for (const sid of createdSessionIds) {
        const rows = dbCliCheck.sqlite.prepare(
          "select payload from event_log where session_id = ? order by seq asc",
        ).all(sid) as Array<{ payload?: string | null }>;
        for (const row of rows) {
          if (row.payload && row.payload.includes("usage: kontrol worker ask|await-reply|ack")) {
            throw new Error(
              `Worker encountered 'usage: kontrol worker ask|await-reply|ack' CLI parser failure on session ${sid}; qualification requires direct advertised CLI execution without usage-error workarounds.`,
            );
          }
        }
      }
    } finally {
      dbCliCheck.close();
    }

    const subjectFp = deriveAgentSubjectFingerprint("agent_message_round_trip", {
      buildId: serverId.buildId,
      agentId: typeof execution?.agentId === "string" ? execution.agentId : undefined,
      agentGeneration: typeof execution?.adapterGeneration === "string" ? execution.adapterGeneration : undefined,
      runtimeGeneration: typeof execution?.runtimeGeneration === "string" ? execution.runtimeGeneration : undefined,
      provider: typeof execution?.provider === "string" ? execution.provider : undefined,
      model: typeof execution?.model === "string" ? execution.model : undefined,
      providerConfigSha256: typeof execution?.providerConfigSha256 === "string" ? execution.providerConfigSha256 : undefined,
    });
    const receiptPath = join(config.stateDir, "qualification", "agent-message-round-trip-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "agent_message_round_trip",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: execution?.agentId,
      agentName: execution?.agentName,
      agentGeneration: execution?.adapterGeneration,
      provider: execution?.provider,
      model: execution?.model,
      providerConfigSha256: execution?.providerConfigSha256,
      evidence: {
        workSessionId,
        messageId,
        replyId,
        replyAcknowledged: true,
        postedAt,
        replyCommittedAt: replyRow.created_at,
        ...(replyRow.delivery_dispatch_idempotency_key ? { deliveryDispatchIdempotencyKey: replyRow.delivery_dispatch_idempotency_key } : {}),
        ...(replyRow.delivery_run_id ? { deliveryRunId: replyRow.delivery_run_id } : {}),
        ...(typeof replyRow.delivery_attempt_number === "number" ? { deliveryAttemptNumber: replyRow.delivery_attempt_number } : {}),
        ...(replyRow.delivery_remote_run_id ? { deliveryRemoteRunId: replyRow.delivery_remote_run_id } : {}),
        acknowledgedAt: replyRow.acknowledged_at,
        acknowledgedRunId: replyRow.acknowledged_run_id,
        acknowledgedAttempt: replyRow.acknowledged_attempt,
        ...(replyRow.acknowledged_actor_id ? { acknowledgedActorId: replyRow.acknowledged_actor_id } : {}),
        requiresSleepingResume: targetAdvertisesSleepingResume,
        ...(sleepingResumeEvidence ? { sleepingResume: sleepingResumeEvidence } : {}),
        execution,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let cleanupErr: unknown;
    try {
      for (const sid of createdSessionIds) {
        await cleanupQualificationWorkSession({
          client,
          stateDir: config.stateDir,
          workSessionId: sid,
          label: "agent-message",
        });
      }
    } catch (err) {
      cleanupErr = err;
    } finally {
      await client.close().catch(() => undefined);
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}

export function classifyNativeSurfaceBashApprovalResponse(res: unknown): {
  ok: true;
  approvalId: string;
} | {
  ok: false;
  category:
    | "workspace_lease_conflict"
    | "workspace_lease_lost"
    | "workspace_binding_denied"
    | "checkpoint_unavailable"
    | "policy_denied"
    | "allowed_without_approval"
    | "tool_or_schema_error";
  message: string;
} {
  const obj = (res && typeof res === "object" ? res : {}) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  const sc = (obj.structuredContent ?? {}) as Record<string, unknown>;
  const status = typeof sc.status === "string" ? sc.status : undefined;
  const approvalId = typeof sc.approvalId === "string" && sc.approvalId.trim().length > 0 ? sc.approvalId.trim() : undefined;
  const boundedText = (obj.content ?? [])
    .map((item) => (typeof item?.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join(" ")
    .slice(0, 240);

  if (status === "approval_required" && approvalId) {
    return { ok: true, approvalId };
  }
  if (status === "workspace_lease_conflict") {
    return {
      ok: false,
      category: "workspace_lease_conflict",
      message: `bash failed with workspace_lease_conflict (qualifier sequencing/cleanup bug: a delegated work session still holds the checkout modify lease): ${boundedText || "lease conflict"}`,
    };
  }
  if (status === "workspace_lease_lost") {
    return {
      ok: false,
      category: "workspace_lease_lost",
      message: `bash failed with workspace_lease_lost: ${boundedText || "lease lost"}`,
    };
  }
  if (status === "workspace_binding_denied") {
    return {
      ok: false,
      category: "workspace_binding_denied",
      message: `bash failed with workspace_binding_denied: ${boundedText || "binding denied"}`,
    };
  }
  if (status === "checkpoint_unavailable") {
    return {
      ok: false,
      category: "checkpoint_unavailable",
      message: `bash failed with checkpoint_unavailable (checkpoint prerequisite failure): ${boundedText || "checkpoint unavailable"}`,
    };
  }
  if (status === "policy_denied") {
    return {
      ok: false,
      category: "policy_denied",
      message: `bash failed with policy_denied (configured policy incompatible with approval test): ${boundedText || "policy denied"}`,
    };
  }
  if (obj.isError) {
    return {
      ok: false,
      category: "tool_or_schema_error",
      message: `bash returned tool/schema error (isError=true, status=${String(status ?? "missing")}): ${boundedText || "unknown tool error"}`,
    };
  }
  return {
    ok: false,
    category: "allowed_without_approval",
    message: `bash executed without returning approval_required (policy is allow or covered by an existing grant; status=${String(status ?? "completed")}): ${boundedText || "command allowed"}`,
  };
}

const TERMINAL_QUALIFICATION_SESSION_STATUSES = new Set([
  "completed",
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "failed_protocol",
]);

export async function cleanupQualificationWorkSession(input: {
  client: Pick<Client, "callTool">;
  stateDir: string;
  workSessionId: string | undefined;
  label: string;
  timeoutMs?: number;
}): Promise<void> {
  const { client, stateDir, workSessionId, label } = input;
  if (!workSessionId) return;
  const timeoutMs = input.timeoutMs ?? 30_000;
  const checkReleased = (): { terminal: boolean; leaseGone: boolean; status?: string } => {
    const db = openDatabase(stateDir);
    try {
      const ws = db.sqlite
        .prepare("select status from work_sessions where id = ? limit 1")
        .get(workSessionId) as { status?: string } | undefined;
      const lease = db.sqlite
        .prepare("select workspace_session_id from workspace_leases where work_session_id = ? limit 1")
        .get(workSessionId) as { workspace_session_id?: string } | undefined;
      const terminal = !ws?.status || TERMINAL_QUALIFICATION_SESSION_STATUSES.has(ws.status);
      return { terminal, leaseGone: !lease, status: ws?.status };
    } finally {
      db.close();
    }
  };

  const initial = checkReleased();
  if (initial.terminal && initial.leaseGone) return;

  await client.callTool({
    name: "cancel_work_session",
    arguments: {
      sessionId: workSessionId,
      reason: `${label} cleanup`,
      clientMutationId: `qualify-${label}-cleanup:${workSessionId}`,
    },
  }).catch(() => undefined);

  const deadline = Date.now() + timeoutMs;
  let last = checkReleased();
  while (Date.now() < deadline) {
    if (last.terminal && last.leaseGone) return;
    await sleep(500);
    last = checkReleased();
  }
  throw new Error(
    `Qualification cleanup failed for work session ${workSessionId} (${label}): terminal=${last.terminal} (status=${String(last.status ?? "missing")}), leaseGone=${last.leaseGone}`,
  );
}

/**
 * Live `kontrol qualify native-surface`:
 * Exercises the running Kontrol server with two distinct reviewer clients:
 * - Client A negotiates `io.kontrol.nativeSurface` v1;
 * - Client B does NOT negotiate it (proving non-native isolation).
 * Verifies real ACP adapter output projection + authoritative agent identity +
 * terminal sanitization, worker question -> TUI reply -> worker acknowledgement
 * -> worker completion + lease release, full ApprovalPresentationStore lifecycle
 * through `dispatch_native_surface_host_action` (present -> acknowledge -> decide),
 * and reconnect cursor replay into `NativeSurfaceStore`, then imports a strict
 * `native_surface_round_trip` receipt.
 */
export async function runQualifyNativeSurface(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? ".kontrol-uat");
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const config = loadQualificationConfig();
  const reviewerSecret = process.env.KONTROL_ACP_REVIEWER_SECRET || config.acpReviewerSecret;
  if (!reviewerSecret) throw new Error("KONTROL_ACP_REVIEWER_SECRET is required for live native-surface qualification.");
  const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;

  const makeClient = async (instanceId: string, withNativeSurface: boolean) => {
    const client = new Client(
      { name: `kontrol-qualify-ns-${instanceId}`, version: "1.0.0" },
      withNativeSurface
        ? {
            capabilities: {
              extensions: {
                [NATIVE_SURFACE_CAPABILITY]: { version: NATIVE_SURFACE_PROTOCOL_VERSION },
              },
            } as Record<string, unknown>,
          }
        : undefined,
    );
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: {
        headers: {
          "x-kontrol-reviewer-token": reviewerSecret,
          "x-kontrol-client-instance": instanceId,
          ...(process.env.KONTROL_TUNNEL_TOKEN ? { authorization: `Bearer ${process.env.KONTROL_TUNNEL_TOKEN}` } : {}),
        },
      },
    });
    await client.connect(transport);
    return client;
  };

  const clientA = await makeClient(`qualify-ns-a-${Date.now()}`, true);
  const clientB = await makeClient(`qualify-ns-b-${Date.now()}`, false);
  let qualificationWorkSessionId: string | undefined;
  let primaryError: unknown;
  try {
    const [toolsA, toolsB] = await Promise.all([clientA.listTools(), clientB.listTools()]);
    if (!toolsA.tools.some((t) => t.name === NATIVE_SURFACE_DISPATCH_TOOL)) {
      throw new Error(`Native-surface client A did not receive ${NATIVE_SURFACE_DISPATCH_TOOL}`);
    }
    if (toolsB.tools.some((t) => t.name === NATIVE_SURFACE_DISPATCH_TOOL)) {
      throw new Error(`Non-native client B unexpectedly received ${NATIVE_SURFACE_DISPATCH_TOOL}`);
    }

    const opened = await callMcpTool(clientA, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(clientA, workspaceId);

    // 1. Real worker run producing ACP output + clarification question under
    //    `agent_completion` so the worker exits and releases the checkout lease
    //    after acknowledging the reply.
    const dispatched = await callMcpTool(clientA, "submit_to_coding_agent", {
      task: "Run these shell commands in a SINGLE shell call using the narrow worker-control CLI (`KONTROL_WORKER_CONTROL_FILE` and `KONTROL_MCP_URL` are already set in your environment): 1) `MSG_JSON=$(kontrol worker ask --kind clarification_request --title \"Native surface check\" --body \"Confirm native-surface check?\")` and extract `structuredContent.messageId` via node; 2) `REPLY_JSON=$(kontrol worker await-reply --message-id \"$MSG_ID\" --timeout-ms 120000)` and extract `structuredContent.replyId` and `structuredContent.replyRevision`; 3) `kontrol worker ack --reply-id \"$REPLY_ID\" --reply-revision \"$REPLY_REV\"`; then finish your turn immediately.",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "agent_completion",
      clientMutationId: `qualify-ns-dispatch-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent did not return workSessionId");
    qualificationWorkSessionId = workSessionId;

    let messageId: string | undefined;
    let execution: Record<string, unknown> | undefined;
    let snapRunId: string | undefined;
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      const snap = await callMcpTool(clientA, "get_work_session_snapshot", { sessionId: workSessionId });
      execution = snap.execution as Record<string, unknown> | undefined;
      if (typeof snap.runId === "string") snapRunId = snap.runId;
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      const open = msgs.find((m) => m.status === "open");
      if (open && typeof open.messageId === "string") {
        messageId = open.messageId;
        break;
      }
      await sleep(2_000);
    }
    if (!messageId) throw new Error(`Worker did not post clarification message on ${workSessionId}`);

    // 2. Verify Client A receives nativeSurfaceActions with authoritative agent identity
    //    and Client B does NOT receive nativeSurfaceActions for the exact same session.
    const [eventsA, eventsB] = await Promise.all([
      callMcpTool(clientA, "await_work_session_events", { sessionId: workSessionId, afterSeq: 0, timeoutMs: 2_000 }),
      callMcpTool(clientB, "await_work_session_events", { sessionId: workSessionId, afterSeq: 0, timeoutMs: 2_000 }),
    ]);
    const actionsA = (eventsA.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [];
    if (actionsA.length === 0) throw new Error("Client A did not receive projected nativeSurfaceActions");
    if ("nativeSurfaceActions" in eventsB) throw new Error("Non-native client B unexpectedly received nativeSurfaceActions");
    const authoritativeAgentId = typeof execution?.agentId === "string" ? execution.agentId.trim() : "";
    if (!authoritativeAgentId) throw new Error("Live execution is missing authoritative agentId");
    let authoritativeRunId = typeof snapRunId === "string" && snapRunId.trim().length > 0
      ? snapRunId.trim()
      : typeof execution?.runId === "string" && execution.runId.trim().length > 0
        ? execution.runId.trim()
        : "";
    if (!authoritativeRunId) {
      const dbRun = openDatabase(config.stateDir);
      try {
        const runRow = dbRun.sqlite
          .prepare("select run_id from acp_runs where work_session_id = ? order by created_at desc limit 1")
          .get(workSessionId) as { run_id?: string } | undefined;
        authoritativeRunId = typeof runRow?.run_id === "string" ? runRow.run_id.trim() : "";
      } finally {
        dbRun.close();
      }
    }
    if (!authoritativeRunId) {
      throw new Error("Live execution is missing authoritative runId");
    }
    const authoritativeAction = actionsA.find((a) => {
      const payload = (a.payload ?? {}) as Record<string, unknown>;
      const actionAgentId = typeof payload.agentId === "string" ? payload.agentId : undefined;
      const actionRunId = typeof payload.runId === "string" ? payload.runId : undefined;
      if (actionAgentId !== authoritativeAgentId) return false;
      if (actionRunId !== authoritativeRunId) return false;
      return true;
    });
    if (!authoritativeAction) {
      throw new Error(
        `No projected nativeSurfaceAction carried both authoritative payload.agentId=${authoritativeAgentId} and payload.runId=${authoritativeRunId}`,
      );
    }

    // 2b. Verify live terminal-control sanitization across the real server path:
    //     post a reviewer note containing actual ESC (0x1b), BEL (0x07), and
    //     8-bit CSI (0x9b) control bytes, then assert the projected chat.append
    //     contains the clean text and zero raw control/OSC payloads.
    const ESC = "\x1b";
    const BEL = "\x07";
    const CSI8 = "\u009b";
    const sanitizeSentinel = `ns-sanitize-${Date.now()}`;
    const rawControlNote = buildNativeSurfaceSanitizationProbe(sanitizeSentinel);
    const lastCursorBeforeNote = typeof eventsA.nextSeq === "number"
      ? eventsA.nextSeq
      : typeof eventsA.lastSeq === "number"
        ? eventsA.lastSeq
        : 0;
    await callMcpTool(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.reviewer.note",
        text: rawControlNote,
      },
      workSessionId,
      workspaceId,
      clientMutationId: `qualify-ns-sanitize-${Date.now()}`,
    });
    const noteEvents = await callMcpTool(clientA, "await_work_session_events", {
      sessionId: workSessionId,
      afterSeq: lastCursorBeforeNote,
      timeoutMs: 2_000,
    });
    const noteActions = (noteEvents.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [];
    const projectedNote = noteActions.find(
      (a) => a.action === "chat.append" && typeof a.payload.text === "string" && a.payload.text.includes(sanitizeSentinel),
    );
    if (!projectedNote || typeof projectedNote.payload.text !== "string") {
      throw new Error("Sanitization probe reviewer note was not projected as chat.append");
    }
    const sanitizedText = projectedNote.payload.text;
    if (
      sanitizedText.includes(ESC)
      || sanitizedText.includes(BEL)
      || sanitizedText.includes(CSI8)
      || sanitizedText.includes("52;c;ZGF0YQ==")
      || !sanitizedText.includes(sanitizeSentinel)
      || !sanitizedText.includes("clean")
    ) {
      throw new Error(`Projected nativeSurfaceAction failed terminal sanitization check: ${JSON.stringify(sanitizedText)}`);
    }

    // 3. Reply to worker question via dispatch_native_surface_host_action,
    //    verify durable worker acknowledgement, and wait for the worker/session
    //    to complete and release the checkout modify lease.
    const replyRes = await callMcpTool(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.message.reply",
        agent: agentName,
        text: "Confirmed native-surface round-trip.",
        messageId,
      },
      workSessionId,
      workspaceId,
      clientMutationId: `qualify-ns-reply-${Date.now()}`,
    });
    const replyId = String(replyRes.replyId ?? "");
    if (!replyId) throw new Error("kontrol.message.reply did not return replyId");

    let acked = false;
    const ackDeadline = Date.now() + 600_000;
    while (Date.now() < ackDeadline) {
      const snap = await callMcpTool(clientA, "get_work_session_snapshot", { sessionId: workSessionId });
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      if (msgs.find((m) => m.messageId === messageId)?.replyStatus === "acknowledged") {
        acked = true;
        break;
      }
      await sleep(2_000);
    }
    if (!acked) throw new Error(`Worker did not acknowledge native-surface reply ${replyId}`);

    const dbReply = openDatabase(config.stateDir);
    let replyRow: { acknowledged_run_id?: string | null; acknowledged_attempt?: number | null; acknowledged_at?: string | null } | undefined;
    try {
      replyRow = dbReply.sqlite.prepare(
        "select acknowledged_run_id, acknowledged_attempt, acknowledged_at from agent_message_replies where id = ? and work_session_id = ? limit 1",
      ).get(replyId, workSessionId) as typeof replyRow;
    } finally {
      dbReply.close();
    }
    if (!replyRow?.acknowledged_run_id || !Number.isInteger(replyRow.acknowledged_attempt) || !replyRow.acknowledged_at) {
      throw new Error(`Reply ${replyId} is missing durable worker acknowledgement metadata`);
    }

    // Wait for the agent_completion worker session to naturally reach a terminal
    // state and release its modify lease before exercising direct reviewer bash
    // approval on the same workspace. Failure to naturally complete MUST fail
    // the qualification rather than falling back to cleanup and emitting a
    // passing receipt; cleanup runs exclusively in `finally`.
    const completionDeadline = Date.now() + 240_000;
    let leaseReleasedAfterWorker = false;
    let observedPostCompletionStatus: string | undefined;
    let observedRemainingLease = false;
    while (Date.now() < completionDeadline) {
      const dbLease = openDatabase(config.stateDir);
      try {
        const ws = dbLease.sqlite
          .prepare("select status from work_sessions where id = ? limit 1")
          .get(workSessionId) as { status?: string } | undefined;
        const lease = dbLease.sqlite
          .prepare("select workspace_session_id from workspace_leases where work_session_id = ? limit 1")
          .get(workSessionId) as { workspace_session_id?: string } | undefined;
        observedPostCompletionStatus = ws?.status;
        observedRemainingLease = Boolean(lease);
        if (!lease && ws?.status && TERMINAL_QUALIFICATION_SESSION_STATUSES.has(ws.status)) {
          leaseReleasedAfterWorker = true;
          break;
        }
      } finally {
        dbLease.close();
      }
      await sleep(1_000);
    }
    if (!leaseReleasedAfterWorker) {
      throw new Error(
        `agent_completion work session ${workSessionId} did not naturally reach terminal status and release its workspace modify lease within 240s after worker acknowledgement (status=${String(observedPostCompletionStatus ?? "missing")}, leaseStillHeld=${observedRemainingLease})`,
      );
    }

    // 4. Read-only policy preflight + real policy approval lifecycle through
    //    dispatch_native_surface_host_action
    let workspaceCursorBeforeApproval = 0;
    const dbCursor = openDatabase(config.stateDir);
    try {
      const maxRow = dbCursor.sqlite
        .prepare("select max(seq) as m from event_log")
        .get() as { m?: number | null } | undefined;
      workspaceCursorBeforeApproval = typeof maxRow?.m === "number" && maxRow.m > 0 ? maxRow.m : 0;
    } finally {
      dbCursor.close();
    }

    const approvalProbe = `kontrol-native-surface-policy-${Date.now()}`;
    const approvalCommand = `printf '%s\\n' '${approvalProbe}'`;
    const effectivePolicy = await callMcpTool(clientA, "describe_effective_policy", {
      workspaceId,
      tool: "bash",
      command: approvalCommand,
    });
    const matchedRule = (effectivePolicy.matchedRule ?? {}) as Record<string, unknown>;
    if (
      effectivePolicy.decision !== "approval_required"
      || matchedRule.approvalKey !== "tool:bash"
      || effectivePolicy.grant !== null
    ) {
      throw new Error(
        `describe_effective_policy preflight indicates bash will not require approval (decision=${String(effectivePolicy.decision)}, approvalKey=${String(matchedRule.approvalKey)}, grant=${JSON.stringify(effectivePolicy.grant ?? null)})`,
      );
    }

    const askRes = await clientA.callTool({
      name: "bash",
      arguments: { workspaceId, command: approvalCommand },
    });
    const classifiedBash = classifyNativeSurfaceBashApprovalResponse(askRes);
    if (!classifiedBash.ok) {
      throw new Error(classifiedBash.message);
    }
    const approvalId = classifiedBash.approvalId;
    const wsPoll = await callMcpTool(clientA, "await_workspace_events", {
      workspaceId,
      afterSeq: workspaceCursorBeforeApproval,
      timeoutMs: 0,
    });
    const openApproval = ((wsPoll.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [])
      .find((a) => a.action === "approval.open" && a.payload.approvalId === approvalId);
    if (!openApproval) throw new Error(`approval.open was not projected for ${approvalId}`);
    const pres = openApproval.payload.presentation as {
      workspaceId?: string;
      reviewerContextId?: string;
      deliveryCorrelationId?: string;
    } | undefined;
    if (!pres?.workspaceId || !pres.reviewerContextId || !pres.deliveryCorrelationId) {
      throw new Error(`approval.open for ${approvalId} is missing presentation metadata`);
    }
    const presented = await callMcpTool(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.approval.present",
        approvalId,
        workspaceId: pres.workspaceId,
        reviewerContextId: pres.reviewerContextId,
        uiGeneration: "qualify-native-surface-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
      },
      workspaceId,
    });
    const presCorrId = String((presented.presentation as Record<string, unknown> | undefined)?.presentationCorrelationId ?? "");
    if (!presCorrId) throw new Error("kontrol.approval.present did not return presentationCorrelationId");
    await callMcpTool(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.approval.acknowledge",
        approvalId,
        workspaceId: pres.workspaceId,
        reviewerContextId: pres.reviewerContextId,
        uiGeneration: "qualify-native-surface-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
        presentationCorrelationId: presCorrId,
      },
      workspaceId,
    });
    await callMcpTool(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "tui.select_permission",
        agent: agentName,
        permissionId: approvalId,
        optionId: "approve",
        workspaceId: pres.workspaceId,
        uiGeneration: "qualify-native-surface-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
        presentationCorrelationId: presCorrId,
      },
      workspaceId,
      clientMutationId: `qualify-ns-approve-${Date.now()}`,
    });
    const approvalStatusAfter = await callMcpTool(clientA, "get_approval_status", { approvalId });
    const effectiveApprovalStatus =
      (approvalStatusAfter.approval as Record<string, unknown> | undefined)?.status
      ?? approvalStatusAfter.status;
    if (effectiveApprovalStatus !== "approved") {
      throw new Error(
        `Approval ${approvalId} did not commit to approved status after tui.select_permission (status=${String(effectiveApprovalStatus ?? "missing")})`,
      );
    }

    // 5. Reconnect a fresh Client A2 and verify cursor replay into NativeSurfaceStore
    const clientA2 = await makeClient(`qualify-ns-a2-${Date.now()}`, true);
    try {
      const replay = await callMcpTool(clientA2, "await_work_session_events", { sessionId: workSessionId, afterSeq: 0, timeoutMs: 2_000 });
      const replayActions = (replay.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [];
      const store = new NativeSurfaceStore();
      store.applyMany(replayActions);
      const view = store.getSession(workSessionId);
      if (!view || view.messages.length === 0) {
        throw new Error("Cursor replay after reconnect did not recover native-surface session state");
      }
    } finally {
      await clientA2.close().catch(() => undefined);
    }

    const subjectFp = deriveNativeSurfaceSubjectFingerprint({
      buildId: serverId.buildId,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      protocolVersion: NATIVE_SURFACE_PROTOCOL_VERSION,
      surfaceActionSchemaVersion: SURFACE_ACTION_SCHEMA_VERSION,
      hostActionSchemaVersion: HOST_ACTION_SCHEMA_VERSION,
    });
    const receiptPath = join(config.stateDir, "qualification", "native-surface-round-trip-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "native_surface_round_trip",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: authoritativeAgentId,
      agentName: typeof execution?.agentName === "string" ? execution.agentName : agentName,
      evidence: {
        capabilityNegotiated: true,
        protocolVersion: NATIVE_SURFACE_PROTOCOL_VERSION,
        adapterEventProjected: true,
        adapterEventSource: "live_adapter",
        agentId: authoritativeAgentId,
        agentName: typeof execution?.agentName === "string" ? execution.agentName : agentName,
        agentIdentityAuthoritative: true,
        sanitizationVerified: true,
        approvalLifecycle: {
          approvalId,
          sawPresented: true,
          sawAcknowledged: true,
          decisionCommitted: true,
        },
        hostReplyAccepted: true,
        hostReplyDelivered: true,
        hostReplyAcknowledged: true,
        replyId,
        replyMessageId: messageId,
        acknowledgedRunId: replyRow.acknowledged_run_id,
        acknowledgedAttempt: replyRow.acknowledged_attempt,
        acknowledgedAt: replyRow.acknowledged_at,
        nonNativeClientIsolated: true,
        cursorReplayRecovered: true,
        naturalAgentCompletionVerified: true,
        postCompletionStatus: observedPostCompletionStatus,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let cleanupErr: unknown;
    try {
      await cleanupQualificationWorkSession({
        client: clientA,
        stateDir: config.stateDir,
        workSessionId: qualificationWorkSessionId,
        label: "native-surface",
      });
    } catch (err) {
      cleanupErr = err;
    } finally {
      await clientA.close().catch(() => undefined);
      await clientB.close().catch(() => undefined);
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}

export async function runQualifyReviewedTask(args: string[]): Promise<Record<string, unknown>> {
  const webuiSupervised = args.includes("--webui-supervised");
  const webuiProvider = (flagValue(args, "--webui-provider") ?? process.env.KONTROL_WEBUI_PROVIDER ?? "chatgpt").trim().toLowerCase();
  const webuiMode = (flagValue(args, "--mode") as
    | "isolated_review"
    | "persistent_session_thread"
    | "persistent_project_thread"
    | "pinned_conversation"
    | undefined);
  const webuiSettlementMode = (flagValue(args, "--settlement-mode") === "reviewer_only"
    ? "reviewer_only"
    : "delivery_scoped_client") as "reviewer_only" | "delivery_scoped_client";
  const files = loadKontrolFiles(process.env);
  const perProviderCfg = files.config.webuiReturnPaths?.[webuiProvider];
  const requestedReturnPathPrincipalId =
    flagValue(args, "--principal-id")
    ?? (webuiSettlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.authenticatedPrincipalId ?? files.config.webuiReturnPathPrincipalId ?? process.env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID?.trim())
      : undefined);
  const requestedConnectorIdentity =
    flagValue(args, "--connector-id")
    ?? (webuiSettlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.connectorIdentity ?? files.config.webuiConnectorIdentity ?? process.env.KONTROL_WEBUI_CONNECTOR_IDENTITY?.trim())
      : undefined);
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const ws = prepareQualificationWorkspace(args, "reviewed-task");
  const workspacePath = ws.workspacePath;
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const expectedProvider = flagValue(args, "--provider") ?? process.env.KONTROL_HERMES_EXPECTED_PROVIDER;
  const expectedModel = flagValue(args, "--model") ?? process.env.KONTROL_HERMES_EXPECTED_MODEL;
  const submissionTimeoutMs = Number(flagValue(args, "--timeout-ms") ?? 900_000);
  const settlementTimeoutMs = Number(flagValue(args, "--settlement-timeout-ms") ?? 600_000);
  const { client, config } = await connectReviewerMcp();
  let qualificationWorkSessionId: string | undefined;
  let primaryError: unknown;

  try {
    progress.emit("core_readiness", "started", `Checking agent ${agentName} availability`, {
      agentName,
      ...(webuiSupervised ? { provider: webuiProvider, settlementMode: webuiSettlementMode } : {}),
    });
    const discovered = await callMcpTool(client, "discover_agents", {});
    const agentList = (discovered.agents ?? discovered.data ?? discovered) as Array<Record<string, unknown>> | undefined;
    const candidate = Array.isArray(agentList)
      ? agentList.find((a) => a.name === agentName || a.id === agentName)
      : undefined;
    if (!candidate) {
      throw new Error(`Agent ${agentName} is not registered.`);
    }
    if (candidate.healthy !== true || candidate.dispatchable !== true) {
      throw new Error(
        `Agent ${agentName} must be healthy and dispatchable (healthy=${String(candidate.healthy)}, dispatchable=${String(candidate.dispatchable)}).`,
      );
    }

    progress.emit("workspace", "started", `Opening disposable qualification workspace ${workspacePath}`, { agentName });
    const opened = await callMcpTool(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    if (!workspaceId) throw new Error("open_workspace did not return a workspaceId");
    const serverId = await fetchLiveServerIdentity(client, workspaceId, webuiSupervised ? webuiProvider : undefined);
    progress.emit("workspace", "ok", `Workspace opened on build=${serverId.buildId}`, { workspaceId, agentName });

    // Strict 5-step live preflight BEFORE dispatching Hermes into --webui-supervised.
    if (webuiSupervised) {
      const localHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
      const probeHeaders: Record<string, string> = {};
      const webuiSecret = files.auth.webuiReviewerSecret || process.env.KONTROL_WEBUI_REVIEWER_SECRET;
      const ownerTok = files.auth.ownerToken || process.env.KONTROL_OAUTH_OWNER_TOKEN;
      const diagSecret = process.env.KONTROL_DIAGNOSTICS_SECRET;
      if (webuiSecret) probeHeaders["x-kontrol-webui-reviewer-token"] = webuiSecret;
      else if (ownerTok) probeHeaders["authorization"] = `Bearer ${ownerTok}`;
      else if (diagSecret) probeHeaders["x-kontrol-diagnostics-token"] = diagSecret;

      const readyzParams = new URLSearchParams({ provider: webuiProvider, settlementMode: webuiSettlementMode });
      if (webuiMode) readyzParams.set("mode", webuiMode);
      if (requestedReturnPathPrincipalId) readyzParams.set("principalId", requestedReturnPathPrincipalId);
      if (requestedConnectorIdentity) readyzParams.set("connectorIdentity", requestedConnectorIdentity);

      progress.emit("return_path_identity", "started", `Preflighting /internal/webui-readyz for provider=${webuiProvider} settlementMode=${webuiSettlementMode}`, {
        workspaceId,
        provider: webuiProvider,
        settlementMode: webuiSettlementMode,
        ...(requestedReturnPathPrincipalId ? { principalId: requestedReturnPathPrincipalId } : {}),
        ...(requestedConnectorIdentity ? { connectorIdentity: requestedConnectorIdentity } : {}),
      });
      if (Object.keys(probeHeaders).length === 0) {
        throw new Error("Missing loopback readiness credential (webuiReviewerSecret, ownerToken, or diagnosticsSecret) for --webui-supervised preflight.");
      }
      const readyRes = await fetch(`http://${localHost}:${config.port}/internal/webui-readyz?${readyzParams.toString()}`, {
        headers: probeHeaders,
        signal: AbortSignal.timeout(5_000),
      });
      const readyBody = await readyRes.json().catch(() => ({})) as {
        ready?: boolean;
        failures?: string[];
        webuiSubject?: { browserProfileId?: string };
      };
      if (!readyRes.ok || readyBody.ready !== true) {
        const failureText = (readyBody.failures ?? [`HTTP ${readyRes.status}`]).join("; ");
        progress.emit("catalog_compatibility", "failed", `WebUI preflight blocked before worker dispatch: ${failureText}`, {
          workspaceId,
          provider: webuiProvider,
          settlementMode: webuiSettlementMode,
        });
        throw new Error(`--webui-supervised preflight failed before worker dispatch: ${failureText}`);
      }
      progress.emit("catalog_compatibility", "ok", "Return-path identity and connector catalog preflight passed", {
        workspaceId,
        provider: webuiProvider,
        settlementMode: webuiSettlementMode,
      });

      const browserProfileId = String(
        readyBody.webuiSubject?.browserProfileId
        ?? (serverId.webuiSubject?.browserProfileId ?? config.webuiBrowserProfileId ?? "default-reviewer"),
      );
      progress.emit("browser_process", "started", `Verifying live browser health for profile=${browserProfileId}`, {
        workspaceId,
        provider: webuiProvider,
      });
      const browserHealth = await callMcpTool(client, "inspect_reviewer_browser_health", { profileId: browserProfileId });
      const cdpConn = String(browserHealth.cdpConnection ?? "unknown");
      const authState = String(browserHealth.authState ?? "unknown");
      const browserOwnership = String(browserHealth.browserOwnership ?? "unknown");
      const consentRequired = browserHealth.consentRequired === true;
      const attachDiag = browserHealth.attachDiagnostic as { code?: string; message?: string } | undefined;
      if (consentRequired) {
        progress.emit("browser_process", "blocked", `Chrome remote-debugging consent required: ${attachDiag?.message ?? "click Allow in Chrome"}`, {
          workspaceId,
          provider: webuiProvider,
        });
        throw new Error(`--webui-supervised preflight blocked: Chrome remote-debugging consent required (${attachDiag?.message ?? "click Allow in Chrome and retry"}).`);
      }
      if (authState !== "authenticated") {
        progress.emit("browser_auth", "blocked", `Browser profile ${browserProfileId} is not authenticated (authState=${authState}, cdp=${cdpConn}, ownership=${browserOwnership})`, {
          workspaceId,
          provider: webuiProvider,
        });
        throw new Error(
          `--webui-supervised preflight blocked: browser profile "${browserProfileId}" authState=${authState} (expected authenticated; ownership=${browserOwnership}, cdp=${cdpConn}). `
          + "Sign into the provider in Chrome and run complete_reviewer_browser_auth before dispatching Hermes.",
        );
      }
      progress.emit("browser_auth", "ok", `Browser profile ${browserProfileId} ready (ownership=${browserOwnership}, cdp=${cdpConn}, authState=${authState})`, {
        workspaceId,
        provider: webuiProvider,
      });
    }

    const approvedAgentPermissions: Array<{ approvalId: string; title?: string; optionId: string }> = [];
    const resolvedPermissionIds = new Set<string>();

    const waitForSubmission = async (
      workSessionId: string,
      number: number,
      options?: { approveFixturePermissions?: boolean; timeoutMs?: number },
    ) => {
      const deadline = Date.now() + (options?.timeoutMs ?? submissionTimeoutMs);
      progress.emit(number === 1 ? "worker_execution" : "worker_continuation", "started", `Waiting for submission #${number} from ${agentName}`, {
        workspaceId,
        workSessionId,
        agentName,
      });
      while (Date.now() < deadline) {
        if (options?.approveFixturePermissions) {
          const pending = await callMcpTool(client, "list_pending_approvals", { workspaceId }).catch(() => ({ approvals: [] }));
          const approvals = (pending.approvals as Array<Record<string, unknown>> | undefined) ?? [];
          for (const appr of approvals) {
            const apprId = typeof appr.approvalId === "string" ? appr.approvalId : typeof appr.id === "string" ? appr.id : "";
            if (!apprId || resolvedPermissionIds.has(apprId)) continue;
            if (appr.workSessionId !== workSessionId) continue;
            if (appr.kind !== "agent_permission") continue;
            const title = typeof appr.title === "string" ? appr.title : "";
            const apprPath = typeof appr.path === "string" ? appr.path : "";
            const targetsFixture = title.includes(workspacePath) || apprPath.startsWith(workspacePath) || title.includes("math.js") || title.includes("npm test");
            if (!targetsFixture) {
              progress.emit("blocked", "waiting", `Non-fixture approval ${apprId} requires explicit human review (${title || "untitled"})`, {
                workspaceId,
                workSessionId,
                approvalId: apprId,
              });
              continue;
            }
            const opts = Array.isArray(appr.options) ? appr.options as Array<{ id?: string; effect?: string }> : [];
            const allowOpt = opts.find((o) => o.id === "allow_once" || o.effect === "approve");
            const decision = allowOpt?.id ?? "approve";
            const pres = appr.presentation as { reviewerContextId?: string; deliveryCorrelationId?: string } | undefined;
            const presWorkspaceId = typeof appr.workspaceId === "string" && appr.workspaceId.trim().length > 0
              ? appr.workspaceId
              : workspaceId;
            let presCorrId: string | undefined;
            if (presWorkspaceId && pres?.reviewerContextId && pres.deliveryCorrelationId) {
              const presented = await callMcpTool(client, "report_approval_presentation", {
                approvalId: apprId,
                workspaceId: presWorkspaceId,
                reviewerContextId: pres.reviewerContextId,
                uiGeneration: "qualify-reviewed-task-v1",
                deliveryCorrelationId: pres.deliveryCorrelationId,
              });
              presCorrId = String((presented.presentation as Record<string, unknown> | undefined)?.presentationCorrelationId ?? "");
              if (presCorrId) {
                await callMcpTool(client, "acknowledge_approval_presentation", {
                  approvalId: apprId,
                  workspaceId: presWorkspaceId,
                  reviewerContextId: pres.reviewerContextId,
                  uiGeneration: "qualify-reviewed-task-v1",
                  deliveryCorrelationId: pres.deliveryCorrelationId,
                  presentationCorrelationId: presCorrId,
                });
              }
            }
            await callMcpTool(client, "provide_policy_approval", {
              approvalId: apprId,
              decision,
              scope: "work_session",
              reason: "Reviewed-task qualification approved bounded fixture edit/test permission for this qualification work session.",
              ...(presWorkspaceId && pres?.deliveryCorrelationId && presCorrId ? {
                workspaceId: presWorkspaceId,
                uiGeneration: "qualify-reviewed-task-v1",
                deliveryCorrelationId: pres.deliveryCorrelationId,
                presentationCorrelationId: presCorrId,
              } : {}),
              clientMutationId: `qualify-reviewed-perm-${apprId}`,
            });
            resolvedPermissionIds.add(apprId);
            approvedAgentPermissions.push({ approvalId: apprId, ...(title ? { title } : {}), optionId: decision });
            progress.emit("worker_continuation", "ok", `Granted bounded session-scoped fixture permission (${title || apprId})`, {
              workspaceId,
              workSessionId,
              approvalId: apprId,
            });
          }
        }
        const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
        const wsStatus = String(snap.status ?? "");
        const sub = snap.latestSubmission as Record<string, unknown> | undefined;
        if (["failed", "failed_protocol", "cancelled", "rejected"].includes(wsStatus)) {
          progress.emit("failed", "failed", `Work session terminated with status=${wsStatus} while awaiting submission #${number}`, {
            workspaceId,
            workSessionId,
            agentName,
          });
          throw new Error(`Work session ${workSessionId} terminated with status=${wsStatus} before submission #${number}.`);
        }
        if (snap.status === "awaiting_review" && sub && Number(sub.submissionNumber ?? 1) === number) {
          progress.emit("submission", "ok", `Captured submission #${number}`, {
            workspaceId,
            workSessionId,
            submissionId: String(sub.submissionId ?? ""),
            agentName,
          });
          return { snap, sub };
        }
        progress.emit(
          number === 1 ? "worker_execution" : "worker_continuation",
          "waiting",
          `Worker active (workSessionStatus=${wsStatus}, submissions=${sub ? Number(sub.submissionNumber ?? 0) : 0}/${number})`,
          { workspaceId, workSessionId, agentName },
        );
        await sleep(2_000);
      }
      throw new Error(`Timed out waiting for submission #${number} on ${workSessionId}`);
    };

    const firstTask = [
      "Inspect this workspace and the failing test. Do NOT modify any files during this first turn.",
      "Read math.js and math.test.js, summarize your findings, and finish this turn so Kontrol's review barrier captures submission #1.",
      "Do not declare the task completed and do not request policy approvals.",
    ].join(" ");

    progress.emit("work_session", "started", `Dispatching ${agentName} via submit_to_coding_agent`, {
      workspaceId,
      agentName,
      ...(webuiSupervised ? { provider: webuiProvider, settlementMode: webuiSettlementMode } : {}),
    });
    const dispatched = await callMcpTool(client, "submit_to_coding_agent", {
      task: firstTask,
      taskKind: "implementation",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "webui_approval_required",
      ...(webuiSupervised ? {
        review: {
          transport: "native_cdp",
          provider: webuiProvider,
          settlementMode: webuiSettlementMode,
          ...(webuiMode ? { conversationMode: webuiMode } : {}),
          ...(requestedReturnPathPrincipalId ? { expectedReturnPathPrincipalId: requestedReturnPathPrincipalId } : {}),
          ...(requestedConnectorIdentity ? { expectedConnectorIdentity: requestedConnectorIdentity } : {}),
        },
      } : {}),
      clientMutationId: `qualify-reviewed-first-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent returned no workSessionId");
    qualificationWorkSessionId = workSessionId;
    const reviewRouteId = typeof dispatched.reviewRouteId === "string" ? dispatched.reviewRouteId : undefined;
    progress.emit("work_session", "ok", `Created work session and dispatched ${agentName}`, {
      workspaceId,
      workSessionId,
      ...(reviewRouteId ? { routeId: reviewRouteId } : {}),
      agentName,
    });
    if (webuiSupervised) {
      if (dispatched.reviewDeliveryTransport !== "native_cdp") {
        throw new Error(
          `Browser-supervised qualification requires native_cdp review transport (got ${String(dispatched.reviewDeliveryTransport ?? "none")}).`,
        );
      }
      // Verify the persisted durable route matches requested provider, mode,
      // settlementMode, and return-path identity before waiting on the worker.
      const dbRouteCheck = openDatabase(config.stateDir);
      try {
        const persistedRoute = dbRouteCheck.sqlite.prepare(`
          select id, mode, delivery_transport as deliveryTransport, settlement_mode as settlementMode,
                 webui_provider as webuiProvider, expected_return_path_principal_id as expectedReturnPathPrincipalId,
                 expected_connector_identity as expectedConnectorIdentity
            from review_routes
           where work_session_id = ?
           order by created_at desc
           limit 1
        `).get(workSessionId) as Record<string, unknown> | undefined;
        if (!persistedRoute) {
          throw new Error(`Expected persisted review_routes row for ${workSessionId}, found none.`);
        }
        if (String(persistedRoute.webuiProvider ?? "").toLowerCase() !== webuiProvider) {
          throw new Error(`Persisted route provider "${String(persistedRoute.webuiProvider)}" does not match requested "${webuiProvider}".`);
        }
        if (webuiMode && String(persistedRoute.mode ?? "") !== webuiMode) {
          throw new Error(`Persisted route mode "${String(persistedRoute.mode)}" does not match requested "${webuiMode}".`);
        }
        if (String(persistedRoute.settlementMode ?? "") !== webuiSettlementMode) {
          throw new Error(`Persisted route settlementMode "${String(persistedRoute.settlementMode)}" does not match requested "${webuiSettlementMode}".`);
        }
        if (
          requestedReturnPathPrincipalId
          && String(persistedRoute.expectedReturnPathPrincipalId ?? "") !== requestedReturnPathPrincipalId
        ) {
          throw new Error(
            `Persisted route expectedReturnPathPrincipalId "${String(persistedRoute.expectedReturnPathPrincipalId ?? "")}" does not match requested "${requestedReturnPathPrincipalId}".`,
          );
        }
        if (
          requestedConnectorIdentity
          && String(persistedRoute.expectedConnectorIdentity ?? "") !== requestedConnectorIdentity
        ) {
          throw new Error(
            `Persisted route expectedConnectorIdentity "${String(persistedRoute.expectedConnectorIdentity ?? "")}" does not match requested "${requestedConnectorIdentity}".`,
          );
        }
        progress.emit("route", "ok", `Persisted route verified (mode=${String(persistedRoute.mode)} settlementMode=${String(persistedRoute.settlementMode)})`, {
          workspaceId,
          workSessionId,
          routeId: String(persistedRoute.id),
          provider: webuiProvider,
          settlementMode: webuiSettlementMode,
          ...(typeof persistedRoute.expectedReturnPathPrincipalId === "string" ? { principalId: persistedRoute.expectedReturnPathPrincipalId } : {}),
          ...(typeof persistedRoute.expectedConnectorIdentity === "string" ? { connectorIdentity: persistedRoute.expectedConnectorIdentity } : {}),
        });
      } finally {
        dbRouteCheck.close();
      }
    }

    const first = await waitForSubmission(workSessionId, 1);
    const submission1 = first.sub;
    const exec1 = first.snap.execution as Record<string, unknown> | undefined;
    if (!exec1 || typeof exec1 !== "object" || typeof exec1.agentId !== "string" || !exec1.providerConfigSha256) {
      throw new Error(`get_work_session_snapshot must return trusted execution identity (got ${JSON.stringify(exec1)})`);
    }
    if (expectedProvider && exec1.provider !== expectedProvider) {
      throw new Error(`Expected provider ${expectedProvider}, got ${String(exec1.provider)}`);
    }
    if (expectedModel && exec1.model !== expectedModel) {
      throw new Error(`Expected model ${expectedModel}, got ${String(exec1.model)}`);
    }
    if (Number(submission1.additions ?? 0) !== 0 || Number(submission1.removals ?? 0) !== 0) {
      throw new Error(
        `Submission #1 must have 0 changed lines in a clean fixture (additions=${String(submission1.additions)}, removals=${String(submission1.removals)})`,
      );
    }

    const review1 = await callMcpTool(client, "get_review_submission", { sessionId: workSessionId });
    const firstSubmissionId = String(review1.submissionId ?? submission1.submissionId ?? "");
    if (!firstSubmissionId) throw new Error("Submission #1 is missing submissionId");
    const firstEpoch = Number(review1.reviewEpoch ?? submission1.reviewEpoch ?? 1);

    let firstSettlementCommit: Record<string, unknown> | undefined;
    let secondSettlementCommit: Record<string, unknown> | undefined;
    const waitForSettlementCommitCount = async (expectedCount: number, timeoutMs = settlementTimeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      progress.emit("browser_delivery", "started", `Waiting for WebUI browser delivery + settlement commit #${expectedCount}`, {
        workspaceId,
        workSessionId,
        ...(reviewRouteId ? { routeId: reviewRouteId } : {}),
        provider: webuiProvider,
        settlementMode: webuiSettlementMode,
      });
      while (Date.now() < deadline) {
        const dbCheck = openDatabase(config.stateDir);
        try {
          const rows = dbCheck.sqlite.prepare(`
            select delivery_id as deliveryId, protocol, authority_kind as authorityKind,
                   principal_id as principalId, connector_identity as connectorIdentity,
                   provider, settlement_mode as settlementMode, outcome_id as outcomeId,
                   committed_at as committedAt
              from delivery_settlement_commits
             where work_session_id = ?
               and protocol = 'kontrol.review-browser-prompt.v1'
             order by committed_at asc
          `).all(workSessionId) as Array<Record<string, unknown>>;
          if (rows.length >= expectedCount) {
            const latest = rows[expectedCount - 1]!;
            progress.emit("settlement", "ok", `Committed WebUI settlement #${expectedCount}`, {
              workspaceId,
              workSessionId,
              deliveryId: String(latest.deliveryId ?? ""),
              settlementCommitId: String(latest.outcomeId ?? latest.deliveryId ?? ""),
              principalId: String(latest.principalId ?? ""),
              ...(typeof latest.connectorIdentity === "string" ? { connectorIdentity: latest.connectorIdentity } : {}),
            });
            return rows;
          }
          const latestTurn = reviewRouteId
            ? (dbCheck.sqlite.prepare(`
                select t.id, t.state, t.error_code as errorCode
                  from review_browser_turns t
                  join review_threads rt on rt.id = t.review_thread_id
                 where rt.route_id = ?
                 order by t.created_at desc
                 limit 1
              `).get(reviewRouteId) as { id?: string; state?: string; errorCode?: string } | undefined)
            : undefined;
          if (latestTurn?.state === "blocked_auth") {
            progress.emit("browser_auth", "blocked", `Browser turn ${latestTurn.id} blocked on auth (${latestTurn.errorCode ?? "auth"})`, {
              workspaceId,
              workSessionId,
              deliveryId: latestTurn.id,
            });
            throw new Error(`WebUI browser turn ${latestTurn.id} is blocked on provider authentication (${latestTurn.errorCode ?? "auth"}).`);
          }
          if (latestTurn?.state === "uncertain") {
            progress.emit("blocked", "blocked", `Browser turn ${latestTurn.id} is uncertain; inspect conversation before retrying`, {
              workspaceId,
              workSessionId,
              deliveryId: latestTurn.id,
            });
            throw new Error(`WebUI browser turn ${latestTurn.id} entered uncertain state; run 'kontrol qualify inspect ${workSessionId}' and reconcile before retrying.`);
          }
          const phase = latestTurn?.state && ["prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback"].includes(latestTurn.state)
            ? "settlement"
            : "browser_delivery";
          progress.emit(
            phase,
            "waiting",
            latestTurn
              ? `Browser turn state=${latestTurn.state}${latestTurn.errorCode ? ` (${latestTurn.errorCode})` : ""}; awaiting settlement #${expectedCount}`
              : `Awaiting browser delivery dispatch for settlement #${expectedCount}`,
            {
              workspaceId,
              workSessionId,
              ...(latestTurn?.id ? { deliveryId: latestTurn.id } : {}),
            },
          );
        } finally {
          dbCheck.close();
        }
        await sleep(2_000);
      }
      throw new Error(`Timed out waiting for WebUI settlement commit #${expectedCount} on ${workSessionId}`);
    };

    if (webuiSupervised) {
      // Genuine browser-supervised qualification: NEVER submit local reviewer feedback.
      // Wait for authentic WebUI settlement commit #1 (changes_requested) delivered
      // through the browser + authenticated connector return path.
      const commitsAfterRound1 = await waitForSettlementCommitCount(1);
      firstSettlementCommit = commitsAfterRound1[0];
    } else {
      await claimPendingReviewHandoffIfPresent(client, config.stateDir, workSessionId, firstSubmissionId, firstEpoch);

      const claimedSnap1 = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
      const reviewerActions = (claimedSnap1.reviewerActions ?? {}) as Record<string, { enabled?: boolean }>;
      for (const action of ["approve", "requestChanges", "reject"]) {
        if (reviewerActions[action]?.enabled !== true) {
          throw new Error(`${action} must be enabled on a pending submission`);
        }
      }
      if (reviewerActions.handoff?.enabled !== false) {
        throw new Error("standalone handoff action must be fenced while awaiting review without changes_requested");
      }

      await callMcpTool(client, "provide_review_feedback", {
        sessionId: workSessionId,
        submissionId: firstSubmissionId,
        diffSha256: String(review1.diffSha256 ?? submission1.diffSha256 ?? ""),
        reviewEpoch: firstEpoch,
        verdict: "changes_requested",
        comments: "Fix add(a, b) in math.js so it returns a + b and the supplied test passes. Run npm test and finish your turn.",
        allowedNextActions: ["read_files", "edit_files", "run_commands", "resubmit", "await_feedback", "cancel"],
        clientMutationId: `qualify-reviewed-changes-${Date.now()}`,
      });
    }

    const second = await waitForSubmission(workSessionId, 2, { approveFixturePermissions: true });
    const secondSubmissionId = String(second.sub.submissionId ?? "");
    if (!secondSubmissionId || secondSubmissionId === firstSubmissionId) {
      throw new Error("Continuation must produce a distinct second submissionId");
    }
    if (Number(second.sub.reviewEpoch ?? 2) <= Number(submission1.reviewEpoch ?? 1)) {
      throw new Error("Review epoch must advance on resubmission");
    }
    const exec2 = second.snap.execution as Record<string, unknown> | undefined;
    if (exec2?.agentId !== exec1.agentId || exec2?.provider !== exec1.provider || exec2?.model !== exec1.model) {
      throw new Error(
        `Continuation execution identity drifted (turn1=${JSON.stringify(exec1)}, turn2=${JSON.stringify(exec2)})`,
      );
    }

    const review2 = await callMcpTool(client, "get_review_submission", { sessionId: workSessionId });
    const patch2 = String(review2.patch ?? "");
    if (!/add\(a,\s*b\)/.test(patch2) || !/a\s*\+\s*b/.test(patch2)) {
      throw new Error(`Submission #2 diff does not contain the expected add(a, b) fix:\n${patch2}`);
    }
    const testOutput = execFileSync("npm", ["test"], {
      cwd: workspacePath,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (!/pass|ok/i.test(testOutput)) {
      throw new Error(`Fixture npm test did not pass:\n${testOutput}`);
    }

    const secondReviewSubId = String(review2.submissionId ?? secondSubmissionId);
    const secondEpoch = Number(review2.reviewEpoch ?? second.sub.reviewEpoch ?? 2);
    if (webuiSupervised) {
      const commitsAfterRound2 = await waitForSettlementCommitCount(2);
      secondSettlementCommit = commitsAfterRound2[1];
      const approveDeadline = Date.now() + 60_000;
      while (Date.now() < approveDeadline) {
        const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
        if (snap.status === "approved") break;
        await sleep(1_500);
      }
    } else {
      await claimPendingReviewHandoffIfPresent(client, config.stateDir, workSessionId, secondReviewSubId, secondEpoch);
      await callMcpTool(client, "provide_review_feedback", {
        sessionId: workSessionId,
        submissionId: secondReviewSubId,
        diffSha256: String(review2.diffSha256 ?? second.sub.diffSha256 ?? ""),
        reviewEpoch: secondEpoch,
        verdict: "approve",
        clientMutationId: `qualify-reviewed-approve-${Date.now()}`,
      });
    }

    const final = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
    if (final.status !== "approved") {
      throw new Error(`Expected approved terminal status, got ${String(final.status)}`);
    }
    const latestSub = final.latestSubmission as Record<string, unknown> | undefined;
    if (latestSub?.status !== "reviewed") {
      throw new Error(`Expected latestSubmission.status === 'reviewed', got ${String(latestSub?.status)}`);
    }
    if (final.hasMission !== false) {
      throw new Error("Ordinary reviewed work must not attach a mission");
    }

    // Verify durable attempt & submission provenance in SQLite:
    // - 1 logical runId for workSessionId
    // - 2 dispatch attempts (attempt 1 and attempt 2) on exec1.agentId
    // - submission #1 produced by attempt 1 with 0 changed files
    // - submission #2 produced by attempt 2 with only ["math.js"] changed
    const dbVerify = openDatabase(config.stateDir);
    let logicalRunId = "";
    let attemptIdentities: Array<Record<string, unknown>> = [];
    let submission1Files: string[] = [];
    let submission2Files: string[] = [];
    try {
      const runRows = dbVerify.sqlite.prepare(
        "select run_id, attempt_number, agent_id from acp_runs where work_session_id = ? order by created_at asc",
      ).all(workSessionId) as Array<{ run_id: string; attempt_number: number; agent_id?: string | null }>;
      if (runRows.length !== 1 || !runRows[0]?.run_id) {
        throw new Error(`Expected exactly 1 logical acp_runs row for ${workSessionId}, found ${runRows.length}`);
      }
      logicalRunId = runRows[0].run_id;
      const attempts = dbVerify.sqlite.prepare(
        "select attempt_number, agent_id, dispatch_idempotency_key, execution_identity_sha256, execution_identity_source, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc",
      ).all(logicalRunId) as Array<{
        attempt_number: number;
        agent_id?: string | null;
        dispatch_idempotency_key: string;
        execution_identity_sha256?: string | null;
        execution_identity_source?: string | null;
        status: string;
      }>;
      if (
        attempts.length !== 2
        || attempts[0]?.attempt_number !== 1
        || attempts[1]?.attempt_number !== 2
        || attempts[0]?.agent_id !== String(exec1.agentId)
        || attempts[1]?.agent_id !== String(exec1.agentId)
      ) {
        throw new Error(`Expected 2 dispatch attempts (1 and 2) on ${String(exec1.agentId)}, got ${JSON.stringify(attempts)}`);
      }
      attemptIdentities = attempts.map((a) => ({
        attemptNumber: a.attempt_number,
        agentId: a.agent_id,
        dispatchIdempotencyKey: a.dispatch_idempotency_key,
        executionIdentitySha256: a.execution_identity_sha256,
        executionIdentitySource: a.execution_identity_source,
        status: a.status,
      }));

      const subs = dbVerify.sqlite.prepare(
        "select id, submission_number, producer_run_id, producer_attempt_number, producer_agent_id, files_json from work_session_submissions where work_session_id = ? order by submission_number asc",
      ).all(workSessionId) as Array<{
        id: string;
        submission_number: number;
        producer_run_id?: string | null;
        producer_attempt_number?: number | null;
        producer_agent_id?: string | null;
        files_json?: string | null;
      }>;
      const s1 = subs.find((s) => s.submission_number === 1);
      const s2 = subs.find((s) => s.submission_number === 2);
      if (
        !s1 || !s2
        || s1.producer_run_id !== logicalRunId
        || s2.producer_run_id !== logicalRunId
        || s1.producer_attempt_number !== 1
        || s2.producer_attempt_number !== 2
        || s1.producer_agent_id !== String(exec1.agentId)
        || s2.producer_agent_id !== String(exec1.agentId)
      ) {
        throw new Error(`Submission producer provenance mismatch: ${JSON.stringify(subs)}`);
      }
      const extractPaths = (filesJson?: string | null): string[] => {
        if (!filesJson) return [];
        const parsed = JSON.parse(filesJson) as Array<{ path?: string } | string>;
        if (!Array.isArray(parsed)) return [];
        return parsed
          .map((item) => (typeof item === "string" ? item : typeof item?.path === "string" ? item.path : ""))
          .filter(Boolean);
      };
      submission1Files = extractPaths(s1.files_json);
      submission2Files = extractPaths(s2.files_json);
      if (submission1Files.length !== 0) {
        throw new Error(`Expected submission #1 to touch 0 files, got ${JSON.stringify(submission1Files)}`);
      }
      if (submission2Files.length !== 1 || submission2Files[0] !== "math.js") {
        throw new Error(`Expected submission #2 to modify only ["math.js"], got ${JSON.stringify(submission2Files)}`);
      }
    } finally {
      dbVerify.close();
    }

    const observedSettlementMode = String(secondSettlementCommit?.settlementMode ?? firstSettlementCommit?.settlementMode ?? webuiSettlementMode) === "reviewer_only"
      ? "reviewer_only" as const
      : "delivery_scoped_client" as const;
    const observedSettlementPrincipal = String(secondSettlementCommit?.principalId ?? firstSettlementCommit?.principalId ?? "").trim() || undefined;
    const observedConnectorIdentity = typeof (secondSettlementCommit?.connectorIdentity ?? firstSettlementCommit?.connectorIdentity) === "string"
      ? String(secondSettlementCommit?.connectorIdentity ?? firstSettlementCommit?.connectorIdentity).trim() || undefined
      : undefined;

    const subjectFingerprint = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
      buildId: serverId.buildId,
      agentId: String(exec1.agentId),
      agentGeneration: typeof exec1.adapterGeneration === "string" ? exec1.adapterGeneration : undefined,
      runtimeGeneration: typeof exec1.runtimeGeneration === "string" ? exec1.runtimeGeneration : undefined,
      provider: typeof exec1.provider === "string" ? exec1.provider : undefined,
      model: typeof exec1.model === "string" ? exec1.model : undefined,
      providerConfigSha256: typeof exec1.providerConfigSha256 === "string" ? exec1.providerConfigSha256 : undefined,
      ...(webuiSupervised ? {
        executionMode: "webui_supervised" as const,
        reviewerProvider: webuiProvider,
        deliveryTransport: "native_cdp",
        settlementMode: observedSettlementMode,
        authenticatedReturnPathPrincipal: observedSettlementPrincipal,
        connectorIdentity: observedConnectorIdentity,
      } : {
        executionMode: "direct_reviewer" as const,
      }),
    });
    progress.emit("terminal_verification", "ok", `Verified 2-round execution & recording ${webuiSupervised ? "webui_supervised" : "direct_reviewer"} receipt`, {
      workspaceId,
      workSessionId,
      agentName,
      ...(webuiSupervised ? { provider: webuiProvider, settlementMode: observedSettlementMode } : {}),
    });

    const receiptPath = join(config.stateDir, "qualification", "reviewed-task-uat-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "reviewed_task_real_agent",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: exec1.agentId,
      agentName: exec1.agentName ?? agentName,
      agentGeneration: exec1.adapterGeneration,
      provider: exec1.provider,
      model: exec1.model,
      providerConfigSha256: exec1.providerConfigSha256,
      createdAt: new Date().toISOString(),
      evidence: {
        workSessionId,
        logicalRunId,
        firstSubmissionId,
        secondSubmissionId,
        firstSubmissionProducerAttempt: 1,
        secondSubmissionProducerAttempt: 2,
        submission1Files,
        submission2Files,
        approvedAgentPermissions,
        attemptIdentities,
        continuationObserved: true,
        reviewVerdicts: ["changes_requested", "approve"],
        executionIdentitySha256: exec1.executionIdentitySha256,
        identitySource: exec1.identitySource,
        executionIdentitySource: exec1.executionIdentitySource,
        adapter: exec1.adapter,
        fixtureVerification: { command: "npm test", passed: true },
        execution: exec1,
        ...(webuiSupervised ? {
          webuiSupervised: true,
          webuiProvider,
          ...(webuiMode ? { conversationMode: webuiMode } : {}),
          authenticatedSettlement: true,
          settlementMode: String(secondSettlementCommit?.settlementMode ?? firstSettlementCommit?.settlementMode ?? webuiSettlementMode),
          authenticatedSettlementPrincipalId: String(secondSettlementCommit?.principalId ?? firstSettlementCommit?.principalId ?? ""),
          ...(typeof (secondSettlementCommit?.connectorIdentity ?? firstSettlementCommit?.connectorIdentity) === "string"
            ? { authenticatedConnectorIdentity: String(secondSettlementCommit?.connectorIdentity ?? firstSettlementCommit?.connectorIdentity) }
            : {}),
          firstDeliveryId: String(firstSettlementCommit?.deliveryId ?? ""),
          secondDeliveryId: String(secondSettlementCommit?.deliveryId ?? ""),
          firstSettlementCommitId: String(firstSettlementCommit?.outcomeId ?? firstSettlementCommit?.deliveryId ?? ""),
          secondSettlementCommitId: String(secondSettlementCommit?.outcomeId ?? secondSettlementCommit?.deliveryId ?? ""),
          settlementCommits: [firstSettlementCommit, secondSettlementCommit].filter(Boolean),
        } : {}),
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let cleanupErr: unknown;
    try {
      await cleanupQualificationWorkSession({
        client,
        stateDir: config.stateDir,
        workSessionId: qualificationWorkSessionId,
        label: "reviewed-task",
      });
    } catch (err) {
      cleanupErr = err;
    } finally {
      await client.close().catch(() => undefined);
      ws.cleanup();
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}

export async function runQualifyStatus(
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<OperationalQualificationStatus & {
  serverReadiness: "READY" | "NOT_READY" | "UNREACHABLE";
  activeGenerationSource?: string;
}> {
  const config = loadConfig(env);
  const active = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env })
    ?? resolveActiveGeneration({ stateDir: config.stateDir, env });
  const effectiveStateDir = env.KONTROL_STATE_DIR?.trim() || active?.stateDir || config.stateDir;
  const buildMeta = active ? readBuildIdentity(join(active.artifactPath, "build-meta.json")) : undefined;
  const buildId = flagValue(args, "--build-id")
    ?? env.KONTROL_EXPECTED_BUILD_ID
    ?? active?.buildId
    ?? buildMeta?.buildId
    ?? env.KONTROL_CLI_RESOLVED_BUILD_ID
    ?? "unknown";
  const toolSurfaceVersion = flagValue(args, "--tool-surface")
    ?? env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION
    ?? buildMeta?.toolSurfaceVersion
    ?? readMcpToolSurface().version;

  // Probe non-secret /readyz separately from qualification status so the
  // operator sees readiness vs qualification clearly distinguished.
  const localHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  let serverReadiness: "READY" | "NOT_READY" | "UNREACHABLE" = "UNREACHABLE";
  try {
    const res = await fetch(`http://${localHost}:${config.port}/readyz`, {
      signal: AbortSignal.timeout(1500),
    });
    const body = await res.json().catch(() => ({})) as { ready?: boolean; ok?: boolean };
    serverReadiness = res.ok && (body.ready === true || body.ok === true) ? "READY" : "NOT_READY";
  } catch {
    serverReadiness = "UNREACHABLE";
  }

  const db = openDatabase(effectiveStateDir);
  try {
    const requestedReviewedMode = flagValue(args, "--reviewed-mode");
    const reviewedTaskMode = requestedReviewedMode === "webui_supervised"
      ? "webui_supervised" as const
      : requestedReviewedMode === "direct_reviewer"
        ? "direct_reviewer" as const
        : undefined;
    const files = loadKontrolFiles(env);
    const effectiveWebUiProvider = (flagValue(args, "--provider") ?? env.KONTROL_WEBUI_PROVIDER ?? "chatgpt").trim().toLowerCase();
    const perProviderCfg = files.config.webuiReturnPaths?.[effectiveWebUiProvider];
    const effectiveSettlementMode = (flagValue(args, "--settlement-mode") === "reviewer_only"
      ? "reviewer_only"
      : (files.config.webuiSettlementMode ?? "delivery_scoped_client")) as "reviewer_only" | "delivery_scoped_client";
    const effectiveReturnPathPrincipalId =
      flagValue(args, "--principal-id")
      ?? (effectiveSettlementMode === "delivery_scoped_client"
        ? (perProviderCfg?.authenticatedPrincipalId ?? files.config.webuiReturnPathPrincipalId ?? env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID?.trim())
        : undefined);
    const effectiveConnectorIdentity =
      flagValue(args, "--connector-id")
      ?? (effectiveSettlementMode === "delivery_scoped_client"
        ? (perProviderCfg?.connectorIdentity ?? files.config.webuiConnectorIdentity ?? env.KONTROL_WEBUI_CONNECTOR_IDENTITY?.trim())
        : undefined);

    const status = evaluateOperationalQualification({
      db,
      buildIdentity: { buildId, workspaceAppBuildId: buildMeta?.workspaceAppBuildId },
      toolSurfaceVersion,
      deploymentProfile: flagValue(args, "--profile") ?? env.KONTROL_DEPLOYMENT_PROFILE,
      requireAgentMessageReceipt: env.KONTROL_REQUIRE_AGENT_MESSAGE_RECEIPT === "1",
      configuredProfileId: config.webuiBrowserProfileId,
      webuiProvider: flagValue(args, "--provider") ?? env.KONTROL_WEBUI_PROVIDER,
      webuiSettlementMode: effectiveSettlementMode,
      webuiReturnPathPrincipalId: effectiveReturnPathPrincipalId,
      webuiConnectorIdentity: effectiveConnectorIdentity,
      reviewedTaskMode,
      workspaceSessionId: flagValue(args, "--workspace-session") ?? env.KONTROL_QUALIFY_WORKSPACE_SESSION_ID,
      targetAgentName: flagValue(args, "--agent") ?? env.KONTROL_QUALIFY_AGENT,
      handoffFrom: flagValue(args, "--from") ?? env.KONTROL_QUALIFY_HANDOFF_FROM,
      handoffTo: flagValue(args, "--to") ?? env.KONTROL_QUALIFY_HANDOFF_TO,
    });
    return {
      ...status,
      serverReadiness,
      ...(active?.source ? { activeGenerationSource: active.source } : {}),
    };
  } finally {
    db.close();
  }
}

export function runQualifyInspect(
  queryId: string,
  env: NodeJS.ProcessEnv = process.env,
): QualificationAttemptInspection {
  const config = loadQualificationConfig(env);
  return inspectQualificationAttempt(config.stateDir, queryId);
}

export async function runQualifyResume(
  workSessionId: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<QualificationAttemptInspection> {
  const config = loadQualificationConfig(env);
  const timeoutMs = Number(flagValue(args, "--timeout-ms") ?? 300_000);
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const initial = inspectQualificationAttempt(config.stateDir, workSessionId);
  if (!initial.found) {
    throw new Error(initial.recommendedAction);
  }
  if (initial.hasUncertainBrowserTurn) {
    progress.emit("blocked", "blocked", initial.recommendedAction, {
      workSessionId: initial.workSession?.id,
      ...(initial.route ? { routeId: initial.route.id } : {}),
    });
    throw new Error(initial.recommendedAction);
  }
  const deadline = Date.now() + timeoutMs;
  let current = initial;
  while (Date.now() < deadline) {
    current = inspectQualificationAttempt(config.stateDir, workSessionId);
    const ids = {
      ...(current.workSession ? { workSessionId: current.workSession.id, workspaceId: current.workSession.workspaceSessionId } : {}),
      ...(current.route ? { routeId: current.route.id, provider: current.route.webuiProvider, settlementMode: current.route.settlementMode } : {}),
      ...(current.browserTurns.length > 0 ? { deliveryId: current.browserTurns[current.browserTurns.length - 1]!.id } : {}),
    };
    if (current.derivedPhase === "completed") {
      progress.emit("completed", "ok", current.recommendedAction, ids);
      return current;
    }
    if (current.derivedPhase === "failed" || current.derivedPhase === "blocked") {
      progress.emit(current.derivedPhase, current.derivedPhase === "blocked" ? "blocked" : "failed", current.recommendedAction, ids);
      return current;
    }
    progress.emit(
      current.derivedPhase,
      "waiting",
      `${current.recommendedAction} (submissions=${current.submissions.length}, settlements=${current.settlementCommits.length})`,
      ids,
    );
    await sleep(2_000);
  }
  progress.emit("failed", "failed", `Timed out resuming qualification observation for ${workSessionId} after ${timeoutMs}ms`, {
    workSessionId: current.workSession?.id,
  });
  return current;
}

export async function runQualifyCancel(
  workSessionId: string,
): Promise<{ workSessionId: string; cancelled: boolean; inspection: QualificationAttemptInspection }> {
  const { client, config } = await connectReviewerMcp();
  try {
    await cleanupQualificationWorkSession({
      client,
      stateDir: config.stateDir,
      workSessionId,
      label: "qualify-cancel",
    });
    return {
      workSessionId,
      cancelled: true,
      inspection: inspectQualificationAttempt(config.stateDir, workSessionId),
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * Live Gate 2 — `kontrol qualify persistent-review-loop`:
 * Proves the composed associated-project workflow with ZERO hand-written
 * binding IDs:
 *   open_workspace -> canonical resolver finds existing verified WebUI Project ->
 *   submit_to_coding_agent attaches native_cdp + persistent_project_thread ->
 *   Round 1 submission -> browser turn -> delivery-scoped changes_requested ->
 *   1 durable continuation -> worker resumes -> Round 2 resubmission ->
 *   Round 2 persistent_project_thread browser turn -> approve.
 *
 * Records exact buildId, provider, bindingRevision, reviewThreadId, routeEpoch,
 * deliveryIds, and continuationId into a `persistent_review_loop` receipt.
 */
export async function runQualifyPersistentReviewLoop(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? process.cwd());
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT;
  const requestedProvider = (flagValue(args, "--provider") ?? process.env.KONTROL_WEBUI_PROVIDER ?? "chatgpt").trim().toLowerCase();
  const timeoutMs = Number(flagValue(args, "--timeout-ms") ?? 600_000);
  const { client, config } = await connectReviewerMcp();

  try {
    const opened = await callMcpTool(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    if (!workspaceId) throw new Error("open_workspace returned no workspaceId");
    const serverId = await fetchLiveServerIdentity(client, workspaceId, requestedProvider);

    const markerFile = `.kontrol-qualify-loop-${Date.now()}.txt`;
    const task = [
      `Create or update the disposable qualification file "${markerFile}" in the workspace root.`,
      `On Round 1, write the exact line "round-1" to "${markerFile}" and call submit_for_review.`,
      `When review feedback requests changes, update "${markerFile}" as requested and call submit_for_review again.`,
    ].join(" ");

    // Ordinary Kontrol delegation with NO hand-written binding IDs: the canonical
    // resolver must automatically find the workspace's existing verified WebUI
    // project binding and attach native_cdp + persistent_project_thread.
    const dispatched = await callMcpTool(client, "submit_to_coding_agent", {
      task,
      workspaceId,
      dispatchIntent: "required_delegate",
      ...(agentName ? { agentName } : {}),
      ...(requestedProvider ? { review: { provider: requestedProvider } } : {}),
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) {
      throw new Error(`submit_to_coding_agent returned no workSessionId: ${JSON.stringify(dispatched)}`);
    }
    if (dispatched.reviewDeliveryTransport !== "native_cdp" || !dispatched.webuiProjectBindingId || !dispatched.reviewThreadId) {
      throw new Error(
        `Gate 2 failed: ordinary delegation did not automatically resolve an existing verified WebUI Project binding. `
        + `Got transport=${String(dispatched.reviewDeliveryTransport)} binding=${String(dispatched.webuiProjectBindingId)} thread=${String(dispatched.reviewThreadId)}`,
      );
    }

    const deadline = Date.now() + timeoutMs;
    const db = openDatabase(config.stateDir);
    try {
      while (Date.now() < deadline) {
        const wsRow = db.sqlite.prepare("select status from work_sessions where id = ?").get(workSessionId) as { status?: string } | undefined;
        if (wsRow?.status === "approved") break;
        if (wsRow?.status && ["rejected", "cancelled", "failed", "failed_protocol"].includes(wsRow.status)) {
          throw new Error(`Persistent review loop work session ${workSessionId} terminated with status=${wsRow.status}`);
        }
        await sleep(2_000);
      }

      const wsFinal = db.sqlite.prepare("select status from work_sessions where id = ?").get(workSessionId) as { status?: string } | undefined;
      if (wsFinal?.status !== "approved") {
        throw new Error(`Timed out waiting for persistent review loop approval on ${workSessionId} (current status=${wsFinal?.status ?? "missing"})`);
      }

      const routeRow = db.sqlite.prepare(`
        select id, mode, route_epoch as routeEpoch, completed_review_rounds as completedRounds,
               webui_provider as webuiProvider, browser_profile_id as browserProfileId,
               webui_project_binding_id as bindingId, webui_project_binding_revision as bindingRevision
          from review_routes where work_session_id = ? limit 1
      `).get(workSessionId) as Record<string, unknown> | undefined;
      if (!routeRow || routeRow.mode !== "persistent_project_thread") {
        throw new Error(`Expected persistent_project_thread route for ${workSessionId}, got ${JSON.stringify(routeRow)}`);
      }
      const threadRow = db.sqlite.prepare(`
        select id, conversation_key as conversationKey, conversation_fingerprint as conversationFingerprint
          from review_threads where route_id = ? and route_epoch = ? limit 1
      `).get(routeRow.id, routeRow.routeEpoch) as Record<string, unknown> | undefined;
      const submissions = db.sqlite.prepare(`
        select id from work_session_submissions where session_id = ? order by submitted_at asc
      `).all(workSessionId) as Array<{ id: string }>;
      const turns = db.sqlite.prepare(`
        select id from review_browser_turns where review_thread_id = ? order by created_at asc
      `).all(threadRow?.id ?? "") as Array<{ id: string }>;
      const continuations = db.sqlite.prepare(`
        select id from continuations where session_id = ? order by created_at asc
      `).all(workSessionId) as Array<{ id: string }>;
      const wsProjectRow = db.sqlite.prepare("select project_id as projectId from workspace_sessions where id = ? limit 1")
        .get(workspaceId) as { projectId?: string } | undefined;
      const runs = db.sqlite.prepare("select agent_id as agentId, agent_name as agentName from acp_runs where work_session_id = ?")
        .all(workSessionId) as Array<{ agentId?: string; agentName?: string }>;

      if (submissions.length < 2 || turns.length < 2 || continuations.length < 1) {
        throw new Error(
          `Gate 2 incomplete: expected >=2 submissions, >=2 browser turns, >=1 continuation; got submissions=${submissions.length}, turns=${turns.length}, continuations=${continuations.length}`,
        );
      }

      const receiptPath = join(config.stateDir, "qualification", "persistent-review-loop-receipt.json");
      mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
      const payload = {
        kind: "persistent_review_loop" as const,
        buildId: serverId.buildId,
        serverVersion: serverId.serverVersion,
        toolSurfaceVersion: serverId.toolSurfaceVersion,
        subjectFingerprint: serverId.webuiSubjectFingerprint,
        status: "passed" as const,
        workspaceSessionId: workspaceId,
        provider: String(routeRow.webuiProvider ?? requestedProvider),
        browserProfileId: typeof routeRow.browserProfileId === "string" ? routeRow.browserProfileId : undefined,
        browserAuthRevision: typeof serverId.webuiSubject.browserAuthRevision === "string"
          ? serverId.webuiSubject.browserAuthRevision
          : undefined,
        webuiProjectBindingId: String(routeRow.bindingId ?? dispatched.webuiProjectBindingId),
        webuiProjectBindingRevision: Number(routeRow.bindingRevision ?? dispatched.webuiProjectBindingRevision),
        evidence: {
          buildId: serverId.buildId,
          provider: String(routeRow.webuiProvider ?? requestedProvider),
          workspaceProjectId: String(wsProjectRow?.projectId ?? ""),
          webuiProjectBindingId: String(routeRow.bindingId ?? dispatched.webuiProjectBindingId),
          bindingRevision: Number(routeRow.bindingRevision ?? dispatched.webuiProjectBindingRevision),
          reviewThreadId: String(threadRow?.id ?? dispatched.reviewThreadId),
          routeEpoch: Number(routeRow.routeEpoch ?? 1),
          conversationKey: String(threadRow?.conversationKey ?? ""),
          conversationFingerprint: String(threadRow?.conversationFingerprint ?? ""),
          firstSubmissionId: submissions[0]!.id,
          secondSubmissionId: submissions[1]!.id,
          firstAttemptId: turns[0]!.id,
          secondAttemptId: turns[1]!.id,
          deliveryIds: turns.map((t) => t.id),
          continuationId: continuations[0]!.id,
          completedRounds: Number(routeRow.completedRounds ?? 2),
          workerExecutionIdentities: runs.map((r) => ({ agentId: r.agentId, agentName: r.agentName })),
          managedContextSha256: typeof serverId.webuiSubject.managedContextSha256 === "string"
            ? serverId.webuiSubject.managedContextSha256
            : undefined,
        },
      };
      writeFileSync(receiptPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      return importQualificationReceipt(receiptPath, { strict: true });
    } finally {
      db.close();
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function runQualificationCommand(args: string[]): Promise<void> {
  const [sub, value] = args;
  if (sub === "status") {
    const status = await runQualifyStatus(args.slice(1), process.env);
    if (args.includes("--json")) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`active build:              ${status.buildId}${status.activeGenerationSource ? ` (${status.activeGenerationSource})` : ""}`);
    console.log(`server readiness:          ${status.serverReadiness}`);
    console.log(`operational qualification: ${status.qualified ? "QUALIFIED" : "INCOMPLETE"}`);
    console.log("");
    for (const item of status.items) {
      const label = !item.required && item.state === "unavailable"
        ? "NOT REQUIRED"
        : item.state.toUpperCase();
      const avail = item.required && item.state !== "qualified" && !item.availableToExecute
        ? " (runtime target unavailable)"
        : "";
      console.log(`${item.kind.padEnd(28)} ${label}${avail}`);
    }
    if (status.reviewedTaskModes) {
      console.log("");
      console.log(`  reviewed_task (direct_reviewer)  ${status.reviewedTaskModes.directReviewer.state.toUpperCase()}`);
      console.log(`  reviewed_task (webui_supervised) ${status.reviewedTaskModes.webuiSupervised.state.toUpperCase()}`);
    }
    return;
  }
  if (sub === "inspect" && value) {
    const inspected = runQualifyInspect(value, process.env);
    if (args.includes("--json")) {
      console.log(JSON.stringify(inspected, null, 2));
    } else {
      console.log(`qualification attempt: ${inspected.queryId}`);
      console.log(`found:                 ${inspected.found}`);
      console.log(`derived phase:         ${inspected.derivedPhase}`);
      if (inspected.workSession) {
        console.log(`workSession:           ${inspected.workSession.id} (status=${inspected.workSession.status}, agent=${inspected.workSession.agentName ?? "none"})`);
      }
      if (inspected.route) {
        console.log(`route:                 ${inspected.route.id} (transport=${inspected.route.deliveryTransport}, mode=${inspected.route.mode}, settlementMode=${inspected.route.settlementMode}, principal=${inspected.route.expectedReturnPathPrincipalId ?? "none"}, connector=${inspected.route.expectedConnectorIdentity ?? "none"})`);
      }
      console.log(`submissions:           ${inspected.submissions.length}`);
      console.log(`browser turns:         ${inspected.browserTurns.map((t) => `${t.id}:${t.state}${t.errorCode ? `(${t.errorCode})` : ""}`).join(", ") || "none"}`);
      console.log(`settlement commits:    ${inspected.settlementCommits.length}`);
      console.log(`pending approvals:     ${inspected.pendingApprovals.length}`);
      console.log(`recommended action:    ${inspected.recommendedAction}`);
    }
    if (!inspected.found) process.exitCode = 1;
    return;
  }
  if (sub === "resume" && value) {
    const resumed = await runQualifyResume(value, args.slice(2), process.env);
    console.log(JSON.stringify(resumed, null, 2));
    if (resumed.derivedPhase === "failed" || resumed.derivedPhase === "blocked") {
      process.exitCode = 1;
    }
    return;
  }
  if (sub === "cancel" && value) {
    console.log(JSON.stringify(await runQualifyCancel(value), null, 2));
    return;
  }
  if (sub === "import" && value) {
    console.log(JSON.stringify(importQualificationReceipt(value, { strict: !args.includes("--allow-legacy") }), null, 2));
    return;
  }
  if (sub === "list") {
    console.log(JSON.stringify(listQualificationReceipts(value), null, 2));
    return;
  }
  if (sub === "reviewed-task") {
    console.log(JSON.stringify(await runQualifyReviewedTask(args.slice(1)), null, 2));
    return;
  }
  if (sub === "human-controls") {
    console.log(JSON.stringify(await runQualifyHumanControls(args.slice(1)), null, 2));
    return;
  }
  if (sub === "cancellation") {
    console.log(JSON.stringify(await runQualifyCancellation(args.slice(1)), null, 2));
    return;
  }
  if (sub === "handoff") {
    console.log(JSON.stringify(await runQualifyHandoff(args.slice(1)), null, 2));
    return;
  }
  if (sub === "agent-message") {
    console.log(JSON.stringify(await runQualifyAgentMessage(args.slice(1)), null, 2));
    return;
  }
  if (sub === "native-surface") {
    console.log(JSON.stringify(await runQualifyNativeSurface(args.slice(1)), null, 2));
    return;
  }
  if (sub === "persistent-review-loop") {
    console.log(JSON.stringify(await runQualifyPersistentReviewLoop(args.slice(1)), null, 2));
    return;
  }
  usage();
}
