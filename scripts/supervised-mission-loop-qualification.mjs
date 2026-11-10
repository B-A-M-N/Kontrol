// A bounded aggregate of the public bridge, durable ledger, and verifier
// regressions that together qualify Kontrol's supervised mission outcome loop.
//
// The stdio duplex adapter imports its transport from dist/acp-duplex.js
// unless KONTROL_ARTIFACT_PATH names an immutable release; the atomic build
// never writes CLI artifacts into dist/, so this script resolves the newest
// published release itself and passes it as an explicit override. Every other
// KONTROL_* value is a control-plane name and is stripped by the harness
// environment, so the artifact path cannot leak in from an operator shell.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { testHarnessEnvironment } from "./lib/tool-environment.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Newest published release carrying the transport the stdio adapter imports. */
function resolveArtifactPath() {
  const explicit = process.argv.find((arg) => arg.startsWith("--artifact="))?.slice("--artifact=".length);
  if (explicit && existsSync(join(explicit, "acp-duplex.js"))) return resolve(explicit);
  const releasesRoot = join(root, "releases");
  if (!existsSync(releasesRoot)) return undefined;
  const candidates = readdirSync(releasesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(releasesRoot, entry.name, "acp-duplex.js")))
    .map((entry) => {
      let builtAt = 0;
      try {
        builtAt = new Date(JSON.parse(readFileSync(join(releasesRoot, entry.name, "build-meta.json"), "utf8")).buildTimestamp ?? 0).getTime();
      } catch { /* metadata missing; treat as oldest */ }
      return { path: join(releasesRoot, entry.name), builtAt };
    })
    .sort((left, right) => right.builtAt - left.builtAt);
  return candidates[0]?.path;
}

const artifactPath = resolveArtifactPath();
const overrides = artifactPath ? { KONTROL_ARTIFACT_PATH: artifactPath } : {};

const checks = [
  { id: "public-entry-paths-and-review-loop", file: "src/bridge-flow.test.ts" },
  { id: "durable-evidence-and-restart-between-correction", file: "src/mission-ledger.test.ts" },
  { id: "exact-snapshot-verification-and-cache-context", file: "src/mission-verifier.test.ts" },
  { id: "filesystem-exact-snapshot-review", file: "src/review-workflow.filesystem.test.ts" },
];

if (artifactPath) console.log(`[mission-loop] artifact=${artifactPath}`);

let failed = false;
for (const check of checks) {
  console.log(`[mission-loop] START ${check.id}`);
  const result = spawnSync(process.execPath, ["--import", "tsx", check.file], {
    cwd: root,
    env: testHarnessEnvironment(process.env, { overrides }),
    stdio: "inherit",
  });
  const passed = result.status === 0 && result.signal === null;
  console.log(`[mission-loop] ${passed ? "PASS" : "FAIL"} ${check.id}`);
  if (!passed) failed = true;
}

if (failed) process.exitCode = 1;
else console.log("[mission-loop] QUALIFIED");
