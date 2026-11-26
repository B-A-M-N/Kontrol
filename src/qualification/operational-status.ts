import { createHash } from "node:crypto";
import { createAgentRegistryManager, type AgentRegistryManager } from "../acp-registry.js";
import type { DatabaseHandle } from "../db/client.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import {
  QUALIFICATION_KINDS,
  RuntimeQualificationReceiptStore,
  type QualificationKind,
  type QualificationReceipt,
} from "./runtime-receipts.js";
import {
  deriveAgentSubjectFingerprint,
  deriveApprovalSubjectFingerprint,
  deriveHandoffSubjectFingerprint,
  deriveNativeSurfaceSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  normalizeWebUiSubjectMaterial,
  readCurrentWebUiSubjectMaterial,
  type ReviewedTaskExecutionMode,
} from "./runtime-qualification.js";

export const DEFAULT_REQUIRED_QUALIFICATION_KINDS: readonly QualificationKind[] = [
  "webui_round_trip",
  "workspace_app_human_control",
  "reviewed_task_real_agent",
  "worker_cancellation",
  "worker_handoff",
  "native_surface_round_trip",
] as const;

export interface ConfiguredAgentContract {
  id?: string;
  name?: string;
  capabilities?: readonly string[];
}

export type OperationalQualificationItemState =
  | "qualified"
  | "missing"
  | "stale"
  | "unavailable";

export interface OperationalQualificationItem {
  kind: QualificationKind;
  required: boolean;
  state: OperationalQualificationItemState;
  availableToExecute: boolean;
  expectedSubjectFingerprint: string;
  subjectMaterial?: Record<string, string>;
  receiptId?: string;
  reason?: string;
}

export interface ReviewedTaskModeQualificationStatus {
  state: OperationalQualificationItemState;
  expectedSubjectFingerprint: string;
  receiptId?: string;
  reason?: string;
}

export interface OperationalQualificationStatus {
  buildId: string;
  toolSurfaceVersion: string;
  deploymentProfile?: string;
  qualified: boolean;
  items: OperationalQualificationItem[];
  reviewedTaskModes?: {
    directReviewer: ReviewedTaskModeQualificationStatus;
    webuiSupervised: ReviewedTaskModeQualificationStatus;
  };
}

export interface EvaluateOperationalQualificationInput {
  db: DatabaseHandle;
  buildIdentity: string | { buildId: string; workspaceAppBuildId?: string };
  toolSurfaceVersion?: string;
  deploymentProfile?: string;
  defaultConversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
  configuredAgents?: readonly ConfiguredAgentContract[];
  requiredCapabilities?: readonly string[];
  requiredKinds?: readonly QualificationKind[];
  requireAgentMessageReceipt?: boolean;
  requirePersistentReviewLoop?: boolean;
  configuredProfileId?: string;
  webuiProvider?: string;
  webuiSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  webuiReturnPathPrincipalId?: string;
  webuiConnectorIdentity?: string;
  reviewedTaskMode?: ReviewedTaskExecutionMode;
  workspaceSessionId?: string;
  targetAgentName?: string;
  handoffFrom?: string;
  handoffTo?: string;
  subjectOverrides?: Partial<Record<QualificationKind, string>>;
  at?: string;
}

function persistedAgentsDeclaringCapability(db: DatabaseHandle, capability: string): boolean {
  try {
    const rows = db.sqlite.prepare(
      "select capabilities_json from agent_registry where role = 'agent'",
    ).all() as Array<{ capabilities_json?: string | null }>;
    for (const row of rows) {
      if (!row.capabilities_json) continue;
      try {
        const caps = JSON.parse(row.capabilities_json) as unknown;
        if (Array.isArray(caps) && caps.includes(capability)) return true;
      } catch {
        // ignore malformed row
      }
    }
  } catch {
    // agent_registry table may not exist in minimal fixtures
  }
  return false;
}

/**
 * Derive required qualification kinds strictly from the deployment/capability
 * contract — NEVER from live worker liveness. An offline worker makes a
 * required qualification `availableToExecute: false`, never "not required".
 */
export function resolveRequiredQualificationKinds(options: {
  db: DatabaseHandle;
  deploymentProfile?: string;
  defaultConversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
  configuredAgents?: readonly ConfiguredAgentContract[];
  requiredCapabilities?: readonly string[];
  requiredKinds?: readonly QualificationKind[];
  requireAgentMessageReceipt?: boolean;
  requirePersistentReviewLoop?: boolean;
}): Set<QualificationKind> {
  if (options.requiredKinds && options.requiredKinds.length > 0) {
    for (const kind of options.requiredKinds) {
      if (!QUALIFICATION_KINDS.includes(kind)) {
        throw new Error(`unknown qualification kind: ${kind}`);
      }
    }
    return new Set(options.requiredKinds);
  }

  const required = new Set<QualificationKind>(DEFAULT_REQUIRED_QUALIFICATION_KINDS);
  // Section 12: Map explicit deployment capability declarations directly to
  // required qualification gates so missing/unavailable capabilities NEVER
  // silently downgrade to optional.
  const capSet = new Set((options.requiredCapabilities ?? []).map((c) => c.trim().toLowerCase()));
  if (capSet.has("persistent-review") || capSet.has("persistent_review_loop")) {
    required.add("persistent_review_loop");
  }
  if (capSet.has("participant-federation") || capSet.has("multi_participant_federation")) {
    required.add("multi_participant_federation");
  }
  if (capSet.has("agent-message-round-trip") || capSet.has("agent_message_round_trip")) {
    required.add("agent_message_round_trip");
  }
  if (capSet.has("worker-handoff") || capSet.has("worker_handoff")) {
    required.add("worker_handoff");
  }
  if (capSet.has("human-control") || capSet.has("workspace_app_human_control")) {
    required.add("workspace_app_human_control");
  }
  if (capSet.has("webui-supervised-execution") || capSet.has("webui_round_trip")) {
    required.add("webui_round_trip");
    required.add("reviewed_task_real_agent");
  }
  if (
    options.defaultConversationMode === "persistent_project_thread"
    || options.defaultConversationMode === "persistent_session_thread"
    || options.requirePersistentReviewLoop === true
  ) {
    required.add("persistent_review_loop");
  }
  const configuredDeclaresReplyResume = (options.configuredAgents ?? []).some(
    (agent) => Array.isArray(agent.capabilities) && agent.capabilities.includes("native-reply-resume"),
  );
  const contractDeclaresReplyResume = (options.requiredCapabilities ?? []).includes("native-reply-resume");
  const persistedDeclaresReplyResume = persistedAgentsDeclaringCapability(options.db, "native-reply-resume");
  const webuiSupervised = options.deploymentProfile === "webui_supervised";

  if (
    webuiSupervised
    || options.requireAgentMessageReceipt === true
    || configuredDeclaresReplyResume
    || contractDeclaresReplyResume
    || persistedDeclaresReplyResume
  ) {
    required.add("agent_message_round_trip");
  }
  return required;
}

/**
 * Evaluate the operational qualification posture of a Kontrol deployment
 * against its exact build, tool surface, and subject fingerprints.
 *
 * Separation of concerns:
 *   - `required`: derived from deployment/capability contract (independent of liveness)
 *   - `availableToExecute`: derived from live runtime state (workers/browser profile)
 *   - `state`: derived from current, non-expired operational receipts in SQLite
 */
export function evaluateOperationalQualification(
  input: EvaluateOperationalQualificationInput,
): OperationalQualificationStatus {
  const buildId = typeof input.buildIdentity === "string"
    ? input.buildIdentity
    : input.buildIdentity.buildId;
  const workspaceAppBuildId = typeof input.buildIdentity === "string"
    ? undefined
    : input.buildIdentity.workspaceAppBuildId;
  const toolSurfaceVersion = (input.toolSurfaceVersion ?? "").trim() || readMcpToolSurface().version;

  const store = new RuntimeQualificationReceiptStore(input.db.db);
  // Derive required kinds BEFORE consulting the live agent registry so any
  // liveness/TTL pruning on `agent_registry` can never drop a requirement.
  const requiredSet = resolveRequiredQualificationKinds({
    db: input.db,
    deploymentProfile: input.deploymentProfile,
    defaultConversationMode: input.defaultConversationMode,
    configuredAgents: input.configuredAgents,
    requiredCapabilities: input.requiredCapabilities,
    requiredKinds: input.requiredKinds,
    requireAgentMessageReceipt: input.requireAgentMessageReceipt,
    requirePersistentReviewLoop: input.requirePersistentReviewLoop,
  });
  let registry: AgentRegistryManager | undefined;
  try {
    registry = createAgentRegistryManager(input.db);
    const aliveWorkers = registry.listAlive().filter((a) => a.role === "agent");

    const resolveWebUiSubject = (
      candidateWorkspaceSessionId?: string,
      candidateProvider?: string,
      candidateConversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation",
    ) => {
      let targetWs = input.workspaceSessionId;
      if (!targetWs && candidateWorkspaceSessionId) {
        try {
          const exists = input.db.sqlite.prepare("select id from workspace_sessions where id = ? limit 1").get(candidateWorkspaceSessionId);
          if (exists) targetWs = candidateWorkspaceSessionId;
        } catch {
          // Table may not exist in minimal test fixtures.
        }
      }
      const effectiveProvider = input.webuiProvider?.trim().toLowerCase()
        || candidateProvider?.trim().toLowerCase()
        || "chatgpt";
      return readCurrentWebUiSubjectMaterial(input.db.sqlite, {
        buildId,
        toolSurfaceVersion,
        provider: effectiveProvider,
        ...(candidateConversationMode ? { conversationMode: candidateConversationMode } : {}),
        ...(input.webuiSettlementMode ? { settlementMode: input.webuiSettlementMode } : {}),
        ...(input.webuiReturnPathPrincipalId ? { returnPathPrincipalId: input.webuiReturnPathPrincipalId } : {}),
        ...(input.webuiConnectorIdentity ? { connectorIdentity: input.webuiConnectorIdentity } : {}),
        configuredProfileId: input.configuredProfileId,
        workspaceSessionId: targetWs,
      });
    };

    const defaultWebuiSubject = resolveWebUiSubject();

    const resolveTargetWorker = (kind: QualificationKind, candidateReceiptAgentId?: string) => {
      if (input.targetAgentName) {
        return aliveWorkers.find((a) => a.name === input.targetAgentName || a.id === input.targetAgentName);
      }
      if (candidateReceiptAgentId) {
        return aliveWorkers.find((a) => a.id === candidateReceiptAgentId);
      }
      if (kind === "agent_message_round_trip") {
        return aliveWorkers.find((a) => Array.isArray(a.capabilities) && a.capabilities.includes("native-reply-resume"));
      }
      return undefined;
    };

    const resolveAliveByNameOrId = (ref: string | undefined) => {
      if (!ref) return undefined;
      return aliveWorkers.find((a) => a.id === ref || a.name === ref);
    };

    const expectedSubjectFor = (kind: QualificationKind, latestReceipt?: QualificationReceipt): string => {
      const override = input.subjectOverrides?.[kind];
      if (override) return override;
      if (kind === "webui_round_trip") {
        let receiptMode: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation" | undefined;
        if (latestReceipt) {
          try {
            const ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
            if (typeof ev.conversationMode === "string") {
              receiptMode = ev.conversationMode as typeof receiptMode;
            }
          } catch { /* ignore */ }
        }
        return deriveWebUiSubjectFingerprint(
          resolveWebUiSubject(
            latestReceipt?.workspaceSessionId,
            input.webuiProvider ? input.webuiProvider : latestReceipt?.provider,
            input.defaultConversationMode ?? receiptMode,
          ),
        );
      }
      if (kind === "persistent_review_loop") {
        let receiptMode: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation" | undefined;
        if (latestReceipt) {
          try {
            const ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
            if (typeof ev.conversationMode === "string") {
              receiptMode = ev.conversationMode as typeof receiptMode;
            }
          } catch { /* ignore */ }
        }
        return deriveWebUiSubjectFingerprint(
          resolveWebUiSubject(
            latestReceipt?.workspaceSessionId,
            input.webuiProvider ? input.webuiProvider : latestReceipt?.provider,
            input.defaultConversationMode ?? receiptMode,
          ),
        );
      }
      if (kind === "workspace_app_human_control") {
        return deriveApprovalSubjectFingerprint({
          buildId,
          toolSurfaceVersion,
          workspaceAppBuildId,
          browserAuthRevision: defaultWebuiSubject.browserAuthRevision,
        });
      }
      if (kind === "native_surface_round_trip") {
        return deriveNativeSurfaceSubjectFingerprint({
          buildId,
          toolSurfaceVersion,
        });
      }
      if (kind === "worker_handoff") {
        let srcRef = input.handoffFrom;
        let dstRef = input.handoffTo;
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
          const srcMeta = registry!.getAgentAdapterMetadata(srcWorker.id);
          const dstMeta = registry!.getAgentAdapterMetadata(dstWorker.id);
          return deriveHandoffSubjectFingerprint({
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
          });
        }
      }
      if (kind === "multi_participant_federation") {
        return createHash("sha256")
          .update(JSON.stringify({ kind, buildId, protocolVersion: 1 }))
          .digest("hex");
      }
      const targetWorker = resolveTargetWorker(kind, latestReceipt?.agentId);
      const targetMeta = targetWorker ? registry!.getAgentAdapterMetadata(targetWorker.id) : undefined;
      const requireWebUiReviewedMode = kind === "reviewed_task_real_agent"
        && (input.reviewedTaskMode === "webui_supervised" || input.deploymentProfile === "webui_supervised");
      return deriveAgentSubjectFingerprint(kind, {
        buildId,
        agentId: targetWorker?.id ?? latestReceipt?.agentId,
        agentGeneration: targetMeta?.adapterGeneration,
        runtimeGeneration: targetMeta?.runtimeGeneration,
        provider: targetMeta?.provider,
        model: targetMeta?.model,
        providerConfigSha256: targetMeta?.providerConfigSha256,
        ...(requireWebUiReviewedMode ? {
          executionMode: "webui_supervised" as const,
          reviewerProvider: input.webuiProvider?.trim().toLowerCase() || "chatgpt",
          deliveryTransport: "native_cdp",
          settlementMode: input.webuiSettlementMode ?? "delivery_scoped_client",
          authenticatedReturnPathPrincipal: input.webuiReturnPathPrincipalId,
          connectorIdentity: input.webuiConnectorIdentity,
        } : {}),
      });
    };

    const isAvailableToExecute = (kind: QualificationKind): boolean => {
      if (kind === "workspace_app_human_control") return true;
      if (kind === "webui_round_trip") return Boolean(defaultWebuiSubject.browserProfileId);
      if (kind === "persistent_review_loop") return Boolean(defaultWebuiSubject.browserProfileId) && aliveWorkers.length > 0;
      if (
        kind === "native_surface_round_trip"
        || kind === "reviewed_task_real_agent"
        || kind === "worker_cancellation"
      ) {
        if (input.targetAgentName) {
          return aliveWorkers.some((a) => a.name === input.targetAgentName || a.id === input.targetAgentName);
        }
        return aliveWorkers.length > 0;
      }
      if (kind === "worker_handoff") {
        if (input.handoffFrom && input.handoffTo) {
          return Boolean(resolveAliveByNameOrId(input.handoffFrom) && resolveAliveByNameOrId(input.handoffTo));
        }
        return aliveWorkers.length >= 2;
      }
      if (kind === "agent_message_round_trip") {
        return aliveWorkers.some((a) => Array.isArray(a.capabilities) && a.capabilities.includes("native-reply-resume"));
      }
      if (kind === "multi_participant_federation") {
        return aliveWorkers.length > 0;
      }
      return false;
    };

    const crossGenerationDriftFor = (kind: QualificationKind, latestReceipt?: QualificationReceipt): string | undefined => {
      if (kind === "webui_round_trip" || kind === "persistent_review_loop" || kind === "workspace_app_human_control") {
        return undefined;
      }
      const workersToCheck = (() => {
        if (kind === "worker_handoff") {
          let srcRef = input.handoffFrom;
          let dstRef = input.handoffTo;
          if ((!srcRef || !dstRef) && latestReceipt) {
            try {
              const ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
              if (!srcRef && typeof ev.sourceAgentId === "string") srcRef = ev.sourceAgentId;
              if (!dstRef && typeof ev.destinationAgentId === "string") dstRef = ev.destinationAgentId;
            } catch {
              // ignore malformed evidence
            }
          }
          const resolved = [resolveAliveByNameOrId(srcRef), resolveAliveByNameOrId(dstRef)].filter(Boolean);
          return resolved.length > 0 ? resolved : aliveWorkers;
        }
        const target = resolveTargetWorker(kind, latestReceipt?.agentId);
        return target ? [target] : aliveWorkers;
      })();
      for (const worker of workersToCheck) {
        if (!worker) continue;
        const meta = registry!.getAgentAdapterMetadata(worker.id);
        if (meta?.adapterBuildId && meta.adapterBuildId !== buildId) {
          return `cross-generation drift: adapter ${worker.name} build=${meta.adapterBuildId} does not match core build=${buildId}`;
        }
      }
      return undefined;
    };

    const items: OperationalQualificationItem[] = QUALIFICATION_KINDS.map((kind) => {
      const required = requiredSet.has(kind);
      const availableToExecute = isAvailableToExecute(kind);
      const requestedWebUiProvider = input.webuiProvider?.trim().toLowerCase();
      const allPrior = (kind === "webui_round_trip" || kind === "persistent_review_loop") && requestedWebUiProvider
        ? store.list(kind, 20)
        : store.list(kind, 1);
      const prior = (kind === "webui_round_trip" || kind === "persistent_review_loop") && requestedWebUiProvider
        ? allPrior.filter((r) => (r.provider ?? "chatgpt").trim().toLowerCase() === requestedWebUiProvider)
        : allPrior;
      const priorAnyProvider = allPrior;
      const expectedSubjectFingerprint = expectedSubjectFor(kind, prior[0]);
      const subjectMaterial = (kind === "webui_round_trip" || kind === "persistent_review_loop")
        ? (() => {
            let receiptMode: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation" | undefined;
            if (prior[0]) {
              try {
                const ev = JSON.parse(prior[0].evidenceJson) as Record<string, unknown>;
                if (typeof ev.conversationMode === "string") receiptMode = ev.conversationMode as typeof receiptMode;
              } catch { /* ignore */ }
            }
            return normalizeWebUiSubjectMaterial(
              resolveWebUiSubject(
                prior[0]?.workspaceSessionId,
                input.webuiProvider ? input.webuiProvider : prior[0]?.provider,
                input.defaultConversationMode ?? receiptMode,
              ),
            );
          })()
        : undefined;
      const driftReason = crossGenerationDriftFor(kind, prior[0]);
      if (driftReason) {
        return {
          kind,
          required,
          state: "stale",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          reason: driftReason,
        };
      }
      const current = store.current({
        kind,
        buildId,
        subjectFingerprint: expectedSubjectFingerprint,
        toolSurfaceVersion,
        at: input.at,
      });

      if (current) {
        return {
          kind,
          required,
          state: "qualified",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          receiptId: current.id,
        };
      }

      if (prior.length > 0 || priorAnyProvider.length > 0) {
        return {
          kind,
          required,
          state: "stale",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          reason: `no current non-expired passed receipt for build=${buildId} toolSurface=${toolSurfaceVersion} subject=${expectedSubjectFingerprint.slice(0, 12)}`,
        };
      }

      if (!required) {
        return {
          kind,
          required: false,
          state: "unavailable",
          availableToExecute,
          expectedSubjectFingerprint,
          ...(subjectMaterial ? { subjectMaterial } : {}),
          reason: "not required by current deployment contract",
        };
      }

      return {
        kind,
        required: true,
        state: "missing",
        availableToExecute,
        expectedSubjectFingerprint,
        ...(subjectMaterial ? { subjectMaterial } : {}),
        reason: availableToExecute
          ? "no receipt of this kind"
          : "no receipt of this kind (required runtime target currently unavailable)",
      };
    });

    const qualified = items
      .filter((item) => item.required)
      .every((item) => item.state === "qualified");

    // Always project both reviewed_task_real_agent execution modes independently
    // so direct-reviewer receipts never mask an unqualified WebUI-supervised path.
    const recentReviewedReceipts = store.list("reviewed_task_real_agent", 20);
    const reviewedWorker = resolveTargetWorker("reviewed_task_real_agent", recentReviewedReceipts[0]?.agentId);
    const reviewedMeta = reviewedWorker ? registry!.getAgentAdapterMetadata(reviewedWorker.id) : undefined;
    const directSubjectFp = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
      buildId,
      agentId: reviewedWorker?.id ?? recentReviewedReceipts[0]?.agentId,
      agentGeneration: reviewedMeta?.adapterGeneration,
      runtimeGeneration: reviewedMeta?.runtimeGeneration,
      provider: reviewedMeta?.provider,
      model: reviewedMeta?.model,
      providerConfigSha256: reviewedMeta?.providerConfigSha256,
      executionMode: "direct_reviewer",
    });
    const webuiSupervisedSubjectFp = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
      buildId,
      agentId: reviewedWorker?.id ?? recentReviewedReceipts[0]?.agentId,
      agentGeneration: reviewedMeta?.adapterGeneration,
      runtimeGeneration: reviewedMeta?.runtimeGeneration,
      provider: reviewedMeta?.provider,
      model: reviewedMeta?.model,
      providerConfigSha256: reviewedMeta?.providerConfigSha256,
      executionMode: "webui_supervised",
      reviewerProvider: input.webuiProvider?.trim().toLowerCase() || "chatgpt",
      deliveryTransport: "native_cdp",
      settlementMode: input.webuiSettlementMode ?? "delivery_scoped_client",
      authenticatedReturnPathPrincipal: input.webuiReturnPathPrincipalId,
      connectorIdentity: input.webuiConnectorIdentity,
    });
    const directCurrent = store.current({
      kind: "reviewed_task_real_agent",
      buildId,
      subjectFingerprint: directSubjectFp,
      toolSurfaceVersion,
      at: input.at,
    });
    const webuiSupervisedCurrent = store.current({
      kind: "reviewed_task_real_agent",
      buildId,
      subjectFingerprint: webuiSupervisedSubjectFp,
      toolSurfaceVersion,
      at: input.at,
    });
    const hasPriorDirect = recentReviewedReceipts.some((r) => {
      try { return (JSON.parse(r.evidenceJson) as { webuiSupervised?: boolean }).webuiSupervised !== true; } catch { return true; }
    });
    const hasPriorWebUi = recentReviewedReceipts.some((r) => {
      try { return (JSON.parse(r.evidenceJson) as { webuiSupervised?: boolean }).webuiSupervised === true; } catch { return false; }
    });
    const reviewedTaskModes = {
      directReviewer: directCurrent
        ? { state: "qualified" as const, expectedSubjectFingerprint: directSubjectFp, receiptId: directCurrent.id }
        : {
            state: hasPriorDirect ? "stale" as const : "missing" as const,
            expectedSubjectFingerprint: directSubjectFp,
            reason: hasPriorDirect
              ? `no current passed direct_reviewer receipt for build=${buildId}`
              : "no direct_reviewer receipt",
          },
      webuiSupervised: webuiSupervisedCurrent
        ? { state: "qualified" as const, expectedSubjectFingerprint: webuiSupervisedSubjectFp, receiptId: webuiSupervisedCurrent.id }
        : {
            state: hasPriorWebUi ? "stale" as const : "missing" as const,
            expectedSubjectFingerprint: webuiSupervisedSubjectFp,
            reason: hasPriorWebUi
              ? `no current passed webui_supervised receipt for build=${buildId}`
              : "no webui_supervised receipt (direct_reviewer receipts do not satisfy WebUI-supervised qualification)",
          },
    };

    return {
      buildId,
      toolSurfaceVersion,
      ...(input.deploymentProfile ? { deploymentProfile: input.deploymentProfile } : {}),
      qualified,
      items,
      reviewedTaskModes,
    };
  } finally {
    registry?.close();
  }
}
