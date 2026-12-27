/**
 * Canonical server-side operational qualification projection & runtime config
 * fingerprint authority (K-154-010, K-154-011).
 *
 * Computes the authoritative live operational qualification verdict directly
 * from the running server's build identity, schema contract, deployment
 * profile, required qualification contract, browser health, and receipts.
 */
import { createHash } from "node:crypto";
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import { inspectDatabaseSchemaContract, LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { canonicalJson } from "../evidence-envelope.js";
import { readMcpServerVersion } from "../mcp/tool-logging.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import { projectRedactedBrowserHealth } from "../review-browser/browser-health-projector.js";
import { readBuildIdentity } from "../runtime-identity.js";
import type { WebUiConversationMode } from "../webui-projects/types.js";
import {
  evaluateOperationalQualification,
  type OperationalProviderReadiness,
  type OperationalQualificationStatus,
} from "./operational-status.js";
import { resolveQualificationContext } from "./qualification-context.js";
import {
  deriveApprovalSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  normalizeWebUiSubjectMaterial,
  type ReviewedTaskExecutionMode,
  type WebUiSubjectMaterial,
} from "./runtime-qualification.js";
import { resolveWebUiSubjectMaterialForContext } from "./subject-resolver.js";

export interface LiveQualificationQueryOptions {
  deploymentProfile?: string;
  workspaceId?: string;
  provider?: string;
  conversationMode?: WebUiConversationMode;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  returnPathPrincipalId?: string;
  connectorIdentity?: string;
  reviewedTaskMode?: ReviewedTaskExecutionMode;
  targetAgentName?: string;
  handoffFrom?: string;
  handoffTo?: string;
}

export interface LiveOperationalQualificationProjection extends OperationalQualificationStatus {
  serverVersion: string;
  contentSha256?: string;
  workspaceAppBuildId?: string;
  schemaVersion: number;
  schemaContractOk: boolean;
  schemaContractDetail?: string;
  launchGenerationId?: string;
  runtimeConfigFingerprint: string;
  webuiSubject: Record<string, unknown>;
  webuiSubjectFingerprint: string;
  approvalSubjectFingerprint: string;
  browserHealth?: Record<string, unknown>;
  assessmentMode: "live_authenticated";
  identitySource: "authenticated_mcp";
}

export function computeRuntimeConfigFingerprint(input: {
  buildId: string;
  contentSha256?: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
  schemaVersion: number;
  deploymentProfile?: string;
  webuiProvider?: string;
  webuiSettlementMode?: string;
  defaultConversationMode?: string;
  configuredProfileId?: string;
  requiredKinds: readonly string[];
  browserAuthRevision?: string;
  providerConfigFingerprint?: string;
}): string {
  // Architectural correction: native MCP/ACP deployments bind deployment-level
  // runtimeConfigFingerprint to the immutable artifact, schema, tool surface,
  // deployment profile, and required qualification kinds. Ordinary model/provider
  // config edits and absent/changed legacy WebUI browser auth MUST NOT invalidate
  // deployment-level production acceptance.
  const isLegacyWebUiProfile = input.deploymentProfile === "webui_supervised";
  const material = {
    buildId: input.buildId,
    contentSha256: input.contentSha256 ?? null,
    toolSurfaceVersion: input.toolSurfaceVersion,
    workspaceAppBuildId: input.workspaceAppBuildId ?? null,
    schemaVersion: input.schemaVersion,
    deploymentProfile: input.deploymentProfile ?? null,
    requiredKinds: [...input.requiredKinds].sort(),
    ...(isLegacyWebUiProfile
      ? {
          webuiProvider: input.webuiProvider ?? null,
          webuiSettlementMode: input.webuiSettlementMode ?? null,
          defaultConversationMode: input.defaultConversationMode ?? null,
          configuredProfileId: input.configuredProfileId ?? null,
          browserAuthRevision: input.browserAuthRevision ?? null,
        }
      : {}),
  };
  return createHash("sha256").update(canonicalJson(material)).digest("hex");
}

export function projectLiveOperationalQualification(input: {
  db: DatabaseHandle;
  serverConfig?: ServerConfig;
  buildMetaPath?: string;
  buildIdOverride?: string;
  contentSha256Override?: string;
  workspaceAppBuildIdOverride?: string;
  toolSurfaceVersionOverride?: string;
  providerConfigFingerprint?: string;
  effectiveProviderConfigFingerprint?: string;
  query?: LiveQualificationQueryOptions;
}): LiveOperationalQualificationProjection {
  const buildMeta = input.buildMetaPath ? readBuildIdentity(input.buildMetaPath) : {};
  const buildId = input.buildIdOverride ?? buildMeta.buildId ?? process.env.KONTROL_BUILD_ID ?? "unknown";
  const contentSha256 = input.contentSha256Override ?? buildMeta.contentSha256;
  const workspaceAppBuildId = input.workspaceAppBuildIdOverride ?? buildMeta.workspaceAppBuildId;
  const toolSurfaceVersion = input.toolSurfaceVersionOverride ?? readMcpToolSurface().version;
  const serverVersion = readMcpServerVersion();

  const contract = inspectDatabaseSchemaContract(input.db.sqlite, { deployedBuildId: buildId });
  const schemaVersion = contract.appliedVersion ?? LATEST_SCHEMA_VERSION;
  const schemaContractOk = contract.ok;
  const schemaContractDetail = !contract.ok
    ? `applied=${contract.appliedVersion} expected=${contract.expectedVersion} missing=${contract.missing.length}`
    : undefined;

  const q = input.query ?? {};
  const qualCtx = resolveQualificationContext({
    serverConfig: input.serverConfig,
    deploymentProfile: q.deploymentProfile,
    webuiProvider: q.provider,
    defaultConversationMode: q.conversationMode,
    webuiSettlementMode: q.settlementMode,
    webuiReturnPathPrincipalId: q.returnPathPrincipalId,
    webuiConnectorIdentity: q.connectorIdentity,
    reviewedTaskMode: q.reviewedTaskMode,
    workspaceSessionId: q.workspaceId,
    targetAgentName: q.targetAgentName,
    handoffFrom: q.handoffFrom,
    handoffTo: q.handoffTo,
  });

  const status = evaluateOperationalQualification({
    db: input.db,
    buildIdentity: { buildId, workspaceAppBuildId },
    toolSurfaceVersion,
    ...qualCtx,
  });

  const webuiSubject: WebUiSubjectMaterial = resolveWebUiSubjectMaterialForContext({
    db: input.db,
    buildId,
    toolSurfaceVersion,
    context: qualCtx,
    candidateConversationMode: q.conversationMode,
    stateDir: qualCtx.stateDir ?? input.serverConfig?.stateDir,
  });
  const normalizedSubject = normalizeWebUiSubjectMaterial(webuiSubject);
  const browserHealth = projectRedactedBrowserHealth(input.db, {
    provider: qualCtx.webuiProvider,
    configuredProfileId: qualCtx.configuredProfileId,
  });

  const requiredKinds = status.items.filter((item) => item.required).map((item) => item.kind);
  const runtimeConfigFingerprint = computeRuntimeConfigFingerprint({
    buildId,
    contentSha256,
    toolSurfaceVersion,
    workspaceAppBuildId,
    schemaVersion,
    deploymentProfile: qualCtx.deploymentProfile,
    webuiProvider: qualCtx.webuiProvider,
    webuiSettlementMode: qualCtx.webuiSettlementMode,
    defaultConversationMode: qualCtx.defaultConversationMode,
    configuredProfileId: qualCtx.configuredProfileId,
    requiredKinds,
    browserAuthRevision: webuiSubject.browserAuthRevision,
    providerConfigFingerprint: input.providerConfigFingerprint,
  });

  const expectedProviderFp = input.providerConfigFingerprint?.trim() || undefined;
  const effectiveProviderFp = input.effectiveProviderConfigFingerprint?.trim() || undefined;
  const providerReadiness: OperationalProviderReadiness = !expectedProviderFp || !effectiveProviderFp
    ? {
        providerConfigState: "unknown",
        ...(expectedProviderFp ? { expectedProviderConfigFingerprint: expectedProviderFp } : {}),
        ...(effectiveProviderFp ? { effectiveProviderConfigFingerprint: effectiveProviderFp } : {}),
        providerConfigDrift: false,
      }
    : expectedProviderFp === effectiveProviderFp
      ? {
          providerConfigState: "matched",
          expectedProviderConfigFingerprint: expectedProviderFp,
          effectiveProviderConfigFingerprint: effectiveProviderFp,
          providerConfigDrift: false,
        }
      : {
          providerConfigState: "drifted",
          expectedProviderConfigFingerprint: expectedProviderFp,
          effectiveProviderConfigFingerprint: effectiveProviderFp,
          providerConfigDrift: true,
        };

  return {
    ...status,
    providerReadiness,
    serverVersion,
    ...(contentSha256 ? { contentSha256 } : {}),
    ...(workspaceAppBuildId ? { workspaceAppBuildId } : {}),
    schemaVersion,
    schemaContractOk,
    ...(schemaContractDetail ? { schemaContractDetail } : {}),
    ...(input.serverConfig?.launchGenerationId ? { launchGenerationId: input.serverConfig.launchGenerationId } : {}),
    runtimeConfigFingerprint,
    webuiSubject: normalizedSubject as Record<string, unknown>,
    webuiSubjectFingerprint: deriveWebUiSubjectFingerprint(webuiSubject),
    approvalSubjectFingerprint: deriveApprovalSubjectFingerprint({
      buildId,
      toolSurfaceVersion,
      workspaceAppBuildId,
      browserAuthRevision: webuiSubject.browserAuthRevision,
    }),
    browserHealth: browserHealth as unknown as Record<string, unknown>,
    assessmentMode: "live_authenticated",
    identitySource: "authenticated_mcp",
  };
}
