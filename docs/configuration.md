# Configuration Reference

Kontrol can be configured through `kontrol init`, persisted config files, or
environment variables.

The default files are:

```text
~/.kontrol/config.json
~/.kontrol/auth.json
```

Use another config directory with:

```bash
KONTROL_CONFIG_DIR=/path/to/config kontrol serve
```

## Commands

```bash
kontrol init
kontrol serve
kontrol doctor
kontrol config get
kontrol config set publicBaseUrl https://kontrol.example.com
```

## Core Environment Variables

| Variable | Purpose |
| --- | --- |
| `HOST` | Local bind host. Defaults to `127.0.0.1`. |
| `PORT` | Local port. Defaults to `7676`. |
| `KONTROL_ALLOWED_ROOTS` | Comma-separated local roots that workspaces may open. |
| `KONTROL_PUBLIC_BASE_URL` | Public origin for the server, without `/mcp`. |
| `KONTROL_MCP_CANARY_URL` | Optional external MCP origin for the supervisor’s fresh initialize/tools/list/read canary. Falls back to `KONTROL_PUBLIC_BASE_URL`. |
| `KONTROL_MCP_CANARY_AUTH_FILE` | Optional mode-0600 file containing the canary `Authorization` header value; the secret is read only by the scrubbed probe child. |
| `KONTROL_MCP_CANARY_READ_PATH` | Workspace-relative path used by the external canary’s lightweight read. Defaults to `AGENTS.md`. |
| `KONTROL_ALLOWED_HOSTS` | Optional Host header allowlist override. |
| `KONTROL_OAUTH_OWNER_TOKEN` | Owner password for OAuth approval. Must be at least 16 characters. |
| `KONTROL_AUTH_MODE` | MCP auth mode: `oauth` (default) or `tunnel`. Overrides the `authMode` field written by `kontrol init`. |
| `KONTROL_TUNNEL_TOKEN` | Legacy compatibility variable. Ignored in tunnel mode; do not forward it as an MCP header. Authentication belongs to the Secure MCP Tunnel. |
| `KONTROL_TUNNEL_REVIEWER_SECRET` | Secret injected by `scripts/kontrol-tunnel.sh` into MCP target requests to establish WebUI reviewer authority in tunnel mode. Defaults to `KONTROL_ACP_REVIEWER_SECRET`; keep it private. |
| `KONTROL_TUNNEL_PROFILE` | tunnel-client profile name used by the managed launcher. Defaults to `sample_mcp_with_dcr`. |
| `KONTROL_TUNNEL_ID` | Optional explicit tunnel registration ID passed to tunnel-client, overriding the profile’s ID. Use this after creating/rebinding a tunnel. |
| `KONTROL_TUNNEL_DOCTOR` | Run `tunnel-client doctor` with the effective runtime profile/ID before launch. Defaults to `true`; it uses an ephemeral health port. |
| `KONTROL_ACP_AGENTS` | Required worker registrations as `name=url,name=url`; the managed launcher derives its adapter URLs for the current generation. |
| `KONTROL_DIAGNOSTICS_SECRET` | Header-only credential for loopback `/diagnostics`; when unset, diagnostics are disabled. |
| `KONTROL_MCP_MAX_INFLIGHT` | Global concurrent MCP request limit. Defaults to `32`. |
| `KONTROL_MCP_MAX_INFLIGHT_PER_SESSION` | Per-session concurrent MCP request limit. Defaults to `8`. |
| `KONTROL_MCP_MAX_QUEUE` | Maximum queued MCP requests waiting for admission. Defaults to `128`. |
| `KONTROL_MCP_MAX_QUEUE_PER_SESSION` | Maximum queued requests from one transport/session across admission pools. Defaults to `16`. |
| `KONTROL_MCP_MAX_WAITERS` | Independent concurrent budget for parked event/review/terminal waiters. Defaults to `64`. |
| `KONTROL_MCP_MAX_WAITERS_PER_SESSION` | Maximum parked waiters from one MCP session. Defaults to `2`. |
| `KONTROL_MCP_MAX_WAITER_QUEUE` | Maximum queued parked waiters. Defaults to `64`. |
| `KONTROL_MCP_ADMISSION_TIMEOUT_MS` | Maximum time a request waits for an admission slot. Defaults to `120000`. `KONTROL_MCP_REQUEST_DEADLINE_MS` remains a legacy alias. |
| `KONTROL_MCP_INTERACTIVE_ADMISSION_TIMEOUT_MS` | Queue wait limit for interactive clients and Workspace App resources. Defaults to `8000`; durable authenticated workers retain `KONTROL_MCP_ADMISSION_TIMEOUT_MS`. |
| `KONTROL_MCP_SESSION_RECLAIM_GRACE_MS` | Minimum absence before a recently present browser transport can be reclaimed at the per-client cap. Defaults to `300000`. |
| `KONTROL_MCP_SSE_HEARTBEAT_MS` | Interval for MCP SSE response keep-alive comments on GET streams and POST responses. Defaults to `15000`. |
| `KONTROL_LAUNCH_GENERATION_ID` | Launcher-owned immutable generation identity included in disconnect diagnostics. |
| `KONTROL_MCP_EXECUTION_TIMEOUT_MS` | Maximum execution time for ordinary MCP calls. Defaults to `1800000` (30 minutes). Long-poll waiters and approval-gated calls are exempt and use their own lifecycle. |
| `KONTROL_MAINTENANCE_INTERVAL_MS` | Periodic maintenance interval. Defaults to `300000` (5 minutes). |
| `KONTROL_MAINTENANCE_BUDGET_MS` | Wall-clock budget for one maintenance slice. Defaults to `250`; unfinished work resumes on a later tick. |
| `KONTROL_TELEMETRY_INGRESS_RETENTION_MS` | Retention for committed adapter event-ID receipts used for retry deduplication. Defaults to `2592000000` (30 days); pending ingress is never pruned. Keep this longer than the maximum adapter retry window. |
| `KONTROL_INTEGRITY_INTERVAL_MS` | Interval for the off-loop SQLite integrity diagnostic. Defaults to `1800000` (30 minutes). |
| `KONTROL_INTEGRITY_DEADLINE_MS` | Worker deadline for one integrity diagnostic. Defaults to `10000`; timeout is diagnostic degradation only. |
| `KONTROL_POLICY_APPROVAL_TIMEOUT_MS` | Stale-card backstop for blocking work-session policy approvals. Defaults to `86400000` (24 hours). Direct MCP approvals are pending human decisions with their own shorter TTL. |
| `KONTROL_POLICY_DIRECT_APPROVAL_TTL_MS` | Human decision window for a direct (non-blocking) MCP approval. Defaults to `600000` (10 minutes); expiry is the only automatic cancellation path. |
| `KONTROL_POLICY_DIRECT_REATTACH_GRACE_MS` | Diagnostic reattachment window opened when a direct approval's live caller detaches mid-flight. Defaults to `300000` (5 minutes); an elapsed window marks the card as an abandoned operation in diagnostics but never cancels it. |
| `KONTROL_MCP_UNUSED_SESSION_IDLE_MS` | Idle TTL for initialized sessions with no tool calls. Defaults to `600000` (10 minutes), allowing model-side setup time. |
| `KONTROL_MCP_EPHEMERAL_SESSION_IDLE_MS` | Grace TTL for non-worker sessions with exactly one tool call. Defaults to `86400000` (24 hours); one completed tool call does not mean the model is finished. |
| `KONTROL_MCP_REUSABLE_SESSION_IDLE_MS` | Idle TTL for reusable or multi-tool sessions. Defaults to `86400000` (24 hours). |
| `KONTROL_MCP_SESSION_REAPER_INTERVAL_MS` | Session reaper interval. Defaults to `15000`. |
| `KONTROL_MCP_LOGICAL_CONTINUITY_RETENTION_MS` | Retention for trusted logical-client metadata after a transport disconnect. Defaults to `259200000` (72 hours); this never reuses a transport or replays a request. |
| `KONTROL_MCP_CLIENT_METRICS_HISTORY_LIMIT` | Maximum inactive logical-client metric rows retained in memory. Active clients are preserved separately. Defaults to `5000`. |
| `KONTROL_MCP_SESSION_MAX_PER_CLIENT` | Per-logical-client session cap. Defaults to `20`. |
| `KONTROL_MCP_SESSION_SOFT_CAP` | Global session soft cap for LRU pressure cleanup. Defaults to `150`. |
| `KONTROL_MCP_SESSION_HARD_CAP` | Global session admission hard cap. Defaults to `200`. |
| `KONTROL_MCP_REQUIRE_TOOL_CATALOG_ACK` | Require clients to acknowledge the exact registered `tools/list` catalog before `tools/call`. Defaults to `false`; see [MCP tool catalog acknowledgement](mcp-tool-catalog-ack.md). |
| `KONTROL_WORKTREE_ROOT` | Directory for managed Git worktrees. Defaults to `~/.kontrol/worktrees`. |
| `KONTROL_STATE_DIR` | Directory for SQLite state. Defaults to `~/.local/share/kontrol`. |
| `KONTROL_ENV_FILE` | Environment file used by `start-all.sh` and supervised component restarts. Defaults to the checkout `.env`; set explicitly for isolated launcher environments. |
| `KONTROL_SUPERVISOR_INTERVAL_MS` | Probe interval for the managed component supervisor. Defaults to `5000`. |
| `KONTROL_REVIEWED_TASK_UAT` | Set `true` to run the disposable real-agent ordinary reviewed-task UAT (`submit_to_coding_agent`, review barrier, human-style feedback, continuation). Defaults to `false`. |
| `KONTROL_SUPERVISOR_UAT` | Set `true` to run the disposable real-agent mission UAT. Defaults to `false`. |
| `KONTROL_OPERATIONAL_UAT` | Deprecated alias for `KONTROL_SUPERVISOR_UAT`. |
| `KONTROL_REVIEWED_TASK_UAT_AGENT` | Registered agent name used by the reviewed-task UAT. Defaults to `hermes-agent`. |
| `KONTROL_HERMES_PROFILE_HOME` | Dedicated non-workspace Hermes provider profile. Only `config.yaml` and `auth.json` are projected into private per-session Hermes homes; `.env` and provider environment variables are never copied or injected. |
| `KONTROL_HERMES_EXPECTED_PROVIDER` / `KONTROL_HERMES_EXPECTED_MODEL` | Non-secret qualification contract for the Hermes adapter. When set, a profile mismatch makes the adapter not-ready. Unset on generic adapters. |
| `KONTROL_VERIFY_SANDBOX` | Set `1` to require fail-closed Bubblewrap sandboxing for unattended mission verification. Defaults to trusted allowlisted execution. |
| `KONTROL_BWRAP` | Optional explicit Bubblewrap executable path used when verification sandboxing is enabled. |
| `KONTROL_CHILD_ENV_ALLOWLIST` | Comma-separated additional non-secret environment names passed to project child processes, for example `SSH_AUTH_SOCK,HTTP_PROXY,NO_PROXY`. Control-plane, token, credential, and secret names are always stripped. |
| `KONTROL_PROCESS_MAX_RUNNING` | unset (default 64) | Maximum concurrently running process sessions globally |
| `KONTROL_PROCESS_MAX_RUNNING_PER_OWNER` | unset (default 8) | Per-owner cap on running process sessions |
| `KONTROL_PROCESS_IDLE_TIMEOUT_MS` | unset (default 900000) | Idle timeout before a process session is reaped |
| `KONTROL_PROCESS_MAX_RUNTIME_MS` | unset (default 3600000) | Absolute runtime ceiling per process session |
| `KONTROL_PROCESS_BUFFER_CHARACTERS` | unset (default 1000000) | Output buffer character limit per session |
| `KONTROL_PROCESS_REAPER_INTERVAL_MS` | unset (manager default) | How often the session reaper sweeps |
| `KONTROL_FS_SNAPSHOT_MAX_FILES` | `100000` | Maximum number of files captured in a single filesystem snapshot. Exceeding it aborts the capture transaction cleanly (no leaked blobs). A store constructed without explicit limits still uses these finite defaults — admission is never unbounded. |
| `KONTROL_FS_SNAPSHOT_MAX_BYTES` | `8589934592` (8 GiB) | Maximum logical bytes captured in a single filesystem snapshot. Exceeding it aborts the capture transaction cleanly. |
| `KONTROL_FS_SNAPSHOT_MAX_FILE_BYTES` | `536870912` (512 MiB) | Maximum bytes read for a single file during capture; files larger than this abort the capture rather than ballooning heap. |
| `KONTROL_FS_SNAPSHOT_EXCLUDED_DIRS` | `node_modules`, `.git`, `dist`, `build`, `out`, `target`, `.venv`, `venv`, `__pycache__`, caches/CI-output defaults (see `DEFAULT_SNAPSHOT_EXCLUDED_DIRECTORIES`) | Comma-separated directory names never captured, merged with the defaults. |
| `KONTROL_FS_SNAPSHOT_STORE_HIGH_WATER_BYTES` | `42949672960` (40 GiB) | Store high-water mark. Above it, GC is attempted and new filesystem snapshots fail closed until the store drains below the low-water mark. |
| `KONTROL_FS_SNAPSHOT_STORE_LOW_WATER_BYTES` | `26843545600` (25 GiB) | Store low-water mark; new captures resume once the store reaches/below it. Must not exceed the high-water mark. |
| `KONTROL_FS_SNAPSHOT_RETENTION_MS` | `2592000000` (30 days) | Retention for unpinned terminal-session snapshots before reachability GC reclaims them. |
| `KONTROL_FS_SNAPSHOT_RETAIN_PER_WORKSPACE` | `10` | Number of most-recent terminal snapshots per workspace retained after the retention TTL. |
| `KONTROL_FS_SNAPSHOT_ORPHAN_GRACE_MS` | `300000` (5 minutes) | Orphan grace window: very new unpinned objects are never reaped within this window, protecting blobs being handed into the review workflow. |
| `KONTROL_VERIFY_TOOLCHAIN_PATHS` | Comma-separated approved host files/directories mounted read-only into Bubblewrap verification. Use this for nvm/venv/cargo toolchains; an empty value means only the system mounts are available. |
| `KONTROL_WEBHOOKS` | Set `1` to enable outbound ACP webhooks. Disabled by default. |
| `KONTROL_WEBHOOK_ALLOWED_HOSTS` | Comma-separated exact webhook destination hostnames. `*` is an explicit opt-in to arbitrary HTTP/HTTPS destinations. |
| `KONTROL_RELEASE_MODE` | Set `true` to refuse dirty source trees unless `KONTROL_ALLOW_DIRTY_RELEASE=true`. |
| `KONTROL_HARPOON_INCLUDE_LOOPBACK` | Passed to tunnel-client; defaults to `false` so Harpoon does not auto-register KONTROL's local HTTP OAuth metadata URLs. |

Tunnel readiness is classified separately from tunnel process liveness. Local
`/healthz` loss is restartable; transient control-plane responses such as 429,
5xx, timeout, or upstream-unavailable states remain degraded without restarting
the healthy core. A local `/readyz` 404 or explicit stale-registration detail
permits one bounded tunnel-only reconciliation restart using the same profile and
tunnel ID. A 401/403 is an authentication/configuration failure and is not
retried as process recovery. A connector route that has already gone stale must
perform a fresh MCP `initialize` after the route is repaired.

For a stable scheduler boundary, use `kontrol service install` and `start` to
run the installed immutable release under the
`kontrol-core.service` per-user systemd unit. The unit sets `Nice=0`,
`CPUWeight=100`, `Restart=on-failure`, `KillMode=control-group`, and bounded
systemd restart limits. It reads `~/.config/kontrol/environment` by default
(override with `KONTROL_USER_ENV_FILE`). The checkout compatibility wrapper
`scripts/kontrol-user-service.sh` delegates to the same compiled command but is
not required by an installed package. The checkout launcher `start-all.sh` owns
the full development/integration stack. Both paths use the same runtime lock,
so a competing launcher is rejected rather than binding over a live process.
For this unit, `restart` restarts the installed immutable release; `upgrade`
selects the latest immutable build candidate (falling back to `dist/`),
verifies readiness, and restores the prior unit and validated database backup if
activation fails.

### Production lifecycle for adapters and the tunnel (P1.9)

By default the production systemd scope is the MCP core only. To bring
configured ACP adapters and the Secure MCP Tunnel into the same production
lifecycle, list them in `~/.kontrol/config.json` under `serviceComponents`.
`kontrol service install` then additionally writes one unit per component
(`kontrol-<name>.service`) plus a `kontrol.target` group, each with an
independent `Restart=on-failure` policy, bounded restart limits, and its own
journal identity:

```json
{
  "serviceComponents": [
    { "name": "hermes", "kind": "adapter",
      "command": ["node", "@ARTIFACT/../scripts/acp-hermes-native-adapter.mjs"] },
    { "name": "tunnel", "kind": "tunnel",
      "command": ["tunnel-client", "run", "--profile", "sample_mcp_with_dcr"] }
  ]
}
```

The installer auto-appends the reviewer-assertion header to every `tunnel`
component command that lacks an exactly-parsed one, so the rendered unit runs:

```
tunnel-client run --profile sample_mcp_with_dcr \
  --mcp.extra-headers "X-Kontrol-Tunnel-Reviewer: env:KONTROL_TUNNEL_REVIEWER_SECRET"
```

The header always names `KONTROL_TUNNEL_REVIEWER_SECRET` because that is
the server's first-precedence credential (`KONTROL_TUNNEL_REVIEWER_SECRET`,
then `KONTROL_ACP_REVIEWER_SECRET`, then the 0600 auth-file secret). The
credential is resolved from those same three sources in the same order —
shared by `scripts/kontrol-tunnel.sh` and `kontrol service install` — and
when it resolves from the legacy variable or the auth file, install/upgrade
materializes it as `KONTROL_TUNNEL_REVIEWER_SECRET` into the 0600 service
EnvironmentFile so the tunnel runtime actually provides what the header
references. An explicitly configured, exactly-parsed header is left
untouched; a malformed reviewer header fails install closed instead of
stacking flags. Adapter components never gain the header. Install/upgrade
fails closed when authMode is `tunnel` with an ask-capable policy and no
reviewer secret is resolvable. The secret value itself never enters the unit
file: `tunnel-client` resolves the `env:` reference from the service
EnvironmentFile at runtime.

Without that header the tunnel's MCP sessions authenticate as ordinary
`client` and reviewer-only tools (approval center, session surface) are
denied — the same failure as running `tunnel-client` by hand without the
flag.

Component rules: `name` is lowercase letters/digits/dashes (max 39 chars) and
becomes the unit name; `command` argv entries resolve from PATH (no shells, no
absolute paths in argv[0]); the token `@ARTIFACT` expands to the installed
immutable release directory at install time. `kontrol service status` reports
the target and each component, and `uninstall` removes the component units and
the target. Components stop with the target (`PartOf=kontrol.target`); the core
unit keeps its own independent restart policy.

MCP transports are isolated by their `mcp-session-id`. The logical client label
(for example `mcp:openai-mcp@1.0.0`) is aggregate telemetry only and is never a
transport-pooling or authorization key. If an upstream explicitly forwards a
conversation identifier, diagnostics label the transport with it and reject a
later explicit mismatch. Durable workspace, review, continuation, and mission
identity comes from their explicit IDs, so separate conversations can use
Kontrol concurrently against the same project without sharing transport
context.

## Liveness And Readiness

`GET /healthz` only proves that KONTROL is serving HTTP and returns a minimal
`{ok,name}` response. It does not disclose process or build details. During
startup, `GET /core-readyz` checks KONTROL's own
database, MCP, workspace, review, ACP, and runtime-build infrastructure before
adapters register. `GET /readyz` is the fail-closed operational check: it also
requires every configured worker agent to be alive at its expected URL and
returns HTTP 503 while any required check is unavailable.

Readiness uses a cheap database probe and does not depend on the integrity
diagnostic. The full SQLite `quick_check` runs single-flight in a worker with a
deadline, retaining the last completed result for diagnostics rather than
blocking the serving event loop or making core readiness fail. The managed checkout launcher starts a persistent supervisor
after readiness; its state is written to
`$KONTROL_STATE_DIR/supervisor-status.json` and includes failure counts,
restart counts, and the last external probe result.

When diagnostics are enabled, access `/diagnostics` from loopback with the
`X-Kontrol-Diagnostics` header. Credentials in query strings are not accepted.
The response includes rolling 15-minute p50/p95/p99 histograms. Use
`mcpSessionMetrics.timing.phaseTimings` to distinguish MCP setup/handler time,
workspace snapshot/surface queries, review-diff retrieval, ACP dispatch startup,
event-waiter duration, SQLite commit/compaction, and agent first-event/interval
latency. Persistent sessionful MCP GET/SSE streams are tracked separately from
finite tool execution and application-level event waiters: `inFlight` counts
finite execution only, while `activeLongPolls`, `activeSseStreams`, and
`activeSseStreamsByClient` expose the other two categories. The
`executionAdmission` object reports active/available weight, queue depth,
capacity rejections by tool and weight, and the `waiterAdmission` object reports
the independent parked-wait budget. `mcpSessionMetrics.workspaceAppResources`
counts current hashed, OpenAI compatibility, legacy Kontrol, and older UI
migration resource hits. `mcpSessionMetrics.logicalContinuity` reports the
bounded server-side metadata retained for trusted OAuth, client-instance, and
explicit conversation identities after transport loss. A reconnect always
creates a fresh MCP transport/session and does not replay requests or merge
transport state; generic `clientInfo.name/version` fallback identities are not
entered in this index. Session diagnostics expose separate transport and
application activity clocks so keep-alive/SSE traffic cannot silently extend
application idle policy.
Long-lived MCP SSE responses also receive a 20-second SSE comment heartbeat;
these comments are transport keep-alives and do not count as application work.
`mcpSessionMetrics.operationDiagnostics` keeps bounded active and recent
body-free request records with operation/request IDs, generation and session
prefix, method/tool, start/finish times, HTTP status, locally written response
bytes, close classification, admission wait, execution duration, and connection
and resource-admission counters. Responses carry `x-kontrol-operation-id` and
`x-kontrol-request-id`; a supplied `cf-ray`, `x-kontrol-correlation-id`, or
`x-request-id` is echoed as the correlation ID. These records contain no
authorization headers, tool arguments, or response content. Locally written
bytes do not prove delivery through an intermediary or acceptance by ChatGPT.
For an external interruption report, correlate a browser HAR, authenticated
diagnostics snapshot, Kontrol JSON logs, and intermediary delivery logs with
`scripts/analyze-mcp-stream-failure.mjs`; exact external IDs are distinguished
from timestamp-only matches.

The managed tunnel launcher keeps OAuth protected-resource discovery enabled but
disables Harpoon loopback auto-registration by default. Set
`KONTROL_HARPOON_INCLUDE_LOOPBACK=true` only when a separate Harpoon use case
requires private loopback targets and the corresponding HTTPS configuration is
available.

For a running local origin or Secure MCP Tunnel endpoint, run
`npm run probe:tunnel -- --url URL --workspace PATH --cycles 3 --build-meta PATH`
to exercise repeated initialize → GET SSE → concurrent tool call → SSE
disconnect → follow-up tool call cycles and require `read`, `grep`, `glob`,
`ls`, `git_status`, `git_log`, `git_diff`, `git_show`, and `poll_process` in
the connection-facing catalog. Supply
`--diagnostics-secret SECRET` to assert active-SSE accounting and retained
session identity after each disconnect. To compare the fresh server catalog
with an external host's invocable-tool snapshot, pass
`--host-catalog-file PATH`; parity-only checks accept a raw `tools/list` result,
an object with `tools`, or an array of tool names/descriptors. The parser
rejects envelopes with more than one authoritative catalog instead of merging
their tool names. Qualification requires an envelope with `capturedAt`, an
operator-assigned `captureId`, the captured host `mcpSessionId`, `initialize`,
the matching server `toolsList`, the host's separate `registeredCatalog`, and
the acknowledgement notification it sent. The probe correlates that exact
session with authenticated diagnostics and requires matching server and host
fingerprints. See [MCP tool catalog acknowledgement](mcp-tool-catalog-ack.md)
for the host wrapper contract. The host capture remains operator-supplied;
Kontrol separately machine-verifies its own acknowledgement record and fresh
live server probe. Qualification also requires `--dual`, two heartbeat bytes
per session, at least two drain recoveries, concurrent resource reads, and the deployed HTTPS
tunnel endpoint; a local idle-proxy run cannot create a qualification receipt.
Pass `--expected-build-id BUILD_ID --result-file beta-external-catalog.json`.
The final gate rejects a catalog captured before the candidate soak, a probe
that ran before the soak ended, or missing streaming evidence.

For an OpenAI Secure MCP Tunnel, the external host-facing hop is HTTPS while
Kontrol's configured MCP target remains loopback HTTP. Run the soak with
`--transport secure_mcp_tunnel`; its report binds the profile and configured
tunnel ID. During that soak, capture the external host catalog and include
operator-supplied tunnel metadata plus a real `await_workspace_events` call
that waited at least 45 seconds and returned its terminal result:

```json
{
  "transport": {
    "source": "operator_supplied",
    "kind": "openai_secure_mcp_tunnel",
    "scheme": "https",
    "tunnelId": "tunnel_..."
  },
  "streamingCall": {
    "toolName": "await_workspace_events",
    "requestedWaitMs": 45000,
    "startedAt": "2026-10-13T18:00:00.000Z",
    "finishedAt": "2026-10-13T18:00:45.000Z",
    "terminalResultReceived": true
  }
}
```

After the soak, pass the same ID and loopback origin to the probe with
`--transport secure_mcp_tunnel --tunnel-id "$KONTROL_TUNNEL_ID"`. It checks the
live catalog locally and requires authenticated diagnostics to correlate the
captured host session's long SSE call, heartbeat bytes, and completed response.
The host catalog acknowledgement and HTTPS/tunnel metadata remain explicitly
operator-supplied; server-side session and SSE evidence is machine-verified.

For bounded visual qualification, set `KONTROL_UI_SCREENSHOT_DIR` when running
`npm run test:ui`; the Chromium gate writes deterministic
`initial-review-approval`, `reference-warning`, and `focused-review` PNGs at
the mobile viewport. Set `KONTROL_UI_SCREENSHOT_LABEL=before` or `current` and
run the same gate against two immutable candidate directories for a like-for-
like comparison. The capture is opt-in and does not grant additional
workspace permissions.

The checkout launcher calls `scripts/probe-kontrol-readiness.mjs` after the
adapters register. That probe performs a real MCP initialize and `tools/list`,
requires the invariant structured inspection surface (`read`, `grep`, `glob`,
and `ls`) with `readOnlyHint: true`, discovers the registered agents, opens the
configured workspace, and exercises each structured inspection call against
`package.json`. It also runs `pwd` only when bash is explicitly configured with
`KONTROL_POLICY_MODE=allow` or `KONTROL_POLICY_TOOL_BASH=allow`; the secure
default requires human approval, which cannot be satisfied by a boot-time
probe. Pass `--probe-bash` when invoking the probe directly under an equivalent
explicit allow policy. The MCP server advertises a surface version derived
from immutable `build-meta.json` content identity; authenticated diagnostics
and `open_workspace` expose that version and the required inspection list so a
stale connector catalog can be diagnosed and refreshed. Build identity remains
an internal readiness check; unauthenticated liveness and readiness responses
expose only boolean status fields.

Workflow durability is split deliberately: lifecycle, review, approval,
continuation, and policy events are append-only audit records. High-volume
`agent.run.output_delta` and `agent.run.thought_delta` events are buffered into
explicit non-durable receipts before commit, then coalesced when flushed. A
retention job may compact old telemetry into a checkpoint without rewriting
workflow events.

SQLite uses WAL mode with `synchronous=NORMAL`. This gives crash-consistent
transactions and recovery from an interrupted process, but it does not promise
that the newest acknowledged transaction survives sudden OS or storage power
loss when the underlying storage does not honor flushes. Persistent-runtime
qualification therefore requires reliable storage or power-loss protection;
`NORMAL` must not be described as power-loss proof. A deployment that requires
the stronger SQLite power-loss boundary must deliberately select
`synchronous=FULL`, accept its performance cost, and requalify the runtime.

## OAuth

Kontrol uses a single-user OAuth approval flow.

| Variable | Default |
| --- | --- |
| `KONTROL_OAUTH_ACCESS_TOKEN_TTL_SECONDS` | `3600` |
| `KONTROL_OAUTH_REFRESH_TOKEN_TTL_SECONDS` | `2592000` |
| `KONTROL_OAUTH_SCOPES` | `kontrol` |
| `KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS` | `chatgpt.com,localhost,127.0.0.1` |

MCP clients discover metadata from:

```text
/.well-known/oauth-protected-resource/mcp
/.well-known/oauth-authorization-server
```

## MCP Authentication Modes

`KONTROL_AUTH_MODE` selects how the `/mcp` endpoint authenticates clients.

| Mode | Behavior |
| --- | --- |
| `oauth` | Default. Standard OAuth 2.1 bearer flow. Required for any public or internet-reachable deployment. The OAuth owner token (`KONTROL_OAUTH_OWNER_TOKEN`) is required. |
| `tunnel` | Local-only. Kontrol binds a loopback address and **disables its own auth gate entirely**; `/mcp` requires no bearer token. Access control is delegated to the OpenAI Secure MCP Tunnel (and to the OpenAI workspace that owns the tunnel). ChatGPT connects with "No Authentication". The OAuth owner token is not required in this mode. |

### `tunnel` mode (OpenAI Secure MCP Tunnel)

Use this when Kontrol is reached only through an OpenAI Secure MCP Tunnel. The
tunnel authenticates `tunnel-client` to OpenAI and proxies ChatGPT's MCP calls
over a workspace-authorized channel, so Kontrol does not need its own
authentication on `/mcp`. OAuth is intentionally not used here because the
authorization server is not reachable through the tunnel, so ChatGPT cannot
complete a browser OAuth flow.

Requirements:

- `HOST` must be a loopback address (`127.0.0.1`, `::1`, or `localhost`). Binding
  to a non-loopback interface is rejected at startup — tunnel mode must only be
  reachable through the tunnel, never directly from the network.
- No per-call credential is required on `/mcp`: the OpenAI tunnel + workspace
  identity is the access boundary. Kontrol deliberately does not forward or
  validate a second `Authorization` header in this mode.

Example:

```bash
KONTROL_AUTH_MODE=tunnel
HOST=127.0.0.1
PORT=7676
kontrol serve
```

In the OpenAI tunnel client, register this server with **No Authentication** and
point it at the loopback origin:

```bash
tunnel-client run \
  --mcp.server-url "http://127.0.0.1:7676/mcp" \
  --mcp.extra-headers "X-Kontrol-Tunnel-Reviewer: env:KONTROL_TUNNEL_REVIEWER_SECRET"
```

The `--mcp.extra-headers` flag is what gives the WebUI reviewer authority:
without it every tunneled session arrives as `client` and the approval
center will not load (`Forbidden: ... requires a different role`). The
header always names `KONTROL_TUNNEL_REVIEWER_SECRET` (the server's
first-precedence credential); the managed launcher resolves that variable
from itself, the legacy `KONTROL_ACP_REVIEWER_SECRET`, or the 0600 auth
file. The managed launcher (`scripts/kontrol-tunnel.sh`) and the systemd
component installer add this header automatically; pass it by hand only when
starting `tunnel-client` directly. Scope note: the header grants reviewer
authority to any client reaching that trusted tunnel endpoint, so keep the
tunnel registration and its workspace restricted — it is a transport
boundary, not individual-user authorization.

The review WebUI is served as a self-contained MCP App resource (its CSS and JS
are inlined into a single `workspace-app.html`), so the ChatGPT iframe needs no
localhost fetches.

## Tool Modes

`KONTROL_TOOL_MODE` controls the tool surface.

| Value | Behavior |
| --- | --- |
| `minimal` | Default. Exposes `open_workspace`, `read`, structured read-only discovery (`grep`, `glob`, `ls`), `write`, `edit`, `bash`, plus the shared process controls `exec_command` (explicit TTY, timeout, idempotency, policy) and `write_stdin` (separately authorized stdin and PTY resize; pure polls stay read-only). Structured discovery does not require shell approval; arbitrary `bash` remains policy-gated. |
| `full` | Compatibility alias for the same core tool surface as `minimal`. |
| `codex` | Experimental. Exposes `open_workspace`, structured read-only `read`/`grep`/`glob`/`ls`, `apply_patch`, `exec_command`, and `write_stdin`. The legacy `write`, `edit`, and `bash` tools remain hidden. |

`KONTROL_MINIMAL_TOOLS` remains a backward-compatible alias when
`KONTROL_TOOL_MODE` is unset: `1` selects `minimal` and `0` selects `full`.
The `codex` mode must be selected through `KONTROL_TOOL_MODE` and always uses
its fixed short tool names regardless of `KONTROL_TOOL_NAMING`.

Codex-mode commands run without a PTY by default. Set `tty: true` on
`exec_command` for interactive terminal programs. PTY support uses the optional
`node-pty` dependency; `write_stdin` can send input, poll output, and resize PTY
sessions.

## Widgets

`KONTROL_WIDGETS` controls ChatGPT Apps iframe usage.

| Value | Behavior |
| --- | --- |
| `full` | Marks supported operations callable from the Workspace App and exposes explicit render tools. |
| `changes` | Default. Enables aggregate `show_changes` and app-callable metadata where operations can surface approvals. |
| `off` | Omits app-callable metadata from ordinary workspace operations; explicit review render tools remain available. |

`open_workspace` returns workspace data only. Call `show_workspace_ui` or
`open_approval_center` when the host should render the Workspace App. A small
connection diagnostic is available only when
`KONTROL_DEV_WORKSPACE_APP_SMOKE=1`; `npm run build:app` builds its resource.

## Skills

| Variable | Purpose |
| --- | --- |
| `KONTROL_SKILLS` | Set to `0` to hide skills. Enabled by default. |
| `KONTROL_AGENT_DIR` | Defaults to `~/.codex`; its `skills` child is loaded for compatibility. |
| `KONTROL_SKILL_PATHS` | Optional comma-separated additional skill directories. |

Kontrol discovers standard Agent Skills from:

- `~/.agents/skills`
- project `.agents/skills`
- `~/.kontrol/skills`

It also keeps compatibility with:

- `KONTROL_AGENT_DIR/skills`, defaulting to `~/.codex/skills`
- additional paths from `KONTROL_SKILL_PATHS`

Legacy project paths such as `.pi/skills` can be added through `KONTROL_SKILL_PATHS` when needed.

Example:

```bash
KONTROL_SKILL_PATHS="$HOME/.claude/skills,$HOME/company/skills" \
kontrol serve
```

Kontrol's bundled skills use memorable names for the two halves of the review
rendezvous:

- `ralphie-muntz-loop`: worker-side submit, wait, resume.
- `nelson-wiggum-loop`: reviewer-side start, inspect, approve or redirect.
- `kontrol-supervised-mission`: objective, acceptance criteria, evidence,
  findings, work orders, and mission approval blockers.

Those names are local Agent Skill identifiers. The enforced authority boundary
is role based: workers can submit and continue work, reviewers can approve, and
mission approval is checked against durable evidence and the current snapshot.

## ACP Stdio Duplex Adapter

Kontrol includes a generic stdio JSON-RPC ACP adapter for agents that speak the
duplex Agent Client Protocol directly over stdin/stdout:

```bash
ACP_STDIO_AGENT_NAME=my-agent \
ACP_STDIO_COMMAND=/path/to/agent \
ACP_STDIO_ARGS_JSON='["acp"]' \
ACP_STDIO_ADAPTER_PORT=9921 \
node scripts/acp-stdio-duplex-adapter.mjs
```

The adapter registers as a normal Kontrol ACP peer and defaults to ACP v1. Set
`ACP_STDIO_ENABLE_V2=1` to request ACP v2; v1-only agents may negotiate v1 as a
fallback. For v2, completion comes from an idle `state_update` with
`stopReason: "end_turn"`, and provider sessions resume through
`session/resume`. V1 completion continues to require `stopReason: "end_turn"`
in the `session/prompt` response. The adapter uses the reusable
`createAcpDuplex` transport.
Agent-initiated `session/request_permission` calls are converted into Kontrol
approval requests and parked until the reviewer decides. Set
`ACP_STDIO_DISPATCH_METHOD` only for a known wrapper with a nonstandard start
method; that mode sends one direct JSON-RPC request and skips ACP initialization
and session creation. Hermes currently uses
`scripts/acp-hermes-native-adapter.mjs`, which bridges Hermes's Python ACP
client into the same Kontrol approval/event system. To pass provider
configuration, add only the required ordinary variable names to
`KONTROL_CHILD_ENV_ALLOWLIST`; control-plane credentials remain filtered from
the child environment.
The adapter uses an activity-aware idle watchdog and a separate absolute run
ceiling. Configure `KONTROL_HERMES_DEADMAN_IDLE_MS` for the idle threshold and
`KONTROL_HERMES_MAX_RUN_SECONDS` for the hard upper bound; a known tool
operation or pending permission is allowed to run until the absolute ceiling.

Supervisor and verification concurrency are bounded independently:

| Variable | Default | Purpose |
| --- | ---: | --- |
| `KONTROL_SUPERVISOR_MAX_INFLIGHT` | `4` | Maximum unrelated supervisor missions processed at once |
| `KONTROL_VERIFY_MAX_INFLIGHT` | `3` | Maximum parallel read-only mission checks |
| `KONTROL_CRUSH_STUCK_IDLE_MS` | `3600000` | CRUSH stuck detector: zero-output idle beyond this is a suspect signal; the child is terminated (SIGTERM → grace → SIGKILL) BEFORE the terminal event releases the lease |
| `KONTROL_CRUSH_MAX_RUN_MS` | `86400000` | CRUSH absolute emergency ceiling regardless of activity |
| `KONTROL_CRUSH_TERMINATE_GRACE_MS` | `5000` | Grace between SIGTERM and SIGKILL when terminating a stuck/cancelled CRUSH run |
| `KONTROL_STARTUP_PROFILE` | `dev-fast` | `dev-fast` / `normal` / `release` preflight depth for start-all.sh. Fast development startup is the default; use `normal` or `release` for the complete test gate. |
| `KONTROL_BETA_SOAK_URL` | Selected profile's endpoint | Optional `./start-all.sh --qualify` target override. Hosted mode requires a non-loopback HTTPS origin with `KONTROL_AUTH_MODE=oauth`; Secure MCP Tunnel mode requires loopback HTTP with `KONTROL_AUTH_MODE=tunnel`. |
| `KONTROL_BETA_SOAK_TRANSPORT` | Derived from `KONTROL_AUTH_MODE` | `public_https` or `secure_mcp_tunnel`. Explicit selection must match the auth mode. Local HTTP qualification is rejected before the code gate or generation activation. |
| `KONTROL_BETA_SOAK_HOURS` | `1` | Duration of the MCP continuity workload for `start-all.sh --qualify`; the deployment uptime window is enforced separately by scheduled CI. |
| `KONTROL_BETA_WORKSPACE_PATH` | Checkout root | Workspace used by soak read, continuity, approval, and resource exercises. The runner removes its uniquely named continuity marker after each exercise. |
| `KONTROL_BETA_SOAK_REPORT` | `<checkout>/beta-soak.json` | Atomic progress and final report path. |
| `KONTROL_BETA_DEPLOYMENT_UPTIME_RECEIPT` | `<checkout>/deployment-uptime-qualification.json` | Signed CI receipt for the exact active generation's 12-hour uptime; required by combined stable-beta gates. |
| `KONTROL_BETA_SOAK_LOG` | `<stateDir>/beta-soak.log` | Background soak session log path. |
| `KONTROL_BETA_APPROVAL_CADENCE` | `60` | Number of soak iterations between approval-resume exercises. |
| `KONTROL_BETA_SSE_PROBE_CADENCE` | Once per hour, based on soak interval | Number of soak iterations between dual-session GET/POST SSE probes. Each probe verifies repeated heartbeat bytes and a terminal JSON-RPC response. |
| `KONTROL_POLICY_MODE` | `allow` | Default trust posture: `allow` (read-only frictionless), `deny`, or `ask` (gate everything not explicitly allowed) |
| `KONTROL_POLICY_TOOL_<TOOL>` | secure baseline (`ask` for bash/write/edit/apply_patch; read tools allow) | Per-tool override. With no explicit policy configured, Kontrol applies a secure baseline that gates shell and mutating tools behind approval while keeping read-only inspection frictionless. Any explicit per-tool rule or global mode replaces the baseline. |

### Policy

Shell execution (`bash`, `exec_command`, `kontrol-shell`) is one policy tool: a
rule on `bash` gates all three. Mutating `write_stdin` input is gated as shell;
poll-only stdin stays read-only.

With no explicit policy configured, Kontrol applies a **secure baseline**:
`read`, `grep`, `glob`, and `ls` are allowed frictionlessly, while `bash`,
`write`, `edit`, and `apply_patch` require approval (`ask`). This is the
stable-beta default because the authenticated caller is an LLM consuming
potentially adversarial project content — prompt injection is exactly the
scenario where the default mutation boundary matters. An operator may promote
tools explicitly (e.g. `KONTROL_POLICY_TOOL_BASH=allow`) or set a global
`KONTROL_POLICY_MODE`, which replaces the baseline entirely.

`KONTROL_POLICY_PATH_RULES` applies to structured filesystem tools after
workspace path resolution. It does not parse shell commands or sandbox their
filesystem access. When path rules are configured, set
`KONTROL_POLICY_TOOL_BASH=ask` or `deny` (or provide an external OS sandbox) if
shell must not bypass the path policy; `kontrol doctor` reports this posture.

Session and workspace approvals are durable. Work-session grants are revoked
when the session reaches a terminal state; workspace grants survive a Kontrol
restart until a reviewer explicitly revokes them with the policy-grant tool.
The approval center does not offer a session grant when no work-session ID is
available.

### Review checkpoints and mutation admission

All mutation-capable tools — `bash`, `write`, `edit`, `apply_patch`,
`exec_command`, and mutating `write_stdin` — cross a shared mutation barrier
that first establishes the review checkpoint baseline for the workspace. If the
checkpoint backend cannot be initialized, mutation fails closed with a
`checkpoint_unavailable` error rather than degrading silently. `open_workspace`
reports the authoritative backend (`git` / `filesystem` / `unavailable`) and
`changeTracking` from the checkpoint manager, not an optimistic guess.

| `KONTROL_ALLOW_UNTRACKED_MUTATION` | `0` | Set `1` to allow workspace mutation to proceed even when the review checkpoint backend is unavailable. This is an explicit operator opt-in to untracked mutation — never enable it where review integrity matters. |

## Logging

| Variable | Default |
| --- | --- |
| `KONTROL_LOG_LEVEL` | `info` |
| `KONTROL_LOG_FORMAT` | `json` |
| `KONTROL_LOG_REQUESTS` | `1` |
| `KONTROL_LOG_ASSETS` | `0` |
| `KONTROL_LOG_TOOL_CALLS` | `1` |
| `KONTROL_LOG_SHELL_COMMANDS` | `0` |
| `KONTROL_TRUST_PROXY` | unset | Trusted-proxy specification. Unset: forwarded headers (`CF-Connecting-IP`, `X-Forwarded-For`) are ignored and the socket address is used — a direct caller cannot spoof its IP. Set to a hop count (e.g. `1`) to trust exactly N proxy hops, or `loopback` to trust only loopback proxies. `true` (trust-all) is deprecated and logs a warning because it lets any reachable caller forge these headers. |

Set `KONTROL_LOG_FORMAT=pretty` for local debugging.

Set `KONTROL_LOG_SHELL_COMMANDS=1` only when you intentionally want command
previews in logs.

## Env-Only Example

```bash
KONTROL_OAUTH_OWNER_TOKEN="$(openssl rand -base64 32)" \
KONTROL_ALLOWED_ROOTS="$HOME/personal,$HOME/work" \
KONTROL_PUBLIC_BASE_URL="https://kontrol.example.com" \
KONTROL_WORKTREE_ROOT="$HOME/.kontrol/worktrees" \
KONTROL_TOOL_MODE="minimal" \
KONTROL_WIDGETS="full" \
kontrol serve
```

The environment assignments must be part of the same command invocation, or
exported first.

### Native review and browser delivery

Ordinary inspection, diagnosis and editing are direct workspace work; they do not
start an ACP worker or supervised mission. When bounded delegation is requested,
discover an eligible worker, preserve any explicit pin and recover an uncertain
dispatch before attempting another. Browser supervision is a separate, explicitly
configured delivery capability. The authenticated reviewer and that reviewer's
authority do not depend on which transport delivered the request.

Use `reviewer_approval_required` for reviewed work; `webui_approval_required`
remains a compatibility alias. A bound tool-capable worker uses the existing
session to submit work and wait for review. A proxy worker returns its turn for
server-side capture. Explicit `agent_completion` remains available for eligible
direct or scheduled work and does not override a review barrier, a durable reply
wait or a human-required approval.

Durable direct-audit tools are registered through the ACP bridge. With ACP disabled,
or on a role/profile that omits these tools, ordinary inspection stays available
but does not establish a durable audit. Where advertised, begin with
`begin_direct_audit`, gather observed evidence and update coverage, then submit
explicit findings with `complete_direct_audit`. On reconnect, read
`get_direct_audit_contract` and use `reattach_direct_audit` when authorized.
Submission is readiness for review, not approval.
