/**
 * ChatGPT implementation of `WebUiProviderDriver`, adapting the existing
 * controller-owned `ChatGptProjectDriver` and `ChatGptPageDriver` without
 * bypassing any Project policy, identity, or generation safety invariants.
 *
 * NOTE: `BrowserController` and `TurnDispatcher` continue to invoke
 * `ChatGptPageDriver`/`ChatGptProjectDriver` directly for the current ChatGPT
 * runtime until multi-provider dispatch cutover is enabled.
 */

import { createHash } from "node:crypto";
import { ChatGptPageDriver } from "./chatgpt-page-driver.js";
import { createChatGptProjectDriver } from "./chatgpt-project-driver.js";
import { canonicalReviewerConversation, reviewerConversationFingerprint, type BoundReviewerTarget } from "./target-binding.js";
import type { ObservedWebUiProject, ObservedWebUiProjectPolicy } from "../webui-projects/service.js";
import {
  WebUiProviderRegistry,
  type ProviderBrowserContext,
  type ProviderConversationObservation,
  type ProviderGenerationObservation,
  type ProviderProjectPolicyObservation,
  type WebUiProviderDriver,
} from "./provider-driver.js";

function toPolicyObservation(
  observed: (ObservedWebUiProject | ObservedWebUiProjectPolicy) & { composerReady?: boolean },
  authRevision?: number,
): ProviderProjectPolicyObservation {
  const loginWall = observed.status === "authentication_required";
  const identityAmbiguous = observed.status === "identity_ambiguous";
  const verified = observed.status === "verified_project"
    && Boolean(observed.projectKey)
    && Boolean(observed.canonicalUrl);
  const policy = observed as ObservedWebUiProjectPolicy;
  const managedInstructionsReadable = policy.instructionsReadable ?? typeof policy.instructionsText === "string";
  const managedInstructionsSha256 = policy.managedContextSha256
    ?? (typeof policy.instructionsText === "string"
      ? createHash("sha256").update(policy.instructionsText).digest("hex")
      : undefined);
  const projectFingerprint = observed.projectKey
    ? createHash("sha256").update(`chatgpt:${observed.projectKey}`).digest("hex")
    : undefined;
  return {
    provider: "chatgpt",
    ...(observed.canonicalUrl ? { projectUrl: observed.canonicalUrl } : {}),
    ...(observed.projectKey ? { projectId: observed.projectKey } : {}),
    ...(observed.title ? { projectName: observed.title } : {}),
    ...(projectFingerprint ? { projectFingerprint } : {}),
    verified,
    loginWall,
    identityAmbiguous,
    memoryMode: observed.memoryMode ?? "unknown",
    sharingStatus: observed.sharingStatus ?? "unknown",
    managedInstructionsReadable,
    ...(managedInstructionsSha256 ? { managedInstructionsSha256 } : {}),
    ...(observed.accountIdentitySha256 ? { accountIdentitySha256: observed.accountIdentitySha256 } : {}),
    accountIdentityAssurance: observed.accountIdentityAssurance === "verified" ? "verified" : "unverified",
    ...(authRevision !== undefined ? { authRevision } : {}),
    ...(observed.composerReady !== undefined ? { composerReady: observed.composerReady } : {}),
  };
}

function makeBoundTarget(input: {
  context: ProviderBrowserContext;
  conversationUrl?: string;
  conversationKey?: string;
  projectKey?: string;
}): BoundReviewerTarget {
  const canonicalUrl = input.conversationUrl ?? (
    input.projectKey ? `https://chatgpt.com/g/${input.projectKey}/project` : "https://chatgpt.com/"
  );
  const key = input.conversationKey ?? "";
  return {
    targetId: input.context.targetId,
    sessionId: input.context.sessionId,
    conversationUrl: canonicalUrl,
    conversationKey: key,
    ...(input.projectKey ? { projectKey: input.projectKey } : {}),
    browserGeneration: input.context.browserGeneration,
  };
}

export class ChatGptProviderDriver implements WebUiProviderDriver {
  readonly provider = "chatgpt" as const;

  async inspectCurrentProject(input: {
    context: ProviderBrowserContext;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.inspectCurrentProject();
    return toPolicyObservation(observed, input.authRevision);
  }

  async openProject(input: {
    context: ProviderBrowserContext;
    binding: import("../webui-projects/types.js").WebUiProjectBinding;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.openProject(input.binding);
    return toPolicyObservation(observed, input.authRevision);
  }

  async verifyProject(input: {
    context: ProviderBrowserContext;
    binding: import("../webui-projects/types.js").WebUiProjectBinding;
    authRevision?: number;
  }): Promise<{ ok: boolean; reason?: string; observation: ProviderProjectPolicyObservation }> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.verifyProject(input.binding);
    const observation = toPolicyObservation(observed, input.authRevision);
    if (observation.loginWall) {
      return { ok: false, reason: "login_required", observation };
    }
    if (observation.identityAmbiguous) {
      return { ok: false, reason: "identity_ambiguous", observation };
    }
    if (input.binding.webuiProjectKey && observation.projectId !== input.binding.webuiProjectKey) {
      return { ok: false, reason: "project_identity_mismatch", observation };
    }
    if (observation.sharingStatus === "shared") {
      return { ok: false, reason: "project_shared_unsupported", observation };
    }
    return {
      ok: observation.verified,
      ...(observation.verified ? {} : { reason: "project_unverified" }),
      observation,
    };
  }

  async createProject(input: {
    context: ProviderBrowserContext;
    projectName: string;
    memoryMode: "project_only";
    managedInstructions: string;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.createProject({
      suggestedTitle: input.projectName,
      memoryMode: input.memoryMode,
      managedInstructions: input.managedInstructions,
    });
    return toPolicyObservation(observed, input.authRevision);
  }

  async readManagedInstructions(input: {
    context: ProviderBrowserContext;
    binding: import("../webui-projects/types.js").WebUiProjectBinding;
  }): Promise<string | undefined> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    return projectDriver.readProjectInstructions(input.binding);
  }

  async writeManagedInstructions(input: {
    context: ProviderBrowserContext;
    binding: import("../webui-projects/types.js").WebUiProjectBinding;
    instructions: string;
  }): Promise<void> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    await projectDriver.writeProjectInstructions(input.binding, input.instructions);
  }

  async openProjectComposer(input: {
    context: ProviderBrowserContext;
    binding: import("../webui-projects/types.js").WebUiProjectBinding;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.openProjectComposer(input.binding);
    return toPolicyObservation(observed, input.authRevision);
  }

  async restoreConversation(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
  }): Promise<{ ok: boolean; reason?: string; observation?: ProviderConversationObservation }> {
    const canonical = canonicalReviewerConversation(input.conversationUrl);
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    const readiness = await pageDriver.inspect(input.expectedConversationKey);
    if (readiness.status !== "ready" && readiness.status !== "generation_active") {
      return { ok: false, reason: readiness.status };
    }
    return {
      ok: true,
      observation: {
        provider: "chatgpt",
        conversationUrl: readiness.conversationUrl,
        conversationKey: readiness.conversationKey,
        conversationFingerprint: reviewerConversationFingerprint(
          readiness.conversationKey,
          input.expectedProjectId ?? canonical.projectKey,
        ),
        ...(input.expectedProjectId ?? canonical.projectKey ? { projectId: input.expectedProjectId ?? canonical.projectKey } : {}),
      },
    };
  }

  async submitFreshTurn(input: {
    context: ProviderBrowserContext;
    promptText: string;
    attemptId: string;
    expectedProjectId?: string;
    conversationTimeoutMs?: number;
  }): Promise<import("./chatgpt-page-driver.js").PromptSubmission> {
    const target = makeBoundTarget({
      context: input.context,
      projectKey: input.expectedProjectId,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    return pageDriver.submitFreshPrompt({
      prompt: input.promptText,
      attemptId: input.attemptId,
      ...(input.conversationTimeoutMs !== undefined ? { conversationTimeoutMs: input.conversationTimeoutMs } : {}),
    });
  }

  async submitTurn(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
    promptText: string;
    attemptId: string;
    baseline?: import("./chatgpt-page-driver.js").TurnBaseline;
  }): Promise<import("./chatgpt-page-driver.js").PromptSubmission> {
    const canonical = canonicalReviewerConversation(input.conversationUrl);
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    const baseline = input.baseline ?? await pageDriver.captureBaseline();
    return pageDriver.submitPrompt({
      prompt: input.promptText,
      attemptId: input.attemptId,
      expectedConversationKey: input.expectedConversationKey,
      baseline,
    });
  }

  async observeGeneration(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
    baseline: import("./chatgpt-page-driver.js").TurnBaseline;
    attemptId?: string;
  }): Promise<ProviderGenerationObservation> {
    const canonical = canonicalReviewerConversation(input.conversationUrl);
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    const readiness = await pageDriver.inspect(input.expectedConversationKey);
    const authBlockedStatuses = new Set([
      "login_required",
      "verification_required",
      "identity_provider_rejected",
      "identity_provider_unsupported_browser",
      "session_expired",
      "authentication_handoff_failed",
    ]);
    if (authBlockedStatuses.has(readiness.status)) {
      return {
        state: "blocked",
        generating: false,
        readyForPrompt: false,
        authBlocked: true,
        authBlockedReason: readiness.status,
      };
    }
    const state = await pageDriver.observeGeneration(input.baseline, input.attemptId);
    return {
      state,
      generating: state === "generating",
      readyForPrompt: readiness.status === "ready",
      authBlocked: false,
    };
  }
}

export function createDefaultWebUiProviderRegistry(): WebUiProviderRegistry {
  const registry = new WebUiProviderRegistry();
  registry.register(new ChatGptProviderDriver());
  return registry;
}
