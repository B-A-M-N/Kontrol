---
name: kontrol-federation
description: External and local agent participation in Kontrol — enrollment, capability grants, task claims, execution generations, lease renewal, hierarchical delegation, and reviewer independence. Use when working with federated participants, participant credentials, or delegated subtasks.
version: 0.1.0
---

# Kontrol Federation

Kontrol supports capability-driven participation by external and local agents through a single canonical session engine (`work_sessions`, `acp_runs`, `continuations`) — never a parallel one. Authority is server-enforced at every operation; a participant never becomes a reviewer or owner by delegating, messaging, or holding a credential.

## The four roles

| Role | Authority |
|---|---|
| Owner/reviewer | Governance: enrollment approval, capability grants, credential rotation, revocation, workspace scope. Distinct from ordinary model reviewer authority. |
| Reviewer (model) | Review, feedback, delegation tools. Cannot govern participants. |
| Worker | Executes assigned work, submits for review. Cannot approve, review others, or delegate downward without explicit parent authority. |
| Participant | Exactly its granted capability profile, revalidated against live state on every consequential operation. |

## Lifecycle

1. **Enroll** — `request_participant_enrollment` (idempotent via `clientMutationId`) starts a `pending` enrollment with least-privilege scope `{ kind: "none" }`: no workspace access until governance grants it.
2. **Grant** — a governance authority approves enrollment and grants capabilities and explicit workspace scope (a subset of allowed roots). Raw credentials never appear in tool outputs; approval emits a short-lived one-time exchange handle redeemed out-of-band.
3. **Claim** — participants claim assigned tasks bound to an exact `assignmentId` + `executionGeneration`. Executions enforce unexpired leases clamped to the tightest of requested, assignment, and root deadlines.
4. **Execute + renew** — long executions renew via `renew_participant_task_lease` (bounded). Cross-generation fencing: advancing execution generation fences prior generations' writes.
5. **Settle** — terminal review feedback atomically releases active claims. Cancellation is owned solely by the cancellation service and requires exact identity tuples; uncertain cancellations stay `uncertain` rather than being finalized optimistically.

## Bounded delegation

`delegate_subtask` requires explicit parent work-session authority — there is no generic "supervise" shortcut. Delegation enforces transactional root-level budgets: max depth, max subtasks, max concurrent subtasks, max task runtime, and root deadline. A child work session is admitted through the same canonical admission path as any other.

## Reviewer independence

The participant that executed a task cannot review or approve it. Reviewer independence is enforced server-side (`assertReviewerIndependence`); a participant's submission always awaits a distinct reviewer's verdict.

## Catalog reality (check, don't assume)

Role-specific tool catalogs are enforced at execution, not merely at listing. The host-visible catalog for this connection may intentionally omit governance tools; that omission is a least-privilege boundary, not a bug to route around. Before advertising federation capabilities through a connection, reconcile the live `tools/list` surface with the intended role-specific set. Never expose owner-governance tools to every authenticated client to make them discoverable.

## Boundaries

- Credentials, grant handles, and enrollment secrets never enter tool arguments, logs, or messages.
- Workspace access is confined to granted roots, checked before and after canonicalization; credential and private-state paths are denied by default.
- A participant calling reviewer-only or owner-only tools fails closed — this is the design, not a malfunction to fix.

## When to Use This Skill

- Enrolling or governing external participants
- Claiming participant tasks and renewing execution leases
- Delegating bounded subtasks with budgets
- Explaining why a participant cannot perform a governance or review action
