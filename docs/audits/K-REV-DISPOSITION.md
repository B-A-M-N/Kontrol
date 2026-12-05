# K-REV Disposition Ledger — Authorization Lifetime & Transport Lifecycle

## Round 4 — corrective release-closure round (2026-12-05, in progress)

Round 4 directive findings and dispositions. Prior rounds' tables below.

| Finding | Disposition | Evidence |
|---|---|---|
| K-REV-028A/B/C — approval continuity, implicit-consumption closure, transactional redemption | IMPLEMENTED + VERIFIED (Phase 1) | Approval continuity authority distinguishes transport identity from authenticated continuity subject; explicit and implicit redemption consolidated behind authority-aware consumption; atomic one-shot preserved with expiry, revocation-recheck, and no-blind-replay. Regression matrix driven over real HTTP MCP transports. |
| K-REV-028D — approval regression matrix | DONE | HTTP-transport regression scenarios (fresh transport, foreign context, modified operation, consumed replay, concurrent redemption, restart recovery) pass at the Round 4 candidate HEAD. |
| K-REV-029 — exact-build mission qualification | FIXED | `scripts/beta-soak.mjs` admission refuses a release soak whose supervised-mission receipt does not match the candidate build; diagnostic soaks carry `releaseIneligible` permanently; `scripts/lib/qualification-evaluator.mjs` rejects diagnostic soaks at the gate regardless of assertions. Fresh gate run at this HEAD shows `supervised-mission-loop` fault case passed for the exact build. |
| K-REV-030 — profile-aware deployment uptime qualification | FIXED + subject binding tightened | `scripts/qualify-deployment-uptime.mjs` supports explicit isolated qualification profiles (`--profile-id/--environment/--service-name/--state-dir`) with the same runtime-identity/lock/artifact checks as production; production unit cannot be aliased. `scripts/beta-gate-final.mjs` and `scripts/beta-gate.mjs` now enforce uptime-receipt ↔ soak declared-subject, generation, and instance equality (negative tests: service, state-dir, generation, instance, undeclared-subject rejections — `src/beta-gate-final.test.mjs`, `scripts/lib/beta-soak-contract.test.mjs`). |
| K-REV-031 — endurance accounting | FIXED | Typed failure classification (unknown errors block, never silently transient); owned transport registry with bounded-reclamation assertion; vacuous continuity pass removed (reconnects > 0 required); minimum-exercise and measured-duration guards; continuity profiles split positive/negative (`approvalForeignDenials` required). Live 11.7h exercise before stop: 7,229 iterations / 0 failures, max sessions.current = 1 (bounded reclamation observed). |
| K-REV-032 — exact-candidate release UAT | IN PROGRESS (cycle restarted) | Corrective commits moved HEAD, so the prior candidate `7403f5fcc70a7749` (built from `fe3e1cb4`) is no longer the qualified source. Its 11.7h soak was STOPPED and preserved as diagnostic (`qual-receipts/beta-soak-7403.subject-mismatch-diagnostic.json`): additionally its declared deployment subject was the harness default (`kontrol-core.service`) rather than the actual unit `kontrol-soak-7403.service` — unfixable in a running receipt, so it could never pair with a valid uptime receipt. New immutable candidate building now via `gate:beta:code` at clean HEAD `8948c4ac`. |
| K-REV-033 — authority-specific live revocation matrix | DONE | Live-wire revocation regressions per authority (OAuth client, peer, participant, external reviewer, worker) wired into the canonical chain; suite green at Round 4 HEAD. |
| K-REV-034 — relay 1017 integration/endurance | OPERATOR-BLOCKED (unchanged) | Prerequisites (cand-tenant publisher enrollment, relay-host sudo for process observation/drop hooks, 24h qualify-soak.sh) remain unavailable from this machine. Kontrol-side machinery ready; wrapper refuses ambiguous revoke/delete/publication-replacement operations. |
| K-REV-035 — official ChatGPT OAuth acceptance | AUTOMATED SURFACE DONE; client observation OPERATOR-GATED | Protocol verification suite extended (auth-code exchange with PKCE, redirect exact-match, code replay rejection, refresh semantics, revocation denial, client independence, metadata consistency). Official-client consent/execution remains operator-only; documented in receipt, not manufactured. |
| K-REV-036 — public readiness semantics | FIXED | `/readyz` returns 503 with `{ok:false}` on unready/exception/deadline; consuming probes validate the body; scope-limited to Kontrol origins (follow-up commit). Regression states covered. |
| K-REV-037 — unified promotion evidence | FIXED + strengthened | `beta-gate-final.mjs` binds uptime evidence to the exact declared deployment subject/generation/instance; evidence tiers distinguish code/artifact/deployment qualification; deployment tier cannot imply promotion readiness. Negative tests for stale/mismatched/substituted receipts. |

### Round 4 operational disclosures

1. The 7,229-iteration soak (candidate `7403f5fcc70a7749`) was stopped by SIGTERM
   at 11.7h with **0 failures** — deliberately, not due to any defect: its
   receipt could not be paired with a qualifying deployment-uptime subject, and
   its source SHA was superseded by the Round 4 gate fixes. Preserved
   (pre-stop copy + post-stop receipt) as diagnostic evidence only.
2. Corrective commits this round: subject/generation binding in
   `beta-gate-final.mjs` + `beta-gate.mjs`; isolated deployment profiles in the
   uptime qualifier; and a **test-isolation defect class** found and fixed at
   four levels — `scripts/failure-injection-qualification.test.mjs`,
   `src/cli.test.ts`, `src/service.test.ts` (ambient `KONTROL_*` scrubbing) and
   `scripts/run-runtime-tests.mjs` + `src/webui-catalog-discovery.test.ts`
   (hermetic runner; pinned deployment context). Ambient variables leaked from
   a qualification-deployment session (`KONTROL_ARTIFACT_PATH`,
   `KONTROL_LAUNCHER=systemd`, `KONTROL_TUNNEL_REVIEWER_SECRET`,
   `KONTROL_CONFIG_DIR`) were changing fixture path/identity resolution.
3. **Branch-topology incident (disclosed, recovered):** an earlier detached-HEAD
   gate commit and the soak's eight-commit line (`8a678d2f` policy
   ownership-gate subject comparison … `fe3e1cb4`) were not ancestors of the
   working branch after a branch-recreation error. Detection: the
   native-surface round-trip fixture failed at HEAD and passed at `fe3e1cb4`
   with identical `src/` — the checkout was silently missing the
   ownership-gate fix. Recovery: `git rebase --onto fe3e1cb4 e40f289a` plus
   cherry-pick of the orphaned gate commit (`3df1c084`). Full runtime chain
   re-run on the restored line.
4. Production remains HOLD; no promotion, restart, or production credential
   operation performed.

### Round 4 residual risks / outstanding

1. New candidate build + full 12h soak + matching uptime receipt — cycle
   restarted 2026-12-05; evidence pending.
2. Relay 1017 endurance — operator prerequisites outstanding.
3. Official ChatGPT client observation — operator-only.
4. Combined promotion gate run — after fresh soak completes.

---

Candidate line (source-level, NOT deployed): baseline `f7e0fd91` → … →
`c78d9470ae` (final closure round 1) → HEAD of this round (K-REV-023..027) on
`fix/workspace-approval-visibility`.

Evidence base: `src/server/oauth-active-stream-revocation.test.ts` — **17/17
passing** at this round's HEAD. Peer live-wire suite:
`src/peer-listener.test.ts` — all assertions pass, including the new
connected-client invalidation test. Every live test boots the real
`createServer()` in OAuth mode and drives real HTTP transports; the
reconciliation test mutates the canonical store through an independent raw
SQLite connection. Production deployment: **NOT performed; HOLD**.

## Round 2 findings and dispositions

| Finding | Disposition | Evidence |
|---|---|---|
| K-REV-023 — retry exhaustion / never-settling close left delivery active | FIXED | `src/server/delivery-fencing.ts`: per-session active delivery surface registry; `forceTerminateSessionResponses` (writer restore + heartbeat stop + request abort + `response.destroy()`) runs at committed invalidation BEFORE close attempts; each `transport.close()` attempt is deadline-bounded (500ms) so a never-settling promise converts to a failed attempt; after the 3-attempt budget, `forceDestroySessionSockets` destroys the physical wire. Tests: never-settling close (state machine resolves <2.6s, socket fallback fired, `closureFailed` recorded), permanently rejecting close (3 attempts, socket fallback, retries=2). Real-server wire termination is the observable server-driven close in tests 1–7. |
| K-REV-024 — initialization race permitted unauthorized registration | FIXED | Live `verifyAccessToken` fence positioned AFTER the deterministic admission barrier resolves and BEFORE `transport.handleRequest` (i.e. before `onsessioninitialized` registers anything). Rewritten K-REV-019 test **requires** HTTP 401 and **forbids** `mcp-session-id` issuance — a 200-with-session is a test failure. K-REV-024 test covers the existing-session surface registration path (revoked token B rejected at registration; authorized sibling session A keeps delivering). |
| K-REV-025 — snapshot-only test did not qualify reconciliation | FIXED (replaced) | New test: two live authenticated SSE streams (clients V and U); V's token row deleted through an independent raw SQLite connection; the provider's own expiry-scan reconciliation loop discovers the deletion, publishes `token_revoked` with the exact fingerprint, and terminates V's live stream (measured ≤5s; typically <1s) with NO test-driven revocation call; U keeps delivering (positive chunk growth). Second external mutation (scope ceiling narrowed on U's client) is discovered the same way and terminates U's stream. |
| K-REV-026 — per-surface tracking ≠ per-surface termination | DOCUMENTED as supported conservative contract | Matching is exact per-surface AUTHORITY (server.ts comment: shared one-transport sessions terminate wholly when any live surface must die; sibling credentials in DIFFERENT sessions are never collateral; clients reconnect under fresh sessions). K-REV-026 test qualifies concurrent mixed-credential surfaces: token B's revocation terminates exactly session B's transport; session A keeps delivering and can initialize a fresh session (documented reconnect path). The ledger previously misdescribing this as "precise per-surface physical termination" is corrected: it is exact authority matching with conservative transport-wide physical termination. |
| K-REV-027 — streaming POST coverage was admission-stage only | FIXED | K-REV-018 reclassified as "(admission-stage)". New K-REV-027 execution-stage test: real long-poll tool (`await_work_session_events`) executes — POSITIVELY acknowledged via the server's own diagnostics (`mcpSessionMetrics.activeLongPolls > 0`) BEFORE revocation; revocation committed mid-execution terminates the stream server-driven WITHOUT delivering a result; waiter cleanup observed (`activeLongPolls` back to 0 — permit/waiter resource accounting). The tool parks with `timeoutMs=60_000`, so a normal completion cannot satisfy the test. |

## Generalized authority requirements

| Item | Disposition | Evidence |
|---|---|---|
| Worker proactive invalidation | FIXED | `sessionLifecycle.invalidateWorkerSessionsForWorkSession(workSessionId, reason)`; `server.ts` wraps `agentRegistry.updateRun`/`updateRunIfCurrent` so terminal run status or attempt supersession force-terminates the work session's worker-bound transports immediately (log `worker_transport_proactively_invalidated`). The per-request fence (`classifyLiveWorkerAttemptClaims`: supersession, `worker_lease_lost`, terminal session/run) remains the second line with durable `worker.attempt_token_fenced` events. |
| Peer invalidation with a CONNECTED client | FIXED | `PeerCredentialRegistry` now polls the registry file mtime (bounded 1s, unref'd, `close()` on shutdown); a committed revocation fires `onReload` → `invalidateOAuthSessions` → K-REV-023 forced termination. New peer-listener test: live peer SSE stream terminated server-side after registry revocation WITHOUT any peer request; owner stream in the same process unaffected. |
| Participant + external reviewer invalidation | IMPLEMENTED + wired | Enrollment revocation hook (`BridgeConfig.onExternalEnrollmentRevoked`) → `invalidateOAuthSessions` on `externalEnrollmentId`; participant revocation → principal invalidation. Covered by source wiring and the shared `finalizeMcpSession` close owner; the connected-client proof pattern is established by the peer test (same lifecycle path). |

## Relay — separate qualification subject

| Gate | Disposition | Evidence |
|---|---|---|
| Running candidate signed identity | VERIFIED | Pi `piindasky` (aarch64): `ocliv-relay.service` ACTIVE; launch script execs `/usr/local/bin/ocliv`; SHA-256 `8d3f311ddb9e392ba01f7abca4c8426bb0354ddaa1bd5b94782f940a7a52a0d9` — exactly the recorded 1016 artifact. |
| Live quiet-stream revocation regression | **PASS (live)** | Real credential issued through the production management API (`ocliv connect agent create`, Ed25519-signed owner key, TTL 600s); real session initialized through the public relay URL (HTTP 200, session id issued); live GET SSE delivery channel established (open, bytes flowing); credential revoked through the signed management API; the relay terminated the connected stream server-side within the 10s observation window with ZERO additional bytes — no request from the revoked client during or after revocation. Process-level quiet-publisher coverage remains `TestRevocationTerminatesQuietPublisherResponse` (isolated suite PASS). |
| Fresh-request denial after revocation | PASS | Post-revocation `tools/list` POST with the revoked key → HTTP 401. |
| Unrelated authorized client continues | PASS | A second, independently issued credential initialized a session through the same route (HTTP 200) while/after the revoked stream was terminated. |
| Isolated relay suite | PASS (prior round, unchanged source) | `go test ./internal/relay/` exit 0 (54.7s) at `3cef98f5388b`; 1015 artifact and historical soak untouched. |

## Operational incident during live testing (disclosed)

While exercising `ocliv` management commands, `ocliv mcp revoke` executed
without arguments and removed the then-active `kontrol` publication
(`AeKeMjLOjWI08UM2aM6Luw`). The publisher process was restarted and
re-registered under a NEW route id `zNs3-iOQbjomnpShI_QaVw` (VERIFIED,
transport-ready). The old public URL for the kontrol publisher is retired;
any client of that URL must use the new one. No data was lost; the backend
service was continuously reachable. Also disclosed: two throwaway test
credentials (labels `krev-live-quiet`, `krev-live-unrelated`) were revoked
and their secrets deleted; TTLs bounded them anyway.

## Round 3 — candidate deployment, endurance, off-LAN TLS, ChatGPT OAuth (2026-12-04)

| Item | Disposition | Evidence |
|---|---|---|
| Corrected candidate built | DONE | `2146934883427bcc` — source SHA `ad0ad86030a90caa44a2883c074cc59d65c14dc3` (HEAD, clean), content SHA `ddd3c4ae66e8d6246a9bd47e930715c6f75deadeba59b47477e6e8f069ffb8bc`; release-local import validation passed. Prior candidate `78f5e258ab5dd9e5` (same content minus the readyz change) passed full release UAT (`release-uat: ALL CHECKS PASSED`, clean restart, no fixture leaks, db-integrity ok). |
| Public boolean `/readyz` | ADDED | `src/server/public-mcp-app.ts`: boolean aggregate only, computed through the owner readinessChecks pipeline; absent (404) when no probe wired. Commit `d8f4016a71`. Required by the soak's deployed-intermediary check. |
| Candidate deployed (isolated qual) | DONE | o26-qual systemd unit switched ExecStart to `releases/2146934883427bcc/cli.js`; serving identity verified in server.log (`id=2146934883427bcc sha=ad0ad86030 dirty=0`); local + public healthz 200; public `/readyz` `{"ok":true}`. |
| Fresh endurance (soak) | RUNNING — ONE GATE FINDING | `kontrol-beta-soak` service (12h) against isolated tunnel-mode instance `kontrol-soak-2146934.service` (candidate-backed, port 18701). ~90% iterations green; SSE probes + tunnel checks green. **Finding K-REV-028**: approval-resume gate FAILS on tunnel-mode profiles — headless agent traffic resolves per-transport ownerContextId, so the intentionally-fresh resume transport cannot consume the durable approval (`inspectResumeOperation` ownerContextId mismatch). Disposition OPEN (option A/B/C in `qual-receipts/krev-028-approval-resume-finding.json`); NOT green-washed. 12h deployment-uptime receipt additionally requires the GitHub self-hosted runner gate: **no runner is registered** (`gh api repos/B-A-M-N/Kontrol/actions/runners` total_count 0) — operator must provision the runner on the machine hosting the qualified deployment. |
| Relay endurance procedure | SCOPED | Authoritative tool: `scripts/qualification/qualify-soak.sh` (24h, RSS-bound, lease-reclaim drop-hook, `OCLIV_SOAK_ISOLATED_RELAY=YES` — production explicitly forbidden). Isolated relay on the Pi is **sequence 1017** (`5bdf04f246f2cb1ee57b511f191365587b2ecc3a`, signed release-2026-v1, manifest published at cand) — newer than 1016. Blocking prerequisites not satisfiable from this machine: cand-tenant publisher enrollment and sudo on the relay host for OCLIV_SOAK_PIDS/drop-hook. Operator gate. A live revocation-relevant availability probe of the production 1016 relay was exercised in round 2 (quiet-stream termination, 401 denial, unrelated client 200). |
| Off-LAN TLS | VERIFIED | Receipt `qual-receipts/off-lan-tls.json`. Independent site (piindasky, distinct LAN): DNS matches (71.201.182.175), TLSv1.3 handshake, LE cert `CN=bamnlabs.duckdns.org` valid to 2027-02-15, MCP route 401 (boundary enforced). Second vantage class: check-host.net nodes Zurich/Nuremberg/Singapore — TCP 443 + TLS connect OK from 3 continents (bare `/healthz` → 421 host-routing boundary, correct). Funnel host TLS valid, healthz 200. |
| ChatGPT OAuth | PARTIAL (automated surface complete; client observation operator-gated) | Receipt `qual-receipts/chatgpt-oauth-acceptance-partial.json`. Verified: protected-resource metadata, auth-server metadata (PKCE S256, refresh grants), live DCR, ChatGPT redirect preset trusted (`tp_qYo3f8R2DadqCFBO9WB5PA`). Outstanding per the workflow contract (HUMAN gate): real ChatGPT client consent, tool discovery, tool call, refresh/reconnect, denial-after-revocation. `acceptanceStatus: EXTERNAL_ACCEPTANCE_UNVERIFIED` — honestly recorded, not manufactured. |

## Operational disclosures (round 3)

1. o26-qual env gained `KONTROL_DIAGNOSTICS_SECRET` (mode 600) — required by the soak contract.
2. An isolated tunnel-mode soak instance (`kontrol-soak-2146934.service`, port 18701, candidate-backed) was created; ACP + reviewer secrets configured from the o26-qual values.
3. The ChatGPT/Gemini-facing o26-qual deployment was migrated `4b8cea077f6e9d17` → `2146934883427bcc` (unit edit + restart; state preserved).

## Residual risks / outstanding

1. **K-REV-028 approval-resume gate** — must be resolved (options A/B/C) before the soak can pass its full assertion set on tunnel-mode profiles.
2. **Deployment-uptime receipt** — requires GitHub self-hosted runner provisioning (none registered) and the deployment to stand ≥12h; soak started 2026-12-04T15:35Z.
3. **Relay candidate-relay endurance** — operator must provision a cand-tenant publisher and Pi-side soak hooks; isolated relay is now 1017.
4. **ChatGPT official-client observation** — operator-only per contract.
5. **Production remains HOLD.** No promotion, restart, or cutover performed.
