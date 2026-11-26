#!/usr/bin/env node
/** Candidate-local Hermes provider preflight with production launch isolation. */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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
import { parseHermesModelConfig, projectHermesProfile } from "./lib/hermes-profile-projection.mjs";
import { readOnlyWorkerEnvironment } from "./lib/read-only-execution.mjs";
import { classifyHermesStopReason } from "./lib/hermes-stop-reason.mjs";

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

let integrity;
let envelopes;
try {
  const integrityPath = existsSync(join(root, "release-integrity.js"))
    ? join(root, "release-integrity.js")
    : join(root, "dist", "release-integrity.js");
  const envelopesPath = existsSync(join(root, "evidence-envelope.js"))
    ? join(root, "evidence-envelope.js")
    : join(root, "dist", "evidence-envelope.js");
  integrity = await import(pathToFileURL(integrityPath).href);
  envelopes = await import(pathToFileURL(envelopesPath).href);
} catch {
  integrity = undefined;
  envelopes = undefined;
}
let contentSha256 = recordedDigest;
let artifactVerified = false;
if (integrity) {
  const verification = integrity.verifyArtifactContent(artifactPath);
  artifactVerified = verification.ok === true && verification.contentSha256 === recordedDigest;
  if (verification.contentSha256) contentSha256 = verification.contentSha256;
}

const sourceProfileHome = resolve(
  process.env.KONTROL_HERMES_PROFILE_HOME
  || process.env.HERMES_HOME
  || join(homedir(), ".hermes"),
);
const isolatedHome = mkdtempSync(join(tmpdir(), "kontrol-preflight-home-"));
const isolatedWorkspace = mkdtempSync(join(tmpdir(), "kontrol-preflight-workspace-"));
let projected;
try {
  projected = projectHermesProfile(sourceProfileHome, isolatedHome);
} catch {
  projected = [];
}
const configPath = join(isolatedHome, "config.yaml");
const configBytes = existsSync(configPath) ? readFileSync(configPath) : Buffer.alloc(0);
const { provider, model } = configBytes.length > 0
  ? parseHermesModelConfig(configBytes.toString("utf8"))
  : { provider: undefined, model: undefined };
const providerConfigFingerprint = createHash("sha256").update(configBytes).digest("hex");
const childEnv = readOnlyWorkerEnvironment(process.env);
const credentialEnv = Object.fromEntries(Object.entries(process.env));
const credentialSource = createProviderCredentialSource({ env: credentialEnv, operatorHermesHome: sourceProfileHome });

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
  else delete evidence.blockerCode;
  const path = join(stateDir, "qualification", `provider-preflight-${candidateBuildId}.json`);
  if (envelopes) {
    const envelope = envelopes.signEvidence(stateDir, {
      producer: "hermes-provider-preflight",
      candidateBuildId,
      contentSha256,
      executionId: `preflight-${providerConfigFingerprint.slice(0, 12)}`,
      observedAt: new Date().toISOString(),
      payload: evidence,
    });
    envelopes.writeEvidenceAtomic(path, envelope);
  }
  rmSync(isolatedHome, { recursive: true, force: true });
  rmSync(isolatedWorkspace, { recursive: true, force: true });
  console.log(JSON.stringify({ ...evidence, evidencePath: path }, null, 2));
  process.exit(outcome === "passed" ? 0 : 3);
}

if (!integrity || !envelopes) finish("blocked", "candidate_authority_unavailable");
if (!artifactVerified) finish("blocked", "artifact_verification_failed");
if (!projected.includes("config.yaml")) finish("blocked", "provider_not_configured");

const credential = inspectProviderCredential({ provider, source: credentialSource });
const readiness = buildWorkerReadiness({ transportReady: true, runtimeReady: true, credential });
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
  hermesAcpBin: childEnv.HERMES_ACP_BIN,
  hermesBin: childEnv.HERMES_BIN || "hermes",
  hermesBinPath: childEnv.HERMES_BIN_PATH,
  hermesBinExplicit: Boolean(childEnv.HERMES_BIN || childEnv.HERMES_BIN_PATH),
});
const selection = selectHermesAcpEntry(candidates, (entry) => spawnSync(
  entry.command,
  [...entry.args, "--check"],
  { encoding: "utf8", timeout: 10_000, env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
));
if (!selection.entry) finish("blocked", "transport_not_ready");

const runner = join(root, "scripts", "hermes-native-runner.py");
if (!existsSync(runner)) finish("blocked", "runtime_not_ready");

const challenge = `KONTROL_PREFLIGHT_${randomBytes(12).toString("hex").toUpperCase()}`;
const spec = {
  command: selection.entry.command,
  args: selection.entry.args,
  cwd: isolatedWorkspace,
  task: `Reply with exactly: ${challenge}`,
  runId: `preflight_${createHash("sha256").update(candidateBuildId).digest("hex").slice(0, 12)}`,
  workSessionId: `preflight-${candidateBuildId}`,
  agentId: "provider-preflight",
  workspaceRoot: isolatedWorkspace,
  providerGeneration: candidateBuildId,
  maxRunSeconds: 90,
};
const inferenceEnv = {
  ...childEnv,
  ...credentialEnvironment,
  HERMES_AGENT_ROOT: root,
  HERMES_HOME: isolatedHome,
  PYTHONDONTWRITEBYTECODE: "1",
  PYTHONPATH: [join(root, "venv", "lib", "python3.13", "site-packages"), childEnv.PYTHONPATH].filter(Boolean).join(":"),
  KONTROL_MCP_URL: childEnv.KONTROL_MCP_URL ?? "http://127.0.0.1:1/mcp",
  KONTROL_HERMES_NATIVE_INPUT: JSON.stringify(spec),
};
const child = spawnSync(process.env.HERMES_NATIVE_PYTHON || "python3", [runner], {
  encoding: "utf8",
  timeout: 120_000,
  env: inferenceEnv,
  stdio: ["ignore", "pipe", "pipe"],
});
let completed;
let failed = false;
for (const line of `${child.stdout ?? ""}\n${child.stderr ?? ""}`.split("\n").filter(Boolean)) {
  try {
    const event = JSON.parse(line);
    if (event.type === "error") failed = true;
    if (event.type === "complete") completed = event;
  } catch { /* non-JSON diagnostics are ignored */ }
}
const stopReason = classifyHermesStopReason(completed?.stopReason);
const response = typeof completed?.responseText === "string" ? completed.responseText : "";
if (completed && !failed && stopReason.status === "completed" && response.includes(challenge) && child.status === 0) {
  finish("passed");
}
finish("blocked", failed ? "inference_failed" : "inference_unverified");
