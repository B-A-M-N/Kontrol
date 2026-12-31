# Release contract

This document defines what it means for a Kontrol release to claim
**production stable**, the exact artifact workflow that produces one, and the
support contract that ships with it. The runtime gate machinery is shared with
the historical stable-beta naming (`gate:beta:*`, `soak:beta`); the contract
below is the product-level meaning those gates enforce.

## Maturity levels

| Level        | Meaning                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------- |
| `dev`        | Any local checkout state. No qualification claims. `--allow-dirty` gates are feedback tools, never evidence.   |
| `stable-beta`| Clean candidate, full code gate, 12h soak, joined final receipt. Suitable for real use with known caveats.     |
| `production` | The stable-beta process executed against the exact published artifact, with the support contract below honored. |

The project version (`package.json`) makes no maturity claim by itself; the
qualification receipts and the published artifact identity are the claim.

## Policy tracks (K-REV-047 Option A + private vs. public separation)

Kontrol builds **one immutable product artifact** per source commit, but
separates **private operational deployment** from **public stable-release
publication** and **provider-specific host integration acceptance** in the v3
release evidence contract (`scripts/lib/release-evidence-contract.mjs`):

| Policy Track | Required Underlying Evidence | Public npm Eligible? | Explicit Non-Claims |
|---|---|---|---|
| `private_operational_deployment` | Clean checkout + `codeQualified` + `artifactBytesVerified` + `faultMatrix` + continuity `soak` + build/subject-bound `operationalReceipts` | **No** (refused by `release-verify.mjs`) | `public_stable_release`, `chatgpt_host_catalog_registry` |
| `public_general_mcp` | All `private_operational_deployment` evidence + CI-attested 12h `deploymentUptime` (same subject/generation/instance) + verified external transport | **Yes** (explicit `KONTROL_RELEASE_TRACK=public_general_mcp`) | `chatgpt_host_catalog_registry` (unless independently verified) |
| `public_chatgpt_qualified` *(default strict track)* | All `public_general_mcp` evidence + `externalCatalogFresh` (`hostRegistrationVerified`) | **Yes** (default) | None |

Private operational deployments never masquerade as public stable releases, and
`public_general_mcp` never claims verified ChatGPT host-registry support
without genuine host-integration evidence.

## Support contract (production)

- **Supported platform:** Linux with systemd. The systemd core unit is the
  supported production lifecycle (`kontrol service`; see README "Platform
  Support" and `docs/configuration.md` service sections).
- **Development/integration platforms:** macOS and Windows (Git Bash/WSL).
  They run the same server but ship no production service lifecycle and carry
  no production qualification evidence.
- **Supported Node lines:** the `engines` field in `package.json` is
  authoritative (currently `>=22.22.2 <23 || >=24.15 <25 || >=26 <27`). A release
  is qualified on the Node version recorded in the candidate's
  `build-meta.json` (`nodeVersion`); running a different major line in
  production is outside the qualification.
- **Dependency closure:** published artifacts pin exact dependency versions
  (the qualified closure). A published `@b-a-m-n/kontrol@X` identifies one
  runtime, not whatever a range resolves to later.

## Database migration & rollback guarantees

- The candidate's `build-meta.json` records `schemaVersion`,
  `minReadableSchemaVersion`, `maxReadableSchemaVersion`, and
  `schemaCompatibility` (currently: upgrade-in-place; downgrade via
  versioned backup).
- A release must be able to open a database written by any version within its
  declared readable range and must refuse (not corrupt) outside that range.
- Rollback procedure: stop the service, restore the deployment backup taken by
  the replacement generation (`docs/configuration.md`, restart/rollback), or
  redeploy the prior immutable candidate from `releases/<buildId>/`. The
  state-directory schema is never migrated below its readable bound.

## Qualification evidence (all mandatory)

Publication is fail-closed on this evidence; `scripts/lib/release-verify.mjs`
enforces it mechanically inside the publish path:

1. **Clean checkout** at the exact commit being qualified (no dirty tree,
   ever — `--allow-dirty` output can never qualify).
2. **Code gate** — `npm run gate:beta:code` (full canonical test chain).
   Writes `beta-code-qualification.json`.
3. **Exact candidate** — the immutable build identity (`buildId`,
   content SHA, source SHA, dependency fingerprint) produced by that commit.
4. **12-hour deployed uptime receipt** — deploy the exact immutable candidate
   and let the scheduled Deployment uptime qualification workflow observe it.
   The workflow checks the active systemd service, live server and launcher
   process identities, the runtime lock, exact installed artifact metadata,
   `/core-readyz`, and `/readyz`. The same process generation must remain up for
   at least 12 hours. It then creates a GitHub-attested receipt. A restart
   changes the generation and starts the 12-hour window again. This is
   retrospective: CI checks the recorded start time and does not occupy a
   runner for 12 hours.
5. **Continuity workload** — run `npm run soak:beta -- --hours <N> --build-id
   <buildId> ...` against that same deployed candidate. This exercises MCP,
   process, approval, SSE, recovery, and bounded-admission behavior; its
   duration is independent of the 12-hour uptime requirement. Never rebuild
   between these checks and publication. An HTTPS `--url` exercises the
   deployed HTTPS origin; with OpenAI Secure MCP Tunnel, use the loopback HTTP
   origin and treat tunnel-client readiness as the separate outbound HTTPS
   observation. That local probe does not stand in for a fresh connected-host
   catalog receipt.
6. **External catalog observation** — if the connected host supplies a genuine
   registry producer, capture its `initialize`, server `tools/list`, callable
   catalog, and acknowledgement (including the matching `captureId`) on one
   session during the candidate soak, then run
   `scripts/probe-mcp-tunnel.mjs` with `--host-catalog-file`,
   `--expected-mcp-version`, `--expected-build-id`, and `--result-file` after
   the soak ends. The probe opens a fresh server transport and fails on stale
   versions or any missing/extra invocable tool. The reviewer handoff tools
   retain the observation and investigation direction. A submitted descriptor
   list is `operator_reported` unless a supported host integration supplied
   the registry; the current ChatGPT path cannot expose that registry. In that
   case `hostRegistrationVerified` remains false and the final gate cannot
   qualify the release. For a published ChatGPT MCP app, a Business,
   Enterprise, or Edu admin with app-management permission and a valid
   connection opens **Workspace Settings → Apps**, selects the app's
   **… → Action control → Refresh**, reviews the action diff, and explicitly
   enables any new actions (disabled by default). Capture the release B catalog
   after refresh and use a fresh MCP session for the probe. This operator
   capture does not independently prove ChatGPT's registry; see
   `docs/mcp-tool-catalog-ack.md` for the evidence boundary. For OpenAI Secure MCP Tunnel,
   the capture must also bind the operator-supplied HTTPS tunnel ID and include
   a 45-second `await_workspace_events` call with its exact
   `x-kontrol-operation-id` response header on that same host session. The
   post-soak probe targets the local loopback origin and matches the durable
   server record by operation ID, full session hash, build/version, and time.
   Catalog and SSE evidence survives session closure and process restart; it is
   retained for 90 days, subject to the journal's bounded record cap. The
   Secure Tunnel operation record verifies Kontrol's local response. The
   operator-reported HTTPS tunnel observation remains a separate, unverified
   host-facing transport fact.
7. **Final joined receipt** — `npm run gate:beta:final` writes
   `beta-qualification.json` with `stage=combined, qualified=true` only when
   the code receipt, continuity workload, fresh deployment uptime receipt,
   external catalog receipt, candidate identity, and clean checkout all match
   and host registration evidence is independently verified. Set
   `KONTROL_BETA_DEPLOYMENT_UPTIME_RECEIPT` to the downloaded CI receipt when it
   is not at the default path. Server refresh notifications are not proof that
   the host refreshed its internal catalog. The release workflow independently
   rechecks the exact live build and verifies the receipt attestation before
   staging or publishing.
8. **Release verification** — `npm run release:verify` (receipt ↔ buildId ↔
   source SHA ↔ artifact, release-local import validation, clean checkout).
9. **Staged package UAT** — the packed tarball installed into a clean prefix
   and exercised end-to-end (`npm run test:package`,
   `scripts/release-uat.mjs`).

## Exact artifact publication workflow

```bash
# 1–2. clean commit + code gate
git status --porcelain   # must be empty
npm run gate:beta:code

# 3–5. deploy the exact buildId, wait for the CI uptime receipt, then run the continuity workload
npm run soak:beta -- --hours 1 --url "$KONTROL_PUBLIC_BASE_URL" --workspace-path "$PWD" --build-id <buildId> \
  --diagnostics-secret "$KONTROL_DIAGNOSTICS_SECRET" \
  --tunnel-url http://127.0.0.1:8080

# 5. capture a fresh host catalog after soak completion, then probe the same URL
npm run probe:tunnel -- --url "$KONTROL_PUBLIC_BASE_URL" --workspace "$PWD" --dual --cycles 1 \
  --watcher-timeout-ms 18000 --heartbeat-count 2 --minimum-drain-events 2 \
  --resource-load-reads 2 --diagnostics-secret "$KONTROL_DIAGNOSTICS_SECRET" \
  --host-catalog-file external-tools-list.json \
  --expected-mcp-version VERSION_PLUS_CONTENT_SHA \
  --expected-build-id <buildId> \
  --result-file beta-external-catalog.json

# Secure MCP Tunnel alternative: capture the same connected host session during
# the soak, including transport metadata and a completed 45-second SSE tool call.
TUNNEL_ID="$(node -p 'JSON.parse(require("node:fs").readFileSync("beta-soak.json", "utf8")).transport.tunnelId')"
npm run probe:tunnel -- --url http://127.0.0.1:7676 --workspace "$PWD" --dual --cycles 1 \
  --transport secure_mcp_tunnel --tunnel-id "$TUNNEL_ID" \
  --watcher-timeout-ms 18000 --heartbeat-count 2 --minimum-drain-events 2 \
  --resource-load-reads 2 --diagnostics-secret "$KONTROL_DIAGNOSTICS_SECRET" \
  --host-catalog-file external-tools-list.json \
  --expected-mcp-version VERSION_PLUS_CONTENT_SHA \
  --expected-build-id <buildId> \
  --result-file beta-external-catalog.json

# 6. join the receipts
npm run gate:beta:final

# 7. verify the qualified candidate
npm run release:verify

# 8. publish the exact qualified artifact (never rebuilds)
KONTROL_QUALIFIED_CANDIDATE=releases/<buildId> \
KONTROL_RELEASE_BUILD_ID=<buildId> \
npm run release:publish
```

Direct `npm publish` from the checkout is refused (`prepublishOnly`) — the
staged path above is the only way to publish. Every bypass scenario
(missing/unqualified/code-only/interrupted receipts, buildId or SHA mismatch,
missing candidate, dirty checkout, rebuild attempts) is proven to fail closed
by `src/release-publish.test.mjs`.

## Upgrade / rollback procedure

1. **Upgrade:** install the new published artifact, stop the old generation,
   start the new one (systemd unit or `kontrol serve`); the replacement
   generation verifies readiness and restores the validated backup +
   previous unit if any readiness stage fails.
2. **Rollback:** stop the new generation, restore the deployment backup (or
   redeploy the prior `releases/<buildId>`), restart. Because published
   dependency closures are exact and state schema bounds are recorded, a
   rollback target runs against the same database layout it wrote.

## Release gate aliases

The stable-*beta* scripts are the implementation; the *release* names are the
product-facing contract. Currently `gate:release:code`, `soak:release`, and
`gate:release:final` are aliases of the beta machinery — the evidence
requirements are identical, only the maturity claim differs.
