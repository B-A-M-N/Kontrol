import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/client.js";
import { createAgentRegistryManager } from "../src/acp-registry.js";
import { readMcpToolSurface } from "../src/mcp/tool-names.js";
import {
  QUALIFICATION_KINDS,
  RuntimeQualificationReceiptStore,
  type QualificationKind,
} from "../src/qualification/runtime-receipts.js";
import {
  deriveAgentSubjectFingerprint,
  deriveApprovalSubjectFingerprint,
  deriveHandoffSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  readCurrentWebUiSubjectMaterial,
} from "../src/qualification/runtime-qualification.js";

const DEFAULT_REQUIRED_KINDS: QualificationKind[] = [
  "webui_round_trip",
  "workspace_app_human_control",
  "reviewed_task_real_agent",
  "worker_cancellation",
  "worker_handoff",
];

const buildId = process.env.KONTROL_EXPECTED_BUILD_ID;
const reportPath = process.env.KONTROL_OPERATIONAL_RECEIPT_REPORT;

if (!buildId) {
  console.error("operational-receipt-gate: KONTROL_EXPECTED_BUILD_ID is required");
  process.exit(2);
}

const config = loadConfig();
const toolSurfaceVersion = (process.env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION || "").trim()
  || readMcpToolSurface().version;
const workspaceAppBuildId = process.env.KONTROL_EXPECTED_WORKSPACE_APP_BUILD_ID || undefined;
const configuredTargetAgentName = process.env.KONTROL_QUALIFY_AGENT || undefined;
const configuredWorkspaceSessionId = process.env.KONTROL_QUALIFY_WORKSPACE_SESSION_ID || undefined;
const configuredHandoffFrom = process.env.KONTROL_QUALIFY_HANDOFF_FROM || undefined;
const configuredHandoffTo = process.env.KONTROL_QUALIFY_HANDOFF_TO || undefined;

const db = openDatabase(config.stateDir);
let results: Array<{
  kind: string;
  status: "PASS" | "STALE" | "MISSING";
  receiptId?: string;
  expectedSubjectFingerprint?: string;
  reason?: string;
}> = [];

try {
  const store = new RuntimeQualificationReceiptStore(db.db);
  const registry = createAgentRegistryManager(db);
  const aliveWorkers = registry.listAlive().filter((a) => a.role === "agent");
  const advertisesReplyResume = aliveWorkers.some((a) =>
    Array.isArray(a.capabilities) && a.capabilities.includes("native-reply-resume"),
  );
  const webuiSupervisedProfile = process.env.KONTROL_DEPLOYMENT_PROFILE === "webui_supervised";
  const required = (process.env.KONTROL_REQUIRED_QUALIFICATION_KINDS
    ? process.env.KONTROL_REQUIRED_QUALIFICATION_KINDS.split(",").map((k) => k.trim()).filter(Boolean)
    : [
        ...DEFAULT_REQUIRED_KINDS,
        ...((advertisesReplyResume || webuiSupervisedProfile || process.env.KONTROL_REQUIRE_AGENT_MESSAGE_RECEIPT === "1")
          ? ["agent_message_round_trip" as const]
          : []),
      ]) as QualificationKind[];

  for (const kind of required) {
    if (!QUALIFICATION_KINDS.includes(kind)) {
      console.error(`operational-receipt-gate: unknown required kind ${kind}`);
      process.exit(2);
    }
  }

  function resolveWebUiSubject(candidateWorkspaceSessionId?: string) {
    let targetWs = configuredWorkspaceSessionId;
    if (!targetWs && candidateWorkspaceSessionId) {
      try {
        const exists = db.sqlite.prepare("select id from workspace_sessions where id = ? limit 1").get(candidateWorkspaceSessionId);
        if (exists) targetWs = candidateWorkspaceSessionId;
      } catch {
        // Table may not exist in minimal test fixtures.
      }
    }
    return readCurrentWebUiSubjectMaterial(db.sqlite, {
      buildId: buildId!,
      toolSurfaceVersion,
      configuredProfileId: config.webuiBrowserProfileId,
      workspaceSessionId: targetWs,
    });
  }

  const defaultWebuiSubject = resolveWebUiSubject();

  // Never pick an arbitrary `aliveWorkers[0]`. Resolve each agent-scoped
  // receipt against its exact `agentId` (or explicit KONTROL_QUALIFY_AGENT).
  function resolveTargetWorker(kind: QualificationKind, candidateReceiptAgentId?: string) {
    if (configuredTargetAgentName) {
      return aliveWorkers.find((a) => a.name === configuredTargetAgentName || a.id === configuredTargetAgentName);
    }
    if (candidateReceiptAgentId) {
      return aliveWorkers.find((a) => a.id === candidateReceiptAgentId);
    }
    if (kind === "agent_message_round_trip") {
      return aliveWorkers.find((a) => Array.isArray(a.capabilities) && a.capabilities.includes("native-reply-resume"));
    }
    return undefined;
  }

  function resolveAliveByNameOrId(ref: string | undefined) {
    if (!ref) return undefined;
    return aliveWorkers.find((a) => a.id === ref || a.name === ref);
  }

  function expectedSubjectFor(kind: QualificationKind, latestReceipt?: ReturnType<RuntimeQualificationReceiptStore["list"]>[number]): string {
    const envOverride = process.env[`KONTROL_EXPECTED_SUBJECT_${kind.toUpperCase()}`];
    if (envOverride) return envOverride;
    if (kind === "webui_round_trip") {
      return deriveWebUiSubjectFingerprint(resolveWebUiSubject(latestReceipt?.workspaceSessionId));
    }
    if (kind === "workspace_app_human_control") {
      return deriveApprovalSubjectFingerprint({
        buildId: buildId!,
        toolSurfaceVersion,
        workspaceAppBuildId,
        browserAuthRevision: defaultWebuiSubject.browserAuthRevision,
      });
    }
    if (kind === "worker_handoff") {
      let srcRef = configuredHandoffFrom;
      let dstRef = configuredHandoffTo;
      if ((!srcRef || !dstRef) && latestReceipt) {
        try {
          const ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
          if (!srcRef && typeof ev.sourceAgentId === "string") srcRef = ev.sourceAgentId;
          if (!dstRef && typeof ev.destinationAgentId === "string") dstRef = ev.destinationAgentId;
        } catch {
          // ignore malformed evidence
        }
      }
      const srcWorker = resolveAliveByNameOrId(srcRef);
      const dstWorker = resolveAliveByNameOrId(dstRef);
      if (srcWorker && dstWorker) {
        const srcMeta = registry.getAgentAdapterMetadata(srcWorker.id);
        const dstMeta = registry.getAgentAdapterMetadata(dstWorker.id);
        return deriveHandoffSubjectFingerprint({
          buildId: buildId!,
          sourceAgentId: srcWorker.id,
          sourceAgentGeneration: srcMeta?.adapterGeneration,
          sourceRuntimeGeneration: srcMeta?.runtimeGeneration,
          sourceProvider: srcMeta?.provider,
          sourceModel: srcMeta?.model,
          sourceProviderConfigSha256: srcMeta?.providerConfigSha256,
          destinationAgentId: dstWorker.id,
          destinationAgentGeneration: dstMeta?.adapterGeneration,
          destinationRuntimeGeneration: dstMeta?.runtimeGeneration,
          destinationProvider: dstMeta?.provider,
          destinationModel: dstMeta?.model,
          destinationProviderConfigSha256: dstMeta?.providerConfigSha256,
          handoffContractVersion: "v1",
        });
      }
    }
    const targetWorker = resolveTargetWorker(kind, latestReceipt?.agentId);
    const targetMeta = targetWorker ? registry.getAgentAdapterMetadata(targetWorker.id) : undefined;
    return deriveAgentSubjectFingerprint(kind, {
      buildId: buildId!,
      agentId: targetWorker?.id ?? latestReceipt?.agentId,
      agentGeneration: targetMeta?.adapterGeneration,
      runtimeGeneration: targetMeta?.runtimeGeneration,
      provider: targetMeta?.provider,
      model: targetMeta?.model,
      providerConfigSha256: targetMeta?.providerConfigSha256,
    });
  }

  results = required.map((kind) => {
    const prior = store.list(kind, 1);
    const expectedSubjectFingerprint = expectedSubjectFor(kind, prior[0]);
    const current = store.current({
      kind,
      buildId,
      subjectFingerprint: expectedSubjectFingerprint,
      toolSurfaceVersion,
    });
    if (current) {
      return { kind, status: "PASS", receiptId: current.id, expectedSubjectFingerprint };
    }
    return {
      kind,
      status: prior.length > 0 ? "STALE" : "MISSING",
      expectedSubjectFingerprint,
      reason: prior.length > 0
        ? `no current non-expired passed receipt for build=${buildId} toolSurface=${toolSurfaceVersion} subject=${expectedSubjectFingerprint.slice(0, 12)}`
        : "no receipt of this kind",
    };
  });
  registry.close();
} finally {
  db.close();
}

const report = {
  buildId,
  toolSurfaceVersion,
  qualified: results.every((r) => r.status === "PASS"),
  results,
};
if (reportPath) {
  mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}
for (const result of results) {
  console.log(`[operational-receipts] ${result.status} ${result.kind}${result.reason ? ` (${result.reason})` : ""}`);
}
if (!report.qualified) {
  console.error("[operational-receipts] NOT QUALIFIED: current build/subject-bound operational receipts are required");
  process.exit(1);
}
console.log("[operational-receipts] QUALIFIED");
