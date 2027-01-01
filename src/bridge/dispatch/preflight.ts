import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkQualificationWindowDispatchAdmission } from "../../deployment/qualification-window.js";
import { planMissionSupervisorTransport } from "../../mission-control/supervisor-transport.js";
import type { BridgeConfig } from "../context.js";
import { captureMissionBaseline, liveOwnerContextId, livePrincipalId, requireWorkSessionMutation, reviewedProxyCapabilityDenial } from "../shared.js";
import type { DurableDispatchInput, DurableDispatchResult } from "./intent.js";
import type { AgentInfo } from "../../acp-registry.js";
import type { WorkspaceSnapshot, WorkspaceSnapshotKind } from "../../review-checkpoints.js";
import { validWorkSessionPolicy, workSessionDispatchBlockReason } from "../../work-sessions/types.js";
import { resolveConfiguredWebUiReturnPath } from "../../config.js";
import { validateExistingReviewRouteForDispatch } from "../../review-routing/materializer.js";
import { reviewClaimContextId, reviewOwnerContextId } from "../shared.js";
import { ExternalReviewerEnrollmentStore } from "../../reviewer-invocation/enrollment-store.js";
import type { ReviewRoute } from "../../review-handoff/route-store.js";
import { resolveDispatchTarget } from "./transport-resolution.js";
import { evaluateAdmissionExecutionEligibility } from "../../mcp-origin/admission-reservations.js";

export function admissionEligibilityError(config: BridgeConfig, workSessionId: string): string | undefined {
  if (!config.db) return undefined;
  const admElig = evaluateAdmissionExecutionEligibility(config.db, workSessionId);
  return admElig.allowed ? undefined : `admission_quarantined (${admElig.reason}): ${admElig.detail}`;
}

export function dispatchQualificationGate(config: BridgeConfig, input: DurableDispatchInput): DurableDispatchResult | undefined {
  if (input.workSessionId) {
    const admErr = admissionEligibilityError(config, input.workSessionId);
    if (admErr) {
      return { status: "failed", workspaceSessionId: input.workspaceSessionId, workSessionId: input.workSessionId, error: "admission_quarantined", isError: true, text: admErr };
    }
  }
  const admission = checkQualificationWindowDispatchAdmission({
    stateDir: config.serverConfig?.stateDir,
    db: config.db,
    serverConfig: config.serverConfig,
    buildMetaPath: join(dirname(fileURLToPath(import.meta.url)), "..", "..", "build-meta.json"),
    qualificationKind: input.qualificationKind,
    isAutonomous: false,
  });
  if (admission.allowed) return;
  const text = admission.reason ?? "Dispatch is blocked by the active qualification window.";
  return { status: "failed", workspaceSessionId: input.workspaceSessionId, error: text, isError: true, text };
}

export function guardedRouteConflict(config: BridgeConfig, input: DurableDispatchInput, review: unknown): DurableDispatchResult | undefined {
  if (!input.mission || !review || (input.mission.decisionMode ?? config.serverConfig?.supervisorDecisionMode) !== "webui_guarded") return;
  const text = "An explicit review route conflicts with the guarded mission's supervisor route; configure one authority.";
  return { status: "failed", workspaceSessionId: input.workspaceSessionId, error: text, isError: true, text };
}

export async function planDispatchMission(config: BridgeConfig, input: DurableDispatchInput) {
  const { mission, workspaceSessionId } = input;
  const supervisorTransportPorts = {
    webuiReviewBootstrap: config.webuiReviewBootstrap,
    resolveWebUiSettlementMode: () => config.serverConfig?.webuiSettlementMode ?? "reviewer_only" as const,
  };
  if (!mission) return { supervisorTransportPorts };
  if (!(mission.acceptanceCriteria ?? []).some((criterion) => (criterion.priority ?? "required") === "required")) {
    throw new Error("Mission contract requires at least one required acceptance criterion.");
  }
  if (!config.missionLedger) throw new Error("Mission contract supplied, but mission ledger is unavailable.");
  const plannedMission = {
    ...mission, workspaceSessionId,
    decisionMode: mission.decisionMode ?? config.serverConfig?.supervisorDecisionMode ?? "deterministic" as const,
  };
  const supervisorTransport = await planMissionSupervisorTransport(plannedMission, {
    principalId: livePrincipalId(config), ownerContextId: liveOwnerContextId(config) ?? config.principalId,
  }, supervisorTransportPorts);
  try {
    const missionBaseline = await captureMissionBaseline(config, workspaceSessionId);
    return { plannedMission, missionBaseline, supervisorTransportPorts, supervisorTransport };
  } catch (error) {
    throw new Error(`Cannot dispatch a supervised mission without a durable workspace baseline: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function pinDispatchBaseline(config: BridgeConfig, input: {
  workspaceSessionId: string; workSessionId: string;
  missionBaseline?: { baselineKind: WorkspaceSnapshotKind; baselineRef: string };
  reviewed: boolean;
}): Promise<WorkspaceSnapshot | undefined> {
  const { workspaceSessionId: workspaceId, workSessionId, missionBaseline } = input;
  const root = config.workspaces.getWorkspace(workspaceId).root;
  const checkpoints = config.reviewCheckpoints;
  if (missionBaseline) {
    const expected = { kind: missionBaseline.baselineKind, ref: missionBaseline.baselineRef, createdAt: new Date(0).toISOString() };
    const matches = await checkpoints.assertSnapshotMatches?.({ workspaceId, root, expected });
    if (matches === false || (matches === undefined && config.serverConfig)) throw new Error("The leased workspace no longer matches the accepted mission baseline; replan before dispatch.");
    if (checkpoints.commitReviewedSnapshot) {
      await checkpoints.commitReviewedSnapshot({ workspaceId, root, workSessionId, snapshot: expected });
    } else if (config.serverConfig) throw new Error("Cannot pin the exact accepted mission snapshot.");
    return expected;
  }
  if (checkpoints?.captureWorkSessionBaseline) {
    const captured = await checkpoints.captureWorkSessionBaseline({ workspaceId, root, workSessionId });
    if (captured) return { kind: captured.snapshotKind, ref: captured.snapshotRef, createdAt: new Date(0).toISOString() };
  }
  if (config.serverConfig && input.reviewed) throw new Error("Cannot pin the reviewed worker's original workspace baseline.");
}

function sameRegistration(a: AgentInfo, b: AgentInfo): boolean {
  return a.id === b.id && a.name === b.name && a.url === b.url && a.role === b.role
    && JSON.stringify([...a.capabilities].sort()) === JSON.stringify([...b.capabilities].sort());
}

export interface InitialDispatchBoundary {
  workspaceSessionId: string; workSessionId: string; peer: AgentInfo;
  snapshot?: WorkspaceSnapshot; leaseNonce?: string; initialRunId?: string;
  metadataIdentity?: string;
  reviewRoute?: ReturnType<typeof pinReviewAuthority>;
}
export function pinReviewAuthority(config: BridgeConfig, route: ReviewRoute) {
  const thread = config.reviewThreads?.getForRoute(route.id, route.routeEpoch);
  const enrollment = route.enrollmentId && config.db
    ? new ExternalReviewerEnrollmentStore(config.db).get(route.enrollmentId) : undefined;
  return { id: route.id, routeEpoch: route.routeEpoch, revision: route.revision,
    threadId: thread?.id, threadRevision: thread?.revision, enrollmentId: route.enrollmentId, enrollmentGeneration: enrollment?.generation };
}
export async function verifyInitialDispatchSnapshot(config: BridgeConfig, input: InitialDispatchBoundary): Promise<void> {
  // Health may have changed during route bootstrap. Never select another identity.
  const fresh = await resolveDispatchTarget(config, { agentName: input.peer.name });
  if (!fresh.ok || !sameRegistration(input.peer, fresh.peer)) throw new Error("The selected worker registration changed after preflight; reconcile before dispatch.");
  if (input.snapshot) {
    const root = config.workspaces.getWorkspace(input.workspaceSessionId).root;
    const matches = await config.reviewCheckpoints.assertSnapshotMatches?.({
      workspaceId: input.workspaceSessionId, root, expected: input.snapshot,
    });
    if (matches === false || (matches === undefined && config.serverConfig)) throw new Error("Workspace snapshot changed before worker launch; replan before dispatch.");
  }
}
export function assertInitialDispatchBoundary(config: BridgeConfig, input: InitialDispatchBoundary): void {
  // No await between this check and attempt allocation.
  const session = config.workSessions.get(input.workSessionId);
  const denial = requireWorkSessionMutation(config, input.workSessionId);
  if (denial || !session || session.workspaceSessionId !== input.workspaceSessionId ||
      !validWorkSessionPolicy(session.completionPolicy, session.workflowMode) || workSessionDispatchBlockReason(session.status)) {
    throw new Error("Work-session authority or lifecycle changed before dispatch.");
  }
  const admErr = admissionEligibilityError(config, input.workSessionId);
  if (admErr) throw new Error(admErr);
  const lease = config.workSessions.getWorkspaceLeaseForSession(input.workSessionId);
  if ((input.leaseNonce || config.serverConfig) && (!lease || lease.leaseNonce !== input.leaseNonce || Date.parse(lease.expiresAt) <= Date.now())) {
    throw new Error("Workspace lease changed or expired before dispatch.");
  }
  const current = config.agentRegistry.listAlive().find((agent) => agent.id === input.peer.id);
  if (!current || !sameRegistration(input.peer, current) ||
      JSON.stringify(config.agentRegistry.getAgentAdapterMetadata?.(input.peer.id)) !== input.metadataIdentity ||
      reviewedProxyCapabilityDenial(current, session.completionPolicy, session.workflowMode)) {
    throw new Error("The selected worker identity or capability changed before dispatch.");
  }
  if (input.reviewRoute) {
    const route = config.reviewRoutes?.getRouteBySession(input.workSessionId);
    if (!route || route.status !== "active" || route.id !== input.reviewRoute.id ||
        route.routeEpoch !== input.reviewRoute.routeEpoch || route.revision !== input.reviewRoute.revision) {
      throw new Error("Review authority changed before worker launch; reconcile the original route.");
    }
    const authority = pinReviewAuthority(config, route);
    if (JSON.stringify(authority) !== JSON.stringify(input.reviewRoute)) {
      throw new Error("Reviewer thread or enrollment generation changed before worker launch.");
    }
    const checked = validateExistingReviewRouteForDispatch({
      database: config.db, reviewRoutes: config.reviewRoutes!, reviewThreads: config.reviewThreads,
      providers: config.webuiProviders, route,
      actingPrincipalId: livePrincipalId(config) ?? config.principalId,
      expectedReviewerContextId: reviewClaimContextId(config, route.mode) ?? reviewOwnerContextId(config),
      configuredReturnPath: config.serverConfig
        ? resolveConfiguredWebUiReturnPath(config.serverConfig, route.webuiProvider ?? "chatgpt") : undefined,
    });
    if (!checked.ok) throw new Error("Review authority changed before worker launch: " + checked.code + ": " + checked.message);
  }
  if (config.agentRegistry.getRunByWorkSessionId(input.workSessionId)?.runId !== input.initialRunId) {
    throw new Error("Another worker attempt was admitted before dispatch; reconcile the reservation.");
  }
}
