/**
 * Receipt import, strict evidence validation, subject-fingerprint recomputation,
 * and receipt listing for Kontrol qualification.
 */
import { readFileSync } from "node:fs";
import { openDatabase } from "../../db/client.js";
import {
  QUALIFICATION_KINDS,
  RuntimeQualificationReceiptStore,
  resolveRuntimeQualificationAuthority,
  validateQualificationReceiptEvidence,
  type QualificationKind,
} from "../../qualification/runtime-receipts.js";
import {
  deriveAgentSubjectFingerprint,
  deriveApprovalSubjectFingerprint,
  deriveHandoffSubjectFingerprint,
  deriveNativeSurfaceSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
} from "../../qualification/runtime-qualification.js";
import {
  HOST_ACTION_SCHEMA_VERSION,
  NATIVE_SURFACE_PROTOCOL_VERSION,
  SURFACE_ACTION_SCHEMA_VERSION,
} from "../../native-surface/index.js";
import { join } from "node:path";
import { resolveActiveGeneration } from "../../deployment/active-generation.js";
import { mcpServerVersionFromBuildMeta } from "../../mcp/tool-logging.js";
import { readBuildIdentity } from "../../runtime-identity.js";
import { loadQualificationConfig } from "./context.js";

export function recomputeSubjectFingerprintIfBound(
  raw: Record<string, unknown>,
  kind: QualificationKind,
  toolSurfaceVersion: string,
): string | undefined {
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
    const conversationMode = typeof evidence.conversationMode === "string"
      ? evidence.conversationMode as "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation"
      : undefined;
    const settlementMode = evidence.settlementMode === "delivery_scoped_client"
      ? "delivery_scoped_client" as const
      : evidence.settlementMode === "reviewer_only"
        ? "reviewer_only" as const
        : undefined;
    return deriveWebUiSubjectFingerprint({
      buildId,
      toolSurfaceVersion,
      provider: typeof raw.provider === "string"
        ? raw.provider
        : typeof evidence.provider === "string"
          ? evidence.provider
          : "chatgpt",
      ...(conversationMode ? { conversationMode } : {}),
      ...(settlementMode ? { settlementMode } : {}),
      ...(typeof evidence.authenticatedSettlementPrincipalId === "string"
        ? { returnPathPrincipalId: evidence.authenticatedSettlementPrincipalId }
        : {}),
      ...(typeof evidence.authenticatedConnectorIdentity === "string"
        ? { connectorIdentity: evidence.authenticatedConnectorIdentity }
        : {}),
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

/**
 * Import an evidence file produced by a real UAT run. Validates per-kind
 * schema, refuses credential-shaped content, refuses automated/non-human
 * authority for human-control receipts, and independently recomputes subject
 * fingerprints when material fields are present.
 */
export function importQualificationReceipt(
  filePath: string,
  options?: { strict?: boolean },
): Record<string, unknown> {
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
  const active = resolveActiveGeneration({ stateDir: config.stateDir });
  const buildMeta = active ? readBuildIdentity(join(active.artifactPath, "build-meta.json")) : undefined;
  const artifactSurface = mcpServerVersionFromBuildMeta(buildMeta ?? {});
  const toolSurfaceVersion = String(
    raw.toolSurfaceVersion
    ?? process.env.KONTROL_TOOL_SURFACE_VERSION
    ?? artifactSurface
    ?? "",
  );
  if (!toolSurfaceVersion) {
    throw new Error("Receipt import requires an explicit toolSurfaceVersion or an artifact build-meta.json with a content-derived identity.");
  }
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
    // K-WAKE-R11-002: Strict CLI receipt import MUST use the exact same shared
    // runtime qualification authority resolver as production `createServer()`.
    const authority = resolveRuntimeQualificationAuthority({
      stateDir: config.stateDir,
      buildId: buildMeta?.buildId ?? active?.buildId,
      candidateContentSha256: buildMeta?.contentSha256,
      toolSurfaceVersion: artifactSurface || process.env.KONTROL_TOOL_SURFACE_VERSION || undefined,
      executionMode: "deployment_qualification",
    });
    const store = new RuntimeQualificationReceiptStore(db.db, authority);
    const isStrict = options?.strict ?? true;
    const receipt = store.record({
      kind,
      buildId: String(raw.buildId),
      serverVersion: String(raw.serverVersion ?? toolSurfaceVersion),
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
      evidenceSha256: receipt.evidenceSha256,
      createdAt: receipt.createdAt,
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
