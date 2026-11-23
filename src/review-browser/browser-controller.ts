import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewRoutes, reviewThreads, reviewBrowserTurns, reviewThreadMessages, webuiProjectBindings } from "../db/schema.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import { attachExistingOfficialChrome, inspectChromeProfileOwner, inspectOwnedProcess, launchManualAuthenticationChrome, launchOrReconnectChrome, type ManualChromeAuthentication, type OwnedChrome } from "./chrome-process.js";
import { BrowserReadinessError } from "./chatgpt-page-driver.js";
import { createChatGptProjectDriver } from "./chatgpt-project-driver.js";
import { createDefaultWebUiProviderRegistry } from "./provider-registry.js";
import type { ProviderBrowserContext, ProviderTurnHandle, WebUiBrowserProviderId, WebUiProviderRegistry } from "./provider-driver.js";
import type { BrowserReadiness } from "./chatgpt-page-driver.js";
import { createReviewerBrowserProfileStore, type ReviewerBrowserAuthState, type ReviewerBrowserMode, type ReviewerBrowserProfile, type ReviewerBrowserProfileStore } from "./profile-store.js";
import { discoverReviewerTargets, ReviewerTargetError, type BoundReviewerTarget, type ReviewerTabBinding } from "./target-binding.js";
import type { ObservedWebUiProject, ObservedWebUiProjectPolicy, WebUiProjectBrowserAdapter } from "../webui-projects/service.js";
import { extractManagedProjectContextBlock } from "../webui-projects/context-policy.js";
import type { WebUiProjectBinding } from "../webui-projects/types.js";

const LIVE_DISPATCH_STATES = ["leased", "browser_ready", "dispatching", "model_generating"];
const AUTH_BLOCKED_STATUSES = new Set(["login_required", "verification_required", "identity_provider_rejected", "identity_provider_unsupported_browser", "session_expired", "authentication_handoff_failed", "connector_authorization_required"]);
const REVIEW_TURN_EVENT = "reviewer.browser_turn.ready";
const AUTH_SUSPENSION_PREFIX = "review_browser_auth_suspended:";
const BINDING_SUSPENSION_PREFIX = "reviewer.browser_binding_suspended:";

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
  /** P0.23: Ensure a live browser process exists for profileId, restarting/attaching if DB says ready but process is absent. */
  ensureProfileReady(profileId: string): Promise<ReviewerBrowserProfile>;
  stopProfile(profileId: string): Promise<ReviewerBrowserProfile>;
  switchMode(profileId: string, mode: ReviewerBrowserMode): Promise<ReviewerBrowserProfile>;
  openLoginPage(profileId: string): Promise<{ targetId: string; sessionId: string }>;
  beginManualAuthentication(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{ profileId: string; generation: number; browserPid?: number; browserProduct: string; remoteDebuggingEnabled: false; browserLaunchDiagnostic: string }>;
  completeManualAuthentication(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{ status: "authenticated" | "auth_required" | "auth_blocked"; reason?: string; targets: Array<{ targetId: string; url: string; title: string }> }>;
  bindConversation(input: { profileId: string; reviewThreadId: string; targetId: string; principalId: string }): Promise<ReviewerTabBinding>;
  requireBindingRecovery(reviewThreadId: string, reason: string): void;
  restoreThread(reviewThreadId: string): Promise<ProviderTurnHandle & { readiness?: { status: "ready" | "generation_active" } }>;
  /** Provision a provider-selected tab owned by one browser-turn attempt (not the durable thread). */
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
  /** Close a fresh tab ONLY after authoritative durable settlement (never on uncertain/blocked outcomes). */
  closeFreshTurnTarget(profileId: string, targetId: string): Promise<boolean>;
  /** P0.2: High-level ChatGPT Project operations executed through profile ownership & runProfileFlight. */
  inspectWebUiProject(input: { profileId: string; targetId?: string }): Promise<ObservedWebUiProject>;
  createWebUiProject(input: { profileId: string; suggestedTitle: string; memoryMode: "project_only"; managedInstructions: string }): Promise<ObservedWebUiProject>;
  verifyWebUiProject(input: { profileId: string; binding: WebUiProjectBinding }): Promise<ObservedWebUiProject>;
  /** Live exact-turn Project-policy verification (key, private sharing, isolation, account identity, AND managed instructions SHA) on a temporary target that is closed before conversation creation/restoration. */
  verifyWebUiProjectPolicy?(input: { profileId: string; binding: WebUiProjectBinding }): Promise<ObservedWebUiProjectPolicy>;
  readWebUiProjectInstructions(input: { profileId: string; binding: WebUiProjectBinding }): Promise<string | undefined>;
  writeWebUiProjectInstructions(input: { profileId: string; binding: WebUiProjectBinding; instructions: string }): Promise<void>;
  inspectHealth(profileId: string): Promise<{
    browserProcess: "running" | "manual_authentication" | "ownership_unknown" | "not_attached" | "stopped";
    cdpConnection: "connected" | "disconnected" | "disabled" | "not_attached";
    authState: string;
    lastVerifiedAt?: string;
    browserProduct?: string;
    remoteDebuggingEnabled?: boolean;
    browserLaunchDiagnostic?: string;
    bindings: { bound: number; recoveryRequired: number; other: number };
    dispatch: { queued: number; active: number; uncertain: number; blocked: number };
  }>;
  close(): Promise<void>;
}

export function createReviewerBrowserController(input: {
  database: DatabaseHandle;
  stateDir: string;
  dispatchOutbox?: DispatchOutbox;
  providers?: WebUiProviderRegistry;
  chromePath?: string;
  /** Optional user-data-dir of an already-running user-owned official Chrome with loopback DevToolsActivePort (detach-only, opens background tabs only). */
  attachUserDataDir?: string;
  environment?: NodeJS.ProcessEnv;
  launchControlled?: typeof launchOrReconnectChrome;
  launchManualAuthentication?: typeof launchManualAuthenticationChrome;
  attachExisting?: typeof attachExistingOfficialChrome;
}): ReviewerBrowserController {
  const profiles = createReviewerBrowserProfileStore(input.database, input.stateDir);
  const providers = input.providers ?? createDefaultWebUiProviderRegistry();
  const processes = new Map<string, OwnedChrome>();
  const manualProcesses = new Map<string, ManualChromeAuthentication>();
  const manualAuthProviders = new Map<string, WebUiBrowserProviderId>();
  const bindings = new Map<string, BoundReviewerTarget>();
  const profileFlights = new Map<string, { operation: string; promise: Promise<unknown> }>();

  function matchesProviderOrigin(targetUrl: string, startUrl: string): boolean {
    try {
      const target = new URL(targetUrl);
      const expected = new URL(startUrl);
      if (target.protocol !== expected.protocol) return false;
      const targetHost = target.hostname.toLowerCase();
      const expectedHost = expected.hostname.toLowerCase();
      return targetHost === expectedHost || targetHost.endsWith(`.${expectedHost}`);
    } catch {
      return false;
    }
  }

  function recordProviderAuthObservation(
    profileId: string,
    provider: WebUiBrowserProviderId,
    authState: ReviewerBrowserAuthState,
    verified = false,
  ): void {
    profiles.upsertProviderAuth({
      profileId,
      provider,
      authState,
      incrementRevision: false,
      verified,
    });
  }
  const launchControlled = input.launchControlled ?? launchOrReconnectChrome;
  const launchManual = input.launchManualAuthentication ?? launchManualAuthenticationChrome;
  const attachExisting = input.attachExisting ?? attachExistingOfficialChrome;
  const attachUserDataDir = input.attachUserDataDir?.trim() || undefined;
  const activeForProfile = (profileId: string): number => input.database.db.select({ id: reviewBrowserTurns.id })
    .from(reviewBrowserTurns).where(and(eq(reviewBrowserTurns.profileId, profileId), inArray(reviewBrowserTurns.state, LIVE_DISPATCH_STATES))).all().length;

  async function observeChromeProfileOwner(profileDirectory: string) {
    let observation = await inspectChromeProfileOwner(profileDirectory);
    for (let attempt = 0; observation.status === "unknown" && attempt < 4; attempt += 1) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      observation = await inspectChromeProfileOwner(profileDirectory);
    }
    return observation;
  }

  async function startProfileOnce(profileId: string, mode?: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    const current = profiles.get(profileId);
    if (!current) throw new Error("Reviewer browser profile is not registered.");
    if (manualProcesses.has(profileId)) throw new Error("Manual authentication owns this profile; complete or stop that handoff first.");
    if (["manual_auth_in_progress", "handoff_pending"].includes(current.authState)) {
      throw new Error("A durable manual-auth handoff is unresolved; call complete_reviewer_browser_auth to reconcile it before starting controlled Chrome.");
    }
    const requestedMode = mode ?? current.mode;
    const existing = processes.get(profileId);
    if (existing) {
      if (current.mode === requestedMode) return current;
      return switchModeOnce(profileId, requestedMode);
    }
    const starting = profiles.transition({ profileId, expectedGeneration: current.generation, status: "starting", mode: requestedMode });
    try {
      const chrome = attachUserDataDir
        ? await attachExisting({
            userDataDir: attachUserDataDir,
            generation: starting.generation,
          })
        : await launchControlled({
            profileDirectory: await profiles.profileDirectory(profileId),
            generation: starting.generation,
            mode: requestedMode,
            chromePath: input.chromePath,
            environment: input.environment,
          });
      processes.set(profileId, chrome);
      const ready = profiles.transition({
        profileId, expectedGeneration: starting.generation, status: "ready", mode: requestedMode,
        browserReady: true,
        browserLaunch: {
          product: chrome.launchDiagnostics.product,
          remoteDebuggingEnabled: chrome.launchDiagnostics.remoteDebuggingEnabled,
          diagnostic: chrome.launchDiagnostics.stderr,
        },
      });
      return ready;
    } catch (error) {
      const failed = profiles.get(profileId);
      if (failed?.generation === starting.generation) profiles.transition({ profileId, expectedGeneration: starting.generation, status: "blocked" });
      throw error;
    }
  }

  function runProfileFlight<T>(profileId: string, operationKey: string, operation: () => Promise<T>): Promise<T> {
    const flight = profileFlights.get(profileId);
    if (flight) {
      if (flight.operation !== operationKey) return Promise.reject(new Error("A reviewer browser profile operation is already running; wait for that generation to finish."));
      return flight.promise as Promise<T>;
    }
    const promise = operation().finally(() => {
      if (profileFlights.get(profileId)?.promise === promise) profileFlights.delete(profileId);
    });
    profileFlights.set(profileId, { operation: operationKey, promise });
    return promise;
  }

  function startProfile(profileId: string, mode?: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    const current = profiles.get(profileId);
    if (!current) return Promise.reject(new Error("Reviewer browser profile is not registered."));
    const requestedMode = mode ?? current.mode;
    return runProfileFlight(profileId, `mode:${requestedMode}`, () => startProfileOnce(profileId, requestedMode));
  }

  async function stopProfileOnce(profileId: string): Promise<ReviewerBrowserProfile> {
    const current = profiles.get(profileId);
    if (!current) throw new Error("Reviewer browser profile is not registered.");
    if (activeForProfile(profileId)) throw new Error("A browser dispatch is still running; wait for it to finish or become explicitly uncertain before stopping Chromium.");
    const manual = manualProcesses.get(profileId);
    if (!manual && current.manualAuthPid) {
      const owner = await inspectOwnedProcess({
        pid: current.manualAuthPid,
        processStartIdentity: current.manualAuthProcessStartIdentity,
        bootIdentity: current.manualAuthBootIdentity,
      });
      if (owner === "same" || owner === "unknown") {
        throw new Error("Manual Chrome ownership is live or ambiguous; close that browser and complete the authentication handoff before stopping the profile.");
      }
    }
    if (manual) {
      const closed = await manual.close();
      if (!closed) throw new Error("Manual Chrome is still shutting down; retry after it exits.");
      manualProcesses.delete(profileId);
    }
    const chrome = processes.get(profileId);
    if (chrome) {
      await chrome.close();
      processes.delete(profileId);
    }
    for (const [threadId, target] of bindings) {
      const thread = input.database.db.select().from(reviewThreads).where(eq(reviewThreads.id, threadId)).get();
      if (thread?.browserProfileId === profileId) bindings.delete(threadId);
    }
    const latest = profiles.get(profileId)!;
    if (latest.status === "stopped") return latest;
    return profiles.transition({
      profileId, expectedGeneration: latest.generation, status: "stopped",
      ...(manual || current.manualAuthPid ? { authState: "manual_auth_required" as const, clearManualAuthOwner: true } : {}),
    });
  }

  async function switchModeOnce(profileId: string, mode: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    const current = profiles.get(profileId);
    if (!current) throw new Error("Reviewer browser profile is not registered.");
    if (manualProcesses.has(profileId)) throw new Error("Manual authentication owns this profile; complete or stop that handoff first.");
    if (current.mode === mode && processes.has(profileId)) return current;
    if (activeForProfile(profileId)) throw new Error("Cannot switch headed/headless mode while a browser dispatch is running.");
    const chrome = processes.get(profileId);
    if (chrome) {
      await chrome.close();
      processes.delete(profileId);
    }
    const stopped = profiles.get(profileId)!;
    if (stopped.status !== "stopped") profiles.transition({ profileId, expectedGeneration: stopped.generation, status: "stopped" });
    return startProfileOnce(profileId, mode);
  }

  function switchMode(profileId: string, mode: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    if (!profiles.get(profileId)) return Promise.reject(new Error("Reviewer browser profile is not registered."));
    return runProfileFlight(profileId, `mode:${mode}`, () => switchModeOnce(profileId, mode));
  }

  function stopProfile(profileId: string): Promise<ReviewerBrowserProfile> {
    return runProfileFlight(profileId, "stop", () => stopProfileOnce(profileId));
  }

  async function openLoginPage(profileId: string): Promise<{ targetId: string; sessionId: string }> {
    if (!profiles.get(profileId)) throw new Error("Reviewer browser profile is not registered.");
    throw new ManualAuthenticationRequiredError();
  }

  async function beginManualAuthenticationOnce(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{ profileId: string; generation: number; browserPid?: number; browserProduct: string; remoteDebuggingEnabled: false; browserLaunchDiagnostic: string }> {
    const normProvider = (options?.provider?.trim().toLowerCase() || "chatgpt") as WebUiBrowserProviderId;
    const authDriver = providers.require(normProvider);
    let profile = profiles.get(profileId);
    if (!profile) throw new Error("Reviewer browser profile is not registered.");
    if (attachUserDataDir) {
      throw new Error("Attached-Chrome mode is configured; sign in directly in your open Chrome window and call complete_reviewer_browser_auth instead of launching a second Chrome window.");
    }
    if (manualProcesses.has(profileId)) throw new Error("Manual authentication is already running for this reviewer profile.");
    if (["manual_auth_in_progress", "handoff_pending"].includes(profile.authState)) {
      throw new Error("A durable manual-auth handoff is unresolved; complete or reconcile it before beginning another handoff.");
    }
    if (activeForProfile(profileId)) throw new Error("An active browser dispatch must finish or become recoverable before authentication mode can change.");
    const currentChrome = processes.get(profileId);
    if (currentChrome) {
      await currentChrome.close();
      processes.delete(profileId);
    }
    const current = profiles.get(profileId)!;
    const starting = profiles.transition({ profileId, expectedGeneration: current.generation, status: "starting", mode: "headed", authState: "manual_auth_in_progress", clearManualAuthOwner: true });
    manualAuthProviders.set(profileId, normProvider);
    try {
      const profileDirectory = await profiles.profileDirectory(profileId);
      const manual = await launchManual({
        profileDirectory,
        generation: starting.generation,
        chromePath: input.chromePath,
        environment: input.environment,
        startUrl: authDriver.authenticationStartUrl(),
      });
      manualProcesses.set(profileId, manual);
      const launchDiagnostic = manual.launchDiagnostic();
      const inProgress = profiles.transition({
        profileId, expectedGeneration: starting.generation, status: "login_required", authState: "manual_auth_in_progress", mode: "headed",
        ...(manual.browserPid ? { manualAuthOwner: {
          pid: manual.browserPid, generation: starting.generation,
          processStartIdentity: manual.processStartIdentity, bootIdentity: manual.bootIdentity,
        } } : {}),
        browserLaunch: { product: manual.browserProduct, remoteDebuggingEnabled: false, diagnostic: launchDiagnostic },
      });
      return {
        profileId, generation: inProgress.generation,
        ...(manual.browserPid ? { browserPid: manual.browserPid } : {}),
        browserProduct: manual.browserProduct,
        remoteDebuggingEnabled: false,
        browserLaunchDiagnostic: launchDiagnostic,
      };
    } catch (error) {
      manualAuthProviders.delete(profileId);
      const latest = profiles.get(profileId);
      if (latest?.generation === starting.generation) {
        recordProviderAuthObservation(profileId, normProvider, "auth_blocked", false);
        const restoredLegacy = normProvider === "chatgpt"
          ? "auth_blocked"
          : (profiles.getProviderAuth(profileId, "chatgpt")?.authState ?? "unknown");
        profiles.transition({
          profileId, expectedGeneration: starting.generation,
          status: normProvider === "chatgpt" ? "blocked" : "stopped",
          authState: restoredLegacy,
        });
      }
      throw error;
    }
  }

  function beginManualAuthentication(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{ profileId: string; generation: number; browserPid?: number; browserProduct: string; remoteDebuggingEnabled: false; browserLaunchDiagnostic: string }> {
    return runProfileFlight(profileId, "manual-auth:start", () => beginManualAuthenticationOnce(profileId, options));
  }

  async function completeManualAuthenticationOnce(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{ status: "authenticated" | "auth_required" | "auth_blocked"; reason?: string; targets: Array<{ targetId: string; url: string; title: string }> }> {
    const normProvider = (options?.provider?.trim().toLowerCase() || manualAuthProviders.get(profileId) || "chatgpt") as WebUiBrowserProviderId;
    const authDriver = providers.require(normProvider);
    const manual = manualProcesses.get(profileId);
    let profile = profiles.get(profileId);
    if (!profile) throw new Error("Reviewer browser profile is not registered.");
    if (manual) {
      if (!manual.hasExited()) {
        profiles.transition({ profileId, expectedGeneration: profile.generation, status: "login_required", authState: "handoff_pending" });
        return { status: "auth_required", reason: "close_all_chrome_windows_before_handoff", targets: [] };
      }
      try { await manual.releaseAfterExit(); }
      catch (error) {
        profiles.transition({ profileId, expectedGeneration: profile.generation, status: "login_required", authState: "handoff_pending" });
        return { status: "auth_required", reason: error instanceof Error ? error.message.slice(0, 240) : "profile_still_owned", targets: [] };
      }
      manualProcesses.delete(profileId);
    } else if (!attachUserDataDir) {
      if (!["manual_auth_in_progress", "handoff_pending"].includes(profile.authState)) {
        throw new Error("No durable manual authentication handoff can be reconciled for this profile.");
      }
      if (profile.manualAuthPid) {
        if (profile.manualAuthGeneration !== profile.generation) {
          profiles.transition({ profileId, expectedGeneration: profile.generation, status: "login_required", authState: "handoff_pending" });
          return { status: "auth_required", reason: "manual_browser_owner_unverified", targets: [] };
        }
        const ownership = await inspectOwnedProcess({
          pid: profile.manualAuthPid,
          processStartIdentity: profile.manualAuthProcessStartIdentity,
          bootIdentity: profile.manualAuthBootIdentity,
        });
        if (ownership === "same") {
          profiles.transition({ profileId, expectedGeneration: profile.generation, status: "login_required", authState: "handoff_pending" });
          return { status: "auth_required", reason: "close_all_chrome_windows_before_handoff", targets: [] };
        }
        if (ownership === "unknown") {
          profiles.transition({ profileId, expectedGeneration: profile.generation, status: "login_required", authState: "handoff_pending" });
          return { status: "auth_required", reason: "manual_browser_owner_unverified", targets: [] };
        }
      }
      // The controller may have crashed after Chrome acquired the profile but
      // before its PID was persisted. Reconcile Chrome's own singleton lock
      // before starting a CDP-controlled generation.
      const profileDirectory = await profiles.profileDirectory(profileId);
      const profileOwner = await observeChromeProfileOwner(profileDirectory);
      if (profileOwner.status === "unknown") {
        profiles.transition({ profileId, expectedGeneration: profile.generation, status: "login_required", authState: "handoff_pending" });
        return { status: "auth_required", reason: "manual_browser_owner_unverified", targets: [] };
      }
      if (profileOwner.status === "owned" && profileOwner.pid && !profileOwner.remoteDebuggingEnabled) {
        profiles.transition({
          profileId, expectedGeneration: profile.generation, status: "login_required", authState: "handoff_pending",
          manualAuthOwner: { pid: profileOwner.pid, generation: profile.generation,
            processStartIdentity: profileOwner.processStartIdentity, bootIdentity: profileOwner.bootIdentity },
        });
        return { status: "auth_required", reason: "close_all_chrome_windows_before_handoff", targets: [] };
      }
      // A surviving loopback-CDP generation can be safely reattached by the
      // normal exclusive controller lock and then subjected to a fresh auth
      // observation. An ordinary non-CDP Chrome owner above must never be
      // attached to or launched over.
    }
    const starting = profiles.transition({ profileId, expectedGeneration: profile.generation, status: "starting", mode: "headed", authState: "handoff_pending", clearManualAuthOwner: true });
    try {
      let chrome = processes.get(profileId);
      if (chrome && attachUserDataDir) {
        const alive = await chrome.cdp.send<Record<string, unknown>>("Browser.getVersion", {}, undefined, 2_000)
          .then((v) => typeof v.product === "string")
          .catch(() => false);
        if (!alive) {
          await chrome.detach().catch(() => undefined);
          processes.delete(profileId);
          chrome = undefined;
        }
      }
      if (!chrome) {
        chrome = attachUserDataDir
          ? await attachExisting({ userDataDir: attachUserDataDir, generation: starting.generation })
          : await launchControlled({ profileDirectory: await profiles.profileDirectory(profileId), generation: starting.generation, mode: "headed", chromePath: input.chromePath, environment: input.environment });
        processes.set(profileId, chrome);
      }
      profile = profiles.transition({
        profileId, expectedGeneration: starting.generation, status: "ready", mode: "headed", authState: "handoff_pending",
        browserReady: true, browserLaunch: {
          product: chrome.launchDiagnostics.product,
          remoteDebuggingEnabled: chrome.launchDiagnostics.remoteDebuggingEnabled,
          diagnostic: chrome.launchDiagnostics.stderr,
        },
      });
      const startUrl = authDriver.authenticationStartUrl();
      let listed = await chrome.cdp.send<{ targetInfos?: Array<{ targetId: string; type: string; url: string; title?: string }> }>("Target.getTargets");
      let candidates = (listed.targetInfos ?? []).filter((target) => target.type === "page" && matchesProviderOrigin(target.url, startUrl));
      let identityProviderRedirect = false;
      let navigationUnconfirmed = false;
      let diagnosticTargetId: string | undefined;
      if (candidates.length === 0) {
        // Chrome does not promise to restore the manually used tab. Create one
        // bounded diagnostic tab (in the background when attached to an existing
        // browser so we never steal focus or pop a window) and inspect its
        // actual destination; never automate credentials or follow an IdP challenge.
        const created = await chrome.cdp.send<{ targetId?: string }>("Target.createTarget", {
          url: startUrl,
          ...(chrome.attachedExternal ? { background: true } : {}),
        });
        if (!created.targetId) throw new Error(`Could not open a diagnostic ${normProvider} tab after browser handoff.`);
        diagnosticTargetId = created.targetId;
        const deadline = Date.now() + 10_000;
        let diagnostic: { targetId: string; type: string; url: string; title?: string } | undefined;
        let priorUrl = "";
        let stableUrlReads = 0;
        while (Date.now() < deadline) {
          listed = await chrome.cdp.send("Target.getTargets");
          diagnostic = (listed.targetInfos ?? []).find((target) => target.targetId === created.targetId && target.type === "page");
          const settledCandidate = diagnostic?.url && diagnostic.url !== "about:blank" && !diagnostic.url.startsWith("chrome://newtab");
          if (diagnostic && settledCandidate && diagnostic.url === priorUrl) stableUrlReads += 1;
          else stableUrlReads = 0;
          priorUrl = diagnostic?.url ?? "";
          if (stableUrlReads >= 3) break;
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
        }
        if (!diagnostic || diagnostic.url === "about:blank" || diagnostic.url.startsWith("chrome://newtab")) navigationUnconfirmed = true;
        else {
          try { new URL(diagnostic.url); } catch { navigationUnconfirmed = true; }
          if (/^https:\/\/accounts\.google\.com\//i.test(diagnostic.url) && normProvider === "chatgpt") {
            identityProviderRedirect = true;
          }
          candidates = [diagnostic].filter((target) => matchesProviderOrigin(target.url, startUrl));
        }
      }
      let authenticated = false;
      let blocked = false;
      let unsupportedBrowser = false;
      let observedAccountSha: string | undefined;
      for (const target of candidates) {
        let sessionId: string | undefined;
        try {
          const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true });
          sessionId = attached.sessionId;
          if (!sessionId) continue;
          await chrome.cdp.send("Runtime.enable", {}, sessionId);
          const authObs = await authDriver.inspectAuthentication({
            context: {
              profileId,
              browserGeneration: profile.generation,
              cdp: chrome.cdp,
              targetId: target.targetId,
              sessionId,
            },
          });
          if (authObs.identityProviderRedirect) identityProviderRedirect = true;
          if (authObs.navigationUnconfirmed) navigationUnconfirmed = true;
          if (authObs.state === "verification_required" || authObs.state === "auth_blocked") blocked = true;
          if (authObs.unsupportedBrowser) { blocked = true; unsupportedBrowser = true; }
          if (authObs.state === "authenticated") {
            authenticated = true;
            if (authObs.accountIdentityAssurance === "verified" && authObs.accountIdentitySha256) {
              observedAccountSha = authObs.accountIdentitySha256;
            }
          }
        } catch { /* classify from another visible provider tab if one exists */ }
        finally { if (sessionId) await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined); }
      }
      if (diagnosticTargetId && chrome.attachedExternal) {
        await chrome.cdp.send("Target.closeTarget", { targetId: diagnosticTargetId }).catch(() => undefined);
      }
      const targets = candidates
        .filter((candidate) => !(diagnosticTargetId && chrome.attachedExternal && candidate.targetId === diagnosticTargetId))
        .map(({ targetId, url, title }) => ({ targetId, url: url.slice(0, 500), title: (title ?? "").slice(0, 160) }));
      manualAuthProviders.delete(profileId);
      if (authenticated) {
        // Atomically increment provider-scoped auth_revision and commit authenticated state under generation CAS.
        const authedProvider = profiles.completeProviderAuthentication({
          profileId,
          provider: normProvider,
          expectedBrowserGeneration: profile.generation,
        });
        if (observedAccountSha) {
          try {
            profiles.recordProviderAccountIdentity({
              profileId,
              provider: normProvider,
              expectedBrowserGeneration: profile.generation,
              expectedProviderAuthRevision: authedProvider.authRevision,
              accountIdentitySha256: observedAccountSha,
              assurance: "verified",
            });
          } catch { /* best-effort under CAS */ }
        }
        input.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profileId, AUTH_SUSPENSION_PREFIX);
        return { status: "authenticated", targets };
      }
      const reason = blocked
        ? unsupportedBrowser ? "identity_provider_unsupported_browser_after_handoff" : "verification_required_after_browser_handoff"
        : identityProviderRedirect ? "identity_provider_rejected_after_handoff"
          : navigationUnconfirmed ? "navigation_unconfirmed_after_browser_handoff"
            : candidates.length ? `${normProvider}_session_not_authenticated_after_browser_handoff` : `no_${normProvider}_tab_after_browser_handoff`;
      const authBlocked = blocked || identityProviderRedirect;
      const nextProviderAuthState: ReviewerBrowserAuthState = authBlocked ? "auth_blocked" : "manual_auth_required";
      recordProviderAuthObservation(profileId, normProvider, nextProviderAuthState, false);
      if (normProvider === "chatgpt") {
        profiles.transition({
          profileId, expectedGeneration: profile.generation,
          status: authBlocked ? "blocked" : "login_required",
          authState: nextProviderAuthState,
          clearManualAuthOwner: true,
        });
      } else {
        // Keep physical browser ready and preserve ChatGPT's provider auth row untouched.
        const chatgptAuthState = profiles.getProviderAuth(profileId, "chatgpt")?.authState ?? "unknown";
        profiles.transition({
          profileId, expectedGeneration: profile.generation,
          status: "ready",
          authState: chatgptAuthState,
          clearManualAuthOwner: true,
        });
      }
      return { status: authBlocked ? "auth_blocked" : "auth_required", reason, targets };
    } catch (error) {
      manualAuthProviders.delete(profileId);
      const latest = profiles.get(profileId);
      recordProviderAuthObservation(profileId, normProvider, "auth_blocked", false);
      if (latest) {
        const legacyAuthState = normProvider === "chatgpt"
          ? "auth_blocked"
          : (profiles.getProviderAuth(profileId, "chatgpt")?.authState ?? "unknown");
        profiles.transition({
          profileId, expectedGeneration: latest.generation,
          status: normProvider === "chatgpt" ? "blocked" : (processes.has(profileId) ? "ready" : "stopped"),
          authState: legacyAuthState,
          clearManualAuthOwner: true,
        });
      }
      return { status: "auth_blocked", reason: error instanceof Error ? error.message.slice(0, 240) : "controlled_browser_start_failed", targets: [] };
    }
  }

  function completeManualAuthentication(profileId: string, options?: { provider?: WebUiBrowserProviderId }): Promise<{ status: "authenticated" | "auth_required" | "auth_blocked"; reason?: string; targets: Array<{ targetId: string; url: string; title: string }> }> {
    return runProfileFlight(profileId, "manual-auth:complete", () => completeManualAuthenticationOnce(profileId, options));
  }

  async function bindConversation(bindingInput: { profileId: string; reviewThreadId: string; targetId: string; principalId: string }): Promise<ReviewerTabBinding> {
    let profile = profiles.get(bindingInput.profileId);
    if (!profile || profile.ownerPrincipalId !== bindingInput.principalId) throw new Error("Reviewer browser profile owner authorization failed.");
    const thread = input.database.db.select().from(reviewThreads).where(eq(reviewThreads.id, bindingInput.reviewThreadId)).get();
    if (!thread) throw new Error("Reviewer thread does not exist.");
    const route = input.database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
    // P0.21: Separate operator browser-attachment authority from automated turn-settlement principal.
    // The profile owner who owns/manages the route may bind a pinned conversation for an automated
    // `webui-reviewer` thread without rewriting `thread.reviewerPrincipalId`.
    const actorAuthorizedForThread = thread.reviewerPrincipalId === bindingInput.principalId
      || (thread.reviewerPrincipalId === "webui-reviewer" && route?.ownerPrincipalId === bindingInput.principalId);
    if (!route || route.status !== "active" || route.routeEpoch !== thread.routeEpoch || route.deliveryTransport !== "native_cdp"
      || route.browserProfileId !== profile.id || thread.status !== "active" || !actorAuthorizedForThread) {
      throw new Error("Reviewer thread, route, profile, or authenticated principal is not eligible for browser binding.");
    }
    if (route.mode !== "pinned_conversation") {
      throw new Error("Persistent conversation binding is only valid for pinned_conversation routes.");
    }
    const provider = (route.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiBrowserProviderId;
    const driver = providers.require(provider);
    if (!driver.capabilities.supportsPinnedConversationBinding) {
      throw new Error(`WebUI provider "${provider}" does not support pinned conversation binding.`);
    }
    // P0.22: If route is Project-bound, resolve expectedProjectKey and verify pinned conversation belongs to it.
    let expectedProjectKey: string | undefined;
    if (route.webuiProjectBindingId) {
      if (!driver.capabilities.supportsProjectPolicy) {
        throw new Error(`WebUI provider "${provider}" does not support verified WebUI Project policy bindings.`);
      }
      const projBinding = input.database.db.select().from(webuiProjectBindings)
        .where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get();
      if (!projBinding || projBinding.status !== "active" || !projBinding.webuiProjectKey) {
        throw new Error("Bound WebUI Project is not active; cannot bind pinned conversation.");
      }
      expectedProjectKey = projBinding.webuiProjectKey;
    }
    const chrome = processes.get(profile.id);
    if (!chrome) throw new Error("Reviewer browser profile is not running.");
    const prior = thread.conversationBindingStatus;
    if (prior === "bound" && thread.conversationFingerprint) throw new Error("This reviewer thread already owns a conversation; use exact restoration or authorized reattachment.");
    const revision = (thread.conversationBindingRevision ?? 0) + 1;

    if (!bindingInput.targetId.trim()) throw new ReviewerTargetError("no_target", "An exact reviewer tab target ID is required.");
    const info = (await discoverReviewerTargets(chrome.cdp)).filter((target) => target.targetId === bindingInput.targetId);
    if (info.length !== 1) throw new ReviewerTargetError("no_target", "The explicitly selected reviewer tab is no longer available.");
    if (/^https:\/\/accounts\.google\.com\//i.test(info[0]!.url) && !matchesProviderOrigin(info[0]!.url, driver.authenticationStartUrl())) {
      recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
      throw new ReviewerTargetError("identity_provider_rejected", "The selected tab is on the identity provider; use manual authentication before binding a conversation.");
    }
    const canonical = driver.canonicalConversationIdentity(info[0]!.url);
    if (!canonical || canonical.provider !== provider || !canonical.conversationKey || !canonical.conversationFingerprint) {
      throw new ReviewerTargetError("wrong_conversation", `Reviewer binding requires one canonical ${provider} conversation URL.`);
    }
    if (expectedProjectKey && canonical.projectId !== expectedProjectKey) {
      throw new ReviewerTargetError(
        "project_conversation_mismatch",
        `Selected conversation belongs to project "${canonical.projectId ?? "none"}", not bound WebUI Project "${expectedProjectKey}".`,
      );
    }
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId: bindingInput.targetId, flatten: true });
    if (typeof attached.sessionId !== "string" || !attached.sessionId) {
      throw new ReviewerTargetError("no_target", "Chromium did not attach a CDP session to the selected tab.");
    }
    const attachedSessionId = attached.sessionId;
    const rechecked = (await discoverReviewerTargets(chrome.cdp)).find((target) => target.targetId === bindingInput.targetId);
    if (rechecked && /^https:\/\/accounts\.google\.com\//i.test(rechecked.url) && !matchesProviderOrigin(rechecked.url, driver.authenticationStartUrl())) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
      throw new ReviewerTargetError("identity_provider_rejected", "The selected tab navigated to the identity provider while Kontrol was attaching.");
    }
    const recheckedCanonical = rechecked ? driver.canonicalConversationIdentity(rechecked.url) : undefined;
    if (!rechecked || !recheckedCanonical || recheckedCanonical.conversationKey !== canonical.conversationKey
      || recheckedCanonical.conversationFingerprint !== canonical.conversationFingerprint) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new ReviewerTargetError("wrong_conversation", "The reviewer tab navigated while Kontrol was attaching.");
    }
    if (expectedProjectKey && recheckedCanonical.projectId !== expectedProjectKey) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new ReviewerTargetError(
        "project_conversation_mismatch",
        `The reviewer tab moved to project "${recheckedCanonical.projectId ?? "none"}" while attaching.`,
      );
    }

    const boundTarget: BoundReviewerTarget = {
      targetId: bindingInput.targetId,
      sessionId: attachedSessionId,
      conversationUrl: canonical.conversationUrl,
      conversationKey: canonical.conversationKey,
      ...(canonical.projectId ? { projectKey: canonical.projectId } : {}),
      browserGeneration: profile.generation,
    };
    const binding: ReviewerTabBinding = {
      profileId: profile.id,
      reviewThreadId: thread.id,
      conversationUrl: canonical.conversationUrl,
      conversationKey: canonical.conversationKey,
      ...(canonical.projectId ? { projectKey: canonical.projectId } : {}),
      browserGeneration: profile.generation,
      targetId: bindingInput.targetId,
      cdpSessionId: attachedSessionId,
      bindingRevision: revision,
      status: "bound",
    };

    await chrome.cdp.send("Page.enable", {}, attachedSessionId);
    await chrome.cdp.send("Runtime.enable", {}, attachedSessionId);
    const context: ProviderBrowserContext = {
      profileId: profile.id,
      browserGeneration: profile.generation,
      cdp: chrome.cdp,
      targetId: bindingInput.targetId,
      sessionId: attachedSessionId,
    };
    const restored = await driver.restoreConversation({
      context,
      conversationUrl: canonical.conversationUrl,
      expectedConversationKey: canonical.conversationKey,
      ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}),
    });
    if (!restored.ok || !restored.observation || restored.observation.conversationKey !== canonical.conversationKey) {
      const failureReason = restored.reason ?? "wrong_conversation";
      if (AUTH_BLOCKED_STATUSES.has(failureReason)) {
        recordProviderAuthObservation(
          profile.id,
          provider,
          failureReason === "login_required" ? "manual_auth_required" : "auth_blocked",
          false,
        );
      }
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new Error(`The selected conversation is not currently authenticated and ready: ${failureReason}.`);
    }
    recordProviderAuthObservation(profile.id, provider, "authenticated", true);
    profile = profiles.transition({
      profileId: profile.id,
      expectedGeneration: profile.generation,
      status: restored.generationActive ? "busy" : "ready",
    });
    const committed = input.database.sqlite.transaction(() => {
      // Binding changes are serialized against durable browser-turn claims.
      // A turn that already crossed into any active state keeps the current
      // route and conversation fence until it settles or is explicitly
      // reconciled; it must not race a new target binding.
      const activeTurn = input.database.sqlite.prepare(`select id from review_browser_turns
        where review_thread_id = ? and state in
          ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')
        limit 1`).get(thread.id);
      if (activeTurn) return "active_turn" as const;
      const updated = input.database.db.update(reviewThreads).set({
        reviewerBindingId: thread.reviewerBindingId ?? `reviewer_binding_${thread.id}`,
        browserProfileId: profile.id,
        browserGeneration: profile.generation,
        browserTargetId: boundTarget.targetId,
        browserCdpSessionId: boundTarget.sessionId,
        conversationUrl: canonical.conversationUrl,
        conversationKey: canonical.conversationKey,
        conversationFingerprint: canonical.conversationFingerprint,
        conversationBindingRevision: revision,
        conversationBindingStatus: "bound",
        conversationBindingAssurance: "browser_observed",
        bindingGeneration: (thread.bindingGeneration ?? 0) + 1,
        revision: thread.revision + 1,
      }).where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision))).run();
      if (updated.changes !== 1) return "thread_revision_conflict" as const;
      const messages = input.database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.threadId, thread.id)).all();
      for (const message of messages) {
        if (message.status === "queued") input.dispatchOutbox?.enqueue({
          eventType: "reviewer.browser_turn.ready",
          aggregateId: message.id,
          aggregateRevision: message.revision,
          payload: { messageId: message.id, threadId: thread.id, profileId: profile.id, routeEpoch: thread.routeEpoch, revision: message.revision },
        });
      }
      return "committed" as const;
    })();
    if (committed !== "committed") {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: boundTarget.sessionId }).catch(() => undefined);
      if (committed === "active_turn") throw new Error("Reviewer conversation binding is fenced by an active browser turn.");
      throw new Error("Reviewer conversation binding lost its thread revision compare-and-swap.");
    }
    bindings.set(thread.id, boundTarget);
    input.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profile.id, AUTH_SUSPENSION_PREFIX);
    input.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "threadId", thread.id, BINDING_SUSPENSION_PREFIX);
    return binding;
  }

  function requireBindingRecovery(reviewThreadId: string, reason: string): void {
    if (!["wrong_conversation", "target_ambiguous", "recovery_required"].includes(reason)) {
      throw new Error("Only an exact-conversation identity failure can require binding recovery.");
    }
    const thread = input.database.db.select().from(reviewThreads).where(eq(reviewThreads.id, reviewThreadId)).get();
    if (!thread || thread.conversationBindingStatus !== "bound") return;
    input.database.db.update(reviewThreads).set({ conversationBindingStatus: "recovery_required", revision: thread.revision + 1 })
      .where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision), eq(reviewThreads.conversationBindingStatus, "bound"))).run();
  }

  async function restoreThread(reviewThreadId: string): Promise<ProviderTurnHandle & { readiness?: { status: "ready" | "generation_active" } }> {
    const thread = input.database.db.select().from(reviewThreads).where(eq(reviewThreads.id, reviewThreadId)).get();
    if (!thread || thread.status !== "active") throw new Error("Reviewer conversation thread is not active.");
    if (thread.conversationBindingStatus !== "bound" || !thread.browserProfileId
      || !thread.conversationUrl || !thread.conversationKey || !thread.conversationFingerprint) {
      throw new ReviewerTargetError("recovery_required", "Reviewer conversation requires explicit binding recovery.");
    }
    const route = input.database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
    if (!route || route.status !== "active" || route.routeEpoch !== thread.routeEpoch || route.deliveryTransport !== "native_cdp"
      || route.browserProfileId !== thread.browserProfileId) throw new Error("Review route changed; browser conversation is fenced.");
    let profile = profiles.get(thread.browserProfileId);
    if (!profile) throw new Error("Bound reviewer browser profile is unavailable.");
    // P0.22: Verify pinned conversation belongs to the route's bound WebUI Project.
    let expectedProjectKey: string | undefined;
    if (route.webuiProjectBindingId) {
      const projBinding = input.database.db.select().from(webuiProjectBindings)
        .where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get();
      if (!projBinding || projBinding.status !== "active" || !projBinding.webuiProjectKey) {
        throw new ReviewerTargetError("project_conversation_mismatch", "Bound WebUI Project is not active; refusing to restore pinned conversation.");
      }
      expectedProjectKey = projBinding.webuiProjectKey;
    }
    if (!processes.has(profile.id)) profile = await startProfile(profile.id);
    const chrome = processes.get(profile.id)!;
    const provider = route.webuiProvider || "chatgpt";
    const driver = providers.require(provider);
    if (route.webuiProjectBindingId && !driver.capabilities.supportsProjectPolicy) {
      throw new ReviewerTargetError("project_conversation_mismatch", `WebUI provider "${provider}" cannot verify the bound project policy.`);
    }
    const expectedIdentity = driver.canonicalConversationIdentity(thread.conversationUrl);
    if (!expectedIdentity || expectedIdentity.provider !== provider
      || expectedIdentity.conversationKey !== thread.conversationKey
      || expectedIdentity.conversationFingerprint !== thread.conversationFingerprint) {
      throw new Error("Saved provider conversation identity does not match its canonical URL and fingerprint.");
    }
    if (expectedProjectKey && expectedIdentity.projectId !== expectedProjectKey) {
      throw new ReviewerTargetError("project_conversation_mismatch", "Saved provider conversation does not belong to the bound WebUI Project.");
    }
    const key = expectedIdentity.conversationKey;
    let target: BoundReviewerTarget;
    try {
      const allTargets = await discoverReviewerTargets(chrome.cdp);
      let selected = thread.browserTargetId
        ? allTargets.find((candidate) => candidate.targetId === thread.browserTargetId)
        : undefined;
      if (selected && (selected.url === "about:blank" || selected.url.startsWith("chrome://newtab"))) {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && selected.url !== thread.conversationUrl) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
          const refreshed = (await discoverReviewerTargets(chrome.cdp)).find((candidate) => candidate.targetId === selected!.targetId);
          if (!refreshed) throw new ReviewerTargetError("navigation_unconfirmed", "The bound provider tab disappeared during navigation recovery.");
          selected = refreshed;
          if (selected.url !== "about:blank" && !selected.url.startsWith("chrome://newtab")
            && !driver.canonicalConversationIdentity(selected.url)) break;
        }
        if (selected.url === "about:blank" || selected.url.startsWith("chrome://newtab")) {
          throw new ReviewerTargetError("navigation_unconfirmed", "The bound provider tab did not restore its conversation before the deadline.");
        }
      }
      if (selected && /^https:\/\/accounts\.google\.com\//i.test(selected.url) && !matchesProviderOrigin(selected.url, driver.authenticationStartUrl())) {
        recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
        throw new BrowserReadinessError("identity_provider_rejected");
      }
      const selectedIdentity = selected ? driver.canonicalConversationIdentity(selected.url) : undefined;
      if (selected && (!selectedIdentity || selectedIdentity.conversationFingerprint !== expectedIdentity.conversationFingerprint)) {
        throw new ReviewerTargetError("wrong_conversation", "The saved browser target no longer displays its bound provider conversation.");
      }
      if (!selected) {
        const matches = allTargets.filter((candidate) => driver.canonicalConversationIdentity(candidate.url)?.conversationFingerprint === expectedIdentity.conversationFingerprint);
        if (matches.length > 1) throw new ReviewerTargetError("target_ambiguous", "More than one browser tab displays the bound provider conversation.");
        selected = matches[0];
      }
      if (!selected) {
        const created = await chrome.cdp.send<{ targetId?: string }>("Target.createTarget", {
          url: expectedIdentity.conversationUrl,
          ...(chrome.attachedExternal ? { background: true } : {}),
        });
        if (!created.targetId) throw new ReviewerTargetError("no_target", "Chromium could not restore the exact provider conversation.");
        selected = { targetId: created.targetId, url: thread.conversationUrl, title: "" };
      }
      const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId: selected.targetId, flatten: true });
      if (!attached.sessionId) throw new ReviewerTargetError("no_target", "Could not attach to the restored provider conversation.");
      target = {
        targetId: selected.targetId,
        sessionId: attached.sessionId,
        conversationUrl: expectedIdentity.conversationUrl,
        conversationKey: key,
        ...(expectedProjectKey ? { projectKey: expectedProjectKey } : {}),
        browserGeneration: profile.generation,
      };
    } catch (error) {
      if (error instanceof BrowserReadinessError) throw error;
      if (error instanceof ReviewerTargetError && error.code === "identity_provider_rejected") {
        recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
        throw new BrowserReadinessError("identity_provider_rejected");
      }
      if (error instanceof ReviewerTargetError && ["wrong_conversation", "recovery_required", "target_ambiguous"].includes(error.code)) {
        input.database.db.update(reviewThreads).set({ conversationBindingStatus: "recovery_required", revision: thread.revision + 1 })
          .where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision), eq(reviewThreads.conversationBindingStatus, "bound"))).run();
      }
      if (error instanceof ReviewerTargetError && error.code === "navigation_unconfirmed") {
        throw new BrowserReadinessError("navigation_unconfirmed");
      }
      if (error instanceof ReviewerTargetError && error.code === "no_target") {
        throw new BrowserReadinessError("navigation_unconfirmed");
      }
      if (error instanceof ReviewerTargetError) throw error;
      profiles.transition({ profileId: profile.id, expectedGeneration: profile.generation, status: "recovering" });
      throw new BrowserReadinessError("browser_transport_failed");
    }
    const previousTarget = bindings.get(thread.id);
    let sessionCommitted = false;
    try {
      try {
        await chrome.cdp.send("Page.enable", {}, target.sessionId);
        await chrome.cdp.send("Runtime.enable", {}, target.sessionId);
      } catch {
        profiles.transition({ profileId: profile.id, expectedGeneration: profile.generation, status: "recovering" });
        throw new BrowserReadinessError("browser_transport_failed");
      }
      const context: ProviderBrowserContext = { profileId: profile.id, browserGeneration: profile.generation, cdp: chrome.cdp, targetId: target.targetId, sessionId: target.sessionId };
      const restored = await driver.restoreConversation({ context, conversationUrl: expectedIdentity.conversationUrl, expectedConversationKey: key, ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}) });
      if (restored.ok && restored.observation
        && restored.observation.conversationKey === key
        && restored.observation.conversationFingerprint === thread.conversationFingerprint) {
        const generation = await driver.observeGeneration({
          context, conversationUrl: expectedIdentity.conversationUrl, expectedConversationKey: key,
          ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}),
          baseline: await driver.captureTurnBaseline({ context, conversationUrl: expectedIdentity.conversationUrl, expectedConversationKey: key, ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}) }),
        });
        const readinessStatus = generation.generating ? "generation_active" : "ready";
        recordProviderAuthObservation(profile.id, provider, "authenticated", true);
        profile = profiles.transition({
          profileId: profile.id, expectedGeneration: profile.generation,
          status: readinessStatus === "generation_active" ? "busy" : "ready",
        });
        input.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profile.id, AUTH_SUSPENSION_PREFIX);
        const observedIdentity = restored.observation;
        if (observedIdentity.conversationUrl !== expectedIdentity.conversationUrl) {
          throw new ReviewerTargetError("wrong_conversation", "Provider canonical conversation URL differs from the durable binding.");
        }
        const readiness = { status: readinessStatus } as const;
        // Continue below through the same durable target-binding CAS.
        const restoredBinding = input.database.db.update(reviewThreads).set({
          browserGeneration: profile.generation,
          browserTargetId: target.targetId,
          browserCdpSessionId: target.sessionId,
          conversationBindingStatus: "bound",
          revision: thread.revision + 1,
        }).where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision))).run();
        if (restoredBinding.changes !== 1) throw new Error("Reviewer conversation restoration lost its thread revision compare-and-swap; recovery is required.");
        sessionCommitted = true;
        bindings.set(thread.id, target);
        if (previousTarget && previousTarget.sessionId !== target.sessionId && previousTarget.browserGeneration === profile.generation) {
          await chrome.cdp.send("Target.detachFromTarget", { sessionId: previousTarget.sessionId }).catch(() => undefined);
        }
        return { provider, target, context, driver, readiness };
      } else if (restored.reason && AUTH_BLOCKED_STATUSES.has(restored.reason)) {
        recordProviderAuthObservation(
          profile.id,
          provider,
          restored.reason === "login_required" ? "manual_auth_required" : "auth_blocked",
          false,
        );
        throw new BrowserReadinessError(restored.reason as BrowserReadiness["status"]);
      } else if (restored.reason === "wrong_conversation") {
        const status = "recovery_required";
        input.database.db.update(reviewThreads).set({ conversationBindingStatus: status, revision: thread.revision + 1 })
          .where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision))).run();
        throw new ReviewerTargetError("wrong_conversation", "Bound provider conversation is not ready.");
      } else {
        if (["browser_transport_failed", "browser_disconnected"].includes(restored.reason ?? "")) {
          profiles.transition({ profileId: profile.id, expectedGeneration: profile.generation, status: "recovering" });
        }
        throw new BrowserReadinessError((restored.reason ?? "browser_transport_failed") as BrowserReadiness["status"]);
      }
    } finally {
      if (!sessionCommitted) {
        await chrome.cdp.send("Target.detachFromTarget", { sessionId: target.sessionId }).catch(() => undefined);
      }
    }
  }

  async function createFreshTurnTarget(options: {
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
  }): Promise<ProviderTurnHandle> {
    let profile = profiles.get(options.profileId);
    if (!profile) throw new Error("Reviewer browser profile is not registered.");
    if (options.projectBinding && (!options.projectBinding.webuiProjectKey?.trim() || !options.projectBinding.webuiProjectUrl?.trim())) {
      throw new Error("webui_project_binding_incomplete: refusing provider home fallback for an incomplete project binding.");
    }
    // Provider and project identity are resolved from the claimed durable attempt
    // and its active route. Caller-provided browser hints never choose a provider.
    const attempt = input.database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, options.attemptId)).get();
    if (!attempt || attempt.profileId !== options.profileId) throw new Error("Browser attempt is missing or belongs to another profile.");
    const thread = input.database.db.select().from(reviewThreads).where(eq(reviewThreads.id, attempt.reviewThreadId)).get();
    const route = thread && input.database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
    if (!thread || !route || route.status !== "active" || route.routeEpoch !== thread.routeEpoch
      || attempt.routeEpoch !== route.routeEpoch || attempt.reviewThreadId !== thread.id
      || route.deliveryTransport !== "native_cdp" || route.browserProfileId !== profile.id) {
      throw new Error("Fresh browser attempt no longer matches an active native-CDP route.");
    }
    const provider = route.webuiProvider || "chatgpt";
    const driver = providers.require(provider);
    if (!driver.capabilities.supportsNativeReviewDelivery) throw new Error(`WebUI provider "${provider}" cannot deliver native browser review turns.`);
    const bindingRow = route.webuiProjectBindingId
      ? input.database.db.select().from(webuiProjectBindings).where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get()
      : undefined;
    if (route.webuiProjectBindingId && (!bindingRow || bindingRow.status !== "active" || bindingRow.provider !== provider
      || !driver.capabilities.supportsProjectPolicy)) {
      throw new Error("Fresh browser route has an unavailable or unsupported WebUI Project policy binding.");
    }
    if ((options.projectBinding?.id ?? undefined) !== (route.webuiProjectBindingId ?? undefined)
      || (attempt.webuiProjectBindingId ?? undefined) !== (route.webuiProjectBindingId ?? undefined)) {
      throw new Error("Browser attempt Project binding differs from its authoritative route.");
    }
    const projectBinding = bindingRow as WebUiProjectBinding | undefined;
    if (projectBinding && (!projectBinding.webuiProjectKey?.trim() || !projectBinding.webuiProjectUrl?.trim())) {
      throw new Error("webui_project_binding_incomplete: refusing provider home fallback for a project-bound route.");
    }
    const initialUrl = projectBinding?.webuiProjectUrl ?? driver.authenticationStartUrl();
    if (!processes.has(profile.id)) profile = await startProfile(profile.id);
    const chrome = processes.get(profile.id)!;
    const created = await chrome.cdp.send<{ targetId?: string }>("Target.createTarget", {
      url: initialUrl,
      ...(chrome.attachedExternal ? { background: true } : {}),
    });
    const targetId = typeof created.targetId === "string" ? created.targetId : "";
    if (!targetId) throw new BrowserReadinessError("browser_transport_failed");
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
    if (!sessionId) {
      await chrome.cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
      throw new BrowserReadinessError("browser_transport_failed");
    }
    let committed = false;
    try {
      await chrome.cdp.send("Page.enable", {}, sessionId);
      await chrome.cdp.send("Runtime.enable", {}, sessionId);
      const context: ProviderBrowserContext = {
        profileId: profile.id, browserGeneration: profile.generation, cdp: chrome.cdp, targetId, sessionId,
      };
      const authDeadline = Date.now() + 10_000;
      let authentication = await driver.inspectAuthentication({ context });
      while (authentication.state !== "authenticated" && authentication.state !== "verification_required"
        && authentication.state !== "auth_blocked" && Date.now() < authDeadline) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
        authentication = await driver.inspectAuthentication({ context });
      }
      if (authentication.state !== "authenticated") {
        const failedAuthState: ReviewerBrowserAuthState = authentication.state === "verification_required" || authentication.state === "auth_blocked"
          ? "auth_blocked"
          : "manual_auth_required";
        recordProviderAuthObservation(profile.id, provider, failedAuthState, false);
        throw new BrowserReadinessError(authentication.state === "verification_required" ? "verification_required"
          : authentication.state === "auth_blocked" ? "identity_provider_rejected" : "login_required");
      }
      if (projectBinding) {
        const observed = await driver.openProjectComposer({ context, binding: projectBinding, authRevision: projectBinding.verifiedAuthRevision });
        if (!observed.verified || observed.projectId !== projectBinding.webuiProjectKey) {
          throw new ReviewerTargetError("project_conversation_mismatch", "Fresh target failed WebUI Project identity verification.");
        }
        if (observed.composerReady === false) {
          throw new BrowserReadinessError("composer_unavailable");
        }
      }
      const target: BoundReviewerTarget = {
        targetId,
        sessionId,
        conversationUrl: initialUrl,
        conversationKey: "",
        ...(projectBinding?.webuiProjectKey ? { projectKey: projectBinding.webuiProjectKey } : {}),
        browserGeneration: profile.generation,
      };
      const verifiedAuthentication = await driver.inspectAuthentication({ context });
      if (verifiedAuthentication.state === "authenticated") {
        // Provider-scoped auth observation: update ONLY (profileId, provider)
        // preserving authRevision; keep physical browser status ready without
        // contaminating any other provider's auth row.
        recordProviderAuthObservation(profile.id, provider, "authenticated", true);
        if (profile.status !== "ready") {
          profile = profiles.transition({
            profileId: profile.id, expectedGeneration: profile.generation,
            status: "ready",
          });
        }
        input.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profile.id, AUTH_SUSPENSION_PREFIX);
        committed = true;
        const finalTarget = { ...target, browserGeneration: profile.generation };
        return { provider, target: finalTarget, context: { ...context, browserGeneration: profile.generation }, driver };
      }
      if (verifiedAuthentication.state === "verification_required" || verifiedAuthentication.state === "login_required" || verifiedAuthentication.state === "auth_blocked") {
        recordProviderAuthObservation(
          profile.id,
          provider,
          verifiedAuthentication.state === "login_required" ? "manual_auth_required" : "auth_blocked",
          false,
        );
      }
      throw new BrowserReadinessError(verifiedAuthentication.state === "verification_required" ? "verification_required" : "composer_unavailable");
    } finally {
      if (!committed) {
        await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
        await chrome.cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
      }
    }
  }

  async function closeFreshTurnTarget(profileId: string, targetId: string): Promise<boolean> {
    const chrome = processes.get(profileId);
    if (!chrome || !targetId) return false;
    try {
      await chrome.cdp.send("Target.closeTarget", { targetId });
      return true;
    } catch {
      return false;
    }
  }

  async function inspectHealth(profileId: string) {
    const profile = profiles.get(profileId);
    if (!profile) throw new Error("Reviewer browser profile is not registered.");
    const chrome = processes.get(profileId);
    const manualOwner = !manualProcesses.has(profileId) && profile.manualAuthPid
      ? await inspectOwnedProcess({ pid: profile.manualAuthPid, processStartIdentity: profile.manualAuthProcessStartIdentity, bootIdentity: profile.manualAuthBootIdentity })
      : undefined;
    const manualAuthentication = manualProcesses.has(profileId) || manualOwner === "same";
    let cdpConnection: "connected" | "disconnected" | "disabled" | "not_attached" = manualAuthentication
      ? "disabled" : chrome ? "disconnected" : "not_attached";
    if (chrome) {
      try {
        const version = await chrome.cdp.send<Record<string, unknown>>("Browser.getVersion", {}, undefined, 2_000);
        cdpConnection = version.product ? "connected" : "disconnected";
      } catch { cdpConnection = "disconnected"; }
    }
    const threadBindings = input.database.db.select({ status: reviewThreads.conversationBindingStatus })
      .from(reviewThreads).where(eq(reviewThreads.browserProfileId, profileId)).all();
    const turnStates = input.database.db.select({ state: reviewBrowserTurns.state })
      .from(reviewBrowserTurns).where(eq(reviewBrowserTurns.profileId, profileId)).all();
    const queuedRow = input.database.sqlite.prepare(`select count(*) as count from review_thread_messages m
      join review_threads t on t.id = m.thread_id where t.browser_profile_id = ? and m.status = 'queued'`).get(profileId) as { count: number };
    const activeStates = new Set(["leased", "browser_ready", "dispatching", "prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback"]);
    return {
      browserProcess: manualAuthentication ? "manual_authentication" as const
        : manualOwner === "unknown" ? "ownership_unknown" as const
          : chrome ? "running" as const : profile.status === "stopped" ? "stopped" as const : "not_attached" as const,
      cdpConnection,
      authState: profile.authState,
      ...(profile.lastVerifiedAt ? { lastVerifiedAt: profile.lastVerifiedAt } : {}),
      ...(profile.browserProduct ? { browserProduct: profile.browserProduct } : {}),
      ...(profile.remoteDebuggingEnabled !== undefined ? { remoteDebuggingEnabled: profile.remoteDebuggingEnabled } : {}),
      ...(profile.browserLaunchDiagnostic !== undefined ? { browserLaunchDiagnostic: profile.browserLaunchDiagnostic } : {}),
      bindings: {
        bound: threadBindings.filter((binding) => binding.status === "bound").length,
        recoveryRequired: threadBindings.filter((binding) => binding.status === "recovery_required").length,
        other: threadBindings.filter((binding) => binding.status !== "bound" && binding.status !== "recovery_required").length,
      },
      dispatch: {
        queued: queuedRow.count,
        active: turnStates.filter((turn) => activeStates.has(turn.state)).length,
        uncertain: turnStates.filter((turn) => turn.state === "uncertain").length,
        blocked: turnStates.filter((turn) => ["blocked_auth", "blocked_browser", "failed"].includes(turn.state)).length,
      },
    };
  }

  async function ensureProfileReady(profileId: string): Promise<ReviewerBrowserProfile> {
    const current = profiles.get(profileId);
    if (!current) throw new Error("Reviewer browser profile is not registered.");
    if (processes.has(profileId) && current.generation > 0 && current.status !== "stopped" && current.status !== "recovering" && current.status !== "blocked") {
      return current;
    }
    if (["manual_auth_in_progress", "handoff_pending"].includes(current.authState)) {
      throw new Error(`Reviewer browser profile "${profileId}" is in ${current.authState}; complete manual authentication first.`);
    }
    return startProfile(profileId, current.mode);
  }

  async function withProjectTarget<T>(
    profileId: string,
    targetId: string | undefined,
    initialUrl: string,
    operation: (driver: ReturnType<typeof createChatGptProjectDriver>) => Promise<T>,
  ): Promise<T> {
    const profile = await ensureProfileReady(profileId);
    const chrome = processes.get(profile.id);
    if (!chrome) throw new BrowserReadinessError("browser_transport_failed");

    let resolvedTargetId = targetId?.trim();
    let createdTemporary = false;
    if (!resolvedTargetId) {
      const created = await chrome.cdp.send<{ targetId?: string }>("Target.createTarget", {
        url: initialUrl,
        ...(chrome.attachedExternal ? { background: true } : {}),
      });
      resolvedTargetId = typeof created.targetId === "string" ? created.targetId : "";
      if (!resolvedTargetId) throw new BrowserReadinessError("browser_transport_failed");
      createdTemporary = true;
    }
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId: resolvedTargetId, flatten: true });
    const sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
    if (!sessionId) {
      if (createdTemporary) await chrome.cdp.send("Target.closeTarget", { targetId: resolvedTargetId }).catch(() => undefined);
      throw new BrowserReadinessError("browser_transport_failed");
    }
    try {
      await chrome.cdp.send("Page.enable", {}, sessionId);
      await chrome.cdp.send("Runtime.enable", {}, sessionId);
      const driver = createChatGptProjectDriver(chrome.cdp, sessionId);
      return await operation(driver);
    } finally {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
      if (createdTemporary) {
        await chrome.cdp.send("Target.closeTarget", { targetId: resolvedTargetId }).catch(() => undefined);
      }
    }
  }

  function inspectWebUiProject(opts: { profileId: string; targetId?: string }): Promise<ObservedWebUiProject> {
    return runProfileFlight(opts.profileId, `project:inspect:${opts.targetId ?? "current"}`, () =>
      withProjectTarget(opts.profileId, opts.targetId, "https://chatgpt.com/", (driver) => driver.inspectCurrentProject()),
    );
  }

  function createWebUiProject(opts: {
    profileId: string;
    suggestedTitle: string;
    memoryMode: "project_only";
    managedInstructions: string;
  }): Promise<ObservedWebUiProject> {
    return runProfileFlight(opts.profileId, `project:create`, () =>
      withProjectTarget(opts.profileId, undefined, "https://chatgpt.com/", (driver) => driver.createProject({
        suggestedTitle: opts.suggestedTitle,
        memoryMode: opts.memoryMode,
        managedInstructions: opts.managedInstructions,
      })),
    );
  }

  function verifyWebUiProject(opts: { profileId: string; binding: WebUiProjectBinding }): Promise<ObservedWebUiProject> {
    return runProfileFlight(opts.profileId, `project:verify:${opts.binding.id}`, () =>
      withProjectTarget(opts.profileId, undefined, opts.binding.webuiProjectUrl || "https://chatgpt.com/", (driver) => driver.verifyProject(opts.binding)),
    );
  }

  function verifyWebUiProjectPolicy(opts: { profileId: string; binding: WebUiProjectBinding }): Promise<ObservedWebUiProjectPolicy> {
    return runProfileFlight(opts.profileId, `project:verify-policy:${opts.binding.id}`, () =>
      withProjectTarget(opts.profileId, undefined, opts.binding.webuiProjectUrl || "https://chatgpt.com/", async (driver) => {
        const observed = await driver.verifyProject(opts.binding);
        if (observed.status !== "verified_project") {
          return observed;
        }
        const liveProfile = profiles.get(opts.profileId);
        const bindingProvider = (opts.binding.provider || "chatgpt").trim().toLowerCase();
        const providerAuth = profiles.getProviderAuth(opts.profileId, bindingProvider);
        if (liveProfile && providerAuth && observed.accountIdentityAssurance === "verified" && observed.accountIdentitySha256) {
          try {
            profiles.recordProviderAccountIdentity({
              profileId: opts.profileId,
              provider: bindingProvider,
              expectedBrowserGeneration: liveProfile.generation,
              expectedProviderAuthRevision: providerAuth.authRevision,
              accountIdentitySha256: observed.accountIdentitySha256,
              assurance: "verified",
            });
          } catch { /* concurrent generation/authRevision update */ }
        }
        const instructionsText = await driver.readProjectInstructions(opts.binding);
        if (typeof instructionsText !== "string") {
          return { ...observed, instructionsReadable: false };
        }
        const extracted = extractManagedProjectContextBlock(instructionsText);
        return {
          ...observed,
          instructionsReadable: true,
          instructionsText,
          managedContextSha256: extracted.found && !extracted.ambiguous ? extracted.sha256 : undefined,
        };
      }),
    );
  }

  function readWebUiProjectInstructions(opts: { profileId: string; binding: WebUiProjectBinding }): Promise<string | undefined> {
    return runProfileFlight(opts.profileId, `project:read-instructions:${opts.binding.id}`, () =>
      withProjectTarget(opts.profileId, undefined, opts.binding.webuiProjectUrl || "https://chatgpt.com/", (driver) => driver.readProjectInstructions(opts.binding)),
    );
  }

  function writeWebUiProjectInstructions(opts: { profileId: string; binding: WebUiProjectBinding; instructions: string }): Promise<void> {
    return runProfileFlight(opts.profileId, `project:write-instructions:${opts.binding.id}`, () =>
      withProjectTarget(opts.profileId, undefined, opts.binding.webuiProjectUrl || "https://chatgpt.com/", (driver) => driver.writeProjectInstructions(opts.binding, opts.instructions)),
    );
  }

  return {
    profiles,
    providers,
    createProfile: ({ profileId, ownerPrincipalId, mode }) => profiles.create({ id: profileId, ownerPrincipalId, mode }),
    startProfile,
    ensureProfileReady,
    stopProfile,
    switchMode,
    openLoginPage,
    beginManualAuthentication,
    completeManualAuthentication,
    bindConversation,
    requireBindingRecovery,
    restoreThread,
    createFreshTurnTarget,
    closeFreshTurnTarget,
    inspectWebUiProject,
    createWebUiProject,
    verifyWebUiProject,
    verifyWebUiProjectPolicy,
    readWebUiProjectInstructions,
    writeWebUiProjectInstructions,
    inspectHealth,
    async close() {
      for (const [profileId, manual] of manualProcesses) {
        const closed = await manual.close();
        if (!closed) throw new Error(`Manual Chrome for reviewer profile ${profileId} did not exit during shutdown.`);
        manualProcesses.delete(profileId);
      }
      for (const [profileId, chrome] of processes) {
        await chrome.close();
        processes.delete(profileId);
        const profile = profiles.get(profileId);
        if (profile && profile.status !== "stopped") profiles.transition({ profileId, expectedGeneration: profile.generation, status: "stopped" });
      }
      bindings.clear();
    },
  };
}

/**
 * P0.2: Production WebUiProjectBrowserAdapter backed by ReviewerBrowserController
 * (never exposes raw CDP outside the browser subsystem).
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
