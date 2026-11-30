# K20 Operational Qualification — Isolated Instance Profile

Candidate under qualification: source `b1fa147fb2264c9d496eb8dbe5b7ee8bf384279e`
(branch `fix/workspace-approval-visibility`). Freeze the immutable candidate via
`npm run gate:beta:code` (receipt `beta-code-qualification.json`), then deploy
THAT exact artifact into the isolated instance below. Never reuse soak, uptime,
or operational receipts from another candidate.

## 1. Isolated instance (browser-independent)

The existing production instance keeps serving; this profile runs beside it.

```bash
# Independent state directory + database; own port; existing supported MCP ingress.
export KONTROL_ISOLATED_STATE_DIR="$HOME/.local/share/kontrol-k20qual"
mkdir -p "$KONTROL_ISOLATED_STATE_DIR"

# Browser-independent: no native-CDP reviewer, no WebUI review loops required.
export KONTROL_STATE_DIR="$KONTROL_ISOLATED_STATE_DIR"
export KONTROL_AUTH_MODE=oauth            # hosted public HTTPS origin profile
export KONTROL_ALLOWED_ROOTS=<qualification workspace root>
export KONTROL_TOOL_MODE=full
export KONTROL_MCP_CANARY_URL=<public origin>
export KONTROL_QUALIFY_EXPECTED_BUILD_ID=<candidate buildId from beta-code-qualification.json>
export KONTROL_QUALIFY_EXPECTED_SOURCE_SHA=<candidate gitSha>
```

Deploy: `restart-kontrol.sh --prepare-only` against the frozen candidate, then
`--activate-existing` with the SAME state dir. The serving generation must
report the candidate's immutable build ID (`server.identity.json` +
`generation.json`) before any qualification step runs.

## 2. Qualification sequence (in order)

| Step | Command / action | Evidence |
|---|---|---|
| 1. Host catalog | `scripts/probe-mcp-tunnel.mjs --dual --host-catalog-file <host catalog>` | fresh catalog receipt; fail closed on missing/extra tools or stale `serverInfo.version` |
| 2. Gated edit + owner fallback | ChatGPT-originated `edit` requiring approval → approval surfaced → approve → exact-operation resume (`approvalResumeId`) | approved operation executed ONCE; denial prevents execution; expired/stale approval unusable |
| 3. MCP Events reviewer | `kontrol qualify external-reviewer --enrollment-id <mcp-events enrollment>` (two real rounds) | `external_reviewer_round_trip` receipt; verifier projects `eventTriggeredPickup: true` from delivery→claim causality |
| 4. Cross-provider | same CLI + `--second-enrollment-id <provider-B enrollment> --replacement-transaction-id <rrt id>` | distinct enrollments + takeover-bound replacement verified |
| 5. Promotion | `recordProviderInstallationPromotion` (owner) after step 3 passes | `provider_installation_promotions` row; admission flips to production for that install |
| 6. Soak | `npm run soak:beta -- --hours <N> --workspace-path <ws> --build-id <candidate buildId>` | `beta-soak.json` bound to the SAME candidate |
| 7. Uptime | `scripts/qualify-deployment-uptime.mjs` (≥12h, same generation) | `deployment-uptime-qualification.json` |
| 8. Final gate | `npm run gate:beta:final` | joins code + soak + uptime + fresh host-catalog parity |

## 3. Explicit-authority gates (do NOT cross without operator approval)

- Service promotion into the isolated instance: restart-kontrol.sh activation.
- Credential changes for the provider-B enrollment.
- External provider execution (ChatGPT/Claude webhooks) beyond read-only.
- Any production deployment.

## 4. Non-goals for this profile

No native CDP, no persistent WebUI conversations, no browser round-trip
evidence. Stale receipts from candidate `3b69eff3aeb89cfa` (or any other) are
invalid input to every gate above.
