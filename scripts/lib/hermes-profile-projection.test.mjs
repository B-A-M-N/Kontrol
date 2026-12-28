import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HERMES_PROJECTED_PROFILE_FILES, parseHermesModelConfig, projectHermesProfile } from "./hermes-profile-projection.mjs";

const root = mkdtempSync(join(tmpdir(), "hermes-profile-projection-"));
try {
  const source = join(root, "profile");
  const home = join(root, "session-home");
  mkdirSync(source);
  mkdirSync(home);
  writeFileSync(join(source, "config.yaml"), "model:\n  provider: nvidia\n");
  writeFileSync(join(source, "auth.json"), "{}");
  chmodSync(join(source, "auth.json"), 0o600);
  // Must never be projected.
  writeFileSync(join(source, ".env"), "NVIDIA_API_KEY=must-not-be-copied");
  writeFileSync(join(source, "credentials.json"), "{}");
  writeFileSync(join(source, ".bashrc"), "export NVIDIA_API_KEY=must-not-be-copied");

  assert.deepEqual([...HERMES_PROJECTED_PROFILE_FILES], ["config.yaml", "auth.json"]);
  assert.deepEqual(projectHermesProfile(source, home).sort(), ["auth.json", "config.yaml"]);
  assert.deepEqual(readdirSync(home).sort(), ["auth.json", "config.yaml"], "only allowed files appear in the private session home");
  assert.match(readFileSync(join(home, "config.yaml"), "utf8"), /provider: nvidia/);
  assert.equal(readFileSync(join(home, "auth.json"), "utf8"), "{}");

  if (process.platform !== "win32") {
    const permissive = join(root, "permissive");
    mkdirSync(permissive);
    writeFileSync(join(permissive, "auth.json"), "{}");
    chmodSync(join(permissive, "auth.json"), 0o644);
    assert.throws(() => projectHermesProfile(permissive, join(root, "home-2")), /0600 or stricter/);
  }

  const symlinked = join(root, "symlinked");
  mkdirSync(symlinked);
  symlinkSync(join(source, "config.yaml"), join(symlinked, "config.yaml"));
  assert.throws(() => projectHermesProfile(symlinked, join(root, "home-3")), /profile entry is invalid/);

  // YAML model config parsing must read only model.provider and model.default,
  // never grabbing unrelated provider:/default: keys from other sections.
  const complexYaml = `
telemetry:
  provider: wrong-provider
  default: wrong-model
model:
  # comment with provider: fake
  provider: "nvidia" # inline comment
  default: 'nvidia/nemotron-3-ultra-550b-a55b'
fallback:
  provider: other
  default: other-model
`;
  assert.deepEqual(parseHermesModelConfig(complexYaml), {
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log("hermes-profile-projection.test.mjs: all assertions passed");
