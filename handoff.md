# Kontrol K-154 handoff — implementation complete

Operational constraints preserved throughout:

- Worked only in `/home/bamn/devspace` (no separate worktree).
- Did not deploy, restart production, modify credentials, or resolve human-owned browser drafts.
- Did not fabricate evidence or claim release/operational qualification without live evidence.

## Implemented (K-154-001 through K-154-011)

- **K-154-001 (Evidence authenticity)**: `src/evidence-envelope.ts`, `src/release-evidence.ts`, `src/release-states.ts` — HMAC-signed, service-owned evidence envelopes with canonical sorted-key JSON, mode `0600`, symlink checks, producer/candidate/digest verification.
- **K-154-002 (Test evidence producer)**: `src/candidate-verification.ts` + `kontrol qualify verify-candidate` CLI — verifies artifact content and clean `HEAD == gitSha` before/after `npm run test` and publishes signed `TestReportEvidence` only on full pass.
- **K-154-003 (Release-state invariants)**: `src/release-states.ts` — `operationalQualified` and `productionAccepted` enforce verified artifact, live authenticated identity, deployment admission/eligibility, and runtime config fingerprint match.
- **K-154-004 (Rollback semantics)**: `src/release-states.ts` — validates previous artifact content via `verifyArtifactContent` without deadlocking on active-build equality.
- **K-154-005/006/007 (Candidate-local preflight)**: `scripts/build-atomic.mjs` stages `scripts/hermes-provider-preflight.mjs`, `release-integrity.js`, and `evidence-envelope.js`; `scripts/hermes-provider-preflight.mjs` resolves candidate-local authorities first, runs isolated Hermes profile projection and filtered environment, exits `3` on blocked with signed evidence and no secrets.
- **K-154-008 (Qualify-window enforcement)**: `checkQualificationWindowDispatchAdmission` wired into `dispatchToRegisteredAgent`, `begin_supervised_work`, `dispatchScheduledJob`, and `start_webui_qualification` (`admitRun`), plus `src/service.ts` upgrade commit / rollback close and `qualificationKind` tagging on all CLI qualification workflows. Permits inspection, cancellation, cleanup, authorized recovery, and required qualification workflows while denying unrelated ordinary/autonomous dispatch.
- **K-154-009 (Window hardening)**: `src/deployment/qualification-window.ts` — binds to `deploymentId`, `candidateBuildId`, `candidateContentSha256`, and canonical `requiredQualificationKinds`; lock-serialized atomic persistence; refuses silent overwrite of active/invalid windows; validates `expiresAt` and `openedAt` with `Number.isFinite(Date.parse(...))` on open and read; invalid windows fail closed; completion derived from actual current-generation receipts.
- **K-154-010 (Production acceptance authority)**: `src/qualification/production-acceptance.ts`, `accept_production_release` MCP tool (`src/bridge/qualification-governance-tools.ts`), and `kontrol qualify accept` CLI — human-operator-only (rejects automated WebUI reviewers), revalidates artifact/runtime identity, schema contract, candidate-bound test & Hermes preflight evidence, all required operational receipts, browser health, deployment admission/eligibility, and window state before writing signed acceptance and transitioning the window. Invalidated on runtime config or generation drift.
- **K-154-011 (Live qualification projection consolidation)**: `src/qualification/live-projection.ts` + `get_operational_qualification_status` MCP tool; consumed directly by `src/cli/qualification/status.ts` and `src/release-evidence.ts` (with fallback to `fetchLiveServerIdentity` only for older live builds that predate the tool).

## Operator-dependent actions remaining

1. **Provider credential authorization** (if no Hermes provider credential is configured for the target provider) so `kontrol qualify provider-preflight` can pass and publish signed inference evidence for the clean candidate.
2. **Controlled deployment authorization** to promote the clean candidate into production (with optional qualification window).
3. **Human-owned browser drafts** (4 blocked browser turns on active build `b0547593722edd5d`) and live operational qualification workflows after deployment.
4. **Final production acceptance** via `kontrol qualify accept --confirmation-id <id>` once the deployed candidate is operationally qualified.
