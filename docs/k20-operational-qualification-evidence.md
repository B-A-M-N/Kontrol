# K20 Operational Qualification — Evidence Log

> **Candidate identity reconciliation**:
> - Initial isolated loopback run: `51ee93db34337eb2` (source `f3f81256`, content SHA `64eb065f…`, schema 158).
> - Subsequent pre-remediation code-qualified candidate: `56cebc27f6f8e5bf` (source `8b3096fa`, content SHA `16324b7e…`, schema 158; superseded `51ee93db34337eb2`).
> - Post-remediation candidate (K20-OBS-2, multi-instance service isolation, MCP session identity continuity, delivery timing, durable loopback + autonomous-worker harness): **schema 159** — see Section 8 for exact candidate identity and gate receipt.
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
     continuity without repeated `clientInfo`, real controlled worker
     continuation (Round 1 → consumed continuation → Round 2), explicit
     delivery timing, and `verifyExternalReviewerRoundTripEvidenceInDb`.
   - `src/reviewer-invocation/k20-reliability-matrix.test.ts`: full 13/13
     regression matrix wired into `npm run test:unit`.
