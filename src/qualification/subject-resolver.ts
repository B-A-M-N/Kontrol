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

  // K-WAKE-R6-012, R7-007 & R7-009: Resolve external reviewer enrollment from
  // explicit input, authoritative qualification context target, OR active
  // server-owned isolated_invocation route for targetWs, and pass canonical stateDir!
  let effectiveEnrollmentId = input.enrollmentId?.trim()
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

  if (!effectiveEnrollmentId && targetWs) {
    try {
      const activeExtRoute = input.db.sqlite.prepare(`
        select rr.enrollment_id as enrollmentId
          from review_routes rr
          inner join work_sessions ws on ws.id = rr.work_session_id
         where ws.workspace_session_id = ?
           and rr.status = 'active'
           and rr.context_policy = 'isolated_invocation'
           and rr.enrollment_id is not null
         order by rr.updated_at desc
         limit 1
      `).get(targetWs) as { enrollmentId?: string | null } | undefined;
      if (activeExtRoute?.enrollmentId) {
        effectiveEnrollmentId = activeExtRoute.enrollmentId;
      }
    } catch {
      // minimal fixture without review_routes/work_sessions
    }
  }

  if (effectiveEnrollmentId) {
    const strict = resolveExternalReviewerQualificationSubject(input.db.sqlite, {
      buildId: input.buildId,
      toolSurfaceVersion: input.toolSurfaceVersion,
      enrollmentId: effectiveEnrollmentId,
      stateDir: input.stateDir ?? input.context.stateDir,
      protocol: effectiveProtocol,
      subscriptionId: effectiveSubscriptionId,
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
    let candidateEnrollmentId: string | undefined;
    let candidateSubscriptionId: string | undefined;
    if (latestReceipt) {
      try {
        const ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
        if (typeof ev.enrollmentId === "string" && ev.enrollmentId.trim()) {
          candidateEnrollmentId = ev.enrollmentId.trim();
        }
        if (typeof ev.subscriptionId === "string" && ev.subscriptionId.trim()) {
          candidateSubscriptionId = ev.subscriptionId.trim();
        }
      } catch {
        // ignore malformed evidence
      }
    }
    const subject = resolveWebUiSubjectMaterialForContext({
      db,
      buildId,
      toolSurfaceVersion,
      context,
      enrollmentId: candidateEnrollmentId,
      subscriptionId: candidateSubscriptionId,
    });
    return {
      expectedSubjectFingerprint: deriveWebUiSubjectFingerprint(subject),
      subjectMaterial: normalizeWebUiSubjectMaterial(subject),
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
