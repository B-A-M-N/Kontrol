---
name: kontrol-review-thread
description: Reviewer-thread and conversation-mode handling for Kontrol review loops — isolated, persistent session, persistent project, and pinned modes; stable thread within a loop; skill-locked iteration budget. Use when configuring review routing or binding a reviewer conversation.
version: 0.2.0
---

# Kontrol Review Thread

Kontrol review routes have an explicit conversation mode. The mode is a workflow contract, never silently reinterpreted. Select the mode that matches the work; do not default to "new conversation" when the server has already resolved a valid persistent destination.

## Conversation modes (canonical: `src/review-thread/conversation-policy.ts`)

| Mode | Behavior |
|---|---|
| `persistent_session_thread` | Fresh conversation on the first turn, promoted to the durable review thread and reused across all subsequent correction rounds. No provider-native Project binding required. |
| `persistent_project_thread` | Fresh Project-bound conversation on the first turn, promoted and reused across rounds with verified Project-only isolation. |
| `pinned_conversation` | Explicitly human-selected existing conversation, reused after positive verification. Requires a pre-bound conversation; without one the route stays `awaiting_attachment`. |
| `isolated_review` | Explicit per-delivery fresh ephemeral conversation — isolated consultations, qualification probes, per-turn isolation. Closes on settle; no reuse. |

Internal dispatch policies (`fresh_ephemeral`, `fresh_persistent`, `durable_persistent`, `pinned`) are the browser-level realizations of these modes; do not conflate a route mode with a dispatch policy.

Mode selection is server-resolved. `configure_review_loop` / `submit_to_coding_agent` accept the mode explicitly, or omit it to let the canonical workspace/Project resolver select `persistent_project_thread` for verified bound Projects or `isolated_review` when unbound. Never introduce a second conversation resolver and never second-guess the resolved mode.

## Starting vs continuing vs attaching

- **Starting a new loop** records the durable configuration: review-loop ID, skill ID and version, work session, owner and reviewer principals, route and route epoch, thread ID, host conversation ID, `maxReviewRounds`, admitted and completed rounds, and status (`requested → creating_thread → awaiting_host_activation → bound_and_verified → active → completed | exhausted | rejected | cancelled`).
- **Continuing an existing loop** reuses its durable binding. When a persistent mode already holds a bound conversation, create nothing: deliver into the bound conversation. A new browser tab or database thread record alone never proves a fresh host conversation, and a continuation never starts a replacement conversation.
- **Attaching** (`pinned_conversation`) activates only through the explicit one-time principal-bound grant (`prepare_review_thread_activation` → `activate_review_thread`) after the operator opens the exact conversation. Never send review content to an arbitrary open tab, never reuse another loop's conversation, never invent a host API.

The MCP Apps host adapter declares `createThread: false`: `ui/message` can send into the active host conversation but cannot mint a new ChatGPT conversation by itself. Automated conversation creation, where a transport supports it, requires explicit operator authorization and independent verification.

## Binding validation

Before delivering review content, require proof that: the host conversation differs from every conversation owned by another active loop; it belongs to the intended reviewer principal; the host adapter holds an authenticated live binding; the route epoch matches; the activation grant was consumed exactly once; and no existing thread already owns that conversation. Reject unknown, mismatched, or unverified bindings. A later reconnect restores only the exact bound conversation.

Caller conversation IDs are correlation data, never authority. Reviewer binding is principal plus the server-issued MCP transport session.

## Skill-locked iteration budget

`maxReviewRounds` comes from the governing review-loop skill's validated configuration and is locked to the loop generation at activation. The worker cannot change it; ordinary route updates cannot silently change it. An intentional operator change is an explicit audited reconfiguration that creates a new loop generation. Historical budgets stay auditable. Never silently clamp an unsupported count — validate and return a useful error.

One review round is one newly admitted, immutable submission for review. Clarifications, progress messages, retries, duplicate deliveries, and feedback reads never consume a round.

## Loop lifecycle

Worker submits → immutable snapshot captured → round admitted → bound reviewer thread receives the review packet → reviewer commits authenticated feedback. `approve` ends the loop; `changes_requested` resumes the original worker for the next round in the same conversation; `reject` terminates; exhaustion stops automated correction and asks the operator; `cancel` fences new submissions and continuations and closes the route after safe termination. Round exhaustion is never approval.

## Evidence, not prose

Browser prompt acceptance is transport evidence, never reviewer approval. Generated prose never approves code. Only `provide_review_feedback` / `approve_supervised_work` through authenticated MCP tools commit a verdict, bound to the exact submission hash, snapshot, and review epoch — new changes invalidate an earlier approval.

## Isolation

Two simultaneous loops (different reviewers, same workspace, or same reviewer with two conversations) share nothing: no transcript, credential, reviewer context, or continuation state leaks across them. Paused routes, expired logins, browser reloads, and CDP disconnects suspend only their own thread's queued events until exact re-verification.

## When to Use This Skill

- Configuring review routing for a work session (`configure_review_loop`)
- Choosing between isolated, persistent-session, persistent-project, and pinned modes
- Binding, activating, or re-verifying a reviewer thread
- Enforcing or auditing the skill-locked iteration budget
- Diagnosing cross-thread leakage, stale bindings, or ambiguous acceptance states
