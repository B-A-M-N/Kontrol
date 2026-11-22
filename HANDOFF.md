# HANDOFF — reviewed-task qualification / automatic worker identity pinning

Repository: `/home/bamn/devspace`
Branch: `fix/workspace-approval-visibility`
Updated: 2026-11-21

> This overwrites the previous handoff. It records this session only.
> Nothing below is committed unless explicitly stated.

## 1. Implemented in this session

### A. Qualification receipts and release-gate consumption
- `src/qualification/runtime-receipts.ts`, `runtime-qualification.ts`, `runtime-receipts.test.ts` — durable, build-bound receipt store. Kinds: `webui_round_trip`, `workspace_app_human_control`, `reviewed_task_real_agent`, `worker_cancellation`, `worker_handoff`, `agent_message_round_trip`. No secrets; credential-shaped content refused.
- `src/cli/qualification.ts` + `src/cli.ts` — operator-only `kontrol qualify import <receipt.json>` and `kontrol qualify list [kind]`. No worker/MCP write path.
- `src/cli/qualification.test.ts` — real temp-state import/list/refusal test.
- `scripts/operational-receipt-gate.ts` + `.test.mjs` — requires passed receipts bound to exact candidate `buildId`; `STALE`/`MISSING` otherwise; emits bounded JSON report.
- `scripts/beta-gate.mjs` — combined (non-code-only) gates now run `operational-receipts` and an evidence phase. Code-only gates unaffected. Missing/stale receipts correctly make the combined gate NOT QUALIFIED.
- `package.json` — new tests wired into `test:syntax` / `test:unit`.

### B. Native worker-control side channel (Hermes/NIM)
- `src/acp-worker-token.d.mts` — typed `workerControl` claim (PTY or ACP binding: run/attempt/agent/provider generation). Existing `agentPtyReview` untouched.
- `src/worker-control-credential.ts` + `.test.ts` — create/verify narrow signed credentials for exact PTY/ACP run bindings; explicit expiry check; no catalog or reviewer authority.
- `src/worker-control-cli.ts` + `.test.ts`, `src/cli.ts` — `kontrol worker ask|await-reply|ack`, mapped only to `post_agent_message`, `await_agent_reply`, `ack_agent_reply`; sends dedicated `x-kontrol-worker-token` header.
- `src/server/app.ts`, `src/server/mcp-http.ts`, `src/server/session-authority.ts` — verify worker-control tokens server-side, reject stale/invalid tokens, attach `workerControlBinding` to connection context.
- `src/mcp/connection-context.ts`, `src/mcp/workspace-server.ts` — native worker-control credentials see/call only the three question-channel tools; `provide_review_feedback` etc. hidden and rejected at execution; separate catalog cache key per binding.
- `src/mcp-tool-surface-contract.test.ts` — new contract case: three-tool surface and reviewer-tool refusal; PTY surface still passing.
- `scripts/acp-hermes-native-adapter.mjs` — `prepareWorkerControlCredential(run)` writes a mode-0600 token into the private per-run Hermes session home and injects `KONTROL_WORKER_CONTROL_FILE`, `KONTROL_WORKER_CONTROL_SECRET`, `KONTROL_MCP_URL` into ordinary and confined launch env. `NVIDIA_API_KEY` was NOT added to `safeEnv()`; `.env`/credentials still not projected into session homes.
- `src/hermes-native-adapter.test.mjs` — asserts credential issuance and env injection.

### C. Automatic, model-agnostic worker/harness identity pinning (latest work)
User correction adopted: the WebUI model must NOT decide which harness/model produced the work. Kontrol pins it automatically from trusted registry/run metadata; WebUI receives it as read-only coordination context. Capability is model-agnostic; NIM identity is receipt attribution, not a transport gate.
- New `src/review-thread/worker-execution-identity.ts` — `resolveWorkerExecutionIdentity(registry, run)` resolves agent name/id, adapter, adapter generation, Hermes version, provider, model, provider generation, provider config SHA, attempt number, run id from `agentRegistry.getAgentAdapterMetadata()` plus durable run record. `identitySource` is `registry_runtime_metadata` or `registry_run`; never guesses a model; no credentials.
- New `src/review-thread/worker-execution-identity.test.ts` — metadata resolution, no-registry fallback, no model guessing, no secret material, packet projection.
- `src/review-thread/review-packet.ts` — `ReviewPacketInput.workerExecution`; packet carries bounded read-only `workerExecution` with an explicit note: server-pinned, not a reviewer instruction, not a capability gate, not settable by the WebUI model. Packet remains hashable/immutable.
- `src/review-workflow.ts` and `src/bridge/handoff-tools.ts` — both `createReviewPacket` call sites pass `resolveWorkerExecutionIdentity(agentRegistry, run)` automatically.
- `src/review-thread/reviewer-job-store.ts` — reads `workerExecution` from the already hash-verified packet into `ReviewerJobClaim.pinnedWorkerExecution`, adds it to `scopeEnvelope` so all three WebUI protocols (`webui-agent-message`, `supervisor-decision`, `review-browser-prompt`) receive the same read-only pin, and carries it on the claim.
- `package.json` — identity test wired into `test:unit`.

### D. Verification actually run
- `npm run typecheck` passed after all identity-pinning code was applied.
- Passed individually: `worker-execution-identity.test.ts`, `review-thread.test.ts`, `session-tools.reviewer-actions.test.ts` (on current source), `mcp-tool-surface-contract.test.ts`, `worker-control-cli.test.ts`, `worker-control-credential.test.ts`, `cli/qualification.test.ts`, `scripts/operational-receipt-gate.test.mjs`, `hermes-native-adapter.test.mjs`.
- No full `npm run test` was run in this session.

## 2. Live attempts and environment findings

### Environment fix (real)
- Installed `snowballstemmer==3.1.1` and `truststore==0.10.5` into `/home/bamn/hermes-agent/venv` with that venv's pip. The first real Hermes run failed with `ModuleNotFoundError: No module named 'snowballstemmer'` plus a truststore warning — an environment dependency, not a model/pin problem. Re-check import succeeded.

### Real worker evidence obtained
- Started a real Hermes adapter on `:9911` with dedicated profile `/home/bamn/.kontrol/hermes-profiles/nvidia-nemotron-ultra`. `/health` reported `ready=true`, `providerProfile.configured=true`, `provider=nvidia`, `model=nvidia/nemotron-3-ultra-550b-a55b`, `configSha256=2d2e5156141f282a7cc1d1c80bdbc19b494c008351dcb3c37136caff36caeda6`, `matchesExpectation=true`.
- Real UAT dispatched to `hermes-agent`; real `hermes-native-runner.py` and `hermes-acp` processes ran. Work session `wsess_8ea3ab36-7819-4823-8d0c-f2809d20fef7` reached `awaiting_review`, `review_epoch=1` — a real external review barrier produced submission #1.

### Why the live assertion failed (diagnosis, not a product bug)
- `:7676` was running an older **released** build (`/home/bamn/.local/share/kontrol/releases/dfa78d4c8ad803bb/cli.js`). That build's `get_work_session_snapshot` lacked `reviewerActions`; current source has it and its regression test passes.
- Attempted to start current source against legacy state dir. Blocked by a real migration fence: `Database migration from schema 130 to 132 requires an authorized deployment context; run Kontrol through its deployment lifecycle.` Do not bypass this.
- Started fresh qualification server on `:7677` (state dir `/home/bamn/.hermes/cache/scratch/qual-state-revieweduat-1795293639`, launcher/profile `qualification`) and adapter on `:9912`, both from current working-tree source. First attempt failed because `KONTROL_ALLOWED_ROOTS` uses commas, not colons; corrected in scratch runner and `:7677` health came up with correct roots. A fresh UAT was launched against `:7677`; it was still running when asked to stop.

### Environment side effects — IMPORTANT
- The original production listener on `:7676` (PID 1745908) was killed during the attempt to run current source and was NOT successfully restored. Verify with `curl http://127.0.0.1:7676/healthz` and restore via the normal service/start-all lifecycle before relying on it.
- Scratch runners/logs: `~/.hermes/cache/scratch/` (`serve-qual.py`, `adapter-qual.py`, `run-reviewed-uat-qual.py`, `serve-current.py`, `run-reviewed-uat.py`, `check-roots.py`, `probe-snapshot.py`) and `/tmp/kontrol-qual-*.log`, `/tmp/reviewed-uat*.log`.
- Final cleanup `pkill` command was itself terminated with SIGTERM (broad patterns). Treat background-process state as uncertain; check `ss -ltnp` before assuming any listener is alive.

## 3. Remaining work (ordered)

1. Restore and verify the normal `:7676` service; do not leave qualification scratch listeners as the de facto server.
2. Decide the correct deployment path for current source (proper release/deployment lifecycle, or a fresh qualification build). Do not force migrations on legacy production state dir.
3. Finish the real ordinary reviewed-task UAT against **current source**:
   - confirm `get_work_session_snapshot` returns `reviewerActions.approve/requestChanges/reject.enabled=true` and `handoff.enabled=false` on submission #1;
   - send exact `provide_review_feedback(..., verdict="changes_requested", ...)`;
   - wait for submission #2, new submission id, advanced `reviewEpoch`, changed `math.js`;
   - run `npm test` in `.kontrol-uat` and require pass;
   - send `verdict="approve"`; assert final `status=approved`, latest submission `reviewed`, same `workSessionId`, no mission.
4. Capture the non-secret UAT receipt (agent, provider, model, `profileConfigSha256`, `adapterGeneration`, work/session/submission ids, continuation observed, verdicts, fixture verification) and import with `kontrol qualify import`. Fail closed on any model other than `nvidia/nemotron-3-ultra-550b-a55b`.
5. Prove automatic identity pin end-to-end: assert pinned `workerExecution` appears in hashed reviewer packet and all three WebUI turn prompts as read-only context, and that reviewer-supplied values cannot change it. Add any missing contract tests.
6. Live `worker_cancellation` UAT with `.kontrol-uat` `uat:hold`; require real worker activity before `cancel_work_session`; observe `in_progress → cancelling → cancelled` with no synthetic events; verify worker mutations rejected.
7. Live `worker_handoff` UAT using a real second source agent (cli-coding-agent → hermes-agent); observe all handoff states from event/snapshot path only; create receipt.
8. `kontrol webui qualify` three real phases (agent message, review turn, supervisor decision) against authenticated ChatGPT/native-CDP; `kontrol webui enable` must require a current receipt; `--force-offline` stays unqualified.
9. `kontrol qualify human-controls` with real human Approve Once / Deny; reject `webui_reviewer_token`/`webuiAutomation` evidence. Optional read-only host witness under `src/qualification/host-witness/` only — never an authority plane.
10. `agent_message_round_trip` live UAT (question → reviewer reply → ack), then and only then advertise `native-reply-resume`/cold resume.
11. Document `KONTROL_HERMES_PROFILE_HOME`, `KONTROL_HERMES_EXPECTED_PROVIDER`, `KONTROL_HERMES_EXPECTED_MODEL`, `KONTROL_REVIEWED_TASK_UAT`, `KONTROL_SUPERVISOR_UAT` in `.env.example` and `docs/configuration.md`; add `uat:reviewed-task:live` / `uat:supervisor:live` package scripts and separate `start-all.sh` gates if not already present. Deprecated `KONTROL_OPERATIONAL_UAT` may alias supervisor UAT.
12. Only after all live receipts exist and are imported should combined beta/release gate be treated as operationally qualified. Local tests remain artifact/code qualification only.

## 4. Constraints to preserve
- No TopHatMCP dependency, second broker, second job database, second browser worker, or TopHat authoritative results.
- No `NVIDIA_API_KEY` in `safeEnv()`; provider credential stays in dedicated `auth.json` credential pool. Only `config.yaml` and `auth.json` are projected into private session homes; `auth.json` is never hashed into provider generation.
- Worker never approves/rejects itself and never grants policy permissions. ChatGPT/native-CDP reviewer transport remains a separate qualification dimension.
- Report evidence, not intent: no synthetic events, no fabricated receipts, no claiming ChatGPT/native-CDP was live-qualified.
