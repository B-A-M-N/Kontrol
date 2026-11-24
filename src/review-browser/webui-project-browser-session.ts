/**
 * WebUiProjectBrowserSession — provider-aware temporary browser target manager
 * for WebUI Project operations.
 *
 * Uses `providers.require(provider)` and checks
 * `driver.capabilities.supportsProjectPolicy` BEFORE opening any browser target
 * or performing any remote Project side effect. Never hardcodes ChatGPT URLs
 * or `createChatGptProjectDriver`.
 */
import { BrowserReadinessError } from "./chatgpt-page-driver.js";
import type {
  ProviderBrowserContext,
  ProviderProjectPolicyObservation,
  WebUiBrowserProviderId,
  WebUiProviderDriver,
  WebUiProviderRegistry,
} from "./provider-driver.js";
import type { ReviewerBrowserProfileStore } from "./profile-store.js";
import type { BrowserProcessSupervisor } from "./browser-process-supervisor.js";
import type { ObservedWebUiProject, ObservedWebUiProjectPolicy } from "../webui-projects/service.js";
import type { WebUiProjectBinding, WebUiProjectProvider } from "../webui-projects/types.js";

function policyObservationToObservedProject(
  obs: ProviderProjectPolicyObservation,
): ObservedWebUiProject {
  const status: ObservedWebUiProject["status"] = obs.loginWall
    ? "authentication_required"
    : obs.identityAmbiguous
      ? "identity_ambiguous"
      : obs.verified && obs.projectId && obs.projectUrl
        ? "verified_project"
        : "not_project";
  return {
    status,
    ...(obs.projectId ? { projectKey: obs.projectId } : {}),
    ...(obs.projectUrl ? { canonicalUrl: obs.projectUrl } : {}),
    ...(obs.projectName ? { title: obs.projectName } : {}),
    memoryMode: obs.memoryMode,
    sharingStatus: obs.sharingStatus,
    ...(obs.accountIdentitySha256 ? { accountIdentitySha256: obs.accountIdentitySha256 } : {}),
    accountIdentityAssurance: obs.accountIdentityAssurance,
  };
}

export interface WebUiProjectBrowserSessionDeps {
  profiles: ReviewerBrowserProfileStore;
  providers: WebUiProviderRegistry;
  supervisor: BrowserProcessSupervisor;
}

export interface WebUiProjectBrowserSession {
  inspectWebUiProject(input: { profileId: string; provider?: WebUiProjectProvider; targetId?: string }): Promise<ObservedWebUiProject>;
  createWebUiProject(input: {
    profileId: string;
    provider?: WebUiProjectProvider;
    suggestedTitle: string;
    memoryMode: "project_only";
    managedInstructions: string;
  }): Promise<ObservedWebUiProject>;
  verifyWebUiProject(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<ObservedWebUiProject>;
  verifyWebUiProjectPolicy(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<ObservedWebUiProjectPolicy>;
  readWebUiProjectInstructions(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<string | undefined>;
  writeWebUiProjectInstructions(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding; instructions: string }): Promise<void>;
}

export function createWebUiProjectBrowserSession(
  deps: WebUiProjectBrowserSessionDeps,
): WebUiProjectBrowserSession {
  const { profiles, providers, supervisor } = deps;

  function requireProjectPolicyDriver(provider?: WebUiProjectProvider): {
    provider: WebUiBrowserProviderId;
    driver: WebUiProviderDriver;
  } {
    const normProvider = (provider?.trim().toLowerCase() || "chatgpt") as WebUiBrowserProviderId;
    const driver = providers.require(normProvider);
    if (!driver.capabilities.supportsProjectPolicy) {
      throw new Error(
        `provider_project_policy_unsupported: WebUI provider "${normProvider}" does not support verified Project policy operations.`,
      );
    }
    return { provider: normProvider, driver };
  }

  async function withProjectTarget<T>(
    profileId: string,
    provider: WebUiProjectProvider | undefined,
    targetId: string | undefined,
    explicitUrl: string | undefined,
    operation: (args: {
      provider: WebUiBrowserProviderId;
      driver: WebUiProviderDriver;
      context: ProviderBrowserContext;
    }) => Promise<T>,
  ): Promise<T> {
    // Fail closed BEFORE touching Chrome if the provider does not support Project policy.
    const { provider: normProvider, driver } = requireProjectPolicyDriver(provider);
    const initialUrl = explicitUrl?.trim() || driver.authenticationStartUrl();
    const profile = await supervisor.ensureProfileReady(profileId);
    const chrome = supervisor.getProcess(profile.id);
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
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", {
      targetId: resolvedTargetId,
      flatten: true,
    });
    const sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
    if (!sessionId) {
      if (createdTemporary) await chrome.cdp.send("Target.closeTarget", { targetId: resolvedTargetId }).catch(() => undefined);
      throw new BrowserReadinessError("browser_transport_failed");
    }
    try {
      await chrome.cdp.send("Page.enable", {}, sessionId);
      await chrome.cdp.send("Runtime.enable", {}, sessionId);
      const context: ProviderBrowserContext = {
        profileId: profile.id,
        browserGeneration: profile.generation,
        cdp: chrome.cdp,
        targetId: resolvedTargetId,
        sessionId,
      };
      return await operation({ provider: normProvider, driver, context });
    } finally {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
      if (createdTemporary) {
        await chrome.cdp.send("Target.closeTarget", { targetId: resolvedTargetId }).catch(() => undefined);
      }
    }
  }

  return {
    inspectWebUiProject(opts) {
      const provider = opts.provider ?? "chatgpt";
      return supervisor.runProfileFlight(opts.profileId, `project:inspect:${provider}:${opts.targetId ?? "current"}`, () =>
        withProjectTarget(opts.profileId, provider, opts.targetId, undefined, async ({ driver, context }) =>
          policyObservationToObservedProject(await driver.inspectCurrentProject({ context })),
        ),
      );
    },

    createWebUiProject(opts) {
      const provider = opts.provider ?? "chatgpt";
      return supervisor.runProfileFlight(opts.profileId, `project:create:${provider}`, () =>
        withProjectTarget(opts.profileId, provider, undefined, undefined, async ({ driver, context }) =>
          policyObservationToObservedProject(await driver.createProject({
            context,
            projectName: opts.suggestedTitle,
            memoryMode: opts.memoryMode,
            managedInstructions: opts.managedInstructions,
          })),
        ),
      );
    },

    verifyWebUiProject(opts) {
      const provider = opts.provider ?? opts.binding.provider ?? "chatgpt";
      return supervisor.runProfileFlight(opts.profileId, `project:verify:${opts.binding.id}`, () =>
        withProjectTarget(opts.profileId, provider, undefined, opts.binding.webuiProjectUrl, async ({ driver, context }) => {
          const result = await driver.verifyProjectIdentity({ context, binding: opts.binding });
          return policyObservationToObservedProject(result.observation);
        }),
      );
    },

    verifyWebUiProjectPolicy(opts) {
      const provider = opts.provider ?? opts.binding.provider ?? "chatgpt";
      return supervisor.runProfileFlight(opts.profileId, `project:verify-policy:${opts.binding.id}`, () =>
        withProjectTarget(opts.profileId, provider, undefined, opts.binding.webuiProjectUrl, async ({ provider: normProvider, driver, context }) => {
          const result = await driver.verifyProjectPolicy({ context, binding: opts.binding });
          const base = policyObservationToObservedProject(result.observation);
          if (base.status !== "verified_project") {
            return base;
          }
          const liveProfile = profiles.get(opts.profileId);
          const providerAuth = profiles.getProviderAuth(opts.profileId, normProvider);
          if (liveProfile && providerAuth && base.accountIdentityAssurance === "verified" && base.accountIdentitySha256) {
            try {
              profiles.recordProviderAccountIdentity({
                profileId: opts.profileId,
                provider: normProvider,
                expectedBrowserGeneration: liveProfile.generation,
                expectedProviderAuthRevision: providerAuth.authRevision,
                accountIdentitySha256: base.accountIdentitySha256,
                assurance: "verified",
              });
            } catch { /* concurrent generation/authRevision update */ }
          }
          return {
            ...base,
            instructionsReadable: Boolean(result.observation.managedInstructionsReadable),
            ...(result.observation.managedContextSha256 ? { managedContextSha256: result.observation.managedContextSha256 } : {}),
          };
        }),
      );
    },

    readWebUiProjectInstructions(opts) {
      const provider = opts.provider ?? opts.binding.provider ?? "chatgpt";
      return supervisor.runProfileFlight(opts.profileId, `project:read-instructions:${opts.binding.id}`, () =>
        withProjectTarget(opts.profileId, provider, undefined, opts.binding.webuiProjectUrl, ({ driver, context }) =>
          driver.readManagedInstructions({ context, binding: opts.binding }),
        ),
      );
    },

    writeWebUiProjectInstructions(opts) {
      const provider = opts.provider ?? opts.binding.provider ?? "chatgpt";
      return supervisor.runProfileFlight(opts.profileId, `project:write-instructions:${opts.binding.id}`, () =>
        withProjectTarget(opts.profileId, provider, undefined, opts.binding.webuiProjectUrl, ({ driver, context }) =>
          driver.writeManagedInstructions({ context, binding: opts.binding, instructions: opts.instructions }),
        ),
      );
    },
  };
}
