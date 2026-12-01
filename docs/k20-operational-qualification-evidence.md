# K20 Operational Qualification — Evidence Log

Candidate: `51ee93db34337eb2` (source `f3f81256`, content SHA `64eb065f…`, schema 158).
Production instance (`kontrol-core.service`, build `1100686036a57420`, port 7676): **untouched**.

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

## 5. MCP Events two-round reviewer flow — BLOCKED (external)

Requires an actual MCP Events host: durable event delivery to an external
reviewer installation, external execution observation, and authenticated
pickup. The isolated instance is loopback-only with no tunnel and no external
host authorization (the authorization explicitly gates new external provider
authorizations). **Not executable in this environment without the external
host and credential provisioning.**

## 6. Provider interchangeability — DEFERRED by authorization

K20-R1 (per-enrollment MCP Events subscription identity), K20-R2 (promotion
binding to config revision/credential generation/build + owner promotion CLI
+ readiness-driven admission), and K20-R3 (delivery→observation→claim
correlation chain) are authorized for implementation as part of the second
provider qualification. Not blocking the primary path.

## 7. Remaining release gates

- Soak: `npm run soak:beta -- --hours N --build-id 51ee93db34337eb2` against
  this exact candidate (stale receipts from other builds are invalid).
- ≥12h deployment uptime: `scripts/qualify-deployment-uptime.mjs` against the
  isolated instance.
- Fresh external host catalog receipt: requires the public origin/external host.
- `gate:beta:final` joins all matching evidence.
