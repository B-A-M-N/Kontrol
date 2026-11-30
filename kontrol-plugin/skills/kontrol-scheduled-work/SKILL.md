---
name: kontrol-scheduled-work
description: Durable scheduled jobs in Kontrol — scheduling, result receipts, verification, cancellation, and reconciliation. Use when creating or inspecting scheduled jobs, reading job results, or diagnosing a job that was accepted but not executed.
version: 0.1.0
---

# Kontrol Scheduled Work

Scheduled jobs are durable, principal-owned work that survives restarts and fresh MCP transports. They are durably owned by the authenticated principal; foreign principals cannot read or cancel them.

## Normal flow

```
schedule_job
    ↓            (durable record; dispatch to a registered direct ACP adapter)
get_scheduled_job
    ↓            (job state, attempts, lifecycle events)
get_scheduled_job_result
    ↓            (read-only receipt over runs, submissions, evidence, cancellation)
verify_scheduled_job
    ↓            (reviewer-requested verification against the exact snapshot)
get_scheduled_job_verification
                 (immutable, content-hashed verification report)
```

## Lifecycle invariants

- **Dispatch acceptance is not execution.** A job being accepted by the adapter does not prove the worker started; worker start/stop outcome, dispatch acceptance, and reviewer approval remain separate lifecycle events.
- **Worker completion is not a verified result.** Completion is derived only from authenticated lifecycle evidence bound to the authoritative dispatch attempt. A worker's textual claim never establishes it.
- **Uncertain attempts stay active.** Kontrol persists the dispatch idempotency key before outbound traffic and reconciles rather than blindly redelivering an uncertain launch.
- **Deadlines stop when execution stops**; human review waiting does not consume worker runtime.

## Result receipts

`get_scheduled_job_result` is a read-only receipt with paged report retrieval and explicit execution, review, verification, snapshot, and cancellation fields. It never persists artifacts or otherwise mutates durable state. It projects only evidence for the exact active submission and snapshot: a newer failed report cannot be hidden by an older passing one, and a scheduled pass alone does not claim independent outcome verification.

## Verification

- Verification commands must be declared and allowlisted before dispatch.
- A reviewer starts verification against the exact submitted snapshot in a disposable, network-isolated workspace; the source checkout stays read-only.
- Verification executions are idempotency-bound: identical reviewer requests reuse a running or completed execution; conflicting reuse fails closed; expired executions become durable failures; a new reviewer request creates a separate immutable report.
- Reports are immutable, content-hashed artifacts with bounded pagination.

## Failure and blockers

- Terminal worker failures project bounded, redacted reason, exit code, signal, and stderr-tail evidence for the exact run and attempt; raw adapter diagnostics never persist.
- Temporary blockers retry with persisted exponential backoff and bounded jitter; permanent configuration blockers become `blocked` and need a reviewer retry after correction — never automatic retries.
- `operator_intervention` keeps the original attempt reconcilable and prohibits automatic redispatch.

## Cancellation and reconciliation

Cancellation is durable: a request ID and `cancellation_requested` state are persisted before a worker is contacted; missing remote metadata is not proof of shutdown. Stale attempts cannot resolve current cancellation. Scheduler history, recovery, and reconciliation use bounded cursors and diagnostics for due age, uncertain launches, and unreconciled attempt age.

## Boundaries

- Peer-pull jobs are a separate transport with their own claim/result lifecycle; they are not a scheduled-dispatch target. Do not promise peer execution through `schedule_job`.
- `read_only_audit` and `bounded_file_write` capability availability requires current qualification evidence; check the live catalog rather than assuming.
- Never report a scheduled job as executed, completed, or verified without the corresponding durable receipt.

## When to Use This Skill

- Scheduling durable work and tracking it to a verified result
- Reading job results or verification reports
- Diagnosing accepted-but-not-executed or uncertain dispatch attempts
- Cancelling or reconciling a scheduled job
