/**
 * BrowserProcessSupervisor — single owner of live Chrome process handles,
 * manual Chrome handles, and per-profile flight serialization.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserTurns, reviewThreads } from "../db/schema.js";
import {
  attachExistingOfficialChrome,
  classifyCdpAttachError,
  inspectChromeProfileOwner,
  inspectOwnedProcess,
  launchManualAuthenticationChrome,
  launchOrReconnectChrome,
  type CdpAttachDiagnostic,
  type ManualChromeAuthentication,
  type OwnedChrome,
  type ReviewerBrowserOwnership,
} from "./chrome-process.js";
import type {
  ReviewerBrowserMode,
  ReviewerBrowserProfile,
  ReviewerBrowserProfileStore,
} from "./profile-store.js";

const LIVE_DISPATCH_STATES = ["leased", "browser_ready", "dispatching", "model_generating"];

export interface BrowserProcessSupervisorDeps {
  database: DatabaseHandle;
  profiles: ReviewerBrowserProfileStore;
  chromePath?: string;
  attachUserDataDir?: string;
  environment?: NodeJS.ProcessEnv;
  launchControlled?: typeof launchOrReconnectChrome;
  launchManualAuthentication?: typeof launchManualAuthenticationChrome;
  attachExisting?: typeof attachExistingOfficialChrome;
  onProfileStopped?: (profileId: string) => void;
}

export interface BrowserProcessSupervisor {
  readonly ownership: ReviewerBrowserOwnership;
  readonly attachUserDataDir?: string;
  readonly launchControlled: typeof launchOrReconnectChrome;
  readonly launchManual: typeof launchManualAuthenticationChrome;
  readonly attachExisting: typeof attachExistingOfficialChrome;
  readonly chromePath?: string;
  readonly environment?: NodeJS.ProcessEnv;
  getProcess(profileId: string): OwnedChrome | undefined;
  setProcess(profileId: string, chrome: OwnedChrome): void;
  deleteProcess(profileId: string): void;
  hasProcess(profileId: string): boolean;
  getLastAttachDiagnostic(profileId: string): CdpAttachDiagnostic | undefined;
  getManualProcess(profileId: string): ManualChromeAuthentication | undefined;
  setManualProcess(profileId: string, manual: ManualChromeAuthentication): void;
  deleteManualProcess(profileId: string): void;
  hasManualProcess(profileId: string): boolean;
  activeTurnCount(profileId: string): number;
  observeChromeProfileOwner(profileDirectory: string): ReturnType<typeof inspectChromeProfileOwner>;
  runProfileFlight<T>(profileId: string, operationKey: string, operation: () => Promise<T>): Promise<T>;
  startProfile(profileId: string, mode?: ReviewerBrowserMode): Promise<ReviewerBrowserProfile>;
  ensureProfileReady(profileId: string): Promise<ReviewerBrowserProfile>;
  stopProfile(profileId: string): Promise<ReviewerBrowserProfile>;
  switchMode(profileId: string, mode: ReviewerBrowserMode): Promise<ReviewerBrowserProfile>;
  close(): Promise<void>;
}

export function createBrowserProcessSupervisor(deps: BrowserProcessSupervisorDeps): BrowserProcessSupervisor {
  const processes = new Map<string, OwnedChrome>();
  const manualProcesses = new Map<string, ManualChromeAuthentication>();
  const profileFlights = new Map<string, { operation: string; promise: Promise<unknown> }>();
  const attachDiagnostics = new Map<string, CdpAttachDiagnostic>();

  const launchControlled = deps.launchControlled ?? launchOrReconnectChrome;
  const launchManual = deps.launchManualAuthentication ?? launchManualAuthenticationChrome;
  const attachExisting = deps.attachExisting ?? attachExistingOfficialChrome;
  const attachUserDataDir = deps.attachUserDataDir?.trim() || undefined;
  const ownership: ReviewerBrowserOwnership = attachUserDataDir
    ? "operator_owned_persistent"
    : "controller_owned";

  const activeTurnCount = (profileId: string): number => deps.database.db.select({ id: reviewBrowserTurns.id })
    .from(reviewBrowserTurns)
    .where(and(eq(reviewBrowserTurns.profileId, profileId), inArray(reviewBrowserTurns.state, LIVE_DISPATCH_STATES)))
    .all().length;

  async function observeChromeProfileOwner(profileDirectory: string) {
    let observation = await inspectChromeProfileOwner(profileDirectory);
    for (let attempt = 0; observation.status === "unknown" && attempt < 4; attempt += 1) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      observation = await inspectChromeProfileOwner(profileDirectory);
    }
    return observation;
  }

  function runProfileFlight<T>(profileId: string, operationKey: string, operation: () => Promise<T>): Promise<T> {
    const flight = profileFlights.get(profileId);
    if (flight) {
      if (flight.operation !== operationKey) {
        return Promise.reject(new Error("A reviewer browser profile operation is already running; wait for that generation to finish."));
      }
      return flight.promise as Promise<T>;
    }
    const promise = operation().finally(() => {
      if (profileFlights.get(profileId)?.promise === promise) profileFlights.delete(profileId);
    });
    profileFlights.set(profileId, { operation: operationKey, promise });
    return promise;
  }

  async function startProfileOnce(profileId: string, mode?: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    const current = deps.profiles.get(profileId);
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
    const starting = deps.profiles.transition({ profileId, expectedGeneration: current.generation, status: "starting", mode: requestedMode });
    try {
      const chrome = attachUserDataDir
        ? await attachExisting({
            userDataDir: attachUserDataDir,
            generation: starting.generation,
          })
        : await launchControlled({
            profileDirectory: await deps.profiles.profileDirectory(profileId),
            generation: starting.generation,
            mode: requestedMode,
            chromePath: deps.chromePath,
            environment: deps.environment,
          });
      processes.set(profileId, chrome);
      attachDiagnostics.delete(profileId);
      return deps.profiles.transition({
        profileId,
        expectedGeneration: starting.generation,
        status: "ready",
        mode: requestedMode,
        browserReady: true,
        browserLaunch: {
          product: chrome.launchDiagnostics.product,
          remoteDebuggingEnabled: chrome.launchDiagnostics.remoteDebuggingEnabled,
          diagnostic: chrome.launchDiagnostics.stderr,
        },
      });
    } catch (error) {
      if (attachUserDataDir) {
        attachDiagnostics.set(profileId, classifyCdpAttachError(error));
      }
      const failed = deps.profiles.get(profileId);
      if (failed?.generation === starting.generation) {
        // A transient browser launch/attach failure is a process/CDP transport
        // failure, NEVER an authentication block. Return status to "stopped" so
        // subsequent ensureProfileReady/qualify calls can retry cleanly without
        // falsely reporting auth_blocked.
        deps.profiles.transition({ profileId, expectedGeneration: starting.generation, status: "stopped" });
      }
      throw error;
    }
  }

  async function stopProfileOnce(profileId: string): Promise<ReviewerBrowserProfile> {
    const current = deps.profiles.get(profileId);
    if (!current) throw new Error("Reviewer browser profile is not registered.");
    if (activeTurnCount(profileId)) {
      throw new Error("A browser dispatch is still running; wait for it to finish or become explicitly uncertain before stopping Chromium.");
    }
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
      if (chrome.ownership === "operator_owned_persistent" || chrome.attachedExternal) {
        await chrome.detach();
      } else {
        await chrome.close();
      }
      processes.delete(profileId);
    }
    deps.onProfileStopped?.(profileId);
    const latest = deps.profiles.get(profileId)!;
    if (latest.status === "stopped" && !latest.manualAuthProvider) return latest;
    return deps.profiles.transition({
      profileId,
      expectedGeneration: latest.generation,
      status: "stopped",
      ...(manual || current.manualAuthPid || current.manualAuthProvider
        ? { authState: "manual_auth_required" as const, clearManualAuthOwner: true }
        : {}),
    });
  }

  async function switchModeOnce(profileId: string, mode: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    const current = deps.profiles.get(profileId);
    if (!current) throw new Error("Reviewer browser profile is not registered.");
    if (activeTurnCount(profileId)) {
      throw new Error("A browser dispatch is still running; wait for it to finish or become explicitly uncertain before switching browser mode.");
    }
    if (processes.has(profileId)) await stopProfileOnce(profileId);
    return startProfileOnce(profileId, mode);
  }

  function startProfile(profileId: string, mode?: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    const current = deps.profiles.get(profileId);
    if (!current) return Promise.reject(new Error("Reviewer browser profile is not registered."));
    const requestedMode = mode ?? current.mode;
    return runProfileFlight(profileId, `mode:${requestedMode}`, () => startProfileOnce(profileId, requestedMode));
  }

  function stopProfile(profileId: string): Promise<ReviewerBrowserProfile> {
    return runProfileFlight(profileId, "stop", () => stopProfileOnce(profileId));
  }

  function switchMode(profileId: string, mode: ReviewerBrowserMode): Promise<ReviewerBrowserProfile> {
    return runProfileFlight(profileId, `mode:${mode}`, () => switchModeOnce(profileId, mode));
  }

  async function ensureProfileReady(profileId: string): Promise<ReviewerBrowserProfile> {
    const current = deps.profiles.get(profileId);
    if (!current) throw new Error("Reviewer browser profile is not registered.");
    if (
      processes.has(profileId)
      && current.generation > 0
      && current.status !== "stopped"
      && current.status !== "recovering"
      && current.status !== "blocked"
    ) {
      return current;
    }
    if (["manual_auth_in_progress", "handoff_pending"].includes(current.authState)) {
      throw new Error(`Reviewer browser profile "${profileId}" is in ${current.authState}; complete manual authentication first.`);
    }
    return startProfile(profileId, current.mode);
  }

  async function close(): Promise<void> {
    for (const [profileId, manual] of manualProcesses) {
      const closed = await manual.close();
      if (!closed) throw new Error(`Manual Chrome for reviewer profile ${profileId} did not exit during shutdown.`);
      manualProcesses.delete(profileId);
    }
    for (const [profileId, chrome] of processes) {
      if (chrome.ownership === "operator_owned_persistent" || chrome.attachedExternal) {
        await chrome.detach();
      } else {
        await chrome.close();
      }
      processes.delete(profileId);
      const profile = deps.profiles.get(profileId);
      if (profile && profile.status !== "stopped") {
        deps.profiles.transition({ profileId, expectedGeneration: profile.generation, status: "stopped" });
      }
    }
  }

  void reviewThreads;
  return {
    ownership,
    attachUserDataDir,
    launchControlled,
    launchManual,
    attachExisting,
    chromePath: deps.chromePath,
    environment: deps.environment,
    getProcess: (id) => processes.get(id),
    setProcess: (id, chrome) => {
      attachDiagnostics.delete(id);
      processes.set(id, chrome);
    },
    deleteProcess: (id) => { processes.delete(id); },
    hasProcess: (id) => processes.has(id),
    getLastAttachDiagnostic: (id) => attachDiagnostics.get(id),
    getManualProcess: (id) => manualProcesses.get(id),
    setManualProcess: (id, manual) => { manualProcesses.set(id, manual); },
    deleteManualProcess: (id) => { manualProcesses.delete(id); },
    hasManualProcess: (id) => manualProcesses.has(id),
    activeTurnCount,
    observeChromeProfileOwner,
    runProfileFlight,
    startProfile,
    ensureProfileReady,
    stopProfile,
    switchMode,
    close,
  };
}
