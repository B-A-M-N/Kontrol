---
name: kontrol-supervised-mission
description: Mission-led Kontrol ACP supervision. Use when starting or continuing enhanced project work with begin_supervised_work, inspect_supervised_work, continue_supervised_work, approve_supervised_work, run_mission_verification, acceptance criteria, evidence, findings, work orders, or mission approval gates.
version: 0.2.0
---

# Kontrol Supervised Mission

Kontrol can run a coding agent through a mission contract instead of a loose task. The mission contract is the control plane: objective, desired outcome, constraints, non-goals, required acceptance criteria, evidence, findings, work orders, correction rounds, and approval blockers.

Use this skill when the user wants Kontrol to drive work to completion, not merely dispatch one task. An ordinary review never becomes supervised delegation merely because the task is complex — missions are opt-in, reviewer-initiated, or explicitly declared through a dispatch `missionContract`.

## Core Rule

A supervised mission is not complete because the worker says it is done. It is complete only when `approve_supervised_work` succeeds against the current submission, current snapshot, required criteria, evidence, and open findings.

## Tools

| Tool | Purpose |
|------|---------|
| `begin_supervised_work` | When the reviewer explicitly requests a mission: create the mission contract, create a work session, dispatch the selected healthy `role: "agent"` worker, and return the supervisor packet. Direct workspace work comes first; missions are opt-in bounded assistance. |
| `inspect_supervised_work` | Read the current mission packet: session, mission, criteria, findings, work orders, evidence, approval predicate, and diff summaries. |
| `continue_supervised_work` | Persist reviewer findings/evidence/criterion updates, create the next bounded work order, and request changes. |
| `run_mission_verification` | Reviewer-triggered verification against the exact submitted tree: dependency-aware, read-only checks in a disposable workspace, producing an immutable content-hashed report. |
| `approve_supervised_work` | Approve only when the mission predicate allows it; otherwise returns concrete blocker reasons. |

## Acceptance criteria (schema-accurate)

Criteria use `verificationType` (`test`, `code_inspection`, `runtime_behavior`, `security_review`, `manual_review`) and, for `test` criteria, `verificationCommand`. There is no `verification` field — the schema rejects it.

```json
{
  "id": "dashboard-render",
  "description": "Dashboard renders mission criteria and approval blockers.",
  "priority": "required",
  "verificationType": "test",
  "verificationCommand": "npm run test:ui",
  "verificationScope": "affected",
  "affectedAreas": ["src/ui/"]
}
```

Other field examples: `dependsOnCriterionIds` (dependency-aware scheduling), `verificationGroup` (bounded parallel scheduling), `finalOnly` (run only during final verification), `mutatesWorkspace` (excludes concurrent verification), `runtimeProbe` (required for `runtime_behavior` criteria; loopback HTTP probe). A `test` criterion without a `verificationCommand`, or a `runtime_behavior` criterion without a `runtimeProbe`, is rejected at the tool boundary.

## Completion claim and evidence strength

- `completionClaim: implementation` (default) — completion means delivering and verifying the implementation; `implementation_verified` evidence suffices.
- `completionClaim: real_world_outcome` — requires `outcomeEvidence: outcome_verified` plus `outcomeExpectedBehavior`: the exact user-visible behavior an authenticated external reviewer must observe. It cannot complete from implementation evidence alone.
- `outcomeEvidence: integration_verified` requires at least one `finalVerification` command.

## Verification semantics

- Verification binds to the exact submitted tree, snapshot, and review epoch. Evidence from a different build or snapshot does not qualify the current one; a newer failed report cannot be hidden by an older passing one.
- `affectedAreas` selects affected-area checks; `verificationScope` is `focused`, `affected`, or `full`. Progressive verification runs per round; `finalOnly` criteria gate the final verdict.
- Verification reports are immutable, content-hashed artifacts with bounded pagination; re-execution is reviewer-requested and idempotency-bound.
- `verified_resolved` findings require independent evidence against the exact current submission.

## Supervision decision modes

- `deterministic` — supervisor decisions from the durable predicate.
- `webui_guarded` — decisions gated through the WebUI reviewer transport (`webuiProvider`, `webuiConversationMode`, optional `pinnedTargetId` for pinned conversations).
- Correction rounds are separate from the emergency cycle ceiling; stagnation/failure-fingerprint policy governs normal stopping, and `maxCycles` is only an emergency bound.

## Start Pattern

When creating a mission, include at least one required acceptance criterion. Prefer criteria that can be verified by command output, runtime probe, code inspection, or manual reviewer attestation.

```json
{
  "objective": "Implement the supervisor dashboard",
  "desiredOutcome": "A reviewer can see criteria, findings, evidence, current work order, and approval blockers without using raw MCP tools.",
  "constraints": ["Preserve existing MCP tool contracts", "Do not weaken reviewer authority"],
  "nonGoals": ["Do not redesign the entire UI shell"],
  "acceptanceCriteria": [
    {
      "id": "dashboard-render",
      "description": "Dashboard renders objective, criteria, findings, evidence, and blockers",
      "priority": "required",
      "verificationType": "test",
      "verificationCommand": "npm run test:ui",
      "verificationScope": "affected",
      "affectedAreas": ["src/ui/"]
    }
  ],
  "workOrder": {
    "objectiveForThisTurn": "Build the first usable mission dashboard surface",
    "requiredVerification": ["npm run typecheck", "npm run build"]
  }
}
```

## Review Pattern

After a worker submission, call `inspect_supervised_work` before deciding. Check:

- Required criteria status
- Current evidence and whether it is bound to the latest submission and snapshot
- Open high/blocker findings
- Active work order deliverables
- Incremental diff and cumulative mission diff
- Approval predicate reasons

If the work is not acceptable, use `continue_supervised_work` for the structured, auditable correction round inside the mission (findings, evidence, next work order). The terminal verdict still commits through the review authority: `approve_supervised_work` when the mission predicate allows it, or `provide_review_feedback` on the review loop. A correction round is not an approval.

## Changes Requested

A good continuation includes:

```json
{
  "workSessionId": "...",
  "comments": "The dashboard shows criteria but not evidence binding or blockers.",
  "findings": [
    {
      "severity": "high",
      "scope": "in_scope",
      "description": "Approval blockers are not rendered before approval."
    }
  ],
  "workOrder": {
    "objectiveForThisTurn": "Render approval blockers and evidence binding for the latest submission.",
    "requiredActions": ["Add blocker panel", "Show submissionId and snapshotKind/snapshotRef for evidence", "Add regression coverage"],
    "prohibitedActions": ["Do not bypass approve_supervised_work"],
    "requiredVerification": ["npm run typecheck"]
  }
}
```

Findings carry a disposition (`blocking`, `required_followup`, `advisory`, `future_improvement`) and scope (`in_scope`, `regression`, `out_of_scope`); only blocking/in-scope findings gate the loop.

## Approval Pattern

Use `approve_supervised_work` only after required criteria have current non-agent evidence and blocking findings are resolved or explicitly waived with reasons.

If approval is blocked, report the returned reasons and continue with a bounded work order. Do not call generic approval tools to bypass the mission predicate.

## Evidence Rules

- `agent_claim` evidence is useful context but does not satisfy required criteria by itself.
- Required criteria need current evidence tied to the latest submission and snapshot.
- Manual reviewer inspection is acceptable evidence when no command can prove the criterion.
- Waived findings require a reason.

## Worker handoff and cancellation

Worker handoffs persist an immutable context packet (task, prior work, exact checkpoint, latest reviewer feedback, unresolved requirements) with the packet hash and transfer ID carried through dispatch. Cancellation is durable: it fences new worker actions and continuations while draining already-waiting workers, and terminal state requires confirmed worker cancellation or confirmed absence — not merely missing metadata.

## Authority boundaries (do not cross these)

- Mission tools are conditional on exposure: if `begin_supervised_work` and friends are not in the current tool catalog, missions are unavailable — do not emulate them with generic tools.
- `begin/continue/approve_supervised_work` and `run_mission_verification` are reviewer-only; `inspect_supervised_work` is read-only for any session reader. A worker calling the reviewer tools gets `Forbidden`.
- No tool auto-creates a ChatGPT conversation, and caller conversation IDs are correlation data, never authority.

## Relationship To Ralph/Nelson

Ralph/Nelson is the transport loop: submit, wait, continue, approve. The supervised mission is the product loop: define success, gather evidence, manage findings, and approve only when the durable predicate passes.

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
