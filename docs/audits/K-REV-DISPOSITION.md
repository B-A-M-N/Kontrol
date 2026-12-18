# K-REV Disposition Ledger — Authorization Lifetime & Transport Lifecycle

## Round 7 — pipeline closure & isolated operational acceptance (2026-12-07, K-REV-054 through K-REV-057)

Baseline at start of Round 7: branch `fix/workspace-approval-visibility`, HEAD `18e21ff40aad88134e60116401f7a496fca11f2d`, candidate `ba662cbbd7ac8954` (schema 163), serving production `1100686036a57420` (schema 153). Production promotion remains **HOLD**.

| Finding | Disposition | Evidence |
|---|---|---|
| K-REV-054 (P0) — Release tracks not wired end to end | FIXED | Propagated explicit `releaseTrack` (`--track` / `--expect-track` / `KONTROL_RELEASE_TRACK`) across `scripts/beta-gate-final.mjs` (track-specific exit code and `trackQualification`), `scripts/release-bundle.mjs` (`create` binds `releaseTrack` + `unsupportedClaims` into `manifest.json`; `verify` requires track agreement; both refuse `private_operational_deployment`), `scripts/package-stage.mjs` (carries `kontrolReleaseTrack` + `kontrolUnsupportedIntegrations` into staged `package.json`), and `.github/workflows/release.yml` (`track` choice input). End-to-end regression in `src/release-bundle.test.mjs` proves `public_general_mcp` completes bundle create → verify without ChatGPT host registry verification while `private_operational_deployment` is refused. |
| K-REV-055 (P0) — Operational qualification lacked independently bound deployment contract | FIXED | Added canonical `operationalContract` (profile, capabilities, requiredKinds, SHA-256 `contractDigest`) to `deploy/qualification/deployment-profiles.json` and `resolveOperationalContract()` in `scripts/lib/deployment-profiles.mjs`. Added `strictContractBinding: true` to `validateOperationalReceiptReport()` in `scripts/lib/operational-receipt-contract.mjs` (refusing fallback to report-declared profile/capabilities) and wired independent contract resolution into `scripts/lib/release-evidence-contract.mjs`. Regression in `scripts/lib/release-evidence-contract.test.mjs` proves a minimal `workspace_only` report cannot qualify a `webui_supervised` / federation deployment contract. |
| K-REV-056 (P1) — Soak lock recovery had unlink race & untied ExecStopPost | FIXED | Replaced `O_CREAT\|O_EXCL` + stale-lock unlink recovery in `scripts/lib/soak-ownership.mjs` with OS-managed kernel `flock(2)` (`flock -x` holding an open FD on a persistent inode that is never unlinked; kernel auto-releases on SIGKILL). Bound `scripts/soak-controller.mjs` `ExecStopPost` reconciliation to `--run-id <runId>` (`KONTROL_SOAK_RUN_ID`) so stale teardowns cannot touch newer runs. Verified with 4-way concurrent subprocess contention test in `scripts/lib/soak-ownership.test.mjs`. |
| K-REV-057 (P1) — Intermediate observation coverage & accounting optional | FIXED | Hardened `validateBetaSoakEvidence()` in `scripts/beta-soak-contract.mjs` and `scripts/beta-soak.mjs` to require nonempty `observedGenerationIds` and `observedInstanceIds`, `observationSamples >= 2`, `iterations >= 2`, and internally consistent `successes + failures === iterations` (plus `transientFailures <= failures`, `staleRouteFailures <= failures`). Regressions in `scripts/lib/beta-soak-contract.test.mjs`. |

---

## Round 6 — corrective release-closure round (2026-12-07, K-REV-048 through K-REV-053)

Baseline at start of Round 6: branch `fix/workspace-approval-visibility`, HEAD `2b97de99aba2ba637a9e792f969b1f5de1cbecec`, serving connector `1100686036a57420` (schema 153), prior candidate `ad24d5ab1bbf32c7` (schema 163). Production promotion remains **HOLD**.

| Finding | Disposition | Evidence |
|---|---|---|
| K-REV-048 (P0) — Duplicated operational capability authority | FIXED | Extracted single canonical authority `scripts/lib/operational-capability-contract.mjs` (plus release-local source shim `src/operational-capability-contract.mjs` + `.d.mts`, shipped alongside compiled JS by `scripts/build-atomic.mjs` and `scripts/run-runtime-tests.mjs`). Both `src/qualification/operational-status.ts` and `scripts/lib/operational-receipt-contract.mjs` now import `ALWAYS_REQUIRED_QUALIFICATION_KINDS`, `CAPABILITY_TO_QUALIFICATION_KIND`, and `resolveContractRequiredQualificationKinds` directly — zero duplicated tables or profile rules (-156 lines of duplicated code removed, fixing `webui_supervised` drift where `native_surface_round_trip` and `agent_message_round_trip` were previously missing from the gate validator). Verified in `scripts/lib/release-evidence-contract.test.mjs`, `scripts/operational-receipt-gate.test.mjs`, and `src/qualification/capability-predicates.test.ts`. |
| K-REV-049 (P0) — Publication trusts projected rather than underlying evidence | FIXED | Upgraded `scripts/lib/release-evidence-contract.mjs` to `RELEASE_RECEIPT_VERSION = 3`. Combined receipts now embed digest-bound `underlyingEvidence` (`faultMatrix`, `soak`, `deploymentUptime`, `externalCatalog`, `operationalReceipts`) and `evidenceDigests`. `validateCombinedQualificationReceipt()` verifies every SHA-256 digest and independently re-runs `validateBetaFaultMatrix`, `validateBetaSoakEvidence`, `validateBetaDeploymentUptimeReceipt` (`requireSubjectBinding: true`), `validateBetaExternalCatalogReceipt`, and `validateOperationalReceiptReport` over the raw payloads — projected booleans alone can never authorize publication. `scripts/release-bundle.mjs` upgraded to `bundleVersion: 3` with `evidenceDigests` verification. Regressions in `scripts/lib/release-evidence-contract.test.mjs`, `src/release-publish.test.mjs`, and `src/release-bundle.test.mjs`. |
| K-REV-050 (P0) — Incompatible combined and split gate receipts | FIXED | Extracted unified `assembleCombinedQualificationReceipt()` in `scripts/lib/release-evidence-contract.mjs` and wired BOTH `scripts/beta-gate.mjs` (combined mode) and `scripts/beta-gate-final.mjs` (split mode) through it, guaranteeing identical v3 schema, provenance, underlying evidence, digests, and self-verification. Verified in `scripts/lib/release-evidence-contract.test.mjs` and `src/beta-gate-final.test.mjs`. |
| K-REV-051 (P1) — Missing diagnostics normalized to zero | FIXED | Replaced all `Number(... ?? 0)` normalizations in `scripts/beta-soak.mjs` (`summarizeDiagnostics` and `assertions`) with `finiteOrUndefined()` so absent counters (`supervisor.*`, `sessions.*`, `resourceAdmission.*`, `workspaceAppResources.*`, `schema`/`schemaExpected`, `processSessions.running`) stay `undefined` rather than silently becoming `0`. Hardened `validateBetaSoakEvidence()` in `scripts/beta-soak-contract.mjs` to reject missing diagnostic counters as `inconclusive`. Regressions in `scripts/lib/beta-soak-contract.test.mjs`. |
| K-REV-052 (P1) — Insufficient continuity policy enforcement | FIXED | Hardened `validateBetaSoakEvidence()` in `scripts/beta-soak-contract.mjs` to independently enforce continuity workload policy from raw counters rather than trusting `assertions.*` booleans: minimum continuity workload duration (1h functional window; 12h wall-clock enforced by CI uptime receipt), `reconnects > 0`, `conversationContinuityRuns > 0` with 100% success, `approvalResumes > 0`, `approvalResumeFailures === 0`, `approvalForeignDenials > 0`, `tunnelChecks > 0` / `tunnelFailures === 0`, `sseProbeRuns > 0` / `sseProbeFailures === 0`, `workspaceAppResourceReads > 0`, bounded `logicalContinuity`, zero leaked `processSessions`, healthy `databaseIntegrity`, and consistent `schema`. Regressions in `scripts/lib/beta-soak-contract.test.mjs`. |
| K-REV-053 (P1) — Nonatomic soak ownership and stale-writer races | FIXED | Added atomic `O_CREAT|O_EXCL` (`openSync(..., "wx")`) exclusive lock `withSoakLock()`, `acquireSoakOwnership()`, and fenced `writeOwnedSoakCheckpoint()` (`StaleSoakOwnerError`) in `scripts/lib/soak-ownership.mjs`, wired into `scripts/beta-soak.mjs` and `reconcileSoakOwnership()`. Concurrent live launches are refused atomically (no TOCTOU), stale/reconciled/superseded writers are fenced from clobbering terminal or newer receipts, and dead-PID lock files are reaped cleanly. Regressions in `scripts/lib/soak-ownership.test.mjs`. |

---

## Round 5 — corrective release-closure round (2026-12-06, K-REV-038 through K-REV-047)

Baseline at start of Round 5: branch `fix/workspace-approval-visibility`, HEAD `3f7ce491acc0f75f7090d1445d102e478c088a88`, serving connector `1100686036a57420` (schema 153, `workspace_only`), prior candidate `4fb8ee827db31c84` (schema 163, workload PID `3905841` died abnormally at ~5h40m while candidate server PID `3905594` stayed alive on port 18703). Production promotion remains **HOLD**.

| Finding | Disposition | Evidence |
|---|---|---|
| K-REV-038 — Final qualification gate omits mandatory operational evidence | FIXED | Extracted shared operational-evidence validator `scripts/lib/operational-receipt-contract.mjs` (`schemaVersion: 2`, content-addressed `contentSha256`, deployment-contract capability derivation, freshness/expiration, exact buildId/toolSurfaceVersion/workspaceAppBuildId/subject-fingerprint binding, diagnostic-subset rejection). Updated `scripts/operational-receipt-gate.ts`, `scripts/beta-gate.mjs`, and `scripts/beta-gate-final.mjs` so BOTH combined and split gates enforce the identical operational receipt predicate. Negative regressions in `src/beta-gate-final.test.mjs` (missing, stale, wrong-build, wrong-subject, incomplete, expired, substituted/tampered digest, diagnostic-subset). |
| K-REV-039 — Release publication trusts insufficiently validated qualification receipt | FIXED | Introduced shared strict v2 validator `scripts/lib/release-evidence-contract.mjs` (`RELEASE_RECEIPT_VERSION = 2`, all 13 `REQUIRED_COMBINED_CHECKS`, mandatory source/content provenance, cross-receipt consistency across source/soak/uptime/externalCatalog/operationalReceipts). Wired into `scripts/beta-gate-final.mjs`, `scripts/lib/release-verify.mjs`, `scripts/release-bundle.mjs` (`create` + `verify`, `bundleVersion: 2` with `operationalReceiptsSha256`), and `scripts/package-stage.mjs`. Removed optional provenance skips. Negative regressions in `src/release-publish.test.mjs` and `src/release-bundle.test.mjs`. |
| K-REV-040 — Endurance workload termination leaves misleading durable state | FIXED + ROOT CAUSE ESTABLISHED | Root cause of `4fb8` disappearance: workload PID `3905841` and uptime sampler ran outside a dedicated systemd unit and terminated abruptly around 2026-12-05 20:15 CST without running JS signal handlers, while `kontrol-soak-4fb8.service` (PID `3905594`) stayed alive. Preserved `qual-receipts/beta-soak-4fb8.json` untouched as historical diagnostic evidence. Implemented durable soak ownership & reconciliation (`scripts/lib/soak-ownership.mjs`, `scripts/soak-controller.mjs`, wired into `scripts/beta-soak.mjs`): persists `runId`, `pid`, `/proc/<pid>/stat` start token, host `bootId`, supervisor ownership, heartbeat, and last completed iteration; reconciles dead workloads to `status: "terminated_abnormally"` with `releaseIneligible: true`, preserving last checkpoint and distinguishing workload death from candidate-server failure; `start-unit` runs workloads under dedicated `systemd-run --user` with `ExecStopPost` reconciliation. Regressions in `scripts/lib/soak-ownership.test.mjs` (SIGKILL, host reboot, PID reuse, receipt-write interruption, controller restart idempotency). |
| K-REV-041 — Deployment qualification profile not wired through CI | FIXED | Added operator-controlled manifest `deploy/qualification/deployment-profiles.json` and loader `scripts/lib/deployment-profiles.mjs`. Wired `--profile` / `KONTROL_QUALIFY_PROFILE_ID` into `scripts/qualify-deployment-uptime.mjs`, `.github/workflows/deployment-uptime.yml` (identical resolution for schedule & manual dispatch), and `.github/workflows/release.yml` (re-verifies attested uptime receipt against bundled soak subject, generation, instance, buildId, sourceSha, contentSha256, and environment via `validateBetaDeploymentUptimeReceipt` with `requireSubjectBinding: true`). Qualification-environment evidence cannot satisfy production claims. Regressions in `scripts/lib/deployment-profiles.test.mjs`. (Note: GitHub self-hosted runner registration remains an external operator prerequisite.) |
| K-REV-042 — Qualification reporting conflates code qualification with release qualification | FIXED | Updated `scripts/lib/qualification-evaluator.mjs`, `scripts/beta-gate.mjs`, and `scripts/beta-gate-final.mjs` (`receiptVersion: 2`): code-only receipts now emit `stage: "code"`, `status: "code_qualified"`, `codeQualified: true`, `releaseQualified: false`, `deploymentQualified: false`, `promotionEligible: false`, `qualified: false` (while still exiting 0 for diagnostic/code-only engineering workflows). Regressions in `scripts/lib/qualification-evaluator.test.mjs`. |
| K-REV-043 — Soak generation and terminal assertions require stronger independent validation | FIXED | Added independent `validateBetaSoakEvidence()` in `scripts/beta-soak-contract.mjs` (shared by `beta-gate-final.mjs` and `qualification-evaluator.mjs`) and hardened `scripts/beta-soak.mjs`: requires nonempty start/end `generationId` and `instanceId`, tracks `observedGenerationIds`/`observedInstanceIds` against mid-soak replacement, forbids defaulting missing supervisor counters to zero (returns `inconclusive`/`failed`), verifies measured duration from timestamps, and rejects empty assertions or non-passed terminal status. Tightened `validateBetaDeploymentUptimeReceipt` with mandatory `instanceId` and `requireSubjectBinding`. Regressions in `scripts/lib/beta-soak-contract.test.mjs`. |
| K-REV-044 — Consolidate test isolation and qualification process lifecycle | FIXED | Consolidated explicit allowlist `TEST_RUNNER_CONTROL_KEYS`, `buildTestRunnerEnvironment()`, and `assertCanonicalTestSelection()` in `scripts/lib/tool-environment.mjs`. Removed broad `KONTROL_TEST_*`/`KONTROL_UI_*` prefix forwarding from `scripts/run-integration-tests.mjs` and `scripts/run-ui-tests.mjs`. Migrated `scripts/run-runtime-tests.mjs` onto `runQualificationProcess()` (eliminating duplicate timeout/process-group teardown and enforcing verified cleanup). `scripts/beta-gate.mjs` sets `KONTROL_CANONICAL_QUALIFICATION=1`, refusing `KONTROL_TEST_ONLY_ID` or substituted manifests. Regressions in `scripts/lib/test-isolation-contract.test.mjs`. |
| K-REV-045 — Browser recovery and lifecycle reconciliation | AUDITED + VERIFIED (production DB untouched) | Forensically inspected all 7 `review_browser_turns` in an isolated online backup copy of the live V153 DB without mutating production: (1) `rturn_ed86c951` (`blocked_auth`, `login_required`, gen 9) belongs to `closed` thread `rthread_dbd717d2` — must not replay; (2) `rturn_b07fc3e5` (`blocked_browser`, `composer_not_empty`, gen 10) belongs to `closed` thread `rthread_0c201da1` — foreign-draft fence; (3) `rturn_14fd1595` (`blocked_browser`, `browser_not_ready_before_dispatch`, gen 11, attempt 1) on `active` thread `rthread_a63f4f90` was superseded by attempt 2; (4) `rturn_048e7468` (`blocked_browser`, `kontrol_draft_present`, `delivery_phase: draft_prepared`, `submitted_at: null`, gen 12, attempt 2) on `active` thread `rthread_a63f4f90` is safely fenced before submission while profile `default-reviewer` is `stopped`. Full `npm run test:review-browser` suite (9 files, D01–D14, B01–B18, 4 settlement matrices) PASSED at HEAD. Live profile-owner reconciliation on the serving instance remains operator-gated (no production mutation). |
| K-REV-046 — Real operational acceptance matrix & V153→V163 migration rehearsal | MIGRATION REHEARSED (PASS); LIVE CANDIDATE OPS PENDING FRESH IMMUTABLE CANDIDATE | Executed isolated online-backup rehearsal of the exact live 75MB production DB (`153 -> 163`): unauthorized migration blocked (`true`); authorized migration succeeded (`PRAGMA integrity_check = ok`, pre-migration backup `kontrol.sqlite.pre-migration-v153-to-v163.bak` created, 0 row loss across all 86 tables including `review_threads: 43`, `review_browser_turns: 7`, `policy_approval_grants: 77`, `participants: 55`, `scheduled_jobs: 3`, `continuations: 28`, `dispatch_outbox: 198`, `mission_evidence: 11`, `work_sessions: 330`); older V153 release blocked from opening V163 DB (`true`). All 4 DB migration suites (`migrations.test.ts`, `migration-fixtures.test.ts`, `deployment-backup.test.ts`, `o25-migration-preservation.test.ts`) PASSED. Live candidate operational receipts (WebUI round trip, human approval, reviewed task, cancellation, handoff, native surface, persistent review, supervised mission, federation) must be collected against the newly built corrected immutable candidate once deployed in isolated qualification (not manufactured). |
| K-REV-047 — External-host qualification capability contract | IMPLEMENTED (Option A + Private/Public separation) | Operator-authorized policy implemented in `scripts/lib/release-evidence-contract.mjs` (`RELEASE_POLICY_TRACKS`, `validateQualificationForTrack`, `policyTracks`, `hostIntegrations`), `scripts/lib/release-verify.mjs`, `docs/release.md`, and `docs/audits/K-REV-047-RELEASE-CAPABILITY-CONTRACT-PROPOSAL.md`. Separates `private_operational_deployment` (never public-release eligible), `public_general_mcp` (requires CI 12h uptime + verified external transport, explicitly discloses unverified ChatGPT host registry), and `public_chatgpt_qualified` (default strict track). Regressions in `scripts/lib/release-evidence-contract.test.mjs`. |

---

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

---

## Native-Orchestration Architecture Transition & Production Acceptance (K-REV-066 – K-REV-084, 2026-12-12 – 2026-12-17)

Following K-REV-038–065 (qualification authority consolidation, release-track separation, atomic qualification-window reconciliation, and Hermes provider-preflight hardening), Kontrol completed the architectural decoupling of native MCP/ACP orchestration from legacy WebUI/browser supervision and consolidated onto `main`.

| Finding | Commit / Date | Disposition | Summary & Verification |
|---|---|---|---|
| K-REV-066 | `53fe0c2f` (2026-12-12) | CLOSED | Decoupled native MCP/ACP orchestration from legacy WebUI dependencies across CRUSH/Hermes adapters, capability contracts, dispatch admission, and persistent-review qualification. |
| K-REV-068 – K-REV-072 | `a55e60b3` (2026-12-13) | CLOSED | Wired `native_orchestration` deployment profile, canonical `reviewer_approval_required` completion policy, native persistent-review identity, and browser-independent review routing end to end. |
| K-REV-073 | `9d61b865` (2026-12-13) | CLOSED | Preserved `native_orchestration` in readiness projection (`src/server/readiness.ts`) and enforced required native worker availability. |
| K-REV-074 – K-REV-075 | `dd8f3904`, `dff81884` (2026-12-13 – 2026-12-14) | CLOSED | Corrected native persistent-review qualification, snapshot/handoff identity, CRUSH reviewed-task identity, federation heartbeat binding, and Hermes NVIDIA/OpenAI/custom credential contracts (`97834322` accepted as `1728c6c186eb5057`). |
| K-REV-076 – K-REV-077 | `78480b16` (2026-12-15) | CLOSED | Fixed CRUSH MCP endpoint fallback resolution and derived post-upgrade qualification-window kinds from the deployment capability contract. |
| K-REV-078 – K-REV-082 | `36bfa442` (2026-12-15) | CLOSED | Unified upgrade qualification contract authority, added historical participant fence reconciliation (`hasActiveExternalParticipantExecution` fail-closed), guarded CRUSH launch credential cleanup, hermeticized `service.test.ts`, and corrected messaging capability availability. |
| K-REV-083 – K-REV-084 | `8a27da39`, `2194f503`, `f955b350` (2026-12-15 – 2026-12-17) | CLOSED | Enforced fail-closed missing `EnvironmentFile` handling in `src/service.ts`, bound historical participant recovery to exact `(participantId, assignmentId, executionGeneration, cancellationIntentId)` with durable evidence and strict SQLite transitions, fixed `process-env-guard` compliance in `scripts/acp-crush-adapter.mjs`, and fast-forwarded `origin/main` to `f955b350ad94bf36cadbd42c916f7b69ff47fbe8`. |

### Accepted Production Deployment (`main` baseline)

| Attribute | Verified Value |
|---|---|
| Status | **`PRODUCTION_ACCEPTED`** |
| Production Build | `203ab53c070ff6f8` (`/home/bamn/.local/share/kontrol/releases/203ab53c070ff6f8`) |
| Source Commit | `f955b350ad94bf36cadbd42c916f7b69ff47fbe8` (`main`, `gitDirty: 0`) |
| Content SHA-256 | `3435afb90585adca94e7bba01fd4b30fb4597186e9ea7872cd9f82aabafa5a8e` |
| Deployment Transaction | `systemd-upgrade-1797548547559-1134963-f9eb08cd-d363-45f9-93e5-e66c0969711f` (`commit`) |
| Schema / Profile | Schema `163` / `native_orchestration` |
| Rollback Capsule | Preserved & valid: `1728c6c186eb5057` (`978343229937010f4550970508b847f3a756e2d6`) |
| Authenticated Acceptance | `accept-cf445ca952e61a97` (`confirmationId: op-accept-main-203ab53c-20261217`) |
| Hermes Provider Preflight | PASS — NVIDIA / `poolside/laguna-xs-2.1` |
| Code Gate / Candidate Verify | 14/14 `beta-gate --code-only` PASS; `verify-candidate` PASS (`92276824e4aa42f4023337454ff68fe1cc8d49f1abbdab7da00f1e7bd3a831b4`) |
| Historical Reconciliation | `wsess_2c70784c-b7bb-489e-8e21-d1edc766ec31` and parent `wsess_daef2e93-1f54-4944-ad78-d17adbaa0245` reconciled to `cancelled` (`evt_part_recovery_8cfe81a5-1765-45b3-915c-42aef56d047b`) |

**7/7 Native Operational Capability Receipts (bound to `203ab53c070ff6f8`):**
- `worker_cancellation` (CRUSH): `e8abf2a4-e3d2-4848-bba7-d0e030b65ec9`
- `reviewed_task_real_agent` (Hermes): `a7201a67-3596-4b3f-a66e-127e5d069d4c`
- `persistent_review_loop` (`native_mcp_acp`, CRUSH): `be4a3614-5009-480c-8001-363b50a0a775`
- `native_surface_round_trip` (CRUSH): `0720d22f-4637-4185-a613-8c066912809a`
- `multi_participant_federation` (Hermes): `7f639d1c-44ef-4c8f-9876-5dafedfcd032`
- `agent_message_round_trip` (Hermes): `b8063084-a16c-470b-8e90-e347d4d7cca5`
- `worker_handoff` (bidirectional): CRUSH→Hermes `ba7f88c7-55fc-4bc9-9e49-5c7f4a647b7e`, Hermes→CRUSH `dd4c1354-709b-49a9-bedc-78d3bf4e5af6`

**Environment separation note:** The separate `o26-qual` isolated qualification runtime (`2146934883427bcc`, schema `162`, profile `workspace_only`, generation `4b8cea077f6e9d17`) is an independent historical qualification environment and must not be conflated with the accepted DevDesktop production runtime (`203ab53c070ff6f8`, schema `163`, `native_orchestration`).

---

## Post-Acceptance Hardening Pass (K-REV-085 – K-REV-087, 2026-12-18)

Production build `203ab53c070ff6f8` remained untouched during this bounded source-hardening pass on `main`.

| Finding | Priority | Disposition | Summary & Verification |
|---|---|---|---|
| K-REV-085 | P1 | FIXED (in `main`) | Eliminated fail-open cancellation DB catches in `src/review-workflow/cancellation-quiescence.ts` and `src/review-workflow/cancellation-service.ts`; enforced independent ACP run / attempt / participant / descendant quiescence verification and typed `terminalProof` inside `finalizeCancellation()`; added 10-scenario fault-injection regression suite (`src/review-workflow/cancellation-fault-injection.test.ts`). |
| K-REV-086 | P2 | FIXED (in `main`) | Hardened the generated production CLI launcher in `src/service.ts` to validate Linux `/proc/<pid>/stat` process start tokens (`processStartTime`) against live PIDs before accepting `server.identity.json`, preventing PID-reuse misrouting; added PID-reuse regression test in `src/deployment/release-governance.test.ts`. |
| K-REV-087 | P2 | FIXED (in `main`) | Restored repository-wide strict TypeScript (`npm run typecheck` exits 0 across production and test sources without weakening strictness or adding `any` casts), added `scripts/acp-crush-adapter.d.mts`, completed `src/operational-capability-contract.d.mts`, and wired `strict-typecheck` into `scripts/beta-gate.mjs`. |
