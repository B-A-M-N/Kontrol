# K-REV Disposition Ledger — Authorization Lifetime & Transport Lifecycle

Candidate line (source-level, NOT deployed): baseline `f7e0fd91` →
`62fdc632b7` (pass 1) → `af7245bf8f` (pass 2) → `3001eaa232` (Batch A) →
`019d2627e3` (A3 fence) → `386b8fa5e8` (Batch B) → `fe41d7592d` (final closure,
K-REV-018..022 + B1/B4) on `fix/workspace-approval-visibility`.

Evidence base: `src/server/oauth-active-stream-revocation.test.ts` — 12/12
passing at HEAD `fe41d7592d`. Every live test boots the real `createServer()`
in OAuth mode, completes the real OAuth dance, and drives real HTTP
transports. Production deployment: **not performed; HOLD**. Sequence-1015
relay soak: **untouched** (PID 2126887, original artifact).

## Track A — Kontrol

| Finding | Disposition | Evidence |
|---|---|---|
| K-REV-001 finalize didn't close transport | FIXED | finalizeMcpSession closes held transports on every path; SSE-termination regression |
| K-REV-002 revocation not coupled to stream lifetime | FIXED | Instance-scoped authority bus; revocation/expiry/narrowing → invalidation → close without client request |
| K-REV-003 no active-stream coverage | FIXED | 12-test live-HTTP matrix (SSE, streaming POST, siblings, expiry, races, idempotence, close-failure) |
| K-REV-007 idle-expiry close regression | FIXED | Idle-reap test: `transport.close()` exactly once |
| K-REV-008 client-wide token revocation | FIXED | Per-surface fingerprints; sibling-token test (A dies, B delivers NEW heartbeats + 200) |
| K-REV-009 indiscriminate scope narrowing | FIXED | Per-surface effective-scope evaluation against the new ceiling (K-REV-020 registry) |
| K-REV-010 client-wide test never revoked | FIXED | Real provider `revokeClient` via `RunningServer.oauthProvider`; both streams die, both tokens 401 |
| K-REV-011 test ordering/causality | FIXED | Revoke must 200; termination observed before any further request; aborts excluded; latency asserted ≤1s |
| K-REV-012 duplicate close, silent failures | FIXED | Single close owner; structured retry; failures observable |
| K-REV-013 subscription ownership | FIXED | Instance-scoped bus; owner close() disposes; no global reset |
| K-REV-014 client-wide test substitution | FIXED | See 010 |
| K-REV-015 initialize-only fingerprint | FIXED | Per-surface registry (K-REV-020); replacement-credential live test |
| K-REV-016 latency measured too late | FIXED | From revoke-call start; target asserted |
| K-REV-017 sibling survival used stale evidence | FIXED | NEW delivery required past pre-revocation count |
| K-REV-018 streaming POST false positive | FIXED | Deterministic admission barrier holds the POST in-flight (zero response bytes proven); revocation during the barrier must terminate it with NO normal tool result — completion before revocation fails the test |
| K-REV-019 race not deterministically tested | FIXED | `KONTROL_MCP_ADMISSION_DELAY_MS` barrier holds post-authorization/pre-registration; revocation inside the window → registration fence rejects; surviving surface proven non-functional |
| K-REV-020 set-based tracking insufficient | FIXED | `activeAuthoritySurfaces: Map<surfaceId, ActiveAuthoritySurface>` — exact credential, effective scopes, expiry, kind, principal per surface; precise per-surface teardown; matching walks live entries only |
| K-REV-021 reconciliation only detected removed clients | FIXED | Snapshot diff over `listClientAuthorities()` (token fingerprints + scope ceilings per client): detects individual token deletion (exact fingerprint published), scope-ceiling narrowing, and client removal |
| K-REV-022 close failure left delivery unfenced | FIXED (bounded) | Bounded retry (3 attempts, 250ms exponential base) with per-attempt logging; failure-injection test proves recovery; authority fencing holds regardless; close-failure test asserts retry count |
| B1 generalized invalidation | FIXED | Peer: registry onReload → stale-revision termination. Participant: revoke hook → principal invalidation. External reviewer enrollment: revocation hook → `invalidateOAuthSessions` on `externalEnrollmentId`. Worker: attempt-bound, per-request fence (classifyLiveWorkerAttemptClaims) + transport-close on supersession |
| B2 cross-process reconciliation | FIXED (bounded) | See K-REV-021. Limitation: detection latency ≤ scan interval (default 30s, operator-tunable) |
| B3 close-failure recovery | FIXED (bounded) | Retry budget + observable failure; fencing holds on exhaustion. Residual: automatic forced-socket teardown (e.g. `res.socket.destroy()`) not implemented — a closureFailed transport may linger until its own socket deadline |
| B4 termination state machine | FIXED | Structured counters `terminationStates.{authorityInvalidated,closing,closed,closureFailed,closeRetries}` in session metrics; visible via diagnostics |
| B5/B6 idempotence, waiters, permits, disconnect | FIXED | Idempotence regression (repeat invalidation = no-op, reentrant close = exactly once); waiter cancellation + permit release inside finalize; ordinary disconnect never tears sessions (cleanup-order suite) |

## Track B — Relay (separate qualification subject)

| Item | Disposition | Evidence |
|---|---|---|
| 1015 active-stream defect | CORRECTED upstream in release **1016** (`3cef98f5388b627bd85c0fa15a508920b041654d`, ARM64 SHA-256 `8d3f311ddb9e392ba01f7abca4c8426bb0354ddaa1bd5b94782f940a7a52a0d9`) — operator-authorized upgrade on 2026-12-03 | `internal/relay/relay_yamux_cancellation_test.go`, `relay_quiet_revocation_test.go`: quiet-publisher stream terminated on revocation, unrelated clients unaffected |
| Relay suite | PASS | `go test ./internal/relay/` exit 0 (54.7s, full suite); build + vet clean; verified in isolated checkout `/home/bamn/ocliv-stage/krev-relay-work` |
| Quiet-stream scenario on running 1016 candidate | **OUTSTANDING** | Source regressions pass; the exact quiet-stream retest against the LIVE 1016 candidate endpoint has not been re-run |

## Residual risks / outstanding (unchanged items only)

1. **closureFailed forced teardown** — after retry exhaustion the transport may linger until socket deadline; fencing prevents authorization, not delivery. Optional `socket.destroy()` escalation not implemented.
2. **Cross-process detection latency** — bounded by scan interval (default 30s).
3. **Quiet-stream live retest on running 1016 candidate** — outstanding (relay subject).
4. **Corrected Kontrol binary deployment** — requires new build identity + fresh endurance qualification. NOT STARTED (operator gate).
5. **Soak 1015** — historical evidence only; not transferable to any corrected artifact.
