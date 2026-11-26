/**
 * K-150-005: structured final pre-send observation parsing.
 *
 * Kept separate from the DOM inspection expression so the visibility and exact
 * conversation-identity gates stay reviewable in isolation.
 */
import { canonicalReviewerConversation } from "../target-binding.js";
import { observeComposerDraft } from "../draft-observation.js";
import type { ComposerDraftObservation } from "../turn-types.js";

export type ExpectedSubmissionDestination =
  | { kind: "bound_conversation"; conversationKey: string }
  | { kind: "fresh_provider_home"; expectedOrigin: string; expectedRoute: string }
  | { kind: "fresh_project"; projectKey: string; projectUrl: string };

export interface FinalPreSendSnapshot {
  ok: boolean;
  reason?: string;
  observedDraft: ComposerDraftObservation;
  x?: number;
  y?: number;
  hidden?: boolean;
  documentVisibility?: string;
  conversationKey?: string;
}

type RawObservation = {
  ok?: unknown;
  reason?: unknown;
  text?: unknown;
  x?: unknown;
  y?: unknown;
  hidden?: unknown;
  conversationUrl?: unknown;
  documentVisibility?: unknown;
};

const malformed = (reason: string): FinalPreSendSnapshot => ({
  ok: false,
  reason,
  observedDraft: { kind: "unavailable", reason },
});

export function parseFinalPreSendSnapshot(
  raw: unknown,
  expectedPrompt: string,
  attemptId?: string,
  expectedDestination?: string | ExpectedSubmissionDestination,
): FinalPreSendSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return malformed("composer_observation_malformed");
  const obj = raw as RawObservation;
  const observedDraft: ComposerDraftObservation = typeof obj.text === "string"
    ? observeComposerDraft(obj.text, expectedPrompt, attemptId)
    : { kind: "unavailable", reason: typeof obj.reason === "string" && obj.reason ? obj.reason : "composer_observation_malformed" };
  const fail = (reason: string): FinalPreSendSnapshot => ({ ok: false, reason, observedDraft });
  if (obj.ok !== true) return fail(typeof obj.reason === "string" && obj.reason ? obj.reason : "send_control_ambiguous");
  if (typeof obj.text !== "string") return fail("composer_observation_malformed");
  if (typeof obj.x !== "number" || !Number.isFinite(obj.x) || typeof obj.y !== "number" || !Number.isFinite(obj.y)) {
    return fail("send_control_observation_malformed");
  }
  if (typeof obj.hidden !== "boolean") return fail("visibility_observation_malformed");
  // A hidden tab supplies implicit "hidden" visibility; a visible tab must
  // positively report `visible` rather than relying on an absent property.
  const documentVisibility = typeof obj.documentVisibility === "string"
    ? obj.documentVisibility
    : (obj.hidden ? "hidden" : undefined);
  if (!obj.hidden && documentVisibility !== "visible") return fail("visibility_observation_malformed");
  const conversationUrl = typeof obj.conversationUrl === "string" ? obj.conversationUrl : undefined;
  // A hidden target is rejected before conversation verification; its URL is irrelevant.
  if (!obj.hidden && !conversationUrl) return fail("conversation_observation_malformed");
  const destination: ExpectedSubmissionDestination | undefined = typeof expectedDestination === "string"
    ? { kind: "bound_conversation", conversationKey: expectedDestination }
    : expectedDestination;
  let conversationKey: string | undefined;
  if (!obj.hidden && destination) {
    let matches = false;
    try {
      const observed = new URL(conversationUrl!);
      if (destination.kind === "bound_conversation") {
        conversationKey = canonicalReviewerConversation(conversationUrl!).key;
        matches = conversationKey === destination.conversationKey;
      } else if (destination.kind === "fresh_provider_home") {
        matches = observed.origin === destination.expectedOrigin
          && observed.pathname === destination.expectedRoute
          && !/^\/(?:c|g)\//.test(observed.pathname);
      } else {
        // A Project root is not a conversation URL. Exact origin + route is
        // the authoritative isolation check; unrelated Projects have different
        // routes and are rejected.
        const expectedUrl = new URL(destination.projectUrl);
        matches = observed.origin === expectedUrl.origin
          && observed.pathname === expectedUrl.pathname
          && observed.pathname.includes(destination.projectKey);
      }
    } catch { matches = false; }
    if (!matches) return fail("wrong_conversation");
  }
  return { ok: true, observedDraft, x: obj.x, y: obj.y, hidden: obj.hidden, documentVisibility, conversationKey };
}
