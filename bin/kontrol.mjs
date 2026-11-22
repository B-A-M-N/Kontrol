#!/usr/bin/env node
// Stable Kontrol CLI launcher.
//
// In an installed npm package, executes this package's own `dist/cli.js`.
// In a source checkout / npm-link, resolves the authoritative deployed
// generation (committed service.json + live server.identity.json, with tmux
// generation.json only when applicable) so `kontrol` never silently executes a
// stale checkout `dist/` directory.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCliArtifact } from "../scripts/lib/active-generation.mjs";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const resolved = resolveCliArtifact({ packageRoot, env: process.env });

if (resolved.refusal) {
  console.error(`[kontrol] ${resolved.reason}`);
  process.exit(1);
}

if (process.env.KONTROL_CLI_RESOLVE_ONLY === "true") {
  process.stdout.write(`${JSON.stringify({
    artifactPath: resolved.artifactPath,
    buildId: resolved.buildId ?? null,
    mode: resolved.mode,
    source: resolved.source,
    ...(resolved.stateDir ? { stateDir: resolved.stateDir } : {}),
    ...(resolved.ignoredGenerationTrack ? { ignoredGenerationTrack: resolved.ignoredGenerationTrack } : {}),
  })}\n`);
  process.exit(0);
}

const entry = join(resolved.artifactPath, "cli.js");
const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: {
    ...process.env,
    KONTROL_CLI_RESOLVED_ARTIFACT_PATH: resolved.artifactPath,
    ...(resolved.buildId ? { KONTROL_CLI_RESOLVED_BUILD_ID: resolved.buildId } : {}),
  },
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch { /* ignore */ }
  });
}

child.on("error", (error) => {
  console.error(`[kontrol] failed to execute ${entry}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(typeof code === "number" ? code : 1);
});
