import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { ensureKontrolDefaultSkills, writeKontrolAuth, writeKontrolConfig } from "./user-config.js";

const emptyConfigDir = mkdtempSync(join(tmpdir(), "kontrol-empty-config-test-"));
const baseEnv = {
  KONTROL_CONFIG_DIR: emptyConfigDir,
  KONTROL_ALLOWED_ROOTS: process.cwd(),
  KONTROL_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
};

assert.equal(loadConfig(baseEnv).widgets, "changes");
assert.equal(loadConfig(baseEnv).readOnlyExecutionNetworkPolicy, "disabled", "read-only ACP network access stays disabled by default");
assert.equal(loadConfig({ ...baseEnv, KONTROL_READ_ONLY_NETWORK_POLICY: "host" }).readOnlyExecutionNetworkPolicy, "host",
  "operators can explicitly enable host networking for scheduled ACP inference");
assert.throws(() => loadConfig({ ...baseEnv, KONTROL_READ_ONLY_NETWORK_POLICY: "anything" }), /Invalid KONTROL_READ_ONLY_NETWORK_POLICY/);
assert.equal(loadConfig(baseEnv).workspaceAppSmokeEnabled, false, "diagnostic app tooling stays hidden by default");
assert.equal(loadConfig({ ...baseEnv, KONTROL_DEV_WORKSPACE_APP_SMOKE: "1" }).workspaceAppSmokeEnabled, true);
assert.equal(loadConfig({ ...baseEnv, KONTROL_DEV_WORKSPACE_APP_SMOKE: "true" }).workspaceAppSmokeEnabled, false);
assert.equal(loadConfig({ ...baseEnv, KONTROL_WIDGETS: "changes" }).widgets, "changes");
assert.equal(loadConfig({ ...baseEnv, KONTROL_WIDGETS: "full" }).widgets, "full");
assert.equal(loadConfig({ ...baseEnv, KONTROL_WIDGETS: "off" }).widgets, "off");
assert.equal(loadConfig(baseEnv).toolMode, "minimal");
assert.equal(loadConfig({ ...baseEnv, KONTROL_TOOL_MODE: "minimal" }).toolMode, "minimal");
assert.equal(loadConfig({ ...baseEnv, KONTROL_TOOL_MODE: "full" }).toolMode, "full");
assert.equal(loadConfig({ ...baseEnv, KONTROL_TOOL_MODE: "codex" }).toolMode, "codex");
assert.equal(loadConfig(baseEnv).goalsEnabled, false, "goals stay disabled in the minimal tool profile by default");
assert.equal(loadConfig({ ...baseEnv, KONTROL_TOOL_MODE: "codex" }).goalsEnabled, true, "the codex profile enables workspace goals by default");
assert.equal(loadConfig({ ...baseEnv, KONTROL_GOALS: "0" }).goalsEnabled, false, "the explicit goals setting can disable goals");
assert.equal(loadConfig({ ...baseEnv, KONTROL_GOALS: "1" }).goalsEnabled, true, "the explicit goals setting can enable goals");
assert.equal(loadConfig({ ...baseEnv, KONTROL_MINIMAL_TOOLS: "0" }).toolMode, "full");
assert.equal(loadConfig({ ...baseEnv, KONTROL_MINIMAL_TOOLS: "1" }).toolMode, "minimal");
assert.equal(loadConfig(baseEnv).skillsEnabled, true);
assert.equal(loadConfig(baseEnv).mcpToolCatalogAckRequired, false, "host catalog acknowledgement stays opt-in during client rollout");
assert.equal(loadConfig({ ...baseEnv, KONTROL_MCP_REQUIRE_TOOL_CATALOG_ACK: "1" }).mcpToolCatalogAckRequired, true,
  "operators can require an exact host catalog acknowledgement before tool calls");
assert.deepEqual(loadConfig(baseEnv).childEnvironmentAllowlist, []);
assert.deepEqual(loadConfig({ ...baseEnv, KONTROL_CHILD_ENV_ALLOWLIST: "SSH_AUTH_SOCK,HTTP_PROXY,not-valid-name!" }).childEnvironmentAllowlist, ["SSH_AUTH_SOCK", "HTTP_PROXY"]);
assert.deepEqual(loadConfig({ ...baseEnv, KONTROL_VERIFY_TOOLCHAIN_PATHS: "/opt/node,/opt/cargo" }).verifyToolchainPaths, ["/opt/node", "/opt/cargo"]);
assert.equal(loadConfig(baseEnv).webhookEnabled, false);
assert.deepEqual(loadConfig({ ...baseEnv, KONTROL_WEBHOOKS: "1", KONTROL_WEBHOOK_ALLOWED_HOSTS: "hooks.example,api.example" }).webhookAllowedHosts, ["hooks.example", "api.example"]);

// P1 #5: ACP credential strength / role-separation validation.
const long = "x".repeat(48);
assert.doesNotThrow(() => loadConfig({
  ...baseEnv,
  KONTROL_ACP_AGENT_SECRET: "a" + "0".repeat(47),
  KONTROL_ACP_REVIEWER_SECRET: "b" + "0".repeat(47),
  KONTROL_ACP_ADAPTER_SECRET: "c" + "0".repeat(47),
}), "distinct strong secrets accepted");

// Secrets built at runtime so key-shaped literals never appear in source.
const shortSecret = "short-" + "0".repeat(10); // 16 chars < 32
assert.throws(
  () => loadConfig({
    ...baseEnv,
    KONTROL_ACP_AGENT_SECRET: shortSecret,
    KONTROL_ACP_REVIEWER_SECRET: "b" + "0".repeat(47),
    KONTROL_ACP_ADAPTER_SECRET: "c" + "0".repeat(47),
  }),
  /at least 32 characters/,
  "short ACP secret rejected",
);

const dup = "d" + "0".repeat(47);
assert.throws(
  () => loadConfig({
    ...baseEnv,
    KONTROL_ACP_AGENT_SECRET: dup,
    KONTROL_ACP_REVIEWER_SECRET: dup,
    KONTROL_ACP_ADAPTER_SECRET: "c" + "0".repeat(47),
  }),
  /are identical/,
  "identical agent/reviewer secrets rejected",
);

const seededConfigDir = mkdtempSync(join(tmpdir(), "devspace-seeded-skills-test-"));
const seededSkillPaths = ensureKontrolDefaultSkills({ KONTROL_CONFIG_DIR: seededConfigDir });
assert.deepEqual(seededSkillPaths, [join(seededConfigDir, "skills", "local-agent-delegation", "SKILL.md")]);
assert.equal(existsSync(seededSkillPaths[0]), true);
assert.match(readFileSync(seededSkillPaths[0], "utf8"), /name: local-agent-delegation/);
assert.deepEqual(ensureKontrolDefaultSkills({ KONTROL_CONFIG_DIR: seededConfigDir }), []);
assert.equal(loadConfig({ ...baseEnv, KONTROL_CONFIG_DIR: seededConfigDir }).kontrolSkillsDir, join(seededConfigDir, "skills"));

assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_ACP_SHARED_SECRET: "legacy-short" }),
  /at least 32 characters/,
  "short legacy shared secret rejected",
);

assert.doesNotThrow(() => loadConfig({
  ...baseEnv,
  KONTROL_ACP_SHARED_SECRET: "e" + "0".repeat(47),
}), "long legacy shared secret (compatibility mode) accepted");

assert.throws(
  () => loadConfig({
    ...baseEnv,
    KONTROL_ACP_AGENT_SECRET: "a" + "0".repeat(47),
    KONTROL_ACP_SHARED_SECRET: "e" + "0".repeat(47),
  }),
  /Partial ACP credential configuration/,
  "partial per-role configuration rejected",
);

// Disabled ACP bypasses validation entirely.
assert.doesNotThrow(() => loadConfig({
  ...baseEnv,
  KONTROL_ACP_ENABLED: "0",
  KONTROL_ACP_AGENT_SECRET: "short",
}), "ACP validation skipped when ACP is disabled");
assert.equal(loadConfig(baseEnv).mcpUnusedSessionIdleMs, 600_000);
assert.equal(loadConfig(baseEnv).mcpEphemeralSessionIdleMs, 86_400_000);
assert.equal(loadConfig(baseEnv).mcpReusableSessionIdleMs, 86_400_000);
assert.equal(loadConfig(baseEnv).mcpSessionReaperIntervalMs, 15_000);
assert.equal(loadConfig(baseEnv).mcpLogicalContinuityRetentionMs, 259_200_000);
assert.equal(loadConfig(baseEnv).mcpClientMetricsHistoryLimit, 5_000);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MCP_CLIENT_METRICS_HISTORY_LIMIT: "256" }).mcpClientMetricsHistoryLimit, 256);
assert.equal(loadConfig(baseEnv).mcpSessionMaxPerClient, 20);
assert.equal(loadConfig(baseEnv).mcpSessionSoftCap, 150);
assert.equal(loadConfig(baseEnv).mcpSessionHardCap, 200);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MCP_EPHEMERAL_SESSION_IDLE_MS: "1234" }).mcpEphemeralSessionIdleMs, 1234);
assert.equal(loadConfig(baseEnv).mcpAdmissionTimeoutMs, 120_000);
assert.equal(loadConfig(baseEnv).mcpInteractiveAdmissionTimeoutMs, 8_000);
assert.equal(loadConfig(baseEnv).mcpMaxQueuePerSession, 16);
assert.equal(loadConfig(baseEnv).mcpSseHeartbeatMs, 15_000);
assert.equal(loadConfig(baseEnv).mcpSseMaxStallMs, 30_000);
assert.equal(loadConfig(baseEnv).mcpShutdownDrainMs, 30_000);
assert.equal(loadConfig(baseEnv).mcpOperationCancelGraceMs, 5_000);
assert.equal(loadConfig(baseEnv).mcpExecutionTimeoutMs, 30 * 60_000);
assert.equal(loadConfig(baseEnv).maintenanceIntervalMs, 5 * 60_000);
assert.equal(loadConfig(baseEnv).maintenanceBudgetMs, 250);
assert.equal(loadConfig(baseEnv).telemetryIngressRetentionMs, 30 * 24 * 60 * 60_000);
assert.equal(loadConfig({ ...baseEnv, KONTROL_TELEMETRY_INGRESS_RETENTION_MS: "456" }).telemetryIngressRetentionMs, 456);
assert.equal(loadConfig(baseEnv).managedWorktreeProjectLimit, 8);
assert.equal(loadConfig(baseEnv).managedWorktreeGlobalLimit, 32);
assert.equal(loadConfig(baseEnv).managedWorktreeRetentionMs, 7 * 24 * 60 * 60_000);
const managedWorktreeConfig = loadConfig({
  ...baseEnv,
  KONTROL_MANAGED_WORKTREE_PROJECT_LIMIT: "3",
  KONTROL_MANAGED_WORKTREE_GLOBAL_LIMIT: "12",
  KONTROL_MANAGED_WORKTREE_RETENTION_MS: "456",
});
assert.equal(managedWorktreeConfig.managedWorktreeProjectLimit, 3);
assert.equal(managedWorktreeConfig.managedWorktreeGlobalLimit, 12);
assert.equal(managedWorktreeConfig.managedWorktreeRetentionMs, 456);
assert.equal(loadConfig(baseEnv).integrityIntervalMs, 30 * 60_000);
assert.equal(loadConfig(baseEnv).integrityDeadlineMs, 10_000);
assert.equal(loadConfig(baseEnv).policyApprovalTimeoutMs, 24 * 60 * 60_000);
assert.equal(loadConfig(baseEnv).policyDirectApprovalReattachGraceMs, 5 * 60_000);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MCP_ADMISSION_TIMEOUT_MS: "4321", KONTROL_MCP_EXECUTION_TIMEOUT_MS: "8765", KONTROL_POLICY_APPROVAL_TIMEOUT_MS: "9999" }).mcpAdmissionTimeoutMs, 4321);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MCP_INTERACTIVE_ADMISSION_TIMEOUT_MS: "4321", KONTROL_MCP_MAX_QUEUE_PER_SESSION: "9", KONTROL_MCP_SSE_HEARTBEAT_MS: "15001" }).mcpInteractiveAdmissionTimeoutMs, 4321);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MCP_SSE_MAX_STALL_MS: "4321" }).mcpSseMaxStallMs, 4321);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MAINTENANCE_INTERVAL_MS: "41", KONTROL_MAINTENANCE_BUDGET_MS: "17", KONTROL_INTEGRITY_INTERVAL_MS: "43", KONTROL_INTEGRITY_DEADLINE_MS: "19" }).maintenanceIntervalMs, 41);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MAINTENANCE_INTERVAL_MS: "41", KONTROL_MAINTENANCE_BUDGET_MS: "17", KONTROL_INTEGRITY_INTERVAL_MS: "43", KONTROL_INTEGRITY_DEADLINE_MS: "19" }).maintenanceBudgetMs, 17);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MAINTENANCE_INTERVAL_MS: "41", KONTROL_MAINTENANCE_BUDGET_MS: "17", KONTROL_INTEGRITY_INTERVAL_MS: "43", KONTROL_INTEGRITY_DEADLINE_MS: "19" }).integrityIntervalMs, 43);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MAINTENANCE_INTERVAL_MS: "41", KONTROL_MAINTENANCE_BUDGET_MS: "17", KONTROL_INTEGRITY_INTERVAL_MS: "43", KONTROL_INTEGRITY_DEADLINE_MS: "19" }).integrityDeadlineMs, 19);
assert.equal(loadConfig({ ...baseEnv, KONTROL_POLICY_DIRECT_REATTACH_GRACE_MS: "23" }).policyDirectApprovalReattachGraceMs, 23);
assert.equal(loadConfig({ ...baseEnv, KONTROL_MCP_ADMISSION_TIMEOUT_MS: "4321" }).mcpRequestDeadlineMs, 4321);
assert.equal(loadConfig({ ...baseEnv, KONTROL_SKILLS: "0" }).skillsEnabled, false);
assert.equal(loadConfig({ ...baseEnv, KONTROL_SKILLS: "1" }).skillsEnabled, true);

assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_WIDGETS: "invalid" }),
  /Invalid KONTROL_WIDGETS: invalid/,
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_WIDGETS: "minimal" }),
  /Invalid KONTROL_WIDGETS: minimal/,
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_WIDGETS: "write-only" }),
  /Invalid KONTROL_WIDGETS: write-only/,
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_TOOL_MODE: "invalid" }),
  /Invalid KONTROL_TOOL_MODE: invalid/,
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_TOOL_MODE: "invalid" }),
  /Invalid KONTROL_TOOL_MODE: invalid/,
);

assert.deepEqual(loadConfig(baseEnv).logging, {
  level: "info",
  format: "json",
  requests: true,
  assets: false,
  toolCalls: true,
  shellCommands: false,
  trustProxy: undefined,
});

assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_LEVEL: "silent" }).logging.level, "silent");
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_LEVEL: "error" }).logging.level, "error");
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_LEVEL: "warn" }).logging.level, "warn");
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_LEVEL: "info" }).logging.level, "info");
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_LEVEL: "debug" }).logging.level, "debug");

assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_FORMAT: "json" }).logging.format, "json");
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_FORMAT: "pretty" }).logging.format, "pretty");

assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_REQUESTS: "0" }).logging.requests, false);
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_ASSETS: "1" }).logging.assets, true);
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_TOOL_CALLS: "0" }).logging.toolCalls, false);
assert.equal(loadConfig({ ...baseEnv, KONTROL_LOG_SHELL_COMMANDS: "1" }).logging.shellCommands, true);

// P1 #7: trusted-proxy specification replaces the boolean model.
const trustDeepEqual = (env: Record<string, string>, expected: string | undefined) =>
  assert.deepEqual(loadConfig({ ...baseEnv, ...env }).logging.trustProxy, expected);
trustDeepEqual({ KONTROL_TRUST_PROXY: "0" }, undefined);
trustDeepEqual({ KONTROL_TRUST_PROXY: "false" }, undefined);
trustDeepEqual({ KONTROL_TRUST_PROXY: "1" }, "1");
trustDeepEqual({ KONTROL_TRUST_PROXY: "2" }, "2");
trustDeepEqual({ KONTROL_TRUST_PROXY: "loopback" }, "loopback");
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_TRUST_PROXY: "banana" }),
  /Invalid KONTROL_TRUST_PROXY/,
);

assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_LOG_LEVEL: "trace" }),
  /Invalid KONTROL_LOG_LEVEL: trace/,
);

assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_LOG_FORMAT: "color" }),
  /Invalid KONTROL_LOG_FORMAT: color/,
);

assert.equal(loadConfig(baseEnv).oauth.ownerToken, "test-owner-token-that-is-long-enough");
assert.deepEqual(loadConfig(baseEnv).oauth.scopes, ["kontrol"]);
assert.deepEqual(loadConfig(baseEnv).oauth.allowedRedirectHosts, [
  "chatgpt.com",
  "localhost",
  "127.0.0.1",
]);
assert.equal(loadConfig(baseEnv).oauth.accessTokenTtlSeconds, 3600);
assert.equal(loadConfig(baseEnv).oauth.refreshTokenTtlSeconds, 2592000);

assert.deepEqual(
  loadConfig({ ...baseEnv, KONTROL_OAUTH_SCOPES: "kontrol,admin" }).oauth.scopes,
  ["kontrol", "admin"],
);
assert.deepEqual(
  loadConfig({ ...baseEnv, KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "chatgpt.com,example.com" }).oauth
    .allowedRedirectHosts,
  ["chatgpt.com", "example.com"],
);
assert.equal(
  loadConfig({ ...baseEnv, KONTROL_OAUTH_ACCESS_TOKEN_TTL_SECONDS: "120" }).oauth
    .accessTokenTtlSeconds,
  120,
);
assert.equal(
  loadConfig({ ...baseEnv, KONTROL_OAUTH_REFRESH_TOKEN_TTL_SECONDS: "240" }).oauth
    .refreshTokenTtlSeconds,
  240,
);

assert.throws(
  () => loadConfig({ KONTROL_CONFIG_DIR: emptyConfigDir, KONTROL_ALLOWED_ROOTS: process.cwd() }),
  /KONTROL_OAUTH_OWNER_TOKEN is required/,
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_OAUTH_OWNER_TOKEN: "too-short" }),
  /KONTROL_OAUTH_OWNER_TOKEN must be at least 16 characters long/,
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_OAUTH_ACCESS_TOKEN_TTL_SECONDS: "0" }),
  /Invalid KONTROL_OAUTH_ACCESS_TOKEN_TTL_SECONDS: must be a positive integer \(got "0"\)/,
);

assert.equal(loadConfig(baseEnv).publicBaseUrl, "http://127.0.0.1:7676");
assert.deepEqual(loadConfig(baseEnv).allowedHosts, ["localhost", "127.0.0.1", "::1"]);

assert.equal(
  loadConfig({ ...baseEnv, KONTROL_PUBLIC_BASE_URL: "https://abc.trycloudflare.com/" }).publicBaseUrl,
  "https://abc.trycloudflare.com",
);
assert.deepEqual(
  loadConfig({ ...baseEnv, KONTROL_PUBLIC_BASE_URL: "https://abc.trycloudflare.com/" }).allowedHosts,
  ["localhost", "127.0.0.1", "::1", "abc.trycloudflare.com"],
);
assert.deepEqual(
  loadConfig({ ...baseEnv, KONTROL_ALLOWED_HOSTS: "*" }).allowedHosts,
  ["*"],
);

const configDir = mkdtempSync(join(tmpdir(), "kontrol-config-test-"));
writeFileSync(
  join(configDir, "config.json"),
  JSON.stringify({
    port: 8787,
    allowedRoots: [process.cwd()],
    publicBaseUrl: "https://kontrol.example.com",
    goalsEnabled: true,
  }),
);
writeFileSync(
  join(configDir, "auth.json"),
  JSON.stringify({
    ownerToken: "persisted-owner-token-long-enough",
  }),
  { mode: 0o600 },
);

const fileConfig = loadConfig({ KONTROL_CONFIG_DIR: configDir });
assert.equal(fileConfig.port, 8787);
assert.equal(fileConfig.goalsEnabled, true);
assert.equal(fileConfig.oauth.ownerToken, "persisted-owner-token-long-enough");
assert.equal(fileConfig.publicBaseUrl, "https://kontrol.example.com");
assert.deepEqual(fileConfig.allowedHosts, [
  "localhost",
  "127.0.0.1",
  "::1",
  "kontrol.example.com",
]);

// The filesystem boundary must always be explicit. Missing, empty, and
// whitespace-only values must not turn the process working directory into an
// implicit allowed root, including when a persisted config is present.
const rootsRequiredEnv = {
  KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-roots-required-")),
  KONTROL_OAUTH_OWNER_TOKEN: "roots-required-owner-token-long-enough",
};
for (const roots of [undefined, "", "   "]) {
  assert.throws(
    () => loadConfig({ ...rootsRequiredEnv, ...(roots === undefined ? {} : { KONTROL_ALLOWED_ROOTS: roots }) }),
    /KONTROL_ALLOWED_ROOTS must contain at least one explicit directory/,
    `roots value ${String(roots)} must fail closed`,
  );
}
const persistedEmptyRootsDir = mkdtempSync(join(tmpdir(), "kontrol-persisted-empty-roots-"));
writeFileSync(join(persistedEmptyRootsDir, "config.json"), JSON.stringify({ allowedRoots: [] }));
writeFileSync(join(persistedEmptyRootsDir, "auth.json"), JSON.stringify({ ownerToken: "persisted-roots-owner-token-long-enough" }), { mode: 0o600 });
assert.throws(
  () => loadConfig({ KONTROL_CONFIG_DIR: persistedEmptyRootsDir }),
  /KONTROL_ALLOWED_ROOTS must contain at least one explicit directory/,
  "persisted empty roots must fail closed",
);

// Rewriting an existing exposed auth file must tighten its mode, not merely
// pass mode=0600 to a write call that leaves the old inode permissions intact.
const secureConfigDir = mkdtempSync(join(tmpdir(), "kontrol-user-config-secure-"));
const secureConfigEnv = { KONTROL_CONFIG_DIR: secureConfigDir };
writeKontrolConfig({ allowedRoots: [process.cwd()] }, secureConfigEnv);
writeKontrolAuth({ ownerToken: "secure-auth-owner-token-long-enough" }, secureConfigEnv);
chmodSync(join(secureConfigDir, "auth.json"), 0o644);
writeKontrolAuth({ ownerToken: "rewritten-auth-owner-token-long-enough" }, secureConfigEnv);
if (process.platform !== "win32") {
  assert.equal(statSync(secureConfigDir).mode & 0o777, 0o700, "config directory is owner-only");
  assert.equal(statSync(join(secureConfigDir, "auth.json")).mode & 0o777, 0o600, "auth rewrite tightens file permissions");
}

// P0 — tunnel mode must not start an ask-capable policy without a reviewer
// credential. Direct approvals exist independently from ACP; without reviewer
// authority the deployment can mint approval cards that no surface can
// resolve, deadlocking every ask-gated tool call.
const tunnelEnv = {
  KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-tunnel-gate-config-")),
  KONTROL_ALLOWED_ROOTS: process.cwd(),
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "false",
};
const reviewerSecret = "tunnel-gate-reviewer-secret-long-enough";

// Ask-capable without reviewer secret: deadlocked configuration, must fail.
assert.throws(
  () => loadConfig({ ...tunnelEnv }),
  /ask-capable policy requires a reviewer credential/,
  "tunnel + baseline ask policy without reviewer secret must fail startup",
);
assert.throws(
  () => loadConfig({ ...tunnelEnv, KONTROL_POLICY_MODE: "ask" }),
  /ask-capable policy requires a reviewer credential/,
  "tunnel + explicit ask mode without reviewer secret must fail startup",
);
assert.throws(
  () => loadConfig({ ...tunnelEnv, KONTROL_POLICY_MODE: "allow", KONTROL_POLICY_TOOL_BASH: "ask" }),
  /ask-capable policy requires a reviewer credential/,
  "tunnel + per-tool ask without reviewer secret must fail startup",
);
assert.throws(
  () => loadConfig({
    ...tunnelEnv,
    KONTROL_POLICY_MODE: "allow",
    KONTROL_POLICY_PATH_RULES: JSON.stringify([{ pattern: "/etc/**", mode: "ask" }]),
  }),
  /ask-capable policy requires a reviewer credential/,
  "tunnel + ask path rule without reviewer secret must fail startup",
);

// Non-interactive postures stay valid without a reviewer secret: no approval
// decisions can be produced, so there is nothing to deadlock.
assert.doesNotThrow(
  () => loadConfig({ ...tunnelEnv, KONTROL_POLICY_MODE: "allow" }),
  "tunnel + allow policy needs no reviewer credential",
);
assert.doesNotThrow(
  () => loadConfig({ ...tunnelEnv, KONTROL_POLICY_MODE: "deny" }),
  "tunnel + deny policy needs no reviewer credential",
);

// Any reviewer credential source satisfies the gate.
assert.doesNotThrow(
  () => loadConfig({ ...tunnelEnv, KONTROL_TUNNEL_REVIEWER_SECRET: reviewerSecret }),
  "dedicated tunnel reviewer secret satisfies the ask gate",
);
assert.doesNotThrow(
  () => loadConfig({ ...tunnelEnv, KONTROL_ACP_REVIEWER_SECRET: reviewerSecret }),
  "legacy ACP reviewer secret satisfies the ask gate",
);

// Non-tunnel auth modes provide reviewer authority through their own
// mechanisms (OAuth scopes / ACP credentials) and are not gated here.
assert.doesNotThrow(
  () => loadConfig({ ...baseEnv }),
  "oauth mode is not subject to the tunnel reviewer gate",
);

// Filesystem snapshot admission + retention knobs (P0/P1 storage hardness).
const fsConfig = loadConfig(baseEnv).fsSnapshot;
assert.equal(fsConfig.highWaterBytes, 40 * 1024 * 1024 * 1024, "default high-water mark");
assert.equal(fsConfig.lowWaterBytes, 25 * 1024 * 1024 * 1024, "default low-water mark");
assert.equal(fsConfig.retentionMs, 30 * 24 * 60 * 60_000, "default terminal retention");
assert.equal(fsConfig.orphanGraceMs, 5 * 60_000, "default orphan grace");
assert.equal(fsConfig.maxFiles, undefined);
assert.equal(fsConfig.retainPerWorkspace, 10);

const fsCustom = loadConfig({
  ...baseEnv,
  KONTROL_FS_SNAPSHOT_MAX_FILES: "500",
  KONTROL_FS_SNAPSHOT_MAX_BYTES: "1073741824",
  KONTROL_FS_SNAPSHOT_MAX_FILE_BYTES: "52428800",
  KONTROL_FS_SNAPSHOT_STORE_HIGH_WATER_BYTES: "8589934592",
  KONTROL_FS_SNAPSHOT_STORE_LOW_WATER_BYTES: "5368709120",
  KONTROL_FS_SNAPSHOT_RETENTION_MS: "86400000",
  KONTROL_FS_SNAPSHOT_RETAIN_PER_WORKSPACE: "3",
  KONTROL_FS_SNAPSHOT_ORPHAN_GRACE_MS: "1000",
}).fsSnapshot;
assert.deepEqual(fsCustom, {
  maxFiles: 500,
  maxBytes: 1073741824,
  maxFileBytes: 52428800,
  highWaterBytes: 8589934592,
  lowWaterBytes: 5368709120,
  retentionMs: 86400000,
  retainPerWorkspace: 3,
  orphanGraceMs: 1000,
  excludedDirectories: [],
});

// P1.6: operator exclusion extensions parse from a comma-separated list.
assert.deepEqual(
  loadConfig({ ...baseEnv, KONTROL_FS_SNAPSHOT_EXCLUDED_DIRS: "vendor-custom,generated-tree" }).fsSnapshot.excludedDirectories,
  ["vendor-custom", "generated-tree"],
);

// PR-A: ingress profile configuration is parsed only when
// KONTROL_INGRESS_PROFILES is set; unset stays bit-identical.
assert.equal(loadConfig(baseEnv).ingress, undefined, "ingress stays undefined when KONTROL_INGRESS_PROFILES is unset");

const ingressServeProfile = {
  id: "serve-1",
  kind: "tailscale_serve",
  audience: "peer",
  externalOrigin: "https://node.tail-scale.ts.net:8443",
  target: "peer_listener",
  enabled: true,
  managedByKontrol: false,
  allowedHosts: ["node.tail-scale.ts.net:8443"],
};
const ingressEnv = {
  ...baseEnv,
  KONTROL_PEER_ENABLED: "1",
  KONTROL_PEER_PORT: "7677",
  KONTROL_PEER_CREDENTIAL_FILE: join(emptyConfigDir, "peers.json"),
  KONTROL_INGRESS_PROFILES: JSON.stringify([ingressServeProfile]),
};
writeFileSync(join(emptyConfigDir, "peers.json"), JSON.stringify({
  version: 1,
  peers: [{
    id: "muse",
    credentialId: "muse-peer",
    credentialHash: "b".repeat(64),
    capabilities: ["workspace:inspect"],
    grantedRoots: [process.cwd()],
  }],
}));
// Peer audience needs the peer listener enabled with credentials; writeFileSync
// alone is not enough for the file-mode check, so use a permissive fixture.
try {
  chmodSync(join(emptyConfigDir, "peers.json"), 0o600);
} catch {
  // windows test hosts skip mode tightening
}
{
  const config = loadConfig(ingressEnv);
  assert.equal(config.ingress?.profiles.length, 1, "valid serve profile parses through");
  assert.deepEqual(config.ingress?.profiles[0].allowedHosts, ["node.tail-scale.ts.net:8443"]);
}
assert.throws(
  () => loadConfig({
    ...ingressEnv,
    KONTROL_INGRESS_PROFILES: JSON.stringify([ingressServeProfile, { ...ingressServeProfile, id: "serve-2" }]),
  }),
  /ingress_profiles_invalid/,
  "duplicate ingress profile ids fail startup",
);
assert.throws(
  () => loadConfig({ ...ingressEnv, KONTROL_INGRESS_PROFILES: "{not json" }),
  /ingress_profiles_invalid/,
  "malformed ingress JSON fails startup",
);

// Low water must not exceed high water.
assert.throws(
  () => loadConfig({
    ...baseEnv,
    KONTROL_FS_SNAPSHOT_STORE_HIGH_WATER_BYTES: "1000",
    KONTROL_FS_SNAPSHOT_STORE_LOW_WATER_BYTES: "2000",
  }),
  /LOW_WATER_BYTES/,
);

// ---------------------------------------------------------------------------
// PR-B: public MCP listener config (P0-02) — off by default, fail-fast at load.
// ---------------------------------------------------------------------------
assert.equal(
  loadConfig(baseEnv).publicMcp,
  undefined,
  "publicMcp must be undefined unless KONTROL_PUBLIC_MCP_ENABLED is set (zero behavior)",
);
assert.equal(
  loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "0" }).publicMcp,
  undefined,
  "any non-1/true value stays disabled",
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_AUTH_MODE: "tunnel", KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-secret-test-1234", KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_OAUTH_OWNER_TOKEN: "" }),
  /KONTROL_OAUTH_OWNER_TOKEN/,
  "K-WAKE-INGRESS-001: public OAuth listener alongside tunnel mode requires OAuth owner credentials",
);
assert.throws(
  () => loadConfig({
    ...baseEnv,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-secret-test-1234",
    KONTROL_PUBLIC_MCP_ENABLED: "1",
    PORT: "7676",
    KONTROL_PUBLIC_MCP_PORT: "7676",
  }),
  /public_mcp_invalid:.*conflicts with primary listener PORT=7676/,
  "K-WAKE-INGRESS-001: public OAuth port must not conflict with primary listener port",
);
assert.deepEqual(
  loadConfig({
    ...baseEnv,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-secret-test-1234",
    KONTROL_PUBLIC_MCP_ENABLED: "1",
  }).publicMcp,
  { enabled: true, port: 7678, bindHost: "127.0.0.1", edgeOAuthSurfaceMaxPerMinute: 60, edgeMcpMaxPerMinute: 240, edgeAuthorizeMaxAttemptsPerWindow: 20 },
  "K-WAKE-INGRESS-001: public OAuth listener coexists with loopback tunnel mode when OAuth credentials are configured",
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_BIND_HOST: "0.0.0.0" }),
  /public_mcp_invalid/,
  "wildcard public bind host fails at load",
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_BIND_HOST: "::" }),
  /public_mcp_invalid/,
  "IPv6 wildcard public bind host fails at load",
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_PORT: "70000" }),
  /public_mcp_invalid/,
  "out-of-range public port fails at load",
);
assert.deepEqual(
  loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1" }).publicMcp,
  { enabled: true, port: 7678, bindHost: "127.0.0.1", edgeOAuthSurfaceMaxPerMinute: 60, edgeMcpMaxPerMinute: 240, edgeAuthorizeMaxAttemptsPerWindow: 20 },
  "enabled + oauth parses port/bindHost defaults",
);
assert.deepEqual(
  loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_PORT: "7900", KONTROL_PUBLIC_MCP_BIND_HOST: "127.0.0.2" }).publicMcp,
  { enabled: true, port: 7900, bindHost: "127.0.0.2", edgeOAuthSurfaceMaxPerMinute: 60, edgeMcpMaxPerMinute: 240, edgeAuthorizeMaxAttemptsPerWindow: 20 },
  "explicit port/bindHost parse through",
);
assert.deepEqual(
  loadConfig({
    ...baseEnv,
    KONTROL_PUBLIC_MCP_ENABLED: "1",
    KONTROL_PUBLIC_MCP_EDGE_OAUTH_MAX_PER_MINUTE: "90",
    KONTROL_PUBLIC_MCP_EDGE_MCP_MAX_PER_MINUTE: "500",
    KONTROL_PUBLIC_MCP_EDGE_AUTHORIZE_ATTEMPTS: "25",
  }).publicMcp,
  { enabled: true, port: 7678, bindHost: "127.0.0.1", edgeOAuthSurfaceMaxPerMinute: 90, edgeMcpMaxPerMinute: 500, edgeAuthorizeMaxAttemptsPerWindow: 25 },
  "edge caps parse through",
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_EDGE_AUTHORIZE_ATTEMPTS: "0" }),
  /public_mcp_invalid/,
  "non-positive edge cap fails with the stable prefix",
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_EDGE_AUTHORIZE_ATTEMPTS: "26" }),
  /public_mcp_invalid/,
  "authorize-attempt cap above the provider-ceiling-safe maximum fails with the stable prefix",
);
assert.throws(
  () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_EDGE_MCP_MAX_PER_MINUTE: "abc" }),
  /public_mcp_invalid/,
  "non-numeric edge cap fails with the stable prefix",
);

// P1-3: wildcard bind rejection covers every unspecified-address spelling.
for (const wildcardHost of ["0.0.0.0", "::", "::0", "0::", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0", "[::]", "[::0]", "[0:0:0:0:0:0:0:0]", "*",
  // F2-C: hex mapped-spellings of the IPv4 wildcard.
  "::ffff:0:0", "::ffff:0000:0000", "0:0:0:0:0:ffff:0:0", "[::ffff:0:0]", "::0.0.0.0"]) {
  assert.throws(
    () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_BIND_HOST: wildcardHost }),
    /public_mcp_invalid.*wildcard bind/i,
    `unspecified-address spelling ${wildcardHost} must be rejected`,
  );
}
for (const specificHost of ["127.0.0.1", "::1", "localhost", "fe80::1", "[::1]", "127.0.0.2",
  // F2-C: mapped with a NONZERO embedded tail is a specific address.
  "::ffff:127.0.0.1"]) {
  assert.doesNotThrow(
    () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_BIND_HOST: specificHost }),
    `specific bind host ${specificHost} must be accepted`,
  );
}
// P2-3: port parse errors carry the stable prefix too.
for (const badPort of ["0", "abc", "-1"]) {
  assert.throws(
    () => loadConfig({ ...baseEnv, KONTROL_PUBLIC_MCP_ENABLED: "1", KONTROL_PUBLIC_MCP_PORT: badPort }),
    /public_mcp_invalid/,
    `public port ${badPort} must fail with the public_mcp_invalid prefix`,
  );
}
