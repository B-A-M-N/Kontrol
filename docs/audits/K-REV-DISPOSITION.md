# K-REV Disposition Ledger — Authorization Lifetime & Transport Lifecycle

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

## Residual risks / outstanding

1. **Corrected Kontrol binary deployment** — the K-REV-023..027 corrections
   are source-level; deployment requires a new immutable build identity and
   fresh endurance qualification. Operator-gated; NOT STARTED.
2. **Fresh relay endurance qualification on 1016** — outstanding (prior 1015
   soak is historical evidence only, not transferable).
3. **Independent off-LAN TLS** and **official ChatGPT OAuth** receipts —
   previously outstanding; no new evidence this round.
4. **Production remains HOLD.** No promotion, restart, or cutover performed.
