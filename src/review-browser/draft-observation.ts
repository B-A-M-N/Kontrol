/**
 * Provider-neutral composer draft observation & digest classification
 * (B-007, B-008, Section 3 & 10).
 *
 * Strictly reports what is observed in the browser composer WITHOUT deciding
 * whether another Kontrol attempt is active, superseded, abandoned, or eligible
 * for recovery — that decision belongs solely to the durable reviewer-attempt
 * authority (`src/review-thread/`).
 */
import { createHash } from "node:crypto";
import { normalizePromptText, promptNormalizedSha256 } from "./prompt-digest.js";
import type { ComposerDraftObservation } from "./turn-types.js";

/**
 * Observe and classify raw composer contents against the expected immutable
 * Kontrol packet. Never conflates the current expected packet with a different
 * Kontrol packet from another turn.
 */
export function observeComposerDraft(
  rawText: string,
  expectedPrompt: string,
  expectedAttemptId?: string,
): ComposerDraftObservation {
  const normalized = normalizePromptText(rawText);
  if (!normalized) return { kind: "empty" };
  const observedSha256 = createHash("sha256").update(normalized, "utf8").digest("hex");
  const expectedSha256 = promptNormalizedSha256(expectedPrompt);

  const deliveryMatch = normalized.match(/"deliveryId"\s*:\s*"([^"]+)"/);
  const extractedDeliveryId = deliveryMatch?.[1]?.trim() || undefined;

  if (observedSha256 === expectedSha256) {
    return {
      kind: "expected_draft",
      attemptId: expectedAttemptId ?? extractedDeliveryId ?? "",
      observedSha256,
    };
  }

  const hasKontrolProtocol = /"protocol"\s*:\s*"kontrol\./.test(normalized)
    && (/"deliveryId"\s*:\s*"rturn_/.test(normalized) || /"routeId"\s*:\s*"route_/.test(normalized));
  const hasExpectedAttemptMarker = Boolean(expectedAttemptId && normalized.includes(expectedAttemptId));

  if (hasKontrolProtocol || hasExpectedAttemptMarker) {
    return {
      kind: "other_kontrol_draft",
      ...(extractedDeliveryId
        ? { observedAttemptId: extractedDeliveryId }
        : hasExpectedAttemptMarker && expectedAttemptId
          ? { observedAttemptId: expectedAttemptId }
          : {}),
      observedSha256,
    };
  }

  return {
    kind: "foreign_draft",
    observedSha256,
    textLength: normalized.length,
  };
}

/** Compatibility alias for callers migrating to `observeComposerDraft`. */
export const classifyComposerDraft = observeComposerDraft;
