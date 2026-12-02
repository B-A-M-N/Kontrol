# K20 Operational Qualification — Evidence Log

> **Candidate identity reconciliation**:
> - Initial isolated loopback run: `51ee93db34337eb2` (source `f3f81256`, content SHA `64eb065f…`, schema 158).
> - Subsequent pre-remediation code-qualified candidate: `56cebc27f6f8e5bf` (source `8b3096fa`, content SHA `16324b7e…`, schema 158; superseded `51ee93db34337eb2`).
> - Post-remediation candidate (K20-OBS-2, multi-instance service isolation, MCP session identity continuity, delivery timing, durable loopback harness): `00d04a626decc208` (source `e0608d03`, content SHA `6c39e0c9…`, schema 159).
> - R21 operational correctness closure candidate (recipient CAS enforcement, targeted recipient retry obligations, scoped recipient reconciliation, subscription uniqueness & create-before-switch secret rotation, instance-scoped auxiliary units & collision preflight, deterministic fixture-worker harness, `--candidate` runtime acceptance, strict operational evidence correlation): **schema 160** — see Section 9.
> - Production instance (`kontrol-core.service`, build `1100686036a57420`, port 7676, schema 153): **untouched**.

## 1. Isolation verification (Phase A)

- **Artifact integrity**: `verifyReleaseArtifact("releases/51ee93db34337eb2")` →
  `{ok: true, buildId: "51ee93db34337eb2", contentSha256: "64eb065f8748…898"}` —
  matches the recorded candidate digest exactly.
- **Activation-path hazard found**: `kontrol service install` (and
  `restart-kontrol.sh` flows) call `previousMemberUnits()` (src/service.ts:319),
  which classifies **every** `kontrol-*.service` unit in
  `~/.config/systemd/user` as a removable "previous member" of a newly installed
  service; `stopRemovedMembers()` then runs `systemctl stop` on them. Installing
  the candidate as a new service would have **stopped `kontrol-core.service` and
  `kontrol-overlordgpt-instance.service`**. Activation therefore used a dedicated
  foreground process with an explicit environment — no shared tooling touched any
  existing unit. The documented procedure in
  `docs/k20-operational-qualification-profile.md` is corrected by this note: do
  not run `restart-kontrol.sh --prepare-only/--activate-existing` against the
  production installation for isolated qualification.
- **Isolation** (redacted plan, user-approved):
  - process: dedicated PID, `nohup node releases/51ee93db34337eb2/cli.js serve`
  - state/SQLite: `~/.kontrol-k20qual/state/kontrol.sqlite` (fresh, schema 158)
  - port: 17679 loopback (17676/17677 held by other instances)
  - env: `~/.kontrol-k20qual/environment` (0600)
  - workspace roots: `~/.kontrol-k20qual/workspace` (disposable only)
  - production state/config/ingress: untouched; verified by `ss` + `ps` before/after

## 2. Live runtime verification (Phase B)

- `GET /healthz` → `{"ok":true}`; `GET /core-readyz` → `ready: true`,
  `approvalInteractive: true`, all 10 checks ok (database, schema, mcpHandler,
  admission, workspaceRegistry, reviewSubsystem, acpBridge,
  approvalReviewerConfig, build, agents).
- `server.identity.json` → `buildId 51ee93db34337eb2`, `buildSha f3f81256…`,
  `buildDirty 0`.
- MCP initialize (loopback, OAuth bearer) → serverInfo
  `1.0.4+64eb065f…898` — exact candidate tool-surface identity.
- `tools/list` → 36 tools including the full structured inspection surface
  (`read/grep/glob/ls/git_status/git_log/git_diff/git_show`), approval surface
  (`open_approval_center`, `list_pending_approvals`, `get_approval_status`,
  `report_approval_presentation`, `acknowledge_approval_presentation`,
  `provide_policy_approval`), and mutation tools.
- `open_workspace` on the disposable workspace → `ws_a9dfd45d…`.

## 3. Direct approval usability (Phase C — VERIFIED)

ChatGPT-equivalent direct MCP call path (OAuth bearer, isolated instance):

1. **Gated edit** (`edit` on `scratch.md`, no grant) → HTTP-level
   `approval_required` response carrying `approvalId`,
   `operationIdentity`, `resumeArgument: approvalResumeId`,
   `rendererAction: open_approval_center`, `retryable: true`,
   `presentationState: delivery_pending`, and the owner-fallback recovery map.
   **On-disk file unchanged** at request time — no execution before decision.
2. **Owner fallback exercised end-to-end** (this host has no approval renderer):
   - `GET /api/owner/approvals` (owner token) → pending projection with
     presentation state, correlations, options.
   - `POST /api/owner/approvals/takeover` with `expectedDeliveryCorrelationId`
     → 200 (owner takes over the undelivered presentation).
   - `POST /api/owner/approvals/presentation` (report) → 200, returns
     `presentationCorrelationId`.
   - `POST /api/owner/approvals/acknowledge` → `{"ok":true,"state":"acknowledged"}`.
   - `POST /api/owner/approvals/decision` (approve) → 200
     `Decision recorded: approve`.
3. **Exact-operation resume**: retry of the SAME edit with
   `approvalResumeId: pol_55d32de8…` → `Edited scratch2.md (+1 -1)`;
   on-disk content matches the approved edit exactly.
4. **No duplicate execution**: replaying the same `approvalResumeId` with
   different edit content did NOT execute; it produced a NEW approval request
   (`pol_efb40c7a…`). The consumed approval was not reusable.
5. **Denial prevents execution**: second gated edit approved→decided `deny` →
   resume attempt returned a fresh approval requirement; file unchanged.
6. **Approval binding to conversation**: resuming the original approval from a
   DIFFERENT MCP session did not silently execute — a new approval was created
   (cross-conversation authorization binding holds).

## 4. Reviewer MCP surface (Phase C — VERIFIED with one finding)

- Registered OAuth client; minted `kontrol`-scoped token via full PKCE
  authorization-code flow against the isolated origin (owner authorization page
  → code → token).
- `report_approval_presentation` + `acknowledge_approval_presentation` succeed
  from the MCP reviewer surface with
  `reviewerContextId: global-recovery:oauth-client:<clientId>` — presentation
  row transitions `delivery_pending → presented → acknowledged`, and the
  decision gate accepts the acknowledged correlations.
- **Finding K20-OBS-1**: the derived reviewer context for an OAuth bearer
  session is `global-recovery:oauth-client:<clientId>` (client-id-derived), and
  a `x-kontrol-reviewer-token` header alone does not override the principal
  derivation (`authenticatedPrincipalId` prefers `req.auth.clientId` before the
  reviewer-token identity, src/server/session-authority.ts:496). Callers cannot
  discover the expected context id from the approval card (the card omits it).
  The owner-fallback flow works regardless; recommendation: stamp the derived
  `reviewerContextId` into the approval card projection.

## 5. MCP Events two-round reviewer flow — LOOPBACK PROTOCOL ACCEPTANCE (isolated live instance)

> **Classification note (K-009)**: The initial `/tmp/k20-e2e-full.mts` run below
> established **loopback protocol acceptance** (enrollment auth, HTTP event
> callback, first-round settlement, unique continuation creation, second-round
> settlement) — it did NOT establish autonomous worker continuation or external
> host execution parity. Autonomous worker continuation and subscriber failure
> isolation are now exercised by the durable repeatable harness at
> `scripts/qualify-mcp-events-loopback.mjs` (see Section 8).

Executed `2026-12-01` against the isolated k20qual instance
(`node /tmp/k20-e2e-full.mts`, repeatable; all identities server-assigned):

1. Operator/owner tokens minted via OAuth client (`kontrol-52a3dc9a…`).
2. External reviewer enrollment `enr_3f23a364…`: owner rotates a one-time
   credential exchange handle (`krvx_…`) → redeem → `krv_…` bearer. The bearer
   authenticates as the enrollment identity (`external_invocation_reviewer`
   profile, connection locked to the enrollment).
3. Worker session opened; `edit` gated (`approval_required`). Owner fallback
   settlement: takeover → present → acknowledge → decision (direct MCP retry
   with `approvalResumeId` resumes the exact operation).
4. Route configured (in-process `configureReviewRoute` authority):
   `reviewerTransport: mcp_events`, `invocationMode: event_push`,
   enrollment-bound. Reviewer subscribes via `events/subscribe` with callback
   challenge; subscription verified.
5. `submit_for_review` → durable invocation → event delivery to the
   subscriber webhook (HTTP POST, challenge-verified).
6. Round 1: `claim_review_invocation` (enrollment bearer + explicit
   `enrollmentId`) → `fencingToken`; `get_review_packet` (packetSha256);
   `submit_review_verdict: changes_requested` → committed feedback
   `wsfb_…`, pending continuation `cont_…` bound to `review_id` = feedback id.
7. Worker round 2: new gated edit, owner-fallback approval, resume, second
   `submit_for_review`.
8. Round 2: second invocation claimed with a NEW fencing token;
   `submit_review_verdict: approve` → committed.

Observed invariants:
- Duplicate callbacks/claim attempts after settlement return
  `already_claimed`/`already_settled`; exactly one continuation per review
  (`dup-conts: []` across all runs).
- Wrong bearer (`x-kontrol-reviewer-token` or owner OAuth) fails closed:
  `external_enrollment_required` / `principal_mismatch`.
- Uncertain delivery (webhook died mid-POST) leaves the invocation `uncertain`
  and fenced — never silently retried or re-claimed.

**Finding K20-OBS-2**: stale active subscriptions (any prior webhook) fence
new invocations into `uncertain` because delivery fans out to every active
subscription and any ambiguous delivery blocks the invocation. Real hosts
with long-lived subscriptions will hit this constantly. Recommend: delivery
fanout should require per-invocation reconciliation against ambiguous
subscriptions rather than letting one dead subscriber poison the invocation
(requeue/expire path exists but is operator-only today).

This is a loopback-hostile isolated instance, not an external ChatGPT-hosted
review; external host parity still requires the public-origin receipt.

## 6. Provider interchangeability — DEFERRED by authorization

K20-R1 (per-enrollment MCP Events subscription identity), K20-R2 (promotion
binding to config revision/credential generation/build + owner promotion CLI
+ readiness-driven admission), and K20-R3 (delivery→observation→claim
correlation chain) are authorized for implementation as part of the second
provider qualification. Not blocking the primary path.

## 7. Remaining external release gates (unresolved external blockers)

- **Real external-host operational qualification & public-origin catalog receipt**:
  Requires a live public-origin external host (e.g. ChatGPT / hosted provider)
  receiving MCP Events callbacks over HTTPS and independently executing reviewer
  actions against the frozen candidate. Loopback qualification does not
  substitute for external-host parity.
- **Authorized second-provider qualification**: Cross-provider interchangeability
  and installation-specific promotion evidence against two distinct enrolled
  external providers.
- **Continuity soak**: `npm run soak:beta -- --hours N --build-id <frozen-candidate>`
  against the exact post-remediation candidate.
- **≥12h deployment uptime**: `scripts/qualify-deployment-uptime.mjs` against
  the isolated deployment running the exact frozen candidate.
- **Final combined release gate**: `npm run gate:beta:final` joining all matching
  receipts for the exact candidate.

## 8. K20 Operational Reliability Closure (Post-Rereview Remediation)

All source-level and loopback operational findings from the K20 operational
rereview have been remediated and verified (schema 159):

1. **K20-OBS-2 (MCP Events failure domains & subscription lifecycle)**:
   - Separated metadata-only wake delivery health (`EventDeliverySummary`) from
     direct external execution uncertainty (`src/reviewer-invocation/transports.ts`,
     `transports/mcp-events.ts`, `broker.ts`, `dispatcher.ts`).
   - Made per-recipient delivery history authoritative with CAS-protected
     transitions and append-only `reviewer_event_delivery_attempts` history
     (`src/reviewer-invocation/event-subscriptions.ts`).
   - Removed premature fanout termination on recipient-local 429, 401/403, and
     subscription-local pre-send failures while preserving immediate fencing for
     invocation-wide authority changes.
   - Added bounded subscription lifecycle health (`healthy | degraded | cooldown | quarantined`),
     reconnect-safe `logicalKey` renewal/replacement, and recipient-specific
     reconciliation (`reconcileEventRecipient` + `events/reconcile_recipient`).
   - Fixed operator `confirm_absent_and_retry` to durably mark prior unresolved
     dispatch attempts reconciled so the broker fence permits authorized retry.
   - Added typed `ReviewerClaimFailure` diagnostics (`already_claimed`,
     `delivery_unavailable`, `execution_uncertain`, `invocation_blocked`,
     `scope_forbidden`, `route_superseded`, `enrollment_revoked`, `terminal`,
     `lifetime_exceeded`) in `src/reviewer-invocation/invocation-store.ts`.
2. **Multi-instance service isolation (`src/service.ts`, `src/deployment/`)**:
   - Replaced all broad `/^kontrol-.+\.service$/` directory scanning with
     manifest-derived `ManagedDeploymentIdentity` ownership and instance-scoped
     aggregate targets (`kontrol-<instanceId>.target`, preserving default
     `kontrol.target` for production `kontrol-core.service`).
3. **MCP session identity & credential lifecycle (`src/server/mcp-session-state.ts`, `mcp-http.ts`, `session-authority.ts`)**:
   - Enrollment-authenticated sessions bind logical client identity to the
     authenticated enrollment ID, generation, and connector identity (and fence
     credential-generation rotation), preserving negotiated `clientInfo` across
     subsequent requests without requiring `clientInfo` on every `tools/call`.
   - Standard credential lifecycle: owner authorizes enrollment → issues
     one-time time-bounded exchange handle (`krvx_…`) → reviewer redeems handle
     for dedicated `krv_…` bearer → initializes long-lived enrollment-bound MCP
     session → subscribes with `logicalKey` and claims/settles without rotating
     credentials per invocation; raw credentials never enter event payloads,
     review packets, or qualification receipts.
4. **Loopback qualification isolation & delivery timing (`src/reviewer-invocation/outbound-http-policy.ts`, `src/qualification/`)**:
   - Loopback HTTP callbacks require ALL three of: `KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP=1`,
     an explicit non-production `KONTROL_QUALIFICATION_PROFILE`, and an explicit
     loopback destination in `webhookAllowedHosts` (never wildcard `*`).
   - Persisted explicit `send_boundary_at`, `accepted_at`, and
     `receiver_observed_at` timestamps plus exact `event_id`/`subscription_id`
     observation correlation.
5. **Durable qualification harness & 13/13 regression matrix**:
   - `scripts/qualify-mcp-events-loopback.mjs`: sanitized, repeatable harness
     verifying dead-subscriber isolation, reconnect-safe renewal, session
     continuity without repeated `clientInfo`, continuation-store protocol
     (classified as `loopback_protocol_and_continuation_store_acceptance` in
     source mode; uses a synthetic driver — see Section 9 for the real
     controlled-worker harness and `--candidate` runtime mode), explicit
     delivery timing, and `verifyExternalReviewerRoundTripEvidenceInDb`.
   - `src/reviewer-invocation/k20-reliability-matrix.test.ts`: full 13/13
     regression matrix wired into `npm run test:unit`.

## 9. R21 Targeted Operational Correctness Closure (Schema 160)

All 15 concrete correctness defects and evidence gaps from the R21 audit
(`R21-001` through `R21-015`) have been remediated and covered by 14 new
regressions in `src/reviewer-invocation/r21-correctness-closure.test.ts`:

1. **Recipient CAS authority (`R21-001`)**: `beforeSend` in
   `src/reviewer-invocation/transports/mcp-events.ts` now checks
   `boundaryRec.updated && boundaryRec.state === "dispatch_boundary_crossed"`
   and rejects outbound HTTP I/O on fence change; post-response transitions
   also verify `rec.updated` before updating accepted counts or subscription
   health. `recordRecipientDelivery` enforces explicit absent-vs-existing
   expectations (`RecipientDispatchExpectation`).
2. **Event-driven retry scheduling & targeted recipient retry (`R21-002`, `R21-003`, `R21-004`)**:
   - `getEarliestRetryEligibleAtMs` queries only actionable deliveries joined
     with live claimable invocations and active non-quarantined subscriptions.
   - `consumeDueRecipientRetries` atomically consumes expired deadlines into
     narrow `reviewer.event_recipient.retry` outbox obligations handled directly
     by `src/reviewer-invocation/dispatcher.ts` — recovering already-`dispatched`
     or `accepted` invocations without resetting invocation state or touching
     sibling recipients, and preventing indefinite wake loops.
3. **Scoped recipient reconciliation (`R21-005`, `R21-006`, `R21-007`)**:
   - `reconcileEventRecipient` validates the action allowlist internally,
     independently authorizes both subscription and invocation, validates
     `transport === "mcp_events"`, canonical `eventId`, active route/epoch,
     enrollment generation, and subscription filter.
   - Requires an existing delivery row (`requireExisting: true`, exact
     revision CAS) so reconciliation cannot fabricate delivery evidence; records
     `deliveryEvidenceClass` (`receiver_acknowledged` vs `operator_reconciled`)
     without manufacturing `acceptedAt`.
   - `retry_verified_absent` never mutates `reviewer_dispatch_attempts`; it
     updates only the exact recipient delivery row and enqueues
     `reviewer.event_recipient.retry`.
4. **Subscription uniqueness & crash-safe secret rotation (`R21-008`, `R21-009`)**:
   - Schema Migration 160 deduplicates legacy active logical subscriptions and
     adds partial unique index `reviewer_event_subs_active_logical_unique` plus
     `callback_generation`, `revision`, and `delivery_evidence_class` columns.
   - `subscribe()` uses revision CAS, increments `callbackGeneration` on URL
     changes, resolves concurrent insert conflicts cleanly, and uses
     create-before-switch signing-secret replacement (old secret GC only after
     SQLite commit).
5. **Instance-scoped auxiliary units & collision preflight (`R21-010`, `R21-011`)**:
   - `componentServiceName(name, instanceId)` scopes non-default named
     instances to `kontrol-<instanceId>-<name>.service` while preserving
     `kontrol-<name>.service` for the default instance.
   - `servicePaths(env)` defaults non-default `KONTROL_INSTANCE_ID` instances
     to isolated `dataRoot`, `stateDir`, and `environmentFile` paths.
   - `assertNoInstanceOwnershipCollision` fails closed before mutation on any
     unit-file or sibling-manifest ownership collision.
6. **Honest qualification harnesses & strict operational evidence (`R21-012`..`R21-015`)**:
   - `scripts/qualify-mcp-events-loopback.mjs` source mode is honestly
     classified as `loopback_protocol_and_continuation_store_acceptance`
     (`autonomousWorkerExecutionClaimed: false`) and now supports
     `--candidate <artifactDir>` (`isolated_candidate_runtime_acceptance`) to
     boot and verify an exact frozen immutable candidate artifact.
   - `scripts/qualify-controlled-worker-loop.mjs` spawns a real separate
     deterministic fixture worker process driven end-to-end through Kontrol's
     real `submit_to_coding_agent`, `submit_for_review`, and
     `await_review_feedback` runtime (classified as
     `deterministic_fixture_worker_acceptance`, distinct from live
     inference-backed autonomous model execution).
   - `src/qualification/external-reviewer-evidence.ts` enforces mandatory
     `eventId` + `subscriptionId` correlation and explicit post-boundary
     delivery timing in strict `deployment_qualification` mode, rejecting
     legacy `created_at`-only rows and `operator_reconciled` assertions as
     transport-accepted proof.

### Evidence Classification & Remaining Unresolved External Blockers

- **Established by code & local/isolated runs**:
  - Source-level correctness & 14/14 R21 + 13/13 K20 regression matrices.
  - Clean immutable release code gate (`npm run gate:beta:code`).
  - Loopback protocol & continuation-store acceptance (`qualify-mcp-events-loopback.mjs`).
  - Deterministic fixture-worker acceptance (`qualify-controlled-worker-loop.mjs`).
  - Isolated frozen-candidate runtime acceptance (`qualify-mcp-events-loopback.mjs --candidate <artifactDir>`).
- **Still outstanding (external operational gates — NOT claimed)**:
  - Public-origin HTTPS external host end-to-end execution parity.
  - Cross-provider (second-provider) operational qualification.
  - Continuity soak and >=12h uptime qualification.
  - Final combined release gate (`npm run gate:beta:final`).

---

## 10. R22 Bounded Correctness Closure & Candidate-Bound Controlled-Worker Evidence

All 12 concrete defects (`R22-001` through `R22-012`) and the candidate-bound
controlled-worker requirement (`O22-001`) identified in the R21 independent
closure review are resolved in source and covered by the 16-case regression
suite (`src/reviewer-invocation/r22-bounded-closure.test.ts`):

1. **Atomic retry scheduling & consistent failure dispositions (`R22-001`, `R22-004`)**:
   - `ReviewerEventSubscriptionStore.consumeDueRecipientRetries` executes due
     deadline selection/clearing and `enqueueRecipientRetry` inside one SQLite
     transaction, rolling back deadline consumption if outbox enqueue throws,
     while clearing stale deadlines for exhausted budgets or superseded callback
     generations.
   - Missing signing secrets in `deliverSingleMcpEventRecipient` return
     `blocked_configuration` (`signing_secret_missing`) with `nextEligibleAt: null`
     rather than a retryable failure without a deadline; the dispatcher refuses
     to mark a retryable failure completed without a persisted `retryAt`.
2. **Canonical targeted dispatch authority & live cooldown enforcement (`R22-002`, `R22-003`)**:
   - `createNotificationDispatchAuthority` in `src/reviewer-invocation/broker.ts`
     enforces live invocation eligibility, active route/epoch, active enrollment
     and credential generation, live `dispatch_outbox` claim ownership, live
     subscription revision/callback generation, live delivery revision, and live
     recipient/subscription cooldowns immediately before outbound transmission.
   - `deliverSingleMcpEventRecipient` requires `revalidateAuthority` when
     `requireAuthorityContext: true` and blocks `outbox_*` claim loss before
     outbound fetch; newly imposed cooldowns defer and reschedule via
     `rescheduleRecipientRetry` bounded by invocation lifetime.
3. **Callback-generation health fencing, mandatory reconciliation revisions, and owner HTTP recovery (`R22-005`, `R22-006`, `R22-007`, `R22-008`)**:
   - Subscription health transitions (`recordSubscriptionDeliverySuccess` /
     `recordSubscriptionDeliveryFailure`) require matching
     `expectedCallbackGeneration` and `expectedSigningSecretRef`, preventing
     late old-generation responses from quarantining or falsely healing a
     replacement callback generation.
   - Retry obligations targeting a superseded callback generation fail closed
     (`callback_generation_superseded`) without migrating to a new destination.
   - `reconcileEventRecipient` mandates `deliveryId` and `expectedRevision` for
     delivery actions (`confirm_delivery`, `confirm_not_delivered`,
     `retry_verified_absent`) and `expectedSubscriptionRevision` for
     `retire_subscription`, returning typed conflict codes and safe
     `currentProjection` payloads.
   - Owner-only local HTTP routes `GET /api/owner/reviewer-events/deliveries`
     and `POST /api/owner/reviewer-events/reconcile` expose authenticated
     inspection and targeted recovery on the trusted owner Express app only.
4. **Hardened multi-instance deployment ownership (`R22-009`, `R22-010`)**:
   - `assertNoInstanceOwnershipCollision` canonicalizes paths via `realpathSync`
     (including symlinked ancestors), checks `environmentFile`, `dataRoot`,
     `stateDir`, and configured listening ports, and fails closed on unreadable
     unit files or corrupted sibling `service.json` manifests.
   - `assertInstalledOwnershipMatchesPaths` enforces installed manifest
     ownership before lifecycle actions (`start`, `stop`, `restart`,
     `uninstall`, `recover-deployment`, `recover-tunnel`).
5. **Fanout-compatible & strict positive-allowlist external evidence (`R22-011`, `R22-012`)**:
   - `verifyExternalReviewerRoundTripEvidenceInDb` uses `eventId` +
     `subscriptionId` from `external_execution_observations` to select the exact
     causal subscriber even when multiple healthy subscribers accepted the same
     event.
   - Strict `deployment_qualification` mode enforces a positive allowlist
     (`transport_accepted` requiring `send_boundary_at` + `accepted_at`, or
     `receiver_acknowledged` requiring `send_boundary_at` +
     `receiver_observed_at`), rejecting `operator_reconciled`, null/unknown
     classes, and send-boundary-only rows.
6. **Candidate-bound controlled-worker harness (`O22-001`)**:
   - `scripts/qualify-controlled-worker-loop.mjs --candidate <artifactDir>`
     boots an exact frozen immutable candidate artifact (`node <artifactDir>/cli.js serve`),
     verifies live `/core-readyz`, `server.identity.json`, and
     `kontrol_schema_migrations`, and executes the complete two-round spawned
     deterministic fixture-worker review loop (`classification: "candidate_bound_deterministic_fixture_worker_acceptance"`,
     `workerExecutionType: "deterministic_fixture_worker"`,
     `liveInferenceModelClaimed: false`, `externalHostParityClaimed: false`).

### Evidence Boundary Summary (R22)

- **Established**: source correctness (`R22-001`..`R22-012`), 16/16 R22 + 14/14 R21 + 13/13 K20 regressions, clean immutable release code gate (`npm run gate:beta:code`), and candidate-bound deterministic fixture-worker operational acceptance (`O22-001`).
- **Not claimed / still outstanding**: live inference-backed autonomous worker execution, public-origin HTTPS external reviewer host parity, second-provider interoperability, continuity soak / >=12h uptime, and final release gate (`npm run gate:beta:final`).

---

## O24 Final Lifecycle Closure & Real-Worker Acceptance Evidence

- **Qualified immutable candidate**: `8ad85f9d5355aec9` (frozen at commit `c4e771a7865d40ab37ccbdf78fdf037e0dbdeb1b`, clean tree)
- **Content SHA-256**: `d9bff254e025cf1ad3cc6cc54d821d561104dc2a4b6c1828e0f4ee86fdba3ad3`
- **Schema version**: `162` (migration `o24-continuation-consumption-and-reconciliation`)
- **Production state**: unchanged (`1100686036a57420`, schema `153`)

### Code & Correctness Closures Implemented (O24)

1. **Atomic continuation consumption (`O24-001`)**:
   - `src/review-workflow/submission-service.ts`, `src/review-workflow/types.ts`, `src/bridge/review-tools.ts`, and `src/continuation.ts` now commit submission persistence, fenced continuation consumption, `markFeedbackConsumed`, and `dispatch_outbox` (`continuation.ready`) resolution atomically inside the canonical submission SQLite transaction.
   - `claimedAtIfPending` is anchored to `submission.createdAt` so causal timestamp ordering (`fb1 <= claimedAt <= sub2 <= consumedAt`) holds across millisecond boundaries.
2. **Exact continuation completion fencing (`O24-002`)**:
   - `completeConsumedContinuation(...)` enforces CAS over `expectedStatus`, exact `expectedClaimOwner`, `expectedFeedbackId`, producing attempt identity, and `resultingSubmissionId`, rejecting superseded, reconciliation-required, stale-round, and competing-owner completions while returning idempotent results on exact replay.
3. **Source execution quiescence & send-boundary takeover revalidation (`O24-003`)**:
   - `evaluateContinuationAdmission` in `src/bridge/acp-continuation.ts` preserves live-lease deferral while treating expired or missing leases on real managed executions without confirmed process exit as `reconciliation_required` (fail closed), distinct from confirmed exit, authoritatively unstarted attempts, and explicit synthetic fixtures.
   - `defaultResume` revalidates continuation claim ownership, source run/attempt identity, quiescence admission, and workspace lease nonce synchronously after `realpath()` and immediately before `acquireWorkspaceLease(..., { takeover: true })`.
4. **Accepted execution CAS reconciliation (`O24-004`)**:
   - Failed `markDelivered` CAS after accepted worker dispatch persists exact accepted attempt identity (`reconciliation_attempt_number`, `reconciliation_dispatch_key`, `reconciliation_remote_run_id`, `reconciliation_evidence_json`) for both ordinary same-agent continuations and cross-agent handoffs, and `reconcileHandoffContinuations` resolves the existing accepted attempt to `dispatched` without launching a duplicate attempt.
5. **Strict causal verifier & MCP bridge regression (`Section 4`, `Section 5`)**:
   - `verifyControlledWorkerCausalChain` in `src/qualification/worker-loop-assertions.ts` strictly requires exact `consumed_by_*` / `resulting_submission_id` continuation binding and non-empty matching `execution_identity_sha256` (with explicit `compatibilityMode: "historical_fixture"` kept separate).
   - `src/reviewer-invocation/o24-final-lifecycle-closure.test.ts` covers all 6 O24 suites including CRUSH-timing `scripts/mcp-stdio-bridge.mjs` immediate `tools/list` and unavailable-upstream bounded error regressions.

### Durable Repository Qualification Evidence

- **Reproducible real-worker harness**: `scripts/qualify-real-worker-loop.mjs`
  ```bash
  node --import tsx scripts/qualify-real-worker-loop.mjs \
    --candidate releases/8ad85f9d5355aec9 \
    --agent cli-coding-agent \
    --json
  ```
- **Preserved O23 baseline evidence**: `qualification/evidence/o23-real-worker/receipt.json` (verbatim unmodified `b52d2007d0dde08a`, 13/13 PASS) and `qualification/evidence/o23-real-worker/manifest.json` (preserving historical `task-571` and `task-585` failure dispositions).
- **O24 live CRUSH acceptance (`8ad85f9d5355aec9`)**: `qualification/evidence/o24-real-worker/receipt.json` (**13/13 PASS**, `mode=same_attempt_live`, strict causal verifier with exact durable continuation binding and verified `executionIdentitySha256`, 11/11 worker-generated unit tests passing).
- **O24 deterministic controlled-worker acceptance (`8ad85f9d5355aec9`)**: **11/11 PASS**.
- **Production migration dry-run (`153 -> 162 -> 153`)**: Verified against a protected online-backup copy of `/home/bamn/.local/share/kontrol/kontrol.sqlite` with `PRAGMA quick_check = ok`, 0 rows lost across all tables (`work_sessions: 329`, `policy_approval_grants: 77`, `dispatch_outbox: 197`, `continuations: 28`, `external_reviewer_enrollments: 1`), and verified versioned pre-migration backup restore back to schema `153`.

### Evidence Boundary Summary (O24)

- **Established**: O24-001..O24-004 + Sections 4-6 closures, 6/6 O24 + 6/6 O23 + 7/7 R23 regressions, full `npm run gate:beta:code` QUALIFIED (`8ad85f9d5355aec9`), deterministic controlled-worker acceptance (11/11), real inference-backed CRUSH acceptance (13/13), and protected-copy production migration + backup restore (`153 -> 162 -> 153`).
- **Outstanding external/time-gated operational milestones (require external host / operator interaction)**:
  - `O24-EXT-001`: Actual external ChatGPT MCP host-callable catalog & reviewer tool execution over supported public ingress against isolated candidate `8ad85f9d5355aec9` (plus real gated edit + human approval resume).
  - `O24-EXT-002`: Public-origin HTTPS event delivery and independently triggered external reviewer execution (via supported provider activation / trigger adapter).
  - `O24-EXT-003`: Cross-provider reviewer replacement using a second independently authenticated provider installation.
  - Final candidate-matching continuity soak, minimum 12-hour independently verified deployment uptime, and `npm run gate:beta:final`.
