/**
 * BrowserAuthCoordinator — owns manual-auth lifecycle, provider authentication
 * observations, and durable provider-auth transitions.
 *
 * Persists the active manual-auth provider durably in
 * `review_browser_profiles.manual_auth_provider` so controller restarts during
 * an active manual-auth handoff always recover the exact provider (`gemini`,
 * `chatgpt`, etc.) without relying on process-local memory.
 */
import type { DispatchOutbox } from "../dispatch-outbox.js";
import { inspectOwnedProcess } from "./chrome-process.js";
import type { WebUiBrowserProviderId, WebUiProviderRegistry } from "./provider-driver.js";
import type {
  ReviewerBrowserAuthState,
  ReviewerBrowserProfileStore,
} from "./profile-store.js";
import type { BrowserProcessSupervisor } from "./browser-process-supervisor.js";

const REVIEW_TURN_EVENT = "reviewer.browser_turn.ready";
const AUTH_SUSPENSION_PREFIX = "review_browser_auth_suspended:";

export function matchesProviderOrigin(targetUrl: string, startUrl: string): boolean {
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

export interface BrowserAuthCoordinatorDeps {
  profiles: ReviewerBrowserProfileStore;
  providers: WebUiProviderRegistry;
  supervisor: BrowserProcessSupervisor;
  dispatchOutbox?: DispatchOutbox;
}

export interface BrowserAuthCoordinator {
  recordProviderAuthObservation(
    profileId: string,
    provider: WebUiBrowserProviderId,
    authState: ReviewerBrowserAuthState,
    verified?: boolean,
  ): void;
  beginManualAuthentication(
    profileId: string,
    options?: { provider?: WebUiBrowserProviderId },
  ): Promise<{
    profileId: string;
    generation: number;
    browserPid?: number;
    browserProduct: string;
    remoteDebuggingEnabled: false;
    browserLaunchDiagnostic: string;
  }>;
  completeManualAuthentication(
    profileId: string,
    options?: { provider?: WebUiBrowserProviderId },
  ): Promise<{
    status: "authenticated" | "auth_required" | "auth_blocked";
    reason?: string;
    targets: Array<{ targetId: string; url: string; title: string }>;
  }>;
}

export function createBrowserAuthCoordinator(deps: BrowserAuthCoordinatorDeps): BrowserAuthCoordinator {
  const { profiles, providers, supervisor } = deps;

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

  async function beginManualAuthenticationOnce(
    profileId: string,
    options?: { provider?: WebUiBrowserProviderId },
  ) {
    const normProvider = (options?.provider?.trim().toLowerCase() || "chatgpt") as WebUiBrowserProviderId;
    const authDriver = providers.require(normProvider);
    const profile = profiles.get(profileId);
    if (!profile) throw new Error("Reviewer browser profile is not registered.");
    if (supervisor.attachUserDataDir) {
      throw new Error(
        "Attached-Chrome mode is configured; sign in directly in your open Chrome window and call complete_reviewer_browser_auth instead of launching a second Chrome window.",
      );
    }
    if (supervisor.hasManualProcess(profileId)) {
      throw new Error("Manual authentication is already running for this reviewer profile.");
    }
    if (["manual_auth_in_progress", "handoff_pending"].includes(profile.authState)) {
      throw new Error("A durable manual-auth handoff is unresolved; complete or reconcile it before beginning another handoff.");
    }
    if (supervisor.activeTurnCount(profileId)) {
      throw new Error("An active browser dispatch must finish or become recoverable before authentication mode can change.");
    }
    const currentChrome = supervisor.getProcess(profileId);
    if (currentChrome) {
      await currentChrome.close();
      supervisor.deleteProcess(profileId);
    }
    const current = profiles.get(profileId)!;
    // Persist the manual-auth provider durably BEFORE launching manual Chrome
    // so a controller crash/restart recovers the exact provider.
    const starting = profiles.transition({
      profileId,
      expectedGeneration: current.generation,
      status: "starting",
      mode: "headed",
      authState: "manual_auth_in_progress",
      clearManualAuthOwner: true,
      manualAuthProvider: normProvider,
    });
    try {
      const profileDirectory = await profiles.profileDirectory(profileId);
      const manual = await supervisor.launchManual({
        profileDirectory,
        generation: starting.generation,
        chromePath: supervisor.chromePath,
        environment: supervisor.environment,
        startUrl: authDriver.authenticationStartUrl(),
      });
      supervisor.setManualProcess(profileId, manual);
      const launchDiagnostic = manual.launchDiagnostic();
      const inProgress = profiles.transition({
        profileId,
        expectedGeneration: starting.generation,
        status: "login_required",
        authState: "manual_auth_in_progress",
        mode: "headed",
        manualAuthProvider: normProvider,
        ...(manual.browserPid
          ? {
            manualAuthOwner: {
              pid: manual.browserPid,
              generation: starting.generation,
              processStartIdentity: manual.processStartIdentity,
              bootIdentity: manual.bootIdentity,
              provider: normProvider,
            },
          }
          : {}),
        browserLaunch: { product: manual.browserProduct, remoteDebuggingEnabled: false, diagnostic: launchDiagnostic },
      });
      return {
        profileId,
        generation: inProgress.generation,
        ...(manual.browserPid ? { browserPid: manual.browserPid } : {}),
        browserProduct: manual.browserProduct,
        remoteDebuggingEnabled: false as const,
        browserLaunchDiagnostic: launchDiagnostic,
      };
    } catch (error) {
      const latest = profiles.get(profileId);
      if (latest?.generation === starting.generation) {
        recordProviderAuthObservation(profileId, normProvider, "auth_blocked", false);
        const restoredLegacy = normProvider === "chatgpt"
          ? "auth_blocked"
          : (profiles.getProviderAuth(profileId, "chatgpt")?.authState ?? "unknown");
        profiles.transition({
          profileId,
          expectedGeneration: starting.generation,
          status: normProvider === "chatgpt" ? "blocked" : "stopped",
          authState: restoredLegacy,
          clearManualAuthOwner: true,
        });
      }
      throw error;
    }
  }

  async function completeManualAuthenticationOnce(
    profileId: string,
    options?: { provider?: WebUiBrowserProviderId },
  ): Promise<{
    status: "authenticated" | "auth_required" | "auth_blocked";
    reason?: string;
    targets: Array<{ targetId: string; url: string; title: string }>;
  }> {
    let profile = profiles.get(profileId);
    if (!profile) throw new Error("Reviewer browser profile is not registered.");
    // Durable DB handoff provider wins across controller restarts (never a process-local map).
    const durableProvider = profile.manualAuthProvider?.trim().toLowerCase() || undefined;
    const normProvider = (options?.provider?.trim().toLowerCase() || durableProvider || "chatgpt") as WebUiBrowserProviderId;
    const authDriver = providers.require(normProvider);
    const manual = supervisor.getManualProcess(profileId);

    if (manual) {
      if (!manual.hasExited()) {
        profiles.transition({
          profileId,
          expectedGeneration: profile.generation,
          status: "login_required",
          authState: "handoff_pending",
          manualAuthProvider: normProvider,
        });
        return { status: "auth_required", reason: "close_all_chrome_windows_before_handoff", targets: [] };
      }
      try {
        await manual.releaseAfterExit();
      } catch (error) {
        profiles.transition({
          profileId,
          expectedGeneration: profile.generation,
          status: "login_required",
          authState: "handoff_pending",
          manualAuthProvider: normProvider,
        });
        return { status: "auth_required", reason: error instanceof Error ? error.message.slice(0, 240) : "profile_still_owned", targets: [] };
      }
      supervisor.deleteManualProcess(profileId);
    } else if (!supervisor.attachUserDataDir) {
      if (!["manual_auth_in_progress", "handoff_pending"].includes(profile.authState)) {
        throw new Error("No durable manual authentication handoff can be reconciled for this profile.");
      }
      if (profile.manualAuthPid) {
        if (profile.manualAuthGeneration !== profile.generation) {
          profiles.transition({
            profileId,
            expectedGeneration: profile.generation,
            status: "login_required",
            authState: "handoff_pending",
            manualAuthProvider: normProvider,
          });
          return { status: "auth_required", reason: "manual_browser_owner_unverified", targets: [] };
        }
        const ownership = await inspectOwnedProcess({
          pid: profile.manualAuthPid,
          processStartIdentity: profile.manualAuthProcessStartIdentity,
          bootIdentity: profile.manualAuthBootIdentity,
        });
        if (ownership === "same") {
          profiles.transition({
            profileId,
            expectedGeneration: profile.generation,
            status: "login_required",
            authState: "handoff_pending",
            manualAuthProvider: normProvider,
          });
          return { status: "auth_required", reason: "close_all_chrome_windows_before_handoff", targets: [] };
        }
        if (ownership === "unknown") {
          profiles.transition({
            profileId,
            expectedGeneration: profile.generation,
            status: "login_required",
            authState: "handoff_pending",
            manualAuthProvider: normProvider,
          });
          return { status: "auth_required", reason: "manual_browser_owner_unverified", targets: [] };
        }
      }
      const profileDirectory = await profiles.profileDirectory(profileId);
      const profileOwner = await supervisor.observeChromeProfileOwner(profileDirectory);
      if (profileOwner.status === "unknown") {
        profiles.transition({
          profileId,
          expectedGeneration: profile.generation,
          status: "login_required",
          authState: "handoff_pending",
          manualAuthProvider: normProvider,
        });
        return { status: "auth_required", reason: "manual_browser_owner_unverified", targets: [] };
      }
      if (profileOwner.status === "owned" && profileOwner.pid && !profileOwner.remoteDebuggingEnabled) {
        profiles.transition({
          profileId,
          expectedGeneration: profile.generation,
          status: "login_required",
          authState: "handoff_pending",
          manualAuthOwner: {
            pid: profileOwner.pid,
            generation: profile.generation,
            processStartIdentity: profileOwner.processStartIdentity,
            bootIdentity: profileOwner.bootIdentity,
            provider: normProvider,
          },
        });
        return { status: "auth_required", reason: "close_all_chrome_windows_before_handoff", targets: [] };
      }
    }

    // Clear the manual PID now that manual Chrome has exited, while retaining
    // durable `manualAuthProvider` until authentication completes or terminally fails.
    const starting = profiles.transition({
      profileId,
      expectedGeneration: profile.generation,
      status: "starting",
      mode: "headed",
      authState: "handoff_pending",
      clearManualAuthOwner: true,
      manualAuthProvider: normProvider,
    });
    try {
      let chrome = supervisor.getProcess(profileId);
      if (chrome && supervisor.attachUserDataDir) {
        const alive = await chrome.cdp.send<Record<string, unknown>>("Browser.getVersion", {}, undefined, 2_000)
          .then((v) => typeof v.product === "string")
          .catch(() => false);
        if (!alive) {
          await chrome.detach().catch(() => undefined);
          supervisor.deleteProcess(profileId);
          chrome = undefined;
        }
      }
      if (!chrome) {
        chrome = supervisor.attachUserDataDir
          ? await supervisor.attachExisting({ userDataDir: supervisor.attachUserDataDir, generation: starting.generation })
          : await supervisor.launchControlled({
              profileDirectory: await profiles.profileDirectory(profileId),
              generation: starting.generation,
              mode: "headed",
              chromePath: supervisor.chromePath,
              environment: supervisor.environment,
            });
        supervisor.setProcess(profileId, chrome);
      }
      profile = profiles.transition({
        profileId,
        expectedGeneration: starting.generation,
        status: "ready",
        mode: "headed",
        authState: "handoff_pending",
        manualAuthProvider: normProvider,
        browserReady: true,
        browserLaunch: {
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

      if (authenticated) {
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
        if (deps.dispatchOutbox?.resumeSuspendedForProfileProvider) {
          deps.dispatchOutbox.resumeSuspendedForProfileProvider(REVIEW_TURN_EVENT, profileId, normProvider, AUTH_SUSPENSION_PREFIX);
        } else {
          deps.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profileId, AUTH_SUSPENSION_PREFIX);
        }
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
          profileId,
          expectedGeneration: profile.generation,
          status: authBlocked ? "blocked" : "login_required",
          authState: nextProviderAuthState,
          clearManualAuthOwner: true,
        });
      } else {
        const chatgptAuthState = profiles.getProviderAuth(profileId, "chatgpt")?.authState ?? "unknown";
        profiles.transition({
          profileId,
          expectedGeneration: profile.generation,
          status: "ready",
          authState: chatgptAuthState,
          clearManualAuthOwner: true,
        });
      }
      return { status: authBlocked ? "auth_blocked" : "auth_required", reason, targets };
    } catch (error) {
      const latest = profiles.get(profileId);
      recordProviderAuthObservation(profileId, normProvider, "auth_blocked", false);
      if (latest) {
        const legacyAuthState = normProvider === "chatgpt"
          ? "auth_blocked"
          : (profiles.getProviderAuth(profileId, "chatgpt")?.authState ?? "unknown");
        profiles.transition({
          profileId,
          expectedGeneration: latest.generation,
          status: normProvider === "chatgpt" ? "blocked" : (supervisor.hasProcess(profileId) ? "ready" : "stopped"),
          authState: legacyAuthState,
          clearManualAuthOwner: true,
        });
      }
      return { status: "auth_blocked", reason: error instanceof Error ? error.message.slice(0, 240) : "controlled_browser_start_failed", targets: [] };
    }
  }

  return {
    recordProviderAuthObservation,
    beginManualAuthentication(profileId, options) {
      return supervisor.runProfileFlight(profileId, "manual-auth:start", () => beginManualAuthenticationOnce(profileId, options));
    },
    completeManualAuthentication(profileId, options) {
      return supervisor.runProfileFlight(profileId, "manual-auth:complete", () => completeManualAuthenticationOnce(profileId, options));
    },
  };
}
