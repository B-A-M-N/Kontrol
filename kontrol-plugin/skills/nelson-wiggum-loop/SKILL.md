---
name: nelson-wiggum-loop
description: Reviewer-side Kontrol review rendezvous. Use for direct WebUI review or explicitly delegated bounded worker assistance.
version: 0.3.0
---

# Nelson Wiggum Loop

> "A-okay!" — Nelson Wiggum, the only voice that ends the loop.

The WebUI-side counterpart to `ralphie-muntz-loop`. The active WebUI model is
the reviewer, orchestrator, and inspector. The CLI coding agent is an optional
bounded worker. The loop is not complete until the WebUI signs off "A-okay"
via `provide_review_feedback` with verdict `approve`.

**No polling. No busy loops. Only an authorized review verdict settles a reviewer-gated job.**

## Which workflow is this?

Distinguish the review surfaces before acting:

| Surface | Reviewer action |
|---|---|
| Direct reviewer inspection | Inspect and edit directly in the workspace; no dispatch, no loop |
| Delegated worker execution | `submit_to_coding_agent` (bounded task); this loop is the transport |
| Mission-governed work | Mission contract defines the completion predicate; verdicts still commit through review authority |
| Native ACP continuation | Continue the existing provider session; never start a replacement conversation |
| External participant continuation | Participants claim tasks with execution generations and leases; reviewer independence stays server-enforced |
| Automated browser reviewer settlement | A browser turn carries the review packet; commit the verdict with `provide_review_feedback` using the exact `deliveryId` — prose never settles |
| Interactive MCP Apps review | Human reviews in the current host conversation; the feedback form is the settlement surface |

Never reduplicate a dispatched task because a connection disconnected or a response was delayed. Durable session state — `get_work_result`, `list_pending_reviews`, `await_work_session_events`, the route/thread stores — is the recovery authority, not a previous conversational claim. After any reconnect, re-read before re-dispatching.

## Topology (registry roles)

The agent registry makes the split explicit:

| Name | Role | Meaning |
|------|------|---------|
| worker agent | `agent` | The worker: any registered ACP harness (Codex, Hermes, Crush, Muse, or a compatible adapter), a CLI coding agent, or a PTY-backed worker. Registers at runtime via `POST /acp/agents/register`. Executes tasks, submits work for review. Dispatch only a currently `dispatchable` healthy `role: "agent"` peer returned by `discover_agents`; honor an explicitly requested worker exactly and never reroute to another. Availability is not qualification — `discover_agents` proves transport health only. |
| `webui` | `reviewer` | The reviewer. Seeded by Kontrol as a well-known reviewer entry and the only signer of "A-okay". |

Kontrol is the **broker** that hosts the WebUI's reviewer tool
(`submit_to_coding_agent`) and the WebUI-facing ACP agent
(`kontrol-submit-work-to-webui`).

## The Pattern

```
WebUI (Nelson)                    Kontrol Server                 CLI Coding Agent (Ralphie)
    │                                    │                                │
    ├─ submit_to_coding_agent ──────────►│                                │
    │   (task from the human)            ├─ forward over ACP ─────────────►│
    │                                    │                                ├─ start_work_session
    │                                    │                                ├─ [do work: edit, shell, test]
    │                                    │◄─ submit_for_review ───────────┤
    │                                    │   (or kontrol-submit-work-to-webui via ACP) │
    │                                    ├─ status: awaiting_review        │
    │◄── diff card + feedback form ──────┤                                │
    │                                    │                                ├─ await_review_feedback (BLOCKS)
    │                                    │                                │
    │   human reviews, clicks A-okay ───►├─ provide_review_feedback        │
    │   (verdict: approve)               ├─ feedback committed             │
    │                                    ├─ waiter resolved ──────────────►│
    │                                    │                                ├─ finish, summarize
    │                                    │                                │
    ├── COMPLETION: only when WebUI says "A-okay" ────────────────────────┤
```

## Tools

### WebUI → Agent (Nelson initiates)

| Tool | Purpose |
|------|---------|
| `submit_to_coding_agent` | WebUI submits a task/instruction to the `cli-coding-agent` over ACP. The agent executes and returns its result. (Nelson Wiggum: WebUI → agent.) |

### Agent → WebUI (Ralphie submits back)

| Tool | Purpose |
|------|---------|
| `submit_for_review` | (MCP) Capture a backend-neutral workspace checkpoint and submit structured metadata plus presentation diff for human review. |
| `kontrol-submit-work-to-webui` | (ACP) The coding agent submits completed work to the WebUI for review. Ralphie Muntz terminus. |

### The Completion Gate (WebUI sign-off)

| Tool | Purpose |
|------|---------|
| `provide_review_feedback` | The authenticated reviewer commits the verdict. **`approve` = "A-okay" = the only valid completion.** `changes_requested` loops back; `reject` terminates. |
| `await_review_feedback` | (Agent side) Blocks until the WebUI's feedback arrives. |
| `await_work_session_events` | (Either side, session-read scoped) Event-driven wait for work-session events instead of polling. |
| `get_work_result` | (Read-only, principal-scoped) Durable result projection after dispatch or reconnect. Never dispatches or mutates. After an MCP reconnect, re-read with `get_work_result` rather than redispatching. |
| `post_reviewer_message` | (Reviewer-only) Post a durable reviewer→worker message + event. Fails closed on terminal sessions; does not resume a worker parked on `await_agent_reply` (that needs `resolve_agent_message` or review feedback). |

## WebUI Instructions

When the WebUI is the active surface in a work session:

1. Review, diagnosis, architecture, and code-edit work starts directly in the opened workspace.
2. When bounded worker assistance is explicitly requested, call `discover_agents` first and dispatch only a currently `dispatchable` healthy `role: "agent"` peer. If optional assistance is unavailable, continue directly without an alternate ACP route.
3. The human can type a bounded task into the "Send a task to the coding agent" bar → calls `submit_to_coding_agent`.
4. When a `submit_for_review` / `kontrol-submit-work-to-webui` card arrives, render the checkpoint diff and the feedback form.
5. The human reviews. The available verdicts are `approve`, `changes_requested`, `reject`.
6. **`approve` is the "A-okay"** — it is the sole signal that the loop is complete. Only emit it when the exact submitted snapshot is acceptable.
7. `changes_requested` returns control to the worker with nonempty comments; the loop continues.
8. `reject` ends the session; the worker must stop modifying files.

## Authority boundaries (do not cross these)

- Reviewer-only tools (`submit_to_coding_agent`, `call_acp_agent`, `discover_agents`, `provide_review_feedback`, `post_reviewer_message`, `begin/continue/approve_supervised_work`, review-handoff activation/claim tools) require the reviewer principal. A worker calling them gets `Forbidden`; never present them as worker-callable.
- `webui` is a reviewer, never an ACP worker. Workers cannot approve their own work, assign themselves reviewer authority, invent a reviewer conversation, or alter their loop budget.
- No tool auto-creates a ChatGPT conversation. `prepare_review_thread_activation` mints a one-time expiring grant for an explicitly opened reviewer context; browser conversation creation is disabled unless the operator enables it.
- Caller conversation IDs are correlation data, never authority. Reviewer binding is principal plus the server-issued MCP transport session.
- The two review paths stay distinct: native ACP workers complete through the external review barrier (submission/message stores); PTY workers submit through their credential-scoped tools. Never pretend one originated from the other.

## Completion Criterion

```
NOT complete
  UNTIL  provide_review_feedback(verdict: "approve")

complete  := verdict == "approve"
loop      := verdict == "changes_requested"
terminate := verdict == "reject"
```

The CLI agent MUST NOT declare a session complete while it is `awaiting_review`.
The WebUI MUST NOT emit "A-okay" unless the diff is genuinely acceptable. The
"A-okay" is a human judgment, not a default.

## Session State Machine

```
drafting
  → awaiting_review
  → review_in_progress
  → changes_requested
  → drafting            (loop back)
  → awaiting_review
  → approved (A-okay)   (terminal — COMPLETE)
  → rejected            (terminal)
```

## Architecture

```
┌─────────────────────────────────────────────────┐
│                  MCP Bridge                      │
│                                                  │
│  submit_to_coding_agent()                        │
│    → discover_agents → selectHealthyAgent         │
│    → callRemoteAgent(agentUrl, task)             │
│    → returns agent output to WebUI               │
│                                                  │
│  kontrol-submit-work-to-webui (ACP)              │
│    → reviewCheckpoints.reviewChanges()           │
│    → workSessions.submitForReview()              │
│    → eventStore.appendEvent("review.submitted") │
│    → WebUI renders diff + feedback form         │
│                                                  │
│  provide_review_feedback()                       │
│    → workSessions.submitFeedback()               │
│    → ReviewWaiter.publish(event)                 │
│    → resolves blocked await_review_feedback      │
└─────────────────────────────────────────────────┘
```

The registry (`agent_registry` table, `role` column) records workers and the
reviewer. Initial delegation only uses a healthy HTTP-probed `role: "agent"`.

## When to Use This Skill

- Wiring the review WebUI's "send task to agent" affordance
- Implementing the WebUI ↔ coding-agent completion gate
- Explaining why a session is "stuck" in `awaiting_review`
- Designing agent-to-human review rendezvous patterns
- When someone suggests the agent can self-declare "done" without WebUI sign-off (it can't)

## Mission-Led Work

For enhanced project supervision with acceptance criteria, evidence, findings, and approval blockers, use the kontrol-supervised-mission skill. Ralph/Nelson remains the transport loop; the mission skill defines the completion predicate.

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
