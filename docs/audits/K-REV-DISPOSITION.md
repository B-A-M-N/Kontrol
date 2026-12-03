# K-REV Disposition Ledger — Authorization Lifetime & Transport Lifecycle

Candidate line (source-level, not deployed): `f7e0fd91` (baseline) → `62fdc632b7` (pass 1) → `af7245bf8f` (pass 2) → `3001eaa232` (Batch A) → `019d2627e3` (A3 fence) → `386b8fa5e8` (Batch B) on `fix/workspace-approval-visibility`.

Every disposition below is backed by source inspection + test evidence in
`src/server/oauth-active-stream-revocation.test.ts` (9/9 passing) unless noted.
Production deployment: **not authorized, not performed**. Sequence-1015 relay
soak: **untouched**.

| Finding | Disposition | Evidence |
|---|---|---|
| K-REV-001 Session finalization didn't close transport | **FIXED** (pass 1, hardened pass 2) | finalizeMcpSession closes any held transport on every path; regression: SSE terminates server-side after revocation |
| K-REV-002 OAuth revocation not coupled to stream lifetime | **FIXED** (pass 2: instance-scoped authority bus) | Revocation/expiry/narrowing publish → invalidation → transport close, no client request needed |
| K-REV-003 No active-stream regression coverage | **FIXED** | 9-test live-HTTP matrix: SSE, streaming POST, sibling tokens, expiry, races, idempotence |
| K-REV-007 Idle expiry no longer closed transport (pass-1 regression) | **FIXED** (pass 2) | Idle-reap regression: `transport.close()` invoked exactly once on expiry |
| K-REV-008 Token revocation was client-wide | **FIXED** (Batch A: per-surface fingerprints) | Sibling test: two tokens, revoke A → A's stream dies, B keeps delivering NEW heartbeats + 200s |
| K-REV-009 Scope narrowing indiscriminate | **FIXED** | Subscriber consumes narrowedScopes; per-session admitted-scope evaluation |
| K-REV-010 Client-wide test never revoked a client | **FIXED** (Batch A) | Test invokes the real provider `revokeClient` through `RunningServer.oauthProvider`; both streams terminate, both tokens 401 |
| K-REV-011 Test ordering/causality weak | **FIXED** (Batch A) | Revoke must return 200; termination observed BEFORE any further request; fixture aborts excluded from the termination signal |
| K-REV-012 Duplicate close, unobserved failures | **FIXED** (pass 2 + B3) | Single close owner (`finalizeMcpSession`); close failures logged with authority-invalidated flag; idempotence regression |
| K-REV-013 Subscription ownership wrong | **FIXED** (pass 2) | Instance-scoped bus created in createServer, injected via deriveAuth, disposed by the owning server's close(); global reset removed |
| K-REV-014 Client-wide revocation still untested | **FIXED** (Batch A) | See K-REV-010 — provider authority invoked directly, no endpoint substitution |
| K-REV-015 Fingerprint captured only at initialize | **FIXED** (Batch A) | `activeCredentialFingerprints` set: added at per-surface admission, drained at teardown; replacement-credential test proves initializing-token revocation spares the B-admitted stream and B revocation kills it |
| K-REV-016 Latency measured too late | **FIXED** (Batch A) | Measured from revoke-call start; asserts the 1s acceptance target |
| K-REV-017 Sibling survival accepted stale evidence | **FIXED** (Batch A) | Requires NEW delivery past pre-revocation count on the original stream |
| K-REV-A1 Streaming POST invalidation | **FIXED** | Live test: revocation ends GET SSE + streaming POST surfaces of the revoked credential |
| K-REV-A2 Token-expiry termination | **FIXED** | Dedicated expiry scan (`KONTROL_OAUTH_EXPIRY_SCAN_INTERVAL_MS`, default 30s); live test: 2s TTL token's stream terminates with no client request |
| K-REV-A3 Admission/revocation race | **FIXED** | `oauthVerifier` seam revalidates at surface registration; race-rejected requests 401 without touching the session; sibling credential admits normally |
| K-REV-B1 Peer/participant/worker/reviewer invalidation | **FIXED** (peer, participant; worker/enrollment were already fenced per-request with transport close from pass 1) | Peer: registry onReload → stale-revision termination; participant: `onParticipantRevoked` bridge hook → `invalidatePrincipalSessions` |
| K-REV-B2 Cross-process reconciliation | **FIXED** (bounded) | Expiry scan diffs live client-id set (durable SQLite `listClientIds`) vs last known; removed ids published as revocations. No parallel policy DB. Known limitation: single-process revocation set is in-memory — external revocations are detected on the next scan tick (≤ configured interval) |
| K-REV-B3 Close-failure recovery | **PARTIALLY FIXED** | Failures are observable (logged, authorityInvalidated flag); automatic close retry NOT implemented — a failed close leaves a transport leak with fencing intact. Recorded as residual risk |
| K-REV-B4 Termination state machine | **PARTIALLY FIXED** | Distinct states: authority-invalidated (committed at finalize), termination requested (close invoked), confirmed (transport's own onclose), failed (logged). Not yet surfaced as structured diagnostics counters — logged only |
| K-REV-B5/B6 Idempotence, waiters, permits, disconnect | **FIXED** | Idempotence regression; waiter cancellation + permit release run inside finalize; ordinary SSE disconnect never tears down sessions (existing behavior, covered by cleanup-order suite) |

## Residual risks / outstanding

1. **Automatic close-failure retry** — not implemented (B3 partial).
2. **Structured termination-state diagnostics** — states exist but are log-only (B4 partial).
3. **Cross-process OAuth revocation latency** — bounded by scan interval (default 30s); lowering requires operator tuning.
4. **Worker/enrollment proactive invalidation** — these credentials are attempt-bound and revalidated per request; proactive push invalidation (registry → bus) not implemented beyond OAuth/peer/participant.
5. **Corrected-binary deployment** — requires a new release sequence + fresh endurance qualification against that exact artifact. NOT STARTED (operator gate).
6. **Relay-layer 1015 active-stream defect** — separate subject, still open, awaiting the bounded-correction decision.
