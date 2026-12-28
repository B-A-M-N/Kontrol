import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProviderCredentialUnavailableError,
  buildWorkerReadiness,
  createProviderCredentialSource,
  inspectProviderCredential,
  readNamedDotenvValue,
  resolveProviderCredentialEnvironment,
  resolveProviderCredentialGrant,
} from "./hermes-provider-credentials.mjs";
import { buildReadOnlySandboxCommand } from "./read-only-execution.mjs";

const dir = mkdtempSync(join(tmpdir(), "kontrol-hermes-cred-"));
try {
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "OTHER_SECRET=nope\nexport OPENCODE_GO_API_KEY=\"sk-test-123\"\n# comment\n", { mode: 0o600 });
  // Only the named variable is ever read.
  assert.equal(readNamedDotenvValue(envFile, "OPENCODE_GO_API_KEY"), "sk-test-123");
  assert.equal(readNamedDotenvValue(envFile, "MISSING"), undefined);
  assert.equal(readNamedDotenvValue(envFile, "lowercase"), undefined);
  // Symlinked credential stores are refused.
  const link = join(dir, "link.env");
  symlinkSync(envFile, link);
  assert.equal(readNamedDotenvValue(link, "OPENCODE_GO_API_KEY"), undefined);

  // K-151-001: descriptor validation rejects loose permissions and oversized stores.
  if (process.platform !== "win32") {
    const looseFile = join(dir, "loose.env");
    writeFileSync(looseFile, "OPENCODE_GO_API_KEY=sk-loose\n", { mode: 0o644 });
    assert.equal(readNamedDotenvValue(looseFile, "OPENCODE_GO_API_KEY"), undefined);
  }
  const hugeFile = join(dir, "huge.env");
  writeFileSync(hugeFile, `OPENCODE_GO_API_KEY=${"x".repeat(70 * 1024)}\n`, { mode: 0o600 });
  assert.equal(readNamedDotenvValue(hugeFile, "OPENCODE_GO_API_KEY"), undefined);

  const fileSource = createProviderCredentialSource({ env: {}, operatorHermesHome: dir });
  const envSource = createProviderCredentialSource({ env: { OPENCODE_GO_API_KEY: "from-env" }, operatorHermesHome: dir });
  const emptySource = createProviderCredentialSource({ env: {}, operatorHermesHome: join(dir, "nowhere") });

  // Projection returns exactly one variable, never the whole .env.
  assert.deepEqual(resolveProviderCredentialEnvironment({ provider: "opencode-go", executionMode: "interactive_native", source: fileSource }), { OPENCODE_GO_API_KEY: "sk-test-123" });
  assert.deepEqual(resolveProviderCredentialEnvironment({ provider: "opencode-go", executionMode: "host_network", source: envSource }), { OPENCODE_GO_API_KEY: "from-env" });
  // Confined no-network execution cannot infer and receives nothing.
  assert.deepEqual(resolveProviderCredentialEnvironment({ provider: "opencode-go", executionMode: "read_only_no_network", source: fileSource }), {});
  // Providers without a credential contract receive nothing.
  assert.deepEqual(resolveProviderCredentialEnvironment({ provider: "other", executionMode: "interactive_native", source: fileSource }), {});
  // Missing credential is a typed failure.
  assert.throws(
    () => resolveProviderCredentialEnvironment({ provider: "opencode-go", executionMode: "interactive_native", source: emptySource }),
    (error) => error instanceof ProviderCredentialUnavailableError && error.code === "provider_credential_unavailable" && !String(error.message).includes("sk-"),
  );

  // K-151-001: protected credentials never appear in the public environment.
  const grant = resolveProviderCredentialGrant({ provider: "opencode-go", executionMode: "host_network", source: fileSource });
  assert.deepEqual(grant.publicEnvironment, {});
  assert.deepEqual(grant.protectedCredentials.map((e) => e.envVar), ["OPENCODE_GO_API_KEY"]);
  assert.equal(Object.values(grant.publicEnvironment).some((v) => String(v).includes("sk-test")), false);
  // Even when fed only the public grant environment, sandbox argv cannot carry a credential.
  if (process.platform === "linux") {
    const launchArgs = buildReadOnlySandboxCommand({
      workspaceRoot: dir,
      executable: "/usr/bin/true",
      env: grant.publicEnvironment,
    }).args;
    assert.equal(JSON.stringify(launchArgs).includes("sk-test"), false, "synthetic credential must never appear in Bubblewrap arguments");
  }

  // K-151-002: unknown/unconfigured providers never fail open.
  const unconfigured = buildWorkerReadiness({ transportReady: true, runtimeReady: true, credential: inspectProviderCredential({ provider: undefined, source: emptySource }) });
  assert.equal(unconfigured.dispatchable, false);
  assert.equal(unconfigured.blockerCode, "provider_not_configured");
  const unknown = buildWorkerReadiness({ transportReady: true, runtimeReady: true, credential: inspectProviderCredential({ provider: "mystery", source: emptySource }) });
  assert.equal(unknown.dispatchable, false);
  assert.equal(unknown.blockerCode, "provider_credential_contract_unknown");
  const delegated = buildWorkerReadiness({ transportReady: true, runtimeReady: true, credential: inspectProviderCredential({ provider: "chatgpt", source: emptySource }) });
  assert.equal(delegated.dispatchable, true, "a genuinely delegated provider requires no environment credential");

  // Inspection is presence-only and readiness distinguishes transport from usability.
  const missing = inspectProviderCredential({ provider: "opencode-go", source: emptySource });
  assert.equal(missing.credentialAvailable, false);
  assert.equal(JSON.stringify(inspectProviderCredential({ provider: "opencode-go", source: fileSource })).includes("sk-test"), false);
  const blocked = buildWorkerReadiness({ transportReady: true, runtimeReady: true, credential: missing });
  assert.equal(blocked.dispatchable, false);
  assert.equal(blocked.blockerCode, "provider_credential_unavailable");
  assert.equal(blocked.transportReady, true);
  assert.equal(blocked.inferenceVerified, false);
  const ok = buildWorkerReadiness({ transportReady: true, runtimeReady: true, credential: inspectProviderCredential({ provider: "opencode-go", source: fileSource }) });
  assert.equal(ok.dispatchable, true);
  const openrouterSource = createProviderCredentialSource({ env: { OPENROUTER_API_KEY: "sk-or-test-123" }, operatorHermesHome: dir });
  const openrouterOk = buildWorkerReadiness({
    transportReady: true,
    runtimeReady: true,
    credential: inspectProviderCredential({ provider: "openrouter", source: openrouterSource }),
  });
  assert.equal(openrouterOk.dispatchable, true, "openrouter provider with OPENROUTER_API_KEY must be dispatchable");
  const nvidiaSource = createProviderCredentialSource({ env: { NVIDIA_API_KEY: "nvapi-test-123" }, operatorHermesHome: dir });
  assert.equal(
    buildWorkerReadiness({
      transportReady: true,
      runtimeReady: true,
      credential: inspectProviderCredential({ provider: "nvidia", source: nvidiaSource }),
    }).dispatchable,
    true,
    "nvidia provider with NVIDIA_API_KEY must be dispatchable",
  );
  assert.deepEqual(
    resolveProviderCredentialEnvironment({ provider: "nvidia", executionMode: "interactive_native", source: nvidiaSource }),
    { NVIDIA_API_KEY: "nvapi-test-123" },
  );
  assert.deepEqual(
    resolveProviderCredentialEnvironment({ provider: "nvidia", executionMode: "read_only_no_network", source: nvidiaSource }),
    {},
  );
  const openaiSource = createProviderCredentialSource({ env: { OPENAI_API_KEY: "sk-openai-test-123" }, operatorHermesHome: dir });
  assert.equal(
    buildWorkerReadiness({
      transportReady: true,
      runtimeReady: true,
      credential: inspectProviderCredential({ provider: "openai", source: openaiSource }),
    }).dispatchable,
    true,
    "openai provider with OPENAI_API_KEY must be dispatchable",
  );
  assert.equal(
    buildWorkerReadiness({
      transportReady: true,
      runtimeReady: true,
      credential: inspectProviderCredential({ provider: "custom", source: openaiSource }),
    }).dispatchable,
    true,
    "custom provider with OPENAI_API_KEY must be dispatchable",
  );
  assert.equal(buildWorkerReadiness({ transportReady: false, runtimeReady: true, credential: missing }).blockerCode, "transport_not_ready");
  console.log("hermes-provider-credentials.test.mjs: all assertions passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
