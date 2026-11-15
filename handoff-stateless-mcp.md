HANDOFF — Kontrol: stateless MCP authorization corrections
Repo: /home/bamn/devspace
Branch: fix/workspace-approval-visibility
Date: 2026-11-15

NOTE ON FILENAMES
The pre-existing /home/bamn/devspace/handoff.md is a DIFFERENT workstream's
record ("Kontrol multipath ingress", branch audit-k02-k04, 2026-10-26). It was
left untouched. This file is the handoff for the stateless-MCP authorization
work on the current branch.

SOURCE OF TRUTH
The work item is the 2026-11-15 audit message (14 findings + 12-case acceptance
matrix). A copy is saved at:
  /home/bamn/.hermes/cache/scratch/review-msg.md
Read that first. This file is only progress state.

=====================================================================
1. REPO STATE
=====================================================================
Base commit: 08aa7587 fix(service): break the boot-time unit ordering cycle
Deployed candidate: 04dc7982698cd8bd (built from 08aa7587). The two new
commits below are NOT built, packaged, qualified, or deployed.

New commits on top of 08aa7587:
  158f6e35  feat(review): resolve reviewer authority for stateless MCP
  64cb4882  fix(process): require a stable caller owner for process ownership

Uncommitted (working tree):
  M src/ui/session-hydration.ts   (hydration single-flight fix)

Working tree is otherwise clean. Production was not touched.

=====================================================================
2. WHAT WAS DONE (mapped to the audit)
=====================================================================

AUDIT ITEM 1 — P0: modern stateless MCP transport incompatible with the
authorization model.  DONE (central resolver).
  - New src/mcp/reviewer-authority.ts: explicit ReviewerAuthority kinds
    (stateful | stateless_scoped | global_recovery | none+reason). Pure/total,
    never throws. No manufactured MCP session id from an HTTP request id.
    Global recovery is granted only via an explicit reviewer_token /
    tunnel_reviewer auth source, never inferred from a missing identity.
  - src/policy-tools.ts, src/bridge/shared.ts, src/bridge/session-tools.ts
    now consume the resolver instead of re-interpreting principalRole /
    mcpSessionId / liveOwner independently.
  - Tests: src/mcp/reviewer-authority.test.ts (PASS),
    src/policy-approval-center.test.ts (PASS; stateless open/list/decide +
    distinct missing-identity denial).

AUDIT ITEM 2 — P1: missing identity reported as an invalid role.  DONE.
  - Missing identity now returns the stable reason
    "reviewer_identity_unavailable" (via reviewerAuthorityErrorText), not a
    wrong-role "requires a different role (current: reviewer)" error.
  - reviewerAuthorityDenial() in bridge/shared.ts is used by the session
    surface tools.

AUDIT ITEM 3 — P0: process ownership collapses to workspace-wide ownership.
  DONE at the manager layer.
  - Removed the `workspace:${workspaceId}` substitute in src/process-sessions.ts
    (start, createSession, launchKey, assertCapacity, getOwnedSession).
  - start() now fails closed when no stable owner is established.
  - Sessions always record their real owner; control/input requires that owner.
  - Read-only observation keeps its separate durable-principal path
    (getDurablePrincipalSession).
  - Client mutation ids stay owner-scoped (no cross-owner adoption).
  - Work-session ownership for authenticated ACP workers is preserved
    (`work-session:<id>`).
  - New regression in src/process-sessions.test.ts: no-owner rejection,
    cross-owner write denied, cross-owner terminate denied, mutation-id
    non-adoption. PASS.
  - Direct-manager fixtures updated to pass the owner production supplies:
    process-sessions.test.ts, workspaces.test.ts, enforcement-layer.test.ts,
    checkpoint-fail-closed.test.ts (the in-memory createMcpServer path now
    passes a connectionContext so the bash tool has a real owner).

AUDIT ITEM 6 (finding 6) — P1: UI rehydration single-flight guard is dead.
  FIXED but UNCOMMITTED (src/ui/session-hydration.ts).
  - Installed host.setRehydrationPromise(localPromise) after constructing the
    promise (the missing assignment the audit called out).
  - Clearing is generation-safe: only the run that still owns the guard clears
    it (`host.rehydrationPromise() === localPromise`).
  - No dedicated single-flight test added yet.

=====================================================================
3. WHAT IS LEFT (mapped to the audit)
=====================================================================

AUDIT ITEM 4 — P0: untrusted conversation headers used in ownership decisions.
  NOT DONE. src/mcp/owner-context.ts still prioritizes conversationId
  (`${prefix}conversation:${conversation}`); src/server/mcp-session-state.ts
  and src/bridge/shared.ts / policy-tools.ts consume it. This is the biggest
  open authorization defect. The audit requires:
    - conversation id stays a label/diagnostic only;
    - authorization on authenticated principal + trusted server-issued context;
    - stateless mode uses an explicitly granted review-context capability;
    - two conversations sharing one reviewer principal stay isolated;
    - careful migration of existing durable owner-context records (do NOT
      silently rewrite them to a less restrictive identity).
  Negative tests required: two conversations, one principal, isolated; a
  changed conversation header never confers ownership.

AUDIT ITEM 3 (remaining sub-items):
  - "Require an explicit recovery capability before transferring process
    control" — not implemented.
  - Checkpoint presentation ownership (src/mcp/tools/workspace-lifecycle.ts
    lines ~498,562) still uses the same workspace-wide pattern — not addressed.
  - The new isolation test is at the ProcessSessionManager level. The audit
    explicitly wants a REAL two-client MCP test (two clients, one workspace),
    not two tool calls sharing one mocked context. Not done.

AUDIT ITEM 5 — P1: reviewer tools disagree about missing identity.
  PARTIAL. Central resolver exists and policy-tools uses it, but verify every
  reviewer-only tool consumes it: grantOwnedBy() returning true when no owner
  resolves, list_policy_grants / revoke_policy_grant, provide_policy_approval.
  Confirm a missing identity never selects the global row.

AUDIT ITEM 7 — P1: approval option retrieval deadlock / UI recovery state.
  NOT DONE. Needed: explicit approval_recovery_unavailable state, preserve the
  partial approval card, explain why buttons are disabled, safe retry of the
  authoritative listing, never guess options, preserve approvalId + original
  retry args. Also mirror result identity into structuredContent
  (tool, workspaceId, approvalId, status, rendererAction) so hosts that drop
  _meta.card still work.

AUDIT ITEM 8 — P1: review-thread activation incompatible with stateless.
  NOT DONE. reviewerThreadContextId() still requires mcpSessionId; activate /
  reattach / claim deliveries fail for modern connections. Needs a dedicated
  server-issued review-thread context bound to principal + thread + route
  epoch + activation grant + expiry/revocation, keeping one-time secrets and
  delivery fencing.

AUDIT ITEM 9 — P1: modern catalogue acknowledgement not client-specific.
  NOT DONE (audit marked DEFERRED hardening). Bind ack to a trustworthy
  client-context identity, or explicitly define it as principal-wide and stop
  presenting it as per-client. Two-client negative test required.

AUDIT ITEM 10 — P2: Retry reports healthy before proving it.
  NOT DONE (DEFERRED). src/ui/connection-lifecycle.ts sets healthy then queues
  rehydration. Needs a separate recovering state; only a successful
  authoritative approval fetch becomes healthy. Keep session-recovery and
  approval-recovery health independent.

AUDIT ITEM 11 — P1: legacy optionless approval records can bypass the strict
offered-option check.  NOT DONE (DEFERRED, negative tests required). Reject
reusable-scope decisions when the durable approval has no authorized options;
never infer a broad grant from a client-supplied decision string.

AUDIT ITEM 12 — P1: verification gaps.
  NOT DONE.
    A. scripts/probe-kontrol-readiness.mjs probes only protocolVersion
       2025-06-18; must run both transports and require an authenticated
       approval-center read on each.
    B. src/server/mcp-transport-parity.test.ts uses a nonexistent approval;
       replace with a full durable lifecycle (open/list/approve/deny/resume/
       one-shot grant/conversation isolation), keeping the negative case.
    C. scripts/approval-visibility-browser.test.mjs uses a fixture; add a
       release-gate test driving a real modern MCP request + durable approval
       + authenticated reviewer + authoritative option retrieval + real
       decision + exact retry.
    D. No current passing COMBINED production-qualification receipt exists for
       this source. Do not claim production qualification from the code-stage
       receipt.

AUDIT ITEM 13 — hardening list.  NOT DONE:
    - stateless-handler admission identity falls back to req.ip (shared
      loopback tunnel admission bucket).
    - normalize missing-identity behavior across every reviewer tool; make the
      authorization mode observable/audited.
    - workspace-app.tsx: preserve selected workspace + pending approval state
      when the approval-center tool returns an authorization error.
    - review-feedback.ts: require uiMutationsAllowed() inside the submission
      function, not only on the rendered button.
    - review-feedback.ts: zero live waiters should read as "original operation
      awaits an authorized retry", not abandonment.
    - workspace-server.ts: ensure critical approval tools survive host
      catalogue limits (first-55 ordering).
    - policy-tools/policy.ts: make grant creation, approval resolution,
      durable event publication, and mutation-receipt reconciliation
      consistent under DB failure injection.
    - tool-policy.ts: complete minimal structured approval context alongside
      _meta.card.
    - diagnostics: report protocol mode, role, trusted-owner presence,
      reviewer capabilities (no secrets).

AUDIT ITEMS 14/15 — qualify the exact artifact + acceptance matrix.
  NOT DONE. None of the 12 acceptance cases is verified on a built candidate.
  After the source fixes: run the full gate, build a NEW candidate (the
  existing 04dc7982698cd8bd qualification cannot transfer to changed code),
  re-run preflight, and only then seek separate cutover authorization.

=====================================================================
4. VERIFICATION STATE (honest)
=====================================================================
PASS (run directly, exit 0):
  npm run typecheck
  src/mcp/reviewer-authority.test.ts
  src/policy-approval-center.test.ts
  src/server/mcp-transport-parity.test.ts
  src/process-sessions.test.ts
  src/workspaces.test.ts
  src/checkpoint-fail-closed.test.ts
  src/enforcement-layer.test.ts
  src/mutation-version.test.ts
  src/process-platform.test.ts
  src/security-invariants.test.ts
  src/agent-pty-review-credential.test.ts
  src/pi-tools-environment.test.ts
  src/work-session-lifecycle.test.ts
  src/review-workflow.filesystem.test.ts
  src/checkpoint-coverage.test.ts
  src/workspace-app-host-lifecycle.test.ts
  (earlier in the session: mcp-session-worker-lifecycle,
   workspace-session-mcp-isolation, mcp-tool-surface-contract,
   mcp-session-cleanup-order, server/mcp-session-metrics)

NOT RUN since the latest edits:
  npm run test (full unit suite)
  npm run build
  npm run gate:beta:code (full 14-phase code gate)
  browser / release-gate acceptance
  packaging + deployment preflight

No production change, no service restart, no deployment.

=====================================================================
5. IMMEDIATE NEXT STEPS (priority order)
=====================================================================
1. Commit the hydration fix and add a rehydration single-flight test
   (workspace activation, second activation while pending, host reconnect,
   workspace switch, pending approval during recovery; assert one owner and
   mutations disabled until the correct recovery completes).
2. Audit item 4: conversation-header ownership, with a migration plan for
   durable owner-context records. P0.
3. Audit item 8: stateless review-thread authority.
4. Audit items 7 + 10: UI recovery states and retry health.
5. Audit item 12: real two-client MCP isolation test + full lifecycle
   transport parity + both-transport readiness probe.
6. Audit item 5 sweep: confirm every reviewer-only tool uses the resolver.
7. Re-run full gate, build a new candidate, qualify, then seek cutover
   authorization separately.

=====================================================================
6. NOTES / PITFALLS
=====================================================================
- The uncommitted src/ui/session-hydration.ts change is small (9 insertions,
  2 deletions) and typechecks; commit it before anything else.
- The process-ownership change is intentionally fail-closed. Any future caller
  that starts a process without a resolvable owner will now be rejected; the
  owner must come from processSessionOwnerId(connectionContext) (worker
  work-session, conversation/logical-client correlation, or stateful
  mcpSessionId). Do not reintroduce a workspace-wide default.
- Finding 4 is a design change with durable-data migration risk. Do it
  separately from the quick fixes, and keep the existing durable owner format
  readable during migration.
- The deployed candidate 04dc7982698cd8bd does NOT contain 158f6e35 or
  64cb4882. Nothing here is live.
