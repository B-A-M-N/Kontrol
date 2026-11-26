/**
 * ReviewerBrowserController — thin facade composing five single-owner state
 * machines:
 *   - BrowserProcessSupervisor  (Chrome & manual process handles + profileFlights)
 *   - BrowserAuthCoordinator    (durable manual-auth lifecycle + provider auth)
 *   - ReviewTargetCoordinator   (bindings, bindConversation, restoreThread, fresh targets)
 *   - WebUiProjectBrowserSession (provider-aware Project operations via providers.require)
 *   - BrowserHealthProjector    (read-only health projection)
 */
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type {
  attachExistingOfficialChrome,
  launchManualAuthenticationChrome,
  launchOrReconnectChrome,
} from "./chrome-process.js";
import { createDefaultWebUiProviderRegistry } from "./provider-registry.js";
import type {
  ProviderTurnHandle,
  WebUiBrowserProviderId,
  WebUiProviderRegistry,
} from "./provider-driver.js";
import {
  createReviewerBrowserProfileStore,
  type ReviewerBrowserMode,
  type ReviewerBrowserProfile,
  type ReviewerBrowserProfileStore,
} from "./profile-store.js";
import type { ReviewerTabBinding } from "./target-binding.js";
import type {
  ObservedWebUiProject,
  ObservedWebUiProjectPolicy,
  WebUiProjectBrowserAdapter,
} from "../webui-projects/service.js";
import type { WebUiProjectBinding, WebUiProjectProvider } from "../webui-projects/types.js";
import { createBrowserProcessSupervisor } from "./browser-process-supervisor.js";
import { createBrowserAuthCoordinator } from "./browser-auth-coordinator.js";
import { createReviewTargetCoordinator } from "./review-target-coordinator.js";
import { createWebUiProjectBrowserSession } from "./webui-project-browser-session.js";
import { createBrowserHealthProjector, type BrowserHealthReport } from "./browser-health-projector.js";

export class ManualAuthenticationRequiredError extends Error {
  readonly code = "manual_authentication_required";
  readonly retryable = false;
  readonly requiredAction = "begin_reviewer_browser_auth";
  constructor() {
    super("Sign in through begin_reviewer_browser_auth in ordinary Chrome; controlled-browser login is disabled.");
    this.name = "ManualAuthenticationRequiredError";
  }
}

export interface ReviewerBrowserController {
  profiles: ReviewerBrowserProfileStore;
  providers: WebUiProviderRegistry;
  createProfile(input: { profileId: string; ownerPrincipalId: string; mode?: ReviewerBrowserMode }): ReviewerBrowserProfile;
  startProfile(profileId: string, mode?: ReviewerBrowserMode): Promise<ReviewerBrowserProfile>;
  ensureProfileReady(profileId: string): Promise<ReviewerBrowserProfile>;
  stopProfile(profileId: string): Promise<ReviewerBrowserProfile>;
  switchMode(profileId: string, mode: ReviewerBrowserMode): Promise<ReviewerBrowserProfile>;
  openLoginPage(profileId: string): Promise<{ targetId: string; sessionId: string }>;
  beginManualAuthentication(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{
    profileId: string;
    generation: number;
    browserPid?: number;
    browserProduct: string;
    remoteDebuggingEnabled: false;
    browserLaunchDiagnostic: string;
  }>;
  completeManualAuthentication(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{
    status: "authenticated" | "auth_required" | "auth_blocked";
    reason?: string;
    targets: Array<{ targetId: string; url: string; title: string }>;
  }>;
  bindConversation(input: { profileId: string; reviewThreadId: string; targetId: string; principalId: string }): Promise<ReviewerTabBinding>;
  bindConversationForActivation(input: {
    pendingActivation: import("../review-routing/activation-coordinator.js").PendingRouteActivation;
    targetId: string;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }>;
  verifyBoundConversationForActivation(input: {
    pendingActivation: import("../review-routing/activation-coordinator.js").PendingRouteActivation;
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
    options?: { attemptId?: string; disposition?: import("./turn-types.js").TargetDisposition; reason?: string },
  ): Promise<boolean>;
  inspectWebUiProject(input: { profileId: string; provider?: WebUiProjectProvider; targetId?: string }): Promise<ObservedWebUiProject>;
  createWebUiProject(input: {
    profileId: string;
    provider?: WebUiProjectProvider;
    suggestedTitle: string;
    memoryMode: "project_only";
    managedInstructions: string;
  }): Promise<ObservedWebUiProject>;
  verifyWebUiProject(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<ObservedWebUiProject>;
  verifyWebUiProjectPolicy?(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<ObservedWebUiProjectPolicy>;
  readWebUiProjectInstructions(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<string | undefined>;
  writeWebUiProjectInstructions(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding; instructions: string }): Promise<void>;
  inspectHealth(profileId: string): Promise<BrowserHealthReport>;
  close(): Promise<void>;
}

export function createReviewerBrowserController(input: {
  database: DatabaseHandle;
  stateDir: string;
  dispatchOutbox?: DispatchOutbox;
  providers?: WebUiProviderRegistry;
  chromePath?: string;
  attachUserDataDir?: string;
  environment?: NodeJS.ProcessEnv;
  launchControlled?: typeof launchOrReconnectChrome;
  launchManualAuthentication?: typeof launchManualAuthenticationChrome;
  attachExisting?: typeof attachExistingOfficialChrome;
}): ReviewerBrowserController {
  const profiles = createReviewerBrowserProfileStore(input.database, input.stateDir);
  const providers = input.providers ?? createDefaultWebUiProviderRegistry();

  let targetCoordinator: ReturnType<typeof createReviewTargetCoordinator>;
  const supervisor = createBrowserProcessSupervisor({
    database: input.database,
    profiles,
    chromePath: input.chromePath,
    attachUserDataDir: input.attachUserDataDir,
    environment: input.environment,
    launchControlled: input.launchControlled,
    launchManualAuthentication: input.launchManualAuthentication,
    attachExisting: input.attachExisting,
    onProfileStopped: (profileId) => targetCoordinator?.clearBindingsForProfile(profileId),
  });

  const auth = createBrowserAuthCoordinator({
    profiles,
    providers,
    supervisor,
    dispatchOutbox: input.dispatchOutbox,
  });

  targetCoordinator = createReviewTargetCoordinator({
    database: input.database,
    profiles,
    providers,
    supervisor,
    auth,
    dispatchOutbox: input.dispatchOutbox,
  });

  const projectSession = createWebUiProjectBrowserSession({
    profiles,
    providers,
    supervisor,
  });

  const healthProjector = createBrowserHealthProjector({
    database: input.database,
    profiles,
    supervisor,
  });

  return {
    profiles,
    providers,
    createProfile: ({ profileId, ownerPrincipalId, mode }) => profiles.create({ id: profileId, ownerPrincipalId, mode }),
    startProfile: supervisor.startProfile,
    ensureProfileReady: supervisor.ensureProfileReady,
    stopProfile: supervisor.stopProfile,
    switchMode: supervisor.switchMode,
    async openLoginPage() {
      throw new ManualAuthenticationRequiredError();
    },
    beginManualAuthentication: auth.beginManualAuthentication,
    completeManualAuthentication: auth.completeManualAuthentication,
    bindConversation: targetCoordinator.bindConversation,
    bindConversationForActivation: targetCoordinator.bindConversationForActivation,
    verifyBoundConversationForActivation: targetCoordinator.verifyBoundConversationForActivation,
    requireBindingRecovery: targetCoordinator.requireBindingRecovery,
    restoreThread: targetCoordinator.restoreThread,
    createFreshTurnTarget: targetCoordinator.createFreshTurnTarget,
    closeFreshTurnTarget: targetCoordinator.closeFreshTurnTarget,
    inspectWebUiProject: projectSession.inspectWebUiProject,
    createWebUiProject: projectSession.createWebUiProject,
    verifyWebUiProject: projectSession.verifyWebUiProject,
    verifyWebUiProjectPolicy: projectSession.verifyWebUiProjectPolicy,
    readWebUiProjectInstructions: projectSession.readWebUiProjectInstructions,
    writeWebUiProjectInstructions: projectSession.writeWebUiProjectInstructions,
    inspectHealth: healthProjector.inspectHealth,
    async close() {
      await supervisor.close();
      targetCoordinator.clearAllBindings();
    },
  };
}

/**
 * Production provider-aware WebUiProjectBrowserAdapter backed by
 * ReviewerBrowserController (never exposes raw CDP outside the browser subsystem).
 */
export function createWebUiProjectBrowserAdapter(
  controller: ReviewerBrowserController,
): WebUiProjectBrowserAdapter {
  return {
    inspectTargetProject: (input) => controller.inspectWebUiProject(input),
    createProject: (input) => controller.createWebUiProject(input),
    verifyProject: (input) => controller.verifyWebUiProject(input),
    verifyProjectPolicy: controller.verifyWebUiProjectPolicy
      ? (input) => controller.verifyWebUiProjectPolicy!(input)
      : undefined,
    readProjectInstructions: (input) => controller.readWebUiProjectInstructions(input),
    writeProjectInstructions: (input) => controller.writeWebUiProjectInstructions(input),
  };
}
