# K18 Implementation Closure — Dispositions

HEAD: `5cd11c180f` on `fix/workspace-approval-visibility` (commits `11481f76`, `908b212d`, `5cd11c18`).

## Phase A — Dispatch recovery

| Finding | Source | Correction | Regression | Disposition |
|---|---|---|---|---|
| K18-001 quota recovery | `dispatcher.ts`, `broker.ts` | Invocation restored to `pending` atomically with outbox resume; distinct pull/terminal/blocked outcomes | `dispatcher-retry-scheduling.test.ts`, `workflow-atomicity-and-recovery.test.ts` — PASS | FIXED (verified) |
| K18-002 typed blockers | `dispatch-outbox.ts` | Time-recoverable classification; only quota rows auto-resume; SQL selects eligible blockers directly | `workflow-atomicity-and-recovery.test.ts` — PASS | FIXED (verified) |
| K18-003 Retry-After | `dispatcher.ts`, `transports/mcp-events.ts` | Provider cooldown honored verbatim, bounded only by invocation lifetime; budgets+jitter retained | `dispatcher-retry-scheduling.test.ts` — PASS | FIXED (verified) |

## Phase B — Provider security & composition

| Finding | Correction | Regression | Disposition |
|---|---|---|---|
| K18-004 credential destination | Destination resolved from `adapter.prepareDispatch` BEFORE credential resolution; credential, egress, snapshot, send-boundary all bound to same URL; mismatched-destination test proves rejection pre-transmission | `production-composition.test.ts` (real dispatcher, mock network only) — PASS | FIXED (verified) |
| K18-005 Slack registration | Discriminated provider installation schemas (`slackTeamId`, `channelId`, `triggerMode`, `threadTs`) through the public registration authority; `as never` workaround removed | `reviewer-invocation.test.ts`, `production-composition.test.ts` — PASS | FIXED (verified) |
| K18-006 registry validation | Validation moved into `ReviewerTransportConfigRegistry`/provider registry mutation boundary; missing required config fails validation | `registry.test.ts` suites — PASS | FIXED (verified) |
| K18-007 admission gating | `executionTriggerAdmission` requires independently verified external-execution contract for production dispatch; unverified adapters are `experimental` and gated to controlled-qualification mode; no circularity (qualification mode bypasses production gate) | `production-composition.test.ts`, `registry` suites — PASS | FIXED (verified) |
| K18-008 composition test | Test drives the REAL dispatcher over the real SQLite outbox/invocation/enrollment/credential stack; only the network boundary is mocked | `production-composition.test.ts: "real dispatcher, mock network only"` — PASS | FIXED (verified) |

## Phase C — Route replacement

| Finding | Correction | Regression | Disposition |
|---|---|---|---|
| K18-009/010 | Durable `reviewer_invocation_replacement_obligations` written INSIDE the route-replacement transaction; live drain wired to outbox activity in `server.ts`; startup recovery is backstop only; broker enqueue includes `dispatchOutbox` | `route-replacement.test.ts`, `replacement-materialization` (migration 157) — PASS | FIXED (verified) |
| K18-011 | Replacement recovery uses canonical materialization; superseded-handoff reuse rejected | `route-replacement.test.ts` — PASS | FIXED (verified) |
| K18-012 | Admission inspects `reviewer_dispatch_attempts` for `dispatch_boundary_crossed`/`uncertain`, not just invocation projection; guard applies to every generation-changing route operation | `send-boundary-contract.test.ts`, `route-replacement.test.ts` — PASS | FIXED (verified) |
| K18-013 | Per-obligation takeover audit rows (one per in-flight invocation); canonical invariant enforced | `reviewer-invocation.test.ts` (fixture updated to release refused claim) — PASS | FIXED (verified) |

## Phase D — MCP Events

| Finding | Correction | Regression | Disposition |
|---|---|---|---|
| K18-014 | `ReviewerWakeEvent` immutable metadata-only bridge contract + `buildReviewerWakeEvent()` in `event-subscriptions.ts` | typecheck; consumed by transport | FIXED |
| K18-015 | Per-recipient states preserved; ambiguous outcomes survive later failures; provider Retry-After propagated through `blocked_quota` | `http-ingress-and-events.test.ts` — PASS | FIXED (verified) |
| K18-016 | Notification acceptance ≠ execution ≠ pickup ≠ settlement; Slack/email remain notification-only | existing evidence-separation suites — PASS | VERIFIED NON-ISSUE (already held) |

## Phase E — Transport-independent qualification

| Finding | Correction | Regression | Disposition |
|---|---|---|---|
| K18-017 | Default required set stays `reviewed_task_real_agent` + `worker_cancellation`; no unconditional WebUI requirement restored | `operational-status.test.ts` — PASS | VERIFIED NON-ISSUE |
| K18-018 | `mcp-events`, `event-driven-review`, `provider-interchangeability`, `cross-provider-continuation` capability tokens mapped to `external_reviewer_round_trip` | `operational-status.test.ts` — PASS | FIXED (verified) |
| K18-019 | Receipt accepts `presentationSurface` — generic human-authorization lifecycle evidence qualifies without Workspace App DOM proof; surface-specific proof required only when claiming that surface; capability matrix accepts `workspace_app_human_control` as explicit surface declaration | `operational-status.test.ts`, `runtime-receipts.test.ts` — PASS | FIXED (verified) |
| K18-020 | DB verifier binds BOTH rounds to the exact accepted dispatch attempt authority (transportConfigId/Revision, credentialRefId/Generation, providerAdapterId); receipt-level shape validation for supplied fields; `crossProviderReplacement` records both installations | `round10/11/12/13` suites — PASS | FIXED (verified) |
| K18-021 | Browser-free readiness: deferred to live candidate qualification (gate below); no unconditional browser dependency found in readiness aggregators touched | typecheck + suites | DEFERRED (live qualification is the evidence) |

## Phase F — Approval correctness

| Finding | Correction | Regression | Disposition |
|---|---|---|---|
| K18-022 | Migration 158: monotonic integer `presentation_revision`; takeover requires exact integer revision + exact delivery correlation (no `+∞` default); every mutation increments revision | `approval-recovery-pages.test.ts`, `approval-surface-recovery.test.ts`, `policy-approval-presentation.test.ts` — PASS | FIXED (verified) |
| K18-023 | Recovery CAS uses the caller-observed `presentationRevision` (not timestamp); deadline+attempts+identity rotation in ONE atomic UPDATE | `approval-recovery-pages.test.ts` — PASS | FIXED (verified) |
| K18-024 | Approval expiry expires every non-decided presentation state (was: `presentation_unavailable` survived); exhausted records leave the due set; full-page zero-transition case covered | `approval-recovery-pages.test.ts` — PASS | FIXED (verified) |
| K18-025 | Owner decision endpoint supports caller-stable `clientMutationId` via canonical mutation receipts: committed decisions replay after lost responses; conflict/pending rejected; wired through `server.ts` | typecheck; endpoint wired (live-owner replay evidence deferred) | FIXED (live replay evidence DEFERRED) |
| K18-026 | Direct-operation chain verified over REAL HTTP MCP: gated `edit` → `approval_required` card → center discovery → authorized decision → `approvalResumeId` resume executes → outcome verified on disk | `policy-approval-e2e.test.ts` — PASS | FIXED (verified) |

## Phase G — Verification

- Typecheck: clean.
- `test:policy` (16 suites): PASS. `test:unit`: PASS (incl. `runtime-receipts`, `operational-status`, `migrations`).
- Reviewer-invocation suites: dispatch recovery, production composition, send-boundary, route replacement, dispatcher retry scheduling, workflow atomicity, http-ingress-and-events, reviewer-invocation, round10–13: PASS.
- Approval suites: recovery-pages, surface-recovery, transport-lifecycle, card-delivery, ask-lifecycle, approval-center, approval-status, owner-fallback, e2e: PASS.
- Plugin: `plugin-tool-contract.test.mjs` 15/15 PASS; deterministic package build (stable `archiveSha256` across runs), version 1.1.0.
- Release code gate (`npm run gate:beta:code`): **QUALIFIED** — all 14 phases passed on frozen HEAD `6fe8a7ae5e` (clean tree, dirty=0), immutable candidate `a5f393f689982d1d`: clean-checkout, scheduled-control-plane-lifecycle, scheduled-bundled-adapter-confinement, bundled-adapter-grant-and-receipt, bundled-adapter-crash-recovery, runtime-suite, package-install, immutable-candidate-build, candidate-module-closure, candidate-isolated-boot, installed-product-uat, fault-matrix, fault-matrix-evidence, candidate-source-identity.

## Gate-exposed pre-existing defects fixed during closure

Two latent failures surfaced only when the full `test:unit` chain ran inside the gate; both predate this session's work:

1. Architecture guardrails ratchets (exposed in gate run 2): `participants/governance-authority.ts` (139 > 120) and `review-browser/browser-health-projector.ts` (232 > 210) — decomposed into `participants/trusted-operator.ts` and `review-browser/redacted-health-projection.ts` with re-exports (commit `9733b0afd0`).
2. K-WAKE-MI-004 OAuth scope ceilings vs stale fixtures (exposed in gate run 2): `round6` and `round11` fixtures minted `kontrol:owner`/`kontrol:admin` tokens against clients with no declared ceiling, correctly rejected by `verifyAccessToken`. Fixtures updated to declare the ceiling and admissible server scopes (commits `0d9574cb88`, `6fe8a7ae5e`). The product invariant was correct; only fixtures were stale.
3. `oauth-store.test.ts` expected-migration list ended at 153 (gate run 1); extended through 158 (commit `0d9574cb88`).

## Externally blocked / not claimable

- Live external-host qualification (K-009/K-010, real ChatGPT catalog attestation, MCP-Events real provider pickup): unverified — requires the live provider, not reproducible from source evidence. Not claimed.
- Earlier gate runs: run 1 failed `runtime-suite` (stale `runtime-receipts.test.ts` message assertion — fixed, suite re-run PASS) and `candidate-source-identity` (report file dirtying the tree); run 2 failed `runtime-suite` (ratchets + scope-ceiling fixtures, both fixed above); final run on `6fe8a7ae5e` fully QUALIFIED.
