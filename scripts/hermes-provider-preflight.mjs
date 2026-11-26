#!/usr/bin/env node
/** Candidate-local Hermes provider preflight (K-153).
 *
 * Uses the adapter's own credential resolution and native ACP runner. Emits
 * candidate-bound evidence only; never prints or persists credential values.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildWorkerReadiness,
  createProviderCredentialSource,
  inspectProviderCredential,
  resolveProviderCredentialEnvironment,
} from "./lib/hermes-provider-credentials.mjs";
import { hermesAcpCandidates, selectHermesAcpEntry } from "./lib/hermes-acp-entry.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const artifactPath = flag("--artifact");
const stateDir = flag("--state-dir") || process.env.KONTROL_STATE_DIR;
if (!artifactPath || !stateDir) {
  console.error("usage: hermes-provider-preflight.mjs --artifact <path> --state-dir <path>");
  process.exit(1);
}

const meta = JSON.parse(readFileSync(join(artifactPath, "build-meta.json"), "utf8"));
const candidateBuildId = String(meta.buildId ?? "");
const recordedDigest = String(meta.contentSha256 ?? "");
if (!candidateBuildId || !/^[a-f0-9]{16,64}$/.test(recordedDigest)) {
  console.error("preflight requires a candidate build-meta.json with buildId and contentSha256");
  process.exit(1);
}

let contentSha256 = recordedDigest;
let artifactVerified = false;
try {
  const { verifyArtifactContent } = await import(pathToFileURL(join(root, "src", "release-integrity.ts")).href);
  const verification = verifyArtifactContent(artifactPath);
  artifactVerified = verification.ok === true && verification.contentSha256 === recordedDigest;
  if (verification.contentSha256) contentSha256 = verification.contentSha256;
} catch {
  artifactVerified = false;
}

function parseProfile(profileHome) {
  const configPath = join(profileHome, "config.yaml");
  if (!existsSync(configPath)) return { provider: undefined, model: undefined };
  const text = readFileSync(configPath, "utf8");
  const provider = /(?:^|\n)\s{0,4}provider:\s*["']?([^\s"']+)["']?/.exec(text)?.[1];
  const model = /(?:^|\n)\s{0,4}default:\s*["']?([^\s"']+)["']?/.exec(text)?.[1];
  return { provider, model };
}

const profileHome = resolve(
  process.env.KONTROL_HERMES_PROFILE_HOME
  || process.env.HERMES_HOME
  || join(homedir(), ".hermes"),
);
const { provider, model } = parseProfile(profileHome);
const providerConfigFingerprint = createHash("sha256").update(`${provider ?? ""}\n${model ?? ""}`).digest("hex");
const childEnv = Object.fromEntries(Object.entries(process.env));
const credentialSource = createProviderCredentialSource({ env: childEnv, operatorHermesHome: profileHome });

const evidence = {
  candidateBuildId,
  contentSha256,
  adapter: "hermes-agent",
  provider: provider ?? "unknown",
  model: model ?? "unknown",
  providerConfigFingerprint,
  executionMode: "interactive_native",
  observedAt: new Date().toISOString(),
  outcome: "blocked",
};

function finish(outcome, blockerCode) {
  evidence.outcome = outcome;
  if (blockerCode) evidence.blockerCode = blockerCode;
  const dir = join(stateDir, "qualification");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `provider-preflight-${candidateBuildId}.json`);
  writeFileSync(path, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ ...evidence, evidencePath: path }, null, 2));
  process.exit(0);
}

if (!artifactVerified) finish("blocked", "artifact_verification_failed");

const credential = inspectProviderCredential({ provider, source: credentialSource });
const readiness = buildWorkerReadiness({
  transportReady: true,
  runtimeReady: true,
  credential,
});
if (!readiness.dispatchable) finish("blocked", readiness.blockerCode);

let credentialEnvironment;
try {
  credentialEnvironment = resolveProviderCredentialEnvironment({
    provider,
    executionMode: evidence.executionMode,
    source: credentialSource,
  });
} catch (error) {
  finish("blocked", error?.code ?? "provider_credential_unavailable");
}

const candidates = hermesAcpCandidates({
  hermesAcpBin: process.env.HERMES_ACP_BIN,
  hermesBin: process.env.HERMES_BIN || "hermes",
  hermesBinPath: process.env.HERMES_BIN_PATH,
  hermesBinExplicit: Boolean(process.env.HERMES_BIN || process.env.HERMES_BIN_PATH),
});
const selection = selectHermesAcpEntry(candidates, (entry) => spawnSync(
  entry.command,
  [...entry.args, "--check"],
  { encoding: "utf8", timeout: 10_000, env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
));
if (!selection.entry) finish("blocked", "transport_not_ready");

const hermesRoot = process.env.HERMES_AGENT_ROOT
  || dirname(dirname(resolve(selection.entry.command)));
const runner = join(root, "scripts", "hermes-native-runner.py");
if (!existsSync(runner)) finish("blocked", "runtime_not_ready");

const spec = {
  command: selection.entry.command,
  args: selection.entry.args,
  cwd: hermesRoot,
  task: "Reply with exactly: OK",
  runId: `preflight_${createHash("sha256").update(candidateBuildId).digest("hex").slice(0, 12)}`,
  workSessionId: `preflight-${candidateBuildId}`,
  agentId: "provider-preflight",
  workspaceRoot: hermesRoot,
  providerGeneration: candidateBuildId,
  maxRunSeconds: 90,
};
const inferenceEnv = {
  ...childEnv,
  ...credentialEnvironment,
  HERMES_AGENT_ROOT: hermesRoot,
  HERMES_HOME: profileHome,
  PYTHONDONTWRITEBYTECODE: "1",
  PYTHONPATH: [join(hermesRoot, "venv", "lib", "python3.13", "site-packages"), process.env.PYTHONPATH].filter(Boolean).join(":"),
  KONTROL_MCP_URL: process.env.KONTROL_MCP_URL ?? "http://127.0.0.1:1/mcp",
  KONTROL_HERMES_NATIVE_INPUT: JSON.stringify(spec),
};
const child = spawnSync(process.env.HERMES_NATIVE_PYTHON || "python3", [runner], {
  encoding: "utf8",
  timeout: 120_000,
  env: inferenceEnv,
  stdio: ["ignore", "pipe", "pipe"],
});
const lines = `${child.stdout ?? ""}\n${child.stderr ?? ""}`.split("\n").filter(Boolean);
let completed = false;
let failed = false;
for (const line of lines) {
  try {
    const event = JSON.parse(line);
    if (event.type === "complete") completed = true;
    if (event.type === "error") failed = true;
  } catch { /* adapter diagnostics are not JSON */ }
}
if (completed && !failed && child.status === 0) finish("passed");
finish("blocked", failed ? "inference_failed" : "inference_unverified");
