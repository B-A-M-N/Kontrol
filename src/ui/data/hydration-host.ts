/**
 * Shared host interface for UI data hydration and workspace sync.
 * Owned here so feature hydrators and workspace-sync share one explicit
 * host boundary without circular imports.
 */
import type { App } from "@modelcontextprotocol/ext-apps";

export interface HydrationHost {
  getApp(): App | null;
  scheduleRender(): void;
  getActiveWorkspaceId(): string | null;
  getSelectedWorkSessionId(): string | null;
  setSelectedWorkSessionId(v: string | null): void;
  workspaceWatcherGeneration(): number;
  bumpWorkspaceWatcherGeneration(): void;
  workspaceEventCursor(): number;
  setWorkspaceEventCursor(v: number): void;
  rehydrationRequested(): boolean;
  setRehydrationRequested(v: boolean): void;
  rehydrationPromise(): Promise<void> | null;
  setRehydrationPromise(v: Promise<void> | null): void;
  lastSuccessfulHydrationAt(): string | null;
  setLastSuccessfulHydrationAt(v: string | null): void;
  historicalPendingReviewsLoaded(): boolean;
  setHistoricalPendingReviewsLoaded(v: boolean): void;
  historicalPendingReviewsCursor(): { updatedAt: string; sessionId: string } | null;
  setHistoricalPendingReviewsCursor(v: { updatedAt: string; sessionId: string } | null): void;
  historicalPendingReviewsLoading(): boolean;
  setHistoricalPendingReviewsLoading(v: boolean): void;
  approvalRecoveryState(): "healthy" | "recovering" | "degraded" | "forbidden" | "disconnected";
  setApprovalRecoveryState(v: "healthy" | "recovering" | "degraded" | "forbidden" | "disconnected"): void;
  approvalAttentionDelivered: Set<string>;
  setErrorMessage(v: string | null): void;
  render(): void;
  connected(): boolean;
  noteHydrationFailure(message: string): void;
  messageMutationOutcomeUnknown: Set<string>;
  surfaceNewDirectApproval(workspaceId: string, approvalId: string): void;
  maybeRestoreAfterApprovalResolved(workspaceId: string, approvalId?: string): void;
  uiMutationsAllowed(): boolean;
}

const unsetHost: HydrationHost = new Proxy({} as HydrationHost, {
  get(_target, prop) {
    if (prop === "approvalAttentionDelivered" || prop === "messageMutationOutcomeUnknown") return new Set();
    return () => undefined;
  },
});

let host: HydrationHost = unsetHost;

export function getHydrationHost(): HydrationHost {
  return host;
}

export function setHydrationHost(next: HydrationHost): void {
  host = next;
}
