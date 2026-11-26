# Kontrol WebUI-Guarded Supervision & WebUI Project Runbook

Kontrol supports **WebUI-guarded semantic supervision** (`decisionMode: "webui_guarded"`), where the cloud model in your authenticated ChatGPT WebUI participates in Kontrol's durable workflow via scoped MCP tools while **Kontrol owns the workflow, verification, evidence, findings, and completion authority**.

There is no paid direct cloud model API fallback.

## 1. Staged Setup & Activation Workflow

Never mutate a live Kontrol SQLite database offline. Follow the staged lifecycle:

1. **Stage config & private credentials (keeps `deterministic` default):**
   ```bash
   kontrol webui setup --profile default-reviewer --tunnel-profile kontrol_supervisor_mcp
   ```
   - Generates a distinct ≥32-char `webuiReviewerSecret` in mode-`0600` `~/.kontrol/auth.json` (verified `0600`/`0400` on every read).
   - Writes `webuiBrowserProfileId` and a dedicated least-privilege `webui-tunnel` service component (`authority: "webui"`, systemd `UnsetEnvironment=` for human/ACP/OAuth secrets) to `~/.kontrol/config.json`.
   - Leaves `supervisorDecisionMode` at `deterministic` until qualification succeeds.
2. **Promote / restart the immutable Kontrol candidate:**
   ```bash
   kontrol service install && kontrol service restart
   ```
   This installs `kontrol-webui-tunnel.service` alongside `kontrol-core.service` so the narrow **Kontrol Supervisor** connector injects **only** `X-Kontrol-WebUI-Reviewer-Token`.
3. **Create & manually authenticate the browser profile through the running control plane:**
   - Create/verify `default-reviewer` via the running MCP control plane.
   - Run `begin_reviewer_browser_auth` (launches official Chrome without remote debugging), sign in to ChatGPT manually, close Chrome, then run `complete_reviewer_browser_auth` (relaunches under loopback CDP and atomically increments `auth_revision`).
4. **Register the dedicated narrow ChatGPT app ("Kontrol Supervisor"):**
   - Point **Kontrol Supervisor** at `kontrol-webui-tunnel.service` (`X-Kontrol-WebUI-Reviewer-Token`).
   - Automated WebUI sessions receive only the **14-tool narrow automation catalog** (`read`, `grep`, `glob`, `ls`, `git_status`, `git_log`, `git_diff`, `git_show`, `get_review_submission`, `get_supervisor_decision_input`, `resolve_agent_message`, `provide_review_feedback`, `submit_supervisor_decision`, `acknowledge_human_approval_notice`), well under ChatGPT's ~55-tool host cap.
5. **Enable `webui_guarded` default once qualified:**
   ```bash
   kontrol webui enable && kontrol service restart
   ```

## 2. Cloud-Egress Projection Boundary

Every payload sent to automated WebUI reviewers (`read`, `grep`, `glob`, `ls`, `git_status`, `git_diff`, `git_show`, `get_review_submission`, `get_supervisor_decision_input`, and queued wake packets) passes through `webui-cloud-projection.ts`:
- Structurally omits protected credential/environment paths (`.env*`, private keys, `.git-credentials`, `.aws/credentials`, `.docker/config.json`, `kubeconfig`, `.p8`, `.jks`, etc.; allows `.env.example`/`.env.sample`), including quoted/C-escaped Git headers and two-column porcelain status lines.
- Redacts remaining textual fields (including PEM blocks as defense in depth) and never echoes protected filenames in omission markers.
- Sets `inspectionComplete: false` + `inspectionLimitations: ["protected_paths_omitted"]` when protected files are excluded; automated WebUI approval is refused while local human reviewers retain full inspection and approval authority.

## 3. Local Project ↔ WebUI Project Binding & Live Turn Verification

- **Private-only automatic supervision**: Automatic `webui_guarded` supervision requires positively verified `memoryMode === "project_only"` AND `sharingStatus === "private"`. Shared or unknown sharing status fails closed.
- **Exact-turn policy receipt**: Before a Project-bound turn crosses `browser_ready -> dispatching`, Kontrol stamps `project_policy_receipt_sha256` on `review_browser_turns` and re-verifies the exact Project root immediately before text insertion and before Send click (preventing fresh-turn TOCTOU).
- **Route purpose separation**: Supervised missions attach `purpose: "supervisor_transport"` routes so mission `maxCorrectionRounds` (up to 50) is never capped by `review_loop` `maxReviewRounds`.
- **Pinned-conversation mode**: Pass `webuiConversationMode: "pinned_conversation"` AND `pinnedTargetId` to `begin_supervised_work`. Missing `pinnedTargetId` fails closed (`pinned_conversation_target_required`) before worker dispatch.

## 4. Recovery & Watchdog Cleanup

- **Provisioning crash recovery**: `beginProvisioning` uses a bounded lease (`provisioning_lease_expires_at`). Expired provisioning attempts transition to `uncertain` on restart or next attempt — never blindly creating duplicate Projects. Recover via `reconcile_webui_project_binding`.
- **Watchdog abandonment**: `supervisor.evaluation.watchdog` atomically retires the active/uncertain browser turn (`abandonSupervisorDecision`), records a `watchdog_abandoned` resolution receipt, marks the thread message failed, and closes any fresh tab best-effort.
- **Managed context drift**: `refresh_webui_project_binding` reads back live Project instructions; if the `<KONTROL_MANAGED_CONTEXT>` block drifted, the binding is marked stale (`webui_project_context_stale`) until the operator runs `sync_webui_project_context`.
