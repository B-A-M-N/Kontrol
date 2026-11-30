---
name: kontrol-approval-governance
description: Human approvals, effective policy, policy grants, and revocation in Kontrol. Use when an approval_required result arrives, when listing or revoking policy grants, or when explaining who may authorize what.
version: 0.1.0
---

# Kontrol Approval Governance

Kontrol separates **permission presentation** from **permission decision**. An automated agent (including a reviewer model) never grants an operation merely because it encountered an approval requirement.

## The distinct operations

1. **Present** — a gated operation returns a durable, retryable `approval_required` result. This is a request, not a failure and not a grant.
2. **Present to human** — the Workspace App approval center lists pending approvals; presentation alone changes nothing.
3. **Decide** — a human (or explicitly authorized reviewer principal) commits the decision through `provide_policy_approval`. Approving one operation authorizes exactly that operation — never a different operation, owner, or workspace.
4. **Consume** — the gated operation re-executes under the recorded grant. Consuming a grant is distinct from creating it.

Automated review settlement authority (`provide_review_feedback`) is separate from human permission authority (`provide_policy_approval`): a review verdict never approves a policy request, and a policy approval never settles a review.

## Effective policy

`describe_effective_policy` returns the effective workspace policy: what is allowed, gated, or denied, and which grants are currently in force. Read it before predicting whether an operation needs approval; do not guess from past behavior.

## Grants

| Tool | Role | Purpose |
|---|---|---|
| `list_pending_approvals` | reviewer | Enumerate pending approval requests |
| `get_approval_status` | reviewer | Read one approval's current state |
| `provide_policy_approval` | reviewer/human authority | Commit an approval or denial for the exact operation fingerprint |
| `open_approval_center` | reviewer | Open the human-facing approval center |
| `describe_effective_policy` | reviewer | Read the effective workspace policy projection |
| `list_policy_grants` | reviewer | List durable policy grants |
| `revoke_policy_grant` / `revoke_policy_grants` | reviewer | Revoke one or more grants; revocation takes effect for subsequent executions |

Grants are durable and reviewer-revocable. Session-scoped grants die with their work session; workspace grants survive restart until explicitly revoked.

## Boundaries

- An `approval_required` result is valid against the gated tool's declared output schema (including tool-specific preview fields); do not treat its preview content as execution.
- Never auto-approve to unblock a workflow. If a gated operation blocks the task, report the pending approval and let the human decide.
- Never claim a grant exists or an approval was committed without reading the corresponding tool result; "the user probably clicked approve" is not evidence.
- Direct MCP policy approval is designed to return promptly; it does not depend on long-running HTTP requests. A blocking wait on human decision is a distinct, explicitly blocking path.

## When to Use This Skill

- Handling `approval_required` results correctly
- Listing, explaining, or revoking policy grants
- Explaining why an operation is gated and who can unblock it
- Keeping review authority and permission authority separate
