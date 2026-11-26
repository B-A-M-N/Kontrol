/**
 * Multi-provider WebUI browser driver abstraction.
 *
 * Kontrol retains 100% of workflow authority (work sessions, review routes,
 * review threads, submissions, approvals, worker execution identities, and
 * continuations). Provider drivers own ONLY browser-transport operations
 * (authentication inspection, project identity/policy inspection & creation,
 * managed instructions, conversation creation/restoration, prompt submission,
 * and generation observation) for a specific WebUI provider.
 *
 * Every driver operation receives a controller-owned `ProviderBrowserContext`
 * bound to a specific profile, browser generation, CDP client, target, and
 * attached session — NEVER a raw `cdpUrl`.
 */

import type { CdpClient } from "./cdp-client.js";
import type {
  WebUiContextIsolationAssurance,
  WebUiProjectBinding,
  WebUiProjectMemoryMode,
  WebUiProjectSharingStatus,
  WebUiProviderId,
} from "../webui-projects/types.js";
import type {
  DraftPreparationResult,
  GenerationState,
  PreparedPromptDraft,
  PromptSubmission,
  TargetOwnership,
  TurnBaseline,
} from "./turn-types.js";

export type WebUiBrowserProviderId = WebUiProviderId;

/** Runtime support exposed by a registered provider to route configuration. */
export interface WebUiProviderCapabilities {
  supportsNativeReviewDelivery: boolean;
  supportsDeliveryScopedClientSettlement: boolean;
  supportsProjectPolicy: boolean;
  supportsPinnedConversationBinding: boolean;
  /** Supports durable per-work-session conversation reuse without claiming provider-native Project isolation. */
  supportsPersistentSessionThread?: boolean;
}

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
 * Provider-scoped login & opaque account identity observation returned after
 * manual Chrome authentication handoff or session check.
 */
export interface ProviderAuthenticationObservation {
  provider: WebUiProviderId;
  state:
    | "authenticated"
    | "login_required"
    | "verification_required"
    | "auth_blocked"
    | "unknown";
  accountIdentitySha256?: string;
  accountIdentityAssurance: "verified" | "unverified";
  canonicalOrigin?: string;
  observedUrl?: string;
  unsupportedBrowser?: boolean;
  identityProviderRedirect?: boolean;
  navigationUnconfirmed?: boolean;
  reason?: string;
}

/**
 * Full project + isolation policy observation returned by a provider driver.
 *
 * Note on `managedContextSha256`:
 *   Must be the SHA-256 of the unambiguous extracted `<KONTROL_MANAGED_CONTEXT>`
 *   block ONLY — NEVER a fallback hash of the whole instructions document. If
 *   instructions are readable (`managedInstructionsReadable === true`) but the
 *   managed block is absent or ambiguous, `managedContextSha256` MUST be
 *   `undefined` and `verifyProjectPolicy()` MUST fail closed.
 */
export interface ProviderProjectPolicyObservation {
  provider: WebUiProviderId;
  projectUrl?: string;
  projectId?: string;
  projectName?: string;
  projectFingerprint?: string;
  verified: boolean;
  loginWall?: boolean;
  identityAmbiguous?: boolean;
  memoryMode: WebUiProjectMemoryMode;
  contextIsolationAssurance: WebUiContextIsolationAssurance;
  sharingStatus: WebUiProjectSharingStatus;
  managedInstructionsReadable?: boolean;
  managedContextSha256?: string;
  accountIdentitySha256?: string;
  accountIdentityAssurance: "verified" | "unverified";
  authRevision?: number;
  composerReady?: boolean;
}

/** Compatibility alias for callers referencing the observation type. */
export type ProviderProjectObservation = ProviderProjectPolicyObservation;

export interface ProviderConversationObservation {
  provider: WebUiProviderId;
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
  assistantMessageCount?: number;
  attemptPresent?: boolean;
  textSha256?: string;
  textPrefix?: string;
  capturedAt?: string;
}

export interface ProviderTurnHandle {
  provider: WebUiProviderId;
  target: import("./target-binding.js").BoundReviewerTarget;
  context: ProviderBrowserContext;
  driver: WebUiProviderDriver;
  targetOwnership?: TargetOwnership;
}

export interface WebUiProviderDriver {
  readonly provider: WebUiProviderId;
  /** Must describe implemented browser and settlement paths, not roadmap intent. */
  readonly capabilities: Readonly<WebUiProviderCapabilities>;

  /** Canonical URL opened when verifying or initiating provider authentication. */
  authenticationStartUrl(): string;

  /** Inspect current page/session for provider login state and opaque account ID. */
  inspectAuthentication(input: {
    context: ProviderBrowserContext;
  }): Promise<ProviderAuthenticationObservation>;

  inspectCurrentProject(input: {
    context: ProviderBrowserContext;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation>;

  openProject(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation>;

  /**
   * Identity-only verification: proves `provider`, `projectId`, `projectUrl`,
   * and canonical `projectFingerprint` (`webuiProjectFingerprint(provider, projectId)`).
   * Does NOT assert full isolation/context policy (use `verifyProjectPolicy` for that).
   */
  verifyProjectIdentity(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<{ ok: boolean; reason?: string; observation: ProviderProjectPolicyObservation }>;

  /**
   * Full Project policy gate: proves identity (`provider`, `projectId`,
   * `projectUrl`, `projectFingerprint`), `authRevision`, verified matching
   * `accountIdentitySha256`, `sharingStatus === "private"` (unless explicitly
   * allowed), `memoryMode` (`project_only` / `memory_disabled`), readable
   * instructions, and exact extracted `managedContextSha256 === binding.contextPolicySha256`.
   */
  verifyProjectPolicy(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    expectedAuthRevision?: number;
    expectedAccountIdentitySha256?: string;
    allowSharedProject?: boolean;
    requireProjectOnlyIsolation?: boolean;
  }): Promise<{ ok: boolean; reason?: string; observation: ProviderProjectPolicyObservation }>;

  /** Compatibility alias delegating to `verifyProjectPolicy`. */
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
  }): Promise<{ ok: boolean; reason?: string; generationActive?: boolean; observation?: ProviderConversationObservation }>;

  canonicalConversationIdentity(value: string): ProviderConversationObservation | undefined;

  captureTurnBaseline(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
  }): Promise<TurnBaseline>;

  /**
   * Stage 1 of explicit delivery lifecycle: verify destination, inspect composer
   * (preserving foreign human drafts and identifying existing Kontrol drafts),
   * insert & verify draft text, and verify submission readiness WITHOUT crossing
   * the irreversible host submission boundary.
   */
  prepareTurnDraft?(input: {
    context: ProviderBrowserContext;
    isFresh: boolean;
    conversationUrl?: string;
    expectedConversationKey?: string;
    expectedProjectId?: string;
    promptText: string;
    attemptId: string;
    baseline?: TurnBaseline;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  }): Promise<DraftPreparationResult>;

  /**
   * Stage 2 of explicit delivery lifecycle: re-verify exact destination and
   * submission control, invoke `onBeforeSend` immediately before the single
   * irreversible host submission action, and observe authoritative acceptance
   * evidence (never claiming acceptance from URL navigation alone).
   */
  dispatchPreparedDraft?(input: {
    context: ProviderBrowserContext;
    draft: PreparedPromptDraft;
    onBeforeSend?: () => Promise<void> | void;
    conversationTimeoutMs?: number;
  }): Promise<PromptSubmission>;

  submitFreshTurn(input: {
    context: ProviderBrowserContext;
    promptText: string;
    attemptId: string;
    expectedProjectId?: string;
    conversationTimeoutMs?: number;
    onBeforeSend?: () => Promise<void> | void;
  }): Promise<PromptSubmission>;

  submitTurn(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
    promptText: string;
    attemptId: string;
    baseline?: TurnBaseline;
    onBeforeSend?: () => Promise<void> | void;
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
 * Registry mapping WebUI provider IDs to their transport driver
 * implementations. Fails closed on unknown providers and (B-001) requires
 * staged `prepareTurnDraft` + `dispatchPreparedDraft` on production drivers
 * declaring `supportsNativeReviewDelivery`.
 */
export class WebUiProviderRegistry {
  private readonly drivers = new Map<WebUiProviderId, WebUiProviderDriver>();

  register(
    driver: WebUiProviderDriver,
    options?: { allowLegacyStubForTest?: boolean },
  ): void {
    if (
      driver.capabilities.supportsNativeReviewDelivery
      && !options?.allowLegacyStubForTest
      && (typeof driver.prepareTurnDraft !== "function" || typeof driver.dispatchPreparedDraft !== "function")
    ) {
      throw new Error(
        `WebUI provider driver "${driver.provider}" declares supportsNativeReviewDelivery=true and MUST implement staged prepareTurnDraft and dispatchPreparedDraft.`,
      );
    }
    this.drivers.set(driver.provider, driver);
  }

  get(provider: WebUiProviderId): WebUiProviderDriver | undefined {
    return this.drivers.get(provider);
  }

  getCapabilities(provider: WebUiProviderId): Readonly<WebUiProviderCapabilities> | undefined {
    return this.drivers.get(provider)?.capabilities;
  }

  require(provider: WebUiProviderId): WebUiProviderDriver {
    const driver = this.drivers.get(provider);
    if (!driver) {
      throw new Error(`Unsupported WebUI browser provider "${provider}": no provider driver is registered.`);
    }
    return driver;
  }

  listProviders(): WebUiProviderId[] {
    return [...this.drivers.keys()];
  }
}
