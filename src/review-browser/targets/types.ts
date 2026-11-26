import type { DatabaseHandle } from "../../db/client.js";
import type { DispatchOutbox } from "../../dispatch-outbox.js";
import type { PendingRouteActivation } from "../../review-routing/activation-coordinator.js";
import type { BrowserAuthCoordinator } from "../browser-auth-coordinator.js";
import type { BrowserProcessSupervisor } from "../browser-process-supervisor.js";
import type { ReviewerBrowserProfileStore } from "../profile-store.js";
import type { ProviderTurnHandle, WebUiProviderRegistry } from "../provider-driver.js";
import type { BoundReviewerTarget, ReviewerTabBinding } from "../target-binding.js";

export const AUTH_BLOCKED_STATUSES = new Set([
  "login_required",
  "verification_required",
  "identity_provider_rejected",
  "identity_provider_unsupported_browser",
  "session_expired",
  "authentication_handoff_failed",
  "connector_authorization_required",
]);

export const REVIEW_TURN_EVENT = "reviewer.browser_turn.ready";
export const AUTH_SUSPENSION_PREFIX = "review_browser_auth_suspended:";
export const BINDING_SUSPENSION_PREFIX = "reviewer.browser_binding_suspended:";

export interface ReviewTargetCoordinatorDeps {
  database: DatabaseHandle;
  profiles: ReviewerBrowserProfileStore;
  providers: WebUiProviderRegistry;
  supervisor: BrowserProcessSupervisor;
  auth: BrowserAuthCoordinator;
  dispatchOutbox?: DispatchOutbox;
  freshTurnAuthTimeoutMs?: number;
}

export interface TargetStateMaps {
  readonly bindings: Map<string, BoundReviewerTarget>;
  readonly ownedTransientTargets: Map<string, Set<string>>;
  markOwnedTransient(profileId: string, targetId: string): void;
}

export interface ReviewTargetCoordinator {
  clearBindingsForProfile(profileId: string): void;
  clearAllBindings(): void;
  bindConversation(input: {
    profileId: string;
    reviewThreadId: string;
    targetId: string;
    principalId: string;
  }): Promise<ReviewerTabBinding>;
  bindConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
    targetId: string;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }>;
  verifyBoundConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }>;
  requireBindingRecovery(reviewThreadId: string, reason: string): void;
  restoreThread(reviewThreadId: string): Promise<ProviderTurnHandle & { readiness?: { status: "ready" | "generation_active" } }>;
  createFreshTurnTarget(input: {
    profileId: string;
    attemptId: string;
    principalId?: string;
    projectBinding?: {
      id: string;
      webuiProjectKey?: string;
      webuiProjectUrl?: string;
      projectFingerprint?: string;
      contextPolicyVersion: number;
      contextPolicySha256: string;
    };
  }): Promise<ProviderTurnHandle>;
  closeFreshTurnTarget(
    profileId: string,
    targetId: string,
    options?: { attemptId?: string; disposition?: import("../turn-types.js").TargetDisposition; reason?: string },
  ): Promise<boolean>;
}
