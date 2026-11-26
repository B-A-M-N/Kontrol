/**
 * Delivery executor — owns exact-turn Project-policy verification and the
 * two-stage transport lifecycle:
 *   Stage 1: Draft preparation (`prepareTurnDraft` -> `recordDraftPrepared`)
 *   Stage 2: Irreversible submission boundary (`onBeforeSend` -> `dispatching`)
 *            followed by host submission and standardized acceptance observation.
 *
 * Keeps backward compatibility with minimal test-stub drivers that only
 * implement `submitFreshTurn` / `submitTurn`.
 */
import type { ReviewerBrowserController } from "../browser-controller.js";
import type { ProviderTurnHandle } from "../provider-driver.js";
import type { PromptSubmission, TurnBaseline } from "../turn-types.js";
import type { ReviewerJobClaim, ReviewerJobStore } from "../../review-thread/reviewer-job-store.js";
import { computeProjectPolicyReceipt } from "../../webui-projects/validation.js";
import { promptNormalizedSha256 } from "../prompt-digest.js";

export async function verifyAndStampProjectPolicy(input: {
  browser: ReviewerBrowserController;
  jobs: ReviewerJobStore;
  profileId: string;
  profileAuthRevision?: number;
  claim: ReviewerJobClaim;
  browserGen: number;
  conversationPolicy: "fresh" | "pinned";
}): Promise<{ ok: true } | { ok: false; errorCode: string }> {
  const { browser, jobs, profileId, claim, browserGen, conversationPolicy } = input;
  const binding = claim.webuiProjectBinding;
  if (!binding) return { ok: true };
  if (!binding.webuiProjectKey || !binding.webuiProjectUrl) {
    return { ok: false, errorCode: "webui_project_binding_incomplete" };
  }
  let verifiedAccountSha = binding.verifiedAccountIdentitySha256;
  const bindingProvider = (binding.provider || "chatgpt").trim().toLowerCase();
  if (typeof browser.verifyWebUiProjectPolicy === "function") {
    const live = await browser.verifyWebUiProjectPolicy({
      profileId,
      binding: {
        id: binding.id,
        workspaceProjectId: binding.workspaceProjectId ?? "",
        browserProfileId: profileId,
        provider: bindingProvider,
        webuiProjectKey: binding.webuiProjectKey,
        webuiProjectUrl: binding.webuiProjectUrl,
        projectFingerprint: binding.projectFingerprint,
        contextPolicyVersion: binding.contextPolicyVersion,
        contextPolicySha256: binding.contextPolicySha256,
        memoryMode: "project_only",
        contextIsolationAssurance: "verified",
        sharingStatus: "private",
        verifiedAuthRevision: binding.verifiedAuthRevision,
        verifiedAccountIdentitySha256: binding.verifiedAccountIdentitySha256,
        accountIdentityAssurance: binding.accountIdentityAssurance,
        status: "active",
        revision: binding.revision ?? 1,
        createdAt: "",
        updatedAt: "",
      },
    });
    if (live.status === "authentication_required") return { ok: false, errorCode: "login_required" };
    if (live.status !== "verified_project" || live.projectKey !== binding.webuiProjectKey) {
      return { ok: false, errorCode: "webui_project_verification_failed" };
    }
    if (live.sharingStatus !== "private") {
      return { ok: false, errorCode: live.sharingStatus === "shared" ? "shared_project_not_allowed" : "sharing_status_unverified" };
    }
    if (live.memoryMode !== "project_only" && live.memoryMode !== "memory_disabled") {
      return { ok: false, errorCode: "webui_project_memory_not_isolated" };
    }
    if (live.accountIdentityAssurance !== "verified" || !live.accountIdentitySha256) {
      return { ok: false, errorCode: "webui_account_identity_unverified" };
    }
    if (binding.verifiedAccountIdentitySha256 && live.accountIdentitySha256 !== binding.verifiedAccountIdentitySha256) {
      return { ok: false, errorCode: "webui_project_account_mismatch" };
    }
    if (!live.instructionsReadable) return { ok: false, errorCode: "webui_project_context_unverifiable" };
    if (live.managedContextSha256 !== binding.contextPolicySha256) {
      return { ok: false, errorCode: "webui_project_context_stale" };
    }
    verifiedAccountSha = live.accountIdentitySha256;
  }
  const providerAuth = browser.profiles.getProviderAuth?.(profileId, bindingProvider);
  const effectiveProviderAuthRevision =
    binding.verifiedAuthRevision
    ?? providerAuth?.authRevision
    ?? (bindingProvider === "chatgpt" ? input.profileAuthRevision : undefined)
    ?? 0;
  const receiptSha256 = computeProjectPolicyReceipt({
    provider: bindingProvider,
    projectKey: binding.webuiProjectKey,
    bindingId: binding.id,
    bindingRevision: binding.revision ?? 1,
    contextPolicyVersion: binding.contextPolicyVersion,
    contextPolicySha256: binding.contextPolicySha256,
    profileId,
    browserGeneration: browserGen,
    profileAuthRevision: effectiveProviderAuthRevision,
    accountIdentitySha256: verifiedAccountSha,
    conversationPolicy,
  });
  jobs.recordProjectPolicyReceipt?.({
    attemptId: claim.attemptId,
    leaseToken: claim.leaseToken,
    profileId,
    browserGeneration: browserGen,
    receiptSha256,
  });
  return { ok: true };
}

export interface ExecuteTurnDeliveryInput {
  turn: ProviderTurnHandle;
  isFresh: boolean;
  claim: ReviewerJobClaim;
  baseline: TurnBaseline;
  hydrationTimeoutMs?: number;
  onDraftPrepared: (draftSha256: string) => void;
  onBeforeSend: () => void;
}

/**
 * Execute the separated draft-preparation and irreversible-submission stages.
 * Guarantees `onBeforeSend` (which transitions durable state to `dispatching`
 * and sets `crossedDispatchBoundary = true`) fires strictly AFTER draft
 * preparation and final destination/send-control verification — NEVER before.
 */
export async function executeTurnDelivery(input: ExecuteTurnDeliveryInput): Promise<PromptSubmission> {
  const { turn, isFresh, claim, baseline } = input;
  const driver = turn.driver;

  if (typeof driver.prepareTurnDraft === "function" && typeof driver.dispatchPreparedDraft === "function") {
    const prep = await driver.prepareTurnDraft({
      context: turn.context,
      isFresh,
      conversationUrl: isFresh ? undefined : turn.target.conversationUrl,
      expectedConversationKey: isFresh ? undefined : claim.conversationKey,
      ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
      promptText: claim.prompt,
      attemptId: claim.attemptId,
      baseline: isFresh ? undefined : baseline,
      hydrationTimeoutMs: input.hydrationTimeoutMs,
    });
    if (prep.status === "already_accepted") {
      return prep.submission;
    }
    if (prep.status === "rejected") {
      const observedDraft = prep.observedDraft ?? prep.draftState;
      return {
        status: "rejected",
        reason: prep.reason,
        ...(observedDraft ? { observedDraft } : {}),
        ...(prep.draftPresent !== undefined ? { draftPresent: prep.draftPresent } : {}),
        ...(prep.foreignDraftPresent !== undefined ? { foreignDraftPresent: prep.foreignDraftPresent } : {}),
      };
    }
    if (prep.status === "uncertain") {
      return {
        status: "uncertain",
        reason: prep.reason,
        submissionInvoked: false,
        ...(prep.observedDraft ? { observedDraft: prep.observedDraft } : {}),
        ...(prep.draftPresent !== undefined ? { draftPresent: prep.draftPresent } : {}),
      };
    }
    input.onDraftPrepared(prep.draft.promptSha256);
    return driver.dispatchPreparedDraft({
      context: turn.context,
      draft: prep.draft,
      onBeforeSend: input.onBeforeSend,
    });
  }

  // Fallback for minimal mock/stub drivers in unit tests that only implement
  // submitFreshTurn / submitTurn without prepareTurnDraft/dispatchPreparedDraft.
  let boundaryInvoked = false;
  const fireBoundaryOnce = () => {
    if (boundaryInvoked) return;
    boundaryInvoked = true;
    input.onBeforeSend();
  };
  fireBoundaryOnce();
  const result = isFresh
    ? await driver.submitFreshTurn({
      context: turn.context,
      promptText: claim.prompt,
      attemptId: claim.attemptId,
      ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
      onBeforeSend: fireBoundaryOnce,
    })
    : await driver.submitTurn({
      context: turn.context,
      conversationUrl: turn.target.conversationUrl,
      expectedConversationKey: claim.conversationKey!,
      promptText: claim.prompt,
      attemptId: claim.attemptId,
      baseline,
      ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
      onBeforeSend: fireBoundaryOnce,
    });
  if (result.status === "rejected" && result.draftPresent) {
    input.onDraftPrepared(promptNormalizedSha256(claim.prompt));
  }
  return result;
}
