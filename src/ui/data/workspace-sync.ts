/**
 * Workspace synchronization coordinator: single-flight workspace rehydration,
 * workspace generation fencing, monotonic event cursor, await_workspace_events
 * watcher loop, reconnect recovery, snapshot hydration ordering, and
 * historical pending review loading.
 */
import { approvalCenterId, isApprovalCenterId, isSelectionValidForWorkspace } from "../approval-center.js";
import {
  approvalGenerationOf,
  ensureWorkSessionView,
  newApprovalUiGeneration,
  noteSubmission,
  workSessionViews,
} from "../session-views.js";
import type {
  AgentActivityEvent,
  PendingApprovalRecord,
  PolicyApprovalView,
  PolicyGrantView,
  ReviewSubmissionView,
  WorkspaceSurfaceSession,
  WorkSessionViewState,
} from "../session-view-types.js";
import {
  deliverQueuedReviewMessages,
  reduceWorkSessionEvent,
  workspaceEventTargetSessionId,
} from "../workspace-event-reducer.js";
import { callServerToolChecked, getStructuredContent } from "../server-tool-call.js";
import type { OperationalQualificationView } from "../qualification-panel.js";
import { getHydrationHost } from "./hydration-host.js";

let latestOperationalQualification: OperationalQualificationView | null = null;

export function getOperationalQualificationStatus(): OperationalQualificationView | null {
  return latestOperationalQualification;
}

export function setOperationalQualificationStatus(status: OperationalQualificationView | null): void {
  latestOperationalQualification = status;
}
import {
  clearApprovalRecoveryUnavailable,
  markApprovalRecoveryUnavailable,
  mergeAuthoritativeApprovals,
  rehydrateWorkspaceApprovals,
} from "./approval-hydrator.js";
import { invalidateMissionCapabilities, refreshMission } from "./mission-hydrator.js";
import { fetchReviewDiff } from "./review-hydrator.js";

export const WORKSPACE_EVENT_WAIT_MS = 18_000;

function recordStartupDuration(name: string, startedAt: number): void {
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  const metric = `kontrol.${name}`;
  performance.clearMeasures(metric);
  performance.measure(metric, { start: startedAt, end: performance.now() });
}

async function afterRenderedFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") return;
  await new Promise<void>((resolveFrame) => requestAnimationFrame(() => resolveFrame()));
}

let historicalLoadGeneration = 0;

export function invalidateHistoricalPendingReviewLoad(): void {
  historicalLoadGeneration += 1;
  getHydrationHost().setHistoricalPendingReviewsLoading(false);
}

export type WorkspaceWatcherHealth = "healthy" | "reconnecting" | "unavailable";

const WATCHER_NOTICE_OWNER = "workspace-watcher";
const TRANSPORT_NOTICE_OWNER = "selected-session-transport";

let activeWatcherHealth: WorkspaceWatcherHealth = "healthy";

function removeWatcherOwnedTransportNotices(): void {
  const root = globalThis.document;
  if (!root) return;
  for (const notice of root.querySelectorAll<HTMLElement>(".session-notice[data-notice-owner]")) {
    if (notice.dataset.noticeOwner === WATCHER_NOTICE_OWNER
      || notice.dataset.noticeOwner === TRANSPORT_NOTICE_OWNER) {
      notice.remove();
    }
  }
}

function setWatcherHealth(health: WorkspaceWatcherHealth, errorMessage?: string): void {
  const host = getHydrationHost();
  activeWatcherHealth = health;
  removeWatcherOwnedTransportNotices();
  if (health === "healthy") {
    const selected = host.getSelectedWorkSessionId()
      ? workSessionViews.get(host.getSelectedWorkSessionId()!)
      : undefined;
    if (selected?.notice?.owner === WATCHER_NOTICE_OWNER
      || selected?.notice?.owner === TRANSPORT_NOTICE_OWNER) {
      selected.notice = undefined;
    }
  } else {
    const selected = host.getSelectedWorkSessionId()
      ? workSessionViews.get(host.getSelectedWorkSessionId()!)
      : undefined;
    if (selected) {
      selected.notice = {
        tone: "warning",
        message: health === "unavailable"
          ? `Workspace activity connection unavailable: ${errorMessage ?? "unknown error"}`
          : `Workspace activity connection interrupted: ${errorMessage ?? "reconnecting"}`,
        owner: health === "unavailable" ? WATCHER_NOTICE_OWNER : TRANSPORT_NOTICE_OWNER,
      };
    }
  }
  host.scheduleRender();
}

export function workspaceWatcherHealth(): WorkspaceWatcherHealth {
  return activeWatcherHealth;
}

const snapshotHydrations = new Map<string, Promise<void>>();
const approvalRehydrations = new Map<string, Promise<void>>();
const approvalRehydrationQueued = new Set<string>();

/**
 * Coalescing authoritative approval rehydration for a workspace. Guarantees at
 * most one in-flight `list_pending_approvals` per workspace; any additional
 * approval events arriving while one is in-flight coalesce into a single
 * follow-up pass. Never awaits inline on the event watcher loop.
 */
export function queueApprovalRehydration(workspaceId: string): void {
  const host = getHydrationHost();
  if (!workspaceId || !host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
  if (approvalRehydrations.has(workspaceId)) {
    approvalRehydrationQueued.add(workspaceId);
    return;
  }
  const run = (async () => {
    do {
      approvalRehydrationQueued.delete(workspaceId);
      await rehydrateWorkspaceApprovals(workspaceId);
    } while (
      approvalRehydrationQueued.has(workspaceId)
      && host.getApp()
      && host.getActiveWorkspaceId() === workspaceId
    );
  })().finally(() => {
    approvalRehydrations.delete(workspaceId);
    if (approvalRehydrationQueued.has(workspaceId)) {
      approvalRehydrationQueued.delete(workspaceId);
      queueApprovalRehydration(workspaceId);
    }
  });
  approvalRehydrations.set(workspaceId, run);
}

export async function rehydrateActiveSessions(): Promise<void> {
  const host = getHydrationHost();
  if (!host.getApp()) return;
  const hydrationStartedAt = performance.now();
  const workspaceId = host.getActiveWorkspaceId();
  if (!workspaceId) return;

  try {
    const pagedSessions = new Map<string, WorkspaceSurfaceSession>();
    let snapshotWatermark: number | undefined;
    const boundaryResult = await callServerToolChecked({
      name: "get_workspace_session_surface",
      arguments: { workspaceId, filter: "all", limit: 25 },
    });
    const recentSurface = getStructuredContent<{ lastSeq?: number; sessions?: WorkspaceSurfaceSession[] }>(boundaryResult);
    snapshotWatermark = recentSurface?.lastSeq ?? 0;
    for (const session of recentSurface?.sessions ?? []) pagedSessions.set(session.sessionId, session);
    recordStartupDuration("surface_first_page_ms", hydrationStartedAt);
    for (const session of recentSurface?.sessions ?? []) {
      const view = ensureWorkSessionView(session.sessionId, session.workspaceSessionId, session.runId ?? "");
      view.status = session.status;
      view.title = session.title;
      view.submittedBy = session.submittedBy;
      view.updatedAt = session.updatedAt;
      view.lastHeartbeatAt = session.lastHeartbeatAt;
      view.lifecycle = session.lifecycle;
      view.runtimeState = session.runtimeState;
      view.unresolvedMessageCount = session.unresolvedMessageCount;
      view.pendingApprovalCount = session.pendingApprovalCount;
      view.lastSeq = Math.max(view.lastSeq, session.lastSeq);
      view.latestFeedback = session.latestFeedback;
      if (session.latestSubmission) {
        noteSubmission(view, {
          submissionId: session.latestSubmission.submissionId,
          sessionId: session.sessionId,
          submissionNumber: session.latestSubmission.submissionNumber,
          reviewEpoch: session.latestSubmission.reviewEpoch,
          diffSha256: session.latestSubmission.diffSha256,
          status: session.latestSubmission.status,
          files: [],
          patch: "",
          fileCount: 0,
          additions: session.latestSubmission.additions,
          removals: session.latestSubmission.removals,
        });
      }
    }
    const newestRecent = [...(recentSurface?.sessions ?? [])]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    const recentSelection = host.getSelectedWorkSessionId();
    if (newestRecent && !isSelectionValidForWorkspace(recentSelection, workspaceId)) {
      host.setSelectedWorkSessionId(newestRecent.sessionId);
    }
    host.scheduleRender();
    await afterRenderedFrame();
    recordStartupDuration("first_useful_paint_ms", hydrationStartedAt);
    const loadSurface = async (filter: "all" | "pending_review" | "live", pageSize: number, maxPages: number): Promise<void> => {
      let afterUpdatedAt: string | undefined;
      let afterSessionId: string | undefined;
      for (let page = 0; page < maxPages; page += 1) {
        const surfaceResult = await callServerToolChecked({
          name: "get_workspace_session_surface",
          arguments: {
            workspaceId,
            filter,
            limit: pageSize,
            ...(afterUpdatedAt && afterSessionId ? { afterUpdatedAt, afterSessionId } : {}),
          },
        });
        const surfaceContent = getStructuredContent<{
          lastSeq?: number;
          sessions: WorkspaceSurfaceSession[];
          operationalQualification?: import("../qualification-panel.js").OperationalQualificationView;
        }>(surfaceResult);
        if (surfaceContent?.operationalQualification) {
          latestOperationalQualification = surfaceContent.operationalQualification;
        }
        if (snapshotWatermark === undefined) snapshotWatermark = surfaceContent?.lastSeq ?? 0;
        const pageSessions = surfaceContent?.sessions ?? [];
        for (const session of pageSessions) pagedSessions.set(session.sessionId, session);
        if (pageSessions.length < pageSize) break;
        const last = pageSessions[pageSessions.length - 1];
        if (!last || (last.updatedAt === afterUpdatedAt && last.sessionId === afterSessionId)) break;
        afterUpdatedAt = last.updatedAt;
        afterSessionId = last.sessionId;
      }
    };
    const HYDRATION_MAX_SESSIONS = 500;
    await Promise.all([
      loadSurface("live", 50, HYDRATION_MAX_SESSIONS / 50),
      loadSurface("pending_review", 50, HYDRATION_MAX_SESSIONS / 50),
    ]);
    if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
    const replayWatermark = snapshotWatermark ?? 0;
    let replaySeq = replayWatermark;
    {
      const replayResult = await callServerToolChecked({
        name: "await_workspace_events",
        arguments: { workspaceId, afterSeq: replayWatermark, timeoutMs: 0 },
      });
      if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
      const replay = getStructuredContent<{ events?: AgentActivityEvent[]; nextSeq?: number }>(replayResult);
      for (const event of replay?.events ?? []) {
        if (event.seq <= replayWatermark || event.seq <= replaySeq) continue;
        replaySeq = event.seq;
        const target = workspaceEventTargetSessionId(event);
        if (!workSessionViews.has(target)) ensureWorkSessionView(target, event.workspaceSessionId ?? workspaceId, "");
        reduceWorkSessionEvent(target, event);
      }
    }
    if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
    const sessions = [...pagedSessions.values()].sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    host.setWorkspaceEventCursor(Math.max(host.workspaceEventCursor(), replaySeq));

    for (const s of sessions) {
      const view = ensureWorkSessionView(s.sessionId, s.workspaceSessionId, s.runId ?? "");
      view.status = s.status;
      view.title = s.title;
      view.submittedBy = s.submittedBy;
      view.updatedAt = s.updatedAt;
      view.lastHeartbeatAt = s.lastHeartbeatAt;
      view.lifecycle = s.lifecycle;
      view.runtimeState = s.runtimeState;
      view.unresolvedMessageCount = s.unresolvedMessageCount;
      view.pendingApprovalCount = s.pendingApprovalCount;
      view.lastSeq = Math.max(view.lastSeq, s.lastSeq);
      view.latestFeedback = s.latestFeedback;
      if (Array.isArray(s.openMessages)) {
        for (const msg of s.openMessages) {
          if (!view.openMessages.has(msg.messageId)) {
            view.openMessages.set(msg.messageId, {
              messageId: msg.messageId,
              kind: msg.kind,
              title: msg.title,
              body: msg.bodyPreview,
              status: "open",
              runId: msg.runId,
              createdAt: msg.createdAt,
            });
          }
        }
      }
      if (s.latestSubmission) {
        const surfaceSubmission: ReviewSubmissionView = {
          submissionId: s.latestSubmission.submissionId,
          sessionId: s.sessionId,
          submissionNumber: s.latestSubmission.submissionNumber,
          reviewEpoch: s.latestSubmission.reviewEpoch,
          diffSha256: s.latestSubmission.diffSha256,
          status: s.latestSubmission.status,
          files: [],
          patch: "",
          fileCount: 0,
          additions: s.latestSubmission.additions,
          removals: s.latestSubmission.removals,
        };
        noteSubmission(view, surfaceSubmission);
      }
    }
    const recoveredSessionIds = new Set(sessions.map((session) => session.sessionId));
    const currentSelection = host.getSelectedWorkSessionId();
    if (sessions.length
      && (!isSelectionValidForWorkspace(currentSelection, workspaceId)
        || (!isApprovalCenterId(currentSelection)
          && (!currentSelection || !recoveredSessionIds.has(currentSelection))))) {
      host.setSelectedWorkSessionId(sessions[0].sessionId);
    }

    const approvalHydrationStartedAt = performance.now();
    const approvalGenerationAtRequest = approvalGenerationOf(workspaceId);
    try {
      const approvalResult = await callServerToolChecked({
        name: "list_pending_approvals",
        arguments: { workspaceId },
      });
      if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
      host.setApprovalRecoveryState("healthy");
      const pending = getStructuredContent<{ approvals?: PendingApprovalRecord[] }>(approvalResult)?.approvals ?? [];
      const allowDeletions = approvalGenerationOf(workspaceId) === approvalGenerationAtRequest;
      mergeAuthoritativeApprovals(pending, workspaceId, { allowDeletions });
      clearApprovalRecoveryUnavailable(workspaceId);
    } catch (approvalError) {
      const message = approvalError instanceof Error ? approvalError.message : String(approvalError);
      markApprovalRecoveryUnavailable(workspaceId, message);
      host.setApprovalRecoveryState(/forbidden|reviewer authority|requires reviewer/i.test(message)
        ? "forbidden"
        : host.connected()
          ? "degraded"
          : "disconnected");
    }
    recordStartupDuration("approval_hydration_ms", approvalHydrationStartedAt);
    const grantCenter = ensureWorkSessionView(approvalCenterId(workspaceId), workspaceId, "");
    try {
      const grants: PolicyGrantView[] = [];
      const seenCursors = new Set<string>();
      let afterId: string | undefined;
      do {
        const grantPageResult = await callServerToolChecked({
          name: "list_policy_grants",
          arguments: { workspaceId, limit: 100, ...(afterId ? { afterId } : {}) },
        });
        if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
        const page = getStructuredContent<{ grants?: PolicyGrantView[]; nextCursor?: string }>(grantPageResult);
        grants.push(...page?.grants ?? []);
        const nextCursor = page?.nextCursor;
        if (nextCursor && seenCursors.has(nextCursor)) throw new Error("Policy grant pagination returned a repeated cursor.");
        if (nextCursor) seenCursors.add(nextCursor);
        afterId = nextCursor;
      } while (afterId);
      grantCenter.policyGrants.clear();
      for (const grant of grants) {
        if (grant && typeof grant.id === "string" && typeof grant.scopeId === "string") {
          grantCenter.policyGrants.set(grant.id, { ...grant, uiState: "idle", error: undefined });
        }
      }
      grantCenter.policyGrantsLoaded = true;
      grantCenter.policyGrantsError = undefined;
    } catch (grantError) {
      grantCenter.policyGrantsLoaded = true;
      grantCenter.policyGrantsError = grantError instanceof Error ? grantError.message : String(grantError);
    }
    const selectionNow = host.getSelectedWorkSessionId();
    const selected = selectionNow ? workSessionViews.get(selectionNow) : undefined;
    if (selected && !isApprovalCenterId(selected.workSessionId)) await hydrateWorkSessionSnapshot(selected);
    if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
    host.setLastSuccessfulHydrationAt(new Date().toISOString());
    recordStartupDuration("hydration_complete_ms", hydrationStartedAt);
    host.bumpWorkspaceWatcherGeneration();
    void watchWorkspaceEvents(workspaceId, host.workspaceEventCursor(), host.workspaceWatcherGeneration());
    host.scheduleRender();
  } catch (error) {
    if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
    const selectionNow = host.getSelectedWorkSessionId();
    const selected = selectionNow ? workSessionViews.get(selectionNow) : undefined;
    if (selected) {
      selected.notice = {
        tone: "warning",
        message: `Session recovery is incomplete: ${error instanceof Error ? error.message : String(error)}`,
      };
    } else {
      host.setErrorMessage(`Session recovery is incomplete: ${error instanceof Error ? error.message : String(error)}`);
    }
    host.scheduleRender();
    throw error;
  }
}

export function queueSessionRehydration(): void {
  const host = getHydrationHost();
  if (!host.getActiveWorkspaceId() || !host.getApp()) return;
  host.setRehydrationRequested(true);
  if (host.rehydrationPromise()) return;

  let localPromise: Promise<void>;
  localPromise = (async () => {
    let retryDelayMs = 1_000;
    while (host.rehydrationRequested() && host.getActiveWorkspaceId() && host.getApp()) {
      host.setRehydrationRequested(false);
      try {
        await rehydrateActiveSessions();
        retryDelayMs = 1_000;
      } catch (error) {
        if (!host.getApp() || !host.getActiveWorkspaceId()) return;
        host.setRehydrationRequested(true);
        host.noteHydrationFailure(error instanceof Error ? error.message : String(error));
        const jitter = Math.floor(Math.random() * Math.min(500, retryDelayMs / 2));
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs + jitter));
        retryDelayMs = Math.min(30_000, retryDelayMs * 2);
      }
    }
  })().finally(() => {
    if (host.rehydrationPromise() === localPromise) host.setRehydrationPromise(null);
    if (host.rehydrationRequested()) queueSessionRehydration();
  });
  host.setRehydrationPromise(localPromise);
}

export async function hydrateWorkSessionSnapshot(view: WorkSessionViewState): Promise<void> {
  const host = getHydrationHost();
  if (!host.getApp()) return;
  const existing = snapshotHydrations.get(view.workSessionId);
  if (existing) return existing;

  const hydration = (async () => {
    const hydrationStartSeq = view.lastSeq;
    invalidateMissionCapabilities(view);
    view.missionLoading = true;
    view.missionError = undefined;
    host.scheduleRender();
    const snapResult = await callServerToolChecked({
      name: "get_work_session_snapshot",
      arguments: { sessionId: view.workSessionId },
    });
    const snap = getStructuredContent<{
      sessionId: string;
      workspaceSessionId: string;
      status: string;
      completionPolicy?: WorkSessionViewState["completionPolicy"];
      runId?: string;
      lastHeartbeatAt?: string;
      execution?: WorkSessionViewState["execution"];
      reviewLoop?: WorkSessionViewState["reviewLoop"];
      agentPtys?: NonNullable<WorkSessionViewState["agentPtys"]>;
      lastSeq: number;
      recentActivity?: AgentActivityEvent[];
      hasMission: boolean;
      auditCompleteness?: WorkSessionViewState["auditCompleteness"];
      originReturn?: WorkSessionViewState["originReturn"];
      latestSubmission?: {
        submissionId: string;
        submissionNumber: number;
        status: string;
        additions: number;
        removals: number;
        diffSha256?: string;
        reviewEpoch?: number;
        deliveryState?: ReviewSubmissionView["deliveryState"];
        handoffId?: string;
        handoffStatus?: string;
        authorOriginId?: string;
        authorLabel?: string;
        identityAssurance?: string;
      };
      latestFeedback?: { id: string; submissionId?: string; verdict: string; comments?: string; reviewerId?: string };
      missionSummary?: { objective?: string; status?: string; cycleNumber?: number; maxCycles?: number };
      pendingApprovals?: Array<{
        approvalId: string;
        kind?: string;
        title?: string;
        description?: string;
        risk?: string;
        tool?: string;
        path?: string;
        command?: string;
        options?: PolicyApprovalView["options"];
        origin?: PolicyApprovalView["origin"];
        conversationId?: string;
        orphanedAt?: string;
        reattachDeadline?: string;
        liveWaiterCount?: number;
        requestedAt?: string;
        createdAt?: string;
        expiresAt?: string;
        presentation?: PolicyApprovalView["presentation"];
      }>;
      agentMessages?: Array<{ messageId: string; kind: string; author?: string; title?: string; body?: string; status?: string; runId?: string; createdAt?: string; replyId?: string; replyStatus?: string; replyBody?: string; replyDeliveryAttemptNumber?: number; replyDestinationAgentId?: string; replyDestinationAgentName?: string }>;
      reviewerActions?: WorkSessionViewState["reviewerActions"];
      handoffTransfer?: WorkSessionViewState["handoffTransfer"];
    }>(snapResult);
    if (!snap) return;

    const snapshotIsCurrent = snap.lastSeq >= hydrationStartSeq && snap.lastSeq >= view.lastSeq;
    if (snapshotIsCurrent) {
      view.status = snap.status;
      view.completionPolicy = snap.completionPolicy;
      view.runId = snap.runId ?? view.runId;
      view.lastHeartbeatAt = snap.lastHeartbeatAt;
      view.execution = snap.execution;
      view.originReturn = snap.originReturn;
      view.agentPtys = snap.agentPtys ?? [];
      view.reviewLoop = snap.reviewLoop;
      view.auditCompleteness = snap.auditCompleteness;
      view.reviewerActions = snap.reviewerActions;
      view.reviewerActionsStale = false;
      view.handoffTransfer = snap.handoffTransfer;
      if (snap.recentActivity) {
        view.activity = snap.recentActivity.slice(-200);
      }
    }
    view.lastSeq = Math.max(view.lastSeq, snap.lastSeq);
    if (!snapshotIsCurrent) {
      if (snap.hasMission) {
        view.missionLoading = true;
        void refreshMission(view);
      } else {
        view.missionLoading = false;
      }
      host.scheduleRender();
      return;
    }
    view.latestFeedback = snap.latestFeedback;
    if (snap.latestFeedback?.submissionId) {
      view.feedbackStateBySubmission.set(snap.latestFeedback.submissionId, "submitted");
    }
    view.policyApprovals.clear();
    for (const approval of snap.pendingApprovals ?? []) {
      view.policyApprovals.set(approval.approvalId, {
        approvalId: approval.approvalId,
        kind: approval.kind,
        title: approval.title,
        description: approval.description,
        risk: approval.risk,
        tool: approval.tool ?? "tool",
        path: approval.path,
        command: approval.command,
        options: approval.options,
        origin: approval.origin,
        conversationId: approval.conversationId,
        orphanedAt: approval.orphanedAt,
        reattachDeadline: approval.reattachDeadline,
        liveWaiterCount: approval.liveWaiterCount,
        requestedAt: approval.requestedAt,
        createdAt: approval.createdAt,
        expiresAt: approval.expiresAt,
        presentation: approval.presentation,
        presentationUiGeneration: newApprovalUiGeneration(approval.approvalId),
        workSessionId: view.workSessionId,
      });
    }
    view.pendingApprovalCount = view.policyApprovals.size;
    const previousOpenMessageIds = new Set(view.openMessages.keys());
    view.openMessages.clear();
    for (const message of snap.agentMessages ?? []) {
      if (message.status && message.status !== "open") continue;
      if (message.kind !== "clarification_request" && message.kind !== "blocker") continue;
      view.openMessages.set(message.messageId, {
        messageId: message.messageId,
        kind: message.kind,
        author: message.author,
        title: message.title,
        body: message.body,
        status: message.status ?? "open",
        runId: message.runId,
        createdAt: message.createdAt,
        replyId: message.replyId,
        replyStatus: message.replyStatus,
        replyBody: message.replyBody,
        replyDeliveryAttemptNumber: message.replyDeliveryAttemptNumber,
        replyDestinationAgentId: message.replyDestinationAgentId,
        replyDestinationAgentName: message.replyDestinationAgentName,
      });
    }
    view.unresolvedMessageCount = [...view.openMessages.values()].filter((message) => message.status === "open").length;
    for (const messageId of previousOpenMessageIds) {
      if (!view.openMessages.has(messageId)) host.messageMutationOutcomeUnknown.delete(messageId);
    }
    if (snap.latestSubmission) {
      const existingSubmission = view.submissions.get(snap.latestSubmission.submissionId);
      noteSubmission(view, {
        ...existingSubmission,
        submissionId: snap.latestSubmission.submissionId,
        sessionId: view.workSessionId,
        submissionNumber: snap.latestSubmission.submissionNumber,
        reviewEpoch: snap.latestSubmission.reviewEpoch,
        diffSha256: snap.latestSubmission.diffSha256,
        status: snap.latestSubmission.status,
        deliveryState: snap.latestSubmission.deliveryState ?? existingSubmission?.deliveryState,
        handoffId: snap.latestSubmission.handoffId ?? existingSubmission?.handoffId,
        handoffStatus: snap.latestSubmission.handoffStatus ?? existingSubmission?.handoffStatus,
        authorOriginId: snap.latestSubmission.authorOriginId ?? existingSubmission?.authorOriginId,
        authorLabel: snap.latestSubmission.authorLabel ?? existingSubmission?.authorLabel,
        identityAssurance: snap.latestSubmission.identityAssurance ?? existingSubmission?.identityAssurance,
        files: existingSubmission?.files ?? [],
        patch: existingSubmission?.patch ?? "",
        fileCount: existingSubmission?.fileCount ?? 0,
        additions: snap.latestSubmission.additions,
        removals: snap.latestSubmission.removals,
      });
      if (!existingSubmission?.patch) void fetchReviewDiff(view.workSessionId, snap.latestSubmission.submissionId);
    }
    if (snap.hasMission) {
      view.missionLoading = true;
      void refreshMission(view);
    } else {
      view.missionLoading = false;
      view.mission = undefined;
      view.missionCapabilities = undefined;
      view.missionControlsAvailable = undefined;
      view.missionControlsUnavailableReason = undefined;
      view.missionError = undefined;
      view.missionErrorKind = undefined;
    }
    host.scheduleRender();
  })().catch((error) => {
    view.missionLoading = false;
    view.missionError = error instanceof Error ? error.message : String(error);
    host.scheduleRender();
    throw error;
  });
  snapshotHydrations.set(view.workSessionId, hydration);
  try {
    await hydration;
  } finally {
    snapshotHydrations.delete(view.workSessionId);
  }
}

export async function loadHistoricalPendingReviews(): Promise<void> {
  const host = getHydrationHost();
  const workspaceId = host.getActiveWorkspaceId();
  if (!workspaceId || !host.connected() || !host.getApp() || host.historicalPendingReviewsLoaded() || host.historicalPendingReviewsLoading()) return;
  const requestGeneration = ++historicalLoadGeneration;
  host.setHistoricalPendingReviewsLoading(true);
  host.render();
  try {
    const cursor = host.historicalPendingReviewsCursor();
    const result = await callServerToolChecked({
      name: "get_workspace_session_surface",
      arguments: { workspaceId, filter: "stale_pending_review", limit: 100, ...(cursor ? { afterUpdatedAt: cursor.updatedAt, afterSessionId: cursor.sessionId } : {}) },
    });
    if (requestGeneration !== historicalLoadGeneration || host.getActiveWorkspaceId() !== workspaceId) return;
    const surface = getStructuredContent<{ sessions?: WorkspaceSurfaceSession[] }>(result)?.sessions ?? [];
    for (const s of surface) {
      const view = ensureWorkSessionView(s.sessionId, s.workspaceSessionId, s.runId ?? "");
      view.status = s.status;
      view.title = s.title;
      view.submittedBy = s.submittedBy;
      view.updatedAt = s.updatedAt;
      view.lastHeartbeatAt = s.lastHeartbeatAt;
      view.lifecycle = s.lifecycle;
      view.runtimeState = s.runtimeState;
      view.unresolvedMessageCount = s.unresolvedMessageCount;
      view.pendingApprovalCount = s.pendingApprovalCount;
      view.lastSeq = Math.max(view.lastSeq, s.lastSeq);
      view.latestFeedback = s.latestFeedback;
      if (Array.isArray(s.openMessages)) {
        for (const msg of s.openMessages) {
          if (!view.openMessages.has(msg.messageId)) {
            view.openMessages.set(msg.messageId, {
              messageId: msg.messageId,
              kind: msg.kind,
              title: msg.title,
              body: msg.bodyPreview,
              status: "open",
              runId: msg.runId,
              createdAt: msg.createdAt,
            });
          }
        }
      }
      if (s.latestSubmission) {
        noteSubmission(view, {
          submissionId: s.latestSubmission.submissionId,
          sessionId: s.sessionId,
          submissionNumber: s.latestSubmission.submissionNumber,
          reviewEpoch: s.latestSubmission.reviewEpoch,
          diffSha256: s.latestSubmission.diffSha256,
          status: s.latestSubmission.status,
          files: [],
          patch: "",
          fileCount: 0,
          additions: s.latestSubmission.additions,
          removals: s.latestSubmission.removals,
        });
      }
    }
    const last = surface.at(-1);
    if (last) host.setHistoricalPendingReviewsCursor({ updatedAt: last.updatedAt, sessionId: last.sessionId });
    host.setHistoricalPendingReviewsLoaded(surface.length < 100);
    host.setLastSuccessfulHydrationAt(new Date().toISOString());
  } catch (error) {
    if (requestGeneration === historicalLoadGeneration && host.getActiveWorkspaceId() === workspaceId) {
      host.setErrorMessage(`Older reviews could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    if (requestGeneration === historicalLoadGeneration && host.getActiveWorkspaceId() === workspaceId) {
      host.setHistoricalPendingReviewsLoading(false);
      host.render();
    }
  }
}

export async function watchWorkspaceEvents(workspaceId: string, initialSeq: number, generation: number): Promise<void> {
  const host = getHydrationHost();
  let cursor = initialSeq;
  try { await deliverQueuedReviewMessages(); } catch (error) {
    host.noteHydrationFailure(`Review message delivery recovery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  let retryDelayMs = 1_000;
  const MAX_RETRY_DELAY_MS = 30_000;
  while (host.getApp() && host.workspaceWatcherGeneration() === generation && host.getActiveWorkspaceId() === workspaceId) {
    try {
      const result = await callServerToolChecked({
        name: "await_workspace_events",
        arguments: { workspaceId, afterSeq: cursor, timeoutMs: WORKSPACE_EVENT_WAIT_MS },
      });
      if (host.workspaceWatcherGeneration() !== generation || host.getActiveWorkspaceId() !== workspaceId) return;
      retryDelayMs = 1_000;
      const content = getStructuredContent<{
        events: AgentActivityEvent[];
        nextSeq: number;
      }>(result);
      if (!content) continue;
      for (const event of content.events) {
        const targetSessionId = workspaceEventTargetSessionId(event);
        const isApprovalRequested = event.type === "policy.approval_requested"
          || event.type === "approval.requested"
          || event.type === "reviewer.approval_attention.ready";
        if (!workSessionViews.has(targetSessionId)) {
          ensureWorkSessionView(targetSessionId, event.workspaceSessionId ?? workspaceId, "");
          reduceWorkSessionEvent(targetSessionId, event);
          if (isApprovalRequested) {
            queueApprovalRehydration(workspaceId);
            if (targetSessionId === approvalCenterId(workspaceId)) {
              host.surfaceNewDirectApproval(workspaceId, String(event.payload?.approvalId ?? ""));
            }
          }
          queueSessionRehydration();
          continue;
        }
        reduceWorkSessionEvent(targetSessionId, event);
        if (isApprovalRequested) {
          queueApprovalRehydration(workspaceId);
          if (targetSessionId === approvalCenterId(workspaceId)) {
            host.surfaceNewDirectApproval(workspaceId, String(event.payload?.approvalId ?? ""));
          }
        } else if ((event.type === "policy.approval.provided" || event.type === "approval.resolved")
          && targetSessionId === approvalCenterId(workspaceId)) {
          host.maybeRestoreAfterApprovalResolved(workspaceId, String(event.payload?.approvalId ?? "") || undefined);
        } else if (event.type === "policy.approval_decision_committed") {
          // A-005 direct-operation continuation: a decision committed on ANY
          // surface (Workspace App, owner CLI fallback) reconciles the pending
          // card out of the pending list and surfaces the structured resume
          // instruction (approved_pending_retry + approvalResumeId). This is
          // delivery of the continuation signal, not simulated host wake-up.
          const committedApprovalId = String(event.payload?.approvalId ?? "");
          if (committedApprovalId) {
            host.maybeRestoreAfterApprovalResolved(workspaceId, committedApprovalId);
            queueApprovalRehydration(workspaceId);
          }
        }
      }
      cursor = Math.max(cursor, content.nextSeq);
      host.setWorkspaceEventCursor(cursor);
      setWatcherHealth("healthy");
      host.scheduleRender();
    } catch (error) {
      if (host.workspaceWatcherGeneration() !== generation) return;
      const selectionNow = host.getSelectedWorkSessionId();
      const selected = selectionNow ? workSessionViews.get(selectionNow) : undefined;
      if (selected) {
        setWatcherHealth(
          error instanceof Error
            && (/^(ECONN|EHOST|ENET|ETIMEDOUT)/i.test((error as Error & { code?: unknown }).code as string | undefined ?? "")
              || /reconnect|closed|network|transport/i.test(error.message))
            ? "reconnecting"
            : "unavailable",
          error instanceof Error ? error.message : String(error),
        );
        host.scheduleRender();
      }
      host.scheduleRender();
      const jitter = Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs + jitter));
      retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2);
    }
  }
}
