/**
 * Multi-provider WebUI browser driver abstraction.
 *
 * Kontrol retains 100% of workflow authority (work sessions, review routes,
 * review threads, submissions, approvals, worker execution identities, and
 * continuations). Provider drivers own ONLY browser-transport operations
 * (project policy inspection/creation, managed instructions, conversation
 * creation/restoration, prompt submission, and generation observation) for
 * a specific WebUI provider.
 *
 * Every driver operation receives a controller-owned `ProviderBrowserContext`
 * bound to a specific profile, browser generation, CDP client, target, and
 * attached session — NEVER a raw `cdpUrl`.
 */

import type { CdpClient } from "./cdp-client.js";
import type {
  WebUiProjectBinding,
  WebUiProjectMemoryMode,
  WebUiProjectSharingStatus,
} from "../webui-projects/types.js";
import type {
  GenerationState,
  PromptSubmission,
  TurnBaseline,
} from "./chatgpt-page-driver.js";

export type WebUiBrowserProviderId = "chatgpt" | "gemini" | "claude" | (string & {});

/**
 * Controller-owned browser transport handle passed into provider drivers.
 * Ensures all CDP lifecycle, generation fencing, and profile ownership remain
 * with `BrowserController`.
 */
export interface ProviderBrowserContext {
  readonly profileId: string;
  readonly browserGeneration: number;
  readonly cdp: CdpClient;
  readonly targetId: string;
  readonly sessionId: string;
}

/**
 * Full project + isolation policy observation returned by a provider driver.
 * Carries all security/isolation signals required by Kontrol's Project binding
 * verification (account identity, assurance, auth revision, sharing, memory
 * mode, managed instructions readability/hash, and project fingerprint).
 */
export interface ProviderProjectPolicyObservation {
  provider: WebUiBrowserProviderId;
  projectUrl?: string;
  projectId?: string;
  projectName?: string;
  projectFingerprint?: string;
  verified: boolean;
  loginWall?: boolean;
  identityAmbiguous?: boolean;
  memoryMode: WebUiProjectMemoryMode;
  sharingStatus: WebUiProjectSharingStatus;
  managedInstructionsReadable?: boolean;
  managedInstructionsSha256?: string;
  accountIdentitySha256?: string;
  accountIdentityAssurance: "verified" | "unverified";
  authRevision?: number;
  composerReady?: boolean;
}

/** Compatibility alias for callers referencing the observation type. */
export type ProviderProjectObservation = ProviderProjectPolicyObservation;

export interface ProviderConversationObservation {
  provider: WebUiBrowserProviderId;
  conversationUrl: string;
  conversationKey: string;
  conversationFingerprint?: string;
  projectId?: string;
  title?: string;
}

export interface ProviderGenerationObservation {
  state: GenerationState;
  generating: boolean;
  readyForPrompt: boolean;
  authBlocked: boolean;
  authBlockedReason?: string;
}

export interface WebUiProviderDriver {
  readonly provider: WebUiBrowserProviderId;

  inspectCurrentProject(input: {
    context: ProviderBrowserContext;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation>;

  openProject(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation>;

  verifyProject(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<{ ok: boolean; reason?: string; observation: ProviderProjectPolicyObservation }>;

  createProject(input: {
    context: ProviderBrowserContext;
    projectName: string;
    memoryMode: "project_only";
    managedInstructions: string;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation>;

  readManagedInstructions(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
  }): Promise<string | undefined>;

  writeManagedInstructions(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    instructions: string;
  }): Promise<void>;

  openProjectComposer(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation>;

  restoreConversation(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
  }): Promise<{ ok: boolean; reason?: string; observation?: ProviderConversationObservation }>;

  submitFreshTurn(input: {
    context: ProviderBrowserContext;
    promptText: string;
    attemptId: string;
    expectedProjectId?: string;
    conversationTimeoutMs?: number;
  }): Promise<PromptSubmission>;

  submitTurn(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
    promptText: string;
    attemptId: string;
    baseline?: TurnBaseline;
  }): Promise<PromptSubmission>;

  observeGeneration(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
    baseline: TurnBaseline;
    attemptId?: string;
  }): Promise<ProviderGenerationObservation>;
}

/**
 * Registry mapping WebUI provider IDs (`chatgpt`, future `gemini`/`claude`)
 * to their transport driver implementations. Fails closed on unknown providers.
 */
export class WebUiProviderRegistry {
  private readonly drivers = new Map<WebUiBrowserProviderId, WebUiProviderDriver>();

  register(driver: WebUiProviderDriver): void {
    this.drivers.set(driver.provider, driver);
  }

  get(provider: WebUiBrowserProviderId): WebUiProviderDriver | undefined {
    return this.drivers.get(provider);
  }

  require(provider: WebUiBrowserProviderId): WebUiProviderDriver {
    const driver = this.drivers.get(provider);
    if (!driver) {
      throw new Error(`Unsupported WebUI browser provider "${provider}": no provider driver is registered.`);
    }
    return driver;
  }

  listProviders(): WebUiBrowserProviderId[] {
    return [...this.drivers.keys()];
  }
}
