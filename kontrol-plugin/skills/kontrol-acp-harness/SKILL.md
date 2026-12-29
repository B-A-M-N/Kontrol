---
name: kontrol-acp-harness
description: Healthy role=agent dispatch through Kontrol ACP. Use when delegating bounded work to a registered coding-agent harness, checking harness health, or diagnosing dispatch failures. Works with any registered ACP worker (Codex, Hermes, Crush, Muse, and compatible adapters).
version: 0.3.0
---

# Kontrol ACP Harness

Dispatch bounded work to independent ACP worker harnesses. `webui` is a reviewer and is never dispatchable. Registered workers are independent agents with independent identities — never aliases for one session, process, port, credential, or adapter. Harness registration and selection are dynamic: the registry defines which workers exist right now, and the skill does not enumerate a fixed set as the primary abstraction.

## Dispatch precondition (every time)

1. Call `discover_agents` first. Its result is the only authoritative inventory of currently registered, healthy, `role: "agent"` workers.
2. Dispatch only to a currently `dispatchable`, healthy `role: "agent"` peer.
3. If the user or review context names a specific worker, honor it exactly — never silently substitute another adapter. If it is not healthy and dispatchable, report that and stop or fall back per `dispatchIntent`.
4. If no specific worker is requested, prefer the platform-native registered harness, then any healthy `role: "agent"` ACP adapter.
5. Registration is not success until the adapter is reachable, authenticated, and able to negotiate the required ACP interface. A registered-but-unavailable worker is reported as such, never dispatched into.

Availability is not qualification. A worker being `dispatchable` proves transport health, not operational qualification: real provider-backed completion is demonstrated by a completed, independently observed delegated task, not by a `--check`, an HTTP probe, or a synthetic smoke.

## Worker selection (submit_to_coding_agent)

`submit_to_coding_agent` is the primary dispatch tool:

- `agentName` is **optional**. When supplied it is honored exactly — an unavailable explicitly-named worker with `required_delegate` fails, it never falls back to another adapter. When omitted, the server's routing policy prefers the platform-native harness, then any healthy `role: "agent"` peer.
- `dispatchIntent` distinguishes `optional_assist` (delegation is helpful; direct workspace work is an acceptable fallback when nothing is available) from `required_delegate` (delegation is required; unavailability is a visible error, not a silent fallback).
- `call_acp_agent` requires an explicit `agentName` and is the bounded legacy path; prefer `submit_to_coding_agent` for new dispatches.

Actual capabilities come from the worker's registration (`discover_agents` output) and successful runtime negotiation — never from the skill text or the worker's own claims.

## Dispatch result semantics

- Distinguish dispatch acceptance, worker start/stop outcome, and reviewer approval: three separate lifecycle events. A rejected pre-spawn attempt or a failed worker never reports `workerCompleted: true`.
- Statuses: `unavailable` (no healthy worker; `optional_assist` returns a fallback notice, `required_delegate` errors), `failed`, `uncertain` (never redispatch uncertain accepted work), or dispatched.
- Identical retries return the existing dispatch receipt; a retry with changed payload is a conflict. Use bounded retry with backoff for transient transport failures only; terminal authorization failures are not retried.
- Record the last failure category (timeout, spawn failure, protocol refusal, provider authentication, missing stop reason) with the run identity.

## Monitoring, results, and reconnection

- After dispatch, monitor with `await_work_session_events` (event-driven wait, session-read scoped) instead of polling.
- Retrieve the durable outcome with `get_work_result` (read-only projection: run/dispatch attempt, submissions/feedback, agent messages, event tail, lease). It never dispatches, mutates, or releases a lease; `includePatch` is opt-in.
- `get_work_result` is principal-scoped and survives reconnect: after an MCP reconnect, re-read the same work session rather than redispatching.
- Reviewer→worker messaging: `post_reviewer_message` (reviewer-only) posts a durable message + event and fails closed on terminal sessions. A durable note does not resume a worker parked on `await_agent_reply` — that needs a reply (`resolve_agent_message`) or review-feedback continuation.

## Session continuity

ACP provider sessions bind durably to the work session, selected agent, workspace, and provider generation. Continuations reload that exact session and fail closed when it is missing, mismatched, or unsupported. An ACP v1 agent without session-restore support is explicitly non-resumable — never silently start a fresh session and call it a continuation.

Only `end_turn` counts as successful completion. Cancellation, refusal, limits, missing stop reasons, and unknown outcomes do not.

## Optional harness troubleshooting notes

These are troubleshooting references, not the principal workflow. The registry, not this list, defines current workers.

- **Hermes** — native ACP adapter (`acp-hermes-native-adapter`). Ordinary delegation uses worker/run identity plus a valid workspace mutation lease; signed execution grants apply only to read-only audit and bounded-file-write execution modes.
- **Generic stdio ACP workers** (Muse Code and similar) — stdio duplex adapter, ACP v1. Default to ACP v1; never send ACP v2 methods unless negotiated.
- **Isolated adapter instances** (MuseFI, OpenMuse — separately configured wrappers around a shared binary) — verify the actual executable and route belong to the isolated profile, not the base configuration. OpenMuse is restricted to OpenRouter free and stealth models only; never present it as paid-capable.

## Authority boundaries (do not cross these)

- Dispatch tools (`submit_to_coding_agent`, `call_acp_agent`, `discover_agents`) are reviewer-only. A worker calling them gets `Forbidden`.
- Workers cannot approve their own submissions, claim reviewer authority, or alter their dispatch routing.
- Never weaken sandbox, grant, or lease checks to make dispatch succeed.

## When to Use This Skill

- Delegating a bounded task to any registered ACP harness
- Checking whether a worker is registered, healthy, and dispatchable
- Diagnosing a failed, refused, or uncertain dispatch
- Distinguishing worker availability from operational qualification

### Work on the existing session

Ordinary read, review and diagnosis stay direct. Select supervised mission mode
only for an explicit supervised objective with defined acceptance criteria.
For a durable direct audit where the tools are exposed, call `begin_direct_audit`,
inspect and record coverage, and submit structured findings with
`complete_direct_audit`. After reconnect, inspect `get_direct_audit_contract`
and use authorized `reattach_direct_audit`; do not begin a second audit.

A dispatched worker must reuse the bound session. Tool-capable workers submit and
wait using that session; native proxy workers return their turn for server-side
capture. The authorized reviewer opens the exact submission, claims a routed
handoff if required, commits feedback, and inspects the existing continuation.
A finished turn, a delivery receipt, or a prose verdict is not review approval.
