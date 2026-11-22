/**
 * Multi-provider WebUI browser driver abstraction.
 *
 * Kontrol retains 100% of workflow authority (work sessions, review routes,
 * review threads, submissions, approvals, worker execution identities, and
 * continuations). Provider drivers own ONLY browser-transport operations
 * (project inspection/creation, conversation creation/restoration, prompt
 * submission, and generation observation) for a specific WebUI provider.
 */

export type WebUiBrowserProviderId = "chatgpt" | "gemini" | "claude" | (string & {});

export interface ProviderProjectObservation {
  provider: WebUiBrowserProviderId;
  projectUrl: string;
  projectId: string;
  projectName?: string;
  verified: boolean;
}

export interface ProviderConversationObservation {
  provider: WebUiBrowserProviderId;
  conversationUrl: string;
  conversationKey: string;
  title?: string;
}

export interface ProviderGenerationObservation {
  generating: boolean;
  readyForPrompt: boolean;
  authBlocked: boolean;
  authBlockedReason?: string;
}

export interface WebUiProviderDriver {
  readonly provider: WebUiBrowserProviderId;

  inspectProject(input: {
    cdpUrl: string;
    projectUrl: string;
  }): Promise<ProviderProjectObservation>;

  createProject(input: {
    cdpUrl: string;
    projectName: string;
    instructions?: string;
  }): Promise<ProviderProjectObservation>;

  verifyProject(input: {
    cdpUrl: string;
    projectUrl: string;
    expectedProjectId: string;
  }): Promise<{ ok: boolean; reason?: string; observation?: ProviderProjectObservation }>;

  createConversation(input: {
    cdpUrl: string;
    projectUrl: string;
  }): Promise<ProviderConversationObservation>;

  restoreConversation(input: {
    cdpUrl: string;
    conversationUrl: string;
    expectedConversationKey: string;
  }): Promise<{ ok: boolean; reason?: string; observation?: ProviderConversationObservation }>;

  submitTurn(input: {
    cdpUrl: string;
    conversationUrl: string;
    promptText: string;
  }): Promise<{ submitted: boolean; reason?: string }>;

  observeGeneration(input: {
    cdpUrl: string;
    conversationUrl: string;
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
