/**
 * Session hydration facade — re-exports the decomposed data hydrators and
 * workspace synchronization coordinator so existing callers keep one import
 * surface while ownership lives in src/ui/data/*.
 */
export { setHydrationHost, type HydrationHost } from "./data/hydration-host.js";
export {
  clearApprovalRecoveryUnavailable,
  markApprovalRecoveryUnavailable,
  mergeAuthoritativeApprovals,
  reconcileAuthoritativeApprovals,
  rehydrateWorkspaceApprovals,
} from "./data/approval-hydrator.js";
export { invalidateMissionCapabilities, refreshMission } from "./data/mission-hydrator.js";
export { fetchReviewDiff } from "./data/review-hydrator.js";
export {
  hydrateWorkSessionSnapshot,
  invalidateHistoricalPendingReviewLoad,
  loadHistoricalPendingReviews,
  queueApprovalRehydration,
  queueSessionRehydration,
  rehydrateActiveSessions,
  watchWorkspaceEvents,
  WORKSPACE_EVENT_WAIT_MS,
  workspaceWatcherHealth,
  type WorkspaceWatcherHealth,
} from "./data/workspace-sync.js";
