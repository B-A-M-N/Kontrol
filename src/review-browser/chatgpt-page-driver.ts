/**
 * ChatGPT browser page driver facade (Section 10 recomposition).
 *
 * Composes narrow, focused modules under `./chatgpt/`:
 *  - `page-readiness.ts`       (surface/auth inspection & baseline capture)
 *  - `composer-observer.ts`    (composer observation & actionable Send locator)
 *  - `draft-preparation.ts`    (Stage 1 fresh & bound draft preparation)
 *  - `submission-transport.ts` (Stage 2 TOCTOU revalidation & trusted mouse send)
 *  - `acceptance-observer.ts`  (strict DOM acceptance & redacted diagnostics)
 *  - `generation-observer.ts`  (generation supervision & partial text capture)
 *
 * Preserves all existing public exports and contracts.
 */
import type { CdpClient } from "./cdp-client.js";
import type { BoundReviewerTarget } from "./target-binding.js";
import type {
  ComposerDraftObservation,
  DraftPreparationResult,
  GenerationState,
  PreparedPromptDraft,
  PromptSubmission,
  TurnBaseline,
} from "./turn-types.js";
import { inspectComposerDraft } from "./chatgpt/composer-observer.js";
import { prepareChatGptBoundDraft, prepareChatGptFreshDraft } from "./chatgpt/draft-preparation.js";
import {
  observeChatGptGeneration,
  observeChatGptPartialResponse,
  PARTIAL_TEXT_PREFIX_LIMIT,
  waitForChatGptGeneration,
  type PartialResponseObservation,
} from "./chatgpt/generation-observer.js";
import {
  captureChatGptBaseline,
  inspectChatGptFreshHome,
  inspectChatGptPage,
  type AuthenticationFailure,
  type FreshHomeReadiness,
} from "./chatgpt/page-readiness.js";
import { dispatchChatGptPreparedDraft } from "./chatgpt/submission-transport.js";

export {
  BrowserReadinessError,
  normalizePromptText,
  promptNormalizedSha256,
  type BrowserReadiness,
} from "./prompt-digest.js";
export { classifyComposerDraft, observeComposerDraft } from "./draft-observation.js";
export {
  PARTIAL_TEXT_PREFIX_LIMIT,
  type AuthenticationFailure,
  type FreshHomeReadiness,
  type PartialResponseObservation,
};
export type {
  ComposerDraftObservation,
  ComposerDraftState,
  DraftPreparationResult,
  GenerationState,
  PreparedPromptDraft,
  PromptAcceptanceEvidence,
  PromptSubmission,
  TurnBaseline,
} from "./turn-types.js";

export class ChatGptPageDriver {
  constructor(private readonly cdp: CdpClient, private readonly target: BoundReviewerTarget) {}

  async inspectFreshHome(): Promise<FreshHomeReadiness> {
    return inspectChatGptFreshHome(this.cdp, this.target);
  }

  async inspect(expectedKey = this.target.conversationKey) {
    return inspectChatGptPage(this.cdp, this.target, expectedKey);
  }

  async captureBaseline(): Promise<TurnBaseline> {
    return captureChatGptBaseline(this.cdp, this.target);
  }

  async inspectComposerDraft(expectedPrompt: string, attemptId?: string): Promise<ComposerDraftObservation> {
    return inspectComposerDraft(this.cdp, this.target.sessionId, expectedPrompt, attemptId);
  }

  async prepareFreshDraft(input: {
    prompt: string;
    attemptId: string;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  }): Promise<DraftPreparationResult> {
    return prepareChatGptFreshDraft(this.cdp, this.target, input);
  }

  async prepareBoundDraft(input: {
    prompt: string;
    attemptId: string;
    expectedConversationKey: string;
    baseline: TurnBaseline;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  }): Promise<DraftPreparationResult> {
    return prepareChatGptBoundDraft(this.cdp, this.target, input);
  }

  async dispatchPreparedDraft(input: {
    draft: PreparedPromptDraft;
    onBeforeSend?: () => Promise<void> | void;
    conversationTimeoutMs?: number;
  }): Promise<PromptSubmission> {
    return dispatchChatGptPreparedDraft(this.cdp, this.target, input);
  }

  async submitFreshPrompt(input: {
    prompt: string;
    attemptId: string;
    conversationTimeoutMs?: number;
    onBeforeSend?: () => Promise<void> | void;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  }): Promise<PromptSubmission> {
    const prep = await this.prepareFreshDraft({
      prompt: input.prompt,
      attemptId: input.attemptId,
      allowExistingExactDraft: input.allowExistingExactDraft,
      hydrationTimeoutMs: input.hydrationTimeoutMs,
    });
    if (prep.status === "already_accepted") return prep.submission;
    if (prep.status === "rejected") {
      return {
        status: "rejected",
        reason: prep.reason,
        ...(prep.observedDraft ? { observedDraft: prep.observedDraft } : {}),
        ...(prep.draftPresent !== undefined ? { draftPresent: prep.draftPresent } : {}),
        ...(prep.foreignDraftPresent !== undefined ? { foreignDraftPresent: prep.foreignDraftPresent } : {}),
      };
    }
    if (prep.status === "uncertain") {
      return { status: "uncertain", reason: prep.reason, submissionInvoked: false };
    }
    return this.dispatchPreparedDraft({
      draft: prep.draft,
      onBeforeSend: input.onBeforeSend,
      conversationTimeoutMs: input.conversationTimeoutMs,
    });
  }

  async submitPrompt(input: {
    prompt: string;
    attemptId: string;
    expectedConversationKey: string;
    baseline: TurnBaseline;
    onBeforeSend?: () => Promise<void> | void;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  }): Promise<PromptSubmission> {
    const prep = await this.prepareBoundDraft({
      prompt: input.prompt,
      attemptId: input.attemptId,
      expectedConversationKey: input.expectedConversationKey,
      baseline: input.baseline,
      allowExistingExactDraft: input.allowExistingExactDraft,
      hydrationTimeoutMs: input.hydrationTimeoutMs,
    });
    if (prep.status === "already_accepted") return prep.submission;
    if (prep.status === "rejected") {
      return {
        status: "rejected",
        reason: prep.reason,
        ...(prep.observedDraft ? { observedDraft: prep.observedDraft } : {}),
        ...(prep.draftPresent !== undefined ? { draftPresent: prep.draftPresent } : {}),
        ...(prep.foreignDraftPresent !== undefined ? { foreignDraftPresent: prep.foreignDraftPresent } : {}),
      };
    }
    if (prep.status === "uncertain") {
      return { status: "uncertain", reason: prep.reason, submissionInvoked: false };
    }
    return this.dispatchPreparedDraft({
      draft: prep.draft,
      onBeforeSend: input.onBeforeSend,
    });
  }

  async observePartialResponse(baseline: TurnBaseline, attemptId: string): Promise<PartialResponseObservation> {
    return observeChatGptPartialResponse(this.cdp, this.target, baseline, attemptId);
  }

  async observeGeneration(baseline: TurnBaseline, attemptId?: string): Promise<GenerationState> {
    return observeChatGptGeneration(this.cdp, this.target, baseline, attemptId);
  }

  async waitForGeneration(
    baseline: TurnBaseline,
    attemptId: string,
    phase: "start" | "finish",
    timeoutMs = 30 * 60_000,
  ): Promise<GenerationState> {
    return waitForChatGptGeneration(this.cdp, this.target, baseline, attemptId, phase, timeoutMs);
  }
}
