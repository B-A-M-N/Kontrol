/**
 * Single Canonical Qualification Subject Resolver (K-148-001).
 *
 * Derives deterministic, versioned subject material AND fingerprints for every
 * qualification kind from one `EffectiveQualificationContext`.
 */
import { createHash } from "node:crypto";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { DatabaseHandle } from "../db/client.js";
import type { WebUiConversationMode } from "../webui-projects/types.js";
import type { EffectiveQualificationContext } from "./qualification-context.js";
import {
  deriveAgentSubjectFingerprint,
  deriveApprovalSubjectFingerprint,
  deriveHandoffSubjectFingerprint,
  deriveNativePersistentReviewSubjectFingerprint,
  deriveNativeSurfaceSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  normalizeWebUiSubjectMaterial,
  readCurrentWebUiSubjectMaterial,
  resolveExternalReviewerQualificationSubject,
} from "./runtime-qualification.js";
import type { QualificationKind, QualificationReceipt } from "./runtime-receipts.js";

export interface ResolvedQualificationSubject {
  expectedSubjectFingerprint: string;
  subjectMaterial: Record<string, string>;
}

export interface AliveWorkerSummary {
  id: string;
  name: string;
  capabilities?: string[];
}

export class AmbiguousQualificationTargetError extends Error {
  readonly code = "ambiguous_external_reviewer_target";
  readonly candidateEnrollmentIds: readonly string[];
  constructor(candidateEnrollmentIds: readonly string[], message: string) {
    super(message);
    this.name = "AmbiguousQualificationTargetError";
    this.candidateEnrollmentIds = candidateEnrollmentIds;
  }
}

export class UnconfiguredQualificationTargetError extends Error {
  readonly code = "unconfigured_external_reviewer_target";
  constructor(message: string) {
    super(message);
    this.name = "UnconfiguredQualificationTargetError";
  }
}

export type ExternalQualificationTargetResolution =
  | {
      status: "resolved";
      enrollmentId: string;
      source: "configured_target" | "unambiguous_workspace_route";
      protocol?: string;
      subscriptionId?: string;
    }
  | {
      status: "ambiguous";
      candidateEnrollmentIds: string[];
      reason: string;
    }
  | {
      status: "unconfigured";
      reason: string;
    };

/**
 * K-WAKE-R8-011: Resolve the external reviewer qualification target using
 * strict target precedence:
 *   1. Exact server-configured qualification installation (explicit arg or context)
 *   2. Unambiguous active isolated_invocation route for target workspace
 * Never silently selects the latest row when multiple enrollments exist, and
 * never lets historical receipts override or choose the current target.
 */
export function resolveExternalQualificationTarget(input: {
  db: DatabaseHandle;
  context: EffectiveQualificationContext;
  enrollmentId?: string;
  protocol?: string;
  subscriptionId?: string;
  candidateWorkspaceSessionId?: string;
}): ExternalQualificationTargetResolution {
  const configuredEnrollmentId = input.enrollmentId?.trim()
    || (input.context.reviewerTarget?.kind === "external_invocation"
      ? input.context.reviewerTarget.enrollmentId.trim()
      : undefined)
    || input.context.enrollmentId?.trim();
  const effectiveProtocol = input.protocol?.trim()
    || (input.context.reviewerTarget?.kind === "external_invocation"
      ? input.context.reviewerTarget.protocol?.trim()
      : undefined);
  const effectiveSubscriptionId = input.subscriptionId?.trim()
    || (input.context.reviewerTarget?.kind === "external_invocation"
      ? input.context.reviewerTarget.subscriptionId?.trim()
      : undefined);

  if (configuredEnrollmentId) {
    return {
      status: "resolved",
      enrollmentId: configuredEnrollmentId,
      source: "configured_target",
      ...(effectiveProtocol ? { protocol: effectiveProtocol } : {}),
      ...(effectiveSubscriptionId ? { subscriptionId: effectiveSubscriptionId } : {}),
    };
  }

  let targetWs = input.context.workspaceSessionId;
  if (!targetWs && input.candidateWorkspaceSessionId) {
    try {
      const exists = input.db.sqlite
        .prepare("select id from workspace_sessions where id = ? limit 1")
        .get(input.candidateWorkspaceSessionId);
      if (exists) targetWs = input.candidateWorkspaceSessionId;
    } catch {
      // minimal fixture without workspace_sessions
    }
  }

  if (targetWs) {
    try {
      const rows = input.db.sqlite.prepare(`
        select distinct rr.enrollment_id as enrollmentId
          from review_routes rr
          inner join work_sessions ws on ws.id = rr.work_session_id
         where ws.workspace_session_id = ?
           and rr.status = 'active'
           and rr.context_policy = 'isolated_invocation'
           and rr.enrollment_id is not null
         order by rr.enrollment_id asc
      `).all(targetWs) as Array<{ enrollmentId?: string | null }>;
      const distinctIds = rows
        .map((r) => (typeof r.enrollmentId === "string" ? r.enrollmentId.trim() : ""))
        .filter(Boolean);
      if (distinctIds.length === 1) {
        return {
          status: "resolved",
          enrollmentId: distinctIds[0]!,
          source: "unambiguous_workspace_route",
          ...(effectiveProtocol ? { protocol: effectiveProtocol } : {}),
          ...(effectiveSubscriptionId ? { subscriptionId: effectiveSubscriptionId } : {}),
        };
      }
      if (distinctIds.length > 1) {
        return {
          status: "ambiguous",
          candidateEnrollmentIds: distinctIds,
          reason: `Multiple active external reviewer installations (${distinctIds.join(", ")}) exist for workspace "${targetWs}"; specify an exact qualification enrollmentId.`,
        };
      }
    } catch {
      // minimal fixture without review_routes/work_sessions
    }
  }

  return {
    status: "unconfigured",
    reason: "No configured external reviewer qualification target or unambiguous workspace installation found.",
  };
}

export function resolveWebUiSubjectMaterialForContext(input: {
  db: DatabaseHandle;
  buildId: string;
  toolSurfaceVersion: string;
  context: EffectiveQualificationContext;
  candidateWorkspaceSessionId?: string;
  candidateProvider?: string;
  candidateConversationMode?: WebUiConversationMode | "isolated_invocation";
  enrollmentId?: string;
  stateDir?: string;
  protocol?: string;
  subscriptionId?: string;
  invocationMode?: string;
  transportVersion?: string;
  enrollmentGeneration?: number;
  reviewerCatalogFingerprint?: string;
}) {
  let targetWs = input.context.workspaceSessionId;
  if (!targetWs && input.candidateWorkspaceSessionId) {
    try {
      const exists = input.db.sqlite
        .prepare("select id from workspace_sessions where id = ? limit 1")
        .get(input.candidateWorkspaceSessionId);
      if (exists) targetWs = input.candidateWorkspaceSessionId;
    } catch {
      // minimal fixture without workspace_sessions
    }
  }
  const effectiveProvider = input.context.webuiProvider
    || input.candidateProvider?.trim().toLowerCase()
    || "chatgpt";

  // K-WAKE-R6-012, R7-007, R7-009 & R8-011: Resolve external reviewer target
  // using strict target precedence and fail closed on ambiguity.
  const externalTarget = resolveExternalQualificationTarget({
    db: input.db,
    context: input.context,
    enrollmentId: input.enrollmentId,
    protocol: input.protocol,
    subscriptionId: input.subscriptionId,
    candidateWorkspaceSessionId: targetWs,
  });
  if (externalTarget.status === "ambiguous") {
    throw new AmbiguousQualificationTargetError(externalTarget.candidateEnrollmentIds, externalTarget.reason);
  }
  if (externalTarget.status === "resolved") {
    const strict = resolveExternalReviewerQualificationSubject(input.db.sqlite, {
      buildId: input.buildId,
      toolSurfaceVersion: input.toolSurfaceVersion,
      enrollmentId: externalTarget.enrollmentId,
      stateDir: input.stateDir ?? input.context.stateDir,
      protocol: externalTarget.protocol,
      subscriptionId: externalTarget.subscriptionId,
    });
    if (!strict.ok) {
      throw new Error(`${strict.code}: missing ${strict.missingFields.join(", ")}`);
    }
    return strict.subject;
  }
  return readCurrentWebUiSubjectMaterial(input.db.sqlite, {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    provider: effectiveProvider,
    ...(input.candidateConversationMode ? { conversationMode: input.candidateConversationMode } : {}),
    ...(input.context.webuiSettlementMode ? { settlementMode: input.context.webuiSettlementMode } : {}),
    ...(input.context.webuiReturnPathPrincipalId
      ? { returnPathPrincipalId: input.context.webuiReturnPathPrincipalId }
      : {}),
    ...(input.context.webuiConnectorIdentity
      ? { connectorIdentity: input.context.webuiConnectorIdentity }
      : {}),
    configuredProfileId: input.context.configuredProfileId,
    workspaceSessionId: targetWs,
    ...(input.enrollmentId ? { enrollmentId: input.enrollmentId } : {}),
    ...(input.invocationMode ? { invocationMode: input.invocationMode } : {}),
    ...(input.transportVersion ? { transportVersion: input.transportVersion } : {}),
    ...(input.enrollmentGeneration !== undefined ? { enrollmentGeneration: input.enrollmentGeneration } : {}),
    ...(input.reviewerCatalogFingerprint ? { reviewerCatalogFingerprint: input.reviewerCatalogFingerprint } : {}),
  });
}

function compactRecord(input: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(input).sort()) {
    const val = input[key];
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

export function resolveQualificationSubject(input: {
  db: DatabaseHandle;
  registry: AgentRegistryManager;
  aliveWorkers: readonly AliveWorkerSummary[];
  buildId: string;
  workspaceAppBuildId?: string;
  toolSurfaceVersion: string;
  context: EffectiveQualificationContext;
  kind: QualificationKind;
  latestReceipt?: QualificationReceipt;
  subjectOverride?: string;
  /** Explicit execution mode for reviewed_task_real_agent subject derivation. */
  executionMode?: "direct_reviewer" | "webui_supervised";
}): ResolvedQualificationSubject {
  const { db, registry, aliveWorkers, buildId, workspaceAppBuildId, toolSurfaceVersion, context, kind, latestReceipt } = input;

  const defaultWebuiSubject = resolveWebUiSubjectMaterialForContext({
    db,
    buildId,
    toolSurfaceVersion,
    context,
  });

  if (input.subjectOverride) {
    return {
      expectedSubjectFingerprint: input.subjectOverride,
      subjectMaterial: { override: input.subjectOverride },
    };
  }

  if (kind === "persistent_review_loop") {
    const isLegacyWebUiPersistent =
      context.deploymentProfile === "webui_supervised"
      || context.defaultConversationMode === "persistent_project_thread"
      || context.defaultConversationMode === "persistent_session_thread";
    if (!isLegacyWebUiPersistent) {
      const material = {
        buildId,
        toolSurfaceVersion,
        transport: "native_mcp_acp",
      };
      return {
        expectedSubjectFingerprint: deriveNativePersistentReviewSubjectFingerprint(material),
        subjectMaterial: material,
      };
    }
  }

  if (kind === "webui_round_trip" || kind === "persistent_review_loop") {
    let receiptMode: WebUiConversationMode | undefined;
    if (latestReceipt) {
      try {
        const ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
        if (typeof ev.conversationMode === "string") {
          receiptMode = ev.conversationMode as WebUiConversationMode;
        }
      } catch {
        // ignore malformed evidence
      }
    }
    const rawMaterial = resolveWebUiSubjectMaterialForContext({
      db,
      buildId,
      toolSurfaceVersion,
      context,
      candidateWorkspaceSessionId: latestReceipt?.workspaceSessionId,
      candidateProvider: context.webuiProvider || latestReceipt?.provider,
      candidateConversationMode: context.defaultConversationMode ?? receiptMode,
    });
    return {
      expectedSubjectFingerprint: deriveWebUiSubjectFingerprint(rawMaterial),
      subjectMaterial: normalizeWebUiSubjectMaterial(rawMaterial),
    };
  }

  if (kind === "workspace_app_human_control") {
    const material = compactRecord({
      buildId,
      toolSurfaceVersion,
      workspaceAppBuildId,
      browserAuthRevision: defaultWebuiSubject.browserAuthRevision,
    });
    return {
      expectedSubjectFingerprint: deriveApprovalSubjectFingerprint({
        buildId,
        toolSurfaceVersion,
        workspaceAppBuildId,
        browserAuthRevision: defaultWebuiSubject.browserAuthRevision,
      }),
      subjectMaterial: material,
    };
  }

  if (kind === "external_reviewer_round_trip") {
    // K-WAKE-R8-011 & R10-013: Historical receipts MUST NOT override or select
    // the installation, and an unconfigured external target MUST NEVER fall back
    // to a browser/WebUI qualification subject!
    const target = resolveExternalQualificationTarget({
      db,
      context,
      candidateWorkspaceSessionId: context.workspaceSessionId,
    });
    if (target.status === "ambiguous") {
      throw new AmbiguousQualificationTargetError(target.candidateEnrollmentIds, target.reason);
    }
    if (target.status === "unconfigured") {
      throw new UnconfiguredQualificationTargetError(target.reason);
    }
    const strict = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId,
      toolSurfaceVersion,
      enrollmentId: target.enrollmentId,
      stateDir: context.stateDir,
      protocol: target.protocol,
      subscriptionId: target.subscriptionId,
    });
    if (!strict.ok) {
      throw new Error(`${strict.code}: missing ${strict.missingFields.join(", ")}`);
    }
    return {
      expectedSubjectFingerprint: strict.fingerprint,
      subjectMaterial: normalizeWebUiSubjectMaterial(strict.subject),
    };
  }

  if (kind === "native_surface_round_trip") {
    return {
      expectedSubjectFingerprint: deriveNativeSurfaceSubjectFingerprint({ buildId, toolSurfaceVersion }),
      subjectMaterial: compactRecord({ buildId, toolSurfaceVersion }),
    };
  }

  if (kind === "multi_participant_federation") {
    return {
      expectedSubjectFingerprint: createHash("sha256")
        .update(JSON.stringify({ kind, buildId, protocolVersion: 1 }))
        .digest("hex"),
      subjectMaterial: { kind, buildId, protocolVersion: "1" },
    };
  }

  const resolveAliveByNameOrId = (ref: string | undefined) =>
    ref ? aliveWorkers.find((a) => a.id === ref || a.name === ref) : undefined;

  if (kind === "worker_handoff") {
    let srcRef = context.handoffFrom;
    let dstRef = context.handoffTo;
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
      const handoffInput = {
        buildId,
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
      };
      return {
        expectedSubjectFingerprint: deriveHandoffSubjectFingerprint(handoffInput),
        subjectMaterial: compactRecord(handoffInput),
      };
    }
  }

  const targetWorker = (() => {
    if (context.targetAgentName) {
      return aliveWorkers.find((a) => a.name === context.targetAgentName || a.id === context.targetAgentName);
    }
    if (latestReceipt?.agentId) {
      return aliveWorkers.find((a) => a.id === latestReceipt.agentId);
    }
    if (kind === "agent_message_round_trip") {
      return aliveWorkers.find((a) => Array.isArray(a.capabilities) && a.capabilities.includes("native-reply-resume"));
    }
    return undefined;
  })();
  const targetMeta = targetWorker ? registry.getAgentAdapterMetadata(targetWorker.id) : undefined;
  const contextRequiresWebUi = context.reviewedTaskMode === "webui_supervised"
    || context.deploymentProfile === "webui_supervised";
  const reviewedMode = input.executionMode ?? (contextRequiresWebUi ? "webui_supervised" : "direct_reviewer");
  const requireWebUiReviewedMode = kind === "reviewed_task_real_agent" && reviewedMode === "webui_supervised";

  const agentInput = {
    buildId,
    agentId: targetWorker?.id ?? latestReceipt?.agentId,
    agentGeneration: targetMeta?.adapterGeneration,
    runtimeGeneration: targetMeta?.runtimeGeneration,
    provider: targetMeta?.provider,
    model: targetMeta?.model,
    providerConfigSha256: targetMeta?.providerConfigSha256,
    ...(kind === "reviewed_task_real_agent"
      ? {
          executionMode: reviewedMode,
          ...(requireWebUiReviewedMode
            ? {
                reviewerProvider: context.webuiProvider,
                deliveryTransport: "native_cdp",
                settlementMode: context.webuiSettlementMode,
                authenticatedReturnPathPrincipal: context.webuiReturnPathPrincipalId,
                connectorIdentity: context.webuiConnectorIdentity,
              }
            : {}),
        }
      : {}),
  };

  return {
    expectedSubjectFingerprint: deriveAgentSubjectFingerprint(kind, agentInput),
    subjectMaterial: compactRecord(agentInput as Record<string, string | undefined>),
  };
}
