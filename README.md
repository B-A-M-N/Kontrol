<p align="center">
  <picture>
    <img src="https://raw.githubusercontent.com/B-A-M-N/Kontrol/main/docs/assets/kontrol-logo-light.png" alt="Kontrol logo" width="140">
  </picture>
</p>

<h1 align="center">Kontrol</h1>

<p align="center">A local control plane for WebUI and CLI coding agents: MCP workspace access, ACP worker dispatch, human review gates, and policy authority.</p>

[![Kontrol control plane overview](https://raw.githubusercontent.com/B-A-M-N/Kontrol/main/docs/assets/kontrol-control-plane.png)](https://raw.githubusercontent.com/B-A-M-N/Kontrol/main/docs/assets/kontrol-control-plane.png)

**Your machine. Your agents. Your approval gate.**

Kontrol is a self-hosted control plane for extending WebUI and CLI coding agents in a specific, review-gated way. It exposes your local project files over MCP, dispatches bounded work to registered ACP agents, routes results back through human review, and enforces policy around the tools and paths agents can touch.

You run it on your machine, expose it through a tunnel you control, and decide which agents get to operate, what they can do, and when their work is allowed to land.

## What Makes It Different

Most MCP file-server bridges stop at "read/write/edit." Kontrol adds three layers on top:

**Ralphie Muntz Loop** — Agents submit work for human review. The WebUI reviewer (or another authorized MCP reviewer) shows the backend-neutral checkpoint diff. Human approves, requests changes, or rejects. The agent continues from durable feedback state — even if the agent process died and restarted.

**Continuation Outbox** — Every review decision generates a structured continuation packet with verdict, required actions, and resumption instructions. The packet crosses from the review surface to the next agent turn, so work continues without losing context.

**Policy Mode** — Per-tool and per-path approval rules. A dangerous command can require a one-time approval, or you can approve it for an entire workspace session. Read-only inspection stays fast; destructive ops pause for human judgment.

Underneath it all is **transactional workflow state with an append-only event log**: submissions, feedback, approvals, continuations, runs, and policy decisions are persisted in SQLite, and the event stream wakes WebUI watchers and blocked agents. High-volume agent output/thought telemetry is buffered for transport efficiency and may be compacted after retention; lifecycle and review events remain the durable workflow record.

## Installation

Kontrol requires Node 22.19+, 24.x, or 26.x.

For an installed product, use the public package:

```bash
npm install -g @b-a-m-n/kontrol@1.0.4
kontrol init
kontrol serve
```

For source development, clone the repo and link the CLI locally:

```bash
git clone git@github.com:B-A-M-N/Kontrol.git
cd Kontrol
npm install --include=dev
npm run build
npm link
kontrol init
kontrol serve
```

To start the complete local development stack (MCP server, configured ACP adapters,
and Secure MCP tunnel) from this checkout, use:

```bash
kontrol up
```

`kontrol up` uses the checkout's `.env` and performs the same preflight and
readiness checks as `start-all.sh`.

The checkout's `./restart-kontrol.sh` restarts the committed immutable release
without rebuilding source. Use `./restart-kontrol.sh --rebuild` to typecheck,
build, verify, and activate a new candidate; the current generation keeps
serving during preparation and is restored if readiness fails. Run
`npm run gate:beta` for full release qualification.

For the complete stable-beta release gate, run:

```bash
npm run gate:beta
```

The canonical gate requires an attested CI receipt showing the exact deployed
generation has been continuously up and ready for 12 hours. For a staged
release review, run the code gate, deploy that candidate, run the continuity
workload, then join the receipts after CI awards uptime:

```bash
npm run gate:beta:code
npm run soak:beta -- --hours 1 --build-id CANDIDATE_BUILD_ID --diagnostics-secret "$KONTROL_DIAGNOSTICS_SECRET" --tunnel-url http://127.0.0.1:8080
npm run gate:beta:final
```

`gate:beta:code` writes `beta-code-qualification.json`; the final gate writes
`beta-qualification.json` only when the code receipt, candidate identity,
clean checkout, continuity workload, CI uptime receipt, and soak snapshots all
match. Download the signed `deployment-uptime-qualification.json` artifact from
the successful **Deployment uptime qualification** workflow before running
the final gate. `gate:beta` runs the full code gate and checks both deployment
uptime and continuity evidence. `--allow-dirty` is only for collecting local
feedback; a dirty checkout can never qualify.

Run the explicit continuity workload with a duration appropriate to the
release. Its duration is independent of the CI uptime window:

```bash
npm run soak:beta -- --hours 1 --url http://127.0.0.1:7676 --build-id CANDIDATE_BUILD_ID --diagnostics-secret "$KONTROL_DIAGNOSTICS_SECRET" --tunnel-url http://127.0.0.1:8080
```

Add `--workspace-path` and, when needed, `--read-path` to include an allowed
workspace read in each fresh MCP transport. The runner records latency,
reconnect, transient, stale-route, diagnostic, supervisor, tunnel, integrity,
and leak metrics in `beta-soak.json`. It exits nonzero if the soak is
interrupted, observes a failed iteration, or its final assertions fail.

For a one-command local qualification launch, use:

```bash
./start-all.sh --qualify
```

This runs `gate:beta:code` first, then activates that exact immutable
candidate and starts the configured continuity workload in the separate
`kontrol-beta-soak` tmux session after the stack is ready. The soak runs in the background, so
the MCP server remains available while you use it. Check `beta-soak.json`,
read the log from `KONTROL_BETA_SOAK_LOG` (default: the Kontrol state
directory's `beta-soak.log`), or attach with
`tmux attach -t kontrol-beta-soak`. `./stop-all.sh` stops the monitor with the
rest of the stack and leaves an `interrupted` report.

The launcher requires `KONTROL_DIAGNOSTICS_SECRET` and a reviewer secret in
the environment file. It supports two qualification profiles. For a hosted
endpoint, set `KONTROL_AUTH_MODE=oauth` and a non-loopback HTTPS
`KONTROL_PUBLIC_BASE_URL`; the monitor probes that HTTPS origin. For OpenAI
Secure MCP Tunnel, set `KONTROL_AUTH_MODE=tunnel`; the monitor probes the
loopback MCP origin while `tunnel-client` carries the external connection over
HTTPS and reports tunnel readiness. These profiles use different auth trust
boundaries, so one running generation qualifies one profile at a time. The
launcher rejects local-only HTTP or a URL/profile mismatch before running the
code gate or changing the active generation. Each profile still needs fresh
external host-catalog evidence for its exact endpoint and candidate. The
scheduled CI workflow separately observes deployment uptime; the local soak
monitor does not award the 12-hour status.

`KONTROL_BETA_SOAK_TRANSPORT` can explicitly select `public_https` or
`secure_mcp_tunnel`; it must match `KONTROL_AUTH_MODE`. `KONTROL_BETA_SOAK_URL`
overrides the matching profile's target. The duration, workspace, report, and
log can be set with `KONTROL_BETA_SOAK_HOURS`,
`KONTROL_BETA_WORKSPACE_PATH`, `KONTROL_BETA_SOAK_REPORT`, and
`KONTROL_BETA_SOAK_LOG`; `KONTROL_BETA_SSE_PROBE_CADENCE` changes how often
the streaming probe runs. The deployment uptime minimum remains 12 hours.

Use the same launcher for each profile, with its matching settings in `.env`.
For a hosted endpoint:

```dotenv
KONTROL_AUTH_MODE=oauth
KONTROL_PUBLIC_BASE_URL=https://kontrol.example.com
KONTROL_BETA_SOAK_TRANSPORT=public_https
```

For OpenAI Secure MCP Tunnel:

```dotenv
KONTROL_AUTH_MODE=tunnel
KONTROL_BETA_SOAK_TRANSPORT=secure_mcp_tunnel
```

Run `./start-all.sh --qualify` after selecting either profile. Each run creates
evidence for that exact endpoint and build; switching profiles starts a new
qualification run.

Routine development startup defaults to the fast preflight (syntax/typecheck
plus a fresh atomic build) so reconnecting does not rerun the entire test
suite. Set `KONTROL_STARTUP_PROFILE=normal` for the full test gate, or
`KONTROL_STARTUP_PROFILE=release` for the full gate plus the dirty-checkout
guard. `KONTROL_SKIP_PREFLIGHT_TESTS=true` remains a legacy alias for the fast
profile; all readiness checks still run.

During setup, Kontrol asks for:

- the local project folders agents are allowed to open
- the local port, usually `7676`
- your public HTTPS base URL from Cloudflare Tunnel, ngrok, Pinggy, Tailscale Funnel, or another reverse proxy

Use the public origin without `/mcp`:

```text
https://your-tunnel-host.example.com
```

When the client connects, Kontrol opens an Owner password approval page. Enter the password printed by `kontrol init`. It's also stored in:

```text
~/.kontrol/auth.json
```

Keep that password private.

## Connect Any MCP Client

The default local endpoint:

```text
http://127.0.0.1:7676/mcp
```

`GET /healthz` reports only process liveness. It intentionally does not expose
process, build, or workflow details.
`GET /core-readyz` checks KONTROL's own database, MCP handler,
workspace/review/ACP initialization, and internal runtime build consistency
while adapters are still starting; its public payload contains only boolean
check status. `GET /readyz` is strict operational readiness: it also
requires live configured worker agents. The launcher additionally performs an
actual MCP initialize, agent discovery, workspace open, file read, and bash
round trip before declaring the stack ready.

Most users connect through a public HTTPS tunnel:

```text
https://your-tunnel-host.example.com/mcp
```

Kontrol speaks standard MCP over Streamable HTTP. Any compatible client works: ChatGPT, Claude, Codex, Cursor, Windsurf, custom tooling.

## OpenAI Secure MCP Tunnel

To connect Kontrol to ChatGPT without exposing an inbound port, run it locally and
route ChatGPT through an [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). In that setup use `KONTROL_AUTH_MODE=tunnel`: Kontrol binds a loopback address and **disables its own auth gate** on `/mcp`, so ChatGPT connects with **No Authentication**. Access control is delegated to the tunnel and to the OpenAI workspace that owns it. OAuth (the default for public deployments) is intentionally off here, because its authorization server is not reachable through the tunnel.

```bash
KONTROL_AUTH_MODE=tunnel
HOST=127.0.0.1
PORT=7676
kontrol serve
```

Register the server in the tunnel client with **No Authentication**, pointing at the loopback origin. The managed checkout launcher (`./start-all.sh`) keeps a persistent supervisor running after startup and repairs failed tunnel/adapter components using thresholded restarts:

```bash
tunnel-client run \
  --mcp.server-url "http://127.0.0.1:7676/mcp"
```

Tunnel recovery is deliberately scoped: a live tunnel daemon that reports a
temporary control-plane throttle, authentication failure, or upstream outage
is shown as degraded and is not churned. A local stale-registration response
gets a bounded restart of the same configured tunnel profile/ID. If the
external connector has already lost its route, reconnect it with a fresh MCP
`initialize`; the old `mcp-session-id` is disposable and is never treated as
the recovery authority.

For stable long-running process priority on Linux, install the per-user
systemd core unit from the compiled CLI. The unit launches an immutable,
validated release, sets `Nice=0`, applies a bounded restart budget, and reads
one explicit environment file. With no `serviceComponents` configured it
starts only the MCP core; adapters and the tunnel can be brought into the same
production lifecycle via `serviceComponents` in `~/.kontrol/config.json` (see
docs/configuration.md), or left on the checkout orchestration path for the
full development stack:

```bash
kontrol service install
kontrol service start
```

`kontrol service restart` restarts the immutable release already installed in
the unit. Use `kontrol service upgrade` to select the current build candidate,
reload the unit, verify core readiness, and restore the previous unit and
validated database backup if the candidate fails to start.

Use `kontrol service status` or `logs` for service-level diagnostics. Direct
`./start-all.sh` remains available for foreground/development use.

### Supported lifecycle paths (P1 #27)

KONTROL defines exactly one authoritative path per context:

| Context | Path | Notes |
|---|---|---|
| Production / install on Linux | `kontrol service ...` (`kontrol-core.service` + optional `kontrol.target` with adapter/tunnel units) | Owns restart/priority policy for the MCP core and configured components |
| Development / integration | `./start-all.sh` (tmux sessions + component supervisor) | Fast validated preflight by default; atomic build generation with rollback |
| Test / release | `npm run typecheck && npm run test && npm run build` | The release gate CI and `kontrol service install` rely on |

The systemd core unit is the supported production lifecycle for the MCP core
on Linux. Its default environment file is
`~/.config/kontrol/environment` (override with `KONTROL_USER_ENV_FILE`). The
full adapter/tunnel stack remains the checkout launcher path. macOS and
Windows support development and integration runs, but Kontrol does not ship a
production launchd or Windows Service manager. `kontrol serve` remains the
underlying process it launches — it is not itself a production lifecycle
manager. Startup
preflight depth is controlled by `KONTROL_STARTUP_PROFILE` (see
docs/configuration.md): `release` runs the complete gate including the
dirty-checkout guard; `dev-fast` skips the test suite for iteration.

The launcher uses `KONTROL_TUNNEL_PROFILE` (default
`sample_mcp_with_dcr`). If that profile points at a retired or stale tunnel,
set `KONTROL_TUNNEL_ID=tunnel_...` in `.env` after creating or selecting the
current registration in OpenAI Tunnels, then restart the stack and reconnect
the ChatGPT connector to that same tunnel ID.

The review WebUI is served as a self-contained MCP App resource (its CSS and JS are
inlined into a single `workspace-app.html`), so the ChatGPT iframe needs no localhost
fetches. See [Configuration Reference](docs/configuration.md#mcp-authentication-modes)
for the full security rules.

Each MCP `mcp-session-id` is an isolated transport context. Kontrol does not pool
sessions merely because clients share a logical name, so multiple conversations
can use the server concurrently. Workspace and review continuity is carried by
explicit durable IDs rather than by assuming that separate transports belong to
one conversation.

### Release Qualification & Production Acceptance

Release progression is governed by candidate-bound, HMAC-signed evidence stored
under `<stateDir>/qualification/` rather than caller-supplied flags. Deployment
eligibility is evaluated separately from live operational qualification:

```bash
# 1. Verify a clean immutable candidate against the full regression suite
kontrol qualify verify-candidate --artifact <candidate-path> --json

# 2. Run candidate-local Hermes provider preflight (isolated profile + filtered env)
kontrol qualify provider-preflight --artifact <candidate-path> --json

# 3. Inspect candidate release state (BUILT → VERIFIED → DEPLOYMENT_ELIGIBLE → ...)
kontrol qualify release-status --artifact <candidate-path> --json

# 4. Inspect live server-projected operational qualification after controlled deployment
kontrol qualify status --json

# 5. Record authenticated human operator acceptance once operationally qualified
kontrol qualify accept --confirmation-id <id> --json
```

- **Evidence authenticity**: test reports, Hermes preflight receipts, deployment
  admissions, and production acceptances are sealed with a service-owned `0600`
  HMAC key and bound to the candidate's `buildId` and `contentSha256`.
- **Qualification windows**: an active qualification window binds to the
  deployment transaction ID, candidate digest, and required qualification kinds.
  While active (or if expired or invalid), Kontrol fails closed on unrelated
  ordinary and autonomous dispatch while permitting inspection, cancellation,
  cleanup, recovery, and required qualification workflows.
- **Production acceptance**: `kontrol qualify accept` (and the
  `accept_production_release` MCP tool) requires an authenticated human operator,
  rejects automated WebUI reviewers, and revalidates artifact integrity, schema
  contract, candidate test/preflight evidence, live operational receipts, and
  window state before transitioning the window. Acceptance does not survive a
  runtime configuration or generation change.

## Peer Integration

An opt-in peer integration lets an independently authenticated remote peer — the
primary use case being Meta's hosted consumer Muse agent at `muse.ai`, reached
over a Tailscale tailnet or another approved path — call a scoped subset of
Kontrol's MCP tools under sharing rules the owner grants. Peers are **not**
reviewers or workers, and the default peer profile is read-only inspection. The
feature is off by default and adds a second HTTP listener only when explicitly
enabled; with it off, the main MCP listener is unchanged. See
[Peer Integration](docs/peer-integration.md) for configuration, the credential
registry format, security properties, and rollback.

The peer integration has three distinct capability levels:

- **C1 — peer-initiated MCP access: implemented.** A Muse-owned client can call
  owner-granted Kontrol tools. Patch proposals are confined to managed
  worktrees and remain subject to Kontrol's review workflow.
- **C2 — durable Muse Secure VM jobs: implemented with bounded scope.** The
  owner can enqueue durable jobs for peer software to claim and report. Results
  are validated, staged into the exact managed worktree, captured in a
  baseline-relative snapshot, and submitted to the existing human-review flow.
  Verification is reported only when a job has a mission verification
  contract; peer results do not grant approval authority.
- **C3 — activating the hosted Muse agent: planned, not supported yet.** This
  means Kontrol initiating a turn in a user's consumer Muse conversation. It
  requires a separately authorized Muse skill, schedule, or connector and
  independent evidence that it activated the hosted agent. Secure VM execution
  alone does not establish C3.

## What Agents Can Do

Once connected, an agent can open an approved project folder as a workspace and:

- read, write, and edit files
- search code and inspect directories
- run shell commands for tests, builds, git, and package scripts
- use isolated Git worktrees for parallel sessions
- follow project instructions from `AGENTS.md` and `CLAUDE.md`
- discover local agent skills from your skill folders
- show tool cards and optional change summaries in ChatGPT Apps-compatible hosts
- submit work for human review and continue from feedback

## Ralphie Muntz Loop

The review loop is event-driven and provider-agnostic:

```
Agent submits work → Kontrol captures diff, emits ReviewRequested
     ↓
Human reviewer inspects checkpoint in WebUI / authorized MCP reviewer
     ↓
Human approves, requests changes, or rejects
     ↓
Kontrol persists feedback event + generates continuation packet
     ↓
If agent is live: it unblocks and continues
If agent stopped: it reads feedback when it resumes
```

This loop lives in Kontrol's event log, not in any specific host. You can review submissions from the same interface you use to chat, from a terminal, or from a future tool.

An agent running in a Kontrol-managed PTY can submit and wait with `kontrol review submit`. For safe retries after an uncertain CLI result, pass `--client-mutation-id <stable-id>` and reuse that same ID for the same logical submission; the successful receipt includes the ID.

### Optional Native CDP Delivery

The MCP App and authorized MCP reviewer tools remain the primary review
surfaces. Native Chrome DevTools Protocol (CDP) is an optional transport for
delivering a review packet and observing whether a response is generating; it
does not read review verdicts or approve work. Feedback and approval still go
through Kontrol's authenticated review workflow.

When native CDP is enabled, sign in manually in the dedicated profile using
official Google Chrome with remote debugging disabled. Close every Chrome
window for that profile before Kontrol relaunches it with a loopback-only CDP
endpoint and verifies the ChatGPT session. Kontrol then requires an explicit,
exact conversation binding before dispatch. It never accepts passwords, codes,
recovery details, or cookies through MCP, automates identity-provider sign-in,
or treats browser output as review authority. See
[`src/review-browser/AGENTS.md`](src/review-browser/AGENTS.md) for the transport
contract.

## Skill Names

![Kontrol Ralphie and Nelson skill loop](https://raw.githubusercontent.com/B-A-M-N/Kontrol/main/docs/assets/kontrol-skill-loop.png)

The project ships a few deliberately memorable Agent Skills. The names are not the product surface; they are protocol handles for the loop:

- `ralphie-muntz-loop` is the worker-side contract. The CLI agent does bounded work, submits a diff, waits for feedback, and resumes only from durable review state.
- `nelson-wiggum-loop` is the reviewer-side contract. The WebUI or MCP reviewer starts work, inspects the submission, and is the only side allowed to say the work is done.
- `kontrol-supervised-mission` is the mission-control contract. It adds objective, criteria, findings, evidence, work orders, and approval blockers on top of the transport loop.

The joke names make the rendezvous easy to remember. The authority model is serious: workers do not approve themselves, review is bound to the exact submission and workspace snapshot, and completion is gated by the reviewer or mission predicate.

## Policy Mode

Control which operations require human approval:

```bash
# Require approval for bash, allow file edits freely
KONTROL_POLICY_TOOL_BASH=ask KONTROL_POLICY_TOOL_WRITE=allow

# Deny access to sensitive paths (structured JSON — the per-rule env format
# `KONTROL_POLICY_PATH_<glob>` is no longer supported; it is not valid
# shell assignment syntax)
KONTROL_POLICY_PATH_RULES='[{"pattern":"/etc/ssh/**","mode":"deny"}]'

# Default trust posture: ALLOW (read-only operations are frictionless; shell
# and mutating tools are controlled by their own tool rules). Set to `ask`
# for a stricter posture where anything not explicitly allowed requires a
# human decision.
KONTROL_POLICY_MODE=allow
```

Modes:

| Mode   | Behavior                                              |
|--------|-------------------------------------------------------|
| allow  | Tool or path is always permitted                      |
| deny   | Tool or path is always blocked                        |
| ask    | Returns a retryable approval card for direct MCP calls; work-session calls may wait |

When a direct MCP call requires approval, Kontrol returns a durable, retryable approval card immediately so a tunnel or host reconnect cannot strand the HTTP request. The WebUI decision is then used by a retry of the same operation. Controlled ACP/work-session calls may retain blocking semantics. "Approve for work session" caches the decision for the rest of the work session so repeat operations don't re-prompt; "Approve for workspace" caches until the workspace closes; "Approve once" does not cache.

Retries carry an explicit opaque resume identity: the card's `approvalId` echoed back as the optional `approvalResumeId` argument on the identical tool call. A reconnect that lost its conversation correlation still consumes the human's original decision instead of prompting again — "Approve once" stays one-shot, and a resume token only bridges when the retried operation's content matches the durable row exactly, so a known id can never authorize a different operation.

## Mental Model

Kontrol is a **durable review mailbox and policy authority**, not just a file server.

You decide which roots are allowed. You decide which tools require approval. The agent does its work, submits for review, and continues from structured feedback. Durable workflow state and the append-only event log are the authority every surface reads from: CLI, WebUI, MCP tools, and ACP adapters.

For a normal session:

1. Start your tunnel.
2. Run `kontrol serve`.
3. Connect your MCP agent to the public `/mcp` URL.
4. Approve the connection with the Owner password.
5. Ask the agent to open a project inside one of your allowed roots.
6. Review submissions as they come in.

## Documentation

- [Setup Guide](https://github.com/B-A-M-N/Kontrol/blob/main/docs/setup.md)
- [Coding Workflow](https://github.com/B-A-M-N/Kontrol/blob/main/docs/chatgpt-coding-workflow.md)
- [Configuration Reference](https://github.com/B-A-M-N/Kontrol/blob/main/docs/configuration.md)
- [Security Model](https://github.com/B-A-M-N/Kontrol/blob/main/docs/security.md)
- [Release Contract](https://github.com/B-A-M-N/Kontrol/blob/main/docs/release.md)
- [Troubleshooting](https://github.com/B-A-M-N/Kontrol/blob/main/docs/gotchas.md)

## Platform Support

| Platform                                          | Status            | Notes                                          |
| ------------------------------------------------- | ----------------- | ---------------------------------------------- |
| Linux                                             | Supported / production | Requires Node, npm, Git, and Bash.        |
| macOS                                             | Supported / development | Requires Node, npm, Git, and Bash; no bundled launchd service. |
| Windows with Git Bash, WSL, MSYS2, or Cygwin Bash | Supported / development | Git Bash is the simplest native Windows setup; no bundled Windows Service. |
| Windows PowerShell or `cmd.exe` only              | Not supported yet | Install Git Bash or use WSL.                   |

```bash
kontrol doctor
```

## Attribution

Kontrol grew out of an idea I had been kicking around for a while, then side-binned because the local MCP/workspace layer was the hard part to get right. When I saw that [Waishnav had built DevSpace](https://github.com/Waishnav/devspace), I used that MCP implementation as the base and extended it in the direction I had been trying to reach.

The original DevSpace project is distributed under the MIT License. Kontrol keeps that attribution while adding ACP worker dispatch, durable review loops, supervised missions, policy approvals, and adapter integrations. I can see how this style of local, review-gated agent control plane might be useful beyond my own setup, so the fork now has its own name and product direction.

## Local Development

```bash
npm install --include=dev
npm run dev
npm run typecheck
npm test
npm run build
npm run start
```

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
