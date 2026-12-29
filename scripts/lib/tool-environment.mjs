// P1.10: explicit environment builders for trusted tooling spawns. These
// mirror the allowlist contract of src/process-environment.ts (buildTool-
// Environment / testHarnessEnvironment / releaseProbeEnvironment) for the
// plain-ESM scripts that cannot import TypeScript directly.
//
// Launcher authority — KONTROL_DEPLOYMENT_ID, KONTROL_RUNTIME_LOCK_TOKEN,
// KONTROL_DEPLOYMENT_LOCK_TOKEN, KONTROL_LAUNCH_GENERATION_ID,
// KONTROL_EXPECTED_SCHEMA_VERSION, KONTROL_ARTIFACT_PATH — and every other
// credential/control-plane namespace is dropped unless the caller explicitly
// allowlists it. The wholesale-spread exemptions these replaced were
// audited as acceptable only while launcher authority was ambient; with
// explicit DeploymentContext resolution (P0.3) tooling children no longer
// need any of it.

const ORDINARY_KEYS = new Set([
  "PATH",
  // Preserve Windows process-launch settings for nested package scripts.
  "ComSpec",
  "SystemDrive",
  "SystemRoot",
  "windir",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  // Session bus for user systemd probes (systemctl --user). Not a secret;
  // stripping it makes lifecycle probes report unknown and correctly refuse,
  // which breaks isolated deployment-transaction tests.
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_COLLATE",
  "TERM",
  "COLORTERM",
  "CI",
  "NO_COLOR",
  "PAGER",
  "GIT_PAGER",
  "GH_PAGER",
  "npm_config_yes",
  "npm_config_audit",
  "npm_config_fund",
  "npm_config_update_notifier",
  "CC",
  "CXX",
  "AR",
  "RANLIB",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "GOCACHE",
  "JAVA_HOME",
  "VIRTUAL_ENV",
  // Tooling: package manager identity, node resolution, proxies, browser
  // test plumbing.
  "NODE_PATH",
  "NODE_OPTIONS",
  "npm_config_registry",
  "npm_config_strict_ssl",
  "npm_config_cache",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "PLAYWRIGHT_BROWSERS_PATH",
  "KONTROL_BROWSER_PATH",
  "KONTROL_BROWSER_NO_SANDBOX",
]);

export function isControlPlaneEnvironmentKey(key) {
  // DBUS_SESSION_BUS_ADDRESS is a socket path, not a session credential; the
  // broad SESSION match must not strip it or systemctl --user probes fail.
  if (key === "DBUS_SESSION_BUS_ADDRESS") return false;
  return /(?:KONTROL|ACP|OAUTH|REVIEWER|DIAGNOSTIC|TUNNEL|SECRET|TOKEN|PASSWORD|CREDENTIAL|PRIVATE_KEY|COOKIE|SESSION)/i.test(key);
}

/**
 * Build a child environment for a trusted tooling spawn. `extraKeys` allows
 * specific non-default keys (test hooks, explicit KONTROL_* values a suite
 * intentionally injects); control-plane namespaces are still rejected here —
 * pass them via `overrides` to take responsibility for the value.
 */
export function buildToolEnvironment(source = process.env, {
  extraKeys = [],
  overrides = {},
  platform = process.platform,
} = {}) {
  const allow = new Set([...ORDINARY_KEYS, ...extraKeys]);
  const windowsKeysByLowerCase = new Map([...allow].map((key) => [key.toLowerCase(), key]));
  const result = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || isControlPlaneEnvironmentKey(key)) continue;
    const windowsKey = platform === "win32" ? windowsKeysByLowerCase.get(key.toLowerCase()) : undefined;
    if (allow.has(key) || windowsKey) result[windowsKey ?? key] = value;
  }
  result.NO_COLOR = "1";
  result.TERM = "dumb";
  result.CI = "1";
  result.LANG ??= "C.UTF-8";
  result.LC_ALL ??= "C.UTF-8";
  Object.assign(result, overrides);
  return result;
}

export function testHarnessEnvironment(source = process.env, options = {}) {
  return buildToolEnvironment(source, options);
}

export function releaseProbeEnvironment(source = process.env, options = {}) {
  return buildToolEnvironment(source, options);
}

// K-REV-044: explicit test-runner control-key allowlist. Broad prefix matches
// (such as KONTROL_TEST_* or KONTROL_UI_*) are forbidden so ambient variables
// cannot smuggle undeclared behavior into test fixtures.
export const TEST_RUNNER_CONTROL_KEYS = Object.freeze([
  "npm_execpath",
  "KONTROL_BETA_RUN_ID",
  "KONTROL_CANONICAL_QUALIFICATION",
  "KONTROL_TEST_MANIFEST",
  "KONTROL_TEST_ONLY_ID",
  "KONTROL_TEST_SUITE",
  "KONTROL_UI_TEST_CANDIDATE_DIR",
  "KONTROL_UI_SCREENSHOT_DIR",
  "KONTROL_UI_SCREENSHOT_LABEL",
  "KONTROL_WORKSPACE_APP_HTML_PATH",
  "KONTROL_ARTIFACT_PATH",
]);

/**
 * Build an isolated environment for a test runner child. Strips all ambient
 * KONTROL_* / control-plane keys, then explicitly re-attaches only allowlisted
 * runner control keys (if requested) and caller-declared overrides.
 */
export function buildTestRunnerEnvironment(source = process.env, {
  controlKeys = [],
  overrides = {},
  platform = process.platform,
} = {}) {
  const env = buildToolEnvironment(source, { platform });
  for (const key of controlKeys) {
    if (!TEST_RUNNER_CONTROL_KEYS.includes(key)) {
      throw new Error(`Refusing non-allowlisted test runner control key: ${key}`);
    }
    if (source[key] !== undefined) {
      env[key] = source[key];
    }
  }
  Object.assign(env, overrides);
  return env;
}

/**
 * K-REV-044: distinguish diagnostic test selection from canonical
 * qualification coverage. When KONTROL_CANONICAL_QUALIFICATION=1 is active,
 * any single-entry filter (KONTROL_TEST_ONLY_ID) or substituted test manifest
 * (KONTROL_TEST_MANIFEST != defaultManifestPath) is refused so an incomplete
 * suite selection can never satisfy the full qualification contract.
 */
export function assertCanonicalTestSelection({
  env = process.env,
  manifestPath,
  defaultManifestPath,
  onlyId,
  canonicalMode = env.KONTROL_CANONICAL_QUALIFICATION === "1",
} = {}) {
  const reasons = [];
  if (onlyId) {
    reasons.push(`diagnostic filter KONTROL_TEST_ONLY_ID=${JSON.stringify(onlyId)} is active`);
  }
  if (manifestPath && defaultManifestPath && manifestPath !== defaultManifestPath) {
    reasons.push(`substituted test manifest ${manifestPath} differs from canonical ${defaultManifestPath}`);
  }
  const canonical = reasons.length === 0;
  if (canonicalMode && !canonical) {
    throw new Error(
      `REFUSED under canonical qualification (KONTROL_CANONICAL_QUALIFICATION=1): ${reasons.join("; ")}`,
    );
  }
  return { canonical, reasons };
}
