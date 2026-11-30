/**
 * Redacted participant-facing browser health projection (Section 11).
 * Extracted from browser-health-projector.ts to keep each module under its
 * decomposition ratchet. Coarse health states only: no profile paths, URLs,
 * cookies, or credentials.
 */
import type { DatabaseHandle } from "../db/client.js";

export interface RedactedBrowserHealthProjection {
  provider: string;
  profileConfigured: boolean;
  profileCount: number;
  authState: "authenticated" | "unauthenticated" | "unknown";
  activeTurnCount: number;
  uncertainTurnCount: number;
  blockedAuthTurnCount: number;
  blockedBrowserTurnCount: number;
}

export function projectRedactedBrowserHealth(
  db: DatabaseHandle,
  options?: { provider?: string; configuredProfileId?: string },
): RedactedBrowserHealthProjection {
  const provider = options?.provider?.trim().toLowerCase() || "chatgpt";
  let profileCount = 0;
  let authState: RedactedBrowserHealthProjection["authState"] = "unknown";
  let activeTurnCount = 0;
  let uncertainTurnCount = 0;
  let blockedAuthTurnCount = 0;
  let blockedBrowserTurnCount = 0;

  try {
    const profiles = db.sqlite.prepare(
      "select id, auth_state as authState from review_browser_profiles",
    ).all() as Array<{ id: string; authState?: string | null }>;
    profileCount = profiles.length;
    const target = options?.configuredProfileId
      ? profiles.find((p) => p.id === options.configuredProfileId)
      : (profiles.length === 1 ? profiles[0] : undefined);
    if (target) {
      try {
        const provAuth = db.sqlite.prepare(
          "select auth_state as authState from review_browser_provider_auth where profile_id = ? and provider = ? limit 1",
        ).get(target.id, provider) as { authState?: string | null } | undefined;
        const effective = provAuth?.authState ?? (provider === "chatgpt" ? target.authState : undefined);
        authState = effective === "authenticated" ? "authenticated" : effective ? "unauthenticated" : "unknown";
      } catch {
        authState = target.authState === "authenticated" ? "authenticated" : "unauthenticated";
      }
    }
  } catch { /* table may not exist in minimal fixtures */ }

  try {
    const turns = db.sqlite.prepare(`
      select state, count(*) as c
        from review_browser_turns
       where state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain', 'blocked_auth', 'blocked_browser')
       group by state
    `).all() as Array<{ state: string; c: number }>;
    for (const row of turns) {
      if (row.state === "uncertain") uncertainTurnCount += row.c;
      else if (row.state === "blocked_auth") blockedAuthTurnCount += row.c;
      else if (row.state === "blocked_browser") blockedBrowserTurnCount += row.c;
      else activeTurnCount += row.c;
    }
  } catch { /* table may not exist in minimal fixtures */ }

  return {
    provider,
    profileConfigured: Boolean(options?.configuredProfileId) || profileCount > 0,
    profileCount,
    authState,
    activeTurnCount,
    uncertainTurnCount,
    blockedAuthTurnCount,
    blockedBrowserTurnCount,
  };
}

