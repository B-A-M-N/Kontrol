/**
 * Central conversation-lifetime policy for WebUI review routes and browser turns.
 *
 * Public route modes (4 — explicit workflow contracts, never silently reinterpreted):
 *   - `persistent_session_thread`: fresh conversation on the first turn
 *                                  (`fresh_persistent`), promoted to the durable
 *                                  review thread and reused across all subsequent
 *                                  correction rounds (`durable_persistent`) without
 *                                  requiring a provider-native Project binding.
 *   - `persistent_project_thread`: fresh Project-bound conversation on the first
 *                                  turn (`fresh_persistent`), promoted and reused
 *                                  across all subsequent rounds (`durable_persistent`)
 *                                  with verified Project-only isolation (ChatGPT).
 *   - `pinned_conversation`:       explicit human-selected existing conversation
 *                                  (`pinned`), reused after positive verification.
 *   - `isolated_review`:           explicit per-delivery fresh ephemeral conversation
 *                                  (`fresh_ephemeral`) — reserved for isolated
 *                                  consultations, qualification probes, and explicit
 *                                  per-turn isolation (closes on settle; no reuse).
 *
 * Internal browser dispatch policies (4):
 *   - `fresh_ephemeral`:    create fresh tab/chat, bind to attempt only, close on settle
 *   - `fresh_persistent`:   create fresh tab/chat, promote to durable review_threads on
 *                           first accepted prompt, keep alive across changes_requested
 *   - `durable_persistent`: restore & reuse the promoted durable review_threads chat
 *   - `pinned`:             restore & reuse the explicitly pre-bound pinned chat
 */

export type ReviewRouteMode =
  | "pinned_conversation"
  | "isolated_review"
  | "isolated_invocation"
  | "persistent_session_thread"
  | "persistent_project_thread";

/** Canonical public alias for WebUI/review conversation modes (Section 9B). */
export type ReviewConversationMode = ReviewRouteMode;

export type BrowserConversationPolicyKind =
  | "fresh_ephemeral"
  | "fresh_persistent"
  | "durable_persistent"
  | "pinned";

/** Legacy stored value `"fresh"` normalizes to `"fresh_ephemeral"`. */
export type StoredConversationPolicyKind =
  | BrowserConversationPolicyKind
  | "fresh";

export type TurnConversationPolicy =
  | { kind: "fresh_ephemeral" }
  | { kind: "fresh_persistent" }
  | {
      kind: "durable_persistent";
      conversationUrl: string;
      conversationKey: string;
      conversationFingerprint: string;
      bindingRevision: number;
    }
  | {
      kind: "pinned";
      conversationUrl: string;
      conversationKey: string;
      conversationFingerprint: string;
      bindingRevision: number;
    };

export interface ThreadBindingProjection {
  conversationBindingStatus?: string | null;
  conversationUrl?: string | null;
  conversationKey?: string | null;
  conversationFingerprint?: string | null;
  conversationBindingRevision?: number | null;
}

export interface RoutePolicyProjection {
  mode: ReviewRouteMode;
}

export function normalizeStoredConversationPolicy(
  raw: string | null | undefined,
): BrowserConversationPolicyKind {
  if (raw === "fresh_persistent") return "fresh_persistent";
  if (raw === "durable_persistent") return "durable_persistent";
  if (raw === "pinned") return "pinned";
  return "fresh_ephemeral";
}

export function hasDurableConversationBinding(
  thread?: ThreadBindingProjection | null,
): boolean {
  if (!thread) return false;
  return (
    thread.conversationBindingStatus === "bound"
    && Boolean(thread.conversationUrl)
    && Boolean(thread.conversationKey)
    && Boolean(thread.conversationFingerprint)
    && Boolean(thread.conversationBindingRevision)
  );
}

export function conversationBehavior(mode: ReviewRouteMode): {
  mode: ReviewRouteMode;
  requiresPreboundConversation: boolean;
  promotesFirstConversationToThread: boolean;
  ephemeralPerTurn: boolean;
  label: string;
} {
  switch (mode) {
    case "pinned_conversation":
      return {
        mode,
        requiresPreboundConversation: true,
        promotesFirstConversationToThread: false,
        ephemeralPerTurn: false,
        label: "Pinned conversation",
      };
    case "persistent_session_thread":
      return {
        mode,
        requiresPreboundConversation: false,
        promotesFirstConversationToThread: true,
        ephemeralPerTurn: false,
        label: "Persistent session thread",
      };
    case "persistent_project_thread":
      return {
        mode,
        requiresPreboundConversation: false,
        promotesFirstConversationToThread: true,
        ephemeralPerTurn: false,
        label: "Persistent project thread",
      };
    case "isolated_review":
      return {
        mode,
        requiresPreboundConversation: false,
        promotesFirstConversationToThread: false,
        ephemeralPerTurn: true,
        label: "Isolated review",
      };
    case "isolated_invocation":
      return {
        mode,
        requiresPreboundConversation: false,
        promotesFirstConversationToThread: false,
        ephemeralPerTurn: true,
        label: "Isolated external invocation",
      };
  }
}

export function requiresPreboundConversation(mode: ReviewRouteMode): boolean {
  return mode === "pinned_conversation";
}

export function createsFreshConversation(
  mode: ReviewRouteMode,
  thread?: ThreadBindingProjection | null,
): boolean {
  if (mode === "isolated_review" || mode === "isolated_invocation") return true;
  if (mode === "persistent_project_thread" || mode === "persistent_session_thread") {
    return !hasDurableConversationBinding(thread);
  }
  return false;
}

export function reusesDurableConversation(
  mode: ReviewRouteMode,
  thread?: ThreadBindingProjection | null,
): boolean {
  if (mode === "pinned_conversation") return true;
  if (mode === "persistent_project_thread" || mode === "persistent_session_thread") {
    return hasDurableConversationBinding(thread);
  }
  return false;
}

export function isFreshDispatchPolicy(
  policy: StoredConversationPolicyKind | null | undefined,
): boolean {
  const normalized = normalizeStoredConversationPolicy(policy);
  return normalized === "fresh_ephemeral" || normalized === "fresh_persistent";
}

export function isDurableDispatchPolicy(
  policy: StoredConversationPolicyKind | null | undefined,
): boolean {
  const normalized = normalizeStoredConversationPolicy(policy);
  return normalized === "durable_persistent" || normalized === "pinned";
}

export function isPersistentDispatchPolicy(
  policy: StoredConversationPolicyKind | null | undefined,
): boolean {
  const normalized = normalizeStoredConversationPolicy(policy);
  return normalized === "fresh_persistent" || normalized === "durable_persistent";
}

/**
 * Determine whether Kontrol should close the browser target immediately after
 * a turn settles.
 *
 * - `fresh_ephemeral` (isolated_review): YES, close the ephemeral tab.
 * - `fresh_persistent` / `durable_persistent` (persistent_project_thread):
 *   NEVER close on `changes_requested` or non-terminal settlements; keep the
 *   tab bound for the next round. Only release browser target ownership on
 *   terminal verdicts (`approve`, `reject`, `cancel`).
 * - `pinned`: NEVER close the human-owned pinned tab.
 */
export function cleansUpTargetAfterTurn(
  policy: StoredConversationPolicyKind | null | undefined,
  verdict?: "approve" | "reject" | "changes_requested" | "cancel" | "non_terminal",
): boolean {
  const normalized = normalizeStoredConversationPolicy(policy);
  if (normalized === "fresh_ephemeral") return true;
  if (normalized === "fresh_persistent" || normalized === "durable_persistent") {
    return verdict === "approve" || verdict === "reject" || verdict === "cancel";
  }
  return false;
}

/**
 * Resolve the concrete browser dispatch policy for a route + thread pair.
 * Returns `undefined` when `pinned_conversation` lacks a valid durable binding.
 */
export function browserDispatchPolicy(
  route: RoutePolicyProjection,
  thread?: ThreadBindingProjection | null,
): TurnConversationPolicy | undefined {
  const bound = hasDurableConversationBinding(thread);
  switch (route.mode) {
    case "pinned_conversation":
      if (!bound || !thread) return undefined;
      return {
        kind: "pinned",
        conversationUrl: thread.conversationUrl!,
        conversationKey: thread.conversationKey!,
        conversationFingerprint: thread.conversationFingerprint!,
        bindingRevision: thread.conversationBindingRevision!,
      };
    case "persistent_session_thread":
    case "persistent_project_thread":
      if (bound && thread) {
        return {
          kind: "durable_persistent",
          conversationUrl: thread.conversationUrl!,
          conversationKey: thread.conversationKey!,
          conversationFingerprint: thread.conversationFingerprint!,
          bindingRevision: thread.conversationBindingRevision!,
        };
      }
      return { kind: "fresh_persistent" };
    case "isolated_review":
    case "isolated_invocation":
      return { kind: "fresh_ephemeral" };
  }
}

export function handoffInitialStatus(
  route: RoutePolicyProjection,
  thread?: ThreadBindingProjection | null,
): "ready" | "awaiting_attachment" {
  if (route.mode === "pinned_conversation" || route.mode === "isolated_invocation") return "ready";
  if ((route.mode === "persistent_project_thread" || route.mode === "persistent_session_thread") && hasDurableConversationBinding(thread)) {
    return "ready";
  }
  return "awaiting_attachment";
}
