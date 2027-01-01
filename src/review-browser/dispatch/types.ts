import type { DispatchOutbox, DispatchOutboxEvent, OutboxClaim } from "../../dispatch-outbox.js";
import type { ReviewerBrowserController } from "../browser-controller.js";
import type { ReviewerJobClaim, ReviewerJobStore } from "../../review-thread/reviewer-job-store.js";

export const REVIEW_TURN_EVENT = "reviewer.browser_turn.ready";
export const DISPATCH_LEASE_MS = 30 * 60_000;
export const DISPATCH_RENEW_INTERVAL_MS = 5 * 60_000;
export const MAX_INFLIGHT_TURNS = 4;

export interface ReviewerTurnDispatcher {
  start(): void;
  stopAndDrain(): Promise<void>;
  drainOnce(): Promise<void>;
}

export interface ReviewerTurnDispatcherInput {
  outbox: DispatchOutbox;
  jobs: ReviewerJobStore;
  browser: ReviewerBrowserController;
  drainTimeoutMs?: number;
  /** Interval between generation supervision polls (default 30s). */
  observeIntervalMs?: number;
  /** Per-phase ceiling for generation supervision (default 30min). */
  generationDeadlineMs?: number;
  hasRequiredToolSurface?: (protocol: string, workSessionId: string) => boolean;
  checkToolSurfaceAssurance?: (
    protocol: string,
    workSessionId: string,
  ) => "qualified" | "discovered_current" | "incompatible" | "unknown";
  requireQualifiedToolSurface?: boolean;
  isQualificationFixtureWorkSession?: (workSessionId: string) => boolean;
  /** K166-33: Refuse browser review turn execution for admission-quarantined sessions. */
  checkAdmissionEligibility?: (workSessionId: string) => { allowed: true } | { allowed: false; reason: string; detail: string };
  maxConcurrentPerProfile?: number;
  /** Optional composer hydration timeout passed to provider draft preparation. */
  composerHydrationTimeoutMs?: number;
}

export interface ActiveTurnState {
  claim: ReviewerJobClaim;
  profileId: string;
  generation: number;
  draftPrepared: boolean;
  crossedDispatchBoundary: boolean;
  shutdownPersisted: boolean;
  eventClaim: OutboxClaim;
}

export function claimOf(event: DispatchOutboxEvent): OutboxClaim {
  return {
    eventId: event.id,
    claimOwner: event.claimedBy ?? "",
    claimToken: event.claimToken ?? "",
  };
}
