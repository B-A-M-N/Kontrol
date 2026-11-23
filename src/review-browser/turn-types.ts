/** Provider-neutral browser turn contracts shared by all WebUI drivers. */
export interface TurnBaseline {
  conversationKey: string;
  userMessageCount: number;
  assistantMessageCount: number;
  capturedAt: string;
}

export type PromptSubmission =
  | { status: "accepted"; submittedAt: string; conversationKey: string; conversationUrl?: string; conversationFingerprint?: string }
  | { status: "rejected"; reason: string }
  | { status: "uncertain"; reason: string };

export type GenerationState = "not_started" | "generating" | "finished" | "blocked" | "unknown";
