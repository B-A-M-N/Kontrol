#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
DESKTOP_PWD="$(cd -- "$SCRIPT_DIR/.." && pwd)"
cd -- "$DESKTOP_PWD"

ENV_FILE="${KONTROL_ENV_FILE:-$DESKTOP_PWD/.env}"
[[ -f "$ENV_FILE" ]] || {
  echo "ERROR: expected environment file at $ENV_FILE" >&2
  exit 1
}

set -a
source "$ENV_FILE"
set +a
export KONTROL_ENV_FILE="$ENV_FILE"

# Parse optional --authority <human|webui> flag before the action argument.
# - human (default): normal Kontrol connector injecting X-Kontrol-Tunnel-Reviewer
# - webui: narrow Kontrol Supervisor connector injecting X-Kontrol-WebUI-Reviewer-Token
TUNNEL_AUTHORITY="${KONTROL_TUNNEL_AUTHORITY:-human}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --authority)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --authority requires 'human' or 'webui'." >&2
        exit 2
      fi
      TUNNEL_AUTHORITY="$2"
      shift 2
      ;;
    --authority=*)
      TUNNEL_AUTHORITY="${1#--authority=}"
      shift
      ;;
    *)
      break
      ;;
  esac
done

if [[ "$TUNNEL_AUTHORITY" != "human" && "$TUNNEL_AUTHORITY" != "webui" ]]; then
  echo "ERROR: unsupported --authority '$TUNNEL_AUTHORITY' (expected 'human' or 'webui')." >&2
  exit 2
fi

if [[ -n "${KONTROL_TUNNEL_FORWARD_HEADERS:-}" ]]; then
  echo "ERROR: KONTROL_TUNNEL_FORWARD_HEADERS is unsupported; tunnel mode must not add a second MCP auth gate." >&2
  exit 1
fi

if [[ "$TUNNEL_AUTHORITY" == "webui" ]]; then
  TUNNEL_ARGS=(--profile "${KONTROL_WEBUI_TUNNEL_PROFILE:-${KONTROL_TUNNEL_PROFILE:-sample_mcp_with_dcr}}")
  TUNNEL_ARGS+=("--harpoon.hosts-include-loopback=${KONTROL_HARPOON_INCLUDE_LOOPBACK:-false}")
  if [[ -n "${KONTROL_WEBUI_TUNNEL_ID:-}" ]]; then
    TUNNEL_ARGS+=(--control-plane.tunnel-id "$KONTROL_WEBUI_TUNNEL_ID")
  fi
else
  TUNNEL_ARGS=(--profile "${KONTROL_TUNNEL_PROFILE:-sample_mcp_with_dcr}")
  TUNNEL_ARGS+=("--harpoon.hosts-include-loopback=${KONTROL_HARPOON_INCLUDE_LOOPBACK:-false}")
  if [[ -n "${KONTROL_TUNNEL_ID:-}" ]]; then
    TUNNEL_ARGS+=(--control-plane.tunnel-id "$KONTROL_TUNNEL_ID")
  fi
fi

# Generation pinning: the tunnel MUST use the exact immutable candidate the
# launcher started.
POLICY_CLI=""
if [[ -n "${KONTROL_RUNTIME_CLI_PATH:-}" ]]; then
  POLICY_CLI="$KONTROL_RUNTIME_CLI_PATH"
elif [[ -n "${KONTROL_ARTIFACT_PATH:-}" && -f "${KONTROL_ARTIFACT_PATH}/cli.js" ]]; then
  POLICY_CLI="${KONTROL_ARTIFACT_PATH}/cli.js"
fi
if [[ -z "$POLICY_CLI" && -n "${KONTROL_EXPECTED_BUILD_ID:-}" ]]; then
  echo "ERROR: Kontrol CLI is unavailable for expected build $KONTROL_EXPECTED_BUILD_ID; set KONTROL_RUNTIME_CLI_PATH or KONTROL_ARTIFACT_PATH to the selected immutable candidate." >&2
  exit 1
fi
if [[ -z "$POLICY_CLI" ]]; then
  if [[ -f "${DESKTOP_PWD}/dist/cli.js" && -f "${DESKTOP_PWD}/dist/build-meta.json" ]]; then
    dist_build_id="$(node -e 'try{process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).buildId||"")}catch{}' "${DESKTOP_PWD}/dist/build-meta.json" 2>/dev/null || true)"
    if [[ -z "${KONTROL_EXPECTED_BUILD_ID:-}" ]] || [[ "$dist_build_id" == "${KONTROL_EXPECTED_BUILD_ID}" ]]; then
      POLICY_CLI="${DESKTOP_PWD}/dist/cli.js"
    fi
  fi
  if [[ -z "$POLICY_CLI" && -f "${DESKTOP_PWD}/src/cli.ts" && -x "${DESKTOP_PWD}/node_modules/.bin/tsx" ]]; then
    POLICY_COMMAND=(node --import tsx "${DESKTOP_PWD}/src/cli.ts")
    POLICY_CLI=""
  fi
fi
if [[ -n "$POLICY_CLI" ]]; then
  if [[ ! -f "$POLICY_CLI" ]]; then
    echo "ERROR: Kontrol CLI not found at $POLICY_CLI." >&2
    exit 1
  fi
  cli_dir="$(cd -- "$(dirname -- "$POLICY_CLI")" && pwd)"
  if [[ -n "${KONTROL_EXPECTED_BUILD_ID:-}" && -f "${cli_dir}/build-meta.json" ]]; then
    cli_build_id="$(node -e 'try{process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).buildId||"")}catch{}' "${cli_dir}/build-meta.json" 2>/dev/null || true)"
    if [[ -z "$cli_build_id" || "$cli_build_id" != "${KONTROL_EXPECTED_BUILD_ID}" ]]; then
      echo "ERROR: Kontrol CLI generation mismatch (expected $KONTROL_EXPECTED_BUILD_ID, found ${cli_build_id:-missing} at $POLICY_CLI); refusing to start the tunnel." >&2
      exit 1
    fi
  fi
  POLICY_COMMAND=(node "$POLICY_CLI")
elif [[ -z "${POLICY_COMMAND+x}" ]]; then
  echo "ERROR: Kontrol CLI is unavailable; run npm run build first." >&2
  exit 1
fi

if [[ "$TUNNEL_AUTHORITY" == "webui" ]]; then
  # Narrow WebUI automation tunnel ("Kontrol Supervisor"):
  # Resolves ONLY KONTROL_WEBUI_REVIEWER_SECRET (env or 0600 auth.json).
  # NEVER falls back to KONTROL_TUNNEL_REVIEWER_SECRET or KONTROL_ACP_REVIEWER_SECRET.
  if [[ -z "${KONTROL_WEBUI_REVIEWER_SECRET:-}" ]]; then
    webui_auth_secret="$(
      node -e 'const fs=require("node:fs");const p=process.argv[1];if(!fs.existsSync(p))process.exit(0);const st=fs.lstatSync(p);const mode=st.mode&0o777;const uidOk=typeof process.getuid!=="function"||st.uid===process.getuid();if(!st.isFile()||st.isSymbolicLink()||!uidOk||(mode!==0o600&&mode!==0o400)){process.stderr.write("ERROR: "+p+" must be a regular 0600/0400 file owned by current user\n");process.exit(2);}const auth=JSON.parse(fs.readFileSync(p,"utf8"));process.stdout.write(typeof auth.webuiReviewerSecret==="string"?auth.webuiReviewerSecret:"")' \
        "${KONTROL_CONFIG_DIR:-$HOME/.kontrol}/auth.json"
    )"
    if [[ -n "${webui_auth_secret:-}" ]]; then
      export KONTROL_WEBUI_REVIEWER_SECRET="$webui_auth_secret"
    fi
    unset webui_auth_secret
  fi
  if [[ -z "${KONTROL_WEBUI_REVIEWER_SECRET:-}" ]]; then
    echo "ERROR: --authority webui requires KONTROL_WEBUI_REVIEWER_SECRET (in env or ~/.kontrol/auth.json). Run 'kontrol webui setup' first." >&2
    exit 1
  fi
  if [[ ${#KONTROL_WEBUI_REVIEWER_SECRET} -lt 32 ]]; then
    echo "ERROR: KONTROL_WEBUI_REVIEWER_SECRET must be at least 32 characters." >&2
    exit 1
  fi
  if [[ -n "${KONTROL_TUNNEL_REVIEWER_SECRET:-}" && "$KONTROL_WEBUI_REVIEWER_SECRET" == "$KONTROL_TUNNEL_REVIEWER_SECRET" ]] \
    || [[ -n "${KONTROL_ACP_REVIEWER_SECRET:-}" && "$KONTROL_WEBUI_REVIEWER_SECRET" == "$KONTROL_ACP_REVIEWER_SECRET" ]]; then
    echo "ERROR: KONTROL_WEBUI_REVIEWER_SECRET must be distinct from the human tunnel/ACP reviewer secret." >&2
    exit 1
  fi
  # Item #4: Use a minimal process environment for the WebUI tunnel so that the
  # broad .env secret set loaded above (ACP keys, OAuth tokens, etc.) cannot
  # leak into the cloud-facing tunnel-client process.  Only the vars tunnel-client
  # actually needs are forwarded explicitly; everything else is dropped via env -i.
  WEBUI_EXEC_ENV=(
    "PATH=${PATH}"
    "HOME=${HOME}"
    "KONTROL_WEBUI_REVIEWER_SECRET=${KONTROL_WEBUI_REVIEWER_SECRET}"
  )
  # Forward USER/LOGNAME/TERM/LANG/LC_ALL only when set (cosmetic / locale only).
  [[ -n "${USER:-}" ]]    && WEBUI_EXEC_ENV+=("USER=${USER}")
  [[ -n "${LOGNAME:-}" ]] && WEBUI_EXEC_ENV+=("LOGNAME=${LOGNAME}")
  [[ -n "${TERM:-}" ]]    && WEBUI_EXEC_ENV+=("TERM=${TERM}")
  [[ -n "${LANG:-}" ]]    && WEBUI_EXEC_ENV+=("LANG=${LANG}")
  [[ -n "${LC_ALL:-}" ]]  && WEBUI_EXEC_ENV+=("LC_ALL=${LC_ALL}")
  TUNNEL_ARGS+=(--mcp.extra-headers "X-Kontrol-WebUI-Reviewer-Token: env:KONTROL_WEBUI_REVIEWER_SECRET")
else
  # Human reviewer tunnel ("Kontrol"):
  if [[ -z "${KONTROL_TUNNEL_REVIEWER_SECRET:-}" && -n "${KONTROL_ACP_REVIEWER_SECRET:-}" ]]; then
    export KONTROL_TUNNEL_REVIEWER_SECRET="$KONTROL_ACP_REVIEWER_SECRET"
  fi
  if [[ -z "${KONTROL_TUNNEL_REVIEWER_SECRET:-}" ]]; then
    auth_file_secret="$(
      node -e 'const fs=require("node:fs");try{const auth=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(typeof auth.tunnelReviewerSecret==="string"?auth.tunnelReviewerSecret:"")}catch{process.exit(1)}' \
        "${KONTROL_CONFIG_DIR:-$HOME/.kontrol}/auth.json" 2>/dev/null || true
    )"
    if [[ -n "${auth_file_secret:-}" ]]; then
      export KONTROL_TUNNEL_REVIEWER_SECRET="$auth_file_secret"
    fi
    unset auth_file_secret
  fi

  if ! EFFECTIVE_POLICY_JSON="$("${POLICY_COMMAND[@]}" config effective-policy --json)"; then
    echo "ERROR: effective policy could not be loaded; refusing to start the tunnel." >&2
    exit 1
  fi
  if [[ -z "${KONTROL_TUNNEL_REVIEWER_SECRET:-}" ]] \
    && node -e '
      const fs = require("node:fs");
      const policy = JSON.parse(fs.readFileSync(0,"utf8"));
      process.exit(policy.canAsk === true ? 0 : 1);
    ' <<<"$EFFECTIVE_POLICY_JSON"; then
    echo "ERROR: KONTROL_AUTH_MODE=tunnel with an ask-capable policy requires a reviewer credential." >&2
    echo "       Set KONTROL_TUNNEL_REVIEWER_SECRET (or KONTROL_ACP_REVIEWER_SECRET), or use a" >&2
    echo "       non-interactive policy posture (KONTROL_POLICY_MODE=allow). Ask-gated tools" >&2
    echo "       would otherwise create approvals that no reviewer surface can open or resolve." >&2
    exit 1
  fi

  if [[ -n "${KONTROL_TUNNEL_REVIEWER_SECRET:-}" ]]; then
    TUNNEL_ARGS+=(--mcp.extra-headers "X-Kontrol-Tunnel-Reviewer: env:KONTROL_TUNNEL_REVIEWER_SECRET")
  fi
fi

case "${1:-run}" in
  --print-effective-args)
    printf '%s\n' "${TUNNEL_ARGS[@]}"
    exit 0
    ;;
  run)
    WAIT_CORE_ARGS=(--timeout-ms "${KONTROL_TUNNEL_CORE_WAIT_MS:-60000}")
    if [[ -n "${KONTROL_EXPECTED_BUILD_ID:-}" ]]; then
      WAIT_CORE_ARGS+=(--expected-build-id "$KONTROL_EXPECTED_BUILD_ID")
    fi
    if [[ -n "${KONTROL_ARTIFACT_PATH:-}" ]]; then
      WAIT_CORE_ARGS+=(--artifact-path "$KONTROL_ARTIFACT_PATH")
    fi
    if [[ -n "${KONTROL_STATE_DIR:-}" ]]; then
      WAIT_CORE_ARGS+=(--state-dir "$KONTROL_STATE_DIR")
    fi
    if [[ -n "${PORT:-}" ]]; then
      WAIT_CORE_ARGS+=(--port "${PORT:-7676}")
    fi
    if ! "${POLICY_COMMAND[@]}" service wait-core-ready "${WAIT_CORE_ARGS[@]}"; then
      echo "ERROR: core was not ready; refusing to start the tunnel with a doomed initial probe." >&2
      exit 1
    fi
    if [[ "$TUNNEL_AUTHORITY" == "webui" ]]; then
      exec env -i "${WEBUI_EXEC_ENV[@]}" tunnel-client run "${TUNNEL_ARGS[@]}"
    else
      exec tunnel-client run "${TUNNEL_ARGS[@]}"
    fi
    ;;
  --doctor|doctor)
    if [[ "$TUNNEL_AUTHORITY" == "webui" ]]; then
      exec env -i "${WEBUI_EXEC_ENV[@]}" tunnel-client doctor "${TUNNEL_ARGS[@]}" \
        --health.listen-addr 127.0.0.1:0 \
        --explain
    else
      exec tunnel-client doctor "${TUNNEL_ARGS[@]}" \
        --health.listen-addr 127.0.0.1:0 \
        --explain
    fi
    ;;
  *)
    echo "ERROR: usage: $0 [--authority human|webui] [run|--doctor|--print-effective-args]" >&2
    exit 2
    ;;
esac
